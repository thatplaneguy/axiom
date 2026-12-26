#!/usr/bin/env node
'use strict';

/**
 * Renders build/icon-1024.png with Electron and converts it to build/icon.icns
 * using the macOS sips + iconutil tools. Skips (with a warning) on other OSes.
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const BUILD_DIR = path.join(ROOT, 'build');
const PNG_1024 = path.join(BUILD_DIR, 'icon-1024.png');
const ICONSET_DIR = path.join(BUILD_DIR, 'icon.iconset');
const ICNS_PATH = path.join(BUILD_DIR, 'icon.icns');

function resolveElectron() {
  try {
    const electron = require('electron');
    if (typeof electron === 'string' && fs.existsSync(electron)) return electron;
  } catch (_) {}
  const candidates = [
    path.join(ROOT, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'),
    path.join(ROOT, 'node_modules/electron/dist/electron'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} failed (${res.status}): ${res.stderr || res.stdout || res.error}`);
  }
  return res;
}

function renderPng() {
  const electronPath = resolveElectron();
  if (!electronPath) throw new Error('Electron binary not found. Run "npm install" first.');
  fs.mkdirSync(BUILD_DIR, { recursive: true });
  const res = spawnSync(electronPath, [path.join(__dirname, 'icon-main.js')], {
    cwd: ROOT,
    env: { ...process.env, ICON_OUT: PNG_1024, ELECTRON_DISABLE_SECURITY_WARNINGS: '1' },
    encoding: 'utf8',
  });
  if (res.status !== 0 || !fs.existsSync(PNG_1024)) {
    throw new Error(`Icon rendering failed (${res.status}): ${res.stderr || res.stdout || ''}`);
  }
}

function buildIcns() {
  if (process.platform !== 'darwin') {
    console.warn('[icon] Skipping .icns creation (requires macOS).');
    return false;
  }
  fs.rmSync(ICONSET_DIR, { recursive: true, force: true });
  fs.mkdirSync(ICONSET_DIR, { recursive: true });

  const variants = [
    ['icon_16x16.png', 16],
    ['icon_16x16@2x.png', 32],
    ['icon_32x32.png', 32],
    ['icon_32x32@2x.png', 64],
    ['icon_128x128.png', 128],
    ['icon_128x128@2x.png', 256],
    ['icon_256x256.png', 256],
    ['icon_256x256@2x.png', 512],
    ['icon_512x512.png', 512],
    ['icon_512x512@2x.png', 1024],
  ];
  for (const [name, size] of variants) {
    run('sips', ['-z', String(size), String(size), PNG_1024, '--out', path.join(ICONSET_DIR, name)]);
  }
  if (fs.existsSync(ICNS_PATH)) fs.rmSync(ICNS_PATH);
  run('iconutil', ['-c', 'icns', ICONSET_DIR, '-o', ICNS_PATH]);
  fs.rmSync(ICONSET_DIR, { recursive: true, force: true });
  return true;
}

function buildIcon({ force = false } = {}) {
  if (!force && fs.existsSync(ICNS_PATH)) return ICNS_PATH;
  renderPng();
  if (!buildIcns()) return null;
  console.log(`[icon] wrote ${path.relative(ROOT, ICNS_PATH)}`);
  return ICNS_PATH;
}

if (require.main === module) {
  try {
    buildIcon({ force: !process.argv.includes('--reuse') });
  } catch (err) {
    console.error('[icon] ' + err.message);
    process.exit(1);
  }
}

module.exports = { buildIcon, ICNS_PATH, PNG_1024 };
