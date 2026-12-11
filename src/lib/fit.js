/**
 * Penyesuaian teks kanvas. Pengukuran butuh DOM, jadi bagian ini tetap
 * imperatif dan dipanggil setelah React selesai merender kotak.
 */

const textMetrics = typeof document !== 'undefined' ? document.createElement('canvas').getContext('2d') : null;

export function fitText(el) {
  if (!el || !el.isConnected) return;
  el.style.removeProperty('transform');
  delete el.dataset.tight;
  el.removeAttribute('title');

  // Kotak yang boleh memanjang (menu PDF Editor): ukuran huruf dan lebar asli
  // tidak diubah. Hanya diberi tanda bila teks melewati tepi halaman atau
  // menabrak teks lain di baris yang sama.
  if (el.dataset.grow === '1') {
    const stage = el.closest('.page-stage');
    if (!stage) return;
    if (el.dataset.baseline !== undefined && textMetrics) {
      const css = getComputedStyle(el);
      textMetrics.font = `${css.fontStyle} ${css.fontWeight} ${css.fontSize} ${css.fontFamily}`;
      const metrics = textMetrics.measureText('Hg');
      const z = parseFloat(css.getPropertyValue('--z')) || 1;
      const leading = parseFloat(css.lineHeight) - metrics.fontBoundingBoxAscent - metrics.fontBoundingBoxDescent;
      const shift = Number(el.dataset.baseline) * z - metrics.fontBoundingBoxAscent - leading / 2;
      if (Number.isFinite(shift)) el.style.setProperty('--baseline-shift', shift + 'px');
    }
    const page = stage.getBoundingClientRect();
    const self = el.getBoundingClientRect();
    if (self.right > page.right - 1) {
      el.dataset.tight = '1';
      el.title = 'Teks mencapai tepi kanan halaman. Saat disimpan, hurufnya sedikit dikecilkan agar tetap muat.';
      return;
    }
    let hit = false;
    stage.querySelectorAll('.tx[data-grow="1"]').forEach((other) => {
      if (hit || other === el) return;
      const b = other.getBoundingClientRect();
      if (b.top < self.bottom - 1 && b.bottom > self.top + 1 && b.left >= self.right - 2 && b.left < self.right + 40) {
        hit = true;
      }
    });
    if (hit) {
      el.dataset.tight = '1';
      el.title = 'Teks mulai menabrak teks di sebelahnya. Perpendek bila perlu.';
    }
    return;
  }

  if (!el.classList.contains('tx')) {
    // Sel tabel: satu baris, sedikit ditekan agar pas dengan kolom aslinya.
    const box = el.getBoundingClientRect();
    const natural = el.scrollWidth;
    if (!natural || !box.width) return;
    const ratio = box.width / natural;
    if (ratio >= 1) return;
    el.style.transform = 'scaleX(' + Math.max(0.6, ratio).toFixed(3) + ')';
    el.style.transformOrigin = 'left center';
    return;
  }

  // Teks kanvas: kecilkan ukuran font dulu (bentuk huruf tetap wajar), baru
  // sedikit ditekan horizontal bila masih tidak muat.
  const region = el.dataset.region === '1';
  const base = parseFloat(el.dataset.size) || parseFloat(getComputedStyle(el).fontSize) || 11;
  const box = () => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return range.getBoundingClientRect();
  };
  let size = base;
  el.style.setProperty('--size', size.toFixed(2));
  const fits = () => {
    const b = box();
    return b.width <= el.clientWidth + 1 && (!region || b.height <= el.clientHeight + 2);
  };
  for (let i = 0; i < 20 && !fits() && size > 3; i += 1) {
    size *= 0.94;
    el.style.setProperty('--size', size.toFixed(2));
  }
  if (!fits()) {
    const ratio = el.clientWidth / Math.max(1, box().width);
    el.style.transform = 'scaleX(' + Math.max(0.6, ratio).toFixed(3) + ')';
    el.style.transformOrigin = 'left center';
    el.dataset.tight = '1';
    el.title = 'Teks lebih panjang dari kotak aslinya. Perpendek bila perlu.';
  } else if (size < base - 0.4) {
    el.title = region ? 'Teks dikecilkan agar tetap di dalam wilayah aslinya.' : 'Teks dikecilkan agar pas dengan kotak aslinya.';
  }
}

export function selectBox(el) {
  if (!el) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  const selection = window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
  el.scrollIntoView({ block: 'nearest' });
}

export function focusBox(el) {
  if (!el) return;
  el.focus({ preventScroll: true });
  selectBox(el);
}
