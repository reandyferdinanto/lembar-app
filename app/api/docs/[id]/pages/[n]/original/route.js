import crypto from 'node:crypto';
import fs from 'node:fs';
import { core } from '@/src/server/load';
import { route, authUser, binary } from '@/src/server/http';


/**
 * Halaman asli (glyph utuh) untuk pembanding di editor. Render pertama disimpan
 * ke disk karena memotret ulang halaman PDF relatif mahal.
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

  const cache = { 'Cache-Control': 'private, max-age=3600' };
  const file = core.pageFile(doc.id, pageNumber + '-src.png');
  if (fs.existsSync(file)) {
    return binary(await fs.promises.readFile(file), 'image/png', cache);
  }

  const image = await core.engine.renderPageImage(doc, pageNumber);
  await fs.promises.mkdir(core.pageDir(doc.id), { recursive: true });
  // Tulis lewat berkas sementara supaya permintaan bersamaan tidak membaca tulisan separuh.
  const temp = file + '.' + crypto.randomUUID() + '.tmp';
  await fs.promises.writeFile(temp, image);
  await fs.promises.rename(temp, file).catch(() => {});
  return binary(image, 'image/png', cache);
});
