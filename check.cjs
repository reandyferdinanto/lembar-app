const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

/**
 * Pemeriksaan sintaks cepat tanpa menjalankan aplikasi:
 * setiap berkas .cjs/.js di repo (kecuali node_modules, data, .next) diuji
 * dengan `node --check`. Berkas .jsx tidak bisa dibaca `node --check`, jadi
 * komponen React diverifikasi lewat `npm run build`.
 */

const ROOT = __dirname;
const SKIP = new Set(['node_modules', 'data', '.git', '.ui-craft', '.next']);
const files = [];

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/\.(cjs|js)$/.test(entry.name)) files.push(full);
  }
}

walk(ROOT);

let failed = 0;
for (const file of files) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    failed += 1;
    console.error(`GAGAL ${path.relative(ROOT, file)}`);
    console.error(String(err.stderr || err.message).trim());
  }
}

if (failed) {
  console.error(`${failed} berkas gagal diperiksa.`);
  process.exit(1);
}
console.log(`OK ${files.length} berkas lolos pemeriksaan sintaks.`);
