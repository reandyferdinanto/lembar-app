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

/**
 * Editor kanvas: halaman asli (glyph sudah dihapus) dengan teks yang bisa
 * diklik, dikoreksi, dan digeser.
 *
 * Teks tetap disimpan pada objek `doc.result.pages[].items` supaya bentuk data
 * sama dengan route handler. Perubahan pada objek itu tidak memicu React, jadi
 * `bump()` dipakai untuk menggambar ulang setelah koreksi atau geser selesai.
 */
export default function CanvasEditor({ doc, kind, flash, onDirty, onClean, onSaved, onConflict, apiRef }) {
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
  const [, bump] = useReducer((x) => x + 1, 0);

  const pageRef = useRef(page);
  const hostRef = useRef(null);
  const dragRef = useRef(null);
  const fitDone = useRef(false);
  const saveTimer = useRef(null);
  const hist = useRef([snapPage(pageOf(doc, page))]);
  const hi = useRef(0);
  const saved = useRef(new Map(doc.result.pages.map((p) => [p.page, pageSignature(p)])));
  const pending = useRef(null);
  const saveRef = useRef(null);

  pageRef.current = page;

  const currentPage = pageOf(doc, page);

  const pushHistory = useCallback(() => {
    const p = pageOf(doc, pageRef.current);
    if (!p) return;
    hist.current = hist.current.slice(0, hi.current + 1);
    hist.current.push(snapPage(p));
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

  // Ukuran awal: kanvas dipaskan ke lebar wadah sekali per halaman.
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    if (!fitDone.current) {
      const width = (host.clientWidth || 760) - 30;
      setZ(clamp(width / currentPage.width, 0.4, 2.4));
      fitDone.current = true;
    }
    host.querySelectorAll('.tx,.cell-tx').forEach(fitText);
  }, [currentPage, z, compare, page, doc]);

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

  const undo = () => {
    if (hi.current <= 0) return;
    hi.current -= 1;
    applySnap(pageOf(doc, pageRef.current), hist.current[hi.current]);
    bump();
    markDirty();
  };

  const redo = () => {
    if (hi.current >= hist.current.length - 1) return;
    hi.current += 1;
    applySnap(pageOf(doc, pageRef.current), hist.current[hi.current]);
    bump();
    markDirty();
  };

  const goPage = (n) => {
    commitActive();
    const target = pageOf(doc, n);
    if (!target) return;
    setPage(n);
    setCompare(false);
    fitDone.current = false;
    setFocused(null);
    setStyleIndex(null);
    hist.current = [snapPage(target)];
    hi.current = 0;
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

  /** Ubah ukuran atau ketebalan baris dari panel info di toolbar. */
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
        box.dataset.edited = 'true';
        fitText(box);
      }
      pushHistory();
      markDirty();
      bump();
    },
    [doc, styleIndex, markDirty, pushHistory],
  );

  // Geser kotak dengan tarik. Klik tanpa menggeser tetap dipakai untuk mengetik.
  useEffect(() => {
    const target = hostRef.current;
    if (!target) return undefined;

    const down = (event) => {
      if (event.button !== 0) return;
      const el = event.target.closest && event.target.closest('.tx[data-drag="1"]');
      if (!el) return;
      const p = pageOf(doc, pageRef.current);
      const item = p && p.items[+el.dataset.i];
      if (!p || !item) return;
      dragRef.current = {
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
      };
    };

    const move = (event) => {
      const drag = dragRef.current;
      if (!drag || event.pointerId !== drag.id) return;
      const dx = event.clientX - drag.x;
      const dy = event.clientY - drag.y;
      const min = drag.touch ? 12 : 4;
      if (!drag.started) {
        if (Math.abs(dx) < min && Math.abs(dy) < min) return;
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
      const nx = clamp(round1(drag.before.x + dx / z), 0, Math.max(0, drag.page.w - w));
      const ny = clamp(round1(drag.before.y + dy / z), 0, Math.max(0, drag.page.h - h));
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
  }, [doc, markDirty, pushHistory, z]);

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
  currentPage.items.forEach((item, index) => {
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
  const showStyle = Boolean(pdf && styleItem && currentPage.method !== 'Teks PDF');
  const styleOrigin = styleItem ? styleItem.moved || styleItem : null;

  return (
    <>
      <div className="editor-toolbar" role="toolbar" aria-label="Alat editor">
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
        <span className="ed-info" role="status" aria-live="polite">
          {infoText}
        </span>
        <span className="scan-style" hidden={!showStyle}>
          {showStyle ? (
            <>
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
              <label>
                Ukuran (pt){' '}
                <input
                  key={'size' + focused}
                  type="number"
                  min="1"
                  max="200"
                  step="0.1"
                  defaultValue={round1(styleSize / (currentPage.scale || 1))}
                  onChange={(event) => {
                    const value = event.target.valueAsNumber;
                    if (!Number.isFinite(value) || value <= 0) return;
                    styleBox({ size: value * (currentPage.scale || 1) });
                  }}
                />
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={Boolean(styleItem && styleItem.bold)}
                  onChange={(event) => styleBox({ bold: event.target.checked })}
                />{' '}
                Tebal
              </label>
            </>
          ) : null}
        </span>
        <span className="save-state" data-state={saveState} role="status" aria-live="polite">
          {saveLabel(saveState, savedAt)}
        </span>
      </div>

      <div className="editor-host" ref={hostRef}>
        <div
          className="page-stage"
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
          </div>
        </div>
      </div>

      <p className="ed-legend">
        <span className="lg-swatch" aria-hidden="true" />
        {pdf
          ? 'Klik baris untuk mengetik, tarik untuk memindahkannya. Kotak memanjang ke kanan mengikuti panjang teks.'
          : 'Teks bergaris kuning perlu diperiksa. Klik baris atau sel untuk membetulkan.'}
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
