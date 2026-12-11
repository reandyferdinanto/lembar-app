'use client';

import { useEffect, useRef, useState } from 'react';
import { api, fontHelp, FONT_OPTIONS, LAYOUT_HELP, saveBlob, setFontPref } from '@/src/lib/api';
import {
  baseName,
  hasGeometry,
  isBusy,
  pagePayload,
  shortDate,
  TYPES,
  TYPE_KEYS,
  VIEWS,
  kindOf,
} from '@/src/lib/lembar';
import CanvasEditor from './CanvasEditor';
import { Checklist, FontPanel, Icon, Pill, Summary } from './ui';

export default function Review({ me, view, doc, onDocSaved, dirty, setDirty, refresh, flash, onBack, onRetry, onConflict, apiRef }) {
  const pdf = kindOf(doc) === 'pdf';
  const busy = isBusy(doc.status);
  const ready = Array.isArray(doc.result && doc.result.pages);
  const approved = doc.status === 'approved';
  const autoOk = approved && Boolean(doc.result && doc.result.auto);
  const warnings = doc.result && Array.isArray(doc.result.warnings) ? doc.result.warnings.filter(Boolean) : [];
  const [exporting, setExporting] = useState(null);

  // Alur editor sama di semua ukuran layar: kanvas adalah mode utama, dan daftar
  // baris tetap tersedia sebagai mode alternatif untuk mengetik cepat di ponsel.
  const [listMode, setListMode] = useState(false);
  const canCanvas = ready && hasGeometry(doc);
  const canvas = canCanvas && !listMode;

  // Pintasan simpan untuk mode daftar (kanvas punya penangan sendiri).
  useEffect(() => {
    if (canvas) return undefined;
    const onKey = (event) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      if (event.key.toLowerCase() !== 's') return;
      event.preventDefault();
      save().then((ok) => {
        if (ok) flash('Koreksi tersimpan.');
      });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });


  /** Menyimpan koreksi: kanvas memakai simpan sendiri, daftar mengirim blok/items. */
  async function save(approve = false) {
    if (apiRef && apiRef.current) return apiRef.current.save(approve);
    try {
      // Halaman dengan `items` disimpan lewat jalur berposisi; halaman tanpa
      // koordinat (mis. hasil AI Vision) tetap boleh dikirim sebagai blok.
      const pages = doc.result.pages.map((p) =>
        pdf && Array.isArray(p.items) && p.items.length ? pagePayload(p) : { page: p.page, blocks: p.blocks },
      );
      const res = await api('docs/' + doc.id, 'PUT', { pages, approve, rev: doc.rev });
      const fresh = await api('docs/' + doc.id);
      if (res.status) fresh.status = res.status;
      onDocSaved(fresh);
      setDirty(false);
      await refresh();
      return true;
    } catch (err) {
      if (/diubah/i.test(err.message)) onConflict();
      else flash(err.message);
      return false;
    }
  }

  /** Pindah mode setelah koreksi mode sebelumnya benar-benar tersimpan. */
  async function switchMode(next) {
    if (next === listMode) return;
    if (dirty) {
      const ok = await save();
      if (ok === false) return;
    }
    setListMode(next);
  }

  async function exportFile(format, layout, font) {
    if (dirty) {
      const saved = await save();
      if (saved === false) {
        flash('Koreksi belum tersimpan, jadi berkas belum dibuat. Periksa pesan lalu coba lagi.');
        return;
      }
    }
    setExporting(format);
    try {
      const query = new URLSearchParams();
      if (layout) query.set('layout', layout);
      if (font) query.set('font', font);
      const response = await fetch(`/api/docs/${doc.id}/export/${format}?${query}`);
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || 'Ekspor gagal.');
      }
      const suffix = layout === 'positioned' ? (format === 'pdf' ? ' - hasil edit' : ' - pertahankan posisi') : layout === 'original' ? ' - halaman sebagai gambar' : '';
      saveBlob(await response.blob(), baseName(doc.name) + suffix + '.' + format);
      const name = format === 'docx' ? 'Word' : format === 'xlsx' ? 'Excel' : format === 'pdf' ? 'PDF' : format.toUpperCase();
      flash(`${name} selesai disiapkan dan sedang diunduh.`);
    } catch (err) {
      flash(err.message);
    } finally {
      setExporting(null);
    }
  }

  const meta = (
    <div className="meta">
      <Pill status={doc.status} />
      {pdf ? null : (
        <span className="type-select">
          <label className="sr-only" htmlFor="doc-type">
            Jenis dokumen
          </label>
          <select
            id="doc-type"
            className="form-control compact"
            value={doc.menu}
            disabled={busy}
            onChange={async (event) => {
              const menu = event.target.value;
              try {
                await api('docs/' + doc.id, 'PATCH', { menu, rev: doc.rev });
                const fresh = await api('docs/' + doc.id);
                onDocSaved(fresh);
                await refresh();
                flash('Jenis dokumen diperbarui.');
              } catch (err) {
                flash(err.message);
                event.target.value = doc.menu;
              }
            }}
          >
            {TYPES[doc.menu] ? null : (
              <option value="" disabled>
                Jenis belum ditentukan
              </option>
            )}
            {TYPE_KEYS.map((key) => (
              <option key={key} value={key}>
                {TYPES[key].label}
              </option>
            ))}
          </select>
        </span>
      )}
      <span>{doc.pages} halaman</span>
      <span>{shortDate(doc.created)}</span>
    </div>
  );

  const back = (
    <button type="button" className="linkbtn backlink" onClick={onBack}>
      <Icon name="chevron-left" />
      Kembali ke {VIEWS[view].label}
    </button>
  );

  async function reprocess() {
    const message =
      (pdf ? 'Scan ulang dokumen ini?' : 'Baca ulang dokumen ini?') +
      ' Koreksi manual akan diganti dengan hasil pembacaan baru.';
    if (!window.confirm(message)) return;
    setDirty(false);
    await api('docs/' + doc.id + '/reprocess', 'POST');
    onRetry();
    flash(pdf ? 'Dokumen masuk antrean scan ulang.' : 'Dokumen masuk antrean pembacaan ulang.');
  }

  async function remove() {
    if (!window.confirm('Hapus dokumen ini beserta hasil pindainya?')) return;
    await api('docs/' + doc.id, 'DELETE');
    setDirty(false);
    onBack();
  }

  const dangerZone = (
    <div className="danger-zone">
      <button type="button" className="linkbtn" onClick={remove}>
        <Icon name="trash" />
        Hapus dokumen ini
      </button>
    </div>
  );

  const approveButton =
    autoOk ? (
      <span className="auto-ok">
        <Icon name="check2-circle" />
        Disetujui otomatis
      </span>
    ) : (
      <button
        className="btn btn-primary"
        type="button"
        disabled={approved}
        onClick={async () => {
          const ok = await save(true);
          if (ok) flash('Dokumen ditandai selesai.');
        }}
      >
        <Icon name="check2-circle" />
        {approved ? 'Sudah selesai' : 'Tandai selesai'}
      </button>
    );

  const saveButton = (
    <button
      className="btn btn-light"
      type="button"
      onClick={async () => {
        const ok = await save();
        if (ok) flash('Koreksi tersimpan.');
      }}
    >
      <Icon name="save" />
      {pdf ? 'Simpan' : 'Simpan koreksi'}
    </button>
  );

  const primaryFormat = pdf ? 'pdf' : (me.formats && me.formats[doc.menu]) || 'xlsx';
  const primaryBusy = exporting === primaryFormat;

  async function downloadPrimary() {
    await exportFile(primaryFormat, pdf ? 'positioned' : 'editable', pdf ? '' : undefined);
  }

  const downloadButton = (
    <button
      type="button"
      className={'btn btn-primary' + (primaryBusy ? ' is-loading' : '')}
      disabled={primaryBusy}
      onClick={downloadPrimary}
    >
      <Icon name="download" />
      {primaryBusy ? 'Menyiapkan…' : pdf ? 'Unduh PDF' : 'Unduh ' + primaryFormat.toUpperCase()}
    </button>
  );

  /* ------------------------------ bukan siap ----------------------------- */

  if (busy) {
    return (
      <>
        <section className="headline">
          {back}
          <h1 className="doc-title">{doc.name}</h1>
          {meta}
        </section>
        <section className="card pad">
          <div className="rowline">
            <h2>{pdf ? 'Sedang memindai dokumen' : 'Sedang membaca dokumen'}</h2>
            <a className="linkbtn" href={'/api/docs/' + doc.id + '/source'} target="_blank" rel="noopener">
              Dokumen asli <Icon name="box-arrow-up-right" />
            </a>
          </div>
          <ScanProgress kind={pdf ? 'pdf' : 'extract'} status={doc.status} total={doc.pages} done={doc.progress} />
          {dangerZone}
        </section>
      </>
    );
  }

  if (!ready) {
    return (
      <>
        <section className="headline">
          {back}
          <h1 className="doc-title">{doc.name}</h1>
          {meta}
        </section>
        <section className="card pad">
          <div className="rowline">
            <h2>Dokumen gagal dibaca</h2>
            <a className="linkbtn" href={'/api/docs/' + doc.id + '/source'} target="_blank" rel="noopener">
              Dokumen asli <Icon name="box-arrow-up-right" />
            </a>
          </div>
          <div className="error-block">
            <Icon name="exclamation-triangle" />
            <h3>Tidak ada teks yang terbaca</h3>
            <p>{doc.result?.error || 'Coba foto yang lebih terang dan tajam, atau unggah PDF asli.'}</p>
            <div className="actions" style={{ margin: 0 }}>
              <button className="btn btn-primary" type="button" onClick={reprocess}>
                <Icon name="arrow-repeat" />
                Coba {pdf ? 'scan' : 'baca'} ulang
              </button>
              <button className="btn btn-light" type="button" onClick={onRetry}>
                <Icon name="arrow-clockwise" />
                Unggah ulang
              </button>
            </div>
          </div>
          {dangerZone}
        </section>
      </>
    );
  }

  /* -------------------------------- siap -------------------------------- */

  const sidebar = pdf ? (
    <>
      <section className="card pad">
        <PdfExportCard />
      </section>
      <section className="card pad side-actions">
        <h3>Tindakan lain</h3>
        <button className="btn btn-light" type="button" onClick={reprocess}>
          <Icon name="arrow-repeat" />
          Scan ulang dokumen
        </button>
        {dangerZone}
      </section>
    </>
  ) : (
    <>
      <section className="card pad">
        <Summary menu={doc.menu} result={doc.result} />
        <FontPanel result={doc.result} />
        {warnings.length ? (
          <div className="warn-block">
            <Icon name="exclamation-triangle" />
            <div>{warnings.join(' ')}</div>
          </div>
        ) : null}
      </section>
      <section className="card pad">
        <OfficeExport
          me={me}
          doc={doc}
          ready={ready}
          recommended={null}
          exporting={exporting}
          onExport={exportFile}
          flash={flash}
        />
      </section>
      <section className="card pad side-actions">
        <h3>Tindakan lain</h3>
        <button className="btn btn-light" type="button" onClick={reprocess}>
          <Icon name="arrow-repeat" />
          Baca ulang dokumen
        </button>
        {dangerZone}
      </section>
    </>
  );

  return (
    <>
      <section className="headline doc-headline">
        {back}
        <div className="doc-head">
          <div className="doc-head-main">
            <h1 className="doc-title">{doc.name}</h1>
            {meta}
          </div>
          <div className="doc-actions">
            {saveButton}
            {pdf ? downloadButton : approveButton}
          </div>
        </div>
      </section>

      <div className="editor-shell">
        <section className={'card pad editor-card' + (canvas ? ' is-canvas' : '')}>
          <div className="rowline">
            <h2>{pdf ? 'Teks pada halaman' : 'Hasil pindai'}</h2>
            <a className="linkbtn ed-source" href={'/api/docs/' + doc.id + '/source'} target="_blank" rel="noopener">
              Dokumen asli <Icon name="box-arrow-up-right" />
            </a>
          </div>
          <p className="ed-hint">
            <Icon name="info-circle" />
            <span>{hint(pdf, canvas, canCanvas, doc.result.pages.some((p) => Array.isArray(p.items) && p.items.length))}</span>
          </p>

          {canCanvas ? (
            <div className="ed-modes" role="group" aria-label="Mode editor">
              <button type="button" aria-pressed={!listMode} onClick={() => switchMode(false)}>
                Kanvas
              </button>
              <button type="button" aria-pressed={listMode} onClick={() => switchMode(true)}>
                Daftar baris
              </button>
            </div>
          ) : null}

          {canvas ? (
            <CanvasEditor
              doc={doc}
              kind={kindOf(doc)}
              flash={flash}
              apiRef={apiRef}
              onBack={onBack}
              onListMode={() => switchMode(true)}
              onDirty={() => setDirty(true)}
              onClean={() => setDirty(false)}
              onSaved={onDocSaved}
              onConflict={onConflict}
            />
          ) : pdf ? (
            <PdfList doc={doc} setDirty={setDirty} onSaved={onDocSaved} />
          ) : (
            <Blocks doc={doc} setDirty={setDirty} />
          )}
        </section>

        <div className="editor-side">{sidebar}</div>
      </div>

      <div className="action-bar">
        {saveButton}
        {pdf ? downloadButton : approveButton}
      </div>
    </>
  );
}

function hint(pdf, canvas, canCanvas, anyItems) {
  if (pdf && !canvas) {
    if (!canCanvas) {
      if (!anyItems) {
        return (
          <>
            Dokumen ini tidak punya baris berposisi yang bisa digeser. Teks hasil bacanya tetap ditampilkan di daftar
            halaman; koreksi teks bisa dilakukan di menu <b>Ambil Teks</b>.
          </>
        );
      }
      return <>Dokumen ini tidak punya lapisan teks yang bisa digeser. Sunting teks lewat daftar baris di bawah.</>;
    }
    return (
      <>
        Mode daftar baris: klik satu baris, lalu ketik perbaikannya. Setiap perubahan tersimpan otomatis. Pilih{' '}
        <b>Kanvas</b> untuk menyunting langsung di atas halaman.
      </>
    );
  }
  if (!pdf) {
    return (
      <>
        Klik satu baris atau sel untuk mengubah teks. <kbd>Enter</kbd>/<kbd>Tab</kbd> pindah ke baris berikutnya,{' '}
        <kbd>Shift</kbd>+<kbd>Enter</kbd> menambah baris di kotak bergaris putus-putus, <kbd>Esc</kbd> membatalkan,{' '}
        <kbd>Ctrl</kbd>+<kbd>S</kbd> menyimpan, tahan <kbd>Spasi</kbd> untuk melihat dokumen asli.
      </>
    );
  }
  return (
    <>
      Klik atau ketuk baris untuk mengetik, tarik untuk memindah. <kbd>Enter</kbd>/<kbd>Tab</kbd> pindah baris,{' '}
      <kbd>Esc</kbd> membatalkan, <kbd>Ctrl</kbd>+<kbd>S</kbd> menyimpan.
    </>
  );
}

/**
 * Layar tunggu pemindaian. Menampilkan kemajuan yang benar-benar dilaporkan
 * server (`progress` = halaman selesai) dan waktu berjalan, bukan animasi
 * pemindai yang bergerak tanpa hubungan dengan pekerjaan sesungguhnya.
 */
function ScanProgress({ kind, status, total, done }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const start = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);

  const pages = Number(total) > 0 ? Number(total) : 0;
  const finished = pages ? Math.min(Math.max(Number(done) || 0, 0), pages) : 0;
  const queued = status === 'queued';
  const reading = Math.min(finished + 1, pages || 1);
  const label = queued
    ? 'Menunggu antrean'
    : pages
      ? `Membaca halaman ${reading} dari ${pages}`
      : 'Membaca halaman';
  const percent = pages ? Math.round((finished / pages) * 100) : 0;
  // Satu penanda per halaman selama jumlahnya masih terbaca; di atas itu bar
  // biasa lebih jujur daripada 30 garis seukuran rambut.
  const ticks = pages > 0 && pages <= 20 ? pages : 0;
  const clock = seconds < 60 ? `${seconds} detik` : `${Math.floor(seconds / 60)} mnt ${String(seconds % 60).padStart(2, '0')} dtk`;
  const steps = [
    { key: 'queue', text: 'Masuk antrean', state: queued ? 'now' : 'done' },
    {
      key: 'read',
      text: pages > 1 ? `Baca ${pages} halaman` : 'Baca halaman',
      state: queued ? 'next' : finished >= pages && pages > 0 ? 'done' : 'now',
    },
    {
      key: 'finish',
      text: kind === 'pdf' ? 'Susun halaman & buka editor' : 'Susun hasil & buka dokumen',
      state: pages > 0 && finished >= pages ? 'now' : 'next',
    },
  ];

  return (
    <div className="scan-wait">
      <div className="scan-wait-head">
        <p className="scan-wait-count">
          <span className="scan-wait-done">{pages ? finished : '—'}</span>
          <span className="scan-wait-total">{pages ? `dari ${pages} halaman` : 'dari halaman'}</span>
        </p>
        <p className="scan-wait-clock" data-visible={seconds >= 3 ? 'true' : 'false'} aria-hidden="true">
          {clock}
        </p>
      </div>

      <div
        className="scan-wait-meter"
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={pages || 100}
        aria-valuenow={pages ? finished : undefined}
        aria-valuetext={pages ? `${finished} dari ${pages} halaman` : label}
      >
        {ticks ? (
          <span className="scan-wait-ticks" aria-hidden="true">
            {Array.from({ length: ticks }, (_, i) => (
              <i key={i} data-state={i < finished ? 'done' : i === finished && !queued ? 'now' : 'next'} />
            ))}
          </span>
        ) : (
          <span className="scan-wait-track" aria-hidden="true">
            <i data-known={pages ? 'true' : 'false'} style={pages ? { width: Math.max(4, percent) + '%' } : undefined} />
          </span>
        )}
      </div>

      <p className="scan-wait-status" role="status" aria-live="polite">
        {label}
      </p>

      <ol className="scan-wait-steps">
        {steps.map((step) => (
          <li key={step.key} data-state={step.state}>
            <span className="scan-wait-mark" aria-hidden="true">
              <Icon name={step.state === 'done' ? 'check2' : step.state === 'now' ? 'hourglass-split' : 'circle'} />
            </span>
            {step.text}
          </li>
        ))}
      </ol>

      <p className="scan-wait-hint">
        <Icon name="info-circle" />
        <span>
          Boleh ditinggal; {kind === 'pdf' ? 'editor terbuka' : 'hasil muncul'} sendiri begitu selesai. Halaman diurai satu per
          satu, jadi dokumen bertabel padat butuh waktu lebih lama.
        </span>
      </p>
    </div>
  );
}

/* ------------------------- editor daftar (sempit) ------------------------ */

/**
 * Teks datar untuk halaman yang tidak menyimpan koordinat baris (hasil AI
 * Vision). Dipakai sebagai ganti daftar baris yang bisa disunting.
 */
function flatText(page) {
  return (page.blocks || [])
    .map((b) => (b.type === 'text' ? b.lines.join('\n') : [b.headers, ...b.rows].map((r) => r.join('\t')).join('\n')))
    .join('\n\n');
}

function PdfList({ doc, setDirty }) {
  useEffect(() => {
    document.querySelectorAll('textarea.list-input').forEach(autoGrow);
  }, [doc]);

  return (
    <div className="list-editor">
      {doc.result.pages.map((p, index) => {
        // Halaman hasil AI Vision tidak menyimpan koordinat, jadi `items` tidak
        // ada. Editor ini hanya bisa menggeser baris berposisi; halaman seperti
        // itu ditampilkan sebagai teks datar supaya seluruh layar tidak gagal.
        const items = Array.isArray(p.items) ? p.items : [];
        // Setelah halaman disunting, pratinjau harus memakai hasil simpan (bukan
        // halaman asli), supaya gambar dan baris teks di bawahnya tidak berbeda.
        const changed = items.some((item) => item.edited) || (p.shapes || []).length > 0;
        const thumb = changed
          ? '/api/docs/' + doc.id + '/pages/' + p.page + '/edited?rev=' + doc.rev
          : '/api/docs/' + doc.id + '/pages/' + p.page + '/thumb';
        return (
          <details key={p.page} className="list-page" open={index === 0}>
            <summary>
              <span>
                <Icon name="file-earmark-text" />
                Halaman {p.page}
              </span>
              <span className="muted-line">{items.length ? `${items.length} baris` : 'teks tanpa posisi'}</span>
            </summary>
            <div className="list-body">
              <img
                className="list-thumb"
                src={thumb}
                alt={changed ? `Pratinjau hasil edit halaman ${p.page}` : `Pratinjau halaman ${p.page}`}
                loading="lazy"
              />
              {items.length ? (
                <ol className="list-rows">
                  {items.map((item, i) => (
                    <li key={i} className="list-row">
                      <span className="list-num" aria-hidden="true">
                        {i + 1}
                      </span>
                      <textarea
                        className="form-control list-input"
                        rows={1}
                        defaultValue={item.text}
                        aria-label={`Baris ${i + 1} halaman ${p.page}`}
                        spellCheck="false"
                        onInput={(event) => {
                          autoGrow(event.target);
                          const text = event.target.value.replace(/\s+/g, ' ').trim();
                          if (item.text !== text) {
                            item.before ??= item.text;
                            item.text = text;
                            item.edited = Boolean(item.moved) || Boolean(item.styleEdited) || text !== item.before;
                            setDirty(true);
                          }
                        }}
                        onBlur={(event) => {
                          event.target.value = item.text;
                          autoGrow(event.target);
                        }}
                      />
                    </li>
                  ))}
                </ol>
              ) : (
                <div className="list-flat">
                  <p className="list-flat-note">
                    <Icon name="exclamation-triangle" />
                    <span>
                      Halaman ini dibaca tanpa posisi baris (mis. AI Vision), sehingga tidak bisa digeser atau diekspor
                      dari editor ini. Pindai ulang berkas lewat PDF Editor, atau koreksi teksnya di menu Ambil Teks.
                    </span>
                  </p>
                  <div className="list-flat-text">{flatText(p)}</div>
                </div>
              )}
            </div>
          </details>
        );
      })}
    </div>
  );
}

/* ------------------------- editor blok (ekstrak) ------------------------- */

function Blocks({ doc, setDirty }) {
  const [, force] = useState(0);
  return (
    <>
      {doc.result.pages.map((p, pageIndex) => (
        <div className="sheet" id={'page-' + p.page} key={p.page}>
          <h3>
            <Icon name="file-earmark-text" />
            Halaman {p.page} · {p.method}
          </h3>
          {(p.blocks || []).map((b, i) =>
            b.type === 'text' ? (
              <div key={i}>
                <textarea
                  className="form-control transcript"
                  aria-label={`Teks halaman ${pageIndex + 1}`}
                  defaultValue={b.lines.join('\n')}
                  onInput={(event) => {
                    autoGrow(event.target);
                    b.lines = event.target.value.split('\n');
                    setDirty(true);
                  }}
                />
                <button
                  type="button"
                  className="linkbtn"
                  onClick={() => {
                    const rows = b.lines.filter((l) => l.trim()).map((l) => l.split(/\t| {2,}|\s*\|\s*/));
                    const width = Math.max(1, ...rows.map((r) => r.length));
                    p.blocks[i] = {
                      type: 'table',
                      headers: Array.from({ length: width }, (_, j) => 'Kolom ' + (j + 1)),
                      rows: rows.map((r) => Array.from({ length: width }, (_, j) => r[j] || '')),
                    };
                    setDirty(true);
                    // Paksa gambar ulang: blok yang sama kini menjadi tabel.
                    force((x) => x + 1);
                  }}
                >
                  <Icon name="table" />
                  Ubah teks menjadi tabel
                </button>
              </div>
            ) : (
              <div key={i}>
                <p className="table-note">
                  <Icon name="table" />
                  Tabel {b.headers.length} kolom · {b.rows.length + 1} baris
                </p>
                <Scroller className="cells" label="Tabel hasil baca">
                  <table>
                    <colgroup>
                      {columnWidths(b).map((w, c) => (
                        <col key={c} style={{ width: w + '%' }} />
                      ))}
                    </colgroup>
                    <tbody>
                      {[b.headers, ...b.rows].map((row, r) => (
                        <tr key={r}>
                          {row.map((value, c) => (
                            <td key={c}>
                              <input
                                aria-label={`Baris ${r + 1} kolom ${c + 1}`}
                                defaultValue={value}
                                onInput={(event) => {
                                  if (r === 0) b.headers[c] = event.target.value;
                                  else b.rows[r - 1][c] = event.target.value;
                                  setDirty(true);
                                }}
                              />
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </Scroller>
              </div>
            ),
          )}
        </div>
      ))}
    </>
  );
}

/**
 * Wadah geser yang menandai dirinya sendiri saat isinya lebih lebar dari
 * layar: hanya ketika meluap ia menjadi fokusabel, sehingga pengguna keyboard
 * bisa menggulir tabel tanpa menambah perhentian Tab yang tidak perlu.
 */
function Scroller({ className, label, children }) {
  const ref = useRef(null);
  const [overflow, setOverflow] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const check = () => setOverflow(el.scrollWidth > el.clientWidth + 1);
    check();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(check);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const extra = overflow ? { 'data-scroll': '', tabIndex: 0, role: 'region', 'aria-label': label } : {};

  return (
    <div ref={ref} className={className} {...extra}>
      {children}
    </div>
  );
}

function columnWidths(block) {
  const grid = [block.headers, ...block.rows];
  const weights = grid[0].map((_, c) => Math.min(24, Math.max(4, Math.max(...grid.map((row) => String(row[c] ?? '').length)))));
  const total = weights.reduce((a, b) => a + b, 0);
  return weights.map((w) => Math.max(13, Math.round((w / total) * 100)));
}

function autoGrow(el) {
  el.style.removeProperty('height');
  el.style.height = 'auto';
  el.style.height = el.scrollHeight + 'px';
}

/* ------------------------------ ekspor ------------------------------ */

function OfficeExport({ me, doc, ready, recommended, exporting, onExport }) {
  const docRecommend = recommended || (me.formats && me.formats[doc.menu]) || 'xlsx';
  const others = ['csv', 'txt', ...(me.pdf ? ['pdf'] : [])];
  return (
    <section className="export">
      <div className="export-head">
        <h3>Unduh hasil</h3>
        <p>Pilih “Tabel &amp; teks hasil koreksi” agar garis tabel menjadi tabel Word/Excel yang bisa diedit.</p>
      </div>
      <div className="export-grid">
        <OfficeCard format="docx" name="Word" icon="file-earmark-word" ready={ready} recommended={docRecommend === 'docx'} exporting={exporting} onExport={onExport} />
        <OfficeCard format="xlsx" name="Excel" icon="file-earmark-excel" ready={ready} recommended={docRecommend === 'xlsx'} exporting={exporting} onExport={onExport} />
      </div>
      <div className="export-more">
        <b>Format lain</b>
        {others.map((f) => (
          <button
            key={f}
            className={'btn btn-light' + (exporting === f ? ' is-loading' : '')}
            type="button"
            disabled={exporting === f}
            onClick={() => onExport(f, null, f === 'pdf' ? '' : undefined)}
          >
            {f === 'pdf' ? 'PDF berteks' : f.toUpperCase()}
            {docRecommend === f ? (
              <>
                {' '}
                <span className="tag">Disarankan</span>
              </>
            ) : null}
          </button>
        ))}
      </div>
      {ready ? null : <p className="muted-line" style={{ marginTop: 10 }}>Dokumen gagal dibaca: ekspor memakai gambar halaman asli, bukan teks hasil OCR.</p>}
    </section>
  );
}

function OfficeCard({ format, name, icon, ready, recommended, exporting, onExport }) {
  const original = format === 'docx';
  const fallback = ready ? 'editable' : 'positioned';
  const [layout, setLayout] = useState(fallback);
  const [font, setFont] = useState('original');

  return (
    <div className="export-card">
      <div className="rowline">
        <h4>
          <Icon name={icon} />
          {name}
        </h4>
        {ready && recommended ? <span className="tag">Disarankan</span> : null}
      </div>
      <label className="field" style={{ margin: 0 }}>
        <span>Tata letak {format.toUpperCase()}</span>
        <select className="form-control" value={layout} onChange={(event) => setLayout(event.target.value)}>
          {ready ? <option value="editable">Tabel &amp; teks hasil koreksi</option> : null}
          <option value="positioned">Pertahankan posisi</option>
          {original ? <option value="original">Halaman sebagai gambar</option> : null}
        </select>
      </label>
      <small aria-live="polite">{LAYOUT_HELP[layout] || LAYOUT_HELP[fallback]}</small>
      <label className="field" style={{ margin: 0 }}>
        <span>Font {format.toUpperCase()}</span>
        <select
          className="form-control"
          value={font}
          onChange={(event) => {
            setFont(event.target.value);
            setFontPref(event.target.value);
          }}
        >
          {FONT_OPTIONS.map((f) => (
            <option key={f} value={f}>
              {f === 'original' ? 'Ikuti font asli' : f}
            </option>
          ))}
        </select>
      </label>
      <small aria-live="polite">{fontHelp(font, null)}</small>
      <button
        className={'btn ' + (ready ? 'btn-primary' : 'btn-light') + (exporting === format ? ' is-loading' : '')}
        type="button"
        disabled={exporting === format}
        onClick={() => onExport(format, layout, font)}
      >
        <Icon name="download" />
        <span>{exporting === format ? 'Menyiapkan…' : 'Unduh ' + name}</span>
      </button>
    </div>
  );
}

function PdfExportCard() {
  return (
    <div className="export-card">
      <div className="rowline">
        <h3>
          <Icon name="file-earmark-pdf" />
          Hasil simpan PDF
        </h3>
        <span className="tag">Posisi asli</span>
      </div>
      <p className="muted-line" style={{ margin: 0 }}>
        Halaman, tabel, grafik, dan ukuran kertas tetap seperti dokumen asli. Hanya tulisan yang Anda koreksi atau geser
        yang ditulis ulang.
      </p>
      <div style={{ margin: '8px 0 0' }}>
        <Checklist
          items={[
            'Teks bisa dipilih dan dicari di PDF.',
            'Kotak teks boleh lebih panjang dari aslinya (memanjang ke kanan).',
            'Kotak yang digeser dibersihkan dari posisi lamanya.',
          ]}
        />
      </div>
    </div>
  );
}
