const { createHash } = require('node:crypto');
const fontkit = require('@pdf-lib/fontkit');
const { PDFDict, PDFName, PDFRawStream, decodePDFRawStream } = require('pdf-lib');

// A subset may contain only private glyph IDs. Only offer a web font when its
// Unicode cmap can actually render the source characters.
function embeddedFaces(pdf) {
  const faces = new Map();
  for (const [, dict] of pdf.context.enumerateIndirectObjects()) {
    if (!(dict instanceof PDFDict) || dict.get(PDFName.of('Type')) !== PDFName.of('FontDescriptor')) continue;
    try {
      const name = dict.lookup(PDFName.of('FontName'))?.decodeText();
      const stream = dict.lookup(PDFName.of('FontFile2')) || dict.lookup(PDFName.of('FontFile3'));
      if (!name || !(stream instanceof PDFRawStream)) continue;
      const bytes = Buffer.from(decodePDFRawStream(stream).decode());
      if (bytes.readUInt32BE(0) !== 0x10000 && bytes.toString('ascii',0,4) !== 'OTTO') continue;
      const face = fontkit.create(bytes);
      const id = createHash('sha256').update(bytes).digest('hex');
      faces.set(name, { bytes, id, face, usable: isEmbeddable(face) });
    } catch { /* The native writer can still use a PDF-specific font. */ }
  }
  return faces;
}

// pdf-lib membaca italicAngle (dan beberapa metrik lain) saat menyematkan font,
// bukan saat `embedFont` dipanggil. Sebagian penulis PDF membuang tabel `post`,
// sehingga penyematan gagal jauh di dalam `save()`. Periksa di depan supaya jalur
// ekspor bisa memilih pengganti sebelum menulis apa pun.
function isEmbeddable(face) {
  try {
    return Boolean(face.post) && Number.isFinite(face.italicAngle)
      && Number.isFinite(face.ascent) && Number.isFinite(face.descent)
      && Boolean(face.bbox) && Array.isArray(face.characterSet);
  } catch {
    return false;
  }
}

// Sebagian PDF hanya menyimpan subset huruf dengan cmap privat: teks asli
// tampil benar, tetapi huruf yang tidak ikut disubset akan menjadi kotak kosong
// bila teksnya diganti di objek asli. `characterSet` kosong berarti daftar
// hurufnya tidak bisa dipercaya, jadi jalur penggantian native dilewati.
function fontCovers(face, text) {
  try {
    if (!face?.usable || !Array.isArray(face.characterSet) || !face.characterSet.length) return false;
    const chars = new Set(face.characterSet);
    for (const char of String(text ?? '')) {
      if (!chars.has(char.codePointAt(0))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

module.exports = { embeddedFaces, isEmbeddable, fontCovers };
