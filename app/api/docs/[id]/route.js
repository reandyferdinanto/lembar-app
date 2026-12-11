import fs from 'node:fs';
import { core } from '@/src/server/load';
import { json, route, authUser, readJson } from '@/src/server/http';


/** Dokumen lengkap. Penilaian dihitung untuk dokumen yang dibaca sebelum fitur ini ada. */
export const GET = route(async (request, { params }) => {
  const user = authUser(request);
  const { id } = await params;
  const doc = core.requireDoc(id, user.id);
  const { original, ...rest } = doc;
  void original;
  const result = rest.result ? JSON.parse(rest.result) : null;
  if (result && !result.error && !result.assessment) {
    result.assessment = core.engine.assess(rest.menu, result);
  }
  return json({ ...rest, result });
});

/** Ubah jenis dokumen; ringkasan dan penilaian dihitung ulang. */
export const PATCH = route(async (request, { params }) => {
  const user = authUser(request);
  const { id } = await params;
  const doc = core.requireDoc(id, user.id);
  const { menu, rev } = await readJson(request);

  if (!Object.hasOwn(core.MENUS, menu)) throw core.fail('Jenis dokumen tidak dikenal.');
  if (['queued', 'processing'].includes(doc.status)) throw core.fail('Tunggu proses selesai.', 409);

  let result = null;
  if (doc.result) {
    try {
      result = JSON.parse(doc.result);
    } catch {
      result = null;
    }
    if (result && !result.error) result.assessment = core.engine.assess(menu, result);
  }

  const changes = core.run(
    'UPDATE docs SET menu = ?, result = ?, rev = rev + 1 WHERE id = ? AND rev = ?',
    menu,
    result ? JSON.stringify(result) : doc.result,
    doc.id,
    Number(rev),
  ).changes;
  if (!changes) throw core.fail('Dokumen telah diubah. Buka kembali sebelum menyimpan.', 409);
  return json({ ok: true });
});

/** Simpan koreksi editor. `rev` mencegah dua tab saling menimpa. */
export const PUT = route(async (request, { params }) => {
  const user = authUser(request);
  const { id } = await params;
  const doc = core.requireDoc(id, user.id);
  if (!['review', 'approved'].includes(doc.status)) throw core.fail('Dokumen belum tersedia.');

  const body = await readJson(request);
  const before = JSON.parse(doc.result);
  const pages = body.pages;

  const isString = (v) => typeof v === 'string' && v.length <= 100000;
  const isRow = (v) => Array.isArray(v) && v.length <= 200 && v.every(isString);

  // Editor kanvas hanya mengirim halaman yang berubah, jadi `pages` boleh subset.
  if (!Array.isArray(pages) || !pages.length || pages.length > before.pages.length) {
    throw core.fail('Struktur hasil tidak valid.');
  }
  const byPage = new Map(before.pages.map((page) => [page.page, page]));
  if (new Set(pages.map((page) => page.page)).size !== pages.length || !pages.every((page) => byPage.has(page.page))) {
    throw core.fail('Struktur hasil tidak valid.');
  }

  const blocksOk = (page) =>
    Array.isArray(page.blocks) &&
    page.blocks.length > 0 &&
    page.blocks.every((block) =>
      block.type === 'text'
        ? Array.isArray(block.lines) && block.lines.every(isString)
        : block.type === 'table' && isRow(block.headers) && Array.isArray(block.rows) && block.rows.every(isRow));

  // Halaman bergeometri (hasil OCR/Teks PDF) memakai jalur `items`; halaman tanpa
  // geometri (mis. hasil AI Vision) tetap boleh dikirim sebagai blok biasa.
  const isItem = (item) =>
    item &&
    typeof item.text === 'string' &&
    item.text.length <= 2000 &&
    [item.x, item.y, item.right, item.bottom].every(Number.isFinite);

  const tablesOk = (incoming, target) => {
    if (incoming === undefined) return true;
    if (!Array.isArray(incoming) || incoming.length !== target.length) return false;
    return incoming.every(
      (table) =>
        !table ||
        !table.block ||
        (Array.isArray(table.block.headers) &&
          table.block.headers.length <= 40 &&
          table.block.headers.every(isString) &&
          Array.isArray(table.block.rows) &&
          table.block.rows.length <= 2000 &&
          table.block.rows.every((row) => Array.isArray(row) && row.length <= 40 && row.every(isString))),
    );
  };

  if (!pages.every((page) => (Array.isArray(page.items) ? page.items.length <= 4000 && page.items.every(isItem) : blocksOk(page)))) {
    throw core.fail('Struktur hasil tidak valid.');
  }
  if (!pages.every((page) => tablesOk(page.tables, byPage.get(page.page).tables || []))) {
    throw core.fail('Struktur tabel tidak valid.');
  }

  const SHAPE_TYPES = new Set(['line', 'arrow', 'rect', 'ellipse']);
  const hexOk = (v) => typeof v === 'string' && /^[0-9a-fA-F]{6}$/.test(v);
  const shapeOk = (shape) =>
    shape &&
    SHAPE_TYPES.has(shape.type) &&
    [shape.x, shape.y, shape.right, shape.bottom].every(Number.isFinite) &&
    (shape.color === undefined || hexOk(shape.color)) &&
    (shape.fillColor === undefined || hexOk(shape.fillColor));

  pages.forEach((input) => {
    const page = byPage.get(input.page);
    const maxX = Number.isFinite(page.width) && page.width > 0 ? page.width : 1e6;
    const maxY = Number.isFinite(page.height) && page.height > 0 ? page.height : 1e6;
    if (Array.isArray(input.items)) {
      // Editor mengirim posisi + teks; blok teks diturunkan ulang di server supaya
      // hasil ekspor editable selalu mengikuti apa yang terlihat di kanvas.
      // Hanya field yang dikenal yang disimpan, dan koordinat dibatasi ke ukuran
      // halaman agar satu kiriman nakal tidak merusak ekspor "pertahankan posisi".
      const previous = Array.isArray(page.items) ? page.items : [];
      page.items = input.items.map((item, index) => {
        const old = previous[index];
        // Teks asli sebelum dikoreksi. Halaman hasil pindai tidak punya font, jadi
        // huruf untuk teks pengganti dipotong dari tinta yang masih ada di gambar.
        const originalText = old?.before ?? (item.edited === true && !old?.edited ? old?.text : undefined);
        const weight = Number.isFinite(item.weight) ? Math.min(900, Math.max(100, Math.round(item.weight))) : old?.weight;
        return {
          text: item.text.slice(0, 2000),
          ...(originalText ? { before: originalText } : {}),
          ...(Number.isFinite(old?.baseline) ? { baseline: old.baseline } : {}),
          ...(old?.fontId ? { fontId: old.fontId } : {}),
          ...(old?.paper ? { paper: old.paper } : {}),
          ...(Number.isFinite(weight) ? { weight } : {}),
          ...(item.styleEdited === true ? { styleEdited: true } : {}),
          x: Math.min(maxX, Math.max(0, item.x)),
          y: Math.min(maxY, Math.max(0, item.y)),
          right: Math.min(maxX, Math.max(0, item.right)),
          bottom: Math.min(maxY, Math.max(0, item.bottom)),
          ...(Number.isFinite(item.conf) ? { conf: Math.min(100, Math.max(0, item.conf)) } : {}),
          ...(typeof item.color === 'string' && /^[0-9a-fA-F]{6}$/.test(item.color) ? { color: item.color } : {}),
          // Nama font hasil deteksi ikut disimpan supaya "ikuti font asli" tetap
          // bekerja setelah halaman diedit di kanvas.
          ...(typeof item.font === 'string' && /^[A-Za-z0-9 .+-]{1,40}$/.test(item.font) ? { font: item.font } : {}),
          ...(typeof item.fontName === 'string' && /^[A-Za-z0-9 .+-]{1,40}$/.test(item.fontName) ? { fontName: item.fontName } : {}),
          ...(item.bold === true ? { bold: true } : {}),
          ...(item.italic === true ? { italic: true } : {}),
          // Ukuran font dan jumlah baris dipakai editor kanvas; jumlah baris selalu
          // dihitung ulang dari teks agar tidak bertentangan dengan isinya.
          ...(Number.isFinite(item.size) && item.size > 0
            ? { size: item.size === old?.size ? item.size : Math.min(200, item.size) }
            : {}),
          ...(item.region === true ? { region: true } : {}),
          ...(item.region === true ? { lines: Math.max(1, String(item.text).split('\n').length) } : {}),
          // Penanda "baris ini diubah pengguna" dipakai penyimpanan PDF.
          ...(item.edited === true ? { edited: true } : {}),
          // Kotak yang digeser menyimpan posisi aslinya. Penyimpanan PDF memakai
          // posisi ini untuk menutup tinta lama, lalu menulis teks di posisi baru.
          ...(item.moved && ['x', 'y', 'right', 'bottom'].every((k) => Number.isFinite(item.moved[k]))
            ? {
                moved: {
                  x: Math.min(maxX, Math.max(0, item.moved.x)),
                  y: Math.min(maxY, Math.max(0, item.moved.y)),
                  right: Math.min(maxX, Math.max(0, item.moved.right)),
                  bottom: Math.min(maxY, Math.max(0, item.moved.bottom)),
                },
              }
            : {}),
        };
      });
    } else {
      page.blocks = input.blocks;
    }

    // Isi sel tabel ikut disimpan; posisi kolom/baris tetap dari hasil baca.
    if (Array.isArray(input.tables) && Array.isArray(page.tables)) {
      page.tables = page.tables.map((table, index) => {
        const incoming = input.tables[index];
        if (!incoming || !incoming.block) return table;
        return {
          ...table,
          block: {
            headers: incoming.block.headers.map((v) => v.slice(0, 100000)),
            rows: incoming.block.rows.map((row) => row.slice(0, 40).map((v) => v.slice(0, 100000))),
          },
        };
      });
    }
    // Bentuk tambahan (garis, panah, kotak, elips). Daftar ini terpisah dari
    // `items` supaya menambah/menghapus bentuk tidak menggeser indeks teks.
    // Bentuk asing ditolak, bukan dibuang diam-diam, agar editor tahu kirimannya
    // tidak tersimpan utuh.
    if (input.shapes !== undefined) {
      if (!Array.isArray(input.shapes) || input.shapes.length > 300 || !input.shapes.every(shapeOk)) {
        throw core.fail('Struktur bentuk tidak valid.');
      }
      page.shapes = input.shapes
        .map((shape) => ({
          type: shape.type,
          x: Math.min(maxX, Math.max(0, shape.x)),
          y: Math.min(maxY, Math.max(0, shape.y)),
          right: Math.min(maxX, Math.max(0, shape.right)),
          bottom: Math.min(maxY, Math.max(0, shape.bottom)),
          color: hexOk(shape.color) ? shape.color : '1c3027',
          thickness: Number.isFinite(shape.thickness) ? Math.min(20, Math.max(0.5, shape.thickness)) : 2,
          ...(shape.fill === true ? { fill: true } : {}),
          ...(hexOk(shape.fillColor) ? { fillColor: shape.fillColor } : {}),
        }));
    }
    if (Array.isArray(input.items) && Array.isArray(page.tables)) page.blocks = core.engine.blocksFromPage(page);
  });

  // Koreksi manual membatalkan penanda "disetujui otomatis" dan menyegarkan penilaian.
  before.auto = false;
  before.assessment = core.engine.assess(doc.menu, before);
  const status = body.approve ? 'approved' : doc.status === 'approved' ? 'approved' : 'review';
  const changes = core.run(
    'UPDATE docs SET result = ?, status = ?, rev = rev + 1 WHERE id = ? AND rev = ?',
    JSON.stringify(before),
    status,
    doc.id,
    Number(body.rev),
  ).changes;
  if (!changes) throw core.fail('Dokumen telah diubah. Buka kembali sebelum menyimpan.', 409);
  return json({ ok: true, status, assessment: before.assessment });
});

export const DELETE = route(async (request, { params }) => {
  const user = authUser(request);
  const { id } = await params;
  const doc = core.requireDoc(id, user.id);
  if (['queued', 'processing'].includes(doc.status)) throw core.fail('Tunggu proses selesai.', 409);
  core.run('DELETE FROM docs WHERE id = ?', doc.id);
  // Cache latar halaman ikut dihapus; kegagalan hapus file tidak menggagalkan respons.
  await fs.promises.rm(core.pageDir(doc.id), { recursive: true, force: true }).catch(() => {});
  return json({ ok: true });
});
