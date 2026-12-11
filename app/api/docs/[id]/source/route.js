import { core } from '@/src/server/load';
import { route, authUser, binary } from '@/src/server/http';


/** Berkas asli yang diunggah pengguna, untuk dibuka di tab baru. */
export const GET = route(async (request, { params }) => {
  const user = authUser(request);
  const { id } = await params;
  const doc = core.requireDoc(id, user.id);
  return binary(Buffer.from(doc.original), doc.mime);
});
