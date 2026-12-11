'use client';

import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import { api } from '@/src/lib/api';
import { fitText, focusBox, selectBox } from '@/src/lib/fit';
import {
  applySnap,
  insideAnyTable,
  itemFontLabel,
  overlayTables,
  pageOf,
  pagePayload,
  pageSignature,
  round1,
  snapPage,
} from '@/src/lib/lembar';
import { Icon } from './ui';

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

// Garis bantu saat menggeser: tepi baris dan bentuk lain (plus tepi halaman)
// dipakai sebagai acuan. Ambangnya 3 piksel layar, jadi terasa menempel tanpa
// memaksa pengguna ke posisi yang tidak diinginkan.
const SNAP_PX = 3;

/** Tepi terdekat dari beberapa titik acuan. `null` bila semuanya jauh. */
function nearestEdge(edges, candidates, tolerance) {
  let best = null;
  for (const edge of edges) {
    for (const value of candidates) {
      const distance = value - edge;
      if (Math.abs(distance) > tolerance) continue;
      if (!best || Math.abs(distance) < Math.abs(best.distance)) best = { distance, at: value };
    }
  }
  return best;
}

/** Kumpulan koordinat tepi pada satu halaman, tanpa elemen yang sedang digeser. */
function snapLines(page, skip) {
  const xs = [0, page.width];
  const ys = [0, page.height];
  for (const item of page.items || []) {
    if (item === skip || !String(item.text ?? '').trim()) continue;
    xs.push(item.x, item.right);
    ys.push(item.y, item.bottom);
  }
  for (const shape of page.shapes || []) {
    xs.push(shape.x, shape.right);
    ys.push(shape.y, shape.bottom);
  }
  return { xs, ys };
}

// Font yang benar-benar tersedia saat ekspor PDF (lihat BASE di pdf.cjs).
// Hanya tiga keluarga ini yang bisa dijanjikan sama antara kanvas dan hasil unduh.
const FONT_CHOICES = [
  ['Arial', 'Sans (Arial)'],
  ['Times New Roman', 'Serif (Times)'],
  ['Courier New', 'Mono (Courier)'],
];
const WEIGHT_CHOICES = [
  [400, 'Reguler'],
  [700, 'Tebal'],
];
const SHAPE_TOOLS = [
  ['text', 'Teks', 'Sisipkan teks baru'],
  ['line', 'Garis', 'Gambar garis'],
  ['arrow', 'Panah', 'Gambar panah'],
  ['rect', 'Kotak', 'Gambar kotak'],
  ['ellipse', 'Elips', 'Gambar elips'],
];
const SHAPE_LABEL = { line: 'Garis', arrow: 'Panah', rect: 'Kotak', ellipse: 'Elips' };
// Simbol yang sering dipakai pada dokumen kerja. Disisipkan sebagai teks biasa
// supaya bisa digeser dan diatur seperti teks lain.
const SYMBOLS = ['✓', '✗', '★', '●', '→', '←', '↑', '↓', 'Rp', '©', '®', '§'];

/** Warna tinta dari token, dalam bentuk 6 digit tanpa tanda #. */
function inkColor() {
  if (typeof window === 'undefined') return '1c3027';
  const value = getComputedStyle(document.documentElement).getPropertyValue('--pine').trim().replace('#', '');
  return /^[0-9a-fA-F]{6}$/.test(value) ? value : '1c3027';
}

/**
 * Editor kanvas: halaman asli (glyph sudah dihapus) dengan teks yang bisa
 * diklik, dikoreksi, dan digeser.
 *
 * Teks tetap disimpan pada objek `doc.result.pages[].items` supaya bentuk data
 * sama dengan route handler. Perubahan pada objek itu tidak memicu React, jadi
 * `bump()` dipakai untuk menggambar ulang setelah koreksi atau geser selesai.
 */
export default function CanvasEditor({ doc, kind, flash, onDirty, onClean, onSaved, onConflict, apiRef, onBack, onListMode }) {
  const pdf = kind === 'pdf';
  const [page, setPage] = useState(doc.result.pages[0].page);
  const [z, setZ] = useState(1);
  const [compare, setCompare] = useState(false);
  const [onlyUncertain, setOnlyUncertain] = useState(false);
  const [saveState, setSaveState] = useState('saved');
  const [savedAt, setSavedAt] = useState(null);
  const [focused, setFocused] = useState(null);
  // Panel ukuran/tebal tetap tampil setelah kotak kehilangan fokus, supaya
  // pengguna bisa mengklik kontrolnya tanpa panel menghilang lebih dulu.
  const [styleIndex, setStyleIndex] = useState(null);
  // Alat sisip dan bentuk terpilih. `tool` hanya aktif sampai satu elemen
  // ditempatkan, jadi klik berikutnya kembali ke mode pilih.
  const [tool, setTool] = useState(null);
  const [shapeSel, setShapeSel] = useState(null);
  const [, bump] = useReducer((x) => x + 1, 0);

  const pageRef = useRef(page);
  const hostRef = useRef(null);
  const stageRef = useRef(null);
  const dragRef = useRef(null);
  const fitDone = useRef(false);
  const saveTimer = useRef(null);
  // Riwayat berupa satu tumpukan global berisi rekaman per halaman. Dengan
  // begitu urungkan setelah pindah halaman tetap mengenai perubahan terakhir,
  // dan tampilan kembali ke halaman tempat perubahan itu dibuat.
  const hist = useRef([{ page, snap: snapPage(pageOf(doc, page)) }]);
  const hi = useRef(0);
  const saved = useRef(new Map(doc.result.pages.map((p) => [p.page, pageSignature(p)])));
  const pending = useRef(null);
  const saveRef = useRef(null);
  // Dua garis bantu yang digerakkan langsung lewat DOM saat menyeret, supaya
  // pointermove tidak memicu render ulang seluruh kotak di halaman.
  const guideV = useRef(null);
  const guideH = useRef(null);

  pageRef.current = page;

  const currentPage = pageOf(doc, page);

  const pushHistory = useCallback(() => {
    const p = pageOf(doc, pageRef.current);
    if (!p) return;
    hist.current = hist.current.slice(0, hi.current + 1);
    hist.current.push({ page: p.page, snap: snapPage(p) });
    if (hist.current.length > 50) hist.current.shift();
    hi.current = hist.current.length - 1;
  }, [doc]);

  const markDirty = useCallback(() => {
    onDirty();
    setSaveState('dirty');
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      saveRef.current?.().catch(() => {});
    }, 1200);
  }, [onDirty]);

  /** Tampilkan garis bantu pada koordinat halaman; `null` menyembunyikannya. */
  const drawGuides = useCallback((x, y) => {
    const vertical = guideV.current;
    const horizontal = guideH.current;
    if (vertical) {
      vertical.dataset.show = x === null ? 'false' : 'true';
      if (x !== null) vertical.style.setProperty('--x', round1(x) + 'px');
    }
    if (horizontal) {
      horizontal.dataset.show = y === null ? 'false' : 'true';
      if (y !== null) horizontal.style.setProperty('--y', round1(y) + 'px');
    }
  }, []);

  const commitBox = useCallback(
    (el) => {
      if (!el || !el.isConnected) return;
      const p = pageOf(doc, pageRef.current);
      if (!p) return;
      const region = el.dataset.region === '1';
      const raw = String(el.textContent || '').replace(/\u00a0/g, ' ');
      // Wilayah ragu mempertahankan pemisah baris supaya pengguna bisa mengetik
      // ulang beberapa baris dalam satu kotak.
      const text = (
        region ? raw.replace(/[ \t]+/g, ' ').replace(/[ \t]*\n[ \t]*/g, '\n') : raw.replace(/\s+/g, ' ')
      ).trim();
      let changed = false;
      if (el.dataset.i !== undefined) {
        const item = p.items[+el.dataset.i];
        if (item && item.text !== text) {
          item.before ??= item.text;
          item.text = text;
          // Penanda ini dipakai saat menyimpan PDF: pada halaman PDF digital
          // hanya baris yang benar-benar diubah yang ditutup dan ditulis ulang.
          item.edited = Boolean(item.moved) || Boolean(item.styleEdited) || item.before !== text;
          el.dataset.edited = String(item.edited);
          if (region) item.lines = Math.max(1, text.split('\n').length);
          changed = true;
        }
      } else if (el.dataset.t !== undefined) {
        const table = (p.tables || [])[+el.dataset.t];
        const r = +el.dataset.r;
        const c = +el.dataset.c;
        if (table && table.block) {
          const matrix = [table.block.headers, ...table.block.rows];
          if (matrix[r] && matrix[r][c] !== text) {
            matrix[r][c] = text;
            table.block = { headers: matrix[0], rows: matrix.slice(1) };
            changed = true;
          }
        }
      }
      el.classList.remove('is-editing');
      // Saat autosave berjalan pengguna masih bisa mengetik; jangan sentuh DOM
      // kotak yang sedang difokus agar posisi kursor tidak melompat.
      if (document.activeElement !== el) el.textContent = text;
      fitText(el);
      if (changed) {
        pushHistory();
        markDirty();
        bump();
      }
    },
    [doc, markDirty, pushHistory],
  );

  const commitActive = useCallback(() => {
    const el = document.activeElement;
    if (el && el.classList && (el.classList.contains('tx') || el.classList.contains('cell-tx'))) commitBox(el);
  }, [commitBox]);

  const save = useCallback(
    async (approve = false) => {
      while (pending.current) {
        const done = await pending.current;
        if (!done) return false;
      }
      const run = (async () => {
        commitActive();
        const pages = doc.result.pages
          .filter((p) => saved.current.get(p.page) !== pageSignature(p))
          .map((p) => pagePayload(p));
        if (!pages.length && !approve) {
          setSaveState('saved');
          onClean?.();
          return true;
        }
        if (!pages.length) pages.push(pagePayload(pageOf(doc, pageRef.current)));
        const signatures = new Map(doc.result.pages.map((p) => [p.page, pageSignature(p)]));
        setSaveState('saving');
        try {
          const res = await api('docs/' + doc.id, 'PUT', { rev: doc.rev, pages, approve });
          doc.rev += 1;
          if (res.status) doc.status = res.status;
          if (res.assessment && doc.result) doc.result.assessment = res.assessment;
          if (doc.result) doc.result.auto = false;
          saved.current = signatures;
          setSaveState('saved');
          setSavedAt(Date.now());
          bump();
          onClean?.();
          onSaved(doc);
          return true;
        } catch (err) {
          setSaveState('error');
          if (/diubah/i.test(err.message)) onConflict();
          else flash(err.message);
          return false;
        }
      })();
      pending.current = run;
      try {
        return await run;
      } finally {
        pending.current = null;
      }
    },
    [commitActive, doc, flash, onClean, onConflict, onSaved],
  );

  // Tombol Simpan di panel lain memakai fungsi yang sama dengan autosave.
  saveRef.current = save;
  useEffect(() => {
    if (!apiRef) return undefined;
    apiRef.current = { save };
    return () => {
      apiRef.current = null;
    };
  }, [apiRef, save]);

  useEffect(() => () => clearTimeout(saveTimer.current), []);

  // Menandai halaman sedang memakai kanvas layar penuh (lihat app.css). Di
  // ponsel, judul dokumen dan panel samping disembunyikan agar tidak ada
  // kontrol ganda yang tetap bisa difokus di belakang overlay.
  useEffect(() => {
    document.body.classList.add('canvas-open');
    return () => document.body.classList.remove('canvas-open');
  }, []);

  // Di layar sempit baris alat menggeser mendatar; pastikan panel Format yang
  // baru muncul ikut terlihat tanpa harus dicari dengan geseran.
  useEffect(() => {
    if (styleIndex === null && shapeSel === null) return;
    const row = document.querySelector('.ed-row.ed-tools');
    if (!row || row.scrollWidth <= row.clientWidth) return;
    const name = styleIndex !== null ? 'Format teks' : 'Format bentuk';
    const group = row.querySelector('[aria-label="' + name + '"]');
    if (!group) return;
    const delta = group.getBoundingClientRect().left - row.getBoundingClientRect().left;
    row.scrollBy({ left: Math.max(0, delta - 6), behavior: 'smooth' });
  }, [styleIndex, shapeSel]);

  // Ukuran awal: kanvas dipaskan ke lebar wadah sekali per halaman.
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    if (!fitDone.current) {
      const width = (host.clientWidth || 760) - (host.clientWidth < 420 ? 18 : 30);
      setZ(clamp(width / currentPage.width, 0.4, 2.4));
      fitDone.current = true;
    }
    host.querySelectorAll('.tx,.cell-tx').forEach(fitText);
  }, [currentPage, z, compare, page, doc]);

  // Putar layar atau ubah ukuran jendela: pas-kan ulang lebar halaman, kecuali
  // saat pengguna sedang mengetik atau menggeser elemen.
  useEffect(() => {
    const onResize = () => {
      const host = hostRef.current;
      const active = document.activeElement;
      if (!host || (active && active.closest && active.closest('.tx,.cell-tx'))) return;
      if (dragRef.current || shapeDrag.current) return;
      const width = (host.clientWidth || 760) - (host.clientWidth < 420 ? 18 : 30);
      setZ(clamp(width / currentPage.width, 0.4, 2.4));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [currentPage]);

  // Di ponsel, geser kiri/kanan di atas halaman untuk berpindah antara versi
  // asli dan hasil edit. Geseran yang dimulai dari teks/bentuk diabaikan karena
  // itu sedang memindahkan elemen.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    let start = null;

    const down = (event) => {
      if (event.pointerType === 'mouse' || tool) return;
      if (!window.matchMedia('(max-width: 700px)').matches) return;
      start = { x: event.clientX, y: event.clientY, id: event.pointerId, cancelled: false };
    };
    const move = (event) => {
      if (!start || event.pointerId !== start.id) return;
      if (dragRef.current || shapeDrag.current) start.cancelled = true;
    };
    const up = (event) => {
      if (!start || event.pointerId !== start.id) return;
      const dx = event.clientX - start.x;
      const dy = event.clientY - start.y;
      const swipe = !start.cancelled && Math.abs(dx) >= 56 && Math.abs(dx) > Math.abs(dy) * 1.6;
      start = null;
      if (!swipe) return;
      setCompare(dx < 0 ? false : true);
    };
    const cancel = () => {
      start = null;
    };

    host.addEventListener('pointerdown', down);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    return () => {
      host.removeEventListener('pointerdown', down);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
    };
  }, [tool]);

  // Font tertanam diunduh sekali, lalu semua kotak diukur ulang.
  useEffect(() => {
    if (!currentPage) return;
    for (const item of currentPage.items) {
      if (!/^[a-f0-9]{64}$/.test(item.fontId)) continue;
      const family = 'pdf-' + item.fontId;
      if ([...document.fonts].some((f) => f.family === family)) continue;
      const face = new FontFace(family, 'url(/api/docs/' + doc.id + '/fonts/' + item.fontId + ')', {
        weight: String(item.weight || (item.bold ? 700 : 400)),
        style: item.italic ? 'italic' : 'normal',
      });
      document.fonts.add(face);
      face
        .load()
        .then(() => {
          if (hostRef.current) hostRef.current.querySelectorAll('.tx').forEach(fitText);
        })
        .catch(() => {});
    }
  }, [currentPage, doc.id]);

  /** Kembalikan pilihan dan tampilan ke keadaan netral setelah pindah halaman. */
  const resetView = () => {
    setCompare(false);
    fitDone.current = false;
    setFocused(null);
    setStyleIndex(null);
    setShapeSel(null);
    setTool(null);
  };

  /** Terapkan satu rekaman riwayat; pindah halaman bila rekaman itu milik halaman lain. */
  const restore = (entry) => {
    if (!entry) return;
    if (entry.page !== pageRef.current) {
      resetView();
      pageRef.current = entry.page;
      setPage(entry.page);
    }
    applySnap(pageOf(doc, entry.page), entry.snap);
    bump();
    markDirty();
  };

  const undo = () => {
    commitActive();
    if (hi.current <= 0) return;
    hi.current -= 1;
    restore(hist.current[hi.current]);
  };

  const redo = () => {
    commitActive();
    if (hi.current >= hist.current.length - 1) return;
    hi.current += 1;
    restore(hist.current[hi.current]);
  };

  const goPage = (n) => {
    commitActive();
    const target = pageOf(doc, n);
    if (!target) return;
    pageRef.current = n;
    setPage(n);
    resetView();
    bump();
  };

  const zoomBy = (factor) => {
    fitDone.current = true;
    setZ((value) => clamp(value * factor, 0.4, 3));
  };

  const nudge = (el, key, step) => {
    const p = pageOf(doc, pageRef.current);
    const item = p && p.items[+el.dataset.i];
    if (!p || !item || item.region) return;
    const dx = key === 'ArrowLeft' ? -step : key === 'ArrowRight' ? step : 0;
    const dy = key === 'ArrowUp' ? -step : key === 'ArrowDown' ? step : 0;
    const w = item.right - item.x;
    const h = item.bottom - item.y;
    const nx = clamp(round1(item.x + dx), 0, Math.max(0, p.width - w));
    const ny = clamp(round1(item.y + dy), 0, Math.max(0, p.height - h));
    if (nx === item.x && ny === item.y) return;
    if (!item.moved) item.moved = { x: item.x, y: item.y, right: item.right, bottom: item.bottom };
    item.x = nx;
    item.y = ny;
    item.right = nx + w;
    item.bottom = ny + h;
    item.edited = true;
    el.dataset.edited = 'true';
    el.style.setProperty('--x', nx + 'px');
    el.style.setProperty('--y', ny + 'px');
    fitText(el);
    pushHistory();
    markDirty();
  };

  /** Ubah ukuran, font, atau ketebalan baris dari panel format. */
  const styleBox = useCallback(
    (patch) => {
      const p = pageOf(doc, pageRef.current);
      const item = p && styleIndex !== null ? p.items[styleIndex] : null;
      if (!p || !item) return;
      Object.assign(item, patch);
      item.before ??= item.text;
      item.edited = true;
      item.styleEdited = true;
      const box = hostRef.current && hostRef.current.querySelector('.tx[data-i="' + styleIndex + '"]');
      if (box) {
        if (patch.size !== undefined) {
          box.dataset.size = round1(item.size);
          box.style.setProperty('--size', round1(item.size));
        }
        if (patch.bold !== undefined) box.style.setProperty('--fw', item.bold ? 700 : 400);
        if (patch.weight !== undefined) box.style.setProperty('--fw', item.weight);
        if (patch.italic !== undefined) box.style.setProperty('--fi', item.italic ? 'italic' : 'normal');
        if (patch.font !== undefined) box.style.setProperty('--ff', "'" + item.font + "', Arial");
        if (patch.color !== undefined) {
          box.style.color = /^[0-9a-fA-F]{6}$/.test(item.color || '') ? '#' + item.color : '';
        }
        box.dataset.edited = 'true';
        fitText(box);
      }
      pushHistory();
      markDirty();
      bump();
    },
    [doc, styleIndex, markDirty, pushHistory],
  );

  /** Salin baris terpilih ke posisi sedikit di bawahnya. */
  const duplicateItem = useCallback(() => {
    const p = pageOf(doc, pageRef.current);
    if (!p || styleIndex === null || !p.items[styleIndex]) return;
    const src = p.items[styleIndex];
    const width = src.right - src.x;
    const height = src.bottom - src.y;
    const x = clamp(round1(src.x + 14), 0, Math.max(0, p.width - width));
    const y = clamp(round1(src.y + 14), 0, Math.max(0, p.height - height));
    const copy = {
      ...src,
      x,
      y,
      right: x + width,
      bottom: y + height,
      before: src.before ?? src.text,
      edited: true,
      styleEdited: true,
    };
    delete copy.moved;
    p.items.push(copy);
    setStyleIndex(p.items.length - 1);
    setFocused(p.items.length - 1);
    pushHistory();
    markDirty();
    bump();
  }, [doc, markDirty, pushHistory, styleIndex]);

  /** Hapus baris dari halaman. Teks dikosongkan agar indeks elemen lain tetap. */
  const deleteItem = useCallback(() => {
    const p = pageOf(doc, pageRef.current);
    if (!p || styleIndex === null || !p.items[styleIndex]) return;
    const item = p.items[styleIndex];
    item.before ??= item.text;
    item.text = '';
    item.edited = true;
    item.styleEdited = true;
    setStyleIndex(null);
    setFocused(null);
    pushHistory();
    markDirty();
    bump();
  }, [doc, markDirty, pushHistory, styleIndex]);

  const selectShape = (index) => {
    setShapeSel(index);
    setStyleIndex(null);
    setFocused(null);
  };

  const patchShape = useCallback(
    (patch) => {
      const p = pageOf(doc, pageRef.current);
      const shape = p && shapeSel !== null ? (p.shapes || [])[shapeSel] : null;
      if (!shape) return;
      Object.assign(shape, patch);
      pushHistory();
      markDirty();
      bump();
    },
    [doc, markDirty, pushHistory, shapeSel],
  );

  const duplicateShape = useCallback(() => {
    const p = pageOf(doc, pageRef.current);
    const shape = p && shapeSel !== null ? (p.shapes || [])[shapeSel] : null;
    if (!shape) return;
    if (!Array.isArray(p.shapes)) p.shapes = [];
    const dx = 14;
    const dy = 14;
    const copy = {
      ...shape,
      x: clamp(round1(shape.x + dx), 0, p.width),
      y: clamp(round1(shape.y + dy), 0, p.height),
      right: clamp(round1(shape.right + dx), 0, p.width),
      bottom: clamp(round1(shape.bottom + dy), 0, p.height),
    };
    p.shapes.push(copy);
    setShapeSel(p.shapes.length - 1);
    pushHistory();
    markDirty();
    bump();
  }, [doc, markDirty, pushHistory, shapeSel]);

  const deleteShape = useCallback(() => {
    const p = pageOf(doc, pageRef.current);
    if (!p || shapeSel === null || !Array.isArray(p.shapes)) return;
    p.shapes.splice(shapeSel, 1);
    setShapeSel(null);
    pushHistory();
    markDirty();
    bump();
  }, [doc, markDirty, pushHistory, shapeSel]);

  const moveShapeLayer = useCallback(
    (direction) => {
      const p = pageOf(doc, pageRef.current);
      if (!p || shapeSel === null || !Array.isArray(p.shapes)) return;
      const next = shapeSel + direction;
      if (next < 0 || next >= p.shapes.length) return;
      const [shape] = p.shapes.splice(shapeSel, 1);
      p.shapes.splice(next, 0, shape);
      setShapeSel(next);
      pushHistory();
      markDirty();
      bump();
    },
    [doc, markDirty, pushHistory, shapeSel],
  );

  /** Titik halaman dari sebuah kejadian pointer. */
  const pointOn = (event) => {
    const p = pageOf(doc, pageRef.current);
    const stage = stageRef.current;
    if (!p || !stage) return null;
    const rect = stage.getBoundingClientRect();
    return {
      p,
      x: clamp(round1((event.clientX - rect.left) / z), 0, p.width),
      y: clamp(round1((event.clientY - rect.top) / z), 0, p.height),
    };
  };

  /** Sisipkan teks baru. `preset` dipakai tombol simbol supaya ukurannya pas. */
  const addTextAt = useCallback(
    (x, y, preset) => {
      const p = pageOf(doc, pageRef.current);
      if (!p) return null;
      const base = styleIndex !== null ? p.items[styleIndex] : null;
      const font = preset?.font || (base && (base.fontName || base.font)) || 'Arial';
      const size = preset?.size || (base && base.size > 0 ? base.size : round1(14 * (p.scale || 1)));
      const height = round1(size * 1.4);
      const width = preset?.wide
        ? round1(size * 1.8)
        : Math.max(60, Math.min(round1(size * 7), Math.max(24, p.width - x)));
      const item = {
        text: preset?.text || 'Teks baru',
        x: clamp(x, 0, Math.max(0, p.width - 12)),
        y: clamp(y, 0, Math.max(0, p.height - 12)),
        size,
        font,
        fontName: font,
        weight: Number(base?.weight) || (base?.bold ? 700 : 400),
        bold: Boolean(base?.bold),
        italic: Boolean(base?.italic),
        edited: true,
      };
      if (base?.color) item.color = base.color;
      item.right = clamp(item.x + width, 0, p.width);
      item.bottom = clamp(item.y + height, 0, p.height);
      p.items.push(item);
      const index = p.items.length - 1;
      setStyleIndex(index);
      setFocused(index);
      setShapeSel(null);
      setTool(null);
      pushHistory();
      markDirty();
      bump();
      if (preset && preset.focus === false) return index;
      requestAnimationFrame(() => {
        const el = hostRef.current && hostRef.current.querySelector('.tx[data-i="' + index + '"]');
        if (el) focusBox(el);
      });
      return index;
    },
    [doc, markDirty, pushHistory, styleIndex],
  );

  /** Tambahkan bentuk kosong di titik tekan; ukuran menyusul saat digeser. */
  function addShapeAt(type, x, y) {
    const p = pageOf(doc, pageRef.current);
    if (!p) return null;
    if (!Array.isArray(p.shapes)) p.shapes = [];
    p.shapes.push({ type, x, y, right: x, bottom: y, color: inkColor(), thickness: 2 });
    const index = p.shapes.length - 1;
    setShapeSel(index);
    setStyleIndex(null);
    setFocused(null);
    bump();
    return index;
  }

  // Satu penangan untuk menyisipkan, menggeser, dan mengubah ukuran bentuk.
  // Alat sisip hanya bertahan sampai satu elemen ditempatkan.
  const shapeDrag = useRef(null);
  useEffect(() => {
    const target = hostRef.current;
    if (!target) return undefined;

    const down = (event) => {
      if (event.button !== 0) return;
      const node = event.target;
      const handle = node.closest && node.closest('[data-handle]');

      if (tool) {
        const point = pointOn(event);
        if (!point) return;
        if (tool === 'text') addTextAt(point.x, point.y);
        else {
          const index = addShapeAt(tool, point.x, point.y);
          shapeDrag.current = {
            mode: 'create',
            index,
            id: event.pointerId,
            zoom: z,
            from: { x: point.x, y: point.y },
            started: false,
            page: { w: point.p.width, h: point.p.height },
          };
        }
        event.preventDefault();
        return;
      }

      const hit = handle || (node.closest && node.closest('[data-shape]'));
      if (!hit) {
        // Klik di luar teks/bentuk melepas pilihan supaya panel Format tidak
        // tertinggal menunjuk elemen yang sudah tidak terlihat aktif.
        if (shapeSel !== null) setShapeSel(null);
        return;
      }
      const index = Number(handle ? handle.dataset.handle : hit.dataset.shape);
      const p = pageOf(doc, pageRef.current);
      const shape = p && Array.isArray(p.shapes) ? p.shapes[index] : null;
      if (!p || !shape) return;
      event.stopPropagation();
      setShapeSel(index);
      setStyleIndex(null);
      setFocused(null);
      shapeDrag.current = {
        mode: handle ? 'resize' : 'move',
        index,
        id: event.pointerId,
        zoom: z,
        x: event.clientX,
        y: event.clientY,
        started: false,
        orig: { x: shape.x, y: shape.y, right: shape.right, bottom: shape.bottom },
        page: { w: p.width, h: p.height },
      };
      try {
        hit.setPointerCapture(event.pointerId);
      } catch {
        /* pointer capture tidak selalu tersedia */
      }
    };

    const move = (event) => {
      const drag = shapeDrag.current;
      if (!drag || event.pointerId !== drag.id) return;
      const p = pageOf(doc, pageRef.current);
      const shape = p && Array.isArray(p.shapes) ? p.shapes[drag.index] : null;
      if (!p || !shape) return;

      if (drag.mode === 'create') {
        const point = pointOn(event);
        if (!point) return;
        if (!drag.started) {
          if (Math.abs(point.x - drag.from.x) < 3 && Math.abs(point.y - drag.from.y) < 3) return;
          drag.started = true;
        }
        shape.right = point.x;
        shape.bottom = point.y;
        bump();
        event.preventDefault();
        return;
      }

      const dx = (event.clientX - drag.x) / drag.zoom;
      const dy = (event.clientY - drag.y) / drag.zoom;
      if (!drag.started) {
        if (Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
        drag.started = true;
        if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
      }
      if (drag.mode === 'resize') {
        shape.right = clamp(round1(drag.orig.right + dx), 0, p.width);
        shape.bottom = clamp(round1(drag.orig.bottom + dy), 0, p.height);
      } else {
        // Geser utuh: batas halaman membatasi perpindahan, bukan mengecilkan bentuk.
        const moveX = clamp(dx, -drag.orig.x, Math.max(0, p.width - drag.orig.right));
        const moveY = clamp(dy, -drag.orig.y, Math.max(0, p.height - drag.orig.bottom));
        shape.x = round1(drag.orig.x + moveX);
        shape.y = round1(drag.orig.y + moveY);
        shape.right = round1(drag.orig.right + moveX);
        shape.bottom = round1(drag.orig.bottom + moveY);
      }
      bump();
      event.preventDefault();
    };

    const up = (event) => {
      const drag = shapeDrag.current;
      if (!drag || (event && event.pointerId !== drag.id)) return;
      shapeDrag.current = null;
      const p = pageOf(doc, pageRef.current);
      const shape = p && Array.isArray(p.shapes) ? p.shapes[drag.index] : null;
      if (!shape) return;

      if (drag.mode === 'create') {
        // Klik tanpa geser tetap menghasilkan bentuk dengan ukuran awal.
        if (Math.abs(shape.right - shape.x) < 8 && Math.abs(shape.bottom - shape.y) < 8) {
          const stroke = shape.type === 'line' || shape.type === 'arrow';
          shape.right = clamp(shape.x + (stroke ? 120 : 140), 0, p.width);
          shape.bottom = clamp(shape.y + (stroke ? 0 : 80), 0, p.height);
        }
        setTool(null);
        pushHistory();
        markDirty();
        bump();
        return;
      }
      if (!drag.started) return;
      pushHistory();
      markDirty();
      bump();
    };

    target.addEventListener('pointerdown', down);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    return () => {
      target.removeEventListener('pointerdown', down);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
  }, [addTextAt, doc, markDirty, pushHistory, shapeSel, tool, z]);

  // Geser kotak dengan tarik. Klik tanpa menggeser tetap dipakai untuk mengetik.
  useEffect(() => {
    const target = hostRef.current;
    if (!target) return undefined;

    const clearPress = (drag) => {
      if (drag && drag.timer) clearTimeout(drag.timer);
      if (drag) drag.timer = null;
    };

    const down = (event) => {
      if (event.button !== 0) return;
      const el = event.target.closest && event.target.closest('.tx[data-drag="1"]');
      if (!el) return;
      // Fokus ke teks berarti bentuk tidak lagi jadi pilihan aktif.
      setShapeSel((current) => (current === null ? current : null));
      const p = pageOf(doc, pageRef.current);
      const item = p && p.items[+el.dataset.i];
      if (!p || !item) return;
      const drag = {
        el,
        item,
        id: event.pointerId,
        touch: event.pointerType === 'touch',
        x: event.clientX,
        y: event.clientY,
        dx: 0,
        dy: 0,
        before: { x: item.x, y: item.y, right: item.right, bottom: item.bottom },
        page: { w: p.width, h: p.height },
        started: false,
        // Di layar sentuh, seret baru aktif setelah tekan-tahan. Tanpa ini
        // usapan vertikal yang dimulai di atas teks memindahkan baris alih-alih
        // menggulir halaman.
        armed: event.pointerType !== 'touch',
        timer: null,
      };
      if (drag.touch) {
        drag.timer = setTimeout(() => {
          if (dragRef.current !== drag) return;
          drag.armed = true;
          drag.timer = null;
          drag.el.classList.add('is-armed');
        }, 280);
      }
      dragRef.current = drag;
    };

    const move = (event) => {
      const drag = dragRef.current;
      if (!drag || event.pointerId !== drag.id) return;
      const dx = event.clientX - drag.x;
      const dy = event.clientY - drag.y;
      // Usapan sebelum tekan-tahan selesai = niat menggulir, bukan menyeret.
      if (drag.touch && !drag.armed) {
        if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
        clearPress(drag);
        dragRef.current = null;
        return;
      }
      const min = drag.touch ? 2 : 4;
      if (!drag.started) {
        if (Math.abs(dx) < min && Math.abs(dy) < min) return;
        clearPress(drag);
        drag.started = true;
        drag.el.classList.add('is-dragging');
        const stage = drag.el.closest('.page-stage');
        if (stage) stage.dataset.dragging = 'true';
        // Lepas fokus lebih dulu supaya seleksi teks tidak ikut bergeser bersama kotak.
        if (document.activeElement === drag.el) drag.el.blur();
        const selection = window.getSelection();
        if (selection) selection.removeAllRanges();
        try {
          drag.el.setPointerCapture(event.pointerId);
        } catch {
          /* pointer capture tidak selalu tersedia */
        }
      }
      const w = drag.before.right - drag.before.x;
      const h = drag.before.bottom - drag.before.y;
      let nx = clamp(round1(drag.before.x + dx / z), 0, Math.max(0, drag.page.w - w));
      let ny = clamp(round1(drag.before.y + dy / z), 0, Math.max(0, drag.page.h - h));
      // Menempelkan tepi kotak ke baris/bentuk lain di dekatnya. Tanpa ini teks
      // hasil geser sering berhenti 2–3 pt dari acuan dan terlihat tidak lurus.
      const page = pageOf(doc, pageRef.current);
      let snapX = null;
      let snapY = null;
      if (page) {
        const tolerance = SNAP_PX / z;
        const lines = snapLines(page, drag.item);
        snapX = nearestEdge([nx, nx + w], lines.xs, tolerance);
        if (snapX) nx = clamp(round1(nx + snapX.distance), 0, Math.max(0, drag.page.w - w));
        snapY = nearestEdge([ny, ny + h], lines.ys, tolerance);
        if (snapY) ny = clamp(round1(ny + snapY.distance), 0, Math.max(0, drag.page.h - h));
      }
      drawGuides(snapX ? snapX.at : null, snapY ? snapY.at : null);
      drag.dx = nx - drag.before.x;
      drag.dy = ny - drag.before.y;
      drag.item.x = nx;
      drag.item.y = ny;
      drag.item.right = nx + w;
      drag.item.bottom = ny + h;
      drag.el.style.setProperty('--x', nx + 'px');
      drag.el.style.setProperty('--y', ny + 'px');
      event.preventDefault();
    };

    const up = (event) => {
      const drag = dragRef.current;
      if (!drag || (event && event.pointerId !== drag.id)) return;
      dragRef.current = null;
      clearPress(drag);
      const wasArmed = drag.touch && drag.armed;
      drag.el.classList.remove('is-armed');
      // Tekan-tahan tanpa geser bukan niat mengetik: jangan sampai papan ketik
      // terbuka karena sentuhan panjang dianggap klik.
      if (wasArmed && !drag.started) {
        const block = (click) => {
          click.preventDefault();
          click.stopPropagation();
          drag.el.removeEventListener('click', block, true);
        };
        drag.el.addEventListener('click', block, true);
        setTimeout(() => drag.el.removeEventListener('click', block, true), 500);
      }
      drawGuides(null, null);
      drag.el.classList.remove('is-dragging');
      const stage = drag.el.closest('.page-stage');
      if (stage) delete stage.dataset.dragging;
      if (!drag.started || (Math.abs(drag.dx) < 0.1 && Math.abs(drag.dy) < 0.1)) return;
      if (!drag.item.moved) drag.item.moved = { ...drag.before };
      drag.item.edited = true;
      drag.el.dataset.edited = 'true';
      fitText(drag.el);
      pushHistory();
      markDirty();
      bump();
    };

    // Selama seret sentuh sudah aktif, gulir dinetralkan. Kalau tidak, Chrome
    // menganggap usapan sebagai pan dan mengirim `pointercancel` di tengah jalan.
    const blockScroll = (event) => {
      const drag = dragRef.current;
      if (drag && drag.touch && drag.armed && event.cancelable) event.preventDefault();
    };

    target.addEventListener('pointerdown', down);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    window.addEventListener('touchmove', blockScroll, { passive: false });
    return () => {
      const drag = dragRef.current;
      if (drag) clearPress(drag);
      target.removeEventListener('pointerdown', down);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      window.removeEventListener('touchmove', blockScroll);
    };
  }, [doc, drawGuides, markDirty, pushHistory, z]);

  // Pintasan papan ketik. `Ctrl+S` menyimpan, `Ctrl+Z`/`Ctrl+Y` urungkan,
  // `Spasi` menampilkan dokumen asli selama ditahan.
  const spaceRef = useRef(false);
  useEffect(() => {
    const keydown = (event) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey) {
        const key = event.key.toLowerCase();
        if (key === 's') {
          event.preventDefault();
          save().then((ok) => {
            if (ok) flash('Koreksi tersimpan.');
          });
          return;
        }
        if (key === 'z') {
          event.preventDefault();
          if (event.shiftKey) redo();
          else undo();
          return;
        }
        if (key === 'y') {
          event.preventDefault();
          redo();
          return;
        }
        if (key === 'd') {
          event.preventDefault();
          if (shapeSel !== null) duplicateShape();
          else if (styleIndex !== null) duplicateItem();
          return;
        }
      }
      if (event.key === 'Escape' && tool) {
        setTool(null);
        return;
      }
      if (
        event.key === 'Escape' &&
        shapeSel !== null &&
        !(event.target.closest && event.target.closest('.tx,.cell-tx'))
      ) {
        setShapeSel(null);
        return;
      }
      // Hapus elemen terpilih. Tidak aktif saat mengetik atau saat fokus berada
      // di kontrol toolbar, supaya teks dan tombol tetap bisa dipakai normal.
      if (
        (event.key === 'Delete' || event.key === 'Backspace') &&
        shapeSel !== null &&
        !event.target.isContentEditable &&
        !/^(INPUT|TEXTAREA|SELECT|BUTTON|A)$/.test(event.target.tagName)
      ) {
        event.preventDefault();
        deleteShape();
        return;
      }
      const box = event.target.closest && event.target.closest('.tx,.cell-tx');
      if (box) {
        if (event.altKey && !event.ctrlKey && !event.metaKey && /^Arrow(Left|Right|Up|Down)$/.test(event.key)) {
          event.preventDefault();
          nudge(box, event.key, event.shiftKey ? 10 : 1);
          return;
        }
        if (event.key === 'Enter' || event.key === 'Tab') {
          if (event.key === 'Enter' && event.shiftKey && box.dataset.region === '1') {
            markDirty();
            return;
          }
          event.preventDefault();
          commitBox(box);
          const boxes = [...hostRef.current.querySelectorAll('.tx,.cell-tx')];
          const index = boxes.indexOf(box);
          focusBox(boxes[clamp(index + (event.shiftKey ? -1 : 1), 0, boxes.length - 1)]);
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          box.textContent = box.dataset.before || '';
          commitBox(box);
          box.blur();
          return;
        }
        return;
      }
      if (
        event.key === ' ' &&
        !/^(INPUT|TEXTAREA|SELECT|BUTTON|A)$/.test(event.target.tagName) &&
        !event.target.isContentEditable
      ) {
        if (!spaceRef.current) {
          spaceRef.current = true;
          setCompare(true);
        }
        event.preventDefault();
        return;
      }
      if (event.altKey) return;
      if (event.key === '+' || event.key === '=') zoomBy(1.2);
      if (event.key === '-') zoomBy(1 / 1.2);
      if (event.key === '0') {
        fitDone.current = true;
        setZ(1);
      }
    };
    const keyup = (event) => {
      if (event.key === ' ' && spaceRef.current) {
        spaceRef.current = false;
        setCompare(false);
      }
    };
    window.addEventListener('keydown', keydown);
    window.addEventListener('keyup', keyup);
    return () => {
      window.removeEventListener('keydown', keydown);
      window.removeEventListener('keyup', keyup);
    };
  });

  if (!currentPage) return null;

  // Di menu PDF Editor tabel tidak digambar sebagai sel: semua teks diedit
  // sebagai baris supaya apa yang terlihat sama dengan hasil simpan PDF.
  const tables = pdf ? [] : overlayTables(currentPage);
  const uncertain = countUncertain(currentPage, tables);
  const rendered =
    pdf && currentPage.items.some((i) => i.edited) && saved.current.get(currentPage.page) === pageSignature(currentPage);

  const boxes = [];
  // Penanda di tepi kiri halaman untuk baris ragu. Dipisah dari kotak teks
  // supaya garisnya tidak menimpa huruf dan tidak menambah tinggi baris.
  const ragu = [];
  currentPage.items.forEach((item, index) => {
    // Teks yang dikosongkan lewat tombol Hapus tidak digambar lagi, sama seperti
    // hasil ekspor PDF yang juga melewati baris kosong.
    if (!String(item.text ?? '').trim()) return;
    const cx = (item.x + item.right) / 2;
    const cy = (item.y + item.bottom) / 2;
    if (tables.length && insideAnyTable(tables, cx, cy)) return;
    const h0 = Math.max(6, item.bottom - item.y);
    const w = Math.max(8, item.right - item.x);
    // Ukuran font hasil deteksi dan jumlah baris membuat satu kotak bisa berisi
    // beberapa baris (wilayah ragu), bukan satu baris yang dipaksa muat.
    const size = Number.isFinite(item.size) && item.size > 0 ? item.size : h0;
    const lines = Math.max(1, Number.isFinite(item.lines) ? item.lines : String(item.text || '').split('\n').length);
    const region = item.region === true || lines > 1;
    const grow = pdf && !region;
    const h = region ? Math.max(h0, lines * size * 1.15) : h0;
    const isUncertain = typeof item.conf === 'number' && item.conf < 75;
    const source = item.moved || item;
    const paper = /^[0-9a-f]{6}$/i.test(item.paper) ? item.paper : 'ffffff';
    const family = (item.fontName || item.font || 'Arial').replace(/[^a-zA-Z0-9 .+-]/g, '');
    const embedded = /^[a-f0-9]{64}$/.test(item.fontId) ? 'pdf-' + item.fontId + ',' : '';
    const label =
      [
        region ? 'Wilayah teks' : 'Baris',
        itemFontLabel(item),
        `ukuran sekitar ${round1(size / (currentPage.scale || 1))} poin`,
        region ? `${lines} baris` : '',
        typeof item.conf === 'number' ? `keyakinan ${Math.round(item.conf)} persen` : '',
        isUncertain ? 'perlu diperiksa' : '',
      ]
        .filter(Boolean)
        .join(', ') + (pdf ? ', bisa digeser' : '');

    if (isUncertain) {
      // Tanda kecil di margin kiri, sejajar dengan baris. Batangnya 3px dan
      // tidak lebih tinggi dari baris supaya tetap tenang di halaman padat.
      const tickH = Math.max(6, Math.min(h, 22));
      ragu.push({
        key: 'r' + index,
        x: Math.max(2, Math.min(source.x - 9, currentPage.width - 10)),
        y: source.y + Math.max(0, (h - tickH) / 2),
        h: tickH,
      });
    }

    boxes.push({
      y: item.y,
      x: item.x,
      key: 'i' + index,
      node: (
        <span key={'b' + index}>
          {pdf ? (
            <span
              className="pdf-mask"
              aria-hidden="true"
              style={{
                backgroundColor: '#' + paper,
                '--x': round1(source.x) + 'px',
                '--y': round1(source.y) + 'px',
                '--w': round1(source.right - source.x) + 'px',
                '--h': round1(source.bottom - source.y) + 'px',
              }}
            />
          ) : null}
          <span
            className={
              'tx' + (isUncertain ? ' is-uncertain' : '') + (region ? ' is-region' : '') + (grow ? ' is-grow' : '')
            }
            role="textbox"
            tabIndex={0}
            aria-label={label}
            title={
              [
                region
                  ? `Wilayah ragu: sekitar ${round1(size / (currentPage.scale || 1))} pt, ${lines} baris. Klik untuk mengetik ulang.`
                  : grow
                    ? 'Kotak memanjang ke kanan bila teks lebih panjang.'
                    : '',
                pdf ? 'Tarik atau Alt+panah untuk memindahkan.' : '',
              ]
                .filter(Boolean)
                .join(' ') || undefined
            }
            data-i={index}
            data-edited={item.edited ? 'true' : 'false'}
            data-size={round1(size)}
            data-lines={lines}
            data-baseline={grow && Number.isFinite(item.baseline) ? item.baseline - source.y : undefined}
            data-region={region ? '1' : undefined}
            data-grow={grow ? '1' : undefined}
            data-drag={pdf ? '1' : undefined}
            contentEditable
            suppressContentEditableWarning
            spellCheck={false}
            style={{
              '--x': round1(item.x) + 'px',
              '--y': round1(item.y) + 'px',
              '--w': round1(w) + 'px',
              '--h': round1(h) + 'px',
              '--size': round1(size),
              '--ff': (embedded || '') + "'" + family + "', Arial",
              '--fw': Number(item.weight) || (item.bold ? 700 : 400),
              '--fi': item.italic ? 'italic' : undefined,
              color: typeof item.color === 'string' && /^[0-9a-fA-F]{6}$/.test(item.color) ? '#' + item.color : undefined,
            }}
            onFocus={(event) => {
              const el = event.currentTarget;
              // Simpan teks sebelum diedit supaya Esc bisa membatalkan sesi ini.
              el.dataset.before = el.textContent;
              el.classList.add('is-editing');
              selectBox(el);
              setFocused(index);
              if (pdf) setStyleIndex(index);
            }}
            onBlur={(event) => {
              commitBox(event.currentTarget);
              setFocused((current) => (current === index ? null : current));
            }}
          >
            {item.text}
          </span>
        </span>
      ),
    });
  });

  const cells = [];
  tables.forEach((table, ti) => {
    const matrix = [table.block.headers, ...table.block.rows];
    matrix.forEach((values, ri) => {
      const band = table.bands[ri];
      if (!band) return;
      values.forEach((value, ci) => {
        const col = table.columns[ci];
        if (!col) return;
        cells.push(
          <div
            key={'c' + ti + '-' + ri + '-' + ci}
            className={'cell-tx' + (ri === 0 ? ' is-head' : '')}
            role="textbox"
            tabIndex={0}
            aria-label={`Tabel ${ti + 1}, baris ${ri + 1}, kolom ${ci + 1}`}
            data-t={ti}
            data-r={ri}
            data-c={ci}
            contentEditable
            suppressContentEditableWarning
            spellCheck={false}
            style={{
              '--x': round1(col.x0) + 'px',
              '--y': round1(band.top) + 'px',
              '--w': round1(Math.max(8, col.x1 - col.x0)) + 'px',
              '--h': round1(Math.max(6, band.bottom - band.top)) + 'px',
            }}
            onFocus={(event) => {
              const el = event.currentTarget;
              el.dataset.before = el.textContent;
              el.classList.add('is-editing');
              selectBox(el);
            }}
            onBlur={(event) => commitBox(event.currentTarget)}
          >
            {value}
          </div>,
        );
      });
    });
  });

  boxes.sort((a, b) => a.y - b.y || a.x - b.x);

  const pageUrl = '/api/docs/' + doc.id + '/pages/' + currentPage.page;
  const background = pdf || compare ? 'original' : 'background';
  const index = doc.result.pages.findIndex((p) => p.page === page);

  // Info kotak yang sedang disunting: font, ukuran, jumlah baris, keyakinan.
  const focusItem = focused !== null ? currentPage.items[focused] : null;
  const styleItem = styleIndex !== null ? currentPage.items[styleIndex] : null;
  const styleSize = styleItem
    ? Number.isFinite(styleItem.size) && styleItem.size > 0
      ? styleItem.size
      : round1(styleItem.bottom - styleItem.y)
    : 0;
  const focusLines = focusItem ? Math.max(1, Number.isFinite(focusItem.lines) ? focusItem.lines : 1) : 0;
  const infoText = focusItem
    ? [
        itemFontLabel(focusItem),
        `${currentPage.method === 'Teks PDF' ? '' : '±'}${round1(
          (Number.isFinite(focusItem.size) && focusItem.size > 0 ? focusItem.size : round1(focusItem.bottom - focusItem.y)) /
            (currentPage.scale || 1),
        )} pt`,
        `${focusLines} baris`,
        typeof focusItem.conf === 'number' ? `keyakinan ${Math.round(focusItem.conf)}%` : '',
      ]
        .filter(Boolean)
        .join(' · ')
    : '';
  const showStyle = Boolean(pdf && styleItem);
  const styleOrigin = styleItem ? styleItem.moved || styleItem : null;
  const shape = shapeSel !== null ? (currentPage.shapes || [])[shapeSel] : null;
  const shapeEnd = (currentPage.shapes || []).length - 1;
  // Area sentuh handle diperbesar di layar sempit supaya tetap bisa dijepit.
  const handleTouch = Math.round(clamp(26 / Math.max(z, 0.4), 14, 72));
  const shapeSize = shape ? Math.max(0.5, Number(shape.thickness) || 2) : 2;
  const formatFont = styleItem ? styleItem.fontName || styleItem.font || 'Arial' : 'Arial';
  const formatWeight = styleItem && Number(styleItem.weight) >= 600 ? 700 : 400;
  const selectedColor = shape
    ? /^[0-9a-fA-F]{6}$/.test(shape.color || '')
      ? shape.color
      : inkColor()
    : styleItem && /^[0-9a-fA-F]{6}$/.test(styleItem.color || '')
      ? styleItem.color
      : inkColor();
  const toolLabel = tool ? (SHAPE_TOOLS.find(([id]) => id === tool) || [])[1] : '';
  const thicknessOf = (s) => Math.max(0.5, Number(s.thickness) || 2);
  const strokeOf = (s) => '#' + (/^[0-9a-fA-F]{6}$/.test(s.color || '') ? s.color : inkColor());
  const fillOf = (s) => {
    if (/^[0-9a-fA-F]{6}$/.test(s.fillColor || '')) return s.fillColor;
    if (/^[0-9a-fA-F]{6}$/.test(s.color || '')) return s.color;
    return inkColor();
  };

  return (
    <>
      <div className="editor-toolbar" role="toolbar" aria-label="Alat editor">
        <div className="ed-row">
          <div className="ed-group ed-mobile-only" role="group" aria-label="Keluar dari kanvas">
            {onBack ? (
              <button type="button" className="ed-btn" onClick={onBack}>
                <Icon name="chevron-left" />
                <span>Kembali</span>
              </button>
            ) : null}
            {onListMode ? (
              <button type="button" className="ed-btn" onClick={onListMode}>
                Daftar
              </button>
            ) : null}
          </div>
          <div className="ed-group" role="group" aria-label="Halaman">
            <button
              type="button"
              className="ed-btn"
              disabled={index <= 0}
              aria-label="Halaman sebelumnya"
              onClick={() => goPage(doc.result.pages[index - 1].page)}
            >
              <Icon name="chevron-left" />
            </button>
            <span className="ed-page" aria-live="polite">
              Halaman {index + 1} / {doc.result.pages.length}
            </span>
            <button
              type="button"
              className="ed-btn"
              disabled={index >= doc.result.pages.length - 1}
              aria-label="Halaman berikutnya"
              onClick={() => goPage(doc.result.pages[index + 1].page)}
            >
              <Icon name="chevron-right" />
            </button>
          </div>
          <div className="ed-group" role="group" aria-label="Perbesaran">
            <button type="button" className="ed-btn" aria-label="Perkecil" onClick={() => zoomBy(1 / 1.2)}>
              −
            </button>
            <span className="ed-zoom">{Math.round(z * 100)}%</span>
            <button type="button" className="ed-btn" aria-label="Perbesar" onClick={() => zoomBy(1.2)}>
              +
            </button>
            <button
              type="button"
              className="ed-btn"
              onClick={() => {
                fitDone.current = true;
                setZ(1);
              }}
            >
              Reset
            </button>
          </div>
          <button type="button" className="ed-btn" aria-pressed={compare} onClick={() => setCompare((v) => !v)}>
            {compare ? 'Lihat bersih' : 'Lihat asli'}
          </button>
          <button
            type="button"
            className="ed-btn"
            aria-pressed={onlyUncertain}
            disabled={!uncertain && !onlyUncertain}
            title={uncertain ? 'Tampilkan hanya teks dengan keyakinan rendah' : 'Semua teks sudah dibaca dengan yakin'}
            onClick={() => setOnlyUncertain((v) => !v)}
          >
            Hanya ragu{uncertain ? ` (${uncertain})` : ''}
          </button>
          <span className="save-state" data-state={saveState} role="status" aria-live="polite">
            {saveLabel(saveState, savedAt)}
          </span>
        </div>

        {pdf ? (
          <div className="ed-row ed-tools">
            <div className="ed-group" role="group" aria-label="Sisipkan elemen">
              <span className="ed-label">Sisip</span>
              {SHAPE_TOOLS.map(([id, label, hint]) => (
                <button
                  key={id}
                  type="button"
                  className="ed-btn"
                  aria-pressed={tool === id}
                  title={hint}
                  onClick={() => setTool(tool === id ? null : id)}
                >
                  {label}
                </button>
              ))}
              <label className="ed-select-wrap">
                <span className="sr-only">Sisipkan simbol</span>
                <select
                  className="ed-select"
                  value=""
                  onChange={(event) => {
                    const symbol = event.target.value;
                    if (!symbol) return;
                    const p = pageOf(doc, page);
                    if (p) {
                      addTextAt(p.width / 2 - 16, p.height / 2, {
                        text: symbol,
                        size: round1(24 * (p.scale || 1)),
                        wide: true,
                        focus: false,
                      });
                    }
                  }}
                >
                  <option value="">Simbol…</option>
                  {SYMBOLS.map((symbol) => (
                    <option key={symbol} value={symbol}>
                      {symbol}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {styleItem ? (
              <div className="ed-group" role="group" aria-label="Format teks">
                <span className="ed-label">Format</span>
                <label className="ed-field">
                  <span className="ed-field-name">Font</span>
                  <select
                    className="ed-select"
                    value={formatFont}
                    onChange={(event) => styleBox({ font: event.target.value, fontName: event.target.value })}
                  >
                    {FONT_CHOICES.map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="ed-field">
                  <span className="ed-field-name">Ukuran</span>
                  <input
                    key={'pt' + styleIndex}
                    className="ed-input"
                    type="number"
                    min="4"
                    max="120"
                    step="0.5"
                    defaultValue={round1(styleSize / (currentPage.scale || 1))}
                    onChange={(event) => {
                      const value = event.target.valueAsNumber;
                      if (!Number.isFinite(value) || value <= 0) return;
                      styleBox({ size: Math.min(200, value * (currentPage.scale || 1)) });
                    }}
                  />
                </label>
                <label className="ed-field">
                  <span className="ed-field-name">Ketebalan</span>
                  <select
                    className="ed-select"
                    value={formatWeight}
                    onChange={(event) => {
                      const weight = Number(event.target.value);
                      styleBox({ weight, bold: weight >= 700 });
                    }}
                  >
                    {WEIGHT_CHOICES.map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  className="ed-btn ed-italic"
                  aria-pressed={Boolean(styleItem.italic)}
                  aria-label="Huruf miring"
                  title="Huruf miring"
                  onClick={() => styleBox({ italic: !styleItem.italic })}
                >
                  I
                </button>
                <label className="ed-field ed-color">
                  <span className="ed-field-name">Warna</span>
                  <input
                    type="color"
                    value={'#' + selectedColor}
                    onChange={(event) => styleBox({ color: event.target.value.replace('#', '') })}
                  />
                </label>
                {showStyle && styleOrigin && currentPage.method !== 'Teks PDF' ? (
                  <span
                    className="scan-sample"
                    role="img"
                    aria-label="Potongan teks asli"
                    title="Potongan teks asli"
                    style={{
                      width: round1(styleOrigin.right - styleOrigin.x) + 'px',
                      height: round1(styleOrigin.bottom - styleOrigin.y) + 'px',
                      backgroundImage: `url('/api/docs/${doc.id}/pages/${currentPage.page}/original')`,
                      backgroundSize: `${currentPage.width}px ${currentPage.height}px`,
                      backgroundPosition: `-${styleOrigin.x}px -${styleOrigin.y}px`,
                    }}
                  />
                ) : null}
              </div>
            ) : null}

            {shape ? (
              <div className="ed-group" role="group" aria-label="Format bentuk">
                <span className="ed-label">{SHAPE_LABEL[shape.type] || 'Bentuk'}</span>
                <label className="ed-field ed-color">
                  <span className="ed-field-name">Warna</span>
                  <input
                    type="color"
                    value={'#' + selectedColor}
                    onChange={(event) => patchShape({ color: event.target.value.replace('#', '') })}
                  />
                </label>
                <label className="ed-field">
                  <span className="ed-field-name">Tebal</span>
                  <input
                    key={'th' + shapeSel}
                    className="ed-input is-narrow"
                    type="number"
                    min="0.5"
                    max="20"
                    step="0.5"
                    defaultValue={shapeSize}
                    onChange={(event) => {
                      const value = event.target.valueAsNumber;
                      if (!Number.isFinite(value) || value <= 0) return;
                      patchShape({ thickness: Math.min(20, value) });
                    }}
                  />
                </label>
                {shape.type === 'rect' || shape.type === 'ellipse' ? (
                  <label className="ed-check">
                    <input
                      type="checkbox"
                      checked={shape.fill === true}
                      onChange={(event) => patchShape({ fill: event.target.checked })}
                    />{' '}
                    Isi
                  </label>
                ) : null}
                <button
                  type="button"
                  className="ed-btn"
                  aria-label="Kirim ke belakang"
                  title="Kirim ke belakang"
                  disabled={shapeSel <= 0}
                  onClick={() => moveShapeLayer(-1)}
                >
                  <Icon name="layers-half" />
                </button>
                <button
                  type="button"
                  className="ed-btn"
                  aria-label="Bawa ke depan"
                  title="Bawa ke depan"
                  disabled={shapeSel >= shapeEnd}
                  onClick={() => moveShapeLayer(1)}
                >
                  <Icon name="layers" />
                </button>
              </div>
            ) : null}

            <div className="ed-group" role="group" aria-label="Elemen terpilih">
              <span className="ed-label">Elemen</span>
              <button
                type="button"
                className="ed-btn"
                disabled={!styleItem && !shape}
                title="Duplikat (Ctrl+D)"
                onClick={() => (shape ? duplicateShape() : duplicateItem())}
              >
                Duplikat
              </button>
              <button
                type="button"
                className="ed-btn ed-danger"
                disabled={!styleItem && !shape}
                title="Hapus (Del)"
                onClick={() => (shape ? deleteShape() : deleteItem())}
              >
                Hapus
              </button>
            </div>

            <span className="ed-hintbar" role="status" aria-live="polite">
              {tool ? `Klik atau tarik di halaman untuk menaruh ${toolLabel.toLowerCase()}. Esc untuk batal.` : infoText}
            </span>
          </div>
        ) : null}
      </div>

      <div className="editor-host" ref={hostRef}>
        <div
          className="page-stage"
          ref={stageRef}
          data-tool={tool || undefined}
          data-pdf={pdf ? 'true' : 'false'}
          data-compare={compare ? 'true' : 'false'}
          data-uncertain={onlyUncertain ? 'true' : 'false'}
          data-rendered={rendered ? 'true' : 'false'}
          role="group"
          aria-label={`Halaman ${currentPage.page} dari ${doc.result.pages.length}`}
          style={{
            '--clean': `url('${pageUrl}/background')`,
            '--pw': round1(currentPage.width) + 'px',
            '--ph': round1(currentPage.height) + 'px',
            '--z': z,
          }}
        >
          <img
            className="page-bg"
            src={`${pageUrl}/${background}`}
            alt={`Halaman ${currentPage.page}`}
            width={Math.round(currentPage.width)}
            height={Math.round(currentPage.height)}
          />
          {pdf ? (
            <img className="edited-preview" alt="" hidden={!rendered} src={rendered ? `${pageUrl}/edited?rev=${doc.rev}` : undefined} />
          ) : null}
          <div className="tx-layer">
            {boxes.map((box) => box.node)}
            {cells}
            {(currentPage.shapes || []).length || shape ? (
              <svg
                className="shape-layer"
                viewBox={`0 0 ${round1(currentPage.width)} ${round1(currentPage.height)}`}
                preserveAspectRatio="none"
                role="group"
                aria-label="Bentuk tambahan pada halaman"
              >
                {(currentPage.shapes || []).map((s, si) => {
                  const color = strokeOf(s);
                  const weight = thicknessOf(s);
                  const label = `${SHAPE_LABEL[s.type] || 'Bentuk'} ${si + 1}`;
                  const props = {
                    'data-shape': si,
                    tabIndex: 0,
                    role: 'img',
                    'aria-label': label,
                    className: 'shape-hit' + (shapeSel === si ? ' is-selected' : ''),
                    onFocus: () => selectShape(si),
                  };
                  if (s.type === 'line' || s.type === 'arrow') {
                    const head = Math.max(6, weight * 3.2);
                    const angle = Math.atan2(s.bottom - s.y, s.right - s.x);
                    return (
                      <g key={'sh' + si} {...props}>
                        <title>{label}</title>
                        {/* Bidang sentuh transparan: garis 2px terlalu sulit diklik. */}
                        <line
                          x1={s.x}
                          y1={s.y}
                          x2={s.right}
                          y2={s.bottom}
                          stroke="transparent"
                          strokeWidth={Math.max(14, weight * 3)}
                          strokeLinecap="round"
                        />
                        <line
                          x1={s.x}
                          y1={s.y}
                          x2={s.right}
                          y2={s.bottom}
                          stroke={color}
                          strokeWidth={weight}
                          strokeLinecap="round"
                        />
                        {s.type === 'arrow'
                          ? [-1, 1].map((side) => {
                              const theta = angle + (side * Math.PI) / 6;
                              return (
                                <line
                                  key={side}
                                  x1={s.right - head * Math.cos(theta)}
                                  y1={s.bottom - head * Math.sin(theta)}
                                  x2={s.right}
                                  y2={s.bottom}
                                  stroke={color}
                                  strokeWidth={weight}
                                  strokeLinecap="round"
                                />
                              );
                            })
                          : null}
                      </g>
                    );
                  }
                  const left = Math.min(s.x, s.right);
                  const top = Math.min(s.y, s.bottom);
                  const boxW = Math.max(1, Math.abs(s.right - s.x));
                  const boxH = Math.max(1, Math.abs(s.bottom - s.y));
                  const fill = s.fill === true ? '#' + fillOf(s) : 'none';
                  const shared = { fill, stroke: color, strokeWidth: weight };
                  return s.type === 'ellipse' ? (
                    <ellipse
                      key={'sh' + si}
                      {...props}
                      cx={left + boxW / 2}
                      cy={top + boxH / 2}
                      rx={boxW / 2}
                      ry={boxH / 2}
                      {...shared}
                    >
                      <title>{label}</title>
                    </ellipse>
                  ) : (
                    <rect key={'sh' + si} {...props} x={left} y={top} width={boxW} height={boxH} {...shared}>
                      <title>{label}</title>
                    </rect>
                  );
                })}
                {shape ? (
                  <g className="shape-select" aria-hidden="true">
                    <rect
                      x={Math.min(shape.x, shape.right) - 4}
                      y={Math.min(shape.y, shape.bottom) - 4}
                      width={Math.max(1, Math.abs(shape.right - shape.x)) + 8}
                      height={Math.max(1, Math.abs(shape.bottom - shape.y)) + 8}
                      fill="none"
                      stroke={strokeOf(shape)}
                      strokeWidth="1.5"
                      strokeDasharray="4 3"
                      vectorEffect="non-scaling-stroke"
                    />
                    <rect
                      className="shape-handle"
                      data-handle={shapeSel}
                      x={shape.right - handleTouch / 2}
                      y={shape.bottom - handleTouch / 2}
                      width={handleTouch}
                      height={handleTouch}
                      fill="transparent"
                      stroke="none"
                    />
                    <rect
                      className="shape-handle"
                      data-handle={shapeSel}
                      x={shape.right - 5}
                      y={shape.bottom - 5}
                      width="10"
                      height="10"
                      rx="2"
                      fill="var(--surface)"
                      stroke={strokeOf(shape)}
                      strokeWidth="1.5"
                      vectorEffect="non-scaling-stroke"
                    />
                  </g>
                ) : null}
              </svg>
            ) : null}
          </div>
          <span className="snap-guide is-v" ref={guideV} data-show="false" aria-hidden="true" />
          <span className="snap-guide is-h" ref={guideH} data-show="false" aria-hidden="true" />
          {ragu.length ? (
            <div className="ragu-layer" aria-hidden="true">
              {ragu.map((t) => (
                <span
                  key={t.key}
                  className="ragu-tick"
                  style={{ '--x': round1(t.x) + 'px', '--y': round1(t.y) + 'px', '--h': round1(t.h) + 'px' }}
                />
              ))}
            </div>
          ) : null}
        </div>
      </div>

      <button
        type="button"
        className="ed-swipe"
        aria-pressed={compare}
        aria-label={
          compare
            ? 'Sedang menampilkan versi asli. Ketuk atau geser untuk melihat hasil edit.'
            : 'Sedang menampilkan hasil edit. Ketuk atau geser untuk melihat versi asli.'
        }
        onClick={() => setCompare((value) => !value)}
      >
        <span data-on={compare ? 'true' : 'false'}>Asli</span>
        <span className="ed-swipe-sep" aria-hidden="true">
          ↔
        </span>
        <span data-on={compare ? 'false' : 'true'}>Hasil edit</span>
      </button>

      <p className="ed-legend">
        {uncertain ? <span className="lg-swatch" aria-hidden="true" /> : null}
        {pdf
          ? 'Klik baris untuk mengetik, tarik untuk memindahkannya. Kotak memanjang ke kanan mengikuti panjang teks.' +
            (uncertain ? ' Tanda di tepi kiri menandai teks yang perlu diperiksa.' : '')
          : 'Tanda kecil di tepi kiri menandai teks yang perlu diperiksa. Klik baris atau sel untuk membetulkan, atau nyalakan “Hanya ragu” untuk menyorot semuanya.'}
      </p>

      <div className="page-thumbs" role="group" aria-label="Pilih halaman">
        {doc.result.pages.map((p) => (
          <button
            key={p.page}
            type="button"
            className="page-thumb"
            aria-current={p.page === page}
            aria-label={`Halaman ${p.page} dari ${doc.result.pages.length}`}
            onClick={() => goPage(p.page)}
          >
            <img src={'/api/docs/' + doc.id + '/pages/' + p.page + '/thumb'} alt="" loading="lazy" decoding="async" />
            <span>Halaman {p.page}</span>
          </button>
        ))}
      </div>
    </>
  );
}

function countUncertain(page, tables) {
  return page.items.filter((item) => {
    const cx = (item.x + item.right) / 2;
    const cy = (item.y + item.bottom) / 2;
    return !(tables.length && insideAnyTable(tables, cx, cy)) && typeof item.conf === 'number' && item.conf < 75;
  }).length;
}

function saveLabel(state, at) {
  const time = at ? new Date(at).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }) : '';
  if (state === 'dirty') return 'Belum tersimpan';
  if (state === 'saving') return 'Menyimpan…';
  if (state === 'error') return 'Gagal menyimpan';
  return time ? `Tersimpan ${time}` : 'Belum ada perubahan';
}
