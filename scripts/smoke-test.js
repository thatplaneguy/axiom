'use strict';

/**
 * Spawns Electron in hidden smoke-test mode (SMOKE_TEST=1) and forwards the
 * runner's exit code. Usage: npm run smoke
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function resolveElectron() {
  try {
    const electron = require('electron');
    if (typeof electron === 'string' && fs.existsSync(electron)) return electron;
  } catch (_) {}
  const candidates = [
    path.join(ROOT, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'),
    path.join(ROOT, 'node_modules/electron/dist/electron'),
    path.join(ROOT, 'node_modules/electron/dist/electron.exe'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

const electronPath = resolveElectron();
if (!electronPath) {
  console.error('Electron binary not found. Run "npm install" first.');
  process.exit(1);
}

const timeoutMs = Number(process.env.SMOKE_TIMEOUT_MS || 120000);
const env = { ...process.env, SMOKE_TEST: '1', ELECTRON_DISABLE_SECURITY_WARNINGS: '1' };

const child = spawn(electronPath, ['.', ...process.argv.slice(2)], {
  cwd: ROOT,
  env,
  stdio: 'inherit',
});

let finished = false;
const timer = setTimeout(() => {
  if (finished) return;
  console.error(`[smoke] timed out after ${timeoutMs}ms`);
  try {
    child.kill('SIGKILL');
  } catch (_) {}
  process.exit(124);
}, timeoutMs);

child.on('error', (err) => {
  console.error('[smoke] failed to launch Electron:', err.message);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  finished = true;
  clearTimeout(timer);
  if (signal) {
    console.error(`[smoke] Electron exited via signal ${signal}`);
    process.exit(1);
  }
  process.exit(code == null ? 1 : code);
});
