const express=require('express');
const multer=require('multer');
const crypto=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {promisify}=require('node:util');
const derive=promisify(crypto.scrypt);
const engine=require('./engine.cjs');
const jszip=require('jszip');
const {deps}=require('./lib/deps.cjs');
const {PDFDocument}=require('pdf-lib');
const {embeddedFaces}=require('./lib/pdf-fonts.cjs');
const pdfExport=require('./pdf.cjs').pdfExport;
const app=express();
app.disable('x-powered-by');
const port=Number(process.env.PORT||4178);
const origin=process.env.APP_URL||'http://localhost:'+port;
// Origin yang diizinkan: APP_URL, ditambah alias loopback (localhost / 127.0.0.1 / [::1])
// selama APP_URL sendiri menunjuk ke loopback. Tanpa ini, membuka aplikasi lokal lewat
// 127.0.0.1 saat APP_URL=http://localhost:4178 membuat semua POST (masuk/daftar) ditolak 403.
const allowedOrigins=(()=>{
  const list=new Set([origin]);
  try{
    const u=new URL(origin);
    if(['localhost','127.0.0.1','::1','[::1]'].includes(u.hostname))
      for(const h of ['localhost','127.0.0.1','[::1]']) list.add(u.protocol+'//'+h+(u.port?':'+u.port:''));
  }catch{}
  return list;
})();

const dataDir=path.resolve(process.env.DATA_DIR||path.join(__dirname,'data'));
fs.mkdirSync(dataDir,{recursive:true});
// Cache gambar halaman (latar editor + halaman asli) bisa tumbuh cepat. Bila
// melewati batas, folder terlama dihapus; berkasnya dibuat lagi saat diminta.
const pageCacheRoot=path.join(dataDir,'pages');
const pageCacheLimit=Number(process.env.PAGE_CACHE_MB||1024)*1024*1024;
let pruning=false;
async function prunePageCache(){
  if(pruning||pageCacheLimit<=0)return;
  pruning=true;
  try{
    let entries;
    try{entries=await fs.promises.readdir(pageCacheRoot,{withFileTypes:true});}catch{return;}
    const dirs=[];
    let total=0;
    for(const entry of entries){
      if(!entry.isDirectory())continue;
      const dir=path.join(pageCacheRoot,entry.name);
      let size=0,mtime=0;
      try{
        for(const name of await fs.promises.readdir(dir)){
          const stat=await fs.promises.stat(path.join(dir,name));
          size+=stat.size;mtime=Math.max(mtime,stat.mtimeMs);
        }
      }catch{continue;}
      total+=size;dirs.push({dir,size,mtime});
    }
    if(total<=pageCacheLimit)return;
    dirs.sort((a,b)=>a.mtime-b.mtime);
    for(const item of dirs){
      if(total<=pageCacheLimit*0.8)break;
      await fs.promises.rm(item.dir,{recursive:true,force:true}).catch(()=>{});
      total-=item.size;
    }
  }finally{pruning=false;}
}
const db=new DatabaseSync(path.join(dataDir,'lembar.sqlite'));
db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY,email TEXT UNIQUE,hash TEXT,salt TEXT,customer TEXT,sub TEXT); CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY,user INTEGER,expires INTEGER); CREATE TABLE IF NOT EXISTS docs(id TEXT PRIMARY KEY,user INTEGER,menu TEXT,name TEXT,mime TEXT,original BLOB,status TEXT,result TEXT,pages INTEGER,vision INTEGER,created INTEGER,rev INTEGER DEFAULT 0); CREATE TABLE IF NOT EXISTS usage(id TEXT PRIMARY KEY,user INTEGER,pages INTEGER,period TEXT);");
// Menu aplikasi: `pdf` (editor PDF) dan `extract` (Word/Excel). Kolom ditambah
// tanpa framework migrasi, cukup dicek lewat PRAGMA supaya aman diulang.
if(!db.prepare('PRAGMA table_info(docs)').all().some(c=>c.name==='kind')){
  db.exec("ALTER TABLE docs ADD COLUMN kind TEXT");
  db.exec("UPDATE docs SET kind='extract' WHERE kind IS NULL");
}
const run=(sql,...args)=>db.prepare(sql).run(...args);
const get=(sql,...args)=>db.prepare(sql).get(...args);
const all=(sql,...args)=>db.prepare(sql).all(...args);
const tokenHash=t=>crypto.createHash('sha256').update(t).digest('hex');
const period=()=>new Date().toISOString().slice(0,7);
const fail=(message,status=400)=>Object.assign(new Error(message),{status});
const stripe=process.env.STRIPE_SECRET_KEY && process.env.STRIPE_WEBHOOK_SECRET && process.env.STRIPE_PRICE_ID ? require('stripe')(process.env.STRIPE_SECRET_KEY):null;
function allowance(user) {
  const paid=user.sub==='active'||user.sub==='trialing';
  const used=get('SELECT coalesce(sum(pages),0) n FROM usage WHERE user=? AND (?=0 OR period=?)',user.id,Number(paid),period()).n;
  return {plan:paid?'Pro':'Uji coba',limit:paid?Number(process.env.PRO_PAGES||500):10,used};
}
app.post('/billing/webhook',express.raw({type:'application/json'}),async(req,res)=>{
  if(!stripe) throw fail('Pembayaran belum dikonfigurasi.',503);
  let e;
  try{e=stripe.webhooks.constructEvent(req.body,req.headers['stripe-signature'],process.env.STRIPE_WEBHOOK_SECRET);}catch{throw fail('Tanda tangan tidak valid.');}
  if(e.type.startsWith('customer.subscription.')){
    const cust=e.data.object.customer;
    const subscriptions=await stripe.subscriptions.list({customer:cust,status:'all',limit:100});
    const active=subscriptions.data.find(s=>['active','trialing'].includes(s.status)&&s.items.data.some(i=>i.price.id===process.env.STRIPE_PRICE_ID));
    run('UPDATE users SET sub=? WHERE customer=?',active?.status||'inactive',cust);
  }
  res.sendStatus(200);
});
app.use(express.json({limit:'3mb'}));
app.use('/api',(req,res,next)=>{
  res.set('Cache-Control','no-store');
  if(req.method!=='GET' && req.headers.origin && !allowedOrigins.has(req.headers.origin)) return res.status(403).json({error:'Origin '+req.headers.origin+' tidak sesuai APP_URL. Buka aplikasi lewat '+origin+' atau samakan APP_URL di .env.'});
  const t=req.headers.cookie?.match(/(?:^|;\s*)lembar=([a-f0-9]{64})(?:;|$)/)?.[1];
  req.user=t?get('SELECT u.* FROM users u JOIN sessions s ON u.id=s.user WHERE token=? AND expires>?',tokenHash(t),Date.now()):null;
  next();
});
const attempts=new Map();
app.post('/api/auth/:action',async(req,res)=>{
  const {action}=req.params;
  if(action==='logout'){
    const t=req.headers.cookie?.match(/lembar=([a-f0-9]{64})/)?.[1];
    if(t) run('DELETE FROM sessions WHERE token=?',tokenHash(t));
    res.clearCookie('lembar').json({ok:true});return;
  }
  const now=Date.now(), key=req.ip;
  let attempt=attempts.get(key);
  if(!attempt||attempt.until<now){attempt={count:0,until:now+300000};attempts.set(key,attempt);}
  if(++attempt.count>30)throw fail('Coba lagi dalam lima menit.',429);
  const email=String(req.body.email||'').trim().toLowerCase(), password=String(req.body.password||'');
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||email.length>254||password.length<8||password.length>200)throw fail('Masukkan email dan kata sandi 8–200 karakter.');
  let user=get('SELECT * FROM users WHERE email=?',email);
  if(action==='register'){
    if(user)throw fail('Email sudah digunakan.',409);
    const salt=crypto.randomBytes(16).toString('hex'),hash=(await derive(password,salt,64)).toString('hex');
    run('INSERT OR IGNORE INTO users(email,hash,salt) VALUES(?,?,?)',email,hash,salt);
    user=get('SELECT * FROM users WHERE email=?',email);
    if(user.hash!==hash)throw fail('Email sudah digunakan.',409);
  }else if(action==='login'){
    const key=await derive(password,user?.salt||'lembar',64);
    if(!user||!crypto.timingSafeEqual(key,Buffer.from(user.hash,'hex')))throw fail('Email atau kata sandi salah.',401);
  }else throw fail('Tidak tersedia.',404);
  const t=crypto.randomBytes(32).toString('hex'),age=7*86400000;
  run('INSERT INTO sessions VALUES(?,?,?)',tokenHash(t),user.id,now+age);
  res.cookie('lembar',t,{httpOnly:true,sameSite:'lax',secure:origin.startsWith('https:'),maxAge:age}).json({ok:true});
});
app.use('/api',(req,res,next)=>req.user?next():res.status(401).json({error:'Silakan masuk.'}));
app.get('/api/me',(req,res)=>res.json({email:req.user.email,...allowance(req.user),menus:engine.workflows,formats:engine.defaultFormats,vision:engine.visionReady(),pdf:true,billing:Boolean(stripe),customer:Boolean(req.user.customer)}));
app.post('/api/billing/:action',async(req,res)=>{
  if(!stripe)throw fail('Pembayaran belum dikonfigurasi.',503);
  let customer=req.user.customer;
  if(!customer){
    const c=await stripe.customers.create({email:req.user.email},{idempotencyKey:'lembar-user-'+req.user.id});
    customer=c.id;run('UPDATE users SET customer=? WHERE id=?',customer,req.user.id);
  }
  if(req.params.action==='portal'){
    const session=await stripe.billingPortal.sessions.create({customer,return_url:origin});
    return res.json({url:session.url});
  }
  if(req.params.action!=='checkout'||allowance(req.user).plan==='Pro')throw fail('Checkout tidak tersedia.');
  const session=await stripe.checkout.sessions.create({mode:'subscription',customer,line_items:[{price:process.env.STRIPE_PRICE_ID,quantity:1}],success_url:origin+'/?billing=success',cancel_url:origin});
  res.json({url:session.url});
});
const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:15*1024*1024,files:1,fields:3}});
// Jenis berkas ditentukan dari tanda tangan biner, bukan nama atau header.
function detectMime(b){
  if(b.subarray(0,5).toString()==='%PDF-')return 'application/pdf';
  if(b[0]===255&&b[1]===216&&b[2]===255)return 'image/jpeg';
  if(b.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))return 'image/png';
  return null;
}
// Pratinjau halaman untuk berkas yang baru dipilih di form unggah. Halaman
// dirender tanpa menyimpan dokumen dan tanpa memakai kuota, supaya pengguna
// bisa memeriksa berkasnya sebelum menekan Scan.
app.post('/api/preview',upload.single('file'),async(req,res)=>{
  if(!req.file)throw fail('Pilih berkas dulu.');
  const mime=detectMime(req.file.buffer);
  if(!mime)throw fail('Gunakan PDF, JPG, atau PNG.');
  const {pages,total,limit}=await engine.previewPages(req.file.buffer,mime);
  res.json({
    total,limit,over:total>limit,
    pages:pages.map(p=>({page:p.page,width:p.width,height:p.height,thumb:p.thumb})),
  });
});
app.get('/api/docs',(req,res)=>res.json(all(`SELECT id,menu,name,status,pages,created,coalesce(kind,'extract') AS kind,
  CASE WHEN json_valid(result) THEN json_extract(result,'$.assessment.summary') END AS summary,
  CASE WHEN json_valid(result) THEN json_extract(result,'$.assessment.needsReview') END AS needsReview,
  CASE WHEN json_valid(result) THEN coalesce(json_extract(result,'$.auto'),0) ELSE 0 END AS "auto"
  FROM docs WHERE user=? ORDER BY created DESC`,req.user.id)));
// Unduh massal: satu berkas per dokumen di dalam ZIP, memakai format default jenisnya.
app.post('/api/docs/export.zip',async(req,res)=>{
  const ids=Array.isArray(req.body?.ids)?[...new Set(req.body.ids.filter(id=>typeof id==='string'))].slice(0,20):[];
  if(!ids.length)throw fail('Pilih dokumen yang ingin diunduh.');
  const docs=ids.map(id=>get('SELECT * FROM docs WHERE id=? AND user=?',id,req.user.id));
  if(docs.some(d=>!d))throw fail('Dokumen tidak ditemukan.',404);
  if(docs.some(d=>!['review','approved'].includes(d.status)))throw fail('Ada dokumen yang belum siap diunduh.',409);
  const zip=new jszip();
  const used=new Set();
  for(const doc of docs){
    // Dokumen menu PDF Editor diunduh sebagai PDF hasil edit.
    const format=doc.kind==='pdf'?'pdf':(engine.defaultFormats[doc.menu]||'xlsx');
    const bytes=await engine.exportFile(doc,format,doc.kind==='pdf'?'positioned':'editable');
    const base=path.parse(doc.name).name.replace(/[\\/:*?"<>|]/g,'-').slice(0,80)||'dokumen';
    let name=base+'.'+format,i=1;
    while(used.has(name))name=base+' ('+(++i)+').'+format;
    used.add(name);
    zip.file(name,Buffer.from(bytes));
  }
  res.attachment('lembar-'+period()+'.zip').send(await zip.generateAsync({type:'nodebuffer',compression:'DEFLATE'}));
});
let working=false;
async function drain(){
  if(working)return;
  working=true;
  try{
    for(let doc;(doc=get("SELECT * FROM docs WHERE status='queued' ORDER BY created LIMIT 1"));){
      run("UPDATE docs SET status='processing' WHERE id=?",doc.id);
      // Latar halaman (glyph dihapus) disimpan per dokumen supaya editor dan
      // ekspor "pertahankan posisi" tidak perlu membaca ulang dokumen.
      const pageDir=path.join(dataDir,'pages',doc.id);
      try{
        const bytes=Buffer.from(doc.original);
        const pages=await engine.preparePages(bytes,doc.mime);
        const result=await engine.readDocument(bytes,doc.mime,pages,doc.menu==='auto'?'Data Entry':doc.menu,!!doc.vision,dataDir,pageDir);
        const menu=doc.menu==='auto'?engine.detectMenu(result):doc.menu;
        // Ringkasan + keputusan otomatis: dokumen bersih langsung siap unduh,
        // yang meragukan masuk "Perlu perhatian" tanpa memblokir unduhan.
        const assessment=engine.assess(menu,result);
        const payload={...result,auto:!assessment.needsReview,assessment};
        db.exec('BEGIN');
        try{
          run("UPDATE docs SET result=?,status=?,menu=? WHERE id=?",JSON.stringify(payload),assessment.needsReview?'review':'approved',menu,doc.id);
          run('INSERT OR IGNORE INTO usage VALUES(?,?,?,?)',doc.id,doc.user,result.pages.length,period());
          db.exec('COMMIT');
        }catch(e){db.exec('ROLLBACK');throw e;}
      }catch(e){
        const assessment={needsReview:true,reasons:['dokumen gagal dibaca'],summary:'',fields:[],notes:[]};
        // Jejak di server: tanpa ini kegagalan OCR hanya terlihat sebagai status
        // "failed" di UI dan tidak ada cara menelusuri penyebabnya.
        console.error('[lembar] dokumen',doc.id,'gagal dibaca:',e.stack||e.message);
        await fs.promises.rm(pageDir,{recursive:true,force:true}).catch(()=>{});
        run("UPDATE docs SET status='failed',result=? WHERE id=?",JSON.stringify({error:e.message.slice(0,1200),auto:false,assessment}),doc.id);
      }
    }
  }finally{working=false;prunePageCache().catch(()=>{});}
}
run("UPDATE docs SET status='queued' WHERE status='processing'");
setImmediate(drain);
app.post('/api/docs',upload.single('file'),async(req,res)=>{
  const {menu,vision}=req.body;
  // `kind` memisahkan dokumen menu PDF Editor dari Text Extractor. Berkas lama
  // tanpa nilai dianggap dokumen Text Extractor.
  const kind=req.body.kind==='pdf'?'pdf':'extract';
  if(!(menu==='auto'||Object.hasOwn(engine.workflows,menu))||!req.file)throw fail('Pilih jenis dan dokumen.');
  if(vision==='true'&&!engine.visionReady())throw fail('AI Vision belum dikonfigurasi.');
  const b=req.file.buffer;
  const mime=detectMime(b);
  if(!mime)throw fail('Gunakan PDF, JPG, atau PNG.');
  const pages=await engine.preparePages(b,mime);
  const a=allowance(req.user);
  const reserved=get("SELECT coalesce(sum(pages),0) n FROM docs WHERE user=? AND status IN ('queued','processing')",req.user.id).n;
  if(pages.length+reserved+a.used>a.limit)throw fail('Kuota halaman tidak cukup.',402);
  const id=crypto.randomUUID();
  run("INSERT INTO docs(id,user,menu,name,mime,original,status,pages,vision,created,kind) VALUES(?,?,?,?,?,?,'queued',?,?,?,?)",id,req.user.id,menu,req.file.originalname,mime,b,pages.length,Number(vision==='true'),Date.now(),kind);
  res.status(202).json({id});setImmediate(drain);
});
app.param('id',(req,res,next,id)=>{
  req.doc=get('SELECT * FROM docs WHERE id=? AND user=?',id,req.user.id);
  if(!req.doc) return res.status(404).json({error:'Dokumen tidak ditemukan.'});
  next();
});
app.get('/api/docs/:id',(req,res)=>{
  const {original,...d}=req.doc;
  const result=d.result?JSON.parse(d.result):null;
  // Penilaian (field kunci, alasan perlu diperiksa) dihitung di sini untuk
  // dokumen yang dibaca sebelum fitur penilaian ada, sehingga klien tidak perlu
  // menyimpan salinan aturan yang sama.
  if(result&&!result.error&&!result.assessment)result.assessment=engine.assess(d.menu,result);
  res.json({...d,result});
});
app.get('/api/docs/:id/source',(req,res)=>res.type(req.doc.mime).send(Buffer.from(req.doc.original)));
app.post('/api/docs/:id/reprocess',(req,res)=>{
  if(['queued','processing'].includes(req.doc.status))throw fail('Dokumen sedang diproses.',409);
  // Latar halaman lama tidak berlaku lagi setelah dibaca ulang.
  fs.rm(path.join(dataDir,'pages',req.doc.id),{recursive:true,force:true},()=>{});
  run("UPDATE docs SET status='queued',result=NULL,rev=rev+1 WHERE id=? AND user=?",req.doc.id,req.user.id);
  res.status(202).json({id:req.doc.id});
  setImmediate(drain);
});
app.delete('/api/docs/:id',(req,res)=>{
  if(['queued','processing'].includes(req.doc.status))throw fail('Tunggu proses selesai.',409);
  run('DELETE FROM docs WHERE id=?',req.doc.id);
  // Cache latar halaman ikut dihapus; kegagalan hapus file tidak menggagalkan respons.
  fs.rm(path.join(dataDir,'pages',req.doc.id),{recursive:true,force:true},()=>{});
  res.json({ok:true});
});
// Latar halaman untuk editor: PNG dengan glyph lama sudah dihapus.
app.get('/api/docs/:id/pages/:n/background',(req,res)=>{
  const n=Number(req.params.n);
  const result=req.doc.result?JSON.parse(req.doc.result):null;
  const page=result&&Array.isArray(result.pages)?result.pages.find(p=>p.page===n):null;
  if(!page)throw fail('Halaman tidak ditemukan.',404);
  const file=path.join(dataDir,'pages',req.doc.id,n+'-bg.png');
  if(!fs.existsSync(file))throw fail('Latar halaman belum tersedia. Baca ulang dokumen untuk menyiapkannya.',404);
  // Latar berubah setiap "Baca ulang", jadi browser harus memvalidasi ulang.
  // sendFile mengirim ETag/Last-Modified sehingga pemeriksaan ini tetap murah (304).
  res.set('Cache-Control','no-cache').sendFile(file);
});
// Pratinjau kecil untuk pemilih halaman di editor. Dibuat dari halaman asli
// (bukan latar editor yang tintanya sudah dihapus) lalu diperkecil, dan disimpan
// ke cache supaya membuka dokumen berulang tidak merender ulang tiap halaman.
app.get('/api/docs/:id/pages/:n/thumb',async(req,res)=>{
  const n=Number(req.params.n);
  const result=req.doc.result?JSON.parse(req.doc.result):null;
  if(!result||!Array.isArray(result.pages)||!result.pages.some(p=>p.page===n))throw fail('Halaman tidak ditemukan.',404);
  const file=path.join(dataDir,'pages',req.doc.id,n+'-thumb.jpg');
  res.set('Cache-Control','private, max-age=3600').type('jpeg');
  if(fs.existsSync(file))return res.sendFile(file);
  const image=await engine.renderPageImage(req.doc,n);
  const thumb=await deps('sharp')(image).resize({width:240,withoutEnlargement:true}).jpeg({quality:76}).toBuffer();
  await fs.promises.mkdir(path.dirname(file),{recursive:true});
  await fs.promises.writeFile(file,thumb).catch(()=>{});
  res.send(thumb);
});
// Halaman asli (glyph utuh) untuk pembanding di editor. Render pertama disimpan
// ke disk karena memotret ulang halaman PDF relatif mahal.
app.get('/api/docs/:id/pages/:n/original',async(req,res)=>{
  const n=Number(req.params.n);
  const result=req.doc.result?JSON.parse(req.doc.result):null;
  if(!result||!Array.isArray(result.pages)||!result.pages.some(p=>p.page===n))throw fail('Halaman tidak ditemukan.',404);
  const file=path.join(dataDir,'pages',req.doc.id,n+'-src.png');
  res.set('Cache-Control','private, max-age=3600').type('png');
  if(fs.existsSync(file))return res.sendFile(file);
  const image=await engine.renderPageImage(req.doc,n);
  await fs.promises.mkdir(path.dirname(file),{recursive:true});
  // Tulis lewat berkas sementara supaya permintaan bersamaan tidak membaca tulisan separuh.
  const temp=file+'.'+crypto.randomUUID()+'.tmp';
  await fs.promises.writeFile(temp,image);
  await fs.promises.rename(temp,file).catch(()=>{});
  res.send(image);
});
app.get('/api/docs/:id/fonts/:fontId',async(req,res)=>{
  const {fontId}=req.params;
  if(!/^[a-f0-9]{64}$/.test(fontId)||req.doc.mime!=='application/pdf')throw fail('Font tidak ditemukan.',404);
  const model=JSON.parse(req.doc.result||'null');
  if(!model?.pages?.some(p=>p.items?.some(i=>i.fontId===fontId)))throw fail('Font tidak ditemukan.',404);
  const pdf=await PDFDocument.load(req.doc.original);
  const faces=embeddedFaces(pdf);
  const match=[...faces.values()].find(f=>f.id===fontId);
  if(!match)throw fail('Font tidak ditemukan.',404);
  res.set('Cache-Control','private, max-age=86400').type('application/octet-stream').send(match.bytes);
});
// Render the saved revision through the same writer as the download.
app.get('/api/docs/:id/pages/:n/edited',async(req,res)=>{
  const n=Number(req.params.n), model=JSON.parse(req.doc.result||'null');
  if(!model?.pages?.some(p=>p.page===n))throw fail('Halaman tidak ditemukan.',404);
  if(Number(req.query.rev)!==req.doc.rev)throw fail('Versi pratinjau sudah berubah.',409);
  const bytes=await pdfExport(req.doc,deps,dataDir,n);
  const image=await engine.renderPageImage({original:bytes,mime:'application/pdf'},req.doc.mime==='application/pdf'?n:1);
  res.set('Cache-Control','private, max-age=3600').type('png').send(image);
});
app.patch('/api/docs/:id',(req,res)=>{
  const {menu,rev}=req.body||{};
  if(!Object.hasOwn(engine.workflows,menu))throw fail('Jenis dokumen tidak dikenal.');
  if(['queued','processing'].includes(req.doc.status))throw fail('Tunggu proses selesai.',409);
  // Jenis menentukan field yang ditekankan, jadi ringkasan/penilaian ikut dihitung ulang.
  let result=null;
  if(req.doc.result){
    try{result=JSON.parse(req.doc.result);}catch{result=null;}
    if(result&&!result.error)result.assessment=engine.assess(menu,result);
  }
  const changes=run('UPDATE docs SET menu=?,result=?,rev=rev+1 WHERE id=? AND rev=?',menu,result?JSON.stringify(result):req.doc.result,req.doc.id,Number(rev)).changes;
  if(!changes)throw fail('Dokumen telah diubah. Buka kembali sebelum menyimpan.',409);
  res.json({ok:true});
});
app.put('/api/docs/:id', (req,res)=>{
  if(!['review','approved'].includes(req.doc.status))throw fail('Dokumen belum tersedia.');
  const old=JSON.parse(req.doc.result),pages=req.body.pages;
  const str=v=>typeof v==='string'&&v.length<=100000;
  const row=v=>Array.isArray(v)&&v.length<=200&&v.every(str);
  // Editor kanvas hanya mengirim halaman yang berubah, jadi `pages` boleh subset.
  if(!Array.isArray(pages)||!pages.length||pages.length>old.pages.length)throw fail('Struktur hasil tidak valid.');
  const byPage=new Map(old.pages.map(p=>[p.page,p]));
  if(new Set(pages.map(p=>p.page)).size!==pages.length||!pages.every(p=>byPage.has(p.page)))throw fail('Struktur hasil tidak valid.');
  const blocksOk=p=>Array.isArray(p.blocks)&&p.blocks.length>0&&p.blocks.every(b=>b.type==='text'?Array.isArray(b.lines)&&b.lines.every(str):b.type==='table'&&row(b.headers)&&Array.isArray(b.rows)&&b.rows.every(row));
  // Halaman bergeometri (hasil OCR/Teks PDF) memakai jalur `items`; halaman tanpa
  // geometri (mis. hasil AI Vision) tetap boleh dikirim sebagai blok biasa.
  const okItem=v=>v&&typeof v.text==='string'&&v.text.length<=2000&&[v.x,v.y,v.right,v.bottom].every(n=>Number.isFinite(n));
  const tablesOk=(incoming,target)=>{
    if(incoming===undefined)return true;
    if(!Array.isArray(incoming)||incoming.length!==target.length)return false;
    return incoming.every(t=>!t||!t.block||(Array.isArray(t.block.headers)&&t.block.headers.length<=40&&t.block.headers.every(str)&&Array.isArray(t.block.rows)&&t.block.rows.length<=2000&&t.block.rows.every(r=>Array.isArray(r)&&r.length<=40&&r.every(str))));
  };
  if(!pages.every(p=>Array.isArray(p.items)?p.items.length<=4000&&p.items.every(okItem):blocksOk(p)))throw fail('Struktur hasil tidak valid.');
  if(!pages.every(p=>tablesOk(p.tables,byPage.get(p.page).tables||[])))throw fail('Struktur tabel tidak valid.');
  pages.forEach(input=>{
    const p=byPage.get(input.page);
    if(Array.isArray(input.items)){
      // Editor mengirim posisi + teks; blok teks diturunkan ulang di server supaya
      // hasil ekspor editable selalu mengikuti apa yang terlihat di kanvas.
      // Hanya field yang dikenal yang disimpan, dan koordinat dibatasi ke ukuran
      // halaman agar satu kiriman nakal tidak merusak ekspor "pertahankan posisi".
      const maxX=Number.isFinite(p.width)&&p.width>0?p.width:1e6;
      const maxY=Number.isFinite(p.height)&&p.height>0?p.height:1e6;
      const previous=Array.isArray(p.items)?p.items:[];
      p.items=input.items.map((v,i)=>{
        const old=previous[i];
        // Teks asli sebelum dikoreksi. Halaman hasil pindai tidak punya font, jadi
        // huruf untuk teks pengganti dipotong dari tinta yang masih ada di gambar.
        // Potongan itu hanya bisa dicari kalau teks lamanya diketahui.
        const before=old?.before ?? (v.edited===true && !old?.edited ? old?.text : undefined);
        return {
        text:v.text.slice(0,2000),
        ...(before?{before}:{}),
        ...(Number.isFinite(old?.baseline)?{baseline:old.baseline}:{}),
        ...(old?.fontId?{fontId:old.fontId}:{}),
        ...(old?.paper?{paper:old.paper}:{}),
        ...(Number.isFinite(old?.weight)?{weight:old.weight}:{}),
        ...(p.method!=='Teks PDF' && v.styleEdited===true?{styleEdited:true}:{}),
        x:Math.min(maxX,Math.max(0,v.x)),y:Math.min(maxY,Math.max(0,v.y)),
        right:Math.min(maxX,Math.max(0,v.right)),bottom:Math.min(maxY,Math.max(0,v.bottom)),
        ...(Number.isFinite(v.conf)?{conf:Math.min(100,Math.max(0,v.conf))}:{}),
        ...(typeof v.color==='string'&&/^[0-9a-fA-F]{6}$/.test(v.color)?{color:v.color}:{}),
        // Nama font hasil deteksi ikut disimpan supaya "ikuti font asli" tetap
        // bekerja setelah halaman diedit di kanvas.
        ...(typeof v.font==='string'&&/^[A-Za-z0-9 .+-]{1,40}$/.test(v.font)?{font:v.font}:{}),
        ...(typeof v.fontName==='string'&&/^[A-Za-z0-9 .+-]{1,40}$/.test(v.fontName)?{fontName:v.fontName}:{}),
        ...(v.bold===true?{bold:true}:{}),...(v.italic===true?{italic:true}:{}),
        // Ukuran font dan jumlah baris dipakai editor kanvas; jumlah baris selalu
        // dihitung ulang dari teks agar tidak bertentangan dengan isinya.
        ...(Number.isFinite(v.size)&&v.size>0?{size:v.size===old?.size?v.size:Math.min(200,v.size)}:{}),
        ...(v.region===true?{region:true}:{}),
        ...(v.region===true?{lines:Math.max(1,String(v.text).split('\n').length)}:{}),
        // Penanda "baris ini diubah pengguna" dipakai penyimpanan PDF.
        ...(v.edited===true?{edited:true}:{}),
        // Kotak yang digeser menyimpan posisi aslinya. Penyimpanan PDF memakai
        // posisi ini untuk menutup tinta lama, lalu menulis teks di posisi baru.
        ...(v.moved&&['x','y','right','bottom'].every(k=>Number.isFinite(v.moved[k]))?{moved:{
          x:Math.min(maxX,Math.max(0,v.moved.x)),y:Math.min(maxY,Math.max(0,v.moved.y)),
          right:Math.min(maxX,Math.max(0,v.moved.right)),bottom:Math.min(maxY,Math.max(0,v.moved.bottom)),
        }}:{}),
        };
      });
    }else{
      p.blocks=input.blocks;
    }
    // Isi sel tabel ikut disimpan; posisi kolom/baris tetap dari hasil baca.
    if(Array.isArray(input.tables)&&Array.isArray(p.tables)){
      p.tables=p.tables.map((table,t)=>{
        const incoming=input.tables[t];
        if(!incoming||!incoming.block)return table;
        return {...table,block:{headers:incoming.block.headers.map(v=>v.slice(0,100000)),rows:incoming.block.rows.map(r=>r.slice(0,40).map(v=>v.slice(0,100000)))}};
      });
    }
    if(Array.isArray(input.items)&&Array.isArray(p.tables))p.blocks=engine.blocksFromPage(p);
  });
  // Koreksi manual membatalkan penanda "disetujui otomatis" dan menyegarkan penilaian.
  old.auto=false;
  old.assessment=engine.assess(req.doc.menu,old);
  const status=req.body.approve?'approved':req.doc.status==='approved'?'approved':'review';
  const changes=run('UPDATE docs SET result=?,status=?,rev=rev+1 WHERE id=? AND rev=?',JSON.stringify(old),status,req.doc.id,Number(req.body.rev)).changes;
  if(!changes)throw fail('Dokumen telah diubah. Buka kembali sebelum menyimpan.',409);
  res.json({ok:true,status,assessment:old.assessment});
});
app.get('/api/docs/:id/export/:format',async(req,res)=>{
  const f=req.params.format;
  const layout=req.query.layout ?? 'editable';
  if (!['editable','original','positioned'].includes(layout) || (req.query.layout && !['docx','xlsx','pdf'].includes(f)) || (layout==='original' && f!=='docx')) throw fail('Pilihan tata letak tidak tersedia untuk format ini.');
  const visual=layout==='original' || layout==='positioned';
  if(!['docx','xlsx','csv','txt','pdf'].includes(f)||!['review','approved',...(visual?['failed']:[])].includes(req.doc.status))throw fail('Ekspor belum tersedia.');
  // Pilihan font saat unduh: "original" (ikuti tiap baris) atau satu font aman
  // untuk seluruh dokumen. Nilai lain diabaikan supaya ekspor tetap deterministik.
  const font=req.query.font==='original'||engine.safeFonts.includes(req.query.font)?req.query.font:'original';
  const bytes=await engine.exportFile(req.doc,f,layout,{font});
  const suffix=layout==='positioned'?(f==='pdf'?' - hasil edit':' - tata letak editable'):visual?' - format asli':'';
  res.attachment(path.parse(req.doc.name).name+suffix+'.'+f).send(Buffer.from(bytes));
});
app.use(express.static(path.join(__dirname,'public')));
// Galat dengan `status` berasal dari fail() dan aman ditampilkan apa adanya.
// Galat lain dicatat lengkap di server, tetapi klien hanya menerima pesan umum
// supaya detail internal (path, stack) tidak bocor.
app.use((err,req,res,next)=>{
  const limit=typeof err.code==='string'&&err.code.startsWith('LIMIT_');
  const tooLarge=err.type==='entity.too.large';
  const status=err.status||(limit||tooLarge?400:500);
  if(status>=500||(!err.status&&!limit&&!tooLarge))console.error('[lembar]',req.method,req.originalUrl,'->',status,err.stack||err.message);
  const message=err.code==='LIMIT_FILE_SIZE'?'Maksimal 15 MB per berkas.'
    :tooLarge?'Hasil koreksi terlalu besar untuk disimpan. Simpan sebagian, lalu ulangi untuk sisanya.'
    :err.status?err.message
    :'Permintaan gagal diproses. Coba lagi.';
  res.status(status).json({error:message});
});
app.listen(port,process.env.HOST||'127.0.0.1',()=>console.log('Lembar OCR: '+origin));
