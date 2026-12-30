# Axiom

Axiom is a lightweight desktop PDF annotator and notebook app built with Electron,
HTML5 Canvas, PDF.js and pdf-lib. It is designed for pen tablets, Sidecar and mice:
write smoothly on real PDFs or on fresh notebook pages, keep every annotation
editable, and export a clean flattened PDF only when you ask for one.

## Features

- **Editable vector annotations** — every pen, fineliner, highlighter, shape and
  eraser action stays as vector strokes on high-DPI canvases. Annotations are
  saved in an editable sidecar (`data/library/<id>.ink.json`) next to the
  original file; the source PDF is never modified. Undo/redo covers the current
  page, and `Export PDF` flattens the annotations into a new copy.
- **Pen & drawing tools** — pressure-sensitive pen with a smooth, consistent
  line, constant-width fineliner, translucent highlighter, and a per-tool
  stabilisation slider, thickness control, gesture toggles and per-tool sizes.
  Drawing after pen-up starts a fresh stroke, and holding still (or small
  natural jitter while holding) snaps shapes reliably.
- **Hold-to-snap shapes** — draw a rough line, arrow or closed loop and hold to
  snap it to a clean shape, or pick the Shape tool and select Auto, Line,
  Arrow, Rectangle, Circle, Triangle, Diamond or Star. Auto recognises true
  circles (never stretched ellipses) as well as squares, diamonds, triangles
  and stars, with Outline or translucent Shaded fills.
- **Scribble to erase** — quickly scribble back and forth with the pen or
  fineliner to erase the strokes the gesture actually crosses or tightly
  touches, without switching tools; nearby ink outside the pen path stays.
  Detection is tuned for fast or rounded zigzags (any angle), tight coils and
  repeated loops, while leaving handwriting, single letters, signatures,
  gentle waves, single circled annotations and drawn shapes alone. If nothing
  is touched, or the gesture looks like writing, it is kept as ordinary ink.
  Each erase is a single undo step.
- **Eraser** — adjustable circular eraser that removes whole strokes it touches.
- **Notebooks** — create notebooks with lined, squared, graph, dotted or
  isometric paper (with spacing options), add pages, and keep scrolling past
  the last page to append a new sheet automatically.
- **Local library** — PDFs you open and notebooks you create are catalogued in
  the Home library with thumbnails, recent order and quick reopen, so you can
  pick up where you left off.
- **Multiple windows** — open a new library window (`⌘N`), open a PDF straight
  into one (`⇧⌘O`), or pick **Open in new window** from any library card's `⋯`
  menu. The same PDF or notebook can be open in several windows: each keeps
  its own zoom, tool and undo history, ink edits on different pages merge into
  the shared copy, and a window viewing an older page layout asks before it
  reloads after pages were changed in another window.
- **Zoom & fit** — zoom in/out with buttons, trackpad/pinch or shortcuts, Fit
  Width and Fit Page; page rendering is limited to nearby pages and cached
  thumbnails keep navigation responsive on long documents.
- **Rotate & Focus (presentation mode)** — rotates the document 90° clockwise
  in a fullscreen-friendly view with a right-to-left filmstrip and one compact
  floating rail (also rotated to match the page text). The rail has tools,
  three customisable colour slots plus a colour picker, zoom −/+ and Fit Page,
  undo/redo and Exit. Tapping the active pen, fineliner or eraser again opens
  that tool's size dropdown underneath it; leaving the mode returns you to the
  page you were reading, and re-entering stays there.
- **Fullscreen view** — hides all chrome and shows just the PDF with an
  unobtrusive exit button.
- **Design studio** — four considered designs, each with a light and a dark
  appearance and six accent themes (Navy, Cobalt, Vermilion, Forest, Plum,
  Graphite). **Reading Room** (warm editorial paper, navy ink) stays the
  default. **Blueprint** is a technical drafting grid with mono labels, and its
  ice-blue backdrop can be refined with six curated canvas shades. **Blackboard**
  is an ivory exercise book with a graph grid and red margin rule in light, and
  a slate chalkboard with chalk-yellow accents and STIX serif maths glyphs in
  dark. **Manuscript** is printed maths paper — cream or charcoal, STIX serif
  headings, hairline rules and dark-red accents. Each design has six curated
  canvas backdrop presets (no custom hex or sliders); grid tints adapt to the
  chosen shade, and choices are remembered per design. Open **Axiom →
  Settings…** (`⌘,`) or the **Design** menu; the centred sheet applies live to
  every open window. **Reset to Reading Room** returns to the default look.

## Keyboard shortcuts

| Action | Shortcut |
| --- | --- |
| Pen / Fineliner / Highlighter / Shape / Eraser | `P` / `F` / `H` / `S` / `E` |
| Smaller / larger stroke | `[` / `]` |
| Zoom in / zoom out | `+` / `-` (also `⌘+` / `⌘-`) |
| Undo / Redo | `⌘Z` / `⇧⌘Z` |
| Open PDF / Export annotated PDF | `⌘O` / `⌘S` |
| New window / Open PDF in new window | `⌘N` / `⇧⌘O` |
| Toggle page thumbnails | `⌘\` |
| Actual size / fit width / fit page | `⌘1` / `⌘0` / `⇧⌘0` |
| Find in PDF / next / previous | `⌘F` / `⌘G` / `⇧⌘G` |
| Search, fullscreen view, clear ink | **Edit**, **View** and **Pages** menus |
| Design settings (Axiom → Settings…) | `⌘,` |
| Toggle light / dark appearance | `⇧⌘D` |
| Back to library | `⇧⌘L` |
| Exit Rotate & Focus or Fullscreen view | `Esc` (closes an open size dropdown first) |

## Getting Started

### Download (macOS)

Grab the packaged app from [Releases](https://github.com/thatplaneguy/axiom/releases).
The macOS build targets Intel (x86_64) and is ad-hoc signed, so on first launch
right-click `Axiom.app` and choose **Open**.

### Prerequisites

- macOS (packaging is macOS-only)
- Node.js and npm (use the project's bundled Node at `.tools/node/bin/node` if present)

### Installation

```bash
npm install
```

`postinstall` runs `scripts/vendor.js`, which copies the local PDF.js and
pdf-lib assets into `app/vendor` (no network access needed at runtime).

### Run the app

```bash
npm start
```

### Package the app

```bash
npm run package
```

This builds a self-contained `dist/Axiom.app` from the locally installed
Electron runtime (macOS), with no network access required.

### Smoke test

```bash
npm run smoke
```

The smoke suite launches Electron with `SMOKE_TEST=1` in an isolated
`.smoke/data` workspace and checks editing, shape snapping, notebooks, export,
autosave persistence, presentation/fullscreen views and performance without
touching your real `data/` library. Clean `.smoke/` afterwards if you want to
reclaim the space. The built bundle can be run through the same suite with
`SMOKE_RUNNER="$PWD/scripts/smoke-runner.js" ./dist/Axiom.app/Contents/MacOS/Axiom`.

## Project layout

- `main.js` — Electron main process: window, menu, `app://bundle` protocol,
  library persistence, PDF save/open dialogs and autosave IPC.
- `preload.js` — sandboxed preload exposing the narrow `window.api` bridge.
- `app/index.html`, `app/styles.css`, `app/renderer.js` — UI, rendering, input
  handling, live ink, shapes, notebooks, library, views and export wiring.
- `app/geometry.js` — pure geometry helpers: smoothing, shape recognition,
  hold-to-snap, scribble-to-erase detection and paper generation.
- `app/vendor/` — vendored PDF.js, pdf-lib, workers, fonts and cmaps.
- `data/` — runtime workspace (library index, `library/` copies and editable
  `.ink.json` sidecars, thumbnails and Chromium profile). Everything Axiom
  writes stays inside this folder instead of `~/Library`.
- `scripts/` — vendoring, packaging, icon generation and the smoke test suite.

## Data & safety

- Opening a PDF copies it into `data/library/`; the original file you picked is
  never modified.
- Annotations autosave incrementally to the sidecar for changed pages only.
  When the same library document is open in several windows, edits to
  different pages are kept; edits to the same page are last-save-wins.
- Page-structure changes (insert, delete, rotate, reorder, extract, notebook
  add page) advance the document's revision. Other windows opened on the older
  layout pause autosave and offer to reload rather than overwrite the change.
- `Export PDF` writes a new flattened PDF; annotations remain editable in the
  library copy.
- Deleting a library item only removes Axiom's workspace copy.

## License

This project is open-source.
