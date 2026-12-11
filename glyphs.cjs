'use strict';

// Atlas huruf dari raster halaman (dipakai halaman hasil pindai/gambar).
//
// Halaman scan tidak punya font asli: yang tersimpan hanya piksel. Kalau pengguna
// mengoreksi teks, menulis ulang dengan font bawaan PDF membuat baris itu terlihat
// berbeda (bentuk huruf, berat, anti-aliasing). Karena itu huruf untuk teks
// pengganti dipotong langsung dari halaman aslinya: bentuk dan tebalnya sama
// karena memang piksel yang sama, lalu disusun ulang sesuai teks baru.
//
// Batasannya: hanya huruf yang benar-benar muncul di halaman yang tersedia. Bila
// ada satu saja huruf yang tidak ada contohnya, penyusunan gagal dan pemanggil
// memakai font vektor seperti sebelumnya.

const BORDER_SHARE = 0.7; // baris/kolom yang hampir penuh tinta = bingkai kontrol

function pixelReader(raw, x0, y0) {
  const { data, info } = raw;
  const w = info.width, ch = info.channels || 3;
  return (x, y) => {
    const px = Math.min(w - 1, Math.max(0, x));
    const py = Math.min(info.height - 1, Math.max(0, y));
    const k = (py * w + px) * ch;
    return [data[k], data[k + 1], data[k + 2]];
  };
}

function median(values) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

// Terang-gelap sebuah warna (0..255). Dipakai untuk memutuskan apakah tinta lebih
// gelap atau lebih terang daripada kertas di sekitarnya.
function luminance(pixel) {
  return 0.2126 * pixel[0] + 0.7152 * pixel[1] + 0.0722 * pixel[2];
}

// Kotak OCR sering setinggi kontrol (tombol, chip, sel). Bingkai kontrol bukan
// huruf, jadi baris/kolom yang hampir penuh tinta dibuang sebelum huruf dipotong.
function readBox(raw, x0, y0, x1, y1) {
  const w = x1 - x0, h = y1 - y0;
  if (w < 4 || h < 4) return null;
  const at = pixelReader(raw, x0, y0);
  const border = [];
  for (let x = 0; x < w; x += 2) { border.push(at(x0 + x, y0 - 1), at(x0 + x, y1)); }
  for (let y = 0; y < h; y += 2) { border.push(at(x0 - 1, y0 + y), at(x1, y0 + y)); }
  if (border.length < 4) return null;
  const paper = [0, 1, 2].map(i => median(border.map(p => p[i])));
  const dist = p => Math.abs(p[0] - paper[0]) + Math.abs(p[1] - paper[1]) + Math.abs(p[2] - paper[2]);
  let contrast = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const d = dist(at(x0 + x, y0 + y));
    if (d > contrast) contrast = d;
  }
  if (contrast < 60) return null;
  const threshold = Math.max(50, contrast * 0.34);
  const mask = new Uint8Array(w * h);
  const delta = new Uint16Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const d = dist(at(x0 + x, y0 + y));
    delta[y * w + x] = d;
    mask[y * w + x] = d >= threshold ? 1 : 0;
  }
  const rowInk = new Array(h).fill(0), colInk = new Array(w).fill(0);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!mask[y * w + x]) continue;
    rowInk[y]++; colInk[x]++;
  }
  // Buang bingkai: kolom/baris yang tinta-nya menutupi hampir seluruh sisi.
  for (let x = 0; x < w; x++) if (colInk[x] >= h * BORDER_SHARE) for (let y = 0; y < h; y++) mask[y * w + x] = 0;
  for (let y = 0; y < h; y++) if (rowInk[y] >= w * BORDER_SHARE) for (let x = 0; x < w; x++) mask[y * w + x] = 0;
  // Kontras inti = piksel tinta paling pekat yang tersisa setelah bingkai dibuang.
  // Tingkat tutupan huruf dihitung dari angka ini, bukan dari ambang masuknya
  // piksel: memakai ambang membuat tepi anti-aliasing ikut menjadi pekat penuh
  // sehingga teks susunan tampak lebih tebal daripada aslinya.
  let core = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i] && delta[i] > core) core = delta[i];
  if (core < 40) core = contrast;
  return { x0, y0, w, h, paper, contrast, core, threshold, mask, delta, at };
}

function inkOfRow(box, y, a, b) {
  let n = 0;
  for (let x = a; x <= b; x++) if (box.mask[y * box.w + x]) n++;
  return n;
}

// Kolom yang berisi tinta, digabung bila jaraknya hanya 1 px (anti-aliasing).
function columnRuns(box) {
  const { w, h, mask } = box;
  const found = [];
  let start = -1;
  for (let x = 0; x < w; x++) {
    let any = false;
    for (let y = 0; y < h && !any; y++) if (mask[y * w + x]) any = true;
    if (any) { if (start < 0) start = x; }
    else if (start >= 0) { found.push([start, x - 1]); start = -1; }
  }
  if (start >= 0) found.push([start, w - 1]);
  const merged = [];
  for (const run of found) {
    const last = merged[merged.length - 1];
    if (last && run[0] - last[1] <= 1) last[1] = run[1];
    else merged.push([run[0], run[1]]);
  }
  return merged;
}

// Kolom dengan tinta paling sedikit di dalam gugus: dipakai untuk memotong gugus
// huruf yang saling menempel.
function valley(box, from, to) {
  let best = Math.round((from + to) / 2), bestInk = Infinity;
  for (let x = from + 1; x < to; x++) {
    let n = 0;
    for (let y = 0; y < box.h; y++) if (box.mask[y * box.w + x]) n++;
    if (n < bestInk) { bestInk = n; best = x; }
  }
  return best;
}

// Lebar maju huruf Helvetica (per 1000 unit em). Dipakai hanya untuk menebak
// pembagian huruf pada gugus kolom yang saling menempel, bukan untuk menggambar.
const HELV = {
  ' ': 278, '!': 278, '"': 355, '#': 556, $: 556, '%': 889, '&': 667, "'": 191, '(': 333, ')': 333, '*': 389, '+': 584, ',': 278, '-': 333, '.': 278, '/': 278,
  ':': 278, ';': 278, '<': 584, '=': 584, '>': 584, '?': 556, '@': 1015,
  A: 667, B: 667, C: 722, D: 722, E: 667, F: 611, G: 778, H: 722, I: 278, J: 500, K: 667, L: 556, M: 833, N: 722, O: 778, P: 667, Q: 778, R: 722, S: 667, T: 611, U: 722, V: 667, W: 944, X: 667, Y: 667, Z: 611,
  '[': 278, '\\': 278, ']': 278, '^': 469, _: 556, '`': 333,
  a: 556, b: 556, c: 500, d: 556, e: 556, f: 278, g: 556, h: 556, i: 222, j: 222, k: 500, l: 222, m: 833, n: 556, o: 556, p: 556, q: 556, r: 333, s: 500, t: 278, u: 556, v: 500, w: 722, x: 500, y: 500, z: 500,
  '{': 334, '|': 260, '}': 334, '~': 584,
};
const charWidth = char => HELV[char] || 556;

// Bagi gugus kolom menjadi tepat `count` sel huruf.
//
// Pembagian dilakukan dengan pencocokan global: setiap gugus menerima potongan
// huruf yang berurutan, dan biayanya adalah selisih antara lebar gugus dengan
// perkiraan lebar huruf-huruf itu. Ini menangani huruf yang saling menempel
// (satu gugus berisi 2-3 huruf) sekaligus derau berupa serpihan kecil.
function cellSlices(box, runs, chars) {
  const count = chars.length;
  if (!runs.length || !count) return null;
  // Satu gugus selebar satu huruf: pembagian satu-satu (kasus paling umum).
  if (runs.length === count) return runs.map(([a, b]) => ({ a, b, split: false }));

  const widths = chars.map(charWidth);
  const runW = runs.map(([a, b]) => b - a + 1);
  const totalChar = widths.reduce((n, w) => n + w, 0);
  const totalRun = runW.reduce((n, w) => n + w, 0);
  if (!(totalChar > 0) || !(totalRun > 0)) return null;
  const scale = totalRun / totalChar;

  const prefix = [0];
  for (const w of widths) prefix.push(prefix[prefix.length - 1] + w);
  const cost = (run, i0, i1) => {
    if (i1 <= i0) return runW[run] * 1.2; // gugus tanpa huruf: derau
    const expected = (prefix[i1] - prefix[i0]) * scale;
    const diff = expected - runW[run];
    const n = i1 - i0;
    return (diff * diff) / Math.max(1, runW[run]) + (n > 1 ? (n - 1) * 0.35 : 0);
  };

  const n = count, m = runs.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(Infinity));
  const back = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(-1));
  dp[0][0] = 0;
  for (let j = 1; j <= m; j++) {
    for (let i = 0; i <= n; i++) {
      for (let k = 0; k <= i; k++) {
        if (dp[j - 1][k] === Infinity) continue;
        const value = dp[j - 1][k] + cost(j - 1, k, i);
        if (value < dp[j][i]) { dp[j][i] = value; back[j][i] = k; }
      }
    }
  }
  if (dp[m][n] === Infinity) return null;

  const bounds = [];
  for (let j = m, i = n; j > 0; j--) {
    const k = back[j][i];
    if (k < 0) return null;
    bounds.unshift({ run: runs[j - 1], from: k, to: i });
    i = k;
  }

  const cells = [];
  for (const item of bounds) {
    const count2 = item.to - item.from;
    const [a, b] = item.run;
    if (count2 <= 0) continue;
    if (count2 === 1) { cells.push({ a, b, split: false }); continue; }
    // Lebih dari satu huruf dalam satu gugus: potong di lembah tinta terdekat.
    let start = a;
    for (let k = 0; k < count2; k++) {
      if (k === count2 - 1) { cells.push({ a: start, b, split: true }); break; }
      const want = (prefix[item.from + k + 1] - prefix[item.from]) / (prefix[item.to] - prefix[item.from]);
      const target = Math.round(start + (b - start) * want);
      const cut = valley(box, start + 1, Math.min(b - 1, Math.max(start + 1, target + 2)));
      cells.push({ a: start, b: cut, split: true });
      start = cut + 1;
    }
  }
  return cells.length === count ? cells : null;
}

function verticalExtent(box, a, b) {
  let top = -1, bottom = -1;
  for (let y = 0; y < box.h; y++) {
    if (!inkOfRow(box, y, a, b)) continue;
    if (top < 0) top = y;
    bottom = y;
  }
  return top < 0 ? null : { top, bottom };
}

// Potong satu huruf beserta 1 px tepi (anti-aliasing) dan simpan alpha-nya.
function sliceGlyph(box, a, b) {
  const extent = verticalExtent(box, a, b);
  if (!extent) return null;
  const { w, h, delta, core } = box;
  const x0 = Math.max(0, a - 1), x1 = Math.min(w - 1, b + 1);
  const y0 = Math.max(0, extent.top - 1), y1 = Math.min(h - 1, extent.bottom + 1);
  const gw = x1 - x0 + 1, gh = y1 - y0 + 1;
  const rgba = Buffer.alloc(gw * gh * 4);
  const colour = [0, 0, 0];
  const scale = core || box.threshold;
  let solid = 0;
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
    const k = (y0 + y) * w + (x0 + x);
    const o = (y * gw + x) * 4;
    const pixel = box.at(box.x0 + x0 + x, box.y0 + y0 + y);
    const alpha = Math.min(255, Math.round(255 * Math.min(1, delta[k] / scale)));
    rgba[o] = pixel[0]; rgba[o + 1] = pixel[1]; rgba[o + 2] = pixel[2]; rgba[o + 3] = alpha;
    if (alpha >= 160) { colour[0] += pixel[0]; colour[1] += pixel[1]; colour[2] += pixel[2]; solid++; }
  }
  return {
    w: gw, h: gh, rgba, contrast: box.contrast,
    // Warna tinta rata-rata: dipakai untuk menolak contoh huruf dari bagian
    // halaman yang tintanya lain (mis. huruf putih di tombol berwarna). Yang
    // dibandingkan adalah arah gelap/terangnya terhadap kertas setempat, bukan
    // warna mutlaknya: rata-rata piksel huruf kecil selalu lebih abu-abu daripada
    // warna huruf sebenarnya karena anti-aliasing.
    ink: solid ? colour.map(value => Math.round(value / solid)) : null,
    paper: box.paper,
    padTop: extent.top - y0,
    padBottom: y1 - extent.bottom,
    leftInk: a - x0,
    rightInk: x1 - b,
    above: 0, below: 0,                                        // diisi setelah garis alas diketahui
    inkTop: extent.top, inkBottom: extent.bottom,
  };
}

// Periksa apakah bentuk huruf masuk akal untuk huruf yang diklaim. Batas huruf
// hasil OCR pada teks rapat kadang bergeser satu huruf, sehingga "b" bisa berisi
// potongan "9". Profil vertikal (naik/turun dari garis alas) cukup untuk menolak
// kasus seperti itu: "b" tidak turun di bawah garis alas, "9" tidak naik setinggi
// huruf kapital.
const X_HEIGHT = 'acemnorsuvwxz';
const ASCENDER = 'bdfhklti0123456789ABCDEFGHIJKLMNOPRSTUVWXYZ';
const DESCENDER = 'gjpqy';
const DOT_BELOW = 'j';
function profileOk(char, above, below, cap) {
  // Toleransi 1 px: anti-aliasing sering menambah satu baris tinta tipis di luar
  // garis alas, dan itu bukan tanda huruf yang salah.
  if (X_HEIGHT.includes(char)) return below <= 1 && above <= cap * 0.92;
  if (DESCENDER.includes(char)) return below >= Math.max(1, cap * 0.06) && above <= cap * 1.02;
  if (DOT_BELOW.includes(char)) return below >= Math.max(1, cap * 0.06) && above >= cap * 0.5;
  if (ASCENDER.includes(char)) return below <= 1 && above >= cap * 0.62;
  return true;
}

// Tinggi yang seharusnya dimiliki sebuah huruf relatif terhadap tinggi huruf
// kapital barisnya. Dipakai untuk menyeragamkan ukuran huruf yang dipinjam dari
// baris lain: tanpa ini, huruf "a" dari baris kecil yang diperbesar bisa tampil
// lebih tinggi daripada "n" di sebelahnya.
function heightRatio(char, ratios) {
  if (!ratios) return 0;
  if (/[A-Z0-9]/.test(char)) return ratios.asc;
  if ('bdfhkltij'.includes(char)) return ratios.asc;
  if (X_HEIGHT.includes(char)) return ratios.x;
  return 0;
}

// Huruf dari baris yang teksnya tidak masuk akal (mis. "‑8bs7a7" untuk angka
// "8.571,47") tidak bisa dipercaya: batas huruf di baris begitu bergeser, sehingga
// potongan yang disebut "b" sebenarnya bagian angka "9". Sampel seperti itu dibuang
// sebelum pemilihan bentuk mayoritas, supaya huruf asli dari baris lain menang.
function sourcePlausible(char, text) {
  const digits = /\d/.test(text);
  if (/[0-9]/.test(char)) return digits;
  if (/[A-Za-z]/.test(char)) return !digits;
  return true;
}

// Tanda bentuk huruf: alpha dinormalkan ke kotak 10x12 tanpa peduli ukuran.
const SIG_W = 10, SIG_H = 12;
function signature(glyph) {
  const x0 = Math.round(glyph.leftInk), x1 = glyph.w - 1 - Math.round(glyph.rightInk || 0);
  const y0 = Math.round(glyph.padTop), y1 = glyph.h - 1 - Math.round(glyph.padBottom || 0);
  const bw = Math.max(1, x1 - x0), bh = Math.max(1, y1 - y0);
  const out = new Float32Array(SIG_W * SIG_H);
  for (let gy = 0; gy < SIG_H; gy++) {
    for (let gx = 0; gx < SIG_W; gx++) {
      const sx = x0 + Math.min(bw - 1, Math.floor(bw * (gx + 0.5) / SIG_W));
      const sy = y0 + Math.min(bh - 1, Math.floor(bh * (gy + 0.5) / SIG_H));
      if (sx < 0 || sy < 0 || sx >= glyph.w || sy >= glyph.h) continue;
      out[gy * SIG_W + gx] = glyph.rgba[(sy * glyph.w + sx) * 4 + 3] / 255;
    }
  }
  return out;
}

function similarity(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return 1 - sum / a.length;
}

// Buang contoh huruf yang bentuknya menyimpang dari mayoritas. Pembaca OCR pada
// teks rapat kadang menggeser batas huruf, sehingga satu huruf bisa terpotong dari
// huruf tetangganya (mis. "b" yang sebenarnya "9"). Karena halaman yang sama
// memberi banyak contoh, bentuk yang paling banyak muncul dipakai sebagai acuan.
const CONSENSUS = 0.78;
function keepConsensus(samples) {
  const byChar = new Map();
  for (const sample of samples) {
    if (!byChar.has(sample.char)) byChar.set(sample.char, []);
    byChar.get(sample.char).push(sample);
  }
  const kept = [];
  for (const [char, list] of byChar) {
    // Satu-dua contoh tidak cukup untuk dipercaya: batas huruf dari OCR bisa
    // bergeser dan menghasilkan huruf yang salah (mis. "b" yang berisi "9").
    // Huruf seperti itu dibiarkan tidak tersedia, dan kalimat yang membutuhkannya
    // ditulis dengan font PDF biasa.
    if (list.length < 3) continue;
    const sigs = list.map(s => signature(s.glyph));
    let best = 0, bestScore = -Infinity;
    for (let i = 0; i < list.length; i++) {
      let score = 0;
      for (let j = 0; j < list.length; j++) score += similarity(sigs[i], sigs[j]);
      if (score > bestScore) { bestScore = score; best = i; }
    }
    for (let i = 0; i < list.length; i++) {
      if (similarity(sigs[best], sigs[i]) >= CONSENSUS) kept.push(list[i]);
    }
  }
  return kept;
}

// Berat huruf diukur dari kerapatan tinta, bukan dari penanda OCR: pembaca OCR
// sering menandai hampir semua baris sebagai tebal, sehingga penanda itu tidak
// bisa dipakai untuk memilih contoh huruf.
function weightOf(box, cells) {
  let ink = 0, area = 0;
  for (const cell of cells) {
    const a = Array.isArray(cell) ? cell[0] : cell.a;
    const b = Array.isArray(cell) ? cell[1] : cell.b;
    const extent = verticalExtent(box, a, b);
    if (!extent) continue;
    const w = b - a + 1, h = extent.bottom - extent.top + 1;
    area += w * h;
    for (let y = extent.top; y <= extent.bottom; y++) for (let x = a; x <= b; x++) {
      if (box.mask[y * box.w + x]) ink++;
    }
  }
  return area > 0 ? ink / area : 0;
}

// Garis alas baris: dasar tinta mayoritas huruf. Huruf berekor (g, y) tidak ikut
// menentukan supaya garis alas tidak turun.
function baselineOf(box, runs) {
  const rows = [];
  for (const run of runs) {
    const extent = verticalExtent(box, run[0], run[1]);
    if (!extent) continue;
    rows.push({ bottom: extent.bottom, ink: (extent.bottom - extent.top + 1) * (run[1] - run[0] + 1) });
  }
  if (!rows.length) return -1;
  rows.sort((p, q) => p.bottom - q.bottom);
  const total = rows.reduce((n, r) => n + r.ink, 0);
  let acc = 0;
  for (const row of rows) { acc += row.ink; if (acc >= total / 2) return row.bottom; }
  return rows[rows.length - 1].bottom;
}

// Bangun atlas dari semua kotak teks pada satu halaman. Kunci `buckets` adalah
// tinggi huruf kapital pada raster, dipakai untuk memilih contoh yang ukurannya
// paling dekat dengan baris yang dikoreksi.
function buildAtlas(raw, page) {
  const kx = raw.info.width / page.width, ky = raw.info.height / page.height;
  const buckets = new Map();
  const stats = { items: 0, boxes: 0, matched: 0, glyphs: 0, skipped: {} };
  let paper = [255, 255, 255];
  const papers = [];
  const skip = reason => { stats.skipped[reason] = (stats.skipped[reason] || 0) + 1; };
  const samples = [];
  const metrics = new Map();
  if (page.method === 'Teks PDF') return { buckets, paper, stats, metrics, kx, ky, ratios: { asc: 1, x: 0.78 } };
  for (const item of page.items || []) {
    stats.items++;
    // Teks yang terlihat di raster adalah teks *sebelum* dikoreksi. Tanpa memakai
    // teks lama, huruf tidak bisa dipetakan ke tinta dan hasil susunannya kacau.
    const source = item.edited && typeof item.before === 'string' ? item.before : item.text;
    const rect = item.moved && Number.isFinite(item.moved.x) ? item.moved : item;
    const text = String(source ?? '');
    if (!text || text.includes('\n')) { skip('multi/empty'); continue; }
    const chars = [...text.replace(/\s+/g, '')];
    if (!chars.length || chars.length > 80) { skip('length'); continue; }
    if (!(rect.right > rect.x) || !(rect.bottom > rect.y)) { skip('geometry'); continue; }
    const x0 = Math.max(0, Math.floor(rect.x * kx) - 1);
    const x1 = Math.min(raw.info.width, Math.ceil(rect.right * kx) + 1);
    const y0 = Math.max(0, Math.floor(rect.y * ky) - 1);
    const y1 = Math.min(raw.info.height, Math.ceil(rect.bottom * ky) + 1);
    const box = readBox(raw, x0, y0, x1, y1);
    if (!box) { skip('contrast'); continue; }
    stats.boxes++;
    papers.push(box.paper);
    const runs = columnRuns(box);
    if (!runs.length) { skip('no ink'); continue; }
    const cells = cellSlices(box, runs, chars);
    if (!cells) { skip('segment'); continue; }
    stats.matched++;

    // Garis alas baris = dasar tinta mayoritas huruf; huruf berekor (g, y) tidak
    // ikut menentukan supaya garis alas tidak turun.
    const baseline = baselineOf(box, runs);
    if (baseline < 0) { skip('no ink'); continue; }
    let inkTop = box.h;
    for (const cell of cells) {
      const extent = verticalExtent(box, cell.a, cell.b);
      if (extent && extent.top < inkTop) inkTop = extent.top;
    }
    const capHeight = Math.max(3, baseline - inkTop);
    const bucket = Math.max(4, Math.round(capHeight));
    const weight = weightOf(box, cells);
    // Garis alas dalam satuan halaman (pt): dipakai untuk menempelkan teks susunan
    // huruf tepat di garis alas baris aslinya.
    metrics.set(item, { capPx: capHeight, weight, baselinePt: (y0 + baseline) / ky });

    if (Number.isFinite(item.conf) && item.conf < 75) continue;
    for (let i = 0; i < chars.length; i++) {
      if (!sourcePlausible(chars[i], text)) { skip('sumber'); continue; }
      const cell = cells[i];
      const glyph = sliceGlyph(box, cell.a, cell.b);
      if (!glyph || glyph.h < 3) continue;
      glyph.above = baseline - glyph.inkTop;
      glyph.below = glyph.inkBottom - baseline;
      // Lebar maju = lebar tinta + jarak ke huruf berikutnya. Jarak diambil dari
      // baris sumber; bila sel dipecah, jaraknya tidak bisa dipercaya sehingga
      // dipakai jarak bawaan supaya huruf tidak saling menimpa.
      const inkW = cell.b - cell.a + 1;
      let gap;
      if (!cell.split && i + 1 < cells.length) gap = cells[i + 1].a - cell.b - 1;
      if (!(gap >= 0) || gap > capHeight) gap = Math.max(1, Math.round(capHeight * 0.16));
      glyph.advance = inkW + gap;
      glyph.inkW = inkW;
      glyph.weight = weight;
      glyph.bucket = bucket;
      glyph.split = cell.split;
      glyph.from = { text: String(source), index: i, split: cell.split };
      // Huruf harus menyentuh garis alas: tinta yang seluruhnya melayang di atas
      // garis alas berarti garis alas baris itu salah diukur, dan ukuran hurufnya
      // juga tidak bisa dipercaya.
      if (!(glyph.above > 1) || glyph.below < -1 || glyph.above > bucket * 1.25) { skip('geometri'); continue; }
      if (!profileOk(chars[i], glyph.above, glyph.below, capHeight)) { skip('profil'); continue; }
      samples.push({ char: chars[i], bucket, glyph, item });
    }
  }

  // Tinggi khas huruf pada halaman ini relatif terhadap tinggi barisnya: huruf
  // kapital/ascender hampir setinggi baris, huruf x-height sekitar 0,8-nya. Angka
  // ini dipakai untuk menyeragamkan tinggi huruf yang dipinjam antar ukuran.
  const ascRatios = [], xRatios = [];
  for (const sample of samples) {
    const r = sample.glyph.above / sample.bucket;
    if (X_HEIGHT.includes(sample.char)) xRatios.push(r);
    else if (/[A-Z0-9]/.test(sample.char) || 'bdfhkltij'.includes(sample.char)) ascRatios.push(r);
  }
  const ratios = {
    asc: ascRatios.length ? median(ascRatios) : 1,
    x: xRatios.length ? median(xRatios) : 0.78,
  };

  // Saring contoh yang bentuknya menyimpang, lalu pilih satu contoh per huruf per
  // ukuran untuk dipakai saat menyusun teks.
  const kept = keepConsensus(samples);
  stats.samples = samples.length;
  stats.kept = kept.length;
  // Warna kertas halaman = median dari kertas tiap kotak. Zona gelap (pita/chip)
  // tidak mendominasi karena tiap kotak menyumbang satu suara.
  if (papers.length) paper = [0, 1, 2].map(i => median(papers.map(p => p[i])));
  // Huruf milik baris itu sendiri disimpan terpisah: bentuk, ukuran, dan
  // anti-aliasing-nya paling cocok dengan baris yang sedang dikoreksi, sehingga
  // selalu dipakai lebih dulu sebelum meminjam dari baris lain. Penyaringan
  // konsensus tidak dipakai di sini — pembagian huruf di baris itu sendiri sudah
  // diperiksa lewat profil vertikal, dan bentuknya memang berbeda ukuran.
  const own = new Map();
  for (const sample of samples) {
    if (!own.has(sample.item)) own.set(sample.item, new Map());
    const mine = own.get(sample.item);
    const prevOwn = mine.get(sample.char);
    if (!prevOwn || (sample.glyph.above + sample.glyph.below) > (prevOwn.above + prevOwn.below)) mine.set(sample.char, sample.glyph);
  }
  for (const sample of kept) {
    stats.glyphs++;
    if (!buckets.has(sample.bucket)) buckets.set(sample.bucket, new Map());
    const store = buckets.get(sample.bucket);
    const prev = store.get(sample.char);
    const score = g => g.above + g.below + g.contrast * 0.4 - (g.split ? 25 : 0);
    if (!prev || score(sample.glyph) > score(prev)) store.set(sample.char, sample.glyph);
  }
  return { buckets, paper, stats, metrics, own, kx, ky, ratios };
}

// Perbesar/perkecil bitmap huruf untuk menyamakan ukuran. Saat memperbesar dipakai
// piksel terdekat: interpolasi memudarkan guratan tipis (satu piksel menjadi
// seperempat pekat) sehingga teks susunan tampak pucat dibanding tetangganya. Saat
// memperkecil dipakai rata-rata 2x2 agar tepi huruf tidak bergerigi.
function scaleGlyph(glyph, factor) {
  if (!(Math.abs(factor - 1) > 0.08)) return glyph;
  const w = Math.max(1, Math.round(glyph.w * factor));
  const h = Math.max(1, Math.round(glyph.h * factor));
  const rgba = Buffer.alloc(w * h * 4);
  if (factor > 1) {
    // Guratan yang diperbesar menjadi lebih banyak piksel tetapi tetap setipis
    // aslinya, sehingga tampak lebih pucat. Alpha dinaikkan sebanding akar faktor
    // supaya berat tintanya kembali seperti huruf di sebelahnya.
    const boost = Math.min(1.8, Math.sqrt(factor));
    for (let y = 0; y < h; y++) {
      const sy = Math.min(glyph.h - 1, Math.max(0, Math.round((y + 0.5) / factor - 0.5)));
      for (let x = 0; x < w; x++) {
        const sx = Math.min(glyph.w - 1, Math.max(0, Math.round((x + 0.5) / factor - 0.5)));
        const s = (sy * glyph.w + sx) * 4, o = (y * w + x) * 4;
        rgba[o] = glyph.rgba[s]; rgba[o + 1] = glyph.rgba[s + 1];
        rgba[o + 2] = glyph.rgba[s + 2];
        rgba[o + 3] = Math.min(255, Math.round(glyph.rgba[s + 3] * boost));
      }
    }
  } else {
    const sample = (x, y, out) => {
      const cx = Math.min(glyph.w - 1, Math.max(0, x));
      const cy = Math.min(glyph.h - 1, Math.max(0, y));
      const k = (cy * glyph.w + cx) * 4;
      const a = glyph.rgba[k + 3];
      out[0] += glyph.rgba[k] * a; out[1] += glyph.rgba[k + 1] * a;
      out[2] += glyph.rgba[k + 2] * a; out[3] += a;
    };
    const acc = [0, 0, 0, 0];
    const fx = glyph.w / w, fy = glyph.h / h;
    for (let y = 0; y < h; y++) {
      const y0 = Math.floor((y + 0.5) * fy - 0.5);
      for (let x = 0; x < w; x++) {
        const x0 = Math.floor((x + 0.5) * fx - 0.5);
        acc[0] = acc[1] = acc[2] = acc[3] = 0;
        sample(x0, y0, acc); sample(x0 + 1, y0, acc);
        sample(x0, y0 + 1, acc); sample(x0 + 1, y0 + 1, acc);
        const o = (y * w + x) * 4;
        if (acc[3] > 0) {
          // Kembalikan dari premultiply; alpha disimpan terpisah agar tepi halus.
          rgba[o] = Math.round(acc[0] / acc[3]);
          rgba[o + 1] = Math.round(acc[1] / acc[3]);
          rgba[o + 2] = Math.round(acc[2] / acc[3]);
        }
        rgba[o + 3] = Math.round(acc[3] / 4);
      }
    }
  }
  return {
    ...glyph, w, h, rgba,
    advance: Math.max(1, Math.round((glyph.advance || glyph.w) * factor)),
    inkW: Math.round((glyph.inkW || glyph.w) * factor),
    padTop: glyph.padTop * factor,
    padBottom: (glyph.padBottom || 0) * factor,
    leftInk: glyph.leftInk * factor,
    rightInk: (glyph.rightInk || 0) * factor,
    above: glyph.above * factor,
    below: glyph.below * factor,
  };
}

// Pilih contoh huruf terbaik: ukuran dan berat paling dekat, arah tinta sama,
// lalu yang tidak dipecah. Contoh yang harus diperbesar/diperkecil berlebihan
// ditolak, karena hasilnya tampak kabur dibanding huruf di sebelahnya — lebih baik
// baris itu memakai font PDF biasa.
const MAX_UPSCALE = 1.7, MAX_DOWNSCALE = 0.55;
function pickGlyph(atlas, char, wantBucket, wantWeight, wantInk) {
  let best = null, bestScore = Infinity;
  // Jendela ukuran: contoh dari baris lain boleh dipinjam selama masih bisa
  // diskalakan dalam batas wajar (lihat MAX_UPSCALE).
  const maxDelta = Math.max(5, Math.round(wantBucket * 0.95));
  // Arah tinta yang diinginkan ditentukan dari warna huruf target dibanding kertas
  // halaman, bukan dari warna tinta mutlak (lihat catatan di sliceGlyph).
  const pagePaper = atlas.paper || [255, 255, 255];
  const wantDark = wantInk ? luminance(wantInk) < luminance(pagePaper) : null;
  const ratio = heightRatio(char, atlas.ratios);
  const wantAbove = ratio > 0 ? wantBucket * ratio : 0;
  for (const [bucket, store] of atlas.buckets) {
    const glyph = store.get(char);
    if (!glyph) continue;
    if (Math.abs(bucket - wantBucket) > maxDelta) continue;
    let scale = 0;
    if (wantAbove > 1 && glyph.above > 1) {
      scale = wantAbove / glyph.above;
      if (scale > MAX_UPSCALE || scale < MAX_DOWNSCALE) continue;
    }
    if (wantDark !== null && glyph.ink) {
      const glyphDark = luminance(glyph.ink) < luminance(glyph.paper || pagePaper);
      if (glyphDark !== wantDark) continue;
    }
    const score = Math.abs(bucket - wantBucket) * 3
      + Math.abs(scale - 1) * 14
      + Math.abs((glyph.weight || 0) - wantWeight) * 60
      + (glyph.split ? 40 : 0);
    if (score < bestScore) { bestScore = score; best = glyph; }
  }
  return best;
}

// Gambar satu huruf ke kanvas. `colour` (opsional) mengganti warna tinta huruf;
// alpha tetap dipakai sebagai tingkat tutupan, sehingga huruf yang dipinjam dari
// baris lain tetap sewarna dengan baris yang dikoreksi.
function blend(canvas, width, height, glyph, dx, dy, colour) {
  for (let y = 0; y < glyph.h; y++) {
    const cy = dy + y;
    if (cy < 0 || cy >= height) continue;
    for (let x = 0; x < glyph.w; x++) {
      const cx = dx + x;
      if (cx < 0 || cx >= width) continue;
      const s = (y * glyph.w + x) * 4;
      const alpha = glyph.rgba[s + 3] / 255;
      if (!(alpha > 0.02)) continue;
      const o = (cy * width + cx) * 4;
      // Kanvas dibiarkan transparan: hanya tinta huruf yang digambar, sehingga
      // latar halaman asli (termasuk warna/pita) tetap tampak di sela huruf.
      const behind = canvas[o + 3] / 255;
      const out = alpha + behind * (1 - alpha);
      if (out <= 0) continue;
      const r = colour ? colour[0] : glyph.rgba[s];
      const g = colour ? colour[1] : glyph.rgba[s + 1];
      const b = colour ? colour[2] : glyph.rgba[s + 2];
      canvas[o] = Math.round((r * alpha + canvas[o] * behind * (1 - alpha)) / out);
      canvas[o + 1] = Math.round((g * alpha + canvas[o + 1] * behind * (1 - alpha)) / out);
      canvas[o + 2] = Math.round((b * alpha + canvas[o + 2] * behind * (1 - alpha)) / out);
      canvas[o + 3] = Math.round(out * 255);
    }
  }
}

// Susun teks baru dari potongan huruf. `heightPx` = tinggi huruf kapital yang
// diinginkan (piksel raster) dan `weight` = kerapatan tinta baris aslinya, supaya
// ukuran dan tebalnya mengikuti baris yang dikoreksi. Mengembalikan { missing }
// bila ada huruf yang belum punya contoh di halaman.
function compose(atlas, text, opts = {}) {
  const chars = [...String(text ?? '')];
  if (!chars.length || chars.length > 200) return { missing: ['*'] };
  const want = Math.max(4, Math.round(Number(opts.heightPx) || 0));
  const wantWeight = Number(opts.weight) || 0;
  const plan = [];
  const missing = [];
  for (const char of chars) {
    if (char === ' ') { plan.push({ space: true }); continue; }
    // Huruf dari baris itu sendiri (bila ada) dipakai lebih dulu: ukurannya pas,
    // tidak perlu diskalakan, dan tebal tintanya sama dengan huruf di sebelahnya.
    const mine = opts.own && opts.own.get ? opts.own.get(char) : null;
    const glyph = mine && !mine.split ? mine : pickGlyph(atlas, char, want, wantWeight, opts.ink) || mine;
    if (!glyph) { missing.push(char); plan.push({ missing: true }); continue; }
    // Skala ditentukan dari tinggi huruf yang seharusnya (menurut jenis hurufnya),
    // bukan dari perbandingan tinggi baris: baris sumber bisa salah ukur sedikit,
    // dan kesalahan itu akan terlihat sebagai huruf yang naik-turun.
    const ratio = heightRatio(char, atlas.ratios);
    let factor = ratio > 0 && glyph.above > 1
      ? (want * ratio) / glyph.above
      : want / Math.max(1, glyph.bucket || want);
    factor = Math.min(MAX_UPSCALE, Math.max(MAX_DOWNSCALE, factor));
    plan.push({ glyph: scaleGlyph(glyph, factor) });
  }
  if (missing.length) return { missing };

  let above = 0, depth = 0;
  for (const step of plan) {
    if (!step.glyph) continue;
    if (step.glyph.above > above) above = step.glyph.above;
    if (step.glyph.below > depth) depth = step.glyph.below;
  }
  if (!(above > 0)) return { missing: ['?'] };
  const margin = 1;
  const height = Math.max(2, Math.round(above + depth)) + margin * 2 + 1;
  const baselineRow = margin + Math.round(above);
  const gap = Math.max(2, Math.round(want * 0.28));
  let cursor = 2;
  let splits = 0;
  for (const step of plan) {
    if (step.space) step.adv = gap;
    else step.adv = Math.max(1, Math.round(step.glyph.advance));
    step.at = cursor;
    cursor += step.adv;
    if (step.glyph && step.glyph.split) splits++;
  }
  const width = Math.max(4, cursor + 2);
  const canvas = Buffer.alloc(width * height * 4);
  if (process.env.LEMBAR_DEBUG_GLYPH) console.log('GLYPH plan', plan.map((s, i) => s.glyph ? `${chars[i] || ' '}:b${s.glyph.bucket}:${s.glyph.above.toFixed(1)}/${s.glyph.below.toFixed(1)}@${s.glyph.w}x${s.glyph.h}` : `${chars[i] || ' '}:${s.space ? 'sp' : '?'}`).join(' '));
  const colour = Array.isArray(opts.colour) && opts.colour.length === 3 ? opts.colour : null;
  for (const step of plan) {
    if (!step.glyph) continue;
    const g = step.glyph;
    const dy = baselineRow - Math.round(g.above) - Math.round(g.padTop);
    // Tinta huruf diletakkan tepat di posisi maju, bukan tepi bitmapnya.
    blend(canvas, width, height, g, step.at - Math.round(g.leftInk), dy, colour);
  }
  return {
    rgba: canvas, width, height, baselineRow,
    inkTop: baselineRow - Math.round(above),
    inkBottom: baselineRow + Math.round(depth),
    bucket: want, capPx: above, splits,
  };
}

module.exports = { buildAtlas, compose };
