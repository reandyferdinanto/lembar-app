import path from 'node:path';
import JSZip from 'jszip';
import { core } from '@/src/server/load';
import { attachment, route, authUser, readJson } from '@/src/server/http';


/** Unduh massal: satu berkas per dokumen di dalam ZIP, memakai format default jenisnya. */
export const POST = route(async (request) => {
  const user = authUser(request);
  const body = await readJson(request);
  const ids = Array.isArray(body?.ids)
    ? [...new Set(body.ids.filter((id) => typeof id === 'string'))].slice(0, 20)
    : [];
  if (!ids.length) throw core.fail('Pilih dokumen yang ingin diunduh.');

  const docs = ids.map((id) => core.ownDoc(id, user.id));
  if (docs.some((doc) => !doc)) throw core.fail('Dokumen tidak ditemukan.', 404);
  if (docs.some((doc) => !['review', 'approved'].includes(doc.status))) {
    throw core.fail('Ada dokumen yang belum siap diunduh.', 409);
  }

  const zip = new JSZip();
  const used = new Set();
  for (const doc of docs) {
    // Dokumen menu PDF Editor diunduh sebagai PDF hasil edit.
    const format = doc.kind === 'pdf' ? 'pdf' : core.engine.defaultFormats[doc.menu] || 'xlsx';
    const bytes = await core.engine.exportFile(doc, format, doc.kind === 'pdf' ? 'positioned' : 'editable');
    const base = path.parse(doc.name).name.replace(/[\\/:*?"<>|]/g, '-').slice(0, 80) || 'dokumen';
    let name = base + '.' + format;
    let i = 1;
    while (used.has(name)) name = base + ' (' + ++i + ').' + format;
    used.add(name);
    zip.file(name, Buffer.from(bytes));
  }

  const archive = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  return attachment(archive, 'lembar-' + core.period() + '.zip', 'application/zip');
});
