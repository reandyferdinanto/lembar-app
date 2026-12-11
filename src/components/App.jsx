'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/src/lib/api';
import { isBusy, kindOf, VIEWS } from '@/src/lib/lembar';
import Auth from './Auth';
import Billing from './Billing';
import Review from './Review';
import Workspace from './Workspace';
import { Brand, Icon, Meter, Sheet } from './ui';

export default function App() {
  const [me, setMe] = useState(null);
  const [docs, setDocs] = useState([]);
  const [view, setView] = useState('extract');
  const [doc, setDoc] = useState(null);
  const [register, setRegister] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [statusFilter, setStatusFilter] = useState('all');
  const [typeFilter, setTypeFilter] = useState('all');
  const [picked, setPicked] = useState([]);
  const [previews, setPreviews] = useState([]);
  const [pickedDocs, setPickedDocs] = useState(() => new Set());
  const [notice, setNotice] = useState('');
  const [accountOpen, setAccountOpen] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [booted, setBooted] = useState(false);

  const noticeTimer = useRef(null);
  const apiRef = useRef(null);
  const dirtyRef = useRef(false);
  const docRef = useRef(null);

  dirtyRef.current = dirty;
  docRef.current = doc;

  const flash = useCallback((message) => {
    setNotice(message);
    clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(''), 6000);
  }, []);

  const refresh = useCallback(async () => {
    const [profile, list] = await Promise.all([api('me'), api('docs')]);
    setMe(profile);
    setDocs(list);
    const ready = new Set(list.filter((d) => d.status === 'review' || d.status === 'approved').map((d) => d.id));
    setPickedDocs((current) => new Set([...current].filter((id) => ready.has(id))));
    return { profile, list };
  }, []);

  const leave = useCallback(() => !dirtyRef.current || window.confirm('Keluar tanpa menyimpan koreksi?'), []);

  // Muat sesi sekali; bila tidak ada sesi, form masuk ditampilkan.
  useEffect(() => {
    (async () => {
      try {
        const { list } = await refresh();
        setView(list.some((d) => kindOf(d) === 'pdf') ? 'editor' : 'extract');
      } catch {
        setMe(null);
      } finally {
        setBooted(true);
      }
    })();
  }, [refresh]);

  useEffect(() => () => clearTimeout(noticeTimer.current), []);

  useEffect(() => {
    document.body.classList.toggle('reviewing', Boolean(doc));
  }, [doc]);

  useEffect(() => {
    const guard = (event) => {
      if (!dirtyRef.current) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, []);

  // Antrean berjalan di server; halaman editor menyegarkan diri saat status selesai.
  useEffect(() => {
    const timer = setInterval(async () => {
      try {
        if (!me || dirtyRef.current) return;
        const current = docRef.current;
        if (current && isBusy(current.status)) {
          const fresh = await api('docs/' + current.id);
          // `progress` ikut diperbarui supaya layar tunggu menampilkan halaman
          // yang sedang dibaca, bukan animasi tanpa arti.
          if (docRef.current && docRef.current.id === current.id && (fresh.status !== current.status || fresh.progress !== current.progress)) {
            setDoc(fresh);
            apiRef.current = null;
            await refresh();
          }
        } else if (!current && docs.some((d) => isBusy(d.status))) {
          await refresh();
        }
      } catch {
        /* jaringan sesaat terputus: coba lagi pada putaran berikutnya */
      }
    }, 2000);
    return () => clearInterval(timer);
  }, [docs, me, refresh]);

  async function authenticate(formData) {
    const body = Object.fromEntries(formData);
    try {
      await api('auth/' + (register ? 'register' : 'login'), 'POST', body);
      setRegister(false);
      const { list } = await refresh();
      setView(list.some((d) => kindOf(d) === 'pdf') ? 'editor' : 'extract');
      window.scrollTo(0, 0);
    } catch (err) {
      flash(err.message);
    }
  }

  async function logout() {
    if (!leave()) return;
    await api('auth/logout', 'POST');
    setMe(null);
    setDoc(null);
    setDocs([]);
    setDirty(false);
    setView('extract');
    setStatusFilter('all');
    setTypeFilter('all');
    setPicked([]);
    setPreviews([]);
    setPickedDocs(new Set());
    setRegister(false);
    setAccountOpen(false);
  }

  async function openDoc(id) {
    const fresh = await api('docs/' + id);
    setDoc(fresh);
    setStatusFilter('all');
    window.scrollTo(0, 0);
  }

  async function back() {
    if (!leave()) return;
    setDirty(false);
    setDoc(null);
    apiRef.current = null;
    await refresh();
    window.scrollTo(0, 0);
  }

  async function retry() {
    if (!leave()) return;
    setDirty(false);
    setDoc(null);
    apiRef.current = null;
    await refresh();
    window.scrollTo(0, 0);
    flash('Pilih berkas untuk memindai ulang.');
  }

  async function switchView(next) {
    if (next === view) return;
    if (!leave()) return;
    setDirty(false);
    setDoc(null);
    apiRef.current = null;
    setView(next);
    setStatusFilter('all');
    setTypeFilter('all');
    await refresh();
    window.scrollTo(0, 0);
  }

  async function scan(files, { menu, vision, kind }) {
    const batch = [...files];
    let ok = 0;
    let lastId = null;
    for (let i = 0; i < batch.length; i += 1) {
      const form = new FormData();
      form.append('file', batch[i]);
      form.append('menu', menu);
      form.append('kind', kind);
      form.append('vision', String(vision));
      try {
        const res = await api('docs', 'POST', form);
        lastId = res.id;
        ok += 1;
      } catch (err) {
        flash(batch.length > 1 ? `${ok} dari ${batch.length} terunggah. ${err.message}` : err.message);
        break;
      }
    }
    setPicked([]);
    setPreviews([]);
    if (!ok) return;
    setStatusFilter('all');
    setTypeFilter('all');
    await refresh();
    flash(ok === 1 ? `${kind === 'pdf' ? 'PDF' : 'Dokumen'} selesai dipindai.` : `${ok} dokumen selesai dipindai.`);
    // PDF Editor langsung membuka dokumen baru supaya hasil editnya terlihat.
    if (kind === 'pdf' && ok === 1 && lastId) {
      const fresh = await api('docs/' + lastId);
      if (fresh && kindOf(fresh) === 'pdf') {
        setDoc(fresh);
        window.scrollTo(0, 0);
      }
    }
  }

  function changesText() {
    if (!doc || !doc.result) return '';
    return doc.result.pages
      .map((p) => {
        const body = Array.isArray(p.items)
          ? p.items.map((i) => i.text).join('\n')
          : (p.blocks || [])
              .map((b) =>
                b.type === 'text' ? b.lines.join('\n') : [b.headers, ...b.rows].map((r) => r.join('\t')).join('\n'),
              )
              .join('\n');
        return `Halaman ${p.page}\n${body}`;
      })
      .join('\n\n');
  }

  async function copyChanges() {
    const text = changesText();
    const done = () => {
      flash('Perubahan disalin. Tempelkan di catatan atau email.');
      setConflict(false);
    };
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        done();
        return;
      }
    } catch {
      /* jatuh ke cara lama */
    }
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    document.body.appendChild(area);
    area.select();
    try {
      document.execCommand('copy');
      done();
    } catch {
      flash('Tidak bisa menyalin otomatis.');
    }
    area.remove();
  }

  async function reloadDoc() {
    setConflict(false);
    setDirty(false);
    apiRef.current = null;
    const fresh = await api('docs/' + doc.id);
    setDoc(fresh);
    flash('Versi terbaru dimuat.');
  }

  if (!booted) return <BootSkeleton />;

  if (!me) {
    return (
      <>
        <Auth register={register} setRegister={setRegister} onSubmit={authenticate} />
        <Notice text={notice} />
      </>
    );
  }

  const left = Math.max(0, me.limit - me.used);

  return (
    <>
      <a className="skip" href="#main">
        Lewati ke konten
      </a>
      <div className="shell">
        <aside>
          <Brand />
          <button className="account-trigger" type="button" aria-label="Buka menu akun" aria-haspopup="dialog" onClick={() => setAccountOpen(true)}>
            <Icon name="person-circle" />
          </button>
          <span className="quota-mini" title={`${me.used} dari ${me.limit} halaman terpakai`}>
            <b>{left}</b> hlm
          </span>
          <nav aria-label="Ruang kerja">
            {Object.entries(VIEWS).map(([id, meta], index, list) => (
              <span key={id} className="nav-slot">
                {index === 0 || list[index - 1][1].group !== meta.group ? (
                  <span className="nav-label" aria-hidden="true">
                    {meta.group}
                  </span>
                ) : null}
                <button
                  className={view === id ? 'active' : undefined}
                  aria-current={view === id ? 'page' : 'false'}
                  onClick={() => switchView(id)}
                >
                  <Icon name={meta.icon} />
                  <span>{meta.label}</span>
                </button>
              </span>
            ))}
          </nav>
          <div className="navfoot">
            <button onClick={logout}>
              <Icon name="box-arrow-right" />
              Keluar
            </button>
          </div>
        </aside>

        <main className="page" id="main">
          <header className="top">
            <span>Ruang kerja / {VIEWS[view].label}</span>
            <span className="top-right">
              <span className="quota-chip" title={`${me.used} dari ${me.limit} halaman terpakai`}>
                <Icon name="layers" />
                <b>{left}</b> halaman tersisa
                <Meter used={me.used} limit={me.limit} full={left <= 0} />
              </span>
              <span>
                {me.email} · {me.plan}
              </span>
            </span>
          </header>

          {doc ? (
            <Review
              me={me}
              view={view}
              doc={doc}
              onDocSaved={setDoc}
              dirty={dirty}
              setDirty={setDirty}
              refresh={refresh}
              flash={flash}
              onBack={back}
              onRetry={retry}
              onConflict={() => setConflict(true)}
              apiRef={apiRef}
            />
          ) : view === 'billing' ? (
            <Billing me={me} flash={flash} />
          ) : (
            <Workspace
              me={me}
              docs={docs}
              view={view}
              statusFilter={statusFilter}
              setStatusFilter={setStatusFilter}
              typeFilter={typeFilter}
              setTypeFilter={setTypeFilter}
              picked={picked}
              setPicked={setPicked}
              previews={previews}
              setPreviews={setPreviews}
              pickedDocs={pickedDocs}
              setPickedDocs={setPickedDocs}
              onScan={scan}
              onOpen={openDoc}
              refresh={refresh}
              flash={flash}
            />
          )}
        </main>
      </div>

      <Sheet id="account-sheet" open={accountOpen} onClose={() => setAccountOpen(false)} title="Akun">
        <p>{me.email}</p>
        <button
          onClick={() => {
            setAccountOpen(false);
            switchView('billing');
          }}
        >
          <Icon name="credit-card" /> Langganan{' '}
          <small>
            {me.plan} · {me.used}/{me.limit}
          </small>
        </button>
        <button onClick={logout}>
          <Icon name="box-arrow-right" /> Keluar
        </button>
      </Sheet>

      <Sheet id="conflict-sheet" open={conflict} onClose={() => setConflict(false)} title="Dokumen berubah">
        <p>Dokumen ini diubah di tab atau perangkat lain, jadi versi di layar sudah tidak terbaru.</p>
        <p className="muted-line">Muat ulang untuk memakai versi terbaru, atau salin perubahan Anda dulu sebelum memuat ulang.</p>
        <div className="actions">
          <button type="button" className="btn btn-primary" onClick={reloadDoc}>
            Muat ulang
          </button>
          <button type="button" className="btn btn-light" onClick={copyChanges}>
            Salin perubahan
          </button>
        </div>
      </Sheet>

      <Notice text={notice} />
    </>
  );
}

function Notice({ text }) {
  return (
    <div id="notice" role="status" aria-live="polite">
      {text}
    </div>
  );
}

function BootSkeleton() {
  return (
    <div className="boot" aria-hidden="true">
      <aside>
        <div className="bar w2" style={{ height: 34 }} />
        <div className="bar w3" style={{ marginTop: 28 }} />
        <div className="bar w1" />
        <div className="bar w2" />
      </aside>
      <main>
        <div className="bar w1" style={{ maxWidth: 220 }} />
        <div className="bar w2" style={{ maxWidth: 340, marginBottom: 28 }} />
        <div className="panel" />
        <div className="panel tall" />
      </main>
    </div>
  );
}
