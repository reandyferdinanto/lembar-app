import path from 'node:path';
import { createRequire } from 'node:module';

const requireFromHere = createRequire(import.meta.url);

/**
 * Memuat modul server dari cakram lewat `require` Node, bukan bundler.
 *
 * Penting: kalau modul server di-`import` biasa, Next membundelnya terpisah per
 * route handler sehingga `src/server/core.cjs` hidup di beberapa salinan
 * (dua koneksi SQLite, dua antrean). `require` dinamis di bawah memakai cache
 * modul Node sehingga hanya ada satu salinan untuk seluruh proses.
 *
 * Pemanggilan `require` dibungkus `new Function` supaya Turbopack tidak mencoba
 * menyelesaikan path dinamis saat build; resolusi terjadi saat runtime.
 */
const dynamicRequire = new Function('req', 'target', 'return req(target)');

export function serverRequire(name) {
  return dynamicRequire(requireFromHere, path.join(process.cwd(), 'src', 'server', name));
}

let cached = null;

/**
 * Akses malas ke `core.cjs`.
 *
 * Next mengevaluasi modul route saat build untuk mengumpulkan data halaman. Bila
 * `core.cjs` dimuat saat itu, database dibuka (dan dikunci) oleh beberapa proses
 * build sekaligus. Proxy ini menunda pemuatan sampai ada permintaan sungguhan.
 */
export const core = new Proxy(
  {},
  {
    get(_target, prop) {
      cached ??= serverRequire('core.cjs');
      const value = cached[prop];
      return typeof value === 'function' ? value.bind(cached) : value;
    },
    has(_target, prop) {
      cached ??= serverRequire('core.cjs');
      return prop in cached;
    },
  },
);
