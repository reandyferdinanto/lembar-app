import { core } from '@/src/server/load';
import { json, route, authUser, readUpload } from '@/src/server/http';


/**
 * Pratinjau halaman untuk berkas yang baru dipilih di form unggah. Halaman
 * dirender tanpa menyimpan dokumen dan tanpa memakai kuota, supaya pengguna bisa
 * memeriksa berkasnya sebelum menekan Scan.
 */
export const POST = route(async (request) => {
  authUser(request);
  const { file } = await readUpload(request);
  if (!file) throw core.fail('Pilih berkas dulu.');

  const mime = core.detectMime(file.buffer);
  if (!mime) throw core.fail('Gunakan PDF, JPG, atau PNG.');

  const { pages, total, limit } = await core.engine.previewPages(file.buffer, mime);
  return json({
    total,
    limit,
    over: total > limit,
    pages: pages.map((page) => ({ page: page.page, width: page.width, height: page.height, thumb: page.thumb })),
  });
});
