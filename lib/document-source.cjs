const { PDFParse } = require('pdf-parse');
const sharp = require('sharp');

/**
 * Sumber dokumen: normalisasi gambar/PDF menjadi teks per halaman atau gambar
 * per halaman. Versi mandiri dari `documentSource` (tanpa config bot).
 */

const DEFAULT_MAX_PAGES = 20;
const DEFAULT_RENDER_SCALE = 2;
const DEFAULT_PAGE_MAX_WIDTH = 1600;
const DEFAULT_PAGE_JPEG_QUALITY = 80;

function positiveInt(value, fallback) {
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const env = {
  get maxPdfPages() { return positiveInt(process.env.MAX_PDF_PAGES, DEFAULT_MAX_PAGES); },
  get pdfRenderScale() { return positiveInt(process.env.PDF_RENDER_SCALE, DEFAULT_RENDER_SCALE); },
  get pdfPageMaxWidth() { return positiveInt(process.env.PDF_PAGE_MAX_WIDTH, DEFAULT_PAGE_MAX_WIDTH); },
  get pdfJpegQuality() { return positiveInt(process.env.PDF_JPEG_QUALITY, DEFAULT_PAGE_JPEG_QUALITY); },
};

/**
 * Ekstrak teks digital per halaman dari PDF.
 *
 * @returns {Promise<{ totalPages:number, pages:Array<{pageNumber:number,text:string}>, fullText:string }>}
 */
async function extractPdfTextPages(pdfBuffer) {
  const parser = new PDFParse({ data: pdfBuffer });
  try {
    const res = await parser.getText();
    const rawPages = Array.isArray(res.pages) ? res.pages : [];
    const pages = rawPages.length > 0
      ? rawPages.map((p, idx) => ({ pageNumber: p.num || idx + 1, text: (p.text || '').trim() }))
      : [{ pageNumber: 1, text: (res.text || '').trim() }];

    // `res.text` menyambung semua halaman dengan penanda "-- N of M --". Untuk PDF
    // hasil scan setiap halaman kosong, sehingga teks gabungan hanya berisi penanda
    // itu dan PDF keliru dianggap punya teks digital. Bangun fullText dari isi
    // halaman yang benar-benar berisi supaya keputusan "punya teks digital" akurat.
    const pageTexts = pages.map((p) => p.text).filter(Boolean);
    const fullText = rawPages.length > 0
      ? pageTexts.join('\n\n')
      : (res.text || '').trim();

    return {
      totalPages: res.total || pages.length,
      pages,
      fullText,
    };
  } finally {
    await parser.destroy();
  }
}

/**
 * Render halaman PDF menjadi gambar (tanpa poppler/ghostscript).
 *
 * Setiap halaman dirender SATU-PER-SATU lalu langsung dikompres ke JPEG, sehingga
 * hanya 1 halaman PNG (~4 MB) yang hidup di RAM pada satu waktu.
 *
 * @param {Buffer} pdfBuffer
 * @param {Object} options - { maxPages, scale, pageNumbers, pageMaxWidth, jpegQuality }
 * @returns {Promise<Array<{ pageNumber:number, buffer:Buffer, mimeType:string, width:number, height:number }>>}
 */
async function renderPdfPagesToImages(pdfBuffer, options = {}) {
  const maxPages = options.maxPages || env.maxPdfPages;
  const scale = options.scale || env.pdfRenderScale;
  const pageMaxWidth = options.pageMaxWidth || env.pdfPageMaxWidth;
  const jpegQuality = options.jpegQuality || env.pdfJpegQuality;
  const parser = new PDFParse({ data: pdfBuffer });

  try {
    let pageNumbers;
    if (Array.isArray(options.pageNumbers) && options.pageNumbers.length > 0) {
      pageNumbers = options.pageNumbers;
    } else {
      const info = await parser.getInfo();
      const total = info.total || 0;
      pageNumbers = [];
      for (let n = 1; n <= Math.min(total || maxPages, maxPages); n += 1) pageNumbers.push(n);
    }

    const pages = [];
    for (const pageNumber of pageNumbers) {
      const res = await parser.getScreenshot({ partial: [pageNumber], scale });
      const raw = Array.isArray(res.pages) ? res.pages[0] : null;
      if (!raw || !raw.data || raw.data.length === 0) continue;

      const pngBuffer = Buffer.isBuffer(raw.data) ? raw.data : Buffer.from(raw.data);
      let buffer = pngBuffer;
      let mimeType = 'image/png';

      try {
        buffer = await sharp(pngBuffer)
          .resize({ width: pageMaxWidth, withoutEnlargement: true })
          .jpeg({ quality: jpegQuality })
          .toBuffer();
        mimeType = 'image/jpeg';
      } catch (err) {
        console.warn(`⚠️ [DocumentSource] Gagal kompres halaman ${pageNumber}, memakai PNG asli:`, err.message);
      }

      pages.push({
        pageNumber: raw.pageNumber || pageNumber,
        buffer,
        mimeType,
        width: raw.width,
        height: raw.height,
      });
    }

    return pages;
  } finally {
    await parser.destroy();
  }
}

module.exports = {
  get maxPages() { return env.maxPdfPages; },
  extractPdfTextPages,
  renderPdfPagesToImages,
};
