'use client';

import { useState } from 'react';
import { Icon } from './ui';

export default function Auth({ register, setRegister, onSubmit }) {
  const [busy, setBusy] = useState(false);

  async function submit(event) {
    event.preventDefault();
    const form = event.target;
    const button = form.querySelector('button[type=submit]');
    if (button) button.disabled = true;
    setBusy(true);
    try {
      await onSubmit(new FormData(form));
    } finally {
      setBusy(false);
      if (button) button.disabled = false;
    }
  }

  return (
    <main className="auth">
      <section className="authstory">
        <div className="brand">
          <Icon name="layers-half" />
          <span>Lembar</span>
        </div>
        <h1>Salin isi dokumen ke Word atau Excel</h1>
        <p>Unggah foto atau PDF, cocokkan hasil baca dengan dokumen asli, lalu unduh dalam format yang siap diedit.</p>
        <ul className="authpoints">
          <li>
            <Icon name="check2-circle" />
            <span>OCR Indonesia dan Inggris berjalan di server ini.</span>
          </li>
          <li>
            <Icon name="check2-circle" />
            <span>Periksa dan koreksi teks atau tabel sebelum diunduh.</span>
          </li>
          <li>
            <Icon name="check2-circle" />
            <span>Ekspor ke Word, Excel, CSV, TXT, dan PDF.</span>
          </li>
        </ul>
        <span className="authbadge">
          <Icon name="stars" />
          10 halaman gratis untuk akun baru
        </span>
      </section>

      <section className="authform">
        <form id="auth" onSubmit={submit}>
          <h2>{register ? 'Buat akun' : 'Masuk ke Lembar'}</h2>
          <p className="muted-line">
            {register ? 'Daftar untuk memindai 10 halaman pertama tanpa biaya.' : 'Masukkan email dan kata sandi akun Anda.'}
          </p>
          <label className="field">
            <span>Email</span>
            <input className="form-control" name="email" type="email" required autoComplete="email" placeholder="nama@perusahaan.co.id" />
          </label>
          <label className="field">
            <span>Kata sandi</span>
            <input
              className="form-control"
              name="password"
              type="password"
              minLength={8}
              maxLength={200}
              required
              autoComplete={register ? 'new-password' : 'current-password'}
            />
            {register ? <small>Minimal 8 karakter.</small> : null}
          </label>
          <button className="btn btn-primary" type="submit" disabled={busy}>
            {register ? 'Daftar' : 'Masuk'}
          </button>
          <div className="authswitch">
            <span>{register ? 'Sudah punya akun?' : 'Belum punya akun?'}</span>
            <button className="linkbtn" type="button" onClick={() => setRegister(!register)}>
              {register ? 'Masuk' : 'Daftar gratis'}
            </button>
          </div>
        </form>
      </section>
    </main>
  );
}
