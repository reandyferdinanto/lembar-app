'use client';

import { api } from '@/src/lib/api';
import { Checklist, Icon, Meter, Pill, ShelfNote } from './ui';

export default function Billing({ me, flash }) {
  const left = Math.max(0, me.limit - me.used);
  const pro = me.plan === 'Pro';

  async function billing(action) {
    try {
      const res = await api('billing/' + action, 'POST');
      window.location.assign(res.url);
    } catch (err) {
      flash(err.message);
    }
  }

  return (
    <>
      <section className="headline">
        <h1>Langganan</h1>
        <p>Pantau pemakaian halaman dan kelola paket akun.</p>
      </section>
      <div className="grid">
        <section className="card pad">
          <div className="rowline">
            <h2>Paket {me.plan}</h2>
            <Pill status={pro ? 'approved' : 'review'} />
          </div>
          <p className="muted-line" style={{ marginTop: 6 }}>
            {me.used} dari {me.limit} halaman terpakai{pro ? ' bulan ini' : ' sejak akun dibuat'}.
          </p>
          <Meter used={me.used} limit={me.limit} full={left <= 0} />
          <p className="muted-line" style={{ margin: '6px 0 0' }}>
            {left > 0 ? left + ' halaman tersisa' : 'Kuota habis'}
          </p>
          <div className="actions">
            {me.billing && !pro ? (
              <button className="btn btn-primary" type="button" onClick={() => billing('checkout')}>
                Berlangganan Pro
              </button>
            ) : null}
            {me.billing && me.customer ? (
              <button className="btn btn-light" type="button" onClick={() => billing('portal')}>
                Kelola pembayaran
              </button>
            ) : null}
          </div>
          {me.billing ? null : <small>Pembayaran belum tersedia di server ini.</small>}
        </section>

        <section className="card pad shelf">
          <h2>
            <Icon name="stars" />
            Paket Pro
          </h2>
          <Checklist items={['Kuota halaman bulanan lebih besar.', 'Dokumen tetap privat per akun.', 'Ekspor Word, Excel, CSV, TXT, dan PDF.']} />
          <ShelfNote>Kuota Pro dihitung per bulan kalender UTC dan diperbarui setelah pembayaran terverifikasi.</ShelfNote>
        </section>
      </div>
    </>
  );
}
