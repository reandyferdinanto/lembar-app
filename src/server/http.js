import { core } from './load';

export const MAX_BODY = 3 * 1024 * 1024;
export const MAX_UPLOAD = 15 * 1024 * 1024;

export function json(data, status = 200, headers = {}) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

export function binary(buffer, type, extra = {}) {
  return new Response(new Uint8Array(buffer), {
    headers: { 'Content-Type': type, 'Content-Length': String(buffer.length), ...extra },
  });
}

export function attachment(buffer, filename, type = 'application/octet-stream') {
  return binary(buffer, type, { 'Content-Disposition': `attachment; filename="${filename}"` });
}

/**
 * Origin yang diizinkan: APP_URL, ditambah alias loopback selama APP_URL
 * menunjuk ke loopback. Tanpa ini, membuka aplikasi lewat 127.0.0.1 saat
 * APP_URL=http://localhost:4178 membuat semua POST ditolak.
 *
 * Dihitung saat pemakaian pertama, bukan saat modul dimuat, supaya proses build
 * tidak perlu membuka database.
 */
let allowedOrigins = null;

function origins() {
  if (allowedOrigins) return allowedOrigins;
  const { origin } = core;
  const list = new Set([origin]);
  try {
    const url = new URL(origin);
    if (['localhost', '127.0.0.1', '::1', '[::1]'].includes(url.hostname)) {
      for (const host of ['localhost', '127.0.0.1', '[::1]']) {
        list.add(url.protocol + '//' + host + (url.port ? ':' + url.port : ''));
      }
    }
  } catch {
    /* APP_URL bukan URL valid: cukup origin apa adanya */
  }
  allowedOrigins = list;
  return list;
}

function checkOrigin(request) {
  if (request.method === 'GET' || request.method === 'HEAD') return;
  const origin = request.headers.get('origin');
  if (origin && !origins().has(origin)) {
    throw Object.assign(
      new Error(
        'Origin ' + origin + ' tidak sesuai APP_URL. Buka aplikasi lewat ' + core.origin + ' atau samakan APP_URL di .env.',
      ),
      { status: 403 },
    );
  }
}

export function cookie(request, name) {
  const header = request.headers.get('cookie') || '';
  return header.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'))?.[1] || null;
}

/** Pengguna dari cookie sesi, atau null. */
export function currentUser(request) {
  return core.sessionUser(cookie(request, 'lembar'));
}

export function requireUser(request) {
  checkOrigin(request);
  return currentUser(request);
}

/** Seperti requireUser, tetapi langsung menolak permintaan tanpa sesi. */
export function authUser(request) {
  const user = requireUser(request);
  if (!user) throw Object.assign(new Error('Silakan masuk.'), { status: 401 });
  return user;
}

/** Bungkus route handler: ubah galat menjadi JSON yang konsisten. */
export function route(handler) {
  return async function wrapped(request, context) {
    try {
      return await handler(request, context);
    } catch (err) {
      const status = err.status || 500;
      if (status >= 500) {
        console.error('[lembar]', request.method, new URL(request.url).pathname, '->', status, err.stack || err.message);
      }
      const message = err.code === 'LIMIT_FILE_SIZE'
        ? 'Maksimal 15 MB per berkas.'
        : err.status
          ? err.message
          : 'Permintaan gagal diproses. Coba lagi.';
      return json({ error: message }, status);
    }
  };
}

/** Body JSON dengan batas ukuran yang sama seperti express.json({limit:'3mb'}). */
export async function readJson(request) {
  const length = Number(request.headers.get('content-length') || 0);
  if (length > MAX_BODY) {
    throw Object.assign(
      new Error('Hasil koreksi terlalu besar untuk disimpan. Simpan sebagian, lalu ulangi untuk sisanya.'),
      { status: 400 },
    );
  }
  try {
    return await request.json();
  } catch {
    throw Object.assign(new Error('Struktur permintaan tidak valid.'), { status: 400 });
  }
}

/** Berkas unggahan tunggal dari form multipart. */
export async function readUpload(request) {
  const length = Number(request.headers.get('content-length') || 0);
  if (length > MAX_UPLOAD + 65536) {
    throw Object.assign(new Error('Maksimal 15 MB per berkas.'), { code: 'LIMIT_FILE_SIZE', status: 400 });
  }
  let form;
  try {
    form = await request.formData();
  } catch {
    throw Object.assign(new Error('Permintaan tidak valid.'), { status: 400 });
  }
  const file = form.get('file');
  if (!file || typeof file === 'string') return { fields: Object.fromEntries(form), file: null };
  const bytes = Buffer.from(await file.arrayBuffer());
  if (bytes.length > MAX_UPLOAD) {
    throw Object.assign(new Error('Maksimal 15 MB per berkas.'), { code: 'LIMIT_FILE_SIZE', status: 400 });
  }
  return {
    file: { buffer: bytes, name: file.name || 'dokumen', type: file.type || '' },
    fields: Object.fromEntries([...form].filter(([, v]) => typeof v === 'string')),
  };
}
