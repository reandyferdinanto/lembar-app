import { core } from '@/src/server/load';
import { route, authUser, binary } from '@/src/server/http';


/** Font tertanam asli, dipakai editor untuk menampilkan teks PDF digital. */
export const GET = route(async (request, { params }) => {
  const user = authUser(request);
  const { id, fontId } = await params;
  const doc = core.requireDoc(id, user.id);

  if (!/^[a-f0-9]{64}$/.test(fontId) || doc.mime !== 'application/pdf') throw core.fail('Font tidak ditemukan.', 404);

  const model = JSON.parse(doc.result || 'null');
  if (!model?.pages?.some((page) => page.items?.some((item) => item.fontId === fontId))) {
    throw core.fail('Font tidak ditemukan.', 404);
  }

  const pdf = await core.PDFDocument.load(doc.original);
  const faces = core.embeddedFaces(pdf);
  const match = [...faces.values()].find((face) => face.id === fontId);
  if (!match) throw core.fail('Font tidak ditemukan.', 404);

  return binary(match.bytes, 'application/octet-stream', { 'Cache-Control': 'private, max-age=86400' });
});
