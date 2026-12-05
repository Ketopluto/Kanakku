/* Printing / PDF: renders exact pages (paper size, margins, scaling, manual breaks, print titles, headers and
 * footers — see OX.PageSetup.paginate in pagelayout.js), shows them in a Print Preview with page navigation, and
 * prints through the browser dialog (which offers "Save as PDF" on macOS and Windows).
 *  OX.Print.preview(app)            Print Preview / print settings dialog (Ctrl/Cmd+P)
 *  OX.Print.buildJob(app, scope)    -> [{sheet, pg, page}]  scope: 'sheet' | 'workbook' | 'selection'
 *  OX.Print.renderPage(app, item, total) -> HTML of one page (CSS px, 96/in)
 *  OX.Print.tableHTML / toHTMLDocument  kept for HTML export */
(function (OX) {
  'use strict';
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function borderCss(b) {
    if (!b) return '';
    const w = b.s === 'medium' ? 2 : b.s === 'thick' ? 3 : 1;
    const st = b.s === 'dashed' ? 'dashed' : b.s === 'dotted' || b.s === 'hair' ? 'dotted' : b.s === 'double' ? 'double' : 'solid';
    return (b.s === 'double' ? 3 : w) + 'px ' + st + ' ' + (b.c || '#000');
  }
  function cellCss(sheet, r, c, v, cf) {
    let st = sheet.displayStyle(r, c) || {};
    const rule = cf ? cf(r, c) : null;
    if (rule && rule.style) st = Object.assign({}, st, rule.style);
    const f = OX.NumFmt.format(v, st.nf);
    let css = '';
    if (st.b) css += 'font-weight:bold;';
    if (st.i) css += 'font-style:italic;';
    if (st.u || st.st) css += 'text-decoration:' + (st.u ? 'underline ' : '') + (st.st ? 'line-through' : '') + ';';
    if (st.sz) css += 'font-size:' + st.sz + 'pt;';
    if (st.font) css += 'font-family:"' + esc(st.font) + '",' + OX.DEFAULT_FONT_STACK + ';';
    const color = f.color || st.color;
    if (color) css += 'color:' + color + ';';
    const fill = (rule && rule.scale) || st.fill;
    if (fill) css += 'background:' + fill + ';';
    let ha = st.ha;
    if (!ha || ha === 'general') ha = typeof v === 'number' ? 'right' : (typeof v === 'boolean' || v instanceof OX.FormulaError) ? 'center' : 'left';
    css += 'text-align:' + (ha === 'centerContinuous' ? 'center' : ha) + ';';
    css += 'vertical-align:' + (st.va === 'middle' || st.va === 'center' ? 'middle' : st.va === 'top' ? 'top' : 'bottom') + ';';
    css += st.wrap ? 'white-space:pre-wrap;' : 'white-space:pre;';
    if (st.ind) css += 'padding-left:' + (3 + st.ind * 9) + 'px;';
    if (st.bt) css += 'border-top:' + borderCss(st.bt) + ';';
    if (st.bb) css += 'border-bottom:' + borderCss(st.bb) + ';';
    if (st.bl) css += 'border-left:' + borderCss(st.bl) + ';';
    if (st.br) css += 'border-right:' + borderCss(st.br) + ';';
    return { css: css, text: f.text, ha: ha, wrap: !!st.wrap };
  }

  /** HTML table for a rect of a sheet (HTML export / legacy callers). */
  function tableHTML(app, sheet, rect, gridlines) {
    const rows = [], cols = [];
    for (let r = rect.r1; r <= rect.r2; r++) if (!sheet.isRowHidden(r)) rows.push(r);
    for (let c = rect.c1; c <= rect.c2; c++) if (!sheet.hiddenCols.has(c)) cols.push(c);
    return gridTable(app, sheet, rows, cols, { gridlines: gridlines });
  }

  /** Table over explicit (possibly non-contiguous) row and column lists. Merges are clipped to the lists. */
  function gridTable(app, sheet, rows, cols, opts) {
    opts = opts || {};
    const cf = OX.Ops.condFormatEvaluator(app.wb, sheet);
    const rowPos = new Map(), colPos = new Map();
    rows.forEach(function (r, i) { rowPos.set(r, i); });
    cols.forEach(function (c, i) { colPos.set(c, i); });
    // merges that touch the page: anchor at the first listed cell they cover
    const spans = new Map(), covered = new Set();
    (sheet.merges || []).forEach(function (m) {
      const rs = rows.filter(function (r) { return r >= m.r1 && r <= m.r2; }), cs = cols.filter(function (c) { return c >= m.c1 && c <= m.c2; });
      if (!rs.length || !cs.length) return;
      // split runs that are not contiguous in the lists (title rows + body rows)
      const runs = function (list, pos) { const out = []; let cur = null; list.forEach(function (x) { if (cur && pos.get(x) === pos.get(cur[cur.length - 1]) + 1) cur.push(x); else out.push(cur = [x]); }); return out; };
      runs(rs, rowPos).forEach(function (rr) {
        runs(cs, colPos).forEach(function (cc) {
          const k = rr[0] * 16384 + cc[0];
          spans.set(k, { rs: rr.length, cs: cc.length, real: rr[0] === m.r1 && cc[0] === m.c1, m: m });
          rr.forEach(function (r) { cc.forEach(function (c) { if (r !== rr[0] || c !== cc[0]) covered.add(r * 16384 + c); }); });
        });
      });
    });
    let width = 0;
    cols.forEach(function (c) { width += sheet.colWidth(c); });
    const headW = opts.headings ? opts.headings.w : 0;
    let html = '<table class="print-table' + (opts.gridlines ? ' gridlines' : '') + '" style="width:' + (width + headW) + 'px"><colgroup>';
    if (headW) html += '<col style="width:' + headW + 'px">';
    cols.forEach(function (c) { html += '<col style="width:' + sheet.colWidth(c) + 'px">'; });
    html += '</colgroup>';
    if (opts.headings) {
      html += '<tr class="ph" style="height:' + opts.headings.h + 'px"><td class="ph"></td>';
      cols.forEach(function (c) { html += '<td class="ph">' + OX.colToName(c) + '</td>'; });
      html += '</tr>';
    }
    rows.forEach(function (r, ri) {
      html += '<tr style="height:' + sheet.rowHeight(r) + 'px">';
      if (headW) html += '<td class="ph">' + (r + 1) + '</td>';
      cols.forEach(function (c, ci) {
        const k = r * 16384 + c;
        if (covered.has(k)) return;
        const sp = spans.get(k);
        const v = sp && !sp.real ? null : sheet.getValue(sp ? sp.m.r1 : r, sp ? sp.m.c1 : c);
        const cc = cellCss(sheet, sp ? sp.m.r1 : r, sp ? sp.m.c1 : c, v, cf);
        let css = cc.css;
        // unwrapped left-aligned text may run into empty neighbours, like on screen
        if (!sp && !cc.wrap && cc.text && cc.ha === 'left' && ci + 1 < cols.length && sheet.getValue(r, cols[ci + 1]) === null) css += 'overflow:visible;';
        const attrs = sp ? ' rowspan="' + sp.rs + '" colspan="' + sp.cs + '"' : '';
        html += '<td' + attrs + ' style="' + css + '">' + (v === null ? '' : esc(cc.text)) + '</td>';
        void ri;
      });
      html += '</tr>';
    });
    return html + '</table>';
  }

  function printRect(app) {
    const sh = app.sheet, r = app.range;
    if (!(r.r1 === r.r2 && r.c1 === r.c2) && !OX.Ops.isFullCols(r) && !OX.Ops.isFullRows(r) && app._printSelection) return r;
    const e = OX.PageSetup.printExtent(sh);
    return e || { r1: 0, c1: 0, r2: 0, c2: 0 };
  }

  // ---------- pages ----------
  function listRange(a, b, hidden) { const out = []; for (let i = a; i <= b; i++) if (!hidden(i)) out.push(i); return out; }
  function buildJob(app, scope) {
    // data tables (100M-row mode) are not paginated: printing them is not meaningful; export as CSV instead
    const sheets = scope === 'workbook' ? app.wb.sheets.filter(function (s) { return !s.hidden && !(OX.BigUI && OX.BigUI.isBig(s)); }) : [app.sheet];
    const job = [];
    sheets.forEach(function (sh) {
      let opts = null;
      if (scope === 'selection') opts = { areas: app.sel.ranges.map(function (r) { return OX.Ops.isFullCols(r) || OX.Ops.isFullRows(r) ? OX.Ops.clipToUsed(sh, r) : r; }) };
      const pg = OX.PageSetup.paginate(sh, null, opts);
      pg.pages.forEach(function (p) { job.push({ sheet: sh, pg: pg, page: p }); });
    });
    return job;
  }
  function renderPage(app, item, now) {
    const sh = item.sheet, pg = item.pg, p = item.page, ps = pg.setup;
    const hiddenR = function (r) { return sh.isRowHidden(r); }, hiddenC = function (c) { return sh.hiddenCols.has(c); };
    const rows = (p.titleRows ? listRange(p.titleRows.r1, p.titleRows.r2, hiddenR) : []).concat(listRange(p.r1, p.r2, hiddenR));
    const cols = (p.titleCols ? listRange(p.titleCols.c1, p.titleCols.c2, hiddenC) : []).concat(listRange(p.c1, p.c2, hiddenC));
    const s = pg.scale, b = pg.body, m = ps.margins, dpi = OX.PageSetup.DPI;
    let cw = pg.headings ? pg.headings.w : 0, ch = pg.headings ? pg.headings.h : 0;
    cols.forEach(function (c) { cw += sh.colWidth(c); });
    rows.forEach(function (r) { ch += sh.rowHeight(r); });
    const ox = ps.centerH ? Math.max(0, (b.w - cw * s) / 2) : 0, oy = ps.centerV ? Math.max(0, (b.h - ch * s) / 2) : 0;
    const ctx = { page: p.n, pages: (pg.setup.firstPageNumber > 0 ? pg.setup.firstPageNumber - 1 : 0) + pg.pages.length, sheet: sh.name, file: app.fileName, now: now };
    const hf = function (o, cls, pos) {
      if (!o.left && !o.center && !o.right) return '';
      return '<div class="ox-hf ' + cls + '" style="' + pos + ';left:' + (m.left * dpi) + 'px;right:' + (m.right * dpi) + 'px">' +
        ['left', 'center', 'right'].map(function (k) { return '<span class="hf-' + k + '">' + esc(OX.PageSetup.renderHeaderText(o[k], ctx)) + '</span>'; }).join('') + '</div>';
    };
    return '<div class="ox-page" data-page="' + p.n + '" style="width:' + pg.paper.w + 'px;height:' + pg.paper.h + 'px">' +
      hf(ps.header, 'ox-header', 'top:' + (m.header * dpi) + 'px') +
      '<div class="ox-body" style="left:' + b.x + 'px;top:' + b.y + 'px;width:' + b.w + 'px;height:' + b.h + 'px">' +
      '<div class="ox-scale" style="left:' + ox + 'px;top:' + oy + 'px;transform:scale(' + s + ')">' +
      gridTable(app, sh, rows, cols, { gridlines: ps.gridlines, headings: pg.headings }) + '</div></div>' +
      hf(ps.footer, 'ox-footer', 'bottom:' + (m.footer * dpi) + 'px') + '</div>';
  }

  function printJob(app, job) {
    if (!job.length) { app.alert('There is nothing to print. Add some data, or check the print area.', 'Print'); return; }
    const host = document.getElementById('print-root');
    const now = new Date();
    const sizes = [];
    let css = '';
    const pagesHtml = job.map(function (it) {
      const key = it.pg.paper.w + 'x' + it.pg.paper.h;
      let i = sizes.indexOf(key);
      if (i < 0) { i = sizes.length; sizes.push(key); css += '@page ps' + i + ' { size: ' + (it.pg.paper.w / 96) + 'in ' + (it.pg.paper.h / 96) + 'in; margin: 0; } #print-root .ox-page.ps' + i + ' { page: ps' + i + '; }'; }
      return renderPage(app, it, now).replace('class="ox-page"', 'class="ox-page ps' + i + '"');
    }).join('');
    const first = job[0].pg.paper;
    host.innerHTML = '<style>@page { size: ' + (first.w / 96) + 'in ' + (first.h / 96) + 'in; margin: 0; }' + css + '</style>' + pagesHtml;
    setTimeout(function () { window.print(); }, 50);
  }

  // ---------- Print Preview ----------
  function preview(app) {
    const h = OX.h, PS = OX.PageSetup;
    let scope = 'sheet', job = [], idx = 0;
    const sheet = function () { return app.sheet; };
    const opt = function (pairs, value, label) { const s = h('select', { 'aria-label': label }); pairs.forEach(function (o) { s.appendChild(h('option', { value: o[0] }, o[1])); }); s.value = value; return s; };
    const ps = function () { return PS.get(sheet()); };
    const scopeSel = opt([['sheet', 'Print Active Sheet'], ['workbook', 'Print Entire Workbook'], ['selection', 'Print Selection']], 'sheet', 'What to print');
    const orient = opt([['portrait', 'Portrait Orientation'], ['landscape', 'Landscape Orientation']], ps().orientation, 'Orientation');
    const paper = opt(Object.keys(PS.PAPER).map(function (k) { return [k, PS.PAPER[k].label + ' — ' + PS.PAPER[k].dim]; }), ps().paper, 'Paper size');
    const margins = opt([['normal', 'Normal Margins'], ['wide', 'Wide Margins'], ['narrow', 'Narrow Margins'], ['custom', 'Custom Margins…']], 'normal', 'Margins');
    const scaling = opt([['none', 'No Scaling'], ['sheet', 'Fit Sheet on One Page'], ['cols', 'Fit All Columns on One Page'], ['rows', 'Fit All Rows on One Page'], ['custom', 'Custom Scaling…']], 'none', 'Scaling');
    const grid = h('input', { type: 'checkbox' }), heads = h('input', { type: 'checkbox' });
    const stage = h('div.pp-stage', { tabindex: '0', autofocus: true, 'aria-label': 'Page preview. Use Page Up and Page Down to change pages.' });
    const pageNo = h('input.pp-num', { type: 'text', 'aria-label': 'Current page' });
    const pageCount = h('span.pp-count');
    const prev = h('button.btn.small', { type: 'button', 'aria-label': 'Previous page', title: 'Previous page' }, '‹');
    const next = h('button.btn.small', { type: 'button', 'aria-label': 'Next page', title: 'Next page' }, '›');
    const info = h('div.pp-info', { role: 'status', 'aria-live': 'polite' });
    const syncControls = function () {
      const p = ps();
      orient.value = p.orientation; paper.value = p.paper;
      const mk = Object.keys(PS.MARGINS).find(function (k) { const a = PS.MARGINS[k].m; return ['top', 'bottom', 'left', 'right', 'header', 'footer'].every(function (x) { return Math.abs(a[x] - p.margins[x]) < 0.005; }); });
      margins.value = mk || 'custom';
      scaling.value = !p.fitToPage ? (p.scale === 100 ? 'none' : 'custom') : p.fitWidth === 1 && p.fitHeight === 1 ? 'sheet' : p.fitWidth === 1 && !p.fitHeight ? 'cols' : !p.fitWidth && p.fitHeight === 1 ? 'rows' : 'custom';
      grid.checked = p.gridlines; heads.checked = p.headings;
    };
    const draw = function () {
      job = buildJob(app, scope);
      idx = Math.max(0, Math.min(idx, job.length - 1));
      stage.innerHTML = '';
      pageCount.textContent = 'of ' + Math.max(1, job.length);
      pageNo.value = job.length ? String(idx + 1) : '0';
      prev.disabled = idx <= 0; next.disabled = idx >= job.length - 1;
      if (!job.length) { stage.appendChild(h('div.pp-empty', 'Nothing to print on this sheet. Add some data, or set a print area.')); info.textContent = '0 pages'; return; }
      const it = job[idx];
      const wrap = h('div.pp-paper');
      wrap.innerHTML = renderPage(app, it, new Date());
      stage.appendChild(wrap);
      const fitPage = function () {
        const pw = it.pg.paper.w, ph = it.pg.paper.h;
        const sw = stage.clientWidth - 32, sh = stage.clientHeight - 32;
        const z = Math.min(1.2, Math.max(0.1, Math.min(sw / pw, sh / ph)));
        wrap.style.width = pw * z + 'px'; wrap.style.height = ph * z + 'px';
        wrap.firstChild.style.transform = 'scale(' + z + ')';
      };
      fitPage();
      requestAnimationFrame(fitPage);
      info.textContent = 'Page ' + (idx + 1) + ' of ' + job.length + ' · ' + it.sheet.name + ' · ' + PS.PAPER[it.pg.setup.paper].label + ', ' + it.pg.setup.orientation + ' · ' + Math.round(it.pg.scale * 100) + '%';
    };
    const go = function (i) { idx = Math.max(0, Math.min(job.length - 1, i)); draw(); };
    const change = function (patch, label) { PS.update(app, sheet(), patch, label); syncControls(); draw(); };
    scopeSel.addEventListener('change', function () { scope = scopeSel.value; idx = 0; draw(); });
    orient.addEventListener('change', function () { change({ orientation: orient.value }, 'Orientation'); });
    paper.addEventListener('change', function () { change({ paper: paper.value }, 'Paper Size'); });
    margins.addEventListener('change', function () {
      if (margins.value === 'custom') { OX.PageLayout.pageSetupDialog(app, 'margins'); syncControls(); return; }
      change({ margins: Object.assign({}, PS.MARGINS[margins.value].m) }, 'Margins');
    });
    scaling.addEventListener('change', function () {
      const v = scaling.value;
      if (v === 'custom') { OX.PageLayout.pageSetupDialog(app, 'page'); syncControls(); return; }
      change(v === 'none' ? { fitToPage: false, scale: 100 } : { fitToPage: true, fitWidth: v === 'rows' ? 0 : 1, fitHeight: v === 'cols' ? 0 : 1 }, 'Scaling');
    });
    grid.addEventListener('change', function () { change({ gridlines: grid.checked }, 'Print Gridlines'); });
    heads.addEventListener('change', function () { change({ headings: heads.checked }, 'Print Headings'); });
    prev.addEventListener('click', function () { go(idx - 1); });
    next.addEventListener('click', function () { go(idx + 1); });
    pageNo.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); go((parseInt(pageNo.value, 10) || 1) - 1); } });
    const keys = function (e) {
      if (e.target === pageNo || e.target.tagName === 'SELECT') return;
      if (e.key === 'PageDown' || (e.key === 'ArrowRight' && e.target === stage)) { e.preventDefault(); go(idx + 1); }
      else if (e.key === 'PageUp' || (e.key === 'ArrowLeft' && e.target === stage)) { e.preventDefault(); go(idx - 1); }
      else if (e.key === 'Home' && e.target === stage) { e.preventDefault(); go(0); }
      else if (e.key === 'End' && e.target === stage) { e.preventDefault(); go(job.length - 1); }
    };
    const setupLink = h('button.btn.link', { type: 'button', onclick: function () { const d = OX.PageLayout.pageSetupDialog(app, 'page'); void d; } }, 'Page Setup…');
    const unsub = OX.events.on('change', function () { if (document.body.contains(stage)) { syncControls(); draw(); } });
    const side = h('div.pp-side',
      h('div.pp-field', scopeSel), h('div.pp-field', orient), h('div.pp-field', paper), h('div.pp-field', margins), h('div.pp-field', scaling),
      h('label.check', grid, ' Print gridlines'), h('label.check', heads, ' Print row and column headings'), setupLink,
      h('p.hint', 'To create a PDF, choose “Save as PDF” as the destination in the print dialog.'));
    const main = h('div.pp-main', stage, h('div.pp-nav', prev, h('span', 'Page'), pageNo, pageCount, next, info));
    const d = OX.Dialogs.dialog({ title: 'Print', width: 980, body: [h('div.pp', side, main)], onClose: function () { unsub(); }, buttons: [
      { label: 'Close' },
      { label: 'Print', primary: true, action: function () { printJob(app, job); } }] });
    d.box.classList.add('print-preview');
    d.box.addEventListener('keydown', keys, true);
    syncControls();
    requestAnimationFrame(draw);
    draw();
    setTimeout(function () { stage.focus(); }, 30);
    OX.Print.current = { dialog: d, go: go, count: function () { return job.length; }, index: function () { return idx; }, setScope: function (s) { scopeSel.value = s; scope = s; idx = 0; draw(); } };
    return d;
  }

  OX.Print = {
    tableHTML: tableHTML,
    gridTable: gridTable,
    buildJob: buildJob,
    renderPage: renderPage,
    printJob: printJob,
    preview: preview,
    print: function (app) { return preview(app); },
    toHTMLDocument: function (app) {
      const sh = app.sheet;
      return '<!doctype html><html><head><meta charset="utf-8"><title>' + esc(sh.name) + '</title><style>table{border-collapse:collapse;table-layout:fixed;font-family:Calibri,Carlito,Arial,sans-serif;font-size:11pt}td{padding:1px 4px;overflow:hidden}table.gridlines td{border:1px solid #d4d4d4}</style></head><body>' + tableHTML(app, sh, printRect(app), true) + '</body></html>';
    }
  };
  if (OX.events) OX.events.on('init', function () {
    OX.CommandRegistry.register({ id: 'print', label: 'Print / Save as PDF…', category: 'File', shortcut: 'Mod+P', keywords: 'pdf printer print preview', run: function (app) { preview(app); } });
    OX.CommandRegistry.register({ id: 'printPreview', label: 'Print Preview', category: 'File', keywords: 'print preview pages pdf layout', run: function (app) { preview(app); } });
  });
  window.addEventListener('afterprint', function () { const r = document.getElementById('print-root'); if (r) r.innerHTML = ''; });
})(globalThis.OX = globalThis.OX || {});
