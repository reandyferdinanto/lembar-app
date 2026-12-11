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
      faces.set(name, { bytes, id, face });
    } catch { /* The native writer can still use a PDF-specific font. */ }
  }
  return faces;
}

module.exports = { embeddedFaces };
