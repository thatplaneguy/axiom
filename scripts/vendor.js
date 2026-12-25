#!/usr/bin/env node
/**
 * Copies the browser builds of PDF.js and pdf-lib into app/vendor so the
 * renderer can load them with plain <script> tags (no bundler needed).
 */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const modules = path.join(root, 'node_modules');
const outDir = path.join(root, 'app', 'vendor');

function copyFile(src, dest) {
  if (!fs.existsSync(src)) {
    throw new Error(`Missing file: ${src}. Run npm install first.`);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function copyDir(src, dest) {
  if (!fs.existsSync(src)) {
    throw new Error(`Missing directory: ${src}. Run npm install first.`);
  }
  fs.mkdirSync(dest, { recursive: true });
  fs.cpSync(src, dest, { recursive: true });
}

fs.mkdirSync(outDir, { recursive: true });

const pdfjs = path.join(modules, 'pdfjs-dist');
copyFile(path.join(pdfjs, 'build', 'pdf.min.js'), path.join(outDir, 'pdf.min.js'));
copyFile(path.join(pdfjs, 'build', 'pdf.worker.min.js'), path.join(outDir, 'pdf.worker.min.js'));
copyDir(path.join(pdfjs, 'standard_fonts'), path.join(outDir, 'standard_fonts'));
copyDir(path.join(pdfjs, 'cmaps'), path.join(outDir, 'cmaps'));

// @cantoo/pdf-lib is a maintained fork of pdf-lib that can also decrypt
// password-protected PDFs (e.g. exam papers with an empty user password).
const pdfLib = path.join(modules, '@cantoo', 'pdf-lib');
copyFile(path.join(pdfLib, 'dist', 'pdf-lib.min.js'), path.join(outDir, 'pdf-lib.min.js'));

fs.mkdirSync(path.join(outDir, 'licenses'), { recursive: true });
copyFile(path.join(pdfjs, 'LICENSE'), path.join(outDir, 'licenses', 'pdfjs-LICENSE.txt'));
copyFile(path.join(pdfLib, 'LICENSE.md'), path.join(outDir, 'licenses', 'pdf-lib-LICENSE.md'));

console.log('Vendored PDF.js and pdf-lib into app/vendor');
