# Lembar OCR

Aplikasi OCR lokal untuk Finance, Pajak, Gudang, dan Data Entry. Node.js 24+, SQLite, tanpa build step. Akun baru mendapatkan 10 halaman uji coba. Tiap akun memiliki dokumen privat. Paket Pro memakai kuota per bulan kalender UTC.

## Menjalankan di Windows

Aplikasi ini mandiri: semua dependensi runtime dan aset tema sudah ada di repo ini. Tidak perlu folder `bot-po-whatsapp` atau `bot-po-ui`.

```powershell
npm.cmd ci
npm.cmd start
```

Buka http://localhost:4178 dan pilih Daftar. Butuh Node.js 24 atau lebih baru. File database dan cache bahasa tersimpan di data/. Cadangkan folder data secara privat. Proses antrean mendukung satu instance aplikasi.

## Pemakaian

Buka **Antrean** lalu unggah satu atau beberapa JPG, PNG, atau PDF (maksimal 20 halaman / 15 MB per berkas). Jenis dokumen (Invoice, Faktur pajak, Surat jalan, Formulir) dideteksi otomatis setelah teks terbaca dan bisa diubah di halaman tinjau. Periksa hasil di sebelah dokumen asli, edit teks atau sel, lalu simpan. Tabel dikenali dari garis kotak yang tercetak pada halaman — termasuk garis abu-abu muda — atau dari kolom yang sejajar bila garisnya tidak ada, lalu ditampilkan sebagai sel yang bisa dikoreksi dan dihitung di ringkasan. Pada teks polos, pisahkan kolom dengan tab, dua spasi, atau karakter | sebelum memilih Ubah teks menjadi tabel. XLSX menyimpan kode seperti 00123 sebagai teks. DOCX mengikuti urutan blok. Posisi, font, sel gabungan, dan rumus dokumen sumber memerlukan pemeriksaan manual.

Tanpa Vision, PDF digital memakai lapisan teks, sedangkan halaman scan dan gambar memakai OCR lokal Indonesia/Inggris. Deteksi tabel berjalan lokal tanpa Vision. Aktifkan Vision untuk membaca seluruh halaman, termasuk PDF yang memadukan gambar dengan teks. Hasil yang gagal sebagian diberi keterangan per halaman. Unduh ulang dan koreksi tidak menggunakan kuota tambahan.

## Integrasi opsional

Di layar pemeriksaan, Word dan Excel menawarkan **Tabel & teks hasil koreksi** sebagai pilihan utama. Mode ini menulis ulang tabel yang terdeteksi sebagai tabel Word/Excel asli dengan garis dan judul kolom tebal, sehingga angka bisa diedit dan dihitung; posisi baris bisa bergeser. Pilihan **Pertahankan posisi** menempatkan teks pada posisi halaman di Word atau di sel Excel, menyertakan grafis sumber, dan mengganti area tabel yang terdeteksi dengan tabel asli sehingga garis tabel tidak lagi menjadi gambar. Kisi Excel mengikuti garis dokumen (satu kolom tabel = satu kolom Excel), jadi tabel 3 kolom tidak melebar sampai puluhan kolom atau ratusan baris kosong. Periksa angka, ejaan, font, dan posisi elemen setelah ekspor.

Word juga menyediakan salinan visual. **Halaman sebagai gambar** menempatkan gambar setiap halaman sumber di halaman Word yang sesuai. Pilihan ini juga tersedia untuk dokumen yang gagal dibaca OCR. Saat menekan tombol unduh, tombol menampilkan status proses dengan penghitung detik ("Menyiapkan Word · 3 dtk") sampai berkas selesai dibuat server; tombol ekspor lain dinonaktifkan sementara agar tidak ada unduhan ganda.

Salin .env.example ke .env. Mulai ulang setelah mengisi konfigurasi.

- AI Vision memakai endpoint chat completions multimodal kompatibel OpenAI. Pengguna memilih pengiriman halaman pada tiap unggahan.
- Stirling-PDF memakai STIRLING_URL dan opsional STIRLING_KEY. Pasang bahasa ind dan eng pada server Stirling. Ekspor PDF membuat lapisan OCR dari sumber menggunakan Stirling. Koreksi editor digunakan pada Word, Excel, TXT, dan CSV.
- Stripe Checkout memakai harga recurring yang dirujuk STRIPE_PRICE_ID. Daftarkan endpoint publik HTTPS /billing/webhook untuk customer.subscription.created, customer.subscription.updated dan customer.subscription.deleted. Aktifkan Customer Portal. APP_URL harus sama dengan alamat origin yang dibuka pengguna. Untuk pengujian, gunakan kredensial test. Kuota Pro aktif setelah webhook valid dan status subscription aktif. Masa uji coba dan kuota dapat diuji tanpa Stripe.
- Untuk akses publik gunakan HTTPS melalui reverse proxy, backup database, dan tentukan retensi dokumen. Versi ini mendukung pemilik per akun. Workspace tim, pencocokan antar-dokumen, dan pemetaan kolom tersimpan merupakan pengembangan berikutnya.

## Verifikasi

```powershell
npm run smoke
```

Uji memakai database sementara dan dokumen sintetis. Menjalankan OCR foto dan PDF, koreksi, kontrol akses dokumen, dan empat format ekspor.

## Struktur

| Berkas | Isi |
|---|---|
| `server.cjs` | Express, auth, antrean job, endpoint dokumen dan ekspor |
| `engine.cjs` | Baca dokumen (teks PDF / OCR lokal / Vision) dan tulis tiap format |
| `gridDetect.cjs` | Deteksi tabel dari garis kotak tercetak |
| `tableDetect.cjs` | Deteksi tabel dari kolom teks yang sejajar |
| `positioned.cjs` | Ekspor "pertahankan posisi" (Word/Excel) |
| `original-layout.cjs` | Ekspor Word "halaman sebagai gambar" |
| `lib/converter.cjs` | Blok → DOCX/XLSX, pemulihan JSON Vision |
| `lib/document-source.cjs` | Teks per halaman PDF, render halaman ke gambar |
| `lib/deps.cjs` | Resolver modul runtime lokal |
| `public/` | SPA vanilla tanpa build: `app.js`, `app.css`, `tokens.css`, ikon |
| `smoke.cjs` | Uji regresi end-to-end |

Seluruh warna, radius, bayangan, dan durasi animasi dideklarasikan di `public/tokens.css`; jangan menambah nilai warna mentah di `app.css`.

[API Stirling-PDF](https://docs.stirlingpdf.com/Developers/API/) · [Webhook langganan Stripe](https://docs.stripe.com/billing/subscriptions/webhooks)
