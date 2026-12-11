import fs from 'node:fs';
import { core } from '@/src/server/load';
import { route, authUser, binary } from '@/src/server/http';


/**
 * Pratinjau kecil untuk pemilih halaman di editor. Dibuat dari halaman asli
 * (bukan latar editor yang tintanya sudah dihapus) lalu disimpan ke cache supaya
 * membuka dokumen berulang tidak merender ulang tiap halaman.
 */
export const GET = route(async (request, { params }) => {
  const user = authUser(request);
  const { id, n } = await params;
  const doc = core.requireDoc(id, user.id);
  const pageNumber = Number(n);

  const result = doc.result ? JSON.parse(doc.result) : null;
  if (!result || !Array.isArray(result.pages) || !result.pages.some((page) => page.page === pageNumber)) {
    throw core.fail('Halaman tidak ditemukan.', 404);
  }

  const file = core.pageFile(doc.id, pageNumber + '-thumb.jpg');
  if (fs.existsSync(file)) {
    return binary(await fs.promises.readFile(file), 'image/jpeg', { 'Cache-Control': 'private, max-age=3600' });
  }

  const image = await core.engine.renderPageImage(doc, pageNumber);
  const thumb = await core.deps('sharp')(image).resize({ width: 240, withoutEnlargement: true }).jpeg({ quality: 76 }).toBuffer();
  await fs.promises.mkdir(core.pageDir(doc.id), { recursive: true });
  await fs.promises.writeFile(file, thumb).catch(() => {});
  return binary(thumb, 'image/jpeg', { 'Cache-Control': 'private, max-age=3600' });
});
