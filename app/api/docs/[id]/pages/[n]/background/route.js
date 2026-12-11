import fs from 'node:fs';
import { core } from '@/src/server/load';
import { route, authUser, binary } from '@/src/server/http';


/** Latar halaman untuk editor: PNG dengan glyph lama sudah dihapus. */
export const GET = route(async (request, { params }) => {
  const user = authUser(request);
  const { id, n } = await params;
  const doc = core.requireDoc(id, user.id);
  const pageNumber = Number(n);

  const result = doc.result ? JSON.parse(doc.result) : null;
  const page = result && Array.isArray(result.pages) ? result.pages.find((item) => item.page === pageNumber) : null;
  if (!page) throw core.fail('Halaman tidak ditemukan.', 404);

  const file = core.pageFile(doc.id, pageNumber + '-bg.png');
  if (!fs.existsSync(file)) {
    throw core.fail('Latar halaman belum tersedia. Baca ulang dokumen untuk menyiapkannya.', 404);
  }
  // Latar berubah setiap "Baca ulang", jadi browser harus memvalidasi ulang.
  const bytes = await fs.promises.readFile(file);
  return binary(bytes, 'image/png', { 'Cache-Control': 'no-cache' });
});
