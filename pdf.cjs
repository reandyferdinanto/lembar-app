// Simpan PDF: halaman asli dipertahankan, teks hasil baca ditulis sebagai teks
// vektor pada posisinya. Dua cara, dipilih per halaman:
//   A. halaman scan  -> latar halaman asli ditempel apa adanya, semua teks hasil
//      baca tetap ditulis di atasnya; baris yang tidak diubah dibuat transparan
//      supaya tidak dobel dengan tinta hasil pindai, tetapi tetap bisa dicari;
//   B. halaman digital -> isi asli dibiarkan, hanya kotak yang ditulis ulang
//      ditutup dengan warna kertas aslinya.
// Tidak memakai Stirling dan tidak merender ulang seluruh halaman digital.
const { PDFDocument, PDFName, rgb, StandardFonts, pushGraphicsState, popGraphicsState, concatTransformationMatrix } = require('pdf-lib');
const fs = require('node:fs');
const fontkit = require('@pdf-lib/fontkit');
const { editNative, pageFrame } = require('./lib/pdf-text.cjs');
const { embeddedFaces, fontCovers } = require('./lib/pdf-fonts.cjs');
const positioning = require('./positioned.cjs');
const glyphs = require('./glyphs.cjs');

// Tinggi huruf kapital minimum (piksel raster) sebelum teks pengganti disusun dari
// potongan huruf aslinya. Di bawah angka ini batas huruf tidak bisa dipotong dengan
// andal, sehingga font PDF lebih baik daripada potongan yang salah huruf.
const GLYPH_MIN_CAP = 6;

const BASE = {
  helvetica: {
    '': StandardFonts.Helvetica, b: StandardFonts.HelveticaBold,
    i: StandardFonts.HelveticaOblique, bi: StandardFonts.HelveticaBoldOblique,
  },
  times: {
    '': StandardFonts.TimesRoman, b: StandardFonts.TimesRomanBold,
    i: StandardFonts.TimesRomanItalic, bi: StandardFonts.TimesRomanBoldItalic,
  },
  courier: {
    '': StandardFonts.Courier, b: StandardFonts.CourierBold,
    i: StandardFonts.CourierOblique, bi: StandardFonts.CourierBoldOblique,
  },
};

function familyOf(item) {
  const name = String(item.fontName || item.font || '').toLowerCase();
  if (/courier|mono/.test(name)) return 'courier';
  if (/times|georgia|cambria|serif/.test(name)) return 'times';
  return 'helvetica';
}

function hexToRgb(value) {
  const match = /^#?([0-9a-f]{6})$/i.exec(String(value || '000000'));
  const n = match ? parseInt(match[1], 16) : 0;
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

function hexTuple(value) {
  const match = /^#?([0-9a-f]{6})$/i.exec(String(value || '000000'));
  const n = match ? parseInt(match[1], 16) : 0;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const hasDescender = text => /[gjpqy]/.test(String(text));

// Ukuran cadangan untuk teks yang tidak punya hasil ukur tinta (dokumen lama):
// pakai tinggi baris terdekat di halaman yang sama.
function nearestSize(page, item) {
  const center = (item.y + item.bottom) / 2;
  let best = 0, bestDistance = Infinity;
  for (const other of page.items || []) {
    if (other === item || !(other.size > 0) || String(other.text).includes('\n')) continue;
    const distance = Math.abs((other.y + other.bottom) / 2 - center) + Math.abs(other.x - item.x) * 0.15;
    if (distance < bestDistance) { bestDistance = distance; best = other.size; }
  }
  return best;
}

// Warna kertas dan tinta di dalam satu kotak. Kertas diambil dari tepi kotak
// (bagian terang), tinta dari gugus piksel yang paling jauh dari warna kertas â€”
// sehingga teks putih di atas pita berwarna tetap terbaca putih.
function samplePair(raw, box) {
  const { data, info } = raw;
  const x0 = Math.max(0, Math.round(box.x0)), x1 = Math.min(info.width - 1, Math.round(box.x1));
  const y0 = Math.max(0, Math.round(box.y0)), y1 = Math.min(info.height - 1, Math.round(box.y1));
  if (x1 <= x0 || y1 <= y0) return null;
  // Tepi kotak bisa berada di luar gambar (baris menempel di tepi halaman), jadi
  // koordinat piksel selalu dijepit. Tanpa ini warna kertas menjadi NaN dan
  // pdf-lib menolak menyimpan halaman.
  const at = (x, y) => {
    const px = Math.min(info.width - 1, Math.max(0, x));
    const py = Math.min(info.height - 1, Math.max(0, y));
    const k = (py * info.width + px) * info.channels;
    return [data[k], data[k + 1], data[k + 2]];
  };
  const lum = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const border = [];
  for (let x = x0; x <= x1; x += 2) { border.push(at(x, y0 - 2)); border.push(at(x, y1 + 2)); }
  for (let y = y0; y <= y1; y += 2) { border.push(at(x0 - 2, y)); border.push(at(x1 + 2, y)); }
  if (!border.length) return null;
  border.sort((a, b) => lum(a) - lum(b));
  const paperRgb = border[Math.min(border.length - 1, Math.floor(border.length * 0.7))];
  const paper = rgb(paperRgb[0] / 255, paperRgb[1] / 255, paperRgb[2] / 255);

  let far = 0;
  const core = [];
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const pixel = at(x, y);
    const delta = Math.abs(pixel[0] - paperRgb[0]) + Math.abs(pixel[1] - paperRgb[1]) + Math.abs(pixel[2] - paperRgb[2]);
    if (delta > far) far = delta;
  }
  if (far > 40) {
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const pixel = at(x, y);
      const delta = Math.abs(pixel[0] - paperRgb[0]) + Math.abs(pixel[1] - paperRgb[1]) + Math.abs(pixel[2] - paperRgb[2]);
      if (delta >= far * 0.7 && core.length < 4096) core.push(pixel);
    }
  }
  const mean = channel => core.length ? Math.round(core.reduce((n, p) => n + p[channel], 0) / core.length) : 34;
  return { paper, ink: core.length ? [mean(0), mean(1), mean(2)] : null };
}

async function buildPdf(doc, deps, dataDir, pageNumber) {
  const sharp = deps('sharp');
  const pages = [];
  const source = positioning.storedPages(doc, dataDir) || positioning.pageSource(doc, deps, dataDir).pages;
  for await (const page of source) if (!pageNumber || page.number === pageNumber) pages.push(page);
  if (!pages.length) throw Error('Tidak ada halaman yang bisa disimpan.');
  if (doc.mime==='application/pdf' && pages.every(p=>p.method==='Teks PDF' && !p.items.some(i=>i.edited) && !(p.shapes||[]).length)) {
    return Buffer.from(doc.original);
  }

  let out = null;
  if (doc.mime === 'application/pdf') {
    // PDF rusak atau terenkripsi tetap bisa disimpan: dibuat dokumen baru dengan
    // latar hasil render, bukan gagal total.
    try { out = await PDFDocument.load(Buffer.from(doc.original)); } catch { out = null; }
  }
  const rebuilt = !out;
  if (rebuilt) out = await PDFDocument.create();

  const sourcePdf = out;
  let facesById;
  if (doc.mime === 'application/pdf' && pages.some(p => p.items?.some(i => i.fontId))) {
    try {
      facesById = new Map([...embeddedFaces(sourcePdf).values()].map(f => [f.id, f]));
    } catch {
      facesById = new Map();
    }
  }
  const native = !rebuilt ? await editNative(Buffer.from(doc.original), pages, out, (item) => {
    if (!item.fontId) return false;
    const face = facesById?.get(item.fontId);
    if (!face) return false;
    return !fontCovers(face, item.text);
  }) : null;
  if (native && pages.some(p => p.method === 'Teks PDF' && p.items.some(i => i.edited))) {
    out = await PDFDocument.load(native.bytes);
  }
  out.registerFontkit(fontkit);
  const fonts = new Map();
  // Liberation Sans bawaan pdfjs: jenis huruf yang sama dengan sebagian besar PDF
  // kantor, dipakai ketika font asli dokumen tidak bisa disematkan ulang.
  const styleFont = async (style) => {
    const variant = { '': 'Regular', b: 'Bold', i: 'Italic', bi: 'BoldItalic' }[style];
    const key = 'std:' + variant;
    if (!fonts.has(key)) {
      const bytes = fs.readFileSync(require.resolve('pdfjs-dist/standard_fonts/LiberationSans-' + variant + '.ttf'));
      fonts.set(key, await out.embedFont(bytes, { subset: true }));
      fonts.set(key + ':chars', new Set(fonts.get(key).getCharacterSet()));
    }
    return fonts.get(key);
  };
  const fontFor = async (item, style, text) => {
    const family = familyOf(item);
    const key = family + ':' + style;
    if (!fonts.has(key)) fonts.set(key, await out.embedFont(BASE[family][style] || BASE[family]['']));
    let base = fonts.get(key);
    if (item.fontId) {
      if (!facesById) facesById = new Map([...embeddedFaces(sourcePdf).values()].map(f => [f.id,f]));
      const face = facesById.get(item.fontId);
      if (face) {
        if (!fonts.has(face.id)) {
          let embedded = null;
          if (face.usable) {
            try {
              embedded = await out.embedFont(face.bytes, { subset: true });
            } catch {
              embedded = null;
            }
          }
          if (!embedded && family === 'helvetica') {
            // Sebagian penulis PDF membuang tabel `post`/metrik lain dari subset
            // font, sehingga pdf-lib gagal saat menyematkannya (galat baru muncul
            // di `save`). Liberation Sans bawaan adalah jenis huruf yang sama.
            embedded = await styleFont(style);
          }
          fonts.set(face.id, embedded || base);
        }
        base = fonts.get(face.id);
      }
    }
    const supported = new Set(base.getCharacterSet());
    const parts = [];
    for (const char of text) {
      const alternate = !supported.has(char.codePointAt(0));
      let font = base;
      if (alternate) {
        font = await styleFont(style);
        const variant = { '': 'Regular', b: 'Bold', i: 'Italic', bi: 'BoldItalic' }[style];
        if (!fonts.get('std:' + variant + ':chars').has(char.codePointAt(0))) {
          throw Error('Font dokumen dan font pengganti tidak memuat karakter ' + char + '.');
        }
      }
      if (parts.at(-1)?.font === font) parts.at(-1).text += char;
      else parts.push({ text: char, font });
    }
    return parts;
  };

  // Render halaman asli dipakai untuk dua hal: mengambil warna kertas dan tinta
  // yang sebenarnya pada halaman digital, dan menjadi latar halaman scan.
  let renderer = null;
  let imageRaw = null;
  const originalRaw = async (page, size) => {
    if (!renderer) renderer = new (deps('pdf-parse').PDFParse)({ data: Buffer.from(doc.original) });
    const scale = Math.min(3, 3100 / Math.max(size.width, size.height));
    const shot = await renderer.getScreenshot({ partial: [page.number], scale, imageDataUrl: false });
    const raw = await sharp(shot.pages[0].data).flatten({ background: 'white' }).toColourspace('srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true });
    return raw;
  };

  try {
    for (const page of pages) {
      const index = page.number - 1;
      const target = !rebuilt && index >= 0 && index < out.getPageCount()
        ? out.getPage(index)
        : out.addPage([page.width, page.height]);
      const size = pageFrame(target);
      const sx = size.width / page.width, sy = size.height / page.height;
      const digital = page.method === 'Teks PDF';

      if (digital && !rebuilt && !native.rebuild.has(page.number) && !page.items.some(i => native.remaining.has(i)||native.masks.has(i)) && !(page.shapes||[]).length) continue;
      const flatten = digital && (rebuilt || native.rebuild.has(page.number));
      if (flatten) target.node.delete(PDFName.of('Contents'));
      target.pushOperators(pushGraphicsState(), concatTransformationMatrix(...size.matrix));
      if (!digital || flatten) {
        // Pilihan A: halaman asli dipakai apa adanya. Pada PDF, halaman yang tidak
        // diubah tidak digambar ulang sama sekali (kualitas tetap seperti aslinya);
        // teks hasil baca untuk baris itu ditulis transparan agar tetap bisa dicari.
        const items = page.items || [];
        const edited = new Set(items.filter(item => item.edited === true));
        const untouched = new Set(items.filter(item => item.edited !== true));
        // Dokumen foto (bukan PDF) tidak punya halaman asli untuk dipertahankan,
        // jadi latarnya selalu gambar aslinya. Untuk PDF, latar hanya dirender
        // ulang bila ada baris yang perlu ditutup.
        let raw = null;
        if (doc.mime !== 'application/pdf') {
          if (!imageRaw) {
            imageRaw = await sharp(Buffer.from(doc.original)).rotate()
              .resize({ width: 3100, height: 3100, fit: 'inside', withoutEnlargement: true })
              .flatten({ background: 'white' }).toColourspace('srgb').removeAlpha()
              .raw().toBuffer({ resolveWithObject: true });
          }
          raw = imageRaw;
        } else if (edited.size || flatten) {
          raw = await originalRaw(page, size);
        }
        if (raw) {
          const image = await out.embedPng(await sharp(raw.data, { raw: raw.info }).png().toBuffer());
          target.drawImage(image, { x: 0, y: 0, width: size.width, height: size.height });
        }
        if (edited.size) await drawItems(target, page, {
          sharp, size, sx, sy, fontFor, scanned: false, raw, only: edited,
          atlas: raw && !digital ? glyphs.buildAtlas(raw, page) : null,
        });
        if (untouched.size) await drawItems(target, page, { size, sx, sy, fontFor, scanned: false, raw: null, only: untouched, invisible: true });
        drawShapes(target, page, { size, sx, sy });
        target.pushOperators(popGraphicsState());
        continue;
      }

      // Pilihan B: hanya baris yang diubah pengguna yang ditutup dan ditulis ulang;
      // teks asli yang tidak disentuh tetap vektor asli. Bila halaman hanya diberi
      // bentuk tambahan, gambar asli tidak perlu dirender ulang.
      const only = new Set(page.items.filter(i=>native.remaining.has(i)||native.masks.has(i)));
      if (only.size) {
        const raw = await originalRaw(page, size);
        await drawItems(target, page, { sharp, size, sx, sy, fontFor, scanned: true, raw, only, masks:native.masks });
      }
      drawShapes(target, page, { size, sx, sy });
      target.pushOperators(popGraphicsState());
    }
  } finally {
    if (renderer) await renderer.destroy().catch(() => {});
  }

  return Buffer.from(await out.save({ useObjectStreams: true }));
}

// Ukuran huruf dari tinta asli. Dipakai untuk halaman digital yang belum
// menyimpan ukuran teks (dokumen yang dibaca sebelum ukuran ikut disimpan).
function inkSize(raw, page, item, text) {
  const k = raw.info.width / page.width;
  const ink = positioning.inkMetrics(raw, {
    x0: item.x * k, x1: item.right * k, y0: item.y * k, y1: item.bottom * k,
  });
  return ink.height > 0 ? positioning.inkFontSize(text, ink.height / k) : 0;
}

// Ukuran huruf untuk halaman hasil OCR. Kotak OCR sering setinggi kontrolnya
// (tombol, chip, sel), sehingga garis tepi kiri-kanan ikut terukur dan huruf
// tampil jauh lebih besar dari tetangganya. Karena itu tinta diukur dari kolom
// tengah kotak, lalu hasilnya dipakai hanya bila masuk akal dibanding tingginya.

// Kotak penutup cadangan saat tinta tidak terdeteksi (mis. baris kosong).
const COVER_PAD_X = 2;
const COVER_PAD_TOP = 1.2;
const COVER_PAD_BOTTOM = 2;
// Warna kertas bawaan saat warna asli tidak bisa diambil dari render halaman.
const PAPER_WHITE = { type: 'RGB', red: 1, green: 1, blue: 1 };

// Kotak tinta di dalam sebuah kotak OCR tanpa garis tepi kontrol. Tombol, chip,
// dan sel bergaris membuat kotak OCR setinggi kontrolnya; garis tepi itu bukan
// tinta huruf, jadi baris/kolom yang tertutup rapat oleh tinta diabaikan. Hasil
// dipakai untuk mengukur huruf sekaligus menutup teks lama tanpa menghapus bingkai.
function inkCore(raw, page, box) {
  const kx = raw.info.width / page.width, ky = raw.info.height / page.height;
  const w = raw.info.width, h = raw.info.height, ch = raw.info.channels || 3, data = raw.data;
  const x0 = Math.max(0, Math.floor(box.x * kx)), x1 = Math.min(w, Math.ceil(box.right * kx));
  const y0 = Math.max(0, Math.floor(box.y * ky)), y1 = Math.min(h, Math.ceil(box.bottom * ky));
  const bw = x1 - x0, bh = y1 - y0;
  if (bw < 3 || bh < 3) return null;
  const at = (x, y) => {
    const px = Math.min(w - 1, Math.max(0, x)), py = Math.min(h - 1, Math.max(0, y));
    const k = (py * w + px) * ch;
    return [data[k], data[k + 1], data[k + 2]];
  };
  // Warna kertas = median piksel tepat di luar kotak.
  const around = [];
  for (let x = x0; x < x1; x += 2) { around.push(at(x, y0 - 1), at(x, y1)); }
  for (let y = y0; y < y1; y += 2) { around.push(at(x0 - 1, y), at(x1, y)); }
  if (around.length < 4) return null;
  const mid = i => around.map(p => p[i]).sort((a, b) => a - b)[Math.floor(around.length / 2)] || 0;
  const bg = [mid(0), mid(1), mid(2)];
  const dark = p => Math.abs(p[0] - bg[0]) + Math.abs(p[1] - bg[1]) + Math.abs(p[2] - bg[2]) > 160;
  const rowInk = new Array(bh).fill(0), colInk = new Array(bw).fill(0);
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      if (!dark(at(x0 + x, y0 + y))) continue;
      rowInk[y]++; colInk[x]++;
    }
  }
  // Garis tepi: kolom/baris yang hampir penuh tinta.
  const edgeCol = x => colInk[x] >= bh * 0.7;
  const edgeRow = y => rowInk[y] >= bw * 0.7;
  let minX = bw, maxX = -1, minY = bh, maxY = -1;
  for (let y = 0; y < bh; y++) {
    if (edgeRow(y)) continue;
    for (let x = 0; x < bw; x++) {
      if (edgeCol(x) || !dark(at(x0 + x, y0 + y))) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) return null;
  return {
    x0: (x0 + minX) / kx, x1: (x0 + maxX + 1) / kx,
    y0: (y0 + minY) / ky, y1: (y0 + maxY + 1) / ky,
    paper: rgb(bg[0] / 255, bg[1] / 255, bg[2] / 255),
  };
}

// Kotak tinta sebenarnya di sekitar satu baris, diukur dari render halaman asli.
// Dipakai untuk menutup teks lama dengan tepat: kotak dari pembaca PDF sering
// lebih tinggi/rendah daripada tinta, sehingga tepi huruf lama tertinggal sebagai
// garis putus-putus, dan kotak yang terlalu longgar bisa memotong baris tetangga.
function inkBox(raw, page, item) {
  const kx = raw.info.width / page.width, ky = raw.info.height / page.height;
  const w = raw.info.width, h = raw.info.height, ch = raw.info.channels || 3, data = raw.data;
  const x0 = Math.max(0, Math.floor((item.x - 3) * kx));
  const x1 = Math.min(w, Math.ceil((item.right + 3) * kx));
  const y0 = Math.max(0, Math.floor((item.y - 4) * ky));
  const y1 = Math.min(h, Math.ceil((item.bottom + 4) * ky));
  if (x1 - x0 < 2 || y1 - y0 < 2) return null;
  const at = (x, y) => {
    const px = Math.min(w - 1, Math.max(0, x)), py = Math.min(h - 1, Math.max(0, y));
    const k = (py * w + px) * ch;
    return [data[k], data[k + 1], data[k + 2]];
  };
  const border = [];
  for (let x = x0; x < x1; x += 2) { border.push(at(x, y0)); border.push(at(x, y1 - 1)); }
  for (let y = y0; y < y1; y += 2) { border.push(at(x0, y), at(x1 - 1, y)); }
  const lum = p => 0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2];
  border.sort((a, b) => lum(a) - lum(b));
  const bg = border[Math.min(border.length - 1, Math.floor(border.length * 0.7))];
  const ink = (p) => Math.abs(p[0] - bg[0]) + Math.abs(p[1] - bg[1]) + Math.abs(p[2] - bg[2]) > 120;

  // Baris berisi tinta, lalu ambil pita yang memuat bagian tengah kotak teks.
  // Baris tetangga (label kecil di atas, baris berikutnya) dipisahkan oleh baris
  // kosong, jadi tidak ikut tertutup.
  const rowInk = [];
  for (let y = y0; y < y1; y++) {
    let any = false;
    for (let x = x0; x < x1 && !any; x++) if (ink(at(x, y))) any = true;
    rowInk[y - y0] = any;
  }
  const centreRow = Math.min(rowInk.length - 1, Math.max(0, Math.round(((item.y + item.bottom) / 2) * ky - y0)));
  let top = centreRow, bottom = centreRow;
  while (top > 0 && rowInk[top - 1]) top--;
  while (bottom + 1 < rowInk.length && rowInk[bottom + 1]) bottom++;
  if (!rowInk[centreRow]) {
    // Kotak kosong/tepi garis: pakai seluruh jendela sebagai cadangan.
    top = 0;
    bottom = rowInk.length - 1;
  }

  let minX = w, maxX = -1;
  for (let i = top; i <= bottom; i++) {
    if (!rowInk[i]) continue;
    const y = y0 + i;
    for (let x = x0; x < x1; x++) {
      if (!ink(at(x, y))) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
    }
  }
  if (maxX < 0) return null;
  return {
    x0: minX / kx, x1: (maxX + 1) / kx, y0: (top + y0) / ky, y1: (bottom + 1 + y0) / ky,
    paper: rgb(bg[0] / 255, bg[1] / 255, bg[2] / 255),
  };
}

// Bentuk yang ditambahkan pengguna (garis, panah, kotak, elips) digambar di
// atas teks. Koordinat model memakai piksel halaman (asal kiri-atas), sedangkan
// pdf-lib memakai titik (asal kiri-bawah), jadi sumbu Y dibalik di sini.
function drawShapes(target, page, { size, sx, sy }) {
  for (const shape of page.shapes || []) {
    if (!shape || !['line', 'arrow', 'rect', 'ellipse'].includes(shape.type)) continue;
    const color = hexToRgb(shape.color || '1c3027');
    const thickness = Math.max(0.5, Number(shape.thickness) || 2);
    const x1 = Math.min(shape.x, shape.right) * sx;
    const x2 = Math.max(shape.x, shape.right) * sx;
    const y1 = size.height - Math.max(shape.y, shape.bottom) * sy;
    const y2 = size.height - Math.min(shape.y, shape.bottom) * sy;
    const width = Math.max(0.5, x2 - x1);
    const height = Math.max(0.5, y2 - y1);
    const fill = shape.fill === true ? hexToRgb(shape.fillColor || shape.color || 'ffffff') : null;

    if (shape.type === 'line' || shape.type === 'arrow') {
      const start = { x: shape.x * sx, y: size.height - shape.y * sy };
      const end = { x: shape.right * sx, y: size.height - shape.bottom * sy };
      target.drawLine({ start, end, thickness, color });
      if (shape.type === 'arrow') {
        const angle = Math.atan2(end.y - start.y, end.x - start.x);
        const head = Math.max(6, thickness * 3.2);
        for (const side of [-1, 1]) {
          const theta = angle + side * Math.PI / 6;
          target.drawLine({
            start: { x: end.x - head * Math.cos(theta), y: end.y - head * Math.sin(theta) },
            end,
            thickness,
            color,
          });
        }
      }
      continue;
    }

    const box = {
      x: x1,
      y: y1,
      borderColor: color,
      borderWidth: thickness,
      ...(fill ? { color: fill } : {}),
    };
    if (shape.type === 'rect') target.drawRectangle({ ...box, width, height });
    else target.drawEllipse({ ...box, x: x1 + width / 2, y: y1 + height / 2, xScale: width / 2, yScale: height / 2 });
  }
}

async function drawItems(target, page, ctx) {
  const { sharp, size, sx, sy, fontFor, scanned, raw, only, invisible, atlas } = ctx;
  for (const item of page.items || []) {
    if (only && !only.has(item)) continue;
    const rows = String(item.text ?? '').split('\n').map(row => row.trim()).filter(Boolean);
    if (!rows.length && invisible) continue;
    const boxHeight = item.bottom - item.y;
    if (!(boxHeight > 0)) continue;
    const sourceText = item.before ?? item.text;
    // Kotak yang digeser pengguna menyimpan posisi aslinya di `moved`. Tinta lama
    // ditutup dan diukur pada posisi asli, sedangkan teks baru ditulis di posisi
    // sekarang; tanpa ini teks lama tertinggal di tempat lamanya.
    const origin = item.moved && Number.isFinite(item.moved.x) ? item.moved : item;
    // Halaman hasil OCR: ukuran diambil dari tinta yang benar-benar tercetak di
    // kotak itu. Kotak dari OCR sering setinggi kontrol (tombol/chip/sel), jadi
    // garis tepi kontrol dibuang lebih dulu; tanpa itu huruf bisa tampil 2-3 kali
    // lebih besar dari tetangganya.
    const core = raw && page.method !== 'Teks PDF' ? inkCore(raw, page, origin) : null;
    let size0 = Number(item.size) || 0;
    if (!(size0 > 0) && core) {
      const height = (core.y1 - core.y0) - 0.9;
      if (height > 1) size0 = positioning.inkFontSize(sourceText, height);
      if (!(size0 > 0) || size0 > boxHeight * 1.5) size0 = 0;
    }
    if (!(size0 > 0) && raw) size0 = inkSize(raw, page, origin, sourceText);
    if (!(size0 > 0)) size0 = nearestSize(page, item);
    if (!(size0 > 0)) size0 = Math.min(14, Math.max(6, boxHeight * 0.75));
    // Batas aman: huruf tidak boleh jauh lebih tinggi dari kotaknya sendiri.
    if (!item.styleEdited && page.method !== 'Teks PDF') size0 = Math.min(size0, Math.max(4, boxHeight * 1.5));

    const lineHeight = rows.length > 1 ? boxHeight / rows.length : boxHeight;
    // Bila kotak OCR memuat bingkai kontrol, tinta lama cukup diukur dari isinya
    // supaya bingkai tombol/chip tidak ikut terhapus.
    const framed = core && (core.y0 - origin.y > 1.5 || origin.bottom - core.y1 > 1.5 ||
      core.x0 - origin.x > 1.5 || origin.right - core.x1 > 1.5);
    const ink = framed ? core : raw ? inkBox(raw, page, origin) : null;
    const box = raw ? samplePair(raw, {
      x0: origin.x * (raw.info.width / page.width), x1: origin.right * (raw.info.width / page.width),
      y0: origin.y * (raw.info.height / page.height), y1: origin.bottom * (raw.info.height / page.height),
    }) : null;

    // Tutup tinta lama hanya untuk baris yang benar-benar ditulis ulang. Teks
    // transparan tidak menutup apa pun: ia hanya lapisan pencarian.
    if ((!scanned || ctx.masks?.has(item)) && !invisible) {
      const cover = ink || {
        x0: Math.max(0, origin.x - COVER_PAD_X), x1: Math.min(page.width, origin.right + COVER_PAD_X),
        y0: Math.max(0, origin.y - COVER_PAD_TOP), y1: Math.min(page.height, origin.bottom + COVER_PAD_BOTTOM),
      };
      const padX = 1.1, padY = 0.9;
      const x0 = Math.max(0, cover.x0 - padX) * sx;
      const x1 = Math.min(page.width, cover.x1 + padX) * sx;
      const top = Math.max(0, cover.y0 - padY) * sy;
      const bottom = Math.min(page.height, cover.y1 + padY) * sy;
      target.drawRectangle({
        x: x0, y: size.height - bottom,
        width: Math.max(0.5, x1 - x0), height: Math.max(0.5, bottom - top),
        color: ink ? ink.paper : box ? box.paper : PAPER_WHITE,
      });
    }

    // Garis alas teks: ujung bawah tinta bila ada, kalau tidak kotak teks.
    // Kotak yang digeser ditulis mengikuti kotak barunya, bukan tinta lama,
    // supaya hasilnya sama dengan yang terlihat di kanvas.
    const moved = origin !== item;
    const inkTop = ink && !moved ? ink.y0 : item.y;
    const inkBottomBox = ink && !moved ? ink.y1 : item.bottom;

    for (let row = 0; row < rows.length; row++) {
      const text = rows[row];
      const bold = item.bold === true || Number(item.weight) >= 600;
      const style = (bold ? 'b' : '') + (item.italic ? 'i' : '');
      const parts = await fontFor(item, style, text);
      let point = rows.length > 1 ? Math.min(size0, lineHeight * 0.86) : size0;

      // Kotak memanjang ke kanan (arah baca LTR): ukuran huruf tidak dikurangi
      // hanya karena teks lebih panjang dari kotak aslinya. Ukuran baru turun
      // bila teks benar-benar melewati tepi kanan halaman.
      point *= sy;
      const width = parts.reduce((sum, part) => sum + part.font.widthOfTextAtSize(part.text, point), 0);
      const edge = Math.max(4, size.width - item.x * sx - 2);
      if (width > edge) {
        point = Math.max(4, point * (edge / width));
      }

      const rowTop = inkTop + lineHeight * row;
      const rowBottom = rows.length > 1 ? rowTop + lineHeight : inkBottomBox;
      const baseline = Number.isFinite(item.baseline) && rows.length === 1
        ? item.baseline + item.y - origin.y
        : rowBottom - (hasDescender(sourceText) ? 0.212 : 0.045) * point / sy;
      const color = box && box.ink ? rgb(box.ink[0] / 255, box.ink[1] / 255, box.ink[2] / 255) : hexToRgb(item.color);

      // Halaman hasil pindai: bila semua huruf yang dibutuhkan punya contoh di
      // halaman, teks pengganti disusun dari potongan piksel aslinya supaya bentuk
      // dan tebalnya sama. Selain itu pakai font PDF biasa (lihat GLYPH_MIN_CAP).
      let patched = false;
      if (!invisible && atlas && !moved && !item.styleEdited && rows.length === 1) {
        const metrics = atlas.metrics.get(item);
        if (process.env.LEMBAR_DEBUG_GLYPH) console.log('GLYPH', JSON.stringify(text), 'atlas', atlas.stats.glyphs, 'metrics', JSON.stringify(metrics), 'capMin', GLYPH_MIN_CAP);
        if (metrics && metrics.capPx >= GLYPH_MIN_CAP && metrics.baselinePt > 0) {
          const patch = glyphs.compose(atlas, text, {
            heightPx: metrics.capPx, weight: metrics.weight, own: atlas.own.get(item),
            ink: box && box.ink ? box.ink : hexTuple(item.color),
            colour: box && box.ink ? box.ink : hexTuple(item.color),
          });
          if (process.env.LEMBAR_DEBUG_GLYPH) console.log('GLYPH patch', patch && (patch.missing ? 'missing ' + patch.missing.join('') : patch.width + 'x' + patch.height));
          if (patch && !patch.missing) {
            const image = await target.doc.embedPng(await sharp(patch.rgba, {
              raw: { width: patch.width, height: patch.height, channels: 4 },
            }).png().toBuffer());
            const kx = raw.info.width / page.width, ky = raw.info.height / page.height;
            // Potongan huruf berasal dari raster yang sama dengan latar, jadi
            // ditempel tanpa penskalaan: 1 px raster = 1/ky pt. Satu-satunya acuan
            // adalah garis alas baris aslinya.
            const fit = Math.min(1, edge / (patch.width / kx * sx));
            const imageW = patch.width / kx * sx * fit;
            const imageH = patch.height / ky * sy * fit;
            const topAt = size.height - (metrics.baselinePt - patch.baselineRow / ky * fit) * sy;
            target.drawImage(image, { x: item.x * sx, y: topAt - imageH, width: imageW, height: imageH });
            patched = true;
          }
        }
      }

      let x = item.x * sx;
      for (const { text: part, font } of parts) {
        target.drawText(part, { x, y: size.height - baseline * sy, size: point, font, color,
          opacity: invisible || patched ? 0 : undefined });
        x += font.widthOfTextAtSize(part, point);
      }
    }
  }
}

async function pdfExport(doc, deps, dataDir, pageNumber) {
  return buildPdf(doc, deps, dataDir, pageNumber);
}

module.exports = { pdfExport };



