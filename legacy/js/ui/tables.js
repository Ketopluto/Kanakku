/* Excel tables UI: Insert Table (Ctrl/Cmd+T, Ctrl/Cmd+L), Format as Table gallery, Table Design contextual tab,
 * per-table filter buttons + the shared filter dropdown (text/number/date/color filters, sort by color), totals-row
 * function picker, auto-expansion / calculated-column feedback, table context-menu items. Built only on the public
 * extension points (CommandRegistry, Ribbon, cellIndicators, events, Dialogs, Menu). */
(function (OX) {
  'use strict';
  const TB = OX.Tables, Ops = OX.Ops;
  const h = function () { return OX.h.apply(null, arguments); };
  const UI = OX.TablesUI = {};
  const mod = function () { return OX.isMac ? '⌘' : 'Ctrl+'; };

  // ---------- icons ----------
  const P = function (d) { return '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">' + d + '</svg>'; };
  const ICONS = OX.ICONS || (OX.ICONS = {});
  ICONS.table = P('<rect x="1.5" y="2.5" width="13" height="11" rx="1" fill="none" stroke="currentColor" stroke-width="1.2"/><rect x="1.5" y="2.5" width="13" height="3" fill="currentColor" opacity=".55"/><path d="M1.5 8.5h13M1.5 11h13M6 5.5v8M10.5 5.5v8" stroke="currentColor" stroke-width=".9" fill="none"/>');
  ICONS.tableStyle = P('<rect x="1.5" y="2.5" width="13" height="11" rx="1" fill="none" stroke="currentColor" stroke-width="1.2"/><rect x="1.5" y="2.5" width="13" height="3" fill="currentColor" opacity=".7"/><rect x="1.5" y="7.5" width="13" height="2.4" fill="currentColor" opacity=".25"/><rect x="1.5" y="11.6" width="13" height="1.9" fill="currentColor" opacity=".25"/>');
  ICONS.tableResize = P('<rect x="1.5" y="2.5" width="9" height="8" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M8 13.5h6.5V7" fill="none" stroke="currentColor" stroke-width="1.2" stroke-dasharray="1.6 1.2"/><path d="M11 10.5l3 3M14 11v2.5h-2.5" fill="none" stroke="currentColor" stroke-width="1.2"/>');
  ICONS.tableConvert = P('<rect x="1.5" y="2.5" width="13" height="11" rx="1" fill="none" stroke="currentColor" stroke-width="1.2" stroke-dasharray="2 1.4"/><path d="M4 8h8M9.5 5.5L12 8l-2.5 2.5" fill="none" stroke="currentColor" stroke-width="1.3"/>');
  ICONS.totalRow = P('<rect x="1.5" y="2.5" width="13" height="11" rx="1" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M1.5 10.5h13M1.5 11.4h13" stroke="currentColor" stroke-width=".8"/><text x="9" y="9" font-size="6.5" font-family="sans-serif" fill="currentColor">Σ</text>');

  function sheetOf(app) { return app.sheet; }
  function active(app) { return app.sel.active; }
  UI.current = function (app) { const a = active(app); return TB.at(sheetOf(app), a.r, a.c); };
  function run(app, fn) { return app.run(fn); }
  function announce(t) { if (OX.announce) OX.announce(t); }
  function rangeText(app, g) { return '=' + OX.rangeAddr(g.r1, g.c1, g.r2, g.c2).replace(/([A-Z]+)(\d+)/g, '$$$1$$$2'); }
  function parseRangeInput(text) {
    const s = String(text || '').trim().replace(/^=/, '').replace(/\$/g, '').replace(/^.*!/, '');
    return OX.parseRange(s);
  }

  // ---------- Create Table ----------
  UI.createDialog = function (app, style) {
    const sh = sheetOf(app);
    if (UI.current(app)) {
      if (style) { const t = UI.current(app); run(app, function () { TB.setOption(app.wb, sh, t, 'style', style); }); }
      return;
    }
    const rect = TB.guessRange(sh, app.range);
    if (rect.r1 === rect.r2 && rect.c1 === rect.c2 && sh.getValue(rect.r1, rect.c1) === null && app.range.r1 === app.range.r2 && app.range.c1 === app.range.c2) {
      // empty cell: Excel still offers a 1-cell table; keep the selection
    }
    app.grid.selectRect(rect, { r: rect.r1, c: rect.c1 });
    const where = h('input', { type: 'text', value: rangeText(app, rect), 'aria-label': 'Where is the data for your table?', spellcheck: 'false' });
    const hdr = h('input', { type: 'checkbox', checked: TB.guessHeaders(sh, rect) });
    const err = h('div.tbl-err', { role: 'alert' });
    where.addEventListener('input', function () {
      const g = parseRangeInput(where.value);
      if (g) { err.textContent = ''; app.grid.selectRect(g, { r: g.r1, c: g.c1 }); }
    });
    OX.Dialogs.dialog({
      title: 'Create Table', width: 340,
      body: [h('label.field', h('span.field-label', 'Where is the data for your table?'), where), h('label.check', hdr, ' My table has headers'), err],
      buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
        const g = parseRangeInput(where.value);
        if (!g) { err.textContent = 'The reference isn\'t valid.'; where.focus(); return false; }
        let t = null;
        try { t = TB.create(app.wb, sh, g, { hasHeaders: hdr.checked, style: style || OX.Settings.get('tables.defaultStyle', TB.STYLE_DEFAULT) }); }
        catch (e) { err.textContent = e.message; return false; }
        app.grid.selectRect(t.ref, { r: t.ref.r1 + (t.headerRow ? 1 : 0), c: t.ref.c1 });
        announce('Created ' + t.name + ' with ' + t.columns.length + ' columns');
      } }]
    });
    setTimeout(function () { where.select(); }, 0);
  };

  // ---------- style gallery ----------
  function swatch(name, size) {
    const s = TB.styleSpec(name);
    const box = h('div.tbl-swatch', { role: 'img', 'aria-label': name ? TB.styleLabel(name) : 'None' });
    const R = 5, C = 4;
    for (let r = 0; r < R; r++) {
      for (let c = 0; c < C; c++) {
        const role = { k: r === 0 ? 'h' : 'd', sr: r > 0 && (r - 1) % 2 === 0, top: r === 0, bottom: r === R - 1, left: c === 0, right: c === C - 1 };
        const p = s ? TB.rolePatch(name, role) || {} : {};
        const cell = h('span.tbl-sw-cell');
        cell.style.background = p.fill || '#FFFFFF';
        const line = function (b) { return b ? (b.s === 'double' || b.s === 'medium' ? '2px' : '1px') + ' solid ' + b.c : '0'; };
        cell.style.borderTop = line(p.bt); cell.style.borderBottom = line(p.bb);
        cell.style.borderLeft = line(p.bl); cell.style.borderRight = line(p.br);
        if (!s) cell.style.borderBottom = '1px solid #D0D0D0';
        const bar = h('span.tbl-sw-text');
        bar.style.background = p.color || (r === 0 ? '#404040' : '#8A8A8A');
        if (r === 0 || p.b) bar.style.height = '2px';
        cell.appendChild(bar);
        box.appendChild(cell);
      }
    }
    if (size) box.classList.add(size);
    return box;
  }
  UI.swatch = swatch;
  /** Gallery element (menu content). onPick(styleName). */
  UI.gallery = function (app, onPick, current) {
    const wrap = h('div.tbl-gallery', { role: 'listbox', 'aria-label': 'Table styles' });
    const groups = [['Light', /Light/], ['Medium', /Medium/], ['Dark', /Dark/]];
    const items = [];
    groups.forEach(function (g) {
      wrap.appendChild(h('div.menu-header', g[0]));
      const row = h('div.tbl-gallery-row');
      TB.GALLERY.filter(function (n) { return g[1].test(n); }).forEach(function (name) {
        const b = h('button.tbl-gallery-item', { type: 'button', role: 'option', title: TB.styleLabel(name), 'aria-label': TB.styleLabel(name), 'aria-selected': current === name ? 'true' : 'false' }, swatch(name));
        if (current === name) b.classList.add('on');
        b.addEventListener('mousedown', function (e) { e.preventDefault(); });
        b.addEventListener('click', function () { OX.Menu.closeAll(); onPick(name); });
        items.push(b);
        row.appendChild(b);
      });
      wrap.appendChild(row);
    });
    const none = h('button.menu-like', { type: 'button' }, 'Clear (no table style)');
    none.addEventListener('click', function () { OX.Menu.closeAll(); onPick('None'); });
    wrap.appendChild(h('div.menu-sep'));
    wrap.appendChild(none);
    // arrow-key navigation across swatches
    wrap.addEventListener('keydown', function (e) {
      const i = items.indexOf(document.activeElement);
      if (i < 0) return;
      const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 5, ArrowUp: -5 }[e.key];
      if (step) { e.preventDefault(); e.stopPropagation(); const n = items[Math.max(0, Math.min(items.length - 1, i + step))]; n.focus(); }
    });
    setTimeout(function () { const on = items.find(function (b) { return b.classList.contains('on'); }) || items[4]; if (on) on.focus(); }, 20);
    return wrap;
  };
  UI.formatAsTable = function (app, x, y) {
    const t = UI.current(app);
    const pick = function (name) {
      const cur = UI.current(app);
      if (cur) run(app, function () { TB.setOption(app.wb, app.sheet, cur, 'style', name); });
      else UI.createDialog(app, name === 'None' ? 'None' : name);
    };
    if (x === undefined) {
      const rc = app.grid.cellRectScreen(active(app).r, active(app).c, active(app).r, active(app).c);
      const b = app.gridHost.getBoundingClientRect();
      x = b.left + rc.x; y = b.top + rc.y + rc.h;
    }
    OX.Menu.open([{ element: UI.gallery(app, pick, t && t.style) }], x, y);
  };

  // ---------- simple table dialogs ----------
  UI.renameDialog = function (app) {
    const t = UI.current(app);
    if (!t) return;
    OX.Dialogs.prompt('Table name:', t.name, function (v) { run(app, function () { TB.rename(app.wb, app.sheet, UI.current(app), v); }); }, 'Rename Table');
  };
  UI.resizeDialog = function (app) {
    const t = UI.current(app);
    if (!t) return;
    const inp = h('input', { type: 'text', value: rangeText(app, t.ref), spellcheck: 'false', 'aria-label': 'New data range for the table' });
    const err = h('div.tbl-err', { role: 'alert' });
    inp.addEventListener('input', function () { const g = parseRangeInput(inp.value); if (g) app.grid.selectRect(g, { r: g.r1, c: g.c1 }); });
    OX.Dialogs.dialog({ title: 'Resize Table', width: 360, body: [h('label.field', h('span.field-label', 'Select the new data range for your table'), inp),
      h('div.hint', 'The headers must remain in the same row, and the resulting table range must overlap the original table range.'), err],
    buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
      const g = parseRangeInput(inp.value);
      if (!g) { err.textContent = 'The reference isn\'t valid.'; return false; }
      try { TB.resize(app.wb, app.sheet, UI.current(app) || t, g); } catch (e) { err.textContent = e.message; return false; }
      announce('Table resized to ' + OX.rangeAddr(g.r1, g.c1, g.r2, g.c2));
    } }] });
    setTimeout(function () { inp.select(); }, 0);
  };
  UI.removeDuplicatesDialog = function (app) {
    const t = UI.current(app);
    if (!t) return;
    const cbs = t.columns.map(function (col, i) { const cb = h('input', { type: 'checkbox', checked: true }); cb.dataset.i = i; return cb; });
    const list = h('div.filter-list', cbs.map(function (cb, i) { return h('label.check', cb, ' ' + t.columns[i].name); }));
    const all = h('button.btn.small', { type: 'button' }, 'Select All'), none = h('button.btn.small', { type: 'button' }, 'Unselect All');
    all.addEventListener('click', function () { cbs.forEach(function (cb) { cb.checked = true; }); });
    none.addEventListener('click', function () { cbs.forEach(function (cb) { cb.checked = false; }); });
    OX.Dialogs.dialog({ title: 'Remove Duplicates — ' + t.name, width: 380, body: [h('div.msg', 'Select one or more columns that contain duplicates.'), h('div.btn-row', all, none), list],
      buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
        const offs = cbs.filter(function (cb) { return cb.checked; }).map(function (cb) { return +cb.dataset.i; });
        if (!offs.length) return false;
        const total = TB.dataRows(t).r2 - TB.dataRows(t).r1 + 1;
        let n = 0;
        run(app, function () { n = TB.removeDuplicates(app.wb, app.sheet, UI.current(app) || t, offs); });
        setTimeout(function () { OX.Dialogs.alert(n ? n + ' duplicate value(s) found and removed; ' + (total - n) + ' unique value(s) remain.' : 'No duplicate values found.', 'Remove Duplicates'); }, 0);
      } }] });
  };

  // ---------- shared filter dropdown (tables and the sheet AutoFilter) ----------
  function filterSource(app, c, r) {
    const sh = sheetOf(app), wb = app.wb;
    const t = r !== undefined ? TB.at(sh, r, c) : null;
    if (t && t.headerRow) {
      return {
        sheet: sh, t: t, title: t.name, headerRow: t.ref.r1, c1: t.ref.c1, c2: t.ref.c2, rows: TB.dataRows(t), filters: t.filters || {}, src: t,
        colName: function (cc) { return t.columns[cc - t.ref.c1].name; },
        set: function (off, f) { run(app, function () { TB.setFilter(wb, sh, TB.byId(sh, t.id), off, f); }); },
        sort: function (keys) { run(app, function () { TB.sort(wb, sh, TB.byId(sh, t.id), keys); }); }
      };
    }
    const af = sh.autoFilter;
    if (!af) return null;
    const rows = TB.filterRows(sh, af);
    return {
      sheet: sh, t: null, title: 'Filter', headerRow: af.r1, c1: af.c1, c2: af.c2, rows: rows, filters: af.filters || {}, src: af,
      colName: function (cc) { const v = sh.getValue(af.r1, cc); return v === null ? 'Column ' + OX.colToName(cc) : OX.NumFmt.format(v).text; },
      set: function (off, f) {
        run(app, function () {
          wb.tx('Filter', function () {
            const cur = sh.autoFilter;
            const filters = Object.assign({}, cur.filters);
            if (!f) delete filters[off]; else filters[off] = f;
            wb.setProp(sh, 'autoFilter', Object.assign({}, cur, { filters: filters }));
            Ops.applyFilter(wb, sh);
          });
        });
      },
      sort: function (keys) { run(app, function () { Ops.sort(wb, sh, { r1: af.r1, c1: af.c1, r2: rows.r2, c2: af.c2 }, keys, true); }); }
    };
  }
  UI.filterSource = filterSource;
  function columnKind(sh, rows, c) {
    let nums = 0, dates = 0, text = 0;
    for (let r = rows.r1; r <= Math.min(rows.r2, rows.r1 + 2000); r++) {
      const v = sh.getValue(r, c);
      if (typeof v === 'number') { const st = sh.styleAt(r, c); if (st && st.nf && OX.NumFmt.isDateFormat(st.nf)) dates++; else nums++; }
      else if (v !== null && v !== '') text++;
    }
    if (dates && dates >= nums && dates >= text) return 'date';
    if (nums && nums >= text) return 'number';
    return 'text';
  }
  function colorsIn(sh, rows, c, by) {
    const set = new Map();
    for (let r = rows.r1; r <= Math.min(rows.r2, rows.r1 + 5000); r++) {
      if (sh.isRowHidden(r) && !sh.isRowFiltered(r)) continue;
      const col = Ops.cellColor(sh, r, c, by);
      if (col) set.set(col, (set.get(col) || 0) + 1);
    }
    return Array.from(set.keys());
  }
  const OPS_TEXT = [['eq', 'equals'], ['ne', 'does not equal'], ['begins', 'begins with'], ['notBegins', 'does not begin with'], ['ends', 'ends with'], ['notEnds', 'does not end with'], ['contains', 'contains'], ['notContains', 'does not contain']];
  const OPS_NUM = [['eq', 'equals'], ['ne', 'does not equal'], ['gt', 'is greater than'], ['ge', 'is greater than or equal to'], ['lt', 'is less than'], ['le', 'is less than or equal to']];
  const OPS_DATE = [['eq', 'equals'], ['ne', 'does not equal'], ['gt', 'is after'], ['ge', 'is after or equal to'], ['lt', 'is before'], ['le', 'is before or equal to']];
  function opsFor(kind) { return kind === 'number' ? OPS_NUM.concat(OPS_TEXT.slice(6)) : kind === 'date' ? OPS_DATE : OPS_TEXT.concat(OPS_NUM.slice(2)); }

  /** Custom AutoFilter dialog: two conditions joined by And/Or. */
  UI.customFilterDialog = function (app, S, c, kind, preset) {
    const off = c - S.c1;
    const cur = preset || S.filters[off] || {};
    const ops = opsFor(kind);
    const sel = function (v) { const s = h('select', { 'aria-label': 'Condition' }); ops.forEach(function (o) { s.appendChild(h('option', { value: o[0] }, o[1])); }); s.value = v || ops[0][0]; return s; };
    const c1 = cur.cond || {}, c2 = cur.cond2 || {};
    const op1 = sel(c1.op), op2 = sel(c2.op || ''), v1 = h('input', { type: 'text', value: c1.v || '', 'aria-label': 'Value' }), v2 = h('input', { type: 'text', value: c2.v || '', 'aria-label': 'Second value' });
    const none = h('option', { value: '' }, '(none)');
    op2.insertBefore(none, op2.firstChild); op2.value = c2.op || '';
    const andR = h('input', { type: 'radio', name: 'cf-join', checked: cur.join !== 'or' }), orR = h('input', { type: 'radio', name: 'cf-join', checked: cur.join === 'or' });
    const dl = h('datalist', { id: 'cf-values' });
    const seen = new Set();
    for (let r = S.rows.r1; r <= Math.min(S.rows.r2, S.rows.r1 + 500); r++) { const t = Ops.displayText(S.sheet, r, c); if (t && !seen.has(t)) { seen.add(t); dl.appendChild(h('option', { value: t })); } }
    v1.setAttribute('list', 'cf-values'); v2.setAttribute('list', 'cf-values');
    OX.Dialogs.dialog({ title: 'Custom AutoFilter', width: 460, body: [
      h('div.msg', 'Show rows where: ' + S.colName(c)),
      h('div.cond-row', op1, v1), h('div.btn-row', h('label.check', andR, ' And'), h('label.check', orR, ' Or')), h('div.cond-row', op2, v2), dl,
      h('div.hint', kind === 'text' ? 'Use ? for any single character and * for any series of characters.' : kind === 'date' ? 'Type dates like 3/15/2024.' : '')
    ], buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
      const date = kind === 'date';
      const f = { cond: { op: op1.value, v: v1.value, date: date || undefined } };
      if (op2.value) { f.cond2 = { op: op2.value, v: v2.value, date: date || undefined }; f.join = orR.checked ? 'or' : 'and'; }
      S.set(off, f);
    } }] });
    setTimeout(function () { v1.focus(); }, 0);
  };
  UI.top10Dialog = function (app, S, c) {
    const off = c - S.c1;
    const which = h('select', { 'aria-label': 'Top or bottom' }, h('option', { value: 'top' }, 'Top'), h('option', { value: 'bottom' }, 'Bottom'));
    const n = h('input', { type: 'number', value: 10, min: 1, style: { width: '70px' }, 'aria-label': 'Number' });
    const unit = h('select', { 'aria-label': 'Items or percent' }, h('option', { value: 'items' }, 'Items'), h('option', { value: 'percent' }, 'Percent'));
    OX.Dialogs.dialog({ title: 'Top 10 AutoFilter', width: 360, body: [h('div.msg', 'Show'), h('div.cond-row', which, n, unit)],
      buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
        S.set(off, { top: { n: Math.max(1, parseInt(n.value, 10) || 10), bottom: which.value === 'bottom', percent: unit.value === 'percent' } });
      } }] });
  };

  /** The filter dropdown for column c of a table (r = header row) or the sheet AutoFilter. */
  UI.filterMenu = function (app, c, x, y, r) {
    const S = filterSource(app, c, r);
    if (!S) return;
    const sh = S.sheet, off = c - S.c1;
    const cur = S.filters[off] || null;
    const kind = columnKind(sh, S.rows, c);
    // values visible considering the *other* columns' filters
    const counts = new Map();
    for (let rr = S.rows.r1; rr <= S.rows.r2; rr++) {
      let hiddenByOther = false;
      for (const k in S.filters) {
        if (+k === off) continue;
        if (!Ops.testFilter(sh, rr, S.c1 + +k, S.filters[k], S.src)) { hiddenByOther = true; break; }
      }
      if (hiddenByOther) continue;
      const t = Ops.displayText(sh, rr, c);
      counts.set(t, (counts.get(t) || 0) + 1);
    }
    // numbers in order, then text (digit runs as numbers), blanks last; each value's number read once
    const nums = new Map();
    counts.forEach(function (_n, t) { nums.set(t, t === '' ? null : OX.parseNumberLike(t)); });
    const tcmp = OX.textCompareNumeric;
    const vals = Array.from(counts.keys()).sort(function (a, b) {
      if (a === '') return 1; if (b === '') return -1;
      const na = nums.get(a), nb = nums.get(b);
      if (na !== null && nb !== null) return na - nb;
      return tcmp(a, b);
    });
    const box = h('div.filter-pop', { role: 'dialog', 'aria-label': 'Filter ' + S.colName(c) });
    const btn = function (label, fn, opts) {
      const b = h('button.menu-like' + (opts && opts.sub ? '.has-sub' : ''), { type: 'button', disabled: opts && opts.disabled }, label);
      if (opts && opts.checked) b.classList.add('checked');
      b.addEventListener('click', function (e) { e.stopPropagation(); fn(b); });
      return b;
    };
    const sub = function (b, items) {
      OX.Menu.closeFrom(1);
      const rc = b.getBoundingClientRect();
      OX.Menu._open(items, rc.right - 4, rc.top - 4, 1, { parentWidth: rc.width });
    };
    const close = function () { OX.Menu.closeAll(); };
    const sortLabels = kind === 'number' ? ['Sort Smallest to Largest', 'Sort Largest to Smallest'] : kind === 'date' ? ['Sort Oldest to Newest', 'Sort Newest to Oldest'] : ['Sort A to Z', 'Sort Z to A'];
    box.appendChild(btn('↑ ' + sortLabels[0], function () { close(); S.sort([{ col: c, asc: true }]); }));
    box.appendChild(btn('↓ ' + sortLabels[1], function () { close(); S.sort([{ col: c, asc: false }]); }));
    const fills = colorsIn(sh, S.rows, c, 'fill'), fonts = colorsIn(sh, S.rows, c, 'font');
    const colorItems = function (apply) {
      const out = [];
      if (fills.length) { out.push({ header: 'By Cell Color' }); fills.forEach(function (col) { out.push({ label: col, color: col, action: function () { apply('fill', col); } }); }); }
      if (fonts.length) { out.push({ header: 'By Font Color' }); fonts.forEach(function (col) { out.push({ label: col, color: col, action: function () { apply('font', col); } }); }); }
      return out;
    };
    box.appendChild(btn('Sort by Color', function (b) { sub(b, colorItems(function (by, col) { close(); S.sort([{ col: c, asc: true, by: by, color: col }]); })); }, { sub: true, disabled: !fills.length && !fonts.length }));
    box.appendChild(h('div.menu-sep'));
    box.appendChild(btn('Clear Filter From "' + S.colName(c) + '"', function () { close(); S.set(off, null); }, { disabled: !cur }));
    box.appendChild(btn('Filter by Color', function (b) { sub(b, colorItems(function (by, col) { close(); S.set(off, { color: { by: by, color: col } }); })); }, { sub: true, disabled: !fills.length && !fonts.length, checked: cur && cur.color }));
    const condItems = function () {
      const cd = function (op, v) { return function () { close(); UI.customFilterDialog(app, S, c, kind, { cond: { op: op, v: v || '' } }); }; };
      if (kind === 'number') {
        return [{ label: 'Equals…', action: cd('eq') }, { label: 'Does Not Equal…', action: cd('ne') }, { label: 'Greater Than…', action: cd('gt') }, { label: 'Greater Than Or Equal To…', action: cd('ge') },
          { label: 'Less Than…', action: cd('lt') }, { label: 'Less Than Or Equal To…', action: cd('le') },
          { label: 'Between…', action: function () { close(); UI.customFilterDialog(app, S, c, kind, { cond: { op: 'ge', v: '' }, cond2: { op: 'le', v: '' }, join: 'and' }); } },
          { label: 'Top 10…', action: function () { close(); UI.top10Dialog(app, S, c); } },
          { label: 'Above Average', checked: cur && cur.dyn === 'aboveAverage', action: function () { close(); S.set(off, { dyn: 'aboveAverage' }); } },
          { label: 'Below Average', checked: cur && cur.dyn === 'belowAverage', action: function () { close(); S.set(off, { dyn: 'belowAverage' }); } },
          { sep: true }, { label: 'Custom Filter…', action: function () { close(); UI.customFilterDialog(app, S, c, kind); } }];
      }
      if (kind === 'date') {
        const dyn = function (k, label) { return { label: label, checked: cur && cur.dyn === k, action: function () { close(); S.set(off, { dyn: k }); } }; };
        const L = {}; TB.DYN_LABELS.forEach(function (x) { L[x[0]] = x[1]; });
        const items = [{ label: 'Equals…', action: cd('eq') }, { label: 'Before…', action: cd('lt') }, { label: 'After…', action: cd('gt') },
          { label: 'Between…', action: function () { close(); UI.customFilterDialog(app, S, c, kind, { cond: { op: 'ge', v: '' }, cond2: { op: 'le', v: '' }, join: 'and' }); } }, { sep: true }];
        [['tomorrow', 'today', 'yesterday'], ['nextWeek', 'thisWeek', 'lastWeek'], ['nextMonth', 'thisMonth', 'lastMonth'], ['nextQuarter', 'thisQuarter', 'lastQuarter'], ['nextYear', 'thisYear', 'lastYear']].forEach(function (grp) {
          grp.forEach(function (k) { items.push(dyn(k, L[k])); });
          items.push({ sep: true });
        });
        items.push(dyn('yearToDate', 'Year to Date'));
        items.push({ label: 'All Dates in the Period', submenu: ['Q1', 'Q2', 'Q3', 'Q4'].map(function (q) { return dyn(q, 'Quarter ' + q[1]); }).concat([{ sep: true }], OX.MONTHS.map(function (m, i) { return dyn('M' + (i + 1), m); })) });
        items.push({ sep: true }, { label: 'Custom Filter…', action: function () { close(); UI.customFilterDialog(app, S, c, kind); } });
        return items;
      }
      return [{ label: 'Equals…', action: cd('eq') }, { label: 'Does Not Equal…', action: cd('ne') }, { sep: true },
        { label: 'Begins With…', action: cd('begins') }, { label: 'Ends With…', action: cd('ends') }, { sep: true },
        { label: 'Contains…', action: cd('contains') }, { label: 'Does Not Contain…', action: cd('notContains') }, { sep: true },
        { label: 'Custom Filter…', action: function () { close(); UI.customFilterDialog(app, S, c, kind); } }];
    };
    const kindLabel = kind === 'number' ? 'Number Filters' : kind === 'date' ? 'Date Filters' : 'Text Filters';
    box.appendChild(btn(kindLabel, function (b) { sub(b, condItems()); }, { sub: true, checked: cur && (cur.cond || cur.dyn || cur.top) }));
    const search = h('input', { type: 'search', placeholder: 'Search', 'aria-label': 'Search values' });
    // The value list draws only the rows in view (a column of 35,000 different values made 35,000 checkboxes,
    // seconds to lay out); which values are ticked lives in `checked`.
    const ROW_H = 22, VIEW_H = 220, SPARE = 8;
    const curSet = cur && cur.values ? Ops.filterValueSet(cur.values) : null;
    const checked = vals.map(function (v) { return !curSet || curSet.has(v); });
    const lower = vals.map(function (v) { return v.toLowerCase(); });
    let shown = vals.map(function (_v, i) { return i; });
    const list = h('div.filter-list', { role: 'group', 'aria-label': 'Values' });
    const all = h('input', { type: 'checkbox' });
    list.appendChild(h('label.check', all, ' (Select All)'));
    const vp = h('div.filter-vp');
    const pad = h('div.filter-pad');
    vp.appendChild(pad);
    list.appendChild(vp);
    const rowEls = [];
    const draw = function () {
      vp.style.height = Math.min(VIEW_H, shown.length * ROW_H) + 'px';
      pad.style.height = shown.length * ROW_H + 'px';
      const first = Math.max(0, Math.floor(vp.scrollTop / ROW_H) - SPARE);
      const last = Math.min(shown.length, Math.ceil((vp.scrollTop + VIEW_H) / ROW_H) + SPARE);
      let k = 0;
      for (let j = first; j < last; j++, k++) {
        const i = shown[j];
        let row = rowEls[k];
        if (!row) {
          const cb = h('input', { type: 'checkbox' });
          row = { el: h('label.check.filter-row', cb, h('span.filter-val'), h('span.filter-count')), cb: cb };
          cb.addEventListener('change', function () { checked[+cb.dataset.i] = cb.checked; syncAll(); });
          rowEls.push(row);
          vp.appendChild(row.el);
        }
        const v = vals[i];
        row.el.style.display = '';
        row.el.style.top = j * ROW_H + 'px';
        row.cb.dataset.i = String(i);
        row.cb.dataset.v = v;
        row.cb.checked = checked[i];
        row.el.children[1].textContent = v === '' ? '(Blanks)' : v;
        row.el.children[2].textContent = String(counts.get(v));
      }
      for (; k < rowEls.length; k++) rowEls[k].el.style.display = 'none';
    };
    const syncAll = function () {
      let on = 0;
      for (let j = 0; j < shown.length; j++) if (checked[shown[j]]) on++;
      all.checked = shown.length > 0 && on === shown.length;
      all.indeterminate = on > 0 && on < shown.length;
    };
    vp.addEventListener('scroll', draw, { passive: true });
    all.addEventListener('change', function () { for (let j = 0; j < shown.length; j++) checked[shown[j]] = all.checked; all.indeterminate = false; draw(); });
    search.addEventListener('input', function () {
      const q = search.value.toLowerCase();
      shown = [];
      for (let i = 0; i < vals.length; i++) {
        const show = lower[i].indexOf(q) >= 0;
        if (show) shown.push(i);
        if (q) checked[i] = show;
      }
      vp.scrollTop = 0;
      draw(); syncAll();
    });
    draw(); syncAll();
    const ok = h('button.btn.primary', { type: 'button' }, 'OK');
    const cancel = h('button.btn', { type: 'button' }, 'Cancel');
    box.appendChild(h('div.menu-sep'));
    box.appendChild(search); box.appendChild(list);
    box.appendChild(h('div.btn-row.right', cancel, ok));
    cancel.addEventListener('click', close);
    ok.addEventListener('click', function () {
      const chosen = vals.filter(function (_v, i) { return checked[i]; });
      close();
      if (chosen.length === vals.length && !search.value) { if (cur && cur.values) S.set(off, null); return; }
      S.set(off, { values: chosen });
      announce(chosen.length + ' of ' + vals.length + ' values shown');
    });
    box.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { e.stopPropagation(); close(); return; }
      if (e.key === 'Enter' && e.target.tagName !== 'BUTTON') { e.preventDefault(); e.stopPropagation(); ok.click(); return; }
      e.stopPropagation();
    });
    OX.Menu.open([{ element: box }], x, y);
    setTimeout(function () { search.focus(); }, 10);
  };

  // ---------- totals row picker ----------
  UI.totalsMenu = function (app, r, c, x, y) {
    const sh = sheetOf(app), t = TB.at(sh, r, c);
    if (!t || !t.totalsRow || r !== t.ref.r2) return;
    const idx = c - t.ref.c1, col = t.columns[idx];
    const items = TB.TOTAL_LABELS.map(function (x2) {
      return { label: x2[1], checked: (col.totalsFn || 'none') === x2[0], action: function () { run(app, function () { TB.setTotalsFn(app.wb, sh, TB.byId(sh, t.id), idx, x2[0]); }); announce('Total: ' + x2[1]); } };
    });
    items.push({ sep: true }, { label: 'More Functions…', action: function () { app.cmd('insertFunction'); } });
    OX.Menu.open(items, x, y);
  };

  // ---------- grid: filter buttons, totals dropdown, hit testing ----------
  function headerButtonCell(sh, r, c) {
    const t = TB.at(sh, r, c);
    return t && t.headerRow && t.showFilterButton !== false && r === t.ref.r1 ? t : null;
  }
  OX.cellIndicators.push(function (ctx, sh, r, c, rect, grid) {
    if (!sh.tables || !sh.tables.length) return;
    const t = headerButtonCell(sh, r, c);
    if (t) { grid.drawDropButton(rect.x + rect.w - 17, rect.y + rect.h - 17, 16, !!(t.filters && t.filters[c - t.ref.c1])); return; }
    const a = grid.sel && grid.sel.active;
    if (a && a.r === r && a.c === c) {
      const tt = TB.at(sh, r, c);
      if (tt && tt.totalsRow && r === tt.ref.r2) grid.drawDropButton(rect.x + rect.w + 1, rect.y + rect.h - 17, 16, false);
    }
  });
  function bindGrid(app) {
    const grid = app.grid, sc = grid.scroller;
    if (!sc || sc._tablesBound) return;
    sc._tablesBound = true;
    sc.addEventListener('mousedown', function (e) {
      if (e.button !== 0 || !app.sheet.tables || !app.sheet.tables.length) return;
      const p = grid.localXY(e);
      const hh = grid.hit(p.x, p.y);
      if (hh.area !== 'cell') return;
      const right = grid.screenX(hh.c) + grid.colAxis.sizeOf(hh.c), bottom = grid.screenY(hh.r) + grid.rowAxis.sizeOf(hh.r);
      if (headerButtonCell(app.sheet, hh.r, hh.c) && p.x >= right - 18 && p.y >= bottom - 18) {
        e.preventDefault(); e.stopImmediatePropagation();
        if (app.editor.active && !app.editor.commit()) return;
        UI.filterMenu(app, hh.c, e.clientX, e.clientY, hh.r);
        return;
      }
      // totals dropdown sits just right of the active totals cell
      const a = app.sel.active;
      const tt = TB.at(app.sheet, a.r, a.c);
      if (tt && tt.totalsRow && a.r === tt.ref.r2) {
        const ar = grid.screenX(a.c) + grid.colAxis.sizeOf(a.c), ab = grid.screenY(a.r) + grid.rowAxis.sizeOf(a.r);
        if (p.x > ar && p.x <= ar + 18 && p.y >= ab - 18 && p.y <= ab) { e.preventDefault(); e.stopImmediatePropagation(); UI.totalsMenu(app, a.r, a.c, e.clientX, e.clientY); }
      }
    }, true);
  }

  // ---------- feedback chip (AutoCorrect options) ----------
  let chipEl = null, chipTimer = null;
  function hideChip() { if (chipEl) { chipEl.remove(); chipEl = null; } clearTimeout(chipTimer); }
  function showChip(app, r, c, text, actions) {
    hideChip();
    const rc = app.grid.cellRectScreen(r, c, r, c), b = app.gridHost.getBoundingClientRect();
    chipEl = h('div.tbl-chip', { role: 'status' }, h('span.tbl-chip-text', text));
    actions.forEach(function (a) {
      const bt = h('button.tbl-chip-btn', { type: 'button' }, a[0]);
      bt.addEventListener('mousedown', function (e) { e.preventDefault(); });
      bt.addEventListener('click', function () { hideChip(); a[1](); app.focusGrid(); });
      chipEl.appendChild(bt);
    });
    document.body.appendChild(chipEl);
    chipEl.style.left = Math.min(window.innerWidth - chipEl.offsetWidth - 8, b.left + rc.x + rc.w + 6) + 'px';
    chipEl.style.top = Math.max(b.top, b.top + rc.y + rc.h + 4) + 'px';
    chipTimer = setTimeout(hideChip, 6000);
    chipEl._t = Date.now();
    announce(text + '. Press ' + mod() + 'Z to undo.');
  }
  UI.hideChip = hideChip;

  // ---------- typing hook: auto-expansion + calculated columns ----------
  let busy = false;
  function onChange(app, evt) {
    if (evt && (evt.label === 'undo' || evt.label === 'redo')) hideChip();
    if (busy || !evt || !evt.tx || evt.label !== 'Typing' || evt.tx.cells.size !== 1) return;
    let rec = null;
    evt.tx.cells.forEach(function (x) { rec = x; });
    const sh = rec.sheet;
    if (!sh.tables || !sh.tables.length || !app.wb.sheets.includes(sh)) return;
    const r = Math.floor(rec.key / 16384), c = rec.key % 16384;
    busy = true;
    try {
      let expanded = null, calc = false;
      if (OX.Settings.get('tables.autoExpand', true)) expanded = TB.autoExpand(app.wb, sh, r, c);
      if (OX.Settings.get('tables.calcColumns', true)) calc = TB.applyCalculatedColumn(app.wb, sh, r, c);
      if (calc) showChip(app, r, c, 'Filled the column with this formula', [['Undo', function () { app.undo(); }], ['Stop creating calculated columns', function () { OX.Settings.set('tables.calcColumns', false); }]]);
      else if (expanded) showChip(app, r, c, 'Table expanded', [['Undo', function () { app.undo(); }], ['Stop expanding tables', function () { OX.Settings.set('tables.autoExpand', false); }]]);
    } catch (e) { console.error(e); }
    finally { busy = false; }
  }

  // ---------- context menu ----------
  function tableMenuItems(app, t) {
    const cmd = function (id) { return function () { app.cmd(id); }; };
    return [
      { sep: true },
      { label: 'Table', submenu: [
        { label: 'Insert Table Rows Above', action: cmd('table.insertRowsAbove') },
        { label: 'Insert Table Columns to the Left', action: cmd('table.insertColsLeft') },
        { label: 'Delete Table Rows', action: cmd('table.deleteRows') },
        { label: 'Delete Table Columns', action: cmd('table.deleteCols') },
        { sep: true },
        { label: 'Select Table Column Data', action: cmd('table.selectColumn') },
        { label: 'Select Entire Table', action: cmd('table.selectTable') },
        { sep: true },
        { label: 'Totals Row', checked: !!t.totalsRow, action: cmd('table.totalRow') },
        { label: 'Rename Table…', action: cmd('table.rename') },
        { label: 'Resize Table…', action: cmd('table.resize') },
        { label: 'Convert to Range', action: cmd('table.convert') }
      ] }
    ];
  }

  // ---------- commands ----------
  function inTable(app) { return !!UI.current(app); }
  function withTable(app, fn) { const t = UI.current(app); if (!t) { app.alert('Select a cell in a table first.'); return; } return fn(t, app.sheet, app.wb); }
  function register(app) {
    const R = OX.CommandRegistry;
    const reg = function (def) { R.register(Object.assign({ category: 'Table' }, def)); };
    reg({ id: 'table.create', label: 'Insert Table…', category: 'Insert', icon: 'table', shortcut: { mac: 'Mod+T', win: 'Ctrl+T' }, keywords: 'create table list object format as table ctrl+l structured', run: function (a) { UI.createDialog(a); } });
    reg({ id: 'table.formatAs', label: 'Format as Table…', category: 'Styles', icon: 'tableStyle', keywords: 'table style gallery banded rows create table design', run: function (a, arg) { if (typeof arg === 'string') { if (UI.current(a)) run(a, function () { TB.setOption(a.wb, a.sheet, UI.current(a), 'style', arg); }); else UI.createDialog(a, arg); } else UI.formatAsTable(a); } });
    TB.GALLERY.forEach(function (name) {
      reg({ id: 'table.style.' + name, label: 'Table Style: ' + TB.styleLabel(name), category: 'Table Design', keywords: 'format as table style ' + name.replace('TableStyle', '').toLowerCase(), run: function (a) { a.cmd('table.formatAs', name); } });
    });
    reg({ id: 'table.rename', label: 'Rename Table…', keywords: 'table name', enabled: inTable, run: function (a) { UI.renameDialog(a); } });
    reg({ id: 'table.resize', label: 'Resize Table…', icon: 'tableResize', keywords: 'table range extend shrink', enabled: inTable, run: function (a) { UI.resizeDialog(a); } });
    reg({ id: 'table.convert', label: 'Convert Table to Range', icon: 'tableConvert', keywords: 'convert to range remove table unlist normal range', enabled: inTable, run: function (a) { withTable(a, function (t, sh, wb) { OX.Dialogs.confirm('Do you want to convert the table to a normal range?', function () { run(a, function () { TB.convertToRange(wb, sh, t); }); announce('Converted ' + t.name + ' to a range'); }, 'Convert to Range', 'Yes'); }); } });
    reg({ id: 'table.removeDuplicates', label: 'Remove Duplicates from Table…', icon: 'dedupe', keywords: 'dedupe unique table', enabled: inTable, run: function (a) { UI.removeDuplicatesDialog(a); } });
    const opt = function (id, key, label, kw, setter) {
      reg({ id: id, label: label, keywords: kw, enabled: inTable, checked: function (a) { const t = UI.current(a); return !!(t && t[key]); },
        run: function (a) { withTable(a, function (t, sh, wb) { run(a, function () { if (setter) setter(wb, sh, t, !t[key]); else TB.setOption(wb, sh, t, key, !t[key]); }); }); } });
    };
    opt('table.headerRow', 'headerRow', 'Toggle Table Header Row', 'table style options header', TB.setHeaderRow);
    opt('table.totalRow', 'totalsRow', 'Toggle Table Total Row', 'table totals sum subtotal ctrl+shift+t', TB.setTotalsRow);
    opt('table.bandedRows', 'showBandedRows', 'Toggle Banded Rows', 'table stripes zebra');
    opt('table.bandedCols', 'showBandedColumns', 'Toggle Banded Columns', 'table stripes');
    opt('table.firstCol', 'showFirstColumn', 'Toggle Table First Column', 'table emphasis bold');
    opt('table.lastCol', 'showLastColumn', 'Toggle Table Last Column', 'table emphasis bold');
    opt('table.filterButton', 'showFilterButton', 'Toggle Table Filter Buttons', 'table autofilter dropdown arrows');
    reg({ id: 'table.clearFilters', label: 'Clear Table Filters', keywords: 'table filter show all', enabled: inTable, run: function (a) { withTable(a, function (t, sh, wb) { run(a, function () { TB.clearFilters(wb, sh, t); }); }); } });
    reg({ id: 'table.insertRowsAbove', label: 'Insert Table Rows Above', keywords: 'table add row', enabled: inTable, run: function (a) { withTable(a, function (t, sh, wb) { const g = a.range; run(a, function () { TB.insertRows(wb, sh, t, Math.max(g.r1, TB.dataRows(t).r1), Math.max(1, Math.min(g.r2, TB.dataRows(t).r2) - Math.max(g.r1, TB.dataRows(t).r1) + 1)); }); }); } });
    reg({ id: 'table.insertRowsBelow', label: 'Insert Table Row Below', keywords: 'table add row append', enabled: inTable, run: function (a) { withTable(a, function (t, sh, wb) { run(a, function () { TB.insertRows(wb, sh, t, Math.min(a.range.r2, TB.dataRows(t).r2) + 1, 1); }); }); } });
    reg({ id: 'table.insertColsLeft', label: 'Insert Table Columns to the Left', keywords: 'table add column', enabled: inTable, run: function (a) { withTable(a, function (t, sh, wb) { const g = a.range; run(a, function () { TB.insertCols(wb, sh, t, Math.max(g.c1, t.ref.c1), Math.min(g.c2, t.ref.c2) - Math.max(g.c1, t.ref.c1) + 1); }); }); } });
    reg({ id: 'table.deleteRows', label: 'Delete Table Rows', keywords: 'table remove row', enabled: inTable, run: function (a) { withTable(a, function (t, sh, wb) { const g = a.range; run(a, function () { TB.deleteRows(wb, sh, t, g.r1, g.r2); }); }); } });
    reg({ id: 'table.deleteCols', label: 'Delete Table Columns', keywords: 'table remove column', enabled: inTable, run: function (a) { withTable(a, function (t, sh, wb) { const g = a.range; run(a, function () { TB.deleteCols(wb, sh, t, g.c1, g.c2); }); }); } });
    reg({ id: 'table.selectColumn', label: 'Select Table Column Data', keywords: 'table select column', enabled: inTable, run: function (a) { withTable(a, function (t) { const d = TB.dataRows(t), c = a.sel.active.c; a.grid.selectRect({ r1: d.r1, c1: c, r2: d.r2, c2: c }, { r: d.r1, c: c }); }); } });
    reg({ id: 'table.selectTable', label: 'Select Entire Table', keywords: 'table select all', enabled: inTable, run: function (a) { withTable(a, function (t) { a.grid.selectRect(t.ref, { r: t.ref.r1, c: t.ref.c1 }); }); } });
    reg({ id: 'table.totalsFn', label: 'Change Total Row Function…', keywords: 'table totals sum average count', palette: false, run: function (a) { const ac = a.sel.active; const rc = a.grid.cellRectScreen(ac.r, ac.c, ac.r, ac.c), b = a.gridHost.getBoundingClientRect(); UI.totalsMenu(a, ac.r, ac.c, b.left + rc.x + rc.w, b.top + rc.y + rc.h); } });
    reg({ id: 'table.filterMenu', label: 'Open Column Filter Menu', keywords: 'filter dropdown alt+down', palette: false, run: function (a) { const ac = a.sel.active; const rc = a.grid.cellRectScreen(ac.r, ac.c, ac.r, ac.c), b = a.gridHost.getBoundingClientRect(); UI.filterMenu(a, ac.c, b.left + rc.x, b.top + rc.y + rc.h, ac.r); } });
    // existing commands that act on the table when the active cell is inside one
    const wrap = function (id, fn) {
      const cur = R.get(id);
      const orig = cur && cur.run;
      R.register({ id: id, run: function (a, arg) { const t = UI.current(a); if (t) return fn(a, t, arg); if (orig) return orig(a, arg); } });
    };
    wrap('filter', function (a, t) { run(a, function () { TB.setOption(a.wb, a.sheet, t, 'showFilterButton', !t.showFilterButton); }); });
    wrap('clearFilter', function (a, t) { run(a, function () { TB.clearFilters(a.wb, a.sheet, t); }); });
    wrap('reapplyFilter', function (a) { run(a, function () { a.wb.tx('Reapply', function () { Ops.applyFilter(a.wb, a.sheet); }); }); });
    wrap('sortAsc', function (a, t) { run(a, function () { TB.sort(a.wb, a.sheet, t, [{ col: a.sel.active.c, asc: true }]); }); });
    wrap('sortDesc', function (a, t) { run(a, function () { TB.sort(a.wb, a.sheet, t, [{ col: a.sel.active.c, asc: false }]); }); });
    wrap('customSort', function (a, t) {
      // the Sort dialog works on the selection: offer it the header + data body (never the totals row)
      const d = TB.dataRows(t), keep = a.sel.active;
      a.grid.selectRect({ r1: t.headerRow ? t.ref.r1 : d.r1, c1: t.ref.c1, r2: d.r2, c2: t.ref.c2 }, keep);
      OX.Dialogs.sort(a);
    });
    wrap('removeDuplicates', function (a) { UI.removeDuplicatesDialog(a); });
  }

  // ---------- ribbon ----------
  function nameBox(app) {
    const inp = h('input.tbl-name', { type: 'text', spellcheck: 'false', 'aria-label': 'Table Name' });
    const commit = function () {
      const t = UI.current(app);
      if (!t || inp.value === t.name) return;
      try { TB.rename(app.wb, app.sheet, t, inp.value); announce('Table renamed to ' + inp.value); }
      catch (e) { inp.value = t.name; app.alert(e.message); }
    };
    inp.addEventListener('keydown', function (e) {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); commit(); app.focusGrid(); }
      if (e.key === 'Escape') { const t = UI.current(app); inp.value = t ? t.name : ''; app.focusGrid(); }
    });
    inp.addEventListener('blur', commit);
    const sync = function () { const t = UI.current(app); if (document.activeElement !== inp) inp.value = t ? t.name : ''; };
    OX.events.on('selection', sync); OX.events.on('change', sync);
    sync();
    return h('div.tbl-namebox', h('label.tbl-name-label', 'Table Name:'), inp);
  }
  function inlineGallery(app) {
    const wrap = h('div.tbl-inline-gallery');
    const render = function () {
      wrap.innerHTML = '';
      const t = UI.current(app);
      ['TableStyleLight9', 'TableStyleMedium2', 'TableStyleMedium7', 'TableStyleMedium9', 'TableStyleDark2'].forEach(function (name) {
        const b = h('button.tbl-gallery-item.small', { type: 'button', title: TB.styleLabel(name), 'aria-label': TB.styleLabel(name), 'aria-pressed': t && t.style === name ? 'true' : 'false' }, swatch(name, 'small'));
        if (t && t.style === name) b.classList.add('on');
        b.addEventListener('mousedown', function (e) { e.preventDefault(); });
        b.addEventListener('click', function () { app.cmd('table.formatAs', name); });
        wrap.appendChild(b);
      });
      const more = h('button.tbl-gallery-more', { type: 'button', title: 'More table styles', 'aria-label': 'More table styles' }, '▾');
      more.addEventListener('mousedown', function (e) { e.preventDefault(); });
      more.addEventListener('click', function () { const r = wrap.getBoundingClientRect(); UI.formatAsTable(app, r.left, r.bottom + 2); });
      wrap.appendChild(more);
    };
    OX.events.on('change', render); OX.events.on('selection', function () { if (UI.current(app)) render(); });
    render();
    return wrap;
  }
  function ribbon(app) {
    const R = OX.Ribbon;
    // let ribbon groups host custom elements ({element: fn(app) -> Node})
    if (!R._tablesItemHook) {
      R._tablesItemHook = true;
      const origItem = R.item;
      R.item = function (a, it) { if (it && typeof it.element === 'function') return it.element(a); return origItem.call(R, a, it); };
      // put "Table" into Insert › Tables and "Format as Table" into Home › Styles, where Excel has them
      const origDefs = R.defs;
      R.defs = function (a) {
        const defs = origDefs.call(R, a);
        const ins = defs.find(function (t) { return t.id === 'insert'; });
        const g = ins && ins.groups.find(function (x) { return x.label === 'Tables'; });
        if (g && !g.items.some(function (i) { return i.cmd === 'table.create'; })) g.items.push({ big: true, icon: 'table', label: 'Table', cmd: 'table.create' });
        const home = defs.find(function (t) { return t.id === 'home'; });
        const st = home && home.groups.find(function (x) { return x.label === 'Styles'; });
        if (st && !st.items.some(function (i) { return i.cmd === 'table.formatAs'; })) {
          st.items.splice(1, 0, { big: true, icon: 'tableStyle', label: 'Format as Table', title: 'Format as Table', menu: function () { return [{ element: UI.gallery(a, function (name) { a.cmd('table.formatAs', name); }, UI.current(a) && UI.current(a).style) }]; } });
        }
        return defs;
      };
    }
    const chk = function (label, key, cmd) { return { check: label, cmd: cmd, get: function () { const t = UI.current(app); return !!(t && t[key]); } }; };
    R.registerTab({
      id: 'tableDesign', label: 'Table Design',
      contextual: function (a) { return !!UI.current(a); },
      groups: [
        { label: 'Properties', items: [{ element: nameBox }, { stack: [{ icon: 'tableResize', label: 'Resize Table', cmd: 'table.resize' }] }] },
        { label: 'Tools', items: [{ stack: [
          { icon: 'dedupe', label: 'Remove Duplicates', cmd: 'table.removeDuplicates' },
          { icon: 'tableConvert', label: 'Convert to Range', cmd: 'table.convert' },
          { icon: 'filter', label: 'Clear Filters', cmd: 'table.clearFilters' }
        ] }] },
        { label: 'Table Style Options', items: [
          { stack: [chk('Header Row', 'headerRow', 'table.headerRow'), chk('Total Row', 'totalsRow', 'table.totalRow'), chk('Banded Rows', 'showBandedRows', 'table.bandedRows')] },
          { stack: [chk('First Column', 'showFirstColumn', 'table.firstCol'), chk('Last Column', 'showLastColumn', 'table.lastCol'), chk('Banded Columns', 'showBandedColumns', 'table.bandedCols')] },
          { stack: [chk('Filter Button', 'showFilterButton', 'table.filterButton')] }
        ] },
        { label: 'Table Styles', items: [{ element: inlineGallery }] }
      ]
    }, { after: 'view' });
  }

  // ---------- init ----------
  OX.events.on('init', function (app) {
    register(app);
    ribbon(app);
    OX.events.on('change', function (evt) { onChange(app, evt); });
    OX.events.on('selection', function () { if (chipEl && Date.now() - chipEl._t > 1500) hideChip(); });
    // context menu: add Table items when right-clicking inside a table
    const origCtx = app.openContextMenu;
    app.openContextMenu = function (area, x, y) {
      const t = area === 'cell' ? UI.current(app) : null;
      if (!t) return origCtx.call(app, area, x, y);
      const mo = OX.Menu.open;
      OX.Menu.open = function (items, xx, yy, o) { OX.Menu.open = mo; return mo.call(OX.Menu, items.concat(tableMenuItems(app, t)), xx, yy, o); };
      try { return origCtx.call(app, area, x, y); } finally { OX.Menu.open = mo; }
    };
    // keyboard: Ctrl/Cmd+T and Ctrl/Cmd+L create a table; Alt+Down opens a table header/totals dropdown
    document.addEventListener('keydown', function (e) {
      if (e.target !== app.keysink || (app.editor && app.editor.active)) return;
      const m = e.ctrlKey || e.metaKey;
      // Ctrl+T / Ctrl+L (create a table): in the keymap (keymap.ts)
      if (e.altKey && !m && e.key === 'ArrowDown') {
        const a = app.sel.active, sh = app.sheet;
        const t = TB.at(sh, a.r, a.c);
        if (t && t.totalsRow && a.r === t.ref.r2) { e.preventDefault(); e.stopImmediatePropagation(); app.cmd('table.totalsFn'); return; }
        if ((t && headerButtonCell(sh, a.r, a.c)) || (sh.autoFilter && a.r === sh.autoFilter.r1 && a.c >= sh.autoFilter.c1 && a.c <= sh.autoFilter.c2)) {
          e.preventDefault(); e.stopImmediatePropagation(); app.cmd('table.filterMenu');
        }
      }
      if (m && e.shiftKey && !e.altKey && e.code === 'KeyT' && !OX.isMac && UI.current(app)) { e.preventDefault(); e.stopImmediatePropagation(); app.cmd('table.totalRow'); }
    }, true);
    const tryBind = function () { if (app.grid && app.grid.scroller) bindGrid(app); else setTimeout(tryBind, 50); };
    tryBind();
  });
})(globalThis.OX = globalThis.OX || {});
