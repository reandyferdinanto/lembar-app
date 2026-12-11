/** Klien HTTP tipis untuk route handler `/api`. */

export async function api(url, method = 'GET', body) {
  const form = typeof FormData !== 'undefined' && body instanceof FormData;
  const response = await fetch('/api/' + url, {
    method,
    headers: body && !form ? { 'Content-Type': 'application/json' } : {},
    body: form ? body : body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw Object.assign(new Error(data.error || 'Permintaan gagal.'), { status: response.status });
  }
  return data;
}

export function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Pilihan font unduhan disimpan agar unduhan cepat dari daftar memakai font yang sama. */
export function fontPref() {
  try {
    const value = localStorage.getItem('lembar.font') || 'original';
    return value === 'original' || FONTS.includes(value) ? value : 'original';
  } catch {
    return 'original';
  }
}

export function setFontPref(value) {
  try {
    localStorage.setItem('lembar.font', value);
  } catch {
    /* localStorage bisa diblokir; pilihan font cukup untuk sesi ini */
  }
}

const FONTS = ['Arial', 'Calibri', 'Times New Roman', 'Courier New', 'Tahoma', 'Verdana'];

export const FONT_OPTIONS = ['original', ...FONTS];

export function fontHelp(value, doc) {
  if (value !== 'original') return `Seluruh teks diunduh dengan font ${value}.`;
  const fonts = doc && doc.result && doc.result.fonts;
  if (fonts && fonts.detected && fonts.dominant) {
    return `Mengikuti font tiap baris; font terbanyak ${fonts.dominant}.`;
  }
  if (!fonts) {
    return 'Data font belum ada. Tekan Baca ulang untuk mendeteksinya; sementara itu dipakai font bawaan ekspor.';
  }
  return 'Dokumen hasil pindai: font tidak terdeteksi, dipakai font bawaan ekspor. Pilih satu font agar seragam.';
}

export const LAYOUT_HELP = {
  editable:
    'Tabel dikenali dari dokumen lalu ditulis ulang sebagai tabel Word/Excel asli dengan garis, sehingga angka bisa diedit dan dihitung. Posisi baris bisa bergeser.',
  positioned:
    'Posisi teks mengikuti halaman asli. Tabel yang terdeteksi tetap menjadi tabel Excel/Word asli dengan garis, bukan gambar.',
  original: 'Setiap halaman menjadi gambar utuh di Word.',
};
