const ExcelJS = require('exceljs');
const JSZip = require('jszip');

/**
 * Konverter blok → Excel/Word, versi mandiri.
 *
 * Hanya berisi bagian yang dipakai Lembar OCR: mengubah balasan Vision menjadi
 * `{ title, blocks }`, lalu menulis blok itu sebagai .docx atau .xlsx. Tidak ada
 * panggilan jaringan di sini — Vision dipanggil oleh `engine.cjs`.
 */

const MAX_BLOCKS = 400;
const MAX_ROWS_PER_TABLE = 500;
const MAX_COLS = 30;

function stripFences(raw) {
  return String(raw || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
}

/** Ambil objek JSON pertama yang seimbang dari sebuah string. */
function extractJsonObject(text) {
  const start = text.indexOf('{');
  if (start < 0) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];

    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }

    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }

  return null;
}

/** Indeks penutup objek JSON seimbang mulai dari `start`, atau -1. */
function findBalancedEnd(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Semua string literal JSON (sudah di-decode) pada potongan teks. */
function collectJsonStrings(text, fromIndex = 0) {
  const out = [];
  const re = /"((?:[^"\\]|\\.)*)"/g;
  re.lastIndex = fromIndex;
  let m;
  while ((m = re.exec(text)) !== null) {
    try {
      out.push(JSON.parse(`"${m[1]}"`));
    } catch {
      out.push(m[1]);
    }
  }
  return out;
}

/** Ambil nilai `"title": "..."` walau sisa JSON-nya rusak/terpotong. */
function recoverTitle(text) {
  const m = /"title"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(String(text || ''));
  if (!m) return '';
  try {
    return JSON.parse(`"${m[1]}"`).trim();
  } catch {
    return m[1].trim();
  }
}

/** Ambil array JSON seimbang setelah key, mis. `"rows": [...]`. */
function extractBalancedArray(text, key) {
  const keyIdx = text.indexOf(`"${key}"`);
  if (keyIdx === -1) return null;
  const start = text.indexOf('[', keyIdx);
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/** Rapikan nilai sel: buang spasi berlebih, ubah angka bergaya "1.500.000". */
function cleanCell(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? value : '';
  if (typeof value === 'boolean') return value ? 'Ya' : 'Tidak';
  if (typeof value === 'object') return JSON.stringify(value);

  const text = String(value).replace(/\s+/g, ' ').trim();
  if (text === '') return '';

  // "Rp 1.500.000,00" / "1.500.000" / "1,500,000.50" → angka murni
  const currency = text.replace(/^rp\.?\s*/i, '').replace(/[.,]\d{2}$/, (m) => m);
  const numeric = /^-?\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?$/.test(currency)
    ? Number(
        currency
          .replace(/[.,](?=\d{3}\b)/g, '') // pemisah ribuan
          .replace(',', '.')
      )
    : null;

  if (numeric !== null && Number.isFinite(numeric)) return numeric;

  /*
   * AI sering mengembalikan angka tanpa pemisah ribuan ("10000", "32.5").
   * Bila dibiarkan sebagai string, Excel menyimpannya sebagai teks dan
   * pengguna tidak bisa menjumlahkannya. Konversi dilakukan dengan dua
   * pengaman:
   *   - angka berawalan nol ("00355", "007") tetap string, karena nol di
   *     depan adalah bagian dari kode barang / nomor dokumen;
   *   - lebih dari 15 digit tetap string, karena Excel akan membulatkannya
   *     dan merusak nomor panjang.
   */
  if (/^-?\d+(?:\.\d+)?$/.test(currency) && !/^-?0\d/.test(currency)) {
    const digits = currency.replace(/[^\d]/g, '');
    if (digits.length <= 15) {
      const plain = Number(currency);
      if (Number.isFinite(plain)) return plain;
    }
  }

  /*
   * Desimal gaya Indonesia: "12,5" atau "-12,75". Koma berkelompok tiga
   * digit ("1,500") berarti pemisah ribuan dan sudah ditangani aturan di atas,
   * jadi di sini hanya 1–2 digit di belakang koma yang diterima.
   */
  const commaDecimal = currency.match(/^(-?\d+),(\d{1,2})$/);
  if (commaDecimal) return Number(`${commaDecimal[1]}.${commaDecimal[2]}`);

  return text;
}

/** Normalisasi satu blok tabel. */
function normalizeTable(block) {
  const headers = Array.isArray(block.headers)
    ? block.headers.map(cleanCell).slice(0, MAX_COLS)
    : [];

  let rows = Array.isArray(block.rows) ? block.rows.slice(0, MAX_ROWS_PER_TABLE) : [];

  rows = rows.map((row) => {
    const cells = Array.isArray(row) ? row : [row];
    return cells.slice(0, MAX_COLS).map(cleanCell);
  });

  // Buang baris yang seluruhnya kosong.
  rows = rows.filter((row) => row.some((cell) => cell !== ''));

  const cols = Math.max(headers.length, ...rows.map((r) => r.length), 0);

  return {
    type: 'table',
    headers: headers.length > 0 ? headers : Array.from({ length: cols }, (_, i) => `Kolom ${i + 1}`),
    rows,
    cols,
  };
}

/** Normalisasi satu blok teks. */
function normalizeText(block) {
  let lines = [];

  if (Array.isArray(block.lines)) lines = block.lines;
  else if (typeof block.text === 'string') lines = block.text.split('\n');
  else if (typeof block.content === 'string') lines = block.content.split('\n');

  lines = lines
    .map((line) => (typeof line === 'string' ? line.trim() : cleanCell(line)))
    .filter((line) => line !== '')
    .slice(0, MAX_ROWS_PER_TABLE);

  return { type: 'text', lines };
}

/** Selamatkan satu blok yang JSON-nya rusak/terpotong. */
function salvageBlock(slice) {
  if (!slice || typeof slice !== 'string') return null;

  if (/"type"\s*:\s*"text"/.test(slice) || (/"lines"\s*:/.test(slice) && !/"headers"\s*:/.test(slice))) {
    const idx = slice.indexOf('"lines"');
    const after = idx >= 0 ? slice.indexOf(':', idx) + 1 : 0;
    const lines = collectJsonStrings(slice, after)
      .map((s) => String(s).trim())
      .filter(Boolean);
    if (lines.length) return normalizeText({ lines });
  }

  if (/"type"\s*:\s*"table"/.test(slice) || /"headers"\s*:/.test(slice)) {
    const headersRaw = extractBalancedArray(slice, 'headers');
    const rowsRaw = extractBalancedArray(slice, 'rows');
    const headers = Array.isArray(headersRaw) ? headersRaw : [];
    let rows = Array.isArray(rowsRaw) ? rowsRaw.filter(Array.isArray) : [];

    if (rows.length === 0 && /"rows"\s*:/.test(slice)) {
      const idx = slice.indexOf('"rows"');
      const re = /\[([^[\]]*)\]/g;
      re.lastIndex = slice.indexOf(':', idx) + 1;
      let m;
      while ((m = re.exec(slice)) !== null) {
        const cells = collectJsonStrings(m[1]);
        if (cells.length) rows.push(cells);
      }
    }

    if (headers.length || rows.length) return normalizeTable({ headers, rows });
  }

  return null;
}

/**
 * Pulihkan blok dari JSON yang rusak/terpotong dengan mengambil tiap objek
 * yang memiliki `"type": "text"|"table"` secara terpisah.
 */
function blocksFromLooseJson(text) {
  const blocks = [];
  const marker = /"type"\s*:\s*"(text|table)"/g;
  let m;

  while ((m = marker.exec(text)) !== null) {
    const start = text.lastIndexOf('{', m.index);
    if (start < 0) continue;

    const end = findBalancedEnd(text, start);
    const slice = end >= 0 ? text.slice(start, end + 1) : text.slice(start);

    let obj = null;
    if (end >= 0) {
      try {
        obj = JSON.parse(slice);
      } catch {
        obj = null;
      }
    }
    if (!obj) obj = salvageBlock(slice);

    if (obj) {
      if (obj.type === 'table' || Array.isArray(obj.rows)) blocks.push(normalizeTable(obj));
      else blocks.push(normalizeText(obj));
    }

    if (end >= 0) marker.lastIndex = Math.max(marker.lastIndex, end + 1);
  }

  return blocks;
}

/** Fallback terakhir: perlakukan teks sebagai satu blok teks (atau tabel pipa). */
function blocksFromPlainText(text) {
  const lines = String(text || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 0) return [];

  const pipeLines = lines.filter((line) => line.startsWith('|') && line.endsWith('|'));
  if (pipeLines.length >= 2) {
    const parseRow = (line) =>
      line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());

    const headers = parseRow(pipeLines[0]);
    const rows = pipeLines
      .slice(1)
      .filter((line) => !/^\|[\s\-:|]+\|$/.test(line))
      .map(parseRow);

    if (rows.length > 0) return [normalizeTable({ headers, rows })];
  }

  return [{ type: 'text', lines }];
}

/**
 * Ubah balasan AI menjadi `{ title, blocks }`.
 * Tahan banting: menerima JSON, markdown table, atau teks polos.
 */
function parseBlocks(raw) {
  const cleaned = stripFences(raw);

  const parsed = extractJsonObject(cleaned);

  if (parsed && Array.isArray(parsed.blocks)) {
    const blocks = [];

    for (const block of parsed.blocks.slice(0, MAX_BLOCKS)) {
      if (!block || typeof block !== 'object') continue;

      if (block.type === 'table' || Array.isArray(block.rows)) {
        const table = normalizeTable(block);
        if (table.rows.length > 0 || table.headers.some((h) => !/^Kolom \d+$/.test(String(h)))) {
          blocks.push(table);
        }
      } else {
        const text = normalizeText(block);
        if (text.lines.length > 0) blocks.push(text);
      }
    }

    if (blocks.length > 0) {
      return { title: String(parsed.title || '').trim(), blocks };
    }
  }

  // Bentuk lama: { headers, rows } tanpa blok.
  if (parsed && Array.isArray(parsed.rows)) {
    return {
      title: String(parsed.title || '').trim(),
      blocks: [normalizeTable(parsed)],
    };
  }

  // JSON rusak/terpotong atau dibungkus teks lain: pulihkan blok per objek.
  const recovered = blocksFromLooseJson(cleaned);
  if (recovered.length > 0) {
    return { title: recoverTitle(cleaned), blocks: recovered.slice(0, MAX_BLOCKS) };
  }

  return { title: recoverTitle(cleaned), blocks: blocksFromPlainText(cleaned) };
}

// ---------------------------------------------------------------------------
// Ekspor Excel
// ---------------------------------------------------------------------------

const XLSX_GREEN = 'FF107C41';
const XLSX_GREEN_DARK = 'FF0D5A30';

function sheetNameFromTitle(title) {
  const name = String(title || 'Hasil Konversi')
    .replace(/[*?:\\/[\]]/g, '')
    .trim()
    .substring(0, 30);
  return name || 'Hasil Konversi';
}

/**
 * Susun workbook dari blok. Satu dokumen = satu sheet, dan urutan baris
 * mengikuti urutan blok sehingga kop, tabel, dan total tetap berdekatan.
 */
async function buildWorkbook({ title, blocks }) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Lembar OCR';
  workbook.created = new Date();

  const worksheet = workbook.addWorksheet(sheetNameFromTitle(title), {
    views: [{ showGridLines: true }],
  });

  // Lebar kolom dihitung dari isi seluruh blok.
  const colWidths = [];
  const tables = blocks.filter((b) => b.type === 'table');
  const maxCols = Math.max(1, ...tables.map((t) => t.cols || t.headers.length || 1));

  for (let c = 0; c < maxCols; c += 1) {
    let maxLen = 10;
    for (const table of tables) {
      const cells = [table.headers[c], ...table.rows.map((row) => row[c])];
      for (const cell of cells) {
        const len = cell === undefined || cell === null ? 0 : String(cell).length;
        if (len > maxLen) maxLen = len;
      }
    }
    colWidths.push(Math.min(52, maxLen + 4));
  }

  worksheet.columns = colWidths.map((width) => ({ width }));

  let rowIdx = 1;

  // Judul di paling atas, hanya bila AI mendeteksi judul yang bermakna.
  if (title && !/^(data|dokumen|hasil)/i.test(title)) {
    const row = worksheet.getRow(rowIdx);
    row.getCell(1).value = title;
    row.getCell(1).font = { name: 'Calibri', size: 14, bold: true, color: { argb: XLSX_GREEN } };
    if (maxCols > 1) worksheet.mergeCells(rowIdx, 1, rowIdx, Math.min(maxCols, 6));
    rowIdx += 2;
  }

  for (const block of blocks) {
    if (block.type === 'text') {
      for (const line of block.lines) {
        const row = worksheet.getRow(rowIdx);
        row.getCell(1).value = line;
        row.getCell(1).font = { name: 'Calibri', size: 10 };
        row.getCell(1).alignment = { vertical: 'middle', wrapText: false };
        if (maxCols > 1) worksheet.mergeCells(rowIdx, 1, rowIdx, maxCols);
        rowIdx += 1;
      }
      rowIdx += 1; // baris kosong pemisah antar blok
      continue;
    }

    // Blok tabel: header berwarna, data zebra, angka rata kanan.
    const headerRow = worksheet.getRow(rowIdx);
    block.headers.forEach((header, c) => {
      const cell = headerRow.getCell(c + 1);
      cell.value = String(header);
      cell.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: XLSX_GREEN } };
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFCCCCCC' } },
        bottom: { style: 'medium', color: { argb: XLSX_GREEN_DARK } },
        left: { style: 'thin', color: { argb: 'FFCCCCCC' } },
        right: { style: 'thin', color: { argb: 'FFCCCCCC' } },
      };
    });
    headerRow.height = 25;
    rowIdx += 1;

    block.rows.forEach((cells, r) => {
      const dataRow = worksheet.getRow(rowIdx);

      for (let c = 0; c < block.headers.length; c += 1) {
        const cell = dataRow.getCell(c + 1);
        const value = cells[c] ?? '';
        cell.value = value;
        cell.font = { name: 'Calibri', size: 10 };
        cell.border = {
          top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
          bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
          left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
          right: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        };

        if (r % 2 === 1) {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF9FAFB' } };
        }

        if (typeof value === 'number') {
          cell.alignment = { vertical: 'middle', horizontal: 'right' };
          cell.numFmt = Number.isInteger(value) ? '#,##0' : '#,##0.00';
        } else {
          cell.alignment = { vertical: 'middle', horizontal: 'left', wrapText: false };
        }
      }

      dataRow.height = 20;
      rowIdx += 1;
    });

    rowIdx += 1;
  }

  if (rowIdx === 1) {
    worksheet.getRow(1).getCell(1).value = 'Tidak ada data yang dapat diekspor.';
  }

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

// ---------------------------------------------------------------------------
// Ekspor Word (.docx)
// ---------------------------------------------------------------------------

/** Escape karakter XML agar dokumen tidak rusak. */
function xmlEscape(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Buang karakter kontrol yang tidak diizinkan di XML. */
function xmlSafe(value) {
  // eslint-disable-next-line no-control-regex
  return String(value ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
}

function docParagraph(text, { bold = false, size = 22 } = {}) {
  // size dalam half-point: 22 = 11pt
  return (
    '<w:p><w:pPr><w:spacing w:after="60"/></w:pPr><w:r><w:rPr>' +
    `<w:sz w:val="${size}"/><w:szCs w:val="${size}"/>` +
    (bold ? '<w:b/>' : '') +
    '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/>' +
    `</w:rPr><w:t xml:space="preserve">${xmlEscape(xmlSafe(text))}</w:t></w:r></w:p>`
  );
}

function docTable(block) {
  const colCount = Math.max(block.headers.length, 1);
  const totalWidth = 9000;
  const colWidth = Math.floor(totalWidth / colCount);

  const border = (side) =>
    `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/>`;

  const cellBorders = `<w:tcBorders>${border('top')}${border('left')}${border('bottom')}${border('right')}</w:tcBorders>`;

  const makeCell = (value, { header = false } = {}) => {
    const isNumber = typeof value === 'number';
    const shade = header ? '<w:shd w:val="clear" w:color="auto" w:fill="107C41"/>' : '';
    const color = header ? '<w:color w:val="FFFFFF"/>' : '';
    const align = header || isNumber ? 'center' : 'left';

    return (
      `<w:tc><w:tcPr><w:tcW w:w="${colWidth}" w:type="dxa"/>${shade}${cellBorders}` +
      `<w:vAlign w:val="center"/></w:tcPr>` +
      '<w:p><w:pPr>' +
      `<w:jc w:val="${align}"/><w:spacing w:after="0"/>` +
      '</w:pPr><w:r><w:rPr>' +
      '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:sz w:val="18"/><w:szCs w:val="18"/>' +
      (header ? '<w:b/>' : '') +
      color +
      `</w:rPr><w:t xml:space="preserve">${xmlEscape(xmlSafe(value))}</w:t></w:r></w:p></w:tc>`
    );
  };

  const grid = Array.from({ length: colCount }, () => `<w:gridCol w:w="${colWidth}"/>`).join('');

  const headerRow =
    '<w:tr><w:trPr><w:tblHeader/></w:trPr>' +
    block.headers.map((h) => makeCell(h, { header: true })).join('') +
    '</w:tr>';

  const bodyRows = block.rows
    .map((row) => {
      const cells = Array.from({ length: colCount }, (_, c) => makeCell(row[c] ?? ''));
      return `<w:tr>${cells.join('')}</w:tr>`;
    })
    .join('');

  return (
    '<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/>' +
    `<w:tblW w:w="${totalWidth}" w:type="dxa"/>` +
    '<w:tblBorders>' +
    border('top') + border('left') + border('bottom') + border('right') +
    '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/>' +
    '<w:insideV w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/>' +
    '</w:tblBorders><w:tblLayout w:type="fixed"/></w:tblPr>' +
    `<w:tblGrid>${grid}</w:tblGrid>` +
    headerRow +
    bodyRows +
    '</w:tbl>' +
    // Word menempelkan tabel ke paragraf berikutnya tanpa jarak;
    // satu paragraf kosong mencegah tabel bertabrakan dengan blok setelahnya.
    '<w:p><w:pPr><w:spacing w:after="0"/></w:pPr></w:p>'
  );
}

/**
 * Bangun file .docx tanpa dependensi tambahan selain JSZip.
 *
 * .docx hanyalah arsip ZIP berisi beberapa berkas XML.
 */
async function buildDocx({ title, blocks }) {
  const bodyParts = [];

  if (title) bodyParts.push(docParagraph(title, { bold: true, size: 30 }));

  for (const block of blocks) {
    if (block.type === 'text') {
      for (const line of block.lines) bodyParts.push(docParagraph(line));
      bodyParts.push('<w:p><w:pPr><w:spacing w:after="0"/></w:pPr></w:p>');
    } else {
      bodyParts.push(docTable(block));
    }
  }

  if (bodyParts.length === 0) {
    bodyParts.push(docParagraph('Tidak ada data yang dapat diekspor.'));
  }

  const documentXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:body>' +
    bodyParts.join('') +
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
    '<w:pgMar w:top="1000" w:right="1000" w:bottom="1000" w:left="1000" w:header="708" w:footer="708" w:gutter="0"/>' +
    '</w:sectPr>' +
    '</w:body></w:document>';

  const stylesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:docDefaults><w:rPrDefault><w:rPr>' +
    '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/>' +
    '<w:sz w:val="22"/><w:szCs w:val="22"/>' +
    '</w:rPr></w:rPrDefault>' +
    '<w:pPrDefault><w:pPr><w:spacing w:after="60" w:line="264" w:lineRule="auto"/></w:pPr></w:pPrDefault>' +
    '</w:docDefaults>' +
    '<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/>' +
    '<w:tblPr><w:tblBorders>' +
    '<w:top w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/>' +
    '<w:left w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/>' +
    '<w:bottom w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/>' +
    '<w:right w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/>' +
    '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/>' +
    '<w:insideV w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/>' +
    '</w:tblBorders></w:tblPr></w:style>' +
    '</w:styles>';

  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
    '</Types>';

  const rootRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
    '</Relationships>';

  const documentRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    '</Relationships>';

  const zip = new JSZip();
  zip.file('[Content_Types].xml', contentTypes);
  zip.file('_rels/.rels', rootRels);
  zip.file('word/document.xml', documentXml);
  zip.file('word/styles.xml', stylesXml);
  zip.file('word/_rels/document.xml.rels', documentRels);

  const buffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });

  return Buffer.from(buffer);
}

/** Nama berkas aman + bertimestamp. */
function buildFilename(title, target) {
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  const base = String(title || 'konversi')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32) || 'konversi';

  return `${base}_${stamp}.${target === 'word' ? 'docx' : 'xlsx'}`;
}

/**
 * @param {{ title?: string, blocks: Array, target?: 'excel'|'word' }} payload
 * @returns {Promise<{ buffer: Buffer, filename: string, mimeType: string }>}
 */
async function exportBlocks({ title, blocks, target = 'excel' }) {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    throw new Error('Tidak ada isi yang bisa diekspor.');
  }

  const safeBlocks = blocks
    .map((block) => {
      if (!block) return null;
      if (block.type === 'table' || Array.isArray(block.rows)) {
        const table = normalizeTable(block);
        return table.rows.length > 0 ? table : null;
      }
      const text = normalizeText(block);
      return text.lines.length > 0 ? text : null;
    })
    .filter(Boolean);

  if (safeBlocks.length === 0) {
    throw new Error('Tidak ada isi yang bisa diekspor.');
  }

  const doc = { title: String(title || '').trim(), blocks: safeBlocks };
  const isWord = target === 'word';

  return {
    buffer: isWord ? await buildDocx(doc) : await buildWorkbook(doc),
    filename: buildFilename(doc.title, target),
    mimeType: isWord
      ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  };
}

module.exports = {
  exportBlocks,
  parseBlocks,
  buildWorkbook,
  buildDocx,
  cleanCell,
};
