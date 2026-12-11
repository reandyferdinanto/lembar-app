'use client';

import { useEffect, useRef } from 'react';
import { TYPES, STATUS, labels } from '@/src/lib/lembar';

export function Icon({ name }) {
  return <i aria-hidden="true" className={'bi bi-' + name} />;
}

export function Brand() {
  return (
    <div className="brand">
      <Icon name="layers-half" />
      <span>Lembar</span>
    </div>
  );
}

export function Pill({ status }) {
  const meta = STATUS[status];
  return (
    <span className={'lb-pill is-' + status}>
      <Icon name={meta ? meta[1] : 'circle'} />
      <span>{labels[status] || status}</span>
    </span>
  );
}

export function TypeTag({ menu }) {
  if (!TYPES[menu]) {
    return (
      <span className="type-tag is-auto">
        <Icon name="search" />
        Mendeteksi
      </span>
    );
  }
  return (
    <span className="type-tag">
      <Icon name={TYPES[menu].icon} />
      {TYPES[menu].short}
    </span>
  );
}

export function Meter({ used, limit, full }) {
  const pct = Math.min(100, Math.round((used / limit) * 100));
  return (
    <div
      className={'meter' + (full ? ' is-full' : '')}
      role="progressbar"
      aria-valuemin="0"
      aria-valuemax={limit}
      aria-valuenow={used}
      aria-label="Pemakaian halaman"
    >
      <span style={{ width: pct + '%' }} />
    </div>
  );
}

/** Ringkasan hasil baca: field kunci, catatan konsistensi, dan alasan periksa. */
export function Summary({ menu, result }) {
  const verdict = (result && result.assessment) || {};
  const fields = Array.isArray(verdict.fields) ? verdict.fields : [];
  const notes = Array.isArray(verdict.notes) ? verdict.notes : [];
  const reasons = Array.isArray(verdict.reasons) ? verdict.reasons : [];

  return (
    <div className="summary">
      <div className="rowline">
        <h3>Data terbaca</h3>
        <span className="muted-line">{(TYPES[menu] && TYPES[menu].label) || ''}</span>
      </div>
      <dl className="fields">
        {fields.length ? (
          fields.map((f, i) => (
            <div key={i}>
              <dt>{f.label}</dt>
              <dd>{f.value ? f.value : <span className="miss">belum terbaca</span>}</dd>
            </div>
          ))
        ) : (
          <div>
            <dt>Hasil</dt>
            <dd>
              <span className="miss">belum ada teks yang bisa diringkas</span>
            </dd>
          </div>
        )}
      </dl>
      {notes.map((n, i) => (
        <p key={'n' + i} className={'check-note ' + (n.ok ? 'is-ok' : 'is-warn')}>
          <Icon name={n.ok ? 'check2-circle' : 'exclamation-triangle'} />
          <span>{n.text}</span>
        </p>
      ))}
      {reasons.length ? (
        <p className="check-note is-warn">
          <Icon name="exclamation-triangle" />
          <span>Perlu diperiksa: {reasons.join('; ')}.</span>
        </p>
      ) : null}
    </div>
  );
}

/**
 * Ringkasan font dokumen. Hasil pindai tidak punya metadata font, jadi UI
 * mengatakannya terus terang alih-alih menebak.
 */
export function FontPanel({ result }) {
  const fonts = result && result.fonts;
  if (!fonts) {
    return (
      <p className="font-note">
        <Icon name="info-circle" />
        <span>
          Dokumen ini dibaca sebelum deteksi font tersedia. Tekan <b>Baca ulang</b> untuk menampilkan font yang
          dipakai.
        </span>
      </p>
    );
  }
  if (!fonts.detected || !Array.isArray(fonts.list) || !fonts.list.length) {
    return (
      <p className="font-note">
        <Icon name="info-circle" />
        <span>
          Font tidak terdeteksi karena dokumen ini hasil pindai. Pilih satu font di bawah agar hasil unduhan seragam.
        </span>
      </p>
    );
  }
  const total = fonts.list.reduce((sum, f) => sum + (f.count || 0), 0) || 1;
  return (
    <div className="font-panel">
      <h4>Font dokumen</h4>
      <ul>
        {fonts.list.slice(0, 5).map((f, i) => (
          <li key={i}>
            <span className="font-name">
              {f.name}
              {f.bold ? <b> Bold</b> : null}
              {f.italic ? <i> Italic</i> : null}
            </span>
            <span className="font-share">{Math.round(((f.count || 0) / total) * 100)}%</span>
          </li>
        ))}
      </ul>
      {fonts.list.length > 5 ? <p className="muted-line">+{fonts.list.length - 5} varian lain</p> : null}
    </div>
  );
}

export function Checklist({ items }) {
  return (
    <ul className="checklist" style={{ gridTemplateColumns: '1fr' }}>
      {items.map((text, i) => (
        <li key={i}>
          <Icon name="check2" />
          <span>{text}</span>
        </li>
      ))}
    </ul>
  );
}

export function ShelfNote({ children }) {
  return (
    <p className="shelf-note">
      <Icon name="info-circle" />
      <span>{children}</span>
    </p>
  );
}

/** Dialog sederhana di atas elemen `<dialog>` bawaan peramban. */
export function Sheet({ id, open, onClose, title, children }) {
  const ref = useRef(null);
  const titleId = id + '-title';

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog ref={ref} id={id} onClose={onClose} aria-labelledby={titleId}>
      <header className="rowline">
        <h2 id={titleId}>{title}</h2>
        <button type="button" className="sheet-close" aria-label="Tutup dialog" onClick={onClose}>
          <Icon name="x-lg" />
        </button>
      </header>
      {children}
    </dialog>
  );
}
