const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {PDFDocument}=require('pdf-lib');
(async()=>{
 const testDir=fs.mkdtempSync(path.join(os.tmpdir(),'lembar-test-'));
 const base='http://127.0.0.1:43781';
 // Server uji adalah hasil build Next.js: antrean OCR tetap satu proses Node.
 const child=spawn(process.execPath,['node_modules/next/dist/bin/next','start','-p','43781'],{cwd:__dirname,env:{...process.env,DATA_DIR:testDir,PORT:'43781',APP_URL:base,STRIPE_SECRET_KEY:'',VISION_KEY:''},stdio:['ignore','pipe','inherit']});
 const ended=once(child,'exit');
 try{
  let ready=false;for(let i=0;i<80;i++){await new Promise(r=>setTimeout(r,150));try{if((await fetch(base)).ok){ready=true;break;}}catch{}}
  assert(ready,'Server startup');
  async function register(email){const r=await fetch(base+'/api/auth/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email,password:'test-lembar-123'})});assert.equal(r.status,200);return r.headers.get('set-cookie').split(';')[0];}
  const cookie=await register('scan@example.test'), other=await register('other@example.test');
  const req=(url,opts={})=>fetch(base+'/api/'+url,{...opts,headers:{cookie,...opts.headers}});
  async function scan(bytes,name,mime){
   const form=new FormData();form.set('file',new Blob([bytes],{type:mime}),name);form.set('menu','Finance');
   const upload=await req('docs',{method:'POST',body:form});
   const data=await upload.json();assert.equal(upload.status,202,JSON.stringify(data));
   let d;for(let i=0;i<150;i++){d=await (await req('docs/'+data.id)).json();if(!['queued','processing'].includes(d.status))break;await new Promise(r=>setTimeout(r,200));}assert.ok(['review','approved'].includes(d.status),JSON.stringify(d.result));return d;
  }
  const pdf=await PDFDocument.create();pdf.addPage().drawText('INVOICE F-001  TOTAL 1250000');
  const pdfBytes=await pdf.save();
  // Pratinjau sebelum Scan: halaman dirender, tetapi tidak membuat dokumen dan
  // tidak memakai kuota.
  const countDocs=async()=> (await (await req('docs')).json()).length;
  const docsBefore=await countDocs();
  const previewForm=new FormData();previewForm.set('file',new Blob([pdfBytes],{type:'application/pdf'}),'invoice.pdf');
  const previewRes=await req('preview',{method:'POST',body:previewForm});
  assert.equal(previewRes.status,200);
  const preview=await previewRes.json();
  assert.equal(preview.total,1);
  assert.equal(preview.limit,20);
  assert.equal(preview.over,false);
  assert.equal(preview.pages.length,1);
  assert.ok(preview.pages[0].thumb.length>1000,'thumbnail pratinjau harus terisi');
  assert.equal(await countDocs(),docsBefore,'pratinjau tidak boleh membuat dokumen');
  const badForm=new FormData();badForm.set('file',new Blob([Buffer.from('bukan dokumen')],{type:'text/plain'}),'catatan.txt');
  assert.equal((await req('preview',{method:'POST',body:badForm})).status,400);
  const many=await PDFDocument.create();for(let i=0;i<21;i++)many.addPage();
  const overForm=new FormData();overForm.set('file',new Blob([await many.save()],{type:'application/pdf'}),'many.pdf');
  const over=await (await req('preview',{method:'POST',body:overForm})).json();
  assert.equal(over.total,21);
  assert.equal(over.over,true);
  assert.equal(over.pages.length,0,'dokumen di atas batas tidak perlu dirender');
  const d=await scan(pdfBytes,'invoice.pdf','application/pdf');
  assert.match(JSON.stringify(d.result),/1250000/);
  // Dokumen bersih disetujui otomatis: bisa langsung diunduh tanpa membuka halaman periksa.
  assert.equal(d.status,'approved','dokumen bersih harus langsung siap unduh');
  assert.equal(d.result.auto,true);
  assert.match(d.result.assessment.summary,/Rp\s1\.250\.000/);
  assert.equal((await req('docs/'+d.id+'/source',{headers:{cookie:other}})).status,404);
  // Fase 1: hasil baca menyimpan geometri + latar halaman untuk editor dan ekspor.
  assert.equal(d.result.version,2);
  assert.ok(d.result.pages[0].items.length>0,'halaman harus punya item berposisi');
  assert.ok(d.result.pages[0].width>0&&d.result.pages[0].height>0,'halaman harus punya ukuran');
  const background=await req('docs/'+d.id+'/pages/1/background');
  assert.equal(background.status,200);
  assert.equal(Buffer.from(await background.arrayBuffer()).subarray(0,4).toString('hex'),'89504e47');
  assert.equal((await req('docs/'+d.id+'/pages/1/background',{headers:{cookie:other}})).status,404);
  assert.equal((await req('docs/'+d.id+'/pages/1/original')).status,200);
  assert.equal((await req('docs/'+d.id+'/pages/9/background')).status,404);
  const listOnly=d.result.pages.map(p=>({page:p.page,blocks:[{type:'table',headers:['SKU','Qty'],rows:[['00015','12']]}]}));
  assert.equal((await req('docs/'+d.id,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({rev:0,approve:true,pages:listOnly})})).status,200);
  // `rev` basi tetap ditolak.
  assert.equal((await req('docs/'+d.id,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({rev:0,pages:listOnly})})).status,409);
  // Koreksi manual membatalkan penanda "disetujui otomatis".
  assert.equal((await (await req('docs/'+d.id)).json()).result.auto,false);
  for(const f of ['xlsx','docx','txt','csv']){
   const r=await req('docs/'+d.id+'/export/'+f);assert.equal(r.status,200,await r.clone().text().then(t=>t.slice(0,80)));const out=Buffer.from(await r.arrayBuffer());
   if(f==='xlsx'||f==='docx')assert.equal(out.subarray(0,2).toString(),'PK');else assert.match(out.toString(),/00015/);
  }
  const image=await require('sharp')(Buffer.from('<svg width="1000" height="220"><rect width="100%" height="100%" fill="white"/><text x="40" y="125" font-family="Arial" font-size="64">INVOICE 1250000</text></svg>')).png().toBuffer();
  const photo=await scan(image,'invoice.png','image/png');assert.match(JSON.stringify(photo.result),/1250000/);
  for (const item of [d, photo]) {
    const url='docs/'+item.id+'/export/docx?layout=original';
    assert.equal((await req(url,{headers:{cookie:other}})).status,404);
    const response=await req(url);
    assert.equal(response.status,200);
    const zip=await require('jszip').loadAsync(await response.arrayBuffer());
    assert.match(await zip.file('word/document.xml').async('string'),/<wp:anchor\b/);
    assert.ok(Object.keys(zip.files).some(name=>/^word\/media\/.+\.png$/.test(name)));
  }
  for (const item of [d,photo]) {
    for (const format of ['docx','xlsx']) {
      const url='docs/'+item.id+'/export/'+format+'?layout=positioned';
      assert.equal((await req(url,{headers:{cookie:other}})).status,404);
      const response=await req(url);
      assert.equal(response.status,200);
      const bytes=Buffer.from(await response.arrayBuffer());
      if(format==='docx') {
        const zip=await require('jszip').loadAsync(bytes);
        const xml=await zip.file('word/document.xml').async('string');
        assert.match(xml,/w:framePr/);
        assert.match(xml,/1250000/);
      } else {
        const wb=new (require('exceljs').Workbook)();
        await wb.xlsx.load(bytes);
        assert.ok(wb.worksheets[0].getSheetValues().some(row=>row?.some(v=>String(v).includes('1250000'))));
      }
    }
  }
  // Ekspor "pertahankan posisi" memakai data tersimpan, bukan OCR ulang. Latar
  // halaman ditimpa warna khusus: kalau server membaca ulang, warna itu hilang.
  const bgFile=path.join(testDir,'pages',d.id,'1-bg.png');
  const marker=await require('sharp')({create:{width:300,height:400,channels:3,background:{r:255,g:0,b:255}}}).png().toBuffer();
  fs.writeFileSync(bgFile,marker);
  const editable=await (await req('docs/'+d.id)).json();
  const target=editable.result.pages[0].items.find(item=>/INVOICE/.test(item.text))||editable.result.pages[0].items[0];
  target.text='FAKTUR F-777';
  // Penanda "baris ini diubah" dipakai saat menyimpan PDF: hanya baris inilah yang
  // ditutup dan ditulis ulang, teks lain tetap apa adanya.
  target.edited=true;
  assert.equal((await req('docs/'+d.id,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({rev:editable.rev,pages:editable.result.pages})})).status,200);
  const corrected=await (await req('docs/'+d.id)).json();
  assert.match(JSON.stringify(corrected.result.pages[0].blocks),/FAKTUR F-777/);
  const stored_=await req('docs/'+d.id+'/export/docx?layout=positioned');
  assert.equal(stored_.status,200);
  const storedZip=await require('jszip').loadAsync(await stored_.arrayBuffer());
  assert.match(await storedZip.file('word/document.xml').async('string'),/FAKTUR F-777/);
  const media=Object.keys(storedZip.files).find(name=>/^word\/media\/.+\.png$/.test(name));
  const mediaPixel=await require('sharp')(Buffer.from(await storedZip.file(media).async('nodebuffer'))).resize(1,1).raw().toBuffer();
  assert.deepEqual([...mediaPixel.subarray(0,3)],[255,0,255],'ekspor harus memakai latar tersimpan, bukan OCR ulang');
  // Simpan PDF: halaman asli dipakai ulang, baris yang diedit digambar sebagai teks
  // vektor. Berlaku untuk halaman digital (hanya baris berubah yang ditutup) maupun
  // dokumen foto (latar gambar asli + seluruh teks).
  for (const item of [d, photo]) {
    const url='docs/'+item.id+'/export/pdf?layout=positioned';
    assert.equal((await req(url,{headers:{cookie:other}})).status,404);
    const response=await req(url);
    assert.equal(response.status,200,await response.clone().text().then(t=>t.slice(0,120)));
    const bytes=Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.subarray(0,5).toString(),'%PDF-');
    const parser=new (require('pdf-parse').PDFParse)({data:bytes});
    const text=await parser.getText();
    await parser.destroy();
    assert.match(text.text,item===d?/FAKTUR F-777/:/1250000/,'teks hasil edit harus ada di PDF');
  }
  // Editor kanvas mengirim hanya halaman yang berubah; halaman lain harus utuh.
  const multi=await PDFDocument.create();
  multi.addPage().drawText('HALAMAN SATU TOTAL 111000');
  multi.addPage().drawText('HALAMAN DUA TOTAL 222000');
  const two=await scan(await multi.save(),'dua.pdf','application/pdf');
  assert.equal(two.result.pages.length,2);
  const second=two.result.pages[1];
  second.items[0].text='HALAMAN DUA DIKOREKSI';
  const subset=await req('docs/'+two.id,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({rev:two.rev,pages:[{page:2,items:second.items}]})});
  assert.equal(subset.status,200,await subset.text());
  const twoAfter=await (await req('docs/'+two.id)).json();
  assert.match(JSON.stringify(twoAfter.result.pages[0].blocks),/111000/,'halaman lain tidak boleh ikut berubah');
  assert.match(JSON.stringify(twoAfter.result.pages[1].blocks),/DIKOREKSI/);
  // Halaman asing, kiriman ganda, dan jumlah tabel yang salah ditolak.
  assert.equal((await req('docs/'+two.id,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({rev:twoAfter.rev,pages:[{page:7,items:[]}]})})).status,400);
  assert.equal((await req('docs/'+two.id,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({rev:twoAfter.rev,pages:[{page:1,items:twoAfter.result.pages[0].items},{page:1,items:twoAfter.result.pages[0].items}]})})).status,400);
  assert.equal((await req('docs/'+two.id,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({rev:twoAfter.rev,pages:[{page:1,items:twoAfter.result.pages[0].items,tables:Array(3).fill({block:{headers:['a'],rows:[['b']]}})}]})})).status,400,'tabel harus sejumlah hasil baca');
  // Bentuk hanya boleh dari daftar alat yang dikenal, dan warnanya harus 6 digit.
  const badShapes=[
    [{type:'circle',x:0,y:0,right:10,bottom:10}],
    [{type:'line',x:0,y:0,right:10,bottom:10,color:'merah'}],
  ];
  for(const shapes of badShapes){
    const r=await req('docs/'+two.id,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({rev:twoAfter.rev,pages:[{page:1,items:twoAfter.result.pages[0].items,shapes}]})});
    assert.equal(r.status,400,'bentuk asing harus ditolak');
  }
  const sample=await PDFDocument.create();
  const wide=sample.addPage([2400,800]),face=await sample.embedFont('Times-BoldItalic');
  wide.drawText('TOTAL 100',{font:face,size:18,x:30,y:650});
  wide.drawText('QTY 123',{font:face,size:18,x:30,y:590});
  wide.drawText('HAPUS',{font:face,size:18,x:30,y:500});
  wide.drawText('TETAP',{font:face,size:12,x:30,y:400});
  const styled=await scan(await sample.save(),'font.pdf','application/pdf');
  const page=styled.result.pages[0];
  assert.ok(page.items[0].bold&&page.items[0].italic);
  const replacements={'TOTAL 100':'TOTAL 200 Ω','QTY 123':'QTY 456',HAPUS:''};
  for(const i of page.items){
    if(Object.hasOwn(replacements,i.text)){i.text=replacements[i.text];i.edited=true;}
  }
  const saveStyle=await req('docs/'+styled.id,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({rev:styled.rev,pages:[page]})});
  assert.equal(saveStyle.status,200,await saveStyle.text());
  const previewUrl='docs/'+styled.id+'/pages/1/edited?rev='+(styled.rev+1);
  const previewImage=await req(previewUrl);
  if(!previewImage.ok)assert.fail(await previewImage.text());
  assert.equal((await req(previewUrl,{headers:{cookie:other}})).status,404);
  const styledPdf=await req('docs/'+styled.id+'/export/pdf?layout=positioned');
  const bytes=new Uint8Array(await styledPdf.arrayBuffer());
  const expectedImage=await require('./engine.cjs').renderPageImage({mime:'application/pdf',original:bytes},1);
  assert.deepEqual(Buffer.from(await previewImage.arrayBuffer()),Buffer.from(expectedImage));
  const pdfjs=await import('pdfjs-dist/legacy/build/pdf.mjs');
  const parsed=await pdfjs.getDocument({data:bytes,standardFontDataUrl:path.dirname(require.resolve('pdfjs-dist/standard_fonts/FoxitSerif.pfb'))+'/'}).promise;
  try {
    const pg=await parsed.getPage(1);
    await pg.getOperatorList();
    const runs=(await pg.getTextContent()).items.filter(i=>i.str?.trim());
    assert.deepEqual(runs.map(i=>i.str.trim()).sort(),['TOTAL 200','Ω','QTY 456','TETAP'].sort());
    for(const [text,y] of [['TOTAL 200',650],['QTY 456',590],['Ω',650]]){
      const run=runs.find(i=>i.str.trim()===text);
      assert.ok(Math.abs(run.transform[3]-18)<0.01 && Math.abs(run.transform[5]-y)<0.01);
      const name=pg.commonObjs.get(run.fontName).name;
      assert.match(name,text==='Ω'?/LiberationSans-BoldItalic/:/Times-BoldItalic/);
    }
  }finally{await parsed.destroy();}
  // Bentuk tambahan (kotak & panah) harus benar-benar tercetak sebagai vektor
  // di PDF, bukan hanya digambar di kanvas.
  const shapeDoc=await (await req('docs/'+styled.id)).json();
  const shapePage=shapeDoc.result.pages[0];
  shapePage.shapes=[
    {type:'rect',x:30,y:30,right:200,bottom:110,color:'1c3027',thickness:2,fill:true},
    {type:'arrow',x:30,y:200,right:200,bottom:260,color:'8a3f2a',thickness:3},
    {type:'ellipse',x:30,y:300,right:150,bottom:380,color:'1c3027',thickness:1.5},
  ];
  const saveShapes=await req('docs/'+styled.id,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({rev:shapeDoc.rev,pages:[shapePage]})});
  assert.equal(saveShapes.status,200,await saveShapes.text());
  const afterShapes=await (await req('docs/'+styled.id)).json();
  assert.equal((afterShapes.result.pages[0].shapes||[]).length,3,'bentuk harus tersimpan');
  const shapeExport=await req('docs/'+styled.id+'/export/pdf?layout=positioned');
  assert.equal(shapeExport.status,200,await shapeExport.clone().text().then(t=>t.slice(0,120)));
  const shapePdf=await pdfjs.getDocument({data:new Uint8Array(await shapeExport.arrayBuffer()),
    standardFontDataUrl:path.dirname(require.resolve('pdfjs-dist/standard_fonts/FoxitSerif.pfb'))+'/'}).promise;
  try{
    const spg=await shapePdf.getPage(1);
    const ops=await spg.getOperatorList();
    const paths=ops.fnArray.filter(fn=>fn===pdfjs.OPS.constructPath).length;
    assert.ok(paths>=4,'kotak, panah, dan elips harus tercetak ('+paths+' jalur)');
  }finally{await shapePdf.destroy();}
  // Jalur cepat: dokumen yang angkanya tidak konsisten masuk "Perlu perhatian"
  // dengan alasan yang bisa dibaca, tanpa memblokir unduhan dokumen lain.
  const mismatch=await PDFDocument.create();mismatch.addPage().drawText('SUBTOTAL 1000000 PPN 110000 TOTAL 1200000');
  const flagged=await scan(await mismatch.save(),'flagged.pdf','application/pdf');
  assert.equal(flagged.status,'review');
  assert.ok(flagged.result.assessment.reasons.length>0);
  const rows=await (await req('docs')).json();
  const photoRow=rows.find(x=>x.id===photo.id),flagRow=rows.find(x=>x.id===flagged.id);
  assert.equal(photoRow.needsReview,0);
  assert.equal(photoRow.auto,1);
  assert.equal(typeof photoRow.summary,'string');
  assert.equal(flagRow.needsReview,1);
  // Unduh massal: satu berkas per dokumen di dalam ZIP.
  const bundleRes=await req('docs/export.zip',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids:[d.id,photo.id]})});
  assert.equal(bundleRes.status,200);
  const bundleBytes=Buffer.from(await bundleRes.arrayBuffer());
  assert.equal(bundleBytes.subarray(0,2).toString(),'PK');
  const bundle=await require('jszip').loadAsync(bundleBytes);
  const names=Object.keys(bundle.files);
  assert.equal(names.length,2,names.join(','));
  assert.ok(names.every(n=>n.endsWith('.xlsx')),names.join(','));
  // ZIP tetap menghormati kepemilikan dokumen.
  const foreign=await req('docs/export.zip',{method:'POST',headers:{cookie:other,'Content-Type':'application/json'},body:JSON.stringify({ids:[d.id]})});
  assert.equal(foreign.status,404);
  // Menghapus dokumen ikut membersihkan cache latar halaman.
  assert.equal((await req('docs/'+flagged.id,{method:'DELETE'})).status,200);
  for(let i=0;i<20&&fs.existsSync(path.join(testDir,'pages',flagged.id));i++)await new Promise(r=>setTimeout(r,100));
  assert.equal(fs.existsSync(path.join(testDir,'pages',flagged.id)),false,'cache halaman harus terhapus');

  const scanBox=photo.result.pages[0].items[0];
  Object.assign(scanBox,{text:'gaji',edited:true,size:17,bold:true,styleEdited:true});
  const saveScan=await req('docs/'+photo.id,{method:'PUT',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({rev:photo.rev,pages:[photo.result.pages[0]]})});
  assert.equal(saveScan.status,200);
  const scanExport=await req('docs/'+photo.id+'/export/pdf?layout=positioned');
  const scanPdf=await pdfjs.getDocument({data:new Uint8Array(await scanExport.arrayBuffer()),
    standardFontDataUrl:path.dirname(require.resolve('pdfjs-dist/standard_fonts/FoxitSerif.pfb'))+'/'}).promise;
  try{
    const pg=await scanPdf.getPage(1);
    await pg.getOperatorList();
    const word=(await pg.getTextContent()).items.find(i=>i.str==='gaji');
    assert.equal(word.transform[3],17);
    assert.match(pg.commonObjs.get(word.fontName).name,/Bold/);
  }finally{await scanPdf.destroy();}
  console.log('PASS OCR, isolation, pre-scan previews, positioned Word/Excel exports, PDF fonts, Unicode, search and edited previews.');
 }finally{child.kill();await ended;}
})().catch(e=>{console.error(e);process.exitCode=1;});

