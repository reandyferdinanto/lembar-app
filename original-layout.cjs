const {
  Document, Packer, Paragraph, ImageRun, PageOrientation,
  HorizontalPositionRelativeFrom, VerticalPositionRelativeFrom,
} = require('docx');

// Word supports pages up to 22 inches on each axis.
const MAX_POINTS = 22 * 72;
const MAX_RENDER_EDGE = 3100;

function pageSection(image, widthPt, heightPt, number) {
  const fit = Math.min(1, MAX_POINTS / Math.max(widthPt, heightPt));
  const width = Math.max(1, Math.round(widthPt * fit * 20));
  const height = Math.max(1, Math.round(heightPt * fit * 20));
  const landscape = width > height;
  const picture = new ImageRun({
    type: 'png', data: image,
    transformation: { width: width / 15, height: height / 15 },
    altText: { name: 'Halaman ' + number, description: 'Tampilan dokumen asli' },
    floating: {
      horizontalPosition: { relative: HorizontalPositionRelativeFrom.PAGE, offset: 0 },
      verticalPosition: { relative: VerticalPositionRelativeFrom.PAGE, offset: 0 },
      allowOverlap: true, behindDocument: true,
    },
  });
  return {
    properties: {
      page: {
        size: { width: Math.min(width,height), height: Math.max(width,height),
          orientation: landscape ? PageOrientation.LANDSCAPE : PageOrientation.PORTRAIT },
        margin: { top: 0, bottom: 0, left: 0, right: 0, header: 0, footer: 0 },
      },
    },
    children: [new Paragraph({ spacing: { before: 0, after: 0 }, children: [picture] })],
  };
}

async function originalLayoutDocx(doc, fromBot) {
  const bytes = Buffer.from(doc.original);
  const sections = [];
  if (doc.mime === 'application/pdf') {
    const { PDFParse } = fromBot('pdf-parse');
    const parser = new PDFParse({ data: bytes });
    try {
      const { pages } = await parser.getInfo({ parsePageInfo: true });
      for (const { pageNumber, width, height } of pages) {
        const scale = Math.min(3, MAX_RENDER_EDGE / Math.max(width,height));
        const render = await parser.getScreenshot({ partial: [pageNumber], scale, imageDataUrl: false });
        const image = render.pages[0]?.data;
        if (!image?.length) throw Error('Tidak dapat merender halaman ' + pageNumber);
        sections.push(pageSection(image, width, height, pageNumber));
      }
    } finally { await parser.destroy(); }
  } else {
    const sharp = fromBot('sharp');
    const input = sharp(bytes, { limitInputPixels: 60000000 });
    const metadata = await input.metadata();
    const rotated = [5,6,7,8].includes(metadata.orientation);
    const dpi = metadata.density || 96;
    const width = (rotated ? metadata.height : metadata.width) * 72 / dpi;
    const height = (rotated ? metadata.width : metadata.height) * 72 / dpi;
    const image = await input.rotate().resize({ width: MAX_RENDER_EDGE, height: MAX_RENDER_EDGE,
      fit: 'inside', withoutEnlargement: true }).png().toBuffer();
    sections.push(pageSection(image, width, height, 1));
  }
  if (!sections.length) throw Error('Dokumen sumber tidak memiliki halaman.');
  return Packer.toBuffer(new Document({ title: doc.name, sections }));
}
module.exports = { originalLayoutDocx, pageSection };
