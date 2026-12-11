import { core } from '@/src/server/load';
import { json, route, cookie } from '@/src/server/http';


// Pembatas percobaan masuk: 30 permintaan per 5 menit per alamat IP.
const attempts = new Map();
const WINDOW_MS = 300000;

function throttle(ip) {
  const now = Date.now();
  let attempt = attempts.get(ip);
  if (!attempt || attempt.until < now) {
    attempt = { count: 0, until: now + WINDOW_MS };
    attempts.set(ip, attempt);
  }
  if (++attempt.count > 30) {
    throw Object.assign(new Error('Coba lagi dalam lima menit.'), { status: 429 });
  }
}

function sessionCookie(token) {
  const secure = core.origin.startsWith('https:') ? '; Secure' : '';
  return `lembar=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(core.SESSION_MS / 1000)}${secure}`;
}

export const POST = route(async (request, { params }) => {
  const { action } = await params;

  if (action === 'logout') {
    const token = cookie(request, 'lembar');
    core.endSession(token);
    return json({ ok: true }, 200, { 'Set-Cookie': 'lembar=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' });
  }

  const ip = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'lokal';
  throttle(ip);

  let body;
  try {
    body = await request.json();
  } catch {
    throw Object.assign(new Error('Masukkan email dan kata sandi 8–200 karakter.'), { status: 400 });
  }

  const { token } = await core.authenticate(action, body.email, body.password);
  return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie(token) });
});
