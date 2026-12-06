/* Canvas spreadsheet grid: virtualized rendering, frozen panes, selection, resize, fill handle. */
(function (OX) {
  'use strict';

  // ---------- Axis: offsets of rows/cols with custom sizes, hidden entries ----------
  class Axis {
    constructor(def, sizes, hiddenA, hiddenB, max) {
      this.def = def;
      this.max = max;
      const deltas = new Map();
      sizes.forEach(function (v, k) { if (v !== def) deltas.set(k, v - def); });
      const addHidden = function (set) { if (set) set.forEach(function (k) { deltas.set(k, -def); }); };
      addHidden(hiddenA); addHidden(hiddenB);
      this.idx = Array.from(deltas.keys()).sort(function (a, b) { return a - b; });
      this.size = new Map();
      this.prefix = new Float64Array(this.idx.length + 1);
      let acc = 0;
      for (let i = 0; i < this.idx.length; i++) {
        const d = deltas.get(this.idx[i]);
        this.size.set(this.idx[i], def + d);
        acc += d;
        this.prefix[i + 1] = acc;
      }
    }
    sizeOf(i) { const s = this.size.get(i); return s === undefined ? this.def : s; }
    // pixel offset of start of index i
    offset(i) {
      // number of custom indices < i
      let lo = 0, hi = this.idx.length;
      while (lo < hi) { const m = (lo + hi) >> 1; if (this.idx[m] < i) lo = m + 1; else hi = m; }
      return i * this.def + this.prefix[lo];
    }
    // index containing pixel offset p
    indexAt(p) {
      if (p <= 0) return 0;
      let lo = 0, hi = this.max - 1;
      while (lo < hi) {
        const m = (lo + hi + 1) >> 1;
        if (this.offset(m) <= p) lo = m; else hi = m - 1;
      }
      // skip zero-size entries
      while (lo < this.max - 1 && this.sizeOf(lo) === 0) lo++;
      return lo;
    }
  }
  OX.Axis = Axis;

  const HEADER_FONT = '12px -apple-system, "Segoe UI", system-ui, Roboto, Helvetica, Arial, sans-serif';
  OX.DEFAULT_FONT = 'Calibri';
  OX.DEFAULT_FONT_STACK = 'Calibri, Carlito, "Segoe UI", -apple-system, system-ui, Helvetica, Arial, sans-serif';
  const REF_COLORS = ['#1F77D0', '#D0392B', '#7B3FB8', '#1E9E5A', '#C77700', '#0F8C9E', '#C2185B'];

  function fontCss(st, zoom) {
    const sz = (st && st.sz) || 11;
    const fam = st && st.font ? '"' + st.font + '", ' + OX.DEFAULT_FONT_STACK : OX.DEFAULT_FONT_STACK;
    return (st && st.i ? 'italic ' : '') + (st && st.b ? 'bold ' : '') + (sz * 4 / 3 * zoom).toFixed(2) + 'px ' + fam;
  }
  OX.fontCss = fontCss;

  class Grid {
    constructor(app, host) {
      this.app = app;
      this.host = host;
      this.canvas = document.createElement('canvas');
      this.canvas.className = 'grid-canvas';
      this.scroller = document.createElement('div');
      this.scroller.className = 'grid-scroller';
      this.spacer = document.createElement('div');
      this.spacer.className = 'grid-spacer';
      this.scroller.appendChild(this.spacer);
      this.overlay = document.createElement('div');
      this.overlay.className = 'grid-overlay';
      host.appendChild(this.canvas);
      host.appendChild(this.scroller);
      host.appendChild(this.overlay);
      this.ctx = this.canvas.getContext('2d');
      this.sel = { ranges: [{ r1: 0, c1: 0, r2: 0, c2: 0 }], active: { r: 0, c: 0 }, anchor: { r: 0, c: 0 } };
      this.textCache = new Map();
      this.colHeaderH = 24;
      this.showHeaders = true;
      this.showFormulas = false;
      this.copyRect = null;
      this.refHighlights = [];
      this.dirty = true;
      this.axisVer = -1;
      this.antsOffset = 0;
      this.bindEvents();
      const self = this;
      this.ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(function () { self.resize(); }) : null;
      if (this.ro) this.ro.observe(host); else window.addEventListener('resize', function () { self.resize(); });
      this.resize();
      setInterval(function () { if (self.copyRect) { self.antsOffset = (self.antsOffset + 1) % 8; self.requestRender(); } }, 120);
    }

    get sheet() { return this.app.sheet; }
    get wb() { return this.app.wb; }
    get zoom() { return this.sheet.zoom || 1; }

    resize() {
      const r = this.host.getBoundingClientRect();
      this.cssW = Math.max(1, Math.floor(r.width));
      this.cssH = Math.max(1, Math.floor(r.height));
      this.dpr = window.devicePixelRatio || 1;
      this.canvas.width = Math.floor(this.cssW * this.dpr);
      this.canvas.height = Math.floor(this.cssH * this.dpr);
      this.canvas.style.width = this.cssW + 'px';
      this.canvas.style.height = this.cssH + 'px';
      this.updateSpacer();
      this.requestRender();
    }

    // ----- geometry -----
    ensureAxes() {
      const sh = this.sheet;
      const key = this.wb.version + ':' + sh.id + ':' + this.zoom + ':' + sh.hiddenRows.size + ':' + sh.filterHidden.size + ':' + sh.hiddenCols.size + ':' + sh.colWidths.size + ':' + sh.rowHeights.size;
      if (this.axisKey === key && this.rowAxis) return;
      this.axisKey = key;
      const z = this.zoom;
      const scale = function (m) { const o = new Map(); m.forEach(function (v, k) { o.set(k, Math.round(v * z)); }); return o; };
      this.rowAxis = new Axis(Math.round(sh.defaultRowHeight * z), scale(sh.rowHeights), sh.hiddenRows, sh.filterHidden, OX.ROWS());
      this.colAxis = new Axis(Math.round(sh.defaultColWidth * z), scale(sh.colWidths), sh.hiddenCols, null, OX.MAX_COLS);
      const maxRowDigits = String(Math.max(1000, this.lastVisibleRowGuess || 0)).length;
      this.rowHeaderW = this.showHeaders ? Math.max(36, Math.round((maxRowDigits * 8 + 14) * Math.max(0.8, Math.min(z, 1.5)))) : 0;
      this.headerH = this.showHeaders ? Math.round(this.colHeaderH * Math.max(0.8, Math.min(z, 1.5))) : 0;
      this.frozenW = this.colAxis.offset(sh.freezeCols);
      this.frozenH = this.rowAxis.offset(sh.freezeRows);
    }
    colX(c) { return this.colAxis.offset(c); }
    rowY(r) { return this.rowAxis.offset(r); }

    /** Screen x of column c's left edge (css px). */
    screenX(c) {
      const sh = this.sheet;
      if (c < sh.freezeCols) return this.rowHeaderW + this.colX(c);
      return this.rowHeaderW + this.frozenW + this.colX(c) - this.colX(sh.freezeCols) - this.scroller.scrollLeft;
    }
    screenY(r) {
      const sh = this.sheet;
      if (r < sh.freezeRows) return this.headerH + this.rowY(r);
      return this.headerH + this.frozenH + this.rowY(r) - this.rowY(sh.freezeRows) - this.scrollY;
    }
    /** Hit test: returns {r, c, area: 'cell'|'colhdr'|'rowhdr'|'corner'} */
    hit(x, y) {
      this.ensureAxes();
      const sh = this.sheet;
      let area = 'cell';
      if (x < this.rowHeaderW && y < this.headerH) area = 'corner';
      else if (y < this.headerH) area = 'colhdr';
      else if (x < this.rowHeaderW) area = 'rowhdr';
      let c, r;
      const xx = x - this.rowHeaderW, yy = y - this.headerH;
      if (xx < this.frozenW) c = this.colAxis.indexAt(xx);
      else c = this.colAxis.indexAt(this.colX(sh.freezeCols) + xx - this.frozenW + this.scroller.scrollLeft);
      if (yy < this.frozenH) r = this.rowAxis.indexAt(yy);
      else r = this.rowAxis.indexAt(this.rowY(sh.freezeRows) + yy - this.frozenH + this.scrollY);
      return { r: Math.max(0, Math.min(OX.ROWS() - 1, r)), c: Math.max(0, Math.min(OX.MAX_COLS - 1, c)), area: area };
    }

    updateSpacer() {
      this.ensureAxes();
      const sh = this.sheet;
      const ext = sh.formattedExtent ? sh.usedExtent() : { r2: 0, c2: 0 };
      const a = this.sel.active;
      const lastR = Math.min(OX.ROWS() - 1, Math.max(ext.r2 + 60, a.r + 60, (this.extraRows || 0), 100));
      const lastC = Math.min(OX.MAX_COLS - 1, Math.max(ext.c2 + 20, a.c + 20, (this.extraCols || 0), 30));
      this.lastVisibleRowGuess = lastR;
      const w = this.rowHeaderW + this.frozenW + this.colX(lastC + 1) - this.colX(sh.freezeCols);
      let h = this.headerH + this.frozenH + this.rowY(lastR + 1) - this.rowY(sh.freezeRows);
      if (sh.maxRows) h = this.headerH + this.frozenH + this.rowY(sh.maxRows) - this.rowY(sh.freezeRows) + 40;
      this.spacer.style.width = w + 'px';
      const viewH = Math.max(1, this.scroller.clientHeight || this.cssH);
      const LIMIT = Grid.SCALE_LIMIT;
      const wasScaled = this.scaled;
      if (h > LIMIT) {
        const keep = this.scrollY;
        this.scaled = true;
        this.spacer.style.height = LIMIT + 'px';
        this.maxScrollY = Math.max(0, h - viewH);
        this.scaleRatio = this.maxScrollY / Math.max(1, LIMIT - viewH);
        if (!wasScaled) this._vy = Math.min(keep || 0, this.maxScrollY);
      } else {
        const keep = wasScaled ? this._vy : null;
        this.scaled = false;
        this.maxScrollY = undefined;
        this.spacer.style.height = h + 'px';
        if (keep !== null) this.scroller.scrollTop = keep;
      }
    }

    /**
     * Vertical scroll offset in content pixels. Browsers cap element sizes (~16-33M px), so sheets taller than
     * SCALE_LIMIT use a scaled scrollbar: dragging the thumb maps proportionally, while wheel/keyboard scrolling
     * stays pixel-exact via this virtual offset.
     */
    get scrollY() { return this.scaled ? this._vy : this.scroller.scrollTop; }
    set scrollY(v) {
      v = Math.max(0, Math.min(v, this.maxScrollY !== undefined ? this.maxScrollY : v));
      if (!this.scaled) { this.scroller.scrollTop = v; return; }
      this._vy = v;
      this._ignoreScroll = true;
      this.scroller.scrollTop = this.scaleRatio ? v / this.scaleRatio : 0;
      this.requestRender();
      if (this.app.onGridScroll) this.app.onGridScroll();
    }

    onScroll() {
      const s = this.scroller;
      if (this.scaled) {
        if (this._ignoreScroll) { this._ignoreScroll = false; }
        else this._vy = Math.min(this.maxScrollY, s.scrollTop * this.scaleRatio);
        this.requestRender();
        if (this.app.onGridScroll) this.app.onGridScroll();
        return;
      }
      // grow the scrollable area as the user approaches the end (like Excel)
      if (!this.sheet.maxRows && s.scrollTop + s.clientHeight > s.scrollHeight - 200) { this.extraRows = (this.extraRows || 100) + 200; this.updateSpacer(); }
      if (s.scrollLeft + s.clientWidth > s.scrollWidth - 200) { this.extraCols = (this.extraCols || 30) + 20; this.updateSpacer(); }
      this.requestRender();
      this.app.onGridScroll && this.app.onGridScroll();
    }

    /** Scroll so that cell (r,c) is fully visible. */
    scrollTo(r, c) {
      this.ensureAxes();
      const sh = this.sheet;
      this.extraRows = Math.max(this.extraRows || 0, r + 60);
      this.extraCols = Math.max(this.extraCols || 0, c + 20);
      this.updateSpacer();
      const s = this.scroller;
      const viewW = this.cssW - this.rowHeaderW - this.frozenW - 14, viewH = this.cssH - this.headerH - this.frozenH - 14;
      if (c >= sh.freezeCols) {
        const x0 = this.colX(c) - this.colX(sh.freezeCols), x1 = x0 + this.colAxis.sizeOf(c);
        if (x0 < s.scrollLeft) s.scrollLeft = x0;
        else if (x1 > s.scrollLeft + viewW) s.scrollLeft = Math.min(x0, x1 - viewW);
      }
      if (r >= sh.freezeRows) {
        const y0 = this.rowY(r) - this.rowY(sh.freezeRows), y1 = y0 + this.rowAxis.sizeOf(r);
        if (y0 < this.scrollY) this.scrollY = y0;
        else if (y1 > this.scrollY + viewH) this.scrollY = Math.min(y0, y1 - viewH);
      }
      this.requestRender();
    }

    requestRender() {
      if (this.raf) return;
      const self = this;
      this.raf = requestAnimationFrame(function () { self.raf = 0; self.render(); });
    }

    // ----- selection helpers -----
    get range() { return this.sel.ranges[this.sel.ranges.length - 1]; }
    expandMerged(rect) {
      const sh = this.sheet;
      let r = Object.assign({}, rect), changed = true, guard = 0;
      while (changed && guard++ < 50) {
        changed = false;
        for (let i = 0; i < sh.merges.length; i++) {
          const m = sh.merges[i];
          if (m.r1 <= r.r2 && m.r2 >= r.r1 && m.c1 <= r.c2 && m.c2 >= r.c1) {
            if (m.r1 < r.r1) { r.r1 = m.r1; changed = true; }
            if (m.c1 < r.c1) { r.c1 = m.c1; changed = true; }
            if (m.r2 > r.r2) { r.r2 = m.r2; changed = true; }
            if (m.c2 > r.c2) { r.c2 = m.c2; changed = true; }
          }
        }
      }
      return r;
    }
    select(r, c, extend, add) {
      r = Math.max(0, Math.min(OX.ROWS() - 1, r));
      c = Math.max(0, Math.min(OX.MAX_COLS - 1, c));
      const s = this.sel;
      if (extend) {
        const a = s.anchor;
        const rect = this.expandMerged({ r1: Math.min(a.r, r), c1: Math.min(a.c, c), r2: Math.max(a.r, r), c2: Math.max(a.c, c) });
        s.ranges[s.ranges.length - 1] = rect;
      } else {
        const rect = this.expandMerged({ r1: r, c1: c, r2: r, c2: c });
        if (add) s.ranges.push(rect); else s.ranges = [rect];
        const m = this.sheet.mergeAt(r, c);
        s.active = m ? { r: m.r1, c: m.c1 } : { r: r, c: c };
        s.anchor = { r: s.active.r, c: s.active.c };
      }
      this.app.onSelectionChange();
      this.requestRender();
    }
    selectRect(rect, active) {
      this.sel.ranges = [Object.assign({}, rect)];
      this.sel.active = active || { r: rect.r1, c: rect.c1 };
      this.sel.anchor = { r: this.sel.active.r, c: this.sel.active.c };
      this.app.onSelectionChange();
      this.requestRender();
    }

    // ----- rendering -----
    render() {
      if (!this.app.sheet) return;
      this.ensureAxes();
      const ctx = this.ctx, dpr = this.dpr, sh = this.sheet;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const theme = this.app.theme;
      ctx.fillStyle = theme.cellBg;
      ctx.fillRect(0, 0, this.cssW, this.cssH);
      this.cf = OX.Ops.condFormatEvaluator(this.wb, sh);

      const X0 = this.rowHeaderW, Y0 = this.headerH;
      const sl = this.scroller.scrollLeft, st = this.scrollY;
      // visible column / row lists for frozen + scrolled parts
      const colsFrozen = [], colsMain = [], rowsFrozen = [], rowsMain = [];
      for (let c = 0; c < sh.freezeCols; c++) { const w = this.colAxis.sizeOf(c); if (w > 0) colsFrozen.push({ c: c, x: X0 + this.colX(c), w: w }); }
      for (let r = 0; r < sh.freezeRows; r++) { const h = this.rowAxis.sizeOf(r); if (h > 0) rowsFrozen.push({ r: r, y: Y0 + this.rowY(r), h: h }); }
      const mainX0 = X0 + this.frozenW, mainY0 = Y0 + this.frozenH;
      const baseX = this.colX(sh.freezeCols), baseY = this.rowY(sh.freezeRows);
      let c = this.colAxis.indexAt(baseX + sl);
      if (c < sh.freezeCols) c = sh.freezeCols;
      for (; c < OX.MAX_COLS; c++) {
        const x = mainX0 + this.colX(c) - baseX - sl;
        if (x > this.cssW) break;
        const w = this.colAxis.sizeOf(c);
        if (w > 0) colsMain.push({ c: c, x: x, w: w });
      }
      let r = this.rowAxis.indexAt(baseY + st);
      if (r < sh.freezeRows) r = sh.freezeRows;
      for (; r < OX.ROWS(); r++) {
        const y = mainY0 + this.rowY(r) - baseY - st;
        if (y > this.cssH) break;
        const h = this.rowAxis.sizeOf(r);
        if (h > 0) rowsMain.push({ r: r, y: y, h: h });
      }
      this.visible = { colsFrozen: colsFrozen, colsMain: colsMain, rowsFrozen: rowsFrozen, rowsMain: rowsMain };

      const regions = [
        { rows: rowsMain, cols: colsMain, x: mainX0, y: mainY0, w: this.cssW - mainX0, h: this.cssH - mainY0 },
        { rows: rowsFrozen, cols: colsMain, x: mainX0, y: Y0, w: this.cssW - mainX0, h: this.frozenH },
        { rows: rowsMain, cols: colsFrozen, x: X0, y: mainY0, w: this.frozenW, h: this.cssH - mainY0 },
        { rows: rowsFrozen, cols: colsFrozen, x: X0, y: Y0, w: this.frozenW, h: this.frozenH }
      ];
      for (let i = 0; i < regions.length; i++) {
        const g = regions[i];
        if (g.w <= 0 || g.h <= 0 || !g.rows.length || !g.cols.length) continue;
        ctx.save();
        ctx.beginPath(); ctx.rect(g.x, g.y, g.w, g.h); ctx.clip();
        this.drawCells(g);
        this.drawSelection(g);
        ctx.restore();
      }
      // freeze lines
      if (sh.freezeCols || sh.freezeRows) {
        ctx.strokeStyle = theme.freezeLine; ctx.lineWidth = 1.5;
        ctx.beginPath();
        if (sh.freezeCols) { ctx.moveTo(mainX0 + 0.5, Y0); ctx.lineTo(mainX0 + 0.5, this.cssH); }
        if (sh.freezeRows) { ctx.moveTo(X0, mainY0 + 0.5); ctx.lineTo(this.cssW, mainY0 + 0.5); }
        ctx.stroke();
      }
      // feature decorators (trace arrows, highlights, ...) draw over the cells, under the headers
      if (OX.gridDecorators && OX.gridDecorators.length) {
        ctx.save(); ctx.beginPath(); ctx.rect(X0, Y0, this.cssW - X0, this.cssH - Y0); ctx.clip();
        for (let i = 0; i < OX.gridDecorators.length; i++) { try { OX.gridDecorators[i](ctx, this); } catch (e) { console.error(e); } }
        ctx.restore();
      }
      if (this.showHeaders) this.drawHeaders(colsFrozen.concat(colsMain), rowsFrozen.concat(rowsMain));
      this.app.onGridRendered && this.app.onGridRendered();
    }

    cellRectScreen(r1, c1, r2, c2) {
      // returns screen rect of a cell range (may be partially off-screen)
      const x1 = this.screenX(c1), y1 = this.screenY(r1);
      const x2 = this.screenX(c2) + this.colAxis.sizeOf(c2), y2 = this.screenY(r2) + this.rowAxis.sizeOf(r2);
      return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
    }

    displayFor(r, c, v, st, width) {
      // returns {text, color, align, isNum}
      const sh = this.sheet;
      let text, color = null, isNum = typeof v === 'number';
      if (this.showFormulas) {
        const cell = sh.getCell(r, c);
        if (cell && cell.f) return { text: '=' + OX.Formula.toString(cell.f), color: null, isNum: false };
      }
      const nf = st && st.nf;
      const res = OX.NumFmt.format(v, nf);
      text = res.text; color = res.color;
      if (isNum && width !== undefined) {
        const font = fontCss(st, this.zoom);
        const avail = width - 6;
        let tw = this.measure(font, text);
        if (tw > avail) {
          if (!nf || nf === 'General') {
            for (let len = 10; len >= 1 && tw > avail; len--) { text = OX.formatGeneral(v, len); tw = this.measure(font, text); }
            if (tw > avail) text = '#'.repeat(Math.max(1, Math.floor(avail / this.measure(font, '#'))));
          } else {
            text = '#'.repeat(Math.max(1, Math.floor(avail / this.measure(font, '#'))));
          }
        }
        if (res.fill) {
          // expand repeat-fill to the cell width
          const spaceW = this.measure(font, ' ') || 3;
          const n = Math.max(0, Math.floor((avail - this.measure(font, text)) / spaceW));
          text = text.slice(0, res.fill.pos) + ' '.repeat(n) + text.slice(res.fill.pos);
        }
      }
      if (res.overflow) text = '#'.repeat(8);
      return { text: text, color: color, isNum: isNum };
    }

    measure(font, text) {
      const key = font + '\u0000' + text;
      let w = this.textCache.get(key);
      if (w === undefined) {
        this.ctx.font = font;
        w = this.ctx.measureText(text).width;
        if (this.textCache.size > 20000) this.textCache.clear();
        this.textCache.set(key, w);
      }
      return w;
    }

    drawCells(g) {
      const ctx = this.ctx, sh = this.sheet, theme = this.app.theme, z = this.zoom;
      const rows = g.rows, cols = g.cols;
      const firstC = cols[0].c, lastC = cols[cols.length - 1].c;
      // gridlines
      if (sh.showGrid !== false) {
        ctx.strokeStyle = theme.grid; ctx.lineWidth = 1;
        ctx.beginPath();
        for (let i = 0; i < cols.length; i++) { const x = Math.round(cols[i].x + cols[i].w) - 0.5; ctx.moveTo(x, g.y); ctx.lineTo(x, g.y + g.h); }
        for (let i = 0; i < rows.length; i++) { const y = Math.round(rows[i].y + rows[i].h) - 0.5; ctx.moveTo(g.x, y); ctx.lineTo(g.x + g.w, y); }
        ctx.stroke();
      }
      const merges = sh.merges.filter(function (m) { return m.r2 >= rows[0].r && m.r1 <= rows[rows.length - 1].r && m.c2 >= firstC && m.c1 <= lastC; });
      const inMerge = function (r, c) { for (let i = 0; i < merges.length; i++) { const m = merges[i]; if (r >= m.r1 && r <= m.r2 && c >= m.c1 && c <= m.c2) return m; } return null; };
      const texts = [];
      const borders = [];
      const extras = [];
      // backgrounds
      for (let i = 0; i < rows.length; i++) {
        const R = rows[i];
        for (let j = 0; j < cols.length; j++) {
          const C = cols[j];
          if (merges.length && inMerge(R.r, C.c)) continue;
          const st = sh.displayStyle(R.r, C.c);
          const cf = this.cf ? this.cf(R.r, C.c) : null;
          const fill = (cf && cf.style && cf.style.fill) || (cf && cf.scale) || (st && st.fill);
          if (fill) { ctx.fillStyle = fill; ctx.fillRect(C.x, R.y, C.w, R.h); }
          if (cf && cf.bar) {
            const bw = Math.max(1, (C.w - 4) * cf.bar.pct);
            const grad = ctx.createLinearGradient(C.x + 2, 0, C.x + 2 + bw, 0);
            grad.addColorStop(0, cf.bar.color); grad.addColorStop(1, '#FFFFFF');
            ctx.fillStyle = grad; ctx.fillRect(C.x + 2, R.y + 2, bw, R.h - 5);
            ctx.strokeStyle = cf.bar.color; ctx.lineWidth = 1; ctx.strokeRect(C.x + 2.5, R.y + 2.5, bw - 1, R.h - 6);
          }
          if (st && (st.bt || st.bb || st.bl || st.br)) borders.push({ st: st, x: C.x, y: R.y, w: C.w, h: R.h });
          texts.push({ r: R.r, c: C.c, x: C.x, y: R.y, w: C.w, h: R.h, st: st, cf: cf, j: j });
        }
      }
      // merged cells
      const self = this;
      merges.forEach(function (m) {
        const rc = self.cellRectScreen(m.r1, m.c1, m.r2, m.c2);
        const st = sh.displayStyle(m.r1, m.c1);
        const cf = self.cf ? self.cf(m.r1, m.c1) : null;
        ctx.fillStyle = (cf && cf.style && cf.style.fill) || (cf && cf.scale) || (st && st.fill) || theme.cellBg;
        ctx.fillRect(rc.x, rc.y, rc.w - 1, rc.h - 1);
        if (sh.showGrid !== false && !(st && st.fill)) { ctx.strokeStyle = theme.grid; ctx.strokeRect(Math.round(rc.x + rc.w) - 0.5, rc.y - 0.5, 0, rc.h); }
        texts.push({ r: m.r1, c: m.c1, x: rc.x, y: rc.y, w: rc.w, h: rc.h, st: st, cf: cf, merged: true });
        if (st && (st.bt || st.bb || st.bl || st.br)) borders.push({ st: st, x: rc.x, y: rc.y, w: rc.w, h: rc.h });
        // borders of other cells in the merge (right/bottom edges)
        for (let r = m.r1; r <= m.r2; r++) { const s2 = sh.displayStyle(r, m.c2); if (s2 && s2.br) borders.push({ st: { br: s2.br }, x: rc.x, y: self.screenY(r), w: rc.w, h: self.rowAxis.sizeOf(r) }); }
        for (let c = m.c1; c <= m.c2; c++) { const s2 = sh.displayStyle(m.r2, c); if (s2 && s2.bb) borders.push({ st: { bb: s2.bb }, x: self.screenX(c), y: rc.y, w: self.colAxis.sizeOf(c), h: rc.h }); }
      });
      // text (with overflow into empty neighbours)
      ctx.textBaseline = 'alphabetic';
      for (let i = 0; i < rows.length; i++) {
        const R = rows[i];
        // left-aligned overflow from cells left of the visible area
        for (let c = firstC - 1; c >= Math.max(0, firstC - 30); c--) {
          const v = sh.getValue(R.r, c);
          if (v === null) continue;
          if (typeof v === 'string' && !inMerge(R.r, c)) {
            const st = sh.displayStyle(R.r, c);
            if (!st || ((!st.ha || st.ha === 'left' || st.ha === 'general') && !st.wrap)) {
              const x = this.screenX(c);
              texts.push({ r: R.r, c: c, x: x, y: R.y, w: this.colAxis.sizeOf(c), h: R.h, st: st, cf: null, offscreen: true });
            }
          }
          break;
        }
      }
      for (let k = 0; k < texts.length; k++) this.drawText(texts[k], g, inMerge, extras);
      // borders
      borders.forEach(function (b) { self.drawBorders(b); });
      extras.forEach(function (fn) { fn(); });
      // indicators: notes, filter buttons, spill outline
      for (let i = 0; i < rows.length; i++) {
        const R = rows[i];
        for (let j = 0; j < cols.length; j++) {
          const C = cols[j];
          const cell = sh.getCell(R.r, C.c);
          if (OX.cellIndicators.length) {
            const m0 = inMerge(R.r, C.c);
            if (!m0 || (m0.r1 === R.r && m0.c1 === C.c)) {
              const rc0 = m0 ? this.cellRectScreen(m0.r1, m0.c1, m0.r2, m0.c2) : { x: C.x, y: R.y, w: C.w, h: R.h };
              for (let q = 0; q < OX.cellIndicators.length; q++) { try { OX.cellIndicators[q](ctx, sh, R.r, C.c, rc0, this, cell); } catch (e) { console.error(e); } }
            }
          }
          if (cell && cell.n) {
            ctx.fillStyle = '#D9342B';
            const m = inMerge(R.r, C.c);
            const rc = m ? this.cellRectScreen(m.r1, m.c1, m.r2, m.c2) : { x: C.x, y: R.y, w: C.w, h: R.h };
            ctx.beginPath(); ctx.moveTo(rc.x + rc.w - 7 * z, rc.y + 1); ctx.lineTo(rc.x + rc.w - 1, rc.y + 1); ctx.lineTo(rc.x + rc.w - 1, rc.y + 7 * z); ctx.fill();
          }
        }
      }
      const af = sh.autoFilter;
      if (af) {
        const hr = rows.find(function (x) { return x.r === af.r1; });
        if (hr) {
          for (let j = 0; j < cols.length; j++) {
            const C = cols[j];
            if (C.c < af.c1 || C.c > af.c2) continue;
            const active = af.filters && af.filters[C.c - af.c1];
            this.drawDropButton(C.x + C.w - 17, hr.y + hr.h - 17, 16, active);
          }
        }
      }
      // spill outline of active cell's array
      const a = this.sel.active;
      const anc = sh.spillAnchor(a.r, a.c) || a;
      const ac = sh.getCell(anc.r, anc.c);
      if (ac && ac.arr) {
        const rc = this.cellRectScreen(anc.r, anc.c, anc.r + ac.arr.length - 1, anc.c + ac.arr[0].length - 1);
        ctx.save(); ctx.setLineDash([4, 3]); ctx.strokeStyle = '#1F6FD0'; ctx.lineWidth = 1;
        ctx.strokeRect(rc.x + 0.5, rc.y + 0.5, rc.w - 1, rc.h - 1); ctx.restore();
      }
    }

    drawDropButton(x, y, s, active) {
      const ctx = this.ctx;
      ctx.fillStyle = '#FFFFFF'; ctx.strokeStyle = '#A0A0A0'; ctx.lineWidth = 1;
      ctx.fillRect(x, y, s, s); ctx.strokeRect(x + 0.5, y + 0.5, s - 1, s - 1);
      ctx.fillStyle = active ? '#1F6FD0' : '#444';
      if (active) {
        // funnel
        ctx.beginPath(); ctx.moveTo(x + 4, y + 4); ctx.lineTo(x + s - 4, y + 4); ctx.lineTo(x + s / 2 + 1, y + s / 2); ctx.lineTo(x + s / 2 + 1, y + s - 4); ctx.lineTo(x + s / 2 - 1, y + s - 5); ctx.lineTo(x + s / 2 - 1, y + s / 2); ctx.closePath(); ctx.fill();
      } else {
        ctx.beginPath(); ctx.moveTo(x + 4, y + 6); ctx.lineTo(x + s - 4, y + 6); ctx.lineTo(x + s / 2, y + s - 5); ctx.closePath(); ctx.fill();
      }
    }

    drawText(t, g, inMerge, extras) {
      const sh = this.sheet, ctx = this.ctx, z = this.zoom;
      const v = sh.getValue(t.r, t.c);
      const cf = t.cf;
      if (v === null || v === undefined) {
        if (cf && cf.icon !== undefined) { /* no value no icon */ }
        return;
      }
      let st = t.st;
      if (cf && cf.style) st = Object.assign({}, st || {}, cf.style);
      const disp = this.displayFor(t.r, t.c, v, st, t.w);
      let text = disp.text;
      if (text === '') return;
      const font = fontCss(st, z);
      ctx.font = font;
      let color = (cf && cf.style && cf.style.color) || disp.color || (st && st.color) || this.app.theme.text;
      let ha = st && st.ha;
      if (!ha || ha === 'general') {
        if (typeof v === 'number' && !this.showFormulas) ha = 'right';
        else if (typeof v === 'boolean' || v instanceof OX.FormulaError) ha = 'center';
        else ha = 'left';
      }
      const va = (st && st.va) || 'bottom';
      const pad = 3 * Math.max(0.6, z);
      const indent = st && st.ind ? st.ind * 9 * z : 0;
      const fontPx = ((st && st.sz) || 11) * 4 / 3 * z;
      let x0 = t.x, w = t.w;
      // icon set
      let iconW = 0;
      if (cf && cf.icon !== undefined) {
        const colors = ['#D9342B', '#F2B01E', '#2E9E46'];
        const cx = t.x + 4 + 5 * z, cy = t.y + t.h / 2;
        ctx.fillStyle = colors[cf.icon];
        ctx.beginPath(); ctx.arc(cx, cy, 5 * z, 0, Math.PI * 2); ctx.fill();
        iconW = 14 * z;
      }
      if (st && st.rot && !this.showFormulas && this.drawRotatedText && !t.offscreen) { this.drawRotatedText(t, text, font, fontPx, color, ha, va, st); return; } // text orientation (cellstyles.js)
      if (st && st.wrap && !t.offscreen) {
        const lines = this.wrapLines(String(text), font, w - pad * 2 - indent - iconW);
        const lh = fontPx * 1.2;
        const total = lines.length * lh;
        let y;
        if (va === 'top') y = t.y + pad + fontPx;
        else if (va === 'middle' || va === 'center') y = t.y + (t.h - total) / 2 + fontPx * 0.95;
        else y = t.y + t.h - total - pad + fontPx;
        ctx.save(); ctx.beginPath(); ctx.rect(t.x, t.y, t.w - 1, t.h - 1); ctx.clip();
        ctx.fillStyle = color;
        for (let i = 0; i < lines.length; i++) {
          const lw = this.measure(font, lines[i]);
          let x = ha === 'right' ? t.x + t.w - pad - lw : (ha === 'center' ? t.x + (t.w - lw) / 2 : t.x + pad + indent + iconW);
          ctx.fillText(lines[i], x, y + i * lh);
          if (st.u || st.st) this.decorate(st, x, y + i * lh, lw, fontPx, color);
        }
        ctx.restore();
        return;
      }
      text = String(text).replace(/\r?\n/g, ' ');
      const tw = this.measure(font, text);
      // overflow extents for text
      let clipX1 = t.x, clipX2 = t.x + t.w;
      if (typeof v === 'string' && !t.merged && tw + pad * 2 + indent > t.w) {
        if (ha === 'left' || ha === 'center') {
          let c = t.c + 1, x = t.x + t.w;
          const limit = this.cssW;
          while (x < limit && c < OX.MAX_COLS && x < t.x + tw + pad * 2 + indent + (ha === 'center' ? 0 : 0)) {
            if (sh.getValue(t.r, c) !== null || inMerge(t.r, c)) break;
            const cw = this.colAxis.sizeOf(c);
            x += cw; c++;
          }
          clipX2 = x;
        }
        if (ha === 'right' || ha === 'center') {
          let c = t.c - 1, x = t.x;
          while (c >= 0 && x > t.x + t.w - tw - pad * 2) {
            if (sh.getValue(t.r, c) !== null || inMerge(t.r, c)) break;
            x -= this.colAxis.sizeOf(c); c--;
          }
          clipX1 = x;
        }
      }
      let x;
      if (ha === 'right') x = t.x + t.w - pad - tw - indent;
      else if (ha === 'center') x = t.x + (t.w - tw) / 2;
      else x = t.x + pad + indent + iconW;
      let y;
      if (va === 'top') y = t.y + pad + fontPx * 0.9;
      else if (va === 'middle' || va === 'center') y = t.y + t.h / 2 + fontPx * 0.35;
      else y = t.y + t.h - Math.max(3, 4 * z);
      ctx.save();
      ctx.beginPath(); ctx.rect(clipX1, t.y, clipX2 - clipX1 - 1, t.h); ctx.clip();
      if (clipX2 > t.x + t.w && !(t.st && t.st.fill)) {
        // hide gridlines under overflowing text
        ctx.fillStyle = this.app.theme.cellBg;
        for (let c = t.c + 1, xx = t.x + t.w; xx < clipX2; c++) { const cw = this.colAxis.sizeOf(c); const st2 = sh.displayStyle(t.r, c); const cf2 = this.cf ? this.cf(t.r, c) : null; if (!(st2 && st2.fill) && !(cf2 && (cf2.scale || (cf2.style && cf2.style.fill)))) ctx.fillRect(xx - 1, t.y, 1, t.h - 1); xx += cw; }
      }
      if (clipX1 < t.x) {
        ctx.fillStyle = this.app.theme.cellBg;
        for (let c = t.c - 1, xx = t.x; xx > clipX1; c--) { ctx.fillRect(xx - 1, t.y, 1, t.h - 1); xx -= this.colAxis.sizeOf(c); }
      }
      ctx.fillStyle = color;
      ctx.fillText(text, x, y);
      if (st && (st.u || st.st)) this.decorate(st, x, y, tw, fontPx, color);
      ctx.restore();
    }

    decorate(st, x, y, w, fontPx, color) {
      const ctx = this.ctx;
      ctx.strokeStyle = color; ctx.lineWidth = Math.max(1, fontPx / 14);
      ctx.beginPath();
      if (st.u) { ctx.moveTo(x, Math.round(y + 2) + 0.5); ctx.lineTo(x + w, Math.round(y + 2) + 0.5); if (st.u === 'double') { ctx.moveTo(x, Math.round(y + 4) + 0.5); ctx.lineTo(x + w, Math.round(y + 4) + 0.5); } }
      if (st.st) { ctx.moveTo(x, Math.round(y - fontPx * 0.3) + 0.5); ctx.lineTo(x + w, Math.round(y - fontPx * 0.3) + 0.5); }
      ctx.stroke();
    }

    wrapLines(text, font, maxW) {
      const out = [];
      const paras = text.split(/\r?\n/);
      for (let p = 0; p < paras.length; p++) {
        const words = paras[p].split(/(\s+)/);
        let line = '';
        for (let i = 0; i < words.length; i++) {
          const w = words[i];
          const test = line + w;
          if (this.measure(font, test) <= maxW || line === '') {
            if (line === '' && this.measure(font, w) > maxW && w.trim()) {
              // break long word
              let chunk = '';
              for (const ch of w) { if (this.measure(font, chunk + ch) > maxW && chunk) { out.push(chunk); chunk = ''; } chunk += ch; }
              line = chunk;
            } else line = test;
          } else { out.push(line.replace(/\s+$/, '')); line = w.trim() ? w : ''; }
        }
        out.push(line.replace(/\s+$/, ''));
      }
      return out;
    }

    drawBorders(b) {
      const ctx = this.ctx, st = b.st;
      const line = function (spec, x1, y1, x2, y2) {
        if (!spec) return;
        const s = spec.s || 'thin';
        ctx.strokeStyle = spec.c || '#000000';
        ctx.lineWidth = s === 'medium' || s.indexOf('medium') === 0 ? 2 : s === 'thick' ? 3 : 1;
        ctx.setLineDash(s === 'dashed' || s === 'mediumDashed' ? [4, 2] : s === 'dotted' ? [1, 2] : s === 'hair' ? [1, 1] : s.indexOf('DashDot') >= 0 || s === 'dashDot' ? [5, 2, 1, 2] : []);
        if (s === 'double') {
          ctx.lineWidth = 1; ctx.beginPath();
          if (y1 === y2) { ctx.moveTo(x1, y1 - 1); ctx.lineTo(x2, y2 - 1); ctx.moveTo(x1, y1 + 1); ctx.lineTo(x2, y2 + 1); }
          else { ctx.moveTo(x1 - 1, y1); ctx.lineTo(x2 - 1, y2); ctx.moveTo(x1 + 1, y1); ctx.lineTo(x2 + 1, y2); }
          ctx.stroke(); return;
        }
        ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
      };
      const x = Math.round(b.x) - 0.5, y = Math.round(b.y) - 0.5, x2 = Math.round(b.x + b.w) - 0.5, y2 = Math.round(b.y + b.h) - 0.5;
      line(st.bt, x - 0.5, y, x2 + 0.5, y);
      line(st.bb, x - 0.5, y2, x2 + 0.5, y2);
      line(st.bl, x, y - 0.5, x, y2 + 0.5);
      line(st.br, x2, y - 0.5, x2, y2 + 0.5);
      ctx.setLineDash([]);
    }

    drawSelection(g) {
      const ctx = this.ctx, sh = this.sheet;
      const theme = this.app.theme;
      const editing = this.app.editor && this.app.editor.active;
      const ranges = this.sel.ranges;
      for (let i = 0; i < ranges.length; i++) {
        const rr = ranges[i];
        const rc = this.cellRectScreen(rr.r1, rr.c1, Math.min(rr.r2, OX.ROWS() - 1), Math.min(rr.c2, OX.MAX_COLS - 1));
        const isSingle = rr.r1 === rr.r2 && rr.c1 === rr.c2 || (sh.mergeAt(rr.r1, rr.c1) && (function () { const m = sh.mergeAt(rr.r1, rr.c1); return m.r1 === rr.r1 && m.c1 === rr.c1 && m.r2 === rr.r2 && m.c2 === rr.c2; })());
        if (!isSingle || ranges.length > 1) {
          ctx.fillStyle = theme.selFill;
          ctx.fillRect(rc.x, rc.y, rc.w, rc.h);
          // active cell stays unshaded
          if (i === ranges.length - 1) {
            const a = this.sel.active;
            const m = sh.mergeAt(a.r, a.c);
            const ar = m ? this.cellRectScreen(m.r1, m.c1, m.r2, m.c2) : this.cellRectScreen(a.r, a.c, a.r, a.c);
            ctx.save(); ctx.beginPath(); ctx.rect(ar.x, ar.y, ar.w - 1, ar.h - 1); ctx.clip();
            this.repaintCell(a.r, a.c, ar);
            ctx.restore();
          }
        }
        if (i === ranges.length - 1 || ranges.length === 1) {
          ctx.strokeStyle = theme.selBorder; ctx.lineWidth = 2;
          ctx.strokeRect(Math.round(rc.x) - 0.5, Math.round(rc.y) - 0.5, Math.round(rc.w), Math.round(rc.h));
          if (!editing) {
            // fill handle
            const hx = Math.round(rc.x + rc.w) - 3.5, hy = Math.round(rc.y + rc.h) - 3.5;
            ctx.fillStyle = theme.selBorder; ctx.fillRect(hx, hy, 6, 6);
            ctx.strokeStyle = theme.cellBg; ctx.lineWidth = 1; ctx.strokeRect(hx - 0.5, hy - 0.5, 7, 7);
            this.fillHandleRect = { x: hx - 2, y: hy - 2, w: 10, h: 10 };
          }
        } else {
          ctx.strokeStyle = theme.selBorder; ctx.lineWidth = 1;
          ctx.strokeRect(Math.round(rc.x) + 0.5, Math.round(rc.y) + 0.5, Math.round(rc.w) - 1, Math.round(rc.h) - 1);
        }
      }
      // fill-drag preview
      if (this.fillPreview) {
        const p = this.fillPreview;
        const rc = this.cellRectScreen(p.r1, p.c1, p.r2, p.c2);
        ctx.save(); ctx.setLineDash([3, 3]); ctx.strokeStyle = '#555'; ctx.lineWidth = 1;
        ctx.strokeRect(rc.x + 0.5, rc.y + 0.5, rc.w - 1, rc.h - 1); ctx.restore();
      }
      if (this.movePreview) {
        const p = this.movePreview;
        const rc = this.cellRectScreen(p.r1, p.c1, p.r2, p.c2);
        ctx.save(); ctx.strokeStyle = '#555'; ctx.lineWidth = 2; ctx.setLineDash([2, 2]);
        ctx.strokeRect(rc.x + 1, rc.y + 1, rc.w - 2, rc.h - 2); ctx.restore();
      }
      // copy marching ants
      if (this.copyRect && this.copyRect.sheetId === sh.id) {
        const p = this.copyRect;
        const rc = this.cellRectScreen(p.r1, p.c1, p.r2, p.c2);
        ctx.save(); ctx.lineWidth = 2; ctx.setLineDash([4, 4]); ctx.lineDashOffset = -this.antsOffset;
        ctx.strokeStyle = theme.selBorder;
        ctx.strokeRect(rc.x + 1, rc.y + 1, rc.w - 2, rc.h - 2);
        ctx.restore();
      }
      // formula reference highlights while editing
      for (let i = 0; i < this.refHighlights.length; i++) {
        const h = this.refHighlights[i];
        if (h.sheetId !== sh.id) continue;
        const rc = this.cellRectScreen(h.r1, h.c1, Math.min(h.r2, OX.ROWS() - 1), Math.min(h.c2, OX.MAX_COLS - 1));
        ctx.strokeStyle = h.color; ctx.lineWidth = 2; ctx.setLineDash(h.dashed ? [4, 3] : []);
        ctx.strokeRect(rc.x + 1, rc.y + 1, rc.w - 2, rc.h - 2);
        ctx.setLineDash([]);
        ctx.globalAlpha = 0.08; ctx.fillStyle = h.color; ctx.fillRect(rc.x, rc.y, rc.w, rc.h); ctx.globalAlpha = 1;
      }
    }

    repaintCell(r, c, rc) {
      // re-draw a single cell (background + text) — used to keep the active cell unshaded
      const ctx = this.ctx, sh = this.sheet;
      const st = sh.displayStyle(r, c);
      const cf = this.cf ? this.cf(r, c) : null;
      ctx.fillStyle = (cf && cf.style && cf.style.fill) || (cf && cf.scale) || (st && st.fill) || this.app.theme.cellBg;
      ctx.fillRect(rc.x, rc.y, rc.w - 1, rc.h - 1);
      const merged = !!sh.mergeAt(r, c);
      this.drawText({ r: r, c: c, x: rc.x, y: rc.y, w: rc.w, h: rc.h, st: st, cf: cf, merged: merged }, null, function () { return null; }, []);
    }

    drawHeaders(cols, rows) {
      const ctx = this.ctx, theme = this.app.theme, sh = this.sheet;
      const X0 = this.rowHeaderW, Y0 = this.headerH;
      const sel = this.sel.ranges;
      const colSel = function (c) { return sel.some(function (r) { return c >= r.c1 && c <= r.c2; }); };
      const rowSel = function (r) { return sel.some(function (x) { return r >= x.r1 && r <= x.r2; }); };
      const fullCol = function (c) { return sel.some(function (r) { return r.r1 === 0 && r.r2 === OX.ROWS() - 1 && c >= r.c1 && c <= r.c2; }); };
      const fullRow = function (rr) { return sel.some(function (x) { return x.c1 === 0 && x.c2 === OX.MAX_COLS - 1 && rr >= x.r1 && rr <= x.r2; }); };
      ctx.font = HEADER_FONT;
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'center';
      // column header band
      ctx.fillStyle = theme.headerBg; ctx.fillRect(X0, 0, this.cssW - X0, Y0);
      for (let i = 0; i < cols.length; i++) {
        const C = cols[i];
        if (C.x + C.w < X0) continue;
        const s = colSel(C.c);
        if (s) { ctx.fillStyle = fullCol(C.c) ? theme.headerSelStrong : theme.headerSel; ctx.fillRect(C.x, 0, C.w, Y0); }
        ctx.fillStyle = s ? theme.headerSelText : theme.headerText;
        ctx.save(); ctx.beginPath(); ctx.rect(Math.max(C.x, X0), 0, C.w, Y0); ctx.clip();
        ctx.fillText(OX.colToName(C.c), C.x + C.w / 2, Y0 / 2 + 1);
        ctx.restore();
        ctx.strokeStyle = theme.headerLine; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(Math.round(C.x + C.w) - 0.5, 0); ctx.lineTo(Math.round(C.x + C.w) - 0.5, Y0); ctx.stroke();
        if (s) { ctx.fillStyle = theme.selBorder; ctx.fillRect(C.x, Y0 - 2, C.w, 2); }
      }
      // row header band
      ctx.fillStyle = theme.headerBg; ctx.fillRect(0, Y0, X0, this.cssH - Y0);
      for (let i = 0; i < rows.length; i++) {
        const R = rows[i];
        if (R.y + R.h < Y0) continue;
        const s = rowSel(R.r);
        if (s) { ctx.fillStyle = fullRow(R.r) ? theme.headerSelStrong : theme.headerSel; ctx.fillRect(0, R.y, X0, R.h); }
        ctx.fillStyle = s ? theme.headerSelText : theme.headerText;
        if (R.h > 8) ctx.fillText(String(R.r + 1), X0 / 2, R.y + R.h / 2 + 1);
        ctx.strokeStyle = theme.headerLine;
        ctx.beginPath(); ctx.moveTo(0, Math.round(R.y + R.h) - 0.5); ctx.lineTo(X0, Math.round(R.y + R.h) - 0.5); ctx.stroke();
        if (s) { ctx.fillStyle = theme.selBorder; ctx.fillRect(X0 - 2, R.y, 2, R.h); }
      }
      // hidden markers (double line)
      ctx.strokeStyle = theme.headerLine;
      ctx.beginPath(); ctx.moveTo(X0 - 0.5, 0); ctx.lineTo(X0 - 0.5, this.cssH); ctx.moveTo(0, Y0 - 0.5); ctx.lineTo(this.cssW, Y0 - 0.5); ctx.stroke();
      // corner
      ctx.fillStyle = theme.headerBg; ctx.fillRect(0, 0, X0, Y0);
      ctx.fillStyle = theme.headerLine;
      ctx.beginPath(); ctx.moveTo(X0 - 4, Y0 - 4); ctx.lineTo(X0 - 4, 6); ctx.lineTo(X0 - Y0 + 6 > 0 ? 6 : 6, Y0 - 4); ctx.closePath(); ctx.fill();
      ctx.strokeStyle = theme.headerLine; ctx.strokeRect(-0.5, -0.5, X0, Y0);
      ctx.textAlign = 'start';
      void sh;
    }

    // ----- events -----
    bindEvents() {
      const self = this, sc = this.scroller;
      sc.addEventListener('scroll', function () { self.onScroll(); });
      sc.addEventListener('mousedown', function (e) { self.onMouseDown(e); });
      sc.addEventListener('mousemove', function (e) { self.onHover(e); });
      sc.addEventListener('dblclick', function (e) { self.onDblClick(e); });
      sc.addEventListener('contextmenu', function (e) { self.onContextMenu(e); });
      sc.addEventListener('wheel', function (e) {
        if (e.ctrlKey || e.metaKey) { e.preventDefault(); self.app.zoomBy(e.deltaY < 0 ? 0.1 : -0.1); return; }
        if (self.scaled) {
          e.preventDefault();
          const unit = e.deltaMode === 1 ? self.rowAxis.def : e.deltaMode === 2 ? self.cssH : 1;
          self.scrollY = self.scrollY + e.deltaY * unit;
          if (e.deltaX) self.scroller.scrollLeft += e.deltaX * unit;
        }
      }, { passive: false });
    }

    localXY(e) {
      const r = this.scroller.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    }

    /** Detect col/row border under the pointer for resizing. */
    resizeTarget(x, y) {
      this.ensureAxes();
      if (y < this.headerH && x > this.rowHeaderW) {
        const h = this.hit(x, y);
        const left = this.screenX(h.c), right = left + this.colAxis.sizeOf(h.c);
        if (Math.abs(x - right) <= 4) return { axis: 'col', index: h.c, start: left };
        if (Math.abs(x - left) <= 4 && h.c > 0) {
          let c = h.c - 1; while (c > 0 && this.colAxis.sizeOf(c) === 0) c--;
          return { axis: 'col', index: c, start: this.screenX(c), hidden: this.colAxis.sizeOf(c) === 0 };
        }
      }
      if (x < this.rowHeaderW && y > this.headerH) {
        const h = this.hit(x, y);
        const top = this.screenY(h.r), bot = top + this.rowAxis.sizeOf(h.r);
        if (Math.abs(y - bot) <= 3) return { axis: 'row', index: h.r, start: top };
        if (Math.abs(y - top) <= 3 && h.r > 0) { let r = h.r - 1; while (r > 0 && this.rowAxis.sizeOf(r) === 0) r--; return { axis: 'row', index: r, start: this.screenY(r) }; }
      }
      return null;
    }

    onHover(e) {
      if (this.dragging) return;
      const p = this.localXY(e);
      const rt = this.resizeTarget(p.x, p.y);
      let cursor = 'cell';
      if (rt) cursor = rt.axis === 'col' ? 'col-resize' : 'row-resize';
      else if (this.fillHandleRect && p.x >= this.fillHandleRect.x && p.x <= this.fillHandleRect.x + this.fillHandleRect.w && p.y >= this.fillHandleRect.y && p.y <= this.fillHandleRect.y + this.fillHandleRect.h) cursor = 'crosshair';
      else if (p.y < this.headerH && p.x > this.rowHeaderW) cursor = 's-resize';
      else if (p.x < this.rowHeaderW && p.y > this.headerH) cursor = 'e-resize';
      else if (this.onSelectionEdge(p.x, p.y)) cursor = 'move';
      this.scroller.style.cursor = cursor === 'cell' ? '' : cursor === 's-resize' ? 'url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 width=%2716%27 height=%2716%27%3E%3Cpath d=%27M8 14 L3 8 H6 V2 H10 V8 H13 Z%27 fill=%27black%27 stroke=%27white%27/%3E%3C/svg%3E") 8 14, s-resize' : cursor === 'e-resize' ? 'url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 width=%2716%27 height=%2716%27%3E%3Cpath d=%27M14 8 L8 3 V6 H2 V10 H8 V13 Z%27 fill=%27black%27 stroke=%27white%27/%3E%3C/svg%3E") 14 8, e-resize' : cursor;
      // note tooltip
      const h = this.hit(p.x, p.y);
      if (h.area === 'cell') this.app.showNoteHover(h.r, h.c, e.clientX, e.clientY);
    }

    onSelectionEdge(x, y) {
      if (this.app.editor.active) return false;
      const rr = this.range;
      const rc = this.cellRectScreen(rr.r1, rr.c1, rr.r2, rr.c2);
      if (x < this.rowHeaderW || y < this.headerH) return false;
      const nearV = (Math.abs(x - rc.x) <= 3 || Math.abs(x - (rc.x + rc.w)) <= 3) && y >= rc.y && y <= rc.y + rc.h;
      const nearH = (Math.abs(y - rc.y) <= 3 || Math.abs(y - (rc.y + rc.h)) <= 3) && x >= rc.x && x <= rc.x + rc.w;
      return nearV || nearH;
    }

    onMouseDown(e) {
      if (e.button === 2) {
        // right-click inside current selection keeps it
        const p = this.localXY(e);
        const h = this.hit(p.x, p.y);
        const inSel = this.sel.ranges.some(function (r) { return h.r >= r.r1 && h.r <= r.r2 && h.c >= r.c1 && h.c <= r.c2; });
        if (!inSel && h.area === 'cell') this.select(h.r, h.c);
        else if (!inSel && h.area === 'colhdr') this.selectRect({ r1: 0, c1: h.c, r2: OX.ROWS() - 1, c2: h.c }, { r: this.firstVisibleRow(), c: h.c });
        else if (!inSel && h.area === 'rowhdr') this.selectRect({ r1: h.r, c1: 0, r2: h.r, c2: OX.MAX_COLS - 1 }, { r: h.r, c: this.firstVisibleCol() });
        return;
      }
      if (e.button !== 0) return;
      const p = this.localXY(e);
      // ignore clicks on the native scrollbars
      if (p.x > this.scroller.clientWidth || p.y > this.scroller.clientHeight) return;
      e.preventDefault();
      const app = this.app, self = this;
      const ed = app.editor;
      // resize
      const rt = this.resizeTarget(p.x, p.y);
      if (rt) { this.startResize(rt, p, e); return; }
      // fill handle
      const fh = this.fillHandleRect;
      if (fh && !ed.active && p.x >= fh.x && p.x <= fh.x + fh.w && p.y >= fh.y && p.y <= fh.y + fh.h) { this.startFillDrag(e); return; }
      // move selection by dragging its border
      if (this.onSelectionEdge(p.x, p.y)) { this.startMoveDrag(e); return; }
      const h = this.hit(p.x, p.y);
      // filter dropdown buttons
      const af = this.sheet.autoFilter;
      if (af && h.area === 'cell' && h.r === af.r1 && h.c >= af.c1 && h.c <= af.c2) {
        const right = this.screenX(h.c) + this.colAxis.sizeOf(h.c);
        const bottom = this.screenY(h.r) + this.rowAxis.sizeOf(h.r);
        if (p.x >= right - 18 && p.y >= bottom - 18) { app.openFilterMenu(h.c, e.clientX, e.clientY); return; }
      }
      // point mode: clicking cells while editing a formula inserts references
      if (ed.active && ed.canPoint()) {
        ed.beginPoint(h.r, h.c, app.sheet);
        this.dragging = 'point';
        const move = function (ev) { const q = self.localXY(ev); const hh = self.hit(q.x, q.y); ed.extendPoint(hh.r, hh.c); self.autoScroll(q); };
        const up = function () { self.dragging = null; window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); self.stopAutoScroll(); ed.focus(); };
        window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
        return;
      }
      if (ed.active) { if (!ed.commit()) return; }
      app.focusGrid();
      const extend = e.shiftKey || app.selMode === 'extend', add = ((e.metaKey || e.ctrlKey) && !e.shiftKey) || app.selMode === 'add';
      if (h.area === 'corner') { this.selectRect({ r1: 0, c1: 0, r2: OX.ROWS() - 1, c2: OX.MAX_COLS - 1 }, { r: this.firstVisibleRow(), c: this.firstVisibleCol() }); return; }
      if (h.area === 'colhdr') {
        const startC = extend ? this.sel.anchor.c : h.c;
        const setCols = function (c) {
          const rect = { r1: 0, c1: Math.min(startC, c), r2: OX.ROWS() - 1, c2: Math.max(startC, c) };
          if (add) { self.sel.ranges.push(rect); } else self.sel.ranges = [rect];
          if (!extend) { self.sel.active = { r: self.firstVisibleRow(), c: startC }; self.sel.anchor = { r: self.sel.active.r, c: startC }; }
          app.onSelectionChange(); self.requestRender();
        };
        setCols(h.c);
        this.dragging = 'cols';
        const move = function (ev) { const q = self.localXY(ev); const hh = self.hit(q.x, Math.max(q.y, self.headerH + 1)); self.sel.ranges.pop(); const rect = { r1: 0, c1: Math.min(startC, hh.c), r2: OX.ROWS() - 1, c2: Math.max(startC, hh.c) }; self.sel.ranges.push(rect); app.onSelectionChange(); self.requestRender(); self.autoScroll(q); };
        const up = function () { self.dragging = null; window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); self.stopAutoScroll(); };
        window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
        return;
      }
      if (h.area === 'rowhdr') {
        const startR = extend ? this.sel.anchor.r : h.r;
        const rect0 = { r1: Math.min(startR, h.r), c1: 0, r2: Math.max(startR, h.r), c2: OX.MAX_COLS - 1 };
        if (add) this.sel.ranges.push(rect0); else this.sel.ranges = [rect0];
        if (!extend) { this.sel.active = { r: startR, c: this.firstVisibleCol() }; this.sel.anchor = { r: startR, c: this.sel.active.c }; }
        app.onSelectionChange(); this.requestRender();
        this.dragging = 'rows';
        const move = function (ev) { const q = self.localXY(ev); const hh = self.hit(Math.max(q.x, self.rowHeaderW + 1), q.y); self.sel.ranges.pop(); self.sel.ranges.push({ r1: Math.min(startR, hh.r), c1: 0, r2: Math.max(startR, hh.r), c2: OX.MAX_COLS - 1 }); app.onSelectionChange(); self.requestRender(); self.autoScroll(q); };
        const up = function () { self.dragging = null; window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); self.stopAutoScroll(); };
        window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
        return;
      }
      this.select(h.r, h.c, extend, add);
      this.dragging = 'cells';
      const move = function (ev) {
        const q = self.localXY(ev);
        const hh = self.hit(Math.max(q.x, self.rowHeaderW + 1), Math.max(q.y, self.headerH + 1));
        self.select(hh.r, hh.c, true);
        self.autoScroll(q);
      };
      const up = function () { self.dragging = null; window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); self.stopAutoScroll(); };
      window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
    }

    autoScroll(q) {
      const self = this;
      const dx = q.x > this.scroller.clientWidth - 10 ? 20 : (q.x < this.rowHeaderW + this.frozenW && this.scroller.scrollLeft > 0 ? -20 : 0);
      const dy = q.y > this.scroller.clientHeight - 10 ? 20 : (q.y < this.headerH + this.frozenH && this.scrollY > 0 ? -20 : 0);
      this.stopAutoScroll();
      if (dx || dy) this.autoTimer = setInterval(function () { self.scroller.scrollLeft += dx; self.scrollY += dy; }, 40);
    }
    stopAutoScroll() { if (this.autoTimer) { clearInterval(this.autoTimer); this.autoTimer = null; } }

    firstVisibleRow() { this.ensureAxes(); return this.rowAxis.indexAt(this.rowY(this.sheet.freezeRows) + this.scrollY); }
    firstVisibleCol() { this.ensureAxes(); return this.colAxis.indexAt(this.colX(this.sheet.freezeCols) + this.scroller.scrollLeft); }
    visibleRowCount() { this.ensureAxes(); return Math.max(1, Math.floor((this.cssH - this.headerH - this.frozenH) / (this.rowAxis.def || 20)) - 1); }

    startResize(rt, p, e) {
      const self = this, app = this.app;
      this.dragging = 'resize';
      const guide = document.createElement('div');
      guide.className = 'resize-guide ' + rt.axis;
      this.host.appendChild(guide);
      const tip = document.createElement('div');
      tip.className = 'resize-tip';
      this.host.appendChild(tip);
      let size = 0;
      const z = this.zoom;
      const move = function (ev) {
        const q = self.localXY(ev);
        if (rt.axis === 'col') {
          size = Math.max(0, q.x - rt.start);
          guide.style.left = q.x + 'px';
          tip.textContent = 'Width: ' + (Math.max(0, (size / z - 5) / 7)).toFixed(2) + ' (' + Math.round(size / z) + ' pixels)';
          tip.style.left = (q.x + 8) + 'px'; tip.style.top = '2px';
        } else {
          size = Math.max(0, q.y - rt.start);
          guide.style.top = q.y + 'px';
          tip.textContent = 'Height: ' + (size / z * 0.75).toFixed(2) + ' (' + Math.round(size / z) + ' pixels)';
          tip.style.left = '4px'; tip.style.top = (q.y + 8) + 'px';
        }
      };
      move(e);
      const up = function () {
        self.dragging = null;
        window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up);
        guide.remove(); tip.remove();
        const s = Math.round(size / z);
        // apply to all selected full columns/rows if the resized one is part of the selection
        let targets = [rt.index];
        const sel = self.sel.ranges;
        if (rt.axis === 'col') {
          const r = sel.find(function (x) { return x.r1 === 0 && x.r2 === OX.ROWS() - 1 && rt.index >= x.c1 && rt.index <= x.c2; });
          if (r) { targets = []; for (let c = r.c1; c <= r.c2; c++) targets.push(c); }
          if (OX.BigUI && OX.BigUI.isBig(app.sheet)) { targets.forEach(function (c) { app.sheet.t.setColumnProps(c, { width: Math.max(16, s) }); }); setTimeout(function () { app.sheet.refreshInfo(); }, 30); return; }
          if (s === 0) OX.Ops.hide(app.wb, app.sheet, 'col', targets[0], targets[targets.length - 1], true);
          else { app.wb.tx('Column width', function () { targets.forEach(function (c) { app.wb.setMapValue(app.sheet.colWidths, c, s); if (app.sheet.hiddenCols.has(c)) app.wb.setSetMember(app.sheet.hiddenCols, c, false); }); }); }
        } else {
          const r = sel.find(function (x) { return x.c1 === 0 && x.c2 === OX.MAX_COLS - 1 && rt.index >= x.r1 && rt.index <= x.r2; });
          if (r) { targets = []; for (let i = r.r1; i <= r.r2; i++) targets.push(i); }
          if (s === 0) OX.Ops.hide(app.wb, app.sheet, 'row', targets[0], targets[targets.length - 1], true);
          else { app.wb.tx('Row height', function () { targets.forEach(function (i) { app.wb.setMapValue(app.sheet.rowHeights, i, s); if (app.sheet.hiddenRows.has(i)) app.wb.setSetMember(app.sheet.hiddenRows, i, false); }); }); }
        }
      };
      window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
    }

    startFillDrag(e) {
      const self = this, app = this.app;
      if (OX.BigUI && OX.BigUI.isBig(app.sheet)) { app.toast('Use a formula in the column to fill a data table (it applies to every row).'); return; }
      const src = Object.assign({}, this.range);
      this.dragging = 'fill';
      let target = null;
      const move = function (ev) {
        const q = self.localXY(ev);
        const h = self.hit(Math.max(q.x, self.rowHeaderW + 1), Math.max(q.y, self.headerH + 1));
        // choose dominant direction
        const dr = h.r > src.r2 ? h.r - src.r2 : (h.r < src.r1 ? h.r - src.r1 : 0);
        const dc = h.c > src.c2 ? h.c - src.c2 : (h.c < src.c1 ? h.c - src.c1 : 0);
        if (!dr && !dc) target = null;
        else if (Math.abs(dr) * self.rowAxis.def >= Math.abs(dc) * self.colAxis.def) target = dr > 0 ? { r1: src.r1, c1: src.c1, r2: h.r, c2: src.c2 } : { r1: h.r, c1: src.c1, r2: src.r2, c2: src.c2 };
        else target = dc > 0 ? { r1: src.r1, c1: src.c1, r2: src.r2, c2: h.c } : { r1: src.r1, c1: h.c, r2: src.r2, c2: src.c2 };
        self.fillPreview = target;
        self.requestRender();
        self.autoScroll(q);
      };
      const up = function (ev) {
        self.dragging = null; self.fillPreview = null;
        window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up);
        self.stopAutoScroll();
        if (target) {
          app.run(function () { OX.Ops.fill(app.wb, app.sheet, src, target, ev.altKey || ((ev.ctrlKey || ev.metaKey) && !OX.isMac) || (ev.altKey && OX.isMac)); });
          self.selectRect(target, self.sel.active);
        }
        self.requestRender();
      };
      window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
    }

    startMoveDrag(e) {
      const self = this, app = this.app;
      if (OX.BigUI && OX.BigUI.isBig(app.sheet)) return;
      const src = Object.assign({}, this.range);
      const p0 = this.localXY(e);
      const h0 = this.hit(p0.x, p0.y);
      this.dragging = 'move';
      let dest = null;
      const move = function (ev) {
        const q = self.localXY(ev);
        const h = self.hit(Math.max(q.x, self.rowHeaderW + 1), Math.max(q.y, self.headerH + 1));
        const dr = h.r - h0.r, dc = h.c - h0.c;
        const r1 = Math.max(0, src.r1 + dr), c1 = Math.max(0, src.c1 + dc);
        dest = { r1: r1, c1: c1, r2: r1 + src.r2 - src.r1, c2: c1 + src.c2 - src.c1 };
        self.movePreview = dest;
        self.requestRender();
        self.autoScroll(q);
      };
      const up = function (ev) {
        self.dragging = null; self.movePreview = null;
        window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up);
        self.stopAutoScroll();
        if (dest && (dest.r1 !== src.r1 || dest.c1 !== src.c1)) {
          const copy = ev.altKey || ev.ctrlKey || ev.metaKey;
          app.run(function () {
            const clip = OX.Ops.copy(app.wb, app.sheet, src, !copy);
            OX.Ops.paste(app.wb, app.sheet, dest, clip, 'all');
          });
          self.selectRect(dest);
        }
        self.requestRender();
      };
      window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
    }

    onDblClick(e) {
      const p = this.localXY(e);
      const rt = this.resizeTarget(p.x, p.y);
      if (rt) { this.app.autoFit(rt.axis, rt.index); return; }
      const fh = this.fillHandleRect;
      if (fh && p.x >= fh.x && p.x <= fh.x + fh.w && p.y >= fh.y && p.y <= fh.y + fh.h) { this.app.fillDownToAdjacent(); return; }
      const h = this.hit(p.x, p.y);
      if (h.area === 'cell') {
        const note = this.sheet.getCell(h.r, h.c);
        this.app.editor.start(this.app.sheet.getInput(this.sel.active.r, this.sel.active.c), 'edit');
        void note;
      }
    }

    onContextMenu(e) {
      e.preventDefault();
      const p = this.localXY(e);
      const h = this.hit(p.x, p.y);
      this.app.openContextMenu(h.area, e.clientX, e.clientY);
    }

    /** Autofit width (px) for a column based on visible content. */
    measureColumn(c) {
      const sh = this.sheet;
      let max = 0;
      const self = this;
      sh.cells.forEach(function (cell, k) {
        if (k % 16384 !== c) return;
        const r = Math.floor(k / 16384);
        if (sh.mergeAt(r, c)) return;
        const v = sh.getValue(r, c);
        if (v === null) return;
        const st = sh.displayStyle(r, c);
        const d = self.displayFor(r, c, v, st);
        const w = self.measure(fontCss(st, 1), String(d.text)) + 10 + (st && st.ind ? st.ind * 9 : 0);
        if (w > max) max = w;
      });
      sh.spillMap.forEach(function (a, k) {
        if (k % 16384 !== c) return;
        const r = Math.floor(k / 16384);
        const v = sh.getValue(r, c);
        const st = sh.displayStyle(r, c);
        const w = self.measure(fontCss(st, 1), String(self.displayFor(r, c, v, st).text)) + 10;
        if (w > max) max = w;
      });
      return max ? Math.ceil(max) : sh.defaultColWidth;
    }
    measureRow(r) {
      const sh = this.sheet;
      let max = sh.defaultRowHeight;
      const self = this;
      sh.cells.forEach(function (cell, k) {
        if (Math.floor(k / 16384) !== r) return;
        const c = k % 16384;
        const st = sh.displayStyle(r, c);
        const v = sh.getValue(r, c);
        const fontPx = ((st && st.sz) || 11) * 4 / 3;
        let lines = 1;
        if (v !== null && st && st.wrap) lines = self.wrapLines(String(self.displayFor(r, c, v, st).text), fontCss(st, 1), sh.colWidth(c) - 6).length;
        else if (typeof v === 'string') lines = v.split('\n').length;
        const h = Math.ceil(lines * fontPx * 1.2 + 6);
        if (h > max) max = h;
      });
      return max;
    }
  }
  Grid.SCALE_LIMIT = 8000000; // px; beyond this the vertical scrollbar is scaled
  OX.Grid = Grid;
  OX.gridDecorators = OX.gridDecorators || [];
  OX.cellIndicators = OX.cellIndicators || [];
  OX.Grid.addDecorator = function (fn) { OX.gridDecorators.push(fn); if (OX.app && OX.app.grid) OX.app.grid.requestRender(); return fn; };
  OX.REF_COLORS = REF_COLORS;
})(globalThis.OX = globalThis.OX || {});
