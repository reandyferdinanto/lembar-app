// Deteksi tabel dari geometri kata/teks (tanpa Vision).
// Dipakai untuk teks digital PDF (item pdf.js) dan hasil OCR lokal (bbox kata).
// Keluaran mengikuti format blok aplikasi: {type:'text',lines} / {type:'table',headers,rows}.
//
// Tabel hanya diakui bila beberapa baris berurutan punya celah kolom yang
// sejajar. Satu baris dengan dua sisi (mis. "INVOICE ... Tanggal") tidak
// dianggap tabel, jadi tata letak biasa tidak berubah.

const MAX_COLUMNS = 24;
const MAX_ROWS = 800;

function median(values) {
  const list = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!list.length) return 0;
  return list[Math.floor(list.length / 2)];
}

function normalize(items) {
  return (items || [])
    .map(item => ({
      text: String(item.text ?? '').replace(/\s+/g, ' ').trim(),
      x0: Number(item.x0), y0: Number(item.y0),
      x1: Number(item.x1), y1: Number(item.y1),
    }))
    .filter(t => t.text && /[\p{L}\p{N}]/u.test(t.text) && t.x1 > t.x0 && t.y1 > t.y0)
    .filter(t => !/^[|_=~—–•·.]+$/.test(t.text))
    .sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
}

function groupRows(tokens) {
  const rows = [];
  for (const token of tokens) {
    const height = token.y1 - token.y0;
    const center = (token.y0 + token.y1) / 2;
    let row = null;
    for (let i = rows.length - 1; i >= 0 && i >= rows.length - 6; i--) {
      const candidate = rows[i];
      const overlap = Math.min(candidate.bottom, token.y1) - Math.max(candidate.top, token.y0);
      const sameLine = overlap > Math.min(height, candidate.height) * 0.5
        || Math.abs(candidate.center - center) < Math.max(height, candidate.height) * 0.45;
      if (sameLine) { row = candidate; break; }
    }
    if (!row) {
      row = { top: token.y0, bottom: token.y1, height, center, tokens: [] };
      rows.push(row);
    }
    row.tokens.push(token);
    row.top = Math.min(row.top, token.y0);
    row.bottom = Math.max(row.bottom, token.y1);
    row.height = Math.max(row.height, height);
    row.center = (row.top + row.bottom) / 2;
  }
  rows.sort((a, b) => a.top - b.top);
  for (const row of rows) row.tokens.sort((a, b) => a.x0 - b.x0);
  return rows;
}

function gapsOf(row) {
  const gaps = [];
  for (let i = 1; i < row.tokens.length; i++) {
    const left = row.tokens[i - 1];
    const right = row.tokens[i];
    gaps.push({ x: (left.x1 + right.x0) / 2, size: right.x0 - left.x1 });
  }
  return gaps;
}

function cluster(values, tolerance) {
  const sorted = [...values].sort((a, b) => a - b);
  const groups = [];
  for (const value of sorted) {
    const last = groups.at(-1);
    if (last && value - last.max <= tolerance) {
      last.values.push(value);
      last.max = value;
    } else {
      groups.push({ values: [value], min: value, max: value });
    }
  }
  return groups.map(group => ({ x: group.values.reduce((a, b) => a + b, 0) / group.values.length, count: group.values.length }));
}

function joinTokens(tokens, charWidth) {
  let text = '';
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!text) { text = token.text; continue; }
    const previous = tokens[i - 1];
    const gap = token.x0 - previous.x1;
    text += (gap < charWidth * 0.55 ? '' : ' ') + token.text;
  }
  return text.trim();
}

function rowCells(row, boundaries, charWidth) {
  const cells = Array.from({ length: boundaries.length + 1 }, () => []);
  for (const token of row.tokens) {
    let column = 0;
    while (column < boundaries.length && token.x0 > boundaries[column]) column++;
    cells[column].push(token);
  }
  return cells.map(tokens => joinTokens(tokens, charWidth));
}

function filled(cells) {
  return cells.filter(cell => cell.length > 0).length;
}

function trimColumns(matrix) {
  const width = Math.max(...matrix.map(row => row.length));
  for (const row of matrix) while (row.length < width) row.push('');
  const keep = [];
  for (let c = 0; c < width; c++) if (matrix.some(row => row[c])) keep.push(c);
  return matrix.map(row => keep.map(c => row[c]));
}

function looksLikeProse(matrix) {
  const cells = matrix.flat().filter(Boolean);
  if (!cells.length) return true;
  const long = cells.filter(cell => cell.length > 80).length;
  return long > cells.length * 0.3;
}

/**
 * @param {Array<{text:string,x0:number,y0:number,x1:number,y1:number}>} items
 * @returns {Array<{block:object, boundaries:number[], columns:Array<{x0:number,x1:number}>, bands:Array<{top:number,bottom:number}>, x0:number, x1:number, top:number, bottom:number}>}
 */
function detectTables(items) {
  const tokens = normalize(items);
  if (tokens.length < 4) return [];

  const rows = groupRows(tokens);
  if (rows.length < 3) return [];

  const rowHeight = median(rows.map(row => row.bottom - row.top)) || 10;
  const widths = tokens
    .filter(token => token.text.length >= 2)
    .map(token => (token.x1 - token.x0) / token.text.length)
    .filter(width => width > 0.5);
  const charWidth = median(widths) || rowHeight * 0.5;

  const wordGaps = rows
    .filter(row => row.tokens.length >= 3)
    .flatMap(row => gapsOf(row).map(gap => gap.size))
    // Celah antarkolom jauh lebih lebar dari spasi kata; jangan dipakai sebagai acuan.
    .filter(size => size > 0 && size <= charWidth * 5);
  const medianWordGap = median(wordGaps) || charWidth * 0.4;
  const gapMin = Math.max(medianWordGap * 2.4, rowHeight * 0.6, charWidth * 1.15, 6);

  const candidate = row => row.tokens.length >= 2 && gapsOf(row).some(gap => gap.size > gapMin);
  const flags = rows.map(candidate);

  const tolerance = Math.max(rowHeight * 0.8, charWidth * 2.2);
  // Kolom dikenali dari posisi awal sel (teks kiri), bukan dari lebar teks di
  // sebelah kiri, supaya label panjang-pendek tidak memecah satu kolom.
  const startsOf = row => {
    const starts = [row.tokens[0].x0];
    for (let i = 1; i < row.tokens.length; i++) {
      if (row.tokens[i].x0 - row.tokens[i - 1].x1 > gapMin) starts.push(row.tokens[i].x0);
    }
    return starts;
  };
  const similar = (a, b) => {
    const left = startsOf(a).slice(1), right = startsOf(b).slice(1);
    if (!left.length || !right.length) return 0;
    let hits = 0;
    const used = new Set();
    for (const x of left) {
      for (let k = 0; k < right.length; k++) {
        if (used.has(k) || Math.abs(right[k] - x) > tolerance) continue;
        used.add(k); hits++; break;
      }
    }
    return hits / Math.max(left.length, right.length);
  };

  // Kelompokkan baris kandidat yang berurutan dan punya kolom sejajar.
  const indexes = [];
  flags.forEach((flag, index) => { if (flag) indexes.push(index); });
  const groups = [];
  let group = [];
  const flushGroup = () => { if (group.length >= 3) groups.push(group); group = []; };
  for (const index of indexes) {
    if (!group.length) { group = [index]; continue; }
    const previous = group.at(-1);
    if (index - previous <= 2 && similar(rows[previous], rows[index]) >= 0.6) group.push(index);
    else { flushGroup(); group = [index]; }
  }
  flushGroup();

  const runs = groups.map(list => {
    const run = [];
    for (let i = list[0]; i <= list.at(-1); i++) run.push({ row: rows[i], candidate: flags[i] });
    return run;
  });

  const tables = [];
  for (const run of runs) {
    const strong = run.filter(entry => entry.candidate);
    if (strong.length < 3) continue;

    const clustered = cluster(
      strong.flatMap(entry => startsOf(entry.row).slice(1)),
      tolerance,
    );
    const minRows = Math.max(2, Math.ceil(strong.length * 0.5));
    const pad = Math.max(1, charWidth * 0.6);
    const boundaries = clustered
      .filter(item => item.count >= minRows)
      .map(item => item.x - pad)
      .sort((a, b) => a - b)
      .slice(0, MAX_COLUMNS - 1);
    if (!boundaries.length) continue;

    const runRows = run.map(entry => entry.row);
    const matrix = trimColumns(runRows.map(row => rowCells(row, boundaries, charWidth)));
    if (matrix[0].length < 2 || matrix.length > MAX_ROWS) continue;

    const useful = matrix.filter(row => filled(row) >= 2);
    if (useful.length < 3 || useful.length < matrix.length * 0.6) continue;
    if (looksLikeProse(matrix)) continue;

    const body = matrix.slice(1).filter(row => row.some(cell => cell !== ''));
    if (body.length < 2) continue;

    const headers = matrix[0].map((cell, index) => cell || `Kolom ${index + 1}`);
    const left = Math.min(...runRows.map(row => row.tokens[0].x0));
    const right = Math.max(...runRows.map(row => row.tokens.at(-1).x1));
    const edges = [left, ...boundaries, right];
    const columns = edges.slice(0, -1).map((x0, index) => ({ x0, x1: edges[index + 1] }));

    tables.push({
      block: { type: 'table', headers, rows: body },
      boundaries,
      columns,
      bands: runRows.map(row => ({ top: row.top, bottom: row.bottom })),
      x0: left,
      x1: right,
      top: runRows[0].top,
      bottom: runRows.at(-1).bottom,
    });
  }
  return tables;
}

/**
 * Ubah item berkoordinat menjadi blok teks + tabel sesuai urutan baca.
 * @param {Array<{text:string,x0:number,y0:number,x1:number,y1:number}>} items
 * @returns {Array<{type:'text',lines:string[]}|{type:'table',headers:string[],rows:string[][]}>}
 */
function detectBlocks(items) {
  const tokens = normalize(items);
  if (!tokens.length) return [];

  const tables = detectTables(tokens);
  const rows = groupRows(tokens);
  const heights = tokens.map(token => token.y1 - token.y0);
  const rowHeight = median(rows.map(row => row.bottom - row.top)) || median(heights) || 10;
  const widths = tokens
    .filter(token => token.text.length >= 2)
    .map(token => (token.x1 - token.x0) / token.text.length)
    .filter(width => width > 0.5);
  const charWidth = median(widths) || rowHeight * 0.5;

  const blocks = [];
  let lines = [];
  const flush = () => {
    if (lines.length) blocks.push({ type: 'text', lines });
    lines = [];
  };

  const rowInside = (row, table) => row.top < table.bottom - 0.5 && row.bottom > table.top + 0.5;

  for (const row of rows) {
    const containing = tables.filter(table => rowInside(row, table));
    if (containing.length) {
      const table = containing[0];
      if (!table.emitted) {
        table.emitted = true;
        flush();
        blocks.push(table.block);
      }
      continue;
    }
    const line = joinTokens(row.tokens, charWidth);
    if (line) lines.push(line);
  }
  flush();
  return blocks;
}

module.exports = { detectBlocks, detectTables };
