# Lembar OCR

Aplikasi OCR lokal untuk Finance, Pajak, Gudang, dan Data Entry. Next.js (App Router), Node.js 24+, SQLite. Akun baru mendapatkan 10 halaman uji coba. Tiap akun memiliki dokumen privat. Paket Pro memakai kuota per bulan kalender UTC.

## Menjalankan di Windows

Aplikasi ini mandiri: semua dependensi runtime dan aset ikon sudah ada di repo ini. Tidak perlu folder `bot-po-whatsapp` atau `bot-po-ui`.

```powershell
npm.cmd ci
npm.cmd run build
npm.cmd start        # produksi
# atau: npm.cmd run dev   (mode pengembangan, memuat ulang otomatis)
```

Port mengikuti `PORT` di `.env` (contoh: `PORT=4178`); tanpa itu, Next.js memakai 3000. Buka alamat tersebut dan pilih Daftar. Butuh Node.js 24 atau lebih baru. File database dan cache bahasa tersimpan di `data/`. Cadangkan folder data secara privat. Proses antrean mendukung satu instance aplikasi.

## Pemakaian

Ruang kerja dibagi menjadi tiga menu: **PDF Editor** untuk memperbaiki teks di atas PDF lalu menyimpannya kembali sebagai PDF, **Text Extractor** untuk mengambil teks dan tabel menjadi Word/Excel/CSV/TXT, dan **Langganan** untuk memantau kuota. Tombol **Keluar** ada di bawah sidebar (di layar sempit: menu akun pada tombol foto profil).

Unggah satu atau beberapa JPG, PNG, atau PDF di ruang kerja (maksimal 20 halaman / 15 MB per berkas). Setelah terbaca, dokumen yang lolos pemeriksaan otomatis langsung siap dipakai: klik **XLSX/CSV** pada baris dokumen, atau centang beberapa dokumen lalu **Unduh ZIP**. Pemeriksaan tidak lagi menjadi syarat unduh. Dokumen yang angkanya tidak konsisten, kolom kuncinya tidak terbaca, atau hasil OCR-nya meragukan dipindahkan ke **Perlu perhatian** beserta alasan singkat, dan unduhannya tetap tersedia. Jenis dokumen (Invoice, Faktur pajak, Surat jalan, Formulir) dideteksi otomatis setelah teks terbaca dan bisa diubah di halaman tinjau; pilihan jenis manual ada di **Opsi** pada formulir unggah. Bila perlu, buka **Periksa** untuk membandingkan hasil dengan dokumen asli, mengedit teks atau sel, lalu menyimpan. Tabel dikenali dari garis kotak yang tercetak pada halaman — termasuk garis abu-abu muda — atau dari kolom yang sejajar bila garisnya tidak ada, lalu ditampilkan sebagai sel yang bisa dikoreksi dan dihitung di ringkasan. Pada teks polos, pisahkan kolom dengan tab, dua spasi, atau karakter | sebelum memilih Ubah teks menjadi tabel. XLSX menyimpan kode seperti 00123 sebagai teks. DOCX mengikuti urutan blok. Posisi, font, sel gabungan, dan rumus dokumen sumber memerlukan pemeriksaan manual.

Tanpa Vision, PDF digital memakai lapisan teks, sedangkan halaman scan dan gambar memakai OCR lokal Indonesia/Inggris. Deteksi tabel berjalan lokal tanpa Vision. Aktifkan Vision untuk membaca seluruh halaman, termasuk PDF yang memadukan gambar dengan teks. Hasil yang gagal sebagian diberi keterangan per halaman. Unduh ulang dan koreksi tidak menggunakan kuota tambahan.

Saat dokumen dibaca, aplikasi menyimpan posisi tiap baris teks dan kotak tabelnya, plus gambar halaman yang hurufnya sudah dihapus (halaman bersih). Data itu dipakai untuk menyiapkan perbandingan di halaman tinjau dan untuk ekspor **Pertahankan posisi** tanpa membaca ulang dokumen, sehingga unduhan Word/Excel berjalan jauh lebih cepat dan selalu memakai teks terbaru. Gambar halaman disimpan di `data/pages/<id dokumen>/`; folder itu dihapus saat dokumen dihapus atau dibaca ulang. Bila total cache melewati `PAGE_CACHE_MB` (default 1024), folder terlama dibersihkan otomatis dan dibuat lagi saat diminta. Dokumen yang dibaca sebelum fitur ini ada tidak punya data posisi; tekan **Baca ulang** pada dokumen tersebut bila ingin unduhan "Pertahankan posisi" ikut cepat.

Halaman **Periksa** pada layar lebar (≥1024px) menampilkan kanvas: gambar halaman bersih dengan teks hasil baca menempel tepat di posisinya. Klik satu baris atau sel tabel untuk membetulkan, lalu tekan Enter/Tab untuk pindah ke baris berikutnya, Esc untuk membatalkan baris itu, Ctrl+Z untuk mengurungkan, dan Ctrl+S untuk menyimpan segera. Perubahan tersimpan otomatis 1,2 detik setelah berhenti mengetik; indikator di toolbar menunjukkan "Belum tersimpan", "Menyimpan…", atau "Tersimpan 09:41". Teks dengan keyakinan rendah ditandai batang kecil di margin kiri halaman dan bisa disaring lewat **Hanya ragu**, yang menyorot semua baris tersebut sekaligus. Tombol **Lihat asli** menampilkan dokumen asli sebagai pembanding; menahan tombol Spasi melakukan hal yang sama sesaat. Bila dokumen diubah di tab lain, penyimpanan berhenti dengan dialog **Dokumen berubah** yang menawarkan muat ulang atau salin perubahan, bukan menimpa diam-diam.

Di layar sempit, kanvas tetap menjadi mode utama dan mengisi layar penuh dengan toolbar mengambang di atas halaman. Tombol **Daftar** mengganti kanvas dengan daftar baris/tabel yang bisa diketik langsung dan tautan **Kanvas** mengembalikannya; perpindahan mode menyimpan koreksi lebih dulu. Geser kiri/kanan di atas halaman membandingkan versi asli dan hasil edit. PDF Editor selalu memakai OCR lokal karena AI Vision hanya mengembalikan teks tanpa koordinat baris; dokumen lama yang terlanjur dibaca Vision ditampilkan sebagai teks datar tanpa bisa digeser, dan **Scan ulang** memulihkannya menjadi baris berposisi.

Selama pemindaian, layar tunggu menampilkan jumlah halaman yang sudah selesai menurut server, satu penanda per halaman (hingga 20 halaman), tahap yang sedang berjalan, dan waktu berjalan. Tidak ada animasi pemindai: yang bergerak hanya penanda halaman yang sedang dibaca, dan semuanya berhenti bila pengguna memilih kurangi gerak di sistem.

Font dokumen ikut terbaca untuk PDF yang punya lapisan teks. Nama font asli tiap baris diambil dari resource PDF (mis. Arial, Tahoma, Helvetica), termasuk tebal/miring dan ukurannya, lalu ditampilkan sebagai ringkasan **Font dokumen** di halaman tinjau dan di toolbar kanvas saat sebuah baris dipilih. Saat mengunduh Word atau Excel, pilihan **Font** menentukan hasilnya: **Ikuti font asli** memakai font tiap baris, sedangkan memilih satu font (Arial, Calibri, Times New Roman, Courier New, Tahoma, Verdana) menyeragamkan seluruh dokumen. Pilihan terakhir diingat di peramban dan dipakai juga oleh tombol unduh cepat pada daftar dokumen. Nama font dipetakan ke keluarga yang tersedia di Windows, macOS, dan LibreOffice agar Word tidak mengganti font secara acak; font tidak ditanam ke dalam berkas karena DOCX/XLSX tidak mendukungnya lewat pustaka yang dipakai. Dokumen hasil pindai atau foto tidak menyimpan metadata font, jadi aplikasi mengatakannya terus terang dan menyarankan memilih satu font agar hasilnya seragam. Dokumen yang dibaca sebelum fitur ini ada perlu **Baca ulang** untuk mendapatkan data font.

## PDF Editor

Menu **PDF Editor** menampilkan halaman asli dan menyimpan koreksi kembali sebagai PDF.
Setelah koreksi tersimpan, lepaskan fokus dari kotak untuk melihat render hasil unduhan.

- Kotak teks memanjang ke kanan mengikuti arah baca. Menambah kata tidak
  mengecilkan huruf; ukuran baru turun hanya bila kalimatnya benar-benar
  melewati tepi kanan halaman.
- Kotak teks bisa digeser: tarik kotaknya, lalu lepas. Saat PDF disimpan, tinta
  lama dibersihkan dari posisi asalnya dan teks baru ditulis di posisi baru.
  Tanpa mouse, fokuskan satu kotak lalu tekan **Alt**+panah (Shift: 10 piksel).
- Setelah berkas dipilih (sebelum **Scan**), halaman berkas itu langsung
  ditampilkan sebagai thumbnail. Pratinjau hanya merender halaman: belum ada
  dokumen yang disimpan dan kuota belum terpakai. Bila jumlah halaman melewati
  batas, peringatannya muncul di kartu pratinjau dan Scan tidak dijalankan.
- Setelah ditekan **Scan**, editor terbuka otomatis. Thumbnail semua halaman
  tampil di atas kanvas (berdampingan dan turun ke baris berikutnya bila tidak
  muat); klik satu thumbnail untuk pindah halaman.
- Tombol **Simpan**, **Scan ulang**, dan **Unduh PDF** ada di bawah kanvas/daftar.
  Unduh selalu menyimpan koreksi lebih dulu; bila penyimpanan gagal, PDF tidak
  dibuat supaya berkas tidak ketinggalan dari layar.
- Pada PDF digital, editor mengganti objek teks dengan font, ukuran, warna, dan
  posisi aslinya bila objek dapat dicocokkan. Karakter tambahan yang memerlukan
  font pengganti memakai font tertanam. Ekspor memberi pesan jika karakter
  tersebut juga tidak tersedia dalam font pengganti.
- PDF hasil pindai atau foto: halaman asli ditempel apa adanya. Baris yang
  diedit digambar di atasnya, sedangkan baris lain ditulis transparan supaya
  PDF tetap bisa dicari dan disalin tanpa huruf ganda.
- Kata yang tidak pernah dikembalikan OCR tetap berupa tinta asli di halaman.
  Bila hasilnya perlu lebih bersih, tekan **Scan ulang**.
- Jika objek digital sulit dicocokkan, halaman yang dikoreksi memakai gambar
  sumber dan lapisan teks dari baris editor. Pada halaman ini hasil pencarian
  mengikuti baris yang berhasil dibaca.
- Untuk hasil pindai, pilih baris untuk membandingkan potongan asli dan mengatur
  ukuran atau ketebalan. Di layar sempit, buka **Gaya teks** di bawah barisnya.
- Menyimpan PDF lagi, mengunduh, dan mengoreksi tidak memakai kuota tambahan.
- Di layar sempit penyuntingan memakai daftar baris per halaman, dengan pratinjau
  halaman yang sama seperti kanvas di layar lebar.
- Dokumen tanpa satu pun baris yang diubah disimpan apa adanya, tanpa dirender
  ulang.

## Integrasi opsional

Di layar pemeriksaan, Word dan Excel menawarkan **Tabel & teks hasil koreksi** sebagai pilihan utama. Mode ini menulis ulang tabel yang terdeteksi sebagai tabel Word/Excel asli dengan garis dan judul kolom tebal, sehingga angka bisa diedit dan dihitung; posisi baris bisa bergeser. Pilihan **Pertahankan posisi** menempatkan teks pada posisi halaman di Word atau di sel Excel, menyertakan grafis sumber, dan mengganti area tabel yang terdeteksi dengan tabel asli sehingga garis tabel tidak lagi menjadi gambar. Kisi Excel mengikuti garis dokumen (satu kolom tabel = satu kolom Excel), jadi tabel 3 kolom tidak melebar sampai puluhan kolom atau ratusan baris kosong. Periksa angka, ejaan, font, dan posisi elemen setelah ekspor.

Word juga menyediakan salinan visual. **Halaman sebagai gambar** menempatkan gambar setiap halaman sumber di halaman Word yang sesuai. Pilihan ini juga tersedia untuk dokumen yang gagal dibaca OCR. Saat menekan tombol unduh, tombol menampilkan status proses dengan penghitung detik ("Menyiapkan Word · 3 dtk") sampai berkas selesai dibuat server; tombol ekspor lain dinonaktifkan sementara agar tidak ada unduhan ganda.

Salin .env.example ke .env. Mulai ulang setelah mengisi konfigurasi.

- AI Vision memakai endpoint chat completions multimodal kompatibel OpenAI. Pengguna memilih pengiriman halaman pada tiap unggahan, khusus menu **Ambil Teks**: PDF Editor butuh koordinat baris yang tidak dihasilkan Vision, jadi opsi itu tidak tersedia di sana.
  Untuk OpenRouter, isi `VISION_URL=https://openrouter.ai/api/v1`, `VISION_MODEL` (mis. `nvidia/nemotron-3.5-super-vl:free`), dan `VISION_KEY`. Bila penyedia utama membalas 429/5xx, `VISION_BACKUP_URL`, `VISION_BACKUP_MODEL`, dan `VISION_BACKUP_KEY` dipakai lebih dulu sebelum halaman jatuh ke OCR lokal; nama model yang gagal ikut ditulis pada keterangan halaman. `VISION_TIMEOUT_MS` (default 120000) membatasi satu permintaan.
- PDF Editor memproses berkas secara lokal dengan PDFium, PDF.js, pdf-lib, dan fontkit.
- Stripe Checkout memakai harga recurring yang dirujuk STRIPE_PRICE_ID. Daftarkan endpoint publik HTTPS /billing/webhook untuk customer.subscription.created, customer.subscription.updated dan customer.subscription.deleted. Aktifkan Customer Portal. APP_URL harus sama dengan alamat origin yang dibuka pengguna. Untuk pengujian, gunakan kredensial test. Kuota Pro aktif setelah webhook valid dan status subscription aktif. Masa uji coba dan kuota dapat diuji tanpa Stripe.
- Untuk akses publik gunakan HTTPS melalui reverse proxy, backup database, dan tentukan retensi dokumen. Versi ini mendukung pemilik per akun. Workspace tim, pencocokan antar-dokumen, dan pemetaan kolom tersimpan merupakan pengembangan berikutnya.

## Ekspor "pertahankan posisi"

Word dan Excel menempatkan kembali teks hasil baca pada koordinat aslinya di atas
latar halaman yang glyph lamanya sudah dihapus. Beberapa aturan yang membuat
hasilnya mirip dokumen aslinya, bukan tabel bingkai:

- Tabel hanya diberi garis bila dokumen aslinya memang bergaris tercetak; tabel
  yang sekadar sejajar dibiarkan tanpa bingkai.
- Teks tidak pernah diregangkan. Bila lebih lebar dari kotaknya, ukuran huruf
  menyusut (maksimum 30 %), bukan hurufnya yang gepeng. Aturan ini berlaku untuk
  Word dan Excel; PDF Editor justru memanjangkan kotaknya ke kanan.
- Potongan kata pada satu garis dasar digabung kembali menjadi satu baris.
- Ukuran dan ketebalan huruf diukur dari tinta pada kotak OCR, warna diambil dari
  titik terpekat, dan bidang tinta pejal (bilah grafik, blok warna) dibiarkan utuh
  di latar supaya warnanya tidak hilang.
- Tinggi baris tabel mengikuti jarak baris aslinya, sehingga teks baru duduk tepat
  di atas bekas yang dihapusnya.

Word adalah format acuan untuk kesetiaan posisi; Excel tidak mengizinkan dua teks
dalam satu sel, jadi posisinya mendekati, tidak persis.

Dokumen yang dibaca sebelum aturan ini dipakai perlu **Baca ulang** sekali agar
latar halaman, ukuran/ketebalan huruf, dan penanda garis tabel tersimpan ulang.

## Verifikasi

```powershell
npm run check   # sintaks semua berkas .cjs/.js (komponen .jsx lewat `npm run build`)
npm run build   # kompilasi Next.js + cek tipe
npm run smoke   # build lalu uji end-to-end lewat `next start`
```

`smoke:fast` menjalankan ulang uji tanpa build bila hasil build belum berubah.

Uji memakai database sementara dan dokumen sintetis. Menjalankan OCR foto dan PDF, koreksi, kontrol akses dokumen, empat format ekspor, keputusan "siap unduh otomatis", unduhan ZIP, penyimpanan posisi teks + gambar halaman, ekspor "pertahankan posisi" dari data tersimpan, dan pembersihan cache saat dokumen dihapus.

## Struktur

Aplikasi memakai **Next.js App Router**: UI React di `src/`, HTTP API di Route Handlers, sedangkan mesin OCR tetap CommonJS dan dimuat saat runtime.

| Berkas | Isi |
|---|---|
| `app/layout.jsx` | Kerangka HTML, metadata, tema terang, dan ikon Bootstrap |
| `app/page.jsx` | Titik masuk halaman tunggal yang merender `<App />` |
| `app/api/**/route.js` | Route Handler: auth, dokumen, halaman, ekspor, pratinjau, langganan |
| `src/server/core.cjs` | Satu-satunya pemilik koneksi SQLite, sesi, kuota, dan antrean job |
| `src/server/http.js` | Helper request/response bersama (JSON, berkas, cookie, origin check) |
| `src/server/load.js` | Pemuat malas mesin CommonJS agar build tidak membuka database |
| `src/components/` | UI React: `App`, `Auth`, `Workspace`, `Review`, `CanvasEditor`, `Billing`, `ui` |
| `src/lib/` | Konstanta & label (`lembar.js`), klien API (`api.js`), penyesuai teks kanvas (`fit.js`) |
| `src/styles/` | `tokens.css` (variabel warna/radius/bayangan) dan `app.css` (komponen) |
| `public/vendor/` | Ikon Bootstrap (font + CSS), disajikan apa adanya |
| `engine.cjs` | Baca dokumen (teks PDF / OCR lokal / Vision) dan tulis tiap format |
| `gridDetect.cjs` | Deteksi tabel dari garis kotak tercetak |
| `tableDetect.cjs` | Deteksi tabel dari kolom teks yang sejajar |
| `positioned.cjs` | Ekspor "pertahankan posisi" (Word/Excel) dan sumber halaman |
| `pdf.cjs` | Simpan PDF: halaman asli + teks koreksi sebagai vektor |
| `glyphs.cjs` | Atlas huruf dari raster halaman; menempel teks koreksi dengan rupa huruf asli |
| `original-layout.cjs` | Ekspor Word "halaman sebagai gambar" |
| `lib/converter.cjs` | Blok → DOCX/XLSX, pemulihan JSON Vision |
| `lib/document-source.cjs` | Teks per halaman PDF, render halaman ke gambar |
| `lib/pdf-text.cjs` | Sunting objek teks PDF digital lewat PDFium |
| `lib/pdf-fonts.cjs` | Daftar font yang tertanam di PDF |
| `lib/deps.cjs` | Resolver modul runtime lokal |
| `smoke.cjs` | Uji regresi end-to-end |
| `check.cjs` | Pemeriksa sintaks seluruh berkas `.cjs`/`.js` |

Seluruh warna, radius, bayangan, dan durasi animasi dideklarasikan di `src/styles/tokens.css`; jangan menambah nilai warna mentah di `src/styles/app.css`. Aplikasi ini khusus tema terang (tidak ada token mode gelap).


## Debug

Dua penanda lingkungan mencetak jejak ke konsol server; keduanya hanya untuk diagnosis dan tidak perlu diset untuk pemakaian normal.

| Variabel | Keluaran |
|---|---|
| `LEMBAR_DEBUG_GLYPH=1` | Rencana atlas huruf dan hasil tempel teks saat menyimpan PDF |
| `LEMBAR_DEBUG_INK=1` | Ukuran kotak, keyakinan OCR, dan kerapatan tinta per baris saat ekspor posisi |

Kegagalan baca dokumen dan galat 5xx selalu dicatat di konsol server dengan awalan `[lembar]`.

[Webhook langganan Stripe](https://docs.stripe.com/billing/subscriptions/webhooks)
