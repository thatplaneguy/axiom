'use strict';

/**
 * Electron entry used only to rasterise the app icon (see scripts/make-icon.js).
 * Renders the SVG at 1024x1024 in a transparent hidden window and writes a PNG.
 */

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const outPath = process.env.ICON_OUT || path.join(__dirname, '..', 'build', 'icon-1024.png');

const HTML = `<!doctype html>
<html><head><meta charset="utf-8"><style>
  html, body { margin: 0; width: 1024px; height: 1024px; background: transparent; overflow: hidden; }
  svg { display: block; width: 1024px; height: 1024px; }
</style></head><body>
<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <!-- Reading Room brand mark: flat navy tile with the white Axiom "A".
       Matches the title-bar mark in the app (solid accent, hairline edge,
       no gradients or glows). -->
  <rect x="112" y="104" width="800" height="800" rx="184" fill="#003e74"/>
  <rect x="117" y="109" width="790" height="790" rx="179" fill="none" stroke="#ffffff" stroke-opacity="0.12" stroke-width="5"/>
  <g transform="translate(512 504) scale(28) translate(-12 -11.7)" fill="none" stroke="#ffffff" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
    <path d="M12 3.4 4.2 20h3.7L12 10.6 16.1 20h3.7L12 3.4Z"/>
    <path d="M8.3 15.1h7.4"/>
  </g>
</svg>
</body></html>`;

app.whenReady().then(async () => {
  try {
    const win = new BrowserWindow({
      width: 1024,
      height: 1024,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      webPreferences: { offscreen: true, backgroundThrottling: false },
    });
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(HTML));
    await new Promise((resolve) => setTimeout(resolve, 400));
    const image = await win.webContents.capturePage({ x: 0, y: 0, width: 1024, height: 1024 });
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, image.toPNG());
    app.exit(0);
  } catch (err) {
    console.error('[icon] failed:', err);
    app.exit(1);
  }
});
