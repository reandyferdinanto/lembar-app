const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const { DatabaseSync } = require('node:sqlite');
const engine = require('../../engine.cjs');
const { deps } = require('../../lib/deps.cjs');
const pdfExport = require('../../pdf.cjs').pdfExport;
const { embeddedFaces } = require('../../lib/pdf-fonts.cjs');
const { PDFDocument } = require('pdf-lib');

/**
 * Inti server Lembar: database, sesi, kuota, antrean, dan cache halaman.
 *
 * Berkas ini sengaja CommonJS dan dimuat lewat `server-require` supaya
 * `require` Node (bukan bundler Next) yang menyimpan satu salinan modul.
 * Dengan begitu antrean `drain()` tetap tunggal walau banyak route handler
 * mengimpornya.
 */

const derive = promisify(crypto.scrypt);

const dataDir = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'));
fs.mkdirSync(dataDir, { recursive: true });

const origin = process.env.APP_URL || 'http://localhost:' + (process.env.PORT || 4178);

/* ------------------------------- database ------------------------------- */

const db = new DatabaseSync(path.join(dataDir, 'lembar.sqlite'));

db.exec(`
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS users (
    id       INTEGER PRIMARY KEY,
    email    TEXT UNIQUE,
    hash     TEXT,
    salt     TEXT,
    customer TEXT,
    sub      TEXT
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token   TEXT PRIMARY KEY,
    user    INTEGER,
    expires INTEGER
  );

  CREATE TABLE IF NOT EXISTS docs (
    id       TEXT PRIMARY KEY,
    user     INTEGER,
    menu     TEXT,
    name     TEXT,
    mime     TEXT,
    original BLOB,
    status   TEXT,
    result   TEXT,
    pages    INTEGER,
    vision   INTEGER,
    created  INTEGER,
    rev      INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS usage (
    id     TEXT PRIMARY KEY,
    user   INTEGER,
    pages  INTEGER,
    period TEXT
  );
`);

// Tidak ada framework migrasi: setiap kolom baru ditambahkan dengan penjaga
// PRAGMA supaya blok ini aman dijalankan berulang.
function addColumn(table, column, definition, backfill) {
  const exists = db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
  if (exists) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  if (backfill) db.exec(backfill);
}

addColumn('docs', 'kind', 'TEXT', "UPDATE docs SET kind='extract' WHERE kind IS NULL");
// Halaman yang sudah selesai dibaca pada proses yang sedang berjalan. Dipakai
// layar tunggu untuk menampilkan kemajuan sungguhan, bukan animasi karangan.
addColumn('docs', 'progress', 'INTEGER');

const run = (sql, ...args) => db.prepare(sql).run(...args);
const get = (sql, ...args) => db.prepare(sql).get(...args);
const all = (sql, ...args) => db.prepare(sql).all(...args);

const period = () => new Date().toISOString().slice(0, 7);
const fail = (message, status = 400) => Object.assign(new Error(message), { status });

// Stripe hanya aktif bila ketiga kunci tersedia; tanpa itu pembayaran dimatikan.
const stripe = process.env.STRIPE_SECRET_KEY && process.env.STRIPE_WEBHOOK_SECRET && process.env.STRIPE_PRICE_ID
  ? require('stripe')(process.env.STRIPE_SECRET_KEY)
  : null;
const stripeReady = Boolean(stripe);

/* --------------------------------- auth --------------------------------- */

const tokenHash = (token) => crypto.createHash('sha256').update(token).digest('hex');
const SESSION_MS = 7 * 86400000;

function sessionUser(token) {
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  return get(
    'SELECT u.* FROM users u JOIN sessions s ON u.id = s.user WHERE s.token = ? AND s.expires > ?',
    tokenHash(token),
    Date.now(),
  ) || null;
}

async function authenticate(action, email, password) {
  const normalized = String(email || '').trim().toLowerCase();
  const secret = String(password || '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized) || normalized.length > 254 || secret.length < 8 || secret.length > 200) {
    throw fail('Masukkan email dan kata sandi 8–200 karakter.');
  }

  let user = get('SELECT * FROM users WHERE email = ?', normalized);
  if (action === 'register') {
    if (user) throw fail('Email sudah digunakan.', 409);
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = (await derive(secret, salt, 64)).toString('hex');
    run('INSERT OR IGNORE INTO users(email, hash, salt) VALUES(?,?,?)', normalized, hash, salt);
    user = get('SELECT * FROM users WHERE email = ?', normalized);
    if (user.hash !== hash) throw fail('Email sudah digunakan.', 409);
  } else if (action === 'login') {
    const key = await derive(secret, user?.salt || 'lembar', 64);
    if (!user || !crypto.timingSafeEqual(key, Buffer.from(user.hash, 'hex'))) {
      throw fail('Email atau kata sandi salah.', 401);
    }
  } else {
    throw fail('Tidak tersedia.', 404);
  }

  const token = crypto.randomBytes(32).toString('hex');
  run('INSERT INTO sessions VALUES(?,?,?)', tokenHash(token), user.id, Date.now() + SESSION_MS);
  return { token, user };
}

function endSession(token) {
  if (token) run('DELETE FROM sessions WHERE token = ?', tokenHash(token));
}

/* --------------------------------- kuota -------------------------------- */

function allowance(user) {
  const paid = user.sub === 'active' || user.sub === 'trialing';
  const used = get(
    'SELECT coalesce(sum(pages),0) n FROM usage WHERE user = ? AND (? = 0 OR period = ?)',
    user.id,
    Number(paid),
    period(),
  ).n;
  return { plan: paid ? 'Pro' : 'Uji coba', limit: paid ? Number(process.env.PRO_PAGES || 500) : 10, used };
}

function reservedPages(userId) {
  return get(
    "SELECT coalesce(sum(pages),0) n FROM docs WHERE user = ? AND status IN ('queued','processing')",
    userId,
  ).n;
}

/* --------------------------------- cache -------------------------------- */

const pageCacheRoot = path.join(dataDir, 'pages');
const pageCacheLimit = Number(process.env.PAGE_CACHE_MB || 1024) * 1024 * 1024;
let pruning = false;

async function prunePageCache() {
  if (pruning || pageCacheLimit <= 0) return;
  pruning = true;
  try {
    let entries;
    try {
      entries = await fs.promises.readdir(pageCacheRoot, { withFileTypes: true });
    } catch {
      return;
    }
    const dirs = [];
    let total = 0;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(pageCacheRoot, entry.name);
      let size = 0;
      let mtime = 0;
      try {
        for (const name of await fs.promises.readdir(dir)) {
          const stat = await fs.promises.stat(path.join(dir, name));
          size += stat.size;
          mtime = Math.max(mtime, stat.mtimeMs);
        }
      } catch {
        continue;
      }
      total += size;
      dirs.push({ dir, size, mtime });
    }
    if (total <= pageCacheLimit) return;
    dirs.sort((a, b) => a.mtime - b.mtime);
    for (const item of dirs) {
      if (total <= pageCacheLimit * 0.8) break;
      await fs.promises.rm(item.dir, { recursive: true, force: true }).catch(() => {});
      total -= item.size;
    }
  } finally {
    pruning = false;
  }
}

const pageDir = (id) => path.join(dataDir, 'pages', id);
const pageFile = (id, name) => path.join(pageDir(id), name);

/* -------------------------------- antrean ------------------------------- */

let working = false;

async function drain() {
  if (working) return;
  working = true;
  try {
    for (let doc; (doc = get("SELECT * FROM docs WHERE status = 'queued' ORDER BY created LIMIT 1"));) {
      run("UPDATE docs SET status = 'processing', progress = 0 WHERE id = ?", doc.id);
      const dir = pageDir(doc.id);
      try {
        const bytes = Buffer.from(doc.original);
        const pages = await engine.preparePages(bytes, doc.mime);
        // PDF Editor butuh koordinat tiap baris; AI Vision hanya menghasilkan
        // blok teks. Dokumen berjenis pdf selalu dibaca lokal, termasuk saat
        // "Scan ulang", supaya halaman lama yang tanpa posisi bisa diperbaiki.
        const useVision = doc.kind === 'pdf' ? false : Boolean(doc.vision);
        const result = await engine.readDocument(
          bytes,
          doc.mime,
          pages,
          doc.menu === 'auto' ? 'Data Entry' : doc.menu,
          useVision,
          dataDir,
          dir,
          // Kemajuan nyata untuk layar tunggu: satu angka per halaman selesai.
          (done) => run('UPDATE docs SET progress = ? WHERE id = ?', done, doc.id),
        );
        const menu = doc.menu === 'auto' ? engine.detectMenu(result) : doc.menu;
        const assessment = engine.assess(menu, result);
        const payload = { ...result, auto: !assessment.needsReview, assessment };
        db.exec('BEGIN');
        try {
          run(
            'UPDATE docs SET result = ?, status = ?, menu = ? WHERE id = ?',
            JSON.stringify(payload),
            assessment.needsReview ? 'review' : 'approved',
            menu,
            doc.id,
          );
          run('INSERT OR IGNORE INTO usage VALUES(?,?,?,?)', doc.id, doc.user, result.pages.length, period());
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      } catch (err) {
        const assessment = { needsReview: true, reasons: ['dokumen gagal dibaca'], summary: '', fields: [], notes: [] };
        console.error('[lembar] dokumen', doc.id, 'gagal dibaca:', err.stack || err.message);
        await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
        run(
          "UPDATE docs SET status = 'failed', result = ? WHERE id = ?",
          JSON.stringify({ error: err.message.slice(0, 1200), auto: false, assessment }),
          doc.id,
        );
      }
    }
  } finally {
    working = false;
    prunePageCache().catch(() => {});
  }
}

/** Antrekan pekerjaan tanpa menahan respons HTTP. */
function scheduleDrain() {
  setImmediate(() => {
    drain().catch((err) => console.error('[lembar] antrean gagal:', err.stack || err.message));
  });
}

// Satu instance saja: pekerjaan yang tergantung saat proses mati dikembalikan
// ke antrean, lalu dilanjutkan.
run("UPDATE docs SET status = 'queued' WHERE status = 'processing'");
scheduleDrain();

/* ------------------------------- dokumen -------------------------------- */

const MENUS = engine.workflows;

function detectMime(buffer) {
  if (buffer.subarray(0, 5).toString() === '%PDF-') return 'application/pdf';
  if (buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) return 'image/jpeg';
  if (buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  return null;
}

/** Dokumen milik pengguna; pengguna lain selalu menerima 404, bukan 403. */
function ownDoc(id, userId) {
  return get('SELECT * FROM docs WHERE id = ? AND user = ?', id, userId) || null;
}

function requireDoc(id, userId) {
  const doc = ownDoc(id, userId);
  if (!doc) throw fail('Dokumen tidak ditemukan.', 404);
  return doc;
}

/**
 * Font asli yang tertanam di PDF, untuk ditampilkan editor.
 *
 * `PDFDocument` adalah kelas dengan static `load`; bila route mengaksesnya lewat
 * proxy `core`, setiap fungsi diikat ke objek core dan static method-nya hilang
 * (`PDFDocument.load` jadi undefined). Karena itu pekerjaan ini tinggal di sini.
 */
async function fontBytes(doc, fontId) {
  const pdf = await PDFDocument.load(Buffer.from(doc.original));
  const faces = embeddedFaces(pdf);
  const match = [...faces.values()].find((face) => face.id === fontId);
  return match ? match.bytes : null;
}

module.exports = {
  db,
  run,
  get,
  all,
  origin,
  period,
  fail,
  dataDir,
  pageDir,
  pageFile,
  pageCacheRoot,
  prunePageCache,
  allowance,
  reservedPages,
  tokenHash,
  sessionUser,
  authenticate,
  endSession,
  SESSION_MS,
  drain,
  scheduleDrain,
  MENUS,
  detectMime,
  ownDoc,
  requireDoc,
  fontBytes,
  engine,
  deps,
  pdfExport,
  embeddedFaces,
  PDFDocument,
  stripe,
  stripeReady,
};
