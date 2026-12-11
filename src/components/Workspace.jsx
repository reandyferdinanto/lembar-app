'use client';

import { useEffect, useRef, useState } from 'react';
import { api, saveBlob, fontPref } from '@/src/lib/api';
import {
  baseName,
  bytes,
  FILTERS,
  fileKey,
  formatFor,
  kindOf,
  matchesFilter,
  needsAttention,
  shortDate,
  TYPES,
  TYPE_KEYS,
  VIEWS,
  viewKind,
  isReady,
} from '@/src/lib/lembar';
import { Icon, Meter, Pill, TypeTag, ShelfNote } from './ui';

export default function Workspace({
  me,
  docs,
  view,
  statusFilter,
  setStatusFilter,
  typeFilter,
  setTypeFilter,
  picked,
  setPicked,
  previews,
  setPreviews,
  pickedDocs,
  setPickedDocs,
  onScan,
  onOpen,
  refresh,
  flash,
}) {
  const [uploadType, setUploadType] = useState('auto');
  const [vision, setVision] = useState(false);
  const visionTouched = useRef(false);
  const pdfMode = viewKind(view) === 'pdf';
  // Bila penyedia AI sudah dikonfigurasi, pembacaan AI langsung dipilih agar
  // hasil pertama lebih akurat; pengguna tetap bisa mematikannya per unggahan.
  // PDF Editor selalu memakai OCR lokal: hasil AI Vision tidak menyimpan posisi
  // teks, sehingga tidak bisa digeser di kanvas.
  useEffect(() => {
    if (pdfMode) setVision(false);
    else if (me.vision && !visionTouched.current) setVision(true);
  }, [me.vision, pdfMode]);
  const [scanning, setScanning] = useState(false);
  const [downloading, setDownloading] = useState(null);
  const [zipBusy, setZipBusy] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  const scoped = docs.filter((d) => kindOf(d) === viewKind(view)).filter((d) => typeFilter === 'all' || d.menu === typeFilter);
  const visible = scoped.filter((d) => matchesFilter(statusFilter, d));
  const ready = visible.filter((d) => isReady(d.status));
  const todo = scoped.filter(needsAttention).length;
  const used = me.used;
  const limit = me.limit;
  const left = Math.max(0, limit - used);
  const full = left <= 0;

  function pickFiles(fileList) {
    const files = [...fileList];
    setPicked(files);
    const initial = files.map((f) => ({
      key: fileKey(f),
      name: f.name,
      size: f.size,
      status: 'loading',
      pages: [],
      total: 0,
      limit: 0,
      error: '',
    }));
    setPreviews(initial);
    files.forEach(async (file) => {
      const form = new FormData();
      form.append('file', file);
      try {
        const res = await api('preview', 'POST', form);
        setPreviews((list) =>
          list.map((entry) =>
            entry.key === fileKey(file)
              ? { ...entry, total: res.total || 0, limit: res.limit || 0, pages: res.pages || [], status: res.over ? 'limit' : 'ready' }
              : entry,
          ),
        );
      } catch (err) {
        setPreviews((list) => list.map((entry) => (entry.key === fileKey(file) ? { ...entry, status: 'error', error: err.message } : entry)));
      }
    });
  }

  async function submit(event) {
    event.preventDefault();
    if (!picked.length) {
      flash('Pilih berkas dulu.');
      return;
    }
    const big = picked.find((f) => f.size > 15 * 1024 * 1024);
    if (big) {
      flash(big.name + ' melebihi 15 MB.');
      return;
    }
    // Batas halaman sudah diketahui dari pratinjau, jadi jangan tunggu server
    // menolak setelah mengunggah.
    const over = previews.find((p) => p.status === 'limit');
    if (over) {
      flash(`${over.name} memiliki ${over.total} halaman. Maksimal ${over.limit} halaman per dokumen.`);
      return;
    }
    setScanning(true);
    try {
      await onScan(picked, { menu: uploadType, vision: me.vision && vision && !pdfMode, kind: viewKind(view) });
      setPicked([]);
      setPreviews([]);
    } finally {
      setScanning(false);
    }
  }

  async function download(row, format, layout) {
    const key = row.id + ':' + format;
    setDownloading(key);
    try {
      const query = new URLSearchParams();
      if (['docx', 'xlsx', 'pdf'].includes(format)) query.set('layout', layout || 'editable');
      if (format !== 'pdf') query.set('font', fontPref());
      const response = await fetch(`/api/docs/${row.id}/export/${format}?${query}`);
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || 'Ekspor gagal.');
      }
      const suffix = format === 'pdf' && layout === 'positioned' ? ' - hasil edit' : '';
      saveBlob(await response.blob(), baseName(row.name) + suffix + '.' + format);
      flash(row.name + ' diunduh.');
    } catch (err) {
      flash(err.message);
    } finally {
      setDownloading(null);
    }
  }

  async function downloadZip() {
    const ids = [...pickedDocs].filter((id) => docs.some((d) => d.id === id));
    if (!ids.length) {
      flash('Pilih dokumen yang siap diunduh.');
      return;
    }
    setZipBusy(true);
    try {
      const response = await fetch('/api/docs/export.zip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || 'Ekspor gagal.');
      }
      saveBlob(await response.blob(), 'lembar-' + new Date().toISOString().slice(0, 10) + '.zip');
      flash(`${ids.length} dokumen diunduh sebagai ZIP.`);
      setPickedDocs(new Set());
      await refresh();
    } catch (err) {
      flash(err.message);
    } finally {
      setZipBusy(false);
    }
  }

  const pickedReady = ready.filter((d) => pickedDocs.has(d.id)).length;

  return (
    <>
      <section className="headline is-tight">
        <h1>{VIEWS[view].label}</h1>
        <p>{VIEWS[view].desc}</p>
      </section>

      {todo && !pdfMode ? (
        <div className="attention">
          <span>
            <Icon name="exclamation-triangle" />
            <b>{todo}</b> dokumen perlu diperiksa
          </span>
          <button type="button" className="btn btn-light" onClick={() => setStatusFilter('review')}>
            Lihat yang perlu diperiksa
          </button>
        </div>
      ) : null}

      <div className="workbench">
        <div className="workbench-side">
          <form className="card pad" id="scan" onSubmit={submit}>
          <div className="rowline">
            <h2>{pdfMode ? 'Unggah PDF atau foto' : 'Pindai dokumen'}</h2>
            <span className="muted-line">{me.vision ? 'AI Vision aktif' : 'OCR lokal'}</span>
          </div>

          <label
            className={'drop' + (picked.length ? ' has-file' : '') + (dragOver ? ' is-over' : '')}
            onDragOver={(event) => {
              event.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) setDragOver(false);
            }}
            onDrop={(event) => {
              event.preventDefault();
              setDragOver(false);
              if (event.dataTransfer.files && event.dataTransfer.files.length) pickFiles(event.dataTransfer.files);
            }}
          >
            <input
              className="file-input"
              type="file"
              multiple
              accept=".pdf,.jpg,.jpeg,.png"
              onChange={(event) => {
                if (event.target.files && event.target.files.length) pickFiles(event.target.files);
              }}
            />
            <span className="drop-body">
              <span className="drop-icon">
                <Icon name="cloud-arrow-up" />
              </span>
              <span className="drop-title">
                {picked.length ? `${picked.length} berkas siap dibaca` : 'Tarik berkas ke sini atau klik untuk memilih'}
              </span>
              <span className="drop-sub">
                {picked.length ? 'Klik untuk menambah atau mengganti berkas' : 'PDF, JPG, atau PNG · maksimal 15 MB · 20 halaman'}
              </span>
            </span>
          </label>

          <div className="file-previews" hidden={!previews.length}>
            {previews.map((p, i) => (
              <PreviewCard
                key={p.key}
                preview={p}
                index={i}
                onRemove={() => {
                  setPicked((list) => list.filter((_, index) => index !== i));
                  setPreviews((list) => list.filter((entry) => entry.key !== p.key));
                }}
              />
            ))}
          </div>

          <details className="opts">
            <summary>
              <Icon name="funnel" />
              <span className="opts-name">Opsi</span>
              <span>
                {pdfMode
                  ? 'OCR lokal · simpan PDF'
                  : `Jenis: ${uploadType === 'auto' ? 'Deteksi otomatis' : TYPES[uploadType].label} · ${me.vision ? 'AI opsional' : 'OCR lokal'}`}
              </span>
            </summary>
            {pdfMode ? null : (
              <label className="field">
                <span>Jenis dokumen</span>
                <select className="form-control" value={uploadType} onChange={(event) => setUploadType(event.target.value)}>
                  <option value="auto">Deteksi otomatis</option>
                  {TYPE_KEYS.map((key) => (
                    <option key={key} value={key}>
                      {TYPES[key].label}
                    </option>
                  ))}
                </select>
                <small>Pilih “Deteksi otomatis” bila tidak yakin; jenis ditentukan setelah teks terbaca.</small>
              </label>
            )}
            <label className="check">
              <input
                type="checkbox"
                name="vision"
                disabled={!me.vision || pdfMode}
                checked={pdfMode ? false : vision}
                onChange={(event) => {
                  visionTouched.current = true;
                  setVision(event.target.checked);
                }}
              />
              <span>
                {pdfMode ? (
                  <>
                    <b>PDF Editor memakai OCR lokal.</b> AI Vision tidak menyimpan posisi baris, jadi hasilnya tidak bisa
                    digeser di kanvas.
                  </>
                ) : me.vision ? (
                  <>
                    <b>Baca dengan AI Vision.</b> Halaman dikirim ke penyedia AI, lebih baik untuk tabel dan foto miring.
                  </>
                ) : (
                  <>
                    <b>AI Vision belum aktif.</b> Pemindaian berjalan lokal di server ini.
                  </>
                )}
              </span>
            </label>
          </details>

          <div className="quota-line">
            <span>
              <b>{used}</b>/<b>{limit}</b> halaman terpakai{me.plan === 'Pro' ? ' bulan ini' : ''}
            </span>
            <span>{full ? 'Kuota habis' : `${left} tersisa`}</span>
          </div>
          <Meter used={used} limit={limit} full={full} />
          {full ? (
            <p className="quota-warn">
              <Icon name="exclamation-triangle" />
              <span>
                Kuota habis. Menghapus dokumen tidak mengembalikan kuota.{' '}
                {me.billing ? 'Buka langganan untuk menambah kuota.' : 'Hubungi admin untuk menambah kuota.'}
              </span>
            </p>
          ) : null}

          <div className="actions">
            <button className="btn btn-primary" type="submit" disabled={scanning}>
              <Icon name="search" />
              {scanning ? 'Mengunggah…' : picked.length > 1 ? `Scan ${picked.length} berkas` : 'Scan'}
            </button>
          </div>
        </form>

          <details className="card pad guide">
            <summary>
              <span>
                <Icon name="info-circle" />
                Panduan &amp; jenis dokumen
              </span>
              <Icon name="chevron-down" />
            </summary>
            <div className="guide-body">
              <Shelf me={me} uploadType={uploadType} pdfMode={pdfMode} />
            </div>
          </details>
        </div>

        <section className="card pad workbench-main">
          <div className="rowline">
            <div>
              <h2>{pdfMode ? 'Dokumen PDF' : 'Dokumen'}</h2>
              <p className="muted-line">
                {visible.length} dari {scoped.length} dokumen
              </p>
            </div>
            {pdfMode ? null : (
              <label className="inline-field">
                <span className="sr-only">Saring jenis dokumen</span>
                <select className="form-control compact" value={typeFilter} onChange={(event) => setTypeFilter(event.target.value)}>
                  <option value="all">Semua jenis</option>
                  {TYPE_KEYS.map((key) => (
                    <option key={key} value={key}>
                      {TYPES[key].label}
                    </option>
                  ))}
                </select>
              </label>
            )}
        </div>

        {ready.length ? (
          <div className="bulk">
            <span>
              <b>{pickedReady}</b> dari {ready.length} siap diunduh
            </span>
            <button
              type="button"
              className="btn btn-light"
              onClick={() => {
                const all = ready.every((d) => pickedDocs.has(d.id));
                setPickedDocs(all ? new Set() : new Set(ready.map((d) => d.id)));
              }}
            >
              {pickedReady === ready.length ? 'Batalkan pilihan' : 'Pilih semua yang siap'}
            </button>
            <button
              type="button"
              className={'btn btn-primary' + (zipBusy ? ' is-loading' : '')}
              disabled={!pickedReady || zipBusy}
              onClick={downloadZip}
            >
              <Icon name="download" />
              {zipBusy ? 'Menyiapkan…' : 'Unduh ZIP'}
            </button>
          </div>
        ) : null}

        <div className="filters" role="group" aria-label="Saring status">
          {FILTERS.map(([key, label]) => (
            <button key={key} type="button" aria-pressed={statusFilter === key} onClick={() => setStatusFilter(key)}>
              {label}
              <span>{scoped.filter((d) => matchesFilter(key, d)).length}</span>
            </button>
          ))}
        </div>

        <DocList
          items={visible}
          scoped={scoped}
          pdfMode={pdfMode}
          me={me}
          statusFilter={statusFilter}
          setStatusFilter={setStatusFilter}
          typeFilter={typeFilter}
          setTypeFilter={setTypeFilter}
          pickedDocs={pickedDocs}
          setPickedDocs={setPickedDocs}
          downloading={downloading}
          onDownload={download}
          onOpen={onOpen}
        />
        </section>
      </div>
    </>
  );
}

function DocList({ items, scoped, pdfMode, me, statusFilter, setStatusFilter, typeFilter, setTypeFilter, pickedDocs, setPickedDocs, downloading, onDownload, onOpen }) {
  if (!items.length) {
    if (statusFilter !== 'all') {
      const label = (FILTERS.find(([key]) => key === statusFilter) || [])[1] || 'ini';
      return (
        <div className="empty">
          <Icon name="search" />
          <b>Tidak ada dokumen berstatus “{label}”</b>
          <span>Coba pilih status lain, atau tampilkan semua dokumen.</span>
          <button type="button" className="btn btn-light" onClick={() => setStatusFilter('all')}>
            Tampilkan semua
          </button>
        </div>
      );
    }
    if (!pdfMode && typeFilter !== 'all') {
      return (
        <div className="empty">
          <Icon name="funnel" />
          <b>Tidak ada dokumen jenis {TYPES[typeFilter].label}</b>
          <span>Pilih “Semua jenis” untuk melihat dokumen lain.</span>
          <button type="button" className="btn btn-light" onClick={() => setTypeFilter('all')}>
            Semua jenis
          </button>
        </div>
      );
    }
    if (pdfMode) {
      return (
        <div className="empty">
          <Icon name="file-earmark-pdf" />
          <b>Belum ada PDF yang diedit</b>
          <span>Unggah PDF atau foto lewat formulir di atas. Setelah terbaca, klik baris teks untuk memperbaikinya.</span>
        </div>
      );
    }
    return (
      <div className="empty">
        <Icon name="inbox" />
        <b>Belum ada dokumen</b>
        <span>Unggah PDF atau foto lewat formulir di atas untuk memulai.</span>
      </div>
    );
  }

  return (
    <div className="table-responsive" id="doclist">
      <table className={'table' + (pdfMode ? ' is-pdf' : '')}>
        <thead>
          <tr>
            <th>
              <span className="sr-only">Pilih</span>
            </th>
            <th>Dokumen</th>
            <th>Jenis</th>
            <th>Status</th>
            <th>Halaman</th>
            <th>Tanggal</th>
            <th>
              <span className="sr-only">Aksi</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {items.map((d) => {
            const doc = kindOf(d) === 'pdf';
            const format = doc ? 'pdf' : formatFor(me, d.menu);
            const layout = doc ? 'positioned' : 'editable';
            const ready = isReady(d.status);
            const picked = pickedDocs.has(d.id);
            const busyKey = d.id + ':' + format;
            return (
              <tr key={d.id} className={picked ? 'is-picked' : undefined}>
                <td className="cell-pick">
                  <input
                    type="checkbox"
                    aria-label={`Pilih ${d.name}`}
                    checked={picked}
                    disabled={!ready}
                    onChange={(event) =>
                      setPickedDocs((set) => {
                        const next = new Set(set);
                        if (event.target.checked) next.add(d.id);
                        else next.delete(d.id);
                        return next;
                      })
                    }
                  />
                </td>
                <td className="cell-name">
                  <div className="doc-main">
                    <span className="docname">
                      <Icon name={/\.pdf$/i.test(d.name) ? 'file-earmark-pdf' : 'file-earmark-image'} />
                      <button className="linkbtn" type="button" onClick={() => onOpen(d.id)}>
                        {d.name}
                      </button>
                    </span>
                    {d.summary ? <span className="doc-summary">{d.summary}</span> : null}
                  </div>
                </td>
                <td className="cell-type">
                  {doc ? (
                    <span className="type-tag">
                      <Icon name="file-earmark-pdf" />
                      PDF Editor
                    </span>
                  ) : (
                    <TypeTag menu={d.menu} />
                  )}
                </td>
                <td className="cell-status">
                  <Pill status={d.status} />
                </td>
                <td className="cell-pages num">{d.pages} hlm</td>
                <td className="cell-date num">{shortDate(d.created)}</td>
                <td className="cell-actions">
                  {ready ? (
                    <button
                      type="button"
                      className={'btn btn-primary' + (downloading === busyKey ? ' is-loading' : '')}
                      disabled={downloading === busyKey}
                      aria-label={`Unduh ${d.name} sebagai ${doc ? 'PDF hasil edit' : format.toUpperCase()}`}
                      onClick={() => onDownload(d, format, layout)}
                    >
                      <Icon name="download" />
                      <span>{downloading === busyKey ? 'Menyiapkan…' : format.toUpperCase()}</span>
                    </button>
                  ) : null}
                  <button type="button" className="linkbtn" onClick={() => onOpen(d.id)}>
                    {doc ? 'Edit' : 'Periksa'}
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function PreviewCard({ preview, onRemove }) {
  return (
    <div className={'preview-card' + (preview.status === 'limit' ? ' is-limit' : preview.status === 'error' ? ' is-error' : '')}>
      <div className="preview-head">
        <Icon name="file-earmark" />
        <span className="preview-name">{preview.name}</span>
        {preview.size ? <small className="preview-size">{bytes(preview.size)}</small> : null}
        {preview.status === 'ready' ? <span className="tag">{preview.total} halaman</span> : null}
        <button type="button" className="preview-remove" aria-label={`Buang ${preview.name}`} onClick={onRemove}>
          <Icon name="x-lg" />
        </button>
      </div>
      {preview.status === 'limit' ? (
        <p className="preview-note">
          <Icon name="exclamation-triangle" />
          <span>
            {preview.total} halaman. Maksimal {preview.limit} halaman per dokumen, jadi berkas ini belum bisa dipindai.
          </span>
        </p>
      ) : preview.status === 'error' ? (
        <p className="preview-note">
          <Icon name="exclamation-triangle" />
          <span>{preview.error}</span>
        </p>
      ) : preview.status === 'loading' ? (
        <>
          <div className="preview-strip" aria-busy="true" aria-label={`Menyiapkan pratinjau ${preview.name}`}>
            {[0, 1, 2].map((i) => (
              <span key={i} className="pshot is-skeleton" aria-hidden="true" />
            ))}
          </div>
          <p className="preview-note" role="status">
            <Icon name="hourglass-split" />
            <span>Menyiapkan pratinjau halaman…</span>
          </p>
        </>
      ) : (
        <>
          <div className="preview-strip" role="list" aria-label={`Pratinjau ${preview.name}`}>
            {preview.pages.map((page) => (
              <span key={page.page} role="listitem">
                <figure className="pshot">
                  <img src={'data:image/jpeg;base64,' + page.thumb} alt={`Halaman ${page.page} dari ${preview.name}`} />
                  <figcaption>{page.page}</figcaption>
                </figure>
              </span>
            ))}
          </div>
          <p className="preview-note">
            <Icon name="info-circle" />
            <span>
              Pratinjau dari berkas yang dipilih. Tekan <b>Scan</b> untuk membaca teksnya.
            </span>
          </p>
        </>
      )}
    </div>
  );
}

function Shelf({ me, uploadType, pdfMode }) {
  if (pdfMode) {
    return (
      <>
        <h2>
          <Icon name="pencil-square" />
          Cara kerja PDF Editor
        </h2>
        <p className="muted">Halaman asli tetap utuh. Lembar hanya mengganti tulisan yang Anda koreksi.</p>
        <ul className="checklist" style={{ gridTemplateColumns: '1fr' }}>
          <li>
            <Icon name="check2" />
            <span>
              Unggah PDF atau foto, lalu tekan <b>Scan</b>.
            </span>
          </li>
          <li>
            <Icon name="check2" />
            <span>Klik satu baris teks untuk mengetik, atau tarik kotaknya untuk memindahkan.</span>
          </li>
          <li>
            <Icon name="check2" />
            <span>Kotak memanjang ke kanan, jadi kalimat yang lebih panjang tidak terpotong.</span>
          </li>
          <li>
            <Icon name="check2" />
            <span>Unduh PDF: posisi, ukuran halaman, tabel, dan grafik tidak berubah.</span>
          </li>
        </ul>
        <ShelfNote>Teks yang tidak terbaca tetap ditulis seadanya. Periksa angka dan ejaan sebelum dipakai.</ShelfNote>
      </>
    );
  }

  if (uploadType !== 'auto') {
    return (
      <>
        <h2>
          <Icon name="list-check" />
          Yang perlu dicocokkan
        </h2>
        <p className="muted">{TYPES[uploadType].note}</p>
        <ul className="checklist">
          {(me.menus[uploadType] || []).map((item, i) => (
            <li key={i}>
              <Icon name="check2" />
              <span>{item}</span>
            </li>
          ))}
        </ul>
        <ShelfNote>Hasil OCR bisa salah pada angka dan ejaan. Buka dokumen setelah dipindai untuk membandingkan dengan aslinya.</ShelfNote>
      </>
    );
  }

  return (
    <>
      <h2>
        <Icon name="list-check" />
        Jenis dikenali otomatis
      </h2>
      <p className="muted">Setelah teks terbaca, Lembar menandai dokumen sebagai salah satu jenis berikut. Anda bisa mengubahnya nanti.</p>
      <ul className="type-list">
        {TYPE_KEYS.map((key) => (
          <li key={key}>
            <Icon name={TYPES[key].icon} />
            <span>
              <b>{TYPES[key].label}</b>
              <small>{(me.menus[key] || []).slice(0, 4).join(', ')}</small>
            </span>
          </li>
        ))}
      </ul>
      <ShelfNote>Tidak yakin? Biarkan “Deteksi otomatis” dan periksa hasilnya di halaman dokumen.</ShelfNote>
    </>
  );
}
