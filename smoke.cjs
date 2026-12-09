const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {PDFDocument}=require('pdf-lib');
const {createRequire}=require('node:module');
const fromBot=createRequire(path.resolve(process.env.BOT_ROOT||path.join(__dirname,'../bot-po-whatsapp'),'package.json'));
(async()=>{
 const testDir=fs.mkdtempSync(path.join(os.tmpdir(),'lembar-test-'));
 const base='http://127.0.0.1:43781';
 const child=spawn(process.execPath,['server.cjs'],{cwd:__dirname,env:{...process.env,DATA_DIR:testDir,PORT:'43781',APP_URL:base,STRIPE_SECRET_KEY:'',VISION_KEY:''},stdio:['ignore','pipe','inherit']});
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
   let d;for(let i=0;i<150;i++){d=await (await req('docs/'+data.id)).json();if(!['queued','processing'].includes(d.status))break;await new Promise(r=>setTimeout(r,200));}assert.equal(d.status,'review',JSON.stringify(d.result));return d;
  }
  const pdf=await PDFDocument.create();pdf.addPage().drawText('INVOICE F-001  TOTAL 1250000');
  const d=await scan(await pdf.save(),'invoice.pdf','application/pdf');
  assert.match(JSON.stringify(d.result),/1250000/);
  assert.equal((await req('docs/'+d.id+'/source',{headers:{cookie:other}})).status,404);
  d.result.pages[0].blocks=[{type:'table',headers:['SKU','Qty'],rows:[['00015','12']]}];
  assert.equal((await req('docs/'+d.id,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({rev:0,approve:true,pages:d.result.pages})})).status,200);
  for(const f of ['xlsx','docx','txt','csv']){
   const r=await req('docs/'+d.id+'/export/'+f);assert.equal(r.status,200,await r.clone().text().then(t=>t.slice(0,80)));const out=Buffer.from(await r.arrayBuffer());
   if(f==='xlsx'||f==='docx')assert.equal(out.subarray(0,2).toString(),'PK');else assert.match(out.toString(),/00015/);
  }
  const image=await fromBot('sharp')(Buffer.from('<svg width="1000" height="220"><rect width="100%" height="100%" fill="white"/><text x="40" y="125" font-family="Arial" font-size="64">INVOICE 1250000</text></svg>')).png().toBuffer();
  const photo=await scan(image,'invoice.png','image/png');assert.match(JSON.stringify(photo.result),/1250000/);
  for (const item of [d, photo]) {
    const url='docs/'+item.id+'/export/docx?layout=original';
    assert.equal((await req(url,{headers:{cookie:other}})).status,404);
    const response=await req(url);
    assert.equal(response.status,200);
    const zip=await fromBot('jszip').loadAsync(await response.arrayBuffer());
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
        const zip=await fromBot('jszip').loadAsync(bytes);
        const xml=await zip.file('word/document.xml').async('string');
        assert.match(xml,/w:framePr/);
        assert.match(xml,/1250000/);
      } else {
        const wb=new (fromBot('exceljs').Workbook)();
        await wb.xlsx.load(bytes);
        assert.ok(wb.worksheets[0].getSheetValues().some(row=>row?.some(v=>String(v).includes('1250000'))));
      }
    }
  }
  console.log('PASS OCR, isolation and positioned Word/Excel exports from digital PDF and image.');
 }finally{child.kill();await ended;}
})().catch(e=>{console.error(e);process.exitCode=1;});
