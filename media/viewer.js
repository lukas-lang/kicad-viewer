(function () {
	var data;
	try {
		data = JSON.parse(document.getElementById('viewer-data').textContent);
	} catch (e) {
		document.getElementById('stage').textContent = 'Failed to parse viewer data.';
		return;
	}

	var SVGNS = 'http://www.w3.org/2000/svg';
	var stage = document.getElementById('stage');

	function parseViewBox(str) {
		var p = (str || '').trim().split(/[\s,]+/).map(Number);
		if (p.length === 4 && p.every(function (n) { return isFinite(n); }) && p[2] > 0 && p[3] > 0)
			return { x: p[0], y: p[1], w: p[2], h: p[3] };

		return { x: 0, y: 0, w: 1000, h: 1000 };
	}

	function blendStyles(theme, mode, view) {
		var bg = (theme === 'dark') ? 'rgb(44,44,44)' : 'rgb(255,255,255)';
		var L = '', R = '', sceneExtra = '';

		var ink = (theme === 'dark') ? 'rgb(128,128,128)' : 'rgb(34,34,34)';

		if (view === 'left')
			return { bg: bg, scene: '', left: `color:${ink};`, right: 'display:none;' };

		if (view === 'right')
			return { bg: bg, scene: '', left: 'display:none;', right: `color:${ink};` };

		if (view === 'single')
			return { bg: bg, scene: '', left: `color:${ink};`, right: `color:${ink};` };


		if (theme === 'light') {
			sceneExtra = 'isolation:isolate;';
			if (mode === 'blend') {
				L = 'color:rgb(200,0,0); mix-blend-mode:screen;';
				R = 'color:rgb(0,200,200); mix-blend-mode:screen;';
			} else if (mode === 'overlay') {
				L = 'color:rgb(220,40,40); mix-blend-mode:normal;';
				R = 'color:rgb(0,180,200); mix-blend-mode:normal;';
			} else { // diff
				L = 'color:rgb(255,0,0); mix-blend-mode:screen;';
				R = 'color:rgb(0,255,255); mix-blend-mode:screen;';
			}
		} else { // dark
			if (mode === 'overlay') {
				L = 'color:rgb(180,30,30); mix-blend-mode:normal;';
				R = 'color:rgb(30,180,180); mix-blend-mode:normal;';
			} else {
				sceneExtra = 'mix-blend-mode:difference;';
				if (mode === 'blend') {
					L = 'color:rgb(255,128,128); mix-blend-mode:multiply;';
					R = 'color:rgb(128,255,255); mix-blend-mode:multiply;';
				} else { // diff
					L = 'color:rgb(255,88,88); mix-blend-mode:multiply;';
					R = 'color:rgb(88,255,255); mix-blend-mode:multiply;';
				}
			}
		}
		return { bg: bg, scene: sceneExtra, left: L, right: R };
	}

	/* Build a standalone SVG document that can be embedded into an img.
	* `region` is the board-coordinate rectangle to render { x, y, w, h }; the
	* SVG is rasterized at pxW x pxH pixels (caller sizes these to the region's
	* aspect so nothing is letterboxed). Rendering only the visible-plus-margin
	* region — rather than the whole board — keeps the raster small when zoomed
	* or panned into a corner.
	*/
	function buildSceneSvg(region, leftInner, rightInner, theme, mode, view, pxW, pxH) {
		var s = blendStyles(theme, mode, view);

		var style =
			`#bg{fill:${s.bg};}` +
			`#scene{${s.scene}}` +
			`.layer{color:rgb(0,0,0);}` +
			(s.left ? `#layer-left{${s.left}}` : '') +
			(s.right ? `#layer-right{${s.right}}` : '');

		var left = leftInner && s.left.indexOf('display:none') < 0
			? `<g id="layer-left" class="layer">${leftInner}</g>`
			: '';
		var right = rightInner && s.right.indexOf('display:none') < 0
			? `<g id="layer-right" class="layer">${rightInner}</g>`
			: '';

		var svg =
			`<svg xmlns="${SVGNS}" xmlns:xlink="http://www.w3.org/1999/xlink" ` +
			`width="${pxW}" height="${pxH}" ` +
			`viewBox="${region.x} ${region.y} ${region.w} ${region.h}" ` +
			`preserveAspectRatio="none">` +
			`<style>${style}</style>` +
			`<rect id="bg" x="${region.x}" y="${region.y}" width="${region.w}" height="${region.h}"/>` +
			`<g id="scene">${left}${right}</g>` +
			'</svg>';

		return svg;
	}

	/* ── Pan / zoom model ──────────────────────────────────────────────────────
	* The scene is a single <img> of the flattened SVG (blend baked). An SVG
	* <img> is rasterized at its rendered (CSS) size; a CSS transform:scale()
	* just magnifies that raster (blurs). So crispness is driven by the image's
	* CSS size, and we deliberately keep that size at ~2x the displayed size:
	*
	*   on-screen viewScale = gk * cssScale       (gk = live transform scale)
	*   idle invariant:      gk = 0.5,  cssScale = 2 * viewScale
	*
	* i.e. the image is rendered at 2x the displayed size and a steady scale(0.5)
	* brings it back. That 2x headroom means zooming in can grow gk from 0.5 up
	* to 1.0 before the raster runs out. Interactive zoom only changes gk. Re-
	* rastering (reset cssScale = 2*view, * gk = 0.5) is triggered when the 
	* gesture settles, and immediately when gk leaves [0.25, 1.0] — i.e. you've 
	* zoomed past 2x (would blur) or below 0.5x (image far larger than needed).
	*
	* transform = scale(gk) translate(tx,ty) [origin 0,0]
	*/
	//   content u (0..logicalW) -> screen x = gk * (tx + u*cssScale)
	var cssScale = 1;          // content -> image-CSS-px (the rendered size)
	var gk = 0.5;              // live transform scale (idle 0.5)
	var tx = 0, ty = 0;        // translate, inside the scale (see transform above)
	var logicalW = 3000, logicalH = 1500;
	var scene = null;
	var viewport = null;
	var rafPending = false, dirty = false;
	var bakeTimer = null;

	const BASE_TARGET = 3000;
	const IDLE_GK = 0.5;
	const GK_MAX = 1.0;
	const GK_MIN = 0.25;

	function viewScale() { return gk * cssScale; }

	function applyTransform() {
		// The image now covers the windowed sub-region starting at curWindow.{x,y}
		// (logical px), so its local origin is offset from the board origin by
		// curWindow.{x,y}*cssScale. Adding that keeps the same content under the
		// same screen pixel as the full-board mapping would.
		var ox = curWindow ? curWindow.x * cssScale : 0;
		var oy = curWindow ? curWindow.y * cssScale : 0;
		viewport.style.transform =
			`scale(${gk}) translate(${tx + ox}px,${ty + oy}px)`;
	}

	function commitFrame() {
		rafPending = false;
		if (dirty && viewport) {
			dirty = false;
			applyTransform();
		}
	}

	function markDirty() {
		dirty = true;
		if (!rafPending) {
			rafPending = true;
			requestAnimationFrame(commitFrame);
		}
	}

	// Re-raster: rebuild the image so cssScale = 2 * current viewScale and gk
	// returns to 0.5, keeping the on-screen mapping identical. This both sharpens
	// (after zoom-in) and shrinks the image again (after zoom-out).
	function reraster() {
		bakeTimer = null;
		if (!curLayer)
			return;

		var vs = viewScale();

		var rect = stage.getBoundingClientRect();
		var ax = rect.width / 2, ay = rect.height / 2;
		var u = ax / gk / cssScale - tx / cssScale;
		var v = ay / gk / cssScale - ty / cssScale;
		var newCss = 2 * vs;
		var newGk = IDLE_GK;

		cssScale = newCss; gk = newGk;
		tx = ax / gk - u * cssScale;
		ty = ay / gk - v * cssScale;

		rerender(true);
	}

	function scheduleBake() {
		if (bakeTimer)
			clearTimeout(bakeTimer);

		bakeTimer = setTimeout(reraster, 200);
	}

	// Reset zoom so the board fits the stage and is centered (idle gk = 0.5).
	function fitToStage() {
		var rect = stage.getBoundingClientRect();
		var W = rect.width || 1;
		var H = rect.height || 1;

		var vs = Math.min(W / logicalW, H / logicalH);
		gk = IDLE_GK; cssScale = 2 * vs;

		var dispW = logicalW * vs;
		var dispH = logicalH * vs;

		tx = ((W - dispW) / 2) / gk;
		ty = ((H - dispH) / 2) / gk;
	}


	var curTheme = 'light', curMode = 'blend', curView = 'combined';
	var curLayer = null; // { viewBox, left, right }
	var initialised = false;
	var suspendRerender = false;

	/* Spatial windowing: when zoomed/panned so only part of the board is visible,
	* rasterize just the visible region plus a 100% margin on every side (so the
	* rendered window is ~3x the visible extent in each axis). Panning only moves
	* the transform until the margin is used up, then we re-window. `curWindow`
	* is the board-coordinate rectangle currently rendered (logical px space).
	*/
	var curWindow = null;            // { x, y, w, h } in logical px, or null = whole board
	const MARGIN = 1;              // 100% of the visible extent on each side
	const REWINDOW_FRAC = 0.8;      // re-window once the pan eats 80% of a margin


	function contentX(sx) { return sx / gk / cssScale - tx / cssScale; }
	function contentY(sy) { return sy / gk / cssScale - ty / cssScale; }

	// Compute the window to render: visible region + margin on each side, clamped to the board
	function computeWindow() {
		var rect = stage.getBoundingClientRect();
		var W = rect.width || 1, H = rect.height || 1;
		var uL = contentX(0), uR = contentX(W);
		var vT = contentY(0), vB = contentY(H);
		var visW = uR - uL, visH = vB - vT;

		var windowable = (visW < logicalW * 0.9) || (visH < logicalH * 0.9);
		if (!windowable)
			return {
				x: 0, y: 0, w: logicalW, h: logicalH,
				clampL: true, clampT: true, clampR: true, clampB: true
			};

		var x = uL - MARGIN * visW, y = vT - MARGIN * visH;
		var w = visW * (1 + 2 * MARGIN), h = visH * (1 + 2 * MARGIN);

		var clampL = false, clampT = false, clampR = false, clampB = false;
		if (x < 0) {
			w += x;
			x = 0;
			clampL = true;
		}
		if (y < 0) {
			h += y;
			y = 0;
			clampT = true;
		}
		if (x + w > logicalW) {
			w = logicalW - x;
			clampR = true;
		}
		if (y + h > logicalH) {
			h = logicalH - y;
			clampB = true;
		}
		return {
			x: x, y: y, w: w, h: h,
			clampL: clampL, clampT: clampT, clampR: clampR, clampB: clampB
		};
	}

	/* Fraction (0..1) of the available margin the current view has consumed on
	* the worst non-clamped side. 0 = centered, 1 = a visible edge has reached a
	* window edge. Sides clamped to the board edge are ignored (no spare margin
	* there, and you can't pan into content that doesn't exist).
	*/
	function windowBufferUsed() {
		if (!curWindow) return 0;
		var rect = stage.getBoundingClientRect();
		var W = rect.width || 1, H = rect.height || 1;
		var uL = contentX(0), uR = contentX(W);
		var vT = contentY(0), vB = contentY(H);
		var visW = uR - uL, visH = vB - vT;
		var marginX = MARGIN * visW, marginY = MARGIN * visH;

		var used = 0;
		if (!curWindow.clampL)
			used = Math.max(used, 1 - (uL - curWindow.x) / marginX);
		if (!curWindow.clampR)
			used = Math.max(used, 1 - ((curWindow.x + curWindow.w) - uR) / marginX);
		if (!curWindow.clampT)
			used = Math.max(used, 1 - (vT - curWindow.y) / marginY);
		if (!curWindow.clampB)
			used = Math.max(used, 1 - ((curWindow.y + curWindow.h) - vB) / marginY);
		return used;
	}

	function maybeRerender() {
		if (initialised && !suspendRerender)
			rerender(true);
	}

	function buildImg(svgString, cssW, cssH) {
		var img = new Image();
		img.id = 'scene';
		img.draggable = false;
		img.decoding = 'sync';

		img.style.width = cssW + 'px';
		img.style.height = cssH + 'px';
		img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgString);
		return img;
	}


	function rerender(preserveView) {
		if (!curLayer)
			return;
		if (!viewport) {
			viewport = document.createElement('div');
			viewport.id = 'viewport';
			stage.appendChild(viewport);
		}
		var box = parseViewBox(curLayer.viewBox);
		var aspect = box.w / box.h;
		logicalW = aspect >= 1 ? BASE_TARGET : Math.round(BASE_TARGET * aspect);
		logicalH = aspect >= 1 ? Math.round(BASE_TARGET / aspect) : BASE_TARGET;

		if (!preserveView)
			fitToStage();


		curWindow = computeWindow();

		// Map the logical-px window into the board's own coordinate units for the SVG viewBox (logicalW maps to box.w).
		var sx = box.w / logicalW, sy = box.h / logicalH;
		var region = {
			x: box.x + curWindow.x * sx,
			y: box.y + curWindow.y * sy,
			w: curWindow.w * sx,
			h: curWindow.h * sy
		};

		// CSS size of the windowed image, and its raster resolution (x dpr).
		var cssW = Math.max(1, Math.round(curWindow.w * cssScale));
		var cssH = Math.max(1, Math.round(curWindow.h * cssScale));
		var dpr = window.devicePixelRatio || 1;
		var pxW = Math.max(1, Math.min(16384, Math.round(cssW * dpr)));
		var pxH = Math.max(1, Math.min(16384, Math.round(cssH * dpr)));

		var svgString = buildSceneSvg(
			region, curLayer.left, curLayer.right,
			curTheme, curMode, curView, pxW, pxH
		);

		var img = buildImg(svgString, cssW, cssH);
		viewport.style.width = cssW + 'px';
		viewport.style.height = cssH + 'px';
		if (scene)
			viewport.replaceChild(img, scene);
		else
			viewport.appendChild(img);
		scene = img;
		applyTransform();
	}


	function renderScene(viewBox, leftInner, rightInner, preserveView) {
		curLayer = { viewBox: viewBox, left: leftInner, right: rightInner };
		rerender(preserveView);
	}

	document.body.setAttribute('data-diff', data.isDiff ? '1' : '0');

	// Theme: default to following the VS Code theme, then allow manual toggle.
	function detectVsCodeTheme() {
		var cl = document.body.classList;
		if (cl.contains('vscode-light') || cl.contains('vscode-high-contrast-light'))
			return 'light';
		if (cl.contains('vscode-dark') || cl.contains('vscode-high-contrast'))
			return 'dark';

		return 'light';
	}

	function setTheme(theme) {
		document.body.classList.remove('theme-light', 'theme-dark');
		document.body.classList.add('theme-' + theme);
		curTheme = theme;
		if (initialised)
			updateLegend();
		maybeRerender();
	}
	var theme = detectVsCodeTheme();
	setTheme(theme);

	var themeToggle = document.getElementById('theme-toggle');
	if (themeToggle) {
		themeToggle.addEventListener('click', function () {
			theme = (theme === 'dark') ? 'light' : 'dark';
			setTheme(theme);
		});
	}


	var swOld = document.getElementById('sw-old');
	var swNew = document.getElementById('sw-new');
	var swSame = document.getElementById('sw-same');
	var lblOld = document.getElementById('lbl-old');
	var lblNew = document.getElementById('lbl-new');
	var rowSame = document.getElementById('row-same');
	function updateLegend() {
		var palettes = {
			light: {
				blend: { old: 'rgb(200,0,0)', neu: 'rgb(0,200,200)', same: 'rgb(200,200,200)' },
				overlay: { old: 'rgb(220,40,40)', neu: 'rgb(0,180,200)', same: 'rgb(0,180,200)' },
				diff: { old: 'rgb(255,0,0)', neu: 'rgb(0,255,255)', same: 'rgb(235,235,235)' }
			},
			dark: {
				blend: { old: 'rgb(255,128,128)', neu: 'rgb(128,255,255)', same: 'rgb(150,150,150)' },
				overlay: { old: 'rgb(180,30,30)', neu: 'rgb(30,180,180)', same: 'rgb(30,180,180)' },
				diff: { old: 'rgb(255,88,88)', neu: 'rgb(88,255,255)', same: 'rgb(44,44,44)' }
			}
		};

		var palette = palettes[curTheme][curMode];
		if (swOld)
			swOld.style.background = palette.old;
		if (swNew)
			swNew.style.background = palette.neu;
		if (swSame)
			swSame.style.background = palette.same;


		var overlay = (curMode === 'overlay');
		if (rowSame)
			rowSame.style.display = overlay ? 'none' : '';
		if (lblOld)
			lblOld.textContent = overlay ? 'Old' : 'Old (removed)';
		if (lblNew)
			lblNew.textContent = overlay ? 'New' : 'New (added)';
	}

	var viewSelect = document.getElementById('view');
	var viewLocked = document.getElementById('view-locked');
	function applyView(view) {
		document.body.classList.remove('view-combined', 'view-left', 'view-right', 'view-single');
		document.body.classList.add('view-' + view);
		curView = view;
		maybeRerender();
	}

	function refreshView() {
		if (document.body.classList.contains('locked')) {
			applyView(viewLocked.value);
		} else {
			applyView(viewSelect ? viewSelect.value : 'combined');
		}
	}
	if (viewSelect) {
		viewSelect.value = 'combined';
		viewSelect.addEventListener('change', refreshView);
	}

	var modeSelect = document.getElementById('mode');
	function setMode(mode) {
		document.body.classList.remove('mode-blend', 'mode-diff', 'mode-overlay');
		document.body.classList.add('mode-' + mode);
		curMode = mode;
		updateLegend();
		maybeRerender();
	}
	setMode('blend');
	if (modeSelect) {
		modeSelect.value = 'blend';
		modeSelect.addEventListener('change', function () { setMode(modeSelect.value); });
	}

	function showLayer(layer, preserveView) {
		var hasLeft = !!layer.left, hasRight = !!layer.right;

		suspendRerender = true;
		if (!data.isDiff) {
			document.body.classList.remove('locked');
			applyView('single');
		} else if (!(hasLeft && hasRight)) {
			viewLocked.value = hasLeft ? 'left' : 'right';
			document.body.classList.add('locked');
			refreshView();
		} else {
			document.body.classList.remove('locked');
			refreshView();
		}
		suspendRerender = false;
		renderScene(layer.viewBox, layer.left, layer.right, preserveView);
	}

	var layers = data.layers || [];
	var layerSelect = document.getElementById('layer');

	document.body.classList.toggle('has-layers', layers.length > 1);

	layers.forEach(function (ly, i) {
		var opt = document.createElement('option');
		opt.value = String(i);
		opt.textContent = ly.label || 'Layer ' + (i + 1);
		layerSelect.appendChild(opt);
	});

	if (layers.length) {
		layerSelect.value = '0';
		layerSelect.addEventListener('change', function () {
			showLayer(layers[parseInt(layerSelect.value, 10)] || layers[0], true);
		});
		showLayer(layers[0], false);
	} else {
		renderScene('0 0 1000 1000', null, null);
	}

	initialised = true;
	updateLegend();

	stage.addEventListener('dragstart', function (e) { e.preventDefault(); });


	stage.addEventListener('wheel', function (e) {
		e.preventDefault();
		if (!viewport)
			return;
		var rect = stage.getBoundingClientRect();
		var px = e.clientX - rect.left, py = e.clientY - rect.top;
		var factor = Math.exp(-e.deltaY * 0.0015);

		var u = px / gk / cssScale - tx / cssScale;
		var v = py / gk / cssScale - ty / cssScale;
		var newGk = gk * factor;
		gk = newGk;
		tx = px / gk - u * cssScale;
		ty = py / gk - v * cssScale;
		markDirty();

		if (gk > GK_MAX || gk < GK_MIN) {
			if (bakeTimer) {
				clearTimeout(bakeTimer);
				bakeTimer = null;
			}
			reraster();
		} else {
			scheduleBake();
		}
	}, { passive: false });


	var panTimer = null;
	function scheduleRewindow() {
		if (panTimer)
			clearTimeout(panTimer);
		panTimer = setTimeout(function () {
			panTimer = null;
			rerender(true);
		}, 200);
	}

	var dragging = false, lastX = 0, lastY = 0;
	stage.addEventListener('pointerdown', function (e) {
		dragging = true;
		lastX = e.clientX;
		lastY = e.clientY;
		stage.classList.add('panning');
		stage.setPointerCapture(e.pointerId);
	});
	stage.addEventListener('pointermove', function (e) {
		if (!dragging || !viewport) { return; }
		// Pan: tx/ty live inside scale(gk), so divide the screen delta by gk.
		tx += (e.clientX - lastX) / gk;
		ty += (e.clientY - lastY) / gk;
		lastX = e.clientX;
		lastY = e.clientY;
		markDirty();


		if (curWindow && windowBufferUsed() >= REWINDOW_FRAC) {
			if (panTimer) { clearTimeout(panTimer); panTimer = null; }
			rerender(true);
		} else {
			scheduleRewindow();
		}
	});
	function endDrag() {
		if (!dragging)
			return;
		dragging = false;
		stage.classList.remove('panning');
		scheduleRewindow();
	}
	stage.addEventListener('pointerup', endDrag);
	stage.addEventListener('pointercancel', endDrag);
	stage.addEventListener('dblclick', function () {
		if (bakeTimer) {
			clearTimeout(bakeTimer);
			bakeTimer = null;
		}
		if (panTimer) {
			clearTimeout(panTimer);
			panTimer = null;
		}
		fitToStage();
		rerender(true);
	});
})();
