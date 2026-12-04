/* Charts v2: floating chart objects over the grid, drawn with canvas.
 * sheet.charts: [{id, type, range ('A1:C10' on this sheet) | pivotId, title, x, y, w, h (sheet px at 100%), seriesInRows,
 *   legend (true/false or 'bottom'|'top'|'left'|'right'|'none'), subtype ('clustered'|'stacked'|'percent'), markers, lines,
 *   axisTitles {x, y}, dataLabels {show, pos, nf}, gridMajor, gridMinor, axis {min, max, major, nf}, colors [], palette, style,
 *   lineWidth, marker ('circle'|'square'|'diamond'|'triangle'|'none'), combo {line: [series idx], secondary}, bins {width, count}}]
 * Older charts (type/range/title/legend/seriesInRows only) render unchanged. */
(function (OX) {
  'use strict';
  const PALETTE = ['#4472C4', '#ED7D31', '#A5A5A5', '#FFC000', '#5B9BD5', '#70AD47', '#264478', '#9E480E', '#636363', '#997300'];
  const PALETTES = {
    office: { label: 'Office', colors: PALETTE },
    colorful: { label: 'Colorful', colors: ['#4E79A7', '#F28E2B', '#E15759', '#76B7B2', '#59A14F', '#EDC948', '#B07AA1', '#FF9DA7', '#9C755F', '#BAB0AC'] },
    blue: { label: 'Monochromatic Blue', colors: ['#1F3864', '#2F5597', '#4472C4', '#8FAADC', '#B4C7E7', '#DAE3F3'] },
    green: { label: 'Monochromatic Green', colors: ['#375623', '#548235', '#70AD47', '#A9D18E', '#C5E0B4', '#E2F0D9'] },
    gray: { label: 'Grayscale', colors: ['#262626', '#595959', '#7F7F7F', '#A5A5A5', '#BFBFBF', '#D9D9D9'] }
  };
  const STYLES = {
    style1: { label: 'Style 1 (Clean)', bg: '#FFFFFF', text: '#404040', sub: '#595959', grid: '#E3E3E3', axis: '#BFBFBF', titleW: 600 },
    style2: { label: 'Style 2 (Labels, no gridlines)', bg: '#FFFFFF', text: '#404040', sub: '#595959', grid: null, axis: '#BFBFBF', titleW: 600, labels: true },
    style3: { label: 'Style 3 (Soft plot area)', bg: '#FFFFFF', plot: '#F4F6F9', text: '#404040', sub: '#595959', grid: '#FFFFFF', axis: '#C9CED6', titleW: 600 },
    style4: { label: 'Style 4 (Dark)', bg: '#262626', text: '#F2F2F2', sub: '#D0D0D0', grid: '#404040', axis: '#5A5A5A', titleW: 600 },
    style5: { label: 'Style 5 (Bold)', bg: '#FFFFFF', text: '#262626', sub: '#404040', grid: '#EDEDED', axis: '#8C8C8C', titleW: 700, titleSize: 17, lineWidth: 3 },
    style6: { label: 'Style 6 (Minimal)', bg: '#FFFFFF', text: '#595959', sub: '#7F7F7F', grid: null, axis: null, titleW: 500, noValueAxis: true, labels: true }
  };
  /** Chart type variants: id -> {type, subtype, markers, lines, label}. */
  const VARIANTS = [
    ['column', 'Clustered Column', { type: 'column', subtype: 'clustered' }],
    ['column-stacked', 'Stacked Column', { type: 'column', subtype: 'stacked' }],
    ['column-percent', '100% Stacked Column', { type: 'column', subtype: 'percent' }],
    ['bar', 'Clustered Bar', { type: 'bar', subtype: 'clustered' }],
    ['bar-stacked', 'Stacked Bar', { type: 'bar', subtype: 'stacked' }],
    ['bar-percent', '100% Stacked Bar', { type: 'bar', subtype: 'percent' }],
    ['line', 'Line', { type: 'line', subtype: 'clustered', markers: false }],
    ['line-markers', 'Line with Markers', { type: 'line', subtype: 'clustered', markers: true }],
    ['area', 'Area', { type: 'area', subtype: 'clustered' }],
    ['area-stacked', 'Stacked Area', { type: 'area', subtype: 'stacked' }],
    ['pie', 'Pie', { type: 'pie' }],
    ['doughnut', 'Doughnut', { type: 'doughnut' }],
    ['scatter', 'Scatter', { type: 'scatter', lines: false }],
    ['scatter-lines', 'Scatter with Lines and Markers', { type: 'scatter', lines: true }],
    ['bubble', 'Bubble', { type: 'bubble' }],
    ['histogram', 'Histogram', { type: 'histogram' }],
    ['combo', 'Combo: Column + Line (secondary axis)', { type: 'combo', combo: { secondary: true } }]
  ];
  const VAR = {};
  VARIANTS.forEach(function (v) { VAR[v[0]] = { id: v[0], label: v[1], spec: v[2] }; });
  function variantOf(ch) {
    const t = ch.type, st = ch.subtype || 'clustered';
    if (t === 'column' || t === 'bar') return st === 'clustered' ? t : t + '-' + st;
    if (t === 'line') return ch.markers ? 'line-markers' : 'line';
    if (t === 'area') return st === 'stacked' || st === 'percent' ? 'area-stacked' : 'area';
    if (t === 'scatter') return ch.lines ? 'scatter-lines' : 'scatter';
    return VAR[t] ? t : 'column';
  }
  function legendPos(ch) {
    if (ch.legend === false || ch.legend === 'none') return 'none';
    if (typeof ch.legend === 'string') return ch.legend;
    return ch.type === 'histogram' ? 'none' : 'bottom';
  }
  function newId() { return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

  class Charts {
    constructor(app) {
      this.app = app;
      this.nodes = new Map();
      this.selected = null;
      const self = this;
      // keyboard: arrows nudge the selected chart, Tab cycles charts, Esc deselects; Alt+F1 inserts a quick chart
      document.addEventListener('keydown', function (e) { self.onKey(e); }, true);
    }
    get layer() { return this.app.grid.overlay; }
    get sheetCharts() { return this.app.sheet.charts || []; }

    onKey(e) {
      const app = this.app;
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key === 'F1') {
        if (e.target && e.target.closest && e.target.closest('.dialog')) return;
        e.preventDefault(); e.stopPropagation(); app.cmd('chart.quick'); return;
      }
      if (!this.selected || e.target !== app.keysink || app.editor.active) return;
      const k = e.key;
      const ch = this.sheetCharts.find(function (c) { return c.id === this.selected; }, this);
      if (!ch) return;
      const step = e.shiftKey ? 10 : 1;
      const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[k];
      if (d && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault(); e.stopPropagation();
        this.update(ch.id, { x: Math.max(0, ch.x + d[0]), y: Math.max(0, ch.y + d[1]) }, 'Move chart');
        return;
      }
      if (k === 'Escape') { e.preventDefault(); e.stopPropagation(); this.deselect(); OX.announce('Chart deselected'); return; }
      if (k === 'Tab') { e.preventDefault(); e.stopPropagation(); this.selectNext(e.shiftKey); return; }
      if (k === 'Enter' || k === 'F2') { e.preventDefault(); e.stopPropagation(); this.openFormat(); return; }
    }

    /** Insert a chart. spec: variant id ('column', 'line-markers', ...) or legacy type. */
    insert(spec, opts) {
      const app = this.app, sh = app.sheet;
      opts = opts || {};
      let rect = opts.rect || OX.dataRect(app);
      if (rect.r1 === rect.r2 && rect.c1 === rect.c2 && sh.getValue(rect.r1, rect.c1) === null) { app.alert('Select the data you want to chart first.'); return null; }
      const v = VAR[spec] || VAR[spec === 'doughnut' ? 'doughnut' : 'column'];
      const g = app.grid;
      const z = sh.zoom || 1;
      const x = g.colX(rect.c2 + 2) / z, y = g.rowY(rect.r1) / z;
      const chart = Object.assign({ id: newId(), range: OX.rangeAddr(rect.r1, rect.c1, rect.r2, rect.c2), title: '', x: x, y: y, w: 480, h: 290, legend: true, seriesInRows: false }, clone(v.spec));
      const rows = rect.r2 - rect.r1 + 1, cols = rect.c2 - rect.c1 + 1;
      chart.seriesInRows = cols > rows && rows <= 4 && ['scatter', 'bubble', 'histogram'].indexOf(chart.type) < 0;
      if (opts.patch) Object.assign(chart, opts.patch);
      app.run(function () { app.wb.tx('Insert chart', function () { app.wb.setProp(sh, 'charts', (sh.charts || []).concat([chart])); }); });
      this.select(chart.id);
      OX.announce(v.label + ' chart inserted. Arrow keys move it, Delete removes it, Enter opens Format Chart.');
      return chart;
    }

    insertPivotChart(sheet, pivot) {
      const app = this.app;
      if (sheet !== app.sheet) app.activateSheet(app.wb.sheets.indexOf(sheet));
      const g = app.grid, z = sheet.zoom || 1, o = pivot.out;
      const chart = { id: newId(), type: 'column', subtype: 'clustered', pivotId: pivot.id, range: '', title: '', x: g.colX(o.c2 + 2) / z, y: g.rowY(o.r1) / z, w: 480, h: 290, legend: true };
      app.run(function () { app.wb.tx('Insert PivotChart', function () { app.wb.setProp(sheet, 'charts', (sheet.charts || []).concat([chart])); }); });
      this.select(chart.id);
      OX.announce('PivotChart inserted');
      return chart;
    }

    /** Extract categories + series. */
    data(chart, sheet) {
      const sh = sheet || this.app.sheet;
      return chartData(sh, chart);
    }

    render() {
      const self = this, sh = this.app.sheet;
      const list = sh.charts || [];
      const ids = new Set(list.map(function (c) { return c.id; }));
      this.nodes.forEach(function (n, id) { if (!ids.has(id) || n.sheet !== sh) { n.el.remove(); self.nodes.delete(id); } });
      list.forEach(function (ch) {
        let n = self.nodes.get(ch.id);
        if (!n) { n = self.create(ch); self.nodes.set(ch.id, n); }
        n.chart = ch;
        self.draw(n);
      });
      if (this.selected && !ids.has(this.selected)) this.deselect();
      else if (this.selected) this.nodes.forEach(function (n, k) { n.el.classList.toggle('selected', k === self.selected); });
      this.position();
      if (OX.Panels && OX.Panels.isOpen('chartFormat')) OX.Panels.refresh();
    }

    create(ch) {
      const self = this, app = this.app;
      const el = document.createElement('div');
      el.className = 'chart-box';
      el.setAttribute('role', 'img');
      const cv = document.createElement('canvas');
      el.appendChild(cv);
      ['se', 'e', 's'].forEach(function (d) { const hd = document.createElement('div'); hd.className = 'chart-resize ' + d; hd.dataset.dir = d; el.appendChild(hd); });
      this.layer.appendChild(el);
      const n = { el: el, cv: cv, chart: ch, sheet: app.sheet };
      el.addEventListener('mousedown', function (e) {
        if (e.button !== 0) return;
        e.preventDefault(); e.stopPropagation();
        if (app.editor.active && !app.editor.commit()) return;
        self.select(n.chart.id);
        const dir = e.target.dataset && e.target.dataset.dir;
        const z = app.sheet.zoom || 1;
        const sx = e.clientX, sy = e.clientY;
        const o = { x: n.chart.x, y: n.chart.y, w: n.chart.w, h: n.chart.h };
        let moved = false;
        const mv = function (ev) {
          const dx = (ev.clientX - sx) / z, dy = (ev.clientY - sy) / z;
          if (Math.abs(dx) + Math.abs(dy) > 2) moved = true;
          if (!moved) return;
          if (dir) {
            if (dir !== 's') n.chart.w = Math.max(160, o.w + dx);
            if (dir !== 'e') n.chart.h = Math.max(110, o.h + dy);
            self.draw(n);
          } else { n.chart.x = Math.max(0, o.x + dx); n.chart.y = Math.max(0, o.y + dy); }
          self.position();
        };
        const up = function () {
          window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up);
          if (moved) {
            const nv = { x: Math.round(n.chart.x), y: Math.round(n.chart.y), w: Math.round(n.chart.w), h: Math.round(n.chart.h) };
            Object.assign(n.chart, o);
            self.update(n.chart.id, nv, dir ? 'Resize chart' : 'Move chart');
          }
          app.focusGrid();
        };
        window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
      });
      el.addEventListener('dblclick', function (e) { e.stopPropagation(); self.select(n.chart.id); self.openFormat(); });
      el.addEventListener('contextmenu', function (e) {
        e.preventDefault(); e.stopPropagation();
        self.select(n.chart.id);
        OX.Menu.open([
          { label: 'Format Chart…', action: function () { self.openFormat(); } },
          { label: 'Change Chart Type', submenu: VARIANTS.map(function (v) { return { label: v[1], checked: variantOf(n.chart) === v[0], action: function () { self.setVariant(n.chart.id, v[0]); } }; }) },
          { label: 'Switch Row/Column', disabled: !!n.chart.pivotId, action: function () { self.update(n.chart.id, { seriesInRows: !n.chart.seriesInRows }); } },
          { label: 'Select Data…', disabled: !!n.chart.pivotId, action: function () { self.selectData(n.chart); } },
          { label: 'Save as Image (PNG)', action: function () { cv.toBlob(function (b) { app.download(b, (n.chart.title || 'chart') + '.png'); }); } },
          { sep: true },
          { label: 'Delete Chart', shortcut: 'Delete', action: function () { self.selected = n.chart.id; self.deleteSelected(); } }
        ], e.clientX, e.clientY);
      });
      return n;
    }

    get(id) { return (this.sheetCharts).find(function (c) { return c.id === id; }) || null; }
    selectedChart() { return this.selected ? this.get(this.selected) : null; }

    update(id, patch, label) {
      const app = this.app, sh = app.sheet;
      app.run(function () {
        app.wb.tx(label || 'Edit chart', function () {
          app.wb.setProp(sh, 'charts', (sh.charts || []).map(function (c) {
            if (c.id !== id) return c;
            const nc = Object.assign({}, c, patch);
            Object.keys(patch).forEach(function (k) { if (patch[k] === undefined) delete nc[k]; });
            return nc;
          }));
        });
      });
    }
    setVariant(id, vid) {
      const v = VAR[vid]; if (!v) return;
      const patch = Object.assign({ subtype: undefined, markers: undefined, lines: undefined }, clone(v.spec));
      if (v.spec.type !== 'combo') patch.combo = undefined;
      this.update(id, patch, 'Change Chart Type');
      OX.announce('Chart type: ' + v.label);
    }

    selectData(ch) {
      const self = this, h = OX.h;
      const range = h('input', { type: 'text', value: ch.range, 'aria-label': 'Chart data range' });
      const rows = h('input', { type: 'checkbox', checked: !!ch.seriesInRows });
      OX.Dialogs.dialog({ title: 'Select Data Source', width: 400, body: [h('label.field', h('span.field-label', 'Chart data range'), range), h('label.check', rows, ' Series in rows')],
        buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
          const r = OX.parseRange(range.value.replace(/\$/g, '').replace(/^.*!/, ''));
          if (!r) { OX.Dialogs.alert('Reference isn\'t valid.'); return false; }
          self.update(ch.id, { range: OX.rangeAddr(r.r1, r.c1, r.r2, r.c2), seriesInRows: rows.checked });
        } }] });
    }
    /** Legacy entry point: opens the Format Chart pane. */
    edit(ch) { this.select(ch.id); this.openFormat(); }

    select(id) {
      const changed = this.selected !== id;
      this.selected = id;
      this.nodes.forEach(function (n, k) { n.el.classList.toggle('selected', k === id); });
      if (changed) {
        if (id) { const ch = this.get(id); if (ch) OX.announce('Chart selected: ' + describe(ch)); }
        if (OX.Ribbon && this.app.grid) OX.Ribbon.refresh(this.app);
        if (OX.events) OX.events.emit('chartSelection', { app: this.app, id: id });
        if (OX.Panels && OX.Panels.isOpen('chartFormat')) { if (id) OX.Panels.refresh(); else OX.Panels.close(); }
      }
    }
    deselect() { if (this.selected) this.select(null); }
    selectNext(back) {
      const list = this.sheetCharts;
      if (!list.length) { this.app.alert('There are no charts on this sheet.'); return; }
      const i = list.findIndex(function (c) { return c.id === this.selected; }, this);
      const n = i < 0 ? 0 : (i + (back ? -1 : 1) + list.length) % list.length;
      this.select(list[n].id);
      this.app.focusGrid();
    }
    deleteSelected() {
      const id = this.selected, app = this.app, sh = app.sheet;
      if (!id) return;
      this.select(null);
      app.wb.tx('Delete chart', function () { app.wb.setProp(sh, 'charts', (sh.charts || []).filter(function (c) { return c.id !== id; })); });
      OX.announce('Chart deleted');
    }

    position() {
      const g = this.app.grid, sh = this.app.sheet;
      if (!g.rowAxis) return;
      const z = sh.zoom || 1;
      const sy = g.scrollY !== undefined ? g.scrollY : g.scroller.scrollTop;
      const baseX = g.rowHeaderW + g.frozenW - g.colX(sh.freezeCols) - g.scroller.scrollLeft;
      const baseY = g.headerH + g.frozenH - g.rowY(sh.freezeRows) - sy;
      this.nodes.forEach(function (n) {
        const c = n.chart;
        n.el.style.left = (baseX + c.x * z) + 'px';
        n.el.style.top = (baseY + c.y * z) + 'px';
        n.el.style.width = c.w * z + 'px';
        n.el.style.height = c.h * z + 'px';
        // clip under the headers / frozen panes, but leave room for the selection outline and handles elsewhere
        n.el.style.clipPath = 'inset(' + Math.max(-8, g.headerH + g.frozenH - (baseY + c.y * z)) + 'px -8px -8px ' + Math.max(-8, g.rowHeaderW + g.frozenW - (baseX + c.x * z)) + 'px)';
      });
    }

    draw(n) {
      const ch = n.chart, cv = n.cv;
      const z = this.app.sheet.zoom || 1;
      const dpr = window.devicePixelRatio || 1;
      const W = ch.w * z, H = ch.h * z;
      cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
      cv.style.width = W + 'px'; cv.style.height = H + 'px';
      const ctx = cv.getContext('2d');
      ctx.setTransform(dpr * z, 0, 0, dpr * z, 0, 0);
      const data = chartData(n.sheet, ch, this.app.wb);
      OX.drawChart(ctx, ch, data, ch.w, ch.h);
      n.el.setAttribute('aria-label', describe(ch, data));
    }

    openFormat() {
      const ch = this.selectedChart();
      if (!ch) { this.app.alert('Select a chart first.'); return; }
      openFormatPanel(this.app);
    }
  }

  function clone(o) { return o === undefined ? undefined : JSON.parse(JSON.stringify(o)); }
  function describe(ch, data) {
    const v = VAR[variantOf(ch)];
    let s = (v ? v.label : ch.type) + ' chart' + (ch.title ? ', ' + ch.title : '');
    if (data) s += ', ' + data.series.length + ' series, ' + data.cats.length + ' categories';
    return s;
  }

  // ---------- data ----------
  function fmtV(v, nf) { return v === null || v === undefined ? '' : OX.NumFmt.format(v, nf || null).text; }
  function chartData(sh, chart, wb) {
    if (chart.pivotId) {
      const d = OX.PivotUI && OX.PivotUI.chartData(wb || sh.wb, chart.pivotId);
      if (!d) return { cats: [], series: [], missing: 'The PivotTable for this chart no longer exists.' };
      d.series.forEach(function (s) { s.nf = d.nf; });
      return d;
    }
    const r = OX.parseRange(chart.range || '');
    if (!r) return { cats: [], series: [] };
    let m = [], nfm = [];
    for (let i = r.r1; i <= r.r2; i++) {
      const row = [], nr = [];
      for (let j = r.c1; j <= r.c2; j++) { row.push(sh.getValue(i, j)); const st = sh.styleAt(i, j); nr.push(st && st.nf); }
      m.push(row); nfm.push(nr);
    }
    if (!m.length) return { cats: [], series: [] };
    const xy = chart.type === 'scatter' || chart.type === 'bubble';
    if (chart.seriesInRows && !xy && chart.type !== 'histogram') {
      m = m[0].map(function (_, j) { return m.map(function (row) { return row[j]; }); });
      nfm = nfm[0].map(function (_, j) { return nfm.map(function (row) { return row[j]; }); });
    }
    const R = m.length, C = m[0] ? m[0].length : 0;
    const firstRowText = m[0] && m[0].slice(1).some(function (v) { return typeof v === 'string'; }) || (C === 1 && typeof m[0][0] === 'string');
    const startR = firstRowText ? 1 : 0;
    if (chart.type === 'histogram') {
      const vals = [];
      let nf = null;
      for (let i = startR; i < R; i++) for (let j = 0; j < C; j++) if (typeof m[i][j] === 'number') { vals.push(m[i][j]); nf = nf || nfm[i][j]; }
      return histogram(vals, chart.bins, nf, firstRowText ? fmtV(m[0][0]) : 'Values');
    }
    const firstColText = m.slice(startR).some(function (row) { return typeof row[0] === 'string'; }) || (xy && C > 1);
    const startC = firstColText && C > 1 ? 1 : 0;
    const cats = [], xs = [];
    // dates on the category axis keep their number format
    const catNf = startC ? nfm[startR] && nfm[startR][0] : null;
    for (let i = startR; i < R; i++) {
      cats.push(startC ? (xy ? m[i][0] : fmtV(m[i][0], catNf)) : String(i - startR + 1));
      xs.push(startC && typeof m[i][0] === 'number' ? m[i][0] : i - startR + 1);
    }
    const series = [];
    const pushSeries = function (j, sizeCol) {
      const vals = [], sizes = [];
      let nf = null;
      for (let i = startR; i < R; i++) {
        vals.push(typeof m[i][j] === 'number' ? m[i][j] : null);
        if (!nf && typeof m[i][j] === 'number' && nfm[i][j]) nf = nfm[i][j];
        if (sizeCol !== undefined) sizes.push(typeof m[i][sizeCol] === 'number' ? m[i][sizeCol] : null);
      }
      const s = { name: firstRowText ? fmtV(m[0][j]) : 'Series' + (series.length + 1), values: vals, nf: nf };
      if (sizeCol !== undefined) s.sizes = sizes;
      series.push(s);
    };
    if (chart.type === 'bubble') { for (let j = startC; j + 1 < C; j += 2) pushSeries(j, j + 1); if (!series.length && C > startC) pushSeries(startC); }
    else for (let j = startC; j < C; j++) pushSeries(j);
    return { cats: cats, series: series, xs: xs, catNf: catNf };
  }
  /** Automatic bins use Scott's normal reference rule, like Excel. */
  function histogram(vals, bins, nf, name) {
    if (!vals.length) return { cats: [], series: [] };
    let mn = Infinity, mx = -Infinity, sum = 0;
    vals.forEach(function (v) { if (v < mn) mn = v; if (v > mx) mx = v; sum += v; });
    const n = vals.length, mean = sum / n;
    let sd = 0; vals.forEach(function (v) { sd += (v - mean) * (v - mean); }); sd = Math.sqrt(sd / Math.max(1, n - 1));
    let w = bins && bins.width > 0 ? bins.width : 0;
    if (!w && bins && bins.count > 0) w = (mx - mn) / bins.count;
    if (!w) w = sd > 0 ? 3.5 * sd / Math.cbrt(n) : 1;
    if (mx === mn) w = w || 1;
    let k = Math.max(1, Math.ceil(OX.round15((mx - mn) / w)));
    if (k > 200) { k = 200; w = (mx - mn) / k; }
    const counts = new Array(k).fill(0);
    vals.forEach(function (v) { let i = v === mn ? 0 : Math.ceil(OX.round15((v - mn) / w)) - 1; if (i < 0) i = 0; if (i >= k) i = k - 1; counts[i]++; });
    const f = function (x) { return fmtV(OX.round15(x), nf || (Math.abs(w) < 10 ? '0.0#' : '#,##0')); };
    const cats = counts.map(function (_, i) { return (i === 0 ? '[' : '(') + f(mn + i * w) + ', ' + f(mn + (i + 1) * w) + ']'; });
    return { cats: cats, series: [{ name: name || 'Frequency', values: counts }], histogram: true };
  }

  // ---------- drawing ----------
  function niceScale(min, max, ticks, fixed) {
    fixed = fixed || {};
    if (min === max) { if (min === 0) { max = 1; } else { min = Math.min(0, min); max = Math.max(0, max) || 1; } }
    if (isNum(fixed.min)) min = fixed.min;
    if (isNum(fixed.max)) max = fixed.max;
    if (max <= min) max = min + 1;
    const range = max - min;
    let step;
    if (isNum(fixed.major) && fixed.major > 0 && range / fixed.major <= 200) step = fixed.major;
    else {
      const rough = range / (ticks || 5);
      const mag = Math.pow(10, Math.floor(Math.log10(rough)));
      const norm = rough / mag;
      step = (norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10) * mag;
    }
    return { min: isNum(fixed.min) ? fixed.min : Math.floor(OX.round15(min / step)) * step, max: isNum(fixed.max) ? fixed.max : Math.ceil(OX.round15(max / step)) * step, step: step };
  }
  function isNum(v) { return typeof v === 'number' && isFinite(v); }
  function fmtNum(v) {
    const a = Math.abs(v);
    if (a >= 1e9) return OX.round15(v / 1e9) + 'B';
    if (a >= 1e6) return OX.round15(v / 1e6) + 'M';
    if (a >= 1e4) return OX.round15(v / 1e3) + 'K';
    return String(OX.round15(v));
  }
  function drawMarker(ctx, kind, x, y, s, color, bg) {
    if (kind === 'none') return;
    ctx.fillStyle = color; ctx.strokeStyle = bg || '#FFFFFF'; ctx.lineWidth = 1;
    ctx.beginPath();
    if (kind === 'square') ctx.rect(x - s, y - s, s * 2, s * 2);
    else if (kind === 'diamond') { ctx.moveTo(x, y - s * 1.3); ctx.lineTo(x + s * 1.3, y); ctx.lineTo(x, y + s * 1.3); ctx.lineTo(x - s * 1.3, y); ctx.closePath(); }
    else if (kind === 'triangle') { ctx.moveTo(x, y - s * 1.3); ctx.lineTo(x + s * 1.2, y + s); ctx.lineTo(x - s * 1.2, y + s); ctx.closePath(); }
    else ctx.arc(x, y, s, 0, Math.PI * 2);
    ctx.fill(); ctx.stroke();
  }
  function seriesColor(ch, i) {
    if (ch.colors && ch.colors[i]) return ch.colors[i];
    const p = (PALETTES[ch.palette] || PALETTES.office).colors;
    return p[i % p.length];
  }
  function truncate(ctx, s, maxw) {
    s = String(s);
    if (ctx.measureText(s).width <= maxw) return s;
    while (s.length > 1 && ctx.measureText(s + '…').width > maxw) s = s.slice(0, -1);
    return s + '…';
  }

  /** Draw a chart into a 2D context of logical size W x H. */
  OX.drawChart = function (ctx, ch, data, W, H) {
    // older chart objects kept options under `opts` ({stacked, colors})
    if (ch.opts && !ch.subtype) ch = Object.assign({}, ch, { subtype: ch.opts.stacked ? 'stacked' : (ch.opts.percent ? 'percent' : undefined), colors: ch.colors || ch.opts.colors });
    const font = '-apple-system, "Segoe UI", system-ui, Helvetica, Arial, sans-serif';
    const S = STYLES[ch.style] || STYLES.style1;
    const type = ch.type === 'histogram' ? 'histogram' : ch.type;
    ctx.save();
    ctx.fillStyle = S.bg; ctx.fillRect(0, 0, W, H);
    ctx.textBaseline = 'middle';
    const pad = 10;
    let top = pad, bottom = H - pad, left = pad, right = W - pad;
    // title
    const autoTitle = data.title || (data.series.length === 1 && type !== 'histogram' ? data.series[0].name : '');
    const title = ch.showTitle === false ? '' : (ch.title || autoTitle);
    if (title) {
      const ts = S.titleSize || 15;
      ctx.fillStyle = S.text; ctx.font = S.titleW + ' ' + ts + 'px ' + font; ctx.textAlign = 'center';
      ctx.fillText(truncate(ctx, title, W - 20), W / 2, top + ts / 2 + 4);
      top += ts + 14;
    }
    const series = data.series.map(function (s, i) { return Object.assign({}, s, { color: seriesColor(ch, i), idx: i }); })
      .filter(function (s) { return s.values.some(function (v) { return v !== null; }); });
    if (!series.length) {
      ctx.fillStyle = S.sub; ctx.font = '13px ' + font; ctx.textAlign = 'center';
      ctx.fillText(data.missing || (ch.pivotId ? 'Add fields to the PivotTable to see the chart' : 'No numeric data in ' + (ch.range || 'the selection')), W / 2, (top + bottom) / 2);
      ctx.restore(); return;
    }
    const pie = type === 'pie' || type === 'doughnut';
    const labelsOn = ch.dataLabels ? ch.dataLabels.show !== false : (pie ? true : !!S.labels && ch.dataLabels === undefined);
    // legend
    const lp = legendPos(ch);
    if (lp !== 'none') {
      const items = pie ? data.cats.map(function (c, i) { return { name: String(c), color: seriesColor(ch, i) }; }) : series.map(function (s) { return { name: s.name, color: s.color, line: type === 'line' || (type === 'combo' && isLineSeries(ch, s.idx, data.series.length)) || (type === 'scatter' && ch.lines) }; });
      ctx.font = '12px ' + font;
      const widths = items.map(function (it) { return Math.min(W * 0.4, ctx.measureText(it.name).width) + 26; });
      const sw = function (it, x, y) {
        if (it.line) { ctx.strokeStyle = it.color; ctx.lineWidth = 2.5; ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + 12, y); ctx.stroke(); }
        else { ctx.fillStyle = it.color; ctx.fillRect(x + 1, y - 5, 10, 10); }
        ctx.fillStyle = S.sub; ctx.textAlign = 'left'; ctx.fillText(truncate(ctx, it.name, W * 0.4), x + 16, y);
      };
      if (lp === 'left' || lp === 'right') {
        const lw = Math.min(W * 0.35, Math.max.apply(null, widths) + 6);
        const n = Math.min(items.length, Math.max(1, Math.floor((bottom - top) / 18)));
        let y = (top + bottom) / 2 - n * 9 + 9;
        const x = lp === 'left' ? left : right - lw;
        items.slice(0, n).forEach(function (it) { sw(it, x, y); y += 18; });
        if (lp === 'left') left += lw + 6; else right -= lw + 6;
      } else {
        const totalW = widths.reduce(function (a, b) { return a + b; }, 0);
        const rows = Math.min(3, Math.max(1, Math.ceil(totalW / (W - 20))));
        let y;
        if (lp === 'top') { y = top + 8; top += rows * 18 + 6; } else { bottom -= rows * 18; y = bottom + 12; }
        let x = Math.max(10, (W - Math.min(totalW, W - 20)) / 2), row = 0;
        items.forEach(function (it, i) {
          if (x + widths[i] > W - 10 && x > 10) { x = 10; y += 18; row++; }
          if (row < rows) sw(it, x, y);
          x += widths[i];
        });
      }
    }
    if (pie) { drawPie(ctx, ch, data, series[0], { top: top, bottom: bottom, left: left, right: right }, S, font, labelsOn); ctx.restore(); return; }
    drawAxisChart(ctx, ch, data, series, { top: top + 4, bottom: bottom, left: left, right: right }, S, font, labelsOn);
    ctx.restore();
  };

  function isLineSeries(ch, idx, n) {
    const c = ch.combo || {};
    if (c.line && c.line.length) return c.line.indexOf(idx) >= 0;
    return n > 1 && idx === n - 1;
  }

  function drawPie(ctx, ch, data, s, box, S, font, labelsOn) {
    const vals = s.values.map(function (v) { return v && v > 0 ? v : 0; });
    const total = vals.reduce(function (a, b) { return a + b; }, 0) || 1;
    const cx = (box.left + box.right) / 2, cy = (box.top + box.bottom) / 2, rad = Math.max(10, Math.min(box.right - box.left - 20, box.bottom - box.top - 10) / 2);
    let a = -Math.PI / 2;
    const dl = ch.dataLabels || {};
    vals.forEach(function (v, i) {
      const ang = v / total * Math.PI * 2;
      ctx.beginPath(); ctx.moveTo(cx, cy); ctx.arc(cx, cy, rad, a, a + ang); ctx.closePath();
      ctx.fillStyle = seriesColor(ch, i); ctx.fill();
      ctx.strokeStyle = S.bg; ctx.lineWidth = 1.5; ctx.stroke();
      if (labelsOn && v / total > 0.04) {
        const mid = a + ang / 2, lr = ch.type === 'doughnut' ? rad * 0.78 : rad * 0.65;
        const txt = dl.content === 'value' ? fmtV(v, dl.nf || s.nf) : dl.content === 'category' ? String(data.cats[i]) : fmtV(v / total, dl.nf || '0%');
        ctx.fillStyle = '#FFFFFF'; ctx.font = '600 11px ' + font; ctx.textAlign = 'center';
        ctx.fillText(txt, cx + Math.cos(mid) * lr, cy + Math.sin(mid) * lr);
      }
      a += ang;
    });
    if (ch.type === 'doughnut') { ctx.beginPath(); ctx.arc(cx, cy, rad * 0.55, 0, Math.PI * 2); ctx.fillStyle = S.bg; ctx.fill(); }
  }

  function drawAxisChart(ctx, ch, data, series, box, S, font, labelsOn) {
    const type = ch.type;
    const st = ch.subtype || 'clustered';
    const horiz = type === 'bar';
    const xy = type === 'scatter' || type === 'bubble';
    const stacked = (type === 'column' || type === 'bar' || type === 'area' || type === 'line') && (st === 'stacked' || st === 'percent');
    const percent = stacked && st === 'percent';
    const combo = type === 'combo';
    const nAll = data.series.length;
    const secondary = combo && (!ch.combo || ch.combo.secondary !== false) && series.some(function (s) { return isLineSeries(ch, s.idx, nAll); }) && series.some(function (s) { return !isLineSeries(ch, s.idx, nAll); });
    const primary = series.filter(function (s) { return !(secondary && isLineSeries(ch, s.idx, nAll)); });
    const second = secondary ? series.filter(function (s) { return isLineSeries(ch, s.idx, nAll); }) : [];
    const n = data.cats.length;
    const axisCfg = ch.axis || {};
    // value ranges
    const range = function (list, stack) {
      let mn = Infinity, mx = -Infinity;
      if (stack) {
        for (let i = 0; i < n; i++) {
          let pos = 0, neg = 0, tot = 0;
          list.forEach(function (s) { const v = s.values[i]; if (v !== null && v !== undefined) { if (v >= 0) pos += v; else neg += v; tot += Math.abs(v); } });
          if (percent) { pos = tot ? pos / tot : 0; neg = tot ? neg / tot : 0; }
          mx = Math.max(mx, pos); mn = Math.min(mn, neg);
        }
      } else list.forEach(function (s) { s.values.forEach(function (v) { if (v !== null && v !== undefined) { mn = Math.min(mn, v); mx = Math.max(mx, v); } }); });
      if (!isFinite(mn)) { mn = 0; mx = 1; }
      return { mn: mn, mx: mx };
    };
    const vr = range(primary, stacked);
    let vmin = vr.mn, vmax = vr.mx;
    if (type !== 'line' && !xy && type !== 'combo' || type === 'combo') { vmin = Math.min(0, vmin); vmax = Math.max(0, vmax); }
    if (type === 'line' && !stacked && vmin > 0 && vmin < vmax * 0.5) vmin = 0;
    const sc = niceScale(vmin, vmax, 5, percent ? { min: isNum(axisCfg.min) ? axisCfg.min : 0, max: isNum(axisCfg.max) ? axisCfg.max : 1, major: axisCfg.major } : axisCfg);
    let sc2 = null;
    if (secondary) { const r2 = range(second, false); sc2 = niceScale(Math.min(0, r2.mn), Math.max(0, r2.mx), 5, ch.axis2 || {}); }
    // number formats
    const valNf = axisCfg.nf || (percent ? '0%' : null) || (primary[0] && primary[0].nf) || null;
    const fmtAxis = function (v, nf) { return nf ? fmtV(OX.round15(v), nf) : fmtNum(v); };
    // x scale for xy charts
    let xs = null, xsc = null;
    if (xy) {
      xs = (data.xs && data.xs.length ? data.xs : data.cats.map(function (c, i) { return typeof c === 'number' ? c : i + 1; }));
      let mn = Infinity, mx = -Infinity;
      xs.forEach(function (v) { if (isNum(v)) { mn = Math.min(mn, v); mx = Math.max(mx, v); } });
      if (!isFinite(mn)) { mn = 0; mx = 1; }
      xsc = niceScale(mn, mx, 5, ch.xaxis || {});
    }
    ctx.font = '11px ' + font;
    // measure labels
    let labW = 0;
    if (!S.noValueAxis) for (let t = sc.min; t <= sc.max + sc.step / 2; t += sc.step) labW = Math.max(labW, ctx.measureText(fmtAxis(t, valNf)).width);
    let lab2W = 0;
    if (sc2) for (let t = sc2.min; t <= sc2.max + sc2.step / 2; t += sc2.step) lab2W = Math.max(lab2W, ctx.measureText(fmtAxis(t, second[0] && second[0].nf)).width);
    const catLabW = horiz ? Math.min((box.right - box.left) * 0.3, Math.max.apply(null, data.cats.map(function (c) { return ctx.measureText(String(c)).width; }).concat([20]))) : 0;
    const at = ch.axisTitles || {};
    const yTitle = horiz ? at.x : at.y, xTitle = horiz ? at.y : at.x;
    let L = box.left + 2 + (horiz ? catLabW : labW) + 6 + (yTitle ? 18 : 0);
    let R = box.right - 4 - (sc2 ? lab2W + 8 : 0) - (sc2 && at.y2 ? 18 : 0);
    let B = box.bottom - (horiz ? 16 : 20) - (xTitle ? 18 : 0);
    const T = box.top + (labelsOn ? 8 : 0);
    const pw = R - L, ph = B - T;
    if (pw < 20 || ph < 20) return;
    if (S.plot) { ctx.fillStyle = S.plot; ctx.fillRect(L, T, pw, ph); }
    // axis titles
    ctx.fillStyle = S.sub; ctx.font = '600 11.5px ' + font; ctx.textAlign = 'center';
    if (xTitle) ctx.fillText(truncate(ctx, xTitle, pw), L + pw / 2, box.bottom - 7);
    if (yTitle) { ctx.save(); ctx.translate(box.left + 8, T + ph / 2); ctx.rotate(-Math.PI / 2); ctx.fillText(truncate(ctx, yTitle, ph), 0, 0); ctx.restore(); }
    if (sc2 && at.y2) { ctx.save(); ctx.translate(box.right - 8, T + ph / 2); ctx.rotate(Math.PI / 2); ctx.fillText(truncate(ctx, at.y2, ph), 0, 0); ctx.restore(); }
    ctx.font = '11px ' + font;
    const span = sc.max - sc.min || 1;
    const vy = function (v, s2) { const s = s2 || sc; return B - (v - s.min) / ((s.max - s.min) || 1) * ph; };
    const vx = function (v) { return L + (v - sc.min) / span * pw; };
    const xX = function (v) { return L + (v - xsc.min) / ((xsc.max - xsc.min) || 1) * pw; };
    const gridMajor = ch.gridMajor !== undefined ? ch.gridMajor : !!S.grid;
    const gridColor = S.grid || '#E3E3E3';
    // minor gridlines
    if (ch.gridMinor) {
      ctx.strokeStyle = gridColor; ctx.globalAlpha = 0.5; ctx.lineWidth = 1;
      const ms = sc.step / 5;
      for (let t = sc.min; t <= sc.max + ms / 2; t += ms) {
        ctx.beginPath();
        if (horiz) { const x = Math.round(vx(t)) + 0.5; ctx.moveTo(x, T); ctx.lineTo(x, B); } else { const y = Math.round(vy(t)) + 0.5; ctx.moveTo(L, y); ctx.lineTo(R, y); }
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }
    // major gridlines + value axis labels
    ctx.lineWidth = 1;
    for (let t = sc.min, i = 0; t <= sc.max + sc.step / 2 && i < 400; t += sc.step, i++) {
      const tv = OX.round15(t);
      if (gridMajor) {
        ctx.strokeStyle = gridColor; ctx.beginPath();
        if (horiz) { const x = Math.round(vx(tv)) + 0.5; ctx.moveTo(x, T); ctx.lineTo(x, B); } else { const y = Math.round(vy(tv)) + 0.5; ctx.moveTo(L, y); ctx.lineTo(R, y); }
        ctx.stroke();
      }
      if (S.noValueAxis) continue;
      ctx.fillStyle = S.sub;
      if (horiz) { ctx.textAlign = 'center'; ctx.fillText(fmtAxis(tv, valNf), vx(tv), B + 10); }
      else { ctx.textAlign = 'right'; ctx.fillText(fmtAxis(tv, valNf), L - 6, vy(tv)); }
    }
    if (sc2) {
      ctx.textAlign = 'left'; ctx.fillStyle = S.sub;
      for (let t = sc2.min, i = 0; t <= sc2.max + sc2.step / 2 && i < 400; t += sc2.step, i++) ctx.fillText(fmtAxis(OX.round15(t), second[0] && second[0].nf), R + 6, vy(t, sc2));
    }
    const band = (horiz ? ph : pw) / Math.max(1, n);
    // category labels
    ctx.fillStyle = S.sub;
    if (xy) {
      for (let t = xsc.min, i = 0; t <= xsc.max + xsc.step / 2 && i < 400; t += xsc.step, i++) { const x = xX(t); ctx.textAlign = 'center'; ctx.fillText(fmtAxis(OX.round15(t), ch.xaxis && ch.xaxis.nf), x, B + 10); }
    } else {
      const every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor((horiz ? ph : pw) / (horiz ? 14 : 46)))));
      data.cats.forEach(function (c, i) {
        if (i % every) return;
        if (horiz) { ctx.textAlign = 'right'; ctx.fillText(truncate(ctx, c, catLabW), L - 6, T + band * (i + 0.5)); }
        else { ctx.textAlign = 'center'; ctx.fillText(truncate(ctx, c, band * every - 4), L + band * (i + 0.5), B + 11); }
      });
    }
    // axis line at zero
    if (S.axis) {
      ctx.strokeStyle = S.axis; ctx.beginPath();
      if (horiz) { const x = Math.round(vx(Math.max(sc.min, Math.min(0, sc.max)))) + 0.5; ctx.moveTo(x, T); ctx.lineTo(x, B); }
      else { const y = Math.round(vy(Math.max(sc.min, Math.min(0, sc.max)))) + 0.5; ctx.moveTo(L, y); ctx.lineTo(R, y); }
      ctx.stroke();
    }
    const dl = ch.dataLabels || {};
    const label = function (txt, x, y, align, color) {
      ctx.font = '600 10.5px ' + font; ctx.textAlign = align || 'center'; ctx.fillStyle = color || S.text;
      ctx.fillText(txt, x, y);
    };
    const lw = ch.lineWidth || S.lineWidth || 2.25;
    const mk = ch.marker || 'circle';
    // ----- bars (column / bar / histogram / combo columns) -----
    const barSeries = type === 'combo' ? primary.filter(function (s) { return !isLineSeries(ch, s.idx, nAll); }) : (type === 'column' || type === 'bar' || type === 'histogram') ? series : [];
    if (type === 'combo' && !secondary) series.forEach(function (s) { if (!isLineSeries(ch, s.idx, nAll) && barSeries.indexOf(s) < 0) barSeries.push(s); });
    if (barSeries.length) {
      const gapRatio = type === 'histogram' ? 0.04 : (ch.gap !== undefined ? ch.gap : 0.3);
      const gap = band * gapRatio, ns = stacked ? 1 : barSeries.length, bw = (band - gap) / ns;
      const base = Math.max(sc.min, Math.min(0, sc.max));
      const posAcc = new Array(n).fill(0), negAcc = new Array(n).fill(0);
      const tot = new Array(n).fill(0);
      if (percent) barSeries.forEach(function (s) { s.values.forEach(function (v, i) { if (v !== null) tot[i] += Math.abs(v); }); });
      barSeries.forEach(function (s, si) {
        s.values.forEach(function (v0, i) {
          if (v0 === null || v0 === undefined) return;
          let v = percent ? (tot[i] ? v0 / tot[i] : 0) : v0;
          let a = base, b = v;
          if (stacked) { if (v >= 0) { a = posAcc[i]; b = posAcc[i] + v; posAcc[i] = b; } else { a = negAcc[i]; b = negAcc[i] + v; negAcc[i] = b; } }
          const k = stacked ? 0 : si;
          ctx.fillStyle = s.color;
          let lx, ly;
          if (horiz) {
            const y = T + band * i + gap / 2 + bw * k; const x0 = vx(a), x1 = vx(b);
            ctx.fillRect(Math.min(x0, x1), y, Math.max(1, Math.abs(x1 - x0)), Math.max(1, bw - (ns > 1 ? 1 : 0)));
            lx = stacked ? (x0 + x1) / 2 : x1 + (v >= 0 ? 4 : -4); ly = y + bw / 2;
            if (labelsOn) label(fmtV(stacked && percent ? v : v0, dl.nf || (percent ? '0%' : s.nf)), lx, ly, stacked ? 'center' : v >= 0 ? 'left' : 'right', stacked ? '#FFFFFF' : null);
          } else {
            const x = L + band * i + gap / 2 + bw * k; const y0 = vy(a), y1 = vy(b);
            ctx.fillRect(x, Math.min(y0, y1), Math.max(1, bw - (ns > 1 ? 1 : 0)), Math.max(1, Math.abs(y1 - y0)));
            lx = x + bw / 2; ly = stacked ? (y0 + y1) / 2 : y1 + (v >= 0 ? -7 : 8);
            if (labelsOn && (!stacked || Math.abs(y1 - y0) > 12)) label(fmtV(stacked && percent ? v : v0, dl.nf || (percent ? '0%' : s.nf)), lx, ly, 'center', stacked ? '#FFFFFF' : null);
          }
        });
      });
    }
    // ----- lines / areas -----
    const lineList = type === 'line' || type === 'area' ? series : type === 'combo' ? series.filter(function (s) { return isLineSeries(ch, s.idx, nAll); }) : [];
    if (lineList.length) {
      const acc = new Array(n).fill(0), tot = new Array(n).fill(0);
      if (percent) lineList.forEach(function (s) { s.values.forEach(function (v, i) { if (v !== null) tot[i] += Math.abs(v); }); });
      const pts = lineList.map(function (s) {
        const s2 = secondary && isLineSeries(ch, s.idx, nAll) ? sc2 : null;
        return s.values.map(function (v0, i) {
          if (v0 === null || v0 === undefined) return stacked ? { x: L + band * (i + 0.5), y0: vy(acc[i]), y: vy(acc[i]), v: null } : null;
          const v = percent ? (tot[i] ? v0 / tot[i] : 0) : v0;
          const lo = stacked ? acc[i] : 0;
          if (stacked) acc[i] += v;
          return { x: L + band * (i + 0.5), y: vy(stacked ? acc[i] : v, s2), y0: vy(Math.max((s2 || sc).min, lo), s2), v: v0, pv: v };
        });
      });
      // areas are drawn back to front so earlier series stay visible
      const order = type === 'area' ? pts.map(function (_, i) { return i; }).reverse() : pts.map(function (_, i) { return i; });
      order.forEach(function (si) {
        const s = lineList[si], p = pts[si];
        if (type === 'area') {
          const valid = p.filter(Boolean);
          if (!valid.length) return;
          ctx.beginPath();
          valid.forEach(function (q, j) { if (j) ctx.lineTo(q.x, q.y); else ctx.moveTo(q.x, q.y); });
          for (let j = valid.length - 1; j >= 0; j--) ctx.lineTo(valid[j].x, valid[j].y0);
          ctx.closePath();
          ctx.globalAlpha = stacked ? 0.9 : 0.6; ctx.fillStyle = s.color; ctx.fill(); ctx.globalAlpha = 1;
          return;
        }
        ctx.strokeStyle = s.color; ctx.lineWidth = lw; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
        ctx.beginPath();
        let started = false;
        p.forEach(function (q) { if (!q || q.v === null) { started = false; return; } if (!started) { ctx.moveTo(q.x, q.y); started = true; } else ctx.lineTo(q.x, q.y); });
        ctx.stroke();
        if (ch.markers || type === 'combo' && ch.markers !== false) p.forEach(function (q) { if (q && q.v !== null) drawMarker(ctx, mk, q.x, q.y, ch.markerSize || 3.5, s.color, S.bg); });
      });
      if (labelsOn) pts.forEach(function (p, si) { p.forEach(function (q) { if (q && q.v !== null) label(fmtV(percent ? q.pv : q.v, dl.nf || (percent ? '0%' : lineList[si].nf)), q.x, q.y - 9); }); });
    }
    // ----- scatter / bubble -----
    if (xy) {
      let smax = 0;
      if (type === 'bubble') series.forEach(function (s) { (s.sizes || []).forEach(function (v) { if (v > smax) smax = v; }); });
      const maxR = Math.max(6, Math.min(pw, ph) / 12);
      series.forEach(function (s) {
        const p = s.values.map(function (v, i) { return v === null || !isNum(xs[i]) ? null : { x: xX(xs[i]), y: vy(v), v: v, i: i }; });
        if (type === 'scatter' && ch.lines) {
          ctx.strokeStyle = s.color; ctx.lineWidth = lw; ctx.lineJoin = 'round'; ctx.beginPath();
          let started = false;
          p.forEach(function (q) { if (!q) { started = false; return; } if (!started) { ctx.moveTo(q.x, q.y); started = true; } else ctx.lineTo(q.x, q.y); });
          ctx.stroke();
        }
        p.forEach(function (q) {
          if (!q) return;
          if (type === 'bubble') {
            const sz = s.sizes ? s.sizes[q.i] : null;
            if (!(sz > 0)) return;
            const r = Math.max(2, Math.sqrt(sz / (smax || 1)) * maxR);
            ctx.globalAlpha = 0.72; ctx.fillStyle = s.color; ctx.beginPath(); ctx.arc(q.x, q.y, r, 0, Math.PI * 2); ctx.fill(); ctx.globalAlpha = 1;
            ctx.strokeStyle = s.color; ctx.lineWidth = 1; ctx.stroke();
          } else drawMarker(ctx, ch.marker || 'circle', q.x, q.y, ch.markerSize || 3.5, s.color, S.bg);
          if (labelsOn) label(fmtV(q.v, dl.nf || s.nf), q.x, q.y - 10);
        });
      });
    }
  }

  // ---------- recommendations ----------
  /** Analyze a range and return recommended chart variants, best first: [{id, why}] */
  function recommend(sh, rect) {
    const rows = rect.r2 - rect.r1 + 1, cols = rect.c2 - rect.c1 + 1;
    const v = function (r, c) { return sh.getValue(r, c); };
    let hdr = false;
    for (let c = rect.c1; c <= rect.c2; c++) if (typeof v(rect.r1, c) === 'string' && c > rect.c1) hdr = true;
    if (cols === 1 && typeof v(rect.r1, rect.c1) === 'string') hdr = true;
    const r0 = rect.r1 + (hdr ? 1 : 0), nRows = rect.r2 - r0 + 1;
    const colInfo = [];
    for (let c = rect.c1; c <= rect.c2; c++) {
      let num = 0, txt = 0, date = 0, asc = true, prev = null, neg = false, maxLen = 0;
      for (let r = r0; r <= rect.r2; r++) {
        const x = v(r, c);
        if (typeof x === 'number') {
          num++; if (x < 0) neg = true;
          const st = sh.styleAt(r, c); if (st && st.nf && OX.NumFmt.isDateFormat(st.nf)) date++;
          if (prev !== null && x < prev) asc = false; prev = x;
        } else if (typeof x === 'string') { txt++; maxLen = Math.max(maxLen, x.length); }
      }
      colInfo.push({ num: num, txt: txt, date: date, asc: asc, neg: neg, maxLen: maxLen });
    }
    const first = colInfo[0];
    const valueCols = colInfo.slice(1).filter(function (x) { return x.num > 0; }).length;
    const catFirst = first.txt > 0 && first.txt >= first.num;
    const timeFirst = first.date > 0 && first.date >= nRows / 2 || (first.num === nRows && first.asc && cols > 1 && nRows > 4 && hdr && /year|date|month|time|period|quarter/i.test(String(v(rect.r1, rect.c1) || '')));
    const out = [];
    const add = function (id, why) { if (!out.some(function (o) { return o.id === id; })) out.push({ id: id, why: why }); };
    if (cols === 1 || (!catFirst && !timeFirst && valueCols === 0)) {
      if (nRows >= 12) add('histogram', 'Shows how the values are distributed across ranges.');
      add('column', 'Compares the values.');
      add('line', 'Shows the values in order.');
    } else if (timeFirst) {
      add('line-markers', 'Shows the trend over time.');
      add('column', 'Compares values across time periods.');
      if (valueCols > 1) add('area-stacked', 'Shows how parts contribute to the total over time.');
      add('area', 'Emphasizes the magnitude of change over time.');
    } else if (catFirst) {
      if (valueCols === 1) {
        const allPos = !colInfo[1].neg;
        if (allPos && nRows <= 7) add('pie', 'Shows proportions of a whole. Use it when the parts add up to a total.');
        add(first.maxLen > 12 || nRows > 10 ? 'bar' : 'column', 'Compares values across categories.');
        add(first.maxLen > 12 || nRows > 10 ? 'column' : 'bar', 'Compares values across categories.');
        if (allPos && nRows <= 7) add('doughnut', 'Like a pie chart, shows proportions of a whole.');
      } else {
        add('column', 'Compares values across categories and series.');
        // very different magnitudes -> combo with a secondary axis
        const mags = [];
        for (let c = rect.c1 + 1; c <= rect.c2; c++) { let mx = 0; for (let r = r0; r <= rect.r2; r++) { const x = v(r, c); if (typeof x === 'number') mx = Math.max(mx, Math.abs(x)); } mags.push(mx); }
        const big = Math.max.apply(null, mags), small = Math.min.apply(null, mags.filter(function (x) { return x > 0; }).concat([big]));
        if (valueCols === 2 && small > 0 && big / small >= 10) out.unshift({ id: 'combo', why: 'The series have very different ranges, so the line uses a secondary axis.' });
        add('column-stacked', 'Compares parts of a whole across categories.');
        add('bar', 'Compares values across categories (good for long labels).');
        add('line-markers', 'Shows trends across categories.');
      }
    } else {
      // numeric first column: x/y data
      add('scatter', 'Shows the relationship between two sets of values.');
      if (valueCols >= 2) add('bubble', 'Like a scatter chart, with a third value shown as bubble size.');
      add('scatter-lines', 'Shows the relationship with points connected in order.');
      add('line', 'Shows the values in order.');
    }
    return out.slice(0, 6);
  }

  function recommendedDialog(app) {
    const h = OX.h, sh = app.sheet;
    const rect = OX.dataRect(app);
    if (rect.r1 === rect.r2 && rect.c1 === rect.c2 && sh.getValue(rect.r1, rect.c1) === null) { app.alert('Select the data you want to chart first.'); return; }
    const recs = recommend(sh, rect);
    const all = recs.concat(VARIANTS.filter(function (v) { return !recs.some(function (r) { return r.id === v[0]; }); }).map(function (v) { return { id: v[0], why: '', other: true }; }));
    let chosen = 0;
    const range = OX.rangeAddr(rect.r1, rect.c1, rect.r2, rect.c2);
    const specFor = function (id) { const c = Object.assign({ range: range, title: '', legend: true }, clone(VAR[id].spec)); const rows = rect.r2 - rect.r1 + 1, cols = rect.c2 - rect.c1 + 1; c.seriesInRows = cols > rows && rows <= 4 && ['scatter', 'bubble', 'histogram'].indexOf(c.type) < 0; return c; };
    // thumbnails are drawn at a larger logical size and scaled down so labels keep their proportions
    const paint = function (cv, id, W, H, scale) {
      const dpr = window.devicePixelRatio || 1, k = scale || 1;
      cv.width = W * dpr; cv.height = H * dpr; cv.style.width = W + 'px'; cv.style.height = H + 'px';
      const ctx = cv.getContext('2d'); ctx.setTransform(dpr * k, 0, 0, dpr * k, 0, 0);
      const c = specFor(id);
      OX.drawChart(ctx, c, chartData(sh, c, app.wb), W / k, H / k);
    };
    const list = h('div.chart-rec-list', { role: 'listbox', 'aria-label': 'Recommended charts' });
    const big = h('canvas.chart-rec-big');
    const name = h('div.chart-rec-name'), why = h('div.chart-rec-why');
    const show = function () {
      Array.from(list.querySelectorAll('.chart-rec-item')).forEach(function (el, i) { el.classList.toggle('sel', i === chosen); el.setAttribute('aria-selected', i === chosen ? 'true' : 'false'); el.tabIndex = i === chosen ? 0 : -1; });
      name.textContent = VAR[all[chosen].id].label;
      why.textContent = all[chosen].why || '';
      paint(big, all[chosen].id, 440, 280);
    };
    all.forEach(function (r, i) {
      if (r.other && (i === 0 || !all[i - 1].other)) list.appendChild(h('div.chart-rec-sep', 'All Charts'));
      const cv = h('canvas');
      const it = h('div.chart-rec-item', { role: 'option', tabindex: '-1', 'aria-label': VAR[r.id].label, 'data-id': r.id }, cv, h('span', VAR[r.id].label));
      it.addEventListener('click', function () { chosen = i; show(); });
      it.addEventListener('dblclick', function () { chosen = i; dlg.box.querySelector('.btn.primary').click(); });
      it.addEventListener('keydown', function (e) {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault(); chosen = Math.max(0, Math.min(all.length - 1, chosen + (e.key === 'ArrowDown' ? 1 : -1))); show();
          list.querySelectorAll('.chart-rec-item')[chosen].focus();
        }
      });
      list.appendChild(it);
      setTimeout(function () { paint(cv, r.id, 150, 92, 0.5); }, 0);
    });
    const dlg = OX.Dialogs.dialog({ title: 'Insert Chart', width: 760, body: [h('div.chart-rec', list, h('div.chart-rec-detail', name, big, why))],
      buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () { const id = all[chosen].id; setTimeout(function () { app.charts.insert(id, { rect: rect }); }, 0); } }] });
    show();
    setTimeout(function () { const el = list.querySelector('.chart-rec-item'); if (el) el.focus(); }, 30);
    return dlg;
  }

  function quickChart(app) {
    const rect = OX.dataRect(app), sh = app.sheet;
    if (rect.r1 === rect.r2 && rect.c1 === rect.c2 && sh.getValue(rect.r1, rect.c1) === null) { app.alert('Select the data you want to chart first.'); return; }
    const recs = recommend(sh, rect);
    app.charts.insert(recs.length ? recs[0].id : 'column', { rect: rect });
  }

  // ---------- Format Chart pane ----------
  function openFormatPanel(app) {
    if (OX.Panels.isOpen('chartFormat')) { OX.Panels.refresh(); return; }
    OX.Panels.open('chartFormat', { title: 'Format Chart', width: 300, render: function (body) { body.classList.add('cf-panel'); renderFormat(body, app); }, refresh: function (body) { renderFormat(body, app); } });
  }
  function renderFormat(body, app) {
    const h = OX.h, charts = app.charts;
    const ch = charts.selectedChart();
    const ae = document.activeElement;
    const focusKey = ae && body.contains(ae) ? ae.getAttribute('data-k') : null;
    const scroll = body.scrollTop;
    body.innerHTML = '';
    if (!ch) { body.appendChild(h('p.pv-empty', 'Select a chart to format it.')); return; }
    const upd = function (patch, label) { charts.update(ch.id, patch, label || 'Format chart'); };
    const sec = function (title, kids) { return h('details.cf-sec', { open: true }, h('summary', title), h('div.cf-body', kids)); };
    const row = function (label, input) { return h('label.cf-row', h('span', label), input); };
    const sel = function (k, opts, val, onChange) { const s = h('select', { 'data-k': k, 'aria-label': k }); opts.forEach(function (o) { s.appendChild(h('option', { value: o[0] }, o[1])); }); s.value = val; s.addEventListener('change', function () { onChange(s.value); }); return s; };
    const txt = function (k, val, onChange, ph) { const i = h('input', { type: 'text', value: val || '', placeholder: ph || '', 'data-k': k, 'aria-label': k }); i.addEventListener('change', function () { onChange(i.value); }); i.addEventListener('keydown', function (e) { if (e.key === 'Enter') i.blur(); }); return i; };
    const num = function (k, val, onChange) { const i = h('input', { type: 'number', value: isNum(val) ? val : '', placeholder: 'Auto', 'data-k': k, 'aria-label': k, step: 'any' }); i.addEventListener('change', function () { onChange(i.value === '' ? undefined : Number(i.value)); }); return i; };
    const chk = function (k, label, val, onChange) { const c = h('input', { type: 'checkbox', checked: !!val, 'data-k': k }); c.addEventListener('change', function () { onChange(c.checked); }); return h('label.check', c, ' ' + label); };
    const pie = ch.type === 'pie' || ch.type === 'doughnut';
    const data = chartData(app.sheet, ch, app.wb);
    // Chart
    body.appendChild(sec('Chart', [
      row('Type', sel('type', VARIANTS.map(function (v) { return [v[0], v[1]]; }), variantOf(ch), function (v) { charts.setVariant(ch.id, v); })),
      row('Style', sel('style', Object.keys(STYLES).map(function (k) { return [k, STYLES[k].label]; }), ch.style || 'style1', function (v) { upd({ style: v }, 'Chart style'); })),
      row('Colors', sel('palette', Object.keys(PALETTES).map(function (k) { return [k, PALETTES[k].label]; }), ch.palette || 'office', function (v) { upd({ palette: v, colors: undefined }, 'Chart colors'); })),
      ch.pivotId ? h('div.cf-note', 'PivotChart: data comes from the PivotTable and updates when it is refreshed.') : row('Data range', txt('range', ch.range, function (v) {
        const r = OX.parseRange(v.replace(/\$/g, '').replace(/^.*!/, ''));
        if (!r) { app.alert('Reference isn\'t valid.'); renderFormat(body, app); return; }
        upd({ range: OX.rangeAddr(r.r1, r.c1, r.r2, r.c2) }, 'Chart data');
      })),
      ch.pivotId ? null : chk('rows', 'Series in rows', ch.seriesInRows, function (v) { upd({ seriesInRows: v }, 'Switch Row/Column'); })
    ]));
    // Title & legend
    body.appendChild(sec('Title and Legend', [
      chk('showTitle', 'Chart title', ch.showTitle !== false, function (v) { upd({ showTitle: v ? undefined : false }, 'Chart title'); }),
      row('Title text', txt('title', ch.title, function (v) { upd({ title: v }, 'Chart title'); }, 'Automatic')),
      row('Legend', sel('legend', [['none', 'None'], ['top', 'Top'], ['bottom', 'Bottom'], ['left', 'Left'], ['right', 'Right']], legendPos(ch), function (v) { upd({ legend: v }, 'Legend'); }))
    ]));
    // Data labels
    const dl = ch.dataLabels || {};
    const dlOn = ch.dataLabels ? dl.show !== false : (pie ? true : !!(STYLES[ch.style] || {}).labels);
    body.appendChild(sec('Data Labels', [
      chk('labels', 'Show data labels', dlOn, function (v) { upd({ dataLabels: Object.assign({}, dl, { show: v }) }, 'Data labels'); }),
      pie ? row('Show', sel('labelContent', [['percent', 'Percentage'], ['value', 'Value'], ['category', 'Category name']], dl.content || 'percent', function (v) { upd({ dataLabels: Object.assign({}, dl, { content: v, show: true }) }, 'Data labels'); })) : null,
      row('Number format', txt('labelNf', dl.nf, function (v) { upd({ dataLabels: Object.assign({}, dl, { nf: v || undefined }) }, 'Data labels'); }, 'Linked to source'))
    ]));
    if (!pie) {
      const ax = ch.axis || {}, at = ch.axisTitles || {};
      const S = STYLES[ch.style] || STYLES.style1;
      body.appendChild(sec('Axes and Gridlines', [
        row(ch.type === 'bar' ? 'Horizontal (value) title' : 'Vertical (value) title', txt('ytitle', ch.type === 'bar' ? at.x : at.y, function (v) { const n = Object.assign({}, at); n[ch.type === 'bar' ? 'x' : 'y'] = v; upd({ axisTitles: n }, 'Axis title'); })),
        row(ch.type === 'bar' ? 'Vertical (category) title' : 'Horizontal (category) title', txt('xtitle', ch.type === 'bar' ? at.y : at.x, function (v) { const n = Object.assign({}, at); n[ch.type === 'bar' ? 'y' : 'x'] = v; upd({ axisTitles: n }, 'Axis title'); })),
        h('div.cf-grid3', row('Minimum', num('min', ax.min, function (v) { upd({ axis: Object.assign({}, ax, { min: v }) }, 'Axis bounds'); })),
          row('Maximum', num('max', ax.max, function (v) { upd({ axis: Object.assign({}, ax, { max: v }) }, 'Axis bounds'); })),
          row('Major unit', num('major', ax.major, function (v) { upd({ axis: Object.assign({}, ax, { major: v && v > 0 ? v : undefined }) }, 'Axis units'); }))),
        row('Axis number format', txt('axisNf', ax.nf, function (v) { upd({ axis: Object.assign({}, ax, { nf: v || undefined }) }, 'Axis format'); }, 'Linked to source, e.g. #,##0')),
        chk('gridMajor', 'Major gridlines', ch.gridMajor !== undefined ? ch.gridMajor : !!S.grid, function (v) { upd({ gridMajor: v }, 'Gridlines'); }),
        chk('gridMinor', 'Minor gridlines', ch.gridMinor, function (v) { upd({ gridMinor: v }, 'Gridlines'); })
      ]));
    }
    if (ch.type === 'histogram') {
      const b = ch.bins || {};
      body.appendChild(sec('Bins', [row('Bin width', num('binWidth', b.width, function (v) { upd({ bins: v > 0 ? { width: v } : undefined }, 'Bins'); })),
        row('Number of bins', num('binCount', b.count, function (v) { upd({ bins: v > 0 ? { count: Math.round(v) } : undefined }, 'Bins'); }))]));
    }
    // Series
    const items = pie ? data.cats.map(function (c, i) { return { name: String(c), i: i }; }) : data.series.map(function (s, i) { return { name: s.name, i: i }; });
    const seriesRows = items.slice(0, 24).map(function (it) {
      const color = seriesColor(ch, it.i);
      const inp = h('input', { type: 'color', value: color, 'aria-label': 'Color for ' + it.name, 'data-k': 'color' + it.i });
      inp.addEventListener('change', function () { const cols = (ch.colors || []).slice(); cols[it.i] = inp.value; upd({ colors: cols }, 'Series color'); });
      const kids = [inp, h('span.cf-sname', it.name)];
      if (ch.type === 'combo') {
        const isLine = isLineSeries(ch, it.i, data.series.length);
        kids.push(sel('stype' + it.i, [['column', 'Column'], ['line', 'Line']], isLine ? 'line' : 'column', function (v) {
          const lines = data.series.map(function (_, j) { return j; }).filter(function (j) { return j === it.i ? v === 'line' : isLineSeries(ch, j, data.series.length); });
          upd({ combo: Object.assign({}, ch.combo, { line: lines }) }, 'Series chart type');
        }));
      }
      return h('div.cf-series', kids);
    });
    const seriesKids = seriesRows.concat([h('button.btn.small', { type: 'button', onclick: function () { upd({ colors: undefined }, 'Reset colors'); } }, 'Reset colors')]);
    if (ch.type === 'line' || ch.type === 'scatter' || ch.type === 'combo') {
      seriesKids.push(row('Line width', sel('lineWidth', [['1', '1 pt'], ['1.5', '1.5 pt'], ['2.25', '2.25 pt'], ['3', '3 pt'], ['4.5', '4.5 pt']], String(ch.lineWidth || 2.25), function (v) { upd({ lineWidth: Number(v) }, 'Line width'); })));
      seriesKids.push(row('Markers', sel('marker', [['none', 'None'], ['circle', 'Circle'], ['square', 'Square'], ['diamond', 'Diamond'], ['triangle', 'Triangle']], ch.type === 'line' && !ch.markers ? 'none' : (ch.marker || 'circle'), function (v) {
        upd(v === 'none' ? { markers: false, marker: ch.type === 'scatter' ? 'none' : ch.marker } : { markers: true, marker: v }, 'Markers');
      })));
    }
    if (ch.type === 'combo') seriesKids.push(chk('secondary', 'Plot line series on secondary axis', !ch.combo || ch.combo.secondary !== false, function (v) { upd({ combo: Object.assign({}, ch.combo, { secondary: v }) }, 'Secondary axis'); }));
    body.appendChild(sec(pie ? 'Slices' : 'Series', seriesKids));
    body.appendChild(h('div.cf-actions', h('button.btn.small', { type: 'button', onclick: function () { charts.selected = ch.id; charts.deleteSelected(); } }, 'Delete Chart')));
    body.scrollTop = scroll;
    if (focusKey) { const el = body.querySelector('[data-k="' + focusKey + '"]'); if (el) el.focus(); }
  }

  // ---------- commands & ribbon ----------
  function chartIcon(kind) {
    const S = function (d) { return '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">' + d + '</svg>'; };
    switch (kind) {
      case 'recommend': return S('<rect x="2" y="9" width="3" height="5" fill="#4E79A7"/><rect x="6.5" y="6" width="3" height="8" fill="#F28E2B"/><rect x="11" y="8" width="3" height="6" fill="#59A14F"/><path d="M11.5 1 L12.3 2.8 L14.2 3 L12.8 4.3 L13.2 6.2 L11.5 5.2 L9.8 6.2 L10.2 4.3 L8.8 3 L10.7 2.8 Z" fill="#F2B01E"/>');
      case 'combo': return S('<rect x="2" y="8" width="3" height="6" fill="#4E79A7"/><rect x="6.5" y="6" width="3" height="8" fill="#4E79A7"/><rect x="11" y="9" width="3" height="5" fill="#4E79A7"/><path d="M2 6 L8 3 L14 5" fill="none" stroke="#F28E2B" stroke-width="1.8"/>');
      case 'histogram': return S('<rect x="1.5" y="10" width="3" height="4" fill="#4E79A7"/><rect x="4.5" y="5" width="3" height="9" fill="#4E79A7"/><rect x="7.5" y="3" width="3" height="11" fill="#4E79A7"/><rect x="10.5" y="8" width="3" height="6" fill="#4E79A7"/><path d="M1.5 14 H14.5" stroke="currentColor"/>');
      case 'bubble': return S('<circle cx="5" cy="10" r="3" fill="#4E79A7" opacity=".8"/><circle cx="10.5" cy="6" r="4" fill="#F28E2B" opacity=".8"/><circle cx="12.5" cy="12.5" r="1.8" fill="#59A14F"/>');
      case 'element': return S('<rect x="2" y="2" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.1"/><rect x="4" y="8" width="2" height="4" fill="#4E79A7"/><rect x="7" y="6" width="2" height="6" fill="#4E79A7"/><path d="M11 3.5 V8.5 M8.5 6 H13.5" stroke="#2E8B57" stroke-width="1.6"/>');
      case 'colors': return S('<rect x="2" y="2" width="5" height="5" fill="#4472C4"/><rect x="9" y="2" width="5" height="5" fill="#ED7D31"/><rect x="2" y="9" width="5" height="5" fill="#A5A5A5"/><rect x="9" y="9" width="5" height="5" fill="#FFC000"/>');
      case 'switch': return S('<path d="M3 5 H12 M9.5 2.5 L12 5 L9.5 7.5 M13 11 H4 M6.5 8.5 L4 11 L6.5 13.5" fill="none" stroke="currentColor" stroke-width="1.3"/>');
      case 'data': return S('<rect x="2" y="2" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.1"/><path d="M2 6 H14 M2 10 H14 M6 2 V14" stroke="currentColor" stroke-width="1"/><rect x="6" y="6" width="8" height="8" fill="#4472C4" opacity=".35"/>');
      case 'type': return S('<rect x="2" y="7" width="3" height="7" fill="#4E79A7"/><rect x="6.5" y="4" width="3" height="10" fill="#4E79A7"/><path d="M10.5 12 L12.5 8 L14.5 10" fill="none" stroke="#F28E2B" stroke-width="1.5"/>');
      case 'format': return S('<rect x="2" y="2" width="12" height="12" rx="1" fill="none" stroke="currentColor" stroke-width="1.1"/><path d="M5 11 L9.5 6.5 L11 8 L6.5 12.5 L4.5 12.5 Z" fill="currentColor"/>');
      case 'styles': return S('<rect x="1.5" y="2" width="6" height="5" fill="none" stroke="currentColor"/><rect x="8.5" y="2" width="6" height="5" fill="#262626"/><rect x="1.5" y="9" width="6" height="5" fill="#F4F6F9" stroke="currentColor"/><rect x="8.5" y="9" width="6" height="5" fill="none" stroke="currentColor"/>');
    }
    return '';
  }

  function elementMenu(app) {
    const charts = app.charts, ch = charts.selectedChart();
    if (!ch) return [{ label: 'Select a chart first', disabled: true }];
    const up = function (p, l) { return function () { charts.update(ch.id, p, l); }; };
    const at = ch.axisTitles || {}, dl = ch.dataLabels || {};
    const pie = ch.type === 'pie' || ch.type === 'doughnut';
    const S = STYLES[ch.style] || STYLES.style1;
    const lp = legendPos(ch);
    return [
      { label: 'Axis Titles', disabled: pie, submenu: [
        { label: 'Primary Horizontal', checked: !!at.x, action: up({ axisTitles: Object.assign({}, at, { x: at.x ? '' : 'Axis Title' }) }, 'Axis title') },
        { label: 'Primary Vertical', checked: !!at.y, action: up({ axisTitles: Object.assign({}, at, { y: at.y ? '' : 'Axis Title' }) }, 'Axis title') }] },
      { label: 'Chart Title', submenu: [
        { label: 'None', checked: ch.showTitle === false, action: up({ showTitle: false }, 'Chart title') },
        { label: 'Above Chart', checked: ch.showTitle !== false, action: up({ showTitle: undefined, title: ch.title || 'Chart Title' }, 'Chart title') }] },
      { label: 'Data Labels', submenu: [
        { label: 'None', checked: !(ch.dataLabels ? dl.show !== false : pie || S.labels), action: up({ dataLabels: Object.assign({}, dl, { show: false }) }, 'Data labels') },
        { label: 'Show', checked: !!(ch.dataLabels ? dl.show !== false : pie || S.labels), action: up({ dataLabels: Object.assign({}, dl, { show: true }) }, 'Data labels') }] },
      { label: 'Gridlines', disabled: pie, submenu: [
        { label: 'Primary Major', checked: ch.gridMajor !== undefined ? ch.gridMajor : !!S.grid, action: up({ gridMajor: !(ch.gridMajor !== undefined ? ch.gridMajor : !!S.grid) }, 'Gridlines') },
        { label: 'Primary Minor', checked: !!ch.gridMinor, action: up({ gridMinor: !ch.gridMinor }, 'Gridlines') }] },
      { label: 'Legend', submenu: [['none', 'None'], ['right', 'Right'], ['top', 'Top'], ['left', 'Left'], ['bottom', 'Bottom']].map(function (x) { return { label: x[1], checked: lp === x[0], action: up({ legend: x[0] }, 'Legend') }; }) },
      { sep: true }, { label: 'More Options…', action: function () { charts.openFormat(); } }
    ];
  }

  OX.events.on('init', function (app) {
    const chartSel = function (a) { return !!(a.charts && a.charts.selectedChart()); };
    const withChart = function (fn) { return function (a, arg) { const ch = a.charts.selectedChart(); if (!ch) { a.alert('Select a chart first.'); return; } return fn(a, ch, arg); }; };
    ['recommend', 'combo', 'histogram', 'bubble', 'element', 'colors', 'switch', 'data', 'type', 'format', 'styles'].forEach(function (k) { OX.ICONS['ch_' + k] = chartIcon(k); });
    const R = OX.CommandRegistry;
    R.register({ id: 'chart', run: function (a, type) { a.charts.insert(type || 'column'); } });
    VARIANTS.forEach(function (v) {
      R.register({ id: 'chart.' + v[0], label: 'Insert ' + v[1] + ' Chart', category: 'Insert', keywords: 'chart graph plot visualize ' + v[0].replace('-', ' ') + ' ' + v[1].toLowerCase(), run: function (a) { a.charts.insert(v[0]); } });
    });
    R.register({ id: 'chart.recommended', label: 'Recommended Charts…', category: 'Insert', keywords: 'chart graph suggest insert chart all charts', run: function (a) { recommendedDialog(a); } });
    R.register({ id: 'chart.quick', label: 'Quick Chart (Recommended)', category: 'Insert', keywords: 'chart graph insert default alt f1', shortcut: { mac: 'Alt+F1', win: 'Alt+F1' }, run: function (a) { quickChart(a); } });
    R.register({ id: 'chart.selectNext', label: 'Select Next Chart', category: 'Chart', keywords: 'chart object select focus keyboard', run: function (a) { a.charts.selectNext(false); } });
    R.register({ id: 'chart.format', label: 'Format Chart…', category: 'Chart', keywords: 'chart format pane options colors axis title', enabled: chartSel, run: withChart(function (a) { a.charts.openFormat(); }) });
    R.register({ id: 'chart.changeType', label: 'Change Chart Type…', category: 'Chart', keywords: 'chart type switch', enabled: chartSel, run: withChart(function (a, ch) {
      const r = document.querySelector('.rpanel.active') ? document.querySelector('.rpanel.active').getBoundingClientRect() : { left: 200, bottom: 160 };
      OX.Menu.open(VARIANTS.map(function (v) { return { label: v[1], checked: variantOf(ch) === v[0], action: function () { a.charts.setVariant(ch.id, v[0]); } }; }), r.left + 200, r.bottom);
    }) });
    R.register({ id: 'chart.switchRowCol', label: 'Switch Row/Column', category: 'Chart', keywords: 'chart series rows columns swap', enabled: chartSel, run: withChart(function (a, ch) { if (!ch.pivotId) a.charts.update(ch.id, { seriesInRows: !ch.seriesInRows }, 'Switch Row/Column'); }) });
    R.register({ id: 'chart.selectData', label: 'Select Chart Data…', category: 'Chart', keywords: 'chart data range source', enabled: chartSel, run: withChart(function (a, ch) { if (!ch.pivotId) a.charts.selectData(ch); }) });
    R.register({ id: 'chart.delete', label: 'Delete Chart', category: 'Chart', keywords: 'chart remove', enabled: chartSel, run: function (a) { a.charts.deleteSelected(); } });
    R.register({ id: 'chart.dataLabels', label: 'Toggle Chart Data Labels', category: 'Chart', keywords: 'chart data labels values show hide', enabled: chartSel, run: withChart(function (a, ch) {
      const dl = ch.dataLabels || {}; const pie = ch.type === 'pie' || ch.type === 'doughnut';
      const on = ch.dataLabels ? dl.show !== false : (pie || !!(STYLES[ch.style] || {}).labels);
      a.charts.update(ch.id, { dataLabels: Object.assign({}, dl, { show: !on }) }, 'Data labels');
    }) });
    R.register({ id: 'chart.legend', label: 'Toggle Chart Legend', category: 'Chart', keywords: 'chart legend show hide', enabled: chartSel, run: withChart(function (a, ch) { a.charts.update(ch.id, { legend: legendPos(ch) === 'none' ? 'bottom' : 'none' }, 'Legend'); }) });
    R.register({ id: 'chart.gridlines', label: 'Toggle Chart Gridlines', category: 'Chart', keywords: 'chart gridlines major', enabled: chartSel, run: withChart(function (a, ch) { const S = STYLES[ch.style] || STYLES.style1; a.charts.update(ch.id, { gridMajor: !(ch.gridMajor !== undefined ? ch.gridMajor : !!S.grid) }, 'Gridlines'); }) });
    Object.keys(STYLES).forEach(function (k) { R.register({ id: 'chart.style.' + k, label: 'Chart ' + STYLES[k].label, category: 'Chart', keywords: 'chart style preset look', enabled: chartSel, run: withChart(function (a, ch) { a.charts.update(ch.id, { style: k }, 'Chart style'); }) }); });
    Object.keys(PALETTES).forEach(function (k) { R.register({ id: 'chart.colors.' + k, label: 'Chart Colors: ' + PALETTES[k].label, category: 'Chart', keywords: 'chart colors palette theme', enabled: chartSel, run: withChart(function (a, ch) { a.charts.update(ch.id, { palette: k, colors: undefined }, 'Chart colors'); }) }); });
    const c = function (id) { return function () { app.cmd(id); }; };
    const sc = function () { return app.charts.selectedChart() || {}; };
    OX.Ribbon.registerTab({ id: 'chartDesign', label: 'Chart Design', color: '#3A78C9', contextual: chartSel, groups: [
      { label: 'Chart Layouts', items: [{ big: true, icon: 'ch_element', label: 'Add Chart Element', menu: function () { return elementMenu(app); } }] },
      { label: 'Chart Styles', items: [
        { big: true, icon: 'ch_colors', label: 'Change Colors', menu: function () { return Object.keys(PALETTES).map(function (k) { return { label: PALETTES[k].label, color: PALETTES[k].colors[0], checked: (sc().palette || 'office') === k, action: c('chart.colors.' + k) }; }); } },
        { big: true, icon: 'ch_styles', label: 'Styles', menu: function () { return Object.keys(STYLES).map(function (k) { return { label: STYLES[k].label, checked: (sc().style || 'style1') === k, action: c('chart.style.' + k) }; }); } }] },
      { label: 'Data', items: [{ big: true, icon: 'ch_switch', label: 'Switch Row/Column', cmd: 'chart.switchRowCol' }, { big: true, icon: 'ch_data', label: 'Select Data', cmd: 'chart.selectData' }] },
      { label: 'Type', items: [{ big: true, icon: 'ch_type', label: 'Change Chart Type', menu: function () { const ch = sc(); return VARIANTS.map(function (v) { return { label: v[1], checked: variantOf(ch) === v[0], action: function () { app.charts.setVariant(ch.id, v[0]); } }; }); } }] }
    ] }, { after: 'view' });
    OX.Ribbon.registerTab({ id: 'chartFormat', label: 'Format', color: '#3A78C9', contextual: chartSel, autoActivate: false, groups: [
      { label: 'Current Selection', items: [{ big: true, icon: 'ch_format', label: 'Format Pane', cmd: 'chart.format' }] },
      { label: 'Elements', items: [{ stack: [{ label: 'Data Labels', cmd: 'chart.dataLabels' }, { label: 'Legend', cmd: 'chart.legend' }, { label: 'Gridlines', cmd: 'chart.gridlines' }] }] },
      { label: 'Arrange', items: [{ big: true, icon: 'clear', label: 'Delete', cmd: 'chart.delete' }] }
    ] }, { after: 'chartDesign' });
  });

  OX.Charts = Charts;
  OX.CHART_PALETTE = PALETTE;
  OX.ChartKit = { VARIANTS: VARIANTS, STYLES: STYLES, PALETTES: PALETTES, variantOf: variantOf, recommend: recommend, recommendedDialog: recommendedDialog, quickChart: quickChart, chartData: chartData, histogram: histogram, openFormatPanel: openFormatPanel, legendPos: legendPos };
})(globalThis.OX = globalThis.OX || {});
