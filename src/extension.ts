import * as vscode from 'vscode';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs/promises';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

const SCH_VIEW_TYPE = 'kicad-viewer.schViewer';
const PCB_VIEW_TYPE = 'kicad-viewer.pcbViewer';

let outputChannel: vscode.OutputChannel | undefined;
function log(): vscode.OutputChannel {
	if (!outputChannel)
		outputChannel = vscode.window.createOutputChannel('KiCad Viewer');

	return outputChannel;
}

function quoteArg(a: string): string {
	return /[\s"]/.test(a) ? '"' + a.replace(/"/g, '\\"') + '"' : a;
}

async function runKiCadCli(cli: string, args: string[], maxBuffer: number): Promise<void> {
	const ch = log();
	const cmdLine = quoteArg(cli) + ' ' + args.map(quoteArg).join(' ');
	ch.appendLine('$ ' + cmdLine);
	try {
		const { stdout, stderr } = await execFileAsync(cli, args, { maxBuffer });
		if (stdout.trim()) { ch.appendLine(stdout.trimEnd()); }
		if (stderr.trim()) { ch.appendLine(stderr.trimEnd()); }
	} catch (err: any) {
		const detail = err?.stderr || err?.stdout || err?.message || String(err);
		ch.appendLine('  Failed: ' + String(detail).trimEnd());
		throw new Error(
			`kicad-cli failed (${cli}).\n` +
			`${err?.stderr || err?.message || err}\n` +
			`Check the "kicad-viewer.kicadCliPath" setting.`
		);
	}
}

function getCliPath(): string {
	return vscode.workspace
		.getConfiguration('kicad-viewer')
		.get<string>('kicadCliPath', 'C:\\Program Files\\KiCad\\9.0\\bin\\kicad-cli.exe');
}


async function renderSchToSvg(uri: vscode.Uri): Promise<string> {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kicad-viewer-'));
	try {
		const bytes = await vscode.workspace.fs.readFile(uri);

		const base = path.basename(uri.path) || 'schematic.kicad_sch';
		const localSch = path.join(
			tmpDir,
			base.toLowerCase().endsWith('.kicad_sch') ? base : base + '.kicad_sch'
		);
		await fs.writeFile(localSch, bytes);

		const outDir = path.join(tmpDir, 'out');
		await fs.mkdir(outDir, { recursive: true });

		const cli = getCliPath();
		const args = [
			'sch', 'export', 'svg',
			'--exclude-drawing-sheet',
			'--black-and-white',
			'--no-background-color',
			'-o', outDir,
			localSch,
		];

		await runKiCadCli(cli, args, 64 * 1024 * 1024);

		const files = (await fs.readdir(outDir)).filter(f => f.toLowerCase().endsWith('.svg'));
		if (files.length === 0) {
			throw new Error('kicad-cli produced no SVG output.');
		}
		// Top-level sheet: pick the shortest filename (root sheet has no page suffix).
		files.sort((a, b) => a.length - b.length || a.localeCompare(b));
		return await fs.readFile(path.join(outDir, files[0]), 'utf8');
	} finally {
		fs.rm(tmpDir, { recursive: true, force: true }).catch(() => { });
	}
}

interface PcbLayer {
	canonical: string;
	user?: string;
}

/**
 * Parse the `(layers ...)` block of a .kicad_pcb file, returning the ordered
 * list of layers with their canonical and (optional) user names
 */
function parsePcbLayers(pcbText: string): PcbLayer[] {
	const start = pcbText.search(/\(layers\b/);

	if (start < 0)
		return [];

	let depth = 0, i = start, end = -1;

	for (; i < pcbText.length; i++) {
		const c = pcbText[i];
		if (c === '(')
			depth++;
		else if (c === ')') {
			depth--;
			if (depth === 0) {
				end = i;
				break;
			}
		}
	}

	if (end < 0)
		return [];

	const block = pcbText.slice(start, end + 1);

	const layers: PcbLayer[] = [];
	// Match each `( <ordinal> "<canonical>" <type> [ "<user>" ] )` row.
	const row = /\(\s*\d+\s+"([^"]+)"\s+\w+(?:\s+"([^"]+)")?\s*\)/g;
	let m: RegExpExecArray | null;
	while ((m = row.exec(block)) !== null)
		layers.push({ canonical: m[1], user: m[2] || undefined });

	return layers;
}

/**
 * Render selected layers of a .kicad_pcb resource to per-layer SVG strings via
 * a single `kicad-cli pcb export svg --mode-multi` call. Returns a map from
 * canonical layer name to SVG string (layers that produced no file are absent).
 */
async function renderPcbLayers(
	uri: vscode.Uri,
	layers: PcbLayer[]
): Promise<Map<string, string>> {
	const result = new Map<string, string>();
	if (layers.length === 0) { return result; }

	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kicad-viewer-'));
	try {
		const bytes = await vscode.workspace.fs.readFile(uri);
		const base = path.basename(uri.path) || 'board.kicad_pcb';
		const localPcb = path.join(
			tmpDir,
			base.toLowerCase().endsWith('.kicad_pcb') ? base : base + '.kicad_pcb'
		);
		await fs.writeFile(localPcb, bytes);

		const outDir = path.join(tmpDir, 'out');
		await fs.mkdir(outDir, { recursive: true });

		const cli = getCliPath();
		const args = [
			'pcb', 'export', 'svg',
			'--fit-page-to-board',
			'--exclude-drawing-sheet',
			'--mode-multi',
			'--black-and-white',
			'--layers', layers.map(l => l.canonical).join(','),
			'-o', outDir,
			localPcb,
		];

		await runKiCadCli(cli, args, 128 * 1024 * 1024);

		// --mode-multi writes one SVG per layer named "<board>-<LayerToken>.svg",
		// where punctuation/spaces in the layer name become underscores. KiCad uses
		// the USER-DEFINED layer name when one exists, otherwise the canonical name
		// (e.g. "F.SilkS" with user name "F.Silkscreen" -> "...-F_Silkscreen.svg").
		// So we match each layer by its user token first, then its canonical token.
		const norm = (s: string) => s.replace(/[^A-Za-z0-9]+/g, '_').toLowerCase();
		const files = (await fs.readdir(outDir)).filter(f => f.toLowerCase().endsWith('.svg'));

		// Index files by the normalized token after the final "-" (the board name
		// prefix is dropped). Exact-match keeps distinct layers from colliding.
		const byToken = new Map<string, string>();
		for (const f of files) {
			const baseName = f.replace(/\.svg$/i, '');
			const dash = baseName.lastIndexOf('-');
			const token = norm(dash >= 0 ? baseName.slice(dash + 1) : baseName);
			if (!byToken.has(token)) { byToken.set(token, f); }
		}

		for (const ly of layers) {
			const candidates = ly.user ? [norm(ly.user), norm(ly.canonical)] : [norm(ly.canonical)];
			const tok = candidates.find(t => byToken.has(t));
			const hit = tok ? byToken.get(tok) : undefined;
			if (hit) {
				result.set(ly.canonical, await fs.readFile(path.join(outDir, hit), 'utf8'));
			}
		}
		return result;
	} finally {
		fs.rm(tmpDir, { recursive: true, force: true }).catch(() => { });
	}
}

/**
 * Normalize a (black-and-white) SVG so all painted geometry uses
 * `currentColor`, and namespace its element IDs so two SVGs can be inlined
 * together without clashing.
 * Returns the inner SVG markup plus its viewBox/dimensions.
 */
function recolorSvg(svg: string, idPrefix: string): {
	inner: string;
	viewBox: string | null;
	width: string | null;
	height: string | null;
} {
	const openMatch = svg.match(/<svg\b([^>]*)>/i);
	const attrs = openMatch ? openMatch[1] : '';
	const viewBox = (attrs.match(/viewBox\s*=\s*"([^"]*)"/i) || [])[1] ?? null;
	const width = (attrs.match(/\bwidth\s*=\s*"([^"]*)"/i) || [])[1] ?? null;
	const height = (attrs.match(/\bheight\s*=\s*"([^"]*)"/i) || [])[1] ?? null;

	let innerContent = svg
		.replace(/^[\s\S]*?<svg\b[^>]*>/i, '')
		.replace(/<\/svg>\s*$/i, '');

	innerContent = innerContent
		.replace(/\bstroke\s*=\s*"(?!none")[^"]*"/gi, `stroke="currentColor"`)
		.replace(/\bfill\s*=\s*"(?!none")[^"]*"/gi, `fill="currentColor"`)
		.replace(/stroke\s*:\s*(?!none)[^;"']+/gi, `stroke:currentColor`)
		.replace(/fill\s*:\s*(?!none)[^;"']+/gi, `fill:currentColor`);

	// Namespace ids / references to avoid collisions between the two layers.
	innerContent = innerContent
		.replace(/\bid\s*=\s*"([^"]+)"/g, (_m, id) => `id="${idPrefix}${id}"`)
		.replace(/url\(#([^)]+)\)/g, (_m, id) => `url(#${idPrefix}${id})`)
		.replace(/\b(xlink:href|href)\s*=\s*"#([^"]+)"/g,
			(_m, attr, id) => `${attr}="#${idPrefix}${id}"`);

	return { inner: innerContent, viewBox, width, height };
}

function buildErrorHtml(message: string): string {
	return `<!DOCTYPE html>
	<html>
		<body style="font-family:var(--vscode-font-family);color:var(--vscode-errorForeground);padding:1rem;white-space:pre-wrap;">
			${message.replace(/&/g, '&amp;').replace(/</g, '&lt;')}
		</body>
	</html>`;
}

async function buildSchematicHtml(
	webview: vscode.Webview,
	extensionUri: vscode.Uri,
	left: ReturnType<typeof recolorSvg> | null,
	right: ReturnType<typeof recolorSvg> | null
): Promise<string> {
	const ref = left ?? right;
	const layer = {
		label: null as string | null,
		viewBox: ref?.viewBox ?? '0 0 1000 1000',
		left: left?.inner ?? null,
		right: right?.inner ?? null,
	};
	return fillTemplate(webview, extensionUri, {
		isDiff: !!left && !!right,
		layers: (layer.left || layer.right) ? [layer] : [],
	});
}

function getNonce(): string {
	const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
	let s = '';
	for (let i = 0; i < 32; i++) {
		s += chars.charAt(Math.floor(Math.random() * chars.length));
	}
	return s;
}

function layerLabel(canonical: string, user?: string): string {
	return user ? `${canonical} (${user})` : canonical;
}

async function buildPcbHtml(
	webview: vscode.Webview,
	extensionUri: vscode.Uri,
	unionLayers: PcbLayer[],
	leftLayers: Map<string, string>,
	rightLayers: Map<string, string>
): Promise<string> {
	const isDiff = leftLayers.size > 0 && rightLayers.size > 0;

	const layers = unionLayers.map((ly, idx) => {
		const lSvg = leftLayers.get(ly.canonical) ?? null;
		const rSvg = rightLayers.get(ly.canonical) ?? null;
		const left = lSvg ? recolorSvg(lSvg, `l${idx}_`) : null;
		const right = rSvg ? recolorSvg(rSvg, `r${idx}_`) : null;
		return {
			label: layerLabel(ly.canonical, ly.user),
			viewBox: (left ?? right)?.viewBox ?? '0 0 1000 1000',
			left: left?.inner ?? null,
			right: right?.inner ?? null,
		};
	}).filter(l => l.left || l.right); // drop layers that rendered on neither side

	return fillTemplate(webview, extensionUri, { isDiff, layers });
}

async function fillTemplate(
	webview: vscode.Webview,
	extensionUri: vscode.Uri,
	data: unknown
): Promise<string> {
	const mediaUri = (file: string) =>
		webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', file));
	const templateUri = vscode.Uri.joinPath(extensionUri, 'media', 'viewer.html');
	const template = Buffer.from(await vscode.workspace.fs.readFile(templateUri)).toString('utf8');
	const dataJson = JSON.stringify(data).replace(/</g, '\\u003c');
	return template
		.replace(/\$\{cspSource\}/g, webview.cspSource)
		.replace(/\$\{nonce\}/g, getNonce())
		.replace(/\$\{stylesUri\}/g, mediaUri('viewer.css').toString())
		.replace(/\$\{scriptUri\}/g, mediaUri('viewer.js').toString())
		.replace(/\$\{dataJson\}/g, dataJson);
}

class KicadSchViewerProvider implements vscode.CustomReadonlyEditorProvider {
	constructor(private readonly extensionUri: vscode.Uri) { }

	openCustomDocument(uri: vscode.Uri): vscode.CustomDocument {
		return { uri, dispose: () => { /* no-op */ } };
	}

	private webviewOptions(): vscode.WebviewOptions {
		return {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')],
		};
	}

	async resolveCustomEditor(
		document: vscode.CustomDocument,
		webviewPanel: vscode.WebviewPanel
	): Promise<void> {
		webviewPanel.webview.options = this.webviewOptions();
		try {
			const svg = await renderSchToSvg(document.uri);
			const layer = recolorSvg(svg, 's_');
			webviewPanel.webview.html = await buildSchematicHtml(
				webviewPanel.webview, this.extensionUri, layer, null
			);
		} catch (err: any) {
			webviewPanel.webview.html = buildErrorHtml(String(err?.message || err));
		}
	}

	async resolveCustomEditorInlineDiff(
		documents: vscode.CustomEditorDiffDocuments<vscode.CustomDocument>,
		webviewPanel: vscode.WebviewPanel
	): Promise<void> {
		webviewPanel.webview.options = this.webviewOptions();
		try {
			const [leftSvg, rightSvg] = await Promise.all([
				renderSchToSvg(documents.original.uri),
				renderSchToSvg(documents.modified.uri),
			]);

			const left = recolorSvg(leftSvg, 'l_');
			const right = recolorSvg(rightSvg, 'r_');

			webviewPanel.webview.html = await buildSchematicHtml(
				webviewPanel.webview, this.extensionUri, left, right
			);
		} catch (err: any) {
			webviewPanel.webview.html = buildErrorHtml(String(err?.message || err));
		}
	}
}

/**
 * Compute the union of layers across two revisions. Ordering follows the
 * modified side first (newer layer order), then any layers only in the
 * original, appended in their original order. For the user-facing name, the
 * modified (newer) side's user name wins when the two differ.
 */
function unionPcbLayers(originalLayers: PcbLayer[], modifiedLayers: PcbLayer[]): PcbLayer[] {
	const userByCanonical = new Map<string, string | undefined>();

	for (const ly of originalLayers.concat(modifiedLayers))
		userByCanonical.set(ly.canonical, ly.user);

	const order: string[] = [];
	const seen = new Set<string>();
	for (const ly of modifiedLayers.concat(originalLayers))
		if (!seen.has(ly.canonical)) {
			seen.add(ly.canonical);
			order.push(ly.canonical);
		}

	return order.map(canonical => ({ canonical, user: userByCanonical.get(canonical) }));
}

class KicadPcbViewerProvider implements vscode.CustomReadonlyEditorProvider {
	constructor(private readonly extensionUri: vscode.Uri) { }

	openCustomDocument(uri: vscode.Uri): vscode.CustomDocument {
		return { uri, dispose: () => { } };
	}

	private webviewOptions(): vscode.WebviewOptions {
		return {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')],
		};
	}

	private async readText(uri: vscode.Uri): Promise<string> {
		return Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
	}

	// Single .kicad_pcb: render all its layers, present with the layer dropdown.
	async resolveCustomEditor(
		document: vscode.CustomDocument,
		webviewPanel: vscode.WebviewPanel
	): Promise<void> {
		webviewPanel.webview.options = this.webviewOptions();
		try {
			const text = await this.readText(document.uri);
			const layers = parsePcbLayers(text);
			const rendered = await renderPcbLayers(document.uri, layers);
			webviewPanel.webview.html = await buildPcbHtml(
				webviewPanel.webview, this.extensionUri, layers, rendered, new Map()
			);
		} catch (err: any) {
			webviewPanel.webview.html = buildErrorHtml(String(err?.message || err));
		}
	}

	async resolveCustomEditorInlineDiff(
		documents: vscode.CustomEditorDiffDocuments<vscode.CustomDocument>,
		webviewPanel: vscode.WebviewPanel
	): Promise<void> {
		webviewPanel.webview.options = this.webviewOptions();
		try {
			const [origText, modText] = await Promise.all([
				this.readText(documents.original.uri),
				this.readText(documents.modified.uri),
			]);
			const origLayers = parsePcbLayers(origText);
			const modLayers = parsePcbLayers(modText);
			const union = unionPcbLayers(origLayers, modLayers);

			const [leftRendered, rightRendered] = await Promise.all([
				renderPcbLayers(documents.original.uri, origLayers),
				renderPcbLayers(documents.modified.uri, modLayers),
			]);

			webviewPanel.webview.html = await buildPcbHtml(
				webviewPanel.webview, this.extensionUri, union, leftRendered, rightRendered
			);
		} catch (err: any) {
			webviewPanel.webview.html = buildErrorHtml(String(err?.message || err));
		}
	}
}

export function activate(context: vscode.ExtensionContext): void {
	context.subscriptions.push(log());
	context.subscriptions.push(
		vscode.window.registerCustomEditorProvider(
			SCH_VIEW_TYPE,
			new KicadSchViewerProvider(context.extensionUri),
			{ supportsMultipleEditorsPerDocument: true }
		)
	);
	context.subscriptions.push(
		vscode.window.registerCustomEditorProvider(
			PCB_VIEW_TYPE,
			new KicadPcbViewerProvider(context.extensionUri),
			{ supportsMultipleEditorsPerDocument: true }
		)
	);
}

export function deactivate(): void { }
