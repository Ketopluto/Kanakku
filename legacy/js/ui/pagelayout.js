/* Page layout: the sheet.pageSetup model, exact pagination (paper, margins, scaling, manual breaks, print titles),
 * the Page Layout ribbon tab, the Page Setup dialog (Page / Margins / Header & Footer / Sheet), and page-break
 * lines on the grid (View › Page Break Preview).
 *
 *  OX.PageSetup.get(sheet) -> complete setup (defaults filled in; never mutate it)
 *  OX.PageSetup.update(app|wb, sheet, patch, label)  -> replaces sheet.pageSetup inside an undoable transaction
 *  OX.PageSetup.paginate(sheet, setup?, {areas}) -> {pages:[{r1,r2,c1,c2,titleRows,titleCols,area,n}], scale, paper, body, ...}
 *  OX.PageSetup.renderHeaderText(text, ctx) -> header/footer text with &[Page] &[Pages] &[Date] &[Time] &[File] &[Path] &[Tab]
 * Units: inches in the model; pagination works in CSS pixels (96 per inch), matching sheet column widths/row heights.
 * The pure part (everything on OX.PageSetup) has no DOM dependency so it can be unit tested under jsc. */
(function (OX) {
  'use strict';
  const DPI = 96;
  const PAPER = {
    letter: { label: 'Letter', w: 8.5, h: 11, dim: '8.5" × 11"' },
    legal: { label: 'Legal', w: 8.5, h: 14, dim: '8.5" × 14"' },
    tabloid: { label: 'Tabloid', w: 11, h: 17, dim: '11" × 17"' },
    executive: { label: 'Executive', w: 7.25, h: 10.5, dim: '7.25" × 10.5"' },
    a3: { label: 'A3', w: 11.69, h: 16.54, dim: '29.7 cm × 42 cm' },
    a4: { label: 'A4', w: 8.27, h: 11.69, dim: '21 cm × 29.7 cm' },
    a5: { label: 'A5', w: 5.83, h: 8.27, dim: '14.8 cm × 21 cm' },
    b4: { label: 'B4 (JIS)', w: 10.12, h: 14.33, dim: '25.7 cm × 36.4 cm' },
    b5: { label: 'B5 (JIS)', w: 7.17, h: 10.12, dim: '18.2 cm × 25.7 cm' }
  };
  const MARGINS = {
    normal: { label: 'Normal', m: { top: 0.75, bottom: 0.75, left: 0.7, right: 0.7, header: 0.3, footer: 0.3 } },
    wide: { label: 'Wide', m: { top: 1, bottom: 1, left: 1, right: 1, header: 0.5, footer: 0.5 } },
    narrow: { label: 'Narrow', m: { top: 0.75, bottom: 0.75, left: 0.25, right: 0.25, header: 0.3, footer: 0.3 } }
  };
  function defaultPaper() {
    // A4 everywhere except the Americas' Letter regions
    try {
      const lang = (typeof navigator !== 'undefined' && navigator.language) || 'en-US';
      return /^(en-(US|CA|PH)|es-(MX|US|CO|VE|CL)|fr-CA)$/i.test(lang) || lang === 'en' ? 'letter' : 'a4';
    } catch (e) { return 'letter'; }
  }
  function defaults() {
    return {
      orientation: 'portrait', paper: defaultPaper(), margins: Object.assign({}, MARGINS.normal.m), scale: 100,
      fitToPage: false, fitWidth: 1, fitHeight: 1, printArea: null, titleRows: null, titleCols: null,
      rowBreaks: [], colBreaks: [], gridlines: false, headings: false, centerH: false, centerV: false,
      header: { left: '', center: '', right: '' }, footer: { left: '', center: '', right: '' },
      pageOrder: 'downThenOver', firstPageNumber: null
    };
  }
  function get(sheet) {
    const d = defaults();
    const ps = sheet && sheet.pageSetup;
    if (!ps) return d;
    const out = Object.assign(d, ps);
    out.margins = Object.assign({}, MARGINS.normal.m, ps.margins || {});
    out.header = Object.assign({ left: '', center: '', right: '' }, ps.header || {});
    out.footer = Object.assign({ left: '', center: '', right: '' }, ps.footer || {});
    out.rowBreaks = (ps.rowBreaks || []).slice();
    out.colBreaks = (ps.colBreaks || []).slice();
    if (!PAPER[out.paper]) out.paper = 'letter';
    return out;
  }
  /** Replace the sheet's page setup with `patch` applied (undoable). Accepts an app or a workbook. */
  function update(appOrWb, sheet, patch, label) {
    const wb = appOrWb.wb || appOrWb;
    const cur = Object.assign({}, sheet.pageSetup || {});
    const next = Object.assign(cur, typeof patch === 'function' ? patch(get(sheet)) : patch);
    if (!next.paper) next.paper = get(sheet).paper;   // pin the locale default once something is customized
    wb.tx(label || 'Page Setup', function () { wb.setProp(sheet, 'pageSetup', next); });
  }

  // ---------- printable extent ----------
  /** Smallest rect covering content, merges and visibly formatted (fill/border) cells; null if nothing to print. */
  function printExtent(sheet) {
    const ver = sheet.wb ? sheet.wb.version : 0;
    const cache = sheet._printExt;
    if (cache && cache.v === ver && cache.cells === sheet.cells) return cache.ext;
    let r1 = Infinity, c1 = Infinity, r2 = -1, c2 = -1;
    sheet.cells.forEach(function (cell, k) {
      const s = cell.s;
      if (!(OX.cellHasContent(cell) || (s && (s.fill || s.bt || s.bb || s.bl || s.br)))) return;
      const r = Math.floor(k / 16384), c = k - r * 16384;
      if (r < r1) r1 = r; if (r > r2) r2 = r; if (c < c1) c1 = c; if (c > c2) c2 = c;
    });
    if (sheet.spillMap) sheet.spillMap.forEach(function (a, k) { const r = Math.floor(k / 16384), c = k % 16384; if (r < r1) r1 = r; if (r > r2) r2 = r; if (c < c1) c1 = c; if (c > c2) c2 = c; });
    (sheet.merges || []).forEach(function (m) { if (m.r1 < r1) r1 = m.r1; if (m.r2 > r2) r2 = m.r2; if (m.c1 < c1) c1 = m.c1; if (m.c2 > c2) c2 = m.c2; });
    const ext = r2 < 0 ? null : { r1: r1, c1: c1, r2: r2, c2: c2 };
    sheet._printExt = { v: ver, cells: sheet.cells, ext: ext };
    return ext;
  }
  function areasOf(sheet, ps, opts) {
    if (opts && opts.areas) return opts.areas;
    if (ps.printArea && ps.printArea.length) return ps.printArea.map(function (a) { return { r1: a.r1, c1: a.c1, r2: Math.min(a.r2, OX.MAX_ROWS - 1), c2: Math.min(a.c2, OX.MAX_COLS - 1) }; });
    const e = printExtent(sheet);
    return e ? [e] : [];
  }

  // ---------- pagination ----------
  function geometry(ps) {
    const p = PAPER[ps.paper] || PAPER.letter;
    const land = ps.orientation === 'landscape';
    const W = Math.round((land ? p.h : p.w) * DPI), H = Math.round((land ? p.w : p.h) * DPI);
    const m = ps.margins;
    const body = { x: m.left * DPI, y: m.top * DPI, w: W - (m.left + m.right) * DPI, h: H - (m.top + m.bottom) * DPI };
    return { paper: { w: W, h: H }, body: body };
  }
  /** Split [a..b] into bands of at most `avail(start)` pixels (sizes from size(i); 0 = hidden). breaks: Set of indices that start a page. */
  function bands(a, b, size, avail, breaks) {
    const out = [];
    let i = a;
    while (i <= b) {
      const start = i, lim = avail(start);
      let used = 0;
      while (i <= b) {
        const s = size(i);
        if (i > start && breaks && breaks.has(i)) break;
        if (i > start && s > 0 && used + s > lim) break;
        used += s; i++;
      }
      out.push({ a: start, b: i - 1, size: used });
    }
    // hidden-only trailing band (all sizes 0) produces no output
    return out.filter(function (x) { return x.size > 0; });
  }
  function sumRange(a, b, size) { let s = 0; for (let i = a; i <= b; i++) s += size(i); return s; }
  function layout(sheet, ps, areas, scale, useBreaks) {
    const g = geometry(ps);
    const rowH = function (r) { return sheet.rowHeight(r); };
    const colW = function (c) { return sheet.colWidth(c); };
    const tr = ps.titleRows, tc = ps.titleCols;
    const trH = tr ? sumRange(tr.r1, Math.min(tr.r2, OX.MAX_ROWS - 1), rowH) : 0;
    const tcW = tc ? sumRange(tc.c1, Math.min(tc.c2, OX.MAX_COLS - 1), colW) : 0;
    const headW = ps.headings ? headingWidth(areas) : 0, headH = ps.headings ? 20 : 0;
    const availH = g.body.h / scale - headH, availW = g.body.w / scale - headW;
    const rb = useBreaks ? new Set(ps.rowBreaks || []) : null, cb = useBreaks ? new Set(ps.colBreaks || []) : null;
    return areas.map(function (a) {
      return {
        area: a,
        rows: bands(a.r1, a.r2, rowH, function (r) { return availH - (tr && r > tr.r2 ? trH : 0); }, rb),
        cols: bands(a.c1, a.c2, colW, function (c) { return availW - (tc && c > tc.c2 ? tcW : 0); }, cb)
      };
    });
  }
  function headingWidth(areas) {
    let maxR = 1;
    areas.forEach(function (a) { maxR = Math.max(maxR, a.r2 + 1); });
    return String(maxR).length * 7 + 14;
  }
  function paginate(sheet, setup, opts) {
    const ps = setup || get(sheet);
    const areas = areasOf(sheet, ps, opts);
    const g = geometry(ps);
    let scale = Math.max(10, Math.min(400, ps.scale || 100)) / 100;
    let lay;
    if (ps.fitToPage) {
      // largest scale (never above 100%) that keeps every area within fitWidth × fitHeight pages; manual breaks are ignored
      const fw = ps.fitWidth || 0, fh = ps.fitHeight || 0;
      const fits = function (s) {
        const l = layout(sheet, ps, areas, s, false);
        return l.every(function (x) { return (!fw || x.cols.length <= fw) && (!fh || x.rows.length <= fh); });
      };
      let lo = 10, hi = 100;
      if (fits(1)) lo = 100;
      else {
        while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (fits(mid / 100)) lo = mid; else hi = mid - 1; }
      }
      scale = lo / 100;
      lay = layout(sheet, ps, areas, scale, false);
    } else lay = layout(sheet, ps, areas, scale, true);
    const pages = [];
    const first = ps.firstPageNumber > 0 ? ps.firstPageNumber : 1;
    lay.forEach(function (l, ai) {
      const push = function (rb, cb) {
        pages.push({
          area: ai, r1: rb.a, r2: rb.b, c1: cb.a, c2: cb.b,
          titleRows: ps.titleRows && rb.a > ps.titleRows.r2 ? ps.titleRows : null,
          titleCols: ps.titleCols && cb.a > ps.titleCols.c2 ? ps.titleCols : null
        });
      };
      if (ps.pageOrder === 'overThenDown') l.rows.forEach(function (rb) { l.cols.forEach(function (cb) { push(rb, cb); }); });
      else l.cols.forEach(function (cb) { l.rows.forEach(function (rb) { push(rb, cb); }); });
    });
    pages.forEach(function (p, i) { p.index = i; p.n = first + i; });
    return { pages: pages, scale: scale, paper: g.paper, body: g.body, setup: ps, areas: areas, layout: lay, headings: ps.headings ? { w: headingWidth(areas), h: 20 } : null };
  }

  // ---------- header / footer text ----------
  const CODES = [['Page', 'Page number'], ['Pages', 'Number of pages'], ['Date', 'Date'], ['Time', 'Time'], ['File', 'File name'], ['Path', 'File path'], ['Tab', 'Sheet name']];
  function renderHeaderText(text, ctx) {
    if (!text) return '';
    return String(text).replace(/&\[(Page|Pages|Date|Time|File|Path|Tab)\]/g, function (m, k) {
      switch (k) {
        case 'Page': return String(ctx.page);
        case 'Pages': return String(ctx.pages);
        case 'Date': return (ctx.now || new Date()).toLocaleDateString();
        case 'Time': return (ctx.now || new Date()).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        case 'File': return ctx.file || '';
        case 'Path': return ctx.path || ctx.file || '';
        case 'Tab': return ctx.sheet || '';
      }
      return m;
    });
  }
  const HF_PRESETS = [
    ['', '(none)'], ['Page &[Page]', 'Page 1'], ['Page &[Page] of &[Pages]', 'Page 1 of ?'], ['&[Tab]', 'Sheet name'], ['&[File]', 'File name'],
    ['&[Tab]|&[Page]', 'Sheet name, Page 1'], ['&[File]|&[Page]', 'File name, Page 1'], ['&[Date]|&[Page]', 'Date, Page 1']
  ];

  OX.PageSetup = {
    PAPER: PAPER, MARGINS: MARGINS, CODES: CODES, HF_PRESETS: HF_PRESETS, DPI: DPI,
    defaults: defaults, get: get, update: update, paginate: paginate, printExtent: printExtent, renderHeaderText: renderHeaderText
  };
  if (typeof document === 'undefined' || !OX.events) return;   // pure part only (unit tests)

  // =====================================================================================================
  // UI
  // =====================================================================================================
  const h = function () { return OX.h.apply(null, arguments); };
  const PS = OX.PageSetup;

  function rangeText(sheet, r) {
    return OX.quoteSheetName(sheet.name) + '!' + OX.rangeAddr(r.r1, r.c1, Math.min(r.r2, OX.MAX_ROWS - 1), Math.min(r.c2, OX.MAX_COLS - 1)).replace(/([A-Z]+)(\d+)/g, '$$$1$$$2');
  }
  function parseAreas(app, sheet, text) {
    const t = String(text || '').trim().replace(/^=/, '');
    if (!t) return null;
    return t.split(/[,;]/).map(function (part) {
      let s = part.trim();
      const bang = s.lastIndexOf('!');
      if (bang > 0) {
        const name = s.slice(0, bang).replace(/^'|'$/g, '').replace(/''/g, "'");
        if (name.toLowerCase() !== sheet.name.toLowerCase()) throw new Error('The print area must be on this sheet (' + sheet.name + ').');
        s = s.slice(bang + 1);
      }
      const r = OX.parseRange(s.replace(/\$/g, ''));
      if (!r) throw new Error('Reference isn\'t valid: ' + part.trim());
      return { r1: r.r1, c1: r.c1, r2: r.r2, c2: r.c2 };
    });
  }
  function titleRowsText(t) { return t ? '$' + (t.r1 + 1) + ':$' + (t.r2 + 1) : ''; }
  function titleColsText(t) { return t ? '$' + OX.colToName(t.c1) + ':$' + OX.colToName(t.c2) : ''; }
  function parseTitleRows(text) {
    const t = String(text || '').trim().replace(/^=/, '').replace(/^.*!/, '').replace(/\$/g, '');
    if (!t) return null;
    const m = /^(\d+)(?::(\d+))?$/.exec(t);
    if (!m) throw new Error('Rows to repeat must look like $1:$2.');
    const a = +m[1] - 1, b = (m[2] ? +m[2] : +m[1]) - 1;
    if (a < 0 || b < 0) throw new Error('Rows to repeat must look like $1:$2.');
    return { r1: Math.min(a, b), r2: Math.max(a, b) };
  }
  function parseTitleCols(text) {
    const t = String(text || '').trim().replace(/^=/, '').replace(/^.*!/, '').replace(/\$/g, '').toUpperCase();
    if (!t) return null;
    const m = /^([A-Z]{1,3})(?::([A-Z]{1,3}))?$/.exec(t);
    if (!m) throw new Error('Columns to repeat must look like $A:$B.');
    const a = OX.nameToCol(m[1]), b = OX.nameToCol(m[2] || m[1]);
    return { c1: Math.min(a, b), c2: Math.max(a, b) };
  }
  function sameMargins(a, b) { return ['top', 'bottom', 'left', 'right', 'header', 'footer'].every(function (k) { return Math.abs(a[k] - b[k]) < 0.005; }); }
  function marginPreset(ps) { for (const k in MARGINS) if (sameMargins(ps.margins, MARGINS[k].m)) return k; return null; }

  // ---------- Page Setup dialog ----------
  function num(v, min, max, step) { return h('input', { type: 'number', value: v, min: min, max: max, step: step || 1, style: { width: '72px' } }); }
  function field(label, input, extra) { return h('label.field', h('span.field-label', label), input, extra || null); }
  function sel(opts, value, aria) {
    const s = h('select', aria ? { 'aria-label': aria } : null);
    opts.forEach(function (o) { s.appendChild(h('option', { value: o[0] }, o[1])); });
    if (value !== undefined && value !== null) s.value = value;
    return s;
  }

  /** Header/footer section editor (Left / Center / Right) with code-insertion buttons. */
  function hfEditor(app, title, current, onOk) {
    const boxes = {};
    let last = null;
    const make = function (k, label) {
      const ta = h('textarea.hf-text', { rows: 4, 'aria-label': label + ' section', spellcheck: 'false' });
      ta.value = current[k] || '';
      ta.addEventListener('focus', function () { last = ta; });
      boxes[k] = ta;
      return h('label.field.hf-sec', h('span.field-label', label + ' section'), ta);
    };
    const codes = h('div.hf-codes', { role: 'toolbar', 'aria-label': 'Insert field' }, CODES.map(function (c) {
      return h('button.btn.small', { type: 'button', title: 'Insert ' + c[1], onclick: function () {
        const ta = last || boxes.center;
        const s = ta.selectionStart || 0, e = ta.selectionEnd || 0, ins = '&[' + c[0] + ']';
        ta.value = ta.value.slice(0, s) + ins + ta.value.slice(e);
        ta.focus(); ta.selectionStart = ta.selectionEnd = s + ins.length;
      } }, c[1]);
    }));
    OX.Dialogs.dialog({ title: title, width: 640, body: [
      h('p.hint', 'Type text, or insert fields with the buttons. Fields like &[Page] are filled in when printing.'),
      codes, h('div.hf-grid', make('left', 'Left'), make('center', 'Center'), make('right', 'Right'))],
    buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () { onOk({ left: boxes.left.value, center: boxes.center.value, right: boxes.right.value }); } }] });
  }

  function pageSetupDialog(app, startTab) {
    const sheet = app.sheet;
    const ps = PS.get(sheet);
    const tabsEl = h('div.tabs', { role: 'tablist' }), pages = h('div.tab-pages');
    const tabs = {};
    const addTab = function (id, label, content) {
      const b = h('button.tab-btn', { type: 'button', role: 'tab' }, label);
      const p = h('div.tab-page', { role: 'tabpanel' }, content);
      b.addEventListener('click', function () { Object.keys(tabs).forEach(function (k) { tabs[k].b.classList.remove('active'); tabs[k].p.classList.remove('active'); tabs[k].b.setAttribute('aria-selected', 'false'); }); b.classList.add('active'); p.classList.add('active'); b.setAttribute('aria-selected', 'true'); });
      tabs[id] = { b: b, p: p };
      tabsEl.appendChild(b); pages.appendChild(p);
    };
    // --- Page ---
    const portrait = h('input', { type: 'radio', name: 'ps-orient', checked: ps.orientation !== 'landscape' });
    const landscape = h('input', { type: 'radio', name: 'ps-orient', checked: ps.orientation === 'landscape' });
    const adjust = h('input', { type: 'radio', name: 'ps-scale', checked: !ps.fitToPage });
    const fit = h('input', { type: 'radio', name: 'ps-scale', checked: !!ps.fitToPage });
    const scale = num(ps.scale, 10, 400);
    scale.setAttribute('aria-label', 'Adjust to percent of normal size');
    const fw = num(ps.fitWidth || '', 0, 999), fh = num(ps.fitHeight || '', 0, 999);
    fw.setAttribute('aria-label', 'Pages wide'); fh.setAttribute('aria-label', 'Pages tall');
    fw.placeholder = 'auto'; fh.placeholder = 'auto';
    const paper = sel(Object.keys(PAPER).map(function (k) { return [k, PAPER[k].label + '  (' + PAPER[k].dim + ')']; }), ps.paper, 'Paper size');
    const firstNo = h('input', { type: 'text', value: ps.firstPageNumber ? String(ps.firstPageNumber) : 'Auto', style: { width: '72px' }, 'aria-label': 'First page number' });
    addTab('page', 'Page', [
      h('fieldset.ps-set', h('legend', 'Orientation'), h('div.btn-row', h('label.check', portrait, ' Portrait'), h('label.check', landscape, ' Landscape'))),
      h('fieldset.ps-set', h('legend', 'Scaling'),
        h('div.btn-row', h('label.check', adjust, ' Adjust to'), scale, h('span', '% normal size')),
        h('div.btn-row', h('label.check', fit, ' Fit to'), fw, h('span', 'page(s) wide by'), fh, h('span', 'tall')),
        h('p.hint', 'Leave a box empty for “automatic”. Fit to page never enlarges beyond 100% and ignores manual page breaks.')),
      field('Paper size', paper), field('First page number', firstNo)
    ]);
    // --- Margins ---
    const mk = {};
    ['top', 'bottom', 'left', 'right', 'header', 'footer'].forEach(function (k) { mk[k] = num(ps.margins[k], 0, 20, 0.05); mk[k].setAttribute('aria-label', k[0].toUpperCase() + k.slice(1) + ' margin in inches'); });
    const cH = h('input', { type: 'checkbox', checked: ps.centerH }), cV = h('input', { type: 'checkbox', checked: ps.centerV });
    const mPreset = sel([['', 'Custom'], ['normal', 'Normal'], ['wide', 'Wide'], ['narrow', 'Narrow']], marginPreset(ps) || '', 'Margin preset');
    mPreset.addEventListener('change', function () { const p = MARGINS[mPreset.value]; if (p) Object.keys(p.m).forEach(function (k) { mk[k].value = p.m[k]; }); });
    addTab('margins', 'Margins', [
      field('Preset', mPreset),
      h('div.ps-margins', field('Top (in)', mk.top), field('Header (in)', mk.header), field('Left (in)', mk.left), field('Right (in)', mk.right), field('Bottom (in)', mk.bottom), field('Footer (in)', mk.footer)),
      h('fieldset.ps-set', h('legend', 'Center on page'), h('div.btn-row', h('label.check', cH, ' Horizontally'), h('label.check', cV, ' Vertically')))
    ]);
    // --- Header/Footer ---
    let header = Object.assign({}, ps.header), footer = Object.assign({}, ps.footer);
    const presetOf = function (o) { return o.right && !o.left && !o.center ? '' : null; };
    void presetOf;
    const presetVal = function (o) {
      const v = (o.left ? o.left + '|' : '') + (o.center || '') + (o.right ? '|' + o.right : '');
      const p = HF_PRESETS.find(function (x) { return x[0] === (o.left || o.right ? (o.left || '') + '|' + (o.right || o.center || '') : (o.center || '')); });
      void v;
      return p ? p[0] : '__custom';
    };
    const toSections = function (v) { if (v.indexOf('|') >= 0) { const p = v.split('|'); return { left: p[0], center: '', right: p[1] }; } return { left: '', center: v, right: '' }; };
    const hfPreview = function (o) {
      const ctx = { page: 1, pages: '?', file: app.fileName, sheet: sheet.name };
      return h('div.hf-preview', ['left', 'center', 'right'].map(function (k) { return h('span.hf-' + k, PS.renderHeaderText(o[k], ctx)); }));
    };
    const hdrPrev = h('div'), ftrPrev = h('div');
    const presetOpts = HF_PRESETS.map(function (p) { return [p[0], p[1]]; }).concat([['__custom', '(custom)']]);
    const hdrSel = sel(presetOpts, presetVal(header), 'Header'), ftrSel = sel(presetOpts, presetVal(footer), 'Footer');
    const paint = function () { hdrPrev.innerHTML = ''; hdrPrev.appendChild(hfPreview(header)); ftrPrev.innerHTML = ''; ftrPrev.appendChild(hfPreview(footer)); hdrSel.value = presetVal(header); ftrSel.value = presetVal(footer); };
    hdrSel.addEventListener('change', function () { if (hdrSel.value !== '__custom') { header = toSections(hdrSel.value); paint(); } });
    ftrSel.addEventListener('change', function () { if (ftrSel.value !== '__custom') { footer = toSections(ftrSel.value); paint(); } });
    paint();
    addTab('hf', 'Header/Footer', [
      hdrPrev, field('Header', hdrSel), h('div.btn-row', h('button.btn', { type: 'button', onclick: function () { hfEditor(app, 'Header', header, function (o) { header = o; paint(); }); } }, 'Custom Header…'),
        h('button.btn', { type: 'button', onclick: function () { hfEditor(app, 'Footer', footer, function (o) { footer = o; paint(); }); } }, 'Custom Footer…')),
      field('Footer', ftrSel), ftrPrev
    ]);
    // --- Sheet ---
    const area = h('input', { type: 'text', value: (ps.printArea || []).map(function (a) { return rangeText(sheet, a); }).join(','), 'aria-label': 'Print area', placeholder: 'Entire used range', style: { width: '100%' } });
    const tRows = h('input', { type: 'text', value: titleRowsText(ps.titleRows), placeholder: 'e.g. $1:$1', 'aria-label': 'Rows to repeat at top' });
    const tCols = h('input', { type: 'text', value: titleColsText(ps.titleCols), placeholder: 'e.g. $A:$A', 'aria-label': 'Columns to repeat at left' });
    const gl = h('input', { type: 'checkbox', checked: ps.gridlines }), hd = h('input', { type: 'checkbox', checked: ps.headings });
    const down = h('input', { type: 'radio', name: 'ps-order', checked: ps.pageOrder !== 'overThenDown' }), over = h('input', { type: 'radio', name: 'ps-order', checked: ps.pageOrder === 'overThenDown' });
    addTab('sheet', 'Sheet', [
      field('Print area', area),
      h('fieldset.ps-set', h('legend', 'Print titles'), h('div.ps-grid2', field('Rows to repeat at top', tRows), field('Columns to repeat at left', tCols))),
      h('fieldset.ps-set', h('legend', 'Print'), h('div.btn-row', h('label.check', gl, ' Gridlines'), h('label.check', hd, ' Row and column headings'))),
      h('fieldset.ps-set', h('legend', 'Page order'), h('div.btn-row', h('label.check', down, ' Down, then over'), h('label.check', over, ' Over, then down')))
    ]);
    const collect = function () {
      const n = function (el, lo, hi, dflt) { const v = parseFloat(el.value); if (!isFinite(v)) return dflt; return Math.max(lo, Math.min(hi, v)); };
      const margins = {};
      Object.keys(mk).forEach(function (k) { margins[k] = Math.round(n(mk[k], 0, 20, ps.margins[k]) * 100) / 100; });
      const g = PAPER[paper.value];
      if (margins.left + margins.right >= g.w - 0.5 || margins.top + margins.bottom >= g.h - 0.5) throw new Error('Margins don\'t fit the page size.');
      const fp = parseInt(firstNo.value, 10);
      return {
        orientation: landscape.checked ? 'landscape' : 'portrait', paper: paper.value, scale: Math.round(n(scale, 10, 400, 100)),
        fitToPage: fit.checked, fitWidth: fw.value === '' ? 0 : Math.round(n(fw, 0, 999, 1)), fitHeight: fh.value === '' ? 0 : Math.round(n(fh, 0, 999, 1)),
        firstPageNumber: fp > 0 ? fp : null, margins: margins, centerH: cH.checked, centerV: cV.checked, header: header, footer: footer,
        printArea: parseAreas(app, sheet, area.value), titleRows: parseTitleRows(tRows.value), titleCols: parseTitleCols(tCols.value),
        gridlines: gl.checked, headings: hd.checked, pageOrder: over.checked ? 'overThenDown' : 'downThenOver'
      };
    };
    const d = OX.Dialogs.dialog({ title: 'Page Setup', width: 540, body: [tabsEl, pages], buttons: [
      { label: 'Print Preview…', left: true, action: function () { PS.update(app, sheet, collect(), 'Page Setup'); setTimeout(function () { app.cmd('printPreview'); }, 0); } },
      { label: 'Cancel' },
      { label: 'OK', primary: true, action: function () { PS.update(app, sheet, collect(), 'Page Setup'); OX.announce('Page setup updated'); } }] });
    (tabs[startTab] || tabs.page).b.click();
    d.box.classList.add('page-setup-dialog');
    return d;
  }

  // ---------- commands ----------
  function selArea(app) {
    return app.sel.ranges.map(function (r) {
      const x = OX.Ops.isFullCols(r) || OX.Ops.isFullRows(r) ? OX.Ops.clipToUsed(app.sheet, r) : r;
      return { r1: x.r1, c1: x.c1, r2: x.r2, c2: x.c2 };
    });
  }
  function insertBreak(app) {
    const r = app.range, a = app.sel.active;
    const fullRow = OX.Ops.isFullRows(r), fullCol = OX.Ops.isFullCols(r);
    const row = fullCol ? 0 : (fullRow ? r.r1 : a.r), col = fullRow ? 0 : (fullCol ? r.c1 : a.c);
    if (!row && !col) { app.toast('Select a cell below or to the right of where the page break should go.'); return; }
    PS.update(app, app.sheet, function (ps) {
      const rb = ps.rowBreaks.slice(), cb = ps.colBreaks.slice();
      if (row && rb.indexOf(row) < 0) rb.push(row);
      if (col && cb.indexOf(col) < 0) cb.push(col);
      return { rowBreaks: rb.sort(function (x, y) { return x - y; }), colBreaks: cb.sort(function (x, y) { return x - y; }) };
    }, 'Insert Page Break');
    OX.announce('Page break inserted');
  }
  function removeBreak(app) {
    const a = app.sel.active, r = app.range;
    const ps = PS.get(app.sheet);
    const rows = OX.Ops.isFullCols(r) ? [] : [a.r, r.r1], cols = OX.Ops.isFullRows(r) ? [] : [a.c, r.c1];
    const rb = ps.rowBreaks.filter(function (x) { return rows.indexOf(x) < 0; }), cb = ps.colBreaks.filter(function (x) { return cols.indexOf(x) < 0; });
    if (rb.length === ps.rowBreaks.length && cb.length === ps.colBreaks.length) { app.toast('There is no manual page break at the selected cell.'); return; }
    PS.update(app, app.sheet, { rowBreaks: rb, colBreaks: cb }, 'Remove Page Break');
    OX.announce('Page break removed');
  }

  function register(app) {
    const R = function (def) { OX.CommandRegistry.register(Object.assign({ category: 'Page Layout' }, def)); };
    const upd = function (patch, label) { return function (a) { PS.update(a, a.sheet, patch, label); }; };
    Object.keys(MARGINS).forEach(function (k) {
      R({ id: 'pageLayout.margins.' + k, label: 'Margins: ' + MARGINS[k].label, keywords: 'page margins ' + k + ' print', run: upd({ margins: Object.assign({}, MARGINS[k].m) }, 'Margins') });
    });
    R({ id: 'pageLayout.customMargins', label: 'Custom Margins…', keywords: 'page margins print setup', run: function (a) { pageSetupDialog(a, 'margins'); } });
    R({ id: 'pageLayout.portrait', label: 'Orientation: Portrait', keywords: 'page orientation vertical tall print', run: upd({ orientation: 'portrait' }, 'Orientation') });
    R({ id: 'pageLayout.landscape', label: 'Orientation: Landscape', keywords: 'page orientation horizontal wide print', run: upd({ orientation: 'landscape' }, 'Orientation') });
    Object.keys(PAPER).forEach(function (k) {
      R({ id: 'pageLayout.size.' + k, label: 'Paper Size: ' + PAPER[k].label, keywords: 'page paper size print ' + PAPER[k].dim, run: upd({ paper: k }, 'Paper Size') });
    });
    R({ id: 'pageLayout.setPrintArea', label: 'Set Print Area', keywords: 'print area selection range', run: function (a) { PS.update(a, a.sheet, { printArea: selArea(a) }, 'Set Print Area'); OX.announce('Print area set'); } });
    R({ id: 'pageLayout.addPrintArea', label: 'Add to Print Area', keywords: 'print area append', enabled: function (a) { return !!PS.get(a.sheet).printArea; },
      run: function (a) { PS.update(a, a.sheet, function (ps) { return { printArea: (ps.printArea || []).concat(selArea(a)) }; }, 'Add to Print Area'); } });
    R({ id: 'pageLayout.clearPrintArea', label: 'Clear Print Area', keywords: 'print area remove reset', run: function (a) { PS.update(a, a.sheet, { printArea: null }, 'Clear Print Area'); OX.announce('Print area cleared'); } });
    R({ id: 'pageLayout.insertBreak', label: 'Insert Page Break', keywords: 'page break manual new page', run: insertBreak });
    R({ id: 'pageLayout.removeBreak', label: 'Remove Page Break', keywords: 'page break delete manual', run: removeBreak });
    R({ id: 'pageLayout.resetBreaks', label: 'Reset All Page Breaks', keywords: 'page breaks clear remove all', run: function (a) { PS.update(a, a.sheet, { rowBreaks: [], colBreaks: [] }, 'Reset Page Breaks'); OX.announce('All manual page breaks removed'); } });
    R({ id: 'pageLayout.printTitles', label: 'Print Titles…', keywords: 'repeat rows columns every page header row print', run: function (a) { pageSetupDialog(a, 'sheet'); } });
    R({ id: 'pageLayout.pageSetup', label: 'Page Setup…', keywords: 'print settings paper margins scaling', run: function (a) { pageSetupDialog(a, 'page'); } });
    R({ id: 'pageLayout.headerFooter', label: 'Header & Footer…', keywords: 'page number print header footer', run: function (a) { pageSetupDialog(a, 'hf'); } });
    R({ id: 'pageLayout.printGridlines', label: 'Print Gridlines', keywords: 'print grid lines', checked: function (a) { return PS.get(a.sheet).gridlines; }, run: function (a) { PS.update(a, a.sheet, { gridlines: !PS.get(a.sheet).gridlines }, 'Print Gridlines'); } });
    R({ id: 'pageLayout.printHeadings', label: 'Print Headings', keywords: 'print row column headers numbers letters', checked: function (a) { return PS.get(a.sheet).headings; }, run: function (a) { PS.update(a, a.sheet, { headings: !PS.get(a.sheet).headings }, 'Print Headings'); } });
    R({ id: 'pageLayout.noScaling', label: 'No Scaling', keywords: 'print actual size 100%', run: upd({ fitToPage: false, scale: 100 }, 'Scaling') });
    R({ id: 'pageLayout.fitSheet', label: 'Fit Sheet on One Page', keywords: 'print scale shrink single page', run: upd({ fitToPage: true, fitWidth: 1, fitHeight: 1 }, 'Scaling') });
    R({ id: 'pageLayout.fitColumns', label: 'Fit All Columns on One Page', keywords: 'print scale width wide', run: upd({ fitToPage: true, fitWidth: 1, fitHeight: 0 }, 'Scaling') });
    R({ id: 'pageLayout.fitRows', label: 'Fit All Rows on One Page', keywords: 'print scale height tall', run: upd({ fitToPage: true, fitWidth: 0, fitHeight: 1 }, 'Scaling') });
    R({ id: 'view.normal', label: 'Normal View', category: 'View', keywords: 'view normal page break', checked: function (a) { return !a.sheet._pageBreakView; }, run: function (a) { a.sheet._pageBreakView = false; a.grid.requestRender(); OX.Ribbon.refresh(a); OX.announce('Normal view'); } });
    R({ id: 'view.pageBreakPreview', label: 'Page Break Preview', category: 'View', keywords: 'view page breaks pages print layout', checked: function (a) { return !!a.sheet._pageBreakView; }, run: function (a) { a.sheet._pageBreakView = true; a.grid.requestRender(); OX.Ribbon.refresh(a); OX.announce('Page break preview'); } });
    R({ id: 'view.showPageBreaks', label: 'Show Page Breaks', category: 'View', keywords: 'page break lines dashed normal view', checked: function () { return !!OX.Settings.get('showPageBreaks'); }, run: function (a) { OX.Settings.set('showPageBreaks', !OX.Settings.get('showPageBreaks')); a.grid.requestRender(); } });
  }

  // ---------- ribbon ----------
  const FIT_OPTS = ['Automatic', '1 page', '2 pages', '3 pages', '4 pages', '5 pages', '6 pages', '7 pages', '8 pages', '9 pages'];
  function fitLabel(ps, which) {
    if (!ps.fitToPage) return 'Automatic';
    const v = which === 'w' ? ps.fitWidth : ps.fitHeight;
    return v ? v + (v === 1 ? ' page' : ' pages') : 'Automatic';
  }
  function setFit(app, which, text) {
    const n = /^(\d+)/.exec(String(text).replace(/^(Width|Height):\s*/, ''));
    const v = n ? Math.max(0, Math.min(999, +n[1])) : 0;
    const ps = PS.get(app.sheet);
    const fw = which === 'w' ? v : (ps.fitToPage ? ps.fitWidth : 0), fh = which === 'h' ? v : (ps.fitToPage ? ps.fitHeight : 0);
    PS.update(app, app.sheet, fw || fh ? { fitToPage: true, fitWidth: fw, fitHeight: fh } : { fitToPage: false }, 'Scale to Fit');
  }
  function setScale(app, text) {
    const v = parseFloat(String(text).replace(/[^0-9.]/g, ''));
    if (!(v >= 10 && v <= 400)) { app.toast('Scale must be between 10% and 400%.'); refreshRibbon(app); return; }
    PS.update(app, app.sheet, { scale: Math.round(v), fitToPage: false }, 'Scale');
  }
  function refreshRibbon(app) {
    const s = OX.Ribbon.selects || {};
    if (!app.sheet) return;
    const ps = PS.get(app.sheet);
    if (s.plWidth && document.activeElement !== s.plWidth) s.plWidth.value = 'Width: ' + fitLabel(ps, 'w');
    if (s.plHeight && document.activeElement !== s.plHeight) s.plHeight.value = 'Height: ' + fitLabel(ps, 'h');
    if (s.plScale && document.activeElement !== s.plScale) { s.plScale.value = 'Scale: ' + (ps.fitToPage ? Math.round(PS.paginate(app.sheet, ps).scale * 100) : ps.scale) + '%'; s.plScale.disabled = false; }
  }
  function ribbonTab(app) {
    const c = function (id) { return function () { app.cmd(id); }; };
    const ps = function () { return PS.get(app.sheet); };
    return { id: 'pageLayout', label: 'Page Layout', groups: [
      { label: 'Page Setup', launch: { title: 'Page Setup', run: c('pageLayout.pageSetup') }, items: [
        { big: true, icon: 'plMargins', label: 'Margins', menu: function () {
          const cur = marginPreset(ps());
          return Object.keys(MARGINS).map(function (k) { const m = MARGINS[k].m; return { label: MARGINS[k].label + '   (T ' + m.top + '" B ' + m.bottom + '" L ' + m.left + '" R ' + m.right + '")', checked: cur === k, action: c('pageLayout.margins.' + k) }; })
            .concat([{ sep: true }, { label: 'Custom Margins…', action: c('pageLayout.customMargins') }]);
        } },
        { big: true, icon: 'plOrientation', label: 'Orientation', menu: function () { const o = ps().orientation; return [{ label: 'Portrait', checked: o !== 'landscape', action: c('pageLayout.portrait') }, { label: 'Landscape', checked: o === 'landscape', action: c('pageLayout.landscape') }]; } },
        { big: true, icon: 'plSize', label: 'Size', menu: function () { const p = ps().paper; return Object.keys(PAPER).map(function (k) { return { label: PAPER[k].label + '   ' + PAPER[k].dim, checked: p === k, action: c('pageLayout.size.' + k) }; }).concat([{ sep: true }, { label: 'More Paper Sizes…', action: c('pageLayout.pageSetup') }]); } },
        { big: true, icon: 'plArea', label: 'Print Area', menu: function () { const has = !!ps().printArea; return [{ label: 'Set Print Area', action: c('pageLayout.setPrintArea') }, { label: 'Add to Print Area', disabled: !has, action: c('pageLayout.addPrintArea') }, { label: 'Clear Print Area', disabled: !has, action: c('pageLayout.clearPrintArea') }]; } },
        { big: true, icon: 'plBreaks', label: 'Breaks', menu: function () { const p = ps(); const any = p.rowBreaks.length || p.colBreaks.length; return [{ label: 'Insert Page Break', action: c('pageLayout.insertBreak') }, { label: 'Remove Page Break', disabled: !any, action: c('pageLayout.removeBreak') }, { label: 'Reset All Page Breaks', disabled: !any, action: c('pageLayout.resetBreaks') }]; } },
        { big: true, icon: 'plTitles', label: 'Print Titles', cmd: 'pageLayout.printTitles' },
        { big: true, icon: 'plHeader', label: 'Header & Footer', cmd: 'pageLayout.headerFooter' },
        { stack: [{ icon: 'format', label: 'Page Setup…', cmd: 'pageLayout.pageSetup' }] }
      ] },
      { label: 'Scale to Fit', launch: { title: 'Page Setup: Page', run: c('pageLayout.pageSetup') }, items: [
        { row: [{ select: 'plWidth', width: 150, options: FIT_OPTS, onChange: function (v) { setFit(app, 'w', v); } }] },
        { row: [{ select: 'plHeight', width: 150, options: FIT_OPTS, onChange: function (v) { setFit(app, 'h', v); } }] },
        { row: [{ select: 'plScale', width: 150, editable: true, options: ['100%', '90%', '75%', '50%', '25%'], onChange: function (v) { setScale(app, v); } }] }
      ] },
      { label: 'Sheet Options', launch: { title: 'Page Setup: Sheet', run: c('pageLayout.printTitles') }, items: [
        { check: 'View Gridlines', get: function () { return app.sheet.showGrid !== false; }, cmd: 'gridlines' },
        { check: 'Print Gridlines', get: function () { return ps().gridlines; }, cmd: 'pageLayout.printGridlines' },
        { check: 'Print Headings', get: function () { return ps().headings; }, cmd: 'pageLayout.printHeadings' }
      ] },
      { label: 'Preview', items: [
        { big: true, icon: 'print', label: 'Print Preview', cmd: 'printPreview' },
        { big: true, icon: 'plBreaks', label: 'Page Break Preview', cmd: 'view.pageBreakPreview', active: function () { return !!app.sheet._pageBreakView; } }
      ] }
    ] };
  }
  function viewGroup(app) {
    return { label: 'Workbook Views', items: [
      { big: true, icon: 'grid', label: 'Normal', cmd: 'view.normal', active: function () { return !app.sheet._pageBreakView; } },
      { big: true, icon: 'plBreaks', label: 'Page Break Preview', cmd: 'view.pageBreakPreview', active: function () { return !!app.sheet._pageBreakView; } }
    ] };
  }

  // ---------- icons ----------
  const P = function (d) { return '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">' + d + '</svg>'; };
  const PAGE = '<path d="M3.5 1.5 H10 L12.5 4 V14.5 H3.5 Z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/>';
  Object.assign(OX.ICONS || (OX.ICONS = {}), {
    plMargins: P(PAGE + '<rect x="5.5" y="4.5" width="5" height="7.5" fill="none" stroke="currentColor" stroke-width="1" stroke-dasharray="1.4 1.2"/>'),
    plOrientation: P('<rect x="1.5" y="4" width="8" height="10" rx=".5" fill="none" stroke="currentColor" stroke-width="1.2"/><rect x="6" y="1.5" width="8.5" height="6.5" rx=".5" fill="none" stroke="currentColor" stroke-width="1.2"/>'),
    plSize: P(PAGE + '<path d="M5.5 12 L10.5 6 M8 6 H10.5 V8.5" fill="none" stroke="currentColor" stroke-width="1.1"/>'),
    plArea: P('<rect x="2" y="2" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1" stroke-dasharray="2 1.5"/><rect x="4.5" y="4.5" width="7" height="7" fill="currentColor" opacity=".3"/>'),
    plBreaks: P('<rect x="3" y="1.5" width="10" height="5" fill="none" stroke="currentColor" stroke-width="1.2"/><rect x="3" y="9.5" width="10" height="5" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M1 8 H15" stroke="currentColor" stroke-width="1.2" stroke-dasharray="2 1.5"/>'),
    plTitles: P('<rect x="2" y="2" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.2"/><rect x="2" y="2" width="12" height="3.2" fill="currentColor" opacity=".45"/><path d="M2 8.5 H14 M2 11.5 H14 M6 5 V14" stroke="currentColor" stroke-width=".9"/>'),
    plHeader: P(PAGE + '<path d="M5 4 H9 M5 12.5 H11" stroke="currentColor" stroke-width="1.6"/>')
  });

  // ---------- grid decorator: page breaks ----------
  function drawBreaks(ctx, grid) {
    const app = grid.app || OX.app;
    if (!app || !app.sheet) return;
    const sh = app.sheet;
    const preview = !!sh._pageBreakView, lines = preview || !!OX.Settings.get('showPageBreaks');
    if (!lines) return;
    const ps = PS.get(sh);
    const pg = PS.paginate(sh, ps);
    if (!pg.pages.length) return;
    const css = getComputedStyle(document.documentElement);
    const blue = (css.getPropertyValue('--pagebreak') || '').trim() || '#2B6CD8';
    const X = function (c) { return grid.screenX(c); }, Y = function (r) { return grid.screenY(r); };
    const W = grid.cssW, Hh = grid.cssH;
    ctx.save();
    if (preview) {
      // dim everything outside the printed areas
      ctx.fillStyle = 'rgba(128,128,128,0.18)';
      ctx.beginPath(); ctx.rect(0, 0, W, Hh);
      pg.areas.forEach(function (a) { const x1 = X(a.c1), y1 = Y(a.r1), x2 = X(a.c2) + grid.colAxis.sizeOf(a.c2), y2 = Y(a.r2) + grid.rowAxis.sizeOf(a.r2); ctx.rect(x2, y1, x1 - x2, y2 - y1); });
      ctx.fill('evenodd');
    }
    const manualR = new Set(ps.fitToPage ? [] : ps.rowBreaks), manualC = new Set(ps.fitToPage ? [] : ps.colBreaks);
    pg.layout.forEach(function (l) {
      const a = l.area;
      const x1 = X(a.c1), y1 = Y(a.r1), x2 = X(a.c2) + grid.colAxis.sizeOf(a.c2), y2 = Y(a.r2) + grid.rowAxis.sizeOf(a.r2);
      if (x2 < 0 || y2 < 0 || x1 > W || y1 > Hh) return;
      ctx.strokeStyle = blue;
      if (preview) { ctx.lineWidth = 2.5; ctx.setLineDash([]); ctx.strokeRect(x1, y1, x2 - x1, y2 - y1); }
      ctx.lineWidth = preview ? 2 : 1;
      l.rows.forEach(function (rb, i) {
        if (!i) return;
        const y = Math.round(Y(rb.a)) + 0.5;
        if (y < 0 || y > Hh) return;
        ctx.setLineDash(manualR.has(rb.a) ? [] : [6, 4]);
        ctx.beginPath(); ctx.moveTo(Math.max(0, x1), y); ctx.lineTo(Math.min(W, x2), y); ctx.stroke();
      });
      l.cols.forEach(function (cb, i) {
        if (!i) return;
        const x = Math.round(X(cb.a)) + 0.5;
        if (x < 0 || x > W) return;
        ctx.setLineDash(manualC.has(cb.a) ? [] : [6, 4]);
        ctx.beginPath(); ctx.moveTo(x, Math.max(0, y1)); ctx.lineTo(x, Math.min(Hh, y2)); ctx.stroke();
      });
    });
    if (preview) {
      // "Page N" watermark in each visible page region
      ctx.setLineDash([]);
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      pg.pages.forEach(function (p) {
        const x1 = X(p.c1), y1 = Y(p.r1), x2 = X(p.c2) + grid.colAxis.sizeOf(p.c2), y2 = Y(p.r2) + grid.rowAxis.sizeOf(p.r2);
        if (x2 < 0 || y2 < 0 || x1 > W || y1 > Hh) return;
        const size = Math.max(12, Math.min(64, (x2 - x1) / 4.2, (y2 - y1) / 3));
        ctx.save();
        ctx.beginPath(); ctx.rect(x1, y1, x2 - x1, y2 - y1); ctx.clip();
        ctx.font = '600 ' + Math.round(size) + 'px ' + (OX.DEFAULT_FONT_STACK || 'sans-serif');
        ctx.fillStyle = 'rgba(110,110,110,0.28)';
        ctx.fillText('Page ' + p.n, (Math.max(0, x1) + Math.min(W, x2)) / 2, (Math.max(0, y1) + Math.min(Hh, y2)) / 2);
        ctx.restore();
      });
    }
    ctx.restore();
  }

  OX.PageLayout = { pageSetupDialog: pageSetupDialog, hfEditor: hfEditor, refreshRibbon: refreshRibbon, parseAreas: parseAreas, parseTitleRows: parseTitleRows, parseTitleCols: parseTitleCols };

  OX.events.on('init', function (app) {
    register(app);
    OX.Ribbon.registerTab(function (a) { return ribbonTab(a); }, { after: 'insert' });
    OX.Ribbon.addGroup('view', function (a) { return viewGroup(a); }, { before: 'Show' });
    OX.Grid.addDecorator(drawBreaks);
    const rf = function () { refreshRibbon(app); };
    OX.events.on('selection', rf); OX.events.on('sheet', rf); OX.events.on('change', rf);
    setTimeout(rf, 0);
  });
})(globalThis.OX = globalThis.OX || {});
