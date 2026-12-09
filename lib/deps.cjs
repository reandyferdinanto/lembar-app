const path = require('node:path');
const { createRequire } = require('node:module');

/**
 * Resolver dependensi runtime.
 *
 * `positioned.cjs` dan `original-layout.cjs` menerima fungsi ini sebagai
 * parameter supaya modul berat (sharp, pdf-parse, tesseract.js, …) hanya dimuat
 * saat benar-benar dipakai — bukan setiap server start. Semua paket berasal
 * dari `package.json` aplikasi ini sendiri, bukan dari folder sibling.
 */
const local = createRequire(path.join(__dirname, '..', 'package.json'));

function deps(name) {
  return local(name);
}

deps.resolve = (name) => local.resolve(name);

module.exports = { deps };
