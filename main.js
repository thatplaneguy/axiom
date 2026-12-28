'use strict';

const { app, BrowserWindow, ipcMain, dialog, protocol, Menu } = require('electron');
const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const APP_DIR = path.join(__dirname, 'app');
const APP_SCHEME = 'app';
const APP_HOST = 'bundle';
const IS_SMOKE = process.env.SMOKE_TEST === '1';

// Keep everything the app writes (library, notebooks, thumbnails, Chromium's
// profile/caches) inside the project workspace rather than ~/Library.
function resolveProjectRoot() {
  if (process.env.AXIOM_ROOT) return path.resolve(process.env.AXIOM_ROOT);
  if (process.env.PDF_ANNOTATOR_ROOT) return path.resolve(process.env.PDF_ANNOTATOR_ROOT);
  if (app.isPackaged) {
    // <root>/dist/Axiom.app/Contents/Resources/app -> <root>
    return path.resolve(__dirname, '../../../../..');
  }
  return __dirname;
}
const PROJECT_ROOT = resolveProjectRoot();
const DATA_DIR = IS_SMOKE ? path.join(PROJECT_ROOT, '.smoke', 'data') : path.join(PROJECT_ROOT, 'data');
const LIB_DIR = path.join(DATA_DIR, 'library');
const LIB_INDEX = path.join(DATA_DIR, 'library.json');

if (IS_SMOKE) fs.rmSync(DATA_DIR, { recursive: true, force: true });
fs.mkdirSync(LIB_DIR, { recursive: true });
try {
  app.setPath('userData', path.join(DATA_DIR, 'runtime'));
} catch (_) {}

app.setName('Axiom');

// A privileged custom scheme lets the renderer load local ES assets, web
// workers and PDF.js resources with a normal, secure origin (no file:// issues).
protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf',
};

function registerAppProtocol() {
  protocol.handle(APP_SCHEME, async (request) => {
    try {
      const url = new URL(request.url);
      if (url.host !== APP_HOST) {
        return new Response('Forbidden', { status: 403 });
      }
      let rel = decodeURIComponent(url.pathname);
      if (!rel || rel === '/') rel = '/index.html';
      rel = rel.replace(/^\/+/, '');
      const filePath = path.resolve(APP_DIR, rel);
      if (filePath !== APP_DIR && !filePath.startsWith(APP_DIR + path.sep)) {
        return new Response('Forbidden', { status: 403 });
      }
      const data = await fsp.readFile(filePath);
      const ext = path.extname(filePath).toLowerCase();
      return new Response(data, {
        status: 200,
        headers: {
          'content-type': MIME_TYPES[ext] || 'application/octet-stream',
          'cache-control': 'no-store',
        },
      });
    } catch (err) {
      return new Response('Not found', { status: 404 });
    }
  });
}

// ---------------------------------------------------------------------------
// Library storage (data/library.json + data/library/<id>.pdf + <id>.jpg)
// ---------------------------------------------------------------------------

let libraryCache = null;
// In-memory sidecars for open/updated items, plus a per-item FIFO write chain.
// Autosaves arrive as small page patches; keeping the assembled sidecar in
// memory avoids re-reading/re-stringifying the whole file on every save.
const annotationCache = new Map();
const writeQueues = new Map();

function enqueueItemWrite(id, task) {
  const prev = writeQueues.get(id) || Promise.resolve();
  const next = prev.catch(() => {}).then(task);
  writeQueues.set(id, next);
  const clear = () => {
    if (writeQueues.get(id) === next) writeQueues.delete(id);
  };
  next.then(clear, clear);
  return next;
}

async function writeFileAtomic(target, data) {
  const tmp = `${target}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, data);
  await fsp.rename(tmp, target);
}

function readLibrary() {
  if (libraryCache) return libraryCache;
  try {
    const parsed = JSON.parse(fs.readFileSync(LIB_INDEX, 'utf8'));
    if (parsed && Array.isArray(parsed.items)) libraryCache = parsed;
  } catch (_) {}
  if (!libraryCache) libraryCache = { version: 1, items: [] };
  // Normalise older libraries in place: folders + per-item folder/creation data.
  if (!Array.isArray(libraryCache.folders)) libraryCache.folders = [];
  // Folders form a tree through parentId (older libraries only had a flat
  // root level). Drop dangling parent links and break any accidental cycles so
  // the renderer can always walk to the root.
  const folderIds = new Set(libraryCache.folders.map((f) => f && f.id).filter(Boolean));
  for (const folder of libraryCache.folders) {
    if (!folder || typeof folder !== 'object') continue;
    if (!folder.id) folder.id = newFolderId();
    folder.parentId = folder.parentId && folder.parentId !== folder.id && folderIds.has(folder.parentId) ? folder.parentId : null;
  }
  for (const folder of libraryCache.folders) {
    if (!folder.parentId) continue;
    const seen = new Set([folder.id]);
    let cur = folder.parentId;
    let cycle = false;
    while (cur) {
      if (seen.has(cur)) {
        cycle = true;
        break;
      }
      seen.add(cur);
      const parent = libraryCache.folders.find((f) => f.id === cur);
      cur = parent ? parent.parentId : null;
    }
    if (cycle) folder.parentId = null;
  }
  folderIds.clear();
  for (const folder of libraryCache.folders) folderIds.add(folder.id);
  for (const item of libraryCache.items) {
    if (!item.folderId || !folderIds.has(item.folderId)) item.folderId = null;
    if (!item.createdAt) item.createdAt = item.lastOpenedAt || Date.now();
    if (!item.lastOpenedAt) item.lastOpenedAt = item.createdAt;
  }
  return libraryCache;
}

// All folder ids in the subtree rooted at `id` (including `id` itself).
function folderSubtreeIds(lib, id) {
  const out = new Set([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const f of lib.folders) {
      if (f && f.parentId && out.has(f.parentId) && !out.has(f.id)) {
        out.add(f.id);
        grew = true;
      }
    }
  }
  return out;
}

const FOLDER_COLORS = ['#003e74', '#8a5a2b', '#4f6b4a', '#7a3b3b', '#5b4a7a', '#3f6b73', '#8a7a2b', '#5c5c5c'];

function normalizeFolderColor(color) {
  if (typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color.trim())) return color.trim().toLowerCase();
  return FOLDER_COLORS[0];
}

function newFolderId() {
  return 'fld_' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
}

function writeLibrary() {
  const lib = readLibrary();
  const tmp = `${LIB_INDEX}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(lib, null, 2));
  fs.renameSync(tmp, LIB_INDEX);
}

function validId(id) {
  return typeof id === 'string' && /^[a-z0-9_-]{4,64}$/i.test(id);
}

function pdfPathFor(id) {
  return path.join(LIB_DIR, `${id}.pdf`);
}

function thumbPathFor(id) {
  return path.join(LIB_DIR, `${id}.jpg`);
}

// Editable annotations live next to the unmodified base PDF so reopening a
// library item restores real, editable/erasable strokes instead of flattened
// ink baked into the pages. Only Export flattens annotations into a PDF.
function inkPathFor(id) {
  return path.join(LIB_DIR, `${id}.ink.json`);
}

function readAnnotations(id) {
  if (annotationCache.has(id)) return annotationCache.get(id);
  let annotations = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(inkPathFor(id), 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.strokes && typeof parsed.strokes === 'object') {
      annotations = { version: 1, strokes: parsed.strokes };
    }
  } catch (_) {}
  annotationCache.set(id, annotations);
  return annotations;
}

async function persistAnnotations(id, annotations) {
  const target = inkPathFor(id);
  if (!annotations || !annotations.strokes || !Object.keys(annotations.strokes).length) {
    try {
      await fsp.rm(target, { force: true });
    } catch (_) {}
    return;
  }
  await writeFileAtomic(target, JSON.stringify({ version: 1, strokes: annotations.strokes }));
}

// Applies a page-level patch from the renderer to the cached sidecar snapshot
// and returns the new full snapshot (or null when no page has ink left).
function applyInkPatch(id, patch) {
  const base = readAnnotations(id);
  const strokes = base && base.strokes ? { ...base.strokes } : {};
  if (patch && patch.set && typeof patch.set === 'object') {
    for (const [num, list] of Object.entries(patch.set)) {
      if (Array.isArray(list) && list.length) strokes[String(num)] = list;
      else delete strokes[String(num)];
    }
  }
  if (patch && Array.isArray(patch.remove)) {
    for (const num of patch.remove) delete strokes[String(num)];
  }
  return Object.keys(strokes).length ? { version: 1, strokes } : null;
}

function withThumb(item) {
  if (!item) return item;
  let thumb = null;
  try {
    if (fs.existsSync(thumbPathFor(item.id))) {
      thumb = 'data:image/jpeg;base64,' + fs.readFileSync(thumbPathFor(item.id)).toString('base64');
    }
  } catch (_) {}
  return { ...item, thumb };
}

function decodeDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') return null;
  const m = /^data:image\/(?:jpeg|jpg|png);base64,([a-z0-9+/=\s]+)$/i.exec(dataUrl);
  if (!m) return null;
  try {
    const buf = Buffer.from(m[1], 'base64');
    return buf.length ? buf : null;
  } catch (_) {
    return null;
  }
}

function toBuffer(data) {
  if (!data) return null;
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

function writePdfAtomic(id, buffer) {
  const target = pdfPathFor(id);
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, buffer);
  fs.renameSync(tmp, target);
}

function newId() {
  return 'lib_' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
}

function registerLibraryIpc() {
  ipcMain.handle('library:list', async () => {
    const lib = readLibrary();
    const items = lib.items
      .slice()
      .sort((a, b) => (b.lastOpenedAt || 0) - (a.lastOpenedAt || 0))
      .map(withThumb);
    const folders = lib.folders
      .slice()
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
      .map((f) => ({ ...f }));
    return { items, folders };
  });

  // Library folders form a tree: documents point at a folder through their
  // folderId and folders point at their parent through parentId (null = top
  // level). The renderer prevents cycles; these checks back that up.
  ipcMain.handle('library:folder-create', async (_event, payload) => {
    try {
      const p = payload || {};
      const lib = readLibrary();
      let parentId = null;
      if (p.parentId != null && p.parentId !== '') {
        parentId = String(p.parentId);
        if (!lib.folders.some((f) => f.id === parentId)) return { error: 'That folder no longer exists.' };
      }
      const name = String(p.name || 'New folder').trim().slice(0, 80) || 'New folder';
      const folder = {
        id: newFolderId(),
        name,
        color: normalizeFolderColor(p.color),
        parentId,
        createdAt: Date.now(),
      };
      lib.folders.push(folder);
      writeLibrary();
      return { folder: { ...folder } };
    } catch (err) {
      return { error: err.message || String(err) };
    }
  });

  ipcMain.handle('library:folder-update', async (_event, payload) => {
    try {
      const p = payload || {};
      if (!validId(p.id)) return { error: 'Unknown folder.' };
      const lib = readLibrary();
      const folder = lib.folders.find((f) => f.id === p.id);
      if (!folder) return { error: 'That folder no longer exists.' };
      if (typeof p.name === 'string') {
        const name = p.name.trim().slice(0, 80);
        if (name) folder.name = name;
      }
      if (typeof p.color === 'string') folder.color = normalizeFolderColor(p.color);
      if (p.parentId !== undefined) {
        const nextParent = p.parentId == null || p.parentId === '' ? null : String(p.parentId);
        if (nextParent) {
          if (nextParent === folder.id) return { error: 'A folder cannot be moved inside itself.' };
          if (!lib.folders.some((f) => f.id === nextParent)) return { error: 'That folder no longer exists.' };
          // Refuse to move a folder into one of its own descendants.
          if (folderSubtreeIds(lib, folder.id).has(nextParent)) {
            return { error: 'A folder cannot be moved inside one of its own subfolders.' };
          }
        }
        folder.parentId = nextParent;
      }
      writeLibrary();
      return { folder: { ...folder } };
    } catch (err) {
      return { error: err.message || String(err) };
    }
  });

  ipcMain.handle('library:folder-delete', async (_event, id) => {
    try {
      if (!validId(id)) return { error: 'Unknown folder.' };
      const lib = readLibrary();
      const removed = folderSubtreeIds(lib, id);
      lib.folders = lib.folders.filter((f) => !removed.has(f.id));
      for (const item of lib.items) {
        if (removed.has(item.folderId)) item.folderId = null;
      }
      writeLibrary();
      return { ok: true };
    } catch (err) {
      return { error: err.message || String(err) };
    }
  });

  ipcMain.handle('library:item-move', async (_event, payload) => {
    try {
      const p = payload || {};
      if (!validId(p.id)) return { error: 'Unknown item.' };
      const lib = readLibrary();
      const item = lib.items.find((it) => it.id === p.id);
      if (!item) return { error: 'That item is no longer in your library.' };
      const folderId = p.folderId == null ? null : String(p.folderId);
      if (folderId && !lib.folders.some((f) => f.id === folderId)) return { error: 'That folder no longer exists.' };
      item.folderId = folderId;
      writeLibrary();
      return { item: { ...item } };
    } catch (err) {
      return { error: err.message || String(err) };
    }
  });

  ipcMain.handle('library:add', async (_event, payload) => {
    try {
      const p = payload || {};
      const buf = toBuffer(p.data);
      if (!buf || !buf.length) return { error: 'No PDF data.' };
      const kind = p.kind === 'notebook' ? 'notebook' : 'pdf';
      const now = Date.now();
      const title = String(p.title || p.fileName || 'Untitled').slice(0, 140);
      const sourcePath = typeof p.sourcePath === 'string' && p.sourcePath ? p.sourcePath : null;
      const lib = readLibrary();
      // Re-opening the same file on disk refreshes the existing library entry
      // instead of piling up duplicates.
      let existing = null;
      if (sourcePath && kind === 'pdf') {
        existing = lib.items.find((it) => it.kind === 'pdf' && it.sourcePath === sourcePath) || null;
      }
      // An existing library copy may contain the user's autosaved annotations,
      // so re-importing the same file must never replace it with the original.
      if (existing && fs.existsSync(pdfPathFor(existing.id))) {
        existing.lastOpenedAt = now;
        writeLibrary();
        return { item: withThumb(existing), reused: true, keptExisting: true };
      }
      const id = existing ? existing.id : newId();
      writePdfAtomic(id, buf);
      try {
        fs.rmSync(inkPathFor(id), { force: true });
      } catch (_) {}
      annotationCache.delete(id);
      const thumbBuf = decodeDataUrl(p.thumb);
      if (thumbBuf) fs.writeFileSync(thumbPathFor(id), thumbBuf);
      else {
        try {
          fs.rmSync(thumbPathFor(id), { force: true });
        } catch (_) {}
      }
      const paper = kind === 'notebook' && ['lined', 'squared', 'graph', 'dotted', 'isometric'].includes(p.paper) ? p.paper : 'lined';
      // An explicit target folder (e.g. Finder folder import) wins; otherwise
      // a re-imported file keeps whichever folder it was already filed in.
      const requestedFolder =
        typeof p.folderId === 'string' && lib.folders.some((f) => f.id === p.folderId) ? p.folderId : null;
      const item = {
        id,
        kind,
        title,
        fileName: String(p.fileName || `${title}.pdf`).slice(0, 160),
        paper: kind === 'notebook' ? paper : null,
        paperOption:
          kind === 'notebook' && typeof p.paperOption === 'string' && p.paperOption
            ? p.paperOption.slice(0, 24)
            : null,
        pageCount: Number(p.pageCount) || 0,
        sourcePath,
        folderId: requestedFolder || (existing ? existing.folderId || null : null),
        createdAt: existing ? existing.createdAt || now : now,
        lastOpenedAt: now,
      };
      lib.items = lib.items.filter((it) => it.id !== id);
      lib.items.unshift(item);
      writeLibrary();
      return { item: withThumb(item), reused: !!existing };
    } catch (err) {
      return { error: err.message || String(err) };
    }
  });

  // Reads a dropped folder tree (nested folders + PDF documents) without
  // importing anything yet: the renderer mirrors the structure through the
  // normal folder-create / library-add calls so thumbnails, page counts and
  // de-duplication behave exactly like a manually added document.
  ipcMain.handle('library:scan-folder', async (_event, folderPath) => {
    try {
      if (typeof folderPath !== 'string' || !folderPath) return { error: 'No folder path.' };
      const st = await fsp.stat(folderPath);
      if (!st.isDirectory()) return { error: 'Not a folder.' };
      const natural = (a, b) =>
        String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
      const root = { name: path.basename(folderPath) || 'Imported folder', folders: [], files: [] };
      let count = 0;
      const MAX_FILES = 500;
      const walk = async (dir, node, depth) => {
        if (depth > 16) return;
        let entries;
        try {
          entries = await fsp.readdir(dir, { withFileTypes: true });
        } catch (_) {
          return;
        }
        entries.sort((a, b) => natural(a.name, b.name));
        for (const ent of entries) {
          if (!ent.name || ent.name.startsWith('.')) continue;
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) {
            const child = { name: ent.name, folders: [], files: [] };
            node.folders.push(child);
            await walk(full, child, depth + 1);
          } else if (ent.isFile() && /\.pdf$/i.test(ent.name)) {
            if (count >= MAX_FILES) continue;
            try {
              const buf = await fsp.readFile(full);
              node.files.push({ name: ent.name, path: full, data: new Uint8Array(buf) });
              count++;
            } catch (_) {}
          }
        }
      };
      await walk(folderPath, root, 0);
      return { root, count };
    } catch (err) {
      return { error: err.message || String(err) };
    }
  });

  ipcMain.handle('library:find-by-source', async (_event, sourcePath) => {
    try {
      if (typeof sourcePath !== 'string' || !sourcePath) return { id: null };
      const lib = readLibrary();
      const item = lib.items.find((it) => it.kind === 'pdf' && it.sourcePath === sourcePath) || null;
      return { id: item && fs.existsSync(pdfPathFor(item.id)) ? item.id : null };
    } catch (_) {
      return { id: null };
    }
  });

  ipcMain.handle('library:open', async (_event, id) => {
    try {
      if (!validId(id)) return { error: 'Unknown item.' };
      const lib = readLibrary();
      const item = lib.items.find((it) => it.id === id);
      if (!item) return { error: 'That item is no longer in your library.' };
      const buf = await fsp.readFile(pdfPathFor(id));
      item.lastOpenedAt = Date.now();
      writeLibrary();
      return { item: withThumb(item), data: new Uint8Array(buf), annotations: readAnnotations(id) };
    } catch (err) {
      return { error: err.message || String(err) };
    }
  });

  ipcMain.handle('library:update', async (_event, payload) => {
    try {
      const p = payload || {};
      if (!validId(p.id)) return { error: 'Unknown item.' };
      const lib = readLibrary();
      const item = lib.items.find((it) => it.id === p.id);
      if (!item) return { error: 'That item is no longer in your library.' };
      const id = p.id;
      const buf = toBuffer(p.data);
      const thumbBuf = decodeDataUrl(p.thumb);

      let annotationsChanged = false;
      let nextAnnotations = null;
      if (p.annotations && typeof p.annotations === 'object') {
        const strokes = p.annotations.strokes && typeof p.annotations.strokes === 'object' ? p.annotations.strokes : {};
        nextAnnotations = Object.keys(strokes).length ? { version: 1, strokes } : null;
        annotationsChanged = true;
      } else if (p.clearAnnotations) {
        nextAnnotations = null;
        annotationsChanged = true;
      } else if (p.inkPatch && typeof p.inkPatch === 'object') {
        nextAnnotations = applyInkPatch(id, p.inkPatch);
        annotationsChanged = true;
      }

      let metadataChanged = false;
      if (typeof p.pageCount === 'number' && p.pageCount > 0 && item.pageCount !== p.pageCount) {
        item.pageCount = p.pageCount;
        metadataChanged = true;
      }
      if (typeof p.title === 'string' && p.title.trim()) {
        const nextTitle = p.title.trim().slice(0, 140);
        if (item.title !== nextTitle) {
          item.title = nextTitle;
          metadataChanged = true;
        }
      }
      if (annotationsChanged) annotationCache.set(id, nextAnnotations);

      const writeTask = async () => {
        if (buf && buf.length) await writeFileAtomic(pdfPathFor(id), buf);
        if (thumbBuf) await writeFileAtomic(thumbPathFor(id), thumbBuf);
        if (annotationsChanged) await persistAnnotations(id, nextAnnotations);
      };
      await enqueueItemWrite(id, writeTask);
      if (metadataChanged) writeLibrary();
      // The thumbnail is not echoed back: the renderer already has it, and
      // skipping the base64 read keeps small autosaves small on the wire.
      return { item: { ...item } };
    } catch (err) {
      const id = payload && payload.id;
      if (validId(id)) {
        // Drop the cached snapshot if its write failed so the next operation
        // rebuilds from what is actually on disk.
        annotationCache.delete(id);
      }
      return { error: err.message || String(err) };
    }
  });

  ipcMain.handle('library:delete', async (_event, id) => {
    try {
      if (!validId(id)) return { error: 'Unknown item.' };
      annotationCache.delete(id);
      // Let any in-flight save for this item settle before removing its files.
      await enqueueItemWrite(id, async () => {});
      const lib = readLibrary();
      lib.items = lib.items.filter((it) => it.id !== id);
      writeLibrary();
      for (const f of [pdfPathFor(id), thumbPathFor(id), inkPathFor(id)]) {
        try {
          fs.rmSync(f, { force: true });
        } catch (_) {}
      }
      return { ok: true };
    } catch (err) {
      return { error: err.message || String(err) };
    }
  });
}

// ---------------------------------------------------------------------------
// Menu + window
// ---------------------------------------------------------------------------

let mainWindow = null;
let isDirty = false;
// True while the open document is backed by a library item (notebook or
// imported PDF) that autosaves into <project>/data/library.
let isAutosave = false;
let allowClose = false;
let closeRequestPending = false;
// Set while a Cmd+Q / app.quit() is in flight. A deferred close (autosave
// flush or the discard dialog) cancels the first quit attempt, so once the
// window actually closes we resume quitting if the user had asked to quit.
let quitRequested = false;
let lastDir = null;

app.on('before-quit', () => {
  quitRequested = true;
});

function sendCommand(command) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('menu-command', command);
  }
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' },
            ],
          },
        ]
      : []),
    {
      label: 'File',
      submenu: [
        { label: 'Open PDF…', accelerator: 'CmdOrCtrl+O', click: () => sendCommand('open') },
        { label: 'Export Annotated PDF…', accelerator: 'CmdOrCtrl+S', click: () => sendCommand('export') },
        { type: 'separator' },
        { label: 'Back to Library', accelerator: 'CmdOrCtrl+Shift+L', click: () => sendCommand('home') },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { label: 'Undo', accelerator: 'CmdOrCtrl+Z', click: () => sendCommand('undo') },
        { label: 'Redo', accelerator: 'Shift+CmdOrCtrl+Z', click: () => sendCommand('redo') },
        { type: 'separator' },
        { label: 'Find in PDF…', accelerator: 'CmdOrCtrl+F', click: () => sendCommand('find') },
        { label: 'Find Next', accelerator: 'CmdOrCtrl+G', click: () => sendCommand('find-next') },
        { label: 'Find Previous', accelerator: 'Shift+CmdOrCtrl+G', click: () => sendCommand('find-prev') },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Zoom In', accelerator: 'CmdOrCtrl+=', click: () => sendCommand('zoom-in') },
        { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: () => sendCommand('zoom-out') },
        { label: 'Fit Width', accelerator: 'CmdOrCtrl+0', click: () => sendCommand('fit-width') },
        { label: 'Fit Page', accelerator: 'Shift+CmdOrCtrl+0', click: () => sendCommand('fit-page') },
        { label: 'Toggle Page Thumbnails', accelerator: 'CmdOrCtrl+\\', click: () => sendCommand('toggle-sidebar') },
        { type: 'separator' },
        { label: 'Rotate & Focus (Presentation Mode)', click: () => sendCommand('presentation') },
        { label: 'Fullscreen View (Hide UI)', click: () => sendCommand('fullscreen-view') },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(app.isPackaged
          ? []
          : [{ type: 'separator' }, { role: 'reload' }, { role: 'toggleDevTools' }]),
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        ...(isMac ? [{ type: 'separator' }, { role: 'front' }] : []),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function safePdfName(name) {
  let cleaned = String(name || 'annotated.pdf')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .trim();
  if (!cleaned) cleaned = 'annotated.pdf';
  if (!/\.pdf$/i.test(cleaned)) cleaned += '.pdf';
  return cleaned;
}

function registerIpc() {
  ipcMain.handle('pdf:open', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
    const result = await dialog.showOpenDialog(win, {
      title: 'Open PDF',
      properties: ['openFile'],
      filters: [{ name: 'PDF Documents', extensions: ['pdf'] }],
    });
    if (result.canceled || !result.filePaths.length) return { canceled: true };
    const filePath = result.filePaths[0];
    try {
      const buf = await fsp.readFile(filePath);
      lastDir = path.dirname(filePath);
      return {
        canceled: false,
        path: filePath,
        name: path.basename(filePath),
        data: new Uint8Array(buf),
      };
    } catch (err) {
      return { canceled: false, error: err.message || String(err) };
    }
  });

  ipcMain.handle('pdf:save', async (event, payload) => {
    const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
    const { defaultName, data, directory } = payload || {};
    if (!data) return { canceled: false, error: 'No PDF data to save.' };
    let baseDir = lastDir || app.getPath('documents');
    if (directory && fs.existsSync(directory)) baseDir = directory;
    const defaultPath = path.join(baseDir, safePdfName(defaultName));
    const result = await dialog.showSaveDialog(win, {
      title: 'Export Annotated PDF',
      defaultPath,
      filters: [{ name: 'PDF Document', extensions: ['pdf'] }],
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    try {
      let bytes;
      if (data instanceof Uint8Array) bytes = data;
      else if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
      else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      else return { canceled: false, error: 'Invalid PDF data.' };
      await fsp.writeFile(result.filePath, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      lastDir = path.dirname(result.filePath);
      return { canceled: false, path: result.filePath };
    } catch (err) {
      return { canceled: false, error: err.message || String(err) };
    }
  });

  ipcMain.handle('window:set-fullscreen', (event, flag) => {
    const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
    if (!win || win.isDestroyed()) return { fullscreen: false };
    const want = !!flag;
    try {
      // The smoke-test window is hidden; driving the OS fullscreen transition
      // on it can resize it asynchronously mid-test, so only acknowledge the
      // request there. Real windows animate as usual.
      if (!IS_SMOKE && win.isFullScreen() !== want) win.setFullScreen(want);
    } catch (_) {}
    return { fullscreen: want };
  });

  ipcMain.handle('window:is-fullscreen', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
    return { fullscreen: !!(win && !win.isDestroyed() && win.isFullScreen()) };
  });

  ipcMain.on('app:set-dirty', (event, dirty, autosave) => {
    isDirty = !!dirty;
    if (typeof autosave === 'boolean') isAutosave = autosave;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) {
      if (process.platform === 'darwin' && typeof win.setDocumentEdited === 'function') {
        win.setDocumentEdited(isDirty);
      }
    }
  });

  // Autosaved documents (notebooks + imported PDFs): the renderer flushes
  // pending changes, then confirms.
  ipcMain.on('app:close-ready', (event, ok) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return;
    closeRequestPending = false;
    if (ok) {
      allowClose = true;
      win.close();
    }
  });
}

function createWindow({ show = true, smoke = false } = {}) {
  const isMac = process.platform === 'darwin';
  isDirty = false;
  isAutosave = false;
  allowClose = false;
  closeRequestPending = false;
  quitRequested = false;

  const win = new BrowserWindow({
    width: 1360,
    height: 920,
    minWidth: 980,
    minHeight: 640,
    show: false,
    title: 'Axiom',
    backgroundColor: '#191622',
    titleBarStyle: isMac ? 'hiddenInset' : 'default',
    trafficLightPosition: isMac ? { x: 18, y: 16 } : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });

  mainWindow = win;

  win.once('ready-to-show', () => {
    if (show && !smoke) win.show();
  });

  // Never navigate away or open external windows from the renderer.
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  win.on('close', (event) => {
    if (smoke || allowClose) return;
    if (isAutosave) {
      // Give the renderer a chance to flush the document's autosave first.
      event.preventDefault();
      if (!closeRequestPending) {
        closeRequestPending = true;
        win.webContents.send('app:request-close');
      }
      return;
    }
    if (!isDirty) return;
    event.preventDefault();
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning',
      buttons: ['Cancel', 'Discard and Quit'],
      defaultId: 0,
      cancelId: 0,
      message: 'You have annotations that have not been saved.',
      detail: 'If you close the app now, these annotations will be lost.',
    });
    if (choice === 1) {
      allowClose = true;
      win.close();
    } else {
      quitRequested = false;
    }
  });

  win.on('closed', () => {
    closeRequestPending = false;
    if (mainWindow === win) mainWindow = null;
    if (quitRequested && !IS_SMOKE) {
      quitRequested = false;
      setImmediate(() => app.quit());
    }
  });

  win.loadURL(`${APP_SCHEME}://${APP_HOST}/index.html`);
  return win;
}

if (IS_SMOKE) {
  app
    .whenReady()
    .then(async () => {
      registerAppProtocol();
      buildMenu();
      registerIpc();
      registerLibraryIpc();
      const win = createWindow({ show: false, smoke: true });
      await new Promise((resolve, reject) => {
        win.webContents.once('did-finish-load', resolve);
        win.webContents.once('did-fail-load', (_e, code, desc) => reject(new Error(`Load failed: ${code} ${desc}`)));
      });
      const runner = require(process.env.SMOKE_RUNNER || path.join(__dirname, 'scripts', 'smoke-runner.js'));
      const code = await runner.run(win);
      app.exit(code);
    })
    .catch((err) => {
      console.error('[smoke] fatal:', err);
      app.exit(1);
    });
} else {
  app.whenReady().then(() => {
    registerAppProtocol();
    buildMenu();
    registerIpc();
    registerLibraryIpc();
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
