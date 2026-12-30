'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  platform: process.platform,
  openPdf: () => ipcRenderer.invoke('pdf:open'),
  savePdf: (payload) => ipcRenderer.invoke('pdf:save', payload),
  // autosave === true lets the main process flush autosave (notebooks + imported PDFs) before closing.
  setDirty: (dirty, autosave) => ipcRenderer.send('app:set-dirty', !!dirty, !!autosave),
  closeReady: (ok) => ipcRenderer.send('app:close-ready', !!ok),
  setFullscreen: (flag) => ipcRenderer.invoke('window:set-fullscreen', !!flag),
  isFullscreen: () => ipcRenderer.invoke('window:is-fullscreen'),
  // Multi-window: open a library item in a fresh window, and let a new window
  // pull the document it was launched with once its renderer has booted.
  openInNewWindow: (payload) => ipcRenderer.invoke('window:open-new', payload),
  getLaunchRequest: () => ipcRenderer.invoke('window:get-launch'),
  windowReady: () => ipcRenderer.send('window:ready'),
  onLibraryChanged: (callback) => {
    ipcRenderer.on('library:changed', (_event, reason) => callback(reason));
  },
  onRequestClose: (callback) => {
    ipcRenderer.on('app:request-close', () => callback());
  },
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || '';
    } catch (_) {
      return '';
    }
  },
  onMenuCommand: (callback) => {
    ipcRenderer.on('menu-command', (_event, command) => callback(command));
  },
  // Design settings: report this window's active design/mode/theme to the
  // native menu, and apply choices picked from that menu.
  setDesignPrefs: (prefs) => ipcRenderer.send('design:sync', prefs),
  onDesignPrefs: (callback) => {
    ipcRenderer.on('design:set', (_event, prefs) => callback(prefs));
  },
  // Library (home screen): PDFs and notebooks stored under <project>/data.
  libraryList: () => ipcRenderer.invoke('library:list'),
  libraryAdd: (payload) => ipcRenderer.invoke('library:add', payload),
  libraryOpen: (id) => ipcRenderer.invoke('library:open', id),
  libraryFindBySource: (sourcePath) => ipcRenderer.invoke('library:find-by-source', sourcePath),
  libraryUpdate: (payload) => ipcRenderer.invoke('library:update', payload),
  libraryDelete: (id) => ipcRenderer.invoke('library:delete', id),
  libraryFolderCreate: (payload) => ipcRenderer.invoke('library:folder-create', payload),
  libraryFolderUpdate: (payload) => ipcRenderer.invoke('library:folder-update', payload),
  libraryFolderDelete: (id) => ipcRenderer.invoke('library:folder-delete', id),
  libraryItemMove: (payload) => ipcRenderer.invoke('library:item-move', payload),
  // Reads a dropped macOS folder tree (nested folders + PDFs) for import.
  scanFolder: (folderPath) => ipcRenderer.invoke('library:scan-folder', folderPath),
});
