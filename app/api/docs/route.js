import crypto from 'node:crypto';
import { core } from '@/src/server/load';
import { json, route, authUser, readUpload } from '@/src/server/http';


/** Daftar dokumen milik pengguna, tanpa kolom berat. */
export const GET = route(async (request) => {
  const user = authUser(request);
  return json(
    core.all(
      `SELECT id, menu, name, status, pages, created, coalesce(kind,'extract') AS kind,
              coalesce(progress, 0) AS progress,
              CASE WHEN json_valid(result) THEN json_extract(result,'$.assessment.summary') END AS summary,
              CASE WHEN json_valid(result) THEN json_extract(result,'$.assessment.needsReview') END AS needsReview,
              CASE WHEN json_valid(result) THEN coalesce(json_extract(result,'$.auto'),0) ELSE 0 END AS "auto"
       FROM docs WHERE user = ? ORDER BY created DESC`,
      user.id,
    ),
  );
});

export const POST = route(async (request) => {
  const user = authUser(request);
  const { file, fields } = await readUpload(request);
  const { menu, vision } = fields;
  // `kind` memisahkan dokumen menu PDF Editor dari Text Extractor. Berkas lama
  // tanpa nilai dianggap dokumen Text Extractor.
  const kind = fields.kind === 'pdf' ? 'pdf' : 'extract';
  if (!(menu === 'auto' || Object.hasOwn(core.MENUS, menu)) || !file) {
    throw core.fail('Pilih jenis dan dokumen.');
  }
  // AI Vision hanya mengembalikan blok teks tanpa koordinat, sedangkan PDF
  // Editor wajib punya posisi tiap baris. Tolak di awal dengan pesan jelas
  // daripada menyimpan dokumen yang tidak bisa digeser sama sekali.
  if (kind === 'pdf' && vision === 'true') {
    throw core.fail('AI Vision tidak tersedia di PDF Editor karena hasilnya tanpa posisi teks. Matikan opsi itu atau pakai menu Ambil Teks.');
  }
  if (vision === 'true' && !core.engine.visionReady()) throw core.fail('AI Vision belum dikonfigurasi.');

  const mime = core.detectMime(file.buffer);
  if (!mime) throw core.fail('Gunakan PDF, JPG, atau PNG.');

  const pages = await core.engine.preparePages(file.buffer, mime);
  const quota = core.allowance(user);
  if (pages.length + core.reservedPages(user.id) + quota.used > quota.limit) {
    throw core.fail('Kuota halaman tidak cukup.', 402);
  }

  const id = crypto.randomUUID();
  core.run(
    "INSERT INTO docs(id,user,menu,name,mime,original,status,pages,vision,created,kind,progress) VALUES(?,?,?,?,?,?,'queued',?,?,?,?,0)",
    id,
    user.id,
    menu,
    file.name,
    mime,
    file.buffer,
    pages.length,
    Number(vision === 'true'),
    Date.now(),
    kind,
  );
  core.scheduleDrain();
  return json({ id }, 202);
});
