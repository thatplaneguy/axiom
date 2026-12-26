#!/usr/bin/env node
'use strict';

/**
 * Builds a self-contained, double-clickable dist/Axiom.app from the locally
 * installed Electron runtime. macOS only; no network access required.
 *
 * Usage: npm run package        (add --force-icon to regenerate the icon)
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { buildIcon } = require('./make-icon');

const ROOT = path.resolve(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));
const APP_NAME = pkg.productName || 'Axiom';
const VERSION = pkg.version || '1.0.0';
const BUNDLE_ID = 'com.axiom.desktop';
const DIST_DIR = path.join(ROOT, 'dist');
const OUT_APP = path.join(DIST_DIR, `${APP_NAME}.app`);
const PLIST_BUDDY = '/usr/libexec/PlistBuddy';

function run(cmd, args, { quiet = false } = {}) {
  const res = spawnSync(cmd, args, { encoding: 'utf8' });
  if (res.error) throw new Error(`${cmd} failed: ${res.error.message}`);
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim();
    throw new Error(`${cmd} ${args.join(' ')} failed (exit ${res.status})${detail ? `: ${detail}` : ''}`);
  }
  if (!quiet && res.stdout) process.stdout.write(res.stdout);
  return res.stdout || '';
}

function plistSet(plistPath, key, value, type = 'string') {
  // Delete first so the value is replaced whether or not the key exists.
  spawnSync(PLIST_BUDDY, ['-c', `Delete :${key}`, plistPath], { encoding: 'utf8' });
  run(PLIST_BUDDY, ['-c', `Add :${key} ${type} ${value}`, plistPath], { quiet: true });
}

function plistDelete(plistPath, key) {
  spawnSync(PLIST_BUDDY, ['-c', `Delete :${key}`, plistPath], { encoding: 'utf8' });
}

function packageApp({ forceIcon = false } = {}) {
  if (process.platform !== 'darwin') {
    throw new Error('Packaging is currently implemented for macOS only.');
  }

  const srcApp = path.join(ROOT, 'node_modules', 'electron', 'dist', 'Electron.app');
  if (!fs.existsSync(srcApp)) {
    throw new Error('Electron runtime not found. Run "npm install" first.');
  }

  const icns = buildIcon({ force: forceIcon });
  if (!icns || !fs.existsSync(icns)) throw new Error('Could not build the app icon.');

  console.log(`[package] assembling dist/${APP_NAME}.app ...`);
  fs.rmSync(OUT_APP, { recursive: true, force: true });
  fs.mkdirSync(DIST_DIR, { recursive: true });
  // ditto preserves framework symlinks, permissions and bundle metadata.
  run('ditto', [srcApp, OUT_APP], { quiet: true });

  const contents = path.join(OUT_APP, 'Contents');
  const resources = path.join(contents, 'Resources');
  const frameworks = path.join(contents, 'Frameworks');

  // 1. App icon + drop Electron's default payload.
  fs.copyFileSync(icns, path.join(resources, 'icon.icns'));
  fs.rmSync(path.join(resources, 'electron.icns'), { force: true });
  fs.rmSync(path.join(resources, 'default_app.asar'), { force: true });

  // 2. Rename the main executable.
  fs.renameSync(path.join(contents, 'MacOS', 'Electron'), path.join(contents, 'MacOS', APP_NAME));

  // 3. Rename the helper bundles; Chromium locates them by name relative to
  //    the outer app ("<App Name> Helper.app", "... Helper (GPU).app", ...).
  const helpers = [
    ['Electron Helper.app', `${APP_NAME} Helper`, `${BUNDLE_ID}.helper`],
    ['Electron Helper (GPU).app', `${APP_NAME} Helper (GPU)`, `${BUNDLE_ID}.helper.gpu`],
    ['Electron Helper (Plugin).app', `${APP_NAME} Helper (Plugin)`, `${BUNDLE_ID}.helper.plugin`],
    ['Electron Helper (Renderer).app', `${APP_NAME} Helper (Renderer)`, `${BUNDLE_ID}.helper.renderer`],
  ];
  for (const [oldName, newName, bundleId] of helpers) {
    const oldDir = path.join(frameworks, oldName);
    const newDir = path.join(frameworks, `${newName}.app`);
    fs.renameSync(oldDir, newDir);
    fs.renameSync(
      path.join(newDir, 'Contents', 'MacOS', oldName.replace(/\.app$/, '')),
      path.join(newDir, 'Contents', 'MacOS', newName)
    );
    const helperPlist = path.join(newDir, 'Contents', 'Info.plist');
    plistSet(helperPlist, 'CFBundleName', newName);
    plistSet(helperPlist, 'CFBundleDisplayName', newName);
    plistSet(helperPlist, 'CFBundleExecutable', newName);
    plistSet(helperPlist, 'CFBundleIdentifier', bundleId);
  }

  // 4. Main bundle metadata.
  const plist = path.join(contents, 'Info.plist');
  plistSet(plist, 'CFBundleName', APP_NAME);
  plistSet(plist, 'CFBundleDisplayName', APP_NAME);
  plistSet(plist, 'CFBundleExecutable', APP_NAME);
  plistSet(plist, 'CFBundleIdentifier', BUNDLE_ID);
  plistSet(plist, 'CFBundleShortVersionString', VERSION);
  plistSet(plist, 'CFBundleVersion', VERSION);
  plistSet(plist, 'CFBundleIconFile', 'icon.icns');
  plistSet(plist, 'LSApplicationCategoryType', 'public.app-category.productivity');
  plistDelete(plist, 'ElectronAsarIntegrity');

  // 5. Application payload (only what the runtime needs; vendor/ is bundled).
  const appDir = path.join(resources, 'app');
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(
    path.join(appDir, 'package.json'),
    JSON.stringify(
      {
        name: pkg.name,
        productName: APP_NAME,
        version: VERSION,
        description: pkg.description,
        main: pkg.main || 'main.js',
        private: true,
      },
      null,
      2
    ) + '\n'
  );
  fs.copyFileSync(path.join(ROOT, 'main.js'), path.join(appDir, 'main.js'));
  fs.copyFileSync(path.join(ROOT, 'preload.js'), path.join(appDir, 'preload.js'));
  fs.cpSync(path.join(ROOT, 'app'), path.join(appDir, 'app'), {
    recursive: true,
    filter: (src) => path.basename(src) !== '.DS_Store',
  });

  // 6. Ad-hoc code sign so macOS accepts the modified bundle (Electron ships
  //    unsigned in node_modules; Apple Silicon requires at least ad-hoc).
  console.log('[package] ad-hoc signing ...');
  run('codesign', ['--force', '--deep', '--sign', '-', OUT_APP], { quiet: true });
  run('codesign', ['--verify', '--deep', OUT_APP], { quiet: true });

  console.log(`[package] done: ${path.relative(ROOT, OUT_APP)}`);
  return OUT_APP;
}

if (require.main === module) {
  try {
    packageApp({ forceIcon: process.argv.includes('--force-icon') });
  } catch (err) {
    console.error('[package] ' + err.message);
    process.exit(1);
  }
}

module.exports = { packageApp, OUT_APP, APP_NAME };
