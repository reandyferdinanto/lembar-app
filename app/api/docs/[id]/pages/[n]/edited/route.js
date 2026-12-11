import { core } from '@/src/server/load';
import { route, authUser, binary } from '@/src/server/http';


/**
 * Pratinjau halaman hasil simpan, dirender lewat penulis yang sama dengan
 * unduhan. `rev` memastikan pratinjau tidak menampilkan versi lama.
 */
export const GET = route(async (request, { params }) => {
  const user = authUser(request);
  const { id, n } = await params;
  const doc = core.requireDoc(id, user.id);
  const pageNumber = Number(n);

  const model = JSON.parse(doc.result || 'null');
  if (!model?.pages?.some((page) => page.page === pageNumber)) throw core.fail('Halaman tidak ditemukan.', 404);
  const rev = Number(new URL(request.url).searchParams.get('rev'));
  if (rev !== doc.rev) throw core.fail('Versi pratinjau sudah berubah.', 409);

  const bytes = await core.pdfExport(doc, core.deps, core.dataDir, pageNumber);
  const image = await core.engine.renderPageImage(
    { original: bytes, mime: 'application/pdf' },
    doc.mime === 'application/pdf' ? pageNumber : 1,
  );
  return binary(image, 'image/png', { 'Cache-Control': 'private, max-age=3600' });
});
