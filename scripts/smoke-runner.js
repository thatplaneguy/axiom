'use strict';

/**
 * End-to-end smoke test. Runs inside the Electron main process with a hidden
 * window (SMOKE_TEST=1), drives the real renderer through its window.__annotator
 * hooks + synthetic pointer events, and verifies export round-trips.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { BrowserWindow, Menu } = require('electron');
const { PDFDocument, PDFName, StandardFonts, rgb, degrees } = require('@cantoo/pdf-lib');

const ROOT = path.resolve(__dirname, '..');
const ARTIFACT_DIR = path.join(ROOT, '.smoke');
const A4 = { width: 595.28, height: 841.89 };

// Editable annotations are stored in a sidecar next to the unmodified base PDF.
const inkPathFor = (id) => path.join(ROOT, '.smoke', 'data', 'library', `${id}.ink.json`);
const readInk = (id) => {
  try {
    return JSON.parse(fs.readFileSync(inkPathFor(id), 'utf8'));
  } catch (_) {
    return null;
  }
};
const inkCountsOf = (ink) => {
  const out = {};
  if (ink && ink.strokes && typeof ink.strokes === 'object') {
    for (const [k, v] of Object.entries(ink.strokes)) if (Array.isArray(v)) out[k] = v.length;
  }
  return out;
};
const fillCountIn = (text) => (text.match(/\nh\nf\n/g) || []).length;

// Concatenated (decoded) content streams of a page, as a latin1 string.
function pageContentText(doc, pageIndex) {
  const page = doc.getPage(pageIndex);
  const raw = page.node.Contents();
  const looked = raw ? doc.context.lookup(raw) : null;
  const refs = looked && typeof looked.asArray === 'function' ? looked.asArray() : raw ? [raw] : [];
  let out = '';
  for (const ref of refs) {
    const stream = doc.context.lookup(ref);
    if (!stream || !stream.contents) continue;
    let bytes = Buffer.from(stream.contents);
    try {
      const filter = stream.dict && stream.dict.get(PDFName.of('Filter'));
      if (filter && /FlateDecode/.test(filter.toString())) bytes = zlib.inflateSync(bytes);
    } catch (_) {}
    out += bytes.toString('latin1') + '\n';
  }
  return out;
}

// Stroke widths (`w` operator) used in a page's content stream.
function strokeWidthsIn(text) {
  const widths = [];
  const re = /(?:^|\s)(-?\d*\.?\d+)\s+w(?=\s|$)/g;
  let m;
  while ((m = re.exec(text))) widths.push(Number(m[1]));
  return widths;
}

// Hand-drawn test shapes, expressed as page fractions (x/595.28, y/841.89).
function wobbleFrac(fn, n, amp, seed) {
  const pts = [];
  let s = seed || 7;
  const rnd = () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647;
  };
  for (let i = 0; i <= n; i++) {
    const p = fn(i / n);
    pts.push({
      x: +((p.x + (rnd() - 0.5) * amp) / A4.width).toFixed(5),
      y: +((p.y + (rnd() - 0.5) * amp) / A4.height).toFixed(5),
    });
  }
  return pts;
}

function polylineFrac(points, stepsPerEdge) {
  const out = [];
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    for (let k = 0; k < stepsPerEdge; k++) {
      const t = k / stepsPerEdge;
      out.push({ x: (a.x + (b.x - a.x) * t) / A4.width, y: (a.y + (b.y - a.y) * t) / A4.height });
    }
  }
  const last = points[points.length - 1];
  out.push({ x: last.x / A4.width, y: last.y / A4.height });
  return out;
}

// A dense zigzag (back-and-forth "scribble") laid over a rectangle in page
// fractions. `passes` horizontal rows are joined by short vertical hops.
function makeScribbleFrac(x1, x2, y1, y2, passes, stepsPerPass) {
  const pts = [];
  const steps = stepsPerPass || 16;
  for (let row = 0; row < passes; row++) {
    const yy = y1 + ((y2 - y1) * row) / (passes - 1);
    for (let i = 0; i <= steps; i++) {
      const f = i / steps;
      const xx = row % 2 === 0 ? x1 + (x2 - x1) * f : x2 - (x2 - x1) * f;
      pts.push({ x: xx, y: yy + (Math.sin(f * Math.PI) * 4) / A4.height });
    }
  }
  // Close the zigzag with a return hop so the last row connects back.
  return pts;
}

async function makeTestPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const W = 595.28;
  const H = 841.89;
  const ink = rgb(0.08, 0.1, 0.14);
  const muted = rgb(0.38, 0.42, 0.48);
  const line = rgb(0.8, 0.83, 0.87);

  for (let p = 1; p <= 3; p++) {
    const page = doc.addPage([W, H]);
    // Page 3 is rotated to exercise the viewport-transform math in export.
    if (p === 3) page.setRotation(degrees(90));
    page.drawText('Physics Practice Paper', { x: 50, y: H - 68, size: 20, font: bold, color: ink });
    page.drawText(`Page ${p} of 3  -  Answer all questions in the spaces provided.`, {
      x: 50,
      y: H - 92,
      size: 10,
      font,
      color: muted,
    });
    page.drawLine({
      start: { x: 50, y: H - 106 },
      end: { x: W - 50, y: H - 106 },
      thickness: 1,
      color: rgb(0.72, 0.76, 0.82),
    });

    let y = H - 148;
    for (let q = 1; q <= 2; q++) {
      page.drawText(`${q}.  A student investigates a circuit with a variable resistor.`, {
        x: 50,
        y,
        size: 12,
        font: bold,
        color: ink,
      });
      y -= 18;
      page.drawText('Explain how the results change when the resistance is increased.', {
        x: 50,
        y,
        size: 10.5,
        font,
        color: ink,
      });
      y -= 24;
      for (let l = 0; l < 6; l++) {
        page.drawLine({ start: { x: 50, y }, end: { x: W - 50, y }, thickness: 0.6, color: line });
        y -= 24;
      }
      y -= 14;
      page.drawRectangle({
        x: 385,
        y: y - 2,
        width: 160,
        height: 42,
        borderColor: rgb(0.6, 0.65, 0.72),
        borderWidth: 0.8,
      });
      page.drawText('Answer box', { x: 393, y: y + 27, size: 8.5, font, color: muted });
      y -= 58;
    }
    page.drawText(`Page ${p}`, { x: W / 2 - 12, y: 30, size: 9, font, color: muted });
  }
  return doc.save();
}

// These functions are stringified and executed inside the renderer.
function pageDrawStroke(opts) {
  const { pageNum, points, pointerId, pointerType } = opts;
  const canvas = document.querySelector('.page[data-page="' + pageNum + '"] .ink-layer');
  if (!canvas) return { error: 'No ink canvas for page ' + pageNum };
  const r = canvas.getBoundingClientRect();
  const make = (type, pt, buttons) =>
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      pointerId,
      pointerType,
      isPrimary: true,
      button: 0,
      buttons,
      pressure: pt.p == null ? 0.5 : pt.p,
      clientX: r.left + r.width * pt.x,
      clientY: r.top + r.height * pt.y,
    });
  canvas.dispatchEvent(make('pointerdown', points[0], 1));
  for (let i = 1; i < points.length; i++) canvas.dispatchEvent(make('pointermove', points[i], 1));
  const last = points[points.length - 1];
  canvas.dispatchEvent(
    new PointerEvent('pointerup', {
      bubbles: true,
      cancelable: true,
      composed: true,
      pointerId,
      pointerType,
      isPrimary: true,
      button: 0,
      buttons: 0,
      pressure: 0,
      clientX: r.left + r.width * last.x,
      clientY: r.top + r.height * last.y,
    })
  );
  return {
    rect: { left: r.left, top: r.top, width: r.width, height: r.height },
    strokes: window.__annotator.getStrokeCount(pageNum),
  };
}

// A single eraser tap at a page-fraction position (erases on pointerdown).
function pageEraseAt(opts) {
  const { pageNum, x, y, pointerId, pointerType } = opts;
  const canvas = document.querySelector('.page[data-page="' + pageNum + '"] .ink-layer');
  if (!canvas) return { error: 'No ink canvas for page ' + pageNum };
  const r = canvas.getBoundingClientRect();
  const mk = (type, buttons) =>
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      pointerId,
      pointerType: pointerType || 'mouse',
      isPrimary: true,
      button: 0,
      buttons,
      pressure: 0.5,
      clientX: r.left + r.width * x,
      clientY: r.top + r.height * y,
    });
  canvas.dispatchEvent(mk('pointerdown', 1));
  canvas.dispatchEvent(mk('pointerup', 0));
  return { strokes: window.__annotator.getStrokeCount(pageNum) };
}

// Like pageDrawStroke, but lets the pen rest on the page for `holdMs` before
// lifting (to exercise draw-and-hold shape snapping) and can optionally move
// the pointer again after the hold (to cancel a snap). Resolves with live
// state snapshots taken at each stage.
function pageStrokeHold(opts) {
  const { pageNum, points, pointerId, pointerType, holdMs, midMs, moveAfter, settleMs, timedMoves, mid2Ms } = opts;
  const canvas = document.querySelector('.page[data-page="' + pageNum + '"] .ink-layer');
  if (!canvas) return Promise.resolve({ error: 'No ink canvas for page ' + pageNum });
  const r = canvas.getBoundingClientRect();
  const makeAt = (type, clientX, clientY, buttons, pressure) =>
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      pointerId,
      pointerType,
      isPrimary: true,
      button: 0,
      buttons,
      pressure: pressure == null ? 0.5 : pressure,
      clientX,
      clientY,
    });
  const make = (type, pt, buttons, pressure) =>
    makeAt(type, r.left + r.width * pt.x, r.top + r.height * pt.y, buttons, pressure == null ? (pt.p == null ? 0.5 : pt.p) : pressure);
  const annot = window.__annotator;
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const toastText = () => {
    const t = document.querySelector('#toast');
    return t ? t.textContent : '';
  };
  canvas.dispatchEvent(make('pointerdown', points[0], 1));
  for (let i = 1; i < points.length; i++) canvas.dispatchEvent(make('pointermove', points[i], 1));
  const last = points[points.length - 1];
  const out = {
    liveStart: annot.getLiveState(),
    liveMidHold: null,
    liveMid2: null,
    liveAfterHold: null,
    liveAfterMove: null,
    liveAfterCancel: null,
    timedSnaps: [],
  };
  return (async () => {
    if (midMs != null) {
      setTimeout(() => {
        out.liveMidHold = annot.getLiveState();
      }, midMs);
    }
    if (mid2Ms != null) {
      setTimeout(() => {
        out.liveMid2 = annot.getLiveState();
      }, mid2Ms);
    }
    if (Array.isArray(timedMoves)) {
      for (const mv of timedMoves) {
        setTimeout(() => {
          const sx = r.left + r.width * last.x + (mv.dx || 0);
          const sy = r.top + r.height * last.y + (mv.dy || 0);
          canvas.dispatchEvent(makeAt('pointermove', sx, sy, 1));
          out.timedSnaps.push({ at: mv.at, live: annot.getLiveState(), toast: toastText() });
        }, mv.at);
      }
    }
    await wait(holdMs == null ? 780 : holdMs);
    out.liveAfterHold = annot.getLiveState();
    out.toastAfterHold = toastText();
    let release = points[points.length - 1];
    if (moveAfter) {
      await wait(20);
      canvas.dispatchEvent(make('pointermove', moveAfter, 1));
      out.liveAfterMove = annot.getLiveState();
      if (settleMs) await wait(settleMs);
      out.liveAfterCancel = annot.getLiveState();
      release = moveAfter;
    }
    canvas.dispatchEvent(make('pointerup', release, 0, 0));
    out.after = {
      drawing: annot.isDrawing(),
      strokes: annot.getStrokeCount(pageNum),
      live: annot.getLiveState(),
    };
    return out;
  })();
}

// Draws a pointer stroke with real gaps between samples (letting the live
// preview rAF paint a 2-point frame before more samples arrive), then reports
// both the live-preview ink and the committed overlay-canvas ink along the
// path so the test catches stale live/cached outlines surviving pen-up.
function pageTimedStroke(opts) {
  const { pageNum, points, pointerId, pointerType, sampleFractions } = opts;
  const canvas = document.querySelector('.page[data-page="' + pageNum + '"] .ink-layer');
  if (!canvas) return Promise.resolve({ error: 'No ink canvas for page ' + pageNum });
  const r = canvas.getBoundingClientRect();
  const make = (type, pt, buttons, pressure) =>
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      pointerId,
      pointerType,
      isPrimary: true,
      button: 0,
      buttons,
      pressure: pressure == null ? (pt.p == null ? 0.5 : pt.p) : pressure,
      clientX: r.left + r.width * pt.x,
      clientY: r.top + r.height * pt.y,
    });
  const annot = window.__annotator;
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const geom = annot.getPageGeometry(pageNum);
  const pdfW = geom ? geom.pdfWidth : 595.28;
  const pdfH = geom ? geom.pdfHeight : 841.89;
  const hitAt = (ctx, w, h, fx, fy, radius) => {
    const cx = Math.round(fx * w);
    const cy = Math.round(fy * h);
    const x0 = Math.max(0, cx - radius);
    const x1 = Math.min(w - 1, cx + radius);
    const y0 = Math.max(0, cy - radius);
    const y1 = Math.min(h - 1, cy + radius);
    if (x1 < x0 || y1 < y0) return false;
    const img = ctx.getImageData(x0, y0, x1 - x0 + 1, y1 - y0 + 1).data;
    for (let i = 3; i < img.length; i += 4) if (img[i] > 24) return true;
    return false;
  };
  const countHits = (ctx, w, h, radius, samples) => {
    let hits = 0;
    for (const s of samples) if (hitAt(ctx, w, h, s.x, s.y, radius)) hits++;
    return hits;
  };
  const overlaySamples = opts.overlaySampleFractions || sampleFractions;
  return (async () => {
    const out = { liveStart: null, liveBeforeUp: null, liveHits: 0, liveLayersBeforeUp: 0 };
    annot.setTool('pen');
    canvas.dispatchEvent(make('pointerdown', points[0], 1));
    out.liveStart = annot.getLiveState();
    await frame();
    await wait(30);
    // Critical frame: the live preview now holds exactly two points. Before
    // the fix this frame cached a 2-point outline on the in-progress stroke.
    canvas.dispatchEvent(make('pointermove', points[1], 1));
    await frame();
    await wait(30);
    for (let i = 2; i < points.length; i++) {
      canvas.dispatchEvent(make('pointermove', points[i], 1));
      await wait(7);
    }
    await frame();
    await wait(25);
    out.liveBeforeUp = annot.getLiveState();
    const liveCanvas = document.querySelector('.page[data-page="' + pageNum + '"] .live-layer');
    out.liveLayersBeforeUp = document.querySelectorAll('.page[data-page="' + pageNum + '"] .live-layer').length;
    if (liveCanvas && liveCanvas.width && liveCanvas.height) {
      out.liveHits = countHits(liveCanvas.getContext('2d'), liveCanvas.width, liveCanvas.height, 12, sampleFractions);
    }
    canvas.dispatchEvent(make('pointerup', points[points.length - 1], 0, 0));
    await wait(90);
    out.strokeCount = annot.getStrokeCount(pageNum);
    out.liveAfter = annot.getLiveState();
    out.liveLayersAfter = document.querySelectorAll('.page[data-page="' + pageNum + '"] .live-layer').length;
    const index = out.strokeCount - 1;
    const stroke = index >= 0 ? annot.getStroke(pageNum, index) : null;
    const pts = (stroke && stroke.points) || [];
    let rawBox = null;
    if (pts.length) {
      rawBox = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
      for (const p of pts) {
        rawBox.minX = Math.min(rawBox.minX, p.x);
        rawBox.maxX = Math.max(rawBox.maxX, p.x);
        rawBox.minY = Math.min(rawBox.minY, p.y);
        rawBox.maxY = Math.max(rawBox.maxY, p.y);
      }
    }
    out.strokePoints = pts.length;
    out.rawBbox = rawBox;
    const ctx = canvas.getContext('2d');
    out.hits = countHits(ctx, canvas.width, canvas.height, 12, overlaySamples);
    out.sampleCount = overlaySamples.length;
    // Full overlay alpha bounding box in PDF points (ink only; the base PDF
    // is on a separate canvas). A stale dot/arc fails this against rawBbox.
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const w = canvas.width;
    const h = canvas.height;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    const step = 3;
    for (let y = 0; y < h; y += step) {
      for (let x = 0; x < w; x += step) {
        if (img[(y * w + x) * 4 + 3] > 16) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    out.bbox =
      minX === Infinity
        ? null
        : {
            minX: (minX / w) * pdfW,
            maxX: (maxX / w) * pdfW,
            minY: (minY / h) * pdfH,
            maxY: (maxY / h) * pdfH,
          };
    return out;
  })();
}

async function run(win) {
  fs.mkdirSync(ARTIFACT_DIR, { recursive: true });

  const results = [];
  let failures = 0;
  const logs = [];
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const record = (name, ok, detail) => {
    results.push({ name, ok: !!ok, detail: detail || '' });
    if (!ok) failures++;
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  [${detail}]` : ''}`);
  };

  win.webContents.on('console-message', (...args) => {
    const details = args.find((a) => a && typeof a === 'object' && typeof a.message === 'string');
    if (details) logs.push(`[${details.level}] ${details.message}`);
    else logs.push(`[${args[1]}] ${args[2]}`);
  });
  win.webContents.on('preload-error', (_e, p, err) => logs.push(`[preload-error] ${p}: ${err}`));
  win.webContents.on('render-process-gone', (_e, details) =>
    logs.push(`[render-process-gone] ${JSON.stringify(details)}`)
  );

  const ev = async (fn, ...args) => {
    const code = `(${fn.toString()})(...${JSON.stringify(args)})`;
    try {
      return await win.webContents.executeJavaScript(code, true);
    } catch (err) {
      const snippet = fn.toString().replace(/\s+/g, ' ').slice(0, 140);
      throw new Error(`ev failed [${snippet}]: ${err && err.message ? err.message : err}`);
    }
  };

  // Waits until a page is rendered at the current zoom and the layout has
  // settled (a scrollbar appearing can trigger an automatic refit + re-render).
  const waitReady = async (pageNum, timeoutMs = 25000) => {
    await ev((n, t) => window.__annotator.waitForRender(n, t), pageNum, timeoutMs);
    await sleep(420);
    await ev((n, t) => window.__annotator.waitForRender(n, t), pageNum, timeoutMs);
  };

  // View-mode switches (presentation/fullscreen) can take a couple of
  // ResizeObserver-driven refits to settle (a scrollbar can appear or vanish
  // and change the available space). Wait for the geometry to stay identical
  // for a while and for the page to be rendered at that final zoom.
  const waitStableView = async (pageNum, timeoutMs = 12000) => {
    const started = Date.now();
    let lastSig = '';
    let since = Date.now();
    while (Date.now() - started < timeoutMs) {
      const sig = await ev((n) => {
        const vm = window.__annotator.getViewModeState();
        const g = window.__annotator.getPageGeometry(n);
        return [
          vm.zoom,
          vm.viewerWidth,
          vm.viewerHeight,
          vm.pagesWidth,
          vm.pagesHeight,
          g && g.left,
          g && g.top,
          g && g.width,
          g && g.height,
          g && g.transform,
        ].join('|');
      }, pageNum).catch(() => '');
      if (!sig || sig !== lastSig) {
        lastSig = sig;
        since = Date.now();
      } else if (Date.now() - since >= 420) {
        const ok = await ev((n) => window.__annotator.waitForRender(n, 2500).then(() => true, () => false), pageNum).catch(() => false);
        if (ok) return lastSig;
        since = Date.now();
      }
      await sleep(70);
    }
    return lastSig;
  };

  const screenshot = async (name) => {
    try {
      const image = await win.webContents.capturePage();
      const size = image.getSize();
      if (!size.width || !size.height) return null;
      fs.writeFileSync(path.join(ARTIFACT_DIR, name), image.toPNG());
      return { ...size, empty: image.isEmpty() };
    } catch (err) {
      logs.push(`[screenshot ${name}] ${err.message}`);
      return null;
    }
  };

  console.log('\n[smoke] starting');

  // 1. Wait for the renderer to finish initialising.
  let ready = false;
  for (let i = 0; i < 150; i++) {
    ready = await win.webContents.executeJavaScript('!!window.__APP_READY__', true).catch(() => false);
    if (ready) break;
    await sleep(100);
  }
  record('app initialises (window.__APP_READY__)', ready === true);
  if (!ready) {
    console.log('Renderer logs:', logs.slice(-30).join('\n'));
    return 1;
  }

  let ui = await ev(() => window.__annotator.getToolbarState());
  record(
    'starts on the home library screen with no document open',
    ui.homeVisible === true && ui.exportDisabled === true && ui.zoomDisabled === true && ui.sidebarDisabled === true,
    JSON.stringify({ homeVisible: ui.homeVisible, exportDisabled: ui.exportDisabled, zoomDisabled: ui.zoomDisabled, sidebarDisabled: ui.sidebarDisabled })
  );
  const homeInfo = await ev(() => {
    const home = document.querySelector('#home');
    const grid = document.querySelector('#library-grid');
    const empty = document.querySelector('#library-empty');
    const toolbar = document.querySelector('#toolbar');
    const sidebar = document.querySelector('#sidebar');
    const rootStyle = getComputedStyle(document.documentElement);
    const brand = document.querySelector('.brand-mark');
    return {
      homeOnScreen: home.getBoundingClientRect().height > 200 && home.getBoundingClientRect().width > 200,
      emptyVisible: !empty.hidden && empty.getBoundingClientRect().height > 50,
      gridEmpty: grid.children.length === 0,
      cards: document.querySelectorAll('.lib-card').length,
      toolbarHidden: toolbar.getBoundingClientRect().height === 0,
      sidebarHidden: sidebar.getBoundingClientRect().width === 0 && sidebar.getBoundingClientRect().height === 0,
      accent: rootStyle.getPropertyValue('--accent').trim(),
      accentStrong: rootStyle.getPropertyValue('--accent-strong').trim(),
      chrome: rootStyle.getPropertyValue('--chrome').trim(),
      accentSoft: rootStyle.getPropertyValue('--accent-soft').trim(),
      brandBg: brand ? getComputedStyle(brand).backgroundColor : '',
      statusPage: document.querySelector('#page-indicator').textContent,
      statusHint: document.querySelector('#tool-hint').textContent,
      emptyText: empty.textContent.replace(/\s+/g, ' ').trim(),
      title: document.title,
      brandName: document.querySelector('.brand-name') ? document.querySelector('.brand-name').textContent : '',
      brandSvg: !!document.querySelector('.brand-mark svg'),
    };
  });
  record(
    'rebranded as Axiom (window title, brand mark, home copy)',
    homeInfo.title === 'Axiom' && homeInfo.brandName === 'Axiom' && homeInfo.brandSvg === true,
    JSON.stringify({ title: homeInfo.title, brandName: homeInfo.brandName, brandSvg: homeInfo.brandSvg })
  );
  record(
    'home screen shows the empty library + hides editor chrome',
    homeInfo.homeOnScreen &&
      homeInfo.emptyVisible &&
      homeInfo.gridEmpty &&
      homeInfo.cards === 0 &&
      homeInfo.toolbarHidden &&
      homeInfo.sidebarHidden &&
      /empty/i.test(homeInfo.emptyText) &&
      homeInfo.statusHint === 'Open a PDF or create a notebook to begin',
    JSON.stringify(homeInfo)
  );
  record(
    'reading-room light theme applied (warm off-white + navy accent)',
    homeInfo.accent === '#003e74' &&
      homeInfo.accentStrong === '#00305b' &&
      homeInfo.accentSoft === '#e8eef5' &&
      homeInfo.chrome === '#faf8f4' &&
      /rgb\(\s*0,\s*62,\s*116\s*\)/.test(homeInfo.brandBg),
    JSON.stringify({ accent: homeInfo.accent, strong: homeInfo.accentStrong, chrome: homeInfo.chrome, brand: homeInfo.brandBg })
  );
  await sleep(350);
  const emptyShot = await screenshot('01-home-empty.png');
  record('captured home-screen screenshot', !!emptyShot, emptyShot ? `${emptyShot.width}x${emptyShot.height}` : 'failed');

  // 2. Load a generated 3-page exam-style PDF.
  const testBytes = await makeTestPdf();
  const testB64 = Buffer.from(testBytes).toString('base64');
  const loaded = await ev((b64) => window.__annotator.loadBase64(b64, 'smoke-test.pdf'), testB64);
  record('loadBase64 resolves true', loaded === true);
  const docTitle = await ev(() => document.title);
  record('document title uses the Axiom name', docTitle === 'smoke-test.pdf — Axiom', docTitle);
  let st = await ev(() => window.__annotator.getState());
  record('generated PDF loaded (3 pages)', st.pageCount === 3, JSON.stringify(st));
  record('fit-width zoom applied automatically', st.zoom > 1.02, `zoom=${st.zoom}`);
  ui = await ev(() => window.__annotator.getToolbarState());
  record('export enabled after opening', ui.exportDisabled === false);
  record('status bar shows page 1 of 3', ui.pageIndicator === 'Page 1 of 3', ui.pageIndicator);
  await waitReady(1);
  record('page 1 rendered', true);

  // 2b. Toolbar buttons, colour swatches, size slider, keyboard shortcuts.
  const uiCtl = await ev(() => {
    const out = {};
    const toolBtn = (t) => document.querySelector(`.tool-btn[data-tool="${t}"]`);
    toolBtn('fineliner').click();
    out.fineliner = {
      tool: window.__annotator.getState().tool,
      pressed: toolBtn('fineliner').getAttribute('aria-pressed'),
      active: toolBtn('fineliner').classList.contains('is-active'),
      penInactive: !toolBtn('pen').classList.contains('is-active'),
    };
    const slots = Array.from(document.querySelectorAll('#color-group .color-slot'));
    out.slotCount = slots.length;
    const slot2 = document.querySelector('#color-group .color-slot[data-slot="2"]');
    slot2.click();
    out.swatchColor = window.__annotator.getState().colors.fineliner;
    out.swatchActive = slot2.classList.contains('is-active');
    // The native picker edits the selected slot; restore the default palette
    // afterwards so later presentation-palette checks start from defaults.
    const picker = document.querySelector('#color-input');
    picker.value = '#0d9488';
    picker.dispatchEvent(new Event('input', { bubbles: true }));
    picker.dispatchEvent(new Event('change', { bubbles: true }));
    out.pickerColor = window.__annotator.getState().colors.fineliner;
    out.pickerSlotColor = slot2.style.getPropertyValue('--c').trim();
    picker.value = '#dc2626';
    picker.dispatchEvent(new Event('input', { bubbles: true }));
    picker.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('#color-group .color-slot[data-slot="0"]').click();
    out.restoredSlot0 = document.querySelector('#color-group .color-slot[data-slot="0"]').classList.contains('is-active');
    out.stored = JSON.parse(localStorage.getItem('pdfAnnotator.floatPalette') || 'null');

    document.querySelector('#btn-size').click();
    const slider = document.querySelector('#setting-thickness');
    slider.value = '4.5';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    out.fineSize = window.__annotator.getState().sizes.fineliner;
    out.sizeLabel = document.querySelector('#size-value').textContent;
    document.querySelector('#settings-close').click();

    const press = (key) => window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    press('h');
    out.keyH = window.__annotator.getState().tool;
    press('e');
    out.keyE = window.__annotator.getState().tool;
    press(']');
    out.eraserSizeUp = window.__annotator.getState().sizes.eraser;
    press('p');
    out.keyP = window.__annotator.getState().tool;
    press(']');
    out.penSizeUp = window.__annotator.getState().sizes.pen;
    press('[');
    press('[');
    out.penSizeDown = window.__annotator.getState().sizes.pen;
    // Undo the shortcut changes so the drawing tests start from the defaults.
    window.__annotator.setTool('eraser');
    window.__annotator.setToolSize(20);
    window.__annotator.setTool('pen');
    window.__annotator.setToolSize(2);
    return out;
  });
  record(
    'tool buttons + 3 colour slots + native picker update state',
    uiCtl.fineliner.tool === 'fineliner' &&
      uiCtl.fineliner.pressed === 'true' &&
      uiCtl.fineliner.active &&
      uiCtl.fineliner.penInactive &&
      uiCtl.slotCount === 3 &&
      uiCtl.swatchColor === '#dc2626' &&
      uiCtl.swatchActive &&
      uiCtl.pickerColor === '#0d9488' &&
      uiCtl.pickerSlotColor === '#0d9488' &&
      uiCtl.restoredSlot0 &&
      !!uiCtl.stored &&
      uiCtl.stored.colors.join(',') === '#111827,#1d4ed8,#dc2626',
    JSON.stringify({
      fineliner: uiCtl.fineliner,
      slots: uiCtl.slotCount,
      color: uiCtl.swatchColor,
      active: uiCtl.swatchActive,
      picker: uiCtl.pickerColor,
      slot: uiCtl.pickerSlotColor,
      stored: uiCtl.stored,
    })
  );
  // 2b-2. In-app colour picker popover (Reading-Room styled, replaces the
  // system colour panel): opens from the custom-colour trigger, presets,
  // hex entry and saturation/hue drags edit the selected slot, Escape closes
  // and restores focus to the trigger.
  const cp = await ev(async () => {
    const out = {};
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const pop = document.querySelector('#color-picker');
    const trigger = document.querySelector('#custom-swatch');
    trigger.click();
    await wait(80);
    const pr = pop.getBoundingClientRect();
    out.open = {
      hidden: pop.hidden,
      focused: document.activeElement === pop,
      title: document.querySelector('#cp-title').textContent,
      presets: pop.querySelectorAll('.cp-preset').length,
      hex: document.querySelector('#cp-hex').value,
      within: pr.top >= 0 && pr.bottom <= window.innerHeight && pr.left >= 0 && pr.right <= window.innerWidth,
      triggerExpanded: trigger.getAttribute('aria-expanded'),
      triggerOpenClass: trigger.classList.contains('is-open'),
    };
    // A preset click recolours the selected slot immediately and keeps the
    // popover open for further adjustments.
    document.querySelector('.cp-preset[data-hex="#db2777"]').click();
    await wait(50);
    out.preset = {
      hex: document.querySelector('#cp-hex').value,
      slot0: document.querySelector('#color-group .color-slot[data-slot="0"]').style.getPropertyValue('--c').trim(),
      ink: window.__annotator.getState().colors.pen,
      stored: JSON.parse(localStorage.getItem('pdfAnnotator.floatPalette') || 'null'),
      stillOpen: !pop.hidden,
      activePreset: (document.querySelector('.cp-preset.is-active') || {}).dataset.hex || null,
    };
    // Hex entry commits on Enter and closes the popover.
    const hex = document.querySelector('#cp-hex');
    hex.focus();
    hex.value = '#0d9488';
    hex.dispatchEvent(new Event('input', { bubbles: true }));
    hex.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await wait(50);
    out.hexEnter = {
      closed: pop.hidden,
      ink: window.__annotator.getState().colors.pen,
      slot0: document.querySelector('#color-group .color-slot[data-slot="0"]').style.getPropertyValue('--c').trim(),
      focusOnTrigger: document.activeElement === trigger,
    };
    // Reopen: the saturation/brightness field and the hue rail respond to
    // pointer drags; Escape then closes the popover and restores focus.
    trigger.click();
    await wait(80);
    const field = document.querySelector('#cp-field');
    const fr = field.getBoundingClientRect();
    field.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: fr.left + fr.width * 0.7, clientY: fr.top + fr.height * 0.3, pointerId: 61, pointerType: 'mouse', button: 0 })
    );
    field.dispatchEvent(
      new PointerEvent('pointermove', { bubbles: true, cancelable: true, clientX: fr.left + fr.width * 0.75, clientY: fr.top + fr.height * 0.25, pointerId: 61, pointerType: 'mouse' })
    );
    field.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 61, pointerType: 'mouse' }));
    const hue = document.querySelector('#cp-hue');
    const hr = hue.getBoundingClientRect();
    hue.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: hr.left + hr.width * 0.58, clientY: hr.top + hr.height / 2, pointerId: 62, pointerType: 'mouse', button: 0 })
    );
    hue.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 62, pointerType: 'mouse' }));
    await wait(50);
    out.drag = {
      stillOpen: !pop.hidden,
      hex: document.querySelector('#cp-hex').value,
      ink: window.__annotator.getState().colors.pen,
      hueNow: Number(hue.getAttribute('aria-valuenow')),
    };
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await wait(50);
    out.escape = {
      closed: pop.hidden,
      focusOnTrigger: document.activeElement === trigger,
      expanded: trigger.getAttribute('aria-expanded'),
      openClassGone: !trigger.classList.contains('is-open'),
    };
    // Restore the default palette so later presentation checks start clean.
    const input = document.querySelector('#color-input');
    input.value = '#111827';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await wait(40);
    out.restored = {
      ink: window.__annotator.getState().colors.pen,
      stored: JSON.parse(localStorage.getItem('pdfAnnotator.floatPalette') || 'null'),
    };
    return out;
  });
  record(
    'in-app colour picker: opens from the custom trigger with 8 presets, preset/hex/saturation/hue edits recolour the selected slot, Enter and Escape close it',
    cp.open.hidden === false &&
      cp.open.focused === true &&
      cp.open.title === 'Colour 1' &&
      cp.open.presets === 8 &&
      cp.open.hex === '#111827' &&
      cp.open.within === true &&
      cp.open.triggerExpanded === 'true' &&
      cp.open.triggerOpenClass === true &&
      cp.preset.hex === '#db2777' &&
      cp.preset.slot0 === '#db2777' &&
      cp.preset.ink === '#db2777' &&
      cp.preset.stored &&
      cp.preset.stored.colors &&
      cp.preset.stored.colors[0] === '#db2777' &&
      cp.preset.stillOpen === true &&
      cp.preset.activePreset === '#db2777' &&
      cp.hexEnter.closed === true &&
      cp.hexEnter.ink === '#0d9488' &&
      cp.hexEnter.slot0 === '#0d9488' &&
      cp.hexEnter.focusOnTrigger === true &&
      cp.drag.stillOpen === true &&
      /^#[0-9a-f]{6}$/.test(cp.drag.hex) &&
      cp.drag.hex !== '#0d9488' &&
      cp.drag.ink === cp.drag.hex &&
      Number.isInteger(cp.drag.hueNow) &&
      cp.drag.hueNow >= 0 &&
      cp.drag.hueNow < 360 &&
      cp.escape.closed === true &&
      cp.escape.focusOnTrigger === true &&
      cp.escape.expanded === 'false' &&
      cp.escape.openClassGone === true &&
      cp.restored.ink === '#111827' &&
      cp.restored.stored &&
      cp.restored.stored.colors.join(',') === '#111827,#1d4ed8,#dc2626',
    JSON.stringify(cp)
  );
  record(
    'size slider + keyboard shortcuts work',
    uiCtl.fineSize === 4.5 &&
      uiCtl.sizeLabel === '4.5 pt' &&
      uiCtl.keyH === 'highlighter' &&
      uiCtl.keyE === 'eraser' &&
      uiCtl.eraserSizeUp === 22 &&
      uiCtl.keyP === 'pen' &&
      uiCtl.penSizeUp === 2.25 &&
      uiCtl.penSizeDown === 1.75,
    JSON.stringify({ fineSize: uiCtl.fineSize, label: uiCtl.sizeLabel, h: uiCtl.keyH, e: uiCtl.keyE, penUp: uiCtl.penSizeUp, penDown: uiCtl.penSizeDown })
  );

  // 2c. Zoom buttons + fit width.
  const zoomUi = await ev(() => {
    const out = {};
    out.before = window.__annotator.getState().zoom;
    document.querySelector('#btn-zoom-in').click();
    out.zoomedIn = window.__annotator.getState().zoom;
    out.fitWasCleared = window.__annotator.getState().fitMode === false;
    document.querySelector('#btn-zoom-out').click();
    out.zoomedOut = window.__annotator.getState().zoom;
    document.querySelector('#zoom-menu [data-zoom="fit-width"]').click();
    const s = window.__annotator.getState();
    out.fitZoom = s.zoom;
    out.fitMode = s.fitMode;
    out.fitActive = s.fitMode && s.fitKind === 'width';
    out.labelFit = document.querySelector('#zoom-label').textContent;
    return out;
  });
  record(
    'zoom in / out buttons and Fit width',
    zoomUi.zoomedIn > zoomUi.before * 1.15 &&
      zoomUi.fitWasCleared &&
      Math.abs(zoomUi.zoomedOut - zoomUi.before) < 0.01 &&
      zoomUi.fitMode === true &&
      zoomUi.fitActive &&
      // Scrollbar appearance can shift the fit zoom slightly; allow 2%.
      zoomUi.fitZoom <= zoomUi.before + 0.001 &&
      zoomUi.fitZoom > zoomUi.before * 0.98 &&
      /^\d+%$/.test(zoomUi.labelFit),
    JSON.stringify(zoomUi)
  );
  await waitReady(1);

  // 2c-bis. Zooming far out must keep the ink raster crisp: the overlay must be
  // rendered at a higher device-pixel density than the CSS zoom, never below
  // the screen's resolution (which made writing look geometric/sharp when zoomed out).
  await ev(() => window.__annotator.setZoom(0.4));
  await waitReady(1);
  const zoomOutCrisp = await ev(() => {
    const cs = window.__annotator.getCanvasStats();
    const pg = window.__annotator.getPageGeometry(1);
    return {
      zoom: cs.zoom,
      dpr: cs.dpr,
      overlayWidth: cs.overlayWidth,
      expectedCssWidth: pg.pdfWidth * cs.zoom,
      scale: cs.overlayWidth / (pg.pdfWidth * cs.zoom),
      devicePixelsAcross: cs.overlayWidth,
    };
  });
  record(
    'zoomed out: canvas raster stays at high resolution (>=1.25x CSS pixels, never blurry/sharp-step)',
    Math.abs(zoomOutCrisp.zoom - 0.4) < 0.001 &&
      zoomOutCrisp.scale >= 1.25 &&
      zoomOutCrisp.dpr >= 3.125 &&
      zoomOutCrisp.devicePixelsAcross >= 1.25 * zoomOutCrisp.expectedCssWidth,
    JSON.stringify(zoomOutCrisp)
  );
  await ev(() => {
    document.querySelector('#zoom-menu [data-zoom="fit-width"]').click();
  });
  await waitReady(1);
  const zoomRestored = await ev(() => window.__annotator.getState().fitMode);
  record('fit-width zoom restored after zoom-out resolution check', zoomRestored === true);

  // 2c-ter. Fit to Page (whole sheet) vs Fit Width in normal view, plus the
  // View → Fit Page (⇧⌘0) menu command. Width leaves the sheet taller than
  // the window; Page fits its full height on screen.
  const fitPageUi = await ev(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const v = document.querySelector('#viewer');
    const snap = () => {
      const vr = v.getBoundingClientRect();
      const g = window.__annotator.getPageGeometry(1);
      const st = window.__annotator.getState();
      return {
        zoom: st.zoom,
        fitMode: st.fitMode,
        fitKind: st.fitKind,
        g: g && { left: g.left, top: g.top, width: g.width, height: g.height, bottom: g.top + g.height, right: g.left + g.width },
        vr: { left: vr.left, top: vr.top, right: vr.right, bottom: vr.bottom, width: vr.width, height: vr.height },
        activeWidth: st.fitMode && st.fitKind === 'width',
        activePage: st.fitMode && st.fitKind === 'page',
        label: document.querySelector('#zoom-label').textContent,
      };
    };
    const widthItem = document.querySelector('#zoom-menu [data-zoom="fit-width"]');
    const pageItem = document.querySelector('#zoom-menu [data-zoom="fit-page"]');
    const btnWidthText = widthItem.querySelector('span').textContent.trim();
    const btnPageText = pageItem.querySelector('span').textContent.trim();
    const btnPageTitle = pageItem.textContent.trim();
    // Start from a canonical position (top of page 1) so the width-fit
    // measurement below is not skewed by wherever the previous test scrolled.
    window.__annotator.scrollToPage(1);
    const pick = (id) => document.querySelector(`#zoom-menu [data-zoom="${id}"]`).click();
    pick('fit-width');
    await wait(450);
    const width = snap();
    pick('fit-page');
    await wait(450);
    const page = snap();
    pick('fit-width');
    await wait(450);
    const widthAgain = snap();
    window.__annotator.runMenuCommand('fit-page');
    await wait(450);
    const menuPage = snap();
    pick('fit-width');
    await wait(450);
    const restored = snap();
    return { width, page, widthAgain, menuPage, restored, btnWidthText, btnPageText, btnPageTitle };
  });
  const fitPageGeomOk = (f) =>
    !!f &&
    f.g &&
    f.g.top >= f.vr.top - 1 &&
    f.g.bottom <= f.vr.bottom + 1 &&
    f.g.left >= f.vr.left - 1 &&
    f.g.right <= f.vr.right + 1;
  record(
    'Fit to Page fits the whole sheet inside the window in normal view (zoom menu Fit Width / Fit Page items and View → Fit Page menu command; active states follow)',
    fitPageUi.width.fitMode === true &&
      fitPageUi.width.fitKind === 'width' &&
      fitPageUi.width.activeWidth === true &&
      fitPageUi.width.activePage === false &&
      fitPageUi.width.g.bottom > fitPageUi.width.vr.bottom + 10 &&
      fitPageUi.page.fitMode === true &&
      fitPageUi.page.fitKind === 'page' &&
      fitPageUi.page.activeWidth === false &&
      fitPageUi.page.activePage === true &&
      fitPageUi.page.zoom < fitPageUi.width.zoom * 0.9 &&
      fitPageGeomOk(fitPageUi.page) &&
      fitPageUi.page.label === `${Math.round(fitPageUi.page.zoom * 100)}%` &&
      fitPageUi.widthAgain.fitKind === 'width' &&
      fitPageUi.widthAgain.activeWidth === true &&
      fitPageUi.widthAgain.activePage === false &&
      fitPageUi.menuPage.fitKind === 'page' &&
      fitPageUi.menuPage.fitMode === true &&
      fitPageUi.menuPage.activePage === true &&
      fitPageUi.menuPage.activeWidth === false &&
      fitPageGeomOk(fitPageUi.menuPage) &&
      Math.abs(fitPageUi.menuPage.zoom - fitPageUi.page.zoom) < 0.01 &&
      fitPageUi.restored.fitKind === 'width' &&
      fitPageUi.restored.activeWidth === true &&
      fitPageUi.btnWidthText === 'Fit Width' &&
      fitPageUi.btnPageText === 'Fit Page' &&
      /⇧⌘0/.test(fitPageUi.btnPageTitle),
    JSON.stringify(fitPageUi)
  );

  // 2d. Escape cancels an in-progress stroke without leaving ink behind.
  const cancelRes = await ev(() => {
    const wrapper = document.querySelector('.page[data-page="1"]');
    const canvas = wrapper.querySelector('.ink-layer');
    const r = canvas.getBoundingClientRect();
    const mk = (type, x, y, buttons) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        pointerId: 77,
        pointerType: 'pen',
        isPrimary: true,
        button: 0,
        buttons,
        pressure: 0.6,
        clientX: r.left + r.width * x,
        clientY: r.top + r.height * y,
      });
    window.__annotator.setTool('pen');
    const before = window.__annotator.getStrokeCount(1);
    canvas.dispatchEvent(mk('pointerdown', 0.3, 0.3, 1));
    canvas.dispatchEvent(mk('pointermove', 0.36, 0.32, 1));
    canvas.dispatchEvent(mk('pointermove', 0.42, 0.31, 1));
    const drawing = wrapper.classList.contains('is-drawing');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    const drawingAfter = wrapper.classList.contains('is-drawing');
    canvas.dispatchEvent(mk('pointerup', 0.46, 0.33, 0));
    return {
      before,
      drawing,
      drawingAfter,
      after: window.__annotator.getStrokeCount(1),
      undo: window.__annotator.getState().undo,
    };
  });
  record(
    'Escape cancels an in-progress stroke',
    cancelRes.before === 0 && cancelRes.drawing === true && cancelRes.drawingAfter === false && cancelRes.after === 0 && cancelRes.undo === 0,
    JSON.stringify(cancelRes)
  );

  // 2e. Timed live drawing (pen + mouse): let the live preview rAF paint a
  // two-point frame before more samples arrive, then release. A cached
  // live-preview ribbon outline used to poison the committed stroke, making it
  // vanish / collapse to a tiny stub or stray arc on pen-up.
  const timedPrev = await ev(() => {
    const annot = window.__annotator;
    const ts = annot.getToolSettings();
    const st = annot.getState();
    return { tool: ts.tool, size: ts.sizes.pen, stab: ts.stabilization.pen, color: st.colors.pen };
  });
  await ev(() => {
    const annot = window.__annotator;
    annot.setTool('pen');
    annot.setColor('#1e3a8a');
    annot.setToolSize(3);
    annot.setStabilization('pen', 0);
  });
  const timedA = [];
  for (let i = 0; i <= 24; i++) {
    const t = i / 24;
    timedA.push({ x: 0.12 + 0.66 * t, y: 0.17 + 0.045 * Math.sin(2 * Math.PI * t) + 0.045 * t, p: 0.35 + 0.5 * t });
  }
  const timedSamplesA = [7, 13, 19, 24].map((i) => ({ x: timedA[i].x, y: timedA[i].y }));
  const timedB = [];
  for (let i = 0; i <= 24; i++) {
    const t = i / 24;
    timedB.push({ x: 0.14 + 0.68 * t, y: 0.58 + 0.05 * Math.sin(2 * Math.PI * t) + 0.03 * t, p: 0.7 - 0.4 * t });
  }
  const timedSamplesB = [6, 12, 18, 24].map((i) => ({ x: timedB[i].x, y: timedB[i].y }));
  const timedRawBox = (pts) => {
    const box = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
    for (const p of pts) {
      box.minX = Math.min(box.minX, p.x * 595.28);
      box.maxX = Math.max(box.maxX, p.x * 595.28);
      box.minY = Math.min(box.minY, p.y * 841.89);
      box.maxY = Math.max(box.maxY, p.y * 841.89);
    }
    return box;
  };
  const timedBoxOk = (bbox, raw) =>
    !!bbox &&
    !!raw &&
    bbox.minX <= raw.minX + 8 &&
    bbox.maxX >= raw.maxX - 8 &&
    bbox.minY <= raw.minY + 8 &&
    bbox.maxY >= raw.maxY - 8 &&
    bbox.minX >= raw.minX - 8 &&
    bbox.maxX <= raw.maxX + 8 &&
    bbox.minY >= raw.minY - 8 &&
    bbox.maxY <= raw.maxY + 8;
  const timedResA = await ev(pageTimedStroke, {
    pageNum: 1,
    points: timedA,
    pointerId: 201,
    pointerType: 'pen',
    sampleFractions: timedSamplesA,
  });
  record(
    'timed live drawing: preview is intact while drawing and the released pen stroke stays fully drawn (no stale 2-point outline)',
    !!timedResA &&
      timedResA.liveStart &&
      timedResA.liveStart.hasLiveCanvas === true &&
      timedResA.liveBeforeUp &&
      timedResA.liveBeforeUp.mode === 'ink' &&
      timedResA.liveBeforeUp.hasLiveCanvas === true &&
      timedResA.liveLayersBeforeUp === 1 &&
      timedResA.liveHits === timedSamplesA.length &&
      timedResA.strokeCount === 1 &&
      timedResA.liveAfter === null &&
      timedResA.liveLayersAfter === 0 &&
      timedResA.strokePoints >= 100 &&
      timedResA.hits === timedSamplesA.length &&
      timedBoxOk(timedResA.bbox, timedResA.rawBbox),
    JSON.stringify(timedResA)
  );
  const timedResB = await ev(pageTimedStroke, {
    pageNum: 1,
    points: timedB,
    pointerId: 202,
    pointerType: 'mouse',
    sampleFractions: timedSamplesB,
    overlaySampleFractions: timedSamplesA.concat(timedSamplesB),
  });
  record(
    'timed live drawing: a second timed stroke commits fully and leaves earlier strokes intact on the overlay',
    !!timedResB &&
      timedResB.strokeCount === 2 &&
      timedResB.liveAfter === null &&
      timedResB.liveLayersAfter === 0 &&
      timedResB.liveHits === timedSamplesB.length &&
      timedResB.hits === timedSamplesA.length + timedSamplesB.length &&
      timedResB.strokePoints >= 100 &&
      timedBoxOk(timedResB.bbox, timedRawBox(timedA.concat(timedB))),
    JSON.stringify(timedResB)
  );
  const timedCleanup = await ev(
    (prev) => {
      const annot = window.__annotator;
      annot.undo();
      annot.undo();
      annot.setTool('pen');
      annot.setToolSize(prev.size);
      annot.setStabilization('pen', prev.stab);
      annot.setColor(prev.color);
      annot.setTool(prev.tool);
      return new Promise((resolve) =>
        setTimeout(
          () =>
            resolve({
              count: annot.getStrokeCount(1),
              undo: annot.getState().undo,
              tool: annot.getState().tool,
              penSize: annot.getState().sizes.pen,
              penStab: annot.getState().stabilization.pen,
              penColor: annot.getState().colors.pen,
            }),
          60
        )
      );
    },
    timedPrev
  );
  record(
    'timed live drawing check cleaned up (undo twice restores the empty page and prior pen settings)',
    timedCleanup.count === 0 &&
      timedCleanup.undo === 0 &&
      timedCleanup.tool === timedPrev.tool &&
      timedCleanup.penSize === timedPrev.size &&
      timedCleanup.penStab === timedPrev.stab &&
      timedCleanup.penColor === timedPrev.color,
    JSON.stringify({ cleanup: timedCleanup, prev: timedPrev })
  );

  // 3. Pen stroke with simulated stylus pressure.
  const penPoints = [];
  for (let i = 0; i <= 28; i++) {
    const t = i / 28;
    penPoints.push({
      x: 0.2 + 0.52 * t,
      y: 0.29 + 0.085 * Math.sin(Math.PI * t) + 0.014 * Math.sin(Math.PI * 4 * t),
      p: 0.2 + 0.75 * t,
    });
  }
  let drawRes = await ev(pageDrawStroke, { pageNum: 1, points: penPoints, pointerId: 11, pointerType: 'pen' });
  record('pen stroke drawn via pointer events', drawRes.strokes === 1, JSON.stringify(drawRes.error || drawRes.strokes));
  const penStroke = await ev(() => window.__annotator.getStroke(1, 0));
  record(
    'pen stroke stores pressure-varying points',
    !!penStroke &&
      penStroke.tool === 'pen' &&
      penStroke.points.length >= 8 &&
      new Set(penStroke.points.map((p) => p.p)).size > 2,
    penStroke ? `points=${penStroke.points.length}, pressures=${new Set(penStroke.points.map((p) => p.p)).size}` : 'missing'
  );

  // 4. Highlighter stroke.
  await ev(() => window.__annotator.setTool('highlighter'));
  const hlPoints = [];
  for (let i = 0; i <= 36; i++) {
    const t = i / 36;
    hlPoints.push({ x: 0.18 + 0.64 * t, y: 0.43 + 0.012 * Math.sin(2 * Math.PI * t) });
  }
  drawRes = await ev(pageDrawStroke, { pageNum: 1, points: hlPoints, pointerId: 12, pointerType: 'pen' });
  record('highlighter stroke drawn', drawRes.strokes === 2, String(drawRes.strokes));

  // 5. Fineliner stroke with mouse pointer, red colour.
  await ev(() => {
    window.__annotator.setTool('fineliner');
    window.__annotator.setColor('#dc2626');
  });
  const finePoints = [];
  for (let i = 0; i <= 20; i++) {
    const t = i / 20;
    finePoints.push({ x: 0.22 + 0.36 * t, y: 0.63 + 0.05 * t + 0.01 * Math.sin(3 * Math.PI * t) });
  }
  drawRes = await ev(pageDrawStroke, { pageNum: 1, points: finePoints, pointerId: 13, pointerType: 'mouse' });
  record('fineliner stroke drawn with mouse', drawRes.strokes === 3, String(drawRes.strokes));

  const strokesMeta = await ev(() =>
    [0, 1, 2].map((i) => {
      const s = window.__annotator.getStroke(1, i);
      return s ? { tool: s.tool, color: s.color, width: s.width, n: s.points.length } : null;
    })
  );
  record(
    'strokes stored with correct tool and colour',
    strokesMeta[0].tool === 'pen' &&
      strokesMeta[1].tool === 'highlighter' &&
      strokesMeta[1].color === '#facc15' &&
      strokesMeta[2].tool === 'fineliner' &&
      strokesMeta[2].color === '#dc2626',
    JSON.stringify(strokesMeta)
  );
  st = await ev(() => window.__annotator.getState());
  record('document marked dirty after drawing', st.dirty === true);
  ui = await ev(() => window.__annotator.getToolbarState());
  record('dirty dot visible + undo enabled', ui.dirtyDot === true && ui.undoDisabled === false);

  // 6. Undo / redo.
  const ur = await ev(() => {
    window.__annotator.undo();
    const a = window.__annotator.getStrokeCount(1);
    const undoState = window.__annotator.getState();
    window.__annotator.redo();
    return { afterUndo: a, afterRedo: window.__annotator.getStrokeCount(1), redoWasAvailable: undoState.redo };
  });
  record('undo / redo works', ur.afterUndo === 2 && ur.afterRedo === 3 && ur.redoWasAvailable === 1, JSON.stringify(ur));

  // 6b. Clear-page confirmation dialog (cancel keeps strokes, confirm clears, undo restores).
  const clearTest = await ev(async () => {
    const res = {};
    const p1 = window.__annotator.clearCurrentPage();
    res.opened = window.__annotator.isConfirmOpen();
    res.modalVisible = !document.querySelector('#confirm-overlay').hidden;
    res.defaultFocus = document.activeElement && document.activeElement.id;
    window.__annotator.answerConfirm(false);
    res.cancelResult = await p1;
    res.afterCancel = window.__annotator.getStrokeCount(1);
    res.modalHidden = document.querySelector('#confirm-overlay').hidden;

    const p2 = window.__annotator.clearCurrentPage();
    res.opened2 = window.__annotator.isConfirmOpen();
    // Escape closes the dialog without clearing.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    res.escResult = await p2;
    res.afterEsc = window.__annotator.getStrokeCount(1);

    const p3 = window.__annotator.clearCurrentPage();
    window.__annotator.answerConfirm(true);
    await p3;
    res.afterClear = window.__annotator.getStrokeCount(1);
    res.dirtyAfterClear = window.__annotator.getState().dirty;
    document.querySelector('#btn-pages').click();
    res.clearDisabled = document.querySelector('#pages-menu [data-page-action="clear-ink"]').disabled;
    document.querySelector('#btn-pages').click();
    window.__annotator.undo();
    res.afterUndo = window.__annotator.getStrokeCount(1);
    res.redoAfterUndo = window.__annotator.getState().redo;
    return res;
  });
  record(
    'clear page dialog: cancel / Escape keep strokes, confirm clears (undoable)',
    clearTest.opened &&
      clearTest.modalVisible &&
      clearTest.defaultFocus === 'confirm-cancel' &&
      clearTest.cancelResult === false &&
      clearTest.afterCancel === 3 &&
      clearTest.modalHidden &&
      clearTest.opened2 &&
      clearTest.escResult === false &&
      clearTest.afterEsc === 3 &&
      clearTest.afterClear === 0 &&
      clearTest.dirtyAfterClear === true &&
      clearTest.clearDisabled === true &&
      clearTest.afterUndo === 3 &&
      clearTest.redoAfterUndo === 1,
    JSON.stringify(clearTest)
  );

  // 7. Eraser removes the highlighter, then undo restores it.
  await ev(() => window.__annotator.setTool('eraser'));
  const erasePoints = [];
  for (let i = 0; i <= 24; i++) {
    const t = i / 24;
    erasePoints.push({ x: 0.18 + 0.64 * t, y: 0.43 });
  }
  drawRes = await ev(pageDrawStroke, { pageNum: 1, points: erasePoints, pointerId: 14, pointerType: 'pen' });
  record('eraser removes the touched highlighter stroke only', drawRes.strokes === 2, String(drawRes.strokes));
  const eraseUndo = await ev(() => {
    window.__annotator.undo();
    return { count: window.__annotator.getStrokeCount(1), redo: window.__annotator.getState().redo };
  });
  record('undo restores erased stroke', eraseUndo.count === 3 && eraseUndo.redo === 1, JSON.stringify(eraseUndo));

  // 8. Scroll to page 2 (lazy rendering) and draw there.
  await ev(() => window.__annotator.setTool('pen'));
  const scrolled = await ev(() => window.__annotator.scrollToPage(2));
  record('scrollToPage(2)', scrolled === true);
  await waitReady(2);
  record('page 2 lazy-rendered on scroll', true);
  st = await ev(() => window.__annotator.getState());
  record('page indicator tracks page 2', st.currentPage === 2, `currentPage=${st.currentPage}`);
  const pen2 = [];
  for (let i = 0; i <= 16; i++) {
    const t = i / 16;
    pen2.push({ x: 0.3 + 0.4 * t, y: 0.22 + 0.05 * t, p: 0.5 });
  }
  drawRes = await ev(pageDrawStroke, { pageNum: 2, points: pen2, pointerId: 15, pointerType: 'pen' });
  record('pen stroke drawn on page 2', drawRes.strokes === 1, String(drawRes.strokes));

  // 8b. Page 3 is rotated 90°; draw on it to exercise the export transform.
  await ev(() => window.__annotator.scrollToPage(3));
  await waitReady(3);
  st = await ev(() => window.__annotator.getState());
  record('page indicator tracks page 3', st.currentPage === 3, `currentPage=${st.currentPage}`);
  await ev(() => {
    window.__annotator.setTool('fineliner');
    window.__annotator.setColor('#1d4ed8');
    window.__annotator.setToolSize(3);
  });
  const pen3 = [];
  for (let i = 0; i <= 24; i++) {
    const t = i / 24;
    pen3.push({ x: 0.24 + 0.5 * t, y: 0.36 + 0.06 * Math.sin(2 * Math.PI * t) });
  }
  drawRes = await ev(pageDrawStroke, { pageNum: 3, points: pen3, pointerId: 16, pointerType: 'mouse' });
  record('stroke drawn on rotated page 3', drawRes.strokes === 1, JSON.stringify(drawRes.error || drawRes.strokes));
  await sleep(200);
  const rotatedShot = await screenshot('02b-rotated-page3.png');
  record('captured rotated-page screenshot', !!rotatedShot, rotatedShot ? `${rotatedShot.width}x${rotatedShot.height}` : 'failed');

  await ev(() => window.__annotator.scrollToPage(1));
  await waitReady(1);
  await sleep(300);
  const annotatedShot = await screenshot('02-annotated.png');
  record('captured annotated screenshot', !!annotatedShot, annotatedShot ? `${annotatedShot.width}x${annotatedShot.height}` : 'failed');

  // 9. Export and verify the generated PDF.
  const t0 = Date.now();
  const exportedB64 = await ev(() => window.__annotator.exportBase64());
  const exportMs = Date.now() - t0;
  const exportedBytes = Buffer.from(exportedB64, 'base64');
  fs.writeFileSync(path.join(ARTIFACT_DIR, 'smoke-exported.pdf'), exportedBytes);
  record('export produced bytes', exportedBytes.length > 1000, `${exportedBytes.length} bytes in ${exportMs}ms`);

  try {
    const exportedDoc = await PDFDocument.load(exportedBytes);
    record('exported PDF parses with pdf-lib', true);
    record('exported PDF has 3 pages', exportedDoc.getPageCount() === 3, String(exportedDoc.getPageCount()));
  } catch (err) {
    record('exported PDF parses with pdf-lib', false, err.message);
  }

  // 10. Re-open the exported PDF in the app (annotations are now baked into the page).
  const reloaded = await ev((b64) => window.__annotator.loadBase64(b64, 'smoke-exported.pdf'), exportedB64);
  record('exported PDF re-opens in the app', reloaded === true);
  st = await ev(() => window.__annotator.getState());
  record('re-opened document is clean (3 pages, no strokes)', st.pageCount === 3 && st.dirty === false && st.undo === 0, JSON.stringify(st));
  await waitReady(1);
  // Zoom out so the whole page (and every baked-in annotation) is in frame.
  await ev(() => window.__annotator.setZoom(0.86));
  await waitReady(1);
  await sleep(350);
  const exportedShot = await screenshot('03-exported-rendered.png');
  record('captured exported-PDF screenshot', !!exportedShot, exportedShot ? `${exportedShot.width}x${exportedShot.height}` : 'failed');
  // Page 3 of the exported PDF (originally rotated 90°).
  await ev(() => window.__annotator.scrollToPage(3));
  await waitReady(3);
  await sleep(300);
  const exportedRotShot = await screenshot('03b-exported-page3.png');
  record(
    'captured exported-PDF page 3 screenshot',
    !!exportedRotShot,
    exportedRotShot ? `${exportedRotShot.width}x${exportedRotShot.height}` : 'failed'
  );

  // 11. Optional real-world PDF check.
  const realPdfPath = process.env.SMOKE_PDF || path.resolve(ROOT, '..', 'AQA-7407-7408-SP-2015.pdf');
  if (fs.existsSync(realPdfPath)) {
    const realBytes = fs.readFileSync(realPdfPath);
    const realB64 = realBytes.toString('base64');
    const t1 = Date.now();
    const okReal = await ev(
      (b64, name) => window.__annotator.loadBase64(b64, name),
      realB64,
      path.basename(realPdfPath)
    );
    const loadMs = Date.now() - t1;
    record(`real PDF opens (${path.basename(realPdfPath)})`, okReal === true, `${loadMs}ms`);
    const stR = await ev(() => window.__annotator.getState());
    record('real PDF page count read', stR.pageCount > 1, `pages=${stR.pageCount}`);
    if (okReal) {
      await waitReady(1, 30000);
      await sleep(350);
      await screenshot('04-real-pdf.png');

      await ev(() => {
        window.__annotator.setTool('pen');
        window.__annotator.setColor('#dc2626');
        window.__annotator.setToolSize(3);
      });
      const realPen = [];
      for (let i = 0; i <= 22; i++) {
        const t = i / 22;
        realPen.push({ x: 0.72 + 0.2 * t, y: 0.9 + 0.025 * Math.sin(3 * Math.PI * t), p: 0.5 });
      }
      drawRes = await ev(pageDrawStroke, { pageNum: 1, points: realPen, pointerId: 21, pointerType: 'pen' });
      record('stroke drawn on real PDF page 1', drawRes.strokes === 1, JSON.stringify(drawRes.error || drawRes.strokes));

      await ev(() => {
        window.__annotator.setTool('highlighter');
        window.__annotator.setToolSize(14);
      });
      const realHl = [];
      for (let i = 0; i <= 30; i++) {
        const t = i / 30;
        realHl.push({ x: 0.1 + 0.8 * t, y: 0.07 + 0.006 * Math.sin(2 * Math.PI * t) });
      }
      drawRes = await ev(pageDrawStroke, { pageNum: 1, points: realHl, pointerId: 22, pointerType: 'pen' });
      record('highlighter drawn on real PDF page 1', drawRes.strokes === 2, String(drawRes.strokes));

      let realExportB64 = null;
      try {
        realExportB64 = await ev(() => window.__annotator.exportBase64());
      } catch (err) {
        record('real PDF export succeeds', false, err.message);
      }
      if (realExportB64) {
        const realExportBytes = Buffer.from(realExportB64, 'base64');
        fs.writeFileSync(path.join(ARTIFACT_DIR, 'real-exported.pdf'), realExportBytes);
        try {
          const realExportedDoc = await PDFDocument.load(realExportBytes);
          record(
            'real exported PDF parses with matching pages',
            realExportedDoc.getPageCount() === stR.pageCount,
            `${realExportBytes.length} bytes, pages=${realExportedDoc.getPageCount()}`
          );
        } catch (err) {
          record('real exported PDF parses', false, err.message);
        }

        const okReload = await ev((b64) => window.__annotator.loadBase64(b64, 'real-exported.pdf'), realExportB64);
        record('real exported PDF re-opens in the app', okReload === true);
        if (okReload) {
          await waitReady(1, 30000);
          await ev(() => window.__annotator.setZoom(0.86));
          await waitReady(1, 30000);
          await sleep(350);
          await screenshot('05-real-exported.png');
        }
      }
    }
  } else {
    console.log(`  SKIP  real PDF check (not found: ${realPdfPath})`);
  }

  // =====================================================================
  // New features: home library, notebooks, sidebar thumbnails, pen
  // pressure vs fineliner, auto-shapes, scribble-to-erase, notebook
  // autosave, add page, library delete + dirty guard.
  // =====================================================================

  console.log('\n[smoke] home library + notebooks');

  const poll = async (fn, timeoutMs = 15000) => {
    const started = Date.now();
    let last = null;
    while (Date.now() - started < timeoutMs) {
      last = await ev(fn).catch(() => null);
      if (last) return last;
      await sleep(90);
    }
    return last;
  };

  // 12. Back to the library: previously opened PDFs are listed as cards.
  await ev(() => window.__annotator.goHome());
  await sleep(120);
  const libState = await ev(async () => {
    await window.__annotator.refreshLibrary();
    await new Promise((r) => setTimeout(r, 100));
    const lib = await window.__annotator.getLibrary();
    const cards = Array.from(document.querySelectorAll('.lib-card')).map((c) => ({
      id: c.dataset.id,
      kind: c.dataset.kind,
      title: (c.querySelector('.lib-title') || {}).textContent || '',
      sub: (c.querySelector('.lib-sub') || {}).textContent || '',
      hasThumb: !!c.querySelector('.lib-thumb img, .lib-thumb-empty'),
      hasDelete: !!c.querySelector('.lib-delete'),
      openBtn: !!c.querySelector('.lib-open'),
    }));
    return {
      lib,
      cards,
      homeVisible: !document.body.classList.contains('has-document'),
      homeOnScreen: document.querySelector('#home').getBoundingClientRect().height > 200,
      emptyHidden: document.querySelector('#library-empty').hidden,
      gridHidden: document.querySelector('#library-grid').hidden,
      homeSub: document.querySelector('#home-sub').textContent,
      toolbarHidden: document.querySelector('#toolbar').getBoundingClientRect().height === 0,
      cardCount: document.querySelectorAll('.lib-card').length,
    };
  });
  const pdfCards = libState.cards.filter((c) => c.kind === 'pdf');
  record(
    'home library lists previously opened PDFs as cards',
    libState.homeVisible &&
      libState.homeOnScreen &&
      libState.emptyHidden &&
      !libState.gridHidden &&
      libState.cardCount === libState.lib.length &&
      libState.lib.length >= 3 &&
      pdfCards.length >= 3 &&
      pdfCards.some((c) => c.title === 'smoke-test') &&
      pdfCards.some((c) => c.title === 'smoke-exported') &&
      libState.cards.every((c) => c.title && c.sub && c.hasThumb && c.hasDelete && c.openBtn) &&
      /in your library/i.test(libState.homeSub) &&
      libState.toolbarHidden,
    `${libState.cardCount} cards: ${libState.cards.map((c) => c.title).join(', ')}`
  );
  await sleep(250);
  const homeShot = await screenshot('06-home-library.png');
  record('captured home-library screenshot', !!homeShot, homeShot ? `${homeShot.width}x${homeShot.height}` : 'failed');

  // 12b. New-notebook dialog: defaults, paper options, Escape + create.
  const modal1 = await ev(async () => {
    document.querySelector('#btn-new-notebook').click();
    await new Promise((r) => setTimeout(r, 60));
    const overlay = document.querySelector('#notebook-overlay');
    const out = {
      open: window.__annotator.isNotebookModalOpen(),
      visible: !overlay.hidden && overlay.getBoundingClientRect().height > 100,
      focused: document.activeElement && document.activeElement.id,
      selectedText: document.activeElement && document.activeElement.select ? String(document.activeElement.value) : '',
      defaultName: document.querySelector('#notebook-name').value,
      defaultPages: document.querySelector('#notebook-pages').value,
      papers: Array.from(document.querySelectorAll('.paper-option')).map((b) => ({
        paper: b.dataset.paper,
        checked: b.getAttribute('aria-checked'),
        active: b.classList.contains('is-active'),
      })),
      previews: document.querySelectorAll('.paper-preview').length,
      paperOption: window.__annotator.getPaperOption(),
      selectVisible: (() => {
        const el = document.querySelector('#notebook-paper-option');
        return !!el && el.getBoundingClientRect().height > 10;
      })(),
    };
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    out.closedByEsc = !window.__annotator.isNotebookModalOpen() && overlay.hidden;
    return out;
  });
  record(
    'new-notebook dialog opens with name, page count, 5 paper choices (incl. Dotted) and a spacing dropdown; Escape closes it',
    modal1.open &&
      modal1.visible &&
      modal1.focused === 'notebook-name' &&
      modal1.defaultName === 'Untitled notebook' &&
      modal1.defaultPages === '4' &&
      modal1.previews === 5 &&
      modal1.papers.length === 5 &&
      modal1.papers.map((p) => p.paper).join(',') === 'lined,squared,graph,dotted,isometric' &&
      modal1.papers[0].active &&
      modal1.papers[0].checked === 'true' &&
      modal1.papers[1].checked === 'false' &&
      modal1.selectVisible === true &&
      modal1.paperOption.paper === 'lined' &&
      modal1.paperOption.option === 'wide' &&
      modal1.paperOption.label === 'Rule spacing' &&
      modal1.paperOption.disabled === false &&
      modal1.paperOption.selectOptions.map((o) => o.value + ':' + o.label).join('|') === 'wide:Wide ruled|narrow:Narrow ruled' &&
      modal1.closedByEsc === true,
    JSON.stringify({ focused: modal1.focused, papers: modal1.papers, paperOption: modal1.paperOption, esc: modal1.closedByEsc })
  );

  const createUi = await ev(async () => {
    document.querySelector('#btn-new-notebook').click();
    await new Promise((r) => setTimeout(r, 30));
    document.querySelector('#notebook-name').value = 'Smoke Notebook';
    document.querySelector('.paper-option[data-paper="squared"]').click();
    const squared = document.querySelector('.paper-option[data-paper="squared"]');
    const squaredActive = squared.classList.contains('is-active') && squared.getAttribute('aria-checked') === 'true';
    const squaredOpt = window.__annotator.getPaperOption();
    document.querySelector('.paper-option[data-paper="graph"]').click();
    const graphOpt = window.__annotator.getPaperOption();
    document.querySelector('.paper-option[data-paper="dotted"]').click();
    const dottedOpt = window.__annotator.getPaperOption();
    const dottedNarrowPat = document.querySelector('#dottedPat').getAttribute('width');
    const dottedNarrowDot = document.querySelector('#dottedPatDot').getAttribute('r');
    const sel = document.querySelector('#notebook-paper-option');
    sel.value = 'wide';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    const dottedWidePat = document.querySelector('#dottedPat').getAttribute('width');
    const dottedWideDot = document.querySelector('#dottedPatDot').getAttribute('r');
    document.querySelector('.paper-option[data-paper="isometric"]').click();
    const isoOpt = window.__annotator.getPaperOption();
    document.querySelector('.paper-option[data-paper="lined"]').click();
    const linedBack = document.querySelector('.paper-option[data-paper="lined"]').classList.contains('is-active');
    sel.value = 'narrow';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    const narrowOpt = window.__annotator.getPaperOption();
    const narrowPat = document.querySelector('#linedPat').getAttribute('height');
    sel.value = 'wide';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    const wideOpt = window.__annotator.getPaperOption();
    const widePat = document.querySelector('#linedPat').getAttribute('height');
    document.querySelector('#notebook-pages').value = '3';
    document.querySelector('#notebook-create').click();
    return {
      squaredActive,
      squaredOpt: { option: squaredOpt.option, label: squaredOpt.label, values: squaredOpt.selectOptions.map((o) => o.value) },
      graphOpt: { option: graphOpt.option, label: graphOpt.label, values: graphOpt.selectOptions.map((o) => o.value) },
      dottedOpt: { option: dottedOpt.option, label: dottedOpt.label, values: dottedOpt.selectOptions.map((o) => o.value) },
      dottedNarrowPat,
      dottedNarrowDot,
      dottedWidePat,
      dottedWideDot,
      isoOpt: { option: isoOpt.option, label: isoOpt.label, disabled: isoOpt.disabled, values: isoOpt.selectOptions.map((o) => o.value) },
      linedBack,
      narrow: { option: narrowOpt.option, pat: narrowPat },
      wide: { option: wideOpt.option, pat: widePat },
      modalClosed: !window.__annotator.isNotebookModalOpen(),
    };
  });
  record(
    'notebook dialog: graph + dotted cards, per-paper spacing dropdown (wide/narrow), dotted-only isometric, live preview updates',
    createUi.squaredActive &&
      createUi.squaredOpt.option === 'wide' &&
      createUi.squaredOpt.label === 'Grid spacing' &&
      createUi.squaredOpt.values.join(',') === 'wide,narrow' &&
      createUi.graphOpt.option === 'narrow' &&
      createUi.graphOpt.label === 'Grid spacing' &&
      createUi.graphOpt.values.join(',') === 'narrow,wide' &&
      createUi.dottedOpt.option === 'narrow' &&
      createUi.dottedOpt.label === 'Grid spacing' &&
      createUi.dottedOpt.values.join(',') === 'narrow,wide' &&
      createUi.dottedNarrowPat === '6.5' &&
      createUi.dottedNarrowDot === '0.95' &&
      createUi.dottedWidePat === '10' &&
      createUi.dottedWideDot === '1.15' &&
      createUi.isoOpt.option === 'dots' &&
      createUi.isoOpt.label === 'Style' &&
      createUi.isoOpt.disabled === true &&
      createUi.isoOpt.values.join(',') === 'dots' &&
      createUi.linedBack &&
      createUi.narrow.option === 'narrow' &&
      createUi.narrow.pat === '6.5' &&
      createUi.wide.option === 'wide' &&
      createUi.wide.pat === '10' &&
      createUi.modalClosed,
    JSON.stringify(createUi)
  );
  const nbLoaded = await poll(() => {
    const s = window.__annotator.getState();
    return s.isNotebook && !s.loading && s.pageCount === 3 && s.title === 'Smoke Notebook' ? s : null;
  }, 25000);
  const nbUi = await ev(() => window.__annotator.getToolbarState());
  const nbLib = await ev(async () => (await window.__annotator.getLibrary()).filter((i) => i.kind === 'notebook'));
  record(
    'creating a lined notebook from the dialog opens it as a Notebook with 3 pages',
    !!nbLoaded &&
      createUi.squaredActive &&
      createUi.linedBack &&
      createUi.modalClosed &&
      nbLoaded.paper === 'lined' &&
      nbLoaded.paperOption === 'wide' &&
      nbLoaded.fileName === 'Smoke Notebook.pdf' &&
      nbLoaded.itemKind === 'notebook' &&
      nbUi.fileKindHidden === false &&
      nbUi.fileKindText === 'Notebook' &&
      nbUi.addPageHidden === false &&
      nbUi.fileName === 'Smoke Notebook' &&
      nbLib.length === 1 &&
      nbLib[0].pageCount === 3 &&
      nbLib[0].paper === 'lined' &&
      nbLib[0].paperOption === 'wide' &&
      nbLib[0].hasThumb === true,
    JSON.stringify({ loaded: nbLoaded && { title: nbLoaded.title, pages: nbLoaded.pageCount, paper: nbLoaded.paper }, ui: { kind: nbUi.fileKindText, addPageHidden: nbUi.addPageHidden }, nbLib })
  );
  const nbId = nbLoaded ? nbLoaded.itemId : null;
  const nbPath = nbId ? path.join(ROOT, '.smoke', 'data', 'library', `${nbId}.pdf`) : '';
  const nbInkPath = nbId ? inkPathFor(nbId) : '';
  record('notebook PDF file stored under .smoke/data/library', !!nbPath && fs.existsSync(nbPath), nbPath);
  await waitReady(1);

  // 13. Sidebar thumbnails: lazy render, active tracking, collapse/expand.
  await ev(() => window.__annotator.waitForThumb(1, 20000));
  try {
    await ev(() => window.__annotator.waitForThumb(2, 8000));
    await ev(() => window.__annotator.waitForThumb(3, 8000));
  } catch (err) {
    logs.push(`[thumb wait] ${err.message}`);
  }
  const side1 = await ev(() => {
    const ts = window.__annotator.getThumbState();
    const activeEl = document.querySelector('.thumb.is-active');
    const canvas = document.querySelector('.thumb[data-page="1"] .thumb-canvas');
    let nonWhite = 0;
    if (canvas && canvas.width) {
      const d = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
      for (let i = 0; i < d.length; i += 16) {
        if (d[i] < 245 || d[i + 1] < 245 || d[i + 2] < 245) nonWhite++;
      }
    }
    const sidebar = document.querySelector('#sidebar');
    const viewerRect = document.querySelector('#viewer').getBoundingClientRect();
    return {
      ...ts,
      activePage: activeEl ? activeEl.dataset.page : null,
      canvasW: canvas ? canvas.width : 0,
      canvasH: canvas ? canvas.height : 0,
      nonWhite,
      thumbCountDom: document.querySelectorAll('.thumb').length,
      sidebarDisplay: getComputedStyle(sidebar).display,
      sidebarWidth: sidebar.getBoundingClientRect().width,
      viewerLeft: viewerRect.left,
      collapseBtn: !!document.querySelector('#btn-sidebar-collapse'),
    };
  });
  record(
    'left sidebar renders lazy page thumbnails and marks the active page',
    side1.count === 3 &&
      side1.thumbCountDom === 3 &&
      side1.ready === 3 &&
      side1.active === 1 &&
      side1.activePage === '1' &&
      side1.canvasW === 300 &&
      side1.canvasH > 380 &&
      side1.nonWhite > 300 &&
      side1.sidebarDisplay !== 'none' &&
      side1.sidebarWidth > 180 &&
      side1.viewerLeft > 180 &&
      side1.sidebarCount === '3' &&
      side1.collapseBtn,
    JSON.stringify(side1)
  );

  const side2 = await ev(async () => {
    document.querySelector('.thumb[data-page="2"]').click();
    await new Promise((r) => setTimeout(r, 300));
    const s = window.__annotator.getState();
    const activeEl = document.querySelector('.thumb.is-active');
    return {
      page: s.currentPage,
      active: activeEl ? activeEl.dataset.page : null,
      indicator: document.querySelector('#page-indicator').textContent,
      activeThumb: window.__annotator.getThumbState().active,
    };
  });
  record(
    'clicking a thumbnail jumps to that page and updates the active thumb',
    side2.page === 2 && side2.active === '2' && side2.activeThumb === 2 && side2.indicator === 'Page 2 of 3',
    JSON.stringify(side2)
  );

  const side3 = await ev(async () => {
    window.__annotator.scrollToPage(3);
    await new Promise((r) => setTimeout(r, 300));
    const active3 = document.querySelector('.thumb.is-active');
    const out = { activeAfterScroll: active3 ? active3.dataset.page : null, indicator: document.querySelector('#page-indicator').textContent };
    document.querySelector('#btn-sidebar-collapse').click();
    await new Promise((r) => setTimeout(r, 380));
    out.collapsedClass = document.body.classList.contains('sidebar-collapsed');
    out.stored = localStorage.getItem('pdfAnnotator.sidebarCollapsed');
    out.viewerLeftCollapsed = window.__annotator.getThumbState().viewerLeft;
    out.btnPressed = document.querySelector('#btn-sidebar').getAttribute('aria-pressed');
    out.collapseHidden = document.querySelector('#sidebar').getBoundingClientRect().right <= 1;
    return out;
  });
  record(
    'scrolling updates the active thumb; collapse button hides the sidebar and remembers it',
    side3.activeAfterScroll === '3' &&
      side3.indicator === 'Page 3 of 3' &&
      side3.collapsedClass &&
      side3.stored === '1' &&
      side3.viewerLeftCollapsed < 2 &&
      side3.btnPressed === 'false' &&
      side3.collapseHidden,
    JSON.stringify(side3)
  );
  await waitReady(3);

  const side4 = await ev(async () => {
    document.querySelector('#btn-sidebar').click();
    await new Promise((r) => setTimeout(r, 380));
    return {
      collapsedClass: document.body.classList.contains('sidebar-collapsed'),
      stored: localStorage.getItem('pdfAnnotator.sidebarCollapsed'),
      viewerLeft: window.__annotator.getThumbState().viewerLeft,
      btnPressed: document.querySelector('#btn-sidebar').getAttribute('aria-pressed'),
      btnActive: document.querySelector('#btn-sidebar').classList.contains('is-active'),
    };
  });
  record(
    'sidebar toggle expands it again',
    !side4.collapsedClass && side4.stored === '0' && side4.viewerLeft > 180 && side4.btnPressed === 'true' && side4.btnActive,
    JSON.stringify(side4)
  );
  await ev(() => window.__annotator.scrollToPage(1));
  await waitReady(1);

  // 14. Pen pressure vs fineliner. Pen = pressure-varying + tapered; fineliner = constant.
  await ev(() => {
    window.__annotator.setTool('pen');
    window.__annotator.setToolSize(2);
    window.__annotator.setColor('#111827');
  });
  const nbPen = [];
  for (let i = 0; i <= 30; i++) {
    const t = i / 30;
    nbPen.push({ x: 0.08 + 0.84 * t, y: 0.073 + 0.007 * Math.sin(3 * Math.PI * t), p: 0.15 + 0.8 * t });
  }
  let r1 = await ev(pageDrawStroke, { pageNum: 1, points: nbPen, pointerId: 31, pointerType: 'pen' });
  const nbPenCount = r1.strokes;
  const save1 = await ev(async () => {
    const before = window.__annotator.getState().dirty;
    const ok = await window.__annotator.flushNotebookSave();
    await new Promise((r) => setTimeout(r, 100));
    return { before, ok, dirty: window.__annotator.getState().dirty };
  });
  let nbInk1 = null;
  let nbBase1 = null;
  try {
    nbInk1 = readInk(nbId);
    const bd = await PDFDocument.load(fs.readFileSync(nbPath));
    const bt = pageContentText(bd, 0);
    nbBase1 = { fills: fillCountIn(bt), widths: [...new Set(strokeWidthsIn(bt))].sort((a, b) => a - b) };
  } catch (_) {}
  record(
    'notebook autosave (flush) saves editable ink to the library sidecar without flattening the base PDF',
    nbPenCount === 1 &&
      save1.before === true &&
      save1.ok === true &&
      save1.dirty === false &&
      fs.existsSync(nbPath) &&
      fs.existsSync(nbInkPath) &&
      inkCountsOf(nbInk1)['1'] === 1 &&
      nbBase1 &&
      nbBase1.fills === 0 &&
      nbBase1.widths.join(',') === '0.55,0.7',
    JSON.stringify({ nbPenCount, save1, ink: inkCountsOf(nbInk1), base: nbBase1 })
  );

  await ev(() => {
    window.__annotator.setTool('fineliner');
    window.__annotator.setToolSize(2);
    window.__annotator.setColor('#1d4ed8');
  });
  const nbFine = [];
  for (let i = 0; i <= 24; i++) {
    const t = i / 24;
    nbFine.push({ x: 0.08 + 0.84 * t, y: 0.146 + 0.007 * Math.sin(2 * Math.PI * t) });
  }
  r1 = await ev(pageDrawStroke, { pageNum: 1, points: nbFine, pointerId: 32, pointerType: 'mouse' });
  const nbFineCount = r1.strokes;
  const autoT0 = Date.now();
  const autoSaved = await poll(() => {
    const s = window.__annotator.getState();
    return s.undo === 2 && s.dirty === false ? true : null;
  }, 9000);
  const autoMs = Date.now() - autoT0;
  const autoInk = readInk(nbId);
  record(
    'notebook autosave runs automatically after edits (debounced, editable sidecar)',
    nbFineCount === 2 && autoSaved === true && autoMs < 6000 && inkCountsOf(autoInk)['1'] === 2,
    `saved automatically in ${autoMs}ms; ink=${JSON.stringify(inkCountsOf(autoInk))}`
  );

  const pressureInfo = await ev(() => {
    const pen = window.__annotator.getStroke(1, 0);
    const fine = window.__annotator.getStroke(1, 1);
    const ps = pen ? pen.points.map((p) => p.p) : [];
    const fs = fine ? fine.points.map((p) => p.p) : [];
    // Width multiplier the renderer applies to the regular pen for a pressure.
    const pf = (p) => 0.82 + 0.36 * Math.min(1, Math.max(0.04, p));
    const factors = ps.map(pf);
    const canvas = document.querySelector('.page[data-page="1"] .ink-layer');
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    const measure = (xFrac, yMin, yMax) => {
      const x = Math.round(xFrac * w);
      const y0 = Math.max(0, Math.round(yMin * h));
      const y1 = Math.min(h - 1, Math.round(yMax * h));
      const data = ctx.getImageData(x, y0, 1, y1 - y0 + 1).data;
      let count = 0;
      for (let i = 3; i < data.length; i += 4) if (data[i] > 40) count++;
      return count;
    };
    return {
      zoom: window.__annotator.getState().zoom,
      penTool: pen && pen.tool,
      penWidth: pen && pen.width,
      penPoints: ps.length,
      penMin: Math.min(...ps),
      penMax: Math.max(...ps),
      penDistinct: new Set(ps).size,
      factorMin: Math.min(...factors),
      factorMax: Math.max(...factors),
      factorRatio: Math.max(...factors) / Math.min(...factors),
      fineTool: fine && fine.tool,
      fineWidth: fine && fine.width,
      finePoints: fs.length,
      fineDistinct: new Set(fs).size,
      fineAllHalf: fs.every((p) => p === 0.5),
      penEarly: measure(0.11, 0.045, 0.105),
      penLate: measure(0.72, 0.045, 0.105),
      fineEarly: measure(0.11, 0.115, 0.18),
      fineLate: measure(0.72, 0.115, 0.18),
    };
  });
  const fineMean = (pressureInfo.fineEarly + pressureInfo.fineLate) / 2;
  record(
    'pen stores real stylus pressure but applies it with low sensitivity (consistent width, no fountain-pen contrast)',
    pressureInfo.penTool === 'pen' &&
      pressureInfo.penWidth === 2 &&
      pressureInfo.penPoints >= 25 &&
      pressureInfo.penMax - pressureInfo.penMin > 0.6 &&
      pressureInfo.penDistinct > 8 &&
      pressureInfo.penMin < 0.15 &&
      pressureInfo.penMax > 0.8 &&
      pressureInfo.factorMin >= 0.8 &&
      pressureInfo.factorMax <= 1.2 &&
      pressureInfo.factorRatio >= 1.15 &&
      pressureInfo.factorRatio <= 1.45,
    JSON.stringify({
      min: pressureInfo.penMin,
      max: pressureInfo.penMax,
      distinct: pressureInfo.penDistinct,
      points: pressureInfo.penPoints,
      factorMin: +pressureInfo.factorMin.toFixed(3),
      factorMax: +pressureInfo.factorMax.toFixed(3),
      factorRatio: +pressureInfo.factorRatio.toFixed(3),
    })
  );
  record(
    'fineliner stays constant width (pressure ignored)',
    pressureInfo.fineTool === 'fineliner' &&
      pressureInfo.fineWidth === 2 &&
      pressureInfo.fineAllHalf === true &&
      pressureInfo.fineDistinct === 1,
    JSON.stringify({ distinct: pressureInfo.fineDistinct, allHalf: pressureInfo.fineAllHalf, points: pressureInfo.finePoints })
  );
  record(
    'rendered ink: pen thickness varies only gently with pressure (consistent, unlike the old fountain-pen taper) while fineliner is uniform',
    pressureInfo.penEarly >= 4 &&
      pressureInfo.penLate >= pressureInfo.penEarly &&
      pressureInfo.penLate <= pressureInfo.penEarly + 3 &&
      pressureInfo.penEarly <= fineMean &&
      pressureInfo.penLate <= fineMean * 1.3 &&
      Math.abs(pressureInfo.fineEarly - pressureInfo.fineLate) <= 1 &&
      pressureInfo.fineEarly >= 2,
    JSON.stringify({
      zoom: Math.round(pressureInfo.zoom * 100) / 100,
      penEarly: pressureInfo.penEarly,
      penLate: pressureInfo.penLate,
      fineEarly: pressureInfo.fineEarly,
      fineLate: pressureInfo.fineLate,
    })
  );

  // 15. Shape tool: auto recognition + explicit kinds + shaded fills + fallback.
  const shapeUi = await ev(() => {
    const out = {};
    window.__annotator.setTool('pen');
    out.hiddenOnPen = window.__annotator.getToolbarState().shapeBarHidden;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true, cancelable: true }));
    out.keyS = window.__annotator.getState().tool;
    out.visibleOnShape = !window.__annotator.getToolbarState().shapeBarHidden && document.querySelector('#shape-bar').getBoundingClientRect().height > 10;
    const rectBtn = document.querySelector('.shape-btn[data-shape="rect"]');
    rectBtn.click();
    out.kindRect = window.__annotator.getState().shapeKind;
    out.rectPressed = rectBtn.getAttribute('aria-pressed');
    const shaded = document.querySelector('.seg-btn[data-fill="1"]');
    const outline = document.querySelector('.seg-btn[data-fill="0"]');
    shaded.click();
    out.fillOn =
      window.__annotator.getState().shapeFill === true &&
      shaded.getAttribute('aria-pressed') === 'true' &&
      outline.getAttribute('aria-pressed') === 'false';
    outline.click();
    out.fillOff = window.__annotator.getState().shapeFill === false && outline.classList.contains('is-active');
    document.querySelector('.shape-btn[data-shape="line"]').click();
    out.fillDisabledForLine = shaded.disabled === true && outline.disabled === true;
    out.tipLine = document.querySelector('#shape-tip').textContent;
    document.querySelector('.shape-btn[data-shape="auto"]').click();
    out.fillEnabledAuto = shaded.disabled === false;
    out.tipAuto = document.querySelector('#shape-tip').textContent;
    const circleBtn = document.querySelector('.shape-btn[data-shape="circle"]');
    out.circleButton = !!circleBtn;
    out.noEllipseButton = !document.querySelector('.shape-btn[data-shape="ellipse"]');
    if (circleBtn) {
      circleBtn.click();
      out.kindCircle = window.__annotator.getState().shapeKind;
      out.tipCircle = document.querySelector('#shape-tip').textContent;
    }
    window.__annotator.setShapeKind('auto');
    out.kindAuto = window.__annotator.getState().shapeKind;
    out.toolActive = document.querySelector('.tool-btn[data-tool="shape"]').classList.contains('is-active');
    return out;
  });
  record(
    'shape tool: S shortcut + shape bar (kinds, Outline/Shaded, tips, no ellipse)',
    shapeUi.hiddenOnPen === true &&
      shapeUi.keyS === 'shape' &&
      shapeUi.toolActive === true &&
      shapeUi.visibleOnShape === true &&
      shapeUi.kindRect === 'rect' &&
      shapeUi.rectPressed === 'true' &&
      shapeUi.fillOn === true &&
      shapeUi.fillOff === true &&
      shapeUi.fillDisabledForLine === true &&
      /straight line|arrow/.test(shapeUi.tipLine) &&
      shapeUi.fillEnabledAuto === true &&
      shapeUi.circleButton === true &&
      shapeUi.noEllipseButton === true &&
      shapeUi.kindCircle === 'circle' &&
      /circle/i.test(shapeUi.tipCircle || '') &&
      shapeUi.kindAuto === 'auto' &&
      /rough shape/i.test(shapeUi.tipAuto),
    JSON.stringify(shapeUi)
  );

  const rectLoop = (x, y, w, h) => (t) => {
    if (t < 0.25) return { x: x + w * t * 4, y };
    if (t < 0.5) return { x: x + w, y: y + h * (t - 0.25) * 4 };
    if (t < 0.75) return { x: x + w - w * (t - 0.5) * 4, y: y + h };
    return { x, y: y + h - h * (t - 0.75) * 4 };
  };
  const ringLoop = (cx, cy, rx, ry, phase = 0) => (t) => ({
    x: cx + rx * Math.cos(phase + t * 2 * Math.PI),
    y: cy + ry * Math.sin(phase + t * 2 * Math.PI),
  });
  const shapes = {
    autoLine: wobbleFrac((t) => ({ x: 50 + 135 * t, y: 215 + 14 * t + Math.sin(t * 5) * 2 }), 24, 1.5, 11),
    autoRect: wobbleFrac(rectLoop(230, 195, 110, 95), 70, 3, 12),
    autoCircle: wobbleFrac(ringLoop(475, 245, 55, 55), 56, 3, 13),
    autoTriangle: wobbleFrac(
      (t) => {
        const q = t * 3;
        if (q < 1) return { x: 100 + 55 * q, y: 350 + 80 * q };
        if (q < 2) return { x: 155 - 110 * (q - 1), y: 430 };
        return { x: 45 + 55 * (q - 2), y: 430 - 80 * (q - 2) };
      },
      54,
      2.5,
      14
    ),
    autoDiamond: wobbleFrac(
      (t) => {
        const q = t * 4;
        if (q < 1) return { x: 235 + 45 * q, y: 330 + 60 * q };
        if (q < 2) return { x: 280 - 45 * (q - 1), y: 390 + 60 * (q - 1) };
        if (q < 3) return { x: 235 - 45 * (q - 2), y: 450 - 60 * (q - 2) };
        return { x: 190 + 45 * (q - 3), y: 390 - 60 * (q - 3) };
      },
      70,
      2.5,
      15
    ),
    autoSmallCircle: wobbleFrac(ringLoop(535, 755, 13, 13), 22, 0.8, 22),
    autoStar: wobbleFrac(
      (t) => {
        const a = -Math.PI / 2 + t * 2 * Math.PI;
        const r = Math.floor(t * 10) % 2 === 0 ? 62 : 26;
        return { x: 385 + Math.cos(a + Math.PI * 0.1) * r, y: 390 + Math.sin(a + Math.PI * 0.1) * r };
      },
      96,
      2.5,
      16
    ),
    autoFallback: polylineFrac([{ x: 498, y: 348 }, { x: 516, y: 388 }, { x: 558, y: 350 }], 10),
    arrowExplicit: (() => {
      const pts = [];
      for (let i = 0; i <= 18; i++) {
        const t = i / 18;
        pts.push({ x: (55 + 115 * t + Math.sin(t * 8) * 3) / A4.width, y: (520 + 55 * t + Math.cos(t * 7) * 3) / A4.height });
      }
      return pts;
    })(),
    rectShaded: wobbleFrac(rectLoop(235, 510, 120, 90), 64, 5, 17),
    circleShaded: wobbleFrac(ringLoop(480, 555, 55, 55), 48, 5, 18),
    triangleExplicit: wobbleFrac(ringLoop(110, 705, 55, 45), 48, 5, 19),
    starExplicit: wobbleFrac(ringLoop(295, 707, 60, 52, 0.4), 60, 5, 20),
    lineExplicit: wobbleFrac((t) => ({ x: 420 + 130 * t, y: 680 + 40 * t + Math.sin(t * 2 * Math.PI) * 14 }), 26, 3, 21),
  };
  const rawBboxPt = (pts) => {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of pts) {
      minX = Math.min(minX, p.x * A4.width);
      maxX = Math.max(maxX, p.x * A4.width);
      minY = Math.min(minY, p.y * A4.height);
      maxY = Math.max(maxY, p.y * A4.height);
    }
    return { minX, minY, maxX, maxY };
  };

  let shapePid = 41;
  const drawWithShape = async (points) => {
    const res = await ev(pageDrawStroke, { pageNum: 1, points, pointerId: shapePid++, pointerType: 'mouse' });
    if (res.error) throw new Error(res.error);
    return res.strokes;
  };
  await ev(() => window.__annotator.setTool('shape'));
  const counts = {};
  counts.autoLine = await drawWithShape(shapes.autoLine);
  counts.autoRect = await drawWithShape(shapes.autoRect);
  counts.autoCircle = await drawWithShape(shapes.autoCircle);
  counts.autoTriangle = await drawWithShape(shapes.autoTriangle);
  counts.autoDiamond = await drawWithShape(shapes.autoDiamond);
  counts.autoStar = await drawWithShape(shapes.autoStar);
  counts.autoSmallCircle = await drawWithShape(shapes.autoSmallCircle);
  counts.autoFallback = await drawWithShape(shapes.autoFallback);
  await ev(() => window.__annotator.setShapeKind('arrow'));
  counts.arrowExplicit = await drawWithShape(shapes.arrowExplicit);
  await ev(() => {
    window.__annotator.setShapeKind('rect');
    window.__annotator.setShapeFill(true);
  });
  counts.rectShaded = await drawWithShape(shapes.rectShaded);
  await ev(() => window.__annotator.setShapeKind('circle'));
  counts.circleShaded = await drawWithShape(shapes.circleShaded);
  await ev(() => {
    window.__annotator.setShapeFill(false);
    window.__annotator.setShapeKind('triangle');
  });
  counts.triangleExplicit = await drawWithShape(shapes.triangleExplicit);
  await ev(() => window.__annotator.setShapeKind('star'));
  counts.starExplicit = await drawWithShape(shapes.starExplicit);
  await ev(() => window.__annotator.setShapeKind('line'));
  counts.lineExplicit = await drawWithShape(shapes.lineExplicit);

  record(
    'shape strokes all committed on page 1 (16 annotations)',
    Object.values(counts).every((v, i) => v === i + 3) && counts.lineExplicit === 16,
    JSON.stringify(counts)
  );

  const shapeInfo = await ev(() => {
    const out = [];
    const n = window.__annotator.getStrokeCount(1);
    for (let i = 0; i < n; i++) {
      const s = window.__annotator.getStroke(1, i);
      const lp = s.linePaths || [];
      const bb = (pts) => {
        let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
        for (const p of pts) {
          a = Math.min(a, p.x);
          b = Math.min(b, p.y);
          c = Math.max(c, p.x);
          d = Math.max(d, p.y);
        }
        return { minX: a, minY: b, maxX: c, maxY: d };
      };
      out.push({
        tool: s.tool,
        shape: s.shape || null,
        fill: !!s.fill,
        color: s.color,
        width: s.width,
        lineCount: lp.length,
        closed: lp.map((p) => !!p.closed),
        pts: lp.map((p) => (p.points || []).length),
        fillCount: (s.fillPaths || []).length,
        fillPts: (s.fillPaths || []).map((p) => p.length),
        bbox: lp.length ? bb(lp[0].points) : null,
        linePts: lp.map((p) => p.points || []),
      });
    }
    return out;
  });
  const near = (a, b, tol) => Math.abs(a - b) <= tol;
  const bboxNear = (actual, expected, tol) =>
    actual &&
    near(actual.minX, expected.minX, tol) &&
    near(actual.maxX, expected.maxX, tol) &&
    near(actual.minY, expected.minY, tol) &&
    near(actual.maxY, expected.maxY, tol);
  // Stars are normalised so their tips sit inside the hand-drawn bounding box
  // (not all four sides are touched), so check they stay inside and fill it.
  const bboxFits = (actual, raw, minCover, tol) =>
    actual &&
    actual.minX >= raw.minX - tol &&
    actual.maxX <= raw.maxX + tol &&
    actual.minY >= raw.minY - tol &&
    actual.maxY <= raw.maxY + tol &&
    actual.maxX - actual.minX >= (raw.maxX - raw.minX) * minCover &&
    actual.maxY - actual.minY >= (raw.maxY - raw.minY) * minCover;

  const autoExpect = [
    [2, 'line', 'autoLine', false, [2]],
    [3, 'rect', 'autoRect', true, [4]],
    [4, 'circle', 'autoCircle', true, [64]],
    [5, 'triangle', 'autoTriangle', true, [3]],
    [6, 'diamond', 'autoDiamond', true, [4]],
    [7, 'star', 'autoStar', true, [10]],
    [8, 'circle', 'autoSmallCircle', true, [64]],
  ];
  const autoDetail = [];
  let autoOk = true;
  for (const [idx, kind, key, closed, pts] of autoExpect) {
    const s = shapeInfo[idx];
    const raw = rawBboxPt(shapes[key]);
    const ok =
      s.tool === 'shape' &&
      s.shape === kind &&
      s.fill === false &&
      s.fillCount === 0 &&
      s.closed.length === 1 &&
      s.closed[0] === closed &&
      s.pts[0] === pts[0] &&
      s.lineCount === 1 &&
      (kind === 'star' ? bboxFits(s.bbox, raw, 0.85, 1.5) : bboxNear(s.bbox, raw, 1.5)) &&
      s.color === '#7c3aed' &&
      s.width === 2;
    if (!ok) autoOk = false;
    autoDetail.push(`${kind}:${s.tool}/${s.shape}/pts${s.pts[0]}/bbox${ok ? 'ok' : JSON.stringify(s.bbox) + ' vs ' + JSON.stringify(raw)}`);
  }
  record('shape tool (auto): rough line, rect, circle (large + small), triangle, diamond, star snap to clean shapes', autoOk, autoDetail.join(' | '));

  const arrowS = shapeInfo[10];
  const arrowRaw = rawBboxPt(shapes.arrowExplicit);
  const triangleS = shapeInfo[13];
  const starS = shapeInfo[14];
  const lineS = shapeInfo[15];
  record(
    'shape tool (explicit): arrow, triangle, star, line use the selected kind',
    arrowS.tool === 'shape' &&
      arrowS.shape === 'arrow' &&
      arrowS.fill === false &&
      arrowS.fillCount === 0 &&
      arrowS.lineCount === 3 &&
      arrowS.closed.every((c) => c === false) &&
      bboxNear(arrowS.bbox, arrowRaw, 1.5) &&
      arrowS.linePts[1][0].x === arrowS.linePts[0][1].x &&
      arrowS.linePts[2][0].x === arrowS.linePts[0][1].x &&
      triangleS.shape === 'triangle' &&
      triangleS.pts[0] === 3 &&
      triangleS.fill === false &&
      bboxNear(triangleS.bbox, rawBboxPt(shapes.triangleExplicit), 1.5) &&
      starS.shape === 'star' &&
      starS.pts[0] === 10 &&
      bboxFits(starS.bbox, rawBboxPt(shapes.starExplicit), 0.85, 1.5) &&
      lineS.shape === 'line' &&
      lineS.pts[0] === 2 &&
      lineS.lineCount === 1 &&
      lineS.closed[0] === false &&
      near(lineS.linePts[0][0].x, shapes.lineExplicit[0].x * A4.width, 1.5) &&
      near(lineS.linePts[0][1].y, shapes.lineExplicit[shapes.lineExplicit.length - 1].y * A4.height, 1.5),
    JSON.stringify({
      arrow: { shape: arrowS.shape, lines: arrowS.lineCount, closed: arrowS.closed, shaft: arrowS.pts[0] },
      triangle: { shape: triangleS.shape, pts: triangleS.pts[0] },
      star: { shape: starS.shape, pts: starS.pts[0] },
      line: { shape: lineS.shape, pts: lineS.pts[0], closed: lineS.closed[0] },
    })
  );
  const fb = shapeInfo[9];
  record(
    'shape tool: unrecognisable stroke falls back to a freehand fineliner stroke',
    fb.tool === 'fineliner' && fb.shape === null && fb.lineCount === 0 && fb.width === 2,
    JSON.stringify({ tool: fb.tool, shape: fb.shape, lineCount: fb.lineCount })
  );

  const shade = await ev(() => {
    const canvas = document.querySelector('.page[data-page="1"] .ink-layer');
    const ctx = canvas.getContext('2d');
    const sample = (xPt, yPt) => {
      const x = Math.round((xPt / 595.28) * canvas.width);
      const y = Math.round((yPt / 841.89) * canvas.height);
      const d = ctx.getImageData(x, y, 1, 1).data;
      return [d[0], d[1], d[2], d[3]];
    };
    const rectInfo = window.__annotator.getStroke(1, 11);
    const circleInfo = window.__annotator.getStroke(1, 12);
    const center = (s) => {
      const p = s.fillPaths[0];
      let sx = 0, sy = 0;
      for (const q of p) {
        sx += q.x;
        sy += q.y;
      }
      return [sx / p.length, sy / p.length];
    };
    const rc = center(rectInfo);
    const cc = center(circleInfo);
    // Sample the middle of the first (top) edge of the plain outline rect.
    const edgePts = window.__annotator.getStroke(1, 3).linePaths[0].points;
    const edgeMid = [(edgePts[0].x + edgePts[1].x) / 2, (edgePts[0].y + edgePts[1].y) / 2];
    return {
      rectFill: rectInfo.fill === true && rectInfo.fillPaths.length === 1 && rectInfo.fillPaths[0].length === 4,
      circleFill: circleInfo.fill === true && circleInfo.fillPaths.length === 1 && circleInfo.fillPaths[0].length === 64,
      rectShaded: sample(rc[0], rc[1]),
      circleShaded: sample(cc[0], cc[1]),
      rectOutlineCenter: sample(285, 242.5),
      rectEdge: sample(edgeMid[0], edgeMid[1]),
    };
  });
  record(
    'shaded shapes store fill polygons and render a translucent fill behind the outline',
    shade.rectFill &&
      shade.circleFill &&
      shade.rectShaded[3] > 40 &&
      shade.rectShaded[3] < 120 &&
      shade.rectShaded[0] > 90 &&
      shade.rectShaded[0] < 160 &&
      shade.rectShaded[2] > 190 &&
      shade.circleShaded[3] > 40 &&
      shade.circleShaded[3] < 120 &&
      shade.rectOutlineCenter[3] === 0 &&
      shade.rectEdge[3] > 150,
    JSON.stringify(shade)
  );

  await ev(() => window.__annotator.flushNotebookSave());
  await sleep(650);
  const shapesShot = await screenshot('07-notebook-shapes.png');
  record('captured notebook shapes screenshot', !!shapesShot, shapesShot ? `${shapesShot.width}x${shapesShot.height}` : 'failed');

  // 16. Page 2: synthetic mouse pressure + scribble-to-erase.
  await ev(() => {
    window.__annotator.setTool('pen');
    window.__annotator.scrollToPage(2);
  });
  await waitReady(2);
  await sleep(150);
  const p2state = await ev(() => window.__annotator.getState());
  const p2thumb = await ev(() => window.__annotator.getThumbState());
  record(
    'active thumbnail follows page scrolling',
    p2state.currentPage === 2 && p2thumb.active === 2,
    JSON.stringify({ currentPage: p2state.currentPage, active: p2thumb.active })
  );

  await ev(() => {
    window.__annotator.setTool('pen');
    window.__annotator.setToolSize(2);
    window.__annotator.setColor('#111827');
  });
  const mouseArch = [];
  for (let i = 0; i <= 28; i++) {
    const t = i / 28;
    mouseArch.push({ x: 0.1 + 0.78 * t, y: 0.074 + 0.036 * Math.sin(Math.PI * t) });
  }
  let r2 = await ev(pageDrawStroke, { pageNum: 2, points: mouseArch, pointerId: 51, pointerType: 'mouse' });
  const archStroke = await ev(() => {
    const s = window.__annotator.getStroke(2, 0);
    const ps = s ? s.points.map((p) => p.p) : [];
    return { tool: s && s.tool, n: ps.length, min: Math.min(...ps), max: Math.max(...ps), distinct: new Set(ps).size, allValid: ps.every((p) => p >= 0.04 && p <= 1) };
  });
  record(
    'pen drawn with a mouse still gets velocity-based synthetic pressure (varying widths)',
    r2.strokes === 1 && archStroke.tool === 'pen' && archStroke.n >= 20 && archStroke.distinct >= 3 && archStroke.min < 0.45 && archStroke.allValid,
    JSON.stringify(archStroke)
  );

  const lineA = [];
  for (let i = 0; i <= 20; i++) {
    const t = i / 20;
    lineA.push({ x: (95 + 215 * t) / A4.width, y: (300 + Math.sin(t * 5) * 2) / A4.height });
  }
  const lineB = [];
  for (let i = 0; i <= 16; i++) {
    const t = i / 16;
    lineB.push({ x: (203 + 4 * t) / A4.width, y: (245 + 100 * t) / A4.height });
  }
  r2 = await ev(pageDrawStroke, { pageNum: 2, points: lineA, pointerId: 52, pointerType: 'mouse' });
  const afterA = r2.strokes;
  r2 = await ev(pageDrawStroke, { pageNum: 2, points: lineB, pointerId: 53, pointerType: 'mouse' });
  const afterB = r2.strokes;
  const scribble1 = makeScribbleFrac(140 / A4.width, 250 / A4.width, 272 / A4.height, 322 / A4.height, 5, 16);
  r2 = await ev(pageDrawStroke, { pageNum: 2, points: scribble1, pointerId: 54, pointerType: 'mouse' });
  const afterScribble = await ev(() => ({
    count: window.__annotator.getStrokeCount(2),
    firstTool: window.__annotator.getStroke(2, 0).tool,
    toast: document.querySelector('#toast').textContent,
    undo: window.__annotator.getState().undo,
  }));
  record(
    'scribble-to-erase: zigzag over two pen strokes erases them and is not itself drawn',
    afterA === 2 && afterB === 3 && afterScribble.count === 1 && afterScribble.firstTool === 'pen' && /Scribble erased 2 strokes/.test(afterScribble.toast),
    JSON.stringify({ afterA, afterB, ...afterScribble })
  );
  const scribbleUndo = await ev(() => {
    window.__annotator.undo();
    const s1 = window.__annotator.getStroke(2, 1);
    const s2 = window.__annotator.getStroke(2, 2);
    const out = {
      afterUndo: window.__annotator.getStrokeCount(2),
      aStartX: s1 && s1.points ? Math.round(s1.points[0].x) : -1,
      bStartX: s2 && s2.points ? Math.round(s2.points[0].x) : -1,
      bStartY: s2 && s2.points ? Math.round(s2.points[0].y) : -1,
      orderRestored: !!(s1 && s2 && s1.color === '#111827' && s2.tool === 'pen' && s1.points[0].x < s2.points[0].x),
    };
    window.__annotator.redo();
    out.afterRedo = window.__annotator.getStrokeCount(2);
    window.__annotator.undo();
    out.afterUndoAgain = window.__annotator.getStrokeCount(2);
    return out;
  });
  record(
    'scribble erasure is undoable (restores both strokes in order) and redoable',
    scribbleUndo.afterUndo === 3 &&
      scribbleUndo.aStartX === 95 &&
      scribbleUndo.bStartX === 203 &&
      scribbleUndo.bStartY === 245 &&
      scribbleUndo.orderRestored === true &&
      scribbleUndo.afterRedo === 1 &&
      scribbleUndo.afterUndoAgain === 3,
    JSON.stringify(scribbleUndo)
  );

  const scribble2 = makeScribbleFrac(330 / A4.width, 440 / A4.width, 470 / A4.height, 520 / A4.height, 5, 16);
  r2 = await ev(pageDrawStroke, { pageNum: 2, points: scribble2, pointerId: 55, pointerType: 'mouse' });
  const emptyScribble = await ev(() => {
    const s = window.__annotator.getStroke(2, 3);
    return { count: window.__annotator.getStrokeCount(2), tool: s && s.tool, n: s ? s.points.length : 0 };
  });
  record(
    'scribble over empty paper is kept as a normal freehand stroke',
    r2.strokes === 4 && emptyScribble.count === 4 && emptyScribble.tool === 'pen' && emptyScribble.n >= 12,
    JSON.stringify(emptyScribble)
  );

  // Scribble-to-erase must require an intentional back-and-forth scribble.
  // The fixtures below model real pen input: single print letters, connected
  // repeated letters, cursive humps and loops, an organic signature, smooth
  // waves, single circular annotations, a tiny two-turn scribble, drawn shapes
  // and short backtracks must stay ink; zigzags at any angle (including
  // rounded hairpins and very fast sparse input), progressing coils and
  // repeated loops must be accepted.
  const scribbleGate = await ev(() => {
    const G = window.AnnotatorGeometry;
    const fast = [];
    for (let i = 0; i < 160; i++) {
      const t = i / 159;
      fast.push({ x: 90 + t * 260 + Math.sin(t * 40) * 5, y: 300 + Math.sin(t * Math.PI * 2 * 13) * 18 + Math.sin(t * Math.PI * 2 * 4.2) * 24 });
    }
    const scratch = [];
    for (const seg of [[100,300,150,292],[150,292,102,308],[102,308,116,304]]) {
      for (let k = 0; k < 12; k++) { const f = k / 12; scratch.push({ x: seg[0] + (seg[2]-seg[0])*f, y: seg[1] + (seg[3]-seg[1])*f }); }
    }
    const wave = (amp) => { const pts=[]; for (let i=0;i<=16;i++){ const t=i/16; pts.push({x:(0.55+0.3*t)*595.28, y:(0.55+amp*Math.sin(Math.PI*2*t))*841.89}); } return pts; };
    const poly = (segments, per = 10) => { const pts=[]; for(const seg of segments){ for(let i=0;i<per;i++){ const f=i/per; pts.push({x:seg[0]+(seg[2]-seg[0])*f, y:seg[1]+(seg[3]-seg[1])*f}); } } const l=segments[segments.length-1]; pts.push({x:l[2],y:l[3]}); return pts; };
    const curve = (fn, n = 80) => { const pts=[]; for (let i=0;i<=n;i++) pts.push(fn(i/n)); return pts; };
    const rotate = (pts, deg, cx, cy) => { const r=deg*Math.PI/180; return pts.map(p=>{ const dx=p.x-cx, dy=p.y-cy; return { x:cx+dx*Math.cos(r)-dy*Math.sin(r), y:cy+dx*Math.sin(r)+dy*Math.cos(r) }; }); };
    const zig = ({ x=130,y=270,w=110,h=50,passes=5,angle=0,rounded=false,arc=4 }) => {
      const pts=[];
      if (!rounded) {
        for (let row=0; row<passes; row++) { const yy=y+(h*row)/(passes-1); for (let i=0;i<=16;i++){ const f=i/16; pts.push({ x: row%2===0 ? x+w*f : x+w-w*f, y: yy+Math.sin(f*Math.PI)*arc }); } }
      } else {
        for (let row=0; row<passes; row++) {
          const yy=y+(h*row)/(passes-1); const ltr=row%2===0;
          for (let i=0;i<=12;i++){ const f=i/12; pts.push({ x: ltr ? x+w*f : x+w-w*f, y: yy+Math.sin(f*Math.PI)*2 }); }
          if (row<passes-1) { const cx=ltr?x+w:x; const rad=h/(passes-1)/2, cy=yy+rad; for (let k=1;k<=8;k++){ const a=(ltr?-Math.PI/2:Math.PI/2)+Math.PI*k/8; pts.push({ x:cx+Math.cos(a)*6, y:cy+Math.sin(a)*rad }); } }
        }
      }
      return angle ? rotate(pts, angle, x+w/2, y+h/2) : pts;
    };
    const letterM = [[100,260],[100,200],[125,230],[150,200],[150,260]].map(([x,y])=>({x,y}));
    const letterW = [[100,200],[108,260],[116,230],[124,260],[132,200]].map(([x,y])=>({x,y}));
    const letterN = poly([[100,260,100,200],[100,200,140,260],[140,260,140,200]]);
    const letterZ = poly([[100,200,150,200],[150,200,100,260],[100,260,150,260]]);
    const letterE = poly([[150,200,100,200],[100,200,100,260],[100,260,150,260],[100,260,100,230],[100,230,140,230]]);
    const letterMMM = poly([[100,270,100,190],[100,190,125,240],[125,240,150,190],[150,190,150,270],[150,270,175,190],[175,190,200,240],[200,240,225,190],[225,190,225,270]]);
    const cursiveU = curve(t=>{const a=t*4*Math.PI; return {x:100+t*140+Math.sin(a)*6, y:250-Math.abs(Math.sin(a))*35};}, 80);
    const cursiveLoopy = curve(t=>{const a=t*5*Math.PI*2; return {x:100+t*120+Math.cos(a)*9, y:240+Math.sin(a)*20};}, 100);
    const cursiveLoopyTight = curve(t=>{const a=t*4*Math.PI*2; return {x:100+t*64+Math.cos(a)*8, y:240+Math.sin(a)*18};}, 90);
    const cursivePhrase = curve(t=>{const a=t*8*Math.PI; return {x:90+t*210, y:240-Math.abs(Math.sin(a))*30+Math.sin(t*9)*3};}, 160);
    const signature = curve(t=>{const e=t*t; return {x:90+t*150+Math.sin(t*17)*18*e, y:250+Math.sin(t*11)*20*e+Math.sin(t*29)*8*e};}, 80);
    const circleOnce = curve(t=>{const a=-1+t*Math.PI*2.4; return {x:200+Math.cos(a)*55, y:300+Math.sin(a)*30};}, 50);
    const tinyDoubleLoop = curve(t=>{const a=t*Math.PI*4.2; return {x:120+Math.cos(a)*10+t*4, y:250+Math.sin(a)*14};}, 50);
    const star5 = poly([[150,200,100,270],[100,270,185,235],[185,235,120,235],[120,235,170,270],[170,270,150,200]]);
    const boxShape = poly([[100,220,160,220],[160,220,160,280],[160,280,100,280],[100,280,100,220],[100,220,160,220]]);
    const intentional = [];
    for (let row=0; row<5; row++) { const yy=272+(50*row)/4; for (let i=0;i<=16;i++){ const f=i/16; const xx=row%2===0?140+110*f:250-110*f; intentional.push({x:xx, y:yy+Math.sin(f*Math.PI)*4}); } }
    // Rotated fast zigzag: 4 passes at 24 degrees, 4 samples per pass.
    const tiltSeed = [];
    for (let row=0; row<4; row++) { const yy=632+(40*row)/3; for (let i=0;i<=4;i++){ const f=i/4; tiltSeed.push({ x: row%2===0 ? 140+110*f : 250-110*f, y: yy+Math.sin(f*Math.PI)*3 }); } }
    const tilted = rotate(tiltSeed, 24, 195, 652);
    const sloppyV = [[130,280],[150,310],[170,285],[190,318],[215,290],[235,324]].map(([x,y])=>({x,y}));
    const diagZig = [[130,300],[200,260],[150,330],[220,290],[170,360],[236,318],[190,392]].map(([x,y])=>({x,y}));
    const coilPts = [];
    for (let i=0;i<=60;i++){ const t=i/20; const a=t*Math.PI*2; coilPts.push({ x:170+Math.cos(a)*24+(t*50)/3, y:300+Math.sin(a)*18 }); }
    const fig8 = (turns, prog) => { const pts=[]; const n=Math.round(turns*20); for(let i=0;i<=n;i++){ const t=i/20; const a=t*Math.PI*2; pts.push({x:170+Math.sin(a)*40+(t*prog)/turns, y:300+Math.sin(2*a)*22}); } return pts; };
    const fastSparse = [{x:140,y:272},{x:250,y:272},{x:140,y:297},{x:250,y:322}];
    const fastSparseLoop = [{x:140,y:272},{x:250,y:272},{x:140,y:297},{x:195,y:322}];
    const loopOnce = (()=>{ const pts=[]; for(let i=0;i<=28;i++){ const a=(i/24)*Math.PI*2; pts.push({x:300+Math.cos(a)*60, y:400+Math.sin(a)*40}); } return pts; })();
    const loopScribble = (()=>{ const pts=[]; for(let i=0;i<=48;i++){ const a=(i/24)*Math.PI*2; pts.push({x:300+Math.cos(a)*60, y:400+Math.sin(a)*40}); } return pts; })();
    const rounded = zig({ rounded: true, passes: 5 });
    const verticalZig = zig({ w: 110, h: 44, passes: 5, angle: 90 });
    const shortCrossout = zig({ x:150, y:290, w:62, h:20, passes:4, arc:1 });    const cases = {
      fast, scratch, wave: wave(0.02), waveTall: wave(0.05), letterM, letterW, letterN, letterZ, letterE, letterMMM, cursiveU, cursiveLoopy, cursiveLoopyTight, cursivePhrase, signature, circleOnce, tinyDoubleLoop, star5, boxShape, loopOnce, singleFig8: fig8(1,0),
      intentional, tilted, sloppyV, diagZig, coil: coilPts, fig8: fig8(2.5,20), fastSparse, fastSparseLoop, loopScribble, rounded, verticalZig, shortCrossout,
    };    return {
      ...Object.fromEntries(Object.entries(cases).map(([name, pts]) => [name, G.detectScribble(pts)])),
      fastPts: fast,
    };
  });
  const inkOnly = [
    'fast', 'scratch', 'wave', 'waveTall',
    'letterM', 'letterW', 'letterN', 'letterZ', 'letterE', 'letterMMM',
    'cursiveU', 'cursiveLoopy', 'cursiveLoopyTight', 'cursivePhrase', 'signature',
    'circleOnce', 'tinyDoubleLoop', 'star5', 'boxShape', 'loopOnce', 'singleFig8',
  ];
  const scribbleOnly = [
    'intentional', 'tilted', 'sloppyV', 'diagZig', 'coil', 'fig8',
    'fastSparse', 'fastSparseLoop', 'loopScribble', 'rounded', 'verticalZig', 'shortCrossout',
  ];
  const scribbleGateOk =
    inkOnly.every((k) => scribbleGate[k] && scribbleGate[k].scribble === false) &&
    scribbleOnly.every((k) => scribbleGate[k] && scribbleGate[k].scribble === true) &&
    scribbleGate.intentional.reversals >= 4 &&
    scribbleGate.intentional.longSweeps >= 4 &&
    scribbleGate.intentional.avgSweepRatio >= 0.72 &&
    scribbleGate.tilted.longSweeps >= 3 &&
    scribbleGate.sloppyV.longSweeps >= 4 &&
    scribbleGate.diagZig.longSweeps >= 4 &&
    scribbleGate.coil.kind === 'coil' &&
    scribbleGate.fastSparse.longSweeps >= 3;
  const brief = (r) => ({
    s: r.scribble,
    kind: r.kind,
    axis: r.axis,
    good: r.longSweeps,
    rev: r.reversals,
    avg: +(r.avgSweepRatio || 0).toFixed(2),
    cusp: r.avgCuspCos == null ? null : +r.avgCuspCos.toFixed(2),
    gr: r.goodRatio == null ? null : +r.goodRatio.toFixed(2),
    st: r.straightness == null ? null : +r.straightness.toFixed(2),
  });
  record(
    'scribble detection rejects handwriting (letters, connected words, cursive humps/loops, signatures), gentle waves, single circles, tiny loops, shapes and short backtracks; accepts intentional zigzags (tilted, vertical, sloppy, diagonal, rounded, sparse), coils and repeated loops',
    scribbleGateOk,
    JSON.stringify(Object.fromEntries([...inkOnly, ...scribbleOnly].map((k) => [k, brief(scribbleGate[k])])))
  );

  // Drawing fast cursive writing across an existing stroke must not erase it.
  await ev(() => {
    window.__annotator.setTool('pen');
    window.__annotator.setToolSize(2);
    window.__annotator.setColor('#111827');
  });
  const crossLine = [];
  for (let i = 0; i <= 20; i++) {
    const t = i / 20;
    crossLine.push({ x: (110 + 380 * t) / A4.width, y: (303 + Math.sin(t * 4) * 2) / A4.height, p: 0.5 });
  }
  const crossBefore = await ev(pageDrawStroke, { pageNum: 2, points: crossLine, pointerId: 58, pointerType: 'pen' });
  const fastWriteFrac = scribbleGate.fastPts.map((p) => ({ x: p.x / A4.width, y: p.y / A4.height, p: 0.5 }));
  const fastWriteDraw = await ev(pageDrawStroke, { pageNum: 2, points: fastWriteFrac, pointerId: 59, pointerType: 'pen' });
  const fastWriteState = await ev(() => {
    const s4 = window.__annotator.getStroke(2, 4);
    const s5 = window.__annotator.getStroke(2, 5);
    return {
      count: window.__annotator.getStrokeCount(2),
      undo: window.__annotator.getState().undo,
      crossStillThere: !!s4 && !!s5 && s5 !== s4,
      crossTool: s4 && s4.tool,
      crossStartX: s4 && s4.points.length ? s4.points[0].x : -1,
      fastTool: s5 && s5.tool,
      fastStartX: s5 && s5.points.length ? s5.points[0].x : -1,
      lastUndoType: window.__annotator.getState().undo,
    };
  });
  record(
    'fast cursive writing across existing ink does not accidentally trigger scribble-to-erase (kept as a new stroke; earlier ink untouched)',
    crossBefore.strokes === 5 &&
      fastWriteDraw.strokes === 6 &&
      fastWriteState.count === 6 &&
      fastWriteState.crossStillThere === true &&
      fastWriteState.crossTool === 'pen' &&
      fastWriteState.crossStartX < 115 &&
      fastWriteState.fastTool === 'pen' &&
      fastWriteState.fastStartX > 85 &&
      fastWriteState.fastStartX < 100,
    JSON.stringify({ crossBefore: crossBefore.strokes, fastWriteDraw: fastWriteDraw.strokes, ...fastWriteState })
  );
  await ev(() => {
    window.__annotator.undo();
    window.__annotator.undo();
  });
  const afterFastUndo = await ev(() => window.__annotator.getStrokeCount(2));
  record('undoing the fast-writing test restores page 2 to its previous strokes', afterFastUndo === 4, String(afterFastUndo));

  await ev(() => {
    window.__annotator.setTool('fineliner');
    window.__annotator.setToolSize(2);
    window.__annotator.setColor('#1d4ed8');
  });
  const lineC = [];
  for (let i = 0; i <= 20; i++) {
    const t = i / 20;
    lineC.push({ x: (95 + 215 * t) / A4.width, y: (660 + Math.sin(t * 5) * 2) / A4.height });
  }
  r2 = await ev(pageDrawStroke, { pageNum: 2, points: lineC, pointerId: 56, pointerType: 'mouse' });
  const afterC = r2.strokes;
  const scribble3 = makeScribbleFrac(140 / A4.width, 250 / A4.width, 634 / A4.height, 684 / A4.height, 5, 16);
  r2 = await ev(pageDrawStroke, { pageNum: 2, points: scribble3, pointerId: 57, pointerType: 'mouse' });
  const fineScribble = await ev(() => {
    const out = { afterErase: window.__annotator.getStrokeCount(2) };
    window.__annotator.undo();
    const s = window.__annotator.getStroke(2, 4);
    out.afterUndo = window.__annotator.getStrokeCount(2);
    out.restoredTool = s && s.tool;
    out.restoredColor = s && s.color;
    return out;
  });
  record(
    'scribble-to-erase also works with the fineliner',
    afterC === 5 && r2.strokes === 4 && fineScribble.afterErase === 4 && fineScribble.afterUndo === 5 && fineScribble.restoredTool === 'fineliner' && fineScribble.restoredColor === '#1d4ed8',
    JSON.stringify({ afterC, erased: r2.strokes, ...fineScribble })
  );

  // Scribbling really fast: the browser may only report the 4 turns/corners
  // of a 3-pass zigzag. It must still erase the ink it crosses (and undo it).
  await ev(() => {
    window.__annotator.setTool('pen');
    window.__annotator.setToolSize(2);
    window.__annotator.setColor('#111827');
  });
  const fastZigzag = [
    { x: 140 / A4.width, y: 634 / A4.height },
    { x: 250 / A4.width, y: 634 / A4.height },
    { x: 140 / A4.width, y: 660 / A4.height },
    { x: 250 / A4.width, y: 684 / A4.height },
  ];
  const fastScribbleDraw = await ev(pageDrawStroke, { pageNum: 2, points: fastZigzag, pointerId: 64, pointerType: 'pen' });
  const fastScribbleState = await ev(() => {
    const out = {
      count: window.__annotator.getStrokeCount(2),
      toast: document.querySelector('#toast').textContent,
      undo: window.__annotator.getState().undo,
    };
    window.__annotator.undo();
    out.afterUndo = window.__annotator.getStrokeCount(2);
    out.restoredTool = window.__annotator.getStroke(2, 4) && window.__annotator.getStroke(2, 4).tool;
    out.restoredColor = window.__annotator.getStroke(2, 4) && window.__annotator.getStroke(2, 4).color;
    return out;
  });
  record(
    'scribble-to-erase works for a very fast, sparse 4-point zigzag over ink (and undo restores the erased stroke)',
    fastScribbleDraw.strokes === 4 &&
      fastScribbleState.count === 4 &&
      /Scribble erased 1 stroke/.test(fastScribbleState.toast) &&
      fastScribbleState.afterUndo === 5 &&
      fastScribbleState.restoredTool === 'fineliner' &&
      fastScribbleState.restoredColor === '#1d4ed8',
    JSON.stringify({ draw: fastScribbleDraw.strokes, ...fastScribbleState })
  );
  // Real fast tilted zigzag (arbitrary angle) and a progressing coil over
  // existing ink must erase it too (and each erase is undoable). The tilted
  // zigzag is a true back-and-forth set of passes, rotated 18°: 4 passes with
  // 8 samples each.
  const tiltZig = [];
  for (let row = 0; row < 4; row++) {
    const yy = 634 + row * 16;
    for (let i = 0; i <= 8; i++) {
      const f = i / 8;
      tiltZig.push({ x: row % 2 === 0 ? 150 + 90 * f : 240 - 90 * f, y: yy + Math.sin(f * Math.PI) * 2 });
    }
  }
  const tiltRad = (18 * Math.PI) / 180;
  const tiltFrac = tiltZig.map((p) => {
    const dx = p.x - 195;
    const dy = p.y - 660;
    return {
      x: (195 + dx * Math.cos(tiltRad) - dy * Math.sin(tiltRad)) / A4.width,
      y: (660 + dx * Math.sin(tiltRad) + dy * Math.cos(tiltRad)) / A4.height,
      p: 0.5,
    };
  });
  const tiltDraw = await ev(pageDrawStroke, { pageNum: 2, points: tiltFrac, pointerId: 65, pointerType: 'pen' });
  const tiltState = await ev(() => {
    const out = { count: window.__annotator.getStrokeCount(2), toast: document.querySelector('#toast').textContent };
    window.__annotator.undo();
    out.afterUndo = window.__annotator.getStrokeCount(2);
    return out;
  });
  record(
    'scribble-to-erase works for a fast tilted zigzag at an arbitrary angle over ink (and undo restores the erased stroke)',
    tiltDraw.strokes === 4 && tiltState.count === 4 && /Scribble erased 1 stroke/.test(tiltState.toast) && tiltState.afterUndo === 5,
    JSON.stringify({ draw: tiltDraw.strokes, ...tiltState })
  );
  const coilFrac = [];
  for (let i = 0; i <= 60; i++) {
    const t = i / 20;
    const a = t * Math.PI * 2;
    coilFrac.push({ x: (200 + Math.cos(a) * 24 + (t * 46) / 3) / A4.width, y: (660 + Math.sin(a) * 20) / A4.height, p: 0.5 });
  }
  const coilDraw = await ev(pageDrawStroke, { pageNum: 2, points: coilFrac, pointerId: 66, pointerType: 'pen' });
  const coilState = await ev(() => {
    const out = { count: window.__annotator.getStrokeCount(2), toast: document.querySelector('#toast').textContent };
    window.__annotator.undo();
    out.afterUndo = window.__annotator.getStrokeCount(2);
    return out;
  });
  record(
    'scribble-to-erase works for a progressing 3-loop coil over ink (and undo restores the erased stroke)',
    coilDraw.strokes === 4 && coilState.count === 4 && /Scribble erased 1 stroke/.test(coilState.toast) && coilState.afterUndo === 5,
    JSON.stringify({ draw: coilDraw.strokes, ...coilState })
  );

  // Path-limited erase: only ink the gesture actually crosses is removed.
  // A and B run through the zigzag passes and must go; E sits in the empty
  // middle of the zigzag band and C just below the last pass (inside the
  // old padded bounding box) but neither is touched by the pen path, so both
  // must survive. Undo restores A and B in their original slots.
  await ev(() => {
    window.__annotator.setTool('pen');
    window.__annotator.setToolSize(2);
    window.__annotator.setColor('#111827');
  });
  const segStroke = (x1, y1, x2, y2, n) => {
    const pts = [];
    for (let i = 0; i <= n; i++) {
      const f = i / n;
      pts.push({ x: (x1 + (x2 - x1) * f) / A4.width, y: (y1 + (y2 - y1) * f) / A4.height, p: 0.5 });
    }
    return pts;
  };
  const pathStrokes = [
    segStroke(220, 690, 220, 782, 24), // A: vertical, crosses every pass
    segStroke(145, 700, 295, 772, 24), // B: diagonal, crosses the middle passes
    segStroke(140, 780, 300, 780, 24), // C: below the last pass, inside old pad
    segStroke(175, 736, 265, 736, 24), // E: inside the band, between passes
  ];
  let pathDrawCount = 0;
  for (let i = 0; i < pathStrokes.length; i++) {
    r2 = await ev(pageDrawStroke, { pageNum: 2, points: pathStrokes[i], pointerId: 70 + i, pointerType: 'pen' });
    pathDrawCount = r2.strokes;
  }
  const pathZigFrac = [];
  for (let row = 0; row < 4; row++) {
    const yy = 700 + row * 24;
    for (let i = 0; i <= 12; i++) {
      const f = i / 12;
      pathZigFrac.push({ x: (row % 2 === 0 ? 160 + 120 * f : 280 - 120 * f) / A4.width, y: yy / A4.height, p: 0.5 });
    }
  }
  r2 = await ev(pageDrawStroke, { pageNum: 2, points: pathZigFrac, pointerId: 74, pointerType: 'pen' });
  const pathErase = await ev(() => {
    const starts = [];
    for (let i = 0; i < window.__annotator.getStrokeCount(2); i++) {
      const s = window.__annotator.getStroke(2, i);
      starts.push({ x: Math.round(s.points[0].x), y: Math.round(s.points[0].y), tool: s.tool });
    }
    const toast = document.querySelector('#toast').textContent;
    window.__annotator.undo();
    const afterUndo = window.__annotator.getStrokeCount(2);
    const a = window.__annotator.getStroke(2, 5);
    const b = window.__annotator.getStroke(2, 6);
    const restored = [
      { x: Math.round(a.points[0].x), y: Math.round(a.points[0].y) },
      { x: Math.round(b.points[0].x), y: Math.round(b.points[0].y) },
    ];
    for (let i = 0; i < 4; i++) window.__annotator.undo();
    return { starts, toast, afterUndo, restored, finalCount: window.__annotator.getStrokeCount(2) };
  });
  const hasStart = (x, y) => pathErase.starts.some((p) => Math.abs(p.x - x) <= 2 && Math.abs(p.y - y) <= 2);
  record(
    'path-limited scribble-to-erase removes only the two strokes the zigzag crosses, keeps ink inside the band and just outside the last pass (both would have been erased by the old padded bbox), and undo restores the erased pair in order',
    pathDrawCount === 9 &&
      r2.strokes === 7 &&
      /Scribble erased 2 strokes/.test(pathErase.toast) &&
      !hasStart(220, 690) &&
      !hasStart(145, 700) &&
      hasStart(140, 780) &&
      hasStart(175, 736) &&
      pathErase.afterUndo === 9 &&
      Math.abs(pathErase.restored[0].x - 220) <= 2 &&
      Math.abs(pathErase.restored[0].y - 690) <= 2 &&
      Math.abs(pathErase.restored[1].x - 145) <= 2 &&
      Math.abs(pathErase.restored[1].y - 700) <= 2 &&
      pathErase.finalCount === 5,
    JSON.stringify({ pathDrawCount, afterScribble: r2.strokes, ...pathErase })
  );

  // A hand-written connected "M" (two tall humps) drawn over existing ink is
  // ordinary handwriting, not a crossing-out gesture: both the old ink and
  // the new letter stroke must remain.
  const inkLine = segStroke(120, 816, 330, 816, 24);
  r2 = await ev(pageDrawStroke, { pageNum: 2, points: inkLine, pointerId: 76, pointerType: 'pen' });
  const inkLineCount = r2.strokes;
  const mLetter = [];
  const mSegs = [[180, 830, 180, 770], [180, 770, 205, 805], [205, 805, 230, 770], [230, 770, 230, 830]];
  for (const seg of mSegs) {
    for (let i = 0; i < 12; i++) {
      const f = i / 12;
      mLetter.push({ x: (seg[0] + (seg[2] - seg[0]) * f) / A4.width, y: (seg[1] + (seg[3] - seg[1]) * f) / A4.height, p: 0.5 });
    }
  }
  mLetter.push({ x: mSegs[3][2] / A4.width, y: mSegs[3][3] / A4.height, p: 0.5 });
  r2 = await ev(pageDrawStroke, { pageNum: 2, points: mLetter, pointerId: 77, pointerType: 'pen' });
  const mOverInk = await ev(() => {
    const line = window.__annotator.getStroke(2, 5);
    const letter = window.__annotator.getStroke(2, 6);
    const out = {
      count: window.__annotator.getStrokeCount(2),
      lineStart: line && line.points.length ? { x: Math.round(line.points[0].x), y: Math.round(line.points[0].y) } : null,
      letterStart: letter && letter.points.length ? { x: Math.round(letter.points[0].x), y: Math.round(letter.points[0].y) } : null,
      letterTool: letter && letter.tool,
    };
    window.__annotator.undo();
    window.__annotator.undo();
    out.afterUndo = window.__annotator.getStrokeCount(2);
    return out;
  });
  record(
    'handwriting (a connected print M) drawn across existing ink does not trigger scribble-to-erase; both the old ink and the new letter stroke are kept',
    inkLineCount === 6 &&
      r2.strokes === 7 &&
      mOverInk.count === 7 &&
      mOverInk.lineStart &&
      Math.abs(mOverInk.lineStart.x - 120) <= 2 &&
      Math.abs(mOverInk.lineStart.y - 816) <= 2 &&
      mOverInk.letterStart &&
      Math.abs(mOverInk.letterStart.x - 180) <= 3 &&
      Math.abs(mOverInk.letterStart.y - 830) <= 3 &&
      mOverInk.letterTool === 'pen' &&
      mOverInk.afterUndo === 5,
    JSON.stringify({ inkLineCount, draw: r2.strokes, ...mOverInk })
  );
  await sleep(500);
  const p2Shot = await screenshot('07b-notebook-page2.png');
  record('captured notebook page 2 screenshot', !!p2Shot, p2Shot ? `${p2Shot.width}x${p2Shot.height}` : 'failed');

  // 17. Add a page to the notebook (flushes first, appends paper, autosaves).
  const addRes = await ev(async () => {
    const before = window.__annotator.getState();
    const ok = await window.__annotator.addNotebookPage();
    await new Promise((r) => setTimeout(r, 450));
    const after = window.__annotator.getState();
    return {
      ok,
      beforePages: before.pageCount,
      afterPages: after.pageCount,
      itemPageCount: after.itemPageCount,
      currentPage: after.currentPage,
      loading: after.loading,
      title: after.title,
      isNotebook: after.isNotebook,
      undo: after.undo,
      dirty: after.dirty,
      indicator: document.querySelector('#page-indicator').textContent,
    };
  });
  record(
    'Add page appends a sheet of the same paper (3 → 4 pages) and jumps to it',
    addRes.ok === true && addRes.beforePages === 3 && addRes.afterPages === 4 && addRes.itemPageCount === 4 && addRes.currentPage === 4 && addRes.loading === false && addRes.title === 'Smoke Notebook' && addRes.isNotebook === true && addRes.indicator === 'Page 4 of 4',
    JSON.stringify(addRes)
  );
  await waitReady(4);
  await ev(() => window.__annotator.waitForThumb(4, 15000));
  await ev(() => {
    window.__annotator.setTool('pen');
    window.__annotator.setToolSize(2.5);
    window.__annotator.setColor('#dc2626');
  });
  const p4stroke = [];
  for (let i = 0; i <= 26; i++) {
    const t = i / 26;
    p4stroke.push({ x: 0.15 + 0.7 * t, y: 0.1 + 0.02 * Math.sin(2 * Math.PI * t) + 0.02 * t, p: 0.3 + 0.6 * t });
  }
  r2 = await ev(pageDrawStroke, { pageNum: 4, points: p4stroke, pointerId: 61, pointerType: 'pen' });
  const p4drawn = r2.strokes;
  const save4 = await ev(async () => {
    const ok = await window.__annotator.flushNotebookSave();
    await new Promise((r) => setTimeout(r, 120));
    const s = window.__annotator.getState();
    const lib = await window.__annotator.getLibrary();
    const item = lib.find((i) => i.id === s.itemId);
    return { ok, dirty: s.dirty, itemPageCount: item ? item.pageCount : null, libPaper: item ? item.paper : null };
  });
  const thumb4 = await ev(async () => {
    await window.__annotator.refreshLibrary().catch(() => {});
    const ts = window.__annotator.getThumbState();
    const canvas = document.querySelector('.thumb[data-page="4"] .thumb-canvas');
    let nonWhite = 0;
    if (canvas && canvas.width) {
      const d = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
      for (let i = 0; i < d.length; i += 16) if (d[i] < 245 || d[i + 1] < 245 || d[i + 2] < 245) nonWhite++;
    }
    return { ...ts, domCount: document.querySelectorAll('.thumb').length, thumb4NonWhite: nonWhite };
  });
  record(
    'new page has its own thumbnail, paper and autosaved ink',
    p4drawn === 1 && save4.ok === true && save4.dirty === false && save4.itemPageCount === 4 && save4.libPaper === 'lined' && thumb4.count === 4 && thumb4.domCount === 4 && thumb4.ready === 4 && thumb4.active === 4 && thumb4.thumb4NonWhite > 300,
    JSON.stringify({ p4drawn, save4, thumb4 })
  );
  await sleep(400);
  const page4Shot = await screenshot('08-notebook-page4.png');
  record('captured notebook 4-page screenshot', !!page4Shot, page4Shot ? `${page4Shot.width}x${page4Shot.height}` : 'failed');

  // 18. Notebook export + on-disk autosave contents.
  let nbExportB64 = null;
  try {
    nbExportB64 = await ev(() => window.__annotator.exportBase64());
  } catch (err) {
    record('notebook export succeeds', false, err.message);
  }
  const nbExportBytes = nbExportB64 ? Buffer.from(nbExportB64, 'base64') : null;
  if (nbExportBytes) fs.writeFileSync(path.join(ARTIFACT_DIR, 'notebook-exported.pdf'), nbExportBytes);
  try {
    const nbDoc = await PDFDocument.load(nbExportBytes);
    const diskDoc = await PDFDocument.load(fs.readFileSync(nbPath));
    const p1Text = pageContentText(nbDoc, 0);
    const p1Widths = strokeWidthsIn(p1Text);
    const p1Distinct = [...new Set(p1Widths)].sort((a, b) => a - b);
    const p2Text = pageContentText(nbDoc, 1);
    const p4Text = pageContentText(nbDoc, 3);
    const p1DiskText = pageContentText(diskDoc, 0);
    const p4DiskText = pageContentText(diskDoc, 3);
    const segCount = (t) => (t.match(/\bl\b/g) || []).length;
    const penRibbon = /0\.0666[^\n]* rg\n([\s\S]*?)\nh\nf/.exec(p1Text);
    const penRibbonSegs = penRibbon ? (penRibbon[1].match(/ l\n/g) || []).length : 0;
    const nbInk = readInk(nbId);
    const inkCounts = inkCountsOf(nbInk);
    record(
      'exported notebook PDF has 4 pages and persists under data/library',
      nbDoc.getPageCount() === 4 && diskDoc.getPageCount() === 4 && nbExportBytes.length > 1500 && fs.existsSync(nbPath),
      `${nbExportBytes.length} bytes, export pages=${nbDoc.getPageCount()}, disk pages=${diskDoc.getPageCount()}`
    );
    record(
      'exported page 1 flattens pen/fineliner/highlighter as filled vector ribbons (round joins, translucent shape fill)',
      fillCountIn(p1Text) >= 4 &&
        penRibbonSegs >= 40 &&
        p1Distinct.includes(2) &&
        p1Distinct.includes(0.55) &&
        /\b1 J\b/.test(p1Text) &&
        /\nS\n/.test(p1Text) &&
        /\b2 w\b/.test(p1Text) &&
        (p1Text.match(/\/GS/g) || []).length >= 5,
      `fills=${fillCountIn(p1Text)} penRibbonSegs=${penRibbonSegs} distinct widths (${p1Distinct.length}): ${p1Distinct.slice(0, 12).join(', ')}`
    );
    record(
      'library autosave keeps the base PDF unflattened (editable sidecar holds page 1 + page 4 ink) while export flattens it',
      strokeWidthsIn(p1DiskText).length <= 40 &&
        segCount(p4DiskText) <= 40 &&
        segCount(p4Text) > 40 &&
        segCount(p2Text) > 40 &&
        fillCountIn(p1DiskText) === 0 &&
        fillCountIn(p4DiskText) === 0 &&
        inkCounts['1'] >= 10 &&
        inkCounts['2'] === 5 &&
        inkCounts['4'] === 1,
      JSON.stringify({
        p1DiskW: strokeWidthsIn(p1DiskText).length,
        segP2: segCount(p2Text),
        segP4: segCount(p4Text),
        segP4Disk: segCount(p4DiskText),
        p1DiskFills: fillCountIn(p1DiskText),
        inkCounts,
      })
    );
  } catch (err) {
    record('exported notebook PDF parses with pdf-lib', false, err.message);
  }

  // 19. Back home: notebook card, reopen from library (editable ink), isometric paper, delete.
  const preHomeCounts = await ev(() => ({
    p1: window.__annotator.getStrokeCount(1),
    p2: window.__annotator.getStrokeCount(2),
    p3: window.__annotator.getStrokeCount(3),
    p4: window.__annotator.getStrokeCount(4),
  }));
  const homeNb = await ev(async () => {
    const ok = await window.__annotator.goHome();
    await new Promise((r) => setTimeout(r, 150));
    const cards = Array.from(document.querySelectorAll('.lib-card')).map((c) => ({
      id: c.dataset.id,
      kind: c.dataset.kind,
      title: c.querySelector('.lib-title').textContent,
      sub: c.querySelector('.lib-sub').textContent,
      badge: c.querySelector('.lib-badge') ? c.querySelector('.lib-badge').textContent : null,
      img: !!c.querySelector('.lib-thumb img'),
    }));
    return { ok, cards, homeVisible: !document.body.classList.contains('has-document'), cardCount: document.querySelectorAll('.lib-card').length, libraryCount: window.__annotator.getState().libraryCount };
  });
  const nbCard = homeNb.cards.find((c) => c.id === nbId);
  record(
    'notebook appears on the home screen with paper badge + page count',
    homeNb.ok === true &&
      homeNb.homeVisible &&
      !!nbCard &&
      nbCard.kind === 'notebook' &&
      nbCard.title === 'Smoke Notebook' &&
      nbCard.badge === 'Lined notebook' &&
      nbCard.sub === 'Wide ruled · 4 pages' &&
      homeNb.cardCount === homeNb.libraryCount,
    JSON.stringify(nbCard)
  );
  await sleep(250);
  const homeNbShot = await screenshot('09-home-notebook.png');
  record('captured home-library-with-notebook screenshot', !!homeNbShot, homeNbShot ? `${homeNbShot.width}x${homeNbShot.height}` : 'failed');

  const reopenClick = await ev((id) => {
    const btn = document.querySelector(`.lib-card[data-id="${id}"] .lib-open`);
    if (!btn) return false;
    btn.click();
    return true;
  }, nbId);
  const nbReopen = await poll(() => {
    const s = window.__annotator.getState();
    return !s.loading && s.isNotebook && s.pageCount === 4 && s.title === 'Smoke Notebook' ? s : null;
  }, 25000);
  await waitReady(1);
  await ev(() => window.__annotator.waitForThumb(1, 15000));
  const reopenCounts = await ev(() => ({
    p1: window.__annotator.getStrokeCount(1),
    p2: window.__annotator.getStrokeCount(2),
    p3: window.__annotator.getStrokeCount(3),
    p4: window.__annotator.getStrokeCount(4),
    undo: window.__annotator.getState().undo,
    dirty: window.__annotator.getState().dirty,
  }));
  let nbBaseAfterReopen = null;
  try {
    const bd = await PDFDocument.load(fs.readFileSync(nbPath));
    const bt = pageContentText(bd, 0);
    nbBaseAfterReopen = { fills: fillCountIn(bt), widths: [...new Set(strokeWidthsIn(bt))].sort((a, b) => a - b) };
  } catch (_) {}
  record(
    'reopening the notebook from the library restores all 4 pages with editable annotations (clean state, base PDF still unflattened)',
    reopenClick === true &&
      !!nbReopen &&
      nbReopen.undo === 0 &&
      reopenCounts.p1 === preHomeCounts.p1 &&
      reopenCounts.p2 === preHomeCounts.p2 &&
      reopenCounts.p3 === 0 &&
      reopenCounts.p4 === preHomeCounts.p4 &&
      reopenCounts.dirty === false &&
      nbBaseAfterReopen &&
      nbBaseAfterReopen.fills === 0 &&
      nbBaseAfterReopen.widths.join(',') === '0.55,0.7',
    JSON.stringify({ reopenClick, pages: nbReopen && nbReopen.pageCount, preHomeCounts, ...reopenCounts, base: nbBaseAfterReopen })
  );

  // Restored annotations are real editable strokes: erase one, undo it, draw a
  // new one, undo it — all without flattening anything.
  await ev(() => {
    window.__annotator.scrollToPage(2);
    window.__annotator.setTool('eraser');
  });
  await waitReady(2);
  const eraseRestored = await ev(pageEraseAt, {
    pageNum: 2,
    x: 150 / A4.width,
    y: 660 / A4.height,
    pointerId: 81,
    pointerType: 'mouse',
  });
  const eraseRestoredState = await ev(() => ({
    count: window.__annotator.getStrokeCount(2),
    dirty: window.__annotator.getState().dirty,
    undo: window.__annotator.getState().undo,
  }));
  const undoRestored = await ev(() => {
    window.__annotator.undo();
    return {
      count: window.__annotator.getStrokeCount(2),
      dirty: window.__annotator.getState().dirty,
      redo: window.__annotator.getState().redo,
    };
  });
  const reopenDrawPts = [];
  for (let i = 0; i <= 16; i++) {
    const t = i / 16;
    reopenDrawPts.push({ x: 0.55 + 0.3 * t, y: 0.55 + 0.02 * Math.sin(Math.PI * 2 * t), p: 0.5 });
  }
  await ev(() => {
    window.__annotator.setTool('pen');
    window.__annotator.setToolSize(2);
    window.__annotator.setColor('#7c3aed');
  });
  const drawAfterReopen = await ev(pageDrawStroke, { pageNum: 2, points: reopenDrawPts, pointerId: 82, pointerType: 'pen' });
  const drawAfterReopenState = await ev(() => ({
    count: window.__annotator.getStrokeCount(2),
    dirty: window.__annotator.getState().dirty,
  }));
  const undoDrawAfterReopen = await ev(() => {
    window.__annotator.undo();
    return {
      count: window.__annotator.getStrokeCount(2),
      dirty: window.__annotator.getState().dirty,
    };
  });
  record(
    'annotations restored from the library stay fully editable (erase an existing stroke, undo, draw a new one, undo)',
    eraseRestored.strokes === preHomeCounts.p2 - 1 &&
      eraseRestoredState.count === preHomeCounts.p2 - 1 &&
      eraseRestoredState.dirty === true &&
      eraseRestoredState.undo >= 1 &&
      undoRestored.count === preHomeCounts.p2 &&
      undoRestored.dirty === false &&
      undoRestored.redo >= 1 &&
      drawAfterReopen.strokes === preHomeCounts.p2 + 1 &&
      drawAfterReopenState.count === preHomeCounts.p2 + 1 &&
      drawAfterReopenState.dirty === true &&
      undoDrawAfterReopen.count === preHomeCounts.p2 &&
      undoDrawAfterReopen.dirty === false,
    JSON.stringify({
      preHomeCounts,
      eraseRestored,
      eraseRestoredState,
      undoRestored,
      drawAfterReopen: drawAfterReopen.strokes,
      drawAfterReopenState,
      undoDrawAfterReopen,
    })
  );
  await ev(() => window.__annotator.scrollToPage(1));
  await waitReady(1);
  await sleep(300);
  const reopenedShot = await screenshot('10-notebook-reopened.png');
  record('captured reopened-notebook screenshot', !!reopenedShot, reopenedShot ? `${reopenedShot.width}x${reopenedShot.height}` : 'failed');

  await ev(() => window.__annotator.goHome());
  await sleep(120);
  const isoCreate = await ev(async () => {
    const item = await window.__annotator.createNotebook({ title: 'Iso Sketch', paper: 'isometric', pages: 2, open: false });
    await window.__annotator.refreshLibrary();
    await new Promise((r) => setTimeout(r, 100));
    const card = document.querySelector(`.lib-card[data-id="${item.id}"]`);
    const lib = await window.__annotator.getLibrary();
    return {
      id: item.id,
      kind: item.kind,
      paper: item.paper,
      pageCount: item.pageCount,
      title: item.title,
      cardFound: !!card,
      badge: card && card.querySelector('.lib-badge') ? card.querySelector('.lib-badge').textContent : null,
      sub: card && card.querySelector('.lib-sub') ? card.querySelector('.lib-sub').textContent : null,
      stillHome: !document.body.classList.contains('has-document'),
      libLen: lib.length,
      cardCount: document.querySelectorAll('.lib-card').length,
    };
  });
  const isoPath = isoCreate.id ? path.join(ROOT, '.smoke', 'data', 'library', `${isoCreate.id}.pdf`) : '';
  record(
    'createNotebook() adds an isometric notebook card to the library without opening it',
    isoCreate.kind === 'notebook' &&
      isoCreate.paper === 'isometric' &&
      isoCreate.pageCount === 2 &&
      isoCreate.title === 'Iso Sketch' &&
      isoCreate.cardFound &&
      isoCreate.badge === 'Isometric notebook' &&
      isoCreate.sub === 'Dots only · 2 pages' &&
      isoCreate.stillHome &&
      isoCreate.cardCount === isoCreate.libLen &&
      fs.existsSync(isoPath),
    JSON.stringify(isoCreate)
  );
  await sleep(250);
  const homeNotebooksShot = await screenshot('11-home-notebooks.png');
  record('captured home screen with two notebooks', !!homeNotebooksShot, homeNotebooksShot ? `${homeNotebooksShot.width}x${homeNotebooksShot.height}` : 'failed');

  const delRes = await ev(async (id) => {
    const card = document.querySelector(`.lib-card[data-id="${id}"]`);
    const btn = card && card.querySelector('.lib-delete');
    if (!btn) return { found: false };
    btn.click();
    await new Promise((r) => setTimeout(r, 80));
    const confirmOpen = window.__annotator.isConfirmOpen();
    const title = document.querySelector('#confirm-title').textContent;
    const focus = document.activeElement && document.activeElement.id;
    window.__annotator.answerConfirm(true);
    await new Promise((r) => setTimeout(r, 500));
    const lib = await window.__annotator.getLibrary();
    return {
      found: true,
      confirmOpen,
      title,
      focus,
      stillInLib: lib.some((i) => i.id === id),
      cardGone: !document.querySelector(`.lib-card[data-id="${id}"]`),
      libLen: lib.length,
      cardCount: document.querySelectorAll('.lib-card').length,
    };
  }, isoCreate.id);
  record(
    'deleting a library card asks for confirmation, then removes the card and its files',
    delRes.found === true &&
      delRes.confirmOpen === true &&
      /Remove/.test(delRes.title) &&
      delRes.focus === 'confirm-cancel' &&
      delRes.stillInLib === false &&
      delRes.cardGone === true &&
      delRes.libLen === delRes.cardCount &&
      !fs.existsSync(isoPath) &&
      !fs.existsSync(isoPath.replace(/\.pdf$/, '.jpg')),
    JSON.stringify(delRes)
  );

  // 20. Paper variants: spacing options, graph paper and dotted isometric paper.
  const paperCases = [
    ['lined', 'wide'],
    ['lined', 'narrow'],
    ['squared', 'wide'],
    ['squared', 'narrow'],
    ['graph', 'narrow'],
    ['graph', 'wide'],
    ['dotted', 'narrow'],
    ['dotted', 'wide'],
    ['isometric', 'dots'],
  ];
  const paperB64 = await ev(async (cases) => {
    const G = window.AnnotatorGeometry;
    const P = window.PDFLib;
    const out = {};
    for (const [paper, paperOption] of cases) {
      const bytes = await G.buildNotebookPdf(P, { paper, paperOption, pages: 2 });
      let bin = '';
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      out[paper + ':' + paperOption] = btoa(bin);
    }
    return out;
  }, paperCases);
  try {
    const paperReport = {};
    const problems = [];
    const sizes = new Set();
    for (const [paper, paperOption] of paperCases) {
      const key = `${paper}:${paperOption}`;
      const bytes = Buffer.from(paperB64[key], 'base64');
      sizes.add(bytes.length);
      const doc = await PDFDocument.load(bytes);
      const txt = pageContentText(doc, 0);
      const segs = [];
      const re = /([-\d.]+) ([-\d.]+) m\n([-\d.]+) ([-\d.]+) l/g;
      let m;
      while ((m = re.exec(txt))) {
        segs.push({ x1: +m[1], y1: +m[2], x2: +m[3], y2: +m[4], dx: +m[3] - +m[1], dy: +m[4] - +m[2] });
      }
      const horiz = segs.filter((s) => Math.abs(s.dy) < 0.01);
      const vert = segs.filter((s) => Math.abs(s.dx) < 0.01);
      const widths = [...new Set(strokeWidthsIn(txt))].sort((a, b) => a - b);
      const size = doc.getPage(0).getSize();
      const rep = { pages: doc.getPageCount(), segs: segs.length, horiz: horiz.length, vert: vert.length, widths, bytes: bytes.length };
      paperReport[key] = rep;
      const bad = (msg) => problems.push(`${key}: ${msg}`);
      if (doc.getPageCount() !== 2) bad('page count');
      if (Math.abs(size.width - 595.28) > 0.1 || Math.abs(size.height - 841.89) > 0.1) bad(`size ${size.width}x${size.height}`);
      if (paper === 'lined') {
        const wantHoriz = paperOption === 'narrow' ? 47 : 31;
        const fullW = horiz.every((s) => Math.abs(s.x1) < 0.01 && Math.abs(s.x2 - 595.28) < 0.02 && Math.abs(s.dx - 595.28) < 0.02);
        const fullH = vert.length === 1 && Math.abs(vert[0].y1) < 0.01 && Math.abs(vert[0].y2 - 841.89) < 0.02 && Math.abs(vert[0].dy - 841.89) < 0.02;
        if (horiz.length !== wantHoriz) bad(`horiz ${horiz.length} != ${wantHoriz}`);
        if (vert.length !== 1) bad(`vert ${vert.length}`);
        if (!fullW) bad('rules do not span the full A4 width');
        if (!fullH) bad('margin rule does not span the full A4 height');
        if (widths.join(',') !== '0.55,0.7') bad(`widths ${widths}`);
        if (!/0\.9 0\.62 0\.71 RG/.test(txt) || !/0\.78 0\.81 0\.92 RG/.test(txt)) bad('rule colours');
      } else if (paper === 'squared' || paper === 'graph') {
        const wantHoriz = paperOption === 'narrow' ? 60 : 30;
        const wantVert = paperOption === 'narrow' ? 43 : 22;
        const fullW = horiz.every((s) => Math.abs(s.x1) < 0.01 && Math.abs(s.x2 - 595.28) < 0.02 && Math.abs(s.dx - 595.28) < 0.02);
        const fullH = vert.every((s) => Math.abs(s.y1) < 0.01 && Math.abs(s.y2 - 841.89) < 0.02 && Math.abs(s.dy - 841.89) < 0.02);
        if (horiz.length !== wantHoriz) bad(`horiz ${horiz.length} != ${wantHoriz}`);
        if (vert.length !== wantVert) bad(`vert ${vert.length} != ${wantVert}`);
        if (!fullW || !fullH) bad('grid does not span the full page');
        const wantW = paper === 'squared' ? '0.5' : '0.38,0.75';
        if (widths.join(',') !== wantW) bad(`widths ${widths} != ${wantW}`);
        if (paper === 'graph' && (!/0\.73 0\.7 0\.89 RG/.test(txt) || !/0\.86 0\.84 0\.95 RG/.test(txt))) bad('graph colours');
      } else if (paper === 'dotted') {
        const curves = (txt.match(/\bc\b/g) || []).length;
        const fills = (txt.match(/(?:^|\n)f(?=\s|$)/g) || []).length;
        rep.dots = fills;
        rep.curves = curves;
        const wantDots = paperOption === 'wide' ? 580 : 2223;
        if (segs.length !== 0) bad(`dotted has ${segs.length} line segments`);
        if (fills !== wantDots) bad(`dot count ${fills} != ${wantDots}`);
        if (curves < wantDots * 3) bad(`dot curves ${curves}`);
        if (!/0\.56 0\.53 0\.72 rg/.test(txt)) bad('dot colour');
      } else {
        const curves = (txt.match(/\bc\b/g) || []).length;
        const fills = (txt.match(/(?:^|\n)f(?=\s|$)/g) || []).length;
        rep.dots = fills;
        if (segs.length !== 0) bad(`isometric has ${segs.length} line segments`);
        if (fills < 800 || fills > 1000) bad(`dot count ${fills}`);
        if (curves < 3000) bad(`dot curves ${curves}`);
        if (!/0\.74 0\.71 0\.9 rg/.test(txt)) bad('dot colour');
      }
    }
    record(
      'notebook paper variants: full-width lined (wide/narrow), squared + graph (wide/narrow), grid dotted (wide/narrow), dots-only isometric',
      problems.length === 0 && sizes.size === 9,
      problems.length ? problems.join(' ; ') : JSON.stringify(paperReport)
    );
  } catch (err) {
    record('notebook paper variants generate PDFs', false, err.message);
  }

  // 20b. Writing feel: stroke smoothing, per-tool settings, stabilisation and
  // draw-and-hold shape snapping (tested in a throwaway graph notebook).
  const labCreate = await ev(async () => {
    const item = await window.__annotator.createNotebook({ title: 'Feature Lab', paper: 'graph', paperOption: 'narrow', pages: 1 });
    return { id: item.id, paper: item.paper, paperOption: item.paperOption };
  });
  const labOpen = await poll(() => {
    const s = window.__annotator.getState();
    return !s.loading && s.isNotebook && s.title === 'Feature Lab' ? s : null;
  }, 25000);
  await waitReady(1);
  record(
    'graph notebook with narrow spacing opens and keeps its paperOption',
    !!labOpen &&
      labCreate.paper === 'graph' &&
      labCreate.paperOption === 'narrow' &&
      labOpen.paper === 'graph' &&
      labOpen.paperOption === 'narrow',
    JSON.stringify({ create: labCreate, open: labOpen && { paper: labOpen.paper, paperOption: labOpen.paperOption } })
  );

  // Adding a page to a graph notebook keeps its paper + spacing option.
  const labPage = await ev(async () => {
    const ok = await window.__annotator.addNotebookPage();
    await new Promise((r) => setTimeout(r, 120));
    const flushed = await window.__annotator.flushNotebookSave();
    await new Promise((r) => setTimeout(r, 120));
    const s = window.__annotator.getState();
    const lib = await window.__annotator.getLibrary();
    const it = lib.find((i) => i.id === s.itemId);
    return {
      ok,
      flushed,
      pageCount: s.pageCount,
      paper: s.paper,
      paperOption: s.paperOption,
      libPaper: it && it.paper,
      libOption: it && it.paperOption,
      libPages: it && it.pageCount,
      dirty: s.dirty,
    };
  });
  record(
    'adding a page to a graph notebook keeps its graph paper + narrow spacing option (and autosaves)',
    labPage.ok === true &&
      labPage.flushed === true &&
      labPage.pageCount === 2 &&
      labPage.paper === 'graph' &&
      labPage.paperOption === 'narrow' &&
      labPage.libPaper === 'graph' &&
      labPage.libOption === 'narrow' &&
      labPage.libPages === 2 &&
      labPage.dirty === false,
    JSON.stringify(labPage)
  );
  await waitReady(1);

  // Tool settings popover: per-tool thickness, stabilisation, gesture toggles.
  const settingsUi = await ev(async () => {
    window.__annotator.setTool('pen');
    window.__annotator.setToolSize(2);
    window.__annotator.setStabilization('pen', 35);
    const btn = document.querySelector('#btn-size');
    const out = { exists: !!btn && !btn.disabled };
    btn.click();
    await new Promise((r) => setTimeout(r, 60));
    const panel = document.querySelector('#settings-panel');
    out.opened = !panel.hidden && window.__annotator.isSettingsOpen();
    out.rectOk = (() => {
      const r = panel.getBoundingClientRect();
      const tb = document.querySelector('#toolbar').getBoundingClientRect();
      return r.width > 250 && r.height > 100 && r.top >= tb.bottom - 8 && r.right <= window.innerWidth + 1 && r.left >= -1;
    })();
    out.title = document.querySelector('#settings-title').textContent;
    out.stabVisible = !document.querySelector('#setting-stabilization-row').hidden;
    out.gesturesVisible = !document.querySelector('#setting-gestures').hidden;
    out.stab = document.querySelector('#setting-stabilization').value;
    out.holdChecked = document.querySelector('#setting-hold-shape').checked;
    out.scribbleChecked = document.querySelector('#setting-scribble-erase').checked;
    out.thickness = document.querySelector('#setting-thickness').value;
    // Change pen thickness + stabilisation through the panel controls.
    const th = document.querySelector('#setting-thickness');
    th.value = '4';
    th.dispatchEvent(new Event('input', { bubbles: true }));
    const st = document.querySelector('#setting-stabilization');
    st.value = '65';
    st.dispatchEvent(new Event('input', { bubbles: true }));
    out.afterStab = window.__annotator.getToolSettings().stabilization.pen;
    out.afterThickness = window.__annotator.getToolSettings().sizes.pen;
    out.stabChip = document.querySelector('#setting-stabilization-value').textContent;
    out.thicknessChip = document.querySelector('#setting-thickness-value').textContent;
    // Panel follows the active tool; per-tool values are kept separately.
    window.__annotator.setTool('fineliner');
    await new Promise((r) => setTimeout(r, 30));
    out.finelinerTitle = document.querySelector('#settings-title').textContent;
    out.finelinerStab = document.querySelector('#setting-stabilization').value;
    out.finelinerStillOpen = window.__annotator.isSettingsOpen() && !panel.hidden;
    window.__annotator.setTool('shape');
    await new Promise((r) => setTimeout(r, 30));
    out.shapeTitle = document.querySelector('#settings-title').textContent;
    out.shapeStabHidden = document.querySelector('#setting-stabilization-row').hidden;
    out.shapeGesturesHidden = document.querySelector('#setting-gestures').hidden;
    window.__annotator.setTool('eraser');
    await new Promise((r) => setTimeout(r, 30));
    out.eraserStabHidden = document.querySelector('#setting-stabilization-row').hidden;
    out.eraserGesturesHidden = document.querySelector('#setting-gestures').hidden;
    out.eraserThickness = document.querySelector('#setting-thickness').value;
    // Gesture checkbox click writes through.
    window.__annotator.setTool('pen');
    await new Promise((r) => setTimeout(r, 30));
    const sc = document.querySelector('#setting-scribble-erase');
    sc.click();
    out.scribbleToggledOff = window.__annotator.getToolSettings().gestures.pen.scribbleErase === false;
    sc.click();
    out.scribbleToggledOn = window.__annotator.getToolSettings().gestures.pen.scribbleErase === true;
    // Escape closes the panel.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    out.closedByEsc = !window.__annotator.isSettingsOpen() && panel.hidden;
    // Persisted values are in localStorage.
    out.stored = JSON.parse(localStorage.getItem('pdfAnnotator.toolSettings') || 'null');
    // Restore defaults for the following checks.
    window.__annotator.setToolSize(2);
    window.__annotator.setStabilization('pen', 35);
    return out;
  });
  record(
    'tool settings popover: per-tool thickness, stabilisation + gesture toggles; persisted; follows the tool; Escape closes',
    settingsUi.exists &&
      settingsUi.opened &&
      settingsUi.rectOk &&
      settingsUi.title === 'Pen settings' &&
      settingsUi.stabVisible &&
      settingsUi.gesturesVisible &&
      settingsUi.stab === '35' &&
      settingsUi.holdChecked === true &&
      settingsUi.scribbleChecked === true &&
      settingsUi.thickness === '2' &&
      settingsUi.afterStab === 65 &&
      settingsUi.afterThickness === 4 &&
      settingsUi.stabChip === '65%' &&
      settingsUi.thicknessChip === '4 pt' &&
      settingsUi.finelinerTitle === 'Fineliner settings' &&
      settingsUi.finelinerStab === '35' &&
      settingsUi.finelinerStillOpen === true &&
      settingsUi.shapeTitle === 'Shapes settings' &&
      settingsUi.shapeStabHidden === true &&
      settingsUi.shapeGesturesHidden === true &&
      settingsUi.eraserStabHidden === true &&
      settingsUi.eraserGesturesHidden === true &&
      settingsUi.eraserThickness === '20' &&
      settingsUi.scribbleToggledOff === true &&
      settingsUi.scribbleToggledOn === true &&
      settingsUi.closedByEsc === true &&
      settingsUi.stored &&
      settingsUi.stored.stabilization.pen === 65 &&
      settingsUi.stored.sizes.pen === 4,
    JSON.stringify(settingsUi)
  );

  // Smoothing: sparse, fast pen samples become a dense smooth spline.
  await ev(() => {
    window.__annotator.setTool('pen');
    window.__annotator.setStabilization('pen', 0);
    window.__annotator.setToolSize(2);
    window.__annotator.setColor('#111827');
  });
  const smoothRaw = [0, 1, 2, 3, 4].map((i) => ({
    x: 0.12 + 0.76 * (i / 4),
    y: 0.2 + 0.16 * Math.sin((i / 4) * Math.PI) + 0.04 * i,
    p: 0.3 + 0.15 * i,
  }));
  const smDraw = await ev(pageDrawStroke, { pageNum: 1, points: smoothRaw, pointerId: 91, pointerType: 'pen' });
  const smInfo = await ev(
    (raw, count) => {
      const s = window.__annotator.getStroke(1, count - 1);
      const W = 595.28;
      const H = 841.89;
      const rawPts = raw.map((p) => ({ x: p.x * W, y: p.y * H }));
      const pts = (s && s.points) || [];
      const turnMax = (arr) => {
        let mx = 0;
        for (let i = 1; i < arr.length - 1; i++) {
          const a = Math.atan2(arr[i].y - arr[i - 1].y, arr[i].x - arr[i - 1].x);
          const b = Math.atan2(arr[i + 1].y - arr[i].y, arr[i + 1].x - arr[i].x);
          let d = Math.abs(b - a);
          if (d > Math.PI) d = 2 * Math.PI - d;
          if (d > mx) mx = d;
        }
        return (mx * 180) / Math.PI;
      };
      const d = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
      let maxSeg = 0;
      for (let i = 1; i < pts.length; i++) maxSeg = Math.max(maxSeg, d(pts[i], pts[i - 1]));
      const ps = pts.map((p) => p.p);
      return {
        tool: s && s.tool,
        count: pts.length,
        rawTurn: turnMax(rawPts),
        smTurn: turnMax(pts),
        maxSeg,
        startErr: pts.length ? d(pts[0], rawPts[0]) : 999,
        endErr: pts.length ? d(pts[pts.length - 1], rawPts[rawPts.length - 1]) : 999,
        pDistinct: new Set(ps).size,
        pMin: Math.min(...ps),
        pMax: Math.max(...ps),
      };
    },
    smoothRaw,
    smDraw.strokes
  );
  record(
    'stroke smoothing: sparse fast pen samples become a dense, smooth spline with exact endpoints and interpolated pressure',
    smDraw.strokes === 1 &&
      smInfo.tool === 'pen' &&
      smInfo.count >= 150 &&
      smInfo.maxSeg <= 3.2 &&
      smInfo.smTurn < smInfo.rawTurn * 0.25 &&
      smInfo.startErr < 0.05 &&
      smInfo.endErr < 0.05 &&
      smInfo.pDistinct > 12 &&
      smInfo.pMin >= 0.04 &&
      smInfo.pMax <= 1,
    JSON.stringify(smInfo)
  );

  await ev(() => {
    window.__annotator.setTool('fineliner');
    window.__annotator.setStabilization('fineliner', 0);
    window.__annotator.setToolSize(1.5);
    window.__annotator.setColor('#1d4ed8');
  });
  const sharpL = [
    { x: 0.15, y: 0.5 },
    { x: 0.35, y: 0.5 },
    { x: 0.35, y: 0.62 },
    { x: 0.55, y: 0.62 },
  ];
  const flDraw = await ev(pageDrawStroke, { pageNum: 1, points: sharpL, pointerId: 92, pointerType: 'mouse' });
  const flInfo = await ev(
    (raw, count) => {
      const s = window.__annotator.getStroke(1, count - 1);
      const W = 595.28;
      const H = 841.89;
      const rawPts = raw.map((p) => ({ x: p.x * W, y: p.y * H }));
      const pts = (s && s.points) || [];
      const turnMax = (arr, pad) => {
        let mx = 0;
        for (let i = 1 + pad; i < arr.length - 1 - pad; i++) {
          const a = Math.atan2(arr[i].y - arr[i - 1].y, arr[i].x - arr[i - 1].x);
          const b = Math.atan2(arr[i + 1].y - arr[i].y, arr[i + 1].x - arr[i].x);
          let d = Math.abs(b - a);
          if (d > Math.PI) d = 2 * Math.PI - d;
          if (d > mx) mx = d;
        }
        return (mx * 180) / Math.PI;
      };
      const d = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
      let maxSeg = 0;
      for (let i = 1; i < pts.length; i++) maxSeg = Math.max(maxSeg, d(pts[i], pts[i - 1]));
      return {
        tool: s && s.tool,
        count: pts.length,
        rawTurn: turnMax(rawPts, 0),
        innerTurn: turnMax(pts, 24),
        maxSeg,
        startErr: pts.length ? d(pts[0], rawPts[0]) : 999,
        endErr: pts.length ? d(pts[pts.length - 1], rawPts[rawPts.length - 1]) : 999,
      };
    },
    sharpL,
    flDraw.strokes
  );
  record(
    'stroke smoothing: sharp polyline corners from fast fineliner samples are rounded into a smooth curve',
    flInfo.tool === 'fineliner' &&
      flInfo.count >= 120 &&
      flInfo.maxSeg <= 3.0 &&
      flInfo.rawTurn > 80 &&
      flInfo.innerTurn < flInfo.rawTurn * 0.25 &&
      flInfo.startErr < 0.05 &&
      flInfo.endErr < 0.05,
    JSON.stringify(flInfo)
  );

  await ev(() => {
    window.__annotator.setTool('highlighter');
    window.__annotator.setStabilization('highlighter', 0);
    window.__annotator.setToolSize(14);
    window.__annotator.setColor('#facc15');
  });
  const hlSparse = [0, 1, 2, 3].map((i) => ({ x: 0.55 + 0.32 * (i / 3), y: 0.12 + 0.015 * Math.sin(i * 1.3) }));
  const hlDraw = await ev(pageDrawStroke, { pageNum: 1, points: hlSparse, pointerId: 95, pointerType: 'pen' });
  const hlInfo = await ev((count) => {
    const s = window.__annotator.getStroke(1, count - 1);
    return s ? { tool: s.tool, n: s.points.length, width: s.width, opacity: s.opacity } : null;
  }, hlDraw.strokes);
  record(
    'stroke smoothing also applies to the highlighter (sparse samples resampled to a dense curve)',
    hlInfo && hlInfo.tool === 'highlighter' && hlInfo.n >= 100 && hlInfo.width === 14 && hlInfo.opacity > 0.2 && hlInfo.opacity < 0.6,
    JSON.stringify(hlInfo)
  );

  // Stabilisation: lag behind the pointer at 80%, exact follow at 0%, catch-up on release.
  await ev(() => {
    window.__annotator.setTool('fineliner');
    window.__annotator.setStabilization('fineliner', 0);
    window.__annotator.setToolSize(1.5);
    window.__annotator.setColor('#059669');
  });
  const stabRaw = [
    { x: 0.2, y: 0.42, p: 0.6 },
    { x: 0.35, y: 0.42, p: 0.6 },
    { x: 0.5, y: 0.42, p: 0.6 },
    { x: 0.65, y: 0.42, p: 0.6 },
  ];
  const stab0 = await ev(pageStrokeHold, { pageNum: 1, points: stabRaw, pointerId: 93, pointerType: 'pen', holdMs: 40 });
  const stabStrokeInfo = async (idx) =>
    ev((i) => {
      const s = window.__annotator.getStroke(1, i);
      const W = 595.28;
      const pts = (s && s.points) || [];
      return {
        tool: s && s.tool,
        n: pts.length,
        firstX: pts.length ? pts[0].x : -1,
        lastX: pts.length ? pts[pts.length - 1].x : -1,
        rawStartX: 0.2 * W,
        rawEndX: 0.65 * W,
      };
    }, idx);
  const stab0Info = await stabStrokeInfo(stab0.after.strokes - 1);
  await ev(() => window.__annotator.setStabilization('fineliner', 80));
  const stab80 = await ev(pageStrokeHold, { pageNum: 1, points: stabRaw, pointerId: 94, pointerType: 'pen', holdMs: 40 });
  const stab80Info = await stabStrokeInfo(stab80.after.strokes - 1);
  const stabLagZero = stab0.liveStart && stab0.liveStart.last ? Math.abs(stab0.liveStart.last.x - 0.65 * 595.28) : -1;
  const stabLagHigh =
    stab80.liveStart && stab80.liveStart.last && stab80.liveStart.rawLast
      ? stab80.liveStart.rawLast.x - stab80.liveStart.last.x
      : -1;
  record(
    'stroke stabilisation: 0% follows the pen exactly, 80% lags the in-progress line (~75pt) then catches up to the pen-up point',
    stab0.liveStart &&
      stab0.liveStart.rawCount === 4 &&
      stabLagZero >= 0 &&
      stabLagZero < 0.2 &&
      stab0Info.tool === 'fineliner' &&
      stab0Info.n > 60 &&
      Math.abs(stab0Info.firstX - stab0Info.rawStartX) < 0.2 &&
      Math.abs(stab0Info.lastX - stab0Info.rawEndX) < 0.2 &&
      stab80.liveStart &&
      stab80.liveStart.rawCount === 4 &&
      stabLagHigh > 40 &&
      Math.abs(stab80.liveStart.rawLast.x - 0.65 * 595.28) < 0.2 &&
      stab80Info.tool === 'fineliner' &&
      stab80Info.n > 60 &&
      Math.abs(stab80Info.firstX - stab80Info.rawStartX) < 0.2 &&
      Math.abs(stab80Info.lastX - stab80Info.rawEndX) < 0.6,
    JSON.stringify({
      zero: { live: stab0.liveStart, stroke: stab0Info },
      high: { live: stab80.liveStart, stroke: stab80Info, lag: +stabLagHigh.toFixed(1) },
    })
  );
  await ev(() => window.__annotator.setStabilization('fineliner', 35));

  // Draw & hold to snap: pen rectangle.
  await ev(() => {
    window.__annotator.setTool('pen');
    window.__annotator.setStabilization('pen', 0);
    window.__annotator.setToolSize(2);
    window.__annotator.setColor('#111827');
    window.__annotator.setGesture('pen', 'holdShape', true);
  });
  const holdRect = wobbleFrac(rectLoop(120, 300, 150, 110), 72, 3, 41);
  const snapRes = await ev(pageStrokeHold, { pageNum: 1, points: holdRect, pointerId: 96, pointerType: 'pen', holdMs: 800, midMs: 340 });
  const snapStroke = await ev((idx) => {
    const s = window.__annotator.getStroke(1, idx);
    return s
      ? {
          tool: s.tool,
          shape: s.shape || null,
          color: s.color,
          width: s.width,
          fill: s.fill,
          lineCount: (s.linePaths || []).length,
          pts: s.linePaths && s.linePaths[0] ? s.linePaths[0].points.length : 0,
        }
      : null;
  }, snapRes.after.strokes - 1);
  record(
    'draw & hold: resting the pen snaps a rough pen loop into a clean rectangle (progress ring shown while holding)',
    snapRes.liveStart &&
      snapRes.liveStart.snapped === null &&
      snapRes.liveMidHold &&
      snapRes.liveMidHold.snapped === null &&
      snapRes.liveMidHold.ringVisible === true &&
      snapRes.liveAfterHold &&
      snapRes.liveAfterHold.snapped === 'rect' &&
      snapRes.liveAfterHold.ringVisible === false &&
      /Snapped to rectangle/.test(snapRes.toastAfterHold || '') &&
      snapRes.after.drawing === false &&
      snapRes.after.live === null &&
      snapStroke &&
      snapStroke.tool === 'shape' &&
      snapStroke.shape === 'rect' &&
      snapStroke.lineCount === 1 &&
      snapStroke.pts === 4 &&
      snapStroke.width === 2 &&
      snapStroke.color === '#111827',
    JSON.stringify({
      start: snapRes.liveStart,
      mid: snapRes.liveMidHold,
      afterHold: snapRes.liveAfterHold,
      toast: snapRes.toastAfterHold,
      stroke: snapStroke,
    })
  );

  // Draw & hold with tiny resting-stylus jitter: pointer moves inside the
  // ~7 CSS px dead zone must not restart the countdown (snap still happens
  // 600 ms after the last real point), and the progress ring stays visible.
  const holdRectJit = wobbleFrac(rectLoop(150, 180, 140, 100), 72, 3, 44);
  const jitterHold = await ev(pageStrokeHold, {
    pageNum: 1,
    points: holdRectJit,
    pointerId: 101,
    pointerType: 'pen',
    holdMs: 690,
    midMs: 330,
    timedMoves: [
      { at: 180, dx: 3, dy: -2 },
      { at: 360, dx: -3, dy: 2 },
      { at: 520, dx: 2, dy: 3 },
    ],
  });
  const jitterStroke = await ev((idx) => {
    const s = window.__annotator.getStroke(1, idx);
    return s ? { tool: s.tool, shape: s.shape || null } : null;
  }, jitterHold.after.strokes - 1);
  record(
    'draw & hold tolerates tiny stationary pen jitter inside the dead zone (countdown and ring are not restarted; shape still snaps on time)',
    jitterHold.liveMidHold &&
      jitterHold.liveMidHold.ringVisible === true &&
      jitterHold.liveMidHold.snapped === null &&
      jitterHold.timedSnaps.length === 3 &&
      jitterHold.timedSnaps.every((t) => t.live && t.live.snapped === null && t.live.ringVisible === true) &&
      jitterHold.liveAfterHold &&
      jitterHold.liveAfterHold.snapped === 'rect' &&
      /Snapped to rectangle/.test(jitterHold.toastAfterHold || '') &&
      jitterStroke &&
      jitterStroke.tool === 'shape' &&
      jitterStroke.shape === 'rect',
    JSON.stringify({
      mid: jitterHold.liveMidHold,
      timed: jitterHold.timedSnaps,
      afterHold: jitterHold.liveAfterHold,
      toast: jitterHold.toastAfterHold,
      stroke: jitterStroke,
    })
  );

  // Moving the pen beyond the jitter dead zone while holding clears the ring
  // and restarts the countdown, so no snap fires 600 ms after the original
  // resting point (only 360 ms after the restart).
  const holdRectRestart = wobbleFrac(rectLoop(240, 470, 130, 95), 72, 3, 45);
  // Let the previous test's snap toast (1.5s) fade first so the toast read
  // below can only reflect this stroke.
  await sleep(1600);
  const restartHold = await ev(pageStrokeHold, {
    pageNum: 1,
    points: holdRectRestart,
    pointerId: 102,
    pointerType: 'pen',
    holdMs: 700,
    midMs: 330,
    timedMoves: [{ at: 340, dx: 22, dy: 0 }],
  });
  const restartStroke = await ev((idx) => {
    const s = window.__annotator.getStroke(1, idx);
    return s ? { tool: s.tool, shape: s.shape || null } : null;
  }, restartHold.after.strokes - 1);
  const restartMoveSnap = restartHold.timedSnaps && restartHold.timedSnaps[0];
  record(
    'draw & hold restarts the countdown and hides the ring when the pen moves outside the jitter radius (no premature snap)',
    restartHold.liveMidHold &&
      restartHold.liveMidHold.ringVisible === true &&
      !!restartMoveSnap &&
      restartMoveSnap.live.snapped === null &&
      restartMoveSnap.live.ringVisible === false &&
      restartHold.liveAfterHold &&
      restartHold.liveAfterHold.snapped === null &&
      restartStroke &&
      restartStroke.tool === 'pen' &&
      restartStroke.shape === null,
    JSON.stringify({
      mid: restartHold.liveMidHold,
      afterMove: restartMoveSnap,
      afterHold: restartHold.liveAfterHold,
      toast: restartHold.toastAfterHold,
      stroke: restartStroke,
    })
  );

  // Draw & hold, then move again: the snap is cancelled and the freehand stays.
  const holdRect2 = wobbleFrac(rectLoop(150, 470, 140, 100), 72, 3, 42);
  const snapCancelRes = await ev(pageStrokeHold, {
    pageNum: 1,
    points: holdRect2,
    pointerId: 97,
    pointerType: 'pen',
    holdMs: 800,
    moveAfter: { x: holdRect2[holdRect2.length - 1].x + 0.08, y: holdRect2[holdRect2.length - 1].y + 0.03 },
  });
  const cancelStroke = await ev((idx) => {
    const s = window.__annotator.getStroke(1, idx);
    return s ? { tool: s.tool, shape: s.shape || null, hasLinePaths: !!(s.linePaths && s.linePaths.length), n: s.points ? s.points.length : 0 } : null;
  }, snapCancelRes.after.strokes - 1);
  record(
    'draw & hold: moving the pen again after a snap cancels it and commits the freehand stroke instead',
    snapCancelRes.liveAfterHold &&
      snapCancelRes.liveAfterHold.snapped === 'rect' &&
      snapCancelRes.liveAfterMove &&
      snapCancelRes.liveAfterMove.snapped === null &&
      snapCancelRes.after.drawing === false &&
      cancelStroke &&
      cancelStroke.tool === 'pen' &&
      cancelStroke.shape === null &&
      cancelStroke.hasLinePaths === false &&
      cancelStroke.n > 60,
    JSON.stringify({ afterHold: snapCancelRes.liveAfterHold, afterMove: snapCancelRes.liveAfterMove, stroke: cancelStroke })
  );

  // Draw & hold when the gesture is disabled: stays freehand, no ring.
  await ev(() => window.__annotator.setGesture('pen', 'holdShape', false));
  const holdRect3 = wobbleFrac(rectLoop(180, 180, 130, 95), 68, 3, 43);
  const offHold = await ev(pageStrokeHold, { pageNum: 1, points: holdRect3, pointerId: 98, pointerType: 'pen', holdMs: 800, midMs: 340 });
  const offStroke = await ev((idx) => {
    const s = window.__annotator.getStroke(1, idx);
    return s ? { tool: s.tool, shape: s.shape || null } : null;
  }, offHold.after.strokes - 1);
  record(
    'draw & hold respects the per-tool toggle: when disabled, holding shows no ring and keeps the freehand stroke',
    offHold.liveMidHold &&
      offHold.liveMidHold.snapped === null &&
      offHold.liveMidHold.ringVisible === false &&
      offHold.liveAfterHold &&
      offHold.liveAfterHold.snapped === null &&
      offHold.after.drawing === false &&
      offStroke &&
      offStroke.tool === 'pen' &&
      offStroke.shape === null,
    JSON.stringify({ mid: offHold.liveMidHold, afterHold: offHold.liveAfterHold, stroke: offStroke })
  );

  // Draw & hold with the fineliner: rough triangle loop snaps to a triangle.
  await ev(() => {
    window.__annotator.setTool('fineliner');
    window.__annotator.setStabilization('fineliner', 0);
    window.__annotator.setGesture('fineliner', 'holdShape', true);
  });
  const holdTri = wobbleFrac(
    (t) => {
      const q = t * 3;
      if (q < 1) return { x: 330 + 60 * q, y: 520 + 85 * q };
      if (q < 2) return { x: 390 - 120 * (q - 1), y: 605 };
      return { x: 270 + 60 * (q - 2), y: 605 - 85 * (q - 2) };
    },
    60,
    2.5,
    44
  );
  const triHold = await ev(pageStrokeHold, { pageNum: 1, points: holdTri, pointerId: 99, pointerType: 'pen', holdMs: 800 });
  const triStroke = await ev((idx) => {
    const s = window.__annotator.getStroke(1, idx);
    return s ? { tool: s.tool, shape: s.shape || null, pts: s.linePaths && s.linePaths[0] ? s.linePaths[0].points.length : 0 } : null;
  }, triHold.after.strokes - 1);
  record(
    'draw & hold works with the fineliner too: a rough triangle loop snaps to a clean triangle',
    triHold.liveAfterHold &&
      triHold.liveAfterHold.snapped === 'triangle' &&
      triHold.after.drawing === false &&
      triStroke &&
      triStroke.tool === 'shape' &&
      triStroke.shape === 'triangle' &&
      triStroke.pts === 3,
    JSON.stringify({ afterHold: triHold.liveAfterHold, stroke: triStroke })
  );

  // Scribble-to-erase respects the per-tool toggle.
  await ev(() => {
    window.__annotator.setTool('pen');
    window.__annotator.setStabilization('pen', 0);
    window.__annotator.setToolSize(2);
    window.__annotator.setColor('#111827');
    window.__annotator.setGesture('pen', 'holdShape', true);
    window.__annotator.setGesture('pen', 'scribbleErase', false);
  });
  const gateBase = await ev(() => window.__annotator.getStrokeCount(1));
  const gateA = [];
  for (let i = 0; i <= 20; i++) {
    const t = i / 20;
    gateA.push({ x: (95 + 215 * t) / A4.width, y: (720 + Math.sin(t * 5) * 2) / A4.height, p: 0.6 });
  }
  const gateB = [];
  for (let i = 0; i <= 16; i++) {
    const t = i / 16;
    gateB.push({ x: (203 + 4 * t) / A4.width, y: (665 + 100 * t) / A4.height, p: 0.6 });
  }
  await ev(pageDrawStroke, { pageNum: 1, points: gateA, pointerId: 100, pointerType: 'pen' });
  const gateAfterA = await ev(() => window.__annotator.getStrokeCount(1));
  await ev(pageDrawStroke, { pageNum: 1, points: gateB, pointerId: 101, pointerType: 'pen' });
  const gateAfterB = await ev(() => window.__annotator.getStrokeCount(1));
  const gateScribble = makeScribbleFrac(140 / A4.width, 250 / A4.width, 692 / A4.height, 742 / A4.height, 5, 16);
  const gateOffDraw = await ev(pageDrawStroke, { pageNum: 1, points: gateScribble, pointerId: 102, pointerType: 'pen' });
  const gateOff = await ev(() => ({
    count: window.__annotator.getStrokeCount(1),
    toast: document.querySelector('#toast').textContent,
  }));
  await ev(() => window.__annotator.setGesture('pen', 'scribbleErase', true));
  await ev(pageDrawStroke, { pageNum: 1, points: gateScribble, pointerId: 103, pointerType: 'pen' });
  const gateOn = await ev(() => ({
    count: window.__annotator.getStrokeCount(1),
    toast: document.querySelector('#toast').textContent,
  }));
  record(
    'scribble-to-erase respects the per-tool toggle: off keeps the zigzag as ink, on erases the strokes it touches',
    gateAfterA === gateBase + 1 &&
      gateAfterB === gateBase + 2 &&
      gateOffDraw.strokes === gateBase + 3 &&
      gateOff.count === gateBase + 3 &&
      !/Scribble erased/.test(gateOff.toast) &&
      gateOn.count === gateBase &&
      /Scribble erased 3 strokes/.test(gateOn.toast),
    JSON.stringify({ gateBase, gateAfterA, gateAfterB, gateOff, gateOn })
  );
  await ev(() => {
    window.__annotator.setStabilization('pen', 35);
    window.__annotator.setStabilization('fineliner', 35);
    window.__annotator.setStabilization('highlighter', 25);
    window.__annotator.setGesture('pen', 'holdShape', true);
    window.__annotator.setGesture('pen', 'scribbleErase', true);
    window.__annotator.setGesture('fineliner', 'holdShape', true);
    window.__annotator.setGesture('fineliner', 'scribbleErase', true);
  });

  // Incremental autosave: only the page whose ink changed goes over IPC, the
  // thumbnail is skipped unless page 1 changed, and erasing every stroke on a
  // page removes that page from the sidecar (empty patch entry). A page whose
  // ink changes again *while a save is in flight* must stay dirty and be
  // included in the next save (revision protection).
  const autoLine = (y) => {
    const pts = [];
    for (let i = 0; i <= 16; i++) {
      const t = i / 16;
      pts.push({ x: 0.15 + 0.5 * t, y: y + 0.02 * Math.sin(2 * Math.PI * t), p: 0.5 });
    }
    return pts;
  };
  const autoStatsBefore = await ev(async () => {
    // Flush anything the earlier Feature Lab tests left dirty so the
    // incremental assertions below start from a clean slate.
    await window.__annotator.flushAutosave();
    return window.__annotator.getAutosaveStats();
  });
  // Page 1 already carries the Feature Lab strokes; the incremental checks
  // below only assert that its sidecar entry is left untouched by page-2 saves.
  const autoBaseInk = readInk(labCreate.id);
  const autoBaseP1 = autoBaseInk ? inkCountsOf(autoBaseInk)['1'] || 0 : 0;
  const autoP2 = await ev(pageDrawStroke, { pageNum: 2, points: autoLine(0.3), pointerId: 300, pointerType: 'pen' });
  const autoSave1 = await ev(async () => {
    const ok = await window.__annotator.flushAutosave();
    return { ok, stats: window.__annotator.getAutosaveStats() };
  });
  const autoInk1 = readInk(labCreate.id);
  // Draw on page 2 again and on page 1 (which must also refresh the thumb).
  const autoP2b = await ev(pageDrawStroke, { pageNum: 2, points: autoLine(0.42), pointerId: 301, pointerType: 'pen' });
  const autoP1 = await ev(pageDrawStroke, { pageNum: 1, points: autoLine(0.3), pointerId: 302, pointerType: 'pen' });
  const autoSave2 = await ev(async () => {
    const ok = await window.__annotator.flushAutosave();
    return { ok, stats: window.__annotator.getAutosaveStats() };
  });
  // Erase all of page 2's strokes with taps (a tap removes every stroke it
  // touches in one hit, so tap once on each line), then flush: the sidecar
  // entry for page 2 must disappear (empty-array patch deletes it).
  const autoP2Count = await ev(() => {
    // The eraser tap below needs the eraser tool active.
    window.__annotator.setTool('eraser');
    return window.__annotator.getStrokeCount(2);
  });
  await ev(pageEraseAt, { pageNum: 2, x: 0.4, y: 0.3, pointerId: 303, pointerType: 'mouse' });
  if (autoP2Count > 1) {
    await ev(pageEraseAt, { pageNum: 2, x: 0.4, y: 0.42, pointerId: 304, pointerType: 'mouse' });
  }
  const autoP2After = await ev(() => window.__annotator.getStrokeCount(2));
  const autoSave3 = await ev(async () => {
    window.__annotator.setTool('pen');
    const ok = await window.__annotator.flushAutosave();
    return { ok, stats: window.__annotator.getAutosaveStats() };
  });
  const autoInk3 = readInk(labCreate.id);
  record(
    'autosave is incremental: only changed pages are written (page 2 alone → no thumbnail refresh; +page 1 → thumbnail), stats track pages/bytes',
    autoStatsBefore.dirtyPages.length === 0 &&
      autoP2.strokes === 1 &&
      autoSave1.ok === true &&
      autoSave1.stats.lastPages.join(',') === '2' &&
      autoSave1.stats.lastThumb === false &&
      autoInk1 &&
      inkCountsOf(autoInk1)['2'] === 1 &&
      inkCountsOf(autoInk1)['1'] === autoBaseP1 &&
      autoSave2.ok === true &&
      autoSave2.stats.lastPages.slice().sort().join(',') === '1,2' &&
      autoSave2.stats.lastThumb === true &&
      autoInk1 &&
      autoSave3.ok === true &&
      autoSave3.stats.lastPages.join(',') === '2' &&
      autoP2After === 0 &&
      autoInk3 &&
      inkCountsOf(autoInk3)['2'] === undefined &&
      inkCountsOf(autoInk3)['1'] === autoBaseP1 + 1,
    JSON.stringify({
      before: autoStatsBefore,
      baseP1: autoBaseP1,
      save1: autoSave1.stats,
      save2: autoSave2.stats,
      save3: autoSave3.stats,
      ink1: autoInk1 ? inkCountsOf(autoInk1) : null,
      ink3: autoInk3 ? inkCountsOf(autoInk3) : null,
      p2Count: autoP2Count,
      p2After: autoP2After,
    })
  );

  const labCleanup = await ev(async (id) => {
    const home = await window.__annotator.goHome();
    const res = await window.api.libraryDelete(id);
    await window.__annotator.refreshLibrary();
    const lib = await window.__annotator.getLibrary();
    return {
      home,
      deleted: !!(res && res.ok),
      still: lib.some((i) => i.id === id),
      homeVisible: !document.body.classList.contains('has-document'),
    };
  }, labCreate.id);
  record(
    'feature lab notebook is cleaned up from the library',
    labCleanup.home === true && labCleanup.deleted === true && labCleanup.homeVisible === true && labCleanup.still === false,
    JSON.stringify(labCleanup)
  );

  // 20c. Presentation mode (rotate 90° + fullscreen with floating bar), fullscreen
  // view, notebook scroll-and-hold append, page gap, toolbar fit and cleanup sanity.
  const viewLab = await ev(async () => {
    const item = await window.__annotator.createNotebook({ title: 'View Lab', paper: 'squared', paperOption: 'narrow', pages: 2 });
    return { id: item.id, paper: item.paper, paperOption: item.paperOption, pages: item.pageCount };
  });
  const viewOpen = await poll(() => {
    const s = window.__annotator.getState();
    return !s.loading && s.isNotebook && s.title === 'View Lab' ? s : null;
  }, 25000);
  await waitReady(1);
  record(
    'view lab notebook (squared, narrow, 2 pages) opens for view-mode tests',
    !!viewOpen && viewLab.paper === 'squared' && viewLab.paperOption === 'narrow' && viewOpen.pageCount === 2,
    JSON.stringify({ viewLab, open: viewOpen && { pageCount: viewOpen.pageCount, paper: viewOpen.paper, paperOption: viewOpen.paperOption } })
  );

  // Gap between consecutive pages is halved to 16px.
  const pageGap = await ev(() => {
    const g1 = window.__annotator.getPageGeometry(1);
    const g2 = window.__annotator.getPageGeometry(2);
    const page = document.querySelector('.page');
    return {
      gap: g2.top - (g1.top + g1.height),
      marginBottom: getComputedStyle(page).marginBottom,
    };
  });
  record(
    'vertical gap between pages is 16px (halved)',
    Math.abs(pageGap.gap - 16) <= 1.5 && pageGap.marginBottom === '16px',
    JSON.stringify(pageGap)
  );

  // Draw + flush a stroke so the scroll-hold append can prove annotations survive.
  await ev(() => {
    window.__annotator.setTool('pen');
    window.__annotator.setStabilization('pen', 0);
    window.__annotator.setToolSize(2);
    window.__annotator.setColor('#111827');
  });
  const holdPen = [];
  for (let i = 0; i <= 16; i++) {
    const t = i / 16;
    holdPen.push({ x: 0.2 + 0.3 * t, y: 0.72 + 0.03 * Math.sin(Math.PI * 2 * t), p: 0.55 });
  }
  const holdPenDraw = await ev(pageDrawStroke, { pageNum: 1, points: holdPen, pointerId: 110, pointerType: 'pen' });
  const holdFlushed = await ev(() => window.__annotator.flushAutosave());
  const viewInk1 = readInk(viewLab.id);
  record(
    'view lab autosave stores the editable stroke in the sidecar',
    holdPenDraw.strokes === 1 && holdFlushed === true && inkCountsOf(viewInk1)['1'] === 1,
    JSON.stringify({ draw: holdPenDraw.strokes, holdFlushed, ink: inkCountsOf(viewInk1) })
  );

  // 20c-1. Notebook scroll-and-hold: a scroll-up cancels; sustained scrolling at
  // the bottom of the last page appends a page of the same paper type, keeping ink.
  const holdCancel = await ev(async () => {
    const viewer = document.querySelector('#viewer');
    const fire = (dy) => viewer.dispatchEvent(new WheelEvent('wheel', { deltaY: dy, bubbles: true, cancelable: true }));
    viewer.scrollTop = viewer.scrollHeight;
    await new Promise((r) => setTimeout(r, 80));
    const out = { atBottom: viewer.scrollHeight - (viewer.scrollTop + viewer.clientHeight) <= 2 };
    fire(120);
    await new Promise((r) => setTimeout(r, 250));
    out.holdActive = window.__annotator.getState().notebookHoldActive;
    fire(-120);
    await new Promise((r) => setTimeout(r, 850));
    out.holdAfterCancel = window.__annotator.getState().notebookHoldActive;
    out.pages = window.__annotator.getState().pageCount;
    return out;
  });
  record(
    'notebook scroll-hold: scrolling back up cancels the pending page append',
    holdCancel.atBottom === true &&
      holdCancel.holdActive === true &&
      holdCancel.holdAfterCancel === false &&
      holdCancel.pages === 2,
    JSON.stringify(holdCancel)
  );

  const holdAppend = await ev(async () => {
    const viewer = document.querySelector('#viewer');
    const fire = (dy) => viewer.dispatchEvent(new WheelEvent('wheel', { deltaY: dy, bubbles: true, cancelable: true }));
    viewer.scrollTop = viewer.scrollHeight;
    await new Promise((r) => setTimeout(r, 80));
    const out = { atBottom: viewer.scrollHeight - (viewer.scrollTop + viewer.clientHeight) <= 2 };
    const t0 = performance.now();
    let fires = 0;
    while (performance.now() - t0 < 1150) {
      fire(120);
      fires++;
      await new Promise((r) => setTimeout(r, 90));
    }
    out.fires = fires;
    out.holdActiveAtFireEnd = window.__annotator.getState().notebookHoldActive;
    // Keep nudging the wheel while the new page is being appended to make sure
    // a second append cannot stack up during the reload.
    const waitStart = performance.now();
    let settled = null;
    while (performance.now() - waitStart < 14000) {
      const s = window.__annotator.getState();
      if (s.pageCount === 3 && !s.loading && !s.notebookAppending) {
        settled = s;
        break;
      }
      if (s.loading || s.notebookAppending) fire(120);
      await new Promise((r) => setTimeout(r, 80));
    }
    out.elapsed = Math.round(performance.now() - t0);
    out.pageCount = settled ? settled.pageCount : window.__annotator.getState().pageCount;
    out.paper = settled && settled.paper;
    out.paperOption = settled && settled.paperOption;
    out.loading = settled ? settled.loading : window.__annotator.getState().loading;
    out.appending = settled ? settled.notebookAppending : window.__annotator.getState().notebookAppending;
    out.undo = settled ? settled.undo : -1;
    out.dirty = settled ? settled.dirty : null;
    out.strokesP1 = window.__annotator.getStrokeCount(1);
    const s0 = window.__annotator.getStroke(1, 0);
    out.stroke0 = s0 ? { tool: s0.tool, n: s0.points.length } : null;
    try {
      await window.__annotator.waitForRender(3, 15000);
    } catch (_) {}
    out.renderedP3 = !!document.querySelector('.page[data-page="3"] .ink-layer');
    return out;
  });
  let holdDisk = null;
  try {
    const vDoc = await PDFDocument.load(fs.readFileSync(path.join(ROOT, '.smoke', 'data', 'library', `${viewLab.id}.pdf`)));
    const p3t = pageContentText(vDoc, 2);
    holdDisk = {
      pages: vDoc.getPageCount(),
      p3Strokes: (p3t.match(/\bS\b/g) || []).length,
      p3Widths: [...new Set(strokeWidthsIn(p3t))].sort((a, b) => a - b),
      p1Fills: fillCountIn(pageContentText(vDoc, 0)),
    };
  } catch (_) {}
  const viewInkAfterHold = inkCountsOf(readInk(viewLab.id));
  record(
    'notebook scroll-and-hold at the last page appends a new page of the same paper type, keeping annotations editable',
    holdAppend.atBottom === true &&
      holdAppend.fires >= 8 &&
      holdAppend.pageCount === 3 &&
      holdAppend.paper === 'squared' &&
      holdAppend.paperOption === 'narrow' &&
      holdAppend.loading === false &&
      holdAppend.appending === false &&
      holdAppend.undo === 0 &&
      holdAppend.dirty === false &&
      holdAppend.strokesP1 === 1 &&
      holdAppend.stroke0 &&
      holdAppend.stroke0.tool === 'pen' &&
      holdAppend.stroke0.n > 10 &&
      holdAppend.renderedP3 === true &&
      holdDisk &&
      holdDisk.pages === 3 &&
      holdDisk.p3Strokes >= 20 &&
      holdDisk.p3Widths.join(',') === '0.5' &&
      holdDisk.p1Fills === 0 &&
      viewInkAfterHold['1'] === 1,
    JSON.stringify({ holdAppend, holdDisk, ink: viewInkAfterHold })
  );

  // 20c-2. Presentation mode: 90° clockwise rotation, no chrome, floating bar,
  // rotated drawing maps back to PDF space, float bar controls, exit paths.
  // Entering keeps the page being read, so start from page 1 for these checks.
  await ev(() => window.__annotator.scrollToPage(1));
  await sleep(200);
  const presBefore = await ev(() => window.__annotator.getViewModeState());
  const presEntered = await ev(() => window.__annotator.enterPresentation());
  await waitStableView(1);
  const presEnter = await ev(async (ok) => {
    const st = window.__annotator.getViewModeState();
    const g1 = window.__annotator.getPageGeometry(1);
    const g2 = window.__annotator.getPageGeometry(2);
    const g3 = window.__annotator.getPageGeometry(3);
    const v = document.querySelector('#viewer');
    const vr = v.getBoundingClientRect();
    const fb = document.querySelector('#float-bar');
    const fbr = fb.getBoundingClientRect();
    const fbStyle = getComputedStyle(fb);
    let fbMatrix = null;
    if (fbStyle.transform && fbStyle.transform !== 'none') {
      const m = new DOMMatrixReadOnly(fbStyle.transform);
      fbMatrix = { a: m.a, b: m.b, c: m.c, d: m.d, e: m.e, f: m.f };
    }
    const tools = Array.from(fb.querySelectorAll('.float-tool')).map((b) => b.dataset.tool);
    const picker = fb.querySelector('#float-color-input');
    return {
      ok,
      st,
      g1,
      g2,
      g3,
      viewer: { left: vr.left, top: vr.top, width: vr.width, height: vr.height },
      scroll: {
        left: v.scrollLeft,
        top: v.scrollTop,
        width: v.scrollWidth,
        height: v.scrollHeight,
        clientWidth: v.clientWidth,
        clientHeight: v.clientHeight,
      },
      indicator: document.querySelector('#page-indicator').textContent,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      fb: {
        hidden: fb.hidden,
        left: fbr.left,
        right: fbr.right,
        top: fbr.top,
        bottom: fbr.bottom,
        width: fbr.width,
        height: fbr.height,
        display: fbStyle.display,
        transform: fbMatrix,
        tools,
        slots: Array.from(fb.querySelectorAll('.float-swatch')).map((b) => ({
          slot: b.dataset.floatSlot,
          color: (b.style.getPropertyValue('--c') || '').trim(),
          active: b.classList.contains('is-active'),
          pressed: b.getAttribute('aria-pressed'),
        })),
        swatchTotal: fb.querySelectorAll('.float-colors .swatch').length,
        picker: !!picker,
        pickerLabel: !!fb.querySelector('#float-custom-swatch'),
        pickerValue: picker ? picker.value : '',
        zoomOut: !!fb.querySelector('#float-zoom-out'),
        zoomIn: !!fb.querySelector('#float-zoom-in'),
        zoomValue: fb.querySelector('#float-zoom-value') ? fb.querySelector('#float-zoom-value').textContent : '',
        sizeStepperGone:
          !fb.querySelector('#float-size-down') &&
          !fb.querySelector('#float-size-up') &&
          !fb.querySelector('#float-size-value') &&
          !fb.querySelector('.float-size'),
        menus: Array.from(fb.querySelectorAll('.float-tool-menu')).map((m) => ({
          tool: m.dataset.floatMenu,
          hidden: m.hidden,
          label: (m.querySelector('.float-tool-menu-label') || {}).textContent || '',
        })),
        menuTools: Array.from(fb.querySelectorAll('.float-tool-wrap'))
          .filter((w) => w.querySelector('.float-tool-menu'))
          .map((w) => w.dataset.floatToolWrap),
        expanded: Array.from(fb.querySelectorAll('.float-tool')).map((b) => ({
          tool: b.dataset.tool,
          expanded: b.getAttribute('aria-expanded'),
          haspopup: b.getAttribute('aria-haspopup'),
        })),
        undo: !!fb.querySelector('#float-undo'),
        redo: !!fb.querySelector('#float-redo'),
        exit: !!fb.querySelector('#float-exit'),
      },
      palette: st.floatPalette,
      slot: st.floatSlot,
      exitBtnHidden: st.exitFullscreenHidden,
    };
  }, presEntered);
  const presGeomOk = (() => {
    const { g1, g2, g3, st, scroll } = presEnter;
    if (!g1 || !g2 || !g3) return false;
    const swapped = Math.abs(g1.width - g1.pdfHeight * st.zoom) <= 1.5 && Math.abs(g1.height - g1.pdfWidth * st.zoom) <= 1.5;
    // Rotated 90°: the portrait sheet becomes landscape on screen.
    const rotated = g1.width > g1.height && /rotate\(90deg\)/.test(g1.transform || '');
    // Reading order after a 90° clockwise turn runs right-to-left: page 1 is
    // the rightmost sheet, page 2 sits immediately to its left, page 3 further left.
    const leftOf = g2.left + g2.width <= g1.left - 1;
    const leftOf3 = g3.left + g3.width <= g2.left - 1;
    const gapOk =
      Math.abs(g1.left - (g2.left + g2.width) - 16) <= 1.5 &&
      Math.abs(g2.left - (g3.left + g3.width) - 16) <= 1.5;
    const atRightEnd =
      scroll.width > scroll.clientWidth + 1 &&
      scroll.left >= scroll.width - scroll.clientWidth - 2;
    const fits =
      g1.left >= presEnter.viewer.left - 1 &&
      g1.left + g1.width <= presEnter.viewer.left + presEnter.viewer.width + 1 &&
      g1.top >= presEnter.viewer.top - 1 &&
      g1.top + g1.height <= presEnter.viewer.top + presEnter.viewer.height + 1;
    const railClear = g1.left + g1.width <= presEnter.fb.left - 4;
    const centerOk = Math.abs(g1.left + g1.width / 2 - (presEnter.innerWidth - 68) / 2) <= 4;
    return { swapped, rotated, leftOf, leftOf3, gapOk, atRightEnd, fits, railClear, centerOk };
  })();
  record(
    'presentation mode: button enters rotated fullscreen view (90° clockwise, chrome hidden, right-to-left horizontal filmstrip starting on page 1, clear of the right-hand tool rail)',
    presEnter.ok === true &&
      presBefore.presentation === false &&
      presEnter.st.presentation === true &&
      presEnter.st.rotate === 90 &&
      presEnter.st.rotated === true &&
      presEnter.st.bodyPresent === true &&
      presEnter.st.pagesRotated === true &&
      presEnter.st.chromeDisplay === 'none' &&
      presEnter.st.sidebarDisplay === 'none' &&
      presEnter.st.statusbarDisplay === 'none' &&
      presEnter.st.floatBarHidden === false &&
      presEnter.st.exitFullscreenHidden === true &&
      Math.abs(presEnter.viewer.left) <= 1 &&
      Math.abs(presEnter.viewer.width - presEnter.innerWidth) <= 1 &&
      presEnter.st.viewerWidth >= presEnter.innerWidth - 20 &&
      presEnter.indicator === 'Page 1 of 3' &&
      presGeomOk.swapped &&
      presGeomOk.rotated &&
      presGeomOk.leftOf &&
      presGeomOk.leftOf3 &&
      presGeomOk.gapOk &&
      presGeomOk.atRightEnd &&
      presGeomOk.fits &&
      presGeomOk.railClear &&
      presGeomOk.centerOk &&
      presEnter.g3.left < presEnter.g2.left &&
      presEnter.g2.left < presEnter.g1.left,
    JSON.stringify({
      ok: presEnter.ok,
      before: { presentation: presBefore.presentation, chromeDisplay: presBefore.chromeDisplay },
      st: presEnter.st,
      g1: presEnter.g1,
      g2: presEnter.g2 && { left: presEnter.g2.left, top: presEnter.g2.top, width: presEnter.g2.width, height: presEnter.g2.height },
      g3: presEnter.g3 && { left: presEnter.g3.left, top: presEnter.g3.top, width: presEnter.g3.width, height: presEnter.g3.height },
      viewer: presEnter.viewer,
      scroll: presEnter.scroll,
      indicator: presEnter.indicator,
      inner: { w: presEnter.innerWidth, h: presEnter.innerHeight },
      checks: presGeomOk,
    })
  );
  const presScrollNav = await ev(async () => {
    const v = document.querySelector('#viewer');
    const vr = v.getBoundingClientRect();
    const rectOf = (n) => window.__annotator.getPageGeometry(n);
    const inView = (r) => r.left >= vr.left - 2 && r.left + r.width <= vr.left + vr.width + 2;
    const snap = () => ({
      left: v.scrollLeft,
      currentPage: window.__annotator.getState().currentPage,
      indicator: document.querySelector('#page-indicator').textContent,
    });
    const start = snap();
    const moved2 = window.__annotator.scrollToPage(2);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const at2 = snap();
    const g2 = rectOf(2);
    const moved3 = window.__annotator.scrollToPage(3);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const at3 = snap();
    const g3 = rectOf(3);
    window.__annotator.scrollToPage(1);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const back1 = snap();
    const g1 = rectOf(1);
    return {
      start,
      moved2,
      at2,
      g2,
      g2InView: inView(g2),
      moved3,
      at3,
      g3,
      g3InView: inView(g3),
      back1,
      g1,
      g1InView: inView(g1),
      maxScroll: v.scrollWidth - v.clientWidth,
    };
  });
  record(
    'presentation rotated navigation: moving to superseding pages scrolls left (scrollLeft decreases) and page 1 is at the right end',
    presScrollNav.moved2 === true &&
      presScrollNav.moved3 === true &&
      presScrollNav.start.indicator === 'Page 1 of 3' &&
      presScrollNav.start.left > 0 &&
      presScrollNav.start.left >= presScrollNav.maxScroll - 2 &&
      presScrollNav.at2.left < presScrollNav.start.left - 10 &&
      presScrollNav.at2.currentPage === 2 &&
      presScrollNav.at2.indicator === 'Page 2 of 3' &&
      presScrollNav.g2InView &&
      presScrollNav.at3.left < presScrollNav.at2.left - 10 &&
      presScrollNav.at3.currentPage === 3 &&
      presScrollNav.at3.indicator === 'Page 3 of 3' &&
      presScrollNav.g3InView &&
      presScrollNav.back1.left > presScrollNav.at3.left + 10 &&
      presScrollNav.back1.currentPage === 1 &&
      presScrollNav.back1.indicator === 'Page 1 of 3' &&
      presScrollNav.g1InView,
    JSON.stringify({
      start: presScrollNav.start,
      at2: presScrollNav.at2,
      at3: presScrollNav.at3,
      back1: presScrollNav.back1,
      maxScroll: presScrollNav.maxScroll,
      inView: { p1: presScrollNav.g1InView, p2: presScrollNav.g2InView, p3: presScrollNav.g3InView },
    })
  );
  const presWheelNav = await ev(async () => {
    const v = document.querySelector('#viewer');
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const snap = () => ({
      left: v.scrollLeft,
      max: v.scrollWidth - v.clientWidth,
      indicator: document.querySelector('#page-indicator').textContent,
      currentPage: window.__annotator.getState().currentPage,
    });
    const send = (init) => {
      const evt = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init });
      return !v.dispatchEvent(evt);
    };
    window.__annotator.scrollToPage(1);
    await frames();
    await wait(40);
    const start = snap();
    // Vertical wheel / trackpad scroll down advances down the document toward
    // later pages (the filmstrip moves left, scrollLeft decreases).
    let downPrevented = true;
    for (let i = 0; i < 12; i++) {
      downPrevented = send({ deltaY: 120, deltaX: 0 }) && downPrevented;
      await frames();
    }
    await wait(60);
    const afterDown = snap();
    // Scroll up returns toward earlier pages at the right end.
    let upPrevented = true;
    for (let i = 0; i < 12; i++) {
      upPrevented = send({ deltaY: -120, deltaX: 0 }) && upPrevented;
      await frames();
    }
    await wait(60);
    const afterUp = snap();
    // Sideways trackpad gestures are left to native horizontal scrolling.
    const horizPrevented = send({ deltaY: 2, deltaX: 60 });
    const afterHoriz = snap();
    return { start, downPrevented, afterDown, upPrevented, afterUp, horizPrevented, afterHoriz };
  });
  record(
    'presentation vertical wheel/trackpad scrolling navigates the rotated filmstrip: scroll down advances down the document (left), scroll up returns right, sideways gestures stay native',
    presWheelNav.downPrevented &&
      presWheelNav.afterDown.left < presWheelNav.start.left - 600 &&
      presWheelNav.afterDown.indicator === 'Page 2 of 3' &&
      presWheelNav.upPrevented &&
      presWheelNav.afterUp.left > presWheelNav.afterDown.left + 600 &&
      presWheelNav.afterUp.left >= presWheelNav.afterUp.max - 2 &&
      presWheelNav.afterUp.indicator === 'Page 1 of 3' &&
      presWheelNav.horizPrevented === false &&
      Math.abs(presWheelNav.afterHoriz.left - presWheelNav.afterUp.left) < 1,
    JSON.stringify(presWheelNav)
  );
  record(
    'presentation floating bar: vertical rail docked at the right edge and rotated 90° clockwise to match the page text, fully on screen and clear of page 1, with tools, 3 colour slots + picker, zoom −/+, per-tool size dropdowns on pen/fineliner/eraser (no size stepper), undo/redo and exit',
    presEnter.fb.hidden === false &&
      presEnter.fb.display !== 'none' &&
      presEnter.fb.width > 20 &&
      presEnter.fb.width < 110 &&
      presEnter.fb.height > 420 &&
      presEnter.fb.left >= presEnter.innerWidth - 140 &&
      presEnter.fb.right <= presEnter.innerWidth - 2 &&
      presEnter.fb.right >= presEnter.innerWidth - 30 &&
      presEnter.fb.top >= 0 &&
      presEnter.fb.bottom <= presEnter.innerHeight + 1 &&
      Math.abs((presEnter.fb.top + presEnter.fb.bottom) / 2 - presEnter.innerHeight / 2) <= 3 &&
      !!presEnter.fb.transform &&
      Math.abs(presEnter.fb.transform.a) < 0.02 &&
      Math.abs(presEnter.fb.transform.b - 1) < 0.02 &&
      Math.abs(presEnter.fb.transform.c + 1) < 0.02 &&
      Math.abs(presEnter.fb.transform.d) < 0.02 &&
      presEnter.fb.tools.join(',') === 'pen,fineliner,highlighter,eraser' &&
      presEnter.fb.slots.length === 3 &&
      presEnter.fb.slots.map((s) => s.slot).join(',') === '0,1,2' &&
      presEnter.fb.slots.map((s) => s.color).join(',') === '#111827,#1d4ed8,#dc2626' &&
      Array.isArray(presEnter.palette) &&
      presEnter.palette.join(',') === '#111827,#1d4ed8,#dc2626' &&
      presEnter.slot >= 0 &&
      presEnter.slot <= 2 &&
      presEnter.fb.slots.filter((s) => s.active).length === 1 &&
      !!presEnter.fb.slots[presEnter.slot] &&
      presEnter.fb.slots[presEnter.slot].active === true &&
      presEnter.fb.slots[presEnter.slot].pressed === 'true' &&
      presEnter.fb.swatchTotal === 4 &&
      presEnter.fb.picker &&
      presEnter.fb.pickerLabel &&
      presEnter.fb.pickerValue === presEnter.fb.slots[presEnter.slot].color &&
      presEnter.fb.zoomOut &&
      presEnter.fb.zoomIn &&
      presEnter.fb.zoomValue === `${Math.round(presEnter.st.zoom * 100)}%` &&
      presEnter.fb.sizeStepperGone &&
      presEnter.fb.menuTools.join(',') === 'pen,fineliner,eraser' &&
      presEnter.fb.menus.length === 3 &&
      presEnter.fb.menus.map((m) => m.tool).join(',') === 'pen,fineliner,eraser' &&
      presEnter.fb.menus.every((m) => m.hidden === true && /size/i.test(m.label || '')) &&
      presEnter.fb.expanded.filter((b) => b.haspopup === 'true').map((b) => b.tool).join(',') === 'pen,fineliner,eraser' &&
      presEnter.fb.expanded.filter((b) => b.haspopup === 'true').every((b) => b.expanded === 'false') &&
      presEnter.fb.undo &&
      presEnter.fb.redo &&
      presEnter.fb.exit &&
      presEnter.g1.left + presEnter.g1.width <= presEnter.fb.left - 4,
    JSON.stringify({ ...presEnter.fb, palette: presEnter.palette, slot: presEnter.slot, zoom: presEnter.st.zoom })
  );

  await sleep(140);
  const presShot = await screenshot('14-presentation-mode.png');
  record('captured presentation-mode screenshot', !!presShot, presShot ? `${presShot.width}x${presShot.height}` : 'failed');

  // Draw in the rotated view. pageDrawStroke works in visual fractions of the
  // rotated ink layer: visual x = 1 − PDF y, visual y = PDF x. A horizontal
  // visual stroke (0.2 → 0.8 across, at 0.25 down) is therefore constant PDF
  // x ≈ 0.25W with PDF y falling from 0.8H to 0.2H.
  await ev(() => {
    window.__annotator.setStabilization('pen', 0);
    window.__annotator.setToolSize(2);
    window.__annotator.setColor('#111827');
  });
  const rotPts = [];
  for (let i = 0; i <= 20; i++) {
    const t = i / 20;
    rotPts.push({ x: 0.2 + 0.6 * t, y: 0.25, p: 0.5 });
  }
  const rotDraw = await ev(pageDrawStroke, { pageNum: 1, points: rotPts, pointerId: 111, pointerType: 'pen' });
  const rotStroke = await ev(
    (idx) => {
      const s = window.__annotator.getStroke(1, idx);
      const W = 595.28;
      const H = 841.89;
      if (!s) return null;
      const pts = s.points;
      const f = pts[0];
      const l = pts[pts.length - 1];
      let minX = Infinity;
      let maxX = -Infinity;
      for (const p of pts) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
      }
      return {
        tool: s.tool,
        n: pts.length,
        first: { x: f.x, y: f.y },
        last: { x: l.x, y: l.y },
        xSpan: maxX - minX,
        xFrac: (minX + maxX) / 2 / W,
        firstYFrac: f.y / H,
        lastYFrac: l.y / H,
        dropFrac: (f.y - l.y) / H,
      };
    },
    rotDraw.strokes - 1
  );
  record(
    'drawing while rotated 90° stores ink in correct PDF space (vertical visual stroke becomes constant x≈0.25W, y falling 0.8H→0.2H)',
    rotDraw.strokes === 2 &&
      !!rotStroke &&
      rotStroke.tool === 'pen' &&
      rotStroke.n > 20 &&
      Math.abs(rotStroke.xFrac - 0.25) < 0.01 &&
      rotStroke.xSpan < 2.5 &&
      Math.abs(rotStroke.firstYFrac - 0.8) < 0.02 &&
      Math.abs(rotStroke.lastYFrac - 0.2) < 0.02 &&
      Math.abs(rotStroke.dropFrac - 0.6) < 0.03,
    JSON.stringify({ draw: rotDraw.strokes, rotStroke })
  );

  // Float bar tool / colour / size / zoom controls, then rotated erase + undo/redo.
  const floatCtl = await ev(async () => {
    const out = {};
    const click = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      el.click();
      return true;
    };
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const state = () => window.__annotator.getState();
    const toolActive = (t) => {
      const b = document.querySelector('#float-bar .float-tool[data-tool="' + t + '"]');
      return !!b && b.classList.contains('is-active');
    };
    const slotEl = (i) => document.querySelector('#float-bar .float-swatch[data-float-slot="' + i + '"]');
    const slotInfo = (i) => {
      const b = slotEl(i);
      return {
        exists: !!b,
        color: b ? (b.style.getPropertyValue('--c') || '').trim() : '',
        active: !!b && b.classList.contains('is-active'),
        pressed: b ? b.getAttribute('aria-pressed') : null,
      };
    };
    const picker = document.querySelector('#float-color-input');
    const stored = () => JSON.parse(localStorage.getItem('pdfAnnotator.floatPalette') || 'null');
    out.initial = {
      slots: [slotInfo(0), slotInfo(1), slotInfo(2)],
      swatchTotal: document.querySelectorAll('#float-bar .float-colors .swatch').length,
      slotCount: document.querySelectorAll('#float-bar .float-swatch').length,
      picker: !!picker,
      pickerInLabel: !!document.querySelector('#float-custom-swatch #float-color-input'),
      stored: stored(),
    };

    const menuFor = (tool) =>
      document.querySelector('#float-bar .float-tool-menu[data-float-menu="' + tool + '"]');
    const anyMenuOpen = () =>
      Array.from(document.querySelectorAll('#float-bar .float-tool-menu')).some((m) => !m.hidden);
    const menuInfo = (tool) => {
      const m = menuFor(tool);
      const wrap = document.querySelector('#float-bar .float-tool-wrap[data-float-tool-wrap="' + tool + '"]');
      const btn = wrap.querySelector('.float-tool');
      const slider = m.querySelector('.float-tool-menu-slider');
      const valueEl = m.querySelector('.float-tool-menu-value');
      const r = m.getBoundingClientRect();
      const br = btn.getBoundingClientRect();
      const bar = document.querySelector('#float-bar').getBoundingClientRect();
      const sr = slider.getBoundingClientRect();
      return {
        hidden: m.hidden,
        wrapOpen: wrap.classList.contains('is-open'),
        expanded: btn.getAttribute('aria-expanded'),
        sliderValue: slider.value,
        sliderMin: slider.min,
        sliderMax: slider.max,
        sliderStep: slider.step,
        sliderDisabled: slider.disabled,
        valueText: valueEl.textContent,
        rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
        btn: { left: br.left, top: br.top, right: br.right, bottom: br.bottom, cy: (br.top + br.bottom) / 2 },
        bar: { left: bar.left, top: bar.top, right: bar.right, bottom: bar.bottom },
        sliderRect: { left: sr.left, top: sr.top, right: sr.right, bottom: sr.bottom, width: sr.width, height: sr.height },
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
      };
    };
    const setSlider = (tool, val) => {
      const sl = menuFor(tool).querySelector('.float-tool-menu-slider');
      sl.value = String(val);
      sl.dispatchEvent(new Event('input', { bubbles: true }));
    };

    out.fineClick = click('#float-bar .float-tool[data-tool="fineliner"]');
    await wait(30);
    out.fine = { tool: state().tool, active: toolActive('fineliner'), anyOpen: anyMenuOpen() };
    // Tap the active fineliner again to open its own per-tool size dropdown.
    out.fineMenuClick = click('#float-bar .float-tool[data-tool="fineliner"]');
    await wait(30);
    out.fineMenu = menuInfo('fineliner');
    setSlider('fineliner', 3);
    await wait(30);
    out.fineAfterSlider = {
      size: state().sizes.fineliner,
      penSize: state().sizes.pen,
      menu: menuInfo('fineliner'),
      mainSlider: document.querySelector('#setting-thickness').value,
    };

    out.hlClick = click('#float-bar .float-tool[data-tool="highlighter"]');
    await wait(30);
    out.hl = {
      tool: state().tool,
      active: toolActive('highlighter'),
      anyOpen: anyMenuOpen(),
      fineMenuHidden: menuInfo('fineliner').hidden,
    };
    out.penClick = click('#float-bar .float-tool[data-tool="pen"]');
    await wait(30);
    out.pen = { tool: state().tool, active: toolActive('pen'), anyOpen: anyMenuOpen() };

    // Pen dropdown opens under the active tool, rotated with the rail (so on
    // screen it sits to the left of the rail, with its slider running along
    // the rotated axis), and edits the pen's own size.
    out.penMenuStart = menuInfo('pen');
    out.penMenuClick = click('#float-bar .float-tool[data-tool="pen"]');
    await wait(30);
    out.penMenu = menuInfo('pen');
    setSlider('pen', 3.25);
    await wait(30);
    out.penAfterSlider = {
      size: state().sizes.pen,
      fineSize: state().sizes.fineliner,
      menu: menuInfo('pen'),
      mainSlider: document.querySelector('#setting-thickness').value,
      mainValueText: document.querySelector('#size-value').textContent,
      viewSizeText: window.__annotator.getViewModeState().floatSizeText,
      barWidthBefore: out.penMenu.bar.right - out.penMenu.bar.left,
      barWidthAfter:
        document.querySelector('#float-bar').getBoundingClientRect().right -
        document.querySelector('#float-bar').getBoundingClientRect().left,
    };
    out.penMenuCloseClick = click('#float-bar .float-tool[data-tool="pen"]');
    await wait(30);
    out.penMenuClosed = menuInfo('pen');

    out.blueClick = click('#float-bar .float-swatch[data-float-slot="1"]');
    await wait(30);
    const sBlue = state();
    out.blue = { tool: sBlue.tool, color: sBlue.colors[sBlue.tool], slot1: slotInfo(1), slot0: slotInfo(0), pickerValue: picker.value };

    // Pick a custom colour for the selected slot (slot 1): replaces that slot
    // colour and is remembered in localStorage.
    picker.value = '#0d9488';
    picker.dispatchEvent(new Event('input', { bubbles: true }));
    picker.dispatchEvent(new Event('change', { bubbles: true }));
    await wait(30);
    const sTeal = state();
    out.teal = {
      color: sTeal.colors[sTeal.tool],
      slot0: slotInfo(0),
      slot1: slotInfo(1),
      slot2: slotInfo(2),
      pickerValue: picker.value,
      stored: stored(),
    };

    out.blackClick = click('#float-bar .float-swatch[data-float-slot="0"]');
    await wait(30);
    const sBlack = state();
    out.black = { color: sBlack.colors[sBlack.tool], slot0: slotInfo(0), slot1: slotInfo(1), pickerValue: picker.value };
    out.redClick = click('#float-bar .float-swatch[data-float-slot="2"]');
    await wait(30);
    const sRed = state();
    out.red = { color: sRed.colors[sRed.tool], slot1: slotInfo(1), slot2: slotInfo(2), pickerValue: picker.value };
    out.tealClick = click('#float-bar .float-swatch[data-float-slot="1"]');
    await wait(30);
    const sTealAgain = state();
    out.tealAgain = { color: sTealAgain.colors[sTealAgain.tool], slot1: slotInfo(1), pickerValue: picker.value, stored: stored() };

    // Zoom −/+ in the presentation rail (1.2x per step like the main toolbar).
    out.zoomOutExists = !!document.querySelector('#float-zoom-out');
    out.zoomInExists = !!document.querySelector('#float-zoom-in');
    out.zoomValueExists = !!document.querySelector('#float-zoom-value');
    const z0 = state().zoom;
    const z0Text = document.querySelector('#float-zoom-value').textContent;
    out.zoomStart = { zoom: z0, text: z0Text, label: document.querySelector('#zoom-label').textContent };
    out.zoomInClick = click('#float-zoom-in');
    await wait(160);
    const z1 = state().zoom;
    out.zoomIn = {
      zoom: z1,
      text: document.querySelector('#float-zoom-value').textContent,
      label: document.querySelector('#zoom-label').textContent,
      fitMode: state().fitMode,
    };
    out.zoomOutClick = click('#float-zoom-out');
    await wait(160);
    const z2 = state().zoom;
    out.zoomOut = {
      zoom: z2,
      text: document.querySelector('#float-zoom-value').textContent,
      label: document.querySelector('#zoom-label').textContent,
    };

    out.eraserClick = click('#float-bar .float-tool[data-tool="eraser"]');
    await wait(40);
    out.eraser = { tool: state().tool, active: toolActive('eraser'), anyOpen: anyMenuOpen() };
    out.eraserMenuClick = click('#float-bar .float-tool[data-tool="eraser"]');
    await wait(30);
    out.eraserMenu = menuInfo('eraser');
    setSlider('eraser', 34);
    await wait(30);
    out.eraserAfterSlider = {
      size: state().sizes.eraser,
      penSize: state().sizes.pen,
      fineSize: state().sizes.fineliner,
      menu: menuInfo('eraser'),
      viewSizeText: window.__annotator.getViewModeState().floatSizeText,
    };
    // Escape closes only the open dropdown and stays in Rotate & Focus.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await wait(40);
    out.escClose = {
      presentation: state().presentation,
      rotated: window.__annotator.getViewModeState().rotated,
      open: window.__annotator.getViewModeState().floatMenuOpen,
      menu: menuInfo('eraser'),
    };
    // A pointerdown outside the tool's dropdown dismisses it too.
    out.eraserReopenClick = click('#float-bar .float-tool[data-tool="eraser"]');
    await wait(30);
    out.eraserReopen = menuInfo('eraser');
    const slotZero = document.querySelector('#float-bar .float-swatch[data-float-slot="0"]');
    slotZero.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    await wait(30);
    out.outsideClose = {
      hidden: menuInfo('eraser').hidden,
      open: window.__annotator.getViewModeState().floatMenuOpen,
      tool: state().tool,
    };
    // Highlighter has no size dropdown; selecting it keeps all menus closed.
    out.hlFinalClick = click('#float-bar .float-tool[data-tool="highlighter"]');
    await wait(30);
    out.hlFinal = {
      tool: state().tool,
      active: toolActive('highlighter'),
      anyOpen: anyMenuOpen(),
      expandedTrue: Array.from(document.querySelectorAll('#float-bar .float-tool')).filter(
        (b) => b.getAttribute('aria-expanded') === 'true'
      ).length,
    };
    // Put the default sizes back and leave the eraser active for the rotated
    // erase check that follows this block.
    window.__annotator.setTool('pen');
    window.__annotator.setToolSize(2);
    window.__annotator.setTool('fineliner');
    window.__annotator.setToolSize(1.5);
    window.__annotator.setTool('eraser');
    window.__annotator.setToolSize(20);
    out.restored = { tool: state().tool, sizes: { ...state().sizes } };
    return out;
  });
  record(
    'floating bar controls drive tool, per-tool size dropdowns under the active tool (pen/fineliner/eraser, oriented with the rotated rail), 3 customisable colour slots + colour picker (persisted in localStorage) and zoom −/+',
    floatCtl.initial.slotCount === 3 &&
      floatCtl.initial.swatchTotal === 4 &&
      floatCtl.initial.picker &&
      floatCtl.initial.pickerInLabel &&
      floatCtl.initial.slots.map((s) => s.color).join(',') === '#111827,#1d4ed8,#dc2626' &&
      floatCtl.fineClick &&
      floatCtl.fine.tool === 'fineliner' &&
      floatCtl.fine.active &&
      floatCtl.fine.anyOpen === false &&
      floatCtl.fineMenuClick &&
      floatCtl.fineMenu.hidden === false &&
      floatCtl.fineMenu.wrapOpen === true &&
      floatCtl.fineMenu.expanded === 'true' &&
      floatCtl.fineMenu.valueText === '1.5 pt' &&
      floatCtl.fineMenu.sliderMin === '0.5' &&
      floatCtl.fineMenu.sliderMax === '6' &&
      floatCtl.fineMenu.sliderStep === '0.25' &&
      floatCtl.fineAfterSlider.size === 3 &&
      floatCtl.fineAfterSlider.penSize === 2 &&
      floatCtl.fineAfterSlider.menu.sliderValue === '3' &&
      floatCtl.fineAfterSlider.menu.valueText === '3 pt' &&
      floatCtl.fineAfterSlider.mainSlider === '3' &&
      floatCtl.hlClick &&
      floatCtl.hl.tool === 'highlighter' &&
      floatCtl.hl.active &&
      floatCtl.hl.anyOpen === false &&
      floatCtl.hl.fineMenuHidden === true &&
      floatCtl.penClick &&
      floatCtl.pen.tool === 'pen' &&
      floatCtl.pen.active &&
      floatCtl.pen.anyOpen === false &&
      floatCtl.penMenuStart.hidden === true &&
      floatCtl.penMenuClick &&
      floatCtl.penMenu.hidden === false &&
      floatCtl.penMenu.wrapOpen === true &&
      floatCtl.penMenu.expanded === 'true' &&
      floatCtl.penMenu.sliderValue === '2' &&
      floatCtl.penMenu.sliderMin === '0.5' &&
      floatCtl.penMenu.sliderMax === '8' &&
      floatCtl.penMenu.sliderStep === '0.25' &&
      floatCtl.penMenu.valueText === '2 pt' &&
      floatCtl.penMenu.rect.width > 20 &&
      floatCtl.penMenu.rect.height > floatCtl.penMenu.rect.width * 2 &&
      floatCtl.penMenu.rect.right <= floatCtl.penMenu.bar.left + 0.5 &&
      floatCtl.penMenu.rect.left >= -1 &&
      floatCtl.penMenu.rect.top >= -1 &&
      floatCtl.penMenu.rect.bottom <= floatCtl.penMenu.innerHeight + 1 &&
      Math.abs((floatCtl.penMenu.rect.top + floatCtl.penMenu.rect.bottom) / 2 - floatCtl.penMenu.btn.cy) <= 2 &&
      floatCtl.penMenu.sliderRect.height > floatCtl.penMenu.sliderRect.width * 2 &&
      floatCtl.penMenu.sliderRect.top >= floatCtl.penMenu.rect.top - 1 &&
      floatCtl.penMenu.sliderRect.bottom <= floatCtl.penMenu.rect.bottom + 1 &&
      Math.abs(floatCtl.penAfterSlider.size - 3.25) < 1e-6 &&
      floatCtl.penAfterSlider.fineSize === 3 &&
      floatCtl.penAfterSlider.menu.sliderValue === '3.25' &&
      floatCtl.penAfterSlider.menu.valueText === '3.25 pt' &&
      floatCtl.penAfterSlider.mainSlider === '3.25' &&
      /3\.25/.test(floatCtl.penAfterSlider.mainValueText) &&
      floatCtl.penAfterSlider.viewSizeText === '3.25 pt' &&
      Math.abs(floatCtl.penAfterSlider.barWidthAfter - floatCtl.penAfterSlider.barWidthBefore) < 1.5 &&
      floatCtl.penMenuCloseClick &&
      floatCtl.penMenuClosed.hidden === true &&
      floatCtl.penMenuClosed.wrapOpen === false &&
      floatCtl.penMenuClosed.expanded === 'false' &&
      floatCtl.blueClick &&
      floatCtl.blue.tool === 'pen' &&
      floatCtl.blue.color === '#1d4ed8' &&
      floatCtl.blue.slot1.active === true &&
      floatCtl.blue.slot0.active === false &&
      floatCtl.blue.pickerValue === '#1d4ed8' &&
      floatCtl.teal.color === '#0d9488' &&
      floatCtl.teal.slot1.color === '#0d9488' &&
      floatCtl.teal.slot1.active === true &&
      floatCtl.teal.slot0.color === '#111827' &&
      floatCtl.teal.slot2.color === '#dc2626' &&
      floatCtl.teal.pickerValue === '#0d9488' &&
      !!floatCtl.teal.stored &&
      floatCtl.teal.stored.colors.join(',') === '#111827,#0d9488,#dc2626' &&
      floatCtl.teal.stored.slot === 1 &&
      floatCtl.blackClick &&
      floatCtl.black.color === '#111827' &&
      floatCtl.black.slot0.active === true &&
      floatCtl.black.slot1.color === '#0d9488' &&
      floatCtl.black.slot1.active === false &&
      floatCtl.black.pickerValue === '#111827' &&
      floatCtl.redClick &&
      floatCtl.red.color === '#dc2626' &&
      floatCtl.red.slot2.active === true &&
      floatCtl.red.slot1.color === '#0d9488' &&
      floatCtl.red.pickerValue === '#dc2626' &&
      floatCtl.tealClick &&
      floatCtl.tealAgain.color === '#0d9488' &&
      floatCtl.tealAgain.slot1.active === true &&
      floatCtl.tealAgain.pickerValue === '#0d9488' &&
      floatCtl.tealAgain.stored.slot === 1 &&
      floatCtl.tealAgain.stored.colors[1] === '#0d9488' &&
      floatCtl.zoomOutExists &&
      floatCtl.zoomInExists &&
      floatCtl.zoomValueExists &&
      floatCtl.zoomInClick &&
      Math.abs(floatCtl.zoomIn.zoom / floatCtl.zoomStart.zoom - 1.2) < 1e-6 &&
      floatCtl.zoomIn.fitMode === false &&
      floatCtl.zoomIn.text === `${Math.round(floatCtl.zoomIn.zoom * 100)}%` &&
      floatCtl.zoomIn.label === floatCtl.zoomIn.text &&
      floatCtl.zoomOutClick &&
      Math.abs(floatCtl.zoomOut.zoom / floatCtl.zoomStart.zoom - 1) < 1e-6 &&
      floatCtl.zoomOut.text === `${Math.round(floatCtl.zoomOut.zoom * 100)}%` &&
      floatCtl.zoomOut.label === floatCtl.zoomOut.text &&
      floatCtl.eraserClick &&
      floatCtl.eraser.tool === 'eraser' &&
      floatCtl.eraser.active &&
      floatCtl.eraser.anyOpen === false &&
      floatCtl.eraserMenuClick &&
      floatCtl.eraserMenu.hidden === false &&
      floatCtl.eraserMenu.valueText === '20 px' &&
      floatCtl.eraserMenu.sliderMin === '8' &&
      floatCtl.eraserMenu.sliderMax === '56' &&
      floatCtl.eraserMenu.sliderStep === '2' &&
      floatCtl.eraserAfterSlider.size === 34 &&
      floatCtl.eraserAfterSlider.penSize === 3.25 &&
      floatCtl.eraserAfterSlider.fineSize === 3 &&
      floatCtl.eraserAfterSlider.menu.valueText === '34 px' &&
      floatCtl.eraserAfterSlider.viewSizeText === '34 px' &&
      floatCtl.escClose.presentation === true &&
      floatCtl.escClose.rotated === true &&
      floatCtl.escClose.open === '' &&
      floatCtl.escClose.menu.hidden === true &&
      floatCtl.eraserReopenClick &&
      floatCtl.eraserReopen.hidden === false &&
      floatCtl.outsideClose.hidden === true &&
      floatCtl.outsideClose.open === '' &&
      floatCtl.outsideClose.tool === 'eraser' &&
      floatCtl.hlFinalClick &&
      floatCtl.hlFinal.tool === 'highlighter' &&
      floatCtl.hlFinal.active === true &&
      floatCtl.hlFinal.anyOpen === false &&
      floatCtl.hlFinal.expandedTrue === 0 &&
      floatCtl.restored.tool === 'eraser' &&
      floatCtl.restored.sizes.pen === 2 &&
      floatCtl.restored.sizes.fineliner === 1.5 &&
      floatCtl.restored.sizes.eraser === 20,
    JSON.stringify(floatCtl)
  );

  // Presentation rail Fit Page button: after zooming in (fit off), one tap
  // re-fits the whole rotated sheet inside the space left of the right-hand
  // rail; a plain width fit in rotated view is the same whole-sheet fit.
  const presFit = await ev(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const v = document.querySelector('#viewer');
    const fb = document.querySelector('#float-bar');
    const snap = () => {
      const st = window.__annotator.getViewModeState();
      const vr = v.getBoundingClientRect();
      const fbr = fb.getBoundingClientRect();
      const g = window.__annotator.getPageGeometry(1);
      return {
        zoom: st.zoom,
        fitMode: st.fitMode,
        fitKind: st.fitKind,
        presentation: st.presentation,
        activeFitPage: document.querySelector('#float-fit-page').classList.contains('is-active'),
        floatZoomText: st.floatZoomText,
        label: document.querySelector('#zoom-label').textContent,
        railLeft: fbr.left,
        railRight: fbr.right,
        g: g && { left: g.left, top: g.top, right: g.left + g.width, bottom: g.top + g.height, width: g.width, height: g.height },
        vr: { left: vr.left, top: vr.top, right: vr.right, bottom: vr.bottom, width: vr.width, height: vr.height },
      };
    };
    const start = snap();
    document.querySelector('#float-zoom-in').click();
    await wait(220);
    const zoomed = snap();
    const fitBtn = document.querySelector('#float-fit-page');
    const clicked = !!fitBtn && (fitBtn.click(), true);
    await wait(300);
    const fitPage = snap();
    window.__annotator.fitWidth();
    await wait(300);
    const fitWidth = snap();
    return { start, zoomed, clicked, fitPage, fitWidth };
  });
  const presFitInView = (f) =>
    !!f &&
    !!f.g &&
    f.g.left >= f.vr.left - 1 &&
    f.g.right <= f.railLeft + 0.5 &&
    f.g.top >= f.vr.top - 1 &&
    f.g.bottom <= f.vr.bottom + 1 &&
    f.g.bottom - f.g.top <= f.vr.height;
  record(
    'presentation rail Fit Page button re-fits the whole rotated sheet beside the rail (after zooming in), syncing zoom labels and active state; width fit in rotated view is the same whole-sheet fit',
    presFit.start.presentation === true &&
      presFit.clicked === true &&
      presFit.zoomed.fitMode === false &&
      presFit.zoomed.activeFitPage === false &&
      presFit.zoomed.g &&
      presFit.zoomed.g.bottom > presFit.zoomed.vr.bottom + 5 &&
      presFit.fitPage.fitMode === true &&
      presFit.fitPage.fitKind === 'page' &&
      presFit.fitPage.presentation === true &&
      presFit.fitPage.activeFitPage === true &&
      presFit.fitPage.zoom < presFit.zoomed.zoom * 0.9 &&
      presFitInView(presFit.fitPage) &&
      presFit.fitPage.floatZoomText === `${Math.round(presFit.fitPage.zoom * 100)}%` &&
      presFit.fitPage.label === presFit.fitPage.floatZoomText &&
      presFit.fitWidth.fitMode === true &&
      presFit.fitWidth.fitKind === 'width' &&
      presFit.fitWidth.activeFitPage === true &&
      Math.abs(presFit.fitWidth.zoom - presFit.fitPage.zoom) < 0.01 &&
      presFitInView(presFit.fitWidth),
    JSON.stringify(presFit)
  );

  // Erase the rotated stroke with a tap at its visual midpoint: visual
  // (0.5, 0.25) ⇒ PDF (0.25W, 0.5H), in the middle of the line just drawn.
  const rotErase = await ev(pageEraseAt, { pageNum: 1, x: 0.5, y: 0.25, pointerId: 112, pointerType: 'mouse' });
  const rotAfterErase = await ev(() => ({
    count: window.__annotator.getStrokeCount(1),
    dirty: window.__annotator.getState().dirty,
    undo: window.__annotator.getState().undo,
    undoDisabled: document.querySelector('#float-undo').disabled,
    redoDisabled: document.querySelector('#float-redo').disabled,
  }));
  const rotUndo1 = await ev(() => {
    document.querySelector('#float-undo').click();
    return {
      count: window.__annotator.getStrokeCount(1),
      dirty: window.__annotator.getState().dirty,
      undoDisabled: document.querySelector('#float-undo').disabled,
      redoDisabled: document.querySelector('#float-redo').disabled,
    };
  });
  const rotRedo1 = await ev(() => {
    document.querySelector('#float-redo').click();
    return {
      count: window.__annotator.getStrokeCount(1),
      dirty: window.__annotator.getState().dirty,
      undoDisabled: document.querySelector('#float-undo').disabled,
      redoDisabled: document.querySelector('#float-redo').disabled,
    };
  });
  const rotUndo2 = await ev(() => {
    document.querySelector('#float-undo').click();
    return { count: window.__annotator.getStrokeCount(1), dirty: window.__annotator.getState().dirty };
  });
  const rotUndo3 = await ev(() => {
    document.querySelector('#float-undo').click();
    return {
      count: window.__annotator.getStrokeCount(1),
      dirty: window.__annotator.getState().dirty,
      undoDisabled: document.querySelector('#float-undo').disabled,
      redoDisabled: document.querySelector('#float-redo').disabled,
    };
  });
  record(
    'rotated view: erasing hits the visually-erased stroke; floating undo/redo restore and re-erase it, returning to the initial stroke set',
    rotErase.strokes === 1 &&
      rotAfterErase.count === 1 &&
      rotAfterErase.dirty === true &&
      rotAfterErase.undo === 2 &&
      rotAfterErase.undoDisabled === false &&
      rotAfterErase.redoDisabled === true &&
      rotUndo1.count === 2 &&
      rotUndo1.redoDisabled === false &&
      rotRedo1.count === 1 &&
      rotRedo1.dirty === true &&
      rotRedo1.redoDisabled === true &&
      rotUndo2.count === 2 &&
      rotUndo3.count === 1 &&
      rotUndo3.undoDisabled === true &&
      rotUndo3.redoDisabled === false,
    JSON.stringify({ rotErase, rotAfterErase, rotUndo1, rotRedo1, rotUndo2, rotUndo3 })
  );

  // Exit paths: floating-bar exit button, toolbar button + Escape, View-menu command.
  const presExitFloat = await ev(async () => {
    document.querySelector('#float-exit').click();
    await new Promise((r) => setTimeout(r, 220));
    const st = window.__annotator.getViewModeState();
    const g1 = window.__annotator.getPageGeometry(1);
    return { st, g1, transform: g1 && g1.transform };
  });
  const presExitGeomOk = (() => {
    const { st, g1 } = presExitFloat;
    return !!g1 && g1.height > g1.width && Math.abs(g1.width - g1.pdfWidth * st.zoom) <= 1.5 && (g1.transform === '' || g1.transform === 'none');
  })();
  record(
    'floating bar exit button leaves presentation mode (chrome, sidebar and status bar return; pages un-rotate; OS fullscreen released)',
    presExitFloat.st.presentation === false &&
      presExitFloat.st.rotate === 0 &&
      presExitFloat.st.rotated === false &&
      presExitFloat.st.bodyPresent === false &&
      presExitFloat.st.pagesRotated === false &&
      presExitFloat.st.floatBarHidden === true &&
      presExitFloat.st.chromeDisplay !== 'none' &&
      presExitFloat.st.sidebarDisplay !== 'none' &&
      presExitFloat.st.statusbarDisplay !== 'none' &&
      presExitFloat.st.fitMode === true &&
      presExitGeomOk,
    JSON.stringify({ st: presExitFloat.st, g1: presExitFloat.g1 })
  );

  const presBtnEsc = await ev(async () => {
    const out = {};
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    document.querySelector('#btn-present').click();
    await wait(220);
    out.entered = window.__annotator.getViewModeState().presentation;
    out.btnActive = document.querySelector('#btn-present').classList.contains('is-active');
    out.pressed = document.querySelector('#btn-present').getAttribute('aria-pressed');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await wait(220);
    out.escaped = window.__annotator.getViewModeState().presentation === false;
    out.chromeBack = window.__annotator.getViewModeState().chromeDisplay !== 'none';
    out.btnInactive = !document.querySelector('#btn-present').classList.contains('is-active');
    return out;
  });
  record(
    'toolbar presentation button toggles the rotated fullscreen view and Escape exits it',
    presBtnEsc.entered === true &&
      presBtnEsc.btnActive === true &&
      presBtnEsc.pressed === 'true' &&
      presBtnEsc.escaped === true &&
      presBtnEsc.chromeBack === true &&
      presBtnEsc.btnInactive === true,
    JSON.stringify(presBtnEsc)
  );

  const presMenu = await ev(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const out = {};
    window.__annotator.runMenuCommand('presentation');
    await wait(220);
    out.in = window.__annotator.getViewModeState();
    window.__annotator.runMenuCommand('presentation');
    await wait(220);
    out.out = window.__annotator.getViewModeState();
    return {
      inPresentation: out.in.presentation,
      inRotated: out.in.rotated,
      inFloatVisible: out.in.floatBarHidden === false,
      inChrome: out.in.chromeDisplay,
      outPresentation: out.out.presentation,
      outChrome: out.out.chromeDisplay,
    };
  });
  record(
    'View → Rotate & Focus menu command enters and exits presentation mode',
    presMenu.inPresentation === true &&
      presMenu.inRotated === true &&
      presMenu.inFloatVisible === true &&
      presMenu.inChrome === 'none' &&
      presMenu.outPresentation === false &&
      presMenu.outChrome !== 'none',
    JSON.stringify(presMenu)
  );

  // View-mode changes keep the reader on the page they were viewing: entering
  // Rotate & Focus from page 2 stays on page 2, and leaving it from page 3
  // returns to page 3 instead of resetting to the start of the document.
  const presKeepPage = await ev(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const v = document.querySelector('#viewer');
    const snap = () => {
      const vr = v.getBoundingClientRect();
      const g = window.__annotator.getPageGeometry(2);
      const g3 = window.__annotator.getPageGeometry(3);
      const g1 = window.__annotator.getPageGeometry(1);
      const st = window.__annotator.getViewModeState();
      return {
        presentation: st.presentation,
        rotated: st.rotated,
        currentPage: window.__annotator.getState().currentPage,
        indicator: document.querySelector('#page-indicator').textContent,
        scrollTop: v.scrollTop,
        scrollLeft: v.scrollLeft,
        g: g && { left: g.left, top: g.top, right: g.left + g.width, bottom: g.top + g.height },
        g3: g3 && { left: g3.left, top: g3.top, right: g3.left + g3.width, bottom: g3.top + g3.height },
        g1: g1 && { left: g1.left, top: g1.top, right: g1.left + g1.width, bottom: g1.top + g1.height },
        vr: { left: vr.left, top: vr.top, right: vr.right, bottom: vr.bottom },
      };
    };
    await wait(420);
    window.__annotator.scrollToPage(2);
    await frames();
    await wait(140);
    const normal2 = snap();
    await window.__annotator.enterPresentation();
    await wait(260);
    await frames();
    const entered2 = snap();
    window.__annotator.scrollToPage(3);
    await wait(180);
    await frames();
    const at3 = snap();
    document.querySelector('#float-exit').click();
    await wait(280);
    await frames();
    const exited3 = snap();
    window.__annotator.scrollToPage(1);
    await wait(180);
    await frames();
    const back1 = snap();
    return { normal2, entered2, at3, exited3, back1 };
  });
  const inFocusCenter = (s) =>
    !!s.g &&
    Math.abs((s.g.left + s.g.right) / 2 - (s.vr.left + (s.vr.right - s.vr.left - 68) / 2)) <= 5 &&
    s.g.left >= s.vr.left - 2 &&
    s.g.right <= s.vr.right - 64;
  record(
    'view-mode changes keep the reader on the current page: entering Rotate & Focus from page 2 centres page 2, scrolling to page 3 then exiting returns to page 3 (not page 1)',
    presKeepPage.normal2.presentation === false &&
      presKeepPage.normal2.currentPage === 2 &&
      presKeepPage.normal2.indicator === 'Page 2 of 3' &&
      presKeepPage.normal2.g.top >= presKeepPage.normal2.vr.top - 2 &&
      presKeepPage.normal2.g.top <= presKeepPage.normal2.vr.top + 40 &&
      presKeepPage.entered2.presentation === true &&
      presKeepPage.entered2.rotated === true &&
      presKeepPage.entered2.currentPage === 2 &&
      presKeepPage.entered2.indicator === 'Page 2 of 3' &&
      inFocusCenter(presKeepPage.entered2) &&
      presKeepPage.at3.presentation === true &&
      presKeepPage.at3.currentPage === 3 &&
      presKeepPage.at3.indicator === 'Page 3 of 3' &&
      !!presKeepPage.at3.g3 &&
      presKeepPage.at3.g3.left >= presKeepPage.at3.vr.left - 1 &&
      presKeepPage.at3.g3.left <= presKeepPage.at3.vr.left + 40 &&
      presKeepPage.at3.g3.right <= presKeepPage.at3.vr.right - 64 &&
      presKeepPage.exited3.presentation === false &&
      presKeepPage.exited3.rotated === false &&
      presKeepPage.exited3.currentPage === 3 &&
      presKeepPage.exited3.indicator === 'Page 3 of 3' &&
      presKeepPage.exited3.scrollTop > 100 &&
      presKeepPage.exited3.g3.top >= presKeepPage.exited3.vr.top - 2 &&
      presKeepPage.exited3.g3.top <= presKeepPage.exited3.vr.top + 40 &&
      presKeepPage.exited3.g1.bottom <= presKeepPage.exited3.vr.top + 1 &&
      presKeepPage.back1.currentPage === 1 &&
      presKeepPage.back1.indicator === 'Page 1 of 3' &&
      presKeepPage.back1.scrollTop < 5,
    JSON.stringify(presKeepPage)
  );

  // 20c-3. Fullscreen view: hides every piece of chrome and shows only the PDF.
  const fsBefore = await ev(() => window.__annotator.getViewModeState());
  const fsEnter = await ev(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    window.__annotator.runMenuCommand('fullscreen-view');
    await wait(220);
    const st = window.__annotator.getViewModeState();
    const g1 = window.__annotator.getPageGeometry(1);
    const vr = document.querySelector('#viewer').getBoundingClientRect();
    const eb = document.querySelector('#btn-exit-fullscreen');
    const ebr = eb.getBoundingClientRect();
    const cs = getComputedStyle(eb);
    return {
      st,
      g1,
      viewer: { left: vr.left, top: vr.top, width: vr.width, height: vr.height },
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      exitBtn: {
        hidden: eb.hidden,
        display: cs.display,
        position: cs.position,
        title: eb.title,
        left: ebr.left,
        top: ebr.top,
        right: ebr.right,
        bottom: ebr.bottom,
        width: ebr.width,
        height: ebr.height,
      },
      fbHidden: document.querySelector('#float-bar').hidden,
      toolbarBtnGone: !document.querySelector('#btn-fullscreen') && !document.querySelector('#btn-find') && !document.querySelector('#btn-clear'),
    };
  });
  record(
    'fullscreen view hides all chrome (toolbar, sidebar, status bar) and shows only the PDF, with a top-right exit button',
    fsBefore.fullscreenView === false &&
      fsBefore.chromeDisplay !== 'none' &&
      fsEnter.st.fullscreenView === true &&
      fsEnter.st.presentation === false &&
      fsEnter.st.rotated === false &&
      fsEnter.st.bodyFullscreen === true &&
      fsEnter.st.bodyPresent === false &&
      fsEnter.st.pagesRotated === false &&
      fsEnter.st.chromeDisplay === 'none' &&
      fsEnter.st.sidebarDisplay === 'none' &&
      fsEnter.st.statusbarDisplay === 'none' &&
      fsEnter.st.floatBarHidden === true &&
      fsEnter.st.exitFullscreenHidden === false &&
      fsEnter.fbHidden === true &&
      fsEnter.toolbarBtnGone === true &&
      Math.abs(fsEnter.viewer.left) <= 1 &&
      Math.abs(fsEnter.viewer.width - fsEnter.innerWidth) <= 1 &&
      fsEnter.g1 &&
      fsEnter.g1.height > fsEnter.g1.width &&
      fsEnter.g1.left >= -1 &&
      fsEnter.g1.left + fsEnter.g1.width <= fsEnter.innerWidth + 1 &&
      fsEnter.exitBtn.hidden === false &&
      fsEnter.exitBtn.display !== 'none' &&
      fsEnter.exitBtn.position === 'fixed' &&
      /Exit fullscreen/i.test(fsEnter.exitBtn.title) &&
      fsEnter.exitBtn.width >= 30 &&
      fsEnter.exitBtn.right <= fsEnter.innerWidth + 1 &&
      fsEnter.exitBtn.top >= 0 &&
      fsEnter.exitBtn.right > fsEnter.innerWidth - 80,
    JSON.stringify({ before: { fullscreenView: fsBefore.fullscreenView, chromeDisplay: fsBefore.chromeDisplay }, st: fsEnter.st, viewer: fsEnter.viewer, innerWidth: fsEnter.innerWidth, g1: fsEnter.g1, exitBtn: fsEnter.exitBtn })
  );

  await ev(() => window.__annotator.waitForRender(1, 15000).catch(() => {}));
  await sleep(160);
  const fsShot = await screenshot('15-fullscreen-view.png');
  record('captured fullscreen-view screenshot', !!fsShot, fsShot ? `${fsShot.width}x${fsShot.height}` : 'failed');

  const fsIpc = await ev(async () => {
    const on = await window.__annotator.setFullscreen(true);
    const off = await window.__annotator.setFullscreen(false);
    return { on, off };
  });
  record(
    'window fullscreen IPC acknowledges both enter and exit requests',
    fsIpc.on && fsIpc.on.fullscreen === true && fsIpc.off && fsIpc.off.fullscreen === false,
    JSON.stringify(fsIpc)
  );

  const fsEsc = await ev(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 220));
    const st = window.__annotator.getViewModeState();
    const g1 = window.__annotator.getPageGeometry(1);
    return { st, g1 };
  });
  record(
    'Escape exits fullscreen view and restores the chrome and normal page layout',
    fsEsc.st.fullscreenView === false &&
      fsEsc.st.bodyFullscreen === false &&
      fsEsc.st.chromeDisplay !== 'none' &&
      fsEsc.st.sidebarDisplay !== 'none' &&
      fsEsc.st.statusbarDisplay !== 'none' &&
      fsEsc.st.floatBarHidden === true &&
      fsEsc.st.exitFullscreenHidden === true &&
      fsEsc.g1 &&
      fsEsc.g1.height > fsEsc.g1.width,
    JSON.stringify({ st: fsEsc.st, g1: fsEsc.g1 && { width: fsEsc.g1.width, height: fsEsc.g1.height, transform: fsEsc.g1.transform } })
  );

  const fsAlt = await ev(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const out = {};
    window.__annotator.runMenuCommand('fullscreen-view');
    await wait(220);
    out.entered = window.__annotator.getViewModeState().fullscreenView;
    out.exitHidden = document.querySelector('#btn-exit-fullscreen').hidden;
    document.querySelector('#btn-exit-fullscreen').click();
    await wait(220);
    out.exited = window.__annotator.getViewModeState().fullscreenView === false;
    out.chromeBack = window.__annotator.getViewModeState().chromeDisplay !== 'none';
    return out;
  });
  record(
    'View → Fullscreen menu command enters fullscreen view and the exit button leaves it',
    fsAlt.entered === true && fsAlt.exitHidden === false && fsAlt.exited === true && fsAlt.chromeBack === true,
    JSON.stringify(fsAlt)
  );
  await waitReady(1);

  // 20c-4. Toolbar fits and stays aligned at the default 1360px window and at
  // the minimum 980px width (no clipped/overflowing groups).
  const toolbarChecks = [];
  for (const [w, h] of [
    [1360, 920],
    [980, 700],
  ]) {
    win.setSize(w, h);
    await sleep(500);
    const fit = await ev(() => window.__annotator.getToolbarFit());
    const pad = 1.5;
    const mid = (fit.rect.top + fit.rect.bottom) / 2;
    const maxMisalign = fit.children.reduce((m, c) => Math.max(m, Math.abs((c.top + c.bottom) / 2 - mid)), 0);
    const worstOverflow = fit.children.reduce((m, c) => Math.max(m, fit.rect.left - c.left, c.right - fit.rect.right, 0), 0);
    const worstVertical = fit.children.reduce((m, c) => Math.max(m, fit.rect.top - c.top, c.bottom - fit.rect.bottom), 0);
    toolbarChecks.push({
      requested: w,
      innerWidth: fit.innerWidth,
      clientWidth: fit.clientWidth,
      scrollWidth: fit.scrollWidth,
      overflows: fit.scrollWidth > fit.clientWidth + 1,
      worstOverflow: +worstOverflow.toFixed(2),
      maxMisalign: +maxMisalign.toFixed(2),
      worstVertical: +worstVertical.toFixed(2),
      children: fit.children.length,
      childrenOut: fit.children.filter((c) => c.left < fit.rect.left - pad || c.right > fit.rect.right + pad || c.top < fit.rect.top - pad || c.bottom > fit.rect.bottom + pad || c.width <= 0).map((c) => c.cls),
      toolLabelDisplay: fit.toolLabelDisplay,
      brandDisplay: fit.brandDisplay,
      rect: fit.rect,
    });
  }
  win.setSize(1360, 920);
  await sleep(500);
  record(
    'toolbar fits and stays vertically aligned at 1360px and at the 980px minimum width (no clipped or overflowing controls)',
    toolbarChecks.length === 2 &&
      toolbarChecks.every(
        (c) =>
          c.overflows === false &&
          c.worstOverflow <= 1.5 &&
          c.maxMisalign <= 2 &&
          c.worstVertical <= 1.5 &&
          c.children >= 8 &&
          c.childrenOut.length === 0 &&
          c.clientWidth <= c.requested + 40 &&
          c.clientWidth >= c.requested - 40
      ) &&
      toolbarChecks[0].innerWidth <= 1560 &&
      toolbarChecks[1].clientWidth <= 990 &&
      toolbarChecks[1].toolLabelDisplay === 'none' &&
      toolbarChecks[1].brandDisplay === 'none',
    JSON.stringify(toolbarChecks)
  );

  // 20c-5. Cleanup sanity: leaving the document releases observers, canvases,
  // caches and DOM — no leaked pages or notifications left behind.
  await waitReady(1);
  const viewHome = await ev(async () => {
    const p = window.__annotator.goHome();
    await new Promise((r) => setTimeout(r, 120));
    const confirmOpen = window.__annotator.isConfirmOpen();
    const ok = await p;
    await new Promise((r) => setTimeout(r, 300));
    const cs = window.__annotator.getCanvasStats();
    const st = window.__annotator.getViewModeState();
    const state = window.__annotator.getState();
    return {
      confirmOpen,
      ok,
      cs,
      pagesChildren: document.querySelector('#pages').children.length,
      liveLayers: document.querySelectorAll('.live-layer').length,
      thumbChildren: document.querySelector('#thumb-list').children.length,
      bodyPresent: document.body.classList.contains('present-mode'),
      bodyFullscreen: document.body.classList.contains('fullscreen-view'),
      pagesRotated: document.querySelector('#pages').classList.contains('is-rotated'),
      hasDocument: document.body.classList.contains('has-document'),
      floatHidden: document.querySelector('#float-bar').hidden,
      exitHidden: document.querySelector('#btn-exit-fullscreen').hidden,
      state: {
        pageCount: state.pageCount,
        presentation: state.presentation,
        rotate: state.rotate,
        fullscreenView: state.fullscreenView,
        notebookAppending: state.notebookAppending,
      },
      st: { presentation: st.presentation, fullscreenView: st.fullscreenView, chromeDisplay: st.chromeDisplay },
    };
  });
  record(
    'leaving a document cleans up: no leftover observers, canvases, live layers, thumbnails or view-mode state',
    viewHome.confirmOpen === false &&
      viewHome.ok === true &&
      viewHome.hasDocument === false &&
      viewHome.cs.pages === 0 &&
      viewHome.cs.rendered === 0 &&
      viewHome.cs.canvases === 0 &&
      viewHome.cs.liveCanvases === 0 &&
      viewHome.cs.thumbBaseCacheSize === 0 &&
      viewHome.cs.observersConnected === false &&
      viewHome.pagesChildren === 0 &&
      viewHome.liveLayers === 0 &&
      viewHome.thumbChildren === 0 &&
      viewHome.bodyPresent === false &&
      viewHome.bodyFullscreen === false &&
      viewHome.pagesRotated === false &&
      viewHome.floatHidden === true &&
      viewHome.exitHidden === true &&
      viewHome.state.pageCount === 0 &&
      viewHome.state.presentation === false &&
      viewHome.state.rotate === 0 &&
      viewHome.state.fullscreenView === false &&
      viewHome.state.notebookAppending === false &&
      viewHome.st.chromeDisplay !== 'none',
    JSON.stringify(viewHome)
  );

  // Clean up the View Lab notebook (and its sidecar).
  const viewLabInkPath = inkPathFor(viewLab.id);
  const viewLabClean = await ev(async (id) => {
    const res = await window.api.libraryDelete(id);
    await window.__annotator.refreshLibrary();
    const lib = await window.__annotator.getLibrary();
    return { deleted: !!(res && res.ok), gone: !lib.some((i) => i.id === id), home: !document.body.classList.contains('has-document') };
  }, viewLab.id);
  record(
    'view lab notebook removed from the library along with its sidecar',
    viewLabClean.deleted === true &&
      viewLabClean.gone === true &&
      viewLabClean.home === true &&
      !fs.existsSync(viewLabInkPath) &&
      !fs.existsSync(path.join(ROOT, '.smoke', 'data', 'library', `${viewLab.id}.pdf`)),
    JSON.stringify({ viewLabClean, inkPath: viewLabInkPath, inkStill: fs.existsSync(viewLabInkPath) })
  );

  // 21. Imported PDFs autosave into the library (like notebooks): leaving for
  // the library never asks and never loses annotations, and reopening restores them.
  const pdfItem = libState.lib.find((i) => i.kind === 'pdf' && i.title === 'smoke-test');
  if (pdfItem) {
    const pdfLibPath = path.join(ROOT, '.smoke', 'data', 'library', `${pdfItem.id}.pdf`);
    const segCount = (t) => (t.match(/\bl\b/g) || []).length;
    let segBefore = 0;
    try {
      segBefore = segCount(pageContentText(await PDFDocument.load(fs.readFileSync(pdfLibPath)), 0));
    } catch (_) {}
    await ev((id) => window.__annotator.openLibraryItem(id), pdfItem.id);
    const openedPdf = await poll(() => {
      const s = window.__annotator.getState();
      return !s.loading && !s.isNotebook && s.fileName === 'smoke-test.pdf' && s.pageCount === 3 ? s : null;
    }, 20000);
    const pdfInkPath = inkPathFor(pdfItem.id);
    let diskBaseFillsBefore = null;
    try {
      const bd = await PDFDocument.load(fs.readFileSync(pdfLibPath));
      diskBaseFillsBefore = fillCountIn(pageContentText(bd, 0));
    } catch (_) {}
    if (openedPdf) {
      await waitReady(1);
      const openCounts = await ev(() => ({
        p1: window.__annotator.getStrokeCount(1),
        p2: window.__annotator.getStrokeCount(2),
        p3: window.__annotator.getStrokeCount(3),
        undo: window.__annotator.getState().undo,
        dirty: window.__annotator.getState().dirty,
      }));
      await ev(() => {
        window.__annotator.setTool('pen');
        window.__annotator.setToolSize(2.5);
        window.__annotator.setColor('#111827');
      });
      const guardPen = [];
      for (let i = 0; i <= 16; i++) {
        const t = i / 16;
        guardPen.push({ x: 0.15 + 0.3 * t, y: 0.82 + 0.02 * Math.sin(2 * Math.PI * t), p: 0.5 });
      }
      const guardDraw = await ev(pageDrawStroke, { pageNum: 1, points: guardPen, pointerId: 71, pointerType: 'pen' });
      const afterDraw = await ev(() => ({
        dirty: window.__annotator.getState().dirty,
        dot: !document.querySelector('#dirty-dot').hidden,
        itemId: window.__annotator.getState().itemId,
      }));

      // Leaving the editor flushes the autosave: no discard prompt, no lost ink.
      const guardRes = await ev(async () => {
        const out = {};
        const p = window.__annotator.goHome();
        await new Promise((r) => setTimeout(r, 120));
        out.confirmOpen = window.__annotator.isConfirmOpen();
        out.returned = await p;
        await new Promise((r) => setTimeout(r, 250));
        out.homeVisible = !document.body.classList.contains('has-document');
        out.cards = document.querySelectorAll('.lib-card').length;
        out.libLen = window.__annotator.getState().libraryCount;
        return out;
      });
      let segAfter = 0;
      let diskOk = false;
      let diskBaseFills = null;
      try {
        const diskDoc = await PDFDocument.load(fs.readFileSync(pdfLibPath));
        diskOk = diskDoc.getPageCount() === 3;
        const dt = pageContentText(diskDoc, 0);
        segAfter = segCount(dt);
        diskBaseFills = fillCountIn(dt);
      } catch (_) {}
      const guardInk = readInk(pdfItem.id);
      const guardInkCounts = inkCountsOf(guardInk);
      record(
        'leaving an imported PDF for the library autosaves instead of asking (no discard prompt; base PDF stays unflattened, ink goes to the editable sidecar)',
        guardDraw.strokes === openCounts.p1 + 1 &&
          afterDraw.dirty === true &&
          afterDraw.dot === true &&
          afterDraw.itemId === pdfItem.id &&
          guardRes.confirmOpen === false &&
          guardRes.returned === true &&
          guardRes.homeVisible === true &&
          guardRes.cards === guardRes.libLen &&
          diskOk &&
          segAfter === segBefore &&
          diskBaseFills === 0 &&
          fs.existsSync(pdfInkPath) &&
          guardInkCounts['1'] === openCounts.p1 + 1 &&
          guardInkCounts['2'] === openCounts.p2 &&
          guardInkCounts['3'] === openCounts.p3 &&
          guardInkCounts['2'] >= 1 &&
          guardInkCounts['3'] >= 1,
        JSON.stringify({
          openCounts,
          guardDraw: guardDraw.strokes,
          afterDraw,
          guardRes,
          segBefore,
          segAfter,
          diskBaseFillsBefore,
          diskBaseFills,
          guardInkCounts,
        })
      );

      // Reopen from the library: editable ink restored, clean state, leaving again needs no prompt.
      const reopened = await ev((id) => window.__annotator.openLibraryItem(id), pdfItem.id);
      const reState = await poll(() => {
        const s = window.__annotator.getState();
        return !s.loading && !s.isNotebook && s.fileName === 'smoke-test.pdf' && s.pageCount === 3 ? s : null;
      }, 20000);
      let reopenInfo = null;
      if (reState) {
        await waitReady(1);
        const rr = await ev(() => ({
          undo: window.__annotator.getState().undo,
          dirty: window.__annotator.getState().dirty,
          strokes: window.__annotator.getStrokeCount(1),
          strokesP2: window.__annotator.getStrokeCount(2),
          strokesP3: window.__annotator.getStrokeCount(3),
          itemId: window.__annotator.getState().itemId,
        }));
        let reSegs = 0;
        try {
          const reB64 = await ev(() => window.__annotator.exportBase64());
          reSegs = segCount(pageContentText(await PDFDocument.load(Buffer.from(reB64, 'base64')), 0));
        } catch (_) {}
        let baseStillUnflattened = null;
        try {
          const bd = await PDFDocument.load(fs.readFileSync(pdfLibPath));
          const bt = pageContentText(bd, 0);
          baseStillUnflattened = { fills: fillCountIn(bt), segs: segCount(bt), widths: [...new Set(strokeWidthsIn(bt))].sort((a, b) => a - b) };
        } catch (_) {}

        // Restored strokes are fully editable: erase the page-2 stroke, undo,
        // draw a new stroke on page 1, undo.
        await ev(() => {
          window.__annotator.scrollToPage(2);
          window.__annotator.setTool('eraser');
        });
        await waitReady(2);
        const restoredP2Exists = await ev(() => !!window.__annotator.getStroke(2, 0));
        const eraseRestored = await ev(pageEraseAt, {
          pageNum: 2,
          x: 0.5,
          y: 0.245,
          pointerId: 83,
          pointerType: 'mouse',
        });
        const eraseRestoredState = await ev(() => ({
          count: window.__annotator.getStrokeCount(2),
          dirty: window.__annotator.getState().dirty,
          undo: window.__annotator.getState().undo,
        }));
        const undoErase = await ev(() => {
          window.__annotator.undo();
          return {
            count: window.__annotator.getStrokeCount(2),
            dirty: window.__annotator.getState().dirty,
            redo: window.__annotator.getState().redo,
          };
        });
        await ev(() => window.__annotator.scrollToPage(1));
        await waitReady(1);
        const restoredP1Exists = await ev(
          (lastIdx) => !!window.__annotator.getStroke(1, 0) && !!window.__annotator.getStroke(1, lastIdx),
          openCounts.p1
        );
        const reDrawPts = [];
        for (let i = 0; i <= 16; i++) {
          const t = i / 16;
          reDrawPts.push({ x: 0.55 + 0.25 * t, y: 0.62 + 0.02 * Math.sin(Math.PI * 2 * t), p: 0.5 });
        }
        await ev(() => {
          window.__annotator.setTool('pen');
          window.__annotator.setToolSize(2.5);
          window.__annotator.setColor('#111827');
        });
        const reDraw = await ev(pageDrawStroke, { pageNum: 1, points: reDrawPts, pointerId: 84, pointerType: 'pen' });
        const reDrawUndo = await ev(() => {
          window.__annotator.undo();
          return {
            count: window.__annotator.getStrokeCount(1),
            dirty: window.__annotator.getState().dirty,
          };
        });
        const editability = {
          restoredP2Exists,
          eraseRestored: eraseRestored.strokes,
          eraseRestoredState,
          undoErase,
          restoredP1Exists,
          reDraw: reDraw.strokes,
          reDrawUndo,
        };

        const leaveAgain = await ev(async () => {
          const out = {};
          const p = window.__annotator.goHome();
          await new Promise((r) => setTimeout(r, 100));
          out.confirmOpen = window.__annotator.isConfirmOpen();
          out.ok = await p;
          return out;
        });
        reopenInfo = { rr, reSegs, baseStillUnflattened, editability, leaveAgain };
      }
      record(
        'reopening the imported PDF restores annotations as editable ink (clean state, base PDF unflattened), export flattens them, and leaving again needs no prompt',
        reopened === true &&
          !!reopenInfo &&
          reopenInfo.rr.itemId === pdfItem.id &&
          reopenInfo.rr.undo === 0 &&
          reopenInfo.rr.dirty === false &&
          reopenInfo.rr.strokes === openCounts.p1 + 1 &&
          reopenInfo.rr.strokesP2 === openCounts.p2 &&
          reopenInfo.rr.strokesP3 === openCounts.p3 &&
          reopenInfo.reSegs > segBefore + 20 &&
          reopenInfo.baseStillUnflattened &&
          reopenInfo.baseStillUnflattened.fills === 0 &&
          reopenInfo.baseStillUnflattened.segs === segBefore &&
          reopenInfo.leaveAgain.confirmOpen === false &&
          reopenInfo.leaveAgain.ok === true,
        JSON.stringify(reopenInfo)
      );
      const re = (reopenInfo && reopenInfo.editability) || {};
      record(
        'imported PDF: annotations restored from the library can still be erased and redrawn (undo restores clean state)',
        re.restoredP2Exists === true &&
          re.restoredP1Exists === true &&
          re.eraseRestored === openCounts.p2 - 1 &&
          re.eraseRestoredState &&
          re.eraseRestoredState.count === openCounts.p2 - 1 &&
          re.eraseRestoredState.dirty === true &&
          re.eraseRestoredState.undo >= 1 &&
          re.undoErase &&
          re.undoErase.count === openCounts.p2 &&
          re.undoErase.dirty === false &&
          re.undoErase.redo >= 1 &&
          re.reDraw === openCounts.p1 + 2 &&
          re.reDrawUndo &&
          re.reDrawUndo.count === openCounts.p1 + 1 &&
          re.reDrawUndo.dirty === false,
        JSON.stringify({ openCounts, editability: re })
      );
    } else {
      record('library PDF re-opens for autosave check', false, 'timed out opening smoke-test');
    }
  }

  // 21b. A PDF imported from disk: edits autosave into the library copy while
  // the original file on disk is untouched, and re-importing the same file
  // reopens that annotated copy rather than resetting it.
  let scratchB64 = null;
  {
    const segCount = (t) => (t.match(/\bl\b/g) || []).length;
    const srcDoc = await PDFDocument.create();
    const srcFont = await srcDoc.embedFont(StandardFonts.Helvetica);
    const srcPage = srcDoc.addPage([595.28, 841.89]);
    srcPage.drawText('Imported source PDF', { x: 60, y: 760, size: 18, font: srcFont, color: rgb(0.1, 0.1, 0.12) });
    const srcBytes = Buffer.from(await srcDoc.save());
    scratchB64 = srcBytes.toString('base64');
    const srcPath = path.join(ARTIFACT_DIR, 'imported-source.pdf');
    fs.writeFileSync(srcPath, srcBytes);
    const impLoaded = await ev((b64, name, p) => window.__annotator.loadBase64(b64, name, { path: p }), scratchB64, 'imported-source.pdf', srcPath);
    const impState = await poll(() => {
      const s = window.__annotator.getState();
      return !s.loading && s.fileName === 'imported-source.pdf' && s.itemKind === 'pdf' && s.pageCount === 1 ? s : null;
    }, 20000);
    const impItemId = impState && impState.itemId;
    if (impState && impItemId) {
      await waitReady(1);
      const libPath = path.join(ROOT, '.smoke', 'data', 'library', `${impItemId}.pdf`);
      await ev(() => {
        window.__annotator.setTool('pen');
        window.__annotator.setToolSize(4);
        window.__annotator.setColor('#7c3aed');
      });
      const impPen = [];
      for (let i = 0; i <= 18; i++) {
        const t = i / 18;
        impPen.push({ x: 0.15 + 0.6 * t, y: 0.42 + 0.08 * Math.sin(2 * Math.PI * t), p: 0.5 });
      }
      const impDraw = await ev(pageDrawStroke, { pageNum: 1, points: impPen, pointerId: 73, pointerType: 'pen' });
      // Debounced autosave kicks in on its own while the document stays open.
      const autoT0 = Date.now();
      const autoSaved = await poll(() => {
        const s = window.__annotator.getState();
        return s.undo === 1 && s.dirty === false ? true : null;
      }, 9000);
      const autoMs = Date.now() - autoT0;
      const impInkPath = inkPathFor(impItemId);
      let libSegsAuto = 0;
      let libFillsAuto = 0;
      try {
        const lt = pageContentText(await PDFDocument.load(fs.readFileSync(libPath)), 0);
        libSegsAuto = segCount(lt);
        libFillsAuto = fillCountIn(lt);
      } catch (_) {}
      const impInkAuto = readInk(impItemId);
      const impInkAutoCounts = inkCountsOf(impInkAuto);
      const impHome = await ev(async () => {
        const out = {};
        const p = window.__annotator.goHome();
        await new Promise((r) => setTimeout(r, 100));
        out.confirmOpen = window.__annotator.isConfirmOpen();
        out.ok = await p;
        await new Promise((r) => setTimeout(r, 150));
        out.homeVisible = !document.body.classList.contains('has-document');
        return out;
      });
      const srcUnchanged = fs.readFileSync(srcPath).equals(srcBytes);

      // Re-importing the same file from disk reopens the saved annotated library copy.
      const reimportLoaded = await ev((b64, name, p) => window.__annotator.loadBase64(b64, name, { path: p }), scratchB64, 'imported-source.pdf', srcPath);
      const reimpState = await poll(() => {
        const s = window.__annotator.getState();
        return !s.loading && s.fileName === 'imported-source.pdf' && s.itemKind === 'pdf' && s.pageCount === 1 ? s : null;
      }, 20000);
      let reimpSegs = 0;
      let reimpStrokes = 0;
      try {
        if (reimpState) await waitReady(1);
        reimpStrokes = reimpState ? await ev(() => window.__annotator.getStrokeCount(1)) : 0;
        const reB64 = await ev(() => window.__annotator.exportBase64());
        reimpSegs = segCount(pageContentText(await PDFDocument.load(Buffer.from(reB64, 'base64')), 0));
      } catch (_) {}
      let libSegsAfter = 0;
      try {
        libSegsAfter = segCount(pageContentText(await PDFDocument.load(fs.readFileSync(libPath)), 0));
      } catch (_) {}
      const impInkAfter = readInk(impItemId);
      const impInkAfterCounts = inkCountsOf(impInkAfter);
      const libAfter = await ev(() => window.__annotator.getLibrary());
      const sameNameCards = libAfter.filter((i) => i.kind === 'pdf' && i.title === 'imported-source').length;

      // Clean up the test card.
      const impClean = await ev(async (id) => {
        await window.__annotator.goHome();
        const res = await window.api.libraryDelete(id);
        await window.__annotator.refreshLibrary();
        const lib = await window.__annotator.getLibrary();
        return { deleted: !!(res && res.ok), gone: !lib.some((i) => i.id === id), home: !document.body.classList.contains('has-document') };
      }, impItemId);
      const inkDeletedWithCard = !fs.existsSync(impInkPath);
      const imp = {
        loaded: impLoaded,
        impDraw: impDraw.strokes,
        autoSaved,
        autoMs,
        libSegsAuto,
        libFillsAuto,
        impInkAutoCounts,
        impInkPathExists: fs.existsSync(impInkPath),
        impHome,
        srcUnchanged,
        reimportLoaded,
        sameItem: !!(reimpState && reimpState.itemId === impItemId),
        reimpDirty: reimpState && reimpState.dirty,
        reimpUndo: reimpState && reimpState.undo,
        reimpStrokes,
        reimpSegs,
        libSegsAfter,
        impInkAfterCounts,
        sameNameCards,
        impClean,
        inkDeletedWithCard,
      };
      record(
        'imported-from-disk PDF: original file untouched, edits autosave into the editable sidecar (base copy stays unflattened); re-importing reopens editable annotations and export flattens them',
        impLoaded === true &&
          impDraw.strokes === 1 &&
          autoSaved === true &&
          libSegsAuto === 0 &&
          libFillsAuto === 0 &&
          impInkAutoCounts['1'] === 1 &&
          impHome.confirmOpen === false &&
          impHome.ok === true &&
          impHome.homeVisible === true &&
          srcUnchanged === true &&
          reimportLoaded === true &&
          !!reimpState &&
          reimpState.itemId === impItemId &&
          reimpState.dirty === false &&
          reimpState.undo === 0 &&
          reimpStrokes === 1 &&
          reimpSegs > 20 &&
          libSegsAfter === 0 &&
          impInkAfterCounts['1'] === 1 &&
          sameNameCards === 1 &&
          impClean.deleted === true &&
          impClean.gone === true &&
          impClean.home === true &&
          inkDeletedWithCard === true,
        JSON.stringify(imp)
      );
    } else {
      record('imported-from-disk PDF: original file stays untouched, edits autosave into the library copy; re-importing the same file reopens the annotated copy', false, JSON.stringify({ impLoaded, impState }));
    }
  }

  // 21c. A PDF with no library copy (no autosave target) still guards unsaved edits.
  if (scratchB64) {
    const inkFilesBefore = () => {
      try {
        return fs.readdirSync(path.join(ROOT, '.smoke', 'data', 'library')).filter((f) => f.endsWith('.ink.json'));
      } catch (_) {
        return [];
      }
    };
    const scratchInkBefore = inkFilesBefore();
    const scratchLoaded = await ev((b64) => window.__annotator.loadBase64(b64, 'scratch.pdf', { skipLibrary: true }), scratchB64);
    let scratchRes = { loaded: scratchLoaded };
    if (scratchLoaded) {
      await waitReady(1);
      scratchRes.itemId = await ev(() => window.__annotator.getState().itemId);
      await ev(() => {
        window.__annotator.setTool('pen');
        window.__annotator.setToolSize(2);
      });
      const scratchPen = [];
      for (let i = 0; i <= 12; i++) {
        const t = i / 12;
        scratchPen.push({ x: 0.2 + 0.4 * t, y: 0.4 + 0.03 * Math.sin(Math.PI * 2 * t) });
      }
      const scratchDraw = await ev(pageDrawStroke, { pageNum: 1, points: scratchPen, pointerId: 74, pointerType: 'pen' });
      await sleep(950);
      scratchRes.inkFilesUnchanged = JSON.stringify(inkFilesBefore()) === JSON.stringify(scratchInkBefore);
      const scratchGuard = await ev(async () => {
        const out = {};
        const p1 = window.__annotator.goHome();
        await new Promise((r) => setTimeout(r, 100));
        out.confirmOpen = window.__annotator.isConfirmOpen();
        out.title = document.querySelector('#confirm-title').textContent;
        window.__annotator.answerConfirm(false);
        out.first = await p1;
        out.stillHasDoc = document.body.classList.contains('has-document');
        const p2 = window.__annotator.goHome();
        await new Promise((r) => setTimeout(r, 100));
        out.confirmOpen2 = window.__annotator.isConfirmOpen();
        window.__annotator.answerConfirm(true);
        out.second = await p2;
        await new Promise((r) => setTimeout(r, 150));
        out.homeNow = !document.body.classList.contains('has-document');
        out.cards = document.querySelectorAll('.lib-card').length;
        out.libLen = window.__annotator.getState().libraryCount;
        return out;
      });
      scratchRes = { loaded: scratchLoaded, strokes: scratchDraw.strokes, itemId: scratchRes.itemId, inkFilesUnchanged: scratchRes.inkFilesUnchanged, guard: scratchGuard };
    }
    const sg = scratchRes.guard || {};
    record(
      'a PDF with no library copy still asks before discarding unsaved annotations (cancel keeps editing, confirm discards) and writes no sidecar',
      scratchLoaded === true &&
        scratchRes.strokes === 1 &&
        scratchRes.itemId == null &&
        scratchRes.inkFilesUnchanged === true &&
        sg.confirmOpen === true &&
        /Discard/i.test(sg.title || '') &&
        sg.first === false &&
        sg.stillHasDoc === true &&
        sg.confirmOpen2 === true &&
        sg.second === true &&
        sg.homeNow === true &&
        sg.cards === sg.libLen,
      JSON.stringify(scratchRes)
    );
  }

  // 21d. Presentation palette (3 editable colours + picker) survives a full
  // renderer reload, restoring both the custom colour and the selected slot.
  const paletteBeforeReload = await ev(() => ({
    stored: JSON.parse(localStorage.getItem('pdfAnnotator.floatPalette') || 'null'),
    slots: Array.from(document.querySelectorAll('#float-bar .float-swatch')).map((b) =>
      (b.style.getPropertyValue('--c') || '').trim()
    ),
  }));
  win.webContents.reload();
  let reloadPaletteReady = false;
  for (let i = 0; i < 200; i++) {
    reloadPaletteReady = await win.webContents
      .executeJavaScript('!!(window.__APP_READY__ && window.__annotator)', true)
      .catch(() => false);
    if (reloadPaletteReady) break;
    await sleep(100);
  }
  const paletteAfterReload = reloadPaletteReady
    ? await ev(() => {
        const vm = window.__annotator.getViewModeState();
        const swatches = Array.from(document.querySelectorAll('#float-bar .float-swatch'));
        const picker = document.querySelector('#float-color-input');
        return {
          stored: JSON.parse(localStorage.getItem('pdfAnnotator.floatPalette') || 'null'),
          slots: swatches.map((b) => (b.style.getPropertyValue('--c') || '').trim()),
          active: swatches.map((b) => b.classList.contains('is-active')),
          pressed: swatches.map((b) => b.getAttribute('aria-pressed')),
          pickerValue: picker ? picker.value : null,
          palette: vm.floatPalette,
          slot: vm.floatSlot,
          pickerCount: document.querySelectorAll('#float-bar .float-colors .swatch').length,
          slotCount: swatches.length,
        };
      })
    : null;
  record(
    'presentation colour slots + picker persist across an app reload (custom slot colour and selected slot restored)',
    !!paletteBeforeReload.stored &&
      paletteBeforeReload.stored.colors.join(',') === '#111827,#0d9488,#dc2626' &&
      paletteBeforeReload.stored.slot === 1 &&
      reloadPaletteReady === true &&
      !!paletteAfterReload &&
      !!paletteAfterReload.stored &&
      paletteAfterReload.stored.colors.join(',') === '#111827,#0d9488,#dc2626' &&
      paletteAfterReload.stored.slot === 1 &&
      paletteAfterReload.slotCount === 3 &&
      paletteAfterReload.pickerCount === 4 &&
      paletteAfterReload.slot === 1 &&
      paletteAfterReload.palette.join(',') === '#111827,#0d9488,#dc2626' &&
      paletteAfterReload.slots.join(',') === '#111827,#0d9488,#dc2626' &&
      paletteAfterReload.active.join(',') === 'false,true,false' &&
      paletteAfterReload.pressed.join(',') === 'false,true,false' &&
      paletteAfterReload.pickerValue === '#0d9488',
    JSON.stringify({ before: paletteBeforeReload, ready: reloadPaletteReady, after: paletteAfterReload })
  );

  // 21e. Home library polish: last-opened stamps, sorting, folders, rename and
  // the per-card three-dot menu. Uses the real DOM + IPC and cleans up after
  // itself so the final home screenshot/state is unchanged.
  await sleep(200);
  const homeBase = await ev(async () => {
    await window.__annotator.refreshLibrary();
    await new Promise((r) => setTimeout(r, 120));
    const res = await window.api.libraryList();
    const cards = Array.from(document.querySelectorAll('#library-grid .lib-card'));
    return {
      itemIds: res.items.map((i) => i.id),
      folderCount: Array.isArray(res.folders) ? res.folders.length : -1,
      cardCount: cards.length,
      titles: cards.map((c) => (c.querySelector('.lib-title') || {}).textContent || ''),
      opened: cards.map((c) => (c.querySelector('.lib-opened') || {}).textContent || ''),
      subtitle: document.querySelector('#home-sub').textContent,
      sortValue: document.querySelector('#home-sort').value,
    };
  });
  record(
    'home cards show last-opened stamps and a count-only subtitle',
    homeBase.folderCount === 0 &&
      homeBase.cardCount === homeBase.itemIds.length &&
      homeBase.cardCount >= 3 &&
      homeBase.opened.every((t) => /^Last opened /.test(t)) &&
      homeBase.subtitle === `${homeBase.itemIds.length} item${homeBase.itemIds.length === 1 ? '' : 's'} in your library`,
    JSON.stringify({ ...homeBase, titles: homeBase.titles.length })
  );

  const sortRes = await ev(async () => {
    const sel = document.querySelector('#home-sort');
    const titlesNow = () =>
      Array.from(document.querySelectorAll('#library-grid .lib-card .lib-title')).map((el) => el.textContent);
    const set = async (v) => {
      sel.value = v;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 60));
      return titlesNow();
    };
    const asc = await set('name-asc');
    const ascStored = localStorage.getItem('pdfAnnotator.homeSort');
    const desc = await set('name-desc');
    await set('opened-desc');
    const options = Array.from(sel.options).map((o) => o.value);
    return { asc, desc, ascStored, options };
  });
  const sortedAsc = sortRes.asc.slice().sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }));
  record(
    'home sort offers name / last opened / created (both directions), reorders cards and persists',
    sortRes.options.join(',') ===
      'opened-desc,opened-asc,created-desc,created-asc,name-asc,name-desc' &&
      sortRes.asc.length === homeBase.cardCount &&
      sortRes.asc.join('|') === sortedAsc.join('|') &&
      sortRes.desc.join('|') === sortedAsc.slice().reverse().join('|') &&
      sortRes.ascStored === 'name-asc',
    JSON.stringify({ asc: sortRes.asc, desc: sortRes.desc, stored: sortRes.ascStored })
  );

  const renameDoc = await ev(async () => {
    const waitFor = async (fn, ms = 3000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        const v = await fn();
        if (v) return v;
        await new Promise((r) => setTimeout(r, 50));
      }
      return null;
    };
    await window.__annotator.refreshLibrary();
    await new Promise((r) => setTimeout(r, 80));
    const first = document.querySelector('#library-grid .lib-card');
    const id = first.dataset.id;
    const oldTitle = first.querySelector('.lib-title').textContent;
    const more = first.querySelector('.lib-more');
    more.click();
    await new Promise((r) => setTimeout(r, 40));
    const menu = first.querySelector('.lib-menu');
    const menuOpened = !!menu && !menu.hidden && more.getAttribute('aria-expanded') === 'true';
    const renameEntry = menu && menu.querySelector('.lib-rename');
    renameEntry.click();
    await new Promise((r) => setTimeout(r, 50));
    const overlay = document.querySelector('#rename-overlay');
    const dialogOpen = !overlay.hidden;
    const input = document.querySelector('#rename-input');
    let focused = false;
    for (let i = 0; i < 20 && !focused; i++) {
      await new Promise((r) => setTimeout(r, 30));
      focused = document.activeElement === input;
    }
    const prefilled = input.value === oldTitle;
    input.value = 'Renamed by Smoke';
    document.querySelector('#rename-save').click();
    const renamedTitle = await waitFor(() => {
      const card = document.querySelector(`.lib-card[data-id="${id}"] .lib-title`);
      return card && card.textContent === 'Renamed by Smoke' ? card.textContent : null;
    });
    // Restore the original title through the same menu so later checks see it.
    const card = document.querySelector(`.lib-card[data-id="${id}"]`);
    card.querySelector('.lib-more').click();
    await new Promise((r) => setTimeout(r, 30));
    card.querySelector('.lib-rename').click();
    await new Promise((r) => setTimeout(r, 40));
    document.querySelector('#rename-input').value = oldTitle;
    document.querySelector('#rename-save').click();
    const restoredTitle = await waitFor(() => {
      const t = document.querySelector(`.lib-card[data-id="${id}"] .lib-title`);
      return t && t.textContent === oldTitle ? t.textContent : null;
    });
    const lib = await window.api.libraryList();
    const stored = lib.items.find((i) => i.id === id);
    return { id, oldTitle, menuOpened, dialogOpen, focused, prefilled, renamedTitle, restoredTitle, storedTitle: stored && stored.title, cardHasDelete: !!card.querySelector('.lib-delete') };
  });
  record(
    'per-card three-dot menu opens rename + remove; rename dialog saves and renames the library item',
    renameDoc.menuOpened &&
      renameDoc.dialogOpen &&
      renameDoc.focused &&
      renameDoc.prefilled &&
      renameDoc.renamedTitle === 'Renamed by Smoke' &&
      renameDoc.restoredTitle === renameDoc.oldTitle &&
      renameDoc.storedTitle === renameDoc.oldTitle &&
      renameDoc.cardHasDelete,
    JSON.stringify(renameDoc)
  );

  const folderCreate = await ev(async () => {
    const waitFor = async (fn, ms = 3000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        const v = await fn();
        if (v) return v;
        await new Promise((r) => setTimeout(r, 50));
      }
      return null;
    };
    document.querySelector('#btn-new-folder').click();
    await new Promise((r) => setTimeout(r, 60));
    const overlay = document.querySelector('#rename-overlay');
    const dialogOpen = !overlay.hidden;
    const input = document.querySelector('#rename-input');
    const defaultName = input.value;
    input.value = 'Course Notes';
    document.querySelector('#rename-save').click();
    const folderCard = await waitFor(() => document.querySelector('.folder-card'));
    const res = await window.api.libraryList();
    const folder = res.folders.find((f) => f.name === 'Course Notes');
    return {
      dialogOpen,
      defaultName,
      folderCardShown: !!folderCard && folderCard.textContent.includes('Course Notes'),
      folderCount: res.folders.length,
      color: folder ? folder.color : null,
      countText: folderCard ? (folderCard.querySelector('.folder-count') || {}).textContent : '',
      rowShown: !document.querySelector('#folder-row').hidden,
    };
  });
  record(
    'New folder button opens the rename dialog and creates a persistent folder card',
    folderCreate.dialogOpen &&
      /folder/i.test(folderCreate.defaultName) &&
      folderCreate.folderCardShown &&
      folderCreate.folderCount === 1 &&
      /^#[0-9a-f]{6}$/.test(folderCreate.color || '') &&
      folderCreate.countText === '0 items' &&
      folderCreate.rowShown,
    JSON.stringify(folderCreate)
  );

  const dragMove = await ev(async () => {
    const waitFor = async (fn, ms = 4000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        const v = await fn();
        if (v) return v;
        await new Promise((r) => setTimeout(r, 50));
      }
      return null;
    };
    const fire = (el, type, dt) =>
      el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
    const lib0 = await window.api.libraryList();
    const folderId = lib0.folders.find((f) => f.name === 'Course Notes').id;
    const cardA = document.querySelector('#library-grid .lib-card');
    const idA = cardA.dataset.id;
    const dt = new DataTransfer();
    fire(cardA, 'dragstart', dt);
    const fcard = document.querySelector('.folder-card');
    fire(fcard, 'dragenter', dt);
    fire(fcard, 'dragover', dt);
    fire(fcard, 'drop', dt);
    fire(cardA, 'dragend', dt);
    const moved = await waitFor(async () => {
      const r = await window.api.libraryList();
      const it = r.items.find((i) => i.id === idA);
      return it && it.folderId === folderId ? r : null;
    });
    await window.__annotator.refreshLibrary();
    await new Promise((r) => setTimeout(r, 120));
    const fcard2 = document.querySelector('.folder-card');
    const countText = fcard2 ? (fcard2.querySelector('.folder-count') || {}).textContent : '';
    const rootStillHasA = !!document.querySelector(`#library-grid .lib-card[data-id="${idA}"]`);

    // Drag one root card onto another: both gather into a brand-new folder.
    const rootCards = Array.from(document.querySelectorAll('#library-grid .lib-card'));
    const idB = rootCards[0].dataset.id;
    const idC = rootCards[1].dataset.id;
    const dt2 = new DataTransfer();
    fire(rootCards[0], 'dragstart', dt2);
    fire(rootCards[1], 'dragenter', dt2);
    fire(rootCards[1], 'dragover', dt2);
    fire(rootCards[1], 'drop', dt2);
    fire(rootCards[0], 'dragend', dt2);
    const paired = await waitFor(async () => {
      const r = await window.api.libraryList();
      const nf = r.folders.find((f) => f.id !== folderId);
      if (!nf) return null;
      const ids = r.items.filter((i) => i.folderId === nf.id).map((i) => i.id).sort();
      return ids.join(',') === [idB, idC].sort().join(',') ? { r, nf } : null;
    });
    await window.__annotator.refreshLibrary();
    await new Promise((r) => setTimeout(r, 120));
    const folderNames = Array.from(document.querySelectorAll('.folder-card .folder-name')).map((el) => el.textContent);
    return {
      idA,
      folderId,
      movedOk: !!moved,
      countText,
      rootStillHasA,
      idB,
      idC,
      pairedOk: !!paired,
      newFolderName: paired ? paired.nf.name : null,
      newFolderColor: paired ? paired.nf.color : null,
      folderCount: paired ? paired.r.folders.length : -1,
      folderNames,
      subtitle: document.querySelector('#home-sub').textContent,
    };
  });
  record(
    'dragging a card onto a folder files it; dragging card onto card creates a folder holding both; subtitle keeps total count',
    dragMove.movedOk &&
      dragMove.countText === '1 item' &&
      dragMove.rootStillHasA === false &&
      dragMove.pairedOk &&
      dragMove.newFolderName === 'Folder' &&
      /^#[0-9a-f]{6}$/.test(dragMove.newFolderColor || '') &&
      dragMove.folderCount === 2 &&
      dragMove.folderNames.join(',') === 'Course Notes,Folder' &&
      dragMove.subtitle === `${homeBase.itemIds.length} items in your library`,
    JSON.stringify(dragMove)
  );

  const folderMenus = await ev(async () => {
    const waitFor = async (fn, ms = 4000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        const v = await fn();
        if (v) return v;
        await new Promise((r) => setTimeout(r, 50));
      }
      return null;
    };
    const rightClick = (el) =>
      el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 320, clientY: 260 }));
    const folderCardByName = (name) =>
      Array.from(document.querySelectorAll('.folder-card')).find(
        (c) => (c.querySelector('.folder-name') || {}).textContent === name
      );

    // Right-click -> menu -> rename.
    let fc = folderCardByName('Course Notes');
    rightClick(fc);
    await new Promise((r) => setTimeout(r, 40));
    const menu = document.querySelector('#context-menu');
    const menuVisible = !menu.hidden && getComputedStyle(menu).display !== 'none';
    const menuLabels = Array.from(menu.querySelectorAll('.ctx-item')).map((b) => b.textContent);
    const colorCount = menu.querySelectorAll('.ctx-color').length;
    menu.querySelector('.ctx-item').click();
    await new Promise((r) => setTimeout(r, 60));
    const renameOpen = !document.querySelector('#rename-overlay').hidden;
    const input = document.querySelector('#rename-input');
    const prefilled = input.value === 'Course Notes';
    input.value = 'Renamed Folder';
    document.querySelector('#rename-save').click();
    const renamed = await waitFor(() => folderCardByName('Renamed Folder'));
    const list1 = await window.api.libraryList();
    const renamedFolder = list1.folders.find((f) => f.name === 'Renamed Folder');

    // Right-click the renamed folder -> pick a new colour.
    fc = folderCardByName('Renamed Folder');
    rightClick(fc);
    await new Promise((r) => setTimeout(r, 40));
    const swatches = Array.from(document.querySelectorAll('#context-menu .ctx-color'));
    const pick = swatches[2];
    const pickedColor = pick.style.getPropertyValue('--c').trim();
    pick.click();
    const recolored = await waitFor(async () => {
      const r = await window.api.libraryList();
      const f = r.folders.find((x) => x.name === 'Renamed Folder');
      return f && f.color === pickedColor ? f : null;
    });
    await window.__annotator.refreshLibrary();
    await new Promise((r) => setTimeout(r, 80));
    const fcNow = folderCardByName('Renamed Folder');
    const cssColor = fcNow ? fcNow.style.getPropertyValue('--folder-color').trim() : '';

    // Open the folder: breadcrumb + only its card; drop it on the Library
    // crumb to move it back out, then return to the library root.
    fcNow.click();
    await new Promise((r) => setTimeout(r, 80));
    const crumb = document.querySelector('#folder-crumb');
    const inFolder = {
      crumbShown: !crumb.hidden && crumb.textContent.includes('Renamed Folder'),
      cards: document.querySelectorAll('#library-grid .lib-card').length,
      gridHidden: document.querySelector('#library-grid').hidden,
    };
    const insideCard = document.querySelector('#library-grid .lib-card');
    const movedId = insideCard ? insideCard.dataset.id : null;
    let crumbMoveOk = false;
    if (insideCard) {
      const dt = new DataTransfer();
      const fire = (el, type) =>
        el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
      fire(insideCard, 'dragstart');
      const link = crumb.querySelector('.crumb-link');
      fire(link, 'dragover');
      fire(link, 'drop');
      fire(insideCard, 'dragend');
      crumbMoveOk = !!(await waitFor(async () => {
        const r = await window.api.libraryList();
        const it = r.items.find((i) => i.id === movedId);
        return it && !it.folderId ? it : null;
      }));
      await window.__annotator.refreshLibrary();
      await new Promise((r) => setTimeout(r, 100));
    }
    const emptyNote = document.querySelector('#library-grid .folder-empty');
    crumb.querySelector('.crumb-link').click();
    await new Promise((r) => setTimeout(r, 80));
    const rootAfter = {
      cardsVisible: document.querySelectorAll('#library-grid .lib-card').length,
      crumbHidden: crumb.hidden,
      nowAtRoot: !!document.querySelector(`#library-grid .lib-card[data-id="${movedId}"]`),
    };

    // Delete both folders through the right-click menu + confirm dialog; the
    // documents inside come back to the library root rather than being lost.
    const deleteFolderByName = async (name) => {
      const target = folderCardByName(name);
      if (!target) return false;
      rightClick(target);
      await new Promise((r) => setTimeout(r, 40));
      const del = document.querySelector('#context-menu .ctx-item.danger');
      if (!del) return false;
      del.click();
      await new Promise((r) => setTimeout(r, 60));
      const confirmOpen = window.__annotator.isConfirmOpen();
      if (confirmOpen) window.__annotator.answerConfirm(true);
      const gone = await waitFor(() => !folderCardByName(name));
      return !!gone && confirmOpen;
    };
    const del1 = await deleteFolderByName('Renamed Folder');
    const del2 = await deleteFolderByName('Folder');
    await new Promise((r) => setTimeout(r, 150));
    const finalLib = await window.api.libraryList();
    const finalCards = document.querySelectorAll('#library-grid .lib-card').length;
    return {
      menuVisible,
      menuLabels,
      colorCount,
      renameOpen,
      prefilled,
      renamedOk: !!renamed && !!renamedFolder,
      pickedColor,
      recoloredOk: !!recolored,
      cssColor,
      inFolder,
      crumbMoveOk,
      emptyNoteShown: !!emptyNote,
      rootAfter,
      del1,
      del2,
      finalFolderCount: finalLib.folders.length,
      finalCards,
      finalLibLen: finalLib.items.length,
      allUnfiled: finalLib.items.every((i) => !i.folderId),
      folderRowHidden: document.querySelector('#folder-row').hidden,
    };
  });
  record(
    'folder right-click menu: rename, recolour, breadcrumb navigation, drag out via Library crumb, delete keeps documents',
    folderMenus.menuVisible &&
      folderMenus.menuLabels.join('|').includes('Rename folder') &&
      folderMenus.menuLabels.join('|').includes('Delete folder') &&
      folderMenus.colorCount === 8 &&
      folderMenus.renameOpen &&
      folderMenus.prefilled &&
      folderMenus.renamedOk &&
      folderMenus.recoloredOk &&
      folderMenus.cssColor === folderMenus.pickedColor &&
      folderMenus.inFolder.crumbShown &&
      folderMenus.inFolder.cards === 1 &&
      folderMenus.inFolder.gridHidden === false &&
      folderMenus.crumbMoveOk &&
      folderMenus.emptyNoteShown &&
      // One card was dragged out of the folder; the other two stay filed.
      folderMenus.rootAfter.cardsVisible === homeBase.cardCount - 2 &&
      folderMenus.rootAfter.crumbHidden &&
      folderMenus.rootAfter.nowAtRoot &&
      folderMenus.del1 &&
      folderMenus.del2 &&
      folderMenus.finalFolderCount === 0 &&
      folderMenus.finalCards === folderMenus.finalLibLen &&
      folderMenus.finalCards === homeBase.cardCount &&
      folderMenus.allUnfiled &&
      folderMenus.folderRowHidden,
    JSON.stringify(folderMenus)
  );

  // 21f. Nested folders (create inside, legacy tree), Finder folder import with
  // nested folders + PDFs, folder move/cycle guards and subtree deletion.
  const importFixtureRoot = path.join(ARTIFACT_DIR, 'folder-import-fixture');
  const fixtureBytes = Buffer.from(await makeTestPdf());
  fs.rmSync(importFixtureRoot, { recursive: true, force: true });
  fs.mkdirSync(path.join(importFixtureRoot, 'Course A', 'Topic 1'), { recursive: true });
  fs.mkdirSync(path.join(importFixtureRoot, 'Course A', 'Topic 2'), { recursive: true });
  fs.mkdirSync(path.join(importFixtureRoot, 'Empty Folder'), { recursive: true });
  for (const rel of ['root.pdf', 'Course A/course.pdf', 'Course A/Topic 1/t1.pdf', 'Course A/Topic 2/t2.pdf']) {
    fs.writeFileSync(path.join(importFixtureRoot, rel), fixtureBytes);
  }
  fs.writeFileSync(path.join(importFixtureRoot, 'notes.txt'), 'not a pdf');
  fs.writeFileSync(path.join(importFixtureRoot, 'Course A', '.DS_Store'), 'ignored');
  try {
    fs.symlinkSync(path.join(importFixtureRoot, 'Course A'), path.join(importFixtureRoot, 'Link to Course A'));
  } catch (_) {}
  const importRootName = path.basename(importFixtureRoot);

  const folderImport = await ev(
    async (fixturePath, rootName) => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const waitFor = async (fn, ms = 5000) => {
        const t0 = Date.now();
        while (Date.now() - t0 < ms) {
          const v = await fn();
          if (v) return v;
          await wait(50);
        }
        return null;
      };
      const scan = await window.api.scanFolder(fixturePath);
      const stats1 = await window.__annotator.importFolderPath(fixturePath);
      const lib1 = await window.api.libraryList();
      const rootFolder = lib1.folders.find((f) => f.name === rootName);
      const course = lib1.folders.find((f) => f.name === 'Course A');
      const t1 = lib1.folders.find((f) => f.name === 'Topic 1');
      const t2 = lib1.folders.find((f) => f.name === 'Topic 2');
      const empty = lib1.folders.find((f) => f.name === 'Empty Folder');
      const imports = lib1.items.filter((i) => ['root', 'course', 't1', 't2'].includes(i.title));
      const folderNameOf = (title) => {
        const it = imports.find((i) => i.title === title);
        const f = it && lib1.folders.find((x) => x.id === it.folderId);
        return f ? f.name : null;
      };
      const treeOk =
        !!rootFolder && !!course && !!t1 && !!t2 && !!empty &&
        rootFolder.parentId === null &&
        course.parentId === rootFolder.id &&
        t1.parentId === course.id &&
        t2.parentId === course.id &&
        empty.parentId === rootFolder.id &&
        folderNameOf('root') === rootName &&
        folderNameOf('course') === 'Course A' &&
        folderNameOf('t1') === 'Topic 1' &&
        folderNameOf('t2') === 'Topic 2' &&
        imports.length === 4;
      const stats2 = await window.__annotator.importFolderPath(fixturePath);

      // Nested breadcrumb navigation + creating a folder inside a folder.
      await window.__annotator.refreshLibrary();
      await wait(120);
      const folderCardNamed = (name) =>
        Array.from(document.querySelectorAll('.folder-card')).find(
          (c) => (c.querySelector('.folder-name') || {}).textContent === name
        );
      const rootCard = folderCardNamed(rootName);
      const rootText = rootCard ? rootCard.textContent.replace(/\s+/g, ' ').trim() : '';
      if (rootCard) rootCard.click();
      await wait(100);
      const lvl1Folders = Array.from(document.querySelectorAll('.folder-card .folder-name')).map((e) => e.textContent).sort();
      const lvl1Cards = document.querySelectorAll('#library-grid .lib-card').length;
      const crumb1 = Array.from(document.querySelectorAll('#folder-crumb .crumb-link, #folder-crumb .crumb-current')).map((e) => e.textContent.trim()).join('/');
      const courseCard = folderCardNamed('Course A');
      const courseText = courseCard ? courseCard.textContent.replace(/\s+/g, ' ').trim() : '';
      if (courseCard) courseCard.click();
      await wait(100);
      const lvl2Folders = Array.from(document.querySelectorAll('.folder-card .folder-name')).map((e) => e.textContent).sort();
      const lvl2Cards = Array.from(document.querySelectorAll('#library-grid .lib-card .lib-title')).map((e) => e.textContent);
      const crumb2 = Array.from(document.querySelectorAll('#folder-crumb .crumb-link, #folder-crumb .crumb-current')).map((e) => e.textContent.trim()).join('/');
      const topic1Card = folderCardNamed('Topic 1');
      if (topic1Card) topic1Card.click();
      await wait(100);
      const lvl3Cards = Array.from(document.querySelectorAll('#library-grid .lib-card .lib-title')).map((e) => e.textContent);
      const crumb3 = Array.from(document.querySelectorAll('#folder-crumb .crumb-link, #folder-crumb .crumb-current')).map((e) => e.textContent.trim()).join('/');

      // Back up to Course A via its breadcrumb and create a nested folder with the button.
      const courseCrumb = Array.from(document.querySelectorAll('#folder-crumb .crumb-link')).find((b) => b.textContent.trim() === 'Course A');
      if (courseCrumb) courseCrumb.click();
      await wait(100);
      document.querySelector('#btn-new-folder').click();
      await wait(80);
      const renameOpen = !document.querySelector('#rename-overlay').hidden;
      const renameTitle = document.querySelector('#rename-title').textContent;
      const renameInput = document.querySelector('#rename-input');
      const defaultName = renameInput.value;
      renameInput.value = 'Topic 3';
      document.querySelector('#rename-save').click();
      const addedCard = await waitFor(() => folderCardNamed('Topic 3'));
      const libAfterAdd = await window.api.libraryList();
      const topic3 = libAfterAdd.folders.find((f) => f.name === 'Topic 3');
      const libCrumb = document.querySelector('#folder-crumb .crumb-link');
      if (libCrumb) libCrumb.click();
      await wait(100);
      return {
        scan: scan ? { count: scan.count, rootFolders: scan.root.folders.map((f) => f.name), rootFiles: scan.root.files.map((f) => f.name) } : null,
        stats1,
        stats2,
        treeOk,
        rootFolderId: rootFolder && rootFolder.id,
        rootText,
        lvl1Folders,
        lvl1Cards,
        crumb1,
        courseText,
        lvl2Folders,
        lvl2Cards,
        crumb2,
        lvl3Cards,
        crumb3,
        renameOpen,
        renameTitle,
        defaultName,
        addedCard: !!addedCard,
        topic3Parent: topic3 ? topic3.parentId : null,
        courseId: course && course.id,
        backAtRoot: document.querySelector('#folder-crumb').hidden,
      };
    },
    importFixtureRoot,
    importRootName
  );
  record(
    'Finder folder import: scanFolder walks nested folders + PDFs only (skips dotfiles, text files and links)',
    !!folderImport.scan &&
      folderImport.scan.count === 4 &&
      folderImport.scan.rootFolders.sort().join('|') === 'Course A|Empty Folder' &&
      folderImport.scan.rootFiles.join('|') === 'root.pdf',
    JSON.stringify(folderImport.scan)
  );
  record(
    'folder import recreates the nested folder tree and files each PDF in its folder, and re-import merges instead of duplicating',
    folderImport.stats1 &&
      folderImport.stats1.added === 4 &&
      folderImport.stats1.folders === 5 &&
      folderImport.stats1.existing === 0 &&
      folderImport.stats1.skipped === 0 &&
      folderImport.treeOk &&
      folderImport.stats2 &&
      folderImport.stats2.added === 0 &&
      folderImport.stats2.folders === 0 &&
      folderImport.stats2.existing === 4,
    JSON.stringify({ s1: folderImport.stats1, s2: folderImport.stats2, treeOk: folderImport.treeOk })
  );
  record(
    'nested folders show child folders, item counts and deep breadcrumb chains; New folder inside creates a subfolder',
    folderImport.lvl1Folders.join('|') === 'Course A|Empty Folder' &&
      folderImport.lvl1Cards === 1 &&
      /1 item · 2 folders/.test(folderImport.rootText) &&
      folderImport.crumb1 === 'Library/folder-import-fixture' &&
      folderImport.lvl2Folders.join('|') === 'Topic 1|Topic 2' &&
      folderImport.lvl2Cards.join('|') === 'course' &&
      /1 item · 2 folders/.test(folderImport.courseText) &&
      folderImport.crumb2 === 'Library/folder-import-fixture/Course A' &&
      folderImport.lvl3Cards.join('|') === 't1' &&
      folderImport.crumb3 === 'Library/folder-import-fixture/Course A/Topic 1' &&
      folderImport.renameOpen &&
      folderImport.renameTitle === 'New folder inside' &&
      /New folder/.test(folderImport.defaultName) &&
      folderImport.addedCard &&
      folderImport.topic3Parent === folderImport.courseId &&
      folderImport.backAtRoot,
    JSON.stringify(folderImport)
  );

  const nestedMove = await ev(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitFor = async (fn, ms = 4000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        const v = await fn();
        if (v) return v;
        await wait(50);
      }
      return null;
    };
    const folderCardNamed = (name) =>
      Array.from(document.querySelectorAll('.folder-card')).find(
        (c) => (c.querySelector('.folder-name') || {}).textContent === name
      );
    const fire = (el, type, dt) =>
      el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
    await window.__annotator.refreshLibrary();
    await wait(100);
    const rootCard = Array.from(document.querySelectorAll('.folder-card')).find(
      (c) => /^folder-import-fixture/.test((c.querySelector('.folder-name') || {}).textContent || '')
    );
    rootCard.click();
    await wait(80);
    let courseCard = folderCardNamed('Course A');
    courseCard.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 250 }));
    await wait(40);
    const labels = Array.from(document.querySelectorAll('#context-menu .ctx-item')).map((b) => b.textContent);
    const moveUp = Array.from(document.querySelectorAll('#context-menu .ctx-item')).find((b) => /Move up one level/.test(b.textContent));
    if (!moveUp) return { labels, moved: false };
    moveUp.click();
    const moved = await waitFor(async () => {
      const r = await window.api.libraryList();
      const f = r.folders.find((x) => x.name === 'Course A');
      return f && f.parentId === null ? f : null;
    });
    await window.__annotator.refreshLibrary();
    await wait(100);
    const insideAfterOut = Array.from(document.querySelectorAll('.folder-card .folder-name')).map((e) => e.textContent);
    const libCrumb = document.querySelector('#folder-crumb .crumb-link');
    if (libCrumb) libCrumb.click();
    await wait(100);
    const rootNames = Array.from(document.querySelectorAll('.folder-card .folder-name')).map((e) => e.textContent).sort();
    const cCard = folderCardNamed('Course A');
    const pCard = Array.from(document.querySelectorAll('.folder-card')).find(
      (c) => /^folder-import-fixture/.test((c.querySelector('.folder-name') || {}).textContent || '')
    );
    const dt = new DataTransfer();
    fire(cCard, 'dragstart', dt);
    fire(pCard, 'dragenter', dt);
    fire(pCard, 'dragover', dt);
    fire(pCard, 'drop', dt);
    fire(cCard, 'dragend', dt);
    const movedBack = await waitFor(async () => {
      const r = await window.api.libraryList();
      const f = r.folders.find((x) => x.name === 'Course A');
      const p = r.folders.find((x) => x.name === 'folder-import-fixture');
      return f && p && f.parentId === p.id ? f : null;
    });
    await window.__annotator.refreshLibrary();
    await wait(100);
    const cycle = await (async () => {
      const r = await window.api.libraryList();
      const root = r.folders.find((f) => f.name === 'folder-import-fixture');
      const t1 = r.folders.find((f) => f.name === 'Topic 1');
      const res = await window.api.libraryFolderUpdate({ id: root.id, parentId: t1.id });
      const res2 = await window.api.libraryFolderUpdate({ id: root.id, parentId: root.id });
      return { descendantErr: !!(res && res.error), selfErr: !!(res2 && res2.error) };
    })();
    const deleteRes = await (async () => {
      const r = await window.api.libraryList();
      const root = r.folders.find((f) => f.name === 'folder-import-fixture');
      const del = await window.api.libraryFolderDelete(root.id);
      const after = await window.api.libraryList();
      const imported = after.items.filter((i) => ['root', 'course', 't1', 't2'].includes(i.title));
      const unfiled = imported.length === 4 && imported.every((i) => !i.folderId);
      for (const it of imported) await window.api.libraryDelete(it.id);
      await window.__annotator.refreshLibrary();
      await wait(100);
      const fin = await window.api.libraryList();
      return {
        delOk: !!(del && del.ok),
        unfiled,
        foldersGone: !fin.folders.some((f) => ['folder-import-fixture', 'Course A', 'Topic 1', 'Topic 2', 'Topic 3', 'Empty Folder'].some((n) => f.name === n || f.name.startsWith('folder-import-fixture'))),
        itemsGone: !fin.items.some((i) => ['root', 'course', 't1', 't2'].includes(i.title)),
        foldersLeft: fin.folders.length,
      };
    })();
    return { labels, moved: !!moved, insideAfterOut, rootNames, movedBack: !!movedBack, cycle, deleteRes };
  });
  record(
    'nested folders: Move up one level, drag back onto a folder, cycle rejection, and subtree delete unfiles documents',
    nestedMove.labels.includes('New folder inside') &&
      nestedMove.labels.includes('Move up one level') &&
      nestedMove.moved &&
      nestedMove.insideAfterOut.join('|') === 'Empty Folder' &&
      nestedMove.rootNames.join('|') === 'Course A|folder-import-fixture' &&
      nestedMove.movedBack &&
      nestedMove.cycle.descendantErr &&
      nestedMove.cycle.selfErr &&
      nestedMove.deleteRes.delOk &&
      nestedMove.deleteRes.unfiled &&
      nestedMove.deleteRes.foldersGone &&
      nestedMove.deleteRes.itemsGone &&
      nestedMove.deleteRes.foldersLeft === 0,
    JSON.stringify(nestedMove)
  );
  fs.rmSync(importFixtureRoot, { recursive: true, force: true });

  // 21g. Full-text search (⌘F): cached page text, phrase matches, highlights
  // clipped to the page (including a rotated page), navigation and Escape.
  const generatedPdfB64 = fixtureBytes.toString('base64');
  const searchRes = await ev(async (b64) => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitFor = async (fn, ms = 8000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        const v = await fn();
        if (v) return v;
        await wait(40);
      }
      return null;
    };
    const loaded = await window.__annotator.loadBase64(b64, 'focus-test.pdf', { skipLibrary: true });
    await waitFor(() => {
      const s = window.__annotator.getState();
      return s.pageCount === 3 && !s.loading;
    });
    await wait(500);
    await window.__annotator.waitForRender(1, 15000);
    await wait(250);
    const before = window.__annotator.getFindState();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true, cancelable: true }));
    await wait(60);
    const opened = window.__annotator.getFindState();
    const bar = document.querySelector('#find-bar');
    const barHiddenAtOpen = bar.hidden;
    const barRect = bar.getBoundingClientRect();
    const input = document.querySelector('#find-input');
    input.value = 'circuit';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await waitFor(() => {
      const s = window.__annotator.getFindState();
      return !s.searching && s.total > 0 ? s : null;
    });
    const found = window.__annotator.getFindState();
    const resEls = Array.from(document.querySelectorAll('#find-results .find-result'));
    const hitEls = Array.from(document.querySelectorAll('.search-hit'));
    const hitsInside = hitEls.length > 0 && hitEls.every((h) => {
      const pg = h.closest('.page');
      if (!pg) return false;
      const r = h.getBoundingClientRect();
      const pr = pg.getBoundingClientRect();
      return r.width > 1 && r.height > 1 && r.left >= pr.left - 2 && r.right <= pr.right + 2 && r.top >= pr.top - 2 && r.bottom <= pr.bottom + 2;
    });
    const activeIdx0 = found.index;
    document.querySelector('#find-next').click();
    await wait(90);
    const afterNext = window.__annotator.getFindState();
    document.querySelector('#find-prev').click();
    await wait(90);
    const afterPrev = window.__annotator.getFindState();
    input.focus();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await wait(90);
    const afterEnter = window.__annotator.getFindState();
    const firstAfterEnter = afterEnter.index;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await wait(90);
    const afterEnter2 = window.__annotator.getFindState();
    input.value = 'zzzznotfound';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await waitFor(() => {
      const s = window.__annotator.getFindState();
      return !s.searching && s.total === 0 && s.countText ? s : null;
    });
    const none = window.__annotator.getFindState();
    const emptyNote = document.querySelector('#find-results .find-empty');

    // Phrase search across the rotated page 3 too.
    const phraseCount = await window.__annotator.runFind('Physics Practice Paper');
    await wait(80);
    const phrase = window.__annotator.getFindState();
    const phraseHits = Array.from(document.querySelectorAll('.search-hit'));
    const phraseHitsInside = phraseHits.length === phraseCount && phraseHits.every((h) => {
      const pg = h.closest('.page');
      if (!pg) return false;
      const r = h.getBoundingClientRect();
      const pr = pg.getBoundingClientRect();
      return r.width > 1 && r.height > 1 && r.left >= pr.left - 2 && r.right <= pr.right + 2 && r.top >= pr.top - 2 && r.bottom <= pr.bottom + 2;
    });
    const matchPages = phrase.matches.map((m) => m.page);
    // Jump to the page-3 match: current page updates and the hit is scrolled on screen.
    const p3idx = phrase.matches.findIndex((m) => m.page === 3);
    window.__annotator.jumpToFindMatch(p3idx, true);
    await wait(140);
    const afterJump = window.__annotator.getState();
    const activeHit = document.querySelector('.search-hit.is-active');
    const viewer = document.querySelector('#viewer').getBoundingClientRect();
    let activeVisible = false;
    if (activeHit) {
      const hr = activeHit.getBoundingClientRect();
      activeVisible = hr.bottom > viewer.top && hr.top < viewer.bottom && hr.right > viewer.left && hr.left < viewer.right;
    }

    // Cache stats: second identical search reuses the page text models.
    const perf1 = window.__annotator.getPerfStats();
    const t0 = performance.now();
    const n2 = await window.__annotator.runFind('circuit');
    const ms2 = performance.now() - t0;
    const perf2 = window.__annotator.getPerfStats();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await wait(60);
    const closed = window.__annotator.getFindState();
    return {
      loaded,
      opened: { open: opened.open, focused: opened.inputFocused, hidden: barHiddenAtOpen, within: barRect.left >= 0 && barRect.right <= window.innerWidth && barRect.top >= 0 && barRect.bottom <= window.innerHeight },
      beforeTotal: before.total,
      total: found.total,
      hits: hitEls.length,
      hitsInside,
      results: resEls.length,
      countText: found.countText,
      index0: activeIdx0,
      activeHighlights0: found.activeHighlights,
      afterNext: { index: afterNext.index, activeHighlights: afterNext.activeHighlights },
      afterPrev: { index: afterPrev.index },
      firstAfterEnter,
      afterEnter2: { index: afterEnter2.index, countText: afterEnter2.countText },
      none: { total: none.total, countText: none.countText, emptyText: emptyNote ? emptyNote.textContent : '' },
      phraseCount,
      phraseTotal: phrase.total,
      phraseHits: phraseHits.length,
      phraseHitsInside,
      matchPages,
      afterJump: { page: afterJump.currentPage, indicator: document.querySelector('#page-indicator').textContent },
      activeVisible,
      afterRunFind: window.__annotator.getFindState().total,
      perf1,
      perf2,
      n2,
      ms2,
      closed: { open: closed.open, hits: closed.highlights, resultsHidden: closed.resultsHidden, inputFocused: closed.inputFocused },
    };
  }, generatedPdfB64);
  record(
    '⌘F opens the full-text search bar and lists all occurrences with highlights inside the page bounds (including a rotated page)',
    searchRes.loaded === true &&
      searchRes.opened.open &&
      searchRes.opened.focused &&
      searchRes.opened.hidden === false &&
      searchRes.opened.within &&
      searchRes.beforeTotal === 0 &&
      searchRes.total > 0 &&
      searchRes.total === searchRes.hits &&
      searchRes.hitsInside &&
      searchRes.results === Math.min(300, searchRes.total) &&
      /^1 \/ \d+$/.test(searchRes.countText) &&
      searchRes.activeHighlights0 === 1,
    JSON.stringify({ opened: searchRes.opened, total: searchRes.total, hits: searchRes.hits, hitsInside: searchRes.hitsInside, results: searchRes.results, countText: searchRes.countText })
  );
  record(
    'multi-word phrase search matches words/phrases across pages and jumping scrolls the page-3 match into view',
    searchRes.phraseCount === 3 &&
      searchRes.phraseTotal === 3 &&
      searchRes.phraseHits === 3 &&
      searchRes.phraseHitsInside &&
      searchRes.matchPages.join(',') === '1,2,3' &&
      searchRes.afterJump.page === 1 + 2 &&
      searchRes.activeVisible,
    JSON.stringify({ phraseCount: searchRes.phraseCount, pages: searchRes.matchPages, afterJump: searchRes.afterJump, activeVisible: searchRes.activeVisible })
  );
  record(
    'search next/prev and Enter cycle matches; empty results show a message; Escape closes and clears highlights',
    searchRes.afterNext.index === searchRes.index0 &&
      searchRes.afterNext.activeHighlights === 1 &&
      searchRes.afterPrev.index === (searchRes.index0 + searchRes.total - 1) % searchRes.total &&
      searchRes.firstAfterEnter === searchRes.index0 &&
      searchRes.afterEnter2.index === (searchRes.firstAfterEnter + 1) % searchRes.total &&
      searchRes.none.total === 0 &&
      searchRes.none.countText === 'No matches' &&
      /No matches/.test(searchRes.none.emptyText) &&
      !searchRes.closed.open &&
      searchRes.closed.hits === 0 &&
      searchRes.closed.resultsHidden,
    JSON.stringify({ index0: searchRes.index0, afterNext: searchRes.afterNext, afterPrev: searchRes.afterPrev, firstAfterEnter: searchRes.firstAfterEnter, enter2: searchRes.afterEnter2, none: searchRes.none, closed: searchRes.closed })
  );
  record(
    'search caches per-page text models: a second identical search parses no pages again',
    searchRes.perf2.textModelsBuilt === searchRes.perf1.textModelsBuilt &&
      searchRes.perf2.textModelHits >= searchRes.perf1.textModelHits + 3 &&
      searchRes.n2 === searchRes.total,
    JSON.stringify({ perf1: searchRes.perf1, perf2: searchRes.perf2, ms: Math.round(searchRes.ms2) })
  );

  // 21h. Page management in regular view: dropdown, insert, rotate (with ink
  // transform), select/delete/extract, drag reorder, notebook persistence and
  // cleanup. Presentation mode is checked afterwards to stay untouched.
  const pageOpsRes = await ev(async (b64) => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitFor = async (fn, ms = 15000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        const v = await fn();
        if (v) return v;
        await wait(50);
      }
      return null;
    };
    const waitDoc = async (count) => {
      await waitFor(() => {
        const s = window.__annotator.getState();
        return s.pageCount === count && !s.loading && !s.exporting;
      });
      await wait(280);
    };
    await window.__annotator.loadBase64(b64, 'pages-test.pdf', { skipLibrary: true });
    await waitDoc(3);
    await window.__annotator.waitForRender(1, 15000);
    await wait(150);

    const btn = document.querySelector('#btn-pages');
    btn.click();
    await wait(80);
    const menu = document.querySelector('#pages-menu');
    const mr = menu.getBoundingClientRect();
    const menuOpen = window.__annotator.getPageOpsState();
    const menuItems = Array.from(menu.querySelectorAll('[data-page-action]')).map((b) => b.dataset.pageAction);
    const menuInViewport = mr.left >= 0 && mr.top >= 0 && mr.right <= window.innerWidth && mr.bottom <= window.innerHeight;
    const menuTitle = menu.textContent.replace(/\s+/g, ' ').trim();
    const open = { open: menuOpen.menuOpen, items: menuItems, inViewport: menuInViewport, tip: /Drag page thumbnails/.test(menuTitle), labels: menuOpen.labels, btnExpanded: btn.getAttribute('aria-expanded') };
    document.querySelector('#pages-menu [data-page-action="insert-after"]').click();
    await waitDoc(4);
    const afterInsert = window.__annotator.getState();
    const blankGeo = window.__annotator.getPageGeometry(2);
    const p1Geo = window.__annotator.getPageGeometry(1);
    await window.__annotator.pageAction('insert-before');
    await waitDoc(5);
    const afterInsertBefore = window.__annotator.getState();

    // Draw on the inserted blank page 3 and rotate it clockwise / back.
    window.__annotator.scrollToPage(3);
    await wait(300);
    await window.__annotator.waitForRender(3, 15000);
    await wait(200);
    const canvas = document.querySelector('.page[data-page="3"] .ink-layer');
    const r = canvas.getBoundingClientRect();
    const mk = (type, x, y, buttons) => new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, pointerId: 81, pointerType: 'pen', isPrimary: true, button: 0, buttons, pressure: 0.5, clientX: x, clientY: y });
    canvas.dispatchEvent(mk('pointerdown', r.left + r.width * 0.2, r.top + r.height * 0.3, 1));
    for (let i = 1; i <= 8; i++) canvas.dispatchEvent(mk('pointermove', r.left + r.width * (0.2 + 0.05 * i), r.top + r.height * 0.3, 1));
    canvas.dispatchEvent(mk('pointerup', r.left + r.width * 0.6, r.top + r.height * 0.3, 0));
    await wait(120);
    const strokeBefore = window.__annotator.getStroke(3, 0);
    const geoBefore = window.__annotator.getPageGeometry(3);
    await window.__annotator.pageAction('rotate-cw');
    await waitDoc(5);
    const strokeAfterCw = window.__annotator.getStroke(3, 0);
    const geoCw = window.__annotator.getPageGeometry(3);
    await window.__annotator.pageAction('rotate-ccw');
    await waitDoc(5);
    const strokeAfterCcw = window.__annotator.getStroke(3, 0);
    const geoCcw = window.__annotator.getPageGeometry(3);

    // Select pages via the menu + thumbnails (shift range) and inspect labels.
    window.__annotator.scrollToPage(1);
    await wait(250);
    document.querySelector('#btn-pages').click();
    await wait(60);
    document.querySelector('#pages-menu [data-page-action="select-pages"]').click();
    await wait(80);
    const sel1 = window.__annotator.getPageOpsState();
    document.querySelector('.thumb[data-page="2"]').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await wait(50);
    const sel2 = window.__annotator.getPageOpsState();
    document.querySelector('.thumb[data-page="4"]').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }));
    await wait(50);
    const sel3 = window.__annotator.getPageOpsState();
    document.querySelector('#btn-pages').click();
    await wait(60);
    const selMenu = window.__annotator.getPageOpsState();
    window.__annotator.closePagesMenu();
    const extractB64 = await window.__annotator.extractBase64([1, 3]);
    const delRes = await window.__annotator.pageAction('delete');
    await waitDoc(1);
    const afterDel = window.__annotator.getState();
    const delGeo = window.__annotator.getPageGeometry(1);
    const refuse = await window.__annotator.pageAction('delete');
    const still = window.__annotator.getState();

    // Reorder on a fresh 3-page PDF: ink follows its page; drag + hook.
    await window.__annotator.loadBase64(b64, 'reorder-test.pdf', { skipLibrary: true });
    await waitDoc(3);
    await window.__annotator.waitForRender(1, 15000);
    await wait(200);
    const canvas1 = document.querySelector('.page[data-page="1"] .ink-layer');
    const r1 = canvas1.getBoundingClientRect();
    canvas1.dispatchEvent(mk('pointerdown', r1.left + 40, r1.top + 40, 1));
    canvas1.dispatchEvent(mk('pointermove', r1.left + 120, r1.top + 60, 1));
    canvas1.dispatchEvent(mk('pointerup', r1.left + 120, r1.top + 60, 0));
    await wait(120);
    const c0 = window.__annotator.getStrokeCount(1);
    const t3 = document.querySelector('.thumb[data-page="3"]');
    const t1 = document.querySelector('.thumb[data-page="1"]');
    const dt = new DataTransfer();
    const fireThumb = (el, type, clientY) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, clientY }));
    fireThumb(t3, 'dragstart');
    const r1t = t1.getBoundingClientRect();
    fireThumb(t1, 'dragover', r1t.top + 2);
    const dropClass = document.querySelector('.thumb[data-page="1"]').className;
    fireThumb(t1, 'drop', r1t.top + 2);
    fireThumb(t3, 'dragend');
    await waitDoc(3);
    await waitFor(() => window.__annotator.getStrokeCount(1) === 0 && window.__annotator.getStrokeCount(2) === 1 && !window.__annotator.getPageOpsState().busy);
    const afterDrag = [1, 2, 3].map((n) => window.__annotator.getStrokeCount(n));
    const okHook = await window.__annotator.movePage(2, 0);
    await waitDoc(3);
    await waitFor(() => window.__annotator.getStrokeCount(1) === 1 && window.__annotator.getStrokeCount(2) === 0 && !window.__annotator.getPageOpsState().busy);
    const afterHook = [1, 2, 3].map((n) => window.__annotator.getStrokeCount(n));

    // Inserting after a rotated page creates a blank page with the same orientation/size.
    // After the reorder above, page 2 is the original rotated page 3.
    window.__annotator.scrollToPage(2);
    await wait(300);
    await window.__annotator.pageAction('insert-after');
    await waitDoc(4);
    const rotatedInsertGeo = window.__annotator.getPageGeometry(3);

    // Notebook page management + persistence through reopen.
    await window.__annotator.goHome();
    await wait(200);
    const nbItem = await window.__annotator.createNotebook({ title: 'Focus PageOps Notebook', paper: 'squared', paperOption: 'narrow', pages: 3, open: true });
    await waitDoc(3);
    await window.__annotator.waitForRender(1, 15000);
    await wait(200);
    const nbCanvas = document.querySelector('.page[data-page="1"] .ink-layer');
    const nr = nbCanvas.getBoundingClientRect();
    nbCanvas.dispatchEvent(mk('pointerdown', nr.left + 40, nr.top + 40, 1));
    nbCanvas.dispatchEvent(mk('pointermove', nr.left + 110, nr.top + 50, 1));
    nbCanvas.dispatchEvent(mk('pointerup', nr.left + 110, nr.top + 50, 0));
    await wait(120);
    const nbBase = window.__annotator.getState();
    const nbPage1Ink0 = window.__annotator.getStrokeCount(1);
    await window.__annotator.pageAction('insert-after');
    await waitDoc(4);
    const nbAfterIns = window.__annotator.getState();
    const nbGeo2 = window.__annotator.getPageGeometry(2);
    const nbGeo1 = window.__annotator.getPageGeometry(1);
    await window.__annotator.pageAction('rotate-cw');
    await waitDoc(4);
    const nbRotGeo = window.__annotator.getPageGeometry(2);
    await window.__annotator.pageAction('delete');
    await waitDoc(3);
    const nbAfterDel = window.__annotator.getState();
    const nbExport = await window.__annotator.exportBase64();
    const nbLibBefore = await window.api.libraryList();
    const nbStored = nbLibBefore.items.find((i) => i.id === (nbItem && nbItem.id));
    await window.__annotator.goHome();
    await wait(250);
    const reopened = await window.__annotator.openLibraryItem(nbItem && nbItem.id);
    await waitDoc(3);
    await window.__annotator.waitForRender(1, 15000);
    await wait(200);
    const nbReopen = window.__annotator.getState();
    const nbReopenInk = window.__annotator.getStrokeCount(1);
    await window.__annotator.goHome();
    await wait(200);
    const nbDel = nbItem && nbItem.id ? await window.api.libraryDelete(nbItem.id) : null;
    await window.__annotator.refreshLibrary();
    await wait(120);
    const nbLeft = await window.api.libraryList();

    return {
      open,
      afterInsert: { count: afterInsert.pageCount, current: afterInsert.currentPage, blankGeo: blankGeo && { w: blankGeo.pdfWidth, h: blankGeo.pdfHeight }, p1Geo: p1Geo && { w: p1Geo.pdfWidth, h: p1Geo.pdfHeight } },
      afterInsertBefore: { count: afterInsertBefore.pageCount, current: afterInsertBefore.currentPage },
      rot: {
        p0: strokeBefore && strokeBefore.points && strokeBefore.points[0],
        p1: strokeAfterCw && strokeAfterCw.points && strokeAfterCw.points[0],
        p2: strokeAfterCcw && strokeAfterCcw.points && strokeAfterCcw.points[0],
        geoBefore: geoBefore && { w: geoBefore.pdfWidth, h: geoBefore.pdfHeight },
        geoCw: geoCw && { w: geoCw.pdfWidth, h: geoCw.pdfHeight },
        geoCcw: geoCcw && { w: geoCcw.pdfWidth, h: geoCcw.pdfHeight },
      },
      sel1, sel2, sel3, selMenu,
      extractB64,
      del: { res: delRes, count: afterDel.pageCount, page: afterDel.currentPage, geo: delGeo && { w: delGeo.pdfWidth, h: delGeo.pdfHeight }, refuse, stillCount: still.pageCount },
      reorder: { c0, dropClass, afterDrag, okHook, afterHook },
      rotatedInsertGeo: rotatedInsertGeo && { w: rotatedInsertGeo.pdfWidth, h: rotatedInsertGeo.pdfHeight, transform: rotatedInsertGeo.transform },
      notebook: {
        itemId: nbItem && nbItem.id,
        base: { count: nbBase.pageCount, isNotebook: nbBase.isNotebook, paper: nbBase.paper, paperOption: nbBase.paperOption },
        ink0: nbPage1Ink0,
        afterIns: { count: nbAfterIns.pageCount, current: nbAfterIns.currentPage, isNotebook: nbAfterIns.isNotebook },
        geo1: nbGeo1 && { w: nbGeo1.pdfWidth, h: nbGeo1.pdfHeight },
        geo2: nbGeo2 && { w: nbGeo2.pdfWidth, h: nbGeo2.pdfHeight },
        rotGeo: nbRotGeo && { w: nbRotGeo.pdfWidth, h: nbRotGeo.pdfHeight },
        afterDel: { count: nbAfterDel.pageCount, current: nbAfterDel.currentPage },
        exportLen: nbExport ? nbExport.length : 0,
        storedPageCount: nbStored ? nbStored.pageCount : null,
        reopened: reopened === true,
        reopenCount: nbReopen.pageCount,
        reopenInk: nbReopenInk,
        deleted: !!(nbDel && nbDel.ok),
        still: nbLeft.items.some((i) => i.id === (nbItem && nbItem.id)),
      },
    };
  }, generatedPdfB64);
  let extractPageCount = -1;
  let extractFirstPageSize = null;
  try {
    const exDoc = await PDFDocument.load(Buffer.from(pageOpsRes.extractB64, 'base64'));
    extractPageCount = exDoc.getPageCount();
    const s0 = exDoc.getPage(0).getSize();
    extractFirstPageSize = { w: Math.round(s0.width), h: Math.round(s0.height) };
  } catch (_) {}
  record(
    'pages dropdown groups insert/select/rotate/delete/extract actions, sits inside the viewport and inserts blank pages that match the source size',
    pageOpsRes.open.open &&
      pageOpsRes.open.items.join(',') === 'insert-before,insert-after,select-pages,rotate-cw,rotate-ccw,delete,extract,clear-ink' &&
      pageOpsRes.open.inViewport &&
      pageOpsRes.open.tip &&
      pageOpsRes.open.btnExpanded === 'true' &&
      /^Select pages/.test(pageOpsRes.open.labels.select) &&
      pageOpsRes.open.labels.delete === 'Delete current page' &&
      /^Extract current page/.test(pageOpsRes.open.labels.extract) &&
      pageOpsRes.afterInsert.count === 4 &&
      pageOpsRes.afterInsert.current === 2 &&
      pageOpsRes.afterInsert.blankGeo &&
      Math.abs(pageOpsRes.afterInsert.blankGeo.w - pageOpsRes.afterInsert.p1Geo.w) < 0.5 &&
      Math.abs(pageOpsRes.afterInsert.blankGeo.h - pageOpsRes.afterInsert.p1Geo.h) < 0.5 &&
      pageOpsRes.afterInsertBefore.count === 5 &&
      pageOpsRes.afterInsertBefore.current === 2,
    JSON.stringify({ open: pageOpsRes.open, afterInsert: pageOpsRes.afterInsert, afterInsertBefore: pageOpsRes.afterInsertBefore })
  );
  const rotP0 = pageOpsRes.rot.p0;
  const rotP1 = pageOpsRes.rot.p1;
  const rotP2 = pageOpsRes.rot.p2;
  record(
    'rotating a page ±90° updates its orientation and transforms strokes so the ink stays in the same visual place',
    !!rotP0 &&
      !!rotP1 &&
      !!rotP2 &&
      Math.abs(rotP1.x - (841.89 - rotP0.y)) < 3 &&
      Math.abs(rotP1.y - rotP0.x) < 3 &&
      Math.abs(rotP2.x - rotP0.x) < 4 &&
      Math.abs(rotP2.y - rotP0.y) < 4 &&
      Math.abs(pageOpsRes.rot.geoCw.w - 841.89) < 1 &&
      Math.abs(pageOpsRes.rot.geoCw.h - 595.28) < 1 &&
      Math.abs(pageOpsRes.rot.geoCcw.w - 595.28) < 1 &&
      Math.abs(pageOpsRes.rot.geoCcw.h - 841.89) < 1,
    JSON.stringify(pageOpsRes.rot)
  );
  record(
    'select pages mode: thumbnails mark selection, shift-click selects a range, menu labels reflect the count, and extract builds a new PDF with only the selected pages',
    pageOpsRes.sel1.selectMode &&
      pageOpsRes.sel1.selected.join(',') === '1' &&
      pageOpsRes.sel1.selectModeClass &&
      pageOpsRes.sel2.selected.join(',') === '1,2' &&
      pageOpsRes.sel3.selected.join(',') === '1,2,3,4' &&
      pageOpsRes.sel3.thumbs.filter((t) => t.selected).length === 4 &&
      /Done selecting \(1\)/.test(pageOpsRes.sel1.labels.select) &&
      /Delete 2 selected pages/.test(pageOpsRes.sel2.labels.delete) &&
      /Extract 2 pages as PDF/.test(pageOpsRes.sel2.labels.extract) &&
      /Delete 4 selected pages/.test(pageOpsRes.selMenu.labels.delete) &&
      extractPageCount === 2 &&
      extractFirstPageSize &&
      extractFirstPageSize.w === 595 &&
      extractFirstPageSize.h === 842,
    JSON.stringify({ sel1: pageOpsRes.sel1.labels, sel2: pageOpsRes.sel2.labels, sel3: pageOpsRes.sel3.selected, labels: pageOpsRes.selMenu.labels, extractPageCount, extractFirstPageSize })
  );
  record(
    'deleting selected pages removes them, refuses to delete the last page, and drag/hook reorder keeps ink with its page',
    pageOpsRes.del.res === true &&
      pageOpsRes.del.count === 1 &&
      pageOpsRes.del.refuse === false &&
      pageOpsRes.del.stillCount === 1 &&
      pageOpsRes.del.geo &&
      Math.abs(pageOpsRes.del.geo.w - 841.89) < 1 &&
      Math.abs(pageOpsRes.del.geo.h - 595.28) < 1 &&
      pageOpsRes.reorder.c0 === 1 &&
      /drop-before/.test(pageOpsRes.reorder.dropClass) &&
      pageOpsRes.reorder.afterDrag.join(',') === '0,1,0' &&
      pageOpsRes.reorder.okHook === true &&
      pageOpsRes.reorder.afterHook.join(',') === '1,0,0' &&
      pageOpsRes.rotatedInsertGeo &&
      Math.abs(pageOpsRes.rotatedInsertGeo.w - 841.89) < 1 &&
      Math.abs(pageOpsRes.rotatedInsertGeo.h - 595.28) < 1,
    JSON.stringify({ del: pageOpsRes.del, reorder: pageOpsRes.reorder, rotatedInsertGeo: pageOpsRes.rotatedInsertGeo })
  );
  record(
    'notebook page management inserts matching paper, rotates and deletes pages, and keeps editable ink + page count after reopening',
    pageOpsRes.notebook.base.count === 3 &&
      pageOpsRes.notebook.base.isNotebook &&
      pageOpsRes.notebook.base.paper === 'squared' &&
      pageOpsRes.notebook.base.paperOption === 'narrow' &&
      pageOpsRes.notebook.ink0 === 1 &&
      pageOpsRes.notebook.afterIns.count === 4 &&
      pageOpsRes.notebook.afterIns.isNotebook &&
      pageOpsRes.notebook.geo1 &&
      pageOpsRes.notebook.geo2 &&
      Math.abs(pageOpsRes.notebook.geo1.w - pageOpsRes.notebook.geo2.w) < 0.5 &&
      Math.abs(pageOpsRes.notebook.geo1.h - pageOpsRes.notebook.geo2.h) < 0.5 &&
      Math.abs(pageOpsRes.notebook.rotGeo.w - pageOpsRes.notebook.geo2.h) < 0.5 &&
      pageOpsRes.notebook.afterDel.count === 3 &&
      pageOpsRes.notebook.exportLen > 500 &&
      pageOpsRes.notebook.storedPageCount === 3 &&
      pageOpsRes.notebook.reopened &&
      pageOpsRes.notebook.reopenCount === 3 &&
      pageOpsRes.notebook.reopenInk === 1 &&
      pageOpsRes.notebook.deleted &&
      !pageOpsRes.notebook.still,
    JSON.stringify(pageOpsRes.notebook)
  );

  // 21i. Rotate & Focus: colour picker rotates 90° with matching drag mapping,
  // toasts rotate 90°, and regular-view page/search controls stay untouched.
  const presentationRot = await ev(async (b64) => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitFor = async (fn, ms = 15000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        const v = await fn();
        if (v) return v;
        await wait(50);
      }
      return null;
    };
    const loaded = await window.__annotator.loadBase64(b64, 'present-test.pdf', { skipLibrary: true });
    await waitFor(() => {
      const s = window.__annotator.getState();
      return s.pageCount === 3 && !s.loading;
    });
    await wait(500);
    await window.__annotator.waitForRender(1, 15000);
    await wait(200);
    const paletteBefore = localStorage.getItem('pdfAnnotator.floatPalette');
    const drag = async (sel, clientX, clientY, id) => {
      const el = document.querySelector(sel);
      const mk = (type, x, y, buttons) => new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, pointerId: id, pointerType: 'mouse', isPrimary: true, button: 0, buttons, clientX: x, clientY: y });
      el.dispatchEvent(mk('pointerdown', clientX, clientY, 1));
      el.dispatchEvent(mk('pointermove', clientX, clientY, 1));
      el.dispatchEvent(mk('pointerup', clientX, clientY, 0));
      await wait(40);
    };

    // Reference in normal view: wait for the popover animation to settle.
    document.querySelector('#custom-swatch').click();
    let lastSig = '';
    let stable = 0;
    for (let i = 0; i < 60 && stable < 4; i++) {
      await wait(40);
      const rr = document.querySelector('#cp-field').getBoundingClientRect();
      const sig = [rr.left, rr.top, rr.width, rr.height].map((v) => v.toFixed(2)).join(',');
      if (sig === lastSig) stable++;
      else {
        stable = 0;
        lastSig = sig;
      }
    }
    const fieldNormal = document.querySelector('#cp-field').getBoundingClientRect();
    const hueNormal = document.querySelector('#cp-hue').getBoundingClientRect();
    await drag('#cp-hue', hueNormal.left + hueNormal.width * 0.25, hueNormal.top + hueNormal.height * 0.5, 91);
    await drag('#cp-field', fieldNormal.left + fieldNormal.width * 0.72, fieldNormal.top + fieldNormal.height * 0.28, 92);
    const refHex = document.querySelector('#cp-hex').value;
    document.querySelector('#cp-done').click();
    await wait(60);

    await window.__annotator.enterPresentation();
    await wait(600);
    const pst = window.__annotator.getViewModeState();
    const fTrigger = document.querySelector('#float-custom-swatch');
    fTrigger.click();
    await wait(120);
    const picker = document.querySelector('#color-picker');
    const pr = picker.getBoundingClientRect();
    const pstyle = getComputedStyle(picker);
    const pickerTransform = pstyle.transform;
    const pickerOrigin = pstyle.transformOrigin;
    const pw = picker.offsetWidth;
    const ph = picker.offsetHeight;
    const rail = document.querySelector('#float-bar').getBoundingClientRect();
    const fieldP = document.querySelector('#cp-field').getBoundingClientRect();
    const hueP = document.querySelector('#cp-hue').getBoundingClientRect();
    await drag('#cp-hue', hueP.left + hueP.width * 0.5, hueP.top + hueP.height * 0.25, 93);
    await drag('#cp-field', fieldP.right - fieldP.width * 0.28, fieldP.top + fieldP.height * 0.72, 94);
    const rotHex = document.querySelector('#cp-hex').value;
    document.querySelector('#cp-done').click();
    await wait(60);

    // ⌘F in Rotate & Focus: explain instead of opening the search bar.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true, cancelable: true }));
    await wait(80);
    const findInPresentation = {
      open: window.__annotator.getFindState().open,
      barHidden: document.querySelector('#find-bar').hidden,
      toastText: document.querySelector('#toast').textContent,
    };
    // A hidden BrowserWindow may never commit frames, leaving CSS transitions
    // stuck at their start value. Measure the settled style instead.
    const noToastTransition = document.createElement('style');
    noToastTransition.textContent = '#toast{transition:none !important}';
    document.head.appendChild(noToastTransition);
    window.__annotator.showToast('Scribble erased 3 strokes', 'info', 1200);
    await wait(60);
    const toast = document.querySelector('#toast');
    const tr = toast.getBoundingClientRect();
    const tstyle = getComputedStyle(toast);
    const toastInfo = {
      text: toast.textContent,
      shown: toast.classList.contains('show'),
      transform: tstyle.transform,
      rect: { left: tr.left, top: tr.top, right: tr.right, bottom: tr.bottom, width: tr.width, height: tr.height },
      within: tr.left >= 0 && tr.top >= 0 && tr.right <= window.innerWidth && tr.bottom <= window.innerHeight,
      clearOfRail: tr.right <= rail.left + 1,
      vertical: tr.height > tr.width,
    };
    const btnFindDisabled = !document.querySelector('#btn-find');
    const btnPagesDisabled = document.querySelector('#btn-pages').disabled;
    await window.__annotator.exitPresentation();
    await wait(300);
    window.__annotator.showToast('Normal toast', 'info', 400);
    await wait(80);
    const nt = document.querySelector('#toast');
    const ntr = nt.getBoundingClientRect();
    const normalToast = {
      rect: { left: ntr.left, top: ntr.top, width: ntr.width, height: ntr.height },
      horizontal: ntr.width > ntr.height,
      transform: getComputedStyle(nt).transform,
      within: ntr.left >= 0 && ntr.top >= 0 && ntr.right <= window.innerWidth && ntr.bottom <= window.innerHeight && Math.abs(ntr.bottom - window.innerHeight) < 80,
    };
    noToastTransition.remove();
    await wait(500);
    if (paletteBefore === null) localStorage.removeItem('pdfAnnotator.floatPalette');
    else localStorage.setItem('pdfAnnotator.floatPalette', paletteBefore);
    await window.__annotator.goHome();
    await wait(200);
    return {
      loaded,
      pst: { presentation: pst.presentation, rotate: pst.rotate },
      refHex,
      rotHex,
      picker: {
        transform: pickerTransform,
        origin: pickerOrigin,
        pw,
        ph,
        rect: { left: pr.left, top: pr.top, right: pr.right, bottom: pr.bottom, width: pr.width, height: pr.height },
        within: pr.left >= 0 && pr.top >= 0 && pr.right <= window.innerWidth && pr.bottom <= window.innerHeight,
        rotated: Math.abs(pr.width - ph) < 2 && Math.abs(pr.height - pw) < 2,
        clearOfRail: pr.right <= rail.left + 1,
        nearRail: Math.abs(rail.left - 8 - pr.right) <= 2,
      },
      toastInfo,
      findInPresentation,
      btnFindDisabled,
      btnPagesDisabled,
      normalToast,
    };
  }, generatedPdfB64);
  const hexClose = (a, b) => {
    if (!a || !b || a.length !== 7 || b.length !== 7) return false;
    for (let i = 1; i < 7; i += 2) {
      if (Math.abs(parseInt(a.slice(i, i + 2), 16) - parseInt(b.slice(i, i + 2), 16)) > 2) return false;
    }
    return true;
  };
  record(
    'Rotate & Focus rotates the colour picker 90° clockwise beside the rail, fully on screen and clear of the rail',
    presentationRot.loaded === true &&
      presentationRot.pst.presentation &&
      presentationRot.pst.rotate === 90 &&
      /matrix\(0,\s*1,\s*-1,\s*0/.test(presentationRot.picker.transform) &&
      presentationRot.picker.origin === '0px 0px' &&
      presentationRot.picker.within &&
      presentationRot.picker.rotated &&
      presentationRot.picker.clearOfRail &&
      presentationRot.picker.nearRail,
    JSON.stringify(presentationRot.picker)
  );
  record(
    'rotated colour picker drags map to the same colour as the unrotated picker at the same local position',
    hexClose(presentationRot.refHex, presentationRot.rotHex),
    JSON.stringify({ refHex: presentationRot.refHex, rotHex: presentationRot.rotHex })
  );
  record(
    'toasts rotate 90° in Rotate & Focus (on screen, clear of the rail) and return upright in the regular view',
    presentationRot.toastInfo.text === 'Scribble erased 3 strokes' &&
      presentationRot.toastInfo.shown &&
      presentationRot.toastInfo.within &&
      presentationRot.toastInfo.clearOfRail &&
      presentationRot.toastInfo.vertical &&
      /matrix\(0,\s*1,\s*-1,\s*0/.test(presentationRot.toastInfo.transform) &&
      presentationRot.normalToast.horizontal &&
      !/matrix\(0,\s*1,\s*-1/.test(presentationRot.normalToast.transform) &&
      presentationRot.normalToast.within,
    JSON.stringify({ toast: presentationRot.toastInfo, normal: presentationRot.normalToast })
  );
  record(
    'Rotate & Focus leaves page management untouched: Pages disabled, Find lives only in the menu via ⌘F and explains rather than opening search',
    presentationRot.btnFindDisabled &&
      presentationRot.btnPagesDisabled &&
      presentationRot.findInPresentation.open === false &&
      presentationRot.findInPresentation.barHidden === true &&
      /Exit Rotate & Focus to search/.test(presentationRot.findInPresentation.toastText),
    JSON.stringify({ find: presentationRot.btnFindDisabled, pages: presentationRot.btnPagesDisabled, findInPresentation: presentationRot.findInPresentation })
  );


  // 21j. Multiple windows: New Window on the library, card "Open in new
  // window", independent tool/zoom state, same PDF in two windows with
  // page-merged ink, stale page-structure conflict + reload, and a guarded
  // window that flushes autosave before closing without touching the other.
  const evOn = async (target, fn, ...args) => {
    const code = `(${fn.toString()})(...${JSON.stringify(args)})`;
    return await target.webContents.executeJavaScript(code, true);
  };
  const waitMs = async (fn, ms = 10000, label = 'condition') => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      let value = null;
      try {
        value = await fn();
      } catch (_) {
        value = null;
      }
      if (value) return value;
      await sleep(60);
    }
    throw new Error(`Timed out waiting for ${label}`);
  };
  const liveWindowIds = () =>
    new Set(
      BrowserWindow.getAllWindows()
        .filter((w) => !w.isDestroyed())
        .map((w) => w.id)
    );
  const waitWinReady = async (target, ms = 20000) => {
    await waitMs(() => target.webContents.executeJavaScript('!!window.__APP_READY__', true), ms, 'window ready');
  };
  const newWindowAfter = async (ids, ms = 12000) => {
    return await waitMs(
      () => BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && !ids.has(w.id)),
      ms,
      'new window'
    );
  };
  const trackWindow = (target, tag) => {
    target.webContents.on('console-message', (...args) => {
      const details = args.find((a) => a && typeof a === 'object' && typeof a.message === 'string');
      if (details) logs.push(`[${tag}] [${details.level}] ${details.message}`);
      else logs.push(`[${tag}] [${args[1]}] ${args[2]}`);
    });
    target.webContents.on('preload-error', (_e, p, err) => logs.push(`[${tag}] [preload-error] ${p}: ${err}`));
    target.webContents.on('render-process-gone', (_e, details) =>
      logs.push(`[${tag}] [render-process-gone] ${JSON.stringify(details)}`)
    );
  };
  const closeWin = async (target, ms = 10000) => {
    if (!target || target.isDestroyed()) return;
    target.close();
    await waitMs(() => target.isDestroyed(), ms, 'window closed');
  };

  const mwCreated = await ev(async ({ a, b }) => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitFor = async (fn, ms = 15000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        const v = await fn();
        if (v) return v;
        await wait(60);
      }
      return null;
    };
    const openFresh = async (b64, name) => {
      const ok = await window.__annotator.loadBase64(b64, name);
      if (!ok) return null;
      await waitFor(() => {
        const s = window.__annotator.getState();
        return !!(s.itemId && s.pageCount === 3 && !s.loading && !s.exporting);
      });
      const id = window.__annotator.getState().itemId;
      await wait(240);
      await window.__annotator.goHome();
      await wait(180);
      return id;
    };
    const countBefore = (await window.__annotator.getLibrary()).length;
    const idA = await openFresh(a, 'Multi A.pdf');
    const idB = await openFresh(b, 'Multi B.pdf');
    return { idA, idB, countBefore };
  }, { a: generatedPdfB64, b: testB64 });
  record(
    'multi-window setup: two fresh library PDFs added (then removed at the end)',
    !!mwCreated.idA && !!mwCreated.idB && mwCreated.idA !== mwCreated.idB,
    JSON.stringify(mwCreated)
  );

  // (1) Library card menu → Open in new window. The first window stays home,
  // the second boots straight onto the chosen item.
  const beforeCardWin = liveWindowIds();
  const cardMenu = await ev((id) => {
    const card = document.querySelector(`.lib-card[data-id="${id}"]`);
    if (!card) return { error: 'no card' };
    const more = card.querySelector('.lib-more');
    more.click();
    const menu = card.querySelector('.lib-menu');
    const menuShown = !menu.hidden;
    const labels = Array.from(menu.querySelectorAll('.menu-item')).map((el) => el.textContent.trim());
    const before = window.__annotator.getState();
    const homeVisible = window.__annotator.getToolbarState().homeVisible;
    card.querySelector('.lib-open-new').click();
    return {
      labels,
      menuShown,
      menuClosedAfter: menu.hidden,
      homeVisible,
      itemId: before.itemId,
    };
  }, mwCreated.idA);
  const w2 = await newWindowAfter(beforeCardWin);
  trackWindow(w2, 'w2');
  await waitWinReady(w2);
  await sleep(200);
  const w2State = await evOn(w2, () => {
    const s = window.__annotator.getState();
    return {
      itemId: s.itemId,
      fileName: s.fileName,
      pageCount: s.pageCount,
      itemRev: s.itemRev,
      homeVisible: window.__annotator.getToolbarState().homeVisible,
      title: document.title,
    };
  });
  const w1AfterCard = await ev(() => {
    const s = window.__annotator.getState();
    return { itemId: s.itemId, homeVisible: window.__annotator.getToolbarState().homeVisible, title: document.title };
  });
  record(
    'library card menu has Open in new window; it opens a second window on that PDF and leaves the first window at home',
    cardMenu.menuShown === true &&
      cardMenu.menuClosedAfter === true &&
      cardMenu.labels.includes('Open in new window') &&
      cardMenu.homeVisible === true &&
      cardMenu.itemId === null &&
      w2State.itemId === mwCreated.idA &&
      w2State.fileName === 'Multi A.pdf' &&
      w2State.pageCount === 3 &&
      w2State.homeVisible === false &&
      w1AfterCard.homeVisible === true &&
      w1AfterCard.itemId === null &&
      w1AfterCard.title === 'Axiom',
    JSON.stringify({ menu: cardMenu, w2: w2State, w1: w1AfterCard })
  );

  // (2) Different documents in each window; tool and zoom changes stay local.
  await ev((id) => window.__annotator.openLibraryItem(id), mwCreated.idB);
  await waitMs(async () => {
    const s = await ev(() => window.__annotator.getState());
    return s.itemId === mwCreated.idB && !s.loading && s.pageCount === 3;
  }, 15000, 'B open in first window');
  await ev(() => {
    window.__annotator.setTool('fineliner');
    window.__annotator.setZoom(1.4);
  });
  await evOn(w2, () => {
    window.__annotator.setTool('highlighter');
    window.__annotator.setZoom(1.15);
  });
  await sleep(300);
  const isoW1 = await ev(() => window.__annotator.getState());
  const isoW2 = await evOn(w2, () => window.__annotator.getState());
  record(
    'two windows keep independent documents, tools and zoom',
    isoW1.itemId === mwCreated.idB &&
      isoW1.fileName === 'Multi B.pdf' &&
      isoW2.itemId === mwCreated.idA &&
      isoW2.fileName === 'Multi A.pdf' &&
      isoW1.tool === 'fineliner' &&
      isoW2.tool === 'highlighter' &&
      Math.abs(isoW1.zoom - 1.4) < 0.02 &&
      Math.abs(isoW2.zoom - 1.15) < 0.02,
    JSON.stringify({
      w1: { itemId: isoW1.itemId, file: isoW1.fileName, tool: isoW1.tool, zoom: isoW1.zoom },
      w2: { itemId: isoW2.itemId, file: isoW2.fileName, tool: isoW2.tool, zoom: isoW2.zoom },
    })
  );

  // (3) Same library PDF in two windows: ink on different pages merges into
  // the shared sidecar and both pages reload later.
  const w1BeforeNew = await ev(() => {
    const s = window.__annotator.getState();
    return { itemId: s.itemId, fileName: s.fileName, tool: s.tool, zoom: s.zoom, undo: s.undo };
  });
  const beforeW4 = liveWindowIds();
  const apiNewRes = await ev((id) => window.__annotator.openLibraryItemInNewWindow(id), mwCreated.idA);
  const w4 = await newWindowAfter(beforeW4);
  trackWindow(w4, 'w4');
  await waitWinReady(w4);
  await sleep(180);
  const w1AfterNew = await ev(() => {
    const s = window.__annotator.getState();
    return { itemId: s.itemId, fileName: s.fileName, tool: s.tool, zoom: s.zoom, undo: s.undo };
  });

  const pagePoints = [
    { x: 0.28, y: 0.3 },
    { x: 0.36, y: 0.36 },
    { x: 0.44, y: 0.4 },
    { x: 0.5, y: 0.43 },
  ];
  const drawIn = async (target, pageNum, pointerId, flush = true) => {
    await evOn(target, () => window.__annotator.setTool('pen'));
    await evOn(target, (n) => window.__annotator.scrollToPage(n), pageNum);
    await sleep(450);
    await evOn(target, (n) => window.__annotator.waitForRender(n, 15000), pageNum);
    await sleep(120);
    const opts = { pageNum, points: pagePoints, pointerId, pointerType: 'mouse' };
    const draw = await target.webContents.executeJavaScript(
      `(${pageDrawStroke.toString()})(${JSON.stringify(opts)})`,
      true
    );
    await sleep(60);
    const counts = await evOn(target, () => ({
      p1: window.__annotator.getStrokeCount(1),
      p2: window.__annotator.getStrokeCount(2),
      p3: window.__annotator.getStrokeCount(3),
    }));
    let flushed = null;
    if (flush) {
      flushed = await evOn(target, () => window.__annotator.flushAutosave());
      await sleep(80);
    }
    return { draw, counts, flushed };
  };

  const w2Draw = await drawIn(w2, 1, 701);
  const w4Draw = await drawIn(w4, 2, 702);
  await sleep(120);
  const inkAfterBoth = inkCountsOf(readInk(mwCreated.idA));
  record(
    'same PDF in two windows: opening another window leaves the first document untouched',
    apiNewRes === true &&
      w1BeforeNew.itemId === mwCreated.idB &&
      w1AfterNew.itemId === mwCreated.idB &&
      w1AfterNew.fileName === 'Multi B.pdf' &&
      w1AfterNew.tool === 'fineliner' &&
      Math.abs(w1AfterNew.zoom - w1BeforeNew.zoom) < 0.001 &&
      w1AfterNew.undo === w1BeforeNew.undo,
    JSON.stringify({ before: w1BeforeNew, after: w1AfterNew })
  );
  record(
    'same PDF in two windows: page 1 ink from one window and page 2 ink from the other both persist in the shared sidecar',
    w2Draw.draw.strokes === 1 &&
      w4Draw.draw.strokes === 1 &&
      w2Draw.counts.p1 === 1 &&
      w2Draw.counts.p2 === 0 &&
      w4Draw.counts.p1 === 0 &&
      w4Draw.counts.p2 === 1 &&
      w2Draw.flushed === true &&
      w4Draw.flushed === true &&
      inkAfterBoth['1'] === 1 &&
      inkAfterBoth['2'] === 1 &&
      !inkAfterBoth['3'],
    JSON.stringify({
      w2: w2Draw.counts,
      w4: w4Draw.counts,
      flushed: [w2Draw.flushed, w4Draw.flushed],
      ink: inkAfterBoth,
    })
  );
  await closeWin(w2);
  await closeWin(w4);
  await ev((id) => window.__annotator.openLibraryItem(id), mwCreated.idA);
  await waitMs(async () => {
    const s = await ev(() => window.__annotator.getState());
    return s.itemId === mwCreated.idA && s.itemRev === 1 && s.pageCount === 3 && !s.loading;
  }, 15000, 'A reopen in first window');
  const w1A = await ev(() => ({
    p1: window.__annotator.getStrokeCount(1),
    p2: window.__annotator.getStrokeCount(2),
    p3: window.__annotator.getStrokeCount(3),
    rev: window.__annotator.getState().itemRev,
  }));
  record(
    'reopening the shared PDF shows editable ink merged from both windows',
    w1A.p1 === 1 && w1A.p2 === 1 && w1A.p3 === 0 && w1A.rev === 1,
    JSON.stringify(w1A)
  );

  // (4) Page-structure revision: a second window rotates page 1; the first
  // window's stale autosave is refused and its reload picks up the new layout.
  const beforeW5 = liveWindowIds();
  await ev((id) => window.__annotator.openLibraryItemInNewWindow(id), mwCreated.idA);
  const w5 = await newWindowAfter(beforeW5);
  trackWindow(w5, 'w5');
  await waitWinReady(w5);
  await sleep(150);
  const w5BeforeRot = await evOn(w5, () => {
    const s = window.__annotator.getState();
    return { itemId: s.itemId, itemRev: s.itemRev, pageCount: s.pageCount };
  });
  const w5Rot = await evOn(w5, async () => {
    const ok = await window.__annotator.pageAction('rotate-cw');
    const s = window.__annotator.getState();
    return { ok, itemRev: s.itemRev, pageCount: s.pageCount };
  });
  await sleep(200);
  const libRevAfterRot = (() => {
    try {
      const index = JSON.parse(fs.readFileSync(path.join(ROOT, '.smoke', 'data', 'library.json'), 'utf8'));
      return (index.items.find((it) => it.id === mwCreated.idA) || {}).rev;
    } catch (_) {
      return null;
    }
  })();
  const w5Counts = await evOn(w5, () => ({
    p1: window.__annotator.getStrokeCount(1),
    p2: window.__annotator.getStrokeCount(2),
  }));

  const staleDraw = await drawIn(win, 3, 801, false);
  const staleFlush = await ev(() => window.__annotator.flushAutosave());
  await waitMs(() => ev(() => window.__annotator.isConfirmOpen()), 6000, 'stale autosave conflict dialog');
  await sleep(100);
  const conflictInfo = await ev(() => {
    const s = window.__annotator.getState();
    return {
      conflict: s.itemConflict,
      rev: s.itemRev,
      title: document.querySelector('#confirm-title').textContent,
      detail: document.querySelector('#confirm-message').textContent,
      pageCount: s.pageCount,
    };
  });
  const inkAtConflict = inkCountsOf(readInk(mwCreated.idA));
  const libRevAtConflict = (() => {
    try {
      const index = JSON.parse(fs.readFileSync(path.join(ROOT, '.smoke', 'data', 'library.json'), 'utf8'));
      return (index.items.find((it) => it.id === mwCreated.idA) || {}).rev;
    } catch (_) {
      return null;
    }
  })();
  record(
    'stale window after a page-layout change in another window: autosave is refused, dialog explains, the newer copy keeps rev 2 and has no stale page-3 ink',
    w5BeforeRot.itemRev === 1 &&
      w5Rot.ok === true &&
      w5Rot.itemRev === 2 &&
      libRevAfterRot === 2 &&
      w5Counts.p1 === 1 &&
      w5Counts.p2 === 1 &&
      staleDraw.counts.p3 === 1 &&
      staleFlush === false &&
      conflictInfo.conflict === true &&
      conflictInfo.rev === 1 &&
      /changed in another window/i.test(conflictInfo.title) &&
      /export first/i.test(conflictInfo.detail) &&
      libRevAtConflict === 2 &&
      inkAtConflict['1'] === 1 &&
      inkAtConflict['2'] === 1 &&
      !inkAtConflict['3'],
    JSON.stringify({
      w5BeforeRot,
      w5Rot,
      libRevAfterRot,
      w5Counts,
      staleDraw: staleDraw.counts,
      staleFlush,
      conflictInfo,
      inkAtConflict,
      libRevAtConflict,
    })
  );
  await ev(() => window.__annotator.answerConfirm(true));
  await waitMs(async () => {
    const s = await ev(() => window.__annotator.getState());
    return s.itemId === mwCreated.idA && s.itemRev === 2 && s.itemConflict === false && s.pageCount === 3 && !s.loading;
  }, 20000, 'stale window reload');
  await sleep(200);
  const w1Reloaded = await ev(() => ({
    state: window.__annotator.getState(),
    p1: window.__annotator.getStrokeCount(1),
    p2: window.__annotator.getStrokeCount(2),
    p3: window.__annotator.getStrokeCount(3),
    confirmOpen: window.__annotator.isConfirmOpen(),
  }));
  record(
    'reloading from the conflict dialog adopts rev 2, keeps both saved pages and discards the stale unsaved page-3 stroke',
    w1Reloaded.state.itemId === mwCreated.idA &&
      w1Reloaded.state.itemRev === 2 &&
      w1Reloaded.state.itemConflict === false &&
      w1Reloaded.state.dirty === false &&
      w1Reloaded.p1 === 1 &&
      w1Reloaded.p2 === 1 &&
      w1Reloaded.p3 === 0 &&
      w1Reloaded.confirmOpen === false,
    JSON.stringify({ state: { itemRev: w1Reloaded.state.itemRev, dirty: w1Reloaded.state.dirty, conflict: w1Reloaded.state.itemConflict }, counts: [w1Reloaded.p1, w1Reloaded.p2, w1Reloaded.p3] })
  );
  await closeWin(w5);

  // (5) Closing one window flushes its autosave first and leaves the other
  // window (and its document) alive.
  const wClose = global.__axiomTest.createWindow({
    show: false,
    smoke: true,
    guardClose: true,
    launch: { kind: 'library', id: mwCreated.idB },
  });
  trackWindow(wClose, 'wClose');
  await waitWinReady(wClose);
  await sleep(150);
  const closeDraw = await drawIn(wClose, 1, 901, false);
  const dirtyBeforeClose = await evOn(wClose, () => window.__annotator.getState().dirty);
  wClose.close();
  const destroyedImmediately = wClose.isDestroyed();
  await waitMs(() => wClose.isDestroyed(), 10000, 'guarded close after autosave flush');
  const inkBAfterClose = inkCountsOf(readInk(mwCreated.idB));
  const w1AfterClose = await ev(() => ({
    itemId: window.__annotator.getState().itemId,
    pageCount: window.__annotator.getState().pageCount,
  }));
  record(
    'closing one window waits for its autosave flush, then closes it without closing or changing the other window',
    closeDraw.counts.p1 === 1 &&
      dirtyBeforeClose === true &&
      destroyedImmediately === false &&
      inkBAfterClose['1'] === 1 &&
      w1AfterClose.itemId === mwCreated.idA &&
      w1AfterClose.pageCount === 3,
    JSON.stringify({ draw: closeDraw.counts, dirtyBeforeClose, destroyedImmediately, inkB: inkBAfterClose, w1: w1AfterClose })
  );

  // (6) Empty New Window + shared preferences/library sync.
  const w6 = global.__axiomTest.createWindow({ show: false, smoke: true });
  trackWindow(w6, 'w6');
  await waitWinReady(w6);
  await sleep(150);
  const w6Home = await evOn(w6, async () => {
    const s = window.__annotator.getState();
    const list = await window.__annotator.getLibrary();
    return {
      homeVisible: window.__annotator.getToolbarState().homeVisible,
      itemId: s.itemId,
      title: document.title,
      libraryCount: s.libraryCount,
      listLen: list.length,
    };
  });
  record(
    'New Window starts on the home library, shares the library list, and is not tied to any document',
    w6Home.homeVisible === true &&
      w6Home.itemId === null &&
      w6Home.title === 'Axiom' &&
      w6Home.libraryCount === w6Home.listLen &&
      w6Home.listLen === mwCreated.countBefore + 2,
    JSON.stringify(w6Home)
  );

  const themeBefore = await ev(() => document.body.classList.contains('theme-dark'));
  await ev(() => window.__annotator.runMenuCommand('toggle-appearance'));
  await sleep(280);
  const themeAfterA = {
    w1: await ev(() => document.body.classList.contains('theme-dark')),
    w6: await evOn(w6, () => document.body.classList.contains('theme-dark')),
  };
  await evOn(w6, () => window.__annotator.runMenuCommand('toggle-appearance'));
  await sleep(280);
  const themeAfterB = {
    w1: await ev(() => document.body.classList.contains('theme-dark')),
    w6: await evOn(w6, () => document.body.classList.contains('theme-dark')),
  };
  record(
    'theme toggles propagate live to the other window (and back) without a reload',
    themeAfterA.w1 === !themeBefore &&
      themeAfterA.w6 === !themeBefore &&
      themeAfterB.w1 === themeBefore &&
      themeAfterB.w6 === themeBefore,
    JSON.stringify({ themeBefore, themeAfterA, themeAfterB })
  );

  const folderRes = await ev(() =>
    window.api.libraryFolderCreate({ name: 'Multi Window Sync', color: '#003e74', parentId: null })
  );
  await sleep(500);
  const folderSeenInW6 = await evOn(w6, () =>
    Array.from(document.querySelectorAll('#folder-row .folder-card')).some((el) =>
      el.textContent.includes('Multi Window Sync')
    )
  );
  let folderDeleted = null;
  let folderGoneInW6 = false;
  if (folderRes && folderRes.folder) {
    await ev((id) => window.api.libraryFolderDelete(id), folderRes.folder.id);
    await sleep(500);
    folderGoneInW6 = await evOn(
      w6,
      () =>
        !Array.from(document.querySelectorAll('#folder-row .folder-card')).some((el) =>
          el.textContent.includes('Multi Window Sync')
        )
    );
    folderDeleted = true;
  }
  record(
    'library changes in one window refresh another window at home (folder appears, then disappears after deletion)',
    !!folderRes &&
      !!folderRes.folder &&
      folderDeleted === true &&
      folderSeenInW6 === true &&
      folderGoneInW6 === true,
    JSON.stringify({ folderRes: folderRes && folderRes.folder ? folderRes.folder.id : folderRes, folderSeenInW6, folderGoneInW6 })
  );

  // (6b) Redesigned chrome: lean titlebar, labelled toolbar pills, home
  // creator cards, and popovers anchored directly under their own triggers.
  const chromeUi = await ev(async () => {
    const settle = () => {
      if (document.getAnimations) document.getAnimations().forEach((a) => { try { a.finish(); } catch (_) {} });
    };
    const t = (sel) => document.querySelector(sel);
    const titleIds = Array.from(t('.titlebar-actions').children).map((el) => el.id);
    const removedTitlebar = ['btn-design', 'btn-theme', 'btn-open'].filter((id) => t('#' + id));
    const removedToolbar = ['btn-fit', 'btn-fit-page', 'size-slider', 'btn-tool-settings', 'btn-find', 'btn-fullscreen', 'btn-clear'].filter((id) => t('#' + id));
    const presentPills = ['btn-size', 'btn-pages', 'btn-zoom-menu', 'btn-present'].every((id) => {
      const el = t('#' + id);
      const r = el && el.getBoundingClientRect();
      return !!el && r.width > 0 && r.height > 0;
    });

    const zoomTrigger = t('#btn-zoom-menu');
    const ztr = zoomTrigger.getBoundingClientRect();
    zoomTrigger.click();
    settle();
    const zoomMenu = t('#zoom-menu');
    const zmr = zoomMenu.getBoundingClientRect();
    const zoomItems = Array.from(zoomMenu.querySelectorAll('[data-zoom] span')).map((el) => el.textContent.trim());
    const zoomAnchor = {
      open: zoomMenu.hidden === false,
      gap: +(zmr.top - ztr.bottom).toFixed(2),
      leftDelta: +(zmr.left - ztr.left).toFixed(2),
      within: zmr.left >= 0 && zmr.top >= 0 && zmr.right <= window.innerWidth + 1 && zmr.bottom <= window.innerHeight + 1,
    };
    zoomTrigger.click();
    const zoomClosed = zoomMenu.hidden;

    const pagesTrigger = t('#btn-pages');
    const ptr = pagesTrigger.getBoundingClientRect();
    pagesTrigger.click();
    settle();
    const pagesMenu = t('#pages-menu');
    const pmr = pagesMenu.getBoundingClientRect();
    const pagesActions = Array.from(pagesMenu.querySelectorAll('[data-page-action]')).map((el) => el.dataset.pageAction);
    const pagesAnchor = {
      open: pagesMenu.hidden === false,
      gap: +(pmr.top - ptr.bottom).toFixed(2),
      leftDelta: +(pmr.left - ptr.left).toFixed(2),
      within: pmr.left >= 0 && pmr.top >= 0 && pmr.right <= window.innerWidth + 1 && pmr.bottom <= window.innerHeight + 1,
    };
    pagesTrigger.click();

    const sizeTrigger = t('#btn-size');
    const str = sizeTrigger.getBoundingClientRect();
    sizeTrigger.click();
    settle();
    const settingsPanel = t('#settings-panel');
    const spr = settingsPanel.getBoundingClientRect();
    const settingsAnchor = {
      open: settingsPanel.hidden === false,
      gap: +(spr.top - str.bottom).toFixed(2),
      leftDelta: +(spr.left - str.left).toFixed(2),
      within: spr.left >= 0 && spr.top >= 0 && spr.right <= window.innerWidth + 1 && spr.bottom <= window.innerHeight + 1,
    };
    sizeTrigger.click();

    const focusLabel = t('#btn-present').textContent.trim();
    const pagesLabel = t('#btn-pages').textContent.trim();
    return {
      titleIds,
      removedTitlebar,
      removedToolbar,
      presentPills,
      zoomItems,
      zoomAnchor,
      zoomClosed,
      pagesActions,
      pagesAnchor,
      settingsAnchor,
      focusLabel,
      pagesLabel,
    };
  });
  record(
    'titlebar stripped to Export; toolbar has size / Pages / zoom / Focus pills; Find, Fullscreen, clear ink and fit controls live only in menus',
    chromeUi.titleIds.join(',') === 'btn-export' &&
      chromeUi.removedTitlebar.length === 0 &&
      chromeUi.removedToolbar.length === 0 &&
      chromeUi.presentPills === true &&
      chromeUi.focusLabel === 'Focus' &&
      chromeUi.pagesLabel === 'Pages' &&
      chromeUi.zoomItems.join(',') === 'Fit Width,Fit Page,50%,75%,100%,125%,150%,200%' &&
      chromeUi.pagesActions.includes('clear-ink'),
    JSON.stringify({ titleIds: chromeUi.titleIds, removedTitlebar: chromeUi.removedTitlebar, removedToolbar: chromeUi.removedToolbar, pills: chromeUi.presentPills, zoomItems: chromeUi.zoomItems, pagesActions: chromeUi.pagesActions })
  );
  record(
    'zoom menu, Pages menu and size popover each open directly beneath their own trigger, clamped inside the window',
    chromeUi.zoomAnchor.open &&
      Math.abs(chromeUi.zoomAnchor.gap - 6) <= 1.5 &&
      Math.abs(chromeUi.zoomAnchor.leftDelta) <= 1.5 &&
      chromeUi.zoomAnchor.within &&
      chromeUi.zoomClosed &&
      chromeUi.pagesAnchor.open &&
      Math.abs(chromeUi.pagesAnchor.gap - 6) <= 1.5 &&
      Math.abs(chromeUi.pagesAnchor.leftDelta) <= 1.5 &&
      chromeUi.pagesAnchor.within &&
      chromeUi.settingsAnchor.open &&
      Math.abs(chromeUi.settingsAnchor.gap - 7) <= 1.5 &&
      Math.abs(chromeUi.settingsAnchor.leftDelta) <= 1.5 &&
      chromeUi.settingsAnchor.within,
    JSON.stringify({ zoom: chromeUi.zoomAnchor, pages: chromeUi.pagesAnchor, settings: chromeUi.settingsAnchor })
  );

  const creatorCards = await evOn(w6, () => {
    const cards = Array.from(document.querySelectorAll('#creator-row .creator-card'));
    return {
      ids: cards.map((c) => c.id),
      labels: cards.map((c) => c.querySelector('strong').textContent.trim()),
      insideHome: !!document.querySelector('#home #creator-row'),
      actionsGone: !document.querySelector('.home-actions'),
      topRightOpenGone: !document.querySelector('.titlebar-actions #btn-open'),
    };
  });
  record(
    'home replaces the top-right action buttons with creator cards for Open PDF, New notebook and New folder',
    creatorCards.ids.join(',') === 'btn-open-home,btn-new-notebook,btn-new-folder' &&
      creatorCards.labels.join(',') === 'Open PDF,New notebook,New folder' &&
      creatorCards.insideHome &&
      creatorCards.actionsGone &&
      creatorCards.topRightOpenGone,
    JSON.stringify(creatorCards)
  );

  // The centred Design sheet is opened from Axiom → Settings… (⌘,).
  const designPanelUi = await ev(async () => {
    const prePanel = document.querySelector('#design-panel');
    const closedBefore = prePanel.hidden;
    window.__annotator.runMenuCommand('design-menu');
    if (document.getAnimations) document.getAnimations().forEach((a) => { try { a.finish(); } catch (_) {} });
    const panel = document.querySelector('#design-panel');
    const r = panel.getBoundingClientRect();
    const counts = {
      designs: panel.querySelectorAll('#design-options .design-option').length,
      appearances: panel.querySelectorAll('#appearance-options .appearance-option').length,
      themes: panel.querySelectorAll('#theme-options .theme-option').length,
      backdrops: panel.querySelectorAll('#backdrop-options .backdrop-option').length,
    };
    return {
      closedBefore,
      open: window.__annotator.isDesignPanelOpen(),
      hidden: panel.hidden,
      position: getComputedStyle(panel).position,
      centered: Math.abs((r.left + r.right) / 2 - window.innerWidth / 2) <= 2,
      belowTitlebar: r.top >= 60 && r.top < 130,
      counts,
      labels: Array.from(panel.querySelectorAll('#design-options .design-option strong')).map((e) => e.textContent),
      before: window.__annotator.getDesignPrefs(),
      homeVisible: window.__annotator.getToolbarState().homeVisible,
    };
  });
  record(
    'Settings… / ⌘, opens a centred Design sheet with 4 designs, 2 appearances, 6 themes and 6 backdrop presets (Reading Room default)',
    designPanelUi.closedBefore === true &&
      designPanelUi.open === true &&
      designPanelUi.hidden === false &&
      designPanelUi.position === 'fixed' &&
      designPanelUi.centered &&
      designPanelUi.belowTitlebar &&
      designPanelUi.counts.designs === 4 &&
      designPanelUi.counts.appearances === 2 &&
      designPanelUi.counts.themes === 6 &&
      designPanelUi.counts.backdrops === 6 &&
      designPanelUi.labels.join(',') === 'Reading Room,Blueprint,Blackboard,Manuscript' &&
      designPanelUi.before.design === 'reading-room' &&
      designPanelUi.before.mode === 'light' &&
      designPanelUi.before.theme === 'navy' &&
      designPanelUi.before.backdrop === 'default',
    JSON.stringify(designPanelUi)
  );

  // Blackboard: ivory exercise book in light, slate chalkboard in dark.
  const blackboardLight = await ev(() => {
    const panel = document.querySelector('#design-panel');
    panel.querySelector('#design-options [data-design="blackboard"]').click();
    const cs = getComputedStyle(document.body);
    const ws = getComputedStyle(document.querySelector('#workspace'));
    return {
      design: document.body.dataset.design,
      paper: cs.getPropertyValue('--paper').trim(),
      accent: cs.getPropertyValue('--accent').trim(),
      radius: cs.getPropertyValue('--radius-m').trim(),
      workspaceGrid: ws.backgroundImage,
      checked: panel.querySelector('[data-design="blackboard"]').getAttribute('aria-checked'),
      readingChecked: panel.querySelector('[data-design="reading-room"]').getAttribute('aria-checked'),
      stored: localStorage.getItem('pdfAnnotator.design'),
      label: document.querySelector('#design-current-label').textContent,
      prefs: window.__annotator.getDesignPrefs(),
      backdropIds: Array.from(panel.querySelectorAll('#backdrop-options .backdrop-option')).map((b) => b.dataset.backdrop),
      themeHidden: document.querySelector('#theme-section').hidden,
    };
  });
  await sleep(300);
  const blackboardOther = await evOn(w6, () => {
    const cs = getComputedStyle(document.body);
    return {
      design: document.body.dataset.design,
      paper: cs.getPropertyValue('--paper').trim(),
      stored: localStorage.getItem('pdfAnnotator.design'),
    };
  });
  record(
    'Blackboard (light) is an ivory exercise book with graph grid and red margin accent; persists and syncs live to the other window',
    blackboardLight.design === 'blackboard' &&
      blackboardLight.paper === '#f5f2e7' &&
      blackboardLight.accent === '#a63a2e' &&
      blackboardLight.radius === '6px' &&
      /gradient/.test(blackboardLight.workspaceGrid) &&
      blackboardLight.checked === 'true' &&
      blackboardLight.readingChecked === 'false' &&
      blackboardLight.stored === 'blackboard' &&
      blackboardLight.label === 'Blackboard' &&
      blackboardLight.prefs.design === 'blackboard' &&
      blackboardLight.backdropIds.join(',') === 'default,board,slate,cream,pewter,night' &&
      blackboardLight.themeHidden === true &&
      blackboardOther.design === 'blackboard' &&
      blackboardOther.paper === '#f5f2e7' &&
      blackboardOther.stored === 'blackboard',
    JSON.stringify({ blackboardLight, blackboardOther })
  );

  const blackboardDark = await ev(() => {
    const panel = document.querySelector('#design-panel');
    panel.querySelector('#appearance-options [data-mode="dark"]').click();
    const cs = getComputedStyle(document.body);
    const ws = getComputedStyle(document.querySelector('#workspace'));
    return {
      dark: document.body.classList.contains('theme-dark'),
      paper: cs.getPropertyValue('--paper').trim(),
      accent: cs.getPropertyValue('--accent').trim(),
      workspaceGrid: ws.backgroundImage,
      stored: localStorage.getItem('pdfAnnotator.theme'),
      checked: panel.querySelector('[data-mode="dark"]').getAttribute('aria-checked'),
      lightChecked: panel.querySelector('[data-mode="light"]').getAttribute('aria-checked'),
      brandColor: getComputedStyle(document.querySelector('#chrome .brand-mark')).color,
      prefs: window.__annotator.getDesignPrefs(),
    };
  });
  await sleep(300);
  const blackboardDarkOther = await evOn(w6, () => ({
    dark: document.body.classList.contains('theme-dark'),
    paper: getComputedStyle(document.body).getPropertyValue('--paper').trim(),
    brandColor: getComputedStyle(document.querySelector('#chrome .brand-mark')).color,
  }));
  record(
    'Blackboard (dark) is a slate chalkboard with chalk-yellow accent, the logo A stays white, and the dark mode syncs to the other window',
    blackboardDark.dark === true &&
      blackboardDark.paper === '#22271f' &&
      blackboardDark.accent === '#f2d06b' &&
      /gradient/.test(blackboardDark.workspaceGrid) &&
      blackboardDark.stored === 'dark' &&
      blackboardDark.checked === 'true' &&
      blackboardDark.lightChecked === 'false' &&
      blackboardDark.brandColor === 'rgb(255, 255, 255)' &&
      blackboardDark.prefs.mode === 'dark' &&
      blackboardDarkOther.dark === true &&
      blackboardDarkOther.paper === '#22271f' &&
      blackboardDarkOther.brandColor === 'rgb(255, 255, 255)',
    JSON.stringify({ blackboardDark, blackboardDarkOther })
  );

  // Manuscript: printed maths paper with hairline rules and red accents.
  const manuscriptDark = await ev(() => {
    const panel = document.querySelector('#design-panel');
    panel.querySelector('#design-options [data-design="manuscript"]').click();
    const cs = getComputedStyle(document.body);
    return {
      design: document.body.dataset.design,
      paper: cs.getPropertyValue('--paper').trim(),
      accent: cs.getPropertyValue('--accent').trim(),
      radius: cs.getPropertyValue('--radius-m').trim(),
      brandColor: getComputedStyle(document.querySelector('#chrome .brand-mark')).color,
      label: document.querySelector('#design-current-label').textContent,
      prefs: window.__annotator.getDesignPrefs(),
      backdropIds: Array.from(panel.querySelectorAll('#backdrop-options .backdrop-option')).map((b) => b.dataset.backdrop),
      themeHidden: document.querySelector('#theme-section').hidden,
    };
  });
  const manuscriptLight = await ev(() => {
    const panel = document.querySelector('#design-panel');
    panel.querySelector('#appearance-options [data-mode="light"]').click();
    const cs = getComputedStyle(document.body);
    return {
      dark: document.body.classList.contains('theme-dark'),
      paper: cs.getPropertyValue('--paper').trim(),
      accent: cs.getPropertyValue('--accent').trim(),
      storedMode: localStorage.getItem('pdfAnnotator.theme'),
      storedDesign: localStorage.getItem('pdfAnnotator.design'),
    };
  });
  await sleep(300);
  const manuscriptOther = await evOn(w6, () => ({
    design: document.body.dataset.design,
    dark: document.body.classList.contains('theme-dark'),
    paper: getComputedStyle(document.body).getPropertyValue('--paper').trim(),
  }));
  record(
    'Manuscript is printed maths paper in dark (charcoal) and light (cream) with STIX serif tokens and red accents, syncing to the other window',
    manuscriptDark.design === 'manuscript' &&
      manuscriptDark.paper === '#191a1e' &&
      manuscriptDark.accent === '#d46a6a' &&
      manuscriptDark.radius === '2px' &&
      manuscriptDark.brandColor === 'rgb(255, 255, 255)' &&
      manuscriptDark.label === 'Manuscript' &&
      manuscriptDark.prefs.design === 'manuscript' &&
      manuscriptDark.prefs.mode === 'dark' &&
      manuscriptDark.backdropIds.join(',') === 'default,cream,bone,dove,charcoal,ink' &&
      manuscriptDark.themeHidden === true &&
      manuscriptLight.dark === false &&
      manuscriptLight.paper === '#fbfaf6' &&
      manuscriptLight.accent === '#8a1515' &&
      manuscriptLight.storedMode === 'light' &&
      manuscriptLight.storedDesign === 'manuscript' &&
      manuscriptOther.design === 'manuscript' &&
      manuscriptOther.dark === false &&
      manuscriptOther.paper === '#fbfaf6',
    JSON.stringify({ manuscriptDark, manuscriptLight, manuscriptOther })
  );

  // Blueprint backdrop presets: six curated shades, grid tint adapting to the
  // shade's luminance, persisted, and propagated to the other window.
  const bdPresetList = await ev(() => {
    const panel = document.querySelector('#design-panel');
    panel.querySelector('#design-options [data-design="blueprint"]').click();
    const opts = Array.from(panel.querySelectorAll('#backdrop-options .backdrop-option'));
    return {
      ids: opts.map((b) => b.dataset.backdrop),
      titles: opts.map((b) => b.title),
      checked: opts.filter((b) => b.getAttribute('aria-checked') === 'true').map((b) => b.dataset.backdrop),
      themeVisible: !document.querySelector('#theme-section').hidden,
    };
  });
  const bdMist = await ev(() => {
    const panel = document.querySelector('#design-panel');
    panel.querySelector('#backdrop-options [data-backdrop="mist"]').click();
    return {
      inline: document.body.style.getPropertyValue('--workspace').trim(),
      gridline: document.body.style.getPropertyValue('--grid-line').trim(),
      computed: getComputedStyle(document.querySelector('#workspace')).backgroundColor,
      stored: localStorage.getItem('pdfAnnotator.backdrop'),
      prefs: window.__annotator.getDesignPrefs(),
      checked: panel.querySelector('[data-backdrop="mist"]').getAttribute('aria-checked'),
      active: panel.querySelector('[data-backdrop="mist"]').classList.contains('is-active'),
    };
  });
  await sleep(280);
  const bdMistOther = await evOn(w6, () => ({
    inline: document.body.style.getPropertyValue('--workspace').trim(),
    computed: getComputedStyle(document.querySelector('#workspace')).backgroundColor,
    checked: document.querySelector('#backdrop-options [data-backdrop="mist"]').getAttribute('aria-checked'),
  }));
  record(
    'Blueprint offers six stacked canvas presets; choosing Mist tints the workspace and grid, persists, and syncs to the other window',
    bdPresetList.ids.join(',') === 'default,paper,mist,dove,slate,midnight' &&
      bdPresetList.titles.join(',') === 'Default,Paper,Mist,Dove,Slate,Midnight' &&
      bdPresetList.checked.join(',') === 'default' &&
      bdPresetList.themeVisible === true &&
      bdMist.inline === '#dbe7f1' &&
      bdMist.gridline === 'rgba(16, 41, 63, 0.09)' &&
      bdMist.computed === 'rgb(219, 231, 241)' &&
      JSON.parse(bdMist.stored).blueprint === 'mist' &&
      bdMist.prefs.backdrop === 'mist' &&
      bdMist.checked === 'true' &&
      bdMist.active === true &&
      bdMistOther.inline === '#dbe7f1' &&
      bdMistOther.computed === 'rgb(219, 231, 241)' &&
      bdMistOther.checked === 'true',
    JSON.stringify({ bdPresetList, bdMist, bdMistOther })
  );

  const bdMidnight = await ev(() => {
    const panel = document.querySelector('#design-panel');
    panel.querySelector('#backdrop-options [data-backdrop="midnight"]').click();
    const defaultOpt = panel.querySelector('#backdrop-options [data-backdrop="default"]');
    return {
      inline: document.body.style.getPropertyValue('--workspace').trim(),
      gridline: document.body.style.getPropertyValue('--grid-line').trim(),
      computed: getComputedStyle(document.querySelector('#workspace')).backgroundColor,
      defaultSwatch: getComputedStyle(defaultOpt).getPropertyValue('--bd').trim(),
      stored: JSON.parse(localStorage.getItem('pdfAnnotator.backdrop')),
    };
  });
  record(
    'a dark Blueprint backdrop (Midnight) switches the grid tint to a light line, and the Default swatch still shows the ice-blue design default',
    bdMidnight.inline === '#16212b' &&
      bdMidnight.gridline === 'rgba(220, 232, 240, 0.09)' &&
      bdMidnight.computed === 'rgb(22, 33, 43)' &&
      bdMidnight.defaultSwatch === '#e8f0f8' &&
      bdMidnight.stored.blueprint === 'midnight',
    JSON.stringify(bdMidnight)
  );

  const bdDefault = await ev(() => {
    const panel = document.querySelector('#design-panel');
    panel.querySelector('#backdrop-options [data-backdrop="default"]').click();
    const cs = getComputedStyle(document.querySelector('#workspace'));
    return {
      inline: document.body.style.getPropertyValue('--workspace').trim(),
      gridline: document.body.style.getPropertyValue('--grid-line').trim(),
      computed: cs.backgroundColor,
      stored: JSON.parse(localStorage.getItem('pdfAnnotator.backdrop') || '{}'),
      prefs: window.__annotator.getDesignPrefs(),
    };
  });
  record(
    'Default backdrop clears the override so Blueprint falls back to its own ice-blue workspace tokens',
    bdDefault.inline === '' &&
      bdDefault.gridline === '' &&
      bdDefault.computed === 'rgb(232, 240, 248)' &&
      !('blueprint' in bdDefault.stored) &&
      bdDefault.prefs.backdrop === 'default',
    JSON.stringify(bdDefault)
  );

  // Each design remembers its own backdrop independently.
  const bdPerDesign = await ev(() => {
    const panel = document.querySelector('#design-panel');
    panel.querySelector('#backdrop-options [data-backdrop="dove"]').click();
    const blueprintDove = getComputedStyle(document.querySelector('#workspace')).backgroundColor;
    panel.querySelector('#design-options [data-design="reading-room"]').click();
    const rrDefault = document.body.style.getPropertyValue('--workspace').trim();
    panel.querySelector('#backdrop-options [data-backdrop="parchment"]').click();
    const rrParchment = getComputedStyle(document.querySelector('#workspace')).backgroundColor;
    panel.querySelector('#design-options [data-design="blueprint"]').click();
    return {
      blueprintDove,
      rrDefault,
      rrParchment,
      blueprintRestored: getComputedStyle(document.querySelector('#workspace')).backgroundColor,
      blueprintActive: panel.querySelector('[data-backdrop="dove"]').getAttribute('aria-checked'),
      stored: JSON.parse(localStorage.getItem('pdfAnnotator.backdrop') || '{}'),
    };
  });
  record(
    'canvas backdrops are stored per design: Blueprint remembers Dove while Reading Room keeps its own Parchment choice',
    bdPerDesign.blueprintDove === 'rgb(194, 210, 224)' &&
      bdPerDesign.rrDefault === '' &&
      bdPerDesign.rrParchment === 'rgb(234, 228, 214)' &&
      bdPerDesign.blueprintRestored === 'rgb(194, 210, 224)' &&
      bdPerDesign.blueprintActive === 'true' &&
      bdPerDesign.stored.blueprint === 'dove' &&
      bdPerDesign.stored['reading-room'] === 'parchment',
    JSON.stringify(bdPerDesign)
  );

  // Native menus drive the same preferences across every window.
  const findAppMenu = (...labels) => {
    let items = (Menu.getApplicationMenu() || { items: [] }).items;
    let found = null;
    for (const label of labels) {
      found = items.find((i) => i.label === label);
      if (!found) return null;
      items = found.submenu ? found.submenu.items : [];
    }
    return found;
  };
  const menuLabels = (Menu.getApplicationMenu() || { items: [] }).items.map((i) => i.label || i.role);
  const designMenuLabels = ((findAppMenu('Design') || {}).submenu || { items: [] }).items.map((i) => i.label || i.type);
  const pagesMenuLabels = ((findAppMenu('Pages') || {}).submenu || { items: [] }).items.map((i) => i.label || i.type);
  const viewMenuLabels = ((findAppMenu('View') || {}).submenu || { items: [] }).items.map((i) => i.label || i.role || i.type);
  record(
    'menu bar gains a Pages menu, a Blueprint/Blackboard/Manuscript Design menu with Canvas Backdrop, and View additions (Actual Size, Fullscreen View); Find stays in Edit',
    menuLabels.includes('Pages') &&
      menuLabels.includes('Design') &&
      pagesMenuLabels.includes('Clear Ink on Current Page') &&
      pagesMenuLabels.includes('Insert Blank Page Before Current') &&
      pagesMenuLabels.includes('Rotate Page Clockwise') &&
      pagesMenuLabels.includes('Extract Page as PDF…') &&
      designMenuLabels.includes('Design Style') &&
      designMenuLabels.includes('Appearance') &&
      designMenuLabels.includes('Theme') &&
      designMenuLabels.includes('Canvas Backdrop') &&
      viewMenuLabels.includes('Actual Size') &&
      viewMenuLabels.includes('Fullscreen View (Hide UI)') &&
      !!findAppMenu('Edit', 'Find in PDF…') &&
      !!findAppMenu('Design', 'Canvas Backdrop', 'Dove') &&
      !findAppMenu('Design', 'Canvas Backdrop', 'Parchment'),
    JSON.stringify({ menuLabels, designMenuLabels, pagesMenuLabels: pagesMenuLabels.filter(Boolean), viewMenuLabels: viewMenuLabels.filter(Boolean) })
  );

  const manuscriptMenu = findAppMenu('Design', 'Design Style', 'Manuscript');
  if (manuscriptMenu) manuscriptMenu.click();
  await sleep(340);
  const manuscriptMenuState = {
    w1: await ev(() => ({
      design: document.body.dataset.design,
      stored: localStorage.getItem('pdfAnnotator.design'),
      mode: window.__annotator.getDesignPrefs().mode,
      theme: window.__annotator.getDesignPrefs().theme,
    })),
    w6: await evOn(w6, () => document.body.dataset.design),
    checkedManuscript: !!(findAppMenu('Design', 'Design Style', 'Manuscript') || {}).checked,
    checkedBlueprint: !!(findAppMenu('Design', 'Design Style', 'Blueprint') || {}).checked,
  };
  record(
    'native Design → Design Style → Manuscript applies to every window and updates the radio checks',
    manuscriptMenuState.w1.design === 'manuscript' &&
      manuscriptMenuState.w1.stored === 'manuscript' &&
      manuscriptMenuState.w1.mode === 'light' &&
      manuscriptMenuState.w1.theme === 'navy' &&
      manuscriptMenuState.w6 === 'manuscript' &&
      manuscriptMenuState.checkedManuscript === true &&
      manuscriptMenuState.checkedBlueprint === false,
    JSON.stringify(manuscriptMenuState)
  );

  const creamMenu = findAppMenu('Design', 'Canvas Backdrop', 'Cream');
  if (creamMenu) creamMenu.click();
  await sleep(340);
  const creamMenuState = {
    w1: await ev(() => ({
      inline: document.body.style.getPropertyValue('--workspace').trim(),
      computed: getComputedStyle(document.querySelector('#workspace')).backgroundColor,
      prefs: window.__annotator.getDesignPrefs(),
      checked: !!(document.querySelector('#backdrop-options [data-backdrop="cream"]') || {}).getAttribute && document.querySelector('#backdrop-options [data-backdrop="cream"]').getAttribute('aria-checked'),
    })),
    w6: await evOn(w6, () => ({
      inline: document.body.style.getPropertyValue('--workspace').trim(),
      computed: getComputedStyle(document.querySelector('#workspace')).backgroundColor,
    })),
    checkedCream: !!(findAppMenu('Design', 'Canvas Backdrop', 'Cream') || {}).checked,
  };
  record(
    'native Design → Canvas Backdrop → Cream applies the Manuscript backdrop to every window with the radio check in sync',
    creamMenuState.w1.inline === '#efece3' &&
      creamMenuState.w1.computed === 'rgb(239, 236, 227)' &&
      creamMenuState.w1.prefs.backdrop === 'cream' &&
      creamMenuState.w1.checked === 'true' &&
      creamMenuState.w6.inline === '#efece3' &&
      creamMenuState.w6.computed === 'rgb(239, 236, 227)' &&
      creamMenuState.checkedCream === true,
    JSON.stringify(creamMenuState)
  );

  const forestMenu = findAppMenu('Design', 'Theme', 'Forest');
  if (forestMenu) forestMenu.click();
  await sleep(240);
  const forestApplied = await ev(() => ({
    theme: document.body.dataset.theme,
    storedTheme: localStorage.getItem('pdfAnnotator.accentTheme'),
    prefs: window.__annotator.getDesignPrefs(),
    themeHidden: document.querySelector('#theme-section').hidden,
    label: document.querySelector('#theme-current-label').textContent,
  }));
  const blueprintAfterForest = findAppMenu('Design', 'Design Style', 'Blueprint');
  if (blueprintAfterForest) blueprintAfterForest.click();
  await sleep(320);
  const forestLight = {
    w1: await ev(() => {
      const cs = getComputedStyle(document.body);
      return {
        design: document.body.dataset.design,
        theme: document.body.dataset.theme,
        accent: cs.getPropertyValue('--accent').trim(),
        accentSoft: cs.getPropertyValue('--accent-soft').trim(),
        themeHidden: document.querySelector('#theme-section').hidden,
      };
    }),
    w6: await evOn(w6, () => ({
      theme: document.body.dataset.theme,
      design: document.body.dataset.design,
    })),
    checkedForest: !!(findAppMenu('Design', 'Theme', 'Forest') || {}).checked,
    checkedNavy: !!(findAppMenu('Design', 'Theme', 'Navy') || {}).checked,
  };
  record(
    'native menu Theme → Forest applies to all windows, updates checks, and restyles Reading Room / Blueprint (palette hidden on the maths designs with fixed accents)',
    forestApplied.theme === 'forest' &&
      forestApplied.storedTheme === 'forest' &&
      forestApplied.prefs.theme === 'forest' &&
      forestApplied.themeHidden === true &&
      forestApplied.label === 'Forest' &&
      forestLight.w1.design === 'blueprint' &&
      forestLight.w1.theme === 'forest' &&
      forestLight.w1.accent === '#1e6b4e' &&
      forestLight.w1.accentSoft === '#e6f2ec' &&
      forestLight.w1.themeHidden === false &&
      forestLight.w6.theme === 'forest' &&
      forestLight.w6.design === 'blueprint' &&
      forestLight.checkedForest === true &&
      forestLight.checkedNavy === false,
    JSON.stringify({ forestApplied, forestLight })
  );

  const darkToggleItem = findAppMenu('Design', 'Appearance', 'Switch to Dark');
  if (darkToggleItem) darkToggleItem.click();
  await sleep(340);
  const toggledDark = {
    w1: await ev(() => ({
      dark: document.body.classList.contains('theme-dark'),
      storedMode: localStorage.getItem('pdfAnnotator.theme'),
      brandColor: getComputedStyle(document.querySelector('#chrome .brand-mark')).color,
    })),
    w6: await evOn(w6, () => document.body.classList.contains('theme-dark')),
    labelNow: (findAppMenu('Design', 'Appearance', 'Switch to Light') || {}).label,
  };
  const lightToggleItem = findAppMenu('Design', 'Appearance', 'Switch to Light');
  if (lightToggleItem) lightToggleItem.click();
  await sleep(340);
  const toggledLight = {
    w1: await ev(() => document.body.classList.contains('theme-dark')),
    w6: await evOn(w6, () => document.body.classList.contains('theme-dark')),
    storedMode: await ev(() => localStorage.getItem('pdfAnnotator.theme')),
  };
  record(
    'Design → Appearance toggle (⇧⌘D) flips dark mode across windows, keeps the logo A white in the dark, and flips back',
    toggledDark.w1.dark === true &&
      toggledDark.w1.storedMode === 'dark' &&
      toggledDark.w1.brandColor === 'rgb(255, 255, 255)' &&
      toggledDark.w6 === true &&
      toggledDark.labelNow === 'Switch to Light' &&
      toggledLight.w1 === false &&
      toggledLight.w6 === false &&
      toggledLight.storedMode === 'light',
    JSON.stringify({ toggledDark, toggledLight })
  );

  // A change made in the other window (Blackboard) propagates back live.
  const blackboardFromW6 = await evOn(w6, () => {
    window.__annotator.openDesignPanel();
    document.querySelector('#design-options [data-design="blackboard"]').click();
    window.__annotator.closeDesignPanel();
    return {
      design: document.body.dataset.design,
      stored: localStorage.getItem('pdfAnnotator.design'),
      prefs: window.__annotator.getDesignPrefs(),
    };
  });
  await sleep(340);
  const blackboardInW1 = await ev(() => ({
    design: document.body.dataset.design,
    mode: window.__annotator.getDesignPrefs().mode,
    theme: window.__annotator.getDesignPrefs().theme,
    blackboardChecked: document.querySelector('#design-options [data-design="blackboard"]').getAttribute('aria-checked'),
    manuscriptChecked: document.querySelector('#design-options [data-design="manuscript"]').getAttribute('aria-checked'),
    workspaceGrid: getComputedStyle(document.querySelector('#workspace')).backgroundImage,
  }));
  record(
    'choosing Blackboard in the other window updates the first window live (graph grid, light, Forest kept)',
    blackboardFromW6.design === 'blackboard' &&
      blackboardFromW6.stored === 'blackboard' &&
      blackboardFromW6.prefs.design === 'blackboard' &&
      blackboardInW1.design === 'blackboard' &&
      blackboardInW1.mode === 'light' &&
      blackboardInW1.theme === 'forest' &&
      blackboardInW1.blackboardChecked === 'true' &&
      blackboardInW1.manuscriptChecked === 'false' &&
      /gradient/.test(blackboardInW1.workspaceGrid),
    JSON.stringify({ blackboardFromW6, blackboardInW1 })
  );

  // Set a full combination (Blackboard + Dark + Forest + a Blackboard
  // backdrop) and confirm a brand-new window restores all of it on boot.
  const setupBoot = await ev(() => {
    window.__annotator.openDesignPanel();
    const panel = document.querySelector('#design-panel');
    panel.querySelector('#backdrop-options [data-backdrop="night"]').click();
    panel.querySelector('#appearance-options [data-mode="dark"]').click();
    window.__annotator.closeDesignPanel();
    return window.__annotator.getDesignPrefs();
  });
  await sleep(300);
  const w7 = global.__axiomTest.createWindow({ show: false, smoke: true });
  trackWindow(w7, 'w7');
  await waitWinReady(w7);
  await sleep(260);
  const w7Boot = await evOn(w7, () => ({
    prefs: window.__annotator.getDesignPrefs(),
    design: document.body.dataset.design,
    theme: document.body.dataset.theme,
    dark: document.body.classList.contains('theme-dark'),
    inline: document.body.style.getPropertyValue('--workspace').trim(),
    workspace: getComputedStyle(document.querySelector('#workspace')).backgroundColor,
    brandColor: getComputedStyle(document.querySelector('#chrome .brand-mark')).color,
    stored: {
      design: localStorage.getItem('pdfAnnotator.design'),
      mode: localStorage.getItem('pdfAnnotator.theme'),
      theme: localStorage.getItem('pdfAnnotator.accentTheme'),
      backdrop: localStorage.getItem('pdfAnnotator.backdrop'),
    },
  }));
  await closeWin(w7);
  record(
    'a newly opened window restores the persisted Blackboard + Dark + Forest + Night backdrop combination on boot',
    setupBoot.design === 'blackboard' &&
      setupBoot.mode === 'dark' &&
      setupBoot.theme === 'forest' &&
      setupBoot.backdrop === 'night' &&
      w7Boot.prefs.design === 'blackboard' &&
      w7Boot.prefs.mode === 'dark' &&
      w7Boot.prefs.theme === 'forest' &&
      w7Boot.prefs.backdrop === 'night' &&
      w7Boot.design === 'blackboard' &&
      w7Boot.theme === 'forest' &&
      w7Boot.dark === true &&
      w7Boot.inline === '#141813' &&
      w7Boot.workspace === 'rgb(20, 24, 19)' &&
      w7Boot.brandColor === 'rgb(255, 255, 255)' &&
      w7Boot.stored.design === 'blackboard' &&
      w7Boot.stored.mode === 'dark' &&
      w7Boot.stored.theme === 'forest' &&
      JSON.parse(w7Boot.stored.backdrop).blackboard === 'night',
    JSON.stringify({ setupBoot, w7Boot })
  );

  // Panel commands: the native Settings… / ⌘, command toggles the panel, and
  // Escape closes it. Reset returns every window to Reading Room + Light + Navy
  // with default backdrops.
  const panelToggle = await ev(() => {
    const wasOpen = window.__annotator.isDesignPanelOpen();
    window.__annotator.runMenuCommand('design-menu');
    const afterFirst = window.__annotator.isDesignPanelOpen();
    window.__annotator.runMenuCommand('design-menu');
    const afterSecond = window.__annotator.isDesignPanelOpen();
    return { wasOpen, afterFirst, afterSecond };
  });
  record(
    'design-menu command (Settings… / ⌘,) toggles the Design sheet',
    panelToggle.wasOpen === false && panelToggle.afterFirst === true && panelToggle.afterSecond === false,
    JSON.stringify(panelToggle)
  );
  const reopenedPanel = await ev(() => {
    window.__annotator.openDesignPanel();
    return window.__annotator.isDesignPanelOpen();
  });
  record('Design panel can be reopened from the Design menu', reopenedPanel === true);

  const resetPick = await ev(() => {
    document.querySelector('#design-reset').click();
    const cs = getComputedStyle(document.body);
    const ws = getComputedStyle(document.querySelector('#workspace'));
    const panel = document.querySelector('#design-panel');
    return {
      prefs: window.__annotator.getDesignPrefs(),
      design: document.body.dataset.design,
      theme: document.body.dataset.theme,
      dark: document.body.classList.contains('theme-dark'),
      accent: cs.getPropertyValue('--accent').trim(),
      accentSoft: cs.getPropertyValue('--accent-soft').trim(),
      paper: cs.getPropertyValue('--paper').trim(),
      chrome: cs.getPropertyValue('--chrome').trim(),
      inline: document.body.style.getPropertyValue('--workspace').trim(),
      workspace: ws.backgroundColor,
      stored: {
        design: localStorage.getItem('pdfAnnotator.design'),
        mode: localStorage.getItem('pdfAnnotator.theme'),
        theme: localStorage.getItem('pdfAnnotator.accentTheme'),
        backdrop: localStorage.getItem('pdfAnnotator.backdrop'),
      },
      checked: {
        design: panel.querySelector('[data-design="reading-room"]').getAttribute('aria-checked'),
        theme: panel.querySelector('[data-theme="navy"]').getAttribute('aria-checked'),
        mode: panel.querySelector('[data-mode="light"]').getAttribute('aria-checked'),
        backdrop: panel.querySelector('[data-backdrop="default"]').getAttribute('aria-checked'),
      },
    };
  });
  await sleep(340);
  const resetOther = await evOn(w6, () => {
    const cs = getComputedStyle(document.body);
    return {
      design: document.body.dataset.design,
      theme: document.body.dataset.theme,
      dark: document.body.classList.contains('theme-dark'),
      accent: cs.getPropertyValue('--accent').trim(),
      paper: cs.getPropertyValue('--paper').trim(),
      inline: document.body.style.getPropertyValue('--workspace').trim(),
      storedBackdrop: localStorage.getItem('pdfAnnotator.backdrop'),
    };
  });
  const escapeClosed = await ev(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    return {
      open: window.__annotator.isDesignPanelOpen(),
      hidden: document.querySelector('#design-panel').hidden,
      designButtonGone: !document.querySelector('#btn-design'),
    };
  });
  record(
    'Reset to Reading Room restores the default tokens, clears stored design choices and backdrops, syncs the other window, and Escape closes the sheet',
    resetPick.prefs.design === 'reading-room' &&
      resetPick.prefs.mode === 'light' &&
      resetPick.prefs.theme === 'navy' &&
      resetPick.prefs.backdrop === 'default' &&
      resetPick.design === 'reading-room' &&
      resetPick.theme === 'navy' &&
      resetPick.dark === false &&
      resetPick.accent === '#003e74' &&
      resetPick.accentSoft === '#e8eef5' &&
      resetPick.paper === '#faf8f4' &&
      resetPick.chrome === '#faf8f4' &&
      resetPick.inline === '' &&
      resetPick.workspace === 'rgb(241, 238, 231)' &&
      resetPick.stored.design === 'reading-room' &&
      resetPick.stored.mode === 'light' &&
      resetPick.stored.theme === 'navy' &&
      resetPick.stored.backdrop === '{}' &&
      resetPick.checked.design === 'true' &&
      resetPick.checked.theme === 'true' &&
      resetPick.checked.mode === 'true' &&
      resetPick.checked.backdrop === 'true' &&
      resetOther.design === 'reading-room' &&
      resetOther.theme === 'navy' &&
      resetOther.dark === false &&
      resetOther.accent === '#003e74' &&
      resetOther.paper === '#faf8f4' &&
      resetOther.inline === '' &&
      resetOther.storedBackdrop === '{}' &&
      escapeClosed.open === false &&
      escapeClosed.hidden === true &&
      escapeClosed.designButtonGone === true,
    JSON.stringify({ resetPick, resetOther, escapeClosed })
  );
  await closeWin(w6);

  // (7) File launch path (File > Open PDF in New Window…): a window created
  // with a PDF payload boots straight into it and imports it to the library.
  const beforeFileWin = liveWindowIds();
  const launchFileBytes = Buffer.from(generatedPdfB64, 'base64');
  const wFile = global.__axiomTest.createWindow({
    show: false,
    smoke: true,
    launch: { kind: 'file', name: 'Launch File.pdf', path: '', data: new Uint8Array(launchFileBytes) },
  });
  trackWindow(wFile, 'wFile');
  await waitWinReady(wFile);
  await sleep(200);
  const fileLaunchState = await evOn(wFile, async () => {
    const s = window.__annotator.getState();
    const lib = await window.__annotator.getLibrary();
    return {
      itemId: s.itemId,
      fileName: s.fileName,
      pageCount: s.pageCount,
      homeVisible: window.__annotator.getToolbarState().homeVisible,
      title: document.title,
      inLibrary: !!s.itemId && lib.some((it) => it.id === s.itemId),
    };
  });
  const wFileCleaned = await evOn(
    wFile,
    async (id) => {
      const ok = await window.__annotator.goHome();
      const del = id ? await window.api.libraryDelete(id) : null;
      await new Promise((r) => setTimeout(r, 120));
      return ok === true && !!del && del.ok === true;
    },
    fileLaunchState.itemId
  );
  await closeWin(wFile);
  record(
    'a window launched with a PDF file opens straight onto it and imports it into the shared library',
    fileLaunchState.fileName === 'Launch File.pdf' &&
      fileLaunchState.pageCount === 3 &&
      fileLaunchState.homeVisible === false &&
      fileLaunchState.title === 'Launch File.pdf — Axiom' &&
      fileLaunchState.inLibrary === true &&
      wFileCleaned === true,
    JSON.stringify({ fileLaunchState, wFileCleaned })
  );

  // Cleanup fixtures + verify no extra windows remain.
  const wentHome = await ev(() => window.__annotator.goHome());
  await sleep(200);
  const mwCleanup = await ev(async ({ a, b }) => {
    const r1 = await window.api.libraryDelete(a);
    const r2 = await window.api.libraryDelete(b);
    await window.__annotator.refreshLibrary();
    await new Promise((r) => setTimeout(r, 180));
    const lib = await window.__annotator.getLibrary();
    return {
      r1,
      r2,
      count: lib.length,
      hasA: lib.some((it) => it.id === a),
      hasB: lib.some((it) => it.id === b),
      homeVisible: window.__annotator.getToolbarState().homeVisible,
    };
  }, { a: mwCreated.idA, b: mwCreated.idB });
  await sleep(100);
  const remainingWindows = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed()).length;
  record(
    'multi-window fixtures were removed, the first window is back home and no extra windows remain',
    wentHome === true &&
      mwCleanup.r1 &&
      mwCleanup.r1.ok === true &&
      mwCleanup.r2 &&
      mwCleanup.r2.ok === true &&
      mwCleanup.count === mwCreated.countBefore &&
      mwCleanup.hasA === false &&
      mwCleanup.hasB === false &&
      mwCleanup.homeVisible === true &&
      remainingWindows === 1,
    JSON.stringify({ wentHome, cleanup: mwCleanup, remainingWindows })
  );

  // 22. Final home screenshot + notebook dialog visual.
  await sleep(250);
  const finalHomeShot = await screenshot('12-home-final.png');
  record('captured final home screenshot', !!finalHomeShot, finalHomeShot ? `${finalHomeShot.width}x${finalHomeShot.height}` : 'failed');
  const modalShot = await ev(async () => {
    document.querySelector('#btn-new-notebook').click();
    await new Promise((r) => setTimeout(r, 80));
    document.querySelector('.paper-option[data-paper="isometric"]').click();
    await new Promise((r) => setTimeout(r, 80));
    return { open: window.__annotator.isNotebookModalOpen(), isoActive: document.querySelector('.paper-option[data-paper="isometric"]').classList.contains('is-active') };
  });
  const modalImg = await screenshot('13-notebook-dialog.png');
  await ev(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
  record(
    'captured notebook dialog with paper previews',
    !!modalImg && modalShot.open && modalShot.isoActive,
    modalImg ? `${modalImg.width}x${modalImg.height}` : 'failed'
  );

  record(
    'all app data kept inside the project workspace (.smoke/data/library.json)',
    fs.existsSync(path.join(ROOT, '.smoke', 'data', 'library.json')) && fs.existsSync(path.join(ROOT, '.smoke', 'data', 'library')),
    path.join(ROOT, '.smoke', 'data')
  );

  // 12. Renderer errors + summary.
  const errs = await ev(() => window.__annotator.getErrors());
  record('no uncaught renderer errors', Array.isArray(errs) && errs.length === 0, Array.isArray(errs) ? errs.join(' | ') : 'n/a');

  console.log('\n=== SMOKE SUMMARY ===');
  console.log(`${results.length - failures}/${results.length} checks passed`);
  console.log(`screenshots + exports in ${ARTIFACT_DIR}`);
  if (failures || process.env.SMOKE_VERBOSE === '1') {
    console.log('--- renderer console (last 50) ---');
    for (const line of logs.slice(-50)) console.log(line);
  }
  return failures === 0 ? 0 : 1;
}

module.exports = { run };
