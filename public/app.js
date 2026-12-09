const app=document.querySelector('#app'),notice=document.querySelector('#notice');

const TYPES={
  Finance:{label:'Invoice & kuitansi',short:'Invoice',icon:'wallet2',note:'Cocokkan subtotal, pajak, dan total dengan angka pada invoice.'},
  Pajak:{label:'Faktur pajak',short:'Faktur pajak',icon:'receipt',note:'Periksa setiap digit nomor dokumen dan identitas wajib pajak pada berkas asli.'},
  Gudang:{label:'Surat jalan & PO',short:'Surat jalan',icon:'box-seam',note:'Periksa angka nol di awal SKU. Pastikan jumlah barang sesuai dengan satuannya.'},
  'Data Entry':{label:'Formulir & tabel',short:'Formulir',icon:'table',note:'Untuk memisahkan kolom, gunakan tab atau dua spasi di antara nilai, lalu pilih “Ubah teks menjadi tabel”.'}
};
const TYPE_KEYS=Object.keys(TYPES);
const VIEWS={
  queue:{label:'Antrean',icon:'inbox',desc:'Dokumen yang belum selesai diperiksa. Tandai selesai untuk memindahkannya ke arsip.'},
  all:{label:'Semua dokumen',icon:'layers',desc:'Seluruh hasil pindai, termasuk yang sudah diperiksa.'},
  billing:{label:'Langganan',icon:'credit-card',desc:'Pantau pemakaian halaman dan kelola paket akun.'}
};
const STATUS={queued:['Dalam antrean','hourglass-split'],processing:['Sedang dibaca','arrow-repeat'],review:['Perlu diperiksa','clipboard-check'],approved:['Selesai','check2-circle'],failed:['Gagal dibaca','exclamation-triangle']};
const FILTERS=[['all','Semua'],['review','Perlu diperiksa'],['active','Dalam proses'],['failed','Gagal'],['approved','Selesai']];
const RECOMMENDED={Finance:'xlsx',Pajak:'csv',Gudang:'xlsx','Data Entry':'xlsx'};
const labels=Object.fromEntries(Object.entries(STATUS).map(([k,v])=>[k,v[0]]));

let me,docs=[],view='queue',doc=null,register=false,timer,flashTimer,dirty=false,statusFilter='all',typeFilter='all',uploadType='auto',picked=[],reviewPane='result';

const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const icon=s=>`<i aria-hidden="true" class="bi bi-${s}"></i>`;
const brand=`<div class="brand">${icon('layers-half')}<span>Lembar</span></div>`;
const pill=s=>`<span class="lb-pill is-${s}">${icon(STATUS[s]?.[1]||'circle')}<span>${labels[s]||s}</span></span>`;
const typeTag=m=>TYPES[m]
  ?`<span class="type-tag">${icon(TYPES[m].icon)}${TYPES[m].short}</span>`
  :`<span class="type-tag is-auto">${icon('search')}Mendeteksi</span>`;
const bytes=n=>n<1024?n+' B':n<1048576?Math.round(n/1024)+' KB':(n/1048576).toFixed(1)+' MB';
const shortDate=ts=>new Date(ts).toLocaleDateString('id-ID',{day:'2-digit',month:'short',year:'numeric'});
const money=n=>'Rp '+new Intl.NumberFormat('id-ID').format(Math.round(n));
const resetScroll=()=>requestAnimationFrame(()=>window.scrollTo(0,0));
if('scrollRestoration' in history)history.scrollRestoration='manual';

function flash(s){notice.textContent=s;clearTimeout(flashTimer);flashTimer=setTimeout(()=>notice.textContent='',6000);}
async function api(url,method='GET',body){
  const form=body instanceof FormData;
  const r=await fetch('/api/'+url,{method,headers:body&&!form?{'Content-Type':'application/json'}:{},body:form?body:body?JSON.stringify(body):undefined});
  const data=await r.json();
  if(!r.ok)throw Error(data.error||'Permintaan gagal.');
  return data;
}

/* ---------- ekstraksi + validasi ---------- */
function resultText(result){
  return ((result&&result.pages)||[])
    .flatMap(p=>p.blocks||[])
    .flatMap(b=>b.type==='table'?[(b.headers||[]).join('\t'),...(b.rows||[]).map(r=>r.join('\t'))]:(b.lines||[]))
    .join('\n');
}
const pick=(text,re)=>{const m=text.match(re);return m?m[1].trim().replace(/[.,;:]$/,''):'';};
const pickCode=(text,re)=>{const v=pick(text,re);return /\d/.test(v)?v:'';};
function toNumber(raw){
  if(!raw)return null;
  const t=String(raw).replace(/[^\d.,]/g,'');
  if(!t)return null;
  const dot=t.lastIndexOf('.'),com=t.lastIndexOf(',');
  let s=t;
  if(dot>-1&&com>-1)s=dot>com?t.replace(/,/g,''):t.replace(/\./g,'').replace(',','.');
  else if(com>-1){const p=t.split(',');s=p.length>1&&p[p.length-1].length===3?t.replace(/,/g,''):t.replace(',','.');}
  else if(dot>-1){const p=t.split('.');if(p.length>1&&p[p.length-1].length===3)s=t.replace(/\./g,'');}
  const n=Number(s);
  return Number.isFinite(n)&&n>0?n:null;
}
function docData(menu,result){
  const text=resultText(result);
  const pages=(result&&result.pages)||[];
  const tableCount=pages.reduce((n,p)=>n+(p.blocks||[]).filter(b=>b.type==='table').length,0);
  const data={tabel:tableCount};
  if(menu==='Finance'){
    data.nomor=pickCode(text,/\b(?:no(?:mor)?\.?[ \t]*(?:invoice|kwitansi|kuitansi|nota)|invoice[ \t]*(?:no|number)|inv)\b[ \t]*[:#.\-]?[ \t]*([A-Za-z0-9][A-Za-z0-9\/.\-]{2,})/i);
    data.tanggal=pick(text,/\b(?:tanggal|tgl)\b[ \t]*[:.]?[ \t]*([0-9]{1,2}[\/.\-][0-9]{1,2}[\/.\-][0-9]{2,4}|[0-9]{1,2}[ \t]+[A-Za-z]{3,9}[ \t]+[0-9]{4})/i);
    data.subtotal=toNumber(pick(text,/\bsub[ \t]*total\b[ \t]*[:.]?[ \t]*(?:rp\.?[ \t]*)?([0-9][0-9.,]*)/i));
    data.pajak=toNumber(pick(text,/\b(?:ppn|pajak|vat|tax)\b[ \t]*(?:[0-9]{1,2}[ \t]*%)?[ \t]*[:.=]?[ \t]*(?:rp\.?[ \t]*)?([0-9][0-9.,]*)/i));
    data.total=toNumber(pick(text,/\b(?:grand[ \t]*total|total)\b[ \t]*[:.]?[ \t]*(?:rp\.?[ \t]*)?([0-9][0-9.,]*)/i));
  }else if(menu==='Pajak'){
    data.faktur=pickCode(text,/\b(?:no(?:mor)?\.?[ \t]*(?:faktur|seri)|kode[ \t]*(?:dan[ \t]*)?seri|faktur[ \t]*pajak)\b[ \t]*[:#.\-]?[ \t]*([A-Za-z0-9][A-Za-z0-9\/.\-]{3,})/i);
    data.npwp=pick(text,/\bnpwp\b\D{0,6}([0-9][0-9.\-]{13,24})/i);
    data.masa=pick(text,/\bmasa[ \t]*pajak\b[ \t]*[:.]?[ \t]*([A-Za-z0-9 \t\/\-]{3,20})/i);
    data.dpp=toNumber(pick(text,/\b(?:dpp|dasar[ \t]*pengenaan)\b[ \t]*[:.]?[ \t]*(?:rp\.?[ \t]*)?([0-9][0-9.,]*)/i));
    data.ppn=toNumber(pick(text,/\b(?:ppn|vat)\b[ \t]*(?:[0-9]{1,2}[ \t]*%)?[ \t]*[:.=]?[ \t]*(?:rp\.?[ \t]*)?([0-9][0-9.,]*)/i));
    data.pph=toNumber(pick(text,/\bpph\b[ \t]*(?:22|23)?[ \t]*[:.]?[ \t]*(?:rp\.?[ \t]*)?([0-9][0-9.,]*)/i));
  }else if(menu==='Gudang'){
    data.surat=pickCode(text,/\b(sj[-\/]?\d[A-Za-z0-9\/.\-]*)/i)||pickCode(text,/\bsurat[ \t]*jalan\b[ \t]*[:#.\-]?[ \t]*([A-Za-z0-9][A-Za-z0-9\/.\-]{2,})/i);
    data.po=pickCode(text,/\b(po[-\/]?\d[A-Za-z0-9\/.\-]*)/i)||pickCode(text,/\bpurchase[ \t]*order\b[ \t]*[:#.\-]?[ \t]*([A-Za-z0-9][A-Za-z0-9\/.\-]{2,})/i);
    data.sku=pickCode(text,/\bsku\b[ \t]*[:#.\-]?[ \t]*([A-Za-z0-9][A-Za-z0-9\/.\-]{2,})/i);
    const jumlah=text.match(/([0-9]{1,6})[ \t]*(pcs|unit|box|dus|karton|kg|roll|set|lembar)\b/i);
    data.jumlah=jumlah?`${jumlah[1]} ${jumlah[2].toLowerCase()}`:'';
  }else{
    const pages=(result&&result.pages)||[];
    const rows=pages.reduce((n,p)=>n+(p.blocks||[]).reduce((m,b)=>m+(b.type==='text'?b.lines.filter(l=>l.trim()).length:b.rows.length),0),0);
    data.baris=rows;
  }
  return data;
}
function docCheck(menu,data){
  if(menu==='Finance'&&data.subtotal&&data.pajak&&data.total){
    const diff=Math.abs(data.subtotal+data.pajak-data.total);
    return diff<=1
      ?{ok:true,msg:`Subtotal + pajak = total (${money(data.total)}).`}
      :{ok:false,msg:`Subtotal + pajak = ${money(data.subtotal+data.pajak)}, sedangkan total tertulis ${money(data.total)} (selisih ${money(diff)}).`};
  }
  if(menu==='Pajak'&&data.dpp&&data.ppn){
    const rate=data.ppn/data.dpp*100;
    return Math.abs(rate-11)<0.6
      ?{ok:true,msg:`PPN ${rate.toFixed(1)}% dari DPP, sesuai tarif 11%.`}
      :{ok:false,msg:`PPN ${rate.toFixed(1)}% dari DPP. Tarif umum 11%; periksa angka DPP atau PPN.`};
  }
  if(menu==='Gudang'&&!data.sku)return{ok:false,msg:'SKU belum terbaca. Periksa apakah kode barang tertulis pada dokumen.'};
  if(menu==='Gudang'&&data.sku&&!data.jumlah)return{ok:false,msg:'Jumlah belum terbaca. Periksa kolom jumlah dan satuan.'};
  return null;
}
function summary(menu,result){
  const data=docData(menu,result);
  const check=docCheck(menu,data);
  const rows=menu==='Finance'?[
    ['Nomor invoice',data.nomor],['Tanggal',data.tanggal],
    ['Subtotal',data.subtotal?money(data.subtotal):''],['Pajak',data.pajak?money(data.pajak):''],['Total',data.total?money(data.total):''],
    ['Tabel',data.tabel?data.tabel+' terdeteksi':'']
  ]:menu==='Pajak'?[
    ['Nomor faktur',data.faktur],['NPWP',data.npwp],['Masa pajak',data.masa],
    ['DPP',data.dpp?money(data.dpp):''],['PPN',data.ppn?money(data.ppn):''],['PPh',data.pph?money(data.pph):''],
    ['Tabel',data.tabel?data.tabel+' terdeteksi':'']
  ]:menu==='Gudang'?[
    ['Surat jalan',data.surat],['Nomor PO',data.po],['SKU',data.sku],['Jumlah',data.jumlah],
    ['Tabel',data.tabel?data.tabel+' terdeteksi':'']
  ]:[
    ['Baris terbaca',data.baris?String(data.baris):''],['Tabel terdeteksi',data.tabel?String(data.tabel):'']
  ];
  return `<div class="summary"><div class="rowline"><h3>Data terbaca</h3><span class="muted-line">${esc(TYPES[menu]?.label||'')}</span></div>
    <dl class="fields">${rows.map(([label,value])=>`<div><dt>${esc(label)}</dt><dd>${value?esc(value):'<span class="miss">belum terbaca</span>'}</dd></div>`).join('')}</dl>
    ${check?`<p class="check-note ${check.ok?'is-ok':'is-warn'}">${icon(check.ok?'check2-circle':'exclamation-triangle')}<span>${esc(check.msg)}</span></p>`:''}</div>`;
}

/* ---------- auth ---------- */
function auth(){
  document.body.classList.remove('reviewing');
  app.innerHTML=`<main class="auth"><section class="authstory">${brand}<h1>Salin isi dokumen ke Word atau Excel</h1><p>Unggah foto atau PDF, cocokkan hasil baca dengan dokumen asli, lalu unduh dalam format yang siap diedit.</p><ul class="authpoints"><li>${icon('check2-circle')}<span>OCR Indonesia dan Inggris berjalan di server ini.</span></li><li>${icon('check2-circle')}<span>Periksa dan koreksi teks atau tabel sebelum diunduh.</span></li><li>${icon('check2-circle')}<span>Ekspor ke Word, Excel, CSV, TXT, dan PDF.</span></li></ul><span class="authbadge">${icon('stars')}10 halaman gratis untuk akun baru</span></section><section class="authform"><form id="auth"><h2>${register?'Buat akun':'Masuk ke Lembar'}</h2><p class="muted-line">${register?'Daftar untuk memindai 10 halaman pertama tanpa biaya.':'Masukkan email dan kata sandi akun Anda.'}</p><label class="field"><span>Email</span><input class="form-control" name="email" type="email" required autocomplete="email" placeholder="nama@perusahaan.co.id"></label><label class="field"><span>Kata sandi</span><input class="form-control" name="password" type="password" minlength="8" maxlength="200" required autocomplete="${register?'new-password':'current-password'}">${register?'<small>Minimal 8 karakter.</small>':''}</label><button class="btn btn-primary">${register?'Daftar':'Masuk'}</button><div class="authswitch"><span>${register?'Sudah punya akun?':'Belum punya akun?'}</span><button class="linkbtn" type="button" data-action="auth">${register?'Masuk':'Daftar gratis'}</button></div></form></section></main>`;
}

/* ---------- daftar ---------- */
const matches=f=>d=>f==='all'||(f==='active'?['queued','processing'].includes(d.status):d.status===f);
function scopedDocs(type=typeFilter){
  return docs.filter(d=>view==='queue'?d.status!=='approved':true).filter(d=>type==='all'||d.menu===type);
}
function visibleDocs(){return scopedDocs().filter(matches(statusFilter));}
function filters(){
  const base=scopedDocs();
  const keys=view==='queue'?FILTERS.filter(([k])=>k!=='approved'):FILTERS;
  return `<div class="filters" role="group" aria-label="Saring status">${keys.map(([k,t])=>`<button type="button" data-status="${k}" aria-pressed="${statusFilter===k}">${t}<span>${base.filter(matches(k)).length}</span></button>`).join('')}</div>`;
}
function typeOptions(value){
  return `<option value="all"${value==='all'?' selected':''}>Semua jenis</option>`+TYPE_KEYS.map(k=>`<option value="${k}"${value===k?' selected':''}>${esc(TYPES[k].label)}</option>`).join('');
}
function list(items){
  if(!items.length){
    if(statusFilter!=='all'){
      const label=FILTERS.find(([k])=>k===statusFilter)?.[1]||'ini';
      return `<div class="empty">${icon('search')}<b>Tidak ada dokumen berstatus “${esc(label)}”</b><span>Coba pilih status lain, atau tampilkan semua dokumen.</span><button type="button" class="btn btn-light" data-status="all">Tampilkan semua</button></div>`;
    }
    if(typeFilter!=='all'){
      return `<div class="empty">${icon('funnel')}<b>Tidak ada dokumen jenis ${esc(TYPES[typeFilter].label)}</b><span>Pilih “Semua jenis” untuk melihat dokumen lain.</span><button type="button" class="btn btn-light" data-type="all">Semua jenis</button></div>`;
    }
    return `<div class="empty">${icon(view==='queue'?'check2-circle':'inbox')}<b>${view==='queue'?'Antrean kosong':'Belum ada dokumen'}</b><span>${view==='queue'?'Semua dokumen sudah diperiksa. Unggah berkas baru lewat formulir di atas.':'Unggah PDF atau foto lewat formulir di atas untuk memulai.'}</span></div>`;
  }
  return `<div class="table-responsive"><table class="table"><thead><tr><th>Dokumen</th><th>Jenis</th><th>Status</th><th>Halaman</th><th>Tanggal</th><th><span class="sr-only">Buka</span></th></tr></thead><tbody>${items.map(d=>`<tr><td class="cell-name"><span class="docname">${icon(/\.pdf$/i.test(d.name)?'file-earmark-pdf':'file-earmark-image')}<button class="linkbtn" data-open="${d.id}">${esc(d.name)}</button></span></td><td class="cell-type">${typeTag(d.menu)}</td><td class="cell-status">${pill(d.status)}</td><td class="cell-pages num">${d.pages} hlm</td><td class="cell-date num">${shortDate(d.created)}</td><td class="cell-chev">${icon('chevron-right')}</td></tr>`).join('')}</tbody></table></div>`;
}

/* ---------- unggah ---------- */
function shelf(){
  if(uploadType!=='auto'){
    const list=(me.menus[uploadType]||[]).map(x=>`<li>${icon('check2')}<span>${esc(x)}</span></li>`).join('');
    return `<h2>${icon('list-check')}Yang perlu dicocokkan</h2><p class="muted">${esc(TYPES[uploadType].note)}</p><ul class="checklist">${list}</ul><p class="shelf-note">${icon('info-circle')}<span>Hasil OCR bisa salah pada angka dan ejaan. Buka dokumen setelah dipindai untuk membandingkan dengan aslinya.</span></p>`;
  }
  const rows=TYPE_KEYS.map(k=>`<li>${icon(TYPES[k].icon)}<span><b>${esc(TYPES[k].label)}</b><small>${esc((me.menus[k]||[]).slice(0,4).join(', '))}</small></span></li>`).join('');
  return `<h2>${icon('list-check')}Jenis dikenali otomatis</h2><p class="muted">Setelah teks terbaca, Lembar menandai dokumen sebagai salah satu jenis berikut. Anda bisa mengubahnya nanti.</p><ul class="type-list">${rows}</ul><p class="shelf-note">${icon('info-circle')}<span>Tidak yakin? Biarkan “Deteksi otomatis” dan periksa hasilnya di halaman dokumen.</span></p>`;
}
function pickedList(){
  return picked.map((f,i)=>`<span class="file-chip">${icon('file-earmark')}<span>${esc(f.name)}</span><small>${bytes(f.size)}</small><button type="button" data-remove="${i}" aria-label="Buang ${esc(f.name)}">${icon('x-lg')}</button></span>`).join('');
}
function syncPicked(){
  const box=app.querySelector('[data-files]');
  const drop=app.querySelector('[data-drop]');
  const title=app.querySelector('.drop-title');
  const sub=app.querySelector('.drop-sub');
  if(box)box.innerHTML=pickedList();
  if(drop)drop.classList.toggle('has-file',picked.length>0);
  if(title)title.textContent=picked.length?`${picked.length} berkas siap dipindai`:'Tarik berkas ke sini atau klik untuk memilih';
  if(sub)sub.textContent=picked.length?'Klik untuk menambah atau mengganti berkas':'PDF, JPG, atau PNG · maksimal 15 MB · 20 halaman';
  const button=app.querySelector('#scan .btn-primary');
  if(button)button.innerHTML=`${icon('search')}${picked.length>1?`Pindai ${picked.length} berkas`:'Mulai pindai'}`;
}

/* ---------- ruang kerja ---------- */
function workspace(){
  const items=visibleDocs(),used=me.used,limit=me.limit,left=Math.max(0,limit-used),pct=Math.min(100,Math.round(used/limit*100)),full=left<=0;
  return `<section class="headline"><h1>${VIEWS[view].label}</h1><p>${VIEWS[view].desc}</p></section>
  <div class="grid">
    <form id="scan" class="card pad">
      <div class="rowline"><h2>Pindai dokumen</h2><span class="muted-line">${me.vision?'AI Vision aktif':'OCR lokal'}</span></div>
      <label class="field"><span>Jenis dokumen</span><select class="form-control" id="upload-type">${`<option value="auto"${uploadType==='auto'?' selected':''}>Deteksi otomatis</option>`}${TYPE_KEYS.map(k=>`<option value="${k}"${uploadType===k?' selected':''}>${esc(TYPES[k].label)}</option>`).join('')}</select><small>Pilih “Deteksi otomatis” bila tidak yakin; jenis ditentukan setelah teks terbaca.</small></label>
      <label class="drop${picked.length?' has-file':''}" data-drop><input class="file-input" type="file" multiple accept=".pdf,.jpg,.jpeg,.png"><span class="drop-body"><span class="drop-icon">${icon('cloud-arrow-up')}</span><span class="drop-title">${picked.length?`${picked.length} berkas siap dipindai`:'Tarik berkas ke sini atau klik untuk memilih'}</span><span class="drop-sub">${picked.length?'Klik untuk menambah atau mengganti berkas':'PDF, JPG, atau PNG · maksimal 15 MB · 20 halaman'}</span><span class="drop-files" data-files>${pickedList()}</span></span></label>
      <label class="check"><input type="checkbox" name="vision" ${me.vision?'':'disabled'}><span>${me.vision?'<b>Baca dengan AI Vision.</b> Halaman dikirim ke penyedia AI, lebih baik untuk tabel dan foto miring.':'<b>AI Vision belum aktif.</b> Pemindaian berjalan lokal di server ini.'}</span></label>
      <div class="quota-line"><span><b>${used}</b>/<b>${limit}</b> halaman terpakai${me.plan==='Pro'?' bulan ini':''}</span><span>${full?'Kuota habis':`<b>${left}</b> tersisa`}</span></div>
      <div class="meter ${full?'is-full':''}" role="progressbar" aria-valuemin="0" aria-valuemax="${limit}" aria-valuenow="${used}" aria-label="Pemakaian halaman"><span style="width:${pct}%"></span></div>
      ${full?`<p class="quota-warn">${icon('exclamation-triangle')}<span>Kuota habis. Menghapus dokumen tidak mengembalikan kuota. ${me.billing?`<button type="button" class="linkbtn" data-view="billing">Buka langganan</button>`:'Hubungi admin untuk menambah kuota.'}</span></p>`:''}
      <div class="actions"><button class="btn btn-primary" type="submit">${icon('search')}${picked.length>1?`Pindai ${picked.length} berkas`:'Mulai pindai'}</button></div>
    </form>
    <section class="card pad shelf" id="shelf">${shelf()}</section>
  </div>
  <section class="card pad">
    <div class="rowline"><div><h2>Dokumen</h2><p class="muted-line">${items.length} dari ${docs.length} dokumen</p></div>
      <label class="inline-field"><span class="sr-only">Saring jenis dokumen</span><select class="form-control compact" id="type-filter">${typeOptions(typeFilter)}</select></label></div>
    ${filters()}
    <div id="doclist">${list(items)}</div>
  </section>`;
}

/* ---------- langganan ---------- */
function billing(){
  const left=Math.max(0,me.limit-me.used),pct=Math.min(100,Math.round(me.used/me.limit*100)),pro=me.plan==='Pro';
  return `<section class="headline"><h1>Langganan</h1><p>Pantau pemakaian halaman dan kelola paket akun.</p></section><div class="grid"><section class="card pad"><div class="rowline"><h2>Paket ${esc(me.plan)}</h2><span class="lb-pill ${pro?'is-approved':'is-review'}">${icon(pro?'check2-circle':'hourglass-split')}<span>${pro?'Aktif':'Uji coba'}</span></span></div><p class="muted-line" style="margin-top:6px">${me.used} dari ${me.limit} halaman terpakai${pro?' bulan ini':' sejak akun dibuat'}.</p><div class="meter ${left<=0?'is-full':''}" role="progressbar" aria-valuemin="0" aria-valuemax="${me.limit}" aria-valuenow="${me.used}" aria-label="Pemakaian halaman"><span style="width:${pct}%"></span></div><p class="muted-line" style="margin:6px 0 0">${left>0?left+' halaman tersisa':'Kuota habis'}</p><div class="actions">${me.billing&&!pro?'<button class="btn btn-primary" data-action="checkout">Berlangganan Pro</button>':''}${me.billing&&me.customer?'<button class="btn btn-light" data-action="portal">Kelola pembayaran</button>':''}</div>${me.billing?'':'<small>Pembayaran belum tersedia di server ini.</small>'}</section><section class="card pad shelf"><h2>${icon('stars')}Paket Pro</h2><ul class="checklist" style="grid-template-columns:1fr"><li>${icon('check2')}<span>Kuota halaman bulanan lebih besar.</span></li><li>${icon('check2')}<span>Dokumen tetap privat per akun.</span></li><li>${icon('check2')}<span>Ekspor Word, Excel, CSV, TXT, dan PDF.</span></li></ul><p class="shelf-note">${icon('info-circle')}<span>Kuota Pro dihitung per bulan kalender UTC dan diperbarui setelah pembayaran terverifikasi.</span></p></section></div>`;
}

/* ---------- tinjau ---------- */
function block(b,p,i){
  if(b.type==='text')return `<textarea class="form-control transcript" aria-label="Teks halaman ${p+1}" data-p="${p}" data-b="${i}">${esc(b.lines.join('\n'))}</textarea><button type="button" class="linkbtn" data-grid="${p},${i}">${icon('table')}Ubah teks menjadi tabel</button>`;
  const cell=(v,r,c)=>`<input aria-label="Baris ${r+2} kolom ${c+1}" data-p="${p}" data-b="${i}" data-r="${r}" data-c="${c}" value="${esc(v)}">`;
  const grid=[b.headers,...b.rows];
  // Lebar kolom mengikuti isi terpanjang agar nama barang tidak terpotong,
  // tetapi tiap kolom tetap punya porsi minimum supaya muat di layar sempit.
  const weights=grid[0].map((_,c)=>Math.min(24,Math.max(4,Math.max(...grid.map(row=>String(row[c]??'').length)))));
  const total=weights.reduce((a,b)=>a+b,0);
  const cols=weights.map(w=>Math.max(13,Math.round(w/total*100)));
  const caption=`<p class="table-note">${icon('table')}Tabel ${b.headers.length} kolom &middot; ${b.rows.length+1} baris</p>`;
  return `${caption}<div class="cells"><table><colgroup>${cols.map(w=>`<col style="width:${w}%">`).join('')}</colgroup><tbody>${grid.map((row,r)=>`<tr>${row.map((v,c)=>`<td>${cell(v,r-1,c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}

const layoutHelp={
  editable:'Tabel dikenali dari dokumen lalu ditulis ulang sebagai tabel Word/Excel asli dengan garis, sehingga angka bisa diedit dan dihitung. Posisi baris bisa bergeser.',
  positioned:'Posisi teks mengikuti halaman asli. Tabel yang terdeteksi tetap menjadi tabel Excel/Word asli dengan garis, bukan gambar.',
  original:'Setiap halaman menjadi gambar utuh di Word.'
};
function officeCard(format,name,ico,ready,recommended){
  const original=format==='docx';
  const fallback=ready?'editable':'positioned';
  const options=`${ready?'<option value="editable">Tabel &amp; teks hasil koreksi</option>':''}<option value="positioned">Pertahankan posisi</option>${original?'<option value="original">Halaman sebagai gambar</option>':''}`;
  return `<div class="export-card"><div class="rowline"><h4>${icon(ico)}${name}</h4>${ready&&recommended?'<span class="tag">Disarankan</span>':''}</div><label class="field" style="margin:0"><span>Tata letak ${format.toUpperCase()}</span><select class="form-control" id="${format}-layout" data-layout-for="${format}">${options}</select></label><small id="${format}-help" aria-live="polite">${layoutHelp[fallback]}</small><button class="btn ${ready?'btn-primary':'btn-light'}" data-export="${format}" aria-describedby="${format}-help">${icon('download')}Unduh ${name}</button></div>`;
}
function officeExport(ready){
  const menu=doc.menu,recommended=RECOMMENDED[menu]||'xlsx',others=['csv','txt',...(me.pdf?['pdf']:[])];
  return `<section class="export"><div class="export-head"><h3>Unduh hasil</h3><p>Pilih “Tabel &amp; teks hasil koreksi” agar garis tabel menjadi tabel Word/Excel yang bisa diedit.</p></div><div class="export-grid">${officeCard('docx','Word','file-earmark-word',ready,recommended==='docx')}${officeCard('xlsx','Excel','file-earmark-excel',ready,recommended==='xlsx')}</div><div class="export-more"><b>Format lain</b>${others.map(f=>`<button class="btn btn-light" data-export="${f}">${f==='pdf'?'PDF berteks':f.toUpperCase()}${recommended===f?' <span class="tag">Disarankan</span>':''}</button>`).join('')}</div>${ready?'':`<p class="muted-line" style="margin-top:10px">Dokumen gagal dibaca: ekspor memakai gambar halaman asli, bukan teks hasil OCR.</p>`}</section>`;
}
const dangerZone=()=>`<div class="danger-zone"><button type="button" class="linkbtn" data-action="delete">${icon('trash')}Hapus dokumen ini</button></div>`;

function review(){
  const base='/api/docs/'+doc.id,ready=Array.isArray(doc.result?.pages),failed=doc.status==='failed',approved=doc.status==='approved',busy=['queued','processing'].includes(doc.status);  const warnings=doc.result&&Array.isArray(doc.result.warnings)?doc.result.warnings.filter(Boolean):[];
  const pages=ready?doc.result.pages:[];
  const typeOptionsHtml=(TYPES[doc.menu]?'':`<option value="" selected disabled>Jenis belum ditentukan</option>`)+TYPE_KEYS.map(k=>`<option value="${k}"${doc.menu===k?' selected':''}>${esc(TYPES[k].label)}</option>`).join('');
  const meta=`<div class="meta">${pill(doc.status)}<span class="type-select"><label class="sr-only" for="doc-type">Jenis dokumen</label><select id="doc-type" class="form-control compact"${busy?' disabled':''}>${typeOptionsHtml}</select></span><span>${doc.pages} halaman</span><span>${shortDate(doc.created)}</span></div>`;
  return `<section class="headline"><button type="button" class="linkbtn backlink" data-action="back">${icon('chevron-left')}Kembali ke ${VIEWS[view].label}</button><h1 class="doc-title">${esc(doc.name)}</h1>${meta}</section><div class="pane-switch" role="group" aria-label="Tampilan dokumen"><button type="button" data-pane="source" aria-pressed="${reviewPane==='source'}">Dokumen asli</button><button type="button" data-pane="result" aria-pressed="${reviewPane==='result'}">Hasil pindai</button></div><div class="review" data-visible="${reviewPane}"><section class="card pad source-pane"><div class="rowline"><h2>Dokumen asli</h2><a class="linkbtn source-link" href="${base}/source" target="_blank" rel="noopener">Buka penuh ${icon('box-arrow-up-right')}</a></div>${doc.mime==='application/pdf'?`<iframe title="Dokumen asli" class="preview" src="${base}/source#toolbar=0&navpanes=0"></iframe>`:`<img class="preview" src="${base}/source" alt="Foto dokumen asli">`}<p class="source-hint">Bandingkan angka, ejaan, dan urutan baris dengan hasil di sebelah.</p></section><section class="card pad result-pane"><h2>Hasil pindai</h2>${ready?summary(doc.menu,doc.result):''}${busy?`<div class="reading" role="status" aria-live="polite">${icon('arrow-repeat')}<div><b>Sedang membaca dokumen</b><p>Halaman diproses satu per satu. Hasil muncul otomatis, biasanya dalam beberapa detik.${doc.menu==='auto'?' Jenis dokumen ditentukan setelah teks terbaca.':''}</p></div></div>`:''}${failed?`<div class="error-block">${icon('exclamation-triangle')}<h3>Dokumen gagal dibaca</h3><p>${esc(doc.result?.error||'Tidak ada teks yang terbaca.')}</p><p class="muted-line">Coba foto yang lebih terang dan tajam, atau unggah PDF asli.</p><div class="actions" style="margin:0"><button class="btn btn-primary" data-action="reprocess">${icon('arrow-repeat')}Coba baca ulang</button><button class="btn btn-light" data-action="retry">${icon('arrow-clockwise')}Unggah ulang</button></div></div>`:''}${ready?`${warnings.length?`<div class="warn-block">${icon('exclamation-triangle')}<div>${warnings.map(esc).join(' ')}</div></div>`:''}${pages.length>1?`<div class="pages-nav" role="group" aria-label="Lompat ke halaman">${pages.map(p=>`<button type="button" data-page="${p.page}">Halaman ${p.page}</button>`).join('')}</div>`:''}${pages.map((p,n)=>`<div class="sheet" id="page-${p.page}"><h3>${icon('file-earmark-text')}Halaman ${p.page} · ${esc(p.method)}</h3>${p.blocks.map((b,i)=>block(b,n,i)).join('')}</div>`).join('')}<div class="review-actions inline"><button class="btn btn-light" data-action="save">${icon('save')}Simpan koreksi</button><button class="btn btn-light" data-action="reprocess">${icon('arrow-repeat')}Baca ulang</button><button class="btn btn-primary" data-action="approve"${approved?' disabled':''}>${icon('check2-circle')}${approved?'Sudah diperiksa':'Tandai sudah diperiksa'}</button></div>${officeExport(true)}${dangerZone()}`:''}${failed?officeExport(false)+dangerZone():''}${busy?dangerZone():''}</section></div>${ready?`<div class="action-bar"><button class="btn btn-light" data-action="save">${icon('save')}Simpan</button><button class="btn btn-primary" data-action="approve"${approved?' disabled':''}>${icon('check2-circle')}${approved?'Sudah diperiksa':'Tandai diperiksa'}</button></div>`:''}`;
}

/* ---------- render ---------- */
function nav(){
  const todo=docs.filter(d=>['review','failed'].includes(d.status)).length;
  return Object.entries(VIEWS).map(([id,v])=>`<button class="${view===id?'active':''}" aria-current="${view===id?'page':'false'}" data-view="${id}">${icon(v.icon)}<span>${v.label}</span>${id==='queue'&&todo?`<span class="nav-badge">${todo}</span>`:''}</button>`).join('');
}
function render(){
  document.body.classList.toggle('reviewing',!!doc);
  const left=Math.max(0,me.limit-me.used),pct=Math.min(100,Math.round(me.used/me.limit*100));
  app.innerHTML=`<a class="skip" href="#main">Lewati ke konten</a><div class="shell"><aside>${brand}<button class="account-trigger" type="button" data-action="account" aria-label="Buka menu akun" aria-haspopup="dialog">${icon('person-circle')}</button><nav aria-label="Ruang kerja">${nav()}</nav><div class="navfoot"><button data-action="logout">${icon('box-arrow-right')}Keluar</button></div></aside><main class="page" id="main"><header class="top"><span>Ruang kerja / ${VIEWS[view].label}</span><span class="top-right"><span class="quota-chip" title="${me.used} dari ${me.limit} halaman terpakai">${icon('layers')}<b>${left}</b> halaman tersisa<span class="meter ${left<=0?'is-full':''}"><span style="width:${pct}%"></span></span></span><span>${esc(me.email)} · ${me.plan}</span></span></header>${doc?review():view==='billing'?billing():workspace()}</main></div><dialog id="account-sheet" aria-labelledby="account-title"><header class="rowline"><h2 id="account-title">Akun</h2><button type="button" class="sheet-close" data-action="close-account" aria-label="Tutup menu akun">${icon('x-lg')}</button></header><p>${esc(me.email)}</p><button data-view="billing">${icon('credit-card')} Langganan <small>${me.plan} · ${me.used}/${me.limit}</small></button><button data-action="logout">${icon('box-arrow-right')} Keluar</button></dialog>`;
  growAll();
  markTables();
}
function grow(el){el.style.removeProperty('height');const h=Math.max(132,Math.min(el.scrollHeight,Math.round(window.innerHeight*.55)));el.style.setProperty('height',h+'px','important');}
function growAll(){app.querySelectorAll('textarea.transcript').forEach(grow);}
// Tabel lebar digulir ke samping; beri tanda supaya kolom terakhir tidak dicari.
function markTables(){
  app.querySelectorAll('.cells').forEach(box=>{
    if(box.scrollWidth<=box.clientWidth+2)return;
    box.dataset.scroll='1';
    box.tabIndex=0;
    const note=box.previousElementSibling;
    if(note&&note.classList.contains('table-note')&&!note.querySelector('.scroll-hint'))
      note.insertAdjacentHTML('beforeend','<span class="scroll-hint">&middot; geser ke samping</span>');
  });
}
async function refresh(){[me,docs]=await Promise.all([api('me'),api('docs')]);}
async function start(){try{await refresh();render();}catch{auth();}}
function leave(){return !dirty||confirm('Keluar tanpa menyimpan koreksi?');}
async function save(approve=false){await api('docs/'+doc.id,'PUT',{pages:doc.result.pages,approve,rev:doc.rev});doc=await api('docs/'+doc.id);dirty=false;await refresh();}

app.addEventListener('change',async e=>{
  const el=e.target;
  if(el.id==='upload-type'){uploadType=el.value;const s=app.querySelector('#shelf');if(s)s.innerHTML=shelf();return;}
  if(el.id==='type-filter'){typeFilter=el.value;render();return;}
  if(el.id==='doc-type'){
    const menu=el.value;
    try{await api('docs/'+doc.id,'PATCH',{menu,rev:doc.rev});doc=await api('docs/'+doc.id);await refresh();render();flash('Jenis dokumen diperbarui.');}
    catch(err){flash(err.message);el.value=doc.menu;}
    return;
  }
  const format=el.dataset.layoutFor;
  if(format){const help=app.querySelector('#'+format+'-help');if(help)help.textContent=layoutHelp[el.value];}
  if(el.type==='file'){picked=[...el.files];syncPicked();}
});
app.addEventListener('dragover',e=>{const d=e.target.closest('[data-drop]');if(!d)return;e.preventDefault();d.classList.add('is-over');});
app.addEventListener('dragleave',e=>{const d=e.target.closest('[data-drop]');if(d&&!d.contains(e.relatedTarget))d.classList.remove('is-over');});
app.addEventListener('drop',e=>{const d=e.target.closest('[data-drop]');if(!d)return;e.preventDefault();d.classList.remove('is-over');if(!e.dataTransfer.files.length)return;picked=[...e.dataTransfer.files];syncPicked();});
app.addEventListener('input',e=>{
  const el=e.target;
  if(el.tagName==='TEXTAREA'&&el.dataset.p!==undefined)grow(el);
  if(el.dataset.p===undefined)return;
  const b=doc.result.pages[+el.dataset.p].blocks[+el.dataset.b];
  if(b.type==='text')b.lines=el.value.split('\n');else(el.dataset.r==='-1'?b.headers:b.rows[+el.dataset.r])[+el.dataset.c]=el.value;
  dirty=true;
});
app.addEventListener('submit',async e=>{
  e.preventDefault();
  const form=e.target,button=form.querySelector('button[type=submit]');
  if(form.id==='auth'){
    button.disabled=true;
    try{const fd=new FormData(form);await api('auth/'+(register?'register':'login'),'POST',Object.fromEntries(fd));await refresh();view='queue';render();resetScroll();}
    catch(err){flash(err.message);}
    finally{button.disabled=false;}
    return;
  }
  if(form.id!=='scan')return;
  if(!picked.length){flash('Pilih berkas dulu.');return;}
  const big=picked.find(f=>f.size>15*1024*1024);
  if(big){flash(big.name+' melebihi 15 MB.');return;}
  const vision=me.vision&&form.querySelector('[name=vision]').checked;
  const batch=picked.slice();
  const label=button.innerHTML;
  button.disabled=true;
  let ok=0,lastId=null;
  try{
    for(let i=0;i<batch.length;i++){
      button.textContent=`Mengunggah ${i+1}/${batch.length}…`;
      const fd=new FormData();
      fd.append('file',batch[i]);
      fd.append('menu',uploadType);
      fd.append('vision',String(vision));
      try{const {id}=await api('docs','POST',fd);ok++;lastId=id;}
      catch(err){flash(batch.length>1?`${ok} dari ${batch.length} terunggah. ${err.message}`:err.message);break;}
    }
  }finally{
    button.disabled=false;button.innerHTML=label;
  }
  picked=[];
  if(ok){
    view='queue';statusFilter='all';typeFilter='all';
    doc=batch.length===1&&ok===1?await api('docs/'+lastId):null;
    await refresh();render();resetScroll();
    if(batch.length>1)flash(`${ok} dokumen masuk antrean.`);
  }
});
app.addEventListener('click',async e=>{
  const el=e.target.closest('button');if(!el)return;
  const {action,view:nextView,open,grid,export:format,status,page,remove,type:nextType}=el.dataset;
  try{
    if(remove!==undefined){picked.splice(Number(remove),1);syncPicked();return;}
    if(nextType){typeFilter=nextType;render();return;}
    if(nextView){if(!leave())return;dirty=false;doc=null;view=nextView;statusFilter='all';await refresh();render();resetScroll();return;}
    if(status){statusFilter=status;render();return;}
    if(page){const target=app.querySelector('#page-'+page);if(target)target.scrollIntoView({block:'start'});return;}
    if(el.dataset.pane){reviewPane=el.dataset.pane;app.querySelector('.review').dataset.visible=reviewPane;app.querySelectorAll('[data-pane]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.pane===reviewPane)));return;}
    if(action==='account'){app.querySelector('#account-sheet').showModal();return;}
    if(action==='close-account'){app.querySelector('#account-sheet').close();return;}
    if(action==='auth'){register=!register;auth();return;}
    if(action==='retry'){if(!leave())return;dirty=false;doc=null;await refresh();render();resetScroll();flash('Pilih berkas untuk memindai ulang.');return;}
    if(action==='back'){if(!leave())return;dirty=false;doc=null;await refresh();render();resetScroll();return;}
    if(open){reviewPane='result';doc=await api('docs/'+open);render();resetScroll();return;}
    if(action==='logout'&&leave()){await api('auth/logout','POST');me=null;doc=null;docs=[];dirty=false;view='queue';statusFilter='all';typeFilter='all';picked=[];auth();return;}
    if(action==='save'||action==='approve'){await save(action==='approve');render();flash(action==='approve'?'Dokumen ditandai selesai.':'Koreksi tersimpan.');return;}
    if(grid){
      const [p,i]=grid.split(',').map(Number),b=doc.result.pages[p].blocks[i];
      const rows=b.lines.filter(l=>l.trim()).map(l=>l.split(/\t| {2,}|\s*\|\s*/));
      const n=Math.max(1,...rows.map(r=>r.length));
      doc.result.pages[p].blocks[i]={type:'table',headers:Array.from({length:n},(_,j)=>'Kolom '+(j+1)),rows:rows.map(r=>Array.from({length:n},(_,j)=>r[j]||''))};
      dirty=true;render();return;
    }
    if(format){
      const layout=app.querySelector('#'+format+'-layout')?.value??null;
      const label=el.innerHTML;
      const name=format==='docx'?'Word':format==='xlsx'?'Excel':format==='pdf'?'PDF':format.toUpperCase();
      const scope=el.closest('.export')||app;
      const peers=[...scope.querySelectorAll('[data-export],select')].filter(x=>!x.disabled);
      // Penyiapan berkas berjalan di server, bisa beberapa detik. Tombol diberi
      // status proses supaya pengguna tahu unduhan memang sedang dibuat dan
      // tidak mengklik ulang.
      const started=Date.now();
      const paint=()=>{
        const s=Math.floor((Date.now()-started)/1000);
        el.innerHTML=`${icon('arrow-repeat')}<span>Menyiapkan ${name}${s>0?' · '+s+' dtk':''}</span>`;
      };
      el.classList.add('is-loading');
      el.setAttribute('aria-busy','true');
      el.disabled=true;
      peers.forEach(x=>x.disabled=true);
      paint();
      const tick=setInterval(paint,1000);
      try{
        if(dirty&&(!layout||layout==='editable'))await save();
        const r=await fetch(`/api/docs/${doc.id}/export/${format}${layout?'?layout='+layout:''}`);
        if(!r.ok)throw Error((await r.json()).error);
        const a=document.createElement('a'),url=URL.createObjectURL(await r.blob());
        a.href=url;a.download=doc.name.replace(/\.[^.]+$/,'')+(layout==='positioned'?' - pertahankan posisi':layout==='original'?' - halaman sebagai gambar':'')+'.'+format;
        a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
        flash(`${name} selesai disiapkan dan sedang diunduh.`);
      }finally{
        clearInterval(tick);
        el.classList.remove('is-loading');
        el.removeAttribute('aria-busy');
        el.innerHTML=label;
        peers.forEach(x=>x.disabled=false);
      }
      return;
    }
    if(action==='delete'&&confirm('Hapus dokumen ini beserta hasil pindainya?')){await api('docs/'+doc.id,'DELETE');dirty=false;doc=null;await refresh();render();resetScroll();return;}
    if(action==='reprocess'&&confirm('Baca ulang dokumen ini? Koreksi manual akan diganti dengan hasil pembacaan baru.')){dirty=false;await api('docs/'+doc.id+'/reprocess','POST');doc=await api('docs/'+doc.id);render();flash('Dokumen masuk antrean pembacaan ulang.');return;}
    if(action==='checkout'||action==='portal'){el.disabled=true;location.assign((await api('billing/'+action,'POST')).url);}
  }catch(err){flash(err.message);}
  finally{el.disabled=false;}
});
window.addEventListener('beforeunload',e=>{if(dirty){e.preventDefault();e.returnValue='';}});
timer=setInterval(async()=>{try{
  if(!me||dirty)return;
  if(doc&&['processing','queued'].includes(doc.status)){const id=doc.id,d=await api('docs/'+id);if(doc?.id===id&&d.status!==doc.status){doc=d;await refresh();render();}}
  else if(!doc&&docs.some(d=>['queued','processing'].includes(d.status))){await refresh();render();}
}catch{}},2000);
start();
