// Copies root app files (src, public, package*.json) into xiaomi_s10_local/app/
// so the Home Assistant Add-on Docker build context is completely self-contained.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DEST = path.join(ROOT, 'xiaomi_s10_local', 'app');

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

fs.rmSync(DEST, { recursive: true, force: true });
fs.mkdirSync(DEST, { recursive: true });

copyDir(path.join(ROOT, 'src'), path.join(DEST, 'src'));
copyDir(path.join(ROOT, 'public'), path.join(DEST, 'public'));
copyDir(path.join(ROOT, 'lovelace'), path.join(DEST, 'lovelace'));
fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(DEST, 'package.json'));
fs.copyFileSync(path.join(ROOT, 'package-lock.json'), path.join(DEST, 'package-lock.json'));

console.log('Synced app files into xiaomi_s10_local/app/');
