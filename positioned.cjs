const path = require('node:path');
const fs = require('node:fs');
const {
  Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell,
  WidthType, BorderStyle, VerticalAlign, TableLayoutType, TableAnchorType, OverlapType, HeightRule,
} = require('docx');
const { pageSection } = require('./original-layout.cjs');
const tableDetect = require('./tableDetect.cjs');
const gridDetect = require('./gridDetect.cjs');

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
// Word membatasi halaman 22 inci; semua koordinat item/tabel disimpan dalam
// ruang yang sudah diperkecil ke batas ini supaya aman untuk docx dan xlsx.
const FIT_EDGE = 1584;
const fitPage = (width, height) => {
  const fit = Math.min(1, FIT_EDGE / Math.max(width, height));
  return { fit, width: width * fit, height: height * fit };
};
const hex = rgb => rgb.map(c => c.toString(16).padStart(2,'0')).join('');
const clean = text => String(text).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,'').trim();
const median = values => {
  const list = values.filter(Number.isFinite).sort((a, b) => a - b);
  return list.length ? list[Math.floor(list.length / 2)] : 0;
};
// Median berbobot dipakai untuk ukuran huruf: satu angka besar dalam satu sel
// tidak boleh menentukan ukuran seluruh tabel.
const weightedMedian = entries => {
  const list = entries.filter(entry => Number.isFinite(entry.value) && entry.value > 0)
    .sort((a, b) => a.value - b.value);
  const total = list.reduce((sum, entry) => sum + (entry.weight || 1), 0);
  let seen = 0;
  for (const entry of list) {
    seen += entry.weight || 1;
    if (seen >= total / 2) return entry.value;
  }
  return list.length ? list.at(-1).value : 0;
};
function languageOptions(dir) {
  fs.mkdirSync(dir,{recursive:true});
  for (const lang of ['ind','eng']) {
    const file=lang+'.traineddata.gz', dest=path.join(dir,file);
    if(!fs.existsSync(dest)) fs.copyFileSync(path.join(path.dirname(require.resolve('@tesseract.js-data/'+lang)),'4.0.0_best_int',file),dest);
  }
  return {langPath:dir,cachePath:dir};
}

// Sample the paper around each word and its ink before removing the old glyphs.
// Kotak diperlebar sedikit supaya sisa anti-aliasing (yang tampak sebagai bayangan
// teks lama di Word) ikut terhapus.
function erase(raw, w, h, box, sample) {
  const x0=clamp(Math.floor(box.x0)-3,0,w-1), x1=clamp(Math.ceil(box.x1)+3,x0+1,w);
  const y0=clamp(Math.floor(box.y0)-2,0,h-1), y1=clamp(Math.ceil(box.y1)+2,y0+1,h);
  const rgb=(x,y)=>[...raw.subarray((w*y+x)*3,(w*y+x)*3+3)];
  const border=[];
  for(let x=x0;x<x1;x+=2)border.push(rgb(x,Math.max(0,y0-1)),rgb(x,Math.min(h-1,y1)));
  for(let y=y0;y<y1;y+=2)border.push(rgb(Math.max(0,x0-1),y),rgb(Math.min(w-1,x1),y));
  // Warna pengisi diambil dari bagian terang tepi kotak (kertas), bukan nilai
  // tengah: bila kotak menyentuh garis tabel, nilai tengahnya abu-abu dan hasil
  // hapusnya tampak sebagai blok kelabu.
  const lum=p=>p[0]*.2126+p[1]*.7152+p[2]*.0722;
  const sorted=[...border].sort((a,b)=>lum(a)-lum(b));
  const bg=(sorted.length?sorted[Math.min(sorted.length-1,Math.floor(sorted.length*.7))]:[255,255,255]).slice();
  if(sample)sample.paper=hex(bg);
  let max=0;
  for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++){
    const k=(y*w+x)*3;
    const delta=Math.abs(raw[k]-bg[0])+Math.abs(raw[k+1]-bg[1])+Math.abs(raw[k+2]-bg[2]);
    if(delta>max)max=delta;
  }
  // Warna diambil dari titik terpekat (bukan piksel tergelap tunggal): huruf abu
  // pada hasil pindai tetap abu, tidak berubah menjadi hitam pekat.
  const core=[[],[],[]];
  for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++){
    const k=(y*w+x)*3;
    const delta=Math.abs(raw[k]-bg[0])+Math.abs(raw[k+1]-bg[1])+Math.abs(raw[k+2]-bg[2]);
    if(max&&delta>=max*.6&&core[0].length<8192){core[0].push(raw[k]);core[1].push(raw[k+1]);core[2].push(raw[k+2]);}
    raw[k]=bg[0];raw[k+1]=bg[1];raw[k+2]=bg[2];
  }
  const ink=core[0].length?core.map(list=>list.sort((a,b)=>a-b)[Math.floor(list.length/2)]):bg;
  return hex(ink);
}

// Small totals printed between two captions can be joined into a single OCR
// word. Split such a line at blank pixel rows and re-read its individual rows.
async function repairJoinedLines(blocks, image, worker, sharp) {
  const lines=(blocks||[]).flatMap(b=>b.paragraphs.flatMap(p=>p.lines));
  let attempts=0;
  for(const line of lines){
    const words=line.words;
    if(words.length<3 || attempts>=24)continue;
    const heights=words.map(w=>w.bbox.y1-w.bbox.y0).sort((a,b)=>a-b);
    const typical=heights[Math.floor((heights.length-1)/2)];
    if(!words.some(w=>w.confidence<75 && w.bbox.y1-w.bbox.y0>typical*1.75))continue;
    const left=Math.max(0,Math.min(...words.map(w=>w.bbox.x0))-2);
    const right=Math.min(image.info.width,Math.max(...words.map(w=>w.bbox.x1))+2);
    const top=Math.max(0,Math.min(...words.map(w=>w.bbox.y0))-1);
    const bottom=Math.min(image.info.height,Math.max(...words.map(w=>w.bbox.y1))+1);
    const bands=[];
    for(let y=top;y<bottom;y++){
      let ink=0;
      for(let x=left;x<right;x++){
        const k=(image.info.width*y+x)*3;
        if(Math.min(image.data[k],image.data[k+1],image.data[k+2])<145)ink++;
      }
      if(ink<2)continue;
      const band=bands.at(-1);
      if(band && y-band.end<=Math.max(2,typical*.15))band.end=y;
      else bands.push({start:y,end:y});
    }
    if(bands.length!==2 || bands.some(b=>b.end-b.start<typical*.45))continue;
    attempts++;
    const replacement=[];
    for(const band of bands){
      const h=band.end-band.start+1;
      const crop=await sharp(image.data,{raw:image.info}).extract({left,top:band.start,width:right-left,height:h})
        .extend({top:10,bottom:10,left:10,right:10,background:'white'}).png().toBuffer();
      await worker.setParameters({tessedit_pageseg_mode:'7'});
      let result;
      try{result=await worker.recognize(crop,{},{blocks:true});}
      finally{await worker.setParameters({tessedit_pageseg_mode:'3'});}
      const found=(result.data.blocks||[]).flatMap(b=>b.paragraphs.flatMap(p=>p.lines.flatMap(l=>l.words)));
      if(!found.length)break;
      for(const w of found){
        const a=w.bbox;
        w.bbox={x0:a.x0+left-10,x1:a.x1+left-10,y0:a.y0+band.start-10,y1:a.y1+band.start-10};
      }
      replacement.push(...found);
    }
    if(replacement.length>0 && replacement.at(-1).bbox.y0>=bands[1].start-2){
      // Hasil baca ulang hanya dipakai kalau isinya tidak lebih buruk dari baris
      // aslinya; potongan gambar yang salah tebak tidak boleh menghapus teks benar.
      const letters=value=>String(value).replace(/[^A-Za-z0-9]/g,'').length;
      const before=words.map(w=>w.text).join(' ').replace(/\s+/g,' ').trim();
      const after=replacement.map(w=>w.text).join(' ').replace(/\s+/g,' ').trim();
      const score=list=>list.reduce((n,w)=>n+(w.confidence||0),0)/Math.max(1,list.length);
      if(letters(after)>=letters(before)*.7 && score(replacement)>=score(words)-5)line.words=replacement;
    }
  }
}

// OCR tidak melaporkan ukuran huruf maupun beratnya. Ketebalan tinta diukur
// langsung dari gambar: tinggi tinta menentukan ukuran huruf, sedangkan lebar
// goresan per tinggi menentukan apakah hurufnya tebal (bold). Tanpa ini semua
// teks hasil pindai diekspor dengan satu berat dan ukuran tebakan.
function inkMetrics(image, box) {
  const w=image.info.width,h=image.info.height,data=image.data,ch=image.info.channels||3;
  const x0=clamp(Math.floor(box.x0),0,w-1),x1=clamp(Math.ceil(box.x1),x0+1,w);
  const y0=clamp(Math.floor(box.y0),0,h-1),y1=clamp(Math.ceil(box.y1),y0+1,h);
  const at=(x,y)=>{const k=(y*w+x)*ch;return [data[k],data[k+1],data[k+2]];};
  const border=[];
  for(let x=x0;x<x1;x+=2)border.push(at(x,Math.max(0,y0-1)),at(x,Math.min(h-1,y1)));
  for(let y=y0;y<y1;y+=2)border.push(at(Math.max(0,x0-1),y),at(Math.min(w-1,x1),y));
  const bg=[0,1,2].map(i=>border.map(p=>p[i]).sort((a,b)=>a-b)[Math.floor(border.length/2)]);
  let prev=false;
  const rowInk=[],rowRuns=[];
  for(let y=y0;y<y1;y++){
    let count=0,spans=0;
    prev=false;
    for(let x=x0;x<x1;x++){
      const p=at(x,y);
      const dark=Math.abs(p[0]-bg[0])+Math.abs(p[1]-bg[1])+Math.abs(p[2]-bg[2])>160;
      if(!dark){prev=false;continue;}
      count++;if(!prev)spans++;prev=true;
    }
    rowInk[y-y0]=count;rowRuns[y-y0]=spans;
  }
  // Kotak OCR kadang memuat potongan baris lain (mis. angka besar di atasnya).
  // Ukuran huruf diambil dari pita tinta yang paling banyak, bukan dari seluruh
  // tinggi kotak, supaya "Dari" tidak diukur setinggi angka di atasnya.
  let bandTop=-1,bandBottom=-1,bandInk=-1;
  for(let i=0;i<rowInk.length;i++){
    if(!rowInk[i])continue;
    let end=i;
    while(end+1<rowInk.length&&rowInk[end+1])end++;
    const weight=rowInk.slice(i,end+1).reduce((a,b)=>a+b,0);
    if(weight>bandInk){bandInk=weight;bandTop=i;bandBottom=end;}
    i=end;
  }
  if(bandTop<0)return {ink:0,runs:0,height:0};
  let ink=0,runs=0;
  for(let i=bandTop;i<=bandBottom;i++){ink+=rowInk[i];runs+=rowRuns[i];}
  return {ink,runs,height:bandBottom-bandTop+1,bottom:y0+bandBottom+1};
}

// Tinggi tinta dibagi porsi huruf yang biasanya terpakai: huruf berekor
// (g,j,p,q,y) memakai seluruh tinggi, huruf besar setinggi kapital, dan huruf
// kecil tanpa ascender hanya setinggi x.
function inkFontSize(text, inkHeightPt) {
  const t=String(text||'');
  const lower=t.replace(/[^a-z]/g,'');
  // Huruf besar (termasuk angka) setinggi kapital, huruf kecil bisa lebih pendek
  // atau punya ekor di bawah garis.
  const share=/[gjpqy]/.test(lower)?0.92:/[A-Z0-9]/.test(t)?0.716:/[bdfhklt]/.test(lower)?0.75:0.55;
  return clamp(inkHeightPt/share,2,160);
}

function ocrItems(blocks, image, scale) {
  const items=[];
  // OCR sometimes reads large colored logo fragments or chart strokes as letters.
  const words=blocks?.flatMap(b=>b.paragraphs.flatMap(p=>p.lines.flatMap(l=>l.words))) || [];
  const heights=words.map(w=>w.bbox.y1-w.bbox.y0).sort((a,b)=>a-b);
  const typical=heights[Math.floor(heights.length/2)]||0;
  function hasBrightInk(box) {
    for(let y=box.y0;y<box.y1;y+=2)for(let x=box.x0;x<box.x1;x+=2){
      const k=(y*image.info.width+x)*3;
      const r=image.data[k],g=image.data[k+1],b=image.data[k+2];
      if(Math.max(r,g,b)-Math.min(r,g,b)>140)return true;
    }
    return false;
  }
  for(const b of blocks||[])for(const p of b.paragraphs)for(const line of p.lines){
    let run;
    for(const word of line.words){
      const text=clean(word.text), box=word.bbox;
      if(!text)continue;
      // Garis bagan/kotak dan bilah grafik sering terbaca sebagai deretan tanda.
      // Tanda seperti itu dibiarkan apa adanya di latar: menuliskannya sebagai
      // teks justru menghapus bilah berwarna asli dan menggantinya dengan coretan.
      if(/^[—–_=~|]+$/.test(text))continue;
      const height=box.y1-box.y0, width=box.x1-box.x0;
      if(height<2 || width<1 || (width>height*8 && text.length<4))continue;
      if((height>typical*1.8 && text.length<=2 || word.confidence<50 && width>height*1.8) && hasBrightInk(box))continue;
      // Diukur sebelum tinta lama dihapus dari latar.
      const ink=inkMetrics(image,box);
      // Bidang tinta pejal (bilah grafik, blok warna) bukan huruf. Dibiarkan utuh
      // di latar supaya warnanya tetap seperti dokumen aslinya. Tinta rata per
      // baris paling tebal membedakannya dari huruf yang punya celah.
      const solid=ink.height>0?ink.ink/(ink.height*Math.max(1,width)):0;
      if(ink.ink>0 && (solid>.62 || ink.ink/Math.max(1,height*width)>.55))continue;
      const sample={};
      const color=erase(image.data,image.info.width,image.info.height,box,sample);
      const x=box.x0/scale,y=box.y0/scale,r=box.x1/scale,bt=box.y1/scale;
      const boxH=height/scale;
      const size=ink.height?inkFontSize(text,ink.height/scale):boxH;
      const baseline=(ink.height?ink.bottom/scale:bt)-(/[gjpqy]/.test(text)?0.212:0.045)*size;
      const stroke=ink.runs?ink.ink/ink.runs/scale:0;
      const bold=text.replace(/[^A-Za-z0-9]/g,'').length>1 && stroke>size*.14+.38;
      const conf=Math.round(clamp(word.confidence||0,0,100));
      if(process.env.LEMBAR_DEBUG_INK)console.log('INK',JSON.stringify(text),'box',width.toFixed(1)+'x'+height.toFixed(1),'conf',word.confidence,'ink',ink.ink,'solid',solid.toFixed(2),'fill',(ink.ink/Math.max(1,height*width)).toFixed(2));
      const sameStyle=run && Math.abs(run.size-size)<=Math.max(1,run.size*.25)
        && (run.chars<2 || text.length<2 || Boolean(run.bold)===bold);
      if(sameStyle && x>=run.x && x-run.right<boxH*.9 && Math.abs(bt-run.bottom)<boxH*.4 && color.slice(0,1)===run.color.slice(0,1)){
        // Label berhuruf jarang sering terpecah OCR menjadi beberapa potongan.
        // Spasi hanya ditambahkan bila celahnya memang selebar spasi.
        const gap=x-run.right;
        run.text+=(gap<Math.min(Math.max(boxH,run.bottom-run.y)*.3,1.1)?'':' ')+text;
        run.y=Math.min(run.y,y);run.right=r;run.bottom=Math.max(run.bottom,bt);
        run.conf=Math.min(run.conf,conf);
        // Ukuran satu baris yang digabung dari beberapa potongan: rata-rata
        // berbobot jumlah huruf, bukan potongan terbesar.
        run.size=(run.size*run.chars+size*text.length)/Math.max(1,run.chars+text.length);
        run.baseline=(run.baseline*run.chars+baseline*text.length)/(run.chars+text.length);
        // Berat ditentukan suara terbanyak per huruf, supaya label biasa yang
        // menempel pada angka tebal tidak ikut menjadi tebal seluruhnya.
        run.boldChars+=bold?text.length:0;run.chars+=text.length;
        run.bold=run.boldChars/Math.max(1,run.chars)>.6||undefined;
      }else{
        run={text,x,y,right:r,bottom:bt,color,paper:sample.paper,conf,size,baseline,boldChars:bold?text.length:0,chars:text.length};
        run.bold=bold||undefined;
        items.push(run);
      }
    }
  }
  return items;
}

// Native text has exact spelling and font metrics. Prefer it over matching OCR
// in digital PDFs and keep OCR-only regions from screenshots on mixed pages.
async function nativePageItems(page, width, height) {
  const view=page.getViewport({scale:1});
  const sx=width/view.width, sy=height/view.height;
  const text=await page.getTextContent();
  const items=[];
  for(const item of text.items){
    if(!clean(item.str||''))continue;
    const [a,b,c,d,e,f]=item.transform;
    const [x,y]=view.convertToViewportPoint(e,f);
    const h=Math.hypot(c,d)*(view.userUnit||1)*sy;
    // Rotated writing is captured in the image OCR pass.
    if(Math.abs(b)>Math.abs(a)*.15 || h<1)continue;
    const left=x*sx, top=y*sy-h*.8;
    const right=left+item.width*(view.userUnit||1)*sx;
    if(right<=left)continue;
    items.push({text:item.str,x:left,y:top,right,bottom:y*sy+h*.12,size:h,color:'222222',conf:100});
  }
  return items;
}

async function* positionedPages(doc, deps, dataDir) {
  const sharp=deps('sharp');
  const bytes=Buffer.from(doc.original);
  const pdf=doc.mime==='application/pdf'?new (deps('pdf-parse').PDFParse)({data:bytes}):null;
  let worker, pdfJsDoc;
  try {
    if(pdf){
      const pdfjs=await import(require('node:url').pathToFileURL(deps.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href);
      pdfJsDoc=await pdfjs.getDocument({data:new Uint8Array(bytes),isEvalSupported:false}).promise;
    }
    const pages=pdf?(await pdf.getInfo({parsePageInfo:true})).pages:[{pageNumber:1}];
    if(!pages.length)throw Error('Tidak ada halaman sumber.');
    for(const page of pages){
      let {width,height}=page, input;
      if(pdf){
        const scale=Math.min(3,3100/Math.max(width,height));
        input=(await pdf.getScreenshot({partial:[page.pageNumber],scale,imageDataUrl:false})).pages[0].data;
      }else{
        const meta=await sharp(bytes).metadata();
        const swap=[5,6,7,8].includes(meta.orientation);
        width=(swap?meta.height:meta.width)*72/(meta.density||96);
        height=(swap?meta.width:meta.height)*72/(meta.density||96);
        input=await sharp(bytes).rotate().resize({width:3100,height:3100,fit:'inside',withoutEnlargement:true}).png().toBuffer();
      }
      const fit=fitPage(width,height);width=fit.width;height=fit.height;
      const image=await sharp(input).flatten({background:'white'}).toColourspace('srgb').removeAlpha().raw().toBuffer({resolveWithObject:true});
      const scale=image.info.width/width;
      if(!worker)worker=await deps('tesseract.js').createWorker(['ind','eng'],1,languageOptions(path.join(dataDir,'languages')));
      // Salinan abu-abu diambil sebelum tulisan dihapus, supaya garis tabel utuh.
      const gray=gridDetect.toGray(image.data,image.info.channels||3,image.info.width,image.info.height);
      const rules=gridDetect.findRules(gray,image.info.width,image.info.height);
      // OCR dijalankan tanpa garis kotak agar baris teks tidak menempel garis.
      let ocrImage=input;
      if(rules.horizontals.length>=3&&rules.verticals.length>=2){
        try{
          const clean=gridDetect.stripRules(gray,image.info.width,image.info.height,rules);
          ocrImage=await sharp(clean,{raw:{width:image.info.width,height:image.info.height,channels:1}}).png().toBuffer();
        }catch{ocrImage=input;}
      }
      const {data}=await worker.recognize(ocrImage,{},{blocks:true});
      await repairJoinedLines(data.blocks,image,worker,sharp);
      let items=ocrItems(data.blocks,image,scale);
      let digital=false;
      if(pdfJsDoc){
        const native=await nativePageItems(await pdfJsDoc.getPage(page.pageNumber),width,height);
        if(native.length){
          digital=true;
          const intersects=(a,b)=>Math.max(0,Math.min(a.right,b.right)-Math.max(a.x,b.x))*Math.max(0,Math.min(a.bottom,b.bottom)-Math.max(a.y,b.y));
          items=items.filter(a=>!native.some(b=>intersects(a,b)>.45*Math.min((a.right-a.x)*(a.bottom-a.y),(b.right-b.x)*(b.bottom-b.y))));
          for(const item of native){
            erase(image.data,image.info.width,image.info.height,{x0:item.x*scale,x1:item.right*scale,y0:item.y*scale,y1:item.bottom*scale});
            items.push(item);
          }
        }
      }
      const background=await sharp(image.data,{raw:image.info}).png().toBuffer();
      const tables=tablesForPage({gray,channels:1,width:image.info.width,height:image.info.height,rules},items,scale);
      yield {number:page.pageNumber,width,height,background,items,tables,method:digital?'Teks PDF':'OCR lokal'};
    }
  }finally{try{if(worker)await worker.terminate();}finally{if(pdfJsDoc)await pdfJsDoc.destroy();if(pdf)await pdf.destroy();}}
}

function detectPageTables(items){
  try{
    return tableDetect.detectTables((items||[]).map(item=>({text:item.text,x0:item.x,x1:item.right,y0:item.y,y1:item.bottom})));
  }catch{return [];}
}

// Geometri tabel untuk satu halaman. Dipakai saat membaca dokumen maupun saat
// mengekspor dokumen lama, supaya keduanya memakai aturan yang sama.
function tablesForPage(pixels, items, scale){
  let tables=[];
  try{
    const pixelItems=(items||[]).map(item=>({text:item.text,x0:item.x*scale,x1:item.right*scale,y0:item.y*scale,y1:item.bottom*scale}));
    tables=gridDetect.tablesFromRules(pixels,pixelItems)
      .map(table=>({
        block:table.block,
        columns:table.columns.map(column=>({x0:column.x0/scale,x1:column.x1/scale})),
        bands:table.bands.map(band=>({top:band.top/scale,bottom:band.bottom/scale})),
        x0:table.x0/scale,x1:table.x1/scale,top:table.top/scale,bottom:table.bottom/scale,
        rules:true
      }));
  }catch{tables=[];}
  // Kolom yang hanya sejajar (tanpa garis kotak tercetak) tetap dibaca sebagai
  // tabel, tetapi tidak boleh digambar ulang dengan garis: dokumen aslinya
  // memang tanpa kotak, dan menambahkan garis membuat hasilnya terlihat kaku.
  if(!tables.length)tables=detectPageTables(items).map(table=>({...table,rules:false}));
  return tables;
}

// Tabel dari dokumen lama belum menyimpan penanda `rules`. Tebak dari rasio
// tinggi baris terhadap tinggi teks: baris bertali garis lebih longgar daripada
// blok teks yang hanya sejajar.
function tableHasRules(table,items){
  if(table.rules===true||table.rules===false)return table.rules;
  const bands=(table.bands||[]).map(band=>band.bottom-band.top).filter(value=>value>0);
  const inside=(items||[]).filter(item=>{
    const cx=(item.x+item.right)/2, cy=(item.y+item.bottom)/2;
    return cx>table.x0-1&&cx<table.x1+1&&cy>table.top-1&&cy<table.bottom+1;
  });
  const text=inside.map(item=>item.bottom-item.y).filter(value=>value>0);
  if(!bands.length||!text.length)return true;
  return median(bands)>1.5*median(text);
}

// Lebar teks dalam satuan point untuk font dan ukuran tertentu. Canvas mengukur
// lebar dalam px untuk huruf seukuran px, dan lebar huruf berskala lurus dengan
// ukurannya: 16 px Arial selebar 16 pt Arial (dalam satuan masing-masing).
function widthAt(measure,text,family,bold,italic,sizePt){
  measure.font=(italic?'italic ':'')+(bold?'bold ':'')+'100px '+(family==='Times New Roman'?'"Times New Roman"':family);
  return measure.measureText(String(text||' ')).width*sizePt/100;
}

// Tabel mengambang di posisi yang sama dengan grid cetak. Bila dokumen aslinya
// memakai garis kotak, garis itu diganti tabel Word asli; bila hanya kolom yang
// sejajar, tabel dibiarkan tanpa garis agar tampilannya tidak berubah menjadi
// kotak-kotak.
function wordTable(table,twips,font,measure,items){
  const family=font||'Arial';
  const ruled=tableHasRules(table,items);
  const matrix=[table.block.headers,...table.block.rows];
  const cols=matrix[0].length;
  const total=clamp(table.x1-table.x0,40,2000);
  const raw=table.columns.slice(0,cols).map(column=>Math.max(8,column.x1-column.x0));
  while(raw.length<cols)raw.push(total/cols);
  const sum=raw.reduce((a,b)=>a+b,0)||total;
  const pad=ruled?Math.max(4,Math.round(total*0.008)):1;
  const inside=(items||[]).filter(item=>{
    const cx=(item.x+item.right)/2, cy=(item.y+item.bottom)/2;
    return cx>table.x0-1&&cx<table.x1+1&&cy>table.top-1&&cy<table.bottom+1;
  });
  const textHeights=inside.map(item=>item.bottom-item.y).filter(value=>value>0);
  const textSizes=inside.map(item=>({value:item.size,weight:Math.max(1,String(item.text).replace(/\s/g,'').length)}));
  const bands=table.bands.map(band=>band.bottom-band.top).filter(value=>value>0);
  // Ukuran sel memakai hasil ukur tinta; kotak baris dipakai sebagai cadangan
  // untuk dokumen yang dibaca sebelum pengukuran tinta tersedia.
  const size=clamp(weightedMedian(textSizes)||median(textHeights)*1.35,5,14);
  // Kolom mengikuti garis asli, tetapi dilebarkan bila teksnya butuh ruang lebih
  // supaya tidak terlipat menjadi dua baris seperti "Rp" / "0".
  const widths=raw.map(width=>width/sum*total);
  for(let c=0;c<cols;c++){
    const need=Math.max(...matrix.map(row=>widthAt(measure,row[c]??' ',family,false,false,size)))+pad*2+1;
    if(need>widths[c])widths[c]=need;
  }
  const dxa=widths.map(value=>Math.max(24,Math.round(value*20)));
  const none={style:BorderStyle.NONE,size:0,color:'FFFFFF'};
  const border=ruled?{style:BorderStyle.SINGLE,size:4,color:'C9D2C6'}:none;
  const borders={top:border,bottom:border,left:border,right:border,insideHorizontal:border,insideVertical:border};
  const bandsInfo=table.bands||[],columnsInfo=table.columns||[];
  // Berat huruf per sel mengikuti teks aslinya. Pada tabel identitas, label
  // kolom biasa tetapi nilainya tebal; tanpa ini semua sel tercetak sama berat.
  const cellBold=(rowIndex,colIndex)=>{
    const band=bandsInfo[rowIndex], column=columnsInfo[colIndex];
    if(band&&column){
      let chars=0,boldChars=0;
      for(const item of inside){
        const cx=(item.x+item.right)/2, cy=(item.y+item.bottom)/2;
        if(cx<column.x0-1||cx>column.x1+1||cy<band.top-1||cy>band.bottom+1)continue;
        const count=String(item.text).replace(/\s/g,'').length;
        chars+=count;
        if(item.bold)boldChars+=count;
      }
      if(chars>0)return boldChars/chars>.6;
    }
    return ruled&&rowIndex===0;
  };
  // Tinggi baris = jarak ke puncak pita berikutnya, bukan tinggi tintanya. Bekas
  // baris asli yang dihapus dari latar berjarak selebar itu, jadi hanya dengan
  // jarak yang sama teks baru duduk tepat di atas lubang yang ditinggalkannya.
  const rowHeight=index=>{
    const band=bandsInfo[index];
    if(!band)return 0;
    const next=bandsInfo[index+1];
    const end=next?next.top:(table.bottom>band.top?table.bottom:band.bottom);
    return Math.max(0,end-band.top);
  };
  const rows=matrix.map((values,index)=>new TableRow({
    ...(rowHeight(index)>0?{
      height:{value:Math.max(120,Math.round(rowHeight(index)*20)),rule:HeightRule.ATLEAST},
    }:{}),
    children:Array.from({length:cols},(_,c)=>new TableCell({
      width:{size:dxa[c],type:WidthType.DXA},
      ...(ruled?{shading:{fill:'FFFFFF'}}:{}),
      margins:{top:ruled?8:2,bottom:ruled?8:2,left:pad,right:pad},
      verticalAlign:bandsInfo[index]?VerticalAlign.TOP:VerticalAlign.CENTER,
      children:[new Paragraph({
        spacing:{before:0,after:0},
        children:[new TextRun({text:String(values[c]??'')||' ',font:family,size:Math.max(8,Math.round(size*2)),bold:cellBold(index,c)})]
      })]
    }))
  }));
  return new Table({
    rows,
    width:{size:dxa.reduce((a,b)=>a+b,0),type:WidthType.DXA},
    columnWidths:dxa,
    layout:TableLayoutType.FIXED,
    borders,
    float:{
      horizontalAnchor:TableAnchorType.PAGE,
      verticalAnchor:TableAnchorType.PAGE,
      absoluteHorizontalPosition:twips(table.x0),
      absoluteVerticalPosition:twips(table.top),
      overlap:OverlapType.NEVER
    }
  });
}

// OCR memecah satu baris menjadi beberapa kata. Bila tiap kata ditulis sebagai
// kotak sendiri, jarak antar kata melebar dan baris terlihat renggang. Kata-kata
// yang berdekatan pada garis yang sama digabung dulu, sehingga teks mengalir
// wajar seperti aslinya.
function mergeLineItems(items){
  const sorted=[...items].sort((a,b)=>(a.y-b.y)||(a.x-b.x));
  const out=[];
  // Berat huruf dihitung per huruf, bukan per potongan kata: label biasa yang
  // menempel pada angka tebal tidak ikut tercetak tebal seluruhnya.
  const charsOf=item=>Number.isFinite(item.chars)?item.chars:String(item.text).replace(/\s/g,'').length;
  const boldOf=item=>Number.isFinite(item.boldChars)?item.boldChars:(item.bold?charsOf(item):0);
  for(const item of sorted){
    const prev=out.at(-1);
    if(prev&&!String(prev.text).includes('\n')&&!String(item.text).includes('\n')){
      const ph=prev.bottom-prev.y, h=item.bottom-item.y;
      const sameLine=Math.abs((item.y+item.bottom)/2-(prev.y+prev.bottom)/2)<Math.max(h,ph)*.45;
      const gap=item.x-prev.right;
      if(sameLine&&gap>=-1&&gap<Math.max(h,ph)*.7){
        prev.text+=(gap<Math.min(Math.max(h,ph)*.3,1.1)?'':' ')+item.text;
        prev.right=Math.max(prev.right,item.right);
        prev.bottom=Math.max(prev.bottom,item.bottom);
        prev.y=Math.min(prev.y,item.y);
        if(Number.isFinite(item.size)&&item.size>0){
          // Rata-rata berbobot huruf supaya satu angka besar tidak menyeret
          // seluruh baris menjadi besar.
          prev.size=((prev.size||item.size)*charsOf(prev)+item.size*charsOf(item))/Math.max(1,charsOf(prev)+charsOf(item));
        }
        prev.chars=charsOf(prev)+charsOf(item);
        prev.boldChars=(prev.bold?charsOf(prev):boldOf(prev))+boldOf(item);
        prev.bold=prev.boldChars/Math.max(1,prev.chars)>.6||undefined;
        continue;
      }
    }
    const clone={...item};
    clone.chars=charsOf(clone);
    clone.boldChars=boldOf(clone);
    clone.bold=clone.boldChars/Math.max(1,clone.chars)>.6||undefined;
    out.push(clone);
  }
  return out;
}

function wordPage(page,measure,font){
  const section=pageSection(page.background,page.width,page.height,page.number);
  const twips=n=>Math.round(n*20);
  const tables=page.tables||[];
  const inTable=item=>{
    const cx=(item.x+item.right)/2, cy=(item.y+item.bottom)/2;
    return tables.some(table=>cx>table.x0-1&&cx<table.x1+1&&cy>table.top-1&&cy<table.bottom+1);
  };
  const outside=mergeLineItems(page.items.filter(item=>!(tables.length&&inTable(item))));
  // Jarak ke teks berikutnya pada garis yang sama: batas lebar yang aman supaya
  // teks tidak menabrak kolom sebelah.
  const nextGap=item=>{
    let best=Infinity;
    const h=item.bottom-item.y;
    for(const other of outside){
      if(other===item||other.x<=item.x+1)continue;
      const oh=other.bottom-other.y;
      if(Math.abs((other.y+other.bottom)/2-(item.y+item.bottom)/2)>Math.max(h,oh)*.5)continue;
      if(other.x<best)best=other.x;
    }
    return Number.isFinite(best)?Math.max(6,best-item.x-1):Infinity;
  };
  for(const item of outside){
    // Wilayah ragu berisi beberapa baris. Semua baris ditulis dalam satu paragraf
    // dengan pemisah baris supaya jaraknya mengikuti Word (bukan menumpuk).
    const rows=String(item.text).split('\n').map(text=>text.trim()).filter(Boolean);
    if(!rows.length)continue;
    const height=item.bottom-item.y, width=item.right-item.x;
    const lineH=height/rows.length;
    // "Ikuti asli": font dan gaya tiap baris dari dokumen. Bila pengguna
    // memilih satu font, semua baris memakai font itu tanpa bold/miring.
    const family=font||item.font||'Arial';
    const bold=font?false:Boolean(item.bold);
    const italic=font?false:Boolean(item.italic);
    const spec=(italic?'italic ':'')+(bold?'bold ':'');
    const quote=family==='Times New Roman'?'"Times New Roman"':family;
    const measureAt=(text,px)=>{measure.font=spec+px+'px '+quote;return measure.measureText(text).width;};
    // Ukuran huruf diambil dari hasil ukur tinta saat membaca (item.size).
    // Wilayah ragu menyimpan jarak antar baris, bukan ukuran huruf, jadi tetap
    // memakai rumus tinggi kotak.
    const fallback=rows.length>1?lineH*.83:lineH*1.13;
    const size=clamp(item.region||!Number.isFinite(item.size)||item.size<=0?fallback:item.size,3,160);
    let want=width;
    // Kotak OCR adalah batas tinta aslinya, jadi teks tidak boleh melewatinya.
    // Bila font pengganti sedikit lebih lebar, huruf diperkecil seperlunya
    // (paling banyak 30%) supaya baris berikutnya tidak tertabrak.
    const room=Math.max(6,Math.min(page.width-item.x-2,nextGap(item)));
    const target=Math.max(6,Math.min(width,room)*.98);
    const runs=rows.map((text,index)=>{
      let sizeUse=size;
      let natural=measureAt(text,sizeUse)||width;
      if(natural>target*.99){
        sizeUse=Math.max(size*.7,sizeUse*target/Math.max(1,natural));
        natural=measureAt(text,sizeUse)||width;
      }
      want=Math.max(want,natural+sizeUse*.3);
      return new TextRun({text,font:family,size:Math.round(sizeUse*2),bold,italics:italic,color:item.color,break:index?1:0});
    });
    section.children.push(new Paragraph({
      frame:{type:'absolute',anchor:{horizontal:'page',vertical:'page'},position:{x:twips(item.x),y:twips(Math.max(0,item.y-size*.13))},
        width:twips(Math.min(Math.max(6,page.width-item.x),want+size*.6)),height:twips(height+size*.3),rule:'atLeast',wrap:'none',space:{horizontal:0,vertical:0}},
      spacing:{before:0,after:0,line:twips(size*1.25),lineRule:'exact'},
      children:runs
    }));
  }
  for(const table of tables)section.children.push(wordTable(table,twips,font,measure,page.items));
  return section;
}

// Kisi Excel mengikuti garis nyata dokumen: tepi kolom tabel dan batas barisnya.
// Satu kolom tabel = satu kolom Excel, jadi lembar tidak memanjang sampai kolom
// CO/baris 282 hanya untuk sebuah tabel 3 kolom. Halaman tanpa tabel memakai
// kisi halus seperti sebelumnya.
async function excelPage(book,page,sharp,font){
  const tables=page.tables||[];
  let X,Y;
  if(tables.length){
    const xs=new Set([0,page.width]),ys=new Set([0,page.height]);
    // Tepi setiap potongan teks ikut menjadi batas baris/kolom. Dengan begitu tiap
    // teks punya selnya sendiri dan tidak perlu digeser ke baris lain ketika
    // selnya sudah terpakai (penyebab baris ringkasan melompat ke bawah halaman).
    for(const item of page.items||[]){
      if(!(item.right>item.x)||!(item.bottom>item.y))continue;
      xs.add(item.x);xs.add(item.right);ys.add(item.y);ys.add(item.bottom);
    }
    for(const table of tables){
      xs.add(table.x0);xs.add(table.x1);
      for(const column of table.columns)xs.add(column.x1);
      ys.add(table.top);ys.add(table.bottom);
      for(const band of table.bands)ys.add(band.bottom);
    }
    // Tepi yang hampir sama (selisih < 1 pt) digabung supaya tidak muncul
    // kolom selebar 0,5 pt yang memaksa merge tanpa alasan.
    const uniqueSorted=(values,limit)=>{
      const list=[...values].filter(value=>Number.isFinite(value)&&value>=0&&value<=limit).sort((a,b)=>a-b);
      const out=[];
      for(const value of list)if(!out.length||value-out[out.length-1]>=0.75)out.push(value);
      return out;
    };
    X=uniqueSorted(xs,page.width);
    Y=uniqueSorted(ys,page.height);
    if(X.length<2)X=[0,page.width];
    if(Y.length<2)Y=[0,page.height];
  }else{
    const columns=Math.ceil(page.width/6),rows=Math.ceil(page.height/3);
    X=Array.from({length:columns+1},(_,i)=>page.width*i/columns);
    Y=Array.from({length:rows+1},(_,i)=>page.height*i/rows);
  }
  const columns=X.length-1,rows=Y.length-1;
  const ws=book.addWorksheet('Halaman '+page.number,{views:[{showGridLines:false}],
    pageSetup:{fitToPage:true,fitToWidth:1,fitToHeight:1,orientation:page.width>page.height?'landscape':'portrait',
      margins:{top:0,right:0,bottom:0,left:0,header:0,footer:0}}});
  for(let n=1;n<=columns;n++)ws.getColumn(n).width=Math.max(1.5,(X[n]-X[n-1])*96/72/7);
  for(let n=1;n<=rows;n++)ws.getRow(n).height=Math.min(409,Math.max(1,Y[n]-Y[n-1]));
  ws.pageSetup.printArea='A1:'+ws.getCell(rows,columns).address;
  const used=new Set();

  // Indeks 0-based: indexAt mengembalikan sel place yang memuat titik tersebut.
  const indexAt=(list,value)=>{
    let i=0;
    while(i+2<list.length&&value>=list[i+1])i++;
    return i;
  };
  const exactIndex=(list,value)=>{
    let best=0;
    for(let i=1;i<list.length;i++)if(Math.abs(list[i]-value)<Math.abs(list[best]-value))best=i;
    return best;
  };
  const col=value=>clamp(indexAt(X,value),0,columns-1);
  const row=value=>clamp(indexAt(Y,value),0,rows-1);

  // Wilayah tabel ditulis sebagai sel Excel asli (merge + garis), bukan gambar.
  const regions=[];
  for(const table of tables){
    const edges=[exactIndex(X,table.x0),...table.columns.map(column=>exactIndex(X,column.x1))];
    const bands=[exactIndex(Y,table.top),...table.bands.map(band=>exactIndex(Y,band.bottom))];
    for(let i=1;i<edges.length;i++)if(edges[i]<=edges[i-1])edges[i]=Math.min(columns-1,edges[i-1]+1);
    for(let i=1;i<bands.length;i++)if(bands[i]<=bands[i-1])bands[i]=Math.min(rows-1,bands[i-1]+1);
    if(edges.at(-1)<=edges[0]||bands.at(-1)<=bands[0])continue;
    regions.push({table,edges,bands,left:edges[0],right:edges.at(-1),top:bands[0],bottom:bands.at(-1)});
  }
  for(const region of regions)for(let y=region.top;y<=region.bottom;y++)for(let x=region.left;x<=region.right;x++)used.add(y+','+x);
  const insideRegion=item=>{
    const cx=(item.x+item.right)/2, cy=(item.y+item.bottom)/2;
    return regions.some(region=>cx>region.table.x0-1&&cx<region.table.x1+1&&cy>region.table.top-1&&cy<region.table.bottom+1);
  };

  // Teks di luar tabel digabung per baris lebih dulu, sama seperti pada Word:
  // satu baris = satu sel, supaya potongan kata tidak tersebar ke kolom berbeda.
  const outside=mergeLineItems((page.items||[]).filter(item=>!(regions.length&&insideRegion(item))));
  for(const item of outside){
    const c=col(item.x);
    let r=row(item.y);
    while(used.has(r+','+c)&&r<rows-1)r++;
    let endC=Math.max(c,col(Math.max(item.x,item.right-0.01)));
    let endR=Math.max(r,row(Math.max(item.y,item.bottom-0.01)));
    for(const other of outside){
      if(other===item)continue;
      if(other.x>=item.right && other.y<item.bottom && other.bottom>item.y)endC=Math.min(endC,Math.max(c,col(other.x)));
    }
    outer:for(let y=r;y<=endR;y++)for(let x=c;x<=endC;x++)if(used.has(y+','+x)){
      if(y===r)endC=x-1;else endR=y-1;
      break outer;
    }
    if(endC<c)endC=c;
    if(endR<r)endR=r;
    if(endC>c||endR>r)ws.mergeCells(r+1,c+1,endR+1,endC+1);
    for(let y=r;y<=endR;y++)for(let x=c;x<=endC;x++)used.add(y+','+x);
    const cell=ws.getCell(r+1,c+1);
    const rowsInItem=String(item.text).split('\n').length;
    const multiline=rowsInItem>1;
    const fontPt=Number.isFinite(item.size)&&item.size>0?item.size:(item.bottom-item.y)/rowsInItem;
    cell.value=item.text;
    cell.font={name:font||item.font||'Arial',size:Math.max(3,fontPt*1.1),bold:font?false:Boolean(item.bold),italic:font?false:Boolean(item.italic),color:{argb:'FF'+item.color}};
    cell.alignment=multiline?{horizontal:'left',vertical:'top',wrapText:true}:{horizontal:'left',vertical:'middle',shrinkToFit:true};  }

  const thin={style:'thin',color:{argb:'FFBFCFC2'}};
  for(const region of regions){
    const ruled=tableHasRules(region.table,page.items);
    const matrix=[region.table.block.headers,...region.table.block.rows];
    const cellSizes=page.items
      .filter(item=>{const cx=(item.x+item.right)/2,cy=(item.y+item.bottom)/2;
        return cx>region.table.x0-1&&cx<region.table.x1+1&&cy>region.table.top-1&&cy<region.table.bottom+1;})
      .map(item=>item.size).filter(value=>Number.isFinite(value)&&value>0);
    const cellPt=clamp(cellSizes.length?median(cellSizes):10,6,14);
    matrix.forEach((values,r)=>{
      values.forEach((value,c)=>{
        if(c>=region.edges.length-1||r>=region.bands.length-1)return;
        const c0=region.edges[c],c1=region.edges[c+1]-1;
        const r0=region.bands[r],r1=region.bands[r+1]-1;
        if(c1<c0||r1<r0)return;
        if(c1>c0||r1>r0)ws.mergeCells(r0+1,c0+1,r1+1,c1+1);
        if(ruled)for(let y=r0;y<=r1;y++)for(let x=c0;x<=c1;x++){
          ws.getCell(y+1,x+1).border={top:thin,left:thin,bottom:thin,right:thin};
        }
        const cell=ws.getCell(r0+1,c0+1);
        cell.value=String(value??'');
        cell.font={name:font||'Arial',size:cellPt,bold:ruled&&r===0,color:{argb:r===0?'FF1C3027':'FF192B23'}};
        // Tanpa pembungkusan: "Rp 0" pada kolom sempit dulu terpecah menjadi dua
        // baris. Teks panjang dipersempit sedikit saja agar tetap satu baris.
        cell.alignment=String(value??'').includes('\n')
          ?{horizontal:'left',vertical:'top',wrapText:true}
          :{horizontal:'left',vertical:'middle',shrinkToFit:true};
        if(ruled&&r===0)cell.fill={type:'pattern',pattern:'solid',fgColor:{argb:'FFEDF3EA'}};
      });
    });
  }

  // Keep logos, rules and chart marks as small pictures. Transparent white
  // space leaves worksheet text visible and selectable between graphics.
  const {data,info}=await sharp(page.background).resize(Math.round(page.width*4/3),Math.round(page.height*4/3),{fit:'fill'}).ensureAlpha().raw().toBuffer({resolveWithObject:true});
  const tile=48;
  for(let y=0;y<info.height;y+=tile){
    const h=Math.min(tile,info.height-y);
    let start=-1;
    for(let x=0;x<=info.width;x++){
      let painted=false;
      if(x<info.width)for(let j=y;j<y+h;j++){
        const k=4*(j*info.width+x);
        if(Math.min(data[k],data[k+1],data[k+2])>=249)data[k+3]=0;else painted=true;
      }
      if(painted && start<0)start=x;
      if(!painted && start>=0){
        const left=start/info.width*page.width, right=x/info.width*page.width;
        const top=y/info.height*page.height, bottom=(y+h)/info.height*page.height;
        const inside=regions.some(region=>tableHasRules(region.table,page.items)
          &&right>region.table.x0-1&&left<region.table.x1+1&&bottom>region.table.top-1&&top<region.table.bottom+1);
        if(!inside){
          const c0=col(left),r0=row(top);
          const id=book.addImage({buffer:await sharp(data,{raw:info}).extract({left:start,top:y,width:x-start,height:h}).png().toBuffer(),extension:'png'});
          ws.addImage(id,{tl:{col:c0,row:r0,colOff:(left-X[c0])*4/3,rowOff:(top-Y[r0])*4/3},
            ext:{width:x-start,height:h},editAs:'oneCell'});
        }
        start=-1;
      }
    }
  }
  return {columns,rows};
}

// Halaman yang sudah tersimpan saat dokumen dibaca: tidak perlu render atau OCR
// ulang ketika mengekspor "pertahankan posisi". Dokumen lama (tanpa geometri atau
// tanpa berkas latar) tetap memakai pipeline pembacaan ulang.
function storedPages(doc, dataDir) {
  let result;
  try { result = JSON.parse(doc.result); } catch { return null; }
  const pages = (result && result.pages) || [];
  if (!pages.length) return null;
  if (!pages.every(page => Array.isArray(page.items) && page.width > 0 && page.height > 0)) return null;
  const dir = path.join(dataDir, 'pages', String(doc.id));
  return pages.map(page => {
    const backgroundFile = path.join(dir, page.page + '-bg.png');
    return {
      number: page.page, width: page.width, height: page.height,
      method: page.method || '', items: page.items, tables: page.tables || [],
      shapes: Array.isArray(page.shapes) ? page.shapes : [], backgroundFile,
      ready: fs.existsSync(backgroundFile),
    };
  });
}

function usableStored(pages) {
  return Boolean(pages) && pages.length > 0 && pages.every(page => page.ready);
}

// Latar halaman bisa hilang karena pembersihan cache. Ekspor tidak boleh
// membaca ulang dokumen (hasil OCR baru bisa berbeda dan menghapus koreksi
// pengguna), jadi halaman asli dirender ulang dan kotak teks yang tersimpan
// dihapus dari latar.
async function* storedBackgroundPages(doc, deps, dataDir, stored) {
  const sharp = deps('sharp');
  const byNumber = new Map(stored.map(page => [page.number, page]));
  for await (const fresh of positionedPages(doc, deps, dataDir)) {
    const saved = byNumber.get(fresh.number) || fresh;
    if (!saved.width || !saved.height) { yield fresh; continue; }
    const { data, info } = await sharp(fresh.background).raw().toBuffer({ resolveWithObject: true });
    const scale = info.width / saved.width;
    for (const item of saved.items || []) {
      // Kotak yang digeser tetap dihapus di posisi aslinya, lalu teksnya ditulis
      // di posisi baru (lihat penyimpanan PDF / editor kanvas).
      const origin = item.moved && Number.isFinite(item.moved.x) ? item.moved : item;
      erase(data, info.width, info.height, {
        x0: origin.x * scale, x1: origin.right * scale, y0: origin.y * scale, y1: origin.bottom * scale,
      });
    }
    const background = await sharp(data, { raw: info }).png().toBuffer();
    try {
      const dir = path.join(dataDir, 'pages', String(doc.id));
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.writeFile(path.join(dir, saved.number + '-bg.png'), background);
    } catch { /* kegagalan menulis cache tidak menggagalkan ekspor */ }
    yield { ...saved, background };
  }
}

async function buildPages(doc,format,deps,stream,opts={}){
  const sections=[], book=format==='xlsx'?new (deps('exceljs').Workbook)():null;
  const measure=deps('@napi-rs/canvas').createCanvas(1,1).getContext('2d');
  const font=opts.font||'';
  let textCount=0;
  for await(const page of stream){
    if(!page.background&&page.backgroundFile)page.background=await fs.promises.readFile(page.backgroundFile);
    textCount+=page.items.length;
    if(book)await excelPage(book,page,deps('sharp'),font);else sections.push(wordPage(page,measure,font));
  }
  if(!textCount)throw Error('Tidak ada teks yang dapat dibuat editable. Coba sumber yang lebih jelas.');
  return book?Buffer.from(await book.xlsx.writeBuffer()):Packer.toBuffer(new Document({title:doc.name,sections}));
}

async function positionedExport(doc,format,deps,dataDir,opts={}){
  const source=pageSource(doc,deps,dataDir);
  try{
    return await buildPages(doc,format,deps,source.pages,opts);
  }catch(error){
    // Cache halaman bisa dibersihkan saat ekspor berjalan; pembacaan ulang masih
    // tersedia sebagai jalur cadangan selama dokumennya bisa dibaca lagi.
    if(!source.stored)throw error;
    return buildPages(doc,format,deps,positionedPages(doc,deps,dataDir),opts);
  }
}

// Sumber halaman untuk ekspor bergaya posisi (Word, Excel, dan PDF).
// `stored:true` berarti gambar latar berasal dari cache dokumen; bila berkas
// cache hilang, halaman dirender ulang tetapi kotak teks yang tersimpan tetap
// dipakai supaya koreksi pengguna tidak hilang.
function pageSource(doc,deps,dataDir){
  const stored=storedPages(doc,dataDir);
  if(usableStored(stored))return {pages:stored,stored:true};
  if(stored)return {pages:storedBackgroundPages(doc,deps,dataDir,stored),stored:true};
  return {pages:positionedPages(doc,deps,dataDir),stored:false};
}
// Ekspor publik: dipakai engine.cjs dan pdf.cjs. Helper internal
// (positionedPages, usableStored, mergeLineItems, nativePageItems,
// detectPageTables, languageOptions) sengaja tidak diekspor.
module.exports={positionedExport,storedPages,pageSource,erase,inkMetrics,inkFontSize,ocrItems,tablesForPage,fitPage};
