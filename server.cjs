const express=require('express');
const multer=require('multer');
const crypto=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {promisify}=require('node:util');
const derive=promisify(crypto.scrypt);
const engine=require('./engine.cjs');
const app=express();
app.disable('x-powered-by');
const port=Number(process.env.PORT||4178);
const origin=process.env.APP_URL||'http://localhost:'+port;
const dataDir=path.resolve(process.env.DATA_DIR||path.join(__dirname,'data'));
fs.mkdirSync(dataDir,{recursive:true});
const db=new DatabaseSync(path.join(dataDir,'lembar.sqlite'));
db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY,email TEXT UNIQUE,hash TEXT,salt TEXT,customer TEXT,sub TEXT); CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY,user INTEGER,expires INTEGER); CREATE TABLE IF NOT EXISTS docs(id TEXT PRIMARY KEY,user INTEGER,menu TEXT,name TEXT,mime TEXT,original BLOB,status TEXT,result TEXT,pages INTEGER,vision INTEGER,created INTEGER,rev INTEGER DEFAULT 0); CREATE TABLE IF NOT EXISTS usage(id TEXT PRIMARY KEY,user INTEGER,pages INTEGER,period TEXT);");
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
  if(req.method!=='GET' && req.headers.origin && req.headers.origin!==origin) return res.status(403).json({error:'Origin tidak sesuai APP_URL.'});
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
app.get('/api/me',(req,res)=>res.json({email:req.user.email,...allowance(req.user),menus:engine.workflows,vision:engine.visionReady(),pdf:Boolean(process.env.STIRLING_URL),billing:Boolean(stripe),customer:Boolean(req.user.customer)}));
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
app.get('/api/docs',(req,res)=>res.json(all('SELECT id,menu,name,status,pages,created FROM docs WHERE user=? ORDER BY created DESC',req.user.id)));
let working=false;
async function drain(){
  if(working)return;
  working=true;
  try{
    for(let doc;(doc=get("SELECT * FROM docs WHERE status='queued' ORDER BY created LIMIT 1"));){
      run("UPDATE docs SET status='processing' WHERE id=?",doc.id);
      try{
        const bytes=Buffer.from(doc.original);
        const pages=await engine.preparePages(bytes,doc.mime);
        const result=await engine.readDocument(bytes,doc.mime,pages,doc.menu==='auto'?'Data Entry':doc.menu,!!doc.vision,dataDir);
        const menu=doc.menu==='auto'?engine.detectMenu(result):doc.menu;
        db.exec('BEGIN');
        try{
          run("UPDATE docs SET result=?,status='review',menu=? WHERE id=?",JSON.stringify(result),menu,doc.id);
          run('INSERT OR IGNORE INTO usage VALUES(?,?,?,?)',doc.id,doc.user,result.pages.length,period());
          db.exec('COMMIT');
        }catch(e){db.exec('ROLLBACK');throw e;}
      }catch(e){run("UPDATE docs SET status='failed',result=? WHERE id=?",JSON.stringify({error:e.message.slice(0,1200)}),doc.id);}
    }
  }finally{working=false;}
}
run("UPDATE docs SET status='queued' WHERE status='processing'");
setImmediate(drain);
app.post('/api/docs',upload.single('file'),async(req,res)=>{
  const {menu,vision}=req.body;
  if(!(menu==='auto'||Object.hasOwn(engine.workflows,menu))||!req.file)throw fail('Pilih jenis dan dokumen.');
  if(vision==='true'&&!engine.visionReady())throw fail('AI Vision belum dikonfigurasi.');
  const b=req.file.buffer;
  let mime;
  if(b.subarray(0,5).toString()==='%PDF-')mime='application/pdf';
  else if(b[0]===255&&b[1]===216&&b[2]===255)mime='image/jpeg';
  else if(b.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))mime='image/png';
  else throw fail('Gunakan PDF, JPG, atau PNG.');
  const pages=await engine.preparePages(b,mime);
  const a=allowance(req.user);
  const reserved=get("SELECT coalesce(sum(pages),0) n FROM docs WHERE user=? AND status IN ('queued','processing')",req.user.id).n;
  if(pages.length+reserved+a.used>a.limit)throw fail('Kuota halaman tidak cukup.',402);
  const id=crypto.randomUUID();
  run("INSERT INTO docs(id,user,menu,name,mime,original,status,pages,vision,created) VALUES(?,?,?,?,?,?,'queued',?,?,?)",id,req.user.id,menu,req.file.originalname,mime,b,pages.length,Number(vision==='true'),Date.now());
  res.status(202).json({id});setImmediate(drain);
});
app.param('id',(req,res,next,id)=>{
  req.doc=get('SELECT * FROM docs WHERE id=? AND user=?',id,req.user.id);
  if(!req.doc) return res.status(404).json({error:'Dokumen tidak ditemukan.'});
  next();
});
app.get('/api/docs/:id',(req,res)=>{const {original,...d}=req.doc;res.json({...d,result:d.result?JSON.parse(d.result):null});});
app.get('/api/docs/:id/source',(req,res)=>res.type(req.doc.mime).send(Buffer.from(req.doc.original)));
app.post('/api/docs/:id/reprocess',(req,res)=>{
  if(['queued','processing'].includes(req.doc.status))throw fail('Dokumen sedang diproses.',409);
  run("UPDATE docs SET status='queued',result=NULL,rev=rev+1 WHERE id=? AND user=?",req.doc.id,req.user.id);
  res.status(202).json({id:req.doc.id});
  setImmediate(drain);
});
app.delete('/api/docs/:id',(req,res)=>{
  if(['queued','processing'].includes(req.doc.status))throw fail('Tunggu proses selesai.',409);
  run('DELETE FROM docs WHERE id=?',req.doc.id);res.json({ok:true});
});
app.patch('/api/docs/:id',(req,res)=>{
  const {menu,rev}=req.body||{};
  if(!Object.hasOwn(engine.workflows,menu))throw fail('Jenis dokumen tidak dikenal.');
  if(['queued','processing'].includes(req.doc.status))throw fail('Tunggu proses selesai.',409);
  const changes=run('UPDATE docs SET menu=?,rev=rev+1 WHERE id=? AND rev=?',menu,req.doc.id,Number(rev)).changes;
  if(!changes)throw fail('Dokumen telah diubah. Buka kembali sebelum menyimpan.',409);
  res.json({ok:true});
});
app.put('/api/docs/:id', (req,res)=>{
  if(!['review','approved'].includes(req.doc.status))throw fail('Dokumen belum tersedia.');
  const old=JSON.parse(req.doc.result),pages=req.body.pages;
  const str=v=>typeof v==='string'&&v.length<=100000;
  const row=v=>Array.isArray(v)&&v.length<=200&&v.every(str);
  if(!Array.isArray(pages)||pages.length!==old.pages.length||!pages.every((p,i)=>p.page===old.pages[i].page&&Array.isArray(p.blocks)&&p.blocks.length>0&&p.blocks.every(b=>b.type==='text'?Array.isArray(b.lines)&&b.lines.every(str):b.type==='table'&&row(b.headers)&&Array.isArray(b.rows)&&b.rows.every(row))))throw fail('Struktur hasil tidak valid.');
  old.pages.forEach((p,i)=>p.blocks=pages[i].blocks);
  const changes=run('UPDATE docs SET result=?,status=?,rev=rev+1 WHERE id=? AND rev=?',JSON.stringify(old),req.body.approve?'approved':'review',req.doc.id,Number(req.body.rev)).changes;
  if(!changes)throw fail('Dokumen telah diubah. Buka kembali sebelum menyimpan.',409);
  res.json({ok:true});
});
app.get('/api/docs/:id/export/:format',async(req,res)=>{
  const f=req.params.format;
  const layout=req.query.layout ?? 'editable';
  if (!['editable','original','positioned'].includes(layout) || (req.query.layout && !['docx','xlsx'].includes(f)) || (layout==='original' && f!=='docx')) throw fail('Pilihan tata letak tidak tersedia untuk format ini.');
  const visual=layout==='original' || layout==='positioned';
  if(!['docx','xlsx','csv','txt','pdf'].includes(f)||!['review','approved',...(visual?['failed']:[])].includes(req.doc.status))throw fail('Ekspor belum tersedia.');
  const bytes=await engine.exportFile(req.doc,f,layout);
  res.attachment(path.parse(req.doc.name).name+(layout==='positioned'?' - tata letak editable':visual?' - format asli':'')+'.'+f).send(Buffer.from(bytes));
});
const themeRoot=process.env.THEME_ROOT||path.resolve(__dirname,'../bot-po-ui/public');
app.use('/theme/css',express.static(path.join(themeRoot,'assets/css')));
app.use('/theme/icons',express.static(path.join(themeRoot,'vendor/bootstrap-icons')));
app.use(express.static(path.join(__dirname,'public')));
app.use((err,req,res,next)=>res.status(err.status||400).json({error:err.code==='LIMIT_FILE_SIZE'?'Maksimal 15 MB per berkas.':err.message}));
app.listen(port,process.env.HOST||'127.0.0.1',()=>console.log('Lembar OCR: '+origin));
