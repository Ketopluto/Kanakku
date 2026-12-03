/* Charts: floating chart objects over the grid, drawn with canvas.
 * sheet.charts: [{id, type, range: 'A1:C10' (on this sheet), title, x, y, w, h (sheet px at 100%), seriesInRows, legend}] */
(function (OX) {
  'use strict';
  const PALETTE = ['#4472C4', '#ED7D31', '#A5A5A5', '#FFC000', '#5B9BD5', '#70AD47', '#264478', '#9E480E', '#636363', '#997300'];

  class Charts {
    constructor(app) {
      this.app = app;
      this.nodes = new Map();
      this.selected = null;
    }
    get layer() { return this.app.grid.overlay; }

    insert(type) {
      const app = this.app, sh = app.sheet;
      let rect = OX.dataRect(app);
      if (rect.r1 === rect.r2 && rect.c1 === rect.c2 && sh.getValue(rect.r1, rect.c1) === null) { app.alert('Select the data you want to chart first.'); return; }
      const g = app.grid;
      const x = g.colX(rect.c2 + 2) / (sh.zoom || 1), y = g.rowY(rect.r1) / (sh.zoom || 1);
      const chart = { id: 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), type: type, range: OX.rangeAddr(rect.r1, rect.c1, rect.r2, rect.c2), title: '', x: x, y: y, w: 480, h: 290, legend: true, seriesInRows: false };
      // series orientation: more rows than columns -> series in columns
      const rows = rect.r2 - rect.r1 + 1, cols = rect.c2 - rect.c1 + 1;
      chart.seriesInRows = cols > rows && rows <= 4 && type !== 'scatter';
      app.run(function () { app.wb.tx('Insert chart', function () { app.wb.setProp(sh, 'charts', sh.charts.concat([chart])); }); });
      this.select(chart.id);
    }

    /** Extract categories + series from the chart's range. */
    data(chart) {
      const sh = this.app.sheet;
      const r = OX.parseRange(chart.range);
      if (!r) return { cats: [], series: [] };
      let m = [];
      for (let i = r.r1; i <= r.r2; i++) { const row = []; for (let j = r.c1; j <= r.c2; j++) row.push(sh.getValue(i, j)); m.push(row); }
      if (chart.seriesInRows) m = m[0].map(function (_, j) { return m.map(function (row) { return row[j]; }); });
      // header row: first row contains text (other than first cell)
      const R = m.length, C = m[0] ? m[0].length : 0;
      const firstRowText = m[0] && m[0].slice(1).some(function (v) { return typeof v === 'string'; }) || (C === 1 && typeof m[0][0] === 'string');
      const firstColText = m.slice(firstRowText ? 1 : 0).some(function (row) { return typeof row[0] === 'string'; }) || (chart.type === 'scatter' && C > 1);
      const fmt = function (v) { return v === null ? '' : OX.NumFmt.format(v, null).text; };
      const startR = firstRowText ? 1 : 0, startC = firstColText && C > 1 ? 1 : 0;
      const cats = [];
      for (let i = startR; i < R; i++) cats.push(startC ? (chart.type === 'scatter' ? m[i][0] : fmt(m[i][0])) : String(i - startR + 1));
      const series = [];
      for (let j = startC; j < C; j++) {
        const vals = [];
        for (let i = startR; i < R; i++) vals.push(typeof m[i][j] === 'number' ? m[i][j] : null);
        series.push({ name: firstRowText ? fmt(m[0][j]) : 'Series' + (j - startC + 1), values: vals, color: PALETTE[(j - startC) % PALETTE.length] });
      }
      return { cats: cats, series: series };
    }

    render() {
      const self = this, sh = this.app.sheet;
      const ids = new Set(sh.charts.map(function (c) { return c.id; }));
      this.nodes.forEach(function (n, id) { if (!ids.has(id) || n.sheet !== sh) { n.el.remove(); self.nodes.delete(id); } });
      sh.charts.forEach(function (ch) {
        let n = self.nodes.get(ch.id);
        if (!n) { n = self.create(ch); self.nodes.set(ch.id, n); }
        n.chart = ch;
        self.draw(n);
      });
      this.position();
    }

    create(ch) {
      const self = this, app = this.app;
      const el = document.createElement('div');
      el.className = 'chart-box';
      const cv = document.createElement('canvas');
      el.appendChild(cv);
      const handle = document.createElement('div');
      handle.className = 'chart-resize';
      el.appendChild(handle);
      this.layer.appendChild(el);
      const n = { el: el, cv: cv, chart: ch, sheet: app.sheet };
      el.addEventListener('mousedown', function (e) {
        if (e.button !== 0) return;
        e.preventDefault(); e.stopPropagation();
        if (app.editor.active && !app.editor.commit()) return;
        self.select(n.chart.id);
        const resizing = e.target === handle;
        const z = app.sheet.zoom || 1;
        const sx = e.clientX, sy = e.clientY;
        const o = { x: n.chart.x, y: n.chart.y, w: n.chart.w, h: n.chart.h };
        let moved = false;
        const mv = function (ev) {
          const dx = (ev.clientX - sx) / z, dy = (ev.clientY - sy) / z;
          if (Math.abs(dx) + Math.abs(dy) > 2) moved = true;
          if (resizing) { n.chart.w = Math.max(160, o.w + dx); n.chart.h = Math.max(110, o.h + dy); self.draw(n); }
          else { n.chart.x = Math.max(0, o.x + dx); n.chart.y = Math.max(0, o.y + dy); }
          self.position();
        };
        const up = function () {
          window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up);
          if (moved) {
            const nv = { x: n.chart.x, y: n.chart.y, w: n.chart.w, h: n.chart.h };
            Object.assign(n.chart, o);
            const sh = app.sheet;
            app.wb.tx(resizing ? 'Resize chart' : 'Move chart', function () {
              app.wb.setProp(sh, 'charts', sh.charts.map(function (c) { return c.id === n.chart.id ? Object.assign({}, c, nv) : c; }));
            });
          }
          app.focusGrid();
        };
        window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
      });
      el.addEventListener('dblclick', function (e) { e.stopPropagation(); self.edit(n.chart); });
      el.addEventListener('contextmenu', function (e) {
        e.preventDefault(); e.stopPropagation();
        self.select(n.chart.id);
        OX.Menu.open([
          { label: 'Edit Chart…', action: function () { self.edit(n.chart); } },
          { label: 'Change Chart Type', submenu: ['column', 'bar', 'line', 'area', 'pie', 'doughnut', 'scatter'].map(function (t) { return { label: t[0].toUpperCase() + t.slice(1), checked: n.chart.type === t, action: function () { self.update(n.chart.id, { type: t }); } }; }) },
          { label: 'Switch Row/Column', action: function () { self.update(n.chart.id, { seriesInRows: !n.chart.seriesInRows }); } },
          { label: 'Save as Image (PNG)', action: function () { cv.toBlob(function (b) { app.download(b, (n.chart.title || 'chart') + '.png'); }); } },
          { sep: true },
          { label: 'Delete Chart', action: function () { self.selected = n.chart.id; self.deleteSelected(); } }
        ], e.clientX, e.clientY);
      });
      return n;
    }

    update(id, patch) {
      const app = this.app, sh = app.sheet;
      app.run(function () { app.wb.tx('Edit chart', function () { app.wb.setProp(sh, 'charts', sh.charts.map(function (c) { return c.id === id ? Object.assign({}, c, patch) : c; })); }); });
    }

    edit(ch) {
      const h = OX.h, self = this;
      const type = document.createElement('select');
      ['column', 'bar', 'line', 'area', 'pie', 'doughnut', 'scatter'].forEach(function (t) { const o = document.createElement('option'); o.value = t; o.textContent = t[0].toUpperCase() + t.slice(1); type.appendChild(o); });
      type.value = ch.type;
      const title = h('input', { type: 'text', value: ch.title || '' });
      const range = h('input', { type: 'text', value: ch.range });
      const rows = h('input', { type: 'checkbox', checked: !!ch.seriesInRows });
      const legend = h('input', { type: 'checkbox', checked: ch.legend !== false });
      const f = function (l, i) { return h('label.field', h('span.field-label', l), i); };
      OX.Dialogs.dialog({ title: 'Edit Chart', width: 400, body: [f('Chart type', type), f('Title', title), f('Data range', range), h('label.check', rows, ' Series in rows'), h('label.check', legend, ' Show legend')],
        buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
          const r = OX.parseRange(range.value.replace(/\$/g, '').replace(/^.*!/, ''));
          if (!r) { OX.Dialogs.alert('Reference isn\'t valid.'); return false; }
          self.update(ch.id, { type: type.value, title: title.value, range: OX.rangeAddr(r.r1, r.c1, r.r2, r.c2), seriesInRows: rows.checked, legend: legend.checked });
        } }] });
    }

    select(id) {
      this.selected = id;
      this.nodes.forEach(function (n, k) { n.el.classList.toggle('selected', k === id); });
    }
    deselect() { if (this.selected) this.select(null); }
    deleteSelected() {
      const id = this.selected, app = this.app, sh = app.sheet;
      if (!id) return;
      this.selected = null;
      app.wb.tx('Delete chart', function () { app.wb.setProp(sh, 'charts', sh.charts.filter(function (c) { return c.id !== id; })); });
    }

    position() {
      const g = this.app.grid, sh = this.app.sheet;
      if (!g.rowAxis) return;
      const z = sh.zoom || 1;
      const baseX = g.rowHeaderW + g.frozenW - g.colX(sh.freezeCols) - g.scroller.scrollLeft;
      const baseY = g.headerH + g.frozenH - g.rowY(sh.freezeRows) - g.scroller.scrollTop;
      this.nodes.forEach(function (n) {
        const c = n.chart;
        n.el.style.left = (baseX + c.x * z) + 'px';
        n.el.style.top = (baseY + c.y * z) + 'px';
        n.el.style.width = c.w * z + 'px';
        n.el.style.height = c.h * z + 'px';
        n.el.style.clipPath = 'inset(' + Math.max(0, g.headerH + g.frozenH - (baseY + c.y * z)) + 'px 0 0 ' + Math.max(0, g.rowHeaderW + g.frozenW - (baseX + c.x * z)) + 'px)';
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
      OX.drawChart(ctx, ch, this.data(ch), ch.w, ch.h);
    }
  }

  function niceScale(min, max, ticks) {
    if (min === max) { if (min === 0) { max = 1; } else { min = Math.min(0, min); max = Math.max(0, max) || 1; } }
    const range = max - min;
    const rough = range / (ticks || 5);
    const mag = Math.pow(10, Math.floor(Math.log10(rough)));
    const norm = rough / mag;
    const step = (norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10) * mag;
    return { min: Math.floor(min / step) * step, max: Math.ceil(max / step) * step, step: step };
  }
  function fmtNum(v) {
    const a = Math.abs(v);
    if (a >= 1e9) return OX.round15(v / 1e9) + 'B';
    if (a >= 1e6) return OX.round15(v / 1e6) + 'M';
    if (a >= 1e4) return OX.round15(v / 1e3) + 'K';
    return String(OX.round15(v));
  }

  /** Draw a chart into a 2D context of logical size W x H. */
  OX.drawChart = function (ctx, ch, data, W, H) {
    const font = '-apple-system, "Segoe UI", system-ui, Helvetica, Arial, sans-serif';
    ctx.fillStyle = '#FFFFFF'; ctx.fillRect(0, 0, W, H);
    ctx.textBaseline = 'middle';
    let top = 10;
    const title = ch.title || (data.series.length === 1 ? data.series[0].name : '');
    if (title) { ctx.fillStyle = '#404040'; ctx.font = '600 15px ' + font; ctx.textAlign = 'center'; ctx.fillText(title, W / 2, 20); top = 38; }
    const series = data.series.filter(function (s) { return s.values.some(function (v) { return v !== null; }); });
    if (!series.length) { ctx.fillStyle = '#888'; ctx.font = '13px ' + font; ctx.textAlign = 'center'; ctx.fillText('No numeric data in ' + ch.range, W / 2, H / 2); return; }
    const pie = ch.type === 'pie' || ch.type === 'doughnut';
    // legend
    let bottom = H - 10;
    if (ch.legend !== false) {
      const items = pie ? data.cats.map(function (c, i) { return { name: c, color: PALETTE[i % PALETTE.length] }; }) : series;
      ctx.font = '12px ' + font;
      let totalW = 0;
      const widths = items.map(function (it) { const w = ctx.measureText(it.name).width + 26; totalW += w; return w; });
      const rows = Math.max(1, Math.ceil(totalW / (W - 20)));
      bottom = H - 8 - rows * 18;
      let x = Math.max(10, (W - Math.min(totalW, W - 20)) / 2), y = bottom + 14;
      items.forEach(function (it, i) {
        if (x + widths[i] > W - 10) { x = 10; y += 18; }
        ctx.fillStyle = it.color; ctx.fillRect(x, y - 5, 10, 10);
        ctx.fillStyle = '#595959'; ctx.textAlign = 'left'; ctx.fillText(it.name, x + 14, y);
        x += widths[i];
      });
    }
    if (pie) {
      const vals = series[0].values.map(function (v) { return v && v > 0 ? v : 0; });
      const total = vals.reduce(function (a, b) { return a + b; }, 0) || 1;
      const cx = W / 2, cy = (top + bottom) / 2, rad = Math.max(10, Math.min(W - 40, bottom - top - 10) / 2);
      let a = -Math.PI / 2;
      vals.forEach(function (v, i) {
        const ang = v / total * Math.PI * 2;
        ctx.beginPath(); ctx.moveTo(cx, cy); ctx.arc(cx, cy, rad, a, a + ang); ctx.closePath();
        ctx.fillStyle = PALETTE[i % PALETTE.length]; ctx.fill();
        ctx.strokeStyle = '#FFF'; ctx.lineWidth = 1.5; ctx.stroke();
        if (v / total > 0.04) {
          const mid = a + ang / 2, lr = ch.type === 'doughnut' ? rad * 0.78 : rad * 0.65;
          ctx.fillStyle = '#FFF'; ctx.font = '600 11px ' + font; ctx.textAlign = 'center';
          ctx.fillText(Math.round(v / total * 100) + '%', cx + Math.cos(mid) * lr, cy + Math.sin(mid) * lr);
        }
        a += ang;
      });
      if (ch.type === 'doughnut') { ctx.beginPath(); ctx.arc(cx, cy, rad * 0.55, 0, Math.PI * 2); ctx.fillStyle = '#FFF'; ctx.fill(); }
      return;
    }
    const horiz = ch.type === 'bar';
    const scatter = ch.type === 'scatter';
    let vmin = Infinity, vmax = -Infinity;
    series.forEach(function (s) { s.values.forEach(function (v) { if (v !== null) { vmin = Math.min(vmin, v); vmax = Math.max(vmax, v); } }); });
    if (ch.type !== 'line' && !scatter) { vmin = Math.min(0, vmin); vmax = Math.max(0, vmax); }
    const sc = niceScale(vmin, vmax, 5);
    ctx.font = '11px ' + font;
    let labW = 0;
    for (let t = sc.min; t <= sc.max + sc.step / 2; t += sc.step) labW = Math.max(labW, ctx.measureText(fmtNum(t)).width);
    const catLabW = horiz ? Math.min(W * 0.3, Math.max.apply(null, data.cats.map(function (c) { return ctx.measureText(String(c)).width; }).concat([20]))) : 0;
    const L = 12 + (horiz ? catLabW : labW) + 6, R = W - 14, T = top + 4, B = bottom - (horiz ? 18 : 22);
    const pw = R - L, ph = B - T;
    if (pw < 20 || ph < 20) return;
    // x values for scatter
    let xmin = 0, xmax = 1, xs = null;
    if (scatter) {
      xs = data.cats.map(function (c, i) { return typeof c === 'number' ? c : i + 1; });
      xmin = Math.min.apply(null, xs); xmax = Math.max.apply(null, xs);
      const xsS = niceScale(xmin, xmax, 5); xmin = xsS.min; xmax = xsS.max;
    }
    const vy = function (v) { return B - (v - sc.min) / (sc.max - sc.min) * ph; };
    const vx = function (v) { return L + (v - sc.min) / (sc.max - sc.min) * pw; };
    // gridlines + value axis labels
    ctx.strokeStyle = '#E6E6E6'; ctx.lineWidth = 1; ctx.fillStyle = '#595959';
    for (let t = sc.min; t <= sc.max + sc.step / 2; t += sc.step) {
      ctx.beginPath();
      if (horiz) { const x = Math.round(vx(t)) + 0.5; ctx.moveTo(x, T); ctx.lineTo(x, B); ctx.stroke(); ctx.textAlign = 'center'; ctx.fillText(fmtNum(t), x, B + 10); }
      else { const y = Math.round(vy(t)) + 0.5; ctx.moveTo(L, y); ctx.lineTo(R, y); ctx.stroke(); ctx.textAlign = 'right'; ctx.fillText(fmtNum(t), L - 6, y); }
    }
    const n = data.cats.length;
    const band = (horiz ? ph : pw) / Math.max(1, n);
    // category labels
    ctx.fillStyle = '#595959';
    const every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor((horiz ? ph : pw) / (horiz ? 14 : 50)))));
    if (scatter) {
      const xsS = niceScale(xmin, xmax, 5);
      for (let t = xsS.min; t <= xsS.max + xsS.step / 2; t += xsS.step) { const x = L + (t - xmin) / (xmax - xmin || 1) * pw; ctx.textAlign = 'center'; ctx.fillText(fmtNum(t), x, B + 10); }
    } else {
      data.cats.forEach(function (c, i) {
        if (i % every) return;
        let s = String(c);
        if (horiz) { ctx.textAlign = 'right'; ctx.fillText(s, L - 6, T + band * (i + 0.5)); }
        else {
          const maxw = band * every - 4;
          while (s.length > 1 && ctx.measureText(s).width > maxw) s = s.slice(0, -2) + '…';
          ctx.textAlign = 'center'; ctx.fillText(s, L + band * (i + 0.5), B + 11);
        }
      });
    }
    // axis line
    ctx.strokeStyle = '#BFBFBF';
    ctx.beginPath();
    if (horiz) { const x = Math.round(vx(Math.max(sc.min, Math.min(0, sc.max)))) + 0.5; ctx.moveTo(x, T); ctx.lineTo(x, B); }
    else { const y = Math.round(vy(Math.max(sc.min, Math.min(0, sc.max)))) + 0.5; ctx.moveTo(L, y); ctx.lineTo(R, y); }
    ctx.stroke();
    // series
    const ns = series.length;
    if (ch.type === 'column' || horiz) {
      const gap = band * 0.25, bw = (band - gap) / ns;
      series.forEach(function (s, si) {
        ctx.fillStyle = s.color;
        s.values.forEach(function (v, i) {
          if (v === null) return;
          if (horiz) { const y = T + band * i + gap / 2 + bw * si; const x0 = vx(Math.max(sc.min, 0)), x1 = vx(v); ctx.fillRect(Math.min(x0, x1), y, Math.abs(x1 - x0), bw - 1); }
          else { const x = L + band * i + gap / 2 + bw * si; const y0 = vy(Math.max(sc.min, Math.min(0, sc.max))), y1 = vy(v); ctx.fillRect(x, Math.min(y0, y1), bw - 1, Math.abs(y1 - y0)); }
        });
      });
    } else if (ch.type === 'line' || ch.type === 'area') {
      series.forEach(function (s) {
        ctx.strokeStyle = s.color; ctx.lineWidth = 2.25; ctx.lineJoin = 'round';
        ctx.beginPath();
        let started = false, firstX = 0, lastX = 0;
        s.values.forEach(function (v, i) {
          if (v === null) { if (ch.type === 'line') started = false; return; }
          const x = L + band * (i + 0.5), y = vy(v);
          if (!started) { ctx.moveTo(x, y); started = true; firstX = x; } else ctx.lineTo(x, y);
          lastX = x;
        });
        if (ch.type === 'area') {
          const y0 = vy(Math.max(sc.min, 0));
          ctx.lineTo(lastX, y0); ctx.lineTo(firstX, y0); ctx.closePath();
          ctx.globalAlpha = 0.55; ctx.fillStyle = s.color; ctx.fill(); ctx.globalAlpha = 1;
        } else ctx.stroke();
      });
    } else if (scatter) {
      series.forEach(function (s) {
        ctx.fillStyle = s.color;
        s.values.forEach(function (v, i) {
          if (v === null) return;
          const x = L + (xs[i] - xmin) / (xmax - xmin || 1) * pw, y = vy(v);
          ctx.beginPath(); ctx.arc(x, y, 3.5, 0, Math.PI * 2); ctx.fill();
        });
      });
    }
  };

  OX.Charts = Charts;
  OX.CHART_PALETTE = PALETTE;
})(globalThis.OX = globalThis.OX || {});
