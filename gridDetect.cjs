// Mengenali tabel dari garis kotak yang benar-benar tercetak pada halaman.
// Jauh lebih andal daripada menebak dari celah teks, terutama pada hasil scan
// yang tebal atau ketika OCR menggabungkan beberapa kolom menjadi satu baris.
//
// Masukan: piksel abu-abu (1 kanal) + daftar kata berkoordinat.
// Keluaran: blok {type:'text'|'table'} dan geometri tabel untuk ekspor.

const DARK = 176;

function toGray(data, channels, width, height) {
  const gray = new Uint8Array(width * height);
  if (channels === 1) {
    for (let i = 0; i < gray.length; i++) gray[i] = data[i];
    return gray;
  }
  for (let i = 0, p = 0; i < gray.length; i++, p += channels) {
    gray[i] = (data[p] * 299 + data[p + 1] * 587 + data[p + 2] * 114) / 1000;
  }
  return gray;
}

function mergeRuns(list, key, startKey, endKey) {
  const merged = [];
  for (const item of list) {
    const last = merged.at(-1);
    if (last && item[key] - last[key] <= 2) {
      last[key] = (last[key] + item[key]) / 2;
      last[startKey] = Math.min(last[startKey], item[startKey]);
      last[endKey] = Math.max(last[endKey], item[endKey]);
      last.rows = (last.rows || 1) + 1;
    } else {
      merged.push({ ...item, rows: 1 });
    }
  }
  return merged;
}

// Hapus garis kotak dari salinan abu-abu. OCR jadi tidak mengira teks menempel
// garis, dan baris yang sebelumnya hilang ikut terbaca.
function stripRules(gray, width, height, rules) {
  const copy = Buffer.from(gray);
  const thick = 3;
  const paint = (x, y) => {
    if (x >= 0 && x < width && y >= 0 && y < height) copy[y * width + x] = 255;
  };
  for (const rule of rules?.horizontals || []) {
    const y = Math.round(rule.y);
    for (let dy = -thick; dy <= thick; dy++) {
      for (let x = Math.max(0, rule.x0 - 2); x <= Math.min(width - 1, rule.x1 + 2); x++) paint(x, y + dy);
    }
  }
  for (const rule of rules?.verticals || []) {
    const x = Math.round(rule.x);
    for (let dx = -thick; dx <= thick; dx++) {
      for (let y = Math.max(0, rule.y0 - 2); y <= Math.min(height - 1, rule.y1 + 2); y++) paint(x + dx, y);
    }
  }
  return copy;
}

// Garis tabel tidak selalu hitam: banyak template memakai abu-abu muda
// (mis. #C9D2C6) yang jauh di atas ambang DARK. Mode longgar mencari piksel
// yang lebih gelap dari tetangganya, lalu memastikan ruas itu rata (tidak
// berupa gradasi foto) sebelum dianggap garis.
const SOFT = 236;
const SOFT_GAP = 4;

function evenRun(gray, width, height, axis, position, start, end) {
  const step = Math.max(1, Math.floor((end - start) / 40));
  const values = [];
  for (let i = start; i <= end; i += step) {
    // Ambil piksel tergelap di sekitar garis: garis tipis sering terbelah
    // menjadi dua kolom/baris karena antialiasing.
    let value = 255;
    for (let d = -1; d <= 1; d++) {
      const x = axis === 'h' ? i : position + d;
      const y = axis === 'h' ? position + d : i;
      if (x >= 0 && x < width && y >= 0 && y < height) value = Math.min(value, gray[y * width + x]);
    }
    values.push(value);
  }
  values.sort((a, b) => a - b);
  const median = values[Math.floor(values.length / 2)];
  const near = values.filter(value => Math.abs(value - median) <= 14).length;
  return median < SOFT && near / values.length >= 0.9;
}

function scanRules(gray, width, height, options) {
  const { dark, minH, minV, thin } = options;
  const runs = (length, inkAt) => {
    const out = [];
    let run = 0, start = 0;
    for (let i = 0; i < length; i++) {
      if (inkAt(i)) {
        if (!run) start = i;
        run++;
      } else {
        if (run) out.push({ start, end: start + run - 1, len: run });
        run = 0;
      }
    }
    if (run) out.push({ start, end: start + run - 1, len: run });
    return out;
  };
  const at = (x, y) => gray[y * width + x];
  // Tanda tinta: gelap dan lebih gelap dari tetangga 2 piksel (dua arah).
  const mark = new Uint8Array(width * height);
  if (thin) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const value = at(x, y);
        if (value >= dark) continue;
        const horizontal = Math.max(x > 1 ? at(x - 2, y) : 255, x + 2 < width ? at(x + 2, y) : 255);
        const vertical = Math.max(y > 1 ? at(x, y - 2) : 255, y + 2 < height ? at(x, y + 2) : 255);
        if (Math.max(horizontal, vertical) >= value + SOFT_GAP) mark[y * width + x] = 1;
      }
    }
  } else {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) if (at(x, y) < dark) mark[y * width + x] = 1;
    }
  }
  const marked = (x, y) => mark[y * width + x] === 1;

  const horizontals = [];
  for (let y = 0; y < height; y++) {
    const ink = x => marked(x, y) || (y > 0 && marked(x, y - 1)) || (y + 1 < height && marked(x, y + 1));
    for (const run of runs(width, ink)) {
      if (run.len < minH) continue;
      if (thin && !evenRun(gray, width, height, 'h', y, run.start, run.end)) continue;
      horizontals.push({ y, x0: run.start, x1: run.end });
    }
  }

  const verticals = [];
  for (let x = 0; x < width; x++) {
    const ink = y => marked(x, y) || (x > 0 && marked(x - 1, y)) || (x + 1 < width && marked(x + 1, y));
    for (const run of runs(height, ink)) {
      if (run.len < minV) continue;
      if (thin && !evenRun(gray, width, height, 'v', x, run.start, run.end)) continue;
      verticals.push({ x, y0: run.start, y1: run.end });
    }
  }

  return {
    horizontals: mergeRuns(horizontals, 'y', 'x0', 'x1').filter(rule => rule.x1 - rule.x0 >= minH),
    verticals: mergeRuns(verticals, 'x', 'y0', 'y1').filter(rule => rule.y1 - rule.y0 >= minV),
  };
}

// Cari ruas gelap panjang pada setiap baris (horizontal) dan kolom (vertikal).
function findRules(gray, width, height) {
  const minH = Math.max(24, width * 0.1);
  const minV = Math.max(24, height * 0.06);
  const strict = scanRules(gray, width, height, { dark: DARK, minH, minV, thin: false });
  if (strict.horizontals.length >= 3 && strict.verticals.length >= 2) return strict;
  const soft = scanRules(gray, width, height, { dark: SOFT, minH, minV, thin: true });
  if (soft.horizontals.length + soft.verticals.length > strict.horizontals.length + strict.verticals.length) return soft;
  return strict;
}

function overlaps(a0, a1, b0, b1) {
  return Math.min(a1, b1) - Math.max(a0, b0);
}

// Gabungkan posisi garis yang hampir sama (tebal garis bisa 1-3 piksel).
function clusterValues(values, tolerance) {
  const sorted = [...values].sort((a, b) => a - b);
  const groups = [];
  for (const value of sorted) {
    const last = groups.at(-1);
    if (last && value - last.max <= tolerance) {
      last.values.push(value);
      last.max = value;
    } else groups.push({ values: [value], max: value });
  }
  return groups.map(group => group.values.reduce((a, b) => a + b, 0) / group.values.length);
}

function cellText(items, available, x0, x1, y0, y1) {
  const inside = [];
  for (const n of available) {
    const item = items[n];
    const cx = (item.x0 + item.x1) / 2;
    const cy = (item.y0 + item.y1) / 2;
    if (cx >= x0 && cx < x1 && cy >= y0 && cy < y1) inside.push(n);
  }
  inside.sort((a, b) => items[a].x0 - items[b].x0 || items[a].y0 - items[b].y0);
  return { text: inside.map(n => items[n].text).join(' ').replace(/\s+/g, ' ').trim(), used: inside };
}

/**
 * @param {{gray:Uint8Array|Buffer, width:number, height:number}} image
 * @param {Array<{text:string,x0:number,y0:number,x1:number,y1:number}>} items
 * @returns {Array<{block:object, columns:Array<{x0:number,x1:number}>, bands:Array<{top:number,bottom:number}>, x0:number, x1:number, top:number, bottom:number, used:number[]}>}
 */
function tablesFromRules(image, items) {
  const { width, height } = image;
  const gray = image.gray.length === width * height ? image.gray : toGray(image.gray, image.channels || 3, width, height);
  const { horizontals, verticals } = image.rules || findRules(gray, width, height);
  if (horizontals.length < 3 || verticals.length < 2) return [];

  const hs = horizontals.filter(rule => rule.x1 - rule.x0 >= width * 0.15);
  if (hs.length < 3) return [];

  // Baris-baris satu tabel saling terhubung oleh minimal dua garis vertikal.
  const clusters = [];
  for (const rule of hs) {
    const last = clusters.at(-1);
    if (last) {
      const previous = last.hs.at(-1);
      const gap = rule.y - previous.y;
      const left = Math.min(previous.x0, rule.x0);
      const right = Math.max(previous.x1, rule.x1);
      const bridges = verticals.filter(v => v.x >= left - 6 && v.x <= right + 6
        && v.y0 <= previous.y + 6 && v.y1 >= rule.y - 6).length;
      if (gap <= Math.max(80, height * 0.12) && bridges >= 2) {
        last.hs.push(rule);
        continue;
      }
    }
    clusters.push({ hs: [rule] });
  }

  const tables = [];
  for (const cluster of clusters) {
    const lines = cluster.hs;
    if (lines.length < 3) continue;
    const top = lines[0].y;
    const bottom = lines.at(-1).y;
    const height2 = bottom - top;
    if (height2 < 16) continue;

    const spanning = verticals.filter(v => overlaps(v.y0, v.y1, top - 6, bottom + 6) >= height2 * 0.5);
    if (spanning.length < 2) continue;
    const left = Math.min(...lines.map(rule => rule.x0));
    const right = Math.max(...lines.map(rule => rule.x1));
    const xEdges = clusterValues([left, ...spanning.map(v => v.x).filter(x => x >= left - 4 && x <= right + 4), right], 5);
    const edges = xEdges.filter((x, i) => i === 0 || x - xEdges[i - 1] > 4);
    if (edges.length < 3) continue;

    const bands = [];
    for (let i = 0; i < lines.length - 1; i++) bands.push({ top: lines[i].y, bottom: lines[i + 1].y });
    if (!bands.length) continue;

    const available = items.map((_, i) => i);
    const claimed = new Set();
    const matrix = bands.map(band => {
      // Toleransi kecil saja: jarak antar garis sering hanya selebar satu baris
      // teks, sehingga toleransi besar menyeret isi baris berikutnya.
      const pad = Math.min(6, (band.bottom - band.top) * 0.2);
      const row = [];
      for (let c = 0; c < edges.length - 1; c++) {
        const cell = cellText(items, available.filter(n => !claimed.has(n)), edges[c], edges[c + 1], band.top - pad, band.bottom + pad);
        cell.used.forEach(n => claimed.add(n));
        row.push(cell);
      }
      return row;
    });

    const used = new Set();
    matrix.forEach(row => row.forEach(cell => cell.used.forEach(n => used.add(n))));
    if (used.size < 2) continue;

    const texts = matrix.map(row => row.map(cell => cell.text));
    if (texts.filter(row => row.some(Boolean)).length < 2) continue;

    const headers = texts[0].map((cell, i) => cell || `Kolom ${i + 1}`);
    const body = texts.slice(1).filter(row => row.some(Boolean));
    if (!body.length) continue;

    tables.push({
      block: { type: 'table', headers, rows: body },
      columns: edges.slice(0, -1).map((x0, i) => ({ x0, x1: edges[i + 1] })),
      bands,
      x0: left,
      x1: right,
      top,
      bottom,
      used: [...used],
    });
  }
  return tables;
}

// Baris teks dari kata yang tidak masuk tabel mana pun.
function textRows(items) {
  const sorted = [...items].sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
  const rows = [];
  for (const item of sorted) {
    const height = item.y1 - item.y0;
    let row = null;
    for (let i = rows.length - 1; i >= 0 && i >= rows.length - 4; i--) {
      const candidate = rows[i];
      if (Math.abs(candidate.center - (item.y0 + item.y1) / 2) < Math.max(height, candidate.height) * 0.5) {
        row = candidate;
        break;
      }
    }
    if (!row) {
      row = { center: (item.y0 + item.y1) / 2, height, items: [] };
      rows.push(row);
    }
    row.items.push(item);
    row.height = Math.max(row.height, height);
  }
  return rows
    .sort((a, b) => a.center - b.center)
    .map(row => row.items.sort((a, b) => a.x0 - b.x0).map(item => item.text).join(' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function blocksWithGrid(image, items) {
  const tables = tablesFromRules(image, items);
  if (!tables.length) return { blocks: [], tables };

  const used = new Array(items.length).fill(false);
  for (const table of tables) for (const n of table.used) used[n] = true;
  const taken = new Array(items.length).fill(false);

  const blocks = [];
  const pushText = list => {
    if (!list.length) return;
    const rows = textRows(list);
    if (rows.length) blocks.push({ type: 'text', lines: rows });
  };

  for (const table of tables.slice().sort((a, b) => a.top - b.top)) {
    const above = [];
    items.forEach((item, n) => {
      if (used[n] || taken[n] || item.y1 > table.top + 2) return;
      above.push(item);
      taken[n] = true;
    });
    pushText(above);
    blocks.push(table.block);
  }

  const rest = [];
  items.forEach((item, n) => { if (!used[n] && !taken[n]) rest.push(item); });
  pushText(rest);

  return { blocks, tables };
}

module.exports = { blocksWithGrid, tablesFromRules, toGray, findRules, stripRules };
