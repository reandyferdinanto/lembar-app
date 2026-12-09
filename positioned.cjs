const path = require('node:path');
const fs = require('node:fs');
const {
  Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell,
  WidthType, BorderStyle, VerticalAlign, TableLayoutType, TableAnchorType, OverlapType,
} = require('docx');
const { pageSection } = require('./original-layout.cjs');
const tableDetect = require('./tableDetect.cjs');
const gridDetect = require('./gridDetect.cjs');

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const hex = rgb => rgb.map(c => c.toString(16).padStart(2,'0')).join('');
const clean = text => String(text).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,'').trim();
const median = values => {
  const list = values.filter(Number.isFinite).sort((a, b) => a - b);
  return list.length ? list[Math.floor(list.length / 2)] : 0;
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
function erase(raw, w, h, box) {
  const x0=clamp(Math.floor(box.x0)-1,0,w-1), x1=clamp(Math.ceil(box.x1)+1,x0+1,w);
  const y0=clamp(Math.floor(box.y0)-1,0,h-1), y1=clamp(Math.ceil(box.y1)+1,y0+1,h);
  const rgb=(x,y)=>[...raw.subarray((w*y+x)*3,(w*y+x)*3+3)];
  const border=[];
  for(let x=x0;x<x1;x+=2)border.push(rgb(x,Math.max(0,y0-1)),rgb(x,Math.min(h-1,y1)));
  for(let y=y0;y<y1;y+=2)border.push(rgb(Math.max(0,x0-1),y),rgb(Math.min(w-1,x1),y));
  const bg=[0,1,2].map(i=>border.map(p=>p[i]).sort((a,b)=>a-b)[Math.floor(border.length/2)]);
  let ink=bg, max=0;
  for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++){
    const k=(y*w+x)*3;
    const delta=Math.abs(raw[k]-bg[0])+Math.abs(raw[k+1]-bg[1])+Math.abs(raw[k+2]-bg[2]);
    if(delta>max){max=delta;ink=[raw[k],raw[k+1],raw[k+2]];}
    raw[k]=bg[0];raw[k+1]=bg[1];raw[k+2]=bg[2];
  }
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
    if(replacement.length>0 && replacement.at(-1).bbox.y0>=bands[1].start-2)line.words=replacement;
  }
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
      if(!text || /^[—–_=~|]+$/.test(text))continue;
      const height=box.y1-box.y0, width=box.x1-box.x0;
      if(height<2 || width<1 || (width>height*8 && text.length<4))continue;
      if((height>typical*1.8 && text.length<=2 || word.confidence<50 && width>height*1.8) && hasBrightInk(box))continue;
      const color=erase(image.data,image.info.width,image.info.height,box);
      const x=box.x0/scale,y=box.y0/scale,r=box.x1/scale,bt=box.y1/scale;
      const size=height/scale;
      if(run && x>=run.x && x-run.right<size*.9 && Math.abs(bt-run.bottom)<size*.4 && color.slice(0,1)===run.color.slice(0,1)){
        run.text+=' '+text;run.y=Math.min(run.y,y);run.right=r;run.bottom=Math.max(run.bottom,bt);
      }else{
        run={text,x,y,right:r,bottom:bt,color};items.push(run);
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
    items.push({text:item.str,x:left,y:top,right,bottom:y*sy+h*.12,color:'222222'});
  }
  return items;
}

async function* positionedPages(doc, fromBot, dataDir) {
  const sharp=fromBot('sharp');
  const bytes=Buffer.from(doc.original);
  const pdf=doc.mime==='application/pdf'?new (fromBot('pdf-parse').PDFParse)({data:bytes}):null;
  let worker, pdfJsDoc;
  try {
    if(pdf){
      const pdfjs=await import(require('node:url').pathToFileURL(fromBot.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href);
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
      const fit=Math.min(1,1584/Math.max(width,height));width*=fit;height*=fit;
      const image=await sharp(input).flatten({background:'white'}).toColourspace('srgb').removeAlpha().raw().toBuffer({resolveWithObject:true});
      const scale=image.info.width/width;
      if(!worker)worker=await fromBot('tesseract.js').createWorker(['ind','eng'],1,languageOptions(path.join(dataDir,'languages')));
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
      if(pdfJsDoc){
        const native=await nativePageItems(await pdfJsDoc.getPage(page.pageNumber),width,height);
        if(native.length){
          const intersects=(a,b)=>Math.max(0,Math.min(a.right,b.right)-Math.max(a.x,b.x))*Math.max(0,Math.min(a.bottom,b.bottom)-Math.max(a.y,b.y));
          items=items.filter(a=>!native.some(b=>intersects(a,b)>.45*Math.min((a.right-a.x)*(a.bottom-a.y),(b.right-b.x)*(b.bottom-b.y))));
          for(const item of native){
            erase(image.data,image.info.width,image.info.height,{x0:item.x*scale,x1:item.right*scale,y0:item.y*scale,y1:item.bottom*scale});
            items.push(item);
          }
        }
      }
      const background=await sharp(image.data,{raw:image.info}).png().toBuffer();
      let tables=[];
      try{
        const pixelItems=items.map(item=>({text:item.text,x0:item.x*scale,x1:item.right*scale,y0:item.y*scale,y1:item.bottom*scale}));
        tables=gridDetect.tablesFromRules({gray,channels:1,width:image.info.width,height:image.info.height,rules},pixelItems)
          .map(table=>({
            block:table.block,
            columns:table.columns.map(column=>({x0:column.x0/scale,x1:column.x1/scale})),
            bands:table.bands.map(band=>({top:band.top/scale,bottom:band.bottom/scale})),
            x0:table.x0/scale,x1:table.x1/scale,top:table.top/scale,bottom:table.bottom/scale
          }));
      }catch{tables=[];}
      if(!tables.length)tables=detectPageTables(items);
      yield {number:page.pageNumber,width,height,background,items,tables};
    }
  }finally{try{if(worker)await worker.terminate();}finally{if(pdfJsDoc)await pdfJsDoc.destroy();if(pdf)await pdf.destroy();}}
}

function detectPageTables(items){
  try{
    return tableDetect.detectTables((items||[]).map(item=>({text:item.text,x0:item.x,x1:item.right,y0:item.y,y1:item.bottom})));
  }catch{return [];}
}

// Floating Word table at the same spot as the printed grid, so the scanned
// rules are replaced by a real editable table instead of a picture of lines.
function wordTable(table,twips){
  const matrix=[table.block.headers,...table.block.rows];
  const cols=matrix[0].length;
  const total=clamp(table.x1-table.x0,40,2000);
  const raw=table.columns.slice(0,cols).map(column=>Math.max(8,column.x1-column.x0));
  const sum=raw.reduce((a,b)=>a+b,0)||total;
  const widths=raw.map(width=>Math.max(24,Math.round(width/sum*total*20)));
  const pad=Math.max(4,Math.round(total*20*0.008));
  const size=clamp(median(table.bands.map(band=>band.bottom-band.top))*0.95,5,13);
  const border={style:BorderStyle.SINGLE,size:4,color:'C9D2C6'};
  const borders={top:border,bottom:border,left:border,right:border,insideHorizontal:border,insideVertical:border};
  const rows=matrix.map((values,index)=>new TableRow({
    children:Array.from({length:cols},(_,c)=>new TableCell({
      width:{size:widths[c],type:WidthType.DXA},
      shading:{fill:'FFFFFF'},
      margins:{top:8,bottom:8,left:pad,right:pad},
      verticalAlign:VerticalAlign.CENTER,
      children:[new Paragraph({
        spacing:{before:0,after:0},
        children:[new TextRun({text:String(values[c]??'')||' ',font:'Arial',size:Math.max(8,Math.round(size*2)),bold:index===0})]
      })]
    }))
  }));
  return new Table({
    rows,
    width:{size:Math.round(total*20),type:WidthType.DXA},
    columnWidths:widths,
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

function wordPage(page,measure){
  const section=pageSection(page.background,page.width,page.height,page.number);
  const twips=n=>Math.round(n*20);
  const tables=page.tables||[];
  const inTable=item=>{
    const cx=(item.x+item.right)/2, cy=(item.y+item.bottom)/2;
    return tables.some(table=>cx>table.x0-1&&cx<table.x1+1&&cy>table.top-1&&cy<table.bottom+1);
  };
  for(const item of page.items){
    if(tables.length&&inTable(item))continue;
    const height=item.bottom-item.y, width=item.right-item.x;
    const size=clamp(height*1.13,3,160);
    measure.font=size+'px Arial';
    const natural=measure.measureText(item.text).width||width;
    section.children.push(new Paragraph({
      frame:{type:'absolute',anchor:{horizontal:'page',vertical:'page'},position:{x:twips(item.x),y:twips(Math.max(0,item.y-size*.13))},
        width:twips(Math.min(page.width-item.x,width+size*.8)),height:twips(size*1.15),rule:'atLeast',wrap:'none',space:{horizontal:0,vertical:0}},
      spacing:{before:0,after:0,line:twips(size*1.25),lineRule:'exact'},
      children:[new TextRun({text:item.text,font:'Arial',size:Math.round(size*2),color:item.color,scale:clamp(Math.round(100*width/natural),40,200)})]
    }));
  }
  for(const table of tables)section.children.push(wordTable(table,twips));
  return section;
}

// Kisi Excel mengikuti garis nyata dokumen: tepi kolom tabel dan batas barisnya.
// Satu kolom tabel = satu kolom Excel, jadi lembar tidak memanjang sampai kolom
// CO/baris 282 hanya untuk sebuah tabel 3 kolom. Halaman tanpa tabel memakai
// kisi halus seperti sebelumnya.
async function excelPage(book,page,sharp){
  const tables=page.tables||[];
  let X,Y;
  if(tables.length){
    const xs=new Set([0,page.width]),ys=new Set([0,page.height]);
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
  for(let n=1;n<=columns;n++)ws.getColumn(n).width=Math.max(3,(X[n]-X[n-1])*96/72/7);
  for(let n=1;n<=rows;n++)ws.getRow(n).height=Math.min(409,Math.max(7,Y[n]-Y[n-1]));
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

  for(const item of page.items){
    if(regions.length&&insideRegion(item))continue;
    const c=col(item.x);
    let r=row(item.y);
    while(used.has(r+','+c)&&r<rows-1)r++;
    let endC=Math.max(c,col(Math.max(item.x,item.right-0.01)));
    let endR=Math.max(r,row(Math.max(item.y,item.bottom-0.01)));
    for(const other of page.items){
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
    cell.value=item.text;
    cell.font={name:'Arial',size:Math.max(3,(item.bottom-item.y)*1.1),color:{argb:'FF'+item.color}};
    cell.alignment={horizontal:'left',vertical:'middle',shrinkToFit:true};
  }

  const thin={style:'thin',color:{argb:'FFBFCFC2'}};
  for(const region of regions){
    const matrix=[region.table.block.headers,...region.table.block.rows];
    matrix.forEach((values,r)=>{
      values.forEach((value,c)=>{
        if(c>=region.edges.length-1||r>=region.bands.length-1)return;
        const c0=region.edges[c],c1=region.edges[c+1]-1;
        const r0=region.bands[r],r1=region.bands[r+1]-1;
        if(c1<c0||r1<r0)return;
        if(c1>c0||r1>r0)ws.mergeCells(r0+1,c0+1,r1+1,c1+1);
        for(let y=r0;y<=r1;y++)for(let x=c0;x<=c1;x++){
          ws.getCell(y+1,x+1).border={top:thin,left:thin,bottom:thin,right:thin};
        }
        const cell=ws.getCell(r0+1,c0+1);
        cell.value=String(value??'');
        cell.font={name:'Arial',size:10,bold:r===0,color:{argb:r===0?'FF1C3027':'FF192B23'}};
        cell.alignment={horizontal:'left',vertical:'middle',wrapText:true};
        if(r===0)cell.fill={type:'pattern',pattern:'solid',fgColor:{argb:'FFEDF3EA'}};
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
        const inside=regions.some(region=>right>region.table.x0-1&&left<region.table.x1+1&&bottom>region.table.top-1&&top<region.table.bottom+1);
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

async function positionedExport(doc,format,fromBot,dataDir){
  const sections=[], book=format==='xlsx'?new (fromBot('exceljs').Workbook)():null;
  const measure=fromBot('@napi-rs/canvas').createCanvas(1,1).getContext('2d');
  let textCount=0;
  for await(const page of positionedPages(doc,fromBot,dataDir)){
    textCount+=page.items.length;
    if(book)await excelPage(book,page,fromBot('sharp'));else sections.push(wordPage(page,measure));
  }
  if(!textCount)throw Error('Tidak ada teks yang dapat dibuat editable. Coba sumber yang lebih jelas.');
  return book?Buffer.from(await book.xlsx.writeBuffer()):Packer.toBuffer(new Document({title:doc.name,sections}));
}
module.exports={positionedExport,positionedPages};
