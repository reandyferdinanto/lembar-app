const app=document.querySelector('#app'),notice=document.querySelector('#notice');

const TYPES={
  Finance:{label:'Invoice & kuitansi',short:'Invoice',icon:'wallet2',note:'Cocokkan subtotal, pajak, dan total dengan angka pada invoice.'},
  Pajak:{label:'Faktur pajak',short:'Faktur pajak',icon:'receipt',note:'Periksa setiap digit nomor dokumen dan identitas wajib pajak pada berkas asli.'},
  Gudang:{label:'Surat jalan & PO',short:'Surat jalan',icon:'box-seam',note:'Periksa angka nol di awal SKU. Pastikan jumlah barang sesuai dengan satuannya.'},
  'Data Entry':{label:'Formulir & tabel',short:'Formulir',icon:'table',note:'Untuk memisahkan kolom, gunakan tab atau dua spasi di antara nilai, lalu pilih “Ubah teks menjadi tabel”.'}
};
const TYPE_KEYS=Object.keys(TYPES);
const VIEWS={
  editor:{label:'PDF Editor',icon:'file-earmark-pdf',desc:'Perbaiki teks di atas halaman asli, lalu simpan kembali sebagai PDF dengan posisi, ukuran, dan grafik yang sama.'},
  extract:{label:'Text Extractor',icon:'file-earmark-text',desc:'Ambil teks dan tabel dari dokumen, lalu unduh sebagai Word, Excel, CSV, atau TXT.'},
  billing:{label:'Langganan',icon:'credit-card',desc:'Pantau pemakaian halaman dan kelola paket akun.'}
};
// `kind` di database memisahkan dokumen tiap menu. Keduanya memakai pembacaan
// halaman yang sama, jadi perbedaannya hanya pada alur kerja dan format unduhan.
const KINDS={editor:'pdf',extract:'extract'};
const kindOf=d=>(d&&d.kind)||'extract';
const viewKind=()=>KINDS[view]||'extract';
const STATUS={queued:['Dalam antrean','hourglass-split'],processing:['Sedang dibaca','arrow-repeat'],review:['Perlu diperiksa','clipboard-check'],approved:['Selesai','check2-circle'],failed:['Gagal dibaca','exclamation-triangle']};
const FILTERS=[['all','Semua'],['review','Perlu diperiksa'],['active','Dalam proses'],['failed','Gagal'],['approved','Selesai']];
const RECOMMENDED_FALLBACK='xlsx';
const labels=Object.fromEntries(Object.entries(STATUS).map(([k,v])=>[k,v[0]]));

let me,docs=[],view='extract',doc=null,register=false,timer,flashTimer,dirty=false,statusFilter='all',typeFilter='all',uploadType='auto',picked=[],previews=[],pickedDocs=new Set(),reviewPane='result',ed=null;

const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const icon=s=>`<i aria-hidden="true" class="bi bi-${s}"></i>`;
const brand=`<div class="brand">${icon('layers-half')}<span>Lembar</span></div>`;
const pill=s=>`<span class="lb-pill is-${s}">${icon(STATUS[s]?.[1]||'circle')}<span>${labels[s]||s}</span></span>`;
const typeTag=m=>TYPES[m]
  ?`<span class="type-tag">${icon(TYPES[m].icon)}${TYPES[m].short}</span>`
  :`<span class="type-tag is-auto">${icon('search')}Mendeteksi</span>`;
const bytes=n=>n<1024?n+' B':n<1048576?Math.round(n/1024)+' KB':(n/1048576).toFixed(1)+' MB';
const baseName=n=>String(n||'dokumen').replace(/\.[^.]+$/,'');
const formatFor=m=>(me&&me.formats&&me.formats[m])||RECOMMENDED_FALLBACK;
// Pilihan font saat unduh. "original" mengikuti font tiap baris (atau font
// dominan dokumen), sedangkan nama font lain menyeragamkan seluruh dokumen.
const FONTS=['Arial','Calibri','Times New Roman','Courier New','Tahoma','Verdana'];
const fontPref=()=>{
  try{const v=localStorage.getItem('lembar.font')||'original';return v==='original'||FONTS.includes(v)?v:'original';}catch{return 'original';}
};
const fontOptionsHtml=sel=>`<option value="original"${sel==='original'?' selected':''}>Ikuti font asli</option>${FONTS.map(f=>`<option value="${f}"${sel===f?' selected':''}>${f}</option>`).join('')}`;
const detectedFont=()=>doc&&doc.result&&doc.result.fonts&&doc.result.fonts.detected?doc.result.fonts.dominant:'';
const itemFontLabel=item=>{
  if(!item)return '';
  const name=item.fontName||item.font||'';
  if(!name)return '';
  const weight=({100:' Thin',200:' Extra Light',300:' Light',400:'',500:' Medium',600:' Semibold',700:' Bold',800:' Extra Bold',900:' Black'})[item.weight];
  return name+(weight??(item.bold?' Bold':''))+(item.italic?' Italic':'');
};
const shortDate=ts=>new Date(ts).toLocaleDateString('id-ID',{day:'2-digit',month:'short',year:'numeric'});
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

/* ---------- ringkasan hasil baca ---------- */
// Penilaian dokumen (field kunci, alasan perlu diperiksa, catatan konsistensi)
// dihitung sekali di engine.assess() lalu dikirim sebagai result.assessment.
// Klien hanya merender supaya aturan regex tidak hidup di dua tempat.
function summary(menu,result){
  const verdict=(result&&result.assessment)||{};
  const fields=Array.isArray(verdict.fields)?verdict.fields:[];
  const notes=Array.isArray(verdict.notes)?verdict.notes:[];
  const reasons=Array.isArray(verdict.reasons)?verdict.reasons:[];
  const rows=fields.length
    ?fields.map(f=>`<div><dt>${esc(f.label)}</dt><dd>${f.value?esc(f.value):'<span class="miss">belum terbaca</span>'}</dd></div>`).join('')
    :'<div><dt>Hasil</dt><dd><span class="miss">belum ada teks yang bisa diringkas</span></dd></div>';
  return `<div class="summary"><div class="rowline"><h3>Data terbaca</h3><span class="muted-line">${esc(TYPES[menu]?.label||'')}</span></div>
    <dl class="fields">${rows}</dl>
    ${notes.map(n=>`<p class="check-note ${n.ok?'is-ok':'is-warn'}">${icon(n.ok?'check2-circle':'exclamation-triangle')}<span>${esc(n.text)}</span></p>`).join('')}
    ${reasons.length?`<p class="check-note is-warn">${icon('exclamation-triangle')}<span>Perlu diperiksa: ${esc(reasons.join('; '))}.</span></p>`:''}</div>`;
}

/* ---------- editor kanvas ---------- */
// Kanvas hanya dipakai bila semua halaman punya geometri (hasil OCR/Teks PDF).
// Halaman hasil AI Vision tidak punya posisi, jadi dokumennya tetap memakai
// editor daftar agar tidak ada baris yang hilang dari layar.
const CANVAS_MIN=1024;
const hasGeometry=()=>Boolean(doc&&doc.result&&doc.result.version===2&&Array.isArray(doc.result.pages)&&doc.result.pages.length&&doc.result.pages.every(p=>Array.isArray(p.items)&&p.width>0&&p.height>0));
const canvasEditable=()=>hasGeometry()&&window.matchMedia('(min-width:'+CANVAS_MIN+'px)').matches;
const pageOf=n=>doc&&doc.result&&Array.isArray(doc.result.pages)?doc.result.pages.find(p=>p.page===n)||null:null;
const round1=v=>Math.round(v*10)/10;

function initEditor(){
  ed=hasGeometry()?{doc:doc.id,mode:canvasEditable()?'canvas':'list',page:doc.result.pages[0].page,z:1,fitDone:false,compare:false,onlyUncertain:false,save:'saved',at:null,hist:[],hi:-1,timer:null,saved:new Map(doc.result.pages.map(p=>[p.page,pageSignature(p)]))}:null;
  if(ed)resetHistory(pageOf(ed.page));
}
function ensureEditor(){
  if(!doc){ed=null;return null;}
  if(ed&&ed.doc===doc.id)return ed;
  initEditor();
  return ed;
}
function snapPage(p){
  return {
    page:p.page,
    items:p.items.map(i=>({text:i.text,edited:i.edited,before:i.before,size:i.size,bold:i.bold,styleEdited:i.styleEdited,x:i.x,y:i.y,right:i.right,bottom:i.bottom,...(i.moved?{moved:{...i.moved}}:{})})),
    tables:(p.tables||[]).map(t=>[t.block.headers.slice(),...t.block.rows.map(r=>r.slice())]),
  };
}
function resetHistory(p){
  ed.hist=p?[snapPage(p)]:[];
  ed.hi=ed.hist.length-1;
}
function applySnap(s){
  const p=pageOf(s.page);if(!p)return;
  s.items.forEach((snap,i)=>{
    const item=p.items[i];
    if(!item)return;
    Object.assign(item,{text:snap.text,edited:snap.edited,before:snap.before,size:snap.size,bold:snap.bold,styleEdited:snap.styleEdited});
    // Posisi ikut dipulihkan supaya "Urungkan" juga membatalkan kotak yang digeser.
    if(Number.isFinite(snap.x)){
      item.x=snap.x;item.y=snap.y;item.right=snap.right;item.bottom=snap.bottom;
      if(snap.moved)item.moved={...snap.moved};else delete item.moved;
    }
    // Wilayah ragu menyimpan jumlah baris; ikut diperbarui saat undo/redo.
    if(item.region)item.lines=Math.max(1,snap.text.split('\n').length);
  });
  if(Array.isArray(p.tables))s.tables.forEach((matrix,t)=>{
    const table=p.tables[t];
    if(!table||!table.block||!matrix.length)return;
    table.block={headers:matrix[0].slice(),rows:matrix.slice(1).map(r=>r.slice())};
  });
}
function pushHistory(){
  const p=pageOf(ed.page);if(!p)return;
  ed.hist=ed.hist.slice(0,ed.hi+1);
  ed.hist.push(snapPage(p));
  if(ed.hist.length>50)ed.hist.shift();
  ed.hi=ed.hist.length-1;
}
function pageSignature(p){
  // Posisi ikut ditandatangani: menggeser kotak tanpa mengubah teks tetap harus
  // dianggap perubahan dan ikut tersimpan.
  return JSON.stringify([p.items.map(i=>[i.text,i.x,i.y,i.right,i.bottom,i.size,!!i.bold,!!i.edited]),(p.tables||[]).map(t=>[t.block.headers,...t.block.rows])]);
}
function pagePayload(p){
  return {page:p.page,items:p.items,...(Array.isArray(p.tables)?{tables:p.tables.map(t=>({block:t.block}))}:{})};
}
function changedPages(){
  const out=[];
  doc.result.pages.forEach(p=>{
    if(ed.saved&&ed.saved.get(p.page)===pageSignature(p))return;
    out.push(pagePayload(p));
  });
  return out;
}
// Tabel hanya digambar sebagai sel bila geometrinya lengkap; kalau tidak, teks
// di dalamnya tetap tampil sebagai baris biasa.
function overlayTables(p){
  return (p.tables||[]).filter(t=>t&&t.block&&Array.isArray(t.block.headers)&&Array.isArray(t.block.rows)&&Array.isArray(t.columns)&&t.columns.length===t.block.headers.length&&Array.isArray(t.bands)&&t.bands.length===t.block.rows.length+1&&t.columns.every(c=>Number.isFinite(c.x0)&&Number.isFinite(c.x1))&&t.bands.every(b=>Number.isFinite(b.top)&&Number.isFinite(b.bottom)));
}
function insideAnyTable(tables,x,y){
  return tables.some(t=>x>t.x0-1&&x<t.x1+1&&y>t.top-1&&y<t.bottom+1);
}
function canvasHtml(zOverride){
  const p=pageOf(ed.page);
  if(!p)return '';
  const z=Number.isFinite(zOverride)&&zOverride>0?zOverride:ed.z;
  // Di menu PDF Editor tabel tidak digambar sebagai sel: semua teks diedit
  // sebagai baris supaya apa yang terlihat sama dengan hasil simpan PDF.
  const pdfMode=kindOf(doc)==='pdf';
  const tables=pdfMode?[]:overlayTables(p),editable=canvasEditable();
  const spans=[];
  const pageUrl='/api/docs/'+doc.id+'/pages/'+p.page;
  const background=pdfMode||ed.compare?'original':'background';
  p.items.forEach((item,i)=>{
    const cx=(item.x+item.right)/2,cy=(item.y+item.bottom)/2;
    if(tables.length&&insideAnyTable(tables,cx,cy))return;
    const h0=Math.max(6,item.bottom-item.y),w=Math.max(8,item.right-item.x);
    // Ukuran font hasil deteksi dan jumlah baris membuat satu kotak bisa berisi
    // beberapa baris (wilayah ragu), bukan satu baris yang dipaksa muat.
    const size=Number.isFinite(item.size)&&item.size>0?item.size:h0;
    const lines=Math.max(1,Number.isFinite(item.lines)?item.lines:String(item.text||'').split('\n').length);
    const region=item.region===true||lines>1;
    const grow=pdfMode&&!region;
    const h=region?Math.max(h0,lines*size*1.15):h0;
    const uncertain=typeof item.conf==='number'&&item.conf<75;
    const label=[region?'Wilayah teks':'Baris',itemFontLabel(item),`ukuran sekitar ${round1(size/(p.scale||1))} poin`,region?`${lines} baris`:'',typeof item.conf==='number'?`keyakinan ${Math.round(item.conf)} persen`:'',uncertain?'perlu diperiksa':''].filter(Boolean).join(', ');
    const title=region?`Wilayah ragu: sekitar ${round1(size/(p.scale||1))} pt, ${lines} baris. Klik untuk mengetik ulang.`:grow?'Kotak memanjang ke kanan bila teks lebih panjang.':'';
    // Di menu PDF Editor setiap kotak teks juga bisa digeser: tarik dari mana saja
    // di kotaknya, dan klik tanpa menggeser tetap dipakai untuk mengetik.
    const drag=pdfMode&&editable;
    const boxTitle=[title,drag?'Tarik atau Alt+panah untuk memindahkan.':''].filter(Boolean).join(' ');
    const boxLabel=drag?label+', bisa digeser':label;
    // Font asli dipakai saat digambar supaya hasil di kanvas mendekati dokumen.
    const source=item.moved||item;
    const paper=/^[0-9a-f]{6}$/i.test(item.paper)?item.paper:'ffffff';
    const mask=pdfMode?`<span class="pdf-mask" aria-hidden="true" style="background-color:#${paper};--x:${round1(source.x)}px;--y:${round1(source.y)}px;--w:${round1(source.right-source.x)}px;--h:${round1(source.bottom-source.y)}px"></span>`:'';
    const family=(item.fontName||item.font||'Arial').replace(/[^a-zA-Z0-9 .+-]/g,'');
    const embedded=/^[a-f0-9]{64}$/.test(item.fontId)?'pdf-'+item.fontId+',':'';
    const styleFont=`--ff:${embedded}'${esc(family)}',Arial;--fw:${Number(item.weight)||(item.bold?700:400)};${item.italic?'--fi:italic;':''}`;
    // Warna tinta ikut ditampilkan: hasil simpan PDF memakai warna yang diukur
    // dari halaman, jadi kanvas yang sewarna menghindari kejutan setelah unduh.
    const styleInk=typeof item.color==='string'&&/^[0-9a-fA-F]{6}$/.test(item.color)?`color:#${item.color};`:'';
    const baseline=grow&&Number.isFinite(item.baseline)?` data-baseline="${item.baseline-source.y}"`:'';
    spans.push({y:item.y,x:item.x,html:`${mask}<span class="tx${uncertain?' is-uncertain':''}${region?' is-region':''}${grow?' is-grow':''}" role="textbox" tabindex="0" aria-label="${esc(boxLabel)}"${boxTitle?` title="${esc(boxTitle)}"`:''} data-i="${i}" data-edited="${!!item.edited}" data-size="${round1(size)}" data-lines="${lines}"${baseline}${region?' data-region="1"':''}${grow?' data-grow="1"':''}${drag?' data-drag="1"':''}${editable?' contenteditable="plaintext-only" spellcheck="false"':' aria-readonly="true"'} style="--x:${round1(item.x)}px;--y:${round1(item.y)}px;--w:${round1(w)}px;--h:${round1(h)}px;--size:${round1(size)};${styleFont}${styleInk}">${esc(item.text)}</span>`});
  });
  const cells=[];
  tables.forEach((t,ti)=>{
    const matrix=[t.block.headers,...t.block.rows];
    matrix.forEach((values,ri)=>{
      const band=t.bands[ri];if(!band)return;
      values.forEach((value,ci)=>{
        const col=t.columns[ci];if(!col)return;
        cells.push(`<div class="cell-tx${ri===0?' is-head':''}" role="textbox" tabindex="0" aria-label="Tabel ${ti+1}, baris ${ri+1}, kolom ${ci+1}" data-t="${ti}" data-r="${ri}" data-c="${ci}"${editable?' contenteditable="plaintext-only" spellcheck="false"':' aria-readonly="true"'} style="--x:${round1(col.x0)}px;--y:${round1(band.top)}px;--w:${round1(Math.max(8,col.x1-col.x0))}px;--h:${round1(Math.max(6,band.bottom-band.top))}px">${esc(value)}</div>`);
      });
    });
  });
  spans.sort((a,b)=>a.y-b.y||a.x-b.x);
  return `<div class="page-stage" data-pdf="${pdfMode}" data-compare="${ed.compare}" data-uncertain="${ed.onlyUncertain}" role="group" aria-label="Halaman ${p.page} dari ${doc.result.pages.length}" style="--clean:url('${pageUrl}/background');--pw:${round1(p.width)}px;--ph:${round1(p.height)}px;--z:${z}"><img class="page-bg" src="${pageUrl}/${background}" alt="Halaman ${p.page}" width="${Math.round(p.width)}" height="${Math.round(p.height)}">${pdfMode?'<img class="edited-preview" alt="" hidden>':''}<div class="tx-layer">${spans.map(s=>s.html).join('')}${cells.join('')}</div></div>`;
}
function uncertainCount(){
  const p=pageOf(ed.page);if(!p)return 0;
  const tables=overlayTables(p);
  return p.items.filter(item=>{
    const cx=(item.x+item.right)/2,cy=(item.y+item.bottom)/2;
    return !(tables.length&&insideAnyTable(tables,cx,cy))&&typeof item.conf==='number'&&item.conf<75;
  }).length;
}
function editorToolbar(){
  const pages=doc.result.pages,n=pages.findIndex(p=>p.page===ed.page),count=uncertainCount();
  return `<div class="editor-toolbar" role="toolbar" aria-label="Alat editor">
    <div class="ed-group" role="group" aria-label="Halaman">
      <button type="button" class="ed-btn" data-ed="prev"${n<=0?' disabled':''} aria-label="Halaman sebelumnya">${icon('chevron-left')}</button>
      <span class="ed-page" aria-live="polite">Halaman ${n+1} / ${pages.length}</span>
      <button type="button" class="ed-btn" data-ed="next"${n>=pages.length-1?' disabled':''} aria-label="Halaman berikutnya">${icon('chevron-right')}</button>
    </div>
    <div class="ed-group" role="group" aria-label="Perbesaran">
      <button type="button" class="ed-btn" data-ed="zoom-out" aria-label="Perkecil">−</button>
      <span class="ed-zoom">${Math.round(ed.z*100)}%</span>
      <button type="button" class="ed-btn" data-ed="zoom-in" aria-label="Perbesar">+</button>
      <button type="button" class="ed-btn" data-ed="zoom-reset">Reset</button>
    </div>
    <button type="button" class="ed-btn" data-ed="compare" aria-pressed="${ed.compare}">${ed.compare?'Lihat bersih':'Lihat asli'}</button>
    <button type="button" class="ed-btn" data-ed="uncertain" aria-pressed="${ed.onlyUncertain}"${!count&&!ed.onlyUncertain?' disabled':''} title="${count?'Tampilkan hanya teks dengan keyakinan rendah':'Semua teks sudah dibaca dengan yakin'}">Hanya ragu${count?` (${count})`:''}</button>
    <span class="ed-info" role="status" aria-live="polite"></span>
    <span class="scan-style" hidden></span>
    <span class="save-state" data-state="${ed.save}" role="status" aria-live="polite"></span>
  </div>`;
}
function editorHint(){
  const pdf=doc&&kindOf(doc)==='pdf';
  if(pdf&&!canvasEditable())return 'Di layar sempit, teks ditampilkan sebagai daftar baris. Klik satu baris, lalu ketik perbaikannya. <kbd>Ctrl</kbd>+<kbd>S</kbd> menyimpan. Buka di layar lebar untuk mengedit langsung di atas halaman.';
  if(!canvasEditable())return 'Pratinjau posisi. Di layar ini, sunting teks lewat <b>Mode daftar</b>; buka di layar lebar untuk mengedit langsung di kanvas.';
  if(pdf)return 'Klik satu baris lalu ketik perbaikannya, atau tarik kotaknya untuk memindahkan. Kotak memanjang ke kanan mengikuti panjang teks, jadi kalimat yang lebih panjang tidak terpotong. <kbd>Enter</kbd>/<kbd>Tab</kbd> pindah baris, <kbd>Esc</kbd> membatalkan, <kbd>Ctrl</kbd>+<kbd>S</kbd> menyimpan, tahan <kbd>Spasi</kbd> untuk melihat dokumen asli.';
  return 'Klik satu baris atau sel untuk mengubah teks. <kbd>Enter</kbd>/<kbd>Tab</kbd> pindah ke baris berikutnya, <kbd>Shift</kbd>+<kbd>Enter</kbd> menambah baris di kotak bergaris putus-putus, <kbd>Esc</kbd> membatalkan, <kbd>Ctrl</kbd>+<kbd>S</kbd> menyimpan, tahan <kbd>Spasi</kbd> untuk melihat dokumen asli.';
}
// Info singkat kotak yang sedang disunting: ukuran font dan jumlah baris hasil
// deteksi, supaya pengguna tahu format asli yang harus diikuti saat mengetik ulang.
function showBoxInfo(el){
  const info=app.querySelector('.ed-info');
  if(!info)return;
  if(!el||!ed||el.dataset.i===undefined){info.textContent='';return;}
  const p=pageOf(ed.page),item=p?p.items[+el.dataset.i]:null;
  if(!item){info.textContent='';return;}
  const size=Number.isFinite(item.size)&&item.size>0?item.size:Math.round((item.bottom-item.y)*10)/10;
  const lines=Math.max(1,Number.isFinite(item.lines)?item.lines:1);
  const conf=typeof item.conf==='number'?` · keyakinan ${Math.round(item.conf)}%`:'';
  const font=itemFontLabel(item);
  info.textContent=`${font?font+' · ':''}${p.method==='Teks PDF'?'':'±'}${round1(size/(p.scale||1))} pt · ${lines} baris${conf}`;
  const controls=app.querySelector('.scan-style');
  if(controls){
    controls.hidden=kindOf(doc)!=='pdf'||p.method==='Teks PDF';
    controls.innerHTML=controls.hidden?'':scanStyle(p,+el.dataset.i);
  }
}

function scanStyle(page,index){
  const item=page.items[index],origin=item.moved||item;
  const crop=`width:${round1(origin.right-origin.x)}px;height:${round1(origin.bottom-origin.y)}px;background-image:url('/api/docs/${doc.id}/pages/${page.page}/original');background-size:${page.width}px ${page.height}px;background-position:-${origin.x}px -${origin.y}px`;
  const key=page.page+'.'+index;
  return `<span class="scan-sample" aria-label="Potongan teks asli" title="Potongan teks asli" role="img" style="${crop}"></span>
    <label>Ukuran (pt) <input type="number" data-scan-size="${key}" min="1" max="200" step="0.1" value="${round1((item.size||item.bottom-item.y)/(page.scale||1))}"></label>
    <label><input type="checkbox" data-scan-bold="${key}"${item.bold?' checked':''}> Tebal</label>`;
}
// Ringkasan font dokumen. Hasil pindai tidak punya metadata font, jadi UI
// mengatakannya terus terang alih-alih menebak.
function fontPanel(){
  const fonts=doc.result&&doc.result.fonts;
  if(!fonts){
    return `<p class="font-note">${icon('info-circle')}<span>Dokumen ini dibaca sebelum deteksi font tersedia. Tekan <b>Baca ulang</b> untuk menampilkan font yang dipakai.</span></p>`;
  }
  if(!fonts.detected||!Array.isArray(fonts.list)||!fonts.list.length){
    return `<p class="font-note">${icon('info-circle')}<span>Font tidak terdeteksi karena dokumen ini hasil pindai. Pilih satu font di bawah agar hasil unduhan seragam.</span></p>`;
  }
  const total=fonts.list.reduce((sum,f)=>sum+(f.count||0),0)||1;
  return `<div class="font-panel"><h4>Font dokumen</h4><ul>${fonts.list.slice(0,5).map(f=>`<li><span class="font-name">${esc(f.name)}${f.bold?' <b>Bold</b>':''}${f.italic?' <i>Italic</i>':''}</span><span class="font-share">${Math.round((f.count||0)/total*100)}%</span></li>`).join('')}</ul>${fonts.list.length>5?`<p class="muted-line">+${fonts.list.length-5} varian lain</p>`:''}</div>`;
}
function fontHelp(value){
  if(value!=='original')return `Seluruh teks diunduh dengan font ${value}.`;
  const found=detectedFont();
  if(found)return `Mengikuti font tiap baris; font terbanyak ${found}.`;
  if(!(doc&&doc.result&&doc.result.fonts))return 'Data font belum ada. Tekan Baca ulang untuk mendeteksinya; sementara itu dipakai font bawaan ekspor.';
  return 'Dokumen hasil pindai: font tidak terdeteksi, dipakai font bawaan ekspor. Pilih satu font agar seragam.';
}
function summaryBlock(){
  const warnings=(doc.result&&Array.isArray(doc.result.warnings)?doc.result.warnings:[]).filter(Boolean);
  return `${summary(doc.menu,doc.result)}${fontPanel()}${warnings.length?`<div class="warn-block">${icon('exclamation-triangle')}<div>${warnings.map(esc).join(' ')}</div></div>`:''}`;
}
function setSaveState(){
  const box=app.querySelector('.save-state');
  if(!box||!ed)return;
  box.dataset.state=ed.save;
  const time=ed.at?new Date(ed.at).toLocaleTimeString('id-ID',{hour:'2-digit',minute:'2-digit'}):'';
  box.textContent=ed.save==='dirty'?'Belum tersimpan':ed.save==='saving'?'Menyimpan…':ed.save==='error'?'Gagal menyimpan':time?`Tersimpan ${time}`:'Belum ada perubahan';
}
function commitActive(){
  // Autosave bisa berjalan saat pengguna masih mengetik, jadi kotak yang
  // sedang difokus ikut disimpan walau penanda edit sudah dilepas.
  const el=document.activeElement;
  if(el&&el.classList&&(el.classList.contains('tx')||el.classList.contains('cell-tx')))commitBox(el);
}
function commitBox(el){
  if(!ed||!el)return;
  // Elemen dari render sebelumnya (mis. setelah "Baca ulang" atau muat ulang
  // data) tidak boleh menulis ke `items` yang baru: indeksnya bisa bergeser.
  if(!el.isConnected)return;
  const p=pageOf(ed.page);if(!p)return;
  const region=el.dataset.region==='1';
  const raw=String(el.textContent||'').replace(/\u00a0/g,' ');
  // Wilayah ragu mempertahankan pemisah baris supaya pengguna bisa mengetik
  // ulang beberapa baris dalam satu kotak.
  const text=(region?raw.replace(/[ \t]+/g,' ').replace(/[ \t]*\n[ \t]*/g,'\n'):raw.replace(/\s+/g,' ')).trim();
  let changed=false;
  if(el.dataset.i!==undefined){
    const item=p.items[+el.dataset.i];
    if(item&&item.text!==text){
      item.before??=item.text;
      item.text=text;
      // Penanda ini dipakai saat menyimpan PDF: pada halaman PDF digital hanya
      // baris yang benar-benar diubah yang ditutup dan ditulis ulang, sisanya
      // tetap teks vektor asli.
      item.edited=!!item.moved||!!item.styleEdited||item.before!==text;
      el.dataset.edited=String(item.edited);
      if(region)item.lines=Math.max(1,text.split('\n').length);
      changed=true;
    }
  }else if(el.dataset.t!==undefined){
    const table=(p.tables||[])[+el.dataset.t],r=+el.dataset.r,c=+el.dataset.c;
    if(table&&table.block){
      const matrix=[table.block.headers,...table.block.rows];
      if(matrix[r]&&matrix[r][c]!==text){
        matrix[r][c]=text;
        table.block={headers:matrix[0],rows:matrix.slice(1)};
        changed=true;
      }
    }
  }
  if(document.activeElement!==el)el.classList.remove('is-editing');
  // Saat autosave berjalan pengguna masih bisa mengetik; jangan sentuh DOM
  // kotak yang sedang difokus agar posisi kursor tidak melompat.
  if(document.activeElement!==el)el.textContent=text;
  fitText(el);
  if(changed){pushHistory();markDirty();}
}
const textMetrics=document.createElement('canvas').getContext('2d');
function fitText(el){
  if(!el||!el.isConnected)return;
  el.style.removeProperty('transform');
  delete el.dataset.tight;
  el.removeAttribute('title');
  // Kotak yang boleh memanjang (menu PDF Editor): ukuran huruf dan lebar asli
  // tidak diubah. Hanya diberi tanda bila teks melewati tepi halaman atau
  // menabrak teks lain di baris yang sama.
  if(el.dataset.grow==='1'){
    const stage=el.closest('.page-stage');
    if(!stage)return;
    if(el.dataset.baseline!==undefined && textMetrics){
      const css=getComputedStyle(el);
      textMetrics.font=`${css.fontStyle} ${css.fontWeight} ${css.fontSize} ${css.fontFamily}`;
      const metrics=textMetrics.measureText('Hg');
      const z=parseFloat(css.getPropertyValue('--z'))||1;
      const leading=parseFloat(css.lineHeight)-metrics.fontBoundingBoxAscent-metrics.fontBoundingBoxDescent;
      const shift=Number(el.dataset.baseline)*z-metrics.fontBoundingBoxAscent-leading/2;
      if(Number.isFinite(shift))el.style.setProperty('--baseline-shift',shift+'px');
    }
    const page=stage.getBoundingClientRect(),me_=el.getBoundingClientRect();
    if(me_.right>page.right-1){
      el.dataset.tight='1';
      el.title='Teks mencapai tepi kanan halaman. Saat disimpan, hurufnya sedikit dikecilkan agar tetap muat.';
      return;
    }
    let hit=false;
    stage.querySelectorAll('.tx[data-grow="1"]').forEach(other=>{
      if(hit||other===el)return;
      const b=other.getBoundingClientRect();
      if(b.top<me_.bottom-1&&b.bottom>me_.top+1&&b.left>=me_.right-2&&b.left<me_.right+40)hit=true;
    });
    if(hit){
      el.dataset.tight='1';
      el.title='Teks mulai menabrak teks di sebelahnya. Perpendek bila perlu.';
    }
    return;
  }
  if(!el.classList.contains('tx')){
    // Sel tabel: satu baris, sedikit ditekan agar pas dengan kolom aslinya.
    const box=el.getBoundingClientRect();
    const natural=el.scrollWidth;
    if(!natural||!box.width)return;
    const ratio=box.width/natural;
    if(ratio>=1)return;
    el.style.transform='scaleX('+Math.max(0.6,ratio).toFixed(3)+')';
    el.style.transformOrigin='left center';
    return;
  }
  // Teks kanvas: kecilkan ukuran font dulu (bentuk huruf tetap wajar), baru
  // sedikit ditekan horizontal bila masih tidak muat. Lebar diukur dari isi
  // teks (Range), bukan scrollWidth, karena lapisan klik `::before` membuat
  // scrollWidth selalu kelebihan beberapa piksel.
  const region=el.dataset.region==='1';
  const base=parseFloat(el.dataset.size)||parseFloat(getComputedStyle(el).fontSize)||11;
  const box=()=>{const r=document.createRange();r.selectNodeContents(el);return r.getBoundingClientRect();};
  let size=base;
  el.style.setProperty('--size',size.toFixed(2));
  const fits=()=>{const b=box();return b.width<=el.clientWidth+1&&(!region||b.height<=el.clientHeight+2);};
  for(let i=0;i<20&&!fits()&&size>3;i++){
    size*=.94;
    el.style.setProperty('--size',size.toFixed(2));
  }
  if(!fits()){
    const ratio=el.clientWidth/Math.max(1,box().width);
    el.style.transform='scaleX('+Math.max(0.6,ratio).toFixed(3)+')';
    el.style.transformOrigin='left center';
    el.dataset.tight='1';
    el.title='Teks lebih panjang dari kotak aslinya. Perpendek bila perlu.';
  }else if(size<base-0.4){
    el.title=region?'Teks dikecilkan agar tetap di dalam wilayah aslinya.':'Teks dikecilkan agar pas dengan kotak aslinya.';
  }
}
function updateEditedPreview(){
  const stage=app.querySelector('#editor .page-stage[data-pdf="true"]');
  if(!stage||!ed)return;
  const page=pageOf(ed.page),img=stage.querySelector('.edited-preview');
  if(!page.items.some(i=>i.edited)||ed.saved.get(page.page)!==pageSignature(page)){
    stage.dataset.rendered='false'; img.removeAttribute('src');return;
  }
  const url='/api/docs/'+doc.id+'/pages/'+page.page+'/edited?rev='+doc.rev;
  if(img.getAttribute('src')===url&&img.complete&&img.naturalWidth){stage.dataset.rendered='true';return;}
  stage.dataset.rendered='false';
  img.onload=()=>{if(img.isConnected&&img.getAttribute('src')===url&&ed?.save==='saved')stage.dataset.rendered='true';};
  img.onerror=()=>{if(img.isConnected&&img.getAttribute('src')===url)flash('Pratinjau PDF gagal dimuat. Kanvas menampilkan draf.');};
  img.src=url;
}
function markDirty(){
  if(!ed)return;
  dirty=true;
  const stage=app.querySelector('#editor .page-stage');
  if(stage)stage.dataset.rendered='false';
  ed.save='dirty';
  setSaveState();
  clearTimeout(ed.timer);
  ed.timer=setTimeout(()=>{saveEditor().catch(()=>{});},1200);
}
function applyZoom(){
  if(!ed)return;
  const stage=app.querySelector('.page-stage');
  if(stage)stage.style.setProperty('--z',ed.z);
  const label=app.querySelector('.ed-zoom');
  if(label)label.textContent=Math.round(ed.z*100)+'%';
  requestAnimationFrame(()=>app.querySelectorAll('#editor .tx,#editor .cell-tx').forEach(fitText));
}
function zoomBy(factor){
  if(!ed)return;
  ed.z=Math.max(.4,Math.min(3,ed.z*factor));
  ed.fitDone=true;
  applyZoom();
}
function setCompare(on){
  if(!ed)return;
  ed.compare=on;
  const stage=app.querySelector('.page-stage');
  if(stage)stage.dataset.compare=String(on);
  const img=app.querySelector('.page-bg'),p=pageOf(ed.page);
  if(img&&p&&stage.dataset.pdf!=='true')img.src='/api/docs/'+doc.id+'/pages/'+p.page+'/'+(on?'original':'background');
  const btn=app.querySelector('[data-ed="compare"]');
  if(btn){btn.textContent=on?'Lihat bersih':'Lihat asli';btn.setAttribute('aria-pressed',String(on));}
}
function renderCanvas(){
  const host=app.querySelector('#editor');
  if(!host||!ed)return;
  host.innerHTML=canvasHtml();
  const toolbar=app.querySelector('.editor-toolbar');
  if(toolbar)toolbar.outerHTML=editorToolbar();
  afterCanvas();
  setSaveState();
  syncThumbs();
}
// Penanda halaman aktif pada pemilih thumbnail ikut tombol halaman/toolbar.
function syncThumbs(){
  if(!ed)return;
  app.querySelectorAll('.page-thumb').forEach(b=>b.setAttribute('aria-current',String(Number(b.dataset.thumb)===ed.page)));
}
function goPage(n){
  commitActive();
  const target=pageOf(n);
  if(!target)return;
  ed.page=n;
  ed.fitDone=false;
  ed.compare=false;
  resetHistory(target);
  renderCanvas();
}
function afterCanvas(){
  const box=app.querySelector('#editor'),stage=box?box.querySelector('.page-stage'):null,p=pageOf(ed.page);
  if(!box||!stage||!p)return;
  for(const item of p.items){
    if(!/^[a-f0-9]{64}$/.test(item.fontId))continue;
    const family='pdf-'+item.fontId;
    if([...document.fonts].some(f=>f.family===family))continue;
    const face=new FontFace(family,'url(/api/docs/'+doc.id+'/fonts/'+item.fontId+')',
      {weight:String(item.weight||(item.bold?700:400)),style:item.italic?'italic':'normal'});
    document.fonts.add(face);
    face.load().then(()=>{if(stage.isConnected)stage.querySelectorAll('.tx').forEach(fitText);}).catch(()=>{});
  }
  updateEditedPreview();
  if(!ed.fitDone){
    const width=(box.clientWidth||760)-30;
    ed.z=Math.max(.4,Math.min(2.4,width/p.width));
    ed.fitDone=true;
  }
  stage.style.setProperty('--z',ed.z);
  const zoomLabel=app.querySelector('.ed-zoom');
  if(zoomLabel)zoomLabel.textContent=Math.round(ed.z*100)+'%';
  const img=stage.querySelector('.page-bg');
  if(img){
    const fail=()=>{
      if(!stage.isConnected||stage.querySelector('.page-fail'))return;
      img.hidden=true;
      stage.insertAdjacentHTML('beforeend','<div class="page-fail"><p>Gambar halaman gagal dimuat. Periksa koneksi lalu coba lagi.</p><button type="button" class="btn btn-light" data-ed="retry-page">Muat ulang gambar</button></div>');
    };
    if(img.complete&&img.naturalWidth===0)fail();
    else img.addEventListener('error',fail,{once:true});
  }
  app.querySelectorAll('#editor .tx,#editor .cell-tx').forEach(fitText);
}
function selectBox(el){
  if(!el)return;
  const range=document.createRange();
  range.selectNodeContents(el);
  const sel=window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  el.scrollIntoView({block:'nearest'});
}
function focusBox(el){
  if(!el)return;
  el.focus({preventScroll:true});
  selectBox(el);
}
function moveFocus(dir){
  const boxes=[...app.querySelectorAll('#editor .tx,#editor .cell-tx')];
  const i=boxes.indexOf(document.activeElement);
  focusBox(boxes[Math.max(0,Math.min(boxes.length-1,i+dir))]);
}
function revertBox(el){
  if(!el)return;
  el.textContent=el.dataset.before||'';
  commitBox(el);
  el.blur();
}
function focusKey(){
  const el=document.activeElement;
  if(!el||!el.classList)return null;
  if(el.dataset.i!==undefined&&el.classList.contains('tx'))return 'i:'+el.dataset.i;
  if(el.dataset.t!==undefined&&el.classList.contains('cell-tx'))return 't:'+el.dataset.t+','+el.dataset.r+','+el.dataset.c;
  return null;
}
function restoreFocus(key){
  if(!key)return;
  let el=null;
  if(key.startsWith('i:'))el=app.querySelector('#editor .tx[data-i="'+key.slice(2)+'"]');
  else{const [t,r,c]=key.slice(2).split(',');el=app.querySelector('#editor .cell-tx[data-t="'+t+'"][data-r="'+r+'"][data-c="'+c+'"]');}
  if(el)el.focus({preventScroll:true});
}
function undo(){
  if(!ed||ed.hi<=0)return;
  const key=focusKey();
  ed.hi--;
  applySnap(ed.hist[ed.hi]);
  renderCanvas();
  restoreFocus(key);
  markDirty();
}
function redo(){
  if(!ed||ed.hi>=ed.hist.length-1)return;
  const key=focusKey();
  ed.hi++;
  applySnap(ed.hist[ed.hi]);
  renderCanvas();
  restoreFocus(key);
  markDirty();
}
function showConflict(){
  const sheet=app.querySelector('#conflict-sheet');
  if(sheet&&!sheet.open)sheet.showModal();
}
async function saveEditor(options={}){
  const session=ed;
  if(!session||!doc)return true;
  while(session.pending){
    if(!await session.pending||ed!==session)return false;
  }
  session.pending=writeEditor(options);
  try{return await session.pending;}finally{delete session.pending;}
}
async function writeEditor({approve=false,rerender=false}={}){
  if(!doc||!ed)return true;
  commitActive();
  const pages=changedPages();
  if(!pages.length&&!approve){ed.save='saved';dirty=false;setSaveState();updateEditedPreview();return true;}
  if(!pages.length)pages.push(pagePayload(pageOf(ed.page)));
  const signatures=new Map(doc.result.pages.map(p=>[p.page,pageSignature(p)]));
  ed.save='saving';
  setSaveState();
  try{
    const session=ed;
    const res=await api('docs/'+doc.id,'PUT',{rev:doc.rev,pages,approve});
    if(ed!==session||doc?.id!==session.doc)return true;
    doc.rev+=1;
    if(res.status)doc.status=res.status;
    if(res.assessment&&doc.result)doc.result.assessment=res.assessment;
    if(doc.result)doc.result.auto=false;
    ed.saved=signatures;
    ed.save='saved';
    ed.at=Date.now();
    dirty=false;
    commitActive();
    if(changedPages().length)markDirty();else updateEditedPreview();
    setSaveState();
    const facts=app.querySelector('#summary-slot');
    if(facts&&doc.result)facts.innerHTML=summaryBlock();
    if(rerender)render();
    return true;
  }catch(err){
    ed.save='error';
    setSaveState();
    if(/diubah/i.test(err.message))showConflict();
    else flash(err.message);
    if(rerender)throw err;
    return false;
  }
}

function editorCommand(cmd){
  if(!ed||!doc)return;
  const pages=doc.result.pages,n=pages.findIndex(p=>p.page===ed.page);
  if(cmd==='sheet-prev'||cmd==='sheet-next'){
    const target=pages[cmd==='sheet-prev'?n-1:n+1];
    if(!target)return;
    ed.page=target.page;ed.fitDone=false;
    paintCanvasSheet();
    return;
  }
  if(cmd==='prev'||cmd==='next'){
    const target=pages[cmd==='prev'?n-1:n+1];
    if(target)goPage(target.page);
    return;
  }
  if(cmd==='zoom-in')return zoomBy(1.2);
  if(cmd==='zoom-out')return zoomBy(1/1.2);
  if(cmd==='zoom-reset'){ed.z=1;ed.fitDone=true;applyZoom();return;}
  if(cmd==='compare')return setCompare(!ed.compare);
  if(cmd==='undo')return undo();
  if(cmd==='redo')return redo();
  if(cmd==='uncertain'){
    ed.onlyUncertain=!ed.onlyUncertain;
    const stage=app.querySelector('.page-stage');
    if(stage)stage.dataset.uncertain=String(ed.onlyUncertain);
    // Toolbar digambar ulang supaya status tombol, jumlah, dan nonaktifnya
    // tetap konsisten setelah filter diubah.
    const bar=app.querySelector('.editor-toolbar');
    if(bar)bar.outerHTML=editorToolbar();
    setSaveState();
    return;
  }
  if(cmd==='retry-page'){
    const stage=app.querySelector('.page-stage');if(!stage)return;
    const fail=stage.querySelector('.page-fail');if(fail)fail.remove();
    const img=stage.querySelector('.page-bg'),p=pageOf(ed.page);
    if(img&&p){img.hidden=false;img.src='/api/docs/'+doc.id+'/pages/'+p.page+'/'+(ed.compare||stage.dataset.pdf==='true'?'original':'background')+'?t='+Date.now();}
  }
}
function openCanvasSheet(){
  const dlg=app.querySelector('#canvas-sheet');
  if(!dlg||!ed)return;
  if(!dlg.open)dlg.showModal();
  paintCanvasSheet();
}
function paintCanvasSheet(){
  const dlg=app.querySelector('#canvas-sheet'),body=dlg?dlg.querySelector('.sheet-body'):null;
  if(!body||!ed||!doc)return;
  const pages=doc.result.pages,n=pages.findIndex(p=>p.page===ed.page),p=pageOf(ed.page);
  // Pratinjau selalu dipaskan ke lebar dialog supaya seluruh halaman terlihat
  // tanpa mengubah tingkat perbesaran yang dipakai kanvas utama.
  const fit=p&&body.clientWidth?Math.max(.3,Math.min(1.6,body.clientWidth/p.width)):ed.z;
  body.innerHTML=`<div class="sheet-nav"><button type="button" class="ed-btn" data-ed="sheet-prev"${n<=0?' disabled':''} aria-label="Halaman sebelumnya">${icon('chevron-left')}</button><span class="ed-page">Halaman ${n+1} / ${pages.length}</span><button type="button" class="ed-btn" data-ed="sheet-next"${n>=pages.length-1?' disabled':''} aria-label="Halaman berikutnya">${icon('chevron-right')}</button></div><div class="editor-host sheet-stage">${canvasHtml(fit)}</div>`;
  body.querySelectorAll('.tx,.cell-tx').forEach(fitText);
}
function copyChanges(){
  if(!doc||!doc.result)return;
  const text=doc.result.pages.map(p=>`Halaman ${p.page}\n`+(Array.isArray(p.items)
    ? p.items.map(i=>i.text).join('\n')
    : (p.blocks||[]).map(b=>b.type==='text'?b.lines.join('\n'):[b.headers,...b.rows].map(r=>r.join('\t')).join('\n')).join('\n'))).join('\n\n');
  const done=()=>{flash('Perubahan disalin. Tempelkan di catatan atau email.');app.querySelector('#conflict-sheet')?.close();};
  if(navigator.clipboard&&window.isSecureContext){
    navigator.clipboard.writeText(text).then(done,()=>fallbackCopy(text,done));
    return;
  }
  fallbackCopy(text,done);
}
function fallbackCopy(text,done){
  const ta=document.createElement('textarea');
  ta.value=text;ta.setAttribute('readonly','');ta.style.position='fixed';ta.style.top='-1000px';
  document.body.appendChild(ta);ta.select();
  try{document.execCommand('copy');done();}catch{flash('Tidak bisa menyalin otomatis.');}
  ta.remove();
}

/* ---------- auth ---------- */
function auth(){
  document.body.classList.remove('reviewing');
  app.innerHTML=`<main class="auth"><section class="authstory">${brand}<h1>Salin isi dokumen ke Word atau Excel</h1><p>Unggah foto atau PDF, cocokkan hasil baca dengan dokumen asli, lalu unduh dalam format yang siap diedit.</p><ul class="authpoints"><li>${icon('check2-circle')}<span>OCR Indonesia dan Inggris berjalan di server ini.</span></li><li>${icon('check2-circle')}<span>Periksa dan koreksi teks atau tabel sebelum diunduh.</span></li><li>${icon('check2-circle')}<span>Ekspor ke Word, Excel, CSV, TXT, dan PDF.</span></li></ul><span class="authbadge">${icon('stars')}10 halaman gratis untuk akun baru</span></section><section class="authform"><form id="auth"><h2>${register?'Buat akun':'Masuk ke Lembar'}</h2><p class="muted-line">${register?'Daftar untuk memindai 10 halaman pertama tanpa biaya.':'Masukkan email dan kata sandi akun Anda.'}</p><label class="field"><span>Email</span><input class="form-control" name="email" type="email" required autocomplete="email" placeholder="nama@perusahaan.co.id"></label><label class="field"><span>Kata sandi</span><input class="form-control" name="password" type="password" minlength="8" maxlength="200" required autocomplete="${register?'new-password':'current-password'}">${register?'<small>Minimal 8 karakter.</small>':''}</label><button class="btn btn-primary" type="submit">${register?'Daftar':'Masuk'}</button><div class="authswitch"><span>${register?'Sudah punya akun?':'Belum punya akun?'}</span><button class="linkbtn" type="button" data-action="auth">${register?'Masuk':'Daftar gratis'}</button></div></form></section></main>`;
}

/* ---------- daftar ---------- */
const matches=f=>d=>f==='all'||(f==='active'?['queued','processing'].includes(d.status):d.status===f);
// Dokumen lama (belum punya assessment) tetap dianggap perlu perhatian bila statusnya
// masih review; dokumen yang sedang diproses tidak dimasukkan.
const needsAttention=d=>d.status==='failed'||Boolean(d.needsReview)||(d.needsReview==null&&d.status==='review');
const readyDocs=()=>docs.filter(d=>['review','approved'].includes(d.status));
// Yang bisa diunduh massal hanya dokumen siap yang sedang tampil di daftar.
const bulkDocs=()=>visibleDocs().filter(d=>['review','approved'].includes(d.status));
function scopedDocs(type=typeFilter){
  return docs.filter(d=>kindOf(d)===viewKind()).filter(d=>type==='all'||d.menu===type);
}
function visibleDocs(){return scopedDocs().filter(matches(statusFilter));}
function filters(){
  const base=scopedDocs();
  return `<div class="filters" role="group" aria-label="Saring status">${FILTERS.map(([k,t])=>`<button type="button" data-status="${k}" aria-pressed="${statusFilter===k}">${t}<span>${base.filter(matches(k)).length}</span></button>`).join('')}</div>`;
}
function bulk(){
  const ready=bulkDocs();
  if(!ready.length)return '';
  const n=ready.filter(d=>pickedDocs.has(d.id)).length;
  return `<div class="bulk"><span><b>${n}</b> dari ${ready.length} siap diunduh</span><button type="button" class="btn btn-light" data-action="pick-ready">${n===ready.length?'Batalkan pilihan':'Pilih semua yang siap'}</button><button type="button" class="btn btn-primary" data-zip${n?'':' disabled'}>${icon('download')}Unduh ZIP</button></div>`;
}
function typeOptions(value){
  return `<option value="all"${value==='all'?' selected':''}>Semua jenis</option>`+TYPE_KEYS.map(k=>`<option value="${k}"${value===k?' selected':''}>${esc(TYPES[k].label)}</option>`).join('');
}
function list(items){
  const pdfMode=viewKind()==='pdf';
  if(!items.length){
    if(statusFilter!=='all'){
      const label=FILTERS.find(([k])=>k===statusFilter)?.[1]||'ini';
      return `<div class="empty">${icon('search')}<b>Tidak ada dokumen berstatus “${esc(label)}”</b><span>Coba pilih status lain, atau tampilkan semua dokumen.</span><button type="button" class="btn btn-light" data-status="all">Tampilkan semua</button></div>`;
    }
    if(!pdfMode&&typeFilter!=='all'){
      return `<div class="empty">${icon('funnel')}<b>Tidak ada dokumen jenis ${esc(TYPES[typeFilter].label)}</b><span>Pilih “Semua jenis” untuk melihat dokumen lain.</span><button type="button" class="btn btn-light" data-type="all">Semua jenis</button></div>`;
    }
    if(pdfMode)return `<div class="empty">${icon('file-earmark-pdf')}<b>Belum ada PDF yang diedit</b><span>Unggah PDF atau foto lewat formulir di atas. Setelah terbaca, klik baris teks untuk memperbaikinya.</span></div>`;
    return `<div class="empty">${icon('inbox')}<b>Belum ada dokumen</b><span>Unggah PDF atau foto lewat formulir di atas untuk memulai.</span></div>`;
  }
  const rows=items.map(d=>{
    const pdf=kindOf(d)==='pdf';
    const fmt=pdf?'pdf':formatFor(d.menu),layout=pdf?'positioned':'editable',ready=['review','approved'].includes(d.status),pickedDoc=pickedDocs.has(d.id);
    const typeCell=pdf?`<span class="type-tag">${icon('file-earmark-pdf')}PDF Editor</span>`:typeTag(d.menu);
    const download=ready?`<button type="button" class="btn btn-primary" data-download="${d.id}" data-format="${fmt}" data-layout="${layout}" aria-label="Unduh ${esc(d.name)} sebagai ${pdf?'PDF hasil edit':fmt.toUpperCase()}">${icon('download')}<span>${fmt.toUpperCase()}</span></button>`:'';
    return `<tr${pickedDoc?' class="is-picked"':''}>
      <td class="cell-pick"><input type="checkbox" data-pick="${d.id}" aria-label="Pilih ${esc(d.name)}"${pickedDoc?' checked':''}${ready?'':' disabled'}></td>
      <td class="cell-name"><div class="doc-main"><span class="docname">${icon(/\.pdf$/i.test(d.name)?'file-earmark-pdf':'file-earmark-image')}<button class="linkbtn" data-open="${d.id}">${esc(d.name)}</button></span>${d.summary?`<span class="doc-summary">${esc(d.summary)}</span>`:''}</div></td>
      <td class="cell-type">${typeCell}</td>
      <td class="cell-status">${pill(d.status)}</td>
      <td class="cell-pages num">${d.pages} hlm</td>
      <td class="cell-date num">${shortDate(d.created)}</td>
      <td class="cell-actions">${download}<button type="button" class="linkbtn" data-open="${d.id}">${pdf?'Edit':'Periksa'}</button></td>
    </tr>`;
  }).join('');
  return `<div class="table-responsive"><table class="table"><thead><tr><th><span class="sr-only">Pilih</span></th><th>Dokumen</th><th>Jenis</th><th>Status</th><th>Halaman</th><th>Tanggal</th><th><span class="sr-only">Aksi</span></th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

/* ---------- unggah ---------- */
function shelf(){
  if(viewKind()==='pdf'){
    return `<h2>${icon('pencil-square')}Cara kerja PDF Editor</h2><p class="muted">Halaman asli tetap utuh. Lembar hanya mengganti tulisan yang Anda koreksi.</p><ul class="checklist" style="grid-template-columns:1fr"><li>${icon('check2')}<span>Unggah PDF atau foto, lalu tekan <b>Scan</b>.</span></li><li>${icon('check2')}<span>Klik satu baris teks untuk mengetik, atau tarik kotaknya untuk memindahkan.</span></li><li>${icon('check2')}<span>Kotak memanjang ke kanan, jadi kalimat yang lebih panjang tidak terpotong.</span></li><li>${icon('check2')}<span>Unduh PDF: posisi, ukuran halaman, tabel, dan grafik tidak berubah.</span></li></ul><p class="shelf-note">${icon('info-circle')}<span>Teks yang tidak terbaca tetap ditulis seadanya. Periksa angka dan ejaan sebelum dipakai.</span></p>`;
  }
  if(uploadType!=='auto'){
    const list=(me.menus[uploadType]||[]).map(x=>`<li>${icon('check2')}<span>${esc(x)}</span></li>`).join('');
    return `<h2>${icon('list-check')}Yang perlu dicocokkan</h2><p class="muted">${esc(TYPES[uploadType].note)}</p><ul class="checklist">${list}</ul><p class="shelf-note">${icon('info-circle')}<span>Hasil OCR bisa salah pada angka dan ejaan. Buka dokumen setelah dipindai untuk membandingkan dengan aslinya.</span></p>`;
  }
  const rows=TYPE_KEYS.map(k=>`<li>${icon(TYPES[k].icon)}<span><b>${esc(TYPES[k].label)}</b><small>${esc((me.menus[k]||[]).slice(0,4).join(', '))}</small></span></li>`).join('');
  return `<h2>${icon('list-check')}Jenis dikenali otomatis</h2><p class="muted">Setelah teks terbaca, Lembar menandai dokumen sebagai salah satu jenis berikut. Anda bisa mengubahnya nanti.</p><ul class="type-list">${rows}</ul><p class="shelf-note">${icon('info-circle')}<span>Tidak yakin? Biarkan “Deteksi otomatis” dan periksa hasilnya di halaman dokumen.</span></p>`;
}
/* ---------- pratinjau sebelum Scan ---------- */
// Berkas yang baru dipilih dirender halamannya oleh server (tanpa menyimpan
// dokumen dan tanpa kuota), jadi pengguna bisa memeriksa isi berkas sebelum
// menekan Scan. Entri dicocokkan lewat kunci berkas supaya hasil yang datang
// terlambat tidak menimpa berkas lain yang sudah dihapus.
const fileKey=f=>`${f.name}:${f.size}:${f.lastModified}`;
function previewShot(pg,name){
  return `<figure class="pshot"><img src="data:image/jpeg;base64,${pg.thumb}" alt="Halaman ${pg.page} dari ${esc(name)}"><figcaption>${pg.page}</figcaption></figure>`;
}
function previewCard(p,i){
  const head=`<div class="preview-head">${icon('file-earmark')}<span class="preview-name">${esc(p.name)}</span>${p.size?`<small class="preview-size">${bytes(p.size)}</small>`:''}${p.status==='ready'?`<span class="tag">${p.total} halaman</span>`:''}<button type="button" class="preview-remove" data-remove="${i}" aria-label="Buang ${esc(p.name)}">${icon('x-lg')}</button></div>`;
  if(p.status==='limit')return `<div class="preview-card is-limit">${head}<p class="preview-note">${icon('exclamation-triangle')}<span>${p.total} halaman. Maksimal ${p.limit} halaman per dokumen, jadi berkas ini belum bisa dipindai.</span></p></div>`;
  if(p.status==='error')return `<div class="preview-card is-error">${head}<p class="preview-note">${icon('exclamation-triangle')}<span>${esc(p.error)}</span></p></div>`;
  if(p.status==='loading')return `<div class="preview-card">${head}<div class="preview-strip" aria-busy="true" aria-label="Menyiapkan pratinjau ${esc(p.name)}">${'<span class="pshot is-skeleton" aria-hidden="true"></span>'.repeat(3)}</div><p class="preview-note" role="status">${icon('hourglass-split')}<span>Menyiapkan pratinjau halaman…</span></p></div>`;
  return `<div class="preview-card">${head}<div class="preview-strip" role="list" aria-label="Pratinjau ${esc(p.name)}">${p.pages.map(pg=>`<span role="listitem">${previewShot(pg,p.name)}</span>`).join('')}</div><p class="preview-note">${icon('info-circle')}<span>Pratinjau dari berkas yang dipilih. Tekan <b>Scan</b> untuk membaca teksnya.</span></p></div>`;
}
function previewsHtml(){
  return previews.length?`<div class="file-previews" data-previews>${previews.map(previewCard).join('')}</div>`:'<div class="file-previews" data-previews hidden></div>';
}
function paintPreviews(){
  const host=app.querySelector('[data-previews]');
  if(!host)return;
  host.hidden=!previews.length;
  host.innerHTML=previews.map(previewCard).join('');
}
function pickFiles(files){
  picked=[...files];
  previews=[];
  syncPicked();
  paintPreviews();
  loadPreviews();
}
async function loadPreviews(){
  const files=picked.slice();
  previews=files.map(f=>({key:fileKey(f),name:f.name,size:f.size,status:'loading',pages:[],total:0,limit:0,error:''}));
  paintPreviews();
  for(const f of files){
    const key=fileKey(f),fd=new FormData();
    fd.append('file',f);
    try{
      const res=await api('preview','POST',fd);
      const entry=previews.find(p=>p.key===key);
      if(!entry)continue;
      entry.total=res.total||0;entry.limit=res.limit||0;entry.pages=res.pages||[];
      entry.status=res.over?'limit':'ready';
    }catch(err){
      const entry=previews.find(p=>p.key===key);
      if(!entry)continue;
      entry.status='error';entry.error=err.message;
    }
    paintPreviews();
  }
}
function syncPicked(){
  const drop=app.querySelector('[data-drop]');
  const title=app.querySelector('.drop-title');
  const sub=app.querySelector('.drop-sub');
  if(drop)drop.classList.toggle('has-file',picked.length>0);
  if(title)title.textContent=picked.length?`${picked.length} berkas siap dipindai`:'Tarik berkas ke sini atau klik untuk memilih';
  if(sub)sub.textContent=picked.length?'Klik untuk menambah atau mengganti berkas':'PDF, JPG, atau PNG · maksimal 15 MB · 20 halaman';
  const button=app.querySelector('#scan .btn-primary');
  if(button)button.innerHTML=`${icon('search')}${picked.length>1?`Scan ${picked.length} berkas`:'Scan'}`;
}

/* ---------- ruang kerja ---------- */
function workspace(){
  const items=visibleDocs(),used=me.used,limit=me.limit,left=Math.max(0,limit-used),pct=Math.min(100,Math.round(used/limit*100)),full=left<=0;
  const pdfMode=viewKind()==='pdf';
  const todo=scopedDocs().filter(needsAttention).length;
  const attention=todo&&!pdfMode?`<div class="attention"><span>${icon('exclamation-triangle')}<b>${todo}</b> dokumen perlu diperiksa</span><button type="button" class="btn btn-light" data-status="review">Lihat yang perlu diperiksa</button></div>`:'';
  return `<section class="headline"><h1>${VIEWS[view].label}</h1><p>${VIEWS[view].desc}</p></section>
  ${attention}
  <div class="grid">
    <form id="scan" class="card pad">
      <div class="rowline"><h2>${pdfMode?'Unggah PDF atau foto':'Pindai dokumen'}</h2><span class="muted-line">${me.vision?'AI Vision aktif':'OCR lokal'}</span></div>
      <label class="drop${picked.length?' has-file':''}" data-drop><input class="file-input" type="file" multiple accept=".pdf,.jpg,.jpeg,.png"><span class="drop-body"><span class="drop-icon">${icon('cloud-arrow-up')}</span><span class="drop-title">${picked.length?`${picked.length} berkas siap dibaca`:'Tarik berkas ke sini atau klik untuk memilih'}</span><span class="drop-sub">${picked.length?'Klik untuk menambah atau mengganti berkas':'PDF, JPG, atau PNG · maksimal 15 MB · 20 halaman'}</span></span></label>
      ${previewsHtml()}
      <details class="opts">
        <summary>${icon('funnel')}<span class="opts-name">Opsi</span><span>${pdfMode?'Mesin baca OCR · simpan PDF':`Jenis: ${esc(uploadType==='auto'?'Deteksi otomatis':TYPES[uploadType].label)} · ${me.vision?'AI opsional':'OCR lokal'}`}</span></summary>
        ${pdfMode?'':`<label class="field"><span>Jenis dokumen</span><select class="form-control" id="upload-type">${`<option value="auto"${uploadType==='auto'?' selected':''}>Deteksi otomatis</option>`}${TYPE_KEYS.map(k=>`<option value="${k}"${uploadType===k?' selected':''}>${esc(TYPES[k].label)}</option>`).join('')}</select><small>Pilih “Deteksi otomatis” bila tidak yakin; jenis ditentukan setelah teks terbaca.</small></label>`}
        <label class="check"><input type="checkbox" name="vision" ${me.vision?'':'disabled'}><span>${me.vision?'<b>Baca dengan AI Vision.</b> Halaman dikirim ke penyedia AI, lebih baik untuk tabel dan foto miring.':'<b>AI Vision belum aktif.</b> Pemindaian berjalan lokal di server ini.'}</span></label>
      </details>
      <div class="quota-line"><span><b>${used}</b>/<b>${limit}</b> halaman terpakai${me.plan==='Pro'?' bulan ini':''}</span><span>${full?'Kuota habis':`<b>${left}</b> tersisa`}</span></div>
      <div class="meter ${full?'is-full':''}" role="progressbar" aria-valuemin="0" aria-valuemax="${limit}" aria-valuenow="${used}" aria-label="Pemakaian halaman"><span style="width:${pct}%"></span></div>
      ${full?`<p class="quota-warn">${icon('exclamation-triangle')}<span>Kuota habis. Menghapus dokumen tidak mengembalikan kuota. ${me.billing?`<button type="button" class="linkbtn" data-view="billing">Buka langganan</button>`:'Hubungi admin untuk menambah kuota.'}</span></p>`:''}
      <div class="actions"><button class="btn btn-primary" type="submit">${icon('search')}${picked.length>1?`Scan ${picked.length} berkas`:'Scan'}</button></div>
    </form>
    <section class="card pad shelf" id="shelf">${shelf()}</section>
  </div>
  <section class="card pad">
    <div class="rowline"><div><h2>${pdfMode?'Dokumen PDF':'Dokumen'}</h2><p class="muted-line">${items.length} dari ${scopedDocs().length} dokumen</p></div>
      ${pdfMode?'':`<label class="inline-field"><span class="sr-only">Saring jenis dokumen</span><select class="form-control compact" id="type-filter">${typeOptions(typeFilter)}</select></label>`}</div>
    ${bulk()}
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
  const font=fontPref();
  const options=`${ready?'<option value="editable">Tabel &amp; teks hasil koreksi</option>':''}<option value="positioned">Pertahankan posisi</option>${original?'<option value="original">Halaman sebagai gambar</option>':''}`;
  return `<div class="export-card"><div class="rowline"><h4>${icon(ico)}${name}</h4>${ready&&recommended?'<span class="tag">Disarankan</span>':''}</div><label class="field" style="margin:0"><span>Tata letak ${format.toUpperCase()}</span><select class="form-control" id="${format}-layout" data-layout-for="${format}">${options}</select></label><small id="${format}-help" aria-live="polite">${layoutHelp[fallback]}</small><label class="field" style="margin:0"><span>Font ${format.toUpperCase()}</span><select class="form-control" id="${format}-font" data-font-for="${format}">${fontOptionsHtml(font)}</select></label><small id="${format}-font-help" aria-live="polite">${fontHelp(font)}</small><button class="btn ${ready?'btn-primary':'btn-light'}" data-export="${format}" aria-describedby="${format}-help ${format}-font-help">${icon('download')}Unduh ${name}</button></div>`;
}
function officeExport(ready){
  const menu=doc.menu,recommended=formatFor(menu),others=['csv','txt',...(me.pdf?['pdf']:[])];
  return `<section class="export"><div class="export-head"><h3>Unduh hasil</h3><p>Pilih “Tabel &amp; teks hasil koreksi” agar garis tabel menjadi tabel Word/Excel yang bisa diedit.</p></div><div class="export-grid">${officeCard('docx','Word','file-earmark-word',ready,recommended==='docx')}${officeCard('xlsx','Excel','file-earmark-excel',ready,recommended==='xlsx')}</div><div class="export-more"><b>Format lain</b>${others.map(f=>`<button class="btn btn-light" data-export="${f}">${f==='pdf'?'PDF berteks':f.toUpperCase()}${recommended===f?' <span class="tag">Disarankan</span>':''}</button>`).join('')}</div>${ready?'':`<p class="muted-line" style="margin-top:10px">Dokumen gagal dibaca: ekspor memakai gambar halaman asli, bukan teks hasil OCR.</p>`}</section>`;
}
const dangerZone=()=>`<div class="danger-zone"><button type="button" class="linkbtn" data-action="delete">${icon('trash')}Hapus dokumen ini</button></div>`;

// Editor kanvas: halaman asli (glyph sudah dihapus) + teks yang bisa diklik.
// Panel kanan memuat ringkasan dan unduhan supaya pengguna tidak perlu
// berpindah layar untuk menyelesaikan satu dokumen.
// Kartu unduhan untuk menu PDF Editor: satu tombol, satu hasil.
function pdfExportCard(){
  return `<div class="export-card"><div class="rowline"><h3>${icon('file-earmark-pdf')}Hasil simpan PDF</h3><span class="tag">Posisi asli</span></div>
    <p class="muted-line" style="margin:0">Halaman, tabel, grafik, dan ukuran kertas tetap seperti dokumen asli. Hanya tulisan yang Anda koreksi atau geser yang ditulis ulang.</p>
    <ul class="checklist" style="grid-template-columns:1fr;margin:8px 0 0"><li>${icon('check2')}<span>Teks bisa dipilih dan dicari di PDF.</span></li><li>${icon('check2')}<span>Kotak teks boleh lebih panjang dari aslinya (memanjang ke kanan).</span></li><li>${icon('check2')}<span>Kotak yang digeser dibersihkan dari posisi lamanya.</span></li></ul></div>`;
}
// Pratinjau halaman setelah unggahan: satu thumbnail per halaman, seluruh
// halaman terlihat, berdampingan dan turun ke baris berikutnya bila tidak muat.
// Klik thumbnail untuk pindah halaman yang sedang diedit.
function pageThumbs(active){
  const pages=doc&&doc.result&&Array.isArray(doc.result.pages)?doc.result.pages:[];
  if(pages.length<1)return '';
  return `<div class="page-thumbs" role="group" aria-label="Pilih halaman">${pages.map(p=>`<button type="button" class="page-thumb" data-thumb="${p.page}" aria-current="${p.page===active}" aria-label="Halaman ${p.page} dari ${pages.length}"><img src="/api/docs/${doc.id}/pages/${p.page}/thumb" alt="" loading="lazy" decoding="async"><span>Halaman ${p.page}</span></button>`).join('')}</div>`;
}
// Animasi proses pindai: lembar halaman dengan garis laser naik-turun plus bar
// bergaris seperti progress bar. Hanya hiasan (aria-hidden), statusnya dibacakan
// oleh teks di bawahnya.
function scanAnim(title,note){
  return `<div class="scanning">
    <div class="scan-frame" aria-hidden="true"><span class="scan-sheet"><span class="scan-beam"></span></span></div>
    <div class="scan-progress" aria-hidden="true"><span></span></div>
    <div class="scan-copy" role="status" aria-live="polite"><b>${title}</b><p>${note}</p></div>
  </div>`;
}
// Layar sempit tidak cukup untuk kanvas, jadi baris teks ditampilkan sebagai
// daftar. Isinya sama dengan item kanvas: satu baris, satu kotak teks.
function pdfListHtml(){
  const pages=doc.result.pages;
  return `<div class="list-editor">${pages.map((p,n)=>`<details class="list-page" id="list-page-${p.page}"${n===0?' open':''}>
    <summary><span>${icon('file-earmark-text')}Halaman ${p.page}</span><span class="muted-line">${p.items.length} baris</span></summary>
    <div class="list-body">
      <img class="list-thumb" src="/api/docs/${doc.id}/pages/${p.page}/thumb" alt="Pratinjau halaman ${p.page}" loading="lazy">
      <ol class="list-rows">${p.items.map((item,i)=>`<li class="list-row"><span class="list-num" aria-hidden="true">${i+1}</span><textarea class="form-control list-input" rows="1" data-li="${p.page}.${i}" aria-label="Baris ${i+1} halaman ${p.page}" spellcheck="false">${esc(item.text)}</textarea>${p.method==='Teks PDF'?'':`<details class="scan-options"><summary>Gaya teks</summary><div>${scanStyle(p,i)}</div></details>`}</li>`).join('')}</ol>
    </div></details>`).join('')}</div>`;
}
function canvasReview(){
  const pdf=kindOf(doc)==='pdf';
  const base='/api/docs/'+doc.id,approved=doc.status==='approved',autoOk=approved&&Boolean(doc.result&&doc.result.auto);
  const typeOptionsHtml=(TYPES[doc.menu]?'':`<option value="" selected disabled>Jenis belum ditentukan</option>`)+TYPE_KEYS.map(k=>`<option value="${k}"${doc.menu===k?' selected':''}>${esc(TYPES[k].label)}</option>`).join('');
  const meta=`<div class="meta">${pill(doc.status)}${pdf?'':`<span class="type-select"><label class="sr-only" for="doc-type">Jenis dokumen</label><select id="doc-type" class="form-control compact">${typeOptionsHtml}</select></span>`}<span>${doc.pages} halaman</span><span>${shortDate(doc.created)}</span></div>`;
  const approveBtn=autoOk?`<span class="auto-ok">${icon('check2-circle')}Disetujui otomatis</span>`:`<button class="btn btn-primary" data-action="approve"${approved?' disabled':''}>${icon('check2-circle')}${approved?'Sudah selesai':'Tandai selesai'}</button>`;
  const actions=`<div class="review-actions"><button class="btn btn-light" data-action="save">${icon('save')}Simpan koreksi</button><button class="btn btn-light" data-action="reprocess">${icon('arrow-repeat')}Baca ulang</button>${pdf?'':approveBtn}</div>${dangerZone()}`;
  // Tombol kerja PDF Editor ditempel di bawah kanvas/daftar: simpan, pindai ulang,
  // lalu unduh. Unduh selalu menyimpan koreksi dulu (lihat handler ekspor).
  const editorActions=pdf?`<div class="editor-actions">
      <button type="button" class="btn btn-light" data-action="save">${icon('save')}Simpan</button>
      <button type="button" class="btn btn-light" data-action="reprocess">${icon('arrow-repeat')}Scan ulang</button>
      <button type="button" class="btn btn-primary ed-download" data-export="pdf">${icon('download')}Unduh PDF</button>
    </div>`:'';
  return `<section class="headline"><button type="button" class="linkbtn backlink" data-action="back">${icon('chevron-left')}Kembali ke ${VIEWS[view].label}</button><h1 class="doc-title">${esc(doc.name)}</h1>${meta}</section>
  <div class="editor-shell">
    <section class="card pad editor-card">
      <div class="rowline"><h2>${pdf?'Teks pada halaman':'Hasil pindai'}</h2><a class="linkbtn ed-source" href="${base}/source" target="_blank" rel="noopener">Dokumen asli ${icon('box-arrow-up-right')}</a></div>
      <p class="ed-hint">${icon('info-circle')}<span>${editorHint()}</span></p>
      ${pdf?pageThumbs(ed?ed.page:0):''}
      ${canvasEditable()
        ?`${editorToolbar()}
      <div id="editor" class="editor-host"></div>
      <p class="ed-legend"><span class="lg-swatch" aria-hidden="true"></span>${pdf?'Klik baris untuk mengetik, tarik untuk memindahkannya. Kotak memanjang ke kanan mengikuti panjang teks.':'Teks bergaris kuning perlu diperiksa. Klik baris atau sel untuk membetulkan.'}</p>`
        :pdf?`<div class="list-status"><span class="save-state" data-state="saved" role="status" aria-live="polite"></span></div>${pdfListHtml()}`:`<div id="editor" class="editor-host"></div>`}
      ${editorActions}
    </section>
    <div class="editor-side" id="side-facts">
      ${pdf?`<section class="card pad">${pdfExportCard()}</section>`:`<section class="card pad"><div id="summary-slot">${summaryBlock()}</div></section><section class="card pad">${officeExport(true)}</section>`}
      <section class="card pad">${pdf?dangerZone():actions}</section>
    </div>
  </div>
  ${pdf?`<div class="action-bar"><button class="btn btn-light" data-action="save">${icon('save')}Simpan</button><button class="btn btn-primary" data-export="pdf">${icon('download')}Unduh PDF</button></div>`:`<div class="action-bar"><button class="btn btn-light" data-action="save">${icon('save')}Simpan</button>${autoOk?`<span class="auto-ok">${icon('check2-circle')}Selesai</span>`:`<button class="btn btn-primary" data-action="approve"${approved?' disabled':''}>${icon('check2-circle')}${approved?'Sudah selesai':'Tandai selesai'}</button>`}</div>`}`;
}
function review(){
  const pdf=kindOf(doc)==='pdf';
  const pdfBusy=['queued','processing'].includes(doc.status);
  if(pdf&&!pdfBusy&&doc.result&&Array.isArray(doc.result.pages))return canvasReview();
  if(pdf){
    const base='/api/docs/'+doc.id,failed=doc.status==='failed';
    return `<section class="headline"><button type="button" class="linkbtn backlink" data-action="back">${icon('chevron-left')}Kembali ke ${VIEWS[view].label}</button><h1 class="doc-title">${esc(doc.name)}</h1><div class="meta">${pill(doc.status)}<span>${doc.pages} halaman</span><span>${shortDate(doc.created)}</span></div></section><section class="card pad"><div class="rowline"><h2>${failed?'Dokumen gagal dibaca':'Sedang memindai dokumen'}</h2><a class="linkbtn" href="${base}/source" target="_blank" rel="noopener">Dokumen asli ${icon('box-arrow-up-right')}</a></div>${failed?`<div class="error-block">${icon('exclamation-triangle')}<h3>Tidak ada teks yang terbaca</h3><p>${esc(doc.result?.error||'Coba foto yang lebih terang dan tajam, atau unggah PDF asli.')}</p><div class="actions" style="margin:0"><button class="btn btn-primary" data-action="reprocess">${icon('arrow-repeat')}Coba scan ulang</button><button class="btn btn-light" data-action="retry">${icon('arrow-clockwise')}Unggah ulang</button></div></div>`:scanAnim('Sedang memindai halaman','Halaman dibaca satu per satu. Editor terbuka otomatis setelah pemindaian selesai, biasanya dalam beberapa detik.')}${dangerZone()}</section>`;
  }
  if(doc.result&&canvasEditable()&&!['queued','processing'].includes(doc.status))return canvasReview();
  const base='/api/docs/'+doc.id,ready=Array.isArray(doc.result?.pages),failed=doc.status==='failed',approved=doc.status==='approved',busy=['queued','processing'].includes(doc.status);  const warnings=doc.result&&Array.isArray(doc.result.warnings)?doc.result.warnings.filter(Boolean):[];
  // Dokumen yang lolos penilaian otomatis tidak perlu tombol "periksa" lagi.
  const autoOk=approved&&Boolean(doc.result&&doc.result.auto);
  const approveBtn=()=>autoOk?`<span class="auto-ok">${icon('check2-circle')}Disetujui otomatis</span>`:`<button class="btn btn-primary" data-action="approve"${approved?' disabled':''}>${icon('check2-circle')}${approved?'Sudah selesai':'Tandai selesai'}</button>`;
  const pages=ready?doc.result.pages:[];
  const typeOptionsHtml=(TYPES[doc.menu]?'':`<option value="" selected disabled>Jenis belum ditentukan</option>`)+TYPE_KEYS.map(k=>`<option value="${k}"${doc.menu===k?' selected':''}>${esc(TYPES[k].label)}</option>`).join('');
  const meta=`<div class="meta">${pill(doc.status)}<span class="type-select"><label class="sr-only" for="doc-type">Jenis dokumen</label><select id="doc-type" class="form-control compact"${busy?' disabled':''}>${typeOptionsHtml}</select></span><span>${doc.pages} halaman</span><span>${shortDate(doc.created)}</span></div>`;
  return `<section class="headline"><button type="button" class="linkbtn backlink" data-action="back">${icon('chevron-left')}Kembali ke ${VIEWS[view].label}</button><h1 class="doc-title">${esc(doc.name)}</h1>${meta}</section><div class="pane-switch" role="group" aria-label="Tampilan dokumen"><button type="button" data-pane="source" aria-pressed="${reviewPane==='source'}">Dokumen asli</button><button type="button" data-pane="result" aria-pressed="${reviewPane==='result'}">Hasil pindai</button></div><div class="review" data-visible="${reviewPane}"><section class="card pad source-pane"><div class="rowline"><h2>Dokumen asli</h2><a class="linkbtn source-link" href="${base}/source" target="_blank" rel="noopener">Buka penuh ${icon('box-arrow-up-right')}</a></div>${doc.mime==='application/pdf'?`<iframe title="Dokumen asli" class="preview" src="${base}/source#toolbar=0&navpanes=0"></iframe>`:`<img class="preview" src="${base}/source" alt="Foto dokumen asli">`}<p class="source-hint">Bandingkan angka, ejaan, dan urutan baris dengan hasil di sebelah.</p></section><section class="card pad result-pane"><div class="rowline"><h2>Hasil pindai</h2>${ready&&hasGeometry()?`<button type="button" class="linkbtn" data-action="open-canvas">Buka kanvas</button>`:''}</div>${ready?summary(doc.menu,doc.result)+fontPanel():''}${busy?`<div class="reading" role="status" aria-live="polite">${icon('arrow-repeat')}<div><b>Sedang membaca dokumen</b><p>Halaman diproses satu per satu. Hasil muncul otomatis, biasanya dalam beberapa detik.${doc.menu==='auto'?' Jenis dokumen ditentukan setelah teks terbaca.':''}</p></div></div>`:''}${failed?`<div class="error-block">${icon('exclamation-triangle')}<h3>Dokumen gagal dibaca</h3><p>${esc(doc.result?.error||'Tidak ada teks yang terbaca.')}</p><p class="muted-line">Coba foto yang lebih terang dan tajam, atau unggah PDF asli.</p><div class="actions" style="margin:0"><button class="btn btn-primary" data-action="reprocess">${icon('arrow-repeat')}Coba baca ulang</button><button class="btn btn-light" data-action="retry">${icon('arrow-clockwise')}Unggah ulang</button></div></div>`:''}${ready?`${warnings.length?`<div class="warn-block">${icon('exclamation-triangle')}<div>${warnings.map(esc).join(' ')}</div></div>`:''}${pages.length>1?`<div class="pages-nav" role="group" aria-label="Lompat ke halaman">${pages.map(p=>`<button type="button" data-page="${p.page}">Halaman ${p.page}</button>`).join('')}</div>`:''}${pages.map((p,n)=>`<div class="sheet" id="page-${p.page}"><h3>${icon('file-earmark-text')}Halaman ${p.page} · ${esc(p.method)}</h3>${p.blocks.map((b,i)=>block(b,n,i)).join('')}</div>`).join('')}<div class="review-actions inline"><button class="btn btn-light" data-action="save">${icon('save')}Simpan koreksi</button><button class="btn btn-light" data-action="reprocess">${icon('arrow-repeat')}Baca ulang</button>${approveBtn('')}</div>${officeExport(true)}${dangerZone()}`:''}${failed?officeExport(false)+dangerZone():''}${busy?dangerZone():''}</section></div>${ready?`<div class="action-bar"><button class="btn btn-light" data-action="save">${icon('save')}Simpan</button>${autoOk?`<span class="auto-ok">${icon('check2-circle')}Selesai</span>`:`<button class="btn btn-primary" data-action="approve"${approved?' disabled':''}>${icon('check2-circle')}${approved?'Sudah selesai':'Tandai selesai'}</button>`}</div>`:''}`;
}

/* ---------- render ---------- */
function nav(){
  return Object.entries(VIEWS).map(([id,v])=>`<button class="${view===id?'active':''}" aria-current="${view===id?'page':'false'}" data-view="${id}">${icon(v.icon)}<span>${v.label}</span></button>`).join('');
}
function render(){
  ensureEditor();
  document.body.classList.toggle('reviewing',!!doc);
  const left=Math.max(0,me.limit-me.used),pct=Math.min(100,Math.round(me.used/me.limit*100));
  app.innerHTML=`<a class="skip" href="#main">Lewati ke konten</a><div class="shell"><aside>${brand}<button class="account-trigger" type="button" data-action="account" aria-label="Buka menu akun" aria-haspopup="dialog">${icon('person-circle')}</button><nav aria-label="Ruang kerja">${nav()}</nav><div class="navfoot"><button data-action="logout">${icon('box-arrow-right')}Keluar</button></div></aside><main class="page" id="main"><header class="top"><span>Ruang kerja / ${VIEWS[view].label}</span><span class="top-right"><span class="quota-chip" title="${me.used} dari ${me.limit} halaman terpakai">${icon('layers')}<b>${left}</b> halaman tersisa<span class="meter ${left<=0?'is-full':''}"><span style="width:${pct}%"></span></span></span><span>${esc(me.email)} · ${me.plan}</span></span></header>${doc?review():view==='billing'?billing():workspace()}</main></div><dialog id="account-sheet" aria-labelledby="account-title"><header class="rowline"><h2 id="account-title">Akun</h2><button type="button" class="sheet-close" data-action="close-account" aria-label="Tutup menu akun">${icon('x-lg')}</button></header><p>${esc(me.email)}</p><button data-view="billing">${icon('credit-card')} Langganan <small>${me.plan} · ${me.used}/${me.limit}</small></button><button data-action="logout">${icon('box-arrow-right')} Keluar</button></dialog><dialog id="conflict-sheet" aria-labelledby="conflict-title"><header class="rowline"><h2 id="conflict-title">Dokumen berubah</h2><button type="button" class="sheet-close" data-action="close-conflict" aria-label="Tutup dialog">${icon('x-lg')}</button></header><p>Dokumen ini diubah di tab atau perangkat lain, jadi versi di layar sudah tidak terbaru.</p><p class="muted-line">Muat ulang untuk memakai versi terbaru, atau salin perubahan Anda dulu sebelum memuat ulang.</p><div class="actions"><button type="button" class="btn btn-primary" data-action="reload-doc">Muat ulang</button><button type="button" class="btn btn-light" data-action="copy-changes">Salin perubahan</button></div></dialog><dialog id="canvas-sheet" aria-labelledby="canvas-title"><header class="rowline"><h2 id="canvas-title">Posisi teks</h2><button type="button" class="sheet-close" data-action="close-canvas" aria-label="Tutup pratinjau">${icon('x-lg')}</button></header><p class="muted-line">Pratinjau posisi. Untuk mengubah teks di layar ini, gunakan daftar di bawah kanvas.</p><div class="sheet-body"></div></dialog>`;
  growAll();
  app.querySelectorAll('.list-input').forEach(autoRow);
  if(ed)setSaveState();
  markTables();
  if(doc&&ed&&ed.mode==='canvas')renderCanvas();
}
function grow(el){el.style.removeProperty('height');const h=Math.max(132,Math.min(el.scrollHeight,Math.round(window.innerHeight*.55)));el.style.setProperty('height',h+'px','important');}
// Satu baris teks pada daftar PDF: tinggi mengikuti isi, bukan 132px milik editor transkrip.
function autoRow(el){el.style.removeProperty('height');el.style.height='auto';el.style.height=el.scrollHeight+'px';}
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
function saveBlob(blob,filename){
  const url=URL.createObjectURL(blob),a=document.createElement('a');
  a.href=url;a.download=filename;document.body.appendChild(a);a.click();a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}
async function downloadDoc(id,format,button,layout='editable'){
  const row=docs.find(d=>d.id===id);
  if(!row||!format)return;
  const label=button?button.innerHTML:'',started=Date.now();
  const paint=()=>{if(!button)return;const s=Math.floor((Date.now()-started)/1000);button.innerHTML=`${icon('arrow-repeat')}<span>${format.toUpperCase()}${s>0?' · '+s+' dtk':''}</span>`;};
  if(button){button.classList.add('is-loading');button.setAttribute('aria-busy','true');button.disabled=true;}
  paint();const tick=button?setInterval(paint,1000):null;
  try{
    // `layout` hanya berlaku untuk Word/Excel/PDF. Server menolak parameter
    // layout eksplisit pada csv/txt, jadi parameter itu tidak dikirim.
    const query=new URLSearchParams();
    if(['docx','xlsx','pdf'].includes(format))query.set('layout',layout||'editable');
    if(format!=='pdf')query.set('font',fontPref());
    const r=await fetch(`/api/docs/${id}/export/${format}?${query}`);
    if(!r.ok)throw Error((await r.json()).error||'Ekspor gagal.');
    const suffix=format==='pdf'&&layout==='positioned'?' - hasil edit':'';
    saveBlob(await r.blob(),baseName(row.name)+suffix+'.'+format);
    flash(row.name+' diunduh.');
  }catch(err){flash(err.message);}
  finally{
    if(tick)clearInterval(tick);
    if(button){button.classList.remove('is-loading');button.removeAttribute('aria-busy');button.innerHTML=label;button.disabled=false;}
  }
}
async function downloadZip(button){
  const ids=[...pickedDocs].filter(id=>docs.some(d=>d.id===id));
  if(!ids.length){flash('Pilih dokumen yang siap diunduh.');return;}
  const label=button.innerHTML,started=Date.now();
  const paint=()=>{const s=Math.floor((Date.now()-started)/1000);button.innerHTML=`${icon('arrow-repeat')}<span>ZIP${s>0?' · '+s+' dtk':''}</span>`;};
  button.classList.add('is-loading');button.setAttribute('aria-busy','true');button.disabled=true;
  paint();const tick=setInterval(paint,1000);
  try{
    const r=await fetch('/api/docs/export.zip',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids})});
    if(!r.ok)throw Error((await r.json()).error||'Ekspor gagal.');
    saveBlob(await r.blob(),'lembar-'+new Date().toISOString().slice(0,10)+'.zip');
    flash(`${ids.length} dokumen diunduh sebagai ZIP.`);
    pickedDocs.clear();render();
  }catch(err){flash(err.message);}
  finally{clearInterval(tick);button.classList.remove('is-loading');button.removeAttribute('aria-busy');button.innerHTML=label;button.disabled=false;}
}
async function refresh(){
  [me,docs]=await Promise.all([api('me'),api('docs')]);
  const ready=new Set(readyDocs().map(d=>d.id));
  pickedDocs=new Set([...pickedDocs].filter(id=>ready.has(id)));
}
async function start(){
  try{
    await refresh();
    // Menu default mengikuti isi akun: PDF Editor bila sudah ada dokumennya.
    view=docs.some(d=>kindOf(d)==='pdf')?'editor':'extract';
    render();
  }catch{auth();}
}
function leave(){return !dirty||confirm('Keluar tanpa menyimpan koreksi?');}
// Editor daftar hanya mengirim blok teks. Mengirim ulang `items` akan memakai
// jalur editor kanvas dan mengabaikan koreksi blok ini. Dokumen PDF Editor
// sebaliknya tidak punya blok, jadi `items` yang dikirim.
async function save(approve=false){
  const pdf=kindOf(doc)==='pdf';
  const pages=pdf?doc.result.pages.map(p=>pagePayload(p)):doc.result.pages.map(p=>({page:p.page,blocks:p.blocks}));
  const res=await api('docs/'+doc.id,'PUT',{pages,approve,rev:doc.rev});
  doc=await api('docs/'+doc.id);
  // Kanvas tetap hidup setelah menyimpan; daftar cukup memuat ulang datanya.
  if(!(ed&&ed.mode==='canvas')){
    ed=null;
  }else{
    if(res.status)doc.status=res.status;
    ed.saved=new Map(doc.result.pages.map(p=>[p.page,pageSignature(p)]));
  }
  dirty=false;
  await refresh();
}

app.addEventListener('change',async e=>{
  const el=e.target;
  if(el.dataset.pick){
    if(el.checked)pickedDocs.add(el.dataset.pick);else pickedDocs.delete(el.dataset.pick);
    el.closest('tr')?.classList.toggle('is-picked',el.checked);
    const bar=app.querySelector('.bulk');
    if(bar)bar.outerHTML=bulk();
    return;
  }
  if(el.id==='upload-type'){uploadType=el.value;const s=app.querySelector('#shelf');if(s)s.innerHTML=shelf();const o=app.querySelector('.opts summary span:last-child');if(o)o.textContent=`Jenis: ${uploadType==='auto'?'Deteksi otomatis':TYPES[uploadType].label} · ${me.vision?'AI opsional':'OCR lokal'}`;return;}
  if(el.id==='type-filter'){typeFilter=el.value;render();return;}
  if(el.classList&&el.classList.contains('list-input')){
    autoRow(el);
    const [pg,ix]=String(el.dataset.li).split('.').map(Number);
    const item=(pageOf(pg)?.items||[])[ix];
    // Rapikan spasi ganda setelah pengguna selesai mengetik, sama seperti kanvas.
    if(item&&el.value!==item.text)el.value=item.text;
    return;
  }
  if(el.id==='doc-type'){
    const menu=el.value;
    try{await api('docs/'+doc.id,'PATCH',{menu,rev:doc.rev});doc=await api('docs/'+doc.id);await refresh();render();flash('Jenis dokumen diperbarui.');}
    catch(err){flash(err.message);el.value=doc.menu;}
    return;
  }
  const format=el.dataset.layoutFor;
  if(format){const help=app.querySelector('#'+format+'-help');if(help)help.textContent=layoutHelp[el.value];}
  if(el.dataset.fontFor){
    // Simpan pilihan supaya unduhan cepat dari daftar memakai font yang sama.
    try{localStorage.setItem('lembar.font',el.value);}catch{}
    const help=app.querySelector('#'+el.dataset.fontFor+'-font-help');
    if(help)help.textContent=fontHelp(el.value);
  }
  if(el.type==='file'){pickFiles(el.files);}
});
app.addEventListener('dragover',e=>{const d=e.target.closest('[data-drop]');if(!d)return;e.preventDefault();d.classList.add('is-over');});
app.addEventListener('dragleave',e=>{const d=e.target.closest('[data-drop]');if(d&&!d.contains(e.relatedTarget))d.classList.remove('is-over');});
app.addEventListener('drop',e=>{const d=e.target.closest('[data-drop]');if(!d)return;e.preventDefault();d.classList.remove('is-over');if(!e.dataTransfer.files.length)return;pickFiles(e.dataTransfer.files);});
app.addEventListener('change',e=>{
  const el=e.target;
  const key=el.dataset.scanSize||el.dataset.scanBold;
  if(!key||!ed)return;
  const [n,i]=key.split('.').map(Number),page=pageOf(n),item=page?.items[i];
  if(!item||page.method==='Teks PDF')return;
  if(el.dataset.scanSize){
    if(!el.checkValidity()||!el.value){el.reportValidity();return;}
    item.size=el.valueAsNumber*(page.scale||1);
  }else item.bold=el.checked;
  item.before??=item.text;
  item.edited=true;item.styleEdited=true;
  const box=app.querySelector('#editor .tx[data-i="'+i+'"]');
  if(box&&ed.page===n){
    box.dataset.size=item.size;box.dataset.edited='true';
    box.style.setProperty('--size',item.size);box.style.setProperty('--fw',item.bold?700:400);
    fitText(box);pushHistory();
  }
  markDirty();
});
app.addEventListener('input',e=>{
  const el=e.target;
  if(el.classList&&(el.classList.contains('tx')||el.classList.contains('cell-tx'))){if(ed)markDirty();return;}
  // Daftar baris PDF Editor: setiap ketikan langsung menjadi teks item dan
  // ditandai sudah diedit supaya PDF hanya menulis ulang baris itu.
  if(el.classList&&el.classList.contains('list-input')){
    autoRow(el);
    const [pg,ix]=String(el.dataset.li).split('.').map(Number);
    const item=(pageOf(pg)?.items||[])[ix];
    if(item){
      const text=el.value.replace(/\s+/g,' ').trim();
      if(item.text!==text){item.before??=item.text;item.text=text;item.edited=!!item.moved||!!item.styleEdited||text!==item.before;dirty=true;if(ed)markDirty();}
    }
    return;
  }
  if(el.tagName==='TEXTAREA'&&el.dataset.p!==undefined)grow(el);
  if(el.dataset.p===undefined)return;
  const b=doc.result.pages[+el.dataset.p].blocks[+el.dataset.b];
  if(b.type==='text')b.lines=el.value.split('\n');else(el.dataset.r==='-1'?b.headers:b.rows[+el.dataset.r])[+el.dataset.c]=el.value;
  dirty=true;
});
app.addEventListener('submit',async e=>{
  e.preventDefault();
  // Tombol submit tidak selalu punya atribut type="submit"; jangan sampai handler
  // gagal hanya karena tombol tidak ditemukan.
  const form=e.target,button=form.querySelector('button[type=submit]')||form.querySelector('button');
  if(form.id==='auth'){
    if(button)button.disabled=true;
    try{const fd=new FormData(form);await api('auth/'+(register?'register':'login'),'POST',Object.fromEntries(fd));register=false;await refresh();view=docs.some(d=>kindOf(d)==='pdf')?'editor':'extract';render();resetScroll();}
    catch(err){flash(err.message);}
    finally{if(button)button.disabled=false;}
    return;
  }
  if(form.id!=='scan')return;
  if(!picked.length){flash('Pilih berkas dulu.');return;}
  const big=picked.find(f=>f.size>15*1024*1024);
  if(big){flash(big.name+' melebihi 15 MB.');return;}
  // Batas halaman sudah diketahui dari pratinjau, jadi jangan tunggu server
  // menolak setelah mengunggah.
  const over=previews.find(p=>p.status==='limit');
  if(over){flash(`${over.name} memiliki ${over.total} halaman. Maksimal ${over.limit} halaman per dokumen.`);return;}
  const vision=me.vision&&form.querySelector('[name=vision]').checked;
  const batch=picked.slice();
  const label=button.innerHTML;
  button.disabled=true;
  button.setAttribute('aria-busy','true');
  let ok=0,lastId=null;
  try{
    for(let i=0;i<batch.length;i++){
      button.textContent=`Mengunggah ${i+1}/${batch.length}…`;
      const fd=new FormData();
      fd.append('file',batch[i]);
      fd.append('menu',uploadType);
      fd.append('kind',viewKind());
      fd.append('vision',String(vision));
      try{const res=await api('docs','POST',fd);lastId=res.id;ok++;}
      catch(err){flash(batch.length>1?`${ok} dari ${batch.length} terunggah. ${err.message}`:err.message);break;}
    }
  }finally{
    button.disabled=false;button.removeAttribute('aria-busy');button.innerHTML=label;
  }
  picked=[];
  previews=[];
  paintPreviews();
  const pdfKind=viewKind()==='pdf';
  const pickedLabel=pdfKind?'PDF':'Dokumen';
  if(ok){
    statusFilter='all';typeFilter='all';doc=null;
    await refresh();
    // PDF Editor langsung membuka dokumen yang baru diunggah supaya pengguna
    // melihat animasi pindai lalu hasil editnya, tanpa mencari di daftar.
    if(pdfKind&&ok===1&&lastId){
      const fresh=await api('docs/'+lastId);
      if(fresh&&kindOf(fresh)==='pdf'){doc=fresh;render();resetScroll();return;}
    }
    render();resetScroll();
    flash(ok===1?`${pickedLabel} selesai dipindai.`:`${ok} dokumen selesai dipindai.`);
  }
});
app.addEventListener('click',async e=>{
  const el=e.target.closest('button');if(!el)return;
  const {action,view:nextView,open,grid,export:format,status,page,remove,type:nextType}=el.dataset;
  try{
    if(el.dataset.ed){editorCommand(el.dataset.ed);return;}
    // Thumbnail halaman: pindah halaman di kanvas, atau buka bagian daftar yang
    // sesuai di layar sempit.
    if(el.dataset.thumb){
      const n=Number(el.dataset.thumb);
      app.querySelectorAll('.page-thumb').forEach(b=>b.setAttribute('aria-current',String(Number(b.dataset.thumb)===n)));
      if(ed&&ed.mode==='canvas'){if(n!==ed.page)goPage(n);}
      else{const box=app.querySelector('#list-page-'+n);if(box){box.open=true;box.scrollIntoView({block:'start'});}}
      return;
    }
    if(remove!==undefined){
      const [gone]=picked.splice(Number(remove),1);
      // Pratinjau ikut dibuang lewat kuncinya, bukan indeks, supaya hasil yang
      // masih dimuat tidak berpindah ke berkas lain.
      if(gone)previews=previews.filter(p=>p.key!==fileKey(gone));
      syncPicked();paintPreviews();return;
    }
    if(nextType){typeFilter=nextType;render();return;}
    if(nextView){if(!leave())return;dirty=false;doc=null;ed=null;view=nextView;statusFilter='all';typeFilter='all';await refresh();render();resetScroll();return;}
    if(status){statusFilter=status;render();return;}
    if(page){const target=app.querySelector('#page-'+page);if(target)target.scrollIntoView({block:'start'});return;}
    if(el.dataset.pane){reviewPane=el.dataset.pane;app.querySelector('.review').dataset.visible=reviewPane;app.querySelectorAll('[data-pane]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.pane===reviewPane)));return;}
    // Jalur cepat: unduh langsung dari daftar tanpa membuka dokumen.
    if(el.dataset.download){await downloadDoc(el.dataset.download,el.dataset.format,el,el.dataset.layout||'editable');return;}
    if(el.dataset.zip!==undefined){await downloadZip(el);return;}
    if(action==='pick-ready'){
      const ready=bulkDocs(),all=ready.length>0&&ready.every(d=>pickedDocs.has(d.id));
      pickedDocs=all?new Set():new Set(ready.map(d=>d.id));
      render();
      return;
    }
    if(action==='account'){app.querySelector('#account-sheet').showModal();return;}
    if(action==='open-canvas'){openCanvasSheet();return;}
    if(action==='close-canvas'){app.querySelector('#canvas-sheet').close();return;}
    if(action==='close-conflict'){app.querySelector('#conflict-sheet').close();return;}
    if(action==='reload-doc'){app.querySelector('#conflict-sheet').close();dirty=false;ed=null;doc=await api('docs/'+doc.id);render();flash('Versi terbaru dimuat.');return;}
    if(action==='copy-changes'){copyChanges();return;}
    if(action==='close-account'){app.querySelector('#account-sheet').close();return;}
    if(action==='auth'){register=!register;auth();return;}
    if(action==='retry'){if(!leave())return;dirty=false;doc=null;await refresh();render();resetScroll();flash('Pilih berkas untuk memindai ulang.');return;}
    if(action==='back'){if(!leave())return;dirty=false;doc=null;await refresh();render();resetScroll();return;}
    if(open){reviewPane='result';doc=await api('docs/'+open);render();resetScroll();return;}
    if(action==='logout'&&leave()){await api('auth/logout','POST');me=null;doc=null;docs=[];dirty=false;view='extract';statusFilter='all';typeFilter='all';picked=[];previews=[];register=false;auth();return;}
    if(action==='save'||action==='approve'){
      const approve=action==='approve';
      if(ed&&(ed.mode==='canvas'||kindOf(doc)==='pdf')){
        const done=await saveEditor({approve,rerender:approve});
        if(done)flash(approve?'Dokumen ditandai selesai.':'Koreksi tersimpan.');
        return;
      }
      await save(approve);render();flash(approve?'Dokumen ditandai selesai.':'Koreksi tersimpan.');return;
    }
    if(grid){
      const [p,i]=grid.split(',').map(Number),b=doc.result.pages[p].blocks[i];
      const rows=b.lines.filter(l=>l.trim()).map(l=>l.split(/\t| {2,}|\s*\|\s*/));
      const n=Math.max(1,...rows.map(r=>r.length));
      doc.result.pages[p].blocks[i]={type:'table',headers:Array.from({length:n},(_,j)=>'Kolom '+(j+1)),rows:rows.map(r=>Array.from({length:n},(_,j)=>r[j]||''))};
      dirty=true;render();return;
    }
    if(format){
      const pdfDoc=kindOf(doc)==='pdf';
      const layout=app.querySelector('#'+format+'-layout')?.value??(pdfDoc&&format==='pdf'?'positioned':null);
      const font=format==='pdf'?'':(app.querySelector('#'+format+'-font')?.value||fontPref());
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
        // Simpan PDF dan "pertahankan posisi" memakai teks yang tersimpan, jadi
        // koreksi di kanvas harus disimpan dulu sebelum berkas dibuat. Unduhan
        // dibatalkan bila penyimpanan gagal supaya berkas tidak ketinggalan.
        if(dirty){
          const saved=ed&&(ed.mode==='canvas'||pdfDoc)?await saveEditor():await save();
          if(saved===false)throw Error('Koreksi belum tersimpan, jadi PDF belum dibuat. Periksa pesan lalu coba lagi.');
        }
        const query=`${layout?'layout='+layout+'&':''}${font?'font='+encodeURIComponent(font):''}`;
        const r=await fetch(`/api/docs/${doc.id}/export/${format}?${query}`);
        if(!r.ok)throw Error((await r.json()).error);
        const suffix=layout==='positioned'?(format==='pdf'?' - hasil edit':' - pertahankan posisi'):layout==='original'?' - halaman sebagai gambar':'';
        const a=document.createElement('a'),url=URL.createObjectURL(await r.blob());
        a.href=url;a.download=doc.name.replace(/\.[^.]+$/,'')+suffix+'.'+format;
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
    if(action==='reprocess'&&confirm((kindOf(doc)==='pdf'?'Scan ulang dokumen ini?':'Baca ulang dokumen ini?')+' Koreksi manual akan diganti dengan hasil pembacaan baru.')){dirty=false;ed=null;await api('docs/'+doc.id+'/reprocess','POST');doc=await api('docs/'+doc.id);render();flash(kindOf(doc)==='pdf'?'Dokumen masuk antrean scan ulang.':'Dokumen masuk antrean pembacaan ulang.');return;}
    if(action==='checkout'||action==='portal'){el.disabled=true;location.assign((await api('billing/'+action,'POST')).url);}
  }catch(err){flash(err.message);}
  finally{el.disabled=false;}
});
app.addEventListener('focusin',e=>{
  const el=e.target.closest?e.target.closest('.tx,.cell-tx'):null;
  if(!el||!ed)return;
  // Simpan teks sebelum diedit supaya Esc bisa membatalkan sesi ini, bukan
  // sesi fokus yang lama.
  el.dataset.before=el.textContent;
  el.classList.add('is-editing');
  if(document.activeElement!==el)el.focus({preventScroll:true});
  selectBox(el);
  showBoxInfo(el);
});
app.addEventListener('focusout',e=>{
  const el=e.target.closest?e.target.closest('.tx,.cell-tx'):null;
  if(!el||!ed||!el.classList.contains('is-editing'))return;
  commitBox(el);
  showBoxInfo(null);
});
/* ---------- geser kotak teks ---------- */
// Teks yang bisa diedit juga bisa digeser: tarik kotaknya lebih dari beberapa
// piksel, lalu lepas. Klik tanpa menggeser tetap dipakai untuk mengetik. Posisi
// awal disimpan di `moved` supaya tinta lama dibersihkan saat PDF disimpan.
let drag=null;
app.addEventListener('pointerdown',e=>{
  if(e.button!==0||!ed||ed.mode!=='canvas')return;
  const el=e.target.closest?e.target.closest('.tx[data-drag="1"]'):null;
  if(!el)return;
  const p=pageOf(ed.page),item=p&&p.items[+el.dataset.i];
  if(!p||!item)return;
  drag={el,item,id:e.pointerId,touch:e.pointerType==='touch',x:e.clientX,y:e.clientY,dx:0,dy:0,
    before:{x:item.x,y:item.y,right:item.right,bottom:item.bottom},page:{w:p.width,h:p.height},started:false};
});
app.addEventListener('pointermove',e=>{
  if(!drag||e.pointerId!==drag.id)return;
  const dx=e.clientX-drag.x,dy=e.clientY-drag.y,min=drag.touch?12:4;
  if(!drag.started){
    if(Math.abs(dx)<min&&Math.abs(dy)<min)return;
    drag.started=true;
    drag.el.classList.add('is-dragging');
    drag.el.closest('.page-stage')?.setAttribute('data-dragging','true');
    // Lepas fokus lebih dulu supaya seleksi teks tidak ikut bergeser bersama kotak.
    if(document.activeElement===drag.el)drag.el.blur();
    window.getSelection()?.removeAllRanges();
    try{drag.el.setPointerCapture(e.pointerId);}catch{}
  }
  const z=ed&&ed.z>0?ed.z:1,b=drag.before;
  const w=b.right-b.x,h=b.bottom-b.y;
  const nx=Math.min(Math.max(0,drag.page.w-w),Math.max(0,Math.round((b.x+dx/z)*10)/10));
  const ny=Math.min(Math.max(0,drag.page.h-h),Math.max(0,Math.round((b.y+dy/z)*10)/10));
  drag.dx=nx-b.x;drag.dy=ny-b.y;
  const item=drag.item;
  item.x=nx;item.y=ny;item.right=nx+w;item.bottom=ny+h;
  drag.el.style.setProperty('--x',nx+'px');
  drag.el.style.setProperty('--y',ny+'px');
  e.preventDefault();
});
function endDrag(e){
  if(!drag||(e&&e.pointerId!==drag.id))return;
  const d=drag;drag=null;
  d.el.classList.remove('is-dragging');
  d.el.closest('.page-stage')?.removeAttribute('data-dragging');
  if(!d.started||(Math.abs(d.dx)<0.1&&Math.abs(d.dy)<0.1))return;
  const item=d.item;
  if(!item.moved)item.moved={...d.before};
  item.edited=true;
  d.el.dataset.edited='true';
  fitText(d.el);
  pushHistory();
  markDirty();
}
app.addEventListener('pointerup',endDrag);
app.addEventListener('pointercancel',endDrag);
// Geser kotak dari papan ketik. Batas halaman sama seperti saat ditarik.
function nudgeBox(el,key,step){
  const p=pageOf(ed.page),item=p&&p.items[+el.dataset.i];
  if(!p||!item||item.region)return;
  const dx=key==='ArrowLeft'?-step:key==='ArrowRight'?step:0;
  const dy=key==='ArrowUp'?-step:key==='ArrowDown'?step:0;
  const w=item.right-item.x,h=item.bottom-item.y;
  const nx=Math.min(Math.max(0,Math.round((item.x+dx)*10)/10),Math.max(0,p.width-w));
  const ny=Math.min(Math.max(0,Math.round((item.y+dy)*10)/10),Math.max(0,p.height-h));
  if(nx===item.x&&ny===item.y)return;
  if(!item.moved)item.moved={x:item.x,y:item.y,right:item.right,bottom:item.bottom};
  item.x=nx;item.y=ny;item.right=nx+w;item.bottom=ny+h;
  item.edited=true;
  el.dataset.edited='true';
  el.style.setProperty('--x',nx+'px');
  el.style.setProperty('--y',ny+'px');
  fitText(el);
  pushHistory();
  markDirty();
}
app.addEventListener('keydown',e=>{
  if(!ed||!doc)return;
  if((e.ctrlKey||e.metaKey)&&!e.altKey){
    const k=e.key.toLowerCase();
    if(k==='s'){e.preventDefault();saveEditor().then(ok=>{if(ok)flash('Koreksi tersimpan.');});return;}
    if(k==='z'){e.preventDefault();e.shiftKey?redo():undo();return;}
    if(k==='y'){e.preventDefault();redo();return;}
  }
  const box=e.target.closest?e.target.closest('.tx,.cell-tx'):null;
  if(box){
    // Pengganti geser tanpa mouse: Alt + panah menggeser kotak 1 px
    // (Shift: 10 px), supaya penempatan tetap bisa dilakukan dari papan ketik.
    if(e.altKey&&!e.ctrlKey&&!e.metaKey&&/^Arrow(Left|Right|Up|Down)$/.test(e.key)){e.preventDefault();nudgeBox(box,e.key,e.shiftKey?10:1);return;}
    if(e.key==='Enter'||e.key==='Tab'){
      // Shift+Enter menambah baris di dalam wilayah ragu, bukan pindah kotak.
      if(e.key==='Enter'&&e.shiftKey&&box.dataset.region==='1'){markDirty();return;}
      e.preventDefault();commitBox(box);moveFocus(e.shiftKey?-1:1);return;
    }
    if(e.key==='Escape'){e.preventDefault();revertBox(box);return;}
    return;
  }
  if(e.key===' '&&!/^(INPUT|TEXTAREA|SELECT|BUTTON|A)$/.test(e.target.tagName)&&!e.target.isContentEditable){
    if(!ed.space){ed.space=true;ed.preCompare=ed.compare;if(!ed.compare)setCompare(true);}
    e.preventDefault();
    return;
  }
  if(e.altKey)return;
  if(e.key==='+'||e.key==='='){zoomBy(1.2);return;}
  if(e.key==='-'){zoomBy(1/1.2);return;}
  if(e.key==='0'){ed.z=1;ed.fitDone=true;applyZoom();return;}
});
app.addEventListener('keyup',e=>{
  if(!ed)return;
  if(e.key===' '&&ed.space){ed.space=false;if(!ed.preCompare)setCompare(false);}
});
window.addEventListener('beforeunload',e=>{if(dirty){e.preventDefault();e.returnValue='';}});
// Lintas ambang 1024px: kanvas bisa diedit hanya di layar lebar, jadi editor
// berpindah mode tanpa memuat ulang halaman. Perubahan disimpan dulu.
let resizeTimer;
window.addEventListener('resize',()=>{
  if(!doc||!ed)return;
  const mode=canvasEditable()?'canvas':'list';
  if(mode===ed.mode)return;
  clearTimeout(resizeTimer);
  resizeTimer=setTimeout(async()=>{
    if(!doc||!ed)return;
    try{if(dirty)await saveEditor();}catch{}
    app.querySelector('#canvas-sheet')?.close();
    ed.mode=canvasEditable()?'canvas':'list';
    ed.fitDone=false;
    render();
  },200);
});
timer=setInterval(async()=>{try{
  if(!me||dirty)return;
  if(doc&&['processing','queued'].includes(doc.status)){const id=doc.id,d=await api('docs/'+id);if(doc?.id===id&&d.status!==doc.status){doc=d;ed=null;await refresh();render();}}
  else if(!doc&&docs.some(d=>['queued','processing'].includes(d.status))){await refresh();render();}
}catch{}},2000);
start();
