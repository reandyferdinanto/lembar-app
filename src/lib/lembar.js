/**
 * Konstanta dan pembantu murni untuk antarmuka Lembar.
 *
 * Semua label, ikon, dan aturan tampilan yang dulu tersebar di `public/app.js`
 * dikumpulkan di sini supaya komponen React tinggal membacanya.
 */

export const TYPES = {
  Finance: {
    label: 'Invoice & kuitansi',
    short: 'Invoice',
    icon: 'wallet2',
    note: 'Cocokkan subtotal, pajak, dan total dengan angka pada invoice.',
  },
  Pajak: {
    label: 'Faktur pajak',
    short: 'Faktur pajak',
    icon: 'receipt',
    note: 'Periksa setiap digit nomor dokumen dan identitas wajib pajak pada berkas asli.',
  },
  Gudang: {
    label: 'Surat jalan & PO',
    short: 'Surat jalan',
    icon: 'box-seam',
    note: 'Periksa angka nol di awal SKU. Pastikan jumlah barang sesuai dengan satuannya.',
  },
  'Data Entry': {
    label: 'Formulir & tabel',
    short: 'Formulir',
    icon: 'table',
    note: 'Untuk memisahkan kolom, gunakan tab atau dua spasi di antara nilai, lalu pilih “Ubah teks menjadi tabel”.',
  },
};

export const TYPE_KEYS = Object.keys(TYPES);

export const VIEWS = {
  editor: {
    label: 'Edit PDF',
    icon: 'file-earmark-pdf',
    group: 'Kerja',
    desc: 'Perbaiki teks di atas halaman asli, tambahkan teks atau garis, lalu simpan kembali sebagai PDF.',
  },
  extract: {
    label: 'Ambil Teks',
    icon: 'file-earmark-text',
    group: 'Kerja',
    desc: 'Ambil teks dan tabel dari dokumen, lalu unduh sebagai Word, Excel, CSV, atau TXT.',
  },
  billing: {
    label: 'Langganan',
    icon: 'credit-card',
    group: 'Akun',
    desc: 'Pantau pemakaian halaman dan kelola paket akun.',
  },
};

// `kind` di database memisahkan dokumen tiap menu. Keduanya memakai pembacaan
// halaman yang sama, jadi perbedaannya hanya pada alur kerja dan format unduhan.
export const KINDS = { editor: 'pdf', extract: 'extract' };

export const kindOf = (d) => (d && d.kind) || 'extract';
export const viewKind = (view) => KINDS[view] || 'extract';

export const STATUS = {
  queued: ['Dalam antrean', 'hourglass-split'],
  processing: ['Sedang dibaca', 'arrow-repeat'],
  review: ['Perlu diperiksa', 'clipboard-check'],
  approved: ['Selesai', 'check2-circle'],
  failed: ['Gagal dibaca', 'exclamation-triangle'],
};

export const FILTERS = [
  ['all', 'Semua'],
  ['review', 'Perlu diperiksa'],
  ['active', 'Dalam proses'],
  ['failed', 'Gagal'],
  ['approved', 'Selesai'],
];

export const labels = Object.fromEntries(Object.entries(STATUS).map(([key, value]) => [key, value[0]]));

export const RECOMMENDED_FALLBACK = 'xlsx';

export const FONTS = ['Arial', 'Calibri', 'Times New Roman', 'Courier New', 'Tahoma', 'Verdana'];

export const CANVAS_MIN = 1024;

export const isBusy = (status) => status === 'queued' || status === 'processing';
export const isReady = (status) => status === 'review' || status === 'approved';

export const bytes = (n) =>
  n < 1024 ? n + ' B' : n < 1048576 ? Math.round(n / 1024) + ' KB' : (n / 1048576).toFixed(1) + ' MB';

export const baseName = (n) => String(n || 'dokumen').replace(/\.[^.]+$/, '');

export const formatFor = (me, menu) => (me && me.formats && me.formats[menu]) || RECOMMENDED_FALLBACK;

export const shortDate = (ts) =>
  new Date(ts).toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' });

export const round1 = (v) => Math.round(v * 10) / 10;

export const fileKey = (f) => `${f.name}:${f.size}:${f.lastModified}`;

const WEIGHTS = {
  100: ' Thin',
  200: ' Extra Light',
  300: ' Light',
  400: '',
  500: ' Medium',
  600: ' Semibold',
  700: ' Bold',
  800: ' Extra Bold',
  900: ' Black',
};

export function itemFontLabel(item) {
  if (!item) return '';
  const name = item.fontName || item.font || '';
  if (!name) return '';
  const weight = WEIGHTS[item.weight];
  return name + (weight ?? (item.bold ? ' Bold' : '')) + (item.italic ? ' Italic' : '');
}

/** Semua halaman punya geometri, jadi editor kanvas bisa dipakai. */
export function hasGeometry(doc) {
  return Boolean(
    doc &&
      doc.result &&
      doc.result.version === 2 &&
      Array.isArray(doc.result.pages) &&
      doc.result.pages.length &&
      doc.result.pages.every((p) => Array.isArray(p.items) && p.width > 0 && p.height > 0),
  );
}

export const pageOf = (doc, n) =>
  doc && doc.result && Array.isArray(doc.result.pages)
    ? doc.result.pages.find((p) => p.page === n) || null
    : null;

export function pageSignature(p) {
  // Posisi dan gaya ikut ditandatangani: menggeser kotak, mengubah font, atau
  // menambah bentuk tanpa mengubah teks tetap harus dianggap perubahan.
  return JSON.stringify([
    p.items.map((i) => [
      i.text,
      i.x,
      i.y,
      i.right,
      i.bottom,
      i.size,
      !!i.bold,
      !!i.italic,
      i.weight || '',
      i.font || '',
      i.fontName || '',
      i.color || '',
      !!i.edited,
    ]),
    (p.tables || []).map((t) => [t.block.headers, ...t.block.rows]),
    (p.shapes || []).map((s) => [s.type, s.x, s.y, s.right, s.bottom, s.color, s.thickness, s.fill || '', s.fillColor || '']),
  ]);
}

export function pagePayload(p) {
  return {
    page: p.page,
    items: p.items,
    ...(Array.isArray(p.tables) ? { tables: p.tables.map((t) => ({ block: t.block })) } : {}),
    ...(Array.isArray(p.shapes) ? { shapes: p.shapes } : {}),
  };
}

// Tabel hanya digambar sebagai sel bila geometrinya lengkap; kalau tidak, teks
// di dalamnya tetap tampil sebagai baris biasa.
export function overlayTables(p) {
  return (p.tables || []).filter(
    (t) =>
      t &&
      t.block &&
      Array.isArray(t.block.headers) &&
      Array.isArray(t.block.rows) &&
      Array.isArray(t.columns) &&
      t.columns.length === t.block.headers.length &&
      Array.isArray(t.bands) &&
      t.bands.length === t.block.rows.length + 1 &&
      t.columns.every((c) => Number.isFinite(c.x0) && Number.isFinite(c.x1)) &&
      t.bands.every((b) => Number.isFinite(b.top) && Number.isFinite(b.bottom)),
  );
}

export const insideAnyTable = (tables, x, y) =>
  tables.some((t) => x > t.x0 - 1 && x < t.x1 + 1 && y > t.top - 1 && y < t.bottom + 1);

export function snapPage(p) {
  return {
    page: p.page,
    items: p.items.map((i) => ({
      text: i.text,
      edited: i.edited,
      before: i.before,
      size: i.size,
      bold: i.bold,
      italic: i.italic,
      weight: i.weight,
      font: i.font,
      fontName: i.fontName,
      color: i.color,
      styleEdited: i.styleEdited,
      x: i.x,
      y: i.y,
      right: i.right,
      bottom: i.bottom,
      ...(i.moved ? { moved: { ...i.moved } } : {}),
    })),
    tables: (p.tables || []).map((t) => [t.block.headers.slice(), ...t.block.rows.map((r) => r.slice())]),
    shapes: (p.shapes || []).map((s) => ({ ...s })),
  };
}

export function applySnap(p, snap) {
  if (!p) return;
  snap.items.forEach((s, i) => {
    const item = p.items[i];
    if (!item) return;
    Object.assign(item, {
      text: s.text,
      edited: s.edited,
      before: s.before,
      size: s.size,
      bold: s.bold,
      italic: s.italic,
      weight: s.weight,
      font: s.font,
      fontName: s.fontName,
      color: s.color,
      styleEdited: s.styleEdited,
    });
    // Posisi ikut dipulihkan supaya "Urungkan" juga membatalkan kotak yang digeser.
    if (Number.isFinite(s.x)) {
      item.x = s.x;
      item.y = s.y;
      item.right = s.right;
      item.bottom = s.bottom;
      if (s.moved) item.moved = { ...s.moved };
      else delete item.moved;
    }
    // Wilayah ragu menyimpan jumlah baris; ikut diperbarui saat undo/redo.
    if (item.region) item.lines = Math.max(1, snap.text.split('\n').length);
  });
  if (Array.isArray(p.tables)) {
    snap.tables.forEach((matrix, t) => {
      const table = p.tables[t];
      if (!table || !table.block || !matrix.length) return;
      table.block = { headers: matrix[0].slice(), rows: matrix.slice(1).map((r) => r.slice()) };
    });
  }
  // Bentuk tidak terikat indeks teks, jadi dipulihkan sebagai daftar utuh.
  if (Array.isArray(snap.shapes)) p.shapes = snap.shapes.map((s) => ({ ...s }));
}

export const matchesFilter = (f, d) =>
  f === 'all' || (f === 'active' ? isBusy(d.status) : d.status === f);

// Dokumen lama (belum punya assessment) tetap dianggap perlu perhatian bila
// statusnya masih review; dokumen yang sedang diproses tidak dimasukkan.
export const needsAttention = (d) =>
  d.status === 'failed' || Boolean(d.needsReview) || (d.needsReview == null && d.status === 'review');
