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
  <defs>
    <linearGradient id="bg" x1="0.15" y1="0" x2="0.85" y2="1">
      <stop offset="0" stop-color="#bfa8ff"/>
      <stop offset="0.55" stop-color="#8b5cf6"/>
      <stop offset="1" stop-color="#5a2fc4"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.26" cy="0.14" r="0.8">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.32"/>
      <stop offset="0.5" stop-color="#ffffff" stop-opacity="0.07"/>
      <stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="paper" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#ffffff"/>
      <stop offset="1" stop-color="#ece6ff"/>
    </linearGradient>
    <linearGradient id="ink" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="#ffd23f"/>
      <stop offset="1" stop-color="#ffb020"/>
    </linearGradient>
    <filter id="card" x="-20%" y="-20%" width="140%" height="150%">
      <feDropShadow dx="0" dy="30" stdDeviation="26" flood-color="#1c0f42" flood-opacity="0.38"/>
    </filter>
    <filter id="paperShadow" x="-30%" y="-30%" width="160%" height="170%">
      <feDropShadow dx="0" dy="16" stdDeviation="16" flood-color="#2a1760" flood-opacity="0.35"/>
    </filter>
    <clipPath id="cardClip">
      <rect x="112" y="104" width="800" height="800" rx="182"/>
    </clipPath>
  </defs>

  <!-- macOS-style rounded tile with soft shadow and top-left glow -->
  <g filter="url(#card)">
    <rect x="112" y="104" width="800" height="800" rx="182" fill="url(#bg)"/>
  </g>
  <g clip-path="url(#cardClip)">
    <rect x="112" y="104" width="800" height="800" fill="url(#glow)"/>
  </g>
  <rect x="117" y="109" width="790" height="790" rx="177" fill="none" stroke="#ffffff" stroke-opacity="0.20" stroke-width="5"/>

  <!-- Subtle dot grid (Axiom "Dotted" paper) behind the mark -->
  <g fill="#ffffff" fill-opacity="0.16">
    <circle cx="212" cy="704" r="9"/><circle cx="276" cy="704" r="9"/><circle cx="212" cy="768" r="9"/><circle cx="276" cy="768" r="9"/>
    <circle cx="812" cy="232" r="9"/><circle cx="748" cy="232" r="9"/><circle cx="812" cy="296" r="9"/><circle cx="748" cy="296" r="9"/>
  </g>

  <!-- Axiom "A" letterform with a warm crossbar -->
  <g filter="url(#paperShadow)">
    <path d="M338 770 L512 262 L686 770" fill="none" stroke="#ffffff" stroke-width="92" stroke-linecap="round" stroke-linejoin="round"/>
  </g>
  <path d="M408 584 H616" fill="none" stroke="url(#ink)" stroke-width="76" stroke-linecap="round"/>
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
