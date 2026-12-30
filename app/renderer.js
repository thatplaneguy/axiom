(() => {
  'use strict';

  // ---------------------------------------------------------------------
  // Error collection (useful for debugging and the smoke test)
  // ---------------------------------------------------------------------

  window.__APP_ERRORS = [];
  window.addEventListener('error', (e) => {
    window.__APP_ERRORS.push(String((e.error && e.error.stack) || e.message || e));
  });
  window.addEventListener('unhandledrejection', (e) => {
    window.__APP_ERRORS.push('Unhandled rejection: ' + String((e.reason && e.reason.stack) || e.reason));
  });

  const pdfjsLib = window.pdfjsLib;
  const PDFLib = window.PDFLib;
  const Geometry = window.AnnotatorGeometry;

  if (!pdfjsLib || !PDFLib || !Geometry) {
    window.__APP_ERRORS.push('PDF libraries failed to load');
    return;
  }

  pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('vendor/pdf.worker.min.js', window.location.href).href;

  // ---------------------------------------------------------------------
  // Constants
  // ---------------------------------------------------------------------

  const TOOL_CONFIG = {
    pen: {
      label: 'Pen',
      unit: 'pt',
      min: 0.5,
      max: 8,
      step: 0.25,
      hint: 'Pen — smooth, consistent ink; hold to snap a shape, scribble to erase',
    },
    fineliner: {
      label: 'Fineliner',
      unit: 'pt',
      min: 0.5,
      max: 6,
      step: 0.25,
      hint: 'Fineliner — smooth constant-width lines; hold to snap a shape',
    },
    highlighter: {
      label: 'Highlighter',
      unit: 'pt',
      min: 6,
      max: 36,
      step: 1,
      hint: 'Highlighter — translucent, text stays visible',
    },
    shape: {
      label: 'Shapes',
      unit: 'pt',
      min: 0.75,
      max: 10,
      step: 0.25,
      hint: 'Shapes — rough lines and loops snap into clean shapes',
    },
    eraser: {
      label: 'Eraser',
      unit: 'px',
      min: 8,
      max: 56,
      step: 2,
      hint: 'Eraser — removes whole strokes it touches',
    },
  };

  const SHAPE_KINDS = ['auto', 'line', 'arrow', 'rect', 'circle', 'triangle', 'diamond', 'star'];
  const PAPER_LABELS = { lined: 'Lined', squared: 'Squared', graph: 'Graph', dotted: 'Dotted', isometric: 'Isometric' };
  const HIGHLIGHT_OPACITY = 0.32;
  const SHAPE_FILL_OPACITY = 0.26;
  const MAX_DPR = 2;
  // Raster budget per PDF point. The heavy PDF layer (backgrounds, text,
  // figures) is capped lower so scrolling/zooming rasterises far fewer pixels;
  // the ink overlay keeps the old high ceiling so pen strokes stay crisp.
  const PDF_MAX_EFFECTIVE_SCALE = 2.5;
  const INK_MAX_EFFECTIVE_SCALE = 3.5;
  // Rendered pages kept warm around the viewport so scrolling back (or small
  // scroll jitters) never pays for a full re-rasterise.
  const RENDER_RETAIN_LIMIT = 5;
  // After the last zoom step, wait this long before re-rasterising visible
  // pages. The old bitmap is stretched in the meantime, so wheel/pinch zoom
  // stays instant and only the final zoom level costs a render.
  const ZOOM_SETTLE_MS = 130;
  // Keep annotation canvases crisp and anti-aliased even when zoomed far out:
  // the backing store never drops below this many pixels per PDF point.
  const MIN_EFFECTIVE_SCALE = 1.25;
  // Regular pen: intentionally narrow pressure response so thickness stays
  // consistent (no fountain-pen contrast) while still hinting at stylus input.
  const PEN_MIN_FACTOR = 0.82;
  const PEN_PRESSURE_RANGE = 0.36;
  const NOTEBOOK_HOLD_MS = 900;
  const NOTEBOOK_HOLD_ACTIVE_MS = 240;
  const ROTATED_PAGES_PADDING = 16;
  // Thickness of the viewer's custom scrollbars (see #viewer::-webkit-scrollbar
  // in styles.css). Rotated filmstrip layout reserves this so a horizontal
  // scrollbar never shrinks the box enough to spawn a vertical one as well.
  const VIEWER_SCROLLBAR = 13;
  const PAGE_PADDING_X = 32;
  const PRELOAD_MARGIN = 700;
  const MIN_ZOOM = 0.25;
  const MAX_ZOOM = 5;
  const THUMB_WIDTH = 300;
  const SIDEBAR_KEY = 'pdfAnnotator.sidebarCollapsed';
  const SETTINGS_KEY = 'pdfAnnotator.toolSettings';
  const FLOAT_PALETTE_KEY = 'pdfAnnotator.floatPalette';
  const DEFAULT_FLOAT_COLORS = ['#111827', '#1d4ed8', '#dc2626'];
  // Presets offered in the in-app colour picker (the original ink palette).
  const COLOR_PRESETS = [
    { hex: '#111827', name: 'Ink' },
    { hex: '#1d4ed8', name: 'Blue' },
    { hex: '#dc2626', name: 'Red' },
    { hex: '#059669', name: 'Green' },
    { hex: '#f59e0b', name: 'Amber' },
    { hex: '#facc15', name: 'Yellow' },
    { hex: '#7c3aed', name: 'Violet' },
    { hex: '#db2777', name: 'Pink' },
  ];
  // Width reserved on the right of the rotated filmstrip for the rotated
  // presentation tool rail, so pages fit beside it and never hide under it.
  const PRESENT_RAIL_WIDTH = 68;
  const AUTOSAVE_DELAY = 650;
  const HOLD_SNAP_MS = 600;
  const HOLD_RING_DELAY = 140;
  const HOLD_CANCEL_PX = 16;
  // A pen resting still on a tablet (or held on Sidecar) keeps reporting tiny
  // sub-pixel jitter. Movement inside this radius must not restart the hold
  // countdown or move the progress ring, or a wobbling nib never snaps.
  const HOLD_JITTER_PX = 7;
  const HOLD_RING_CIRC = 2 * Math.PI * 11.5;
  const SMOOTH_SPACING = 1.2;
  const SHAPE_NAMES = {
    line: 'line',
    arrow: 'arrow',
    rect: 'rectangle',
    circle: 'circle',
    triangle: 'triangle',
    diamond: 'diamond',
    star: 'star',
  };
  const DEFAULT_STABILIZATION = { pen: 35, fineliner: 35, highlighter: 25, shape: 0, eraser: 0 };
  const STABILIZATION_TOOLS = ['pen', 'fineliner', 'highlighter'];
  const GESTURE_TOOLS = ['pen', 'fineliner'];
  const DEFAULT_GESTURES = {
    pen: { holdShape: true, scribbleErase: true },
    fineliner: { holdShape: true, scribbleErase: true },
  };
  const DEFAULT_PAPER_CHOICES = { lined: 'wide', squared: 'wide', graph: 'narrow', dotted: 'narrow', isometric: 'dots' };
  const DEFAULT_SIZES = { pen: 2, fineliner: 1.5, highlighter: 16, shape: 2, eraser: 20 };

  // ---------------------------------------------------------------------
  // DOM references
  // ---------------------------------------------------------------------

  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => Array.from(document.querySelectorAll(selector));

  const viewer = $('#viewer');
  const pagesEl = $('#pages');
  const homeEl = $('#home');
  const libraryGrid = $('#library-grid');
  const libraryEmpty = $('#library-empty');
  const homeSub = $('#home-sub');
  const btnNewFolder = $('#btn-new-folder');
  const folderCrumb = $('#folder-crumb');
  const folderRow = $('#folder-row');
  const homeSortSelect = $('#home-sort');
  const renameOverlay = $('#rename-overlay');
  const renameTitle = $('#rename-title');
  const renameInput = $('#rename-input');
  const renameCancel = $('#rename-cancel');
  const renameSave = $('#rename-save');
  const contextMenu = $('#context-menu');
  const colorPicker = $('#color-picker');
  const cpTitle = $('#cp-title');
  const cpPreview = $('#cp-preview');
  const cpField = $('#cp-field');
  const cpFieldThumb = $('#cp-field-thumb');
  const cpHue = $('#cp-hue');
  const cpHueThumb = $('#cp-hue-thumb');
  const cpPresets = $('#cp-presets');
  const cpHex = $('#cp-hex');
  const cpDone = $('#cp-done');
  const loadingEl = $('#loading');
  const loadingText = $('#loading-text');
  const dropOverlay = $('#drop-overlay');
  const toastEl = $('#toast');
  const confirmOverlay = $('#confirm-overlay');
  const confirmTitle = $('#confirm-title');
  const confirmMessage = $('#confirm-message');
  const confirmOk = $('#confirm-ok');
  const confirmCancel = $('#confirm-cancel');

  const fileNameEl = $('#file-name');
  const fileKindEl = $('#file-kind');
  const dirtyDot = $('#dirty-dot');
  const btnHome = $('#btn-home');
  const btnOpenHome = $('#btn-open-home');
  const btnNewNotebook = $('#btn-new-notebook');
  const btnExport = $('#btn-export');
  const exportLabel = $('#export-label');

  const toolButtons = $$('.tool-btn');
  const shapeBar = $('#shape-bar');
  const shapeButtons = $$('.shape-btn');
  const fillButtons = $$('.seg-btn[data-fill]');
  const shapeTip = $('#shape-tip');
  const colorSlotButtons = $$('#color-group .color-slot');
  const colorInput = $('#color-input');
  const customSwatch = $('#custom-swatch');
  const colorGroup = $('#color-group');
  const sizeValue = $('#size-value');
  const sizeDot = $('#size-dot');
  const btnSize = $('#btn-size');
  const settingsPanel = $('#settings-panel');
  const settingsTitle = $('#settings-title');
  const settingsClose = $('#settings-close');
  const settingThickness = $('#setting-thickness');
  const settingThicknessValue = $('#setting-thickness-value');
  const settingStabRow = $('#setting-stabilization-row');
  const settingStab = $('#setting-stabilization');
  const settingStabValue = $('#setting-stabilization-value');
  const settingGestures = $('#setting-gestures');
  const settingHoldShape = $('#setting-hold-shape');
  const settingScribbleErase = $('#setting-scribble-erase');
  const settingEmpty = $('#setting-empty');
  const btnSidebar = $('#btn-sidebar');
  const btnSidebarCollapse = $('#btn-sidebar-collapse');
  const sidebarCount = $('#sidebar-count');
  const thumbList = $('#thumb-list');
  const btnAddPage = $('#btn-add-page');
  const btnUndo = $('#btn-undo');
  const btnRedo = $('#btn-redo');
  const btnZoomOut = $('#btn-zoom-out');
  const btnZoomIn = $('#btn-zoom-in');
  const btnZoomMenu = $('#btn-zoom-menu');
  const zoomMenu = $('#zoom-menu');
  const zoomLabel = $('#zoom-label');
  const pageIndicator = $('#page-indicator');
  const toolHint = $('#tool-hint');
  const btnPresent = $('#btn-present');
  const floatBar = $('#float-bar');
  const floatToolWraps = $$('#float-bar .float-tool-wrap');
  const floatToolMenus = $$('#float-bar .float-tool-menu');
  const floatSizeSliders = $$('#float-bar .float-tool-menu-slider');
  const floatUndo = $('#float-undo');
  const floatRedo = $('#float-redo');
  const floatExit = $('#float-exit');
  const floatSwatchButtons = $$('#float-bar .float-swatch');
  const floatColorInput = $('#float-color-input');
  const floatCustomSwatch = $('#float-custom-swatch');
  const floatZoomOut = $('#float-zoom-out');
  const floatZoomIn = $('#float-zoom-in');
  const floatZoomValue = $('#float-zoom-value');
  const floatFitPage = $('#float-fit-page');
  const btnExitFullscreen = $('#btn-exit-fullscreen');
  const btnPages = $('#btn-pages');
  const pagesMenu = $('#pages-menu');
  const pagesSelectLabel = $('#pages-select-label');
  const pagesDeleteLabel = $('#pages-delete-label');
  const pagesExtractLabel = $('#pages-extract-label');
  const findBar = $('#find-bar');
  const findInput = $('#find-input');
  const findCount = $('#find-count');
  const findPrev = $('#find-prev');
  const findNext = $('#find-next');
  const findClose = $('#find-close');
  const findResults = $('#find-results');

  const notebookOverlay = $('#notebook-overlay');
  const notebookName = $('#notebook-name');
  const notebookPages = $('#notebook-pages');
  const notebookCreate = $('#notebook-create');
  const notebookCancel = $('#notebook-cancel');
  const notebookPaperOption = $('#notebook-paper-option');
  const notebookPaperOptionLabel = $('#notebook-paper-option-label');
  const paperOptions = $$('.paper-option');
  const linedPat = $('#linedPat');
  const linedPatLine = $('#linedPatLine');
  const sqPat = $('#sqPat');
  const sqPatLine = $('#sqPatLine');
  const graphPat = $('#graphPat');
  const graphPatMinor = $('#graphPatMinor');
  const graphPatMajor = $('#graphPatMajor');
  const dottedPat = $('#dottedPat');
  const dottedPatDot = $('#dottedPatDot');

  // ---------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------

  const state = {
    pdfDoc: null,
    originalBytes: null,
    fileName: '',
    filePath: '',
    numPages: 0,
    pages: [],
    tool: 'pen',
    lastInkTool: 'pen',
    colors: {
      pen: '#111827',
      fineliner: '#1d4ed8',
      highlighter: '#facc15',
      shape: '#7c3aed',
    },
    sizes: { ...DEFAULT_SIZES },
    stabilization: { ...DEFAULT_STABILIZATION },
    gestures: {
      pen: { ...DEFAULT_GESTURES.pen },
      fineliner: { ...DEFAULT_GESTURES.fineliner },
    },
    settingsOpen: false,
    shapeKind: 'auto',
    shapeFill: false,
    zoom: 1,
    fitMode: true,
    // Fit mode keeps its own width/page choice so Fit Width (⌘0) and Fit Page
    // are separate, predictable commands instead of competing toggles.
    fitKind: 'width',
    dirty: false,
    undoStack: [],
    redoStack: [],
    savedTop: null,
    structureDirty: false,
    currentPage: 1,
    loading: false,
    exporting: false,
    // Current library entry (PDF or notebook) + notebook metadata.
    item: null,
    // Set when another window changed this library item's page layout (or
    // removed it). Autosave pauses and the user chooses reload vs. export.
    itemConflict: false,
    isNotebook: false,
    library: [],
    sidebarCollapsed: false,
    notebookModalOpen: false,
    notebookPaper: 'lined',
    notebookPaperOption: 'wide',
    notebookPaperChoices: { ...DEFAULT_PAPER_CHOICES },
    // View modes: presentation = rotated 90° fullscreen + floating bar;
    // fullscreenView = PDF only, all chrome hidden.
    presentation: false,
    rotate: 0,
    fullscreenView: false,
    // Regular-view page management: selected page numbers + selection mode.
    selectedPages: new Set(),
    pageSelectMode: false,
  };

  // Runtime-only state (not persisted)
  const pageByNumber = new Map();
  const pageByWrapper = new Map();
  // Presentation-mode colour slots: three user-editable colours remembered
  // across sessions (edited with the floating bar's colour picker).
  const floatPalette = { colors: [...DEFAULT_FLOAT_COLORS], slot: 0 };
  // Which tool's size dropdown is open in the presentation rail (or null).
  let floatMenuTool = null;
  let renderQueue = [];
  let renderPumpRunning = false;
  let retainedPages = [];
  let zoomSettling = false;
  let zoomSettleTimer = 0;
  let live = null; // Active pointer interaction: { page, pointerId, mode, tool, stroke, liveCanvas, ... }
  let liveRaf = 0;
  let redrawRafs = new Map();
  let scrollRaf = 0;
  let viewerResizeTimer = 0;
  let dropDepth = 0;
  let toastTimer = 0;
  let toastHideTimer = 0;
  let confirmResolver = null;
  let confirmReturnFocus = null;
  let docLoadToken = 0;
  let libraryOpening = false;
  // Home library: folders (flat, one level), sort order, current folder filter
  // and the in-progress rename / drag state.
  const HOME_SORT_KEY = 'pdfAnnotator.homeSort';
  const HOME_SORTS = ['opened-desc', 'opened-asc', 'created-desc', 'created-asc', 'name-asc', 'name-desc'];
  const FOLDER_COLORS = ['#003e74', '#8a5a2b', '#4f6b4a', '#7a3b3b', '#5b4a7a', '#3f6b73', '#8a7a2b', '#5c5c5c'];
  let libraryFolders = [];
  let homeSort = 'opened-desc';
  let homeFolder = null;
  let renameState = null;
  let dragItemId = null;
  let dragFolderId = null;
  // Page management (regular view): drag reorder + async operation guard.
  let dragPageNum = null;
  let pageOpBusy = false;
  // Full-text search runtime state.
  let findOpen = false;
  let findQueryText = '';
  let findMatches = [];
  let findIndex = -1;
  let findSearchToken = 0;
  let findDebounceTimer = 0;
  let findSearching = false;
  let findSearchPromise = null;
  let findNavigated = false;
  let pagesMenuOpen = false;
  let zoomMenuOpen = false;
  let thumbAnchor = null;
  let thumbDropPos = null;
  // Extracted page text models per open document (cleared on close/reload).
  const pageTextModels = new Map();
  // Performance counters for the cached page-text model (search reuse).
  const perfStats = { textModelsBuilt: 0, textModelHits: 0 };
  let notebookCreateBusy = false;
  // In-app colour picker runtime state (the hidden colour inputs remain the
  // scriptable source of truth for tests and keyboard/automation hooks).
  let colorPickerTrigger = null;
  let pickerHex = '#111827';
  let pickerHsv = { h: 0, s: 0, v: 0 };
  let colorPickerDrag = null;

  // Notebook "scroll & hold at the end" page append gesture
  let notebookHoldTimer = 0;
  let notebookHoldStart = 0;
  let notebookHoldLastDown = 0;
  let notebookHoldCooldownUntil = 0;
  let notebookAppending = false;

  // Sidebar thumbnails (lazy rendered)
  let thumbObserver = null;
  let thumbEls = new Map();
  let thumbQueue = [];
  let thumbPumpRunning = false;
  let thumbGeneration = 0;
  let thumbRefreshTimers = new Map();
  // Rendered base PDF page canvases (no ink) reused when ink changes so a new
  // stroke never forces pdf.js to rasterise the whole page again.
  const thumbBaseCache = new Map();
  // Keep only the most recently used base rasters: every cached page is a
  // full 300-px-wide canvas, so an unbounded cache grows with document length.
  const THUMB_BASE_CACHE_MAX = 24;

  // Autosave (notebooks + imported PDFs backed by a library item)
  let autosaveTimer = 0;
  let autosavePromise = null;
  let fullscreenRequestedByApp = false;
  // Pages whose strokes changed since the last successful autosave. Each page
  // carries a revision counter so an edit made while a save is in flight is
  // never mistaken for saved and dropped.
  const dirtyInkPages = new Set();
  const autosaveStats = {
    saves: 0,
    lastPages: [],
    lastBytes: 0,
    lastMs: 0,
    lastThumb: false,
    totalSavedPages: 0,
  };

  // ---------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function round2(value) {
    return Math.round(value * 100) / 100;
  }

  function formatNumber(value) {
    return String(Number(Number(value).toFixed(2)));
  }

  function normalizeHex(value) {
    let h = String(value || '').trim().toLowerCase();
    if (!h.startsWith('#')) h = '#' + h;
    if (/^#[0-9a-f]{3}$/.test(h)) {
      h = '#' + h[1] + h[1] + h[2] + h[2] + h[3] + h[3];
    }
    if (!/^#[0-9a-f]{6}$/.test(h)) return '#111827';
    return h;
  }

  function hexToRgb(hex) {
    const h = normalizeHex(hex).slice(1);
    const n = parseInt(h, 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
  }

  function hexToRgb01(hex) {
    const { r, g, b } = hexToRgb(hex);
    return { r: r / 255, g: g / 255, b: b / 255 };
  }

  function toUint8Array(data) {
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    throw new Error('Unsupported file data');
  }

  function bytesToBase64(bytes) {
    const arr = toUint8Array(bytes);
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < arr.length; i += chunkSize) {
      binary += String.fromCharCode.apply(null, arr.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }

  function base64ToBytes(b64) {
    const binary = atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  }

  function getPage(num) {
    return pageByNumber.get(num) || null;
  }

  function activeInkTool() {
    return state.tool === 'eraser' ? state.lastInkTool : state.tool;
  }

  function activeColor() {
    return state.colors[activeInkTool()];
  }

  function topUndoAction() {
    return state.undoStack.length ? state.undoStack[state.undoStack.length - 1] : null;
  }

  function isDirtyNow() {
    return topUndoAction() !== state.savedTop || !!state.structureDirty;
  }

  // Record that a page's strokes changed (add, erase, clear, undo, redo). The
  // revision bump protects edits made while an autosave request is in flight.
  function markInkDirty(pageOrNum) {
    const num = typeof pageOrNum === 'number' ? pageOrNum : pageOrNum && pageOrNum.num;
    const page = getPage(num);
    if (!page) return;
    page.inkVersion = (page.inkVersion || 0) + 1;
    dirtyInkPages.add(num);
  }

  // Pressure input: real styluses report `pressure` 0..1 on pen events.
  // Some tablet drivers report the pen as a mouse, so any non-0.5 pressure
  // signal is trusted too. Mice/trackpads get synthetic velocity pressure
  // for the pen tool (see pushLivePoint).
  function eventPressureInfo(e, fallbackType) {
    const type = (e && e.pointerType) || fallbackType || '';
    const raw = e && typeof e.pressure === 'number' && isFinite(e.pressure) ? e.pressure : 0;
    if (type === 'pen') {
      if (raw > 0) return { p: clamp(raw, 0.04, 1), real: true };
      return { p: 0.35, real: false };
    }
    if (raw > 0 && Math.abs(raw - 0.5) > 0.002) return { p: clamp(raw, 0.04, 1), real: true };
    return { p: 0.5, real: false };
  }

  function eventPressure(e, fallbackType) {
    return eventPressureInfo(e, fallbackType).p;
  }

  // Maps a stored pressure value (0.04..1) to a width multiplier. The regular
  // pen deliberately has only a slight response (~0.84x..1.18x) so line weight
  // stays consistent across strokes, speeds and stylus pressure levels instead
  // of behaving like a high-contrast fountain pen.
  function pressureFactor(p) {
    if (typeof p !== 'number' || !isFinite(p)) return 1;
    return PEN_MIN_FACTOR + PEN_PRESSURE_RANGE * clamp(p, 0.04, 1);
  }

  // Smooths pen pressures and adds a gentle taper at both ends of the stroke.
  function applyPenTaper(stroke) {
    const pts = stroke.points;
    const n = pts.length;
    if (n < 3) return;
    const ps = pts.map((p) => (typeof p.p === 'number' && isFinite(p.p) ? clamp(p.p, 0.04, 1) : 0.5));
    const sm = ps.map((v, i) => (i === 0 || i === n - 1 ? v : (ps[i - 1] + 2 * v + ps[i + 1]) / 4));
    // Taper over the first/last couple of samples (strokes are resampled to a
    // dense spline, so this stays only a few PDF points long). Because the pen
    // pressure response is narrow, keep the taper subtle too.
    const count = Math.max(1, Math.min(2, Math.floor(n / 2)));
    for (let i = 0; i < count; i++) {
      const f = 0.66 + 0.34 * (i / count);
      sm[i] *= f;
      sm[n - 1 - i] *= f;
    }
    for (let i = 0; i < n; i++) pts[i].p = round3(clamp(sm[i], 0.04, 1));
  }

  function round3(value) {
    return Math.round(value * 1000) / 1000;
  }

  // ---------------------------------------------------------------------
  // Cursor
  // ---------------------------------------------------------------------

  function makeCircleCursor(sizePx, color, fillAlpha) {
    const s = Math.max(9, Math.min(200, Math.round(sizePx)));
    const half = s / 2;
    const r = Math.max(2, half - 2);
    const { r: cr, g: cg, b: cb } = hexToRgb(color);
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${s}" height="${s}" viewBox="0 0 ${s} ${s}">` +
      `<circle cx="${half}" cy="${half}" r="${r}" fill="rgba(${cr},${cg},${cb},${fillAlpha})" stroke="rgba(255,255,255,0.92)" stroke-width="3"/>` +
      `<circle cx="${half}" cy="${half}" r="${r}" fill="none" stroke="${normalizeHex(color)}" stroke-width="1.25"/>` +
      `</svg>`;
    return `url("data:image/svg+xml;base64,${btoa(svg)}") ${half} ${half}, crosshair`;
  }

  let cursorCache = { key: '', value: '' };

  function currentCursor() {
    // Rebuilding the base64 SVG cursor on every zoom/size tick is wasteful and
    // identical across all pages; cache the last result.
    let key;
    if (state.tool === 'eraser') {
      key = `eraser|${state.sizes.eraser}`;
      if (cursorCache.key !== key) {
        cursorCache = { key, value: makeCircleCursor(state.sizes.eraser, '#334155', 0.14) };
      }
      return cursorCache.value;
    }
    if (state.tool === 'shape') {
      const screenSize = Math.max(10, Math.min(180, Math.round(state.sizes.shape * state.zoom + 4)));
      key = `shape|${screenSize}|${state.colors.shape}`;
      if (cursorCache.key !== key) {
        cursorCache = { key, value: makeCircleCursor(screenSize, state.colors.shape, 0.07) };
      }
      return cursorCache.value;
    }
    const tool = activeInkTool();
    const screenSize = Math.max(10, Math.min(180, Math.round(state.sizes[tool] * state.zoom + 4)));
    const color = activeColor();
    key = `${tool}|${screenSize}|${color}`;
    if (cursorCache.key !== key) {
      cursorCache = {
        key,
        value: makeCircleCursor(screenSize, color, tool === 'highlighter' ? 0.22 : 0.07),
      };
    }
    return cursorCache.value;
  }

  function applyCursor() {
    const cursor = currentCursor();
    for (const page of state.pages) {
      if (page.wrapper) page.wrapper.style.cursor = cursor;
    }
  }

  // ---------------------------------------------------------------------
  // UI synchronisation
  // ---------------------------------------------------------------------

  function updateFileInfo() {
    const hasDoc = !!state.pdfDoc;
    if (!hasDoc) {
      fileNameEl.textContent = 'Library';
      fileNameEl.title = '';
      fileKindEl.hidden = true;
      document.title = 'Axiom';
      return;
    }
    const displayName = state.item && state.item.kind === 'notebook' ? state.item.title || state.fileName : state.fileName;
    fileNameEl.textContent = displayName;
    fileNameEl.title = state.filePath || state.fileName || displayName;
    fileKindEl.hidden = !state.isNotebook;
    document.title = `${state.dirty ? '● ' : ''}${displayName} — Axiom`;
  }

  function syncToolUI() {
    for (const btn of toolButtons) {
      const active = btn.dataset.tool === state.tool;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    syncShapeUI();
  }

  function syncShapeUI() {
    const controlsEnabled = !!state.pdfDoc && !(state.loading || state.exporting);
    for (const btn of shapeButtons) {
      const on = btn.dataset.shape === state.shapeKind;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      btn.disabled = !controlsEnabled;
    }
    const fillApplies = state.shapeKind !== 'line' && state.shapeKind !== 'arrow';
    for (const btn of fillButtons) {
      const on = (btn.dataset.fill === '1') === !!state.shapeFill;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      btn.disabled = !controlsEnabled || !fillApplies;
    }
    shapeBar.hidden = state.tool !== 'shape' || !state.pdfDoc;
    if (state.shapeKind === 'auto') {
      shapeTip.textContent = 'Draw a rough shape — it snaps to a clean one';
    } else if (state.shapeKind === 'line' || state.shapeKind === 'arrow') {
      shapeTip.textContent = `Drag to draw a ${state.shapeKind === 'line' ? 'straight line' : 'arrow'}`;
    } else {
      shapeTip.textContent = `Drag from corner to corner — snaps to a ${state.shapeKind}`;
    }
  }

  function syncColorUI() {
    const active = normalizeHex(activeColor());
    for (let i = 0; i < colorSlotButtons.length; i++) {
      const btn = colorSlotButtons[i];
      const c = normalizeHex(floatPalette.colors[i] || DEFAULT_FLOAT_COLORS[i]);
      btn.style.setProperty('--c', c);
      const on = c === active;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      btn.title = `Colour ${i + 1} (${c}) — select, then pick a new colour with the picker`;
    }
    // The picker edits whichever slot is selected (shared with Rotate & Focus).
    const slotColor = normalizeHex(floatPalette.colors[floatPalette.slot] || active);
    customSwatch.style.setProperty('--c', slotColor);
    customSwatch.title = `Custom colour for Colour ${floatPalette.slot + 1} (${slotColor})`;
    if (colorInput.value !== slotColor) colorInput.value = slotColor;
    syncFloatColorUI();
    syncColorPickerFromSlot(slotColor);
  }

  // Presentation colours: three user-editable slots (the selected slot is the
  // ink colour used in Rotate & Focus) plus a picker that replaces the selected
  // slot. Selected colours persist in localStorage until edited again.
  function syncFloatColorUI() {
    if (!floatSwatchButtons.length) return;
    const active = normalizeHex(activeColor());
    // While presenting, if the ink colour was changed elsewhere to one of the
    // slot colours, follow it so the highlighted slot always shows real ink.
    if (state.presentation) {
      for (let i = 0; i < floatPalette.colors.length; i++) {
        if (normalizeHex(floatPalette.colors[i]) === active) {
          if (floatPalette.slot !== i) {
            floatPalette.slot = i;
            saveFloatPalette();
          }
          break;
        }
      }
    }
    for (let i = 0; i < floatSwatchButtons.length; i++) {
      const btn = floatSwatchButtons[i];
      const c = normalizeHex(floatPalette.colors[i]);
      btn.style.setProperty('--c', c);
      const on = i === floatPalette.slot;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      btn.title = `Colour ${i + 1} (${c}) — select, then pick a new colour with the picker`;
    }
    const slotColor = normalizeHex(floatPalette.colors[floatPalette.slot] || active);
    if (floatCustomSwatch) {
      floatCustomSwatch.style.setProperty('--c', slotColor);
      floatCustomSwatch.title = `Custom colour for Colour ${floatPalette.slot + 1} (${slotColor})`;
    }
    if (floatColorInput && floatColorInput.value !== slotColor) floatColorInput.value = slotColor;
  }

  function selectFloatSlot(index) {
    const i = Number(index);
    if (!Number.isInteger(i) || i < 0 || i >= floatPalette.colors.length) return;
    floatPalette.slot = i;
    saveFloatPalette();
    if (state.pdfDoc) setColor(floatPalette.colors[i]);
    syncColorUI();
  }

  function setFloatSlotColor(color) {
    const c = normalizeHex(color);
    floatPalette.colors[floatPalette.slot] = c;
    saveFloatPalette();
    if (state.pdfDoc) setColor(c);
    syncColorUI();
  }

  // ---------------------------------------------------------------------
  // In-app colour picker
  // A compact, Reading-Room-styled popover anchored to the custom colour
  // trigger: saturation/brightness field, hue rail, ink presets, hex field.
  // ---------------------------------------------------------------------

  function hexToHsv(hex) {
    const { r, g, b } = hexToRgb01(hex);
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    let h = 0;
    if (d > 1e-6) {
      if (max === r) h = ((g - b) / d) % 6;
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h *= 60;
      if (h < 0) h += 360;
    }
    return { h, s: max <= 0 ? 0 : d / max, v: max };
  }

  function hsvToHex(h, s, v) {
    h = ((h % 360) + 360) % 360;
    s = clamp(s, 0, 1);
    v = clamp(v, 0, 1);
    const c = v * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = v - c;
    let r = 0;
    let g = 0;
    let b = 0;
    if (h < 60) {
      r = c;
      g = x;
    } else if (h < 120) {
      r = x;
      g = c;
    } else if (h < 180) {
      g = c;
      b = x;
    } else if (h < 240) {
      g = x;
      b = c;
    } else if (h < 300) {
      r = x;
      b = c;
    } else {
      r = c;
      b = x;
    }
    const to = (n) => Math.round((n + m) * 255).toString(16).padStart(2, '0');
    return `#${to(r)}${to(g)}${to(b)}`;
  }

  function parsePickerHex(raw, allowShort) {
    const cleaned = String(raw || '').trim().replace(/^#/, '');
    const six = /^[0-9a-f]{6}$/i.test(cleaned);
    const three = allowShort && /^[0-9a-f]{3}$/i.test(cleaned);
    if (!six && !three) return null;
    return normalizeHex(`#${cleaned}`);
  }

  function colorPickerIsOpen() {
    return !!(colorPicker && !colorPicker.hidden);
  }

  function renderColorPicker() {
    if (!colorPicker) return;
    const h = ((pickerHsv.h % 360) + 360) % 360;
    const hueColor = `hsl(${h} 100% 50%)`;
    if (cpField) cpField.style.backgroundColor = hueColor;
    if (cpFieldThumb) {
      cpFieldThumb.style.left = `${pickerHsv.s * 100}%`;
      cpFieldThumb.style.top = `${(1 - pickerHsv.v) * 100}%`;
      cpFieldThumb.style.backgroundColor = pickerHex;
    }
    if (cpHueThumb) {
      cpHueThumb.style.left = `${(h / 360) * 100}%`;
      cpHueThumb.style.backgroundColor = hueColor;
    }
    colorPicker.style.setProperty('--cp-color', pickerHex);
    colorPicker.style.setProperty('--cp-hue-color', hueColor);
    if (cpPreview) cpPreview.style.backgroundColor = pickerHex;
    if (cpTitle) cpTitle.textContent = `Colour ${floatPalette.slot + 1}`;
    if (cpField) cpField.setAttribute('aria-valuetext', pickerHex);
    if (cpHue) cpHue.setAttribute('aria-valuenow', String(Math.round(h)));
    if (cpHex && document.activeElement !== cpHex) cpHex.value = pickerHex;
    if (cpPresets) {
      for (const btn of cpPresets.querySelectorAll('.cp-preset')) {
        const on = btn.dataset.hex === pickerHex;
        btn.classList.toggle('is-active', on);
        btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      }
    }
  }

  // Called from syncColorUI: follow slot/colour changes made elsewhere (slot
  // click, scripted input event, palette reload) without losing the live hue
  // while the user drags through greys or black in the picker itself.
  function syncColorPickerFromSlot(slotColor) {
    const hex = normalizeHex(slotColor);
    if (hex !== pickerHex) {
      pickerHex = hex;
      pickerHsv = hexToHsv(hex);
    }
    if (colorPickerIsOpen()) renderColorPicker();
  }

  function positionColorPicker() {
    if (!colorPicker || !colorPickerTrigger || colorPicker.hidden) return;
    const r = colorPickerTrigger.getBoundingClientRect();
    // Layout dimensions (unaffected by the presentation rotation).
    const W = colorPicker.offsetWidth || 236;
    const H = colorPicker.offsetHeight || 300;
    const gap = 8;
    const margin = 10;
    let left;
    let top;
    const inFloatBar = !!colorPickerTrigger.closest('#float-bar');
    if (inFloatBar) {
      // In Rotate & Focus the popover is rotated 90° clockwise with its
      // transform-origin at the top-left corner. Its visual box is H wide ×
      // W tall and spans (left - H … left, top … top + W). Position that
      // visual box beside the floating rail trigger.
      const visW = H;
      const visH = W;
      // Rail sits on the right edge: open toward the page (left of the rail),
      // using the rail's own edge so the rotated popover clears it.
      const railEl = colorPickerTrigger.closest('#float-bar');
      const railRect = railEl ? railEl.getBoundingClientRect() : null;
      let vLeft = (railRect ? railRect.left : r.left) - gap - visW;
      if (vLeft < margin) vLeft = r.right + gap;
      let vTop = r.top + r.height / 2 - visH / 2;
      vLeft = clamp(vLeft, margin, Math.max(margin, window.innerWidth - margin - visW));
      vTop = clamp(vTop, margin, Math.max(margin, window.innerHeight - margin - visH));
      left = vLeft + H;
      top = vTop;
    } else {
      anchorPopover(colorPicker, colorPickerTrigger, { gap, margin });
      return;
    }
    colorPicker.style.left = `${Math.round(left)}px`;
    colorPicker.style.top = `${Math.round(top)}px`;
  }

  function openColorPicker(trigger) {
    if (!colorPicker || !trigger) return;
    if (!state.pdfDoc || state.loading || state.exporting) return;
    if (colorPickerTrigger && colorPickerTrigger !== trigger) {
      colorPickerTrigger.classList.remove('is-open');
      colorPickerTrigger.setAttribute('aria-expanded', 'false');
    }
    closeLibMenus();
    closeFloatToolMenu();
    closePagesMenu();
    closeZoomMenu();
    setSettingsOpen(false);
    colorPickerTrigger = trigger;
    const slotColor = normalizeHex(floatPalette.colors[floatPalette.slot] || activeColor());
    pickerHex = slotColor;
    pickerHsv = hexToHsv(slotColor);
    colorPicker.hidden = false;
    trigger.classList.add('is-open');
    trigger.setAttribute('aria-expanded', 'true');
    renderColorPicker();
    if (cpHex) cpHex.value = pickerHex;
    positionColorPicker();
    colorPicker.focus({ preventScroll: true });
  }

  function closeColorPicker(opts) {
    if (!colorPicker || colorPicker.hidden) return;
    const restoreFocus = !opts || opts.restoreFocus !== false;
    colorPicker.hidden = true;
    const trigger = colorPickerTrigger;
    colorPickerTrigger = null;
    colorPickerDrag = null;
    if (trigger) {
      trigger.classList.remove('is-open');
      trigger.setAttribute('aria-expanded', 'false');
      if (restoreFocus && trigger.focus) trigger.focus({ preventScroll: true });
    }
    if (cpHex) cpHex.value = pickerHex;
  }

  function toggleColorPicker(trigger) {
    if (!colorPicker) return;
    if (colorPickerTrigger === trigger && !colorPicker.hidden) closeColorPicker();
    else openColorPicker(trigger);
  }

  function applyPickerHex(hex) {
    pickerHex = normalizeHex(hex);
    pickerHsv = hexToHsv(pickerHex);
    setFloatSlotColor(pickerHex);
  }

  function applyPickerHsv() {
    pickerHex = hsvToHex(pickerHsv.h, pickerHsv.s, pickerHsv.v);
    setFloatSlotColor(pickerHex);
  }

  function pickerIsRotated() {
    return !!(state.presentation && state.rotate === 90);
  }

  // Converts a pointer position into normalised local (0..1) coordinates
  // within `el`. In Rotate & Focus the picker is turned 90° clockwise, so the
  // element's bounding box has swapped axes: local x runs down the screen and
  // local y runs right-to-left.
  function pointerLocalFraction(el, e) {
    const r = el.getBoundingClientRect();
    if (pickerIsRotated()) {
      return {
        fx: clamp((e.clientY - r.top) / Math.max(1, r.height), 0, 1),
        fy: clamp((r.right - e.clientX) / Math.max(1, r.width), 0, 1),
      };
    }
    return {
      fx: clamp((e.clientX - r.left) / Math.max(1, r.width), 0, 1),
      fy: clamp((e.clientY - r.top) / Math.max(1, r.height), 0, 1),
    };
  }

  function updatePickerFromPointer(e, kind) {
    if (kind === 'field') {
      if (!cpField) return;
      const { fx, fy } = pointerLocalFraction(cpField, e);
      pickerHsv.s = fx;
      pickerHsv.v = 1 - fy;
    } else {
      if (!cpHue) return;
      const { fx } = pointerLocalFraction(cpHue, e);
      pickerHsv.h = Math.min(359.999, fx * 360);
    }
    applyPickerHsv();
  }

  function bindColorSlider(el, kind) {
    if (!el) return;
    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault();
      el.focus({ preventScroll: true });
      colorPickerDrag = { el, kind, pointerId: e.pointerId };
      try {
        el.setPointerCapture(e.pointerId);
      } catch (_) {}
      updatePickerFromPointer(e, kind);
    });
    el.addEventListener('pointermove', (e) => {
      if (!colorPickerDrag || colorPickerDrag.el !== el || colorPickerDrag.pointerId !== e.pointerId) return;
      updatePickerFromPointer(e, kind);
    });
    const end = (e) => {
      if (!colorPickerDrag || colorPickerDrag.el !== el || colorPickerDrag.pointerId !== e.pointerId) return;
      colorPickerDrag = null;
      try {
        el.releasePointerCapture(e.pointerId);
      } catch (_) {}
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener('lostpointercapture', () => {
      if (colorPickerDrag && colorPickerDrag.el === el) colorPickerDrag = null;
    });
    el.addEventListener('keydown', (e) => {
      if (!colorPickerIsOpen()) return;
      const step = e.shiftKey ? 0.1 : 0.02;
      let handled = true;
      if (kind === 'field') {
        if (e.key === 'ArrowLeft') pickerHsv.s = clamp(pickerHsv.s - step, 0, 1);
        else if (e.key === 'ArrowRight') pickerHsv.s = clamp(pickerHsv.s + step, 0, 1);
        else if (e.key === 'ArrowUp') pickerHsv.v = clamp(pickerHsv.v + step, 0, 1);
        else if (e.key === 'ArrowDown') pickerHsv.v = clamp(pickerHsv.v - step, 0, 1);
        else handled = false;
      } else {
        const hstep = e.shiftKey ? 15 : 3;
        if (e.key === 'ArrowLeft') pickerHsv.h = (pickerHsv.h - hstep + 360) % 360;
        else if (e.key === 'ArrowRight') pickerHsv.h = (pickerHsv.h + hstep) % 360;
        else handled = false;
      }
      if (!handled) return;
      e.preventDefault();
      e.stopPropagation();
      applyPickerHsv();
    });
  }

  function buildColorPicker() {
    if (cpPresets) {
      cpPresets.innerHTML = '';
      for (const preset of COLOR_PRESETS) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'cp-preset';
        b.dataset.hex = preset.hex;
        b.style.setProperty('--c', preset.hex);
        b.title = `${preset.name} (${preset.hex})`;
        b.setAttribute('aria-label', `${preset.name} (${preset.hex})`);
        b.setAttribute('aria-pressed', 'false');
        b.addEventListener('click', () => applyPickerHex(preset.hex));
        cpPresets.appendChild(b);
      }
    }
    bindColorSlider(cpField, 'field');
    bindColorSlider(cpHue, 'hue');
    if (cpHex) {
      cpHex.addEventListener('input', () => {
        // Apply live once a full 6-digit value is present; shorter values are
        // simply left alone so typing or pasting stays predictable.
        const hex = parsePickerHex(cpHex.value, false);
        if (!hex) return;
        pickerHex = hex;
        pickerHsv = hexToHsv(hex);
        setFloatSlotColor(hex);
      });
      cpHex.addEventListener('change', () => {
        const hex = parsePickerHex(cpHex.value, true);
        if (hex) {
          pickerHex = hex;
          pickerHsv = hexToHsv(hex);
          setFloatSlotColor(hex);
        }
        cpHex.value = pickerHex;
      });
      cpHex.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        e.stopPropagation();
        const hex = parsePickerHex(cpHex.value, true);
        if (hex) {
          pickerHex = hex;
          pickerHsv = hexToHsv(hex);
          setFloatSlotColor(hex);
          closeColorPicker();
        } else {
          cpHex.value = pickerHex;
          cpHex.select();
        }
      });
    }
    if (cpDone) cpDone.addEventListener('click', () => closeColorPicker());
  }

  // On entering Rotate & Focus, make the selected presentation slot the
  // active ink colour: keep the current colour if it is already one of the
  // three slots (selecting that slot), otherwise use the selected slot.
  function preparePresentationPalette() {
    const active = normalizeHex(activeColor());
    let match = -1;
    for (let i = 0; i < floatPalette.colors.length; i++) {
      if (normalizeHex(floatPalette.colors[i]) === active) {
        match = i;
        break;
      }
    }
    if (match >= 0) floatPalette.slot = match;
    const target = normalizeHex(floatPalette.colors[floatPalette.slot]);
    saveFloatPalette();
    if (state.pdfDoc && normalizeHex(state.colors[activeInkTool()]) !== target) {
      state.colors[activeInkTool()] = target;
      syncColorUI();
      syncSizeUI();
      applyCursor();
    } else {
      syncFloatColorUI();
    }
  }

  // Presentation rail per-tool size dropdowns (pen, fineliner, eraser). Only
  // the active tool opens its dropdown, toggled by tapping it again; the panel
  // is a child of the rotated rail so it turns 90° and matches the page text.
  function floatMenuFor(tool) {
    return floatToolMenus.find((m) => m.dataset.floatMenu === tool) || null;
  }

  function syncFloatToolMenuUI() {
    const busy = state.loading || state.exporting;
    for (const wrap of floatToolWraps) {
      const tool = wrap.dataset.floatToolWrap;
      const menu = wrap.querySelector('.float-tool-menu');
      const btn = wrap.querySelector('.float-tool');
      const open = !!menu && state.presentation && floatMenuTool === tool;
      wrap.classList.toggle('is-open', open);
      if (menu) menu.hidden = !open;
      if (btn && menu) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (!menu) continue;
      const cfg = TOOL_CONFIG[tool];
      const size = state.sizes[tool];
      const slider = wrap.querySelector('.float-tool-menu-slider');
      const valueEl = wrap.querySelector('.float-tool-menu-value');
      if (slider) {
        slider.min = String(cfg.min);
        slider.max = String(cfg.max);
        slider.step = String(cfg.step);
        slider.value = String(size);
        slider.disabled = !state.pdfDoc || busy;
        slider.setAttribute('aria-valuetext', `${formatNumber(size)} ${cfg.unit}`);
      }
      if (valueEl) valueEl.textContent = `${formatNumber(size)} ${cfg.unit}`;
    }
  }

  function closeFloatToolMenu() {
    if (!floatMenuTool) return;
    floatMenuTool = null;
    syncFloatToolMenuUI();
  }

  function toggleFloatToolMenu(tool) {
    if (!floatMenuFor(tool)) return;
    const next = floatMenuTool === tool ? null : tool;
    if (next) closeColorPicker({ restoreFocus: false });
    floatMenuTool = next;
    syncFloatToolMenuUI();
  }

  function syncSizeUI() {
    const tool = state.tool;
    const cfg = TOOL_CONFIG[tool];
    const size = state.sizes[tool];
    sizeValue.textContent = `${formatNumber(size)} ${cfg.unit}`;
    syncFloatToolMenuUI();
    if (state.presentation) layoutFloatBar();

    const dotSize =
      tool === 'eraser'
        ? clamp(4 + (size / cfg.max) * 16, 6, 20)
        : clamp(3 + (size / cfg.max) * 15, 3, 20);
    sizeDot.style.width = `${dotSize}px`;
    sizeDot.style.height = `${dotSize}px`;
    if (tool === 'eraser') {
      sizeDot.style.background = 'transparent';
      sizeDot.style.border = '2px solid #cbd5e1';
      sizeDot.style.boxSizing = 'border-box';
    } else {
      sizeDot.style.background = activeColor();
      sizeDot.style.border = 'none';
    }
  }

  // ---------------------------------------------------------------------
  // Per-tool settings (thickness, stabilisation, gestures)
  // ---------------------------------------------------------------------

  function loadFloatPalette() {
    let parsed = null;
    try {
      parsed = JSON.parse(localStorage.getItem(FLOAT_PALETTE_KEY) || 'null');
    } catch (_) {
      parsed = null;
    }
    if (!parsed || typeof parsed !== 'object') return;
    if (Array.isArray(parsed.colors)) {
      for (let i = 0; i < floatPalette.colors.length; i++) {
        const raw = parsed.colors[i];
        if (typeof raw === 'string' && /^#[0-9a-f]{6}$/i.test(raw.trim())) {
          floatPalette.colors[i] = raw.trim().toLowerCase();
        }
      }
    }
    const slot = Number(parsed.slot);
    if (Number.isInteger(slot) && slot >= 0 && slot < floatPalette.colors.length) floatPalette.slot = slot;
  }

  function saveFloatPalette() {
    try {
      localStorage.setItem(
        FLOAT_PALETTE_KEY,
        JSON.stringify({ colors: floatPalette.colors.slice(), slot: floatPalette.slot })
      );
    } catch (_) {}
  }

  function loadToolSettings() {
    let parsed = null;
    try {
      parsed = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
    } catch (_) {
      parsed = null;
    }
    if (!parsed || typeof parsed !== 'object') return;
    if (parsed.stabilization && typeof parsed.stabilization === 'object') {
      for (const tool of Object.keys(state.stabilization)) {
        const v = Number(parsed.stabilization[tool]);
        if (isFinite(v)) state.stabilization[tool] = clamp(Math.round(v), 0, 100);
      }
    }
    if (parsed.gestures && typeof parsed.gestures === 'object') {
      for (const tool of Object.keys(state.gestures)) {
        const g = parsed.gestures[tool];
        if (!g || typeof g !== 'object') continue;
        if (typeof g.holdShape === 'boolean') state.gestures[tool].holdShape = g.holdShape;
        if (typeof g.scribbleErase === 'boolean') state.gestures[tool].scribbleErase = g.scribbleErase;
      }
    }
    if (parsed.sizes && typeof parsed.sizes === 'object') {
      for (const tool of Object.keys(state.sizes)) {
        const cfg = TOOL_CONFIG[tool];
        const v = Number(parsed.sizes[tool]);
        if (cfg && isFinite(v)) state.sizes[tool] = Number(clamp(v, cfg.min, cfg.max).toFixed(2));
      }
    }
  }

  function saveToolSettings() {
    try {
      localStorage.setItem(
        SETTINGS_KEY,
        JSON.stringify({
          stabilization: state.stabilization,
          gestures: state.gestures,
          sizes: state.sizes,
        })
      );
    } catch (_) {}
  }

  function syncSettingsUI() {
    const tool = state.tool;
    const cfg = TOOL_CONFIG[tool];
    const hasDoc = !!state.pdfDoc;
    const busy = state.loading || state.exporting;
    if (btnSize) {
      btnSize.disabled = !hasDoc || busy;
      btnSize.classList.toggle('is-active', state.settingsOpen);
      btnSize.setAttribute('aria-pressed', state.settingsOpen ? 'true' : 'false');
      btnSize.setAttribute('aria-expanded', state.settingsOpen ? 'true' : 'false');
    }
    settingsPanel.hidden = !(state.settingsOpen && hasDoc);
    if (!hasDoc || !cfg) return;
    settingsTitle.textContent = `${cfg.label} settings`;
    const size = state.sizes[tool];
    settingThickness.min = String(cfg.min);
    settingThickness.max = String(cfg.max);
    settingThickness.step = String(cfg.step);
    settingThickness.value = String(size);
    settingThicknessValue.textContent = `${formatNumber(size)} ${cfg.unit}`;
    const showStab = STABILIZATION_TOOLS.includes(tool);
    settingStabRow.hidden = !showStab;
    if (showStab) {
      const v = state.stabilization[tool] || 0;
      settingStab.value = String(v);
      settingStabValue.textContent = `${v}%`;
    }
    const showGestures = GESTURE_TOOLS.includes(tool);
    settingGestures.hidden = !showGestures;
    if (showGestures) {
      settingHoldShape.checked = !!state.gestures[tool].holdShape;
      settingScribbleErase.checked = !!state.gestures[tool].scribbleErase;
    }
    settingEmpty.hidden = tool !== 'eraser';
  }

  function setSettingsOpen(open) {
    const next = !!open && !!state.pdfDoc && !(state.loading || state.exporting);
    if (next) {
      closeColorPicker({ restoreFocus: false });
      closePagesMenu();
      if (designPanelOpen) closeDesignPanel();
    }
    state.settingsOpen = next;
    syncSettingsUI();
    if (next) {
      closeZoomMenu();
      anchorPopover(settingsPanel, btnSize, { gap: 7 });
    }
  }

  function toggleSettings() {
    setSettingsOpen(!state.settingsOpen);
  }

  function setStabilization(tool, value) {
    if (!(tool in state.stabilization)) return;
    state.stabilization[tool] = clamp(Math.round(Number(value) || 0), 0, 100);
    saveToolSettings();
    syncSettingsUI();
  }

  function setGesture(tool, name, enabled) {
    if (!state.gestures[tool] || !(name in state.gestures[tool])) return;
    state.gestures[tool][name] = !!enabled;
    saveToolSettings();
    syncSettingsUI();
  }

  function syncZoomUI() {
    const pct = `${Math.round(state.zoom * 100)}%`;
    zoomLabel.textContent = pct;
    if (floatZoomValue) floatZoomValue.textContent = pct;
    const rot = isRotatedView();
    // In the rotated view both fit commands show the whole sheet, so the rail
    // button reads as active for either fit kind while a fit is engaged.
    if (floatFitPage) {
      const active = state.fitMode && (rot || state.fitKind === 'page');
      floatFitPage.classList.toggle('is-active', active);
    }
    if (state.presentation) layoutFloatBar();
    if (zoomMenuOpen) syncZoomMenuUI();
  }

  function syncHistoryUI() {
    const busy = state.loading || state.exporting;
    const hasDoc = !!state.pdfDoc;
    const undoOff = !hasDoc || busy || !!live || state.undoStack.length === 0;
    const redoOff = !hasDoc || busy || !!live || state.redoStack.length === 0;
    btnUndo.disabled = undoOff;
    btnRedo.disabled = redoOff;
    if (floatUndo) floatUndo.disabled = undoOff;
    if (floatRedo) floatRedo.disabled = redoOff;
  }

  function syncDirtyUI() {
    const dirty = isDirtyNow();
    const changed = dirty !== state.dirty;
    state.dirty = dirty;
    dirtyDot.hidden = !dirty;
    if (window.api && typeof window.api.setDirty === 'function') window.api.setDirty(dirty, !!state.item);
    if (changed) updateFileInfo();
    if (dirty && state.item && !state.loading && !state.itemConflict) scheduleAutosave();
  }

  function updateStatusHint() {
    if (!state.pdfDoc) {
      toolHint.textContent = 'Open a PDF or create a notebook to begin';
      return;
    }
    toolHint.textContent = TOOL_CONFIG[state.tool].hint;
  }

  function updatePageIndicator() {
    if (!state.pdfDoc || !state.pages.length) {
      pageIndicator.textContent = 'Library';
      setActiveThumb(0, false);
      return;
    }
    const vr = viewer.getBoundingClientRect();
    const rotated = isRotatedView();
    const referenceY = vr.top + viewer.clientHeight * 0.42;
    const usableW = rotated ? Math.max(1, viewer.clientWidth - PRESENT_RAIL_WIDTH) : viewer.clientWidth;
    const referenceX = vr.left + usableW * 0.5;
    let best = state.pages[0];
    let bestDist = Infinity;
    for (const page of state.pages) {
      if (!page.wrapper) continue;
      const r = page.wrapper.getBoundingClientRect();
      let dist = 0;
      if (rotated) {
        // Pages are laid out horizontally when the view is rotated 90°.
        if (referenceX < r.left) dist = r.left - referenceX;
        else if (referenceX > r.right) dist = referenceX - r.right;
      } else if (referenceY < r.top) dist = r.top - referenceY;
      else if (referenceY > r.bottom) dist = referenceY - r.bottom;
      if (dist < bestDist) {
        bestDist = dist;
        best = page;
        if (dist === 0) break;
      }
    }
    pageIndicator.textContent = `Page ${best.num} of ${state.numPages}`;
    if (best.num !== state.currentPage) {
      state.currentPage = best.num;
    }
    setActiveThumb(best.num, true);
  }

  function refreshChrome() {
    const hasDoc = !!state.pdfDoc;
    const busy = state.loading || state.exporting;
    const controlsEnabled = hasDoc && !busy;

    document.body.classList.toggle('has-document', hasDoc);

    for (const btn of toolButtons) btn.disabled = !controlsEnabled;
    for (const btn of colorSlotButtons) btn.disabled = !controlsEnabled;
    colorInput.disabled = !controlsEnabled;
    customSwatch.disabled = !controlsEnabled;
    customSwatch.classList.toggle('is-disabled', !controlsEnabled);
    if (!controlsEnabled) closeColorPicker({ restoreFocus: false });
    if (btnSize) btnSize.disabled = !controlsEnabled;

    btnOpenHome.disabled = busy;
    btnNewNotebook.disabled = busy;
    btnHome.disabled = busy;
    btnExport.disabled = !hasDoc || busy;
    exportLabel.textContent = state.exporting ? 'Exporting…' : 'Export PDF';
    fileKindEl.hidden = !(hasDoc && state.isNotebook);

    btnSidebar.disabled = !hasDoc || busy;
    btnSidebarCollapse.disabled = !hasDoc || busy;
    btnAddPage.hidden = !(hasDoc && state.isNotebook);
    btnAddPage.disabled = busy;

    btnZoomIn.disabled = !controlsEnabled;
    btnZoomOut.disabled = !controlsEnabled;
    if (btnZoomMenu) btnZoomMenu.disabled = !controlsEnabled;
    if (btnPages) btnPages.disabled = !controlsEnabled || !!state.presentation;
    if (btnPresent) btnPresent.disabled = !controlsEnabled;
    if (!controlsEnabled || state.presentation) {
      if (pagesMenuOpen) closePagesMenu();
    }
    syncPagesMenuUI();
    for (const slider of floatSizeSliders) slider.disabled = !controlsEnabled;
    if (floatZoomOut) floatZoomOut.disabled = !controlsEnabled;
    if (floatZoomIn) floatZoomIn.disabled = !controlsEnabled;
    if (floatFitPage) floatFitPage.disabled = !controlsEnabled;
    for (const btn of floatSwatchButtons) btn.disabled = !controlsEnabled;
    if (floatColorInput) floatColorInput.disabled = !controlsEnabled;
    if (floatCustomSwatch) {
      floatCustomSwatch.disabled = !controlsEnabled;
      floatCustomSwatch.classList.toggle('is-disabled', !controlsEnabled);
    }
    if (floatExit) floatExit.disabled = false;

    syncShapeUI();
    syncSettingsUI();
    syncHistoryUI();
    syncZoomUI();
    syncViewModeUI();
    updateFileInfo();
    updateStatusHint();
  }

  function showLoading(show, text) {
    loadingEl.hidden = !show;
    if (text) loadingText.textContent = text;
  }

  function toast(message, type = 'info', durationMs = 3200) {
    clearTimeout(toastTimer);
    clearTimeout(toastHideTimer);
    toastEl.textContent = message;
    toastEl.className = `toast ${type}`;
    // Force a style flush so the transition plays even on rapid repeated toasts.
    void toastEl.offsetWidth;
    toastEl.classList.add('show');
    toastTimer = setTimeout(() => {
      toastEl.classList.remove('show');
    }, durationMs);
  }

  // In-app confirmation dialog (returns a Promise<boolean>). Avoids native
  // window.confirm(), which blocks the renderer and cannot be styled.
  function confirmDialog({ title, message, confirmLabel = 'Confirm', cancelLabel = 'Cancel' }) {
    if (confirmResolver) closeConfirm(false);
    return new Promise((resolve) => {
      confirmResolver = resolve;
      confirmReturnFocus = document.activeElement;
      confirmTitle.textContent = title;
      confirmMessage.textContent = message;
      confirmOk.textContent = confirmLabel;
      confirmCancel.textContent = cancelLabel;
      confirmOverlay.hidden = false;
      // Focus Cancel by default so a stray Enter/Space never discards work.
      try {
        confirmCancel.focus({ preventScroll: true });
      } catch (_) {}
    });
  }

  function closeConfirm(result) {
    if (!confirmResolver) return;
    const resolve = confirmResolver;
    confirmResolver = null;
    confirmOverlay.hidden = true;
    const target = confirmReturnFocus;
    confirmReturnFocus = null;
    if (target && typeof target.focus === 'function' && document.contains(target)) {
      try {
        target.focus({ preventScroll: true });
      } catch (_) {}
    }
    resolve(!!result);
  }

  function setControlsBusy() {
    refreshChrome();
  }

  // ---------------------------------------------------------------------
  // Stroke geometry + rendering
  // ---------------------------------------------------------------------

  function distSq(ax, ay, bx, by) {
    const dx = ax - bx;
    const dy = ay - by;
    return dx * dx + dy * dy;
  }

  function distToSegmentSq(px, py, ax, ay, bx, by) {
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    let t = lenSq ? ((px - ax) * dx + (py - ay) * dy) / lenSq : 0;
    t = clamp(t, 0, 1);
    const cx = ax + t * dx;
    const cy = ay + t * dy;
    return distSq(px, py, cx, cy);
  }

  function widthFactorAt(stroke, pt) {
    if (stroke.tool !== 'pen') return 1;
    return pressureFactor(pt.p);
  }

  function tracePolyline(ctx, pts, sx, sy, closed) {
    if (!pts.length) return;
    ctx.moveTo(pts[0].x * sx, pts[0].y * sy);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x * sx, pts[i].y * sy);
    if (closed) ctx.closePath();
  }

  // Cache variable-width ribbon outlines built in canvas pixel space. Strokes
  // are immutable once committed, so redrawing a page (or its thumbnail) can
  // reuse the polygon instead of rebuilding it for every stroke on every frame.
  const ribbonCache = new WeakMap();

  function penRibbonOutline(stroke, sx, sy) {
    const key = `${sx.toFixed(3)}x${sy.toFixed(3)}`;
    // Only cache immutable strokes. Live previews and in-progress strokes are
    // still growing (their point array is replaced on commit), so caching an
    // early outline would draw a stale dot/stub after the pointer is lifted.
    const cacheable = !stroke.livePreview;
    const cached = cacheable ? ribbonCache.get(stroke) : null;
    if (cached && cached.key === key && cached.points === stroke.points) return cached.outline;
    const pts = stroke.points;
    const n = pts.length;
    const scaled = new Array(n);
    const halfWidths = new Array(n);
    const scale = (sx + sy) / 2;
    for (let i = 0; i < n; i++) {
      const p = pts[i];
      scaled[i] = { x: p.x * sx, y: p.y * sy };
      halfWidths[i] = Math.max(0.12, (stroke.width * widthFactorAt(stroke, p) * scale) / 2);
    }
    const outline = Geometry.buildRibbonOutline(scaled, halfWidths);
    if (cacheable) ribbonCache.set(stroke, { key, points: pts, outline });
    return outline;
  }

  function renderStroke(ctx, stroke, sx, sy) {
    const pts = stroke.points;
    if (!pts || !pts.length) return;
    const scale = (sx + sy) / 2;
    const baseAlpha = stroke.opacity == null ? 1 : stroke.opacity;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = stroke.color;
    ctx.fillStyle = stroke.color;
    ctx.globalAlpha = baseAlpha;
    ctx.globalCompositeOperation = 'source-over';

    if (stroke.tool === 'shape') {
      const lw = Math.max(0.35, stroke.width * scale);
      if (stroke.fill && stroke.fillPaths && stroke.fillPaths.length) {
        ctx.save();
        ctx.globalAlpha = baseAlpha * SHAPE_FILL_OPACITY;
        for (const poly of stroke.fillPaths) {
          if (!poly || poly.length < 3) continue;
          ctx.beginPath();
          tracePolyline(ctx, poly, sx, sy, true);
          ctx.fill();
        }
        ctx.restore();
      }
      ctx.lineWidth = lw;
      for (const path of stroke.linePaths || []) {
        if (!path.points || !path.points.length) continue;
        if (path.points.length === 1 && !path.closed) {
          ctx.beginPath();
          ctx.arc(path.points[0].x * sx, path.points[0].y * sy, lw / 2, 0, Math.PI * 2);
          ctx.fill();
          continue;
        }
        ctx.beginPath();
        tracePolyline(ctx, path.points, sx, sy, !!path.closed);
        ctx.stroke();
      }
      ctx.restore();
      return;
    }

    if (pts.length === 1) {
      const w = stroke.width * widthFactorAt(stroke, pts[0]) * scale;
      ctx.beginPath();
      ctx.arc(pts[0].x * sx, pts[0].y * sy, Math.max(0.4, w / 2), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      return;
    }

    if (stroke.tool === 'highlighter' || stroke.tool === 'fineliner') {
      ctx.lineWidth = Math.max(0.4, stroke.width * scale);
      ctx.beginPath();
      ctx.moveTo(pts[0].x * sx, pts[0].y * sy);
      if (pts.length === 2) {
        ctx.lineTo(pts[1].x * sx, pts[1].y * sy);
      } else {
        for (let i = 1; i < pts.length - 1; i++) {
          const p = pts[i];
          const n = pts[i + 1];
          const mx = ((p.x + n.x) / 2) * sx;
          const my = ((p.y + n.y) / 2) * sy;
          ctx.quadraticCurveTo(p.x * sx, p.y * sy, mx, my);
        }
        const last = pts[pts.length - 1];
        ctx.lineTo(last.x * sx, last.y * sy);
      }
      ctx.stroke();
    } else {
      // Pen: fill one smooth variable-width ribbon polygon (round caps and
      // joins). This is scale-independent: no segment beads, seams or angular
      // artifacts at any zoom level, and it is far faster than stroking each
      // segment individually.
      const outline = penRibbonOutline(stroke, sx, sy);
      if (outline && outline.length >= 3) {
        ctx.beginPath();
        tracePolyline(ctx, outline, 1, 1, true);
        ctx.fill('nonzero');
      } else {
        // Degenerate fallback (should be rare): a round dot at the first point.
        const a = pts[0];
        const w = Math.max(0.4, stroke.width * widthFactorAt(stroke, a) * scale);
        ctx.beginPath();
        ctx.arc(a.x * sx, a.y * sy, w / 2, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
  }

  function strokeHitTest(stroke, pt, radius) {
    const pts = stroke.points;
    if (stroke.tool === 'shape') {
      const reach = radius + stroke.width / 2;
      const r2 = reach * reach;
      for (const path of stroke.linePaths || []) {
        const pp = path.points || [];
        if (!pp.length) continue;
        if (pp.length === 1) {
          if (distSq(pt.x, pt.y, pp[0].x, pp[0].y) <= r2) return true;
          continue;
        }
        const n = path.closed ? pp.length : pp.length - 1;
        for (let i = 0; i < n; i++) {
          const a = pp[i];
          const b = pp[(i + 1) % pp.length];
          if (distToSegmentSq(pt.x, pt.y, a.x, a.y, b.x, b.y) <= r2) return true;
        }
      }
      if (stroke.fill) {
        for (const poly of stroke.fillPaths || []) {
          if (poly.length >= 3 && Geometry.pointInPolygon(pt, poly)) return true;
        }
      }
      return false;
    }
    const reach = radius + stroke.width / 2;
    const r2 = reach * reach;
    if (!pts || !pts.length) return false;
    if (pts.length === 1) return distSq(pt.x, pt.y, pts[0].x, pts[0].y) <= r2;
    for (let i = 1; i < pts.length; i++) {
      if (distToSegmentSq(pt.x, pt.y, pts[i - 1].x, pts[i - 1].y, pts[i].x, pts[i].y) <= r2) return true;
    }
    return false;
  }

  function simplifyPolyline(points, tolerance) {
    if (points.length <= 2) return points.slice();
    const sqTol = tolerance * tolerance;
    const keep = new Uint8Array(points.length);
    keep[0] = 1;
    keep[points.length - 1] = 1;
    const stack = [[0, points.length - 1]];
    while (stack.length) {
      const range = stack.pop();
      const first = range[0];
      const last = range[1];
      let maxSq = 0;
      let index = -1;
      const a = points[first];
      const b = points[last];
      for (let i = first + 1; i < last; i++) {
        const d = distToSegmentSq(points[i].x, points[i].y, a.x, a.y, b.x, b.y);
        if (d > maxSq) {
          maxSq = d;
          index = i;
        }
      }
      if (maxSq > sqTol && index !== -1) {
        keep[index] = 1;
        stack.push([first, index], [index, last]);
      }
    }
    const out = [];
    for (let i = 0; i < points.length; i++) {
      if (keep[i]) out.push(points[i]);
    }
    return out;
  }

  // Builds a single closed outline polygon (round caps, miter-limited joins)
  // around a highlight stroke. Points are in PDF user space (y up).
  function buildHighlightOutline(pts, halfWidth) {
    const n = pts.length;
    if (n < 2) return null;
    const r = halfWidth;
    const dirs = [];
    for (let i = 0; i < n; i++) {
      const a = pts[Math.max(0, i - 1)];
      const b = pts[Math.min(n - 1, i + 1)];
      let dx = b.x - a.x;
      let dy = b.y - a.y;
      const len = Math.hypot(dx, dy) || 1;
      dirs.push({ x: dx / len, y: dy / len });
    }
    const left = [];
    const right = [];
    for (let i = 0; i < n; i++) {
      const t = dirs[i];
      const nx = -t.y;
      const ny = t.x;
      let m = 1;
      if (i > 0 && i < n - 1) {
        const prev = dirs[i - 1];
        const dot = clamp(prev.x * t.x + prev.y * t.y, -1, 1);
        const cosHalf = Math.sqrt(Math.max(0.25, (1 + dot) / 2));
        m = Math.min(1.6, 1 / cosHalf);
      }
      left.push({ x: pts[i].x + nx * r * m, y: pts[i].y + ny * r * m });
      right.push({ x: pts[i].x - nx * r * m, y: pts[i].y - ny * r * m });
    }

    const poly = [];
    const arcSteps = 6;

    // Start cap: left normal -> behind -> right normal.
    const t0 = Math.atan2(dirs[0].y, dirs[0].x);
    for (let k = 0; k <= arcSteps; k++) {
      const ang = t0 + Math.PI / 2 + (Math.PI * k) / arcSteps;
      poly.push({ x: pts[0].x + Math.cos(ang) * r, y: pts[0].y + Math.sin(ang) * r });
    }
    // Right side, start -> end (index 0 is already part of the start cap).
    for (let i = 1; i < n; i++) poly.push(right[i]);
    // End cap: right normal -> forward -> left normal.
    const tn = Math.atan2(dirs[n - 1].y, dirs[n - 1].x);
    for (let k = 1; k <= arcSteps; k++) {
      const ang = tn - Math.PI / 2 + (Math.PI * k) / arcSteps;
      poly.push({ x: pts[n - 1].x + Math.cos(ang) * r, y: pts[n - 1].y + Math.sin(ang) * r });
    }
    // Left side, end -> start.
    for (let i = n - 2; i >= 1; i--) poly.push(left[i]);
    return poly;
  }

  // ---------------------------------------------------------------------
  // Undo / redo / clear page
  // ---------------------------------------------------------------------

  function pushUndo(action) {
    state.undoStack.push(action);
    state.redoStack.length = 0;
    if (action && action.page != null) markInkDirty(action.page);
    syncDirtyUI();
    syncHistoryUI();
  }

  function applyAction(action, direction) {
    const page = getPage(action.page);
    if (!page) return;
    if (action.type === 'add') {
      if (direction === 'undo') {
        const idx = page.strokes.indexOf(action.stroke);
        if (idx !== -1) page.strokes.splice(idx, 1);
      } else if (!page.strokes.includes(action.stroke)) {
        page.strokes.push(action.stroke);
      }
    } else if (action.type === 'erase') {
      if (direction === 'undo') {
        if (!page.strokes.includes(action.stroke)) {
          const idx = Math.min(action.index, page.strokes.length);
          page.strokes.splice(idx, 0, action.stroke);
        }
      } else {
        const idx = page.strokes.indexOf(action.stroke);
        if (idx !== -1) page.strokes.splice(idx, 1);
      }
    } else if (action.type === 'eraseMany') {
      if (direction === 'undo') {
        const items = action.removed.slice().sort((a, b) => a.index - b.index);
        for (const item of items) {
          if (!page.strokes.includes(item.stroke)) {
            const idx = Math.min(item.index, page.strokes.length);
            page.strokes.splice(idx, 0, item.stroke);
          }
        }
      } else {
        for (const item of action.removed) {
          const idx = page.strokes.indexOf(item.stroke);
          if (idx !== -1) page.strokes.splice(idx, 1);
        }
      }
    } else if (action.type === 'clear') {
      page.strokes = direction === 'undo' ? action.strokes.slice() : [];
    }
    markInkDirty(page);
    requestRedraw(page);
    scheduleThumbRefresh(page.num);
  }

  function undo() {
    if (live || state.loading || state.exporting) return;
    const action = state.undoStack.pop();
    if (!action) return;
    applyAction(action, 'undo');
    state.redoStack.push(action);
    syncDirtyUI();
    syncHistoryUI();
  }

  function redo() {
    if (live || state.loading || state.exporting) return;
    const action = state.redoStack.pop();
    if (!action) return;
    applyAction(action, 'redo');
    state.undoStack.push(action);
    syncDirtyUI();
    syncHistoryUI();
  }

  async function clearCurrentPage() {
    if (live || state.loading || state.exporting) return false;
    let page = getPage(state.currentPage);
    if (!page || !page.strokes.length) return false;
    const ok = await confirmDialog({
      title: `Clear annotations on page ${page.num}?`,
      message: `All ${page.strokes.length} annotation${page.strokes.length === 1 ? '' : 's'} on this page will be removed. You can still bring them back with Undo.`,
      confirmLabel: 'Clear page',
    });
    if (!ok) return false;
    if (live || state.loading || state.exporting) return false;
    page = getPage(page.num);
    if (!page || !page.strokes.length) return false;
    pushUndo({ type: 'clear', page: page.num, strokes: page.strokes.slice() });
    page.strokes = [];
    redrawPageNow(page);
    scheduleThumbRefresh(page.num);
    syncHistoryUI();
    return true;
  }

  // ---------------------------------------------------------------------
  // Sidebar page thumbnails (lazy rendered, collapsible)
  // ---------------------------------------------------------------------

  function applySidebarState() {
    document.body.classList.toggle('sidebar-collapsed', state.sidebarCollapsed);
    btnSidebar.classList.toggle('is-active', !state.sidebarCollapsed);
    btnSidebar.setAttribute('aria-pressed', state.sidebarCollapsed ? 'false' : 'true');
    try {
      localStorage.setItem(SIDEBAR_KEY, state.sidebarCollapsed ? '1' : '0');
    } catch (_) {}
  }

  function setSidebarCollapsed(collapsed) {
    state.sidebarCollapsed = !!collapsed;
    applySidebarState();
  }

  function toggleSidebar() {
    if (!state.pdfDoc) return;
    setSidebarCollapsed(!state.sidebarCollapsed);
  }

  function setActiveThumb(num, reveal) {
    let activeEl = null;
    for (const [n, rec] of thumbEls) {
      const on = n === num;
      rec.btn.classList.toggle('is-active', on);
      if (on) {
        activeEl = rec.btn;
        rec.btn.setAttribute('aria-current', 'page');
      } else {
        rec.btn.removeAttribute('aria-current');
      }
    }
    if (activeEl && reveal) revealThumb(activeEl);
  }

  function revealThumb(el) {
    const er = el.getBoundingClientRect();
    const lr = thumbList.getBoundingClientRect();
    if (!lr.height) return;
    if (er.top < lr.top) thumbList.scrollTop -= lr.top - er.top + 10;
    else if (er.bottom > lr.bottom) thumbList.scrollTop += er.bottom - lr.bottom + 10;
  }

  function releaseCanvas(canvas) {
    if (!canvas) return;
    try {
      canvas.width = 0;
      canvas.height = 0;
    } catch (_) {}
  }

  function clearThumbBaseCache() {
    for (const entry of thumbBaseCache.values()) {
      if (entry && entry.canvas) releaseCanvas(entry.canvas);
    }
    thumbBaseCache.clear();
  }

  function drawInkOnThumb(ctx, page, w, h) {
    if (!page.strokes.length) return;
    const sx = w / page.pdfWidth;
    const sy = h / page.pdfHeight;
    for (const stroke of page.strokes) renderStroke(ctx, stroke, sx, sy);
  }

  function enqueueThumb(page, btn, canvas, gen) {
    if (thumbQueue.some((t) => t.page === page && t.gen === gen)) return;
    thumbQueue.push({ page, btn, canvas, gen });
    pumpThumbQueue();
  }

  async function pumpThumbQueue() {
    if (thumbPumpRunning) return;
    thumbPumpRunning = true;
    try {
      while (thumbQueue.length) {
        while (live) await new Promise((resolve) => setTimeout(resolve, 60));
        const task = thumbQueue.shift();
        if (task.gen !== thumbGeneration || !task.canvas.isConnected) continue;
        // Avoid rendering the same PDF page on two canvases at once (pdf.js
        // keeps per-page render state); wait for a main-canvas render to end.
        let waited = 0;
        while (task.gen === thumbGeneration && task.page.renderTask && waited < 4000) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          waited += 50;
        }
        if (task.gen !== thumbGeneration || !task.canvas.isConnected) continue;
        await renderThumbTask(task);
      }
    } finally {
      thumbPumpRunning = false;
      if (thumbQueue.length) pumpThumbQueue();
    }
  }

  async function renderBaseThumb(page, gen) {
    const baseVp = page.pageProxy.getViewport({ scale: 1 });
    const scale = THUMB_WIDTH / Math.max(1, baseVp.width);
    const w = Math.max(1, Math.round(baseVp.width * scale));
    const h = Math.max(1, Math.round(baseVp.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    const vp = page.pageProxy.getViewport({ scale });
    // Avoid rendering the same PDF page on two canvases at once (pdf.js
    // keeps per-page render state); wait for a main-canvas render to end.
    let waited = 0;
    while (page.renderTask && waited < 4000) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      waited += 40;
    }
    if (gen != null && gen !== thumbGeneration) {
      releaseCanvas(canvas);
      return null;
    }
    if (!page.pageProxy) {
      releaseCanvas(canvas);
      return null;
    }
    await page.pageProxy.render({ canvasContext: ctx, viewport: vp, background: '#ffffff' }).promise;
    return canvas;
  }

  async function renderThumbTask(task) {
    const { page, btn, canvas, gen } = task;
    if (!page.pageProxy || gen !== thumbGeneration) return;
    try {
      const baseVp = page.pageProxy.getViewport({ scale: 1 });
      const scale = THUMB_WIDTH / Math.max(1, baseVp.width);
      const w = Math.max(1, Math.round(baseVp.width * scale));
      const h = Math.max(1, Math.round(baseVp.height * scale));
      const ctx = canvas.getContext('2d');
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      let entry = thumbBaseCache.get(page.num);
      if (!entry || !entry.canvas || entry.w !== w || entry.h !== h) {
        if (entry && entry.canvas) releaseCanvas(entry.canvas);
        thumbBaseCache.delete(page.num);
        const baseCanvas = await renderBaseThumb(page, gen);
        if (!baseCanvas) return;
        if (gen !== thumbGeneration) {
          releaseCanvas(baseCanvas);
          return;
        }
        entry = { canvas: baseCanvas, w, h };
      } else {
        // Touch for LRU ordering.
        thumbBaseCache.delete(page.num);
      }
      thumbBaseCache.set(page.num, entry);
      while (thumbBaseCache.size > THUMB_BASE_CACHE_MAX) {
        const oldest = thumbBaseCache.keys().next().value;
        const stale = thumbBaseCache.get(oldest);
        thumbBaseCache.delete(oldest);
        if (stale && stale.canvas) releaseCanvas(stale.canvas);
      }
      if (gen !== thumbGeneration || !canvas.isConnected) return;
      // Cheap path: reuse the cached page raster, then draw only the ink.
      ctx.drawImage(entry.canvas, 0, 0);
      drawInkOnThumb(ctx, page, w, h);
      btn.classList.add('is-ready');
    } catch (err) {
      if (!err || err.name !== 'RenderingCancelledException') {
        console.warn(`Thumbnail render failed for page ${page.num}`, err);
      }
    }
  }

  function setupThumbnails(pages) {
    thumbGeneration++;
    if (thumbObserver) {
      thumbObserver.disconnect();
      thumbObserver = null;
    }
    for (const id of thumbRefreshTimers.values()) clearTimeout(id);
    thumbRefreshTimers.clear();
    thumbQueue = [];
    for (const rec of thumbEls.values()) releaseCanvas(rec.canvas);
    thumbEls.clear();
    clearThumbBaseCache();
    thumbList.innerHTML = '';
    thumbList.scrollTop = 0;
    sidebarCount.textContent = String(pages.length);
    const gen = thumbGeneration;
    const observer = new IntersectionObserver(
      (entries) => {
        if (gen !== thumbGeneration) return;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const num = Number(entry.target.dataset.page);
          const rec = thumbEls.get(num);
          const page = getPage(num);
          if (!rec || !page) continue;
          observer.unobserve(entry.target);
          enqueueThumb(page, rec.btn, rec.canvas, gen);
        }
      },
      { root: thumbList, rootMargin: '500px 0px', threshold: 0 }
    );
    thumbObserver = observer;
    const frag = document.createDocumentFragment();
    for (const page of pages) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'thumb';
      btn.dataset.page = String(page.num);
      btn.title = `Go to page ${page.num}`;
      btn.setAttribute('aria-label', `Go to page ${page.num}`);
      const frame = document.createElement('span');
      frame.className = 'thumb-frame';
      const canvas = document.createElement('canvas');
      canvas.className = 'thumb-canvas';
      frame.appendChild(canvas);
      const numEl = document.createElement('span');
      numEl.className = 'thumb-num';
      numEl.textContent = String(page.num);
      const check = document.createElement('span');
      check.className = 'thumb-check';
      check.textContent = '✓';
      check.setAttribute('aria-hidden', 'true');
      btn.append(frame, numEl, check);
      btn.draggable = true;
      frag.appendChild(btn);
      thumbEls.set(page.num, { btn, canvas });
    }
    thumbList.appendChild(frag);
    for (const rec of thumbEls.values()) observer.observe(rec.btn);
    setActiveThumb(state.currentPage || 1, false);
  }

  function teardownThumbnails() {
    thumbGeneration++;
    if (thumbObserver) {
      thumbObserver.disconnect();
      thumbObserver = null;
    }
    for (const id of thumbRefreshTimers.values()) clearTimeout(id);
    thumbRefreshTimers.clear();
    thumbQueue = [];
    for (const rec of thumbEls.values()) releaseCanvas(rec.canvas);
    thumbEls.clear();
    clearThumbBaseCache();
    thumbList.innerHTML = '';
    sidebarCount.textContent = '';
  }

  function scheduleThumbRefresh(pageNum) {
    if (!thumbEls.has(pageNum)) return;
    clearTimeout(thumbRefreshTimers.get(pageNum));
    thumbRefreshTimers.set(
      pageNum,
      setTimeout(() => {
        thumbRefreshTimers.delete(pageNum);
        const rec = thumbEls.get(pageNum);
        const page = getPage(pageNum);
        if (!rec || !page || !rec.btn.classList.contains('is-ready')) return;
        enqueueThumb(page, rec.btn, rec.canvas, thumbGeneration);
      }, 280)
    );
  }

  function scrollToPageNumber(num) {
    const page = getPage(num);
    if (!page || !page.wrapper) return false;
    const vr = viewer.getBoundingClientRect();
    const r = page.wrapper.getBoundingClientRect();
    if (isRotatedView()) {
      // Pages run horizontally when rotated; centre the requested page in the
      // area to the left of the right-hand tool rail.
      const usableW = Math.max(1, viewer.clientWidth - PRESENT_RAIL_WIDTH);
      viewer.scrollLeft += r.left + r.width / 2 - (vr.left + usableW / 2);
      viewer.scrollTop += r.top + r.height / 2 - (vr.top + viewer.clientHeight / 2);
    } else {
      viewer.scrollTop += r.top - vr.top - 20;
    }
    updatePageIndicator();
    activateVisiblePages();
    return true;
  }

  // ---------------------------------------------------------------------
  // Live drawing (pointer events: mouse, pen tablet, touch)
  // ---------------------------------------------------------------------

  function eventToPagePoint(page, e, pressure) {
    const rect = page.overlay.getBoundingClientRect();
    const rw = rect.width || 1;
    const rh = rect.height || 1;
    let fx;
    let fy;
    if (isRotatedView()) {
      // The pages are rotated 90° clockwise by CSS, so the overlay's bounding
      // box is swapped: local x runs down the screen, local y runs right→left.
      fx = clamp((e.clientY - rect.top) / rh, 0, 1);
      fy = clamp((rect.right - e.clientX) / rw, 0, 1);
    } else {
      fx = clamp((e.clientX - rect.left) / rw, 0, 1);
      fy = clamp((e.clientY - rect.top) / rh, 0, 1);
    }
    const x = fx * page.pdfWidth;
    const y = fy * page.pdfHeight;
    const p = typeof pressure === 'number' ? pressure : eventPressure(e);
    return { x: round2(x), y: round2(y), p: round3(p) };
  }

  function stabilizationFor(tool) {
    if (!STABILIZATION_TOOLS.includes(tool)) return 0;
    const v = Number(state.stabilization[tool]);
    return isFinite(v) ? clamp(v, 0, 100) / 100 : 0;
  }

  // Pulls the pen position toward the raw pointer with an exponential lag
  // filter (stabilisation) so jitter and fast, angular samples are smoothed
  // out while drawing. `live.rawPoints` always keeps the untouched input for
  // gesture recognition (scribble / hold-to-snap).
  function pushLivePoint(page, e, fallbackType, preInfo) {
    const l = live;
    const stroke = l.stroke;
    const info = preInfo || eventPressureInfo(e, fallbackType);
    const raw = eventToPagePoint(page, e, info.p);
    const prevRaw = l.rawLast;
    const pts = stroke.points;
    const minDist = (l.tool === 'highlighter' ? 0.8 : l.tool === 'shape' ? 0.75 : 0.35) / state.zoom;
    if (prevRaw) {
      const dx = (raw.x - prevRaw.x) * state.zoom;
      const dy = (raw.y - prevRaw.y) * state.zoom;
      if (dx * dx + dy * dy < minDist * minDist) {
        if (info.real) l.realPressure = true;
        return false;
      }
    }
    if (l.tool === 'pen') {
      if (info.real) {
        l.realPressure = true;
      } else if (!l.realPressure) {
        // Synthetic pressure for mouse/touch: fast strokes get thinner.
        const now = typeof e.timeStamp === 'number' && e.timeStamp > 0 ? e.timeStamp : performance.now();
        if (prevRaw && l.lastTime != null) {
          const dt = Math.max(1, Math.min(90, now - l.lastTime));
          const dPx = Math.hypot((raw.x - prevRaw.x) * state.zoom, (raw.y - prevRaw.y) * state.zoom);
          const speed = dPx / dt;
          const target = clamp(0.92 - speed * 0.36, 0.28, 0.9);
          l.synthP = l.synthP == null ? target : l.synthP * 0.62 + target * 0.38;
          raw.p = round3(l.synthP);
        } else {
          l.synthP = 0.62;
          raw.p = 0.62;
        }
        l.lastTime = now;
      }
    } else if (info.real) {
      l.realPressure = true;
    }

    l.rawPoints.push(raw);
    l.rawLast = raw;

    const stab = stabilizationFor(l.tool);
    let out = raw;
    if (stab > 0 && l.stabPos) {
      // Less lag than before at the same stabilisation setting: the spline
      // smoothing on commit already removes jitter, so the live filter only
      // needs to take the edge off fast angular samples.
      const k = 1 - 0.7 * stab;
      const nx = l.stabPos.x + (raw.x - l.stabPos.x) * k;
      const ny = l.stabPos.y + (raw.y - l.stabPos.y) * k;
      const kp = Math.max(0.4, k);
      l.stabP = l.stabP + (raw.p - l.stabP) * kp;
      l.stabPos = { x: round2(nx), y: round2(ny) };
      out = { x: l.stabPos.x, y: l.stabPos.y, p: round3(l.stabP) };
    } else {
      l.stabPos = { x: raw.x, y: raw.y };
      l.stabP = raw.p;
    }

    const last = pts[pts.length - 1];
    if (last && last.x === out.x && last.y === out.y) {
      last.p = out.p;
      return false;
    }
    pts.push(out);
    return true;
  }

  // On pen-up, glide from the lagging stabilised position to the final raw
  // pointer position along a short exponential tail so the stroke ends where
  // the pen actually lifted.
  function flushStabilization(l) {
    if (!l || !l.stroke || !l.rawLast) return;
    if (!(stabilizationFor(l.tool) > 0)) return;
    const pts = l.stroke.points;
    const target = l.rawLast;
    let cx = l.stabPos ? l.stabPos.x : target.x;
    let cy = l.stabPos ? l.stabPos.y : target.y;
    let cp = l.stabP == null ? target.p : l.stabP;
    for (let i = 0; i < 20; i++) {
      const dx = target.x - cx;
      const dy = target.y - cy;
      if (Math.hypot(dx, dy) < 0.35) break;
      cx += dx * 0.42;
      cy += dy * 0.42;
      cp += (target.p - cp) * 0.5;
      pts.push({ x: round2(cx), y: round2(cy), p: round3(clamp(cp, 0.04, 1)) });
    }
    l.stabPos = { x: target.x, y: target.y };
    l.stabP = target.p;
  }

  function createLiveLayer(page) {
    const canvas = document.createElement('canvas');
    canvas.className = 'live-layer';
    canvas.width = page.overlay.width;
    canvas.height = page.overlay.height;
    canvas.style.width = page.overlay.style.width;
    canvas.style.height = page.overlay.style.height;
    page.wrapper.appendChild(canvas);
    return canvas;
  }

  // A smoothed copy of the in-progress stroke used only for the live preview.
  // The raw samples stay untouched on `live.stroke` until the pointer is
  // released (gesture detection and the final commit work on those).
  function livePreviewStroke(stroke) {
    if (!stroke) return stroke;
    if (!stroke.points || stroke.points.length < 3) {
      // Always hand the renderer a separate preview object so an early frame
      // can never populate the committed-stroke outline cache.
      return Object.assign({}, stroke, { points: stroke.points || [], livePreview: true });
    }
    const smoothed = Geometry.smoothStrokePoints(stroke.points, {
      spacing: SMOOTH_SPACING,
      maxSub: 48,
      maxPoints: 1400,
    });
    const preview = Object.assign({}, stroke, { points: smoothed, livePreview: true });
    if (stroke.tool === 'pen') applyPenTaper(preview);
    return preview;
  }

  function drawLiveStroke() {
    if (!live || !live.liveCanvas) return;
    const l = live;
    if (!l.stroke && !l.snappedShape) return;
    const canvas = l.liveCanvas;
    const page = l.page;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const stroke = l.snappedShape || livePreviewStroke(l.stroke);
    if (!stroke) return;
    renderStroke(ctx, stroke, canvas.width / page.pdfWidth, canvas.height / page.pdfHeight);
  }

  function scheduleLiveRender() {
    if (liveRaf) return;
    liveRaf = requestAnimationFrame(() => {
      liveRaf = 0;
      drawLiveStroke();
    });
  }

  // ---- Hold-to-snap indicator + timer ------------------------------------

  function createHoldRing(page) {
    const el = document.createElement('div');
    el.className = 'hold-ring';
    el.setAttribute('aria-hidden', 'true');
    const circ = HOLD_RING_CIRC.toFixed(2);
    el.innerHTML =
      `<svg viewBox="0 0 30 30"><circle class="hold-ring-track" cx="15" cy="15" r="11.5"/>` +
      `<circle class="hold-ring-progress" cx="15" cy="15" r="11.5" style="stroke-dasharray:${circ}px;stroke-dashoffset:${circ}px"/></svg>`;
    page.wrapper.appendChild(el);
    return el;
  }

  function positionHoldRing(l, pt) {
    if (!l || !l.ringEl || !pt) return;
    l.ringEl.style.left = `${(pt.x / l.page.pdfWidth) * 100}%`;
    l.ringEl.style.top = `${(pt.y / l.page.pdfHeight) * 100}%`;
  }

  function stopHoldAnimation(l) {
    if (!l) return;
    if (l.holdAnim) {
      try {
        l.holdAnim.cancel();
      } catch (_) {}
      l.holdAnim = null;
    }
    if (l.ringEl) {
      l.ringEl.classList.remove('is-visible');
      const prog = l.ringEl.querySelector('.hold-ring-progress');
      if (prog) prog.style.strokeDashoffset = `${HOLD_RING_CIRC.toFixed(2)}px`;
    }
  }

  function clearHoldTimers(l) {
    if (!l) return;
    if (l.holdTimer) {
      clearTimeout(l.holdTimer);
      l.holdTimer = 0;
    }
    if (l.holdShowTimer) {
      clearTimeout(l.holdShowTimer);
      l.holdShowTimer = 0;
    }
    stopHoldAnimation(l);
  }

  // (Re)start the draw-and-hold countdown. While the nib stays inside a
  // small jitter radius around the anchor, the active countdown and progress
  // ring are left alone: a resting stylus that keeps reporting sub-pixel
  // movement still snaps after HOLD_SNAP_MS instead of resetting forever.
  // Moving beyond the radius restarts the countdown at the new position.
  function armHold(l) {
    if (!l || live !== l) return;
    if (!GESTURE_TOOLS.includes(l.tool) || l.snappedShape || !l.ringEl) return;
    const g = state.gestures[l.tool];
    if (!g || !g.holdShape) return;
    const raw = l.rawLast;
    if (!raw) return;
    if (l.holdAnchor && l.holdTimer) {
      const dx = (raw.x - l.holdAnchor.x) * state.zoom;
      const dy = (raw.y - l.holdAnchor.y) * state.zoom;
      if (dx * dx + dy * dy <= HOLD_JITTER_PX * HOLD_JITTER_PX) return;
    }
    if (l.holdTimer) {
      clearTimeout(l.holdTimer);
      l.holdTimer = 0;
    }
    if (l.holdShowTimer) {
      clearTimeout(l.holdShowTimer);
      l.holdShowTimer = 0;
    }
    if (l.ringEl && l.ringEl.classList.contains('is-visible')) stopHoldAnimation(l);
    l.holdAnchor = { x: raw.x, y: raw.y };
    positionHoldRing(l, l.holdAnchor);
    l.holdShowTimer = setTimeout(() => {
      l.holdShowTimer = 0;
      if (live !== l || l.snappedShape || !l.ringEl) return;
      l.ringEl.classList.add('is-visible');
      const prog = l.ringEl.querySelector('.hold-ring-progress');
      if (prog && typeof prog.animate === 'function') {
        const circ = `${HOLD_RING_CIRC.toFixed(2)}px`;
        try {
          l.holdAnim = prog.animate([{ strokeDashoffset: circ }, { strokeDashoffset: '0px' }], {
            duration: Math.max(120, HOLD_SNAP_MS - HOLD_RING_DELAY),
            fill: 'forwards',
            easing: 'linear',
          });
        } catch (_) {
          l.holdAnim = null;
        }
      }
    }, HOLD_RING_DELAY);
    l.holdTimer = setTimeout(() => {
      l.holdTimer = 0;
      tryHoldSnap(l);
    }, HOLD_SNAP_MS);
  }

  function tryHoldSnap(l) {
    if (!l || live !== l || l.snappedShape || !l.stroke) return;
    if (!GESTURE_TOOLS.includes(l.tool)) return;
    const g = state.gestures[l.tool];
    if (!g || !g.holdShape) return;
    const rawPts = l.rawPoints && l.rawPoints.length >= 3 ? l.rawPoints : l.stroke.points;
    if (rawPts.length < 3) return;
    const built = Geometry.recognizeShape(rawPts, 'auto', state.shapeFill);
    if (!built) return;
    l.snappedShape = {
      tool: 'shape',
      shape: built.shape,
      color: l.stroke.color,
      width: l.stroke.width,
      opacity: 1,
      fill: !!built.fill,
      fillPaths: built.fillPaths || [],
      linePaths: built.linePaths || [],
      points: rawPts.map((p) => ({ x: p.x, y: p.y })),
    };
    l.snapAnchor = l.rawLast ? { x: l.rawLast.x, y: l.rawLast.y } : null;
    l.holdAnchor = null;
    clearHoldTimers(l);
    scheduleLiveRender();
    toast(`Snapped to ${SHAPE_NAMES[built.shape] || built.shape}`, 'info', 1500);
  }

  function cancelHoldSnap(l) {
    if (!l || !l.snappedShape) return false;
    l.snappedShape = null;
    l.snapAnchor = null;
    l.holdAnchor = null;
    stopHoldAnimation(l);
    return true;
  }

  function snapAnchorMoved(l, raw) {
    if (!l.snapAnchor || !raw) return false;
    const dx = (raw.x - l.snapAnchor.x) * state.zoom;
    const dy = (raw.y - l.snapAnchor.y) * state.zoom;
    return dx * dx + dy * dy > HOLD_CANCEL_PX * HOLD_CANCEL_PX;
  }

  function eraseAt(page, pt) {
    if (!page.strokes.length) return;
    const radius = state.sizes.eraser / 2 / state.zoom;
    let removedAny = false;
    for (let i = page.strokes.length - 1; i >= 0; i--) {
      const s = page.strokes[i];
      if (strokeHitTest(s, pt, radius)) {
        page.strokes.splice(i, 1);
        pushUndo({ type: 'erase', page: page.num, index: i, stroke: s });
        requestRedraw(page);
        removedAny = true;
      }
    }
    if (removedAny) scheduleThumbRefresh(page.num);
  }

  // Try to interpret a freehand stroke as a "scribble to erase" gesture.
  // Returns true when ink was erased (and the scribble itself discarded).
  // Only strokes the gesture actually passed over or tightly touched are
  // removed — not every stroke inside the gesture's bounding box — so
  // nearby notes and underlines outside the pen path survive. The corridor
  // is a constant width on screen (about 4 px plus the two stroke radii).
  function tryScribbleErase(page, scribbleStroke) {
    if (scribbleStroke.tool !== 'pen' && scribbleStroke.tool !== 'fineliner') return false;
    const det = Geometry.detectScribble(scribbleStroke.points, state.zoom);
    if (!det.scribble || !det.bbox) return false;
    const zoom = state.zoom || 1;
    const touch = 4 / zoom;
    const scribbleHalf = (Number(scribbleStroke.width) || 0) / 2;
    const removed = [];
    for (let i = page.strokes.length - 1; i >= 0; i--) {
      const s = page.strokes[i];
      const reach = touch + scribbleHalf + (Number(s.width) || 0) / 2;
      if (Geometry.strokeIntersectsPath(s, scribbleStroke.points, reach)) removed.push({ index: i, stroke: s });
    }
    // `removed` was collected from the end of the list backwards, so splice in
    // that same (descending) order — removing a stroke never shifts the index
    // of one we still have to remove. Undo re-inserts in ascending order.
    if (!removed.length) return false;
    for (const r of removed) page.strokes.splice(r.index, 1);
    pushUndo({ type: 'eraseMany', page: page.num, removed });
    redrawPageNow(page);
    scheduleThumbRefresh(page.num);
    toast(`Scribble erased ${removed.length} stroke${removed.length === 1 ? '' : 's'}`, 'info', 1800);
    return true;
  }

  function buildShapeStroke(l) {
    const raw = l.stroke;
    const points = raw.points.map((p) => ({ x: p.x, y: p.y }));
    const built = Geometry.recognizeShape(points, l.shapeKind || 'auto', !!l.shapeFill);
    if (!built) {
      // Not recognisable (or too small): keep the freehand line.
      return { tool: 'fineliner', color: raw.color, width: raw.width, opacity: 1, points: raw.points };
    }
    return {
      tool: 'shape',
      shape: built.shape,
      color: raw.color,
      width: raw.width,
      opacity: 1,
      fill: !!built.fill,
      fillPaths: built.fillPaths || [],
      linePaths: built.linePaths || [],
      points: raw.points,
    };
  }

  function onPointerDown(page, e) {
    if (!state.pdfDoc || state.loading || state.exporting || live) return;
    if (e.button !== 0) return;
    // Allow drawing immediately even if the base PDF has not finished (or
    // started) rasterising: set up the page's canvases synchronously and let
    // the PDF layer catch up underneath the ink. Without this, a fast scroll
    // on a long document followed by an immediate pen-down silently lost the
    // stroke while the page sat in the render queue.
    if (!page.overlay || !page.pdfCanvas) {
      try {
        setupCanvases(page, state.zoom);
      } catch (err) {
        console.warn(`Could not prepare page ${page.num} for drawing`, err);
        requestRender(page);
        return;
      }
    }
    if (page.renderZoom !== state.zoom) requestRender(page);
    if (!page.overlay) return;
    e.preventDefault();
    viewer.focus({ preventScroll: true });
    try {
      page.overlay.setPointerCapture(e.pointerId);
    } catch (_) {}

    const tool = state.tool;
    const info = eventPressureInfo(e);
    const syntheticStart = tool === 'pen' && !info.real;
    const firstP = syntheticStart ? 0.62 : info.p;
    const first = eventToPagePoint(page, e, firstP);
    const now = typeof e.timeStamp === 'number' && e.timeStamp > 0 ? e.timeStamp : performance.now();
    live = {
      page,
      pointerId: e.pointerId,
      mode: tool === 'eraser' ? 'erase' : 'ink',
      tool,
      stroke: null,
      liveCanvas: null,
      ringEl: null,
      holdTimer: 0,
      holdShowTimer: 0,
      holdAnim: null,
      holdAnchor: null,
      snappedShape: null,
      snapAnchor: null,
      rawLast: null,
      rawPoints: [],
      stabPos: null,
      stabP: null,
      realPressure: !!info.real,
      synthP: syntheticStart ? 0.62 : null,
      lastTime: now,
      shapeKind: state.shapeKind,
      shapeFill: state.shapeFill,
    };
    page.wrapper.classList.add('is-drawing');
    syncHistoryUI();

    if (tool === 'eraser') {
      eraseAt(page, first);
      return;
    }

    // The shape tool previews as a freehand fineliner line and is converted to
    // a clean shape object when the stroke is committed.
    const stroke = {
      tool: tool === 'shape' ? 'fineliner' : tool,
      color: activeColor(),
      width: state.sizes[tool],
      opacity: tool === 'highlighter' ? HIGHLIGHT_OPACITY : 1,
      points: [first],
    };
    live.stroke = stroke;
    live.rawPoints.push(first);
    live.rawLast = first;
    live.stabPos = { x: first.x, y: first.y };
    live.stabP = first.p;
    live.liveCanvas = createLiveLayer(page);
    drawLiveStroke();
    if (GESTURE_TOOLS.includes(tool)) {
      live.ringEl = createHoldRing(page);
      positionHoldRing(live, first);
      armHold(live);
    }
  }

  function onPointerMove(page, e) {
    if (!live || live.page !== page || live.pointerId !== e.pointerId) return;
    e.preventDefault();
    const fallbackType = e.pointerType || '';
    let events = [e];
    if (typeof e.getCoalescedEvents === 'function') {
      try {
        const coalesced = e.getCoalescedEvents();
        if (coalesced && coalesced.length) events = coalesced;
      } catch (_) {}
    }

    if (live.mode === 'erase') {
      for (const ev of events) {
        const info = eventPressureInfo(ev, fallbackType);
        eraseAt(page, eventToPagePoint(page, ev, info.p));
      }
      return;
    }
    if (!live.stroke || !page.overlay) return;

    let changed = false;
    let cancelledSnap = false;
    for (const ev of events) {
      const info = eventPressureInfo(ev, fallbackType);
      if (live.snappedShape) {
        // Moving the pen again after it snapped cancels the snap and resumes
        // the freehand stroke, so the gesture never gets in the way.
        const raw = eventToPagePoint(page, ev, info.p);
        if (snapAnchorMoved(live, raw)) {
          cancelHoldSnap(live);
          cancelledSnap = true;
        }
      }
      if (pushLivePoint(page, ev, fallbackType, info)) changed = true;
    }
    if (changed) {
      if (!live.snappedShape) armHold(live);
      scheduleLiveRender();
    } else if (cancelledSnap) {
      armHold(live);
      scheduleLiveRender();
    }
  }

  function onPointerUp(page, e) {
    if (!live || live.page !== page || live.pointerId !== e.pointerId) return;
    if (e.type === 'pointerup' && live.mode === 'ink' && live.stroke) {
      pushLivePoint(page, e, e.pointerType || '');
      flushStabilization(live);
    }
    finishLive(false);
  }

  function finishLive(cancelled) {
    if (!live) return;
    const l = live;
    live = null;
    clearHoldTimers(l);
    if (liveRaf) {
      cancelAnimationFrame(liveRaf);
      liveRaf = 0;
    }
    const page = l.page;
    if (page.wrapper) page.wrapper.classList.remove('is-drawing');
    if (l.ringEl) {
      l.ringEl.remove();
      l.ringEl = null;
    }
    if (l.liveCanvas) {
      l.liveCanvas.remove();
      l.liveCanvas = null;
    }
    if (l.pointerId != null && page.overlay) {
      try {
        if (page.overlay.hasPointerCapture(l.pointerId)) page.overlay.releasePointerCapture(l.pointerId);
      } catch (_) {}
    }
    if (l.mode === 'ink' && l.stroke) {
      if (cancelled) {
        redrawPageNow(page);
      } else {
        const snapped = !!l.snappedShape;
        let finalStroke = l.snappedShape || l.stroke;
        let handled = false;
        if (!snapped && (l.tool === 'pen' || l.tool === 'fineliner')) {
          const g = state.gestures[l.tool];
          if (g && g.scribbleErase) {
            const rawStroke = { tool: l.tool, color: l.stroke.color, width: l.stroke.width, points: l.rawPoints };
            handled = tryScribbleErase(page, rawStroke);
          }
        }
        if (!handled) {
          if (l.tool === 'shape' && !snapped) {
            finalStroke = buildShapeStroke(l);
          }
          if (
            finalStroke.tool === 'pen' ||
            finalStroke.tool === 'fineliner' ||
            finalStroke.tool === 'highlighter'
          ) {
            // Commit a dense centripetal Catmull-Rom resample so the stored
            // stroke (canvas, thumbnails and PDF export) is a smooth curve
            // instead of the sparse raw pointer polyline.
            const smoothed = Geometry.smoothStrokePoints(finalStroke.points, {
              spacing: SMOOTH_SPACING,
              maxSub: 64,
              maxPoints: 1800,
            });
            if (smoothed.length) finalStroke.points = smoothed;
            if (finalStroke.tool === 'pen') applyPenTaper(finalStroke);
          }
          page.strokes.push(finalStroke);
          pushUndo({ type: 'add', page: page.num, stroke: finalStroke });
          redrawPageNow(page);
          scheduleThumbRefresh(page.num);
        }
      }
    }
    syncHistoryUI();
    // Rendering/thumbnail queues pause while a stroke is in progress; resume
    // them as soon as the pen lifts so drawing always has the main thread.
    pumpRenderQueue();
    pumpThumbQueue();
  }

  function attachPointerHandlers(page) {
    const overlay = page.overlay;
    overlay.addEventListener('pointerdown', (e) => onPointerDown(page, e));
    overlay.addEventListener('pointermove', (e) => onPointerMove(page, e));
    overlay.addEventListener('pointerup', (e) => onPointerUp(page, e));
    overlay.addEventListener('pointercancel', (e) => onPointerUp(page, e));
    overlay.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  // ---------------------------------------------------------------------
  // Page rendering pipeline (lazy: only pages near the viewport)
  // ---------------------------------------------------------------------

  let io = null;
  let viewerRO = null;

  function computeDpr(zoom) {
    // Ink overlay density: keep strokes smooth and anti-aliased even when
    // zoomed far out, with a generous ceiling so pen work stays crisp.
    const base = Math.min(window.devicePixelRatio || 1, MAX_DPR);
    const effective = clamp(zoom * base, MIN_EFFECTIVE_SCALE, INK_MAX_EFFECTIVE_SCALE);
    return effective / Math.max(0.05, zoom);
  }

  function computePdfDpr(zoom) {
    // PDF background layer density. Capping this lower than the ink layer cuts
    // raster work and canvas memory dramatically at high zoom while text and
    // figures remain sharp; the compositor upscales the existing bitmap in
    // between renders instead of re-rasterising on every wheel tick.
    const base = Math.min(window.devicePixelRatio || 1, MAX_DPR);
    const effective = clamp(zoom * base, MIN_EFFECTIVE_SCALE, PDF_MAX_EFFECTIVE_SCALE);
    return effective / Math.max(0.05, zoom);
  }

  function requestRedraw(page) {
    if (redrawRafs.has(page)) return;
    const id = requestAnimationFrame(() => {
      redrawRafs.delete(page);
      redrawPageNow(page);
    });
    redrawRafs.set(page, id);
  }

  function drawInkOnCanvas(page, canvas) {
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (!page.strokes.length) return;
    const sx = canvas.width / page.pdfWidth;
    const sy = canvas.height / page.pdfHeight;
    for (const stroke of page.strokes) renderStroke(ctx, stroke, sx, sy);
  }

  function redrawPageNow(page) {
    drawInkOnCanvas(page, page.overlay);
  }

  // Builds a detached pair of canvases for the given zoom. A pair is always
  // filled off-screen first and swapped in only once the PDF bitmap (and the
  // ink overlay) are complete, so a page never flashes blank while zooming.
  function makeCanvasPair(page, zoom) {
    const pdfDpr = computePdfDpr(zoom);
    const inkDpr = computeDpr(zoom);
    const pdfViewport = page.pageProxy.getViewport({ scale: zoom * pdfDpr });
    const inkViewport = page.pageProxy.getViewport({ scale: zoom * inkDpr });
    const pdfCanvas = document.createElement('canvas');
    pdfCanvas.className = 'pdf-layer';
    const overlay = document.createElement('canvas');
    overlay.className = 'ink-layer';
    pdfCanvas.width = Math.max(1, Math.round(pdfViewport.width));
    pdfCanvas.height = Math.max(1, Math.round(pdfViewport.height));
    overlay.width = Math.max(1, Math.round(inkViewport.width));
    overlay.height = Math.max(1, Math.round(inkViewport.height));
    return { pdfCanvas, overlay, pdfViewport, inkViewport, pdfDpr, inkDpr, zoom };
  }

  function discardCanvasPair(pair) {
    if (!pair) return;
    if (pair.pdfCanvas) releaseCanvas(pair.pdfCanvas);
    if (pair.overlay) releaseCanvas(pair.overlay);
  }

  // Used only when a page has no canvases at all (e.g. pen-down before the
  // lazy renderer reached it). The first real bitmap arrives via
  // renderPageNow(), which swaps in freshly rendered canvases.
  function setupCanvases(page, zoom) {
    releaseCanvases(page);
    const pair = makeCanvasPair(page, zoom);
    page.wrapper.append(pair.pdfCanvas, pair.overlay);
    page.pdfCanvas = pair.pdfCanvas;
    page.overlay = pair.overlay;
    page.renderViewport = pair.pdfViewport;
    page.renderDpr = pair.inkDpr;
    page.renderZoom = zoom;
    page.rendered = false;
    page.hasBitmap = false;
    page.wrapper.style.cursor = currentCursor();
    attachPointerHandlers(page);
  }

  function releaseCanvases(page) {
    cancelRenderTask(page);
    if (page.pdfCanvas) {
      page.pdfCanvas.remove();
      releaseCanvas(page.pdfCanvas);
      page.pdfCanvas = null;
    }
    if (page.overlay) {
      page.overlay.remove();
      releaseCanvas(page.overlay);
      page.overlay = null;
    }
    page.rendered = false;
    page.hasBitmap = false;
    page.renderZoom = 0;
    page.renderViewport = null;
    if (page.wrapper) page.wrapper.classList.remove('is-rendered');
  }

  function cancelRenderTask(page) {
    if (!page.renderTask) return;
    const task = page.renderTask;
    page.renderTask = null;
    try {
      task.cancel();
    } catch (_) {}
  }

  function forgetRetained(page) {
    const i = retainedPages.indexOf(page);
    if (i >= 0) retainedPages.splice(i, 1);
  }

  // Drop a page's canvases immediately (document close, view-mode change).
  function releasePageCompletely(page) {
    forgetRetained(page);
    if (renderQueue.length) renderQueue = renderQueue.filter((p) => p !== page);
    page.renderScheduled = false;
    releaseCanvases(page);
  }

  // A page that scrolled out of the preload window: keep its bitmap warm up to
  // a small budget so scrolling back is instant; older ones are dropped.
  function releasePage(page) {
    if (renderQueue.length) renderQueue = renderQueue.filter((p) => p !== page);
    page.renderScheduled = false;
    cancelRenderTask(page);
    if (page.pdfCanvas && page.overlay && page.hasBitmap) {
      forgetRetained(page);
      retainedPages.push(page);
      while (retainedPages.length > RENDER_RETAIN_LIMIT) {
        const oldest = retainedPages[0];
        if (oldest === page || oldest.visible || (live && live.page === oldest)) break;
        retainedPages.shift();
        releaseCanvases(oldest);
      }
    } else {
      forgetRetained(page);
      releaseCanvases(page);
    }
  }

  function requestRender(page) {
    if (!state.pdfDoc || !page.pageProxy) return;
    // While a continuous zoom gesture is settling, keep showing the scaled
    // stale bitmap and wait for the single re-render at the final zoom.
    if (zoomSettling) return;
    // A retained page coming back into view is no longer a retention candidate.
    forgetRetained(page);
    const zoom = state.zoom;
    if (page.rendered && page.renderZoom === zoom) return;
    if (page.renderScheduled && page.scheduledZoom === zoom) return;
    page.renderScheduled = true;
    page.scheduledZoom = zoom;
    if (!renderQueue.includes(page)) renderQueue.push(page);
    pumpRenderQueue();
  }

  function pumpRenderQueue() {
    if (renderPumpRunning) return;
    renderPumpRunning = true;
    (async () => {
      try {
        while (renderQueue.length) {
          // Keep PDF rasterisation off the main thread while the user is
          // actively drawing; continue as soon as the pen lifts.
          while (live) await new Promise((resolve) => setTimeout(resolve, 60));
          const page = renderQueue.shift();
          if (!page) continue;
          await renderPageNow(page);
        }
      } catch (err) {
        console.warn('Render queue error', err);
      } finally {
        renderPumpRunning = false;
        if (renderQueue.length) pumpRenderQueue();
      }
    })();
  }

  async function renderPageNow(page) {
    page.renderScheduled = false;
    const zoom = state.zoom;
    if (!state.pdfDoc || !state.pages.includes(page) || !page.visible || !page.pageProxy) return;
    if (page.rendered && page.renderZoom === zoom) return;
    if (zoomSettling) return; // the settle pass re-requests at the final zoom
    let pair;
    try {
      pair = makeCanvasPair(page, zoom);
    } catch (err) {
      console.warn(`Failed to prepare page ${page.num}`, err);
      return;
    }
    const ctx = pair.pdfCanvas.getContext('2d');
    let task;
    try {
      ctx.save();
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, pair.pdfCanvas.width, pair.pdfCanvas.height);
      ctx.restore();
      task = page.pageProxy.render({ canvasContext: ctx, viewport: pair.pdfViewport, background: '#ffffff' });
    } catch (err) {
      console.warn(`Failed to start rendering page ${page.num}`, err);
      discardCanvasPair(pair);
      return;
    }
    page.renderTask = task;
    try {
      await task.promise;
    } catch (err) {
      if (!err || err.name !== 'RenderingCancelledException') {
        console.warn(`Failed to render page ${page.num}`, err);
      }
      discardCanvasPair(pair);
      return;
    } finally {
      if (page.renderTask === task) page.renderTask = null;
    }
    // If the zoom moved on, the user started drawing, or the page scrolled
    // away while the bitmap was rasterising, drop the staging pair and keep
    // whatever was already on screen; the replacement is requested again when
    // the gesture ends.
    if (state.zoom !== zoom || zoomSettling || !page.wrapper || !page.visible || live) {
      discardCanvasPair(pair);
      if (state.zoom === zoom && state.pdfDoc && page.visible) requestRender(page);
      return;
    }
    // Paint the ink overlay before the swap so the replacement appears
    // complete in a single frame (stale page -> sharp page, never blank).
    drawInkOnCanvas(page, pair.overlay);
    const oldPdf = page.pdfCanvas;
    const oldOverlay = page.overlay;
    page.wrapper.append(pair.pdfCanvas, pair.overlay);
    page.pdfCanvas = pair.pdfCanvas;
    page.overlay = pair.overlay;
    page.renderViewport = pair.pdfViewport;
    page.renderDpr = pair.inkDpr;
    page.renderZoom = zoom;
    page.rendered = true;
    page.hasBitmap = true;
    forgetRetained(page);
    attachPointerHandlers(page);
    if (oldPdf) {
      oldPdf.remove();
      releaseCanvas(oldPdf);
    }
    if (oldOverlay) {
      oldOverlay.remove();
      releaseCanvas(oldOverlay);
    }
    page.wrapper.classList.add('is-rendered');
  }

  function scheduleZoomRerender() {
    zoomSettling = true;
    clearTimeout(zoomSettleTimer);
    zoomSettleTimer = setTimeout(() => {
      zoomSettleTimer = 0;
      zoomSettling = false;
      if (!state.pdfDoc) return;
      activateVisiblePages();
      updatePageIndicator();
    }, ZOOM_SETTLE_MS);
  }

  function isPageInView(page, margin = PRELOAD_MARGIN) {
    if (!page.wrapper) return false;
    const r = page.wrapper.getBoundingClientRect();
    const vr = viewer.getBoundingClientRect();
    if (isRotatedView()) {
      return r.right >= vr.left - margin && r.left <= vr.right + margin;
    }
    return r.bottom >= vr.top - margin && r.top <= vr.bottom + margin;
  }

  function activateVisiblePages() {
    if (!state.pdfDoc || zoomSettling) return;
    for (const page of state.pages) {
      const visible = isPageInView(page);
      page.visible = visible;
      if (visible) requestRender(page);
      else if (!live || live.page !== page) releasePage(page);
    }
  }

  function setupObservers() {
    if (io) {
      io.disconnect();
      io = null;
    }
    if (viewerRO) {
      viewerRO.disconnect();
      viewerRO = null;
    }
    const rotated = isRotatedView();
    // In the rotated view pages sit side by side, so lazy loading preloads
    // horizontally; the normal view preloads vertically.
    const rootMargin = rotated
      ? `0px ${PRELOAD_MARGIN}px 0px ${PRELOAD_MARGIN}px`
      : `${PRELOAD_MARGIN}px 0px ${PRELOAD_MARGIN}px 0px`;
    io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const page = pageByWrapper.get(entry.target);
          if (!page) continue;
          if (entry.isIntersecting) {
            page.visible = true;
            requestRender(page);
          } else {
            page.visible = false;
            if (!live || live.page !== page) releasePage(page);
          }
        }
      },
      { root: viewer, rootMargin, threshold: 0 }
    );
    if (state.pages.length) {
      for (const page of state.pages) if (page.wrapper) io.observe(page.wrapper);
    }

    viewerRO = new ResizeObserver(() => {
      clearTimeout(viewerResizeTimer);
      viewerResizeTimer = setTimeout(() => {
        if (!state.pdfDoc || state.loading) return;
        if (isRotatedView()) updateRotatedLayout();
        if (state.fitMode) {
          const z = computeFitZoom(state.fitKind);
          // Re-fit whenever scrollbars appear/disappear and change the usable
          // area by even a small amount; a coarse threshold leaves the rotated
          // sheet a few pixels too tall and both scrollbars stuck on.
          if (Math.abs(z - state.zoom) > 0.002) setZoom(z, { fit: true });
        }
      }, 150);
    });
    viewerRO.observe(viewer);
  }

  // ---------------------------------------------------------------------
  // Layout, zoom, scroll position
  // ---------------------------------------------------------------------

  function computeFitZoom(kind) {
    if (!state.pages.length) return 1;
    let maxWidth = 0;
    let maxHeight = 0;
    for (const page of state.pages) {
      maxWidth = Math.max(maxWidth, page.pdfWidth);
      maxHeight = Math.max(maxHeight, page.pdfHeight);
    }
    if (isRotatedView()) {
      // The page is rotated 90°, so its visual dimensions are swapped. Fit the
      // whole rotated sheet inside the space left of the right-hand tool rail.
      // Measure the viewer's border box (not clientWidth/clientHeight) so the
      // result does not flicker with which scrollbars happen to be showing;
      // always reserve one horizontal scrollbar height for the filmstrip.
      const vr = viewer.getBoundingClientRect();
      const boxW = vr.width || viewer.clientWidth || 1200;
      const boxH = vr.height || viewer.clientHeight || 800;
      const availW = Math.max(240, boxW - PRESENT_RAIL_WIDTH - ROTATED_PAGES_PADDING * 2);
      const availH = Math.max(240, boxH - VIEWER_SCROLLBAR - ROTATED_PAGES_PADDING * 2);
      return clamp(Math.min(availW / Math.max(1, maxHeight), availH / Math.max(1, maxWidth)), MIN_ZOOM, 4);
    }
    // Normal view: Fit Width fills the available width (the classic ⌘0
    // behaviour). Fit Page additionally fits the whole sheet's height, so a
    // complete page is visible at once without vertical scrolling.
    const fitKind = kind === 'page' || kind === 'width' ? kind : state.fitKind;
    const padX = state.fullscreenView ? 24 : PAGE_PADDING_X * 2;
    const availableW = Math.max(240, (viewer.clientWidth || 1200) - padX);
    const widthZoom = availableW / Math.max(1, maxWidth);
    if (fitKind !== 'page') return clamp(widthZoom, MIN_ZOOM, 4);
    // #pages has 30px top padding (12px in fullscreen view); leave a small
    // breathing margin below the sheet so the whole first page is on screen.
    const padY = state.fullscreenView ? 24 : 46;
    const availableH = Math.max(240, (viewer.clientHeight || 800) - padY);
    return clamp(Math.min(widthZoom, availableH / Math.max(1, maxHeight)), MIN_ZOOM, 4);
  }

  function applyPageSize(page) {
    page.wrapper.style.width = `${page.pdfWidth * state.zoom}px`;
    page.wrapper.style.height = `${page.pdfHeight * state.zoom}px`;
  }

  // ---------------------------------------------------------------------
  // View modes: rotate & focus (presentation) + fullscreen view
  // ---------------------------------------------------------------------

  function isRotatedView() {
    return !!(state.presentation && state.rotate);
  }

  // Rotated pages are laid out as a horizontal filmstrip running right-to-left:
  // page 1 is the rightmost sheet and later pages sit to its left, matching
  // the reading direction after the page is turned 90° clockwise. Each wrapper
  // keeps its unrotated box (W x H = pdfWidth*zoom x pdfHeight*zoom) and is
  // rotated 90° clockwise with transform-origin: top left, so its visual box
  // is H x W. Positioning is pure inline transform math; getBoundingClientRect()
  // returns the visual (rotated) box, which eventToPagePoint() maps back to PDF
  // space.
  function updateRotatedLayout() {
    const rotated = isRotatedView();
    pagesEl.classList.toggle('is-rotated', rotated);
    if (!rotated) {
      pagesEl.style.width = '';
      pagesEl.style.height = '';
      pagesEl.style.minWidth = '';
      for (const page of state.pages) {
        if (page.wrapper) page.wrapper.style.transform = '';
      }
      return;
    }
    const zoom = state.zoom;
    const gap = ROTATED_PAGES_PADDING;
    const pad = ROTATED_PAGES_PADDING;
    const dims = [];
    let naturalW = 0;
    let maxVisualH = 0;
    for (const page of state.pages) {
      const w = page.pdfWidth * zoom;
      const h = page.pdfHeight * zoom;
      dims.push({ page, w, h });
      naturalW += h;
      if (w > maxVisualH) maxVisualH = w;
    }
    const naturalTotal = naturalW + gap * Math.max(0, state.pages.length - 1);
    // Use the viewer's border box as the stable filmstrip viewport: scrollbars
    // come and go as pages are added/zoomed, and leaning on clientWidth would
    // feed their thickness back into the layout. Reserve the horizontal
    // scrollbar explicitly whenever the strip is wider than the viewer.
    const vr = viewer.getBoundingClientRect();
    const vw = Math.max(1, vr.width || viewer.clientWidth || 0);
    const boxH = Math.max(1, vr.height || viewer.clientHeight || 0);
    // The rotated tool rail is docked along the right edge, so centre the
    // filmstrip in the space to its left and keep the sheets clear of it.
    const railW = PRESENT_RAIL_WIDTH;
    const usableW = Math.max(1, vw - railW);
    const startX = Math.max(pad, (usableW - naturalTotal) / 2);
    // Reserve the rail on the right and centre the rightmost sheet (page 1)
    // in the usable area when scrolled all the way to the right-hand end. For
    // a single sheet this makes contentW === vw, so there is no dead scroll
    // range beside the rail.
    const page1VisualW = dims.length ? dims[0].h : 0;
    const rightInset = Math.max(pad, (usableW - page1VisualW) / 2);
    const rawContentW = startX + naturalTotal + rightInset + railW;
    const hScroll = rawContentW > vw + 0.05;
    const contentW = hScroll ? rawContentW : vw;
    const vh = Math.max(1, boxH - (hScroll ? VIEWER_SCROLLBAR : 0));
    const topPad = Math.max(pad, (vh - maxVisualH) / 2);
    let x = startX;
    // Fill the strip from the leftmost slot backwards so the first page ends
    // up on the right and each following page sits to the left of the previous.
    for (let i = dims.length - 1; i >= 0; i--) {
      const { page, w, h } = dims[i];
      const visualW = h;
      if (page.wrapper) {
        // With origin top-left, rotate(90deg) maps local (lx, ly) to
        // (-ly, lx); the translate shifts that box to [x, x+h] x [topPad, topPad+w].
        page.wrapper.style.transform = `translate(${(x + visualW).toFixed(2)}px, ${topPad.toFixed(2)}px) rotate(90deg)`;
      }
      x += visualW + gap;
    }
    const contentH = Math.max(vh, topPad + maxVisualH + pad);
    pagesEl.style.width = `${contentW.toFixed(2)}px`;
    pagesEl.style.height = `${contentH.toFixed(2)}px`;
    pagesEl.style.minWidth = '0px';
    layoutFloatBar();
  }

  // Dock the floating bar along the right edge, rotated 90° clockwise so its
  // buttons and labels face the same way as the rotated page text. Laying the
  // bar out horizontally first and rotating it keeps all controls in one
  // compact vertical rail; it shrinks only if the window is too short for it.
  function layoutFloatBar() {
    if (!floatBar || floatBar.hidden) return;
    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    if (!vw || !vh) return;
    const bw = floatBar.offsetWidth || 1;
    const bh = floatBar.offsetHeight || 1;
    const margin = 10;
    const scale = Math.min(1, Math.max(0.4, (vh - margin * 2) / bw));
    const railHeight = bw * scale;
    const top = (vh - railHeight) / 2;
    const rightEdge = vw - margin;
    floatBar.style.transform = `translate(${rightEdge.toFixed(2)}px, ${top.toFixed(2)}px) rotate(90deg) scale(${scale.toFixed(4)})`;
  }

  function syncViewModeUI() {
    const present = !!state.presentation;
    const fsView = !!state.fullscreenView;
    if (!present && floatMenuTool) floatMenuTool = null;
    if (present) {
      if (findOpen) closeFind();
      if (pagesMenuOpen) closePagesMenu();
    }
    document.body.classList.toggle('present-mode', present);
    document.body.classList.toggle('fullscreen-view', fsView);
    document.body.classList.toggle('rotate-90', present && state.rotate === 90);
    if (floatBar) floatBar.hidden = !present;
    if (present) syncFloatToolMenuUI();
    if (floatBar && present) layoutFloatBar();
    if (btnExitFullscreen) btnExitFullscreen.hidden = !fsView;
    if (btnPresent) {
      btnPresent.classList.toggle('is-active', present);
      btnPresent.setAttribute('aria-pressed', present ? 'true' : 'false');
    }
    const canUse = !!state.pdfDoc && !state.loading && !state.exporting;
    if (btnPages) btnPages.disabled = !canUse || present;
  }

  async function requestAppFullscreen(flag) {
    if (!window.api || typeof window.api.setFullscreen !== 'function') return { fullscreen: false };
    try {
      const res = await window.api.setFullscreen(!!flag);
      return res || { fullscreen: !!flag };
    } catch (_) {
      return { fullscreen: false };
    }
  }

  // Re-fits the document for the current view mode, rebuilding page canvases
  // and observers for the new scroll axis (vertical vs horizontal). The page
  // being read is kept so entering or leaving Rotate & Focus never drops the
  // reader back at page 1.
  function relayoutForViewMode(keepPageNum) {
    if (!state.pdfDoc || !state.pages.length) return;
    if (live) finishLive(true);
    clearTimeout(viewerResizeTimer);
    viewerResizeTimer = 0;
    clearTimeout(zoomSettleTimer);
    zoomSettleTimer = 0;
    zoomSettling = false;
    state.fitMode = true;
    state.zoom = computeFitZoom(state.fitKind);
    for (const page of state.pages) {
      releasePageCompletely(page);
      applyPageSize(page);
    }
    updateRotatedLayout();
    setupObservers();
    viewer.scrollTop = 0;
    viewer.scrollLeft = 0;
    // Page 1 is the rightmost sheet of the rotated filmstrip, so start at the
    // right-hand end of the scroll range and scroll left for later pages.
    if (isRotatedView()) viewer.scrollLeft = Math.max(0, viewer.scrollWidth - viewer.clientWidth);
    applyCursor();
    syncZoomUI();
    syncHistoryUI();
    activateVisiblePages();
    updatePageIndicator();
    const keep = clamp(Math.round(Number(keepPageNum) || 1), 1, state.pages.length);
    if (keep > 1) {
      scrollToPageNumber(keep);
    } else {
      state.currentPage = 1;
      updatePageIndicator();
    }
  }

  async function enterPresentation() {
    if (!state.pdfDoc || state.loading || state.exporting) return false;
    if (state.presentation) return true;
    closeColorPicker({ restoreFocus: false });
    closeFind();
    closePagesMenu();
    const keepPage = state.currentPage || 1;
    const wasFullscreenView = state.fullscreenView;
    state.fullscreenView = false;
    state.presentation = true;
    state.rotate = 90;
    floatMenuTool = null;
    preparePresentationPalette();
    syncViewModeUI();
    relayoutForViewMode(keepPage);
    if (!wasFullscreenView) await requestAppFullscreen(true);
    fullscreenRequestedByApp = true;
    return true;
  }

  async function exitPresentation() {
    if (!state.presentation) return;
    closeColorPicker({ restoreFocus: false });
    const keepPage = state.currentPage || 1;
    state.presentation = false;
    state.rotate = 0;
    floatMenuTool = null;
    syncViewModeUI();
    relayoutForViewMode(keepPage);
    if (!state.fullscreenView) {
      fullscreenRequestedByApp = false;
      await requestAppFullscreen(false);
    }
  }

  async function enterFullscreenView() {
    if (!state.pdfDoc || state.loading || state.exporting) return false;
    if (state.fullscreenView) return true;
    const keepPage = state.currentPage || 1;
    const wasPresentation = state.presentation;
    if (wasPresentation) {
      state.presentation = false;
      state.rotate = 0;
    }
    state.fullscreenView = true;
    floatMenuTool = null;
    syncViewModeUI();
    relayoutForViewMode(keepPage);
    if (!wasPresentation) await requestAppFullscreen(true);
    fullscreenRequestedByApp = true;
    return true;
  }

  async function exitFullscreenView() {
    if (!state.fullscreenView) return;
    const keepPage = state.currentPage || 1;
    state.fullscreenView = false;
    syncViewModeUI();
    relayoutForViewMode(keepPage);
    if (!state.presentation) {
      fullscreenRequestedByApp = false;
      await requestAppFullscreen(false);
    }
  }

  function togglePresentation() {
    if (state.presentation) return exitPresentation();
    return enterPresentation();
  }

  function toggleFullscreenView() {
    if (state.fullscreenView) return exitFullscreenView();
    return enterFullscreenView();
  }

  // Synchronous reset used by cleanupDocument(): drops both modes and returns
  // the OS window to its normal size without waiting on animations.
  function resetViewModesForCleanup() {
    const wasFs = state.presentation || state.fullscreenView;
    state.presentation = false;
    state.rotate = 0;
    state.fullscreenView = false;
    floatMenuTool = null;
    document.body.classList.remove('present-mode', 'fullscreen-view', 'rotate-90');
    if (floatBar) floatBar.hidden = true;
    if (btnExitFullscreen) btnExitFullscreen.hidden = true;
    pagesEl.classList.remove('is-rotated');
    pagesEl.style.width = '';
    pagesEl.style.height = '';
    pagesEl.style.minWidth = '';
    for (const page of state.pages) {
      if (page.wrapper) page.wrapper.style.transform = '';
    }
    syncViewModeUI();
    if (wasFs) {
      fullscreenRequestedByApp = false;
      requestAppFullscreen(false);
    }
  }

  // Notebook scroll-and-hold: sustained scrolling past the end of the last
  // page appends a new sheet of the same paper type.
  function isViewerAtBottom() {
    return viewer.scrollHeight - (viewer.scrollTop + viewer.clientHeight) <= 2;
  }

  function cancelNotebookHold() {
    if (notebookHoldTimer) {
      clearTimeout(notebookHoldTimer);
      notebookHoldTimer = 0;
    }
    notebookHoldStart = 0;
    notebookHoldLastDown = 0;
  }

  function canHoldAppendPage() {
    return !!(
      state.isNotebook &&
      state.item &&
      state.pdfDoc &&
      !state.loading &&
      !state.exporting &&
      !state.notebookModalOpen &&
      !state.presentation &&
      !notebookAppending &&
      Date.now() >= notebookHoldCooldownUntil
    );
  }

  function fireNotebookHold() {
    notebookHoldTimer = 0;
    const now = performance.now();
    const stillScrolling = notebookHoldLastDown && now - notebookHoldLastDown <= NOTEBOOK_HOLD_ACTIVE_MS + 220;
    notebookHoldStart = 0;
    notebookHoldLastDown = 0;
    if (!canHoldAppendPage() || !stillScrolling || !isViewerAtBottom()) return;
    notebookHoldCooldownUntil = Date.now() + 1500;
    addNotebookPage();
  }

  // In Rotate & Focus the pages sit on a horizontal right-to-left filmstrip,
  // so a vertical wheel/trackpad scroll would otherwise do nothing. Translate
  // vertical scrolling into filmstrip travel: scroll down advances down the
  // document (toward later pages on the left, decreasing scrollLeft) and
  // scroll up goes back toward earlier pages on the right (increasing
  // scrollLeft). Mostly-horizontal trackpad gestures keep native scrolling.
  function onRotatedWheel(e) {
    if (!isRotatedView()) return false;
    const dx = e.deltaX || 0;
    const dy = e.deltaY || 0;
    if (!dy || Math.abs(dx) >= Math.abs(dy)) return false;
    const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? viewer.clientWidth : 1;
    e.preventDefault();
    viewer.scrollLeft -= dy * unit;
    if (notebookHoldStart) cancelNotebookHold();
    return true;
  }

  function onViewerWheel(e) {
    if (e.ctrlKey || e.metaKey) return;
    if (!canHoldAppendPage()) {
      cancelNotebookHold();
      return;
    }
    if (e.deltaY <= 0 || !isViewerAtBottom()) {
      cancelNotebookHold();
      return;
    }
    const now = performance.now();
    const active = notebookHoldStart && now - notebookHoldLastDown <= NOTEBOOK_HOLD_ACTIVE_MS;
    if (!active) {
      // First scroll past the end (or the previous gesture went quiet): start
      // a fresh hold window. Continued wheel events keep the same window alive
      // so it fires while the user is still scrolling, not after they stop.
      notebookHoldStart = now;
      if (notebookHoldTimer) clearTimeout(notebookHoldTimer);
      notebookHoldTimer = setTimeout(fireNotebookHold, NOTEBOOK_HOLD_MS);
    }
    notebookHoldLastDown = now;
  }

  function captureAnchor() {
    if (!state.pages.length) return null;
    const vr = viewer.getBoundingClientRect();
    const pr = pagesEl.getBoundingClientRect();
    const centerY = vr.top + viewer.clientHeight / 2;
    const centerX = vr.left + viewer.clientWidth / 2;
    const xFraction = pr.width > 0 ? (centerX - pr.left) / pr.width : 0.5;
    for (const page of state.pages) {
      const r = page.wrapper.getBoundingClientRect();
      if (r.bottom >= centerY && r.height > 0) {
        return {
          pageNum: page.num,
          yFraction: clamp((centerY - r.top) / r.height, 0, 1),
          viewportOffsetY: centerY - vr.top,
          xFraction,
        };
      }
    }
    return null;
  }

  function restoreAnchor(anchor) {
    if (!anchor) return;
    const page = getPage(anchor.pageNum);
    if (!page) return;
    const vr = viewer.getBoundingClientRect();
    const r = page.wrapper.getBoundingClientRect();
    const currentCenterY = r.top + anchor.yFraction * r.height;
    const desiredCenterY = vr.top + anchor.viewportOffsetY;
    viewer.scrollTop += currentCenterY - desiredCenterY;
    const pr = pagesEl.getBoundingClientRect();
    const centerX = vr.left + viewer.clientWidth / 2;
    const desiredCenterX = pr.left + anchor.xFraction * pr.width;
    viewer.scrollLeft += desiredCenterX - centerX;
  }

  function captureRotatedAnchor() {
    if (!state.pages.length) return null;
    const vr = viewer.getBoundingClientRect();
    const cx = vr.left + Math.max(1, viewer.clientWidth - PRESENT_RAIL_WIDTH) / 2;
    const cy = vr.top + viewer.clientHeight / 2;
    const page = getPage(state.currentPage) || state.pages[0];
    if (!page || !page.wrapper) return null;
    const r = page.wrapper.getBoundingClientRect();
    return {
      pageNum: page.num,
      fracX: r.width > 0 ? clamp((cx - r.left) / r.width, 0, 1) : 0.5,
      fracY: r.height > 0 ? clamp((cy - r.top) / r.height, 0, 1) : 0.5,
      offsetX: cx - vr.left,
      offsetY: cy - vr.top,
    };
  }

  function restoreRotatedAnchor(anchor) {
    if (!anchor) return;
    const page = getPage(anchor.pageNum);
    if (!page || !page.wrapper) return;
    const vr = viewer.getBoundingClientRect();
    const r = page.wrapper.getBoundingClientRect();
    const targetX = r.left + anchor.fracX * r.width;
    const targetY = r.top + anchor.fracY * r.height;
    viewer.scrollLeft += targetX - (vr.left + anchor.offsetX);
    viewer.scrollTop += targetY - (vr.top + anchor.offsetY);
  }

  function setZoom(newZoom, { fit = false, fitKind = null } = {}) {
    if (!state.pdfDoc || !state.pages.length || state.loading) return;
    const z = clamp(Number(newZoom) || state.zoom, MIN_ZOOM, MAX_ZOOM);
    const rotated = isRotatedView();
    const wantKind = fit && (fitKind === 'page' || fitKind === 'width') ? fitKind : null;
    if (Math.abs(z - state.zoom) < 0.002) {
      if (fit) {
        state.fitMode = true;
        if (wantKind) state.fitKind = wantKind;
        syncZoomUI();
      }
      if (rotated) updateRotatedLayout();
      return;
    }
    if (live) finishLive(true);
    const anchor = rotated ? captureRotatedAnchor() : captureAnchor();
    state.fitMode = fit;
    if (wantKind) state.fitKind = wantKind;
    state.zoom = z;
    // Keep every page's existing bitmap on screen (the canvas CSS stretches it
    // to the new wrapper size). Only stop in-flight work for the old zoom;
    // visible pages are re-rasterised once at the final zoom after the gesture
    // settles, so holding a zoom key or spinning the wheel never thrashes.
    for (const page of state.pages) {
      cancelRenderTask(page);
      page.renderScheduled = false;
      applyPageSize(page);
    }
    renderQueue = [];
    if (rotated) {
      updateRotatedLayout();
      restoreRotatedAnchor(anchor);
    } else {
      restoreAnchor(anchor);
    }
    applyCursor();
    syncZoomUI();
    syncHistoryUI();
    scheduleZoomRerender();
    updatePageIndicator();
  }

  function zoomBy(factor) {
    if (!state.pdfDoc || state.loading || state.exporting) return;
    setZoom(state.zoom * factor, { fit: false });
  }

  function fitWidth() {
    if (!state.pdfDoc || state.loading || state.exporting) return;
    state.fitKind = 'width';
    const z = computeFitZoom('width');
    state.fitMode = true;
    setZoom(z, { fit: true, fitKind: 'width' });
    syncZoomUI();
  }

  function fitPage() {
    if (!state.pdfDoc || state.loading || state.exporting) return;
    state.fitKind = 'page';
    const z = computeFitZoom('page');
    state.fitMode = true;
    setZoom(z, { fit: true, fitKind: 'page' });
    // The whole point of Fit Page is seeing one complete sheet. setZoom keeps
    // the point under the viewport centre anchored there, which can leave the
    // sheet's top cut off after the shrink, so align the current page's top
    // edge with the top of the viewport — computeFitZoom('page') reserves
    // enough breathing room for the whole fitted height below it. In the
    // rotated filmstrip the page is centred in the space left of the rail.
    const page = getPage(state.currentPage || 1);
    if (page && page.wrapper) {
      const vr = viewer.getBoundingClientRect();
      const r = page.wrapper.getBoundingClientRect();
      if (isRotatedView()) {
        const usableW = Math.max(1, viewer.clientWidth - PRESENT_RAIL_WIDTH);
        viewer.scrollLeft += r.left + r.width / 2 - (vr.left + usableW / 2);
        viewer.scrollTop += r.top + r.height / 2 - (vr.top + viewer.clientHeight / 2);
      } else {
        viewer.scrollTop += r.top - vr.top;
      }
      updatePageIndicator();
      activateVisiblePages();
    }
    syncZoomUI();
  }

  // ---------------------------------------------------------------------
  // Tool / colour / size selection
  // ---------------------------------------------------------------------

  function setTool(tool) {
    if (!TOOL_CONFIG[tool] || !state.pdfDoc) return;
    if (state.tool === tool) return;
    state.tool = tool;
    closeFloatToolMenu();
    if (tool !== 'eraser') {
      state.lastInkTool = tool;
      // In Rotate & Focus the floating bar's selected colour slot drives the
      // ink colour for every tool, so switching tools keeps bar and ink in sync.
      if (state.presentation && state.colors[tool] != null) {
        state.colors[tool] = normalizeHex(floatPalette.colors[floatPalette.slot]);
      }
    }
    syncToolUI();
    syncColorUI();
    syncSizeUI();
    syncSettingsUI();
    applyCursor();
    syncHistoryUI();
    updateStatusHint();
  }

  function setShapeKind(kind) {
    if (!SHAPE_KINDS.includes(kind)) return;
    state.shapeKind = kind;
    syncShapeUI();
  }

  function setShapeFill(fill) {
    state.shapeFill = !!fill;
    syncShapeUI();
  }

  function setColor(color) {
    if (!state.pdfDoc) return;
    const c = normalizeHex(color);
    const inkTool = activeInkTool();
    state.colors[inkTool] = c;
    if (state.tool === 'eraser') {
      state.tool = inkTool;
      syncToolUI();
      updateStatusHint();
    }
    syncColorUI();
    syncSizeUI();
    applyCursor();
    syncHistoryUI();
  }

  function setToolSize(value, toolName) {
    const tool = toolName && TOOL_CONFIG[toolName] ? toolName : state.tool;
    const cfg = TOOL_CONFIG[tool];
    const size = clamp(Number(value) || cfg.min, cfg.min, cfg.max);
    state.sizes[tool] = Number(size.toFixed(2));
    saveToolSettings();
    syncSizeUI();
    syncSettingsUI();
    applyCursor();
  }

  function adjustSize(direction) {
    if (!state.pdfDoc) return;
    const tool = state.tool;
    const cfg = TOOL_CONFIG[tool];
    setToolSize(state.sizes[tool] + cfg.step * direction);
  }

  // ---------------------------------------------------------------------
  // Export: draw annotations as real vector content onto the original PDF
  // ---------------------------------------------------------------------

  function asciiFromBytes(u8) {
    let s = '';
    for (let i = 0; i < u8.length; i += 0x8000) {
      s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    }
    return s;
  }

  // After decrypting an encrypted PDF, the parser keeps the old cross-reference
  // streams as opaque (invalid) objects. They still mention /Encrypt and would
  // otherwise be copied into the export verbatim, making the output look
  // encrypted to PDF readers. Drop them; the writer generates fresh xref data.
  function stripStaleEncryptionObjects(pdfDoc) {
    const ctx = pdfDoc.context;
    if (!ctx || typeof ctx.enumerateIndirectObjects !== 'function') return;
    const { PDFName, PDFInvalidObject } = PDFLib;
    const entries = Array.from(ctx.enumerateIndirectObjects());
    for (const [ref, obj] of entries) {
      if (!obj) continue;
      if (PDFInvalidObject && obj instanceof PDFInvalidObject && obj.data) {
        const text = asciiFromBytes(obj.data);
        if (/\/Encrypt\b|\/Type\s*\/XRef\b/.test(text)) ctx.delete(ref);
        continue;
      }
      if (obj.dict) {
        const type = obj.dict.get(PDFName.of('Type'));
        const isXRef = type === PDFName.of('XRef');
        const isObjStm = type === PDFName.of('ObjStm');
        const hasEncrypt = !!obj.dict.get(PDFName.of('Encrypt'));
        if (isXRef || (isObjStm && hasEncrypt)) ctx.delete(ref);
      }
    }
  }

  async function loadOriginalForExport() {
    const bytes = state.originalBytes.slice();
    const options = { updateFieldAppearances: false };
    let pdfDoc;
    let decrypted = false;
    try {
      pdfDoc = await PDFLib.PDFDocument.load(bytes, options);
    } catch (err) {
      const msg = String((err && err.message) || err);
      if (!/encrypt/i.test(msg)) throw err;
      // Many exam papers are encrypted with an empty user password (owner
      // restrictions only). Decrypt with that password so we can annotate and
      // export a clean, unprotected copy.
      pdfDoc = await PDFLib.PDFDocument.load(bytes, { ...options, password: '' });
      decrypted = true;
    }
    if (decrypted) stripStaleEncryptionObjects(pdfDoc);
    return pdfDoc;
  }

  // SVG path string for a polygon/polyline given in PDF user space (y up).
  // drawSvgPath works in y-down coordinates, hence the negated y values.
  function pdfSvgPath(pdfPoints, closed) {
    let d = '';
    for (let i = 0; i < pdfPoints.length; i++) {
      d += `${i === 0 ? 'M' : 'L'} ${pdfPoints[i].x.toFixed(2)} ${(-pdfPoints[i].y).toFixed(2)} `;
    }
    if (closed) d += 'Z';
    return d;
  }

  async function buildExportBytes() {
    if (!state.originalBytes) throw new Error('No document is open.');
    const pdfDoc = await loadOriginalForExport();
    const pdfPages = pdfDoc.getPages();
    const { rgb, BlendMode, LineCapStyle } = PDFLib;

    for (const page of state.pages) {
      if (!page.strokes.length) continue;
      const target = pdfPages[page.num - 1];
      if (!target) continue;

      // PDF.js viewport transform maps PDF user space -> page coords. Invert it
      // so annotations land correctly even on rotated pages.
      const tr = page.viewportTransform;
      const a = tr[0];
      const b = tr[1];
      const c = tr[2];
      const d = tr[3];
      const e = tr[4];
      const f = tr[5];
      const det = a * d - b * c;
      if (!det) continue;
      const toPdf = (x, y) => {
        const u = x - e;
        const v = y - f;
        return { x: (d * u - c * v) / det, y: (-b * u + a * v) / det };
      };

      for (const stroke of page.strokes) {
        if (!stroke.points || !stroke.points.length) continue;
        const c01 = hexToRgb01(stroke.color);
        const color = rgb(c01.r, c01.g, c01.b);

        if (stroke.tool === 'shape') {
          if (stroke.fill) {
            for (const poly of stroke.fillPaths || []) {
              if (!poly || poly.length < 3) continue;
              const pdfPoly = poly.map((p) => toPdf(p.x, p.y));
              target.drawSvgPath(pdfSvgPath(pdfPoly, true), {
                x: 0,
                y: 0,
                scale: 1,
                color,
                opacity: SHAPE_FILL_OPACITY,
              });
            }
          }
          for (const path of stroke.linePaths || []) {
            const pp = path.points || [];
            if (!pp.length) continue;
            const pdfPts = pp.map((p) => toPdf(p.x, p.y));
            if (pdfPts.length === 1 && !path.closed) {
              target.drawCircle({
                x: pdfPts[0].x,
                y: pdfPts[0].y,
                size: Math.max(0.2, stroke.width / 2),
                color,
                opacity: 1,
              });
              continue;
            }
            target.drawSvgPath(pdfSvgPath(pdfPts, !!path.closed), {
              x: 0,
              y: 0,
              scale: 1,
              borderColor: color,
              borderWidth: Math.max(0.25, stroke.width),
              borderOpacity: 1,
              borderLineCap: LineCapStyle.Round,
            });
          }
          continue;
        }

        const isHighlighter = stroke.tool === 'highlighter';
        const opacity = isHighlighter ? HIGHLIGHT_OPACITY : 1;
        const blendMode = isHighlighter ? BlendMode.Multiply : undefined;
        // A light simplify pass keeps export paths compact without changing the
        // visible curve; pressure values ride along on the original objects.
        const simplified = simplifyPolyline(stroke.points, stroke.tool === 'pen' ? 0.06 : 0.08);
        const pts = simplified.map((p) => toPdf(p.x, p.y));

        if (pts.length === 1) {
          target.drawCircle({
            x: pts[0].x,
            y: pts[0].y,
            size: Math.max(0.3, stroke.width / 2),
            color,
            opacity,
            blendMode,
          });
          continue;
        }

        if (isHighlighter) {
          // A single filled outline keeps the opacity uniform (no dark joints).
          const tolerance = Math.max(0.12, stroke.width * 0.02);
          const hlPts = simplifyPolyline(stroke.points, tolerance).map((p) => toPdf(p.x, p.y));
          const outline = buildHighlightOutline(hlPts, stroke.width / 2);
          if (outline && outline.length >= 3) {
            target.drawSvgPath(pdfSvgPath(outline, true), { x: 0, y: 0, scale: 1, color, opacity, blendMode });
            continue;
          }
        }

        if (stroke.tool === 'pen' || stroke.tool === 'fineliner') {
          // Pen + fineliner export as one smooth filled ribbon polygon per
          // stroke: vector-clean at any zoom, uniform joins, no bead artifacts.
          const halfWidths = simplified.map((p) => {
            const factor = stroke.tool === 'pen' ? pressureFactor(p.p) : 1;
            return Math.max(0.09, (stroke.width * factor) / 2);
          });
          const outline = Geometry.buildRibbonOutline(pts, halfWidths);
          if (outline && outline.length >= 3) {
            target.drawSvgPath(pdfSvgPath(outline, true), { x: 0, y: 0, scale: 1, color, opacity, blendMode });
            continue;
          }
          const thickness = Math.max(0.2, stroke.width);
          for (let i = 1; i < pts.length; i++) {
            target.drawLine({
              start: pts[i - 1],
              end: pts[i],
              thickness,
              color,
              opacity,
              lineCap: LineCapStyle.Round,
              blendMode,
            });
          }
        } else {
          const thickness = Math.max(0.2, stroke.width);
          for (let i = 1; i < pts.length; i++) {
            target.drawLine({
              start: pts[i - 1],
              end: pts[i],
              thickness,
              color,
              opacity,
              lineCap: LineCapStyle.Round,
              blendMode,
            });
          }
        }
      }
    }
    return pdfDoc.save({ useObjectStreams: true });
  }

  async function exportAnnotatedPdf() {
    if (!state.pdfDoc || state.loading || state.exporting) return;
    if (live) finishLive(false);
    state.exporting = true;
    refreshChrome();
    try {
      // Let the "Exporting…" state paint before the synchronous pdf-lib work.
      await new Promise((resolve) => setTimeout(resolve, 40));
      const bytes = await buildExportBytes();
      const base = (state.fileName || 'document').replace(/\.pdf$/i, '');
      // Library copies live inside the app's data folder, so don't suggest
      // saving exports back into it.
      const directory = state.filePath ? state.filePath.replace(/[\\/][^\\/]*$/, '') : '';
      const result = await window.api.savePdf({
        defaultName: `${base} - annotated.pdf`,
        data: bytes,
        directory,
      });
      if (result && result.error) throw new Error(result.error);
      if (result && !result.canceled) {
        const savedName = String(result.path || '').split(/[\\/]/).pop() || 'PDF';
        if (state.item) {
          // Library documents (notebooks + imported PDFs) keep autosaving into
          // the library; exporting is just a separate copy.
          scheduleAutosave(60);
        } else {
          state.savedTop = topUndoAction();
          state.structureDirty = false;
          syncDirtyUI();
        }
        toast(`Exported “${savedName}”`, 'success', 3800);
      }
    } catch (err) {
      console.error('Export failed', err);
      toast(`Export failed: ${err && err.message ? err.message : err}`, 'error', 6000);
    } finally {
      state.exporting = false;
      refreshChrome();
    }
  }

  // ---------------------------------------------------------------------
  // Thumbnail generation (PDF bytes -> JPEG data URL for the library)
  // ---------------------------------------------------------------------

  // Opens a PDF once to learn its page count and capture a small first-page
  // JPEG thumbnail for the library card. Used by notebook creation and by
  // Finder folder import.
  async function analyzePdfBytes(bytes) {
    let doc = null;
    let pageCount = 0;
    let thumb = null;
    try {
      const arr = toUint8Array(bytes);
      const params = {
        data: arr.slice(),
        cMapUrl: new URL('vendor/cmaps/', window.location.href).href,
        cMapPacked: true,
        standardFontDataUrl: new URL('vendor/standard_fonts/', window.location.href).href,
      };
      doc = await pdfjsLib.getDocument(params).promise;
      pageCount = doc.numPages || 0;
      const page = await doc.getPage(1);
      const baseVp = page.getViewport({ scale: 1 });
      const scale = 360 / Math.max(1, baseVp.width);
      const vp = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(vp.width));
      canvas.height = Math.max(1, Math.round(vp.height));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp, background: '#ffffff' }).promise;
      thumb = canvas.toDataURL('image/jpeg', 0.82);
    } catch (err) {
      console.warn('Thumbnail generation failed', err);
    } finally {
      if (doc) {
        try {
          await doc.destroy();
        } catch (_) {}
      }
    }
    return { pageCount, thumb };
  }

  async function renderThumbnailFromBytes(bytes) {
    const info = await analyzePdfBytes(bytes);
    return info.thumb;
  }

  // ---------------------------------------------------------------------
  // Autosave (notebooks + imported PDFs), adding notebook pages
  // ---------------------------------------------------------------------

  // A fresh JSON snapshot of every page's strokes. Editable annotations are
  // stored in a sidecar next to the untouched base PDF (data/library/<id>.ink.json)
  // so they stay modifiable/erasable forever; only Export bakes them into a PDF.
  function serializeAnnotations() {
    const strokes = {};
    for (const page of state.pages) {
      if (page.strokes && page.strokes.length) strokes[page.num] = page.strokes;
    }
    return { version: 1, strokes: JSON.parse(JSON.stringify(strokes)) };
  }

  function normalizeStoredStrokes(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const s of list) {
      if (!s || typeof s !== 'object') continue;
      if (!Array.isArray(s.points) || s.points.length === 0) continue;
      if (typeof s.color !== 'string') continue;
      if (s.tool !== 'pen' && s.tool !== 'fineliner' && s.tool !== 'highlighter' && s.tool !== 'shape') continue;
      if (s.tool === 'shape' && !Array.isArray(s.linePaths)) continue;
      out.push(s);
    }
    return out;
  }

  // Builds a library-card thumbnail (JPEG data URL) from the current page 1
  // without running a full pdf-lib export or spinning up a temporary PDF.js
  // document for every autosave.
  function captureDocumentThumb() {
    const page = getPage(1);
    if (!page || !page.pageProxy) return Promise.resolve(null);
    const w = 360;
    const h = Math.max(1, Math.round(w * (page.pdfHeight / Math.max(1, page.pdfWidth))));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    let drew = false;
    if (page.rendered && page.pdfCanvas && page.pdfCanvas.width > 0) {
      try {
        ctx.drawImage(page.pdfCanvas, 0, 0, w, h);
        drew = true;
      } catch (_) {}
    }
    if (!drew) {
      const base = thumbBaseCache.get(1);
      if (base && base.canvas && base.canvas.width > 0) {
        try {
          ctx.drawImage(base.canvas, 0, 0, w, h);
          drew = true;
        } catch (_) {}
      }
    }
    if (!drew) {
      // Page 1 isn't rasterised right now; keep the previous library thumbnail
      // instead of spinning up another PDF render just to refresh it.
      releaseCanvas(canvas);
      return Promise.resolve(null);
    }
    try {
      drawInkOnThumb(ctx, page, w, h);
      const url = canvas.toDataURL('image/jpeg', 0.82);
      releaseCanvas(canvas);
      return Promise.resolve(url);
    } catch (_) {
      releaseCanvas(canvas);
      return Promise.resolve(null);
    }
  }

  // Snapshot only the pages that changed since the last successful autosave.
  // Each snapshot keeps its page revision so edits made while the IPC save is
  // in flight stay dirty for the next pass instead of being dropped.
  function buildInkSaveBatch() {
    const set = {};
    const saved = [];
    for (const num of Array.from(dirtyInkPages)) {
      const page = getPage(num);
      if (!page) {
        dirtyInkPages.delete(num);
        continue;
      }
      const version = page.inkVersion || 0;
      // Empty arrays tell the main process to remove that page from the sidecar.
      set[num] = page.strokes.length ? JSON.parse(JSON.stringify(page.strokes)) : [];
      saved.push({ num, version });
    }
    const pageNums = saved.map((s) => s.num);
    const patch = { set };
    return {
      patch,
      saved,
      pageNums,
      bytes: pageNums.length ? JSON.stringify(patch).length : 0,
    };
  }

  // Another window changed the page layout (or removed the item). Saving this
  // window's old page numbers would corrupt the shared copy, so pause autosave
  // and let the user choose between reloading the saved copy or exporting this
  // window's version first.
  let itemConflictPromptOpen = false;
  async function resolveItemConflict(res) {
    if (!state.item || state.loading || state.exporting || itemConflictPromptOpen) return false;
    const itemId = state.item.id;
    const missing = !!(res && res.missing);
    state.itemConflict = true;
    clearTimeout(autosaveTimer);
    autosaveTimer = 0;
    itemConflictPromptOpen = true;
    try {
      const ok = await confirmDialog({
        title: missing ? 'This document was removed from your library' : 'This document changed in another window',
        message: missing
          ? 'It can no longer be saved back to the library from this window. Export this version first if you want to keep it, then go back to the library.'
          : 'Its pages or page layout were changed in another window. Reload the saved copy to keep editing here. Reloading discards unsaved changes in this window, so export first if you want to keep them.',
        confirmLabel: missing ? 'Back to Library' : 'Reload saved copy',
        cancelLabel: 'Keep this window',
      });
      if (!ok) {
        toast('Autosave paused. Export this version to keep it, or go back to the library and reopen the document.', 'info', 5600);
        return false;
      }
      if (missing) {
        if (live) finishLive(false);
        await cleanupDocument();
        await refreshLibrary();
        updateStatusHint();
        return true;
      }
      const fresh = await window.api.libraryOpen(itemId);
      if (!fresh || fresh.error || !fresh.item) {
        toast(`Could not reload: ${(fresh && fresh.error) || 'unknown error'}`, 'error', 5000);
        return false;
      }
      if (!state.item || state.item.id !== itemId || state.loading || state.exporting) return false;
      if (live) finishLive(false);
      await cleanupDocument();
      const item = fresh.item;
      const name = item.fileName || `${item.title || 'document'}.pdf`;
      return await loadPdfBytes(fresh.data, {
        name,
        path: '',
        item,
        annotations: fresh.annotations || null,
      });
    } finally {
      itemConflictPromptOpen = false;
    }
  }

  // Every document backed by a library item autosaves its editable strokes
  // into that item's annotation sidecar and refreshes its thumbnail. Saves are
  // incremental (changed pages only) and skipped for the JPEG thumbnail unless
  // page 1 itself changed, so writing long PDFs stays cheap.
  function scheduleAutosave(delay = AUTOSAVE_DELAY) {
    if (!state.item || !state.pdfDoc || state.itemConflict) return;
    clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(() => {
      autosaveTimer = 0;
      if (!state.item || !state.pdfDoc) return;
      if (state.loading || state.exporting) {
        scheduleAutosave(400);
        return;
      }
      // Never stall an in-progress stroke with serialization or disk writes.
      if (live) {
        scheduleAutosave(250);
        return;
      }
      if (!isDirtyNow()) return;
      autosaveOnce();
    }, delay);
  }

  async function autosaveOnce() {
    if (autosavePromise) return autosavePromise;
    if (!state.item || !state.pdfDoc) return true;
    if (state.loading || state.exporting || live || state.itemConflict) return false;
    const itemId = state.item.id;
    const baseRev = Number(state.item.rev) || 1;
    const topAtStart = topUndoAction();
    const structureAtStart = !!state.structureDirty;
    const pagesAtStart = state.numPages;
    const batch = buildInkSaveBatch();
    const page1Dirty = batch.saved.some((s) => s.num === 1);
    autosavePromise = (async () => {
      const startedAt = performance.now();
      let ok = false;
      let conflictRes = null;
      try {
        const thumb = page1Dirty ? await captureDocumentThumb() : null;
        const payload = {
          id: itemId,
          pageCount: pagesAtStart,
          baseRev,
        };
        if (batch.pageNums.length) payload.inkPatch = batch.patch;
        if (thumb) payload.thumb = thumb;
        const res = await window.api.libraryUpdate(payload);
        if (res && res.conflict) {
          conflictRes = res;
          state.itemConflict = true;
        } else if (res && res.error) {
          throw new Error(res.error);
        } else if (state.item && state.item.id === itemId) {
          state.savedTop = topAtStart;
          if (structureAtStart && state.numPages === pagesAtStart) state.structureDirty = false;
          for (const item of batch.saved) {
            const page = getPage(item.num);
            if (page && (page.inkVersion || 0) === item.version) dirtyInkPages.delete(item.num);
          }
          if (res && res.item) {
            const merged = { ...state.item, ...res.item };
            if (res.item.thumb !== undefined) merged.thumb = res.item.thumb;
            state.item = merged;
          }
          autosaveStats.saves++;
          autosaveStats.lastPages = batch.pageNums;
          autosaveStats.lastBytes = batch.bytes;
          autosaveStats.lastMs = Math.round(performance.now() - startedAt);
          autosaveStats.lastThumb = !!thumb;
          autosaveStats.totalSavedPages += batch.pageNums.length;
          syncDirtyUI();
        }
        ok = !conflictRes;
      } catch (err) {
        console.error('Autosave failed', err);
        toast(`Couldn't save changes: ${err && err.message ? err.message : err}`, 'error', 5000);
      } finally {
        autosavePromise = null;
      }
      if (conflictRes && state.item && state.item.id === itemId) resolveItemConflict(conflictRes);
      return ok;
    })();
    return autosavePromise;
  }

  async function flushAutosave() {
    if (!state.item || !state.pdfDoc) return true;
    clearTimeout(autosaveTimer);
    autosaveTimer = 0;
    if (live) finishLive(false);
    if (state.itemConflict) return false;
    let tries = 0;
    while (state.item && state.pdfDoc) {
      if (autosavePromise) {
        await autosavePromise;
        continue;
      }
      if (!isDirtyNow()) return true;
      if (tries >= 5) break;
      tries++;
      const ok = await autosaveOnce();
      if (!ok) return false;
    }
    return !isDirtyNow();
  }

  async function addNotebookPage() {
    if (!state.isNotebook || !state.item || state.loading || state.exporting || notebookAppending) return false;
    if (live) finishLive(false);
    notebookAppending = true;
    try {
      // Persist editable ink to the sidecar first, so the base PDF we append to
      // contains no flattened ink at all.
      const flushed = await flushAutosave();
      if (!flushed) return false;
      if (state.loading || state.exporting || !state.isNotebook || !state.item) return false;
      const itemBefore = { ...state.item };
      const annotations = serializeAnnotations();
      state.loading = true;
      refreshChrome();
      showLoading(true, 'Adding page…');
      try {
        await new Promise((resolve) => setTimeout(resolve, 30));
        const base = state.originalBytes;
        if (!base || !base.byteLength) throw new Error('The notebook base PDF is unavailable.');
        const doc = await PDFLib.PDFDocument.load(base.slice());
        const paperBytes = await Geometry.buildNotebookPdf(PDFLib, {
          paper: itemBefore.paper || 'lined',
          paperOption: itemBefore.paperOption || undefined,
          pages: 1,
        });
        const paperDoc = await PDFLib.PDFDocument.load(paperBytes);
        const [copied] = await doc.copyPages(paperDoc, [0]);
        doc.addPage(copied);
        const newBytes = await doc.save({ useObjectStreams: true });
        const newCount = doc.getPageCount();
        // Save the new unannotated base PDF + page count into the library. The
        // annotation sidecar is left untouched (annotations stay editable).
        const res = await window.api.libraryUpdate({
          id: itemBefore.id,
          data: newBytes,
          pageCount: newCount,
          baseRev: Number(itemBefore.rev) || 1,
        });
        if (res && res.conflict) {
          state.loading = false;
          showLoading(false);
          resolveItemConflict(res);
          return false;
        }
        if (!res || res.error) throw new Error((res && res.error) || 'Could not save the new page.');
        const item = { ...itemBefore, ...(res.item || {}), pageCount: newCount };
        state.loading = false;
        showLoading(false);
        const ok = await loadPdfBytes(newBytes, {
          name: item.fileName || `${item.title}.pdf`,
          path: '',
          item,
          annotations,
        });
        if (!ok) return false;
        await new Promise((resolve) => setTimeout(resolve, 80));
        scrollToPageNumber(newCount);
        return true;
      } catch (err) {
        console.error('Add page failed', err);
        toast(`Could not add page: ${err && err.message ? err.message : err}`, 'error', 5500);
        return false;
      } finally {
        if (state.loading) {
          state.loading = false;
          showLoading(false);
        }
        refreshChrome();
      }
    } finally {
      notebookAppending = false;
    }
  }

  // ---------------------------------------------------------------------
  // Full-text search (⌘F)
  // ---------------------------------------------------------------------

  function normalizeFindText(s) {
    return String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  // Extracts and caches a page's text with per-item geometry (viewport scale
  // 1) so repeated searches never re-parse the same page.
  async function getPageTextModel(page) {
    if (!page || !page.pageProxy) return { text: '', entries: [] };
    const cached = pageTextModels.get(page.num);
    if (cached) {
      perfStats.textModelHits++;
      return cached;
    }
    perfStats.textModelsBuilt++;
    const model = { text: '', entries: [] };
    let content = null;
    try {
      content = await page.pageProxy.getTextContent();
    } catch (_) {
      content = null;
    }
    if (content && Array.isArray(content.items)) {
      let vpt = page.viewportTransform;
      try {
        vpt = page.pageProxy.getViewport({ scale: 1 }).transform;
      } catch (_) {}
      let text = '';
      for (const item of content.items) {
        if (!item || typeof item.str !== 'string') continue;
        const norm = item.str.replace(/\s+/g, ' ');
        if (!norm) continue;
        if (text && !text.endsWith(' ')) text += ' ';
        const start = text.length;
        text += norm;
        const it = item.transform || [1, 0, 0, 1, 0, 0];
        const tx = [
          vpt[0] * it[0] + vpt[2] * it[1],
          vpt[1] * it[0] + vpt[3] * it[1],
          vpt[0] * it[2] + vpt[2] * it[3],
          vpt[1] * it[2] + vpt[3] * it[3],
          vpt[0] * it[4] + vpt[2] * it[5] + vpt[4],
          vpt[1] * it[4] + vpt[3] * it[5] + vpt[5],
        ];
        // PDF.js reports `width` already in viewport units, while the
        // transform's x-axis carries the font scale: use its unit direction
        // so highlights line up on horizontal, rotated and skewed text alike.
        const axisLen = Math.hypot(tx[0], tx[1]) || 1;
        model.entries.push({
          start,
          end: start + norm.length,
          len: norm.length,
          box: {
            ox: tx[4],
            oy: tx[5],
            ux: tx[0] / axisLen,
            uy: tx[1] / axisLen,
            bx: tx[2],
            by: tx[3],
            width: Number(item.width) || 0,
          },
        });
      }
      model.text = text.toLowerCase();
    }
    if (state.pdfDoc && page.pageProxy) pageTextModels.set(page.num, model);
    return model;
  }

  function buildFindMatch(page, model, start, end, index) {
    const rects = [];
    const dimW = page.pdfWidth || 1;
    const dimH = page.pdfHeight || 1;
    for (const en of model.entries) {
      if (en.end <= start || en.start >= end) continue;
      const f0 = Math.max(0, start - en.start) / en.len;
      const f1 = Math.min(en.len, end - en.start) / en.len;
      if (f1 <= f0) continue;
      const b = en.box;
      const d0 = b.width * f0;
      const d1 = b.width * f1;
      const pts = [
        [b.ox + b.ux * d0, b.oy + b.uy * d0],
        [b.ox + b.ux * d1, b.oy + b.uy * d1],
        [b.ox + b.ux * d0 + b.bx, b.oy + b.uy * d0 + b.by],
        [b.ox + b.ux * d1 + b.bx, b.oy + b.uy * d1 + b.by],
      ];
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (const [x, y] of pts) {
        if (x < x0) x0 = x;
        if (y < y0) y0 = y;
        if (x > x1) x1 = x;
        if (y > y1) y1 = y;
      }
      x0 = clamp(x0, 0, dimW);
      x1 = clamp(x1, 0, dimW);
      y0 = clamp(y0, 0, dimH);
      y1 = clamp(y1, 0, dimH);
      if (x1 - x0 > 0.2 && y1 - y0 > 0.2) rects.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
    }
    const raw = model.text;
    return {
      index,
      pageNum: page.num,
      start,
      end,
      pageW: dimW,
      pageH: dimH,
      rects,
      before: raw.slice(Math.max(0, start - 28), start),
      match: raw.slice(start, end),
      after: raw.slice(end, Math.min(raw.length, end + 44)),
    };
  }

  function clearSearchHighlights() {
    for (const layer of pagesEl.querySelectorAll('.search-layer')) layer.remove();
  }

  function renderSearchHighlights() {
    clearSearchHighlights();
    const layers = new Map();
    for (const m of findMatches) {
      const page = getPage(m.pageNum);
      if (!page || !page.wrapper || !m.rects.length) continue;
      let layer = layers.get(m.pageNum);
      if (!layer) {
        layer = document.createElement('div');
        layer.className = 'search-layer';
        layer.dataset.page = String(m.pageNum);
        page.wrapper.appendChild(layer);
        layers.set(m.pageNum, layer);
      }
      for (const r of m.rects) {
        const hit = document.createElement('div');
        hit.className = 'search-hit' + (m.index === findIndex ? ' is-active' : '');
        hit.dataset.matchIndex = String(m.index);
        hit.style.left = `${((r.x / m.pageW) * 100).toFixed(3)}%`;
        hit.style.top = `${((r.y / m.pageH) * 100).toFixed(3)}%`;
        hit.style.width = `${((r.w / m.pageW) * 100).toFixed(3)}%`;
        hit.style.height = `${((r.h / m.pageH) * 100).toFixed(3)}%`;
        layer.appendChild(hit);
      }
    }
  }

  function updateFindCount() {
    if (!findCount) return;
    const q = normalizeFindText(findInput ? findInput.value : '');
    if (!q) {
      findCount.textContent = '';
      findCount.classList.remove('is-empty');
    } else if (findSearching) {
      findCount.textContent = 'Searching…';
      findCount.classList.remove('is-empty');
    } else if (!findMatches.length) {
      findCount.textContent = 'No matches';
      findCount.classList.add('is-empty');
    } else {
      findCount.textContent = `${findIndex + 1} / ${findMatches.length}`;
      findCount.classList.remove('is-empty');
    }
    const canNav = !findSearching && findMatches.length > 0;
    if (findPrev) findPrev.disabled = !canNav;
    if (findNext) findNext.disabled = !canNav;
  }

  function renderFindResults() {
    if (!findResults) return;
    findResults.innerHTML = '';
    const q = normalizeFindText(findInput ? findInput.value : '');
    if (!findOpen || !q) {
      findResults.hidden = true;
      return;
    }
    findResults.hidden = false;
    if (findSearching) {
      const note = document.createElement('div');
      note.className = 'find-empty';
      note.textContent = 'Searching…';
      findResults.appendChild(note);
      return;
    }
    if (!findMatches.length) {
      const note = document.createElement('div');
      note.className = 'find-empty';
      note.textContent = 'No matches in this document';
      findResults.appendChild(note);
      return;
    }
    const frag = document.createDocumentFragment();
    const MAX_ROWS = 300;
    for (const m of findMatches.slice(0, MAX_ROWS)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'find-result' + (m.index === findIndex ? ' is-active' : '');
      btn.dataset.matchIndex = String(m.index);
      btn.setAttribute('role', 'option');
      const pg = document.createElement('span');
      pg.className = 'find-result-page';
      pg.textContent = `p. ${m.pageNum}`;
      const tx = document.createElement('span');
      tx.className = 'find-result-text';
      tx.appendChild(document.createTextNode(m.before));
      const mark = document.createElement('mark');
      mark.textContent = m.match;
      tx.appendChild(mark);
      tx.appendChild(document.createTextNode(m.after));
      btn.append(pg, tx);
      btn.addEventListener('click', () => jumpToFindMatch(m.index, true));
      frag.appendChild(btn);
    }
    findResults.appendChild(frag);
    if (findMatches.length > MAX_ROWS) {
      const note = document.createElement('div');
      note.className = 'find-empty';
      note.textContent = `+${findMatches.length - MAX_ROWS} more — use Next (⌘G)`;
      findResults.appendChild(note);
    }
  }

  function runFindSearch() {
    const query = normalizeFindText(findInput ? findInput.value : '');
    const token = ++findSearchToken;
    clearSearchHighlights();
    findQueryText = query;
    findMatches = [];
    findIndex = -1;
    findNavigated = false;
    if (!query || !state.pdfDoc) {
      findSearching = false;
      findSearchPromise = null;
      updateFindCount();
      renderFindResults();
      return Promise.resolve([]);
    }
    findSearching = true;
    updateFindCount();
    renderFindResults();
    const pages = state.pages.slice();
    findSearchPromise = (async () => {
      const found = [];
      for (const page of pages) {
        if (token !== findSearchToken) return [];
        const model = await getPageTextModel(page);
        if (token !== findSearchToken) return [];
        if (model && model.text && model.text.length >= query.length) {
          let from = 0;
          while (from <= model.text.length - query.length) {
            const idx = model.text.indexOf(query, from);
            if (idx < 0) break;
            found.push(buildFindMatch(page, model, idx, idx + query.length, found.length));
            from = idx + Math.max(1, query.length);
          }
        }
      }
      if (token !== findSearchToken) return [];
      findMatches = found;
      findSearching = false;
      findSearchPromise = null;
      if (findMatches.length) {
        let startIdx = findMatches.findIndex((m) => m.pageNum >= (state.currentPage || 1));
        if (startIdx < 0) startIdx = 0;
        findIndex = startIdx;
      }
      renderSearchHighlights();
      renderFindResults();
      updateFindCount();
      return findMatches;
    })();
    return findSearchPromise;
  }

  function setActiveFindHighlight() {
    for (const el of pagesEl.querySelectorAll('.search-hit')) {
      el.classList.toggle('is-active', el.dataset.matchIndex === String(findIndex));
    }
    for (const el of findResults ? findResults.querySelectorAll('.find-result') : []) {
      const on = el.dataset.matchIndex === String(findIndex);
      el.classList.toggle('is-active', on);
      if (on) {
        try {
          el.scrollIntoView({ block: 'nearest' });
        } catch (_) {}
      }
    }
  }

  function jumpToFindMatch(index, scroll) {
    if (!findMatches.length) return false;
    const n = findMatches.length;
    findIndex = ((Math.round(Number(index) || 0) % n) + n) % n;
    findNavigated = true;
    setActiveFindHighlight();
    updateFindCount();
    const m = findMatches[findIndex];
    if (scroll) {
      if (state.presentation) {
        // Search bar is only available outside Rotate & Focus.
      } else {
        scrollToPageNumber(m.pageNum);
        const page = getPage(m.pageNum);
        if (page && page.wrapper && m.rects.length) {
          const first = m.rects[0];
          const pr = page.wrapper.getBoundingClientRect();
          const vr = viewer.getBoundingClientRect();
          const relY = (first.y + first.h / 2) / (m.pageH || 1);
          const targetTop = pr.top + relY * pr.height;
          if (!isRotatedView()) {
            viewer.scrollTop += targetTop - (vr.top + vr.height * 0.32);
          }
          updatePageIndicator();
          activateVisiblePages();
        }
      }
    }
    return true;
  }

  async function findStep(direction) {
    if (!state.pdfDoc || state.loading || state.exporting) return false;
    if (!findOpen) {
      openFind();
      if (!normalizeFindText(findInput ? findInput.value : '')) return false;
    }
    const q = normalizeFindText(findInput ? findInput.value : '');
    if (!q) return false;
    if (findDebounceTimer) {
      clearTimeout(findDebounceTimer);
      findDebounceTimer = 0;
      await runFindSearch();
    } else if (findSearching && findSearchPromise) {
      await findSearchPromise;
    } else if (findQueryText !== q) {
      await runFindSearch();
    }
    if (!findMatches.length) return false;
    if (!findNavigated && findIndex >= 0) return jumpToFindMatch(findIndex, true);
    return jumpToFindMatch(findIndex + (direction < 0 ? -1 : 1), true);
  }

  function scheduleFindSearch() {
    clearTimeout(findDebounceTimer);
    findDebounceTimer = setTimeout(() => {
      findDebounceTimer = 0;
      runFindSearch();
    }, 140);
  }

  function openFind() {
    if (state.presentation) {
      toast('Exit Rotate & Focus to search', 'info', 2200);
      return false;
    }
    if (!state.pdfDoc || state.loading || state.exporting || state.notebookModalOpen) return false;
    if (findOpen && findBar && !findBar.hidden) {
      if (findInput) {
        findInput.focus({ preventScroll: true });
        findInput.select();
      }
      return true;
    }
    closeLibMenus();
    closePagesMenu();
    if (colorPickerIsOpen()) closeColorPicker({ restoreFocus: false });
    setSettingsOpen(false);
    findOpen = true;
    if (findBar) findBar.hidden = false;
    if (findInput) {
      findInput.focus({ preventScroll: true });
      findInput.select();
    }
    const q = normalizeFindText(findInput ? findInput.value : '');
    if (q) {
      if (findQueryText !== q || !findMatches.length) runFindSearch();
      else {
        renderFindResults();
        updateFindCount();
      }
    } else {
      renderFindResults();
      updateFindCount();
    }
    return true;
  }

  function closeFind(resetInput) {
    clearTimeout(findDebounceTimer);
    findDebounceTimer = 0;
    findSearchToken++;
    findSearching = false;
    findSearchPromise = null;
    findOpen = false;
    findMatches = [];
    findIndex = -1;
    findQueryText = '';
    findNavigated = false;
    if (findBar) findBar.hidden = true;
    if (findResults) {
      findResults.hidden = true;
      findResults.innerHTML = '';
    }
    clearSearchHighlights();
    if (findInput) {
      if (resetInput) findInput.value = '';
      if (document.activeElement === findInput) findInput.blur();
    }
    if (findCount) {
      findCount.textContent = '';
      findCount.classList.remove('is-empty');
    }
    if (findPrev) findPrev.disabled = true;
    if (findNext) findNext.disabled = true;
  }

  // ---------------------------------------------------------------------
  // Page management (regular view): insert / delete / reorder / rotate /
  // extract. All operations rebuild the base PDF with pdf-lib and reload the
  // document with annotations remapped (and transformed on rotation).
  // ---------------------------------------------------------------------

  function closePagesMenu() {
    if (!pagesMenu) return;
    pagesMenuOpen = false;
    pagesMenu.hidden = true;
    if (btnPages) {
      btnPages.setAttribute('aria-expanded', 'false');
      btnPages.classList.toggle('is-active', !!state.pageSelectMode);
    }
  }

  // Anchors a fixed-position popover directly under (or above) its trigger
  // button, clamped inside the window. Every dropdown in the app opens beside
  // the control that spawned it.
  function anchorPopover(pop, trigger, opts) {
    if (!pop || !trigger) return;
    const o = opts || {};
    const gap = o.gap == null ? 6 : o.gap;
    const margin = o.margin == null ? 8 : o.margin;
    const tr = trigger.getBoundingClientRect();
    const pw = pop.offsetWidth;
    const ph = pop.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = tr.left;
    if (o.align === 'right') left = tr.right - pw;
    left = clamp(left, margin, Math.max(margin, vw - margin - pw));
    let top = tr.bottom + gap;
    if (top + ph > vh - margin && tr.top - gap - ph >= margin) top = tr.top - gap - ph;
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  }

  function positionPagesMenu() {
    if (!pagesMenu || pagesMenu.hidden || !btnPages) return;
    anchorPopover(pagesMenu, btnPages, { gap: 6, margin: 10 });
  }

  function syncPagesMenuUI() {
    if (!pagesMenu) return;
    const selectedCount = state.selectedPages.size;
    const usingSelection = state.pageSelectMode && selectedCount > 0;
    if (pagesSelectLabel) {
      pagesSelectLabel.textContent = state.pageSelectMode
        ? selectedCount
          ? `Done selecting (${selectedCount})`
          : 'Done selecting'
        : 'Select pages…';
    }
    if (pagesDeleteLabel) {
      pagesDeleteLabel.textContent = usingSelection
        ? `Delete ${selectedCount} selected page${selectedCount === 1 ? '' : 's'}`
        : 'Delete current page';
    }
    if (pagesExtractLabel) {
      pagesExtractLabel.textContent = usingSelection
        ? `Extract ${selectedCount} page${selectedCount === 1 ? '' : 's'} as PDF…`
        : 'Extract current page as PDF…';
    }
    const busy = state.loading || state.exporting || pageOpBusy || !state.pdfDoc || state.presentation;
    for (const btn of pagesMenu.querySelectorAll('[data-page-action]')) {
      const act = btn.dataset.pageAction;
      let disabled = !!busy;
      if (act === 'delete') {
        disabled = disabled || (usingSelection ? selectedCount >= state.numPages : state.numPages <= 1);
      }
      if (act === 'clear-ink') {
        const curPage = getPage(state.currentPage);
        disabled = disabled || !curPage || !curPage.strokes || curPage.strokes.length === 0;
      }
      btn.disabled = disabled;
      if (act === 'select-pages') btn.classList.toggle('is-active', !!state.pageSelectMode);
    }
  }

  function openPagesMenu() {
    if (!pagesMenu || !state.pdfDoc || state.loading || state.exporting || pageOpBusy || state.presentation) return false;
    closeLibMenus();
    closeZoomMenu();
    if (colorPickerIsOpen()) closeColorPicker({ restoreFocus: false });
    setSettingsOpen(false);
    syncPagesMenuUI();
    pagesMenuOpen = true;
    pagesMenu.hidden = false;
    if (btnPages) {
      btnPages.setAttribute('aria-expanded', 'true');
      btnPages.classList.add('is-active');
    }
    positionPagesMenu();
    return true;
  }

  function togglePagesMenu() {
    if (pagesMenuOpen) closePagesMenu();
    else openPagesMenu();
  }

  function syncZoomMenuUI() {
    if (!zoomMenu) return;
    const fitWidthActive = state.fitMode && state.fitKind === 'width';
    const fitPageActive = state.fitMode && state.fitKind === 'page';
    for (const btn of zoomMenu.querySelectorAll('[data-zoom]')) {
      const val = btn.dataset.zoom;
      let active = false;
      if (val === 'fit-width') active = fitWidthActive;
      else if (val === 'fit-page') active = fitPageActive;
      else active = !state.fitMode && Math.abs(state.zoom - Number(val)) < 0.005;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
      btn.disabled = !state.pdfDoc || !!state.presentation;
    }
  }

  function closeZoomMenu() {
    if (!zoomMenu) return;
    zoomMenuOpen = false;
    zoomMenu.hidden = true;
    if (btnZoomMenu) btnZoomMenu.setAttribute('aria-expanded', 'false');
  }

  function openZoomMenu() {
    if (!zoomMenu || !state.pdfDoc || state.presentation) return false;
    closeLibMenus();
    if (colorPickerIsOpen()) closeColorPicker({ restoreFocus: false });
    if (pagesMenuOpen) closePagesMenu();
    setSettingsOpen(false);
    syncZoomMenuUI();
    zoomMenuOpen = true;
    zoomMenu.hidden = false;
    if (btnZoomMenu) btnZoomMenu.setAttribute('aria-expanded', 'true');
    anchorPopover(zoomMenu, btnZoomMenu, { gap: 6, margin: 10 });
    return true;
  }

  function toggleZoomMenu() {
    if (zoomMenuOpen) closeZoomMenu();
    else openZoomMenu();
  }

  function applyZoomChoice(value) {
    closeZoomMenu();
    if (value === 'fit-width') {
      fitWidth();
      return;
    }
    if (value === 'fit-page') {
      fitPage();
      return;
    }
    const z = Number(value);
    if (isFinite(z) && z > 0) setZoom(clamp(z, 0.25, 5), { fit: false });
  }

  function syncThumbSelectionUI() {
    if (thumbList) thumbList.classList.toggle('is-select-mode', !!state.pageSelectMode);
    for (const [num, rec] of thumbEls) {
      const on = state.selectedPages.has(num);
      rec.btn.classList.toggle('is-selected', on);
      if (on) rec.btn.setAttribute('aria-pressed', 'true');
      else rec.btn.removeAttribute('aria-pressed');
    }
    if (btnPages) btnPages.classList.toggle('is-active', pagesMenuOpen || !!state.pageSelectMode);
    syncPagesMenuUI();
  }

  function setPageSelectMode(on) {
    if (on && (!state.pdfDoc || state.presentation)) return false;
    state.pageSelectMode = !!on;
    state.selectedPages.clear();
    if (on) {
      const cur = clamp(state.currentPage || 1, 1, Math.max(1, state.numPages));
      state.selectedPages.add(cur);
      thumbAnchor = cur;
    } else {
      thumbAnchor = null;
    }
    syncThumbSelectionUI();
    return true;
  }

  function handleThumbClick(num, e) {
    const mod = !!(e && (e.metaKey || e.ctrlKey || e.shiftKey));
    if (!state.pageSelectMode && !mod) {
      scrollToPageNumber(num);
      return;
    }
    if (!state.pageSelectMode) {
      state.pageSelectMode = true;
      state.selectedPages.clear();
      thumbAnchor = state.currentPage || num;
    }
    if (e && e.shiftKey && thumbAnchor) {
      const a = Math.min(thumbAnchor, num);
      const b = Math.max(thumbAnchor, num);
      for (let n = a; n <= b; n++) if (getPage(n)) state.selectedPages.add(n);
    } else {
      if (state.selectedPages.has(num)) state.selectedPages.delete(num);
      else state.selectedPages.add(num);
      thumbAnchor = num;
    }
    syncThumbSelectionUI();
  }

  // Maps a point from the old page viewport space into the viewport space the
  // same page will have once its /Rotate is changed by `delta` degrees.
  function transformStrokesForRotation(strokes, page, delta) {
    const clone = strokes && strokes.length ? JSON.parse(JSON.stringify(strokes)) : [];
    if (!delta || !clone.length || !page || !page.pageProxy) return clone;
    const oldRot = (((Number(page.pageProxy.rotate) || 0) % 360) + 360) % 360;
    const newRot = (((oldRot + delta) % 360) + 360) % 360;
    let newVp = null;
    try {
      newVp = page.pageProxy.getViewport({ scale: 1, rotation: newRot });
    } catch (_) {
      return clone;
    }
    const a = page.viewportTransform;
    const b = newVp.transform;
    const det = a[0] * a[3] - a[1] * a[2];
    if (!det) return clone;
    const mapPt = (p) => {
      if (!p || typeof p.x !== 'number' || typeof p.y !== 'number') return p;
      const u = p.x - a[4];
      const v = p.y - a[5];
      const px = (a[3] * u - a[2] * v) / det;
      const py = (-a[1] * u + a[0] * v) / det;
      return {
        ...p,
        x: round2(b[0] * px + b[2] * py + b[4]),
        y: round2(b[1] * px + b[3] * py + b[5]),
      };
    };
    for (const s of clone) {
      if (Array.isArray(s.points)) s.points = s.points.map(mapPt);
      if (Array.isArray(s.linePaths)) {
        for (const path of s.linePaths) {
          if (path && Array.isArray(path.points)) path.points = path.points.map(mapPt);
        }
      }
      if (Array.isArray(s.fillPaths)) {
        s.fillPaths = s.fillPaths.map((poly) => (Array.isArray(poly) ? poly.map(mapPt) : poly));
      }
    }
    return clone;
  }

  async function applyPagePlan(plan, opts = {}) {
    if (!state.pdfDoc || state.loading || state.exporting || pageOpBusy || state.presentation) return false;
    if (!Array.isArray(plan) || !plan.length) return false;
    if (live) finishLive(false);
    pageOpBusy = true;
    closeLibMenus();
    closePagesMenu();
    closeFind();
    let loadingShown = false;
    try {
      const flushed = await flushAutosave();
      if (!flushed) throw new Error('Could not save pending changes first.');
      if (!state.pdfDoc) return false;
      state.loading = true;
      loadingShown = true;
      refreshChrome();
      showLoading(true, opts.label || 'Updating pages…');
      await new Promise((resolve) => setTimeout(resolve, 30));
      const itemBefore = state.item ? { ...state.item } : null;
      const oldPages = state.pages.slice();
      const src = await loadOriginalForExport();
      const out = await PDFLib.PDFDocument.create();
      const annotations = { version: 1, strokes: {} };
      let paperDoc = null;
      for (const entry of plan) {
        if (!entry) continue;
        if (entry.type === 'src') {
          const oldIndex = Number(entry.oldIndex);
          if (!(oldIndex >= 0 && oldIndex < oldPages.length)) continue;
          const [copied] = await out.copyPages(src, [oldIndex]);
          const delta = Number(entry.rotateDelta) || 0;
          if (delta) {
            let cur = 0;
            try {
              cur = (copied.getRotation && copied.getRotation().angle) || 0;
            } catch (_) {}
            copied.setRotation(PDFLib.degrees((((cur + delta) % 360) + 360) % 360));
          }
          out.addPage(copied);
          const oldPage = oldPages[oldIndex];
          const strokes = transformStrokesForRotation(oldPage ? oldPage.strokes : [], oldPage, delta);
          if (strokes.length) annotations.strokes[out.getPageCount()] = strokes;
        } else if (entry.type === 'blank') {
          const refIndex = clamp(Number(entry.sizeFrom) || 0, 0, Math.max(0, src.getPageCount() - 1));
          const ref = src.getPage(refIndex);
          const size = ref.getSize();
          const blank = out.addPage([size.width, size.height]);
          try {
            blank.setRotation(ref.getRotation());
          } catch (_) {}
        } else if (entry.type === 'paper') {
          if (!paperDoc) {
            const paperBytes = await Geometry.buildNotebookPdf(PDFLib, {
              paper: (itemBefore && itemBefore.paper) || 'lined',
              paperOption: (itemBefore && itemBefore.paperOption) || undefined,
              pages: 1,
            });
            paperDoc = await PDFLib.PDFDocument.load(paperBytes);
          }
          const [copied] = await out.copyPages(paperDoc, [0]);
          out.addPage(copied);
        }
      }
      const newCount = out.getPageCount();
      if (newCount < 1) throw new Error('A document needs at least one page.');
      const newBytes = await out.save({ useObjectStreams: true });
      let nextItem = itemBefore;
      if (itemBefore) {
        if (!window.api || typeof window.api.libraryUpdate !== 'function') {
          throw new Error('Library storage is unavailable.');
        }
        const res = await window.api.libraryUpdate({
          id: itemBefore.id,
          data: newBytes,
          pageCount: newCount,
          baseRev: Number(itemBefore.rev) || 1,
          annotations,
        });
        if (res && res.conflict) {
          state.loading = false;
          loadingShown = false;
          showLoading(false);
          const conflictErr = new Error('This document changed in another window.');
          conflictErr.itemConflict = res;
          throw conflictErr;
        }
        if (!res || res.error) throw new Error((res && res.error) || 'Could not save the updated pages.');
        nextItem = { ...itemBefore, ...(res.item || {}), pageCount: newCount };
      }
      state.loading = false;
      loadingShown = false;
      showLoading(false);
      const meta = {
        name: nextItem ? nextItem.fileName || `${nextItem.title}.pdf` : state.fileName || 'document.pdf',
        path: '',
        item: nextItem,
        annotations,
        skipLibrary: !nextItem,
      };
      const loaded = await loadPdfBytes(newBytes, meta);
      if (!loaded) return false;
      const target = clamp(Math.round(Number(opts.targetPage) || 1), 1, newCount);
      await new Promise((resolve) => setTimeout(resolve, 60));
      scrollToPageNumber(target);
      return true;
    } catch (err) {
      if (err && err.itemConflict) {
        // The page plan was built against an older layout than the saved copy.
        // Nothing was written; let the user reload or export this version.
        resolveItemConflict(err.itemConflict);
        return false;
      }
      console.error('Page action failed', err);
      toast(`Could not update pages: ${err && err.message ? err.message : err}`, 'error', 5500);
      return false;
    } finally {
      pageOpBusy = false;
      if (loadingShown || state.loading) {
        state.loading = false;
        showLoading(false);
      }
      refreshChrome();
      syncThumbSelectionUI();
    }
  }

  async function movePageToPosition(fromNum, insertBeforeIndex) {
    const n = state.numPages;
    if (!state.pdfDoc || state.presentation || state.loading || state.exporting || pageOpBusy) return false;
    const from = Math.round(Number(fromNum)) - 1;
    if (!(from >= 0 && from < n)) return false;
    let target = clamp(Math.round(Number(insertBeforeIndex)) || 0, 0, n);
    if (from < target) target -= 1;
    target = clamp(target, 0, n - 1);
    if (target === from) return false;
    const order = [];
    for (let i = 0; i < n; i++) order.push(i);
    order.splice(from, 1);
    order.splice(target, 0, from);
    const newIndex = order.indexOf(from);
    const plan = order.map((oldIndex) => ({ type: 'src', oldIndex, rotateDelta: 0 }));
    return await applyPagePlan(plan, { targetPage: newIndex + 1, label: 'Reordering pages…' });
  }

  // Builds a standalone PDF containing only `nums` (1-based), with the ink on
  // those pages flattened in. Returns { bytes, selected }.
  async function buildExtractedBytes(nums) {
    const selected = Array.from(new Set(nums))
      .filter((n) => getPage(n))
      .sort((a, b) => a - b);
    if (!selected.length) throw new Error('No pages selected.');
    const flat = await buildExportBytes();
    const flatDoc = await PDFLib.PDFDocument.load(flat);
    const out = await PDFLib.PDFDocument.create();
    const copied = await out.copyPages(
      flatDoc,
      selected.map((n) => n - 1)
    );
    for (const p of copied) out.addPage(p);
    const bytes = await out.save({ useObjectStreams: true });
    return { bytes, selected };
  }

  async function extractPagesToPdf(nums) {
    if (!state.pdfDoc || state.loading || state.exporting || pageOpBusy || state.presentation) return false;
    if (!Array.from(new Set(nums)).some((n) => getPage(n))) return false;
    closePagesMenu();
    state.exporting = true;
    refreshChrome();
    showLoading(true, 'Extracting pages…');
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      const { bytes, selected } = await buildExtractedBytes(nums);
      const base = (state.fileName || 'document').replace(/\.pdf$/i, '');
      const directory = state.filePath ? state.filePath.replace(/[\\/][^\\/]*$/, '') : '';
      const defaultName =
        selected.length === 1 ? `${base} - page ${selected[0]}.pdf` : `${base} - ${selected.length} pages.pdf`;
      const result = await window.api.savePdf({ defaultName, data: bytes, directory });
      if (result && result.error) throw new Error(result.error);
      if (result && !result.canceled) {
        const savedName = String(result.path || '').split(/[\\/]/).pop() || 'PDF';
        setPageSelectMode(false);
        toast(`Extracted ${selected.length} page${selected.length === 1 ? '' : 's'} to “${savedName}”`, 'success', 3600);
        return true;
      }
      return false;
    } catch (err) {
      console.error('Extract pages failed', err);
      toast(`Could not extract pages: ${err && err.message ? err.message : err}`, 'error', 5500);
      return false;
    } finally {
      state.exporting = false;
      showLoading(false);
      refreshChrome();
    }
  }

  async function handlePageAction(action) {
    if (!state.pdfDoc || state.loading || state.exporting || pageOpBusy || state.presentation) return false;
    const cur = clamp(state.currentPage || 1, 1, state.numPages);
    const selectedSorted = Array.from(state.selectedPages)
      .filter((n) => getPage(n))
      .sort((a, b) => a - b);
    const useSel = state.pageSelectMode && selectedSorted.length > 0;
    const targetNums = useSel ? selectedSorted : [cur];
    switch (action) {
      case 'insert-before':
      case 'insert-after': {
        closePagesMenu();
        const before = action === 'insert-before';
        const slot = before ? cur - 1 : cur;
        const makeBlank = () => (state.isNotebook ? { type: 'paper' } : { type: 'blank', sizeFrom: cur - 1 });
        const plan = [];
        for (let i = 0; i < state.pages.length; i++) {
          if (i === slot) plan.push(makeBlank());
          plan.push({ type: 'src', oldIndex: i, rotateDelta: 0 });
        }
        if (slot >= state.pages.length) plan.push(makeBlank());
        const ok = await applyPagePlan(plan, { targetPage: slot + 1, label: 'Inserting blank page…' });
        if (ok) toast('Inserted a blank page', 'success', 2400);
        return ok;
      }
      case 'rotate-cw':
      case 'rotate-ccw': {
        closePagesMenu();
        const delta = action === 'rotate-cw' ? 90 : -90;
        const set = new Set(targetNums);
        const plan = state.pages.map((_, i) => ({
          type: 'src',
          oldIndex: i,
          rotateDelta: set.has(i + 1) ? delta : 0,
        }));
        const ok = await applyPagePlan(plan, { targetPage: cur, label: 'Rotating page…' });
        if (ok) {
          toast(
            `Rotated ${targetNums.length} page${targetNums.length === 1 ? '' : 's'} 90° ${
              delta > 0 ? 'clockwise' : 'counter-clockwise'
            }`,
            'success',
            2600
          );
        }
        return ok;
      }
      case 'delete': {
        closePagesMenu();
        if (targetNums.length >= state.numPages) {
          toast('A document needs at least one page.', 'error', 3000);
          return false;
        }
        const delSet = new Set(targetNums);
        const kept = [];
        for (let i = 1; i <= state.numPages; i++) if (!delSet.has(i)) kept.push(i);
        let targetOld = cur;
        if (delSet.has(cur)) targetOld = kept.find((n) => n > cur) || kept[kept.length - 1] || kept[0];
        const targetIndex = Math.max(0, kept.indexOf(targetOld));
        const plan = kept.map((n) => ({ type: 'src', oldIndex: n - 1, rotateDelta: 0 }));
        const ok = await applyPagePlan(plan, {
          targetPage: targetIndex + 1,
          label: targetNums.length === 1 ? 'Deleting page…' : `Deleting ${targetNums.length} pages…`,
        });
        if (ok) toast(`Deleted ${targetNums.length} page${targetNums.length === 1 ? '' : 's'}`, 'success', 2400);
        return ok;
      }
      case 'select-pages': {
        closePagesMenu();
        setPageSelectMode(!state.pageSelectMode);
        return true;
      }
      case 'extract': {
        return await extractPagesToPdf(targetNums);
      }
      case 'clear-ink': {
        closePagesMenu();
        return await clearCurrentPage();
      }
      default:
        return false;
    }
  }

  // ---------------------------------------------------------------------
  // Opening / closing documents
  // ---------------------------------------------------------------------

  async function cleanupDocument() {
    if (confirmResolver) closeConfirm(false);
    closeColorPicker({ restoreFocus: false });
    cancelNotebookHold();
    notebookAppending = false;
    if (live) finishLive(true);
    if (liveRaf) {
      cancelAnimationFrame(liveRaf);
      liveRaf = 0;
    }
    if (scrollRaf) {
      cancelAnimationFrame(scrollRaf);
      scrollRaf = 0;
    }
    clearTimeout(viewerResizeTimer);
    viewerResizeTimer = 0;
    clearTimeout(zoomSettleTimer);
    zoomSettleTimer = 0;
    zoomSettling = false;
    for (const id of redrawRafs.values()) cancelAnimationFrame(id);
    redrawRafs.clear();
    renderQueue = [];
    retainedPages = [];
    if (io) {
      io.disconnect();
      io = null;
    }
    if (viewerRO) {
      viewerRO.disconnect();
      viewerRO = null;
    }
    teardownThumbnails();
    for (const page of state.pages) {
      releasePageCompletely(page);
      try {
        if (page.pageProxy && typeof page.pageProxy.cleanup === 'function') page.pageProxy.cleanup();
      } catch (_) {}
      if (page.wrapper) {
        page.wrapper.remove();
        page.wrapper = null;
      }
      page.pageProxy = null;
      page.strokes = [];
    }
    pageByNumber.clear();
    pageByWrapper.clear();
    // Leave presentation / fullscreen-view when returning to the library so
    // the home screen is never stuck with hidden chrome or a rotated stage.
    resetViewModesForCleanup();
    if (state.notebookModalOpen) closeNotebookModal();
    state.settingsOpen = false;
    closePagesMenu();
    closeFind(true);
    pageTextModels.clear();
    state.selectedPages.clear();
    state.pageSelectMode = false;
    dragPageNum = null;
    thumbDropPos = null;
    thumbAnchor = null;
    if (thumbList) thumbList.classList.remove('is-select-mode');
    clearTimeout(autosaveTimer);
    autosaveTimer = 0;
    state.pages = [];
    state.numPages = 0;
    state.undoStack = [];
    state.redoStack = [];
    state.savedTop = null;
    state.structureDirty = false;
    state.currentPage = 1;
    state.fitMode = true;
    state.fitKind = 'width';
    state.zoom = 1;
    dirtyInkPages.clear();
    state.fileName = '';
    state.filePath = '';
    state.originalBytes = null;
    state.item = null;
    state.itemConflict = false;
    state.isNotebook = false;
    const doc = state.pdfDoc;
    state.pdfDoc = null;
    if (doc) {
      try {
        await doc.destroy();
      } catch (_) {}
    }
    pagesEl.innerHTML = '';
    pagesEl.style.width = '';
    pagesEl.style.height = '';
    pagesEl.style.minWidth = '';
    pagesEl.classList.remove('is-rotated');
    document.body.classList.remove('has-document');
    syncViewModeUI();
    syncDirtyUI();
    syncHistoryUI();
    syncZoomUI();
    updateFileInfo();
    updatePageIndicator();
  }

  async function loadPdfBytes(data, meta = {}) {
    if (state.loading || state.exporting) return false;
    // Library documents autosave: never drop pending edits when replacing the
    // current document (going home, opening another file or picking another card).
    if (state.pdfDoc && state.item) {
      if (live) finishLive(false);
      const flushed = await flushAutosave();
      if (!flushed) return false;
      if (state.loading || state.exporting) return false;
    }
    let bytes;
    try {
      bytes = toUint8Array(data);
    } catch (_) {
      toast('Unsupported file data.', 'error', 5000);
      return false;
    }
    if (!bytes.byteLength) {
      toast('That file is empty.', 'error', 4500);
      return false;
    }

    const token = ++docLoadToken;
    state.loading = true;
    let success = false;
    refreshChrome();
    showLoading(true, 'Opening PDF…');

    try {
      await cleanupDocument();
      if (token !== docLoadToken) return false;

      const original = bytes.slice();
      const params = {
        data: bytes.slice(),
        cMapUrl: new URL('vendor/cmaps/', window.location.href).href,
        cMapPacked: true,
        standardFontDataUrl: new URL('vendor/standard_fonts/', window.location.href).href,
      };
      const task = pdfjsLib.getDocument(params);
      task.onProgress = ({ loaded, total }) => {
        if (total > 0) {
          const pct = Math.min(100, Math.round((loaded / total) * 100));
          showLoading(true, `Opening PDF… ${pct}%`);
        }
      };
      const pdfDoc = await task.promise;
      state.pdfDoc = pdfDoc;
      state.originalBytes = original;
      state.fileName = meta.name || (meta.item && meta.item.fileName) || 'document.pdf';
      state.filePath = meta.path || '';
      state.numPages = pdfDoc.numPages;
      state.item = meta.item || null;
      state.itemConflict = false;
      state.isNotebook = !!(meta.item && meta.item.kind === 'notebook');

      // Collect page sizes in batches so large documents stay responsive.
      const pages = new Array(pdfDoc.numPages);
      const BATCH = 16;
      for (let start = 1; start <= pdfDoc.numPages; start += BATCH) {
        const end = Math.min(pdfDoc.numPages, start + BATCH - 1);
        showLoading(true, `Preparing pages… ${end} / ${pdfDoc.numPages}`);
        const batch = [];
        for (let n = start; n <= end; n++) batch.push(pdfDoc.getPage(n));
        const loaded = await Promise.all(batch);
        for (let i = 0; i < loaded.length; i++) {
          const proxy = loaded[i];
          const num = start + i;
          const vp = proxy.getViewport({ scale: 1 });
          pages[num - 1] = {
            num,
            pageProxy: proxy,
            pdfWidth: vp.width,
            pdfHeight: vp.height,
            viewportTransform: vp.transform.slice(),
            strokes: [],
            wrapper: null,
            pdfCanvas: null,
            overlay: null,
            rendered: false,
            hasBitmap: false,
            renderZoom: 0,
            renderViewport: null,
            renderTask: null,
            renderScheduled: false,
            scheduledZoom: 0,
            visible: false,
            inkVersion: 0,
          };
        }
      }
      state.pages = pages;
      for (const page of pages) pageByNumber.set(page.num, page);

      // Restore editable annotations saved in the library sidecar. Strokes are
      // stored in PDF viewport space (scale 1), exactly like live strokes, so
      // they can be redrawn, erased and undone just like freshly drawn ink.
      const storedStrokes = meta.annotations && meta.annotations.strokes ? meta.annotations.strokes : null;
      if (storedStrokes && typeof storedStrokes === 'object') {
        for (const page of pages) {
          const list = storedStrokes[page.num] || storedStrokes[String(page.num)];
          if (Array.isArray(list) && list.length) page.strokes = normalizeStoredStrokes(list);
        }
      }

      const frag = document.createDocumentFragment();
      for (const page of pages) {
        const wrapper = document.createElement('div');
        wrapper.className = 'page';
        wrapper.dataset.page = String(page.num);
        const tag = document.createElement('span');
        tag.className = 'page-tag';
        tag.textContent = String(page.num);
        wrapper.appendChild(tag);
        page.wrapper = wrapper;
        pageByWrapper.set(wrapper, page);
        // Even before the lazy renderer creates the overlay canvas, a
        // pointer-down on the page wrapper should start ink rather than be
        // ignored; the overlay's own listener handles events once it exists.
        wrapper.addEventListener('pointerdown', (e) => {
          if (e.target === page.overlay) return;
          onPointerDown(page, e);
        });
        frag.appendChild(wrapper);
      }
      pagesEl.appendChild(frag);

      document.body.classList.add('has-document');
      viewer.scrollTop = 0;
      viewer.scrollLeft = 0;
      state.currentPage = 1;

      state.fitMode = true;
      state.zoom = computeFitZoom(state.fitKind);
      for (const page of pages) applyPageSize(page);
      // Recreate the page/scroll observers for this document (cleanupDocument
      // disconnects the previous ones), observing the new wrappers.
      setupObservers();
      setupThumbnails(pages);
      applyCursor();

      // Imported PDFs are copied into the library so they show up on the home
      // screen next time. Notebooks already carry their library item.
      if (!meta.item && !meta.skipLibrary && window.api && typeof window.api.libraryAdd === 'function') {
        showLoading(true, 'Adding to library…');
        try {
          const titleSource = state.fileName || 'document.pdf';
          const title = titleSource.replace(/\.pdf$/i, '') || titleSource;
          const thumb = await renderThumbnailFromBytes(original);
          const res = await window.api.libraryAdd({
            kind: 'pdf',
            title,
            fileName: titleSource,
            sourcePath: meta.path || null,
            pageCount: state.numPages,
            data: original.slice(),
            thumb,
          });
          if (res && res.item && state.pdfDoc === pdfDoc) {
            state.item = res.item;
            state.isNotebook = false;
          }
        } catch (err) {
          console.warn('Could not add PDF to library', err);
        }
      }

      success = true;
      return true;
    } catch (err) {
      console.error('Failed to open PDF', err);
      const message =
        err && err.name === 'PasswordException'
          ? 'This PDF is password-protected. Remove its password and try again.'
          : err && err.message
            ? err.message
            : String(err);
      toast(`Could not open PDF: ${message}`, 'error', 6000);
      try {
        await cleanupDocument();
      } catch (_) {}
      return false;
    } finally {
      state.loading = false;
      showLoading(false);
      refreshChrome();
      if (success) {
        // A freshly opened document (including restored editable annotations)
        // is the saved state: edits made from now on are what triggers autosave.
        state.savedTop = topUndoAction();
        state.structureDirty = false;
        activateVisiblePages();
        updatePageIndicator();
        syncDirtyUI();
        updateFileInfo();
        viewer.focus({ preventScroll: true });
      }
    }
  }

  function confirmDiscardConflict(kind) {
    return confirmDialog({
      title: 'Discard unsaved changes?',
      message:
        kind === 'close'
          ? 'This document changed in another window, so this window’s changes could not be saved. Closing now will discard them. Export first if you want to keep them.'
          : 'This document changed in another window, so this window’s changes could not be saved. Continuing will discard them. Export first if you want to keep them.',
      confirmLabel: kind === 'close' ? 'Discard and Close' : 'Discard & continue',
      cancelLabel: 'Keep editing',
    });
  }

  async function confirmDiscardDirty() {
    if (state.loading || state.exporting) return false;
    if (!state.pdfDoc) return true;
    if (state.item) {
      // Library documents (notebooks + imported PDFs) autosave, so pending
      // edits are flushed rather than discarded. If a conflict paused autosave,
      // the user explicitly chooses whether to discard this window's version.
      if (live) finishLive(false);
      if (state.itemConflict) return confirmDiscardConflict('continue');
      return flushAutosave();
    }
    if (!state.dirty) return true;
    return confirmDialog({
      title: 'Discard your annotations?',
      message: 'You have annotations that have not been saved. Opening another document will discard them.',
      confirmLabel: 'Discard & continue',
      cancelLabel: 'Keep editing',
    });
  }

  // Opens a PDF picked or dropped from disk. If the same file was imported
  // before, its library copy may hold autosaved annotations, so reopen that
  // saved copy instead of replacing it with the unannotated file on disk.
  async function openDiskPdf({ name, path: sourcePath, data }) {
    if (sourcePath && window.api && typeof window.api.libraryFindBySource === 'function') {
      try {
        const found = await window.api.libraryFindBySource(sourcePath);
        if (found && found.id) {
          const res = await window.api.libraryOpen(found.id);
          if (res && !res.error && res.item) {
            const item = res.item;
            const itemName = item.fileName || `${item.title || 'document'}.pdf`;
            return loadPdfBytes(res.data, {
              name: itemName,
              path: sourcePath,
              item,
              annotations: res.annotations || null,
            });
          }
        }
      } catch (err) {
        console.warn('Could not look up a previously imported PDF', err);
      }
    }
    return loadPdfBytes(data, { name, path: sourcePath });
  }

  async function openViaDialog() {
    if (state.loading || state.exporting) return;
    if (!(await confirmDiscardDirty())) return;
    try {
      const res = await window.api.openPdf();
      if (!res || res.canceled) return;
      if (res.error) {
        toast(`Could not read file: ${res.error}`, 'error', 5500);
        return;
      }
      await openDiskPdf({ name: res.name, path: res.path, data: res.data });
    } catch (err) {
      console.error(err);
      toast(`Could not open PDF: ${err && err.message ? err.message : err}`, 'error', 6000);
    }
  }

  // ---------------------------------------------------------------------
  // Home screen: library of PDFs + notebooks
  // ---------------------------------------------------------------------

  const TRASH_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';
  const FALLBACK_THUMB_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/><path d="M9 7h7"/><path d="M9 11h5"/></svg>';

  const FOLDER_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>';
  const MORE_SVG =
    '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg>';
  const PENCIL_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/><path d="m15 5 4 4"/></svg>';
  const CHECK_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
  const NEW_WINDOW_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="7" width="13" height="14" rx="2"/><path d="M8 3h11a2 2 0 0 1 2 2v11"/></svg>';

  function itemTitleOf(item) {
    return item.title || item.fileName || 'Untitled';
  }

  function formatHomeOpened(ts) {
    const n = Number(ts);
    if (!n) return '';
    const d = new Date(n);
    if (isNaN(d.getTime())) return '';
    const now = new Date();
    const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    if (d.toDateString() === now.toDateString()) return `Last opened today, ${time}`;
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    if (d.toDateString() === yesterday.toDateString()) return `Last opened yesterday, ${time}`;
    const sameYear = d.getFullYear() === now.getFullYear();
    const date = d.toLocaleDateString([], {
      month: 'short',
      day: 'numeric',
      ...(sameYear ? {} : { year: 'numeric' }),
    });
    return `Last opened ${date}`;
  }

  function itemCreatedAt(item) {
    return Number(item.createdAt) || Number(item.lastOpenedAt) || 0;
  }

  function itemOpenedAt(item) {
    return Number(item.lastOpenedAt) || Number(item.createdAt) || 0;
  }

  function sortHomeItems(items) {
    const [key, dir] = homeSort.split('-');
    const sign = dir === 'asc' ? 1 : -1;
    const byName = (a, b) =>
      itemTitleOf(a).localeCompare(itemTitleOf(b), undefined, { sensitivity: 'base', numeric: true });
    return items.slice().sort((a, b) => {
      if (key === 'name') return byName(a, b) * sign || itemOpenedAt(b) - itemOpenedAt(a);
      const av = key === 'created' ? itemCreatedAt(a) : itemOpenedAt(a);
      const bv = key === 'created' ? itemCreatedAt(b) : itemOpenedAt(b);
      return (av - bv) * sign || byName(a, b);
    });
  }

  function loadHomeSort() {
    try {
      const stored = localStorage.getItem(HOME_SORT_KEY);
      if (HOME_SORTS.includes(stored)) homeSort = stored;
    } catch (_) {}
    if (homeSortSelect) homeSortSelect.value = homeSort;
  }

  function setHomeSort(value) {
    if (!HOME_SORTS.includes(value)) return;
    homeSort = value;
    try {
      localStorage.setItem(HOME_SORT_KEY, value);
    } catch (_) {}
    renderLibrary();
  }

  function defaultFolderColor() {
    return FOLDER_COLORS[libraryFolders.length % FOLDER_COLORS.length];
  }

  function folderById(id) {
    return libraryFolders.find((f) => f.id === id) || null;
  }

  // Chain of folders from the top-level ancestor down to `id`.
  function folderPath(id) {
    const chain = [];
    const seen = new Set();
    let cur = folderById(id);
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      chain.unshift(cur);
      cur = cur.parentId ? folderById(cur.parentId) : null;
    }
    return chain;
  }

  function folderSubtreeIds(id) {
    const out = new Set([id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const f of libraryFolders) {
        if (f.parentId && out.has(f.parentId) && !out.has(f.id)) {
          out.add(f.id);
          grew = true;
        }
      }
    }
    return out;
  }

  function uniqueFolderName(base, parentId) {
    const clean = String(base || 'New folder').trim() || 'New folder';
    const parent = parentId || null;
    const taken = new Set(
      libraryFolders.filter((f) => (f.parentId || null) === parent).map((f) => String(f.name || '').toLowerCase())
    );
    if (!taken.has(clean.toLowerCase())) return clean;
    for (let i = 2; i < 999; i++) {
      const candidate = `${clean} ${i}`;
      if (!taken.has(candidate.toLowerCase())) return candidate;
    }
    return clean;
  }

  function hideContextMenu() {
    if (!contextMenu) return;
    contextMenu.hidden = true;
    contextMenu.innerHTML = '';
  }

  function closeLibMenus() {
    for (const menu of $$('.lib-menu')) {
      if (!menu.hidden) menu.hidden = true;
    }
    for (const btn of $$('.lib-more[aria-expanded="true"]')) btn.setAttribute('aria-expanded', 'false');
    hideContextMenu();
  }

  function readDraggedId(e) {
    if (dragItemId) return dragItemId;
    try {
      const t = e.dataTransfer && e.dataTransfer.getData('text/plain');
      if (t && t.indexOf('axiom-item:') === 0) return t.slice('axiom-item:'.length);
    } catch (_) {}
    return null;
  }

  function readDraggedFolderId(e) {
    if (dragFolderId) return dragFolderId;
    try {
      const t = e.dataTransfer && e.dataTransfer.getData('text/plain');
      if (t && t.indexOf('axiom-folder:') === 0) return t.slice('axiom-folder:'.length);
    } catch (_) {}
    return null;
  }

  function readAnyDragged(e) {
    const folderId = readDraggedFolderId(e);
    if (folderId) return { kind: 'folder', id: folderId };
    const itemId = readDraggedId(e);
    if (itemId) return { kind: 'item', id: itemId };
    return null;
  }

  function clearDropMarkers() {
    for (const el of $$('.is-drop-target, .is-drop-onto')) el.classList.remove('is-drop-target', 'is-drop-onto');
  }

  // Moves `folderId` under `parentId` (null = top level), refusing to drop a
  // folder inside itself or one of its own descendants.
  async function moveFolderToFolder(folderId, parentId) {
    if (!folderId) return false;
    const target = parentId || null;
    const folder = folderById(folderId);
    if (!folder) return false;
    if ((folder.parentId || null) === target) return true;
    if (target && folderSubtreeIds(folderId).has(target)) {
      toast('A folder cannot be moved inside its own subfolder.', 'error', 3200);
      return false;
    }
    try {
      const res = await window.api.libraryFolderUpdate({ id: folderId, parentId: target });
      if (res && res.error) throw new Error(res.error);
      await refreshLibrary();
      return true;
    } catch (err) {
      toast(`Could not move folder: ${err && err.message ? err.message : err}`, 'error', 4500);
      return false;
    }
  }

  // Handles dropping either a document or a folder onto a folder / crumb.
  async function handleDropOnFolder(e, targetFolderId) {
    const dragged = readAnyDragged(e);
    if (!dragged) return;
    e.preventDefault();
    e.stopPropagation();
    dragItemId = null;
    dragFolderId = null;
    clearDropMarkers();
    if (dragged.kind === 'folder') {
      if (dragged.id === targetFolderId) return;
      await moveFolderToFolder(dragged.id, targetFolderId);
    } else {
      await moveItemToFolder(dragged.id, targetFolderId);
    }
  }

  function openRenameDialog(opts) {
    if (!renameOverlay || !renameInput) return;
    renameState = { kind: opts.kind, id: opts.id || null, parentId: opts.parentId || null };
    renameTitle.textContent = opts.title || 'Rename';
    renameInput.value = opts.value || '';
    renameOverlay.hidden = false;
    // Focus and select immediately: a hidden/background window throttles
    // animation frames, and the dialog should be ready to type into at once.
    renameInput.focus();
    renameInput.select();
  }

  function closeRenameDialog() {
    if (!renameOverlay) return;
    renameOverlay.hidden = true;
    renameState = null;
  }

  async function submitRenameDialog() {
    if (!renameState || !renameInput) return;
    const name = renameInput.value.trim();
    if (!name) {
      renameInput.focus();
      return;
    }
    const st = renameState;
    closeRenameDialog();
    try {
      if (st.kind === 'item') {
        const res = await window.api.libraryUpdate({ id: st.id, title: name });
        if (res && res.error) throw new Error(res.error);
        await refreshLibrary();
      } else if (st.kind === 'folder') {
        await updateFolder(st.id, { name });
      } else if (st.kind === 'new-folder') {
        const res = await window.api.libraryFolderCreate({
          name,
          color: defaultFolderColor(),
          parentId: st.parentId || null,
        });
        if (res && res.error) throw new Error(res.error);
        await refreshLibrary();
      }
    } catch (err) {
      toast(`Could not save: ${err && err.message ? err.message : err}`, 'error', 5000);
    }
  }

  async function updateFolder(id, patch) {
    try {
      const res = await window.api.libraryFolderUpdate({ id, ...patch });
      if (res && res.error) throw new Error(res.error);
      await refreshLibrary();
      return true;
    } catch (err) {
      toast(`Could not update folder: ${err && err.message ? err.message : err}`, 'error', 5000);
      return false;
    }
  }

  async function deleteFolder(folder) {
    const title = folder.name || 'this folder';
    const subtree = folderSubtreeIds(folder.id);
    const hasNested = subtree.size > 1;
    const ok = await confirmDialog({
      title: `Delete folder “${title}”?`,
      message: hasNested
        ? 'Its subfolders are removed too, and every document inside is kept — they move back to your library.'
        : 'The documents inside are kept — they move back to your library.',
      confirmLabel: 'Delete folder',
    });
    if (!ok) return;
    try {
      const res = await window.api.libraryFolderDelete(folder.id);
      if (res && res.error) throw new Error(res.error);
      if (homeFolder && subtree.has(homeFolder)) homeFolder = null;
      await refreshLibrary();
      toast(`Deleted folder “${title}”`, 'info', 2400);
    } catch (err) {
      toast(`Could not delete folder: ${err && err.message ? err.message : err}`, 'error', 5000);
    }
  }

  async function moveItemToFolder(itemId, folderId) {
    if (!itemId) return false;
    const item = state.library.find((it) => it.id === itemId);
    if (!item) return false;
    const target = folderId || null;
    if ((item.folderId || null) === target) return true;
    try {
      const res = await window.api.libraryItemMove({ id: itemId, folderId: target });
      if (res && res.error) throw new Error(res.error);
      await refreshLibrary();
      return true;
    } catch (err) {
      toast(`Could not move document: ${err && err.message ? err.message : err}`, 'error', 4500);
      return false;
    }
  }

  // Dropping one library card onto another in the current folder gathers both
  // into a brand-new folder (named "Folder", "Folder 2", … ready to rename).
  async function createFolderFromDrop(itemAId, itemBId) {
    if (!itemAId || !itemBId || itemAId === itemBId) return;
    const a = state.library.find((it) => it.id === itemAId);
    const b = state.library.find((it) => it.id === itemBId);
    if (!a || !b) return;
    const parentId = homeFolder || null;
    if ((a.folderId || null) !== parentId || (b.folderId || null) !== parentId) return;
    try {
      const name = uniqueFolderName('Folder', parentId);
      const res = await window.api.libraryFolderCreate({ name, color: defaultFolderColor(), parentId });
      if (res && res.error) throw new Error(res.error);
      const folder = res && res.folder;
      if (!folder) throw new Error('Could not create folder');
      await window.api.libraryItemMove({ id: a.id, folderId: folder.id });
      await window.api.libraryItemMove({ id: b.id, folderId: folder.id });
      await refreshLibrary();
      toast(`Created folder “${name}” — right-click it to rename or change colour`, 'info', 3400);
    } catch (err) {
      toast(`Could not create folder: ${err && err.message ? err.message : err}`, 'error', 5000);
    }
  }

  function showFolderContextMenu(folder, x, y) {
    if (!contextMenu) return;
    closeLibMenus();
    contextMenu.innerHTML = '';

    const renameBtn = document.createElement('button');
    renameBtn.type = 'button';
    renameBtn.className = 'ctx-item';
    renameBtn.setAttribute('role', 'menuitem');
    renameBtn.textContent = 'Rename folder';
    renameBtn.addEventListener('click', () => {
      hideContextMenu();
      openRenameDialog({ kind: 'folder', id: folder.id, title: 'Rename folder', value: folder.name });
    });
    contextMenu.appendChild(renameBtn);

    const newInsideBtn = document.createElement('button');
    newInsideBtn.type = 'button';
    newInsideBtn.className = 'ctx-item';
    newInsideBtn.setAttribute('role', 'menuitem');
    newInsideBtn.textContent = 'New folder inside';
    newInsideBtn.addEventListener('click', async () => {
      hideContextMenu();
      try {
        const res = await window.api.libraryFolderCreate({
          name: uniqueFolderName('New folder', folder.id),
          color: defaultFolderColor(),
          parentId: folder.id,
        });
        if (res && res.error) throw new Error(res.error);
        await refreshLibrary();
      } catch (err) {
        toast(`Could not create folder: ${err && err.message ? err.message : err}`, 'error', 5000);
      }
    });
    contextMenu.appendChild(newInsideBtn);

    if (folder.parentId) {
      const moveOutBtn = document.createElement('button');
      moveOutBtn.type = 'button';
      moveOutBtn.className = 'ctx-item';
      moveOutBtn.setAttribute('role', 'menuitem');
      moveOutBtn.textContent = 'Move up one level';
      moveOutBtn.addEventListener('click', async () => {
        hideContextMenu();
        const parent = folderById(folder.parentId);
        await moveFolderToFolder(folder.id, parent ? parent.parentId || null : null);
      });
      contextMenu.appendChild(moveOutBtn);
    }

    const label = document.createElement('div');
    label.className = 'ctx-label';
    label.textContent = 'Colour';
    contextMenu.appendChild(label);

    const swatches = document.createElement('div');
    swatches.className = 'ctx-colors';
    for (const color of FOLDER_COLORS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ctx-color';
      b.style.setProperty('--c', color);
      b.title = color;
      b.setAttribute('aria-label', `Folder colour ${color}`);
      if ((folder.color || '').toLowerCase() === color) {
        b.classList.add('is-active');
        b.innerHTML = CHECK_SVG;
      }
      b.addEventListener('click', async () => {
        hideContextMenu();
        await updateFolder(folder.id, { color });
      });
      swatches.appendChild(b);
    }
    contextMenu.appendChild(swatches);

    const sep = document.createElement('div');
    sep.className = 'ctx-sep';
    contextMenu.appendChild(sep);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'ctx-item danger';
    delBtn.setAttribute('role', 'menuitem');
    delBtn.textContent = 'Delete folder';
    delBtn.addEventListener('click', async () => {
      hideContextMenu();
      await deleteFolder(folder);
    });
    contextMenu.appendChild(delBtn);

    contextMenu.hidden = false;
    const rect = contextMenu.getBoundingClientRect();
    const px = clamp(x, 8, Math.max(8, window.innerWidth - rect.width - 8));
    const py = clamp(y, 8, Math.max(8, window.innerHeight - rect.height - 8));
    contextMenu.style.left = `${px}px`;
    contextMenu.style.top = `${py}px`;
  }

  let libraryRefreshTimer = 0;
  function scheduleLibraryRefresh() {
    // Only home screens show the library grid; never disturb an open document
    // (or its menus/find bar) because another window changed something.
    if (document.body.classList.contains('has-document')) return;
    clearTimeout(libraryRefreshTimer);
    libraryRefreshTimer = setTimeout(() => {
      libraryRefreshTimer = 0;
      if (document.body.classList.contains('has-document') || state.loading || state.exporting) return;
      refreshLibrary();
    }, 140);
  }

  async function refreshLibrary() {
    if (!window.api || typeof window.api.libraryList !== 'function') return;
    try {
      const res = await window.api.libraryList();
      state.library = res && Array.isArray(res.items) ? res.items : [];
      libraryFolders = res && Array.isArray(res.folders) ? res.folders : [];
    } catch (err) {
      console.warn('Library list failed', err);
      state.library = [];
      libraryFolders = [];
    }
    if (homeFolder && !libraryFolders.some((f) => f.id === homeFolder)) homeFolder = null;
    renderLibrary();
  }

  function renderHomeFolders(items) {
    if (!folderRow) return;
    folderRow.innerHTML = '';
    const parentId = homeFolder || null;
    const childFolders = libraryFolders.filter((f) => (f.parentId || null) === parentId);
    const show = childFolders.length > 0;
    folderRow.hidden = !show;
    if (!show) return;
    for (const folder of childFolders) {
      const count = items.filter((it) => it.folderId === folder.id).length;
      const subCount = libraryFolders.filter((f) => f.parentId === folder.id).length;
      const card = document.createElement('div');
      card.className = 'folder-card';
      card.dataset.folderId = folder.id;
      card.tabIndex = 0;
      card.setAttribute('role', 'button');
      card.setAttribute('aria-label', `Open folder ${folder.name}`);
      card.style.setProperty('--folder-color', normalizeHex(folder.color || FOLDER_COLORS[0]));

      const icon = document.createElement('span');
      icon.className = 'folder-icon';
      icon.innerHTML = FOLDER_SVG;
      const meta = document.createElement('span');
      meta.className = 'folder-meta';
      const nameEl = document.createElement('span');
      nameEl.className = 'folder-name';
      nameEl.textContent = folder.name;
      nameEl.title = folder.name;
      const countEl = document.createElement('span');
      countEl.className = 'folder-count';
      countEl.textContent =
        `${count} item${count === 1 ? '' : 's'}` +
        (subCount ? ` · ${subCount} folder${subCount === 1 ? '' : 's'}` : '');
      meta.append(nameEl, countEl);
      card.append(icon, meta);

      const open = () => {
        homeFolder = folder.id;
        closeLibMenus();
        renderLibrary();
      };
      card.addEventListener('click', open);
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          open();
        }
      });
      card.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        showFolderContextMenu(folder, e.clientX, e.clientY);
      });

      // Folders can be dragged onto other folders / breadcrumbs to nest them.
      card.draggable = true;
      card.addEventListener('dragstart', (e) => {
        if (e.target && e.target.closest && e.target.closest('#context-menu')) {
          e.preventDefault();
          return;
        }
        dragFolderId = folder.id;
        dragItemId = null;
        card.classList.add('is-dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          try {
            e.dataTransfer.setData('text/plain', `axiom-folder:${folder.id}`);
          } catch (_) {}
        }
        closeLibMenus();
      });
      card.addEventListener('dragend', () => {
        dragFolderId = null;
        card.classList.remove('is-dragging');
        clearDropMarkers();
      });
      card.addEventListener('dragenter', (e) => {
        const d = readAnyDragged(e);
        if (!d || (d.kind === 'folder' && d.id === folder.id)) return;
        e.preventDefault();
        card.classList.add('is-drop-onto');
      });
      card.addEventListener('dragover', (e) => {
        const d = readAnyDragged(e);
        if (!d || (d.kind === 'folder' && d.id === folder.id)) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
        card.classList.add('is-drop-onto');
      });
      card.addEventListener('dragleave', (e) => {
        if (e.relatedTarget && card.contains(e.relatedTarget)) return;
        card.classList.remove('is-drop-onto');
      });
      card.addEventListener('drop', (e) => handleDropOnFolder(e, folder.id));
      folderRow.appendChild(card);
    }
  }

  function renderFolderCrumb(inFolder) {
    if (!folderCrumb) return;
    folderCrumb.innerHTML = '';
    folderCrumb.hidden = !inFolder;
    if (!inFolder) return;

    const makeCrumb = (label, targetId, color, isCurrent) => {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = isCurrent ? 'crumb-current crumb-link-current' : 'crumb-link';
      if (isCurrent) {
        el.style.setProperty('--folder-color', normalizeHex(color || FOLDER_COLORS[0]));
        const dot = document.createElement('span');
        dot.className = 'crumb-dot';
        const name = document.createElement('span');
        name.className = 'crumb-name';
        name.textContent = label;
        el.append(dot, name);
      } else {
        el.textContent = label;
        el.title =
          targetId == null
            ? 'Back to the library — drop here to move out of the folder'
            : `Open ${label} — drop here to move into it`;
      }
      if (!isCurrent) {
        el.addEventListener('click', () => {
          homeFolder = targetId;
          closeLibMenus();
          renderLibrary();
        });
      }
      el.addEventListener('dragover', (e) => {
        if (!readAnyDragged(e)) return;
        e.preventDefault();
        el.classList.add('is-drop-target');
      });
      el.addEventListener('dragleave', () => el.classList.remove('is-drop-target'));
      el.addEventListener('drop', (e) => handleDropOnFolder(e, targetId));
      return el;
    };

    const chain = folderPath(inFolder.id);
    folderCrumb.appendChild(makeCrumb('Library', null, null, false));
    for (let i = 0; i < chain.length; i++) {
      const sep = document.createElement('span');
      sep.className = 'crumb-sep';
      sep.textContent = '/';
      folderCrumb.appendChild(sep);
      const f = chain[i];
      const current = i === chain.length - 1;
      const el = makeCrumb(f.name, f.id, f.color, current);
      if (current) {
        el.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          showFolderContextMenu(f, e.clientX, e.clientY);
        });
      }
      folderCrumb.appendChild(el);
    }
  }

  function renderLibrary() {
    const items = state.library;
    if (homeFolder && !libraryFolders.some((f) => f.id === homeFolder)) homeFolder = null;
    const inFolder = homeFolder ? libraryFolders.find((f) => f.id === homeFolder) || null : null;
    const parentId = inFolder ? inFolder.id : null;
    const childFolders = libraryFolders.filter((f) => (f.parentId || null) === parentId);
    const visibleItems = sortHomeItems(items.filter((it) => (it.folderId || null) === parentId));
    const showEmpty = items.length === 0 && libraryFolders.length === 0;
    libraryEmpty.hidden = !showEmpty;
    libraryGrid.hidden = visibleItems.length === 0 && !inFolder;
    libraryGrid.classList.toggle('is-folder-view', !!inFolder);
    if (homeSub) {
      homeSub.textContent = `${items.length} item${items.length === 1 ? '' : 's'} in your library`;
    }
    renderHomeFolders(items);
    renderFolderCrumb(inFolder);
    libraryGrid.innerHTML = '';
    if (inFolder && visibleItems.length === 0) {
      if (childFolders.length === 0) {
        const hint = document.createElement('p');
        hint.className = 'folder-empty';
        hint.textContent =
          'This folder is empty. Drag a document or folder into it, or drop something on a breadcrumb above to move it out.';
        libraryGrid.appendChild(hint);
      }
      return;
    }

    const frag = document.createDocumentFragment();
    for (const item of visibleItems) {
      const itemTitle = itemTitleOf(item);
      const card = document.createElement('div');
      card.className = 'lib-card';
      card.dataset.id = item.id;
      card.dataset.kind = item.kind || 'pdf';

      const thumbWrap = document.createElement('div');
      thumbWrap.className = 'lib-thumb-wrap';

      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'lib-open';
      openBtn.title = `Open ${itemTitle}`;
      openBtn.setAttribute('aria-label', `Open ${itemTitle}`);

      const thumb = document.createElement('span');
      thumb.className = 'lib-thumb';
      if (item.thumb) {
        const img = document.createElement('img');
        img.alt = '';
        img.draggable = false;
        img.src = item.thumb;
        thumb.appendChild(img);
      } else {
        const empty = document.createElement('span');
        empty.className = 'lib-thumb-empty';
        empty.innerHTML = FALLBACK_THUMB_SVG;
        thumb.appendChild(empty);
      }
      openBtn.appendChild(thumb);
      thumbWrap.appendChild(openBtn);

      if (item.kind === 'notebook') {
        const badge = document.createElement('span');
        badge.className = 'lib-badge';
        badge.textContent = `${PAPER_LABELS[item.paper] || 'Lined'} notebook`;
        thumbWrap.appendChild(badge);
      }

      // Per-card three-dot menu: rename + remove (replaces the old hover-only
      // trash button; the delete control keeps the .lib-delete class).
      const moreBtn = document.createElement('button');
      moreBtn.type = 'button';
      moreBtn.className = 'lib-more';
      moreBtn.title = 'More actions';
      moreBtn.setAttribute('aria-label', `More actions for ${itemTitle}`);
      moreBtn.setAttribute('aria-haspopup', 'menu');
      moreBtn.setAttribute('aria-expanded', 'false');
      moreBtn.innerHTML = MORE_SVG;
      thumbWrap.appendChild(moreBtn);

      const menu = document.createElement('div');
      menu.className = 'lib-menu';
      menu.setAttribute('role', 'menu');
      menu.hidden = true;

      const openNewBtn = document.createElement('button');
      openNewBtn.type = 'button';
      openNewBtn.className = 'menu-item lib-open-new';
      openNewBtn.setAttribute('role', 'menuitem');
      openNewBtn.innerHTML = `${NEW_WINDOW_SVG}<span>Open in new window</span>`;
      openNewBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeLibMenus();
        openLibraryItemInNewWindow(item.id);
      });

      const renameBtn = document.createElement('button');
      renameBtn.type = 'button';
      renameBtn.className = 'menu-item lib-rename';
      renameBtn.setAttribute('role', 'menuitem');
      renameBtn.innerHTML = `${PENCIL_SVG}<span>Rename</span>`;
      renameBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeLibMenus();
        openRenameDialog({ kind: 'item', id: item.id, title: 'Rename document', value: itemTitle });
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'menu-item danger lib-delete';
      delBtn.setAttribute('role', 'menuitem');
      delBtn.title = 'Remove from library';
      delBtn.innerHTML = `${TRASH_SVG}<span>Remove from library</span>`;
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeLibMenus();
        deleteLibraryItem(item);
      });

      menu.append(openNewBtn, renameBtn, delBtn);
      thumbWrap.appendChild(menu);
      moreBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const open = menu.hidden;
        closeLibMenus();
        if (open) {
          menu.hidden = false;
          moreBtn.setAttribute('aria-expanded', 'true');
        }
      });
      card.appendChild(thumbWrap);

      const meta = document.createElement('div');
      meta.className = 'lib-meta';
      const titleBtn = document.createElement('button');
      titleBtn.type = 'button';
      titleBtn.className = 'lib-title-btn';
      titleBtn.title = openBtn.title;
      const title = document.createElement('span');
      title.className = 'lib-title';
      title.textContent = itemTitle;
      const sub = document.createElement('span');
      sub.className = 'lib-sub';
      const pages = Number(item.pageCount) || 0;
      sub.textContent =
        item.kind === 'notebook'
          ? `${Geometry.paperOptionLabel(item.paper, item.paperOption)} · ${pages} page${pages === 1 ? '' : 's'}`
          : `PDF · ${pages} page${pages === 1 ? '' : 's'}`;
      const opened = document.createElement('span');
      opened.className = 'lib-opened';
      opened.textContent = formatHomeOpened(item.lastOpenedAt || item.createdAt);
      titleBtn.append(title, sub, opened);
      meta.appendChild(titleBtn);
      card.appendChild(meta);

      openBtn.addEventListener('click', () => openLibraryItem(item.id));
      titleBtn.addEventListener('click', () => openLibraryItem(item.id));

      // Dragging cards: drop on another card to gather both into a new folder,
      // drop on a folder to file it there, drop on the Library crumb to unfiled.
      card.draggable = true;
      card.addEventListener('dragstart', (e) => {
        if (e.target && e.target.closest && e.target.closest('.lib-menu')) {
          e.preventDefault();
          return;
        }
        dragItemId = item.id;
        dragFolderId = null;
        card.classList.add('is-dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          try {
            e.dataTransfer.setData('text/plain', `axiom-item:${item.id}`);
          } catch (_) {}
        }
        closeLibMenus();
      });
      card.addEventListener('dragend', () => {
        dragItemId = null;
        dragFolderId = null;
        card.classList.remove('is-dragging');
        clearDropMarkers();
      });
      if (!inFolder) {
        card.addEventListener('dragenter', (e) => {
          if (!dragItemId || dragItemId === item.id) return;
          card.classList.add('is-drop-target');
        });
        card.addEventListener('dragover', (e) => {
          if (!dragItemId || dragItemId === item.id) return;
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
          card.classList.add('is-drop-target');
        });
        card.addEventListener('dragleave', (e) => {
          if (e.relatedTarget && card.contains(e.relatedTarget)) return;
          card.classList.remove('is-drop-target');
        });
        card.addEventListener('drop', async (e) => {
          if (!dragItemId || dragItemId === item.id) return;
          e.preventDefault();
          e.stopPropagation();
          const src = dragItemId;
          dragItemId = null;
          card.classList.remove('is-drop-target');
          await createFolderFromDrop(src, item.id);
        });
      }
      frag.appendChild(card);
    }
    libraryGrid.appendChild(frag);
  }

  async function openLibraryItem(id) {
    if (libraryOpening || state.loading || state.exporting) return false;
    if (state.pdfDoc && !(await confirmDiscardDirty())) return false;
    libraryOpening = true;
    try {
      const res = await window.api.libraryOpen(id);
      if (!res || res.error || !res.item) {
        toast(`Could not open: ${(res && res.error) || 'unknown error'}`, 'error', 5000);
        return false;
      }
      const item = res.item;
      const name = item.fileName || `${item.title || 'document'}.pdf`;
      return await loadPdfBytes(res.data, {
        name,
        path: '',
        item,
        annotations: res.annotations || null,
      });
    } catch (err) {
      console.error(err);
      toast(`Could not open item: ${err && err.message ? err.message : err}`, 'error', 5000);
      return false;
    } finally {
      libraryOpening = false;
    }
  }

  // Leaves this window (and its open document) exactly as it is and asks the
  // main process for a fresh window seeded with the chosen library item.
  async function openLibraryItemInNewWindow(id) {
    if (!id || !window.api || typeof window.api.openInNewWindow !== 'function') return false;
    try {
      const res = await window.api.openInNewWindow({ libraryId: id });
      if (res && res.error) {
        toast(`Could not open a new window: ${res.error}`, 'error', 5000);
        return false;
      }
      return true;
    } catch (err) {
      toast(`Could not open a new window: ${err && err.message ? err.message : err}`, 'error', 5000);
      return false;
    }
  }

  async function deleteLibraryItem(item) {
    const title = item.title || item.fileName || 'this item';
    const ok = await confirmDialog({
      title: `Remove “${title}” from your library?`,
      message:
        item.kind === 'notebook'
          ? 'This notebook and all of its pages will be permanently deleted from the app.'
          : 'This removes the app’s saved copy. The original PDF file on your disk is not touched.',
      confirmLabel: 'Remove',
    });
    if (!ok) return;
    if (state.loading || state.exporting) return;
    try {
      const res = await window.api.libraryDelete(item.id);
      if (res && res.error) throw new Error(res.error);
      await refreshLibrary();
      toast(`Removed “${title}” from library`, 'info', 2400);
    } catch (err) {
      toast(`Could not remove: ${err && err.message ? err.message : err}`, 'error', 5000);
    }
  }

  async function goHome() {
    if (state.loading || state.exporting) return false;
    homeFolder = null;
    if (!state.pdfDoc) {
      await refreshLibrary();
      return true;
    }
    if (live) finishLive(false);
    if (state.item) {
      // Notebooks and imported PDFs autosave into the library: flush pending
      // edits so going back never loses anything and never needs a prompt.
      if (state.itemConflict) {
        const ok = await confirmDiscardConflict('continue');
        if (!ok) return false;
      } else {
        const ok = await flushAutosave();
        if (!ok) return false;
      }
    } else if (state.dirty) {
      const ok = await confirmDialog({
        title: 'Discard your annotations?',
        message: 'Your annotations on this PDF have not been saved. Going back to the library will discard them.',
        confirmLabel: 'Discard & go back',
        cancelLabel: 'Keep editing',
      });
      if (!ok) return false;
    }
    await cleanupDocument();
    await refreshLibrary();
    updateStatusHint();
    return true;
  }

  async function handleCloseRequest() {
    try {
      if (state.item) {
        if (live) finishLive(false);
        if (state.itemConflict) {
          const discard = await confirmDiscardConflict('close');
          if (window.api && typeof window.api.closeReady === 'function') window.api.closeReady(!!discard);
          return;
        }
        const ok = await flushAutosave();
        if (window.api && typeof window.api.closeReady === 'function') window.api.closeReady(!!ok);
        return;
      }
      if (window.api && typeof window.api.closeReady === 'function') window.api.closeReady(true);
    } catch (err) {
      console.error('Close flush failed', err);
      if (window.api && typeof window.api.closeReady === 'function') window.api.closeReady(false);
    }
  }

  // ---------------------------------------------------------------------
  // New notebook dialog + creation
  // ---------------------------------------------------------------------

  function syncPaperOptions() {
    for (const btn of paperOptions) {
      const on = btn.dataset.paper === state.notebookPaper;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-checked', on ? 'true' : 'false');
    }
    const paper = state.notebookPaper;
    const spec = Geometry.PAPER_SPECS[paper] || Geometry.PAPER_SPECS.lined;
    const options = spec.options || [];
    const norm = Geometry.normalizePaper(paper, state.notebookPaperChoices[paper]);
    state.notebookPaperChoices[paper] = norm.option;
    state.notebookPaperOption = norm.option;
    notebookPaperOption.innerHTML = '';
    for (const o of options) {
      const opt = document.createElement('option');
      opt.value = o.id;
      opt.textContent = o.label;
      notebookPaperOption.appendChild(opt);
    }
    notebookPaperOption.value = state.notebookPaperOption;
    notebookPaperOption.disabled = options.length <= 1;
    if (notebookPaperOptionLabel) {
      notebookPaperOptionLabel.textContent =
        paper === 'lined' ? 'Rule spacing' : paper === 'isometric' ? 'Style' : 'Grid spacing';
    }
    for (const p of Geometry.PAPER_ORDER) {
      updatePaperPreview(p, state.notebookPaperChoices[p]);
    }
  }

  // Updates the small SVG pattern preview for a paper card so it reflects the
  // currently chosen spacing (wide/narrow ruled, grid cell size).
  function updatePaperPreview(paper, option) {
    if (paper === 'lined') {
      const h = option === 'narrow' ? 6.5 : 10;
      if (linedPat) linedPat.setAttribute('height', String(h));
      if (linedPatLine) linedPatLine.setAttribute('d', `M0 ${h}H64`);
    } else if (paper === 'squared') {
      const c = option === 'narrow' ? 5.5 : 9;
      if (sqPat) {
        sqPat.setAttribute('width', String(c));
        sqPat.setAttribute('height', String(c));
      }
      if (sqPatLine) sqPatLine.setAttribute('d', `M${c} 0H0V${c}`);
    } else if (paper === 'graph') {
      const c = option === 'wide' ? 6.5 : 4.5;
      const size = +(c * 5).toFixed(2);
      if (graphPat) {
        graphPat.setAttribute('width', String(size));
        graphPat.setAttribute('height', String(size));
      }
      if (graphPatMinor) {
        let d = '';
        for (let i = 1; i < 5; i++) {
          const v = +(c * i).toFixed(2);
          d += `M${v} 0V${size}M0 ${v}H${size}`;
        }
        graphPatMinor.setAttribute('d', d);
      }
      if (graphPatMajor) graphPatMajor.setAttribute('d', `M0 0H${size}M0 0V${size}`);
    } else if (paper === 'dotted') {
      const c = option === 'wide' ? 10 : 6.5;
      const half = +(c / 2).toFixed(2);
      if (dottedPat) {
        dottedPat.setAttribute('width', String(c));
        dottedPat.setAttribute('height', String(c));
      }
      if (dottedPatDot) {
        dottedPatDot.setAttribute('cx', String(half));
        dottedPatDot.setAttribute('cy', String(half));
        dottedPatDot.setAttribute('r', option === 'wide' ? '1.15' : '0.95');
      }
    }
  }

  function openNotebookModal() {
    if (state.loading || state.exporting || state.notebookModalOpen) return;
    state.notebookModalOpen = true;
    state.notebookPaper = 'lined';
    state.notebookPaperChoices = { ...DEFAULT_PAPER_CHOICES };
    notebookName.value = 'Untitled notebook';
    notebookPages.value = '4';
    notebookCreate.disabled = false;
    notebookCreate.textContent = 'Create notebook';
    syncPaperOptions();
    notebookOverlay.hidden = false;
    setTimeout(() => {
      try {
        notebookName.focus();
        notebookName.select();
      } catch (_) {}
    }, 0);
  }

  function closeNotebookModal() {
    if (!state.notebookModalOpen) return;
    state.notebookModalOpen = false;
    notebookOverlay.hidden = true;
  }

  async function createNotebook(options) {
    const o = options || {};
    const title = String(o.title || 'Untitled notebook').trim().slice(0, 80) || 'Untitled notebook';
    const norm = Geometry.normalizePaper(o.paper, o.paperOption);
    const paper = norm.paper;
    const paperOption = norm.option;
    const pages = clamp(Math.round(Number(o.pages) || 4), 1, 60);
    const bytes = await Geometry.buildNotebookPdf(PDFLib, { paper, paperOption, pages });
    const thumb = await renderThumbnailFromBytes(bytes);
    const safeTitle = title.replace(/[\\/:*?"<>|]/g, '-').trim() || 'Notebook';
    const fileName = `${safeTitle}.pdf`;
    const res = await window.api.libraryAdd({
      kind: 'notebook',
      title,
      fileName,
      paper,
      paperOption,
      pageCount: pages,
      data: bytes,
      thumb,
    });
    if (!res || res.error || !res.item) throw new Error((res && res.error) || 'Could not save notebook');
    if (o.open !== false) {
      if (state.pdfDoc && !(await confirmDiscardDirty())) return res.item;
      await loadPdfBytes(bytes, { name: fileName, path: '', item: res.item });
    }
    return res.item;
  }

  async function submitNotebookModal() {
    if (notebookCreateBusy) return;
    notebookCreateBusy = true;
    notebookCreate.disabled = true;
    notebookCreate.textContent = 'Creating…';
    try {
      const title = notebookName.value.trim() || 'Untitled notebook';
      const pages = clamp(Math.round(Number(notebookPages.value) || 4), 1, 60);
      const paper = state.notebookPaper;
      const paperOption = state.notebookPaperOption;
      closeNotebookModal();
      await createNotebook({ title, paper, paperOption, pages });
    } catch (err) {
      console.error('Notebook creation failed', err);
      toast(`Could not create notebook: ${err && err.message ? err.message : err}`, 'error', 5500);
    } finally {
      notebookCreateBusy = false;
      notebookCreate.disabled = false;
      notebookCreate.textContent = 'Create notebook';
    }
  }

  // ---------------------------------------------------------------------
  // Drag & drop opening
  // ---------------------------------------------------------------------

  function hasFileDrag(e) {
    const dt = e.dataTransfer;
    if (!dt) return false;
    try {
      return Array.from(dt.types || []).includes('Files');
    } catch (_) {
      return false;
    }
  }

  // Creates the folder hierarchy for a scanned Finder folder tree and adds
  // every PDF inside it (with thumbnail + page count) through the normal
  // library IPC, so duplicate source files reuse their existing library copy.
  async function importFolderRoot(rootNode, parentId) {
    const stats = { folders: 0, added: 0, existing: 0, skipped: 0, name: rootNode.name || 'Imported folder' };
    let colorIndex = libraryFolders.length;
    const createNode = async (node, parent) => {
      const desired = String(node.name || 'Folder').trim() || 'Folder';
      // Re-importing the same folder merges into the existing folder of the
      // same name under the same parent instead of duplicating the tree.
      let folder = libraryFolders.find(
        (f) => (f.parentId || null) === (parent || null) && String(f.name || '').toLowerCase() === desired.toLowerCase()
      );
      if (!folder) {
        const name = uniqueFolderName(desired, parent);
        const res = await window.api.libraryFolderCreate({
          name,
          color: FOLDER_COLORS[colorIndex++ % FOLDER_COLORS.length],
          parentId: parent,
        });
        if (!res || res.error || !res.folder) throw new Error((res && res.error) || 'Could not create folder.');
        folder = res.folder;
        // Keep the local folder list current so sibling uniqueness and nested
        // parent links resolve while the rest of the tree is created.
        libraryFolders.push(folder);
        stats.folders++;
      }
      for (const file of node.files || []) {
        try {
          const bytes = toUint8Array(file.data);
          const info = await analyzePdfBytes(bytes);
          const fileName = file.name || 'document.pdf';
          const title = fileName.replace(/\.pdf$/i, '') || fileName;
          const add = await window.api.libraryAdd({
            kind: 'pdf',
            title,
            fileName,
            sourcePath: file.path || null,
            pageCount: info.pageCount,
            data: bytes,
            thumb: info.thumb,
            folderId: folder.id,
          });
          if (add && add.item) {
            if (add.reused) stats.existing++;
            else stats.added++;
          } else {
            stats.skipped++;
          }
        } catch (err) {
          console.warn('Could not import dropped PDF', file && file.name, err);
          stats.skipped++;
        }
      }
      for (const sub of node.folders || []) await createNode(sub, folder.id);
    };
    await createNode(rootNode, parentId || null);
    return stats;
  }

  // Imports a folder from disk path (used by Finder drops and tests).
  async function importFolderPath(folderPath, parentId) {
    if (!folderPath || !window.api || typeof window.api.scanFolder !== 'function') {
      return { error: 'Folder import is unavailable.' };
    }
    const scanned = await window.api.scanFolder(folderPath);
    if (!scanned || scanned.error || !scanned.root) {
      return { error: (scanned && scanned.error) || 'Could not read folder.' };
    }
    // Refresh first so names/colours start from current library metadata.
    await refreshLibrary();
    const stats = await importFolderRoot(scanned.root, parentId || null);
    await refreshLibrary();
    return stats;
  }

  async function importDroppedPdf(file, parentId) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const info = await analyzePdfBytes(bytes);
    const fileName = file.name || 'document.pdf';
    const title = fileName.replace(/\.pdf$/i, '') || fileName;
    let sourcePath = '';
    try {
      if (window.api && typeof window.api.getPathForFile === 'function') {
        sourcePath = window.api.getPathForFile(file) || '';
      }
    } catch (_) {}
    const res = await window.api.libraryAdd({
      kind: 'pdf',
      title,
      fileName,
      sourcePath: sourcePath || null,
      pageCount: info.pageCount,
      data: bytes,
      thumb: info.thumb,
      folderId: parentId || null,
    });
    return res && res.item ? { added: res.reused ? 0 : 1, existing: res.reused ? 1 : 0 } : { skipped: 1 };
  }

  async function handleDrop(e) {
    e.preventDefault();
    dropDepth = 0;
    dropOverlay.hidden = true;
    const files = e.dataTransfer && e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
    if (!files.length) return;
    if (state.loading || state.exporting) return;

    const isPdfFile = (f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name || '');
    const pdfFiles = files.filter(isPdfFile);
    const otherFiles = files.filter((f) => !isPdfFile(f));
    // Anything dropped that is not a PDF is treated as a folder (files from
    // Finder come through with an empty MIME type; scanFolder verifies it).
    const parentId = !state.pdfDoc && homeFolder ? homeFolder : null;

    if (otherFiles.length) {
      let foldersDone = 0;
      let added = 0;
      let existing = 0;
      let skipped = 0;
      let failedScan = 0;
      for (const item of otherFiles) {
        let p = '';
        try {
          if (window.api && typeof window.api.getPathForFile === 'function') {
            p = window.api.getPathForFile(item) || '';
          }
        } catch (_) {}
        if (!p) {
          failedScan++;
          continue;
        }
        try {
          const stats = await importFolderPath(p, parentId);
          if (stats.error) {
            failedScan++;
            continue;
          }
          foldersDone++;
          added += stats.added || 0;
          existing += stats.existing || 0;
          skipped += stats.skipped || 0;
        } catch (err) {
          console.error('Folder import failed', err);
          failedScan++;
        }
      }
      // Any PDFs dropped alongside folders go into the same destination.
      let pdfAdded = 0;
      let pdfExisting = 0;
      for (const file of pdfFiles) {
        try {
          const r = await importDroppedPdf(file, parentId);
          pdfAdded += r.added || 0;
          pdfExisting += r.existing || 0;
        } catch (_) {
          skipped++;
        }
      }
      if (foldersDone) {
        await refreshLibrary();
        const bits = [`${added + pdfAdded} PDF${added + pdfAdded === 1 ? '' : 's'}`];
        if (existing + pdfExisting) bits.push(`${existing + pdfExisting} already in library`);
        toast(
          `Imported ${foldersDone} folder${foldersDone === 1 ? '' : 's'} — ${bits.join(', ')}`,
          'success',
          3800
        );
        return;
      }
      if (pdfFiles.length === 0) {
        toast('Please drop a PDF or a folder containing PDFs.', 'error', 3800);
        return;
      }
      // Pure PDF drops still open the document as before (handled below).
    }

    const file = pdfFiles[0];
    if (!file) {
      toast('Please drop a PDF file or a folder.', 'error', 3500);
      return;
    }
    if (!(await confirmDiscardDirty())) return;

    let filePath = '';
    try {
      if (window.api && typeof window.api.getPathForFile === 'function') {
        filePath = window.api.getPathForFile(file) || '';
      }
    } catch (_) {}

    try {
      const buf = await file.arrayBuffer();
      await openDiskPdf({ name: file.name, path: filePath, data: new Uint8Array(buf) });
    } catch (err) {
      console.error(err);
      toast(`Could not read dropped file: ${err && err.message ? err.message : err}`, 'error', 5500);
    }
  }

  // ---------------------------------------------------------------------
  // Menu commands + keyboard shortcuts
  // ---------------------------------------------------------------------

  function handleMenuCommand(command) {
    switch (command) {
      case 'open':
        openViaDialog();
        break;
      case 'export':
        exportAnnotatedPdf();
        break;
      case 'find':
        openFind();
        break;
      case 'find-next':
        findStep(1);
        break;
      case 'find-prev':
        findStep(-1);
        break;
      case 'undo':
        undo();
        break;
      case 'redo':
        redo();
        break;
      case 'zoom-in':
        zoomBy(1.2);
        break;
      case 'zoom-out':
        zoomBy(1 / 1.2);
        break;
      case 'fit-width':
        fitWidth();
        break;
      case 'fit-page':
        fitPage();
        break;
      case 'home':
        goHome();
        break;
      case 'toggle-sidebar':
        toggleSidebar();
        break;
      case 'presentation':
        togglePresentation();
        break;
      case 'fullscreen-view':
        toggleFullscreenView();
        break;
      case 'design-menu':
        toggleDesignPanel();
        break;
      case 'toggle-appearance':
        toggleTheme();
        break;
      case 'zoom-actual':
        setZoom(1, { fit: false });
        break;
      case 'page-insert-before':
        handlePageAction('insert-before');
        break;
      case 'page-insert-after':
        handlePageAction('insert-after');
        break;
      case 'page-select':
        handlePageAction('select-pages');
        break;
      case 'page-rotate-cw':
        handlePageAction('rotate-cw');
        break;
      case 'page-rotate-ccw':
        handlePageAction('rotate-ccw');
        break;
      case 'page-extract':
        handlePageAction('extract');
        break;
      case 'page-delete':
        handlePageAction('delete');
        break;
      case 'page-clear-ink':
        handlePageAction('clear-ink');
        break;
      default:
        break;
    }
  }

  function onKeyDown(e) {
    const key = e.key;
    if (confirmResolver) {
      // While the dialog is open, keep keyboard focus trapped to its buttons.
      if (key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeConfirm(false);
      } else if (key === 'Tab') {
        e.preventDefault();
        if (document.activeElement === confirmCancel) confirmOk.focus();
        else confirmCancel.focus();
      } else if (key === 'Enter') {
        e.preventDefault();
        if (document.activeElement === confirmOk) closeConfirm(true);
        else closeConfirm(false);
      }
      return;
    }
    if (renameState) {
      if (key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeRenameDialog();
      } else if (key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        submitRenameDialog();
      }
      return;
    }
    if (colorPickerIsOpen()) {
      if (key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeColorPicker();
      }
      // Keep tool shortcuts (E, F, H, [, ], …) out of the picker, especially
      // while typing a hex value.
      return;
    }
    const findFocused = findOpen && findBar && !findBar.hidden && findBar.contains(document.activeElement);
    if (findFocused) {
      if (key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeFind();
        return;
      }
      if (key === 'Enter' && document.activeElement === findInput) {
        e.preventDefault();
        findStep(e.shiftKey ? -1 : 1);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && key.toLowerCase() === 'g') {
        e.preventDefault();
        findStep(e.shiftKey ? -1 : 1);
        return;
      }
      if (!e.metaKey && !e.ctrlKey && !e.altKey) return;
    }
    if ((e.metaKey || e.ctrlKey) && !e.altKey) {
      const lowerKey = String(key || '').toLowerCase();
      if (lowerKey === 'f' && !e.shiftKey) {
        e.preventDefault();
        openFind();
        return;
      }
      if (lowerKey === 'g') {
        e.preventDefault();
        findStep(e.shiftKey ? -1 : 1);
        return;
      }
    }
    if (key === 'Escape' && ((contextMenu && !contextMenu.hidden) || $$('.lib-menu').some((m) => !m.hidden))) {
      e.preventDefault();
      closeLibMenus();
      return;
    }
    if (state.notebookModalOpen) {
      if (key === 'Escape') {
        e.preventDefault();
        closeNotebookModal();
      } else if (key === 'Enter' && document.activeElement !== notebookCancel) {
        e.preventDefault();
        submitNotebookModal();
      }
      return;
    }
    // ⇧⌘D toggles the light / dark theme.
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && (key === 'D' || key === 'd')) {
      e.preventDefault();
      toggleTheme();
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (key === 'Escape') {
      if (live) {
        finishLive(true);
        syncHistoryUI();
      } else if (designPanelOpen) {
        closeDesignPanel();
      } else if (zoomMenuOpen) {
        closeZoomMenu();
      } else if (state.settingsOpen) {
        setSettingsOpen(false);
      } else if (floatMenuTool) {
        closeFloatToolMenu();
      } else if (pagesMenuOpen) {
        closePagesMenu();
      } else if (findOpen) {
        closeFind();
      } else if (state.presentation) {
        exitPresentation();
      } else if (state.fullscreenView) {
        exitFullscreenView();
      }
      return;
    }
    if (!state.pdfDoc || state.loading || state.exporting) return;

    const lower = key.toLowerCase();
    if (lower === 'p') setTool('pen');
    else if (lower === 'f') setTool('fineliner');
    else if (lower === 'h') setTool('highlighter');
    else if (lower === 's') setTool('shape');
    else if (lower === 'e') setTool('eraser');
    else if (key === '[') adjustSize(-1);
    else if (key === ']') adjustSize(1);
    else if (key === '+' || key === '=') zoomBy(1.2);
    else if (key === '-' || key === '_') zoomBy(1 / 1.2);
    else if (key === '0') fitWidth();
    else return;

    e.preventDefault();
  }

  // ---------------------------------------------------------------------
  // Event wiring
  // ---------------------------------------------------------------------

  function bindEvents() {
    btnOpenHome.addEventListener('click', openViaDialog);
    btnNewNotebook.addEventListener('click', openNotebookModal);
    btnHome.addEventListener('click', goHome);
    btnExport.addEventListener('click', exportAnnotatedPdf);

    // Home library controls: folder creation, sorting, rename dialog and
    // dismissing per-card / folder menus when clicking elsewhere.
    if (homeSortSelect) {
      homeSortSelect.addEventListener('change', () => setHomeSort(homeSortSelect.value));
    }
    if (btnNewFolder) {
      btnNewFolder.addEventListener('click', () => {
        closeLibMenus();
        const parentId = homeFolder || null;
        openRenameDialog({
          kind: 'new-folder',
          parentId,
          title: parentId ? 'New folder inside' : 'New folder',
          value: uniqueFolderName('New folder', parentId),
        });
      });
    }
    if (renameCancel) renameCancel.addEventListener('click', closeRenameDialog);
    if (renameSave) renameSave.addEventListener('click', submitRenameDialog);
    if (renameOverlay) {
      renameOverlay.addEventListener('pointerdown', (e) => {
        if (e.target === renameOverlay) closeRenameDialog();
      });
    }
    document.addEventListener(
      'pointerdown',
      (e) => {
        const t = e.target;
        if (t && t.closest && (t.closest('.lib-menu') || t.closest('.lib-more') || t.closest('#context-menu'))) return;
        closeLibMenus();
      },
      true
    );
    window.addEventListener('resize', () => {
      closeLibMenus();
      if (pagesMenuOpen) closePagesMenu();
    });
    window.addEventListener('blur', closeLibMenus);

    for (const btn of toolButtons) {
      if (btn.closest('#float-bar')) continue;
      btn.addEventListener('click', () => setTool(btn.dataset.tool));
    }
    for (const wrap of floatToolWraps) {
      const tool = wrap.dataset.floatToolWrap;
      const btn = wrap.querySelector('.float-tool');
      const slider = wrap.querySelector('.float-tool-menu-slider');
      const hasMenu = !!floatMenuFor(tool);
      if (btn) {
        btn.addEventListener('click', () => {
          if (state.tool === tool) {
            if (hasMenu) toggleFloatToolMenu(tool);
            else closeFloatToolMenu();
            return;
          }
          closeFloatToolMenu();
          setTool(tool);
        });
      }
      if (slider) {
        slider.addEventListener('input', () => setToolSize(slider.value, tool));
      }
    }
    for (const btn of shapeButtons) {
      btn.addEventListener('click', () => setShapeKind(btn.dataset.shape));
    }
    for (const btn of fillButtons) {
      btn.addEventListener('click', () => setShapeFill(btn.dataset.fill === '1'));
    }
    for (const btn of colorSlotButtons) {
      btn.addEventListener('click', () => selectFloatSlot(btn.dataset.slot));
    }
    colorInput.addEventListener('input', () => setFloatSlotColor(colorInput.value));
    colorInput.addEventListener('change', () => setFloatSlotColor(colorInput.value));
    customSwatch.addEventListener('click', () => toggleColorPicker(customSwatch));
    for (const btn of floatSwatchButtons) {
      btn.addEventListener('click', () => selectFloatSlot(btn.dataset.floatSlot));
    }
    if (floatColorInput) {
      floatColorInput.addEventListener('input', () => setFloatSlotColor(floatColorInput.value));
      floatColorInput.addEventListener('change', () => setFloatSlotColor(floatColorInput.value));
    }
    if (floatCustomSwatch) {
      floatCustomSwatch.addEventListener('click', () => toggleColorPicker(floatCustomSwatch));
    }
    buildColorPicker();
    // Dismiss the colour picker on an outside click (its triggers toggle it
    // themselves) or when the workspace moves beneath it.
    document.addEventListener(
      'pointerdown',
      (e) => {
        if (!colorPickerIsOpen()) return;
        const t = e.target;
        if (t && t.closest && (t.closest('#color-picker') || t.closest('#custom-swatch') || t.closest('#float-custom-swatch'))) {
          return;
        }
        closeColorPicker({ restoreFocus: false });
      },
      true
    );
    const toolbarEl = colorGroup.closest('.toolbar');
    if (toolbarEl) {
      toolbarEl.addEventListener('scroll', () => closeColorPicker({ restoreFocus: false }), { passive: true });
    }
    window.addEventListener('resize', () => closeColorPicker({ restoreFocus: false }));
    window.addEventListener('blur', () => closeColorPicker({ restoreFocus: false }));



    if (btnSize) btnSize.addEventListener('click', toggleSettings);
    if (btnZoomMenu) btnZoomMenu.addEventListener('click', toggleZoomMenu);
    settingsClose.addEventListener('click', () => setSettingsOpen(false));
    settingThickness.addEventListener('input', () => setToolSize(settingThickness.value));
    settingStab.addEventListener('input', () => setStabilization(state.tool, settingStab.value));
    settingHoldShape.addEventListener('change', () => setGesture(state.tool, 'holdShape', settingHoldShape.checked));
    settingScribbleErase.addEventListener('change', () =>
      setGesture(state.tool, 'scribbleErase', settingScribbleErase.checked)
    );
    // Clicking anywhere outside the toolbar / settings popover dismisses it.
    document.addEventListener(
      'pointerdown',
      (e) => {
        if (!state.settingsOpen) return;
        const t = e.target;
        if (t && t.closest && (t.closest('#settings-panel') || t.closest('#toolbar'))) return;
        setSettingsOpen(false);
      },
      true
    );

    // The zoom menu closes when clicking outside it or its own trigger.
    document.addEventListener(
      'pointerdown',
      (e) => {
        if (!zoomMenuOpen) return;
        const t = e.target;
        if (t && t.closest && (t.closest('#zoom-menu') || t.closest('#btn-zoom-menu'))) return;
        closeZoomMenu();
      },
      true
    );

    if (zoomMenu) {
      zoomMenu.addEventListener('click', (e) => {
        const btn = e.target && e.target.closest ? e.target.closest('[data-zoom]') : null;
        if (!btn || btn.disabled) return;
        applyZoomChoice(btn.dataset.zoom);
      });
    }

    btnSidebar.addEventListener('click', toggleSidebar);
    btnSidebarCollapse.addEventListener('click', () => setSidebarCollapsed(true));
    thumbList.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('.thumb') : null;
      if (!btn || !thumbList.contains(btn)) return;
      const num = Number(btn.dataset.page);
      if (num) handleThumbClick(num, e);
    });
    // Drag page thumbnails to reorder them (regular view).
    thumbList.addEventListener('dragstart', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('.thumb') : null;
      if (!btn || state.presentation || state.loading || state.exporting || pageOpBusy) {
        if (!btn) return;
        e.preventDefault();
        return;
      }
      const num = Number(btn.dataset.page) || 0;
      if (!num) return;
      closeLibMenus();
      if (pagesMenuOpen) closePagesMenu();
      dragPageNum = num;
      thumbDropPos = null;
      btn.classList.add('is-dragging');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        try {
          e.dataTransfer.setData('text/plain', `axiom-page:${num}`);
        } catch (_) {}
      }
    });
    thumbList.addEventListener('dragover', (e) => {
      if (!dragPageNum) return;
      const btn = e.target && e.target.closest ? e.target.closest('.thumb') : null;
      if (!btn || !thumbList.contains(btn)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      const num = Number(btn.dataset.page) || 0;
      for (const el of thumbList.querySelectorAll('.drop-before, .drop-after')) {
        el.classList.remove('drop-before', 'drop-after');
      }
      if (!num || num === dragPageNum) {
        thumbDropPos = null;
        return;
      }
      const r = btn.getBoundingClientRect();
      const before = e.clientY < r.top + r.height / 2;
      btn.classList.add(before ? 'drop-before' : 'drop-after');
      thumbDropPos = { num, before };
    });
    thumbList.addEventListener('dragleave', (e) => {
      if (!dragPageNum) return;
      if (e.relatedTarget && thumbList.contains(e.relatedTarget)) return;
      for (const el of thumbList.querySelectorAll('.drop-before, .drop-after')) {
        el.classList.remove('drop-before', 'drop-after');
      }
      thumbDropPos = null;
    });
    thumbList.addEventListener('drop', async (e) => {
      if (!dragPageNum) return;
      e.preventDefault();
      e.stopPropagation();
      const from = dragPageNum;
      const pos = thumbDropPos;
      dragPageNum = null;
      thumbDropPos = null;
      for (const el of thumbList.querySelectorAll('.drop-before, .drop-after, .is-dragging')) {
        el.classList.remove('drop-before', 'drop-after', 'is-dragging');
      }
      if (!from || !pos) return;
      const insertIndex = pos.num - 1 + (pos.before ? 0 : 1);
      await movePageToPosition(from, insertIndex);
    });
    const endThumbDrag = () => {
      dragPageNum = null;
      thumbDropPos = null;
      if (!thumbList) return;
      for (const el of thumbList.querySelectorAll('.drop-before, .drop-after, .is-dragging')) {
        el.classList.remove('drop-before', 'drop-after', 'is-dragging');
      }
    };
    thumbList.addEventListener('dragend', endThumbDrag);
    btnAddPage.addEventListener('click', addNotebookPage);

    // Full-text search bar controls.
    if (findClose) findClose.addEventListener('click', () => closeFind());
    if (findPrev) findPrev.addEventListener('click', () => findStep(-1));
    if (findNext) findNext.addEventListener('click', () => findStep(1));
    if (findInput) {
      findInput.addEventListener('input', () => {
        findNavigated = false;
        scheduleFindSearch();
      });
    }

    // Page actions menu + selection mode.
    if (btnPages) btnPages.addEventListener('click', togglePagesMenu);
    if (pagesMenu) {
      pagesMenu.addEventListener('click', (e) => {
        const btn = e.target && e.target.closest ? e.target.closest('[data-page-action]') : null;
        if (!btn || btn.disabled) return;
        handlePageAction(btn.dataset.pageAction);
      });
    }
    document.addEventListener(
      'pointerdown',
      (e) => {
        if (!pagesMenuOpen) return;
        const t = e.target;
        if (t && t.closest && (t.closest('#pages-menu') || t.closest('#btn-pages'))) return;
        closePagesMenu();
      },
      true
    );
    window.addEventListener('blur', () => {
      if (pagesMenuOpen) closePagesMenu();
    });

    btnUndo.addEventListener('click', undo);
    btnRedo.addEventListener('click', redo);

    confirmOk.addEventListener('click', () => closeConfirm(true));
    confirmCancel.addEventListener('click', () => closeConfirm(false));
    confirmOverlay.addEventListener('pointerdown', (e) => {
      if (e.target === confirmOverlay) closeConfirm(false);
    });

    for (const btn of paperOptions) {
      btn.addEventListener('click', () => {
        const paper = btn.dataset.paper;
        if (!Geometry.PAPER_SPECS[paper]) return;
        state.notebookPaper = paper;
        syncPaperOptions();
      });
    }
    notebookPaperOption.addEventListener('change', () => {
      const paper = state.notebookPaper;
      const choice = Geometry.normalizePaper(paper, notebookPaperOption.value).option;
      state.notebookPaperChoices[paper] = choice;
      state.notebookPaperOption = choice;
      notebookPaperOption.value = choice;
      updatePaperPreview(paper, choice);
    });
    notebookCancel.addEventListener('click', closeNotebookModal);
    notebookCreate.addEventListener('click', submitNotebookModal);
    notebookOverlay.addEventListener('pointerdown', (e) => {
      if (e.target === notebookOverlay) closeNotebookModal();
    });
    notebookName.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitNotebookModal();
      }
    });
    notebookPages.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitNotebookModal();
      }
    });

    btnZoomOut.addEventListener('click', () => zoomBy(1 / 1.2));
    btnZoomIn.addEventListener('click', () => zoomBy(1.2));

    if (btnPresent) btnPresent.addEventListener('click', togglePresentation);
    if (btnExitFullscreen) btnExitFullscreen.addEventListener('click', exitFullscreenView);
    if (floatExit) floatExit.addEventListener('click', exitPresentation);
    document.addEventListener(
      'pointerdown',
      (e) => {
        if (!floatMenuTool) return;
        const t = e.target;
        if (t && t.closest && t.closest('.float-tool-wrap')) return;
        closeFloatToolMenu();
      },
      true
    );
    if (floatUndo) floatUndo.addEventListener('click', undo);
    if (floatRedo) floatRedo.addEventListener('click', redo);
    if (floatZoomOut) floatZoomOut.addEventListener('click', () => zoomBy(1 / 1.2));
    if (floatZoomIn) floatZoomIn.addEventListener('click', () => zoomBy(1.2));
    if (floatFitPage) floatFitPage.addEventListener('click', fitPage);
    window.addEventListener('resize', () => {
      if (state.presentation) layoutFloatBar();
    });

    viewer.addEventListener(
      'scroll',
      () => {
        if (notebookHoldStart && !isViewerAtBottom()) cancelNotebookHold();
        if (scrollRaf) return;
        scrollRaf = requestAnimationFrame(() => {
          scrollRaf = 0;
          updatePageIndicator();
        });
      },
      { passive: true }
    );
    viewer.addEventListener('pointerdown', () => cancelNotebookHold(), { passive: true, capture: true });

    // ⌘/Ctrl + wheel (and trackpad pinch, which Chromium reports as ctrl+wheel)
    viewer.addEventListener(
      'wheel',
      (e) => {
        if (!(e.ctrlKey || e.metaKey)) {
          if (!onRotatedWheel(e)) onViewerWheel(e);
          return;
        }
        if (!state.pdfDoc || state.loading) return;
        e.preventDefault();
        zoomBy(e.deltaY < 0 ? 1.12 : 1 / 1.12);
      },
      { passive: false }
    );

    window.addEventListener('dragenter', (e) => {
      if (!hasFileDrag(e)) return;
      e.preventDefault();
      dropDepth++;
      dropOverlay.hidden = false;
    });
    window.addEventListener('dragover', (e) => {
      if (!hasFileDrag(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    });
    window.addEventListener('dragleave', () => {
      dropDepth = Math.max(0, dropDepth - 1);
      if (dropDepth === 0) dropOverlay.hidden = true;
    });
    window.addEventListener('drop', handleDrop);
    window.addEventListener('dragend', () => {
      dropDepth = 0;
      dropOverlay.hidden = true;
    });

    window.addEventListener('keydown', onKeyDown);

    if (window.api && typeof window.api.onMenuCommand === 'function') {
      window.api.onMenuCommand(handleMenuCommand);
    }
    if (window.api && typeof window.api.onRequestClose === 'function') {
      window.api.onRequestClose(handleCloseRequest);
    }
    window.addEventListener('storage', handleStorageSync);
    window.addEventListener('focus', () => {
      if (!document.body.classList.contains('has-document')) scheduleLibraryRefresh();
    });
    if (window.api && typeof window.api.onLibraryChanged === 'function') {
      window.api.onLibraryChanged(scheduleLibraryRefresh);
    }
  }

  // ---------------------------------------------------------------------
  // Appearance + design studio
  // ---------------------------------------------------------------------
  // Three independent axes:
  //   Design      typography, shape language, surfaces (Reading Room default)
  //   Appearance  light / dark
  //   Theme       accent palette (Navy default)
  // Choices live in localStorage (shared by every window's storage events)
  // and are mirrored to the native Design menu through window.api.
  const THEME_KEY = 'pdfAnnotator.theme';
  const DESIGN_KEY = 'pdfAnnotator.design';
  const ACCENT_KEY = 'pdfAnnotator.accentTheme';
  const BACKDROP_KEY = 'pdfAnnotator.backdrop';
  const DESIGNS = [
    { id: 'reading-room', label: 'Reading Room' },
    { id: 'blueprint', label: 'Blueprint' },
    { id: 'blackboard', label: 'Blackboard' },
    { id: 'manuscript', label: 'Manuscript' },
  ];
  // Canvas backdrop presets per design: the surface behind the page. Each
  // preset carries its own grid tint so gridded designs stay harmonious.
  const BACKDROP_PRESETS = {
    'reading-room': [
      { id: 'default', label: 'Default', bg: null },
      { id: 'parchment', label: 'Parchment', bg: '#eae4d6' },
      { id: 'cork', label: 'Cork', bg: '#ddd4c2' },
      { id: 'sage', label: 'Sage', bg: '#d3d9d0' },
      { id: 'slate', label: 'Slate', bg: '#32363d' },
      { id: 'ink', label: 'Ink', bg: '#23242a' },
    ],
    blueprint: [
      { id: 'default', label: 'Default', bg: null },
      { id: 'paper', label: 'Paper', bg: '#f4f7fa' },
      { id: 'mist', label: 'Mist', bg: '#dbe7f1' },
      { id: 'dove', label: 'Dove', bg: '#c2d2e0' },
      { id: 'slate', label: 'Slate', bg: '#33414e' },
      { id: 'midnight', label: 'Midnight', bg: '#16212b' },
    ],
    blackboard: [
      { id: 'default', label: 'Default', bg: null },
      { id: 'board', label: 'Board', bg: '#2a3027' },
      { id: 'slate', label: 'Slate', bg: '#3c4239' },
      { id: 'cream', label: 'Cream', bg: '#f3efdf' },
      { id: 'pewter', label: 'Pewter', bg: '#4d5148' },
      { id: 'night', label: 'Night', bg: '#141813' },
    ],
    manuscript: [
      { id: 'default', label: 'Default', bg: null },
      { id: 'cream', label: 'Cream', bg: '#efece3' },
      { id: 'bone', label: 'Bone', bg: '#e7e4da' },
      { id: 'dove', label: 'Dove', bg: '#d8d8d2' },
      { id: 'charcoal', label: 'Charcoal', bg: '#2a2a2e' },
      { id: 'ink', label: 'Ink', bg: '#1c1c1f' },
    ],
  };
  const ACCENT_THEMES = [
    { id: 'navy', label: 'Navy' },
    { id: 'cobalt', label: 'Cobalt' },
    { id: 'vermilion', label: 'Vermilion' },
    { id: 'forest', label: 'Forest' },
    { id: 'plum', label: 'Plum' },
    { id: 'graphite', label: 'Graphite' },
  ];
  const designPrefs = { design: 'reading-room', theme: 'navy' };
  let backdropPrefs = {};
  let designPanelOpen = false;
  const backdropOptions = $('#backdrop-options');
  const themeSection = $('#theme-section');
  const designPanel = $('#design-panel');
  const designClose = $('#design-close');
  const designReset = $('#design-reset');
  const designOptions = $$('#design-options .design-option');
  const appearanceOptions = $$('#appearance-options .appearance-option');
  const themeOptions = $$('#theme-options .theme-option');

  function pickStored(key, ids, fallback) {
    try {
      const value = localStorage.getItem(key);
      if (ids.includes(value)) return value;
    } catch (_) {}
    return fallback;
  }

  function currentTheme() {
    return document.body.classList.contains('theme-dark') ? 'dark' : 'light';
  }

  function currentDesignPrefs() {
    return {
      design: designPrefs.design,
      mode: currentTheme(),
      theme: designPrefs.theme,
      backdrop: backdropPrefs[designPrefs.design] || 'default',
    };
  }

  function currentBackdropList() {
    return BACKDROP_PRESETS[designPrefs.design] || BACKDROP_PRESETS['reading-room'];
  }

  function currentBackdropId() {
    const id = backdropPrefs[designPrefs.design];
    return currentBackdropList().some((p) => p.id === id) ? id : 'default';
  }

  // Applies the stored canvas backdrop for the active design as inline custom
  // properties; 'default' clears the override so the design tokens show.
  function applyBackdrop() {
    const preset = currentBackdropList().find((p) => p.id === currentBackdropId());
    if (!preset || !preset.bg) {
      document.body.style.removeProperty('--workspace');
      document.body.style.removeProperty('--grid-line');
      return;
    }
    document.body.style.setProperty('--workspace', preset.bg);
    document.body.style.removeProperty('--grid-line');
    const gridy = designPrefs.design === 'blueprint' || designPrefs.design === 'blackboard';
    if (gridy) {
      const light = isColorLight(preset.bg);
      document.body.style.setProperty(
        '--grid-line',
        light ? 'rgba(16, 41, 63, 0.09)' : 'rgba(220, 232, 240, 0.09)'
      );
    }
  }

  function isColorLight(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
    if (!m) return true;
    const v = parseInt(m[1], 16);
    const r = (v >> 16) & 255;
    const g = (v >> 8) & 255;
    const b = v & 255;
    return 0.299 * r + 0.587 * g + 0.114 * b > 150;
  }

  function loadBackdropPrefs() {
    let parsed = null;
    try {
      parsed = JSON.parse(localStorage.getItem(BACKDROP_KEY) || 'null');
    } catch (_) {
      parsed = null;
    }
    backdropPrefs = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { ...parsed } : {};
    for (const key of Object.keys(backdropPrefs)) {
      if (!DESIGNS.some((d) => d.id === key) || typeof backdropPrefs[key] !== 'string') {
        delete backdropPrefs[key];
      }
    }
  }

  function persistBackdropPrefs() {
    try {
      const json = JSON.stringify(backdropPrefs);
      if (localStorage.getItem(BACKDROP_KEY) !== json) localStorage.setItem(BACKDROP_KEY, json);
    } catch (_) {}
  }

  function setBackdrop(presetId, opts) {
    const o = opts || {};
    const list = currentBackdropList();
    const preset = list.find((p) => p.id === presetId);
    const id = preset ? preset.id : 'default';
    if (id === 'default') delete backdropPrefs[designPrefs.design];
    else backdropPrefs[designPrefs.design] = id;
    applyBackdrop();
    renderBackdropOptions();
    if (o.persist !== false) persistBackdropPrefs();
    if (o.notify !== false) syncDesignPrefsToMain();
  }

  function renderBackdropOptions() {
    if (!backdropOptions) return;
    const active = currentBackdropId();
    const list = currentBackdropList();
    // Read the design's own default surface with any inline preset cleared,
    // so the Default swatch keeps showing the design colour while another
    // preset is active.
    const inlineWorkspace = document.body.style.getPropertyValue('--workspace');
    const inlineGrid = document.body.style.getPropertyValue('--grid-line');
    document.body.style.removeProperty('--workspace');
    document.body.style.removeProperty('--grid-line');
    const fallback = getComputedStyle(document.body).getPropertyValue('--workspace').trim();
    if (inlineWorkspace) document.body.style.setProperty('--workspace', inlineWorkspace);
    if (inlineGrid) document.body.style.setProperty('--grid-line', inlineGrid);
    backdropOptions.textContent = '';
    for (const preset of list) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'backdrop-option';
      btn.dataset.backdrop = preset.id;
      btn.title = preset.label;
      btn.setAttribute('aria-label', `${preset.label} backdrop`);
      btn.setAttribute('role', 'radio');
      btn.setAttribute('aria-checked', preset.id === active ? 'true' : 'false');
      btn.classList.toggle('is-active', preset.id === active);
      if (preset.bg) btn.style.setProperty('--bd', preset.bg);
      else btn.style.setProperty('--bd', fallback || '#f1eee7');
      backdropOptions.appendChild(btn);
    }
  }

  function syncDesignPrefsToMain() {
    if (window.api && typeof window.api.setDesignPrefs === 'function') {
      window.api.setDesignPrefs(currentDesignPrefs());
    }
  }

  function updateDesignPanelState() {
    for (const el of designOptions) {
      const active = el.dataset.design === designPrefs.design;
      el.classList.toggle('is-active', active);
      el.setAttribute('aria-checked', active ? 'true' : 'false');
    }
    const mode = currentTheme();
    for (const el of appearanceOptions) {
      const active = el.dataset.mode === mode;
      el.classList.toggle('is-active', active);
      el.setAttribute('aria-checked', active ? 'true' : 'false');
    }
    for (const el of themeOptions) {
      const active = el.dataset.theme === designPrefs.theme;
      el.classList.toggle('is-active', active);
      el.setAttribute('aria-checked', active ? 'true' : 'false');
    }
    // Blackboard and Manuscript carry their own chalk-yellow / ink-red
    // accents as part of the design, so the accent palette is offered only
    // for Reading Room and Blueprint.
    if (themeSection) {
      themeSection.hidden = designPrefs.design === 'blackboard' || designPrefs.design === 'manuscript';
    }
    const designLabel = $('#design-current-label');
    if (designLabel) {
      const d = DESIGNS.find((x) => x.id === designPrefs.design);
      designLabel.textContent = d ? d.label : 'Reading Room';
    }
    const themeLabel = $('#theme-current-label');
    if (themeLabel) {
      const t = ACCENT_THEMES.find((x) => x.id === designPrefs.theme);
      themeLabel.textContent = t ? t.label : 'Navy';
    }
  }

  function applyAppearance(mode) {
    const dark = mode === 'dark';
    document.body.classList.toggle('theme-dark', dark);
    renderBackdropOptions();
    updateDesignPanelState();
  }

  function applyDesign(design) {
    designPrefs.design = DESIGNS.some((d) => d.id === design) ? design : 'reading-room';
    document.body.dataset.design = designPrefs.design;
    applyBackdrop();
    renderBackdropOptions();
    updateDesignPanelState();
  }

  function applyAccentTheme(theme) {
    designPrefs.theme = ACCENT_THEMES.some((t) => t.id === theme) ? theme : 'navy';
    document.body.dataset.theme = designPrefs.theme;
    updateDesignPanelState();
  }

  function persistPref(key, value) {
    try {
      if (localStorage.getItem(key) !== value) localStorage.setItem(key, value);
    } catch (_) {}
  }

  function setTheme(theme) {
    const mode = theme === 'dark' ? 'dark' : 'light';
    applyAppearance(mode);
    persistPref(THEME_KEY, mode);
    syncDesignPrefsToMain();
  }

  function setDesign(design) {
    applyDesign(design);
    persistPref(DESIGN_KEY, designPrefs.design);
    syncDesignPrefsToMain();
  }

  function setAccentTheme(theme) {
    applyAccentTheme(theme);
    persistPref(ACCENT_KEY, designPrefs.theme);
    syncDesignPrefsToMain();
  }

  function setDesignPrefs(prefs, opts) {
    const o = opts || {};
    const p = prefs && typeof prefs === 'object' ? prefs : {};
    if (p.mode) applyAppearance(p.mode === 'dark' ? 'dark' : 'light');
    if (p.design) applyDesign(p.design);
    if (p.theme) applyAccentTheme(p.theme);
    if (typeof p.backdrop === 'string') {
      const list = currentBackdropList();
      const valid = list.some((x) => x.id === p.backdrop) ? p.backdrop : 'default';
      if (valid === 'default') delete backdropPrefs[designPrefs.design];
      else backdropPrefs[designPrefs.design] = valid;
      applyBackdrop();
      renderBackdropOptions();
    }
    if (o.persist !== false) {
      persistPref(THEME_KEY, currentTheme());
      persistPref(DESIGN_KEY, designPrefs.design);
      persistPref(ACCENT_KEY, designPrefs.theme);
      persistBackdropPrefs();
    }
    if (o.notify !== false) syncDesignPrefsToMain();
  }

  function toggleTheme() {
    setTheme(currentTheme() === 'dark' ? 'light' : 'dark');
  }

  function resetDesignPrefs() {
    backdropPrefs = {};
    persistBackdropPrefs();
    setDesignPrefs({ mode: 'light', design: 'reading-room', theme: 'navy', backdrop: 'default' });
  }

  function setDesignPanelOpen(open) {
    designPanelOpen = !!open;
    if (designPanel) designPanel.hidden = !designPanelOpen;
    if (designPanelOpen) {
      if (state.settingsOpen) setSettingsOpen(false);
      closeZoomMenu();
      closePagesMenu();
      closeColorPicker({ restoreFocus: false });
      updateDesignPanelState();
    }
  }

  function openDesignPanel() {
    setDesignPanelOpen(true);
  }

  function closeDesignPanel() {
    setDesignPanelOpen(false);
  }

  function toggleDesignPanel() {
    setDesignPanelOpen(!designPanelOpen);
  }

  function initDesignStudio() {
    const storedDesign = pickStored(DESIGN_KEY, DESIGNS.map((d) => d.id), 'reading-room');
    const storedTheme = pickStored(ACCENT_KEY, ACCENT_THEMES.map((t) => t.id), 'navy');
    const storedMode = pickStored(THEME_KEY, ['light', 'dark'], 'light');
    loadBackdropPrefs();
    applyAppearance(storedMode);
    applyDesign(storedDesign);
    applyAccentTheme(storedTheme);

    if (designClose) designClose.addEventListener('click', closeDesignPanel);
    if (designReset) designReset.addEventListener('click', resetDesignPrefs);
    for (const el of designOptions) {
      el.addEventListener('click', () => setDesign(el.dataset.design));
    }
    for (const el of appearanceOptions) {
      el.addEventListener('click', () => setTheme(el.dataset.mode));
    }
    for (const el of themeOptions) {
      el.addEventListener('click', () => setAccentTheme(el.dataset.theme));
    }
    if (backdropOptions) {
      backdropOptions.addEventListener('click', (e) => {
        const btn = e.target && e.target.closest ? e.target.closest('[data-backdrop]') : null;
        if (!btn) return;
        setBackdrop(btn.dataset.backdrop);
      });
    }
    document.addEventListener('pointerdown', (e) => {
      if (!designPanelOpen) return;
      if (designPanel && designPanel.contains(e.target)) return;
      closeDesignPanel();
    });
    if (window.api && typeof window.api.onDesignPrefs === 'function') {
      window.api.onDesignPrefs((prefs) => setDesignPrefs(prefs, { persist: true, notify: false }));
    }
    syncDesignPrefsToMain();
  }

  // Shared preferences are stored in localStorage under the common app
  // origin, so changing one in a window fires a storage event in every other
  // window. Apply without writing back (that would bounce between windows).
  function handleStorageSync(e) {
    if (!e || !e.key) return;
    if (e.key === THEME_KEY) {
      applyAppearance(e.newValue === 'dark' ? 'dark' : 'light');
    } else if (e.key === DESIGN_KEY) {
      applyDesign(e.newValue || 'reading-room');
    } else if (e.key === ACCENT_KEY) {
      applyAccentTheme(e.newValue || 'navy');
    } else if (e.key === BACKDROP_KEY) {
      loadBackdropPrefs();
      applyBackdrop();
      renderBackdropOptions();
    } else if (e.key === FLOAT_PALETTE_KEY) {
      loadFloatPalette();
      syncColorUI();
    } else if (e.key === HOME_SORT_KEY) {
      if (!HOME_SORTS.includes(e.newValue)) return;
      homeSort = e.newValue;
      if (homeSortSelect) homeSortSelect.value = homeSort;
      renderLibrary();
    }
  }

  // A new window launched onto a document pulls that request once, after its
  // hooks and DOM are ready. Empty New Window launches return null here.
  async function consumeLaunchRequest() {
    if (!window.api || typeof window.api.getLaunchRequest !== 'function') return null;
    let req = null;
    try {
      req = await window.api.getLaunchRequest();
    } catch (_) {
      req = null;
    }
    if (!req || typeof req !== 'object') return null;
    if (req.kind === 'library' && req.id) {
      return openLibraryItem(String(req.id));
    }
    if (req.kind === 'file' && req.data) {
      try {
        const bytes = toUint8Array(req.data);
        return await openDiskPdf({ name: req.name || 'document.pdf', path: req.path || '', data: bytes });
      } catch (err) {
        console.error('Could not open launched PDF', err);
        toast(`Could not open PDF: ${err && err.message ? err.message : err}`, 'error', 6000);
        return false;
      }
    }
    if (req.kind === 'open-dialog') {
      return openViaDialog();
    }
    return null;
  }

  // ---------------------------------------------------------------------
  // Init
  // ---------------------------------------------------------------------

  async function init() {
    if (window.api && window.api.platform) {
      document.body.classList.add(`platform-${window.api.platform}`);
    }
    initDesignStudio();
    try {
      state.sidebarCollapsed = localStorage.getItem(SIDEBAR_KEY) === '1';
    } catch (_) {
      state.sidebarCollapsed = false;
    }
    loadToolSettings();
    loadFloatPalette();
    loadHomeSort();
    setupObservers();
    bindEvents();
    applySidebarState();

    syncToolUI();
    syncShapeUI();
    syncColorUI();
    syncSizeUI();
    syncZoomUI();
    syncHistoryUI();
    syncDirtyUI();
    refreshChrome();
    updatePageIndicator();

    // Hooks used by the automated smoke test and for debugging.
    window.__annotator = {
      loadBase64: (b64, name, opts) => {
        const o = opts || {};
        const fileName = name || 'test.pdf';
        if (!o.skipLibrary && o.path) {
          return openDiskPdf({ name: fileName, path: o.path, data: base64ToBytes(b64) });
        }
        return loadPdfBytes(base64ToBytes(b64), {
          name: fileName,
          path: o.path || '',
          skipLibrary: !!o.skipLibrary,
        });
      },
      loadBytes: (data, name, opts) => {
        const o = opts || {};
        const fileName = name || 'test.pdf';
        if (!o.skipLibrary && o.path) {
          return openDiskPdf({ name: fileName, path: o.path, data });
        }
        return loadPdfBytes(data, {
          name: fileName,
          path: o.path || '',
          skipLibrary: !!o.skipLibrary,
        });
      },
      getState: () => ({
        pageCount: state.numPages,
        fileName: state.fileName,
        zoom: state.zoom,
        dirty: state.dirty,
        tool: state.tool,
        undo: state.undoStack.length,
        redo: state.redoStack.length,
        rendered: state.pages.filter((p) => p.rendered).length,
        loading: state.loading,
        exporting: state.exporting,
        currentPage: state.currentPage,
        fitMode: state.fitMode,
        fitKind: state.fitKind,
        colors: { ...state.colors },
        sizes: { ...state.sizes },
        stabilization: { ...state.stabilization },
        gestures: JSON.parse(JSON.stringify(state.gestures)),
        settingsOpen: state.settingsOpen,
        shapeKind: state.shapeKind,
        shapeFill: state.shapeFill,
        itemId: state.item ? state.item.id : null,
        itemRev: state.item ? Number(state.item.rev) || 1 : null,
        itemConflict: !!state.itemConflict,
        itemKind: state.item ? state.item.kind : null,
        isNotebook: state.isNotebook,
        itemPageCount: state.item ? state.item.pageCount : null,
        paper: state.item ? state.item.paper || null : null,
        paperOption: state.item ? state.item.paperOption || null : null,
        notebookPaper: state.notebookPaper,
        notebookPaperOption: state.notebookPaperOption,
        title: state.item ? state.item.title || null : null,
        sidebarCollapsed: state.sidebarCollapsed,
        libraryCount: state.library.length,
        presentation: state.presentation,
        rotate: state.rotate,
        fullscreenView: state.fullscreenView,
        notebookHoldActive: !!notebookHoldTimer,
        notebookAppending,
      }),
      getDesignPrefs: () => currentDesignPrefs(),
      setDesignPrefs: (prefs) => setDesignPrefs(prefs),
      openDesignPanel: () => openDesignPanel(),
      closeDesignPanel: () => closeDesignPanel(),
      isDesignPanelOpen: () => designPanelOpen,
      getToolSettings: () => ({
        tool: state.tool,
        sizes: { ...state.sizes },
        stabilization: { ...state.stabilization },
        gestures: JSON.parse(JSON.stringify(state.gestures)),
      }),
      getPaperSpecs: () => JSON.parse(JSON.stringify(Geometry.PAPER_SPECS)),
      getPaperOption: () => ({
        paper: state.notebookPaper,
        option: state.notebookPaperOption,
        choices: { ...state.notebookPaperChoices },
        selectOptions: Array.from(notebookPaperOption.options).map((o) => ({ value: o.value, label: o.textContent })),
        disabled: notebookPaperOption.disabled,
        label: notebookPaperOptionLabel ? notebookPaperOptionLabel.textContent : '',
      }),
      setStabilization,
      setGesture,
      setSettingsOpen,
      toggleSettings,
      isSettingsOpen: () => state.settingsOpen,
      isDrawing: () => !!live,
      getLiveState: () => {
        if (!live) return null;
        const pts = live.stroke ? live.stroke.points : [];
        const last = pts.length ? pts[pts.length - 1] : null;
        return {
          mode: live.mode,
          tool: live.tool,
          pointCount: pts.length,
          rawCount: live.rawPoints.length,
          last: last ? { x: last.x, y: last.y } : null,
          rawLast: live.rawLast ? { x: live.rawLast.x, y: live.rawLast.y } : null,
          snapped: live.snappedShape ? live.snappedShape.shape : null,
          ringVisible: !!(live.ringEl && live.ringEl.classList.contains('is-visible')),
          hasLiveCanvas: !!live.liveCanvas,
        };
      },
      closeNotebookModal,
      getStrokeCount: (pageNum) => {
        const p = getPage(pageNum);
        return p ? p.strokes.length : -1;
      },
      getStroke: (pageNum, idx) => {
        const p = getPage(pageNum);
        return p ? p.strokes[idx] || null : null;
      },
      waitForRender: (pageNum, timeoutMs = 15000) =>
        new Promise((resolve, reject) => {
          const started = performance.now();
          const tick = () => {
            const p = getPage(pageNum);
            if (p && p.rendered && p.renderZoom === state.zoom && p.overlay) {
              resolve(true);
              return;
            }
            if (performance.now() - started > timeoutMs) {
              reject(new Error(`Timed out waiting for page ${pageNum} to render`));
              return;
            }
            setTimeout(tick, 40);
          };
          tick();
        }),
      waitForThumb: (pageNum, timeoutMs = 15000) =>
        new Promise((resolve, reject) => {
          const started = performance.now();
          const tick = () => {
            const rec = thumbEls.get(pageNum);
            if (rec && rec.btn.classList.contains('is-ready')) {
              resolve(true);
              return;
            }
            if (performance.now() - started > timeoutMs) {
              reject(new Error(`Timed out waiting for thumbnail ${pageNum}`));
              return;
            }
            setTimeout(tick, 40);
          };
          tick();
        }),
      scrollToPage: (pageNum) => scrollToPageNumber(pageNum),
      setTool,
      setColor,
      setToolSize,
      setShapeKind,
      setShapeFill,
      undo,
      redo,
      clearCurrentPage,
      toggleSidebar,
      setSidebarCollapsed,
      getThumbState: () => {
        let ready = 0;
        for (const rec of thumbEls.values()) if (rec.btn.classList.contains('is-ready')) ready++;
        return {
          count: thumbEls.size,
          ready,
          collapsed: state.sidebarCollapsed,
          active: state.currentPage,
          viewerLeft: viewer.getBoundingClientRect().left,
          sidebarCount: sidebarCount.textContent,
        };
      },
      isConfirmOpen: () => !!confirmResolver,
      answerConfirm: (ok) => closeConfirm(!!ok),
      isNotebookModalOpen: () => state.notebookModalOpen,
      refreshLibrary,
      getLibrary: async () => {
        const res = await window.api.libraryList();
        return (res.items || []).map((it) => ({
          id: it.id,
          kind: it.kind,
          title: it.title,
          fileName: it.fileName,
          paper: it.paper,
          paperOption: it.paperOption || null,
          pageCount: it.pageCount,
          lastOpenedAt: it.lastOpenedAt,
          hasThumb: !!it.thumb && it.thumb.startsWith('data:image/'),
        }));
      },
      openLibraryItem,
      openLibraryItemInNewWindow,
      goHome,
      createNotebook,
      addNotebookPage,
      flushAutosave,
      flushNotebookSave: flushAutosave,
      fitWidth,
      fitPage,
      getAutosaveStats: () => ({
        ...autosaveStats,
        lastPages: autosaveStats.lastPages.slice(),
        dirtyPages: Array.from(dirtyInkPages),
      }),
      zoomBy,
      setZoom: (z) => setZoom(z, { fit: false }),
      enterPresentation,
      exitPresentation,
      togglePresentation,
      enterFullscreenView,
      exitFullscreenView,
      toggleFullscreenView,
      runMenuCommand: handleMenuCommand,
      isRotatedView,
      getViewModeState: () => ({
        presentation: state.presentation,
        rotate: state.rotate,
        fullscreenView: state.fullscreenView,
        rotated: isRotatedView(),
        floatBarHidden: floatBar ? floatBar.hidden : true,
        exitFullscreenHidden: btnExitFullscreen ? btnExitFullscreen.hidden : true,
        bodyPresent: document.body.classList.contains('present-mode'),
        bodyFullscreen: document.body.classList.contains('fullscreen-view'),
        pagesRotated: pagesEl.classList.contains('is-rotated'),
        chromeDisplay: getComputedStyle(document.getElementById('chrome')).display,
        sidebarDisplay: getComputedStyle(document.getElementById('sidebar')).display,
        statusbarDisplay: getComputedStyle(document.getElementById('statusbar')).display,
        pagesWidth: pagesEl.getBoundingClientRect().width,
        pagesHeight: pagesEl.getBoundingClientRect().height,
        viewerWidth: viewer.clientWidth,
        viewerHeight: viewer.clientHeight,
        fitMode: state.fitMode,
        fitKind: state.fitKind,
        zoom: state.zoom,
        floatSizeText: (() => {
          const menu = floatMenuFor(state.tool);
          const el = menu && menu.querySelector('.float-tool-menu-value');
          return el ? el.textContent : '';
        })(),
        floatMenuOpen: floatMenuTool || '',
        floatZoomText: floatZoomValue ? floatZoomValue.textContent : '',
        floatPalette: floatPalette.colors.slice(),
        floatSlot: floatPalette.slot,
        floatUndoDisabled: floatUndo ? floatUndo.disabled : null,
        floatRedoDisabled: floatRedo ? floatRedo.disabled : null,
      }),
      // Full-text search hooks (used by smoke tests and automation).
      openFind,
      closeFind: () => closeFind(),
      runFind: async (query) => {
        if (!openFind()) return 0;
        if (findInput) findInput.value = String(query || '');
        findNavigated = false;
        clearTimeout(findDebounceTimer);
        findDebounceTimer = 0;
        const matches = await runFindSearch();
        return matches.length;
      },
      findNext: () => findStep(1),
      findPrev: () => findStep(-1),
      jumpToFindMatch,
      getFindState: () => ({
        open: findOpen,
        query: findQueryText,
        searching: findSearching,
        index: findIndex,
        total: findMatches.length,
        countText: findCount ? findCount.textContent : '',
        resultsHidden: findResults ? findResults.hidden : true,
        resultsCount: findResults ? findResults.querySelectorAll('.find-result').length : 0,
        highlights: pagesEl.querySelectorAll('.search-hit').length,
        activeHighlights: pagesEl.querySelectorAll('.search-hit.is-active').length,
        matches: findMatches.slice(0, 80).map((m) => ({ page: m.pageNum, match: m.match, rects: m.rects.length })),
        active: findIndex >= 0 && findMatches[findIndex] ? { page: findMatches[findIndex].pageNum, rects: findMatches[findIndex].rects } : null,
        inputFocused: document.activeElement === findInput,
        perf: { ...perfStats },
      }),
      // Page management hooks.
      openPagesMenu,
      closePagesMenu,
      togglePagesMenu,
      isPagesMenuOpen: () => pagesMenuOpen,
      setPageSelectMode,
      pageAction: handlePageAction,
      movePage: movePageToPosition,
      extractPages: extractPagesToPdf,
      extractBase64: async (nums) => bytesToBase64((await buildExtractedBytes(nums)).bytes),
      getPageOpsState: () => ({
        menuOpen: pagesMenuOpen,
        selectMode: !!state.pageSelectMode,
        selected: Array.from(state.selectedPages).sort((a, b) => a - b),
        numPages: state.numPages,
        currentPage: state.currentPage,
        busy: !!pageOpBusy,
        labels: {
          select: pagesSelectLabel ? pagesSelectLabel.textContent : '',
          delete: pagesDeleteLabel ? pagesDeleteLabel.textContent : '',
          extract: pagesExtractLabel ? pagesExtractLabel.textContent : '',
        },
        thumbs: Array.from(thumbEls.entries())
          .sort((a, b) => a[0] - b[0])
          .map(([num, rec]) => ({
            num,
            selected: rec.btn.classList.contains('is-selected'),
            dragging: rec.btn.classList.contains('is-dragging'),
            dropBefore: rec.btn.classList.contains('drop-before'),
            dropAfter: rec.btn.classList.contains('drop-after'),
          })),
        menuRect: pagesMenu && !pagesMenu.hidden ? (() => {
          const r = pagesMenu.getBoundingClientRect();
          return { left: r.left, top: r.top, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
        })() : null,
        selectModeClass: thumbList.classList.contains('is-select-mode'),
      }),
      // Finder folder import hook.
      importFolderPath: (folderPath, parentId) => importFolderPath(folderPath, parentId || null),
      showToast: (message, type, durationMs) => toast(String(message || ''), type || 'info', durationMs || 3200),
      getPerfStats: () => ({ ...perfStats, textModelCacheSize: pageTextModels.size }),
      getCanvasStats: () => ({
        pages: state.pages.length,
        rendered: state.pages.filter((p) => p.rendered).length,
        canvases: state.pages.reduce((n, p) => n + (p.pdfCanvas ? 1 : 0) + (p.overlay ? 1 : 0), 0),
        liveCanvases: state.pages.filter((p) => p.wrapper && p.wrapper.querySelector('.live-layer')).length,
        thumbBaseCacheSize: thumbBaseCache.size,
        observersConnected: !!io && !!viewerRO,
        dpr: computeDpr(state.zoom),
        overlayWidth: getPage(1) && getPage(1).overlay ? getPage(1).overlay.width : 0,
        zoom: state.zoom,
      }),
      getPageGeometry: (num) => {
        const p = getPage(num);
        if (!p || !p.wrapper) return null;
        const r = p.wrapper.getBoundingClientRect();
        const ov = p.overlay ? p.overlay.getBoundingClientRect() : null;
        return {
          left: r.left,
          top: r.top,
          width: r.width,
          height: r.height,
          pdfWidth: p.pdfWidth,
          pdfHeight: p.pdfHeight,
          transform: p.wrapper.style.transform,
          overlay: ov ? { left: ov.left, top: ov.top, width: ov.width, height: ov.height } : null,
        };
      },
      getToolbarFit: () => {
        const el = document.getElementById('toolbar');
        const r = el.getBoundingClientRect();
        const kids = Array.from(el.children).map((c) => {
          const cr = c.getBoundingClientRect();
          return { cls: c.className, left: cr.left, right: cr.right, top: cr.top, bottom: cr.bottom, width: cr.width };
        });
        const brand = document.querySelector('.brand-name');
        const label = document.querySelector('#toolbar .tool-btn span');
        return {
          clientWidth: el.clientWidth,
          scrollWidth: el.scrollWidth,
          rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom, height: r.height, width: r.width },
          children: kids,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          brandDisplay: brand ? getComputedStyle(brand).display : '',
          toolLabelDisplay: label ? getComputedStyle(label).display : '',
        };
      },
      setFullscreen: (flag) => requestAppFullscreen(flag),
      isFullscreen: () => (window.api && window.api.isFullscreen ? window.api.isFullscreen() : Promise.resolve(false)),
      getCursorStats: () => ({ key: cursorCache.key }),
      exportBase64: async () => bytesToBase64(await buildExportBytes()),
      getErrors: () => window.__APP_ERRORS.slice(),
      getToolbarState: () => ({
        exportDisabled: btnExport.disabled,
        undoDisabled: btnUndo.disabled,
        redoDisabled: btnRedo.disabled,
        zoomDisabled: btnZoomIn.disabled,
        zoomLabel: zoomLabel.textContent,
        toolHint: toolHint.textContent,
        pageIndicator: pageIndicator.textContent,
        fileName: fileNameEl.textContent,
        dirtyDot: !dirtyDot.hidden,
        sidebarDisabled: btnSidebar.disabled,
        shapeBarHidden: shapeBar.hidden,
        fileKindHidden: fileKindEl.hidden,
        fileKindText: fileKindEl.textContent,
        addPageHidden: btnAddPage.hidden,
        homeVisible: !document.body.classList.contains('has-document'),
        settingsDisabled: btnSize.disabled,
        settingsOpen: state.settingsOpen,
        settingsPanelHidden: settingsPanel.hidden,
      }),
    };

    // A window opened from File > Open in New Window (or a library card) pulls
    // its starting document before reporting ready. windowReady lets the main
    // process reveal the window only after that document has loaded.
    try {
      await consumeLaunchRequest();
    } catch (err) {
      console.error('Launch request failed', err);
    }
    await refreshLibrary();
    if (window.api && typeof window.api.windowReady === 'function') window.api.windowReady();
    window.__APP_READY__ = true;
  }

  init();
})();
