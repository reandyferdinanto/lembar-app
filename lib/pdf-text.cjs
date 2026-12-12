const fs = require('node:fs');
const { init } = require('@embedpdf/pdfium');

let runtime;
function pdfium() {
  if (!runtime) {
    runtime = init({ wasmBinary: fs.readFileSync(require.resolve('@embedpdf/pdfium/pdfium.wasm')) })
      .then(api => { api.PDFiumExt_Init(); return api; });
  }
  return runtime;
}

// Map the editor's visible page (bottom-left origin) into PDF user space.
function pageFrame(target) {
  const { x, y, width: w, height: h } = target.getCropBox();
  const rotation = (target.getRotation().angle % 360 + 360) % 360;
  const matrix = {
    0: [1, 0, 0, 1, x, y], 90: [0, 1, -1, 0, x + w, y],
    180: [-1, 0, 0, -1, x + w, y + h], 270: [0, -1, 1, 0, x, y + h],
  }[rotation];
  return { matrix, width: rotation % 180 ? h : w, height: rotation % 180 ? w : h };
}

function withBuffer(api, length, use) {
  const ptr = api.pdfium.wasmExports.malloc(Math.max(1, length));
  if (!ptr) throw Error('Memori untuk memproses PDF tidak cukup.');
  try { return use(ptr); } finally { api.pdfium.wasmExports.free(ptr); }
}

function objectText(api, object, textPage) {
  const length = api.FPDFTextObj_GetText(object, textPage, 0, 0);
  if (!length) return '';
  return withBuffer(api, length, ptr => {
    api.FPDFTextObj_GetText(object, textPage, ptr, length);
    return api.pdfium.UTF16ToString(ptr);
  });
}

// Matriks PDFium disusun baris (a b 0 / c d 0 / e f 1). Anak Form XObject
// memakai ruang koordinat induknya, jadi posisinya harus dikalikan dulu.
function compose(child, parent) {
  return {
    a: child.a * parent.a + child.b * parent.c,
    b: child.a * parent.b + child.b * parent.d,
    c: child.c * parent.a + child.d * parent.c,
    d: child.c * parent.b + child.d * parent.d,
    e: child.e * parent.a + child.f * parent.c + parent.e,
    f: child.e * parent.b + child.f * parent.d + parent.f,
  };
}

function readObjects(api, page, frame) {
  const textPage = api.FPDFText_LoadPage(page);
  const objects = [];
  const [a,b,c,d,e,f] = frame.matrix;
  const IDENTITY = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  try {
    return withBuffer(api, 24, ptr => {
      // Teks digital sering dibungkus Form XObject (label pengiriman, hasil
      // printer, dokumen tata letak). Objek di dalamnya tetap bisa dipindah dan
      // dihapus lewat FPDFFormObj_*, jadi ditelusuri sampai kedalaman aman.
      const visit = (obj, container, parentMatrix, depth) => {
        if (!api.FPDFPageObj_GetMatrix(obj, ptr)) return;
        const local = {
          a: api.pdfium.HEAPF32[ptr / 4], b: api.pdfium.HEAPF32[ptr / 4 + 1],
          c: api.pdfium.HEAPF32[ptr / 4 + 2], d: api.pdfium.HEAPF32[ptr / 4 + 3],
          e: api.pdfium.HEAPF32[ptr / 4 + 4], f: api.pdfium.HEAPF32[ptr / 4 + 5],
        };
        const matrix = compose(local, parentMatrix);
        const type = api.FPDFPageObj_GetType(obj);
        if (type === 1) {
          const x = matrix.e - e, y = matrix.f - f;
          objects.push({ obj, container, x: a*x + b*y, baseline: frame.height - (c*x + d*y),
            text: objectText(api, obj, textPage) });
        } else if (type === 5 && depth < 4) {
          const count = api.FPDFFormObj_CountObjects(obj);
          for (let i = 0; i < count; i++) {
            visit(api.FPDFFormObj_GetObject(obj, i), obj, matrix, depth + 1);
          }
        }
      };
      const count = api.FPDFPage_CountObjects(page);
      for (let i = 0; i < count; i++) visit(api.FPDFPage_GetObject(page, i), null, IDENTITY, 0);
      return objects;
    });
  } finally { api.FPDFText_ClosePage(textPage); }
}

const compact = text => text.normalize('NFKC').replace(/\s/g, '');

function sourceObjects(item, objects, sx, sy) {
  const origin = item.moved || item;
  const x = origin.x * sx;
  const baseline = (item.baseline ?? origin.bottom) * sy;
  const tol = Math.max(0.6, (item.size || 10) * sy * 0.12);
  const candidates = objects.filter(o => Math.abs(o.baseline - baseline) <= tol &&
    o.x >= x - tol && o.x <= origin.right * sx + tol).sort((a,b) => a.x - b.x);
  const first = candidates[0];
  if (!first || Math.abs(first.x - x) > tol) return [];
  const expected = typeof item.before === 'string' ? compact(item.before) : null;
  if (expected === null) return candidates.length === 1 ? candidates : [];
  let actual = '';
  for (let i = 0; i < candidates.length; i++) {
    actual += compact(candidates[i].text);
    if (actual === expected) return candidates.slice(0, i + 1);
    if (!expected.startsWith(actual)) break;
  }
  return [];
}

function replaceText(api, page, object, text) {
  const bytes = (text.length + 1) * 2;
  return withBuffer(api, bytes, ptr => {
    api.pdfium.stringToUTF16(text, ptr, bytes);
    if (!api.FPDFText_SetText(object, ptr)) return false;
    // PDFium can report success even when the source subset lacks a character.
    const check = api.FPDFText_LoadPage(page);
    try { return objectText(api, object, check) === text; }
    finally { api.FPDFText_ClosePage(check); }
  });
}

function removeObject(api, page, entry) {
  if (entry.container) {
    if (!api.FPDFFormObj_RemoveObject(entry.container, entry.obj)) throw Error('Objek teks PDF gagal diganti.');
  } else if (!api.FPDFPage_RemoveObject(page, entry.obj)) {
    throw Error('Objek teks PDF gagal diganti.');
  }
  api.FPDFPageObj_Destroy(entry.obj);
}

function editPage(api, page, model, frame, remaining, masks, skip) {
  const objects = readObjects(api, page, frame);
  const sx = frame.width / model.width, sy = frame.height / model.height;
  const edits = model.items.filter(item => item.edited);
  const matches = edits.map(item => sourceObjects(item, objects, sx, sy));
  const all = matches.flat();
  if (matches.some(group => !group.length) || new Set(all).size !== all.length) return false;
  const [a,b,c,d] = frame.matrix;
  for (let i = 0; i < edits.length; i++) {
    const item = edits[i], group = matches[i], obj = group[0].obj;
    const origin = item.moved || item;
    const dx = (item.x - origin.x) * sx, dy = (origin.y - item.y) * sy;
    const unchanged = group.length === 1 && item.text === group[0].text;
    const hidden = api.FPDFTextObj_GetTextRenderMode(obj) === 3;
    // Teks di dalam Form XObject tidak bisa dititipkan ke objek lama dengan
    // aman, dan baris yang hurufnya tidak ada di subset font asli akan menjadi
    // kotak kosong. Keduanya dihapus lalu ditulis ulang dengan font pengganti.
    const rewrite = (Boolean(group[0].container) || skip?.(item)) && !unchanged;
    const kept = !rewrite && !hidden && item.text && !item.text.includes('\n') &&
      (unchanged || replaceText(api, page, obj, item.text));
    if (!kept) {
      for (const entry of group) removeObject(api, page, entry);
      if (item.text) remaining.add(item);
      continue;
    }
    withBuffer(api,16,ptr=>{
      let scale=1;
      if(api.FPDFPageObj_GetBounds(obj,ptr,ptr+4,ptr+8,ptr+12)){
        const [left,bottom,right,top]=api.pdfium.HEAPF32.slice(ptr/4,ptr/4+4);
        const width=Math.abs(a)*(right-left)+Math.abs(b)*(top-bottom);
        const available=frame.width-item.x*sx-2;
        if(width>available && width>0)scale=Math.min(1,Math.max(4,available)/width);
      }
      const x=group[0].x,y=frame.height-group[0].baseline;
      const anchorX=a*x+c*y+frame.matrix[4],anchorY=b*x+d*y+frame.matrix[5];
      api.FPDFPageObj_Transform(obj,scale,0,0,scale,
        (1-scale)*anchorX+a*dx+c*dy,(1-scale)*anchorY+b*dx+d*dy);
    });
    for (const entry of group.slice(1)) removeObject(api, page, entry);
  }
  if (!api.FPDFPage_GenerateContent(page)) throw Error('Koreksi halaman PDF gagal disimpan.');
  return true;
}

async function editNative(bytes, models, original, skip) {
  const remaining = new Set(), rebuild = new Set(), masks = new Set();
  const digital = models.filter(p => p.method === 'Teks PDF' && p.items.some(i => i.edited));
  if (!digital.length) return { bytes, remaining, rebuild, masks };
  const api = await pdfium();
  return withBuffer(api, bytes.length, ptr => {
    api.pdfium.HEAPU8.set(bytes, ptr);
    const doc = api.FPDF_LoadMemDocument(ptr, bytes.length, 0);
    if (!doc) throw Error('PDF asli gagal dibuka untuk penyuntingan.');
    try {
      for (const model of digital) {
        const page = api.FPDF_LoadPage(doc, model.number - 1);
        if (!page) throw Error('Halaman PDF gagal dibuka.');
        try {
          // Mengubah font, ukuran, ketebalan, atau warna tidak bisa dititipkan ke
          // objek teks lama: PDF hanya menyimpan nama font, bukan pilihan pengguna.
          // Halaman seperti ini digambar ulang agar gaya yang dipilih benar-benar
          // terlihat pada hasil unduhan.
          const restyle = model.items.some(i => i.edited && i.styleEdited);
          if (restyle || !editPage(api, page, model, pageFrame(original.getPage(model.number - 1)), remaining, masks, skip)) {
            rebuild.add(model.number);
          }
        } finally { api.FPDF_ClosePage(page); }
      }
      const writer = api.PDFiumExt_OpenFileWriter();
      try {
        if (!api.PDFiumExt_SaveAsCopy(doc, writer)) throw Error('PDF hasil koreksi gagal ditulis.');
        const length = api.PDFiumExt_GetFileWriterSize(writer);
        const result = withBuffer(api, length, dest => {
          api.PDFiumExt_GetFileWriterData(writer, dest, length);
          return Buffer.from(api.pdfium.HEAPU8.subarray(dest, dest + length));
        });
        return { bytes: result, remaining, rebuild, masks };
      } finally { api.PDFiumExt_CloseFileWriter(writer); }
    } finally { api.FPDF_CloseDocument(doc); }
  });
}

module.exports = { editNative, pageFrame };
