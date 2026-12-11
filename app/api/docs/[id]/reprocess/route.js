import fs from 'node:fs';
import { core } from '@/src/server/load';
import { json, route, authUser } from '@/src/server/http';


/** Baca ulang dokumen: hasil lama dibuang, latar halaman disiapkan lagi. */
export const POST = route(async (request, { params }) => {
  const user = authUser(request);
  const { id } = await params;
  const doc = core.requireDoc(id, user.id);
  if (['queued', 'processing'].includes(doc.status)) throw core.fail('Dokumen sedang diproses.', 409);

  await fs.promises.rm(core.pageDir(doc.id), { recursive: true, force: true }).catch(() => {});
  core.run(
    'UPDATE docs SET status = ?, progress = 0, result = NULL, rev = rev + 1 WHERE id = ? AND user = ?',
    'queued',
    doc.id,
    user.id,
  );
  core.scheduleDrain();
  return json({ id: doc.id }, 202);
});
