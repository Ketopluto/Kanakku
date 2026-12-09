/* Data tools UI: Flash Fill (Ctrl/Cmd+E) with preview, Advanced Filter, data cleanup (trim, clean, change case,
 * remove blank rows, text -> numbers) and Split Column (delimited / fixed width with live preview). */
(function (OX) {
  'use strict';
  const FF = OX.FlashFill, DT = OX.DataTools, Ops = OX.Ops;
  const h = function () { return OX.h.apply(null, arguments); };
  const UI = OX.DataToolsUI = {};
  const P = function (d) { return '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">' + d + '</svg>'; };
  const ICONS = OX.ICONS || (OX.ICONS = {});
  ICONS.flashFill = P('<rect x="1.5" y="2.5" width="5" height="11" fill="none" stroke="currentColor" stroke-width="1.1"/><path d="M1.5 6h5M1.5 9.5h5" stroke="currentColor" stroke-width=".8"/><path d="M11.5 1.5L8.5 8h2.5l-1.5 6.5 4.5-8h-2.7l1.7-5z" fill="currentColor"/>');
  ICONS.advFilter = P('<path d="M1.5 2.5h10l-4 4.6v4.4l-2 1.5V7.1z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M11 10h4M11 12.5h4M13 8v6.5" stroke="currentColor" stroke-width="1.1"/>');
  // an eraser: Clean takes out characters that don't print
  ICONS.cleanText = P('<path d="M9.5 2.5 L13.5 6.5 L7 13 H3.8 L2.5 11.7 Z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M6 6 L10 10" stroke="currentColor" stroke-width="1.2"/><path d="M8 13.5 H14" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>');
  ICONS.trim = P('<path d="M2 8h12M5 5L2 8l3 3M11 5l3 3-3 3" fill="none" stroke="currentColor" stroke-width="1.3"/>');
  ICONS.changeCase = P('<text x="0.5" y="12" font-size="9" font-family="sans-serif" font-weight="700" fill="currentColor">Aa</text>');
  ICONS.toNumber = P('<text x="0.5" y="11" font-size="7" font-family="sans-serif" fill="currentColor">"1"</text><path d="M9 8h5M12 6l2 2-2 2" fill="none" stroke="currentColor" stroke-width="1.1"/>');
  ICONS.blankRows = P('<rect x="2" y="2.5" width="12" height="3" fill="currentColor" opacity=".6"/><rect x="2" y="6.5" width="12" height="3" fill="none" stroke="currentColor" stroke-dasharray="1.5 1"/><rect x="2" y="10.5" width="12" height="3" fill="currentColor" opacity=".6"/>');
  function announce(t) { if (OX.announce) OX.announce(t); }
  function targetRect(app) {
    const r = app.range, sh = app.sheet;
    if (r.r1 === r.r2 && r.c1 === r.c2) return Ops.currentRegion(sh, r.r1, r.c1);
    if (Ops.isFullCols(r) || Ops.isFullRows(r)) return Ops.clipToUsed(sh, r);
    return { r1: r.r1, c1: r.c1, r2: r.r2, c2: r.c2 };
  }

  // ---------- Flash Fill ----------
  UI.flashFill = function (app) {
    const sh = app.sheet, a = app.sel.active;
    const plan = FF.plan(sh, a.r, a.c);
    if (plan.error) { app.alert(plan.error, 'Flash Fill'); return; }
    const tbl = h('table.ff-preview');
    tbl.appendChild(h('thead', h('tr', h('th', 'Row'), h('th', 'From'), h('th', 'Result'))));
    const body = h('tbody');
    plan.rows.slice(0, 8).forEach(function (x) {
      body.appendChild(h('tr', h('td.num', String(x.r + 1)), h('td', x.inputs.filter(function (v) { return v !== null; }).join(' · ')), h('td.ff-out', x.value)));
    });
    tbl.appendChild(body);
    const more = plan.rows.length > 8 ? h('div.hint', '…and ' + (plan.rows.length - 8) + ' more') : null;
    OX.Dialogs.dialog({ title: 'Flash Fill', width: 520, body: [
      h('div.msg', 'Pattern: ' + plan.describe), tbl, more,
      h('div.hint', 'Learned from ' + plan.examples.length + ' example' + (plan.examples.length > 1 ? 's' : '') + '. Add another example and run Flash Fill again if a result looks wrong.')
    ], buttons: [{ label: 'Cancel' }, { label: 'Fill ' + plan.rows.length + ' cell' + (plan.rows.length > 1 ? 's' : ''), primary: true, action: function () {
      app.run(function () { FF.fill(app.wb, sh, plan); });
      const rr = plan.rows;
      app.grid.selectRect({ r1: rr[0].r, c1: plan.col, r2: rr[rr.length - 1].r, c2: plan.col }, app.sel.active);
      announce('Flash Fill changed ' + rr.length + ' cells');
    } }] });
  };

  // ---------- Advanced Filter ----------
  function rangeOf(text, app) {
    const s = String(text || '').trim().replace(/^=/, '');
    if (!s) return null;
    const m = /^(?:'?([^!']+)'?!)?(.+)$/.exec(s);
    const sheet = m[1] ? app.wb.getSheet(m[1]) : app.sheet;
    const g = OX.parseRange(m[2].replace(/\$/g, ''));
    if (!g || !sheet) return null;
    return { sheet: sheet, rect: g };
  }
  UI.advancedFilter = function (app) {
    const sh = app.sheet;
    const list = targetRect(app);
    const abs = function (g) { return '$' + OX.rangeAddr(g.r1, g.c1, g.r2, g.c2).replace(/([A-Z]+)(\d+)/g, '$1$$$2').replace(/:/, ':$'); };
    const inPlace = h('input', { type: 'radio', name: 'af-act', checked: true }), copy = h('input', { type: 'radio', name: 'af-act' });
    const listIn = h('input', { type: 'text', value: abs(list), spellcheck: 'false', 'aria-label': 'List range' });
    const critIn = h('input', { type: 'text', spellcheck: 'false', 'aria-label': 'Criteria range', placeholder: 'e.g. $H$1:$I$2' });
    const copyIn = h('input', { type: 'text', spellcheck: 'false', 'aria-label': 'Copy to', disabled: true });
    const uniq = h('input', { type: 'checkbox' });
    const err = h('div.tbl-err', { role: 'alert' });
    const sync = function () { copyIn.disabled = !copy.checked; };
    inPlace.addEventListener('change', sync); copy.addEventListener('change', sync);
    const f = function (label, input) { return h('label.field', h('span.field-label', label), input); };
    OX.Dialogs.dialog({ title: 'Advanced Filter', width: 400, body: [
      h('fieldset', h('legend', 'Action'), h('label.check', inPlace, ' Filter the list, in place'), h('label.check', copy, ' Copy to another location')),
      f('List range', listIn), f('Criteria range', critIn), f('Copy to', copyIn), h('label.check', uniq, ' Unique records only'),
      h('div.hint', 'Criteria: the first row repeats column headings; conditions in one row must all match (AND), separate rows are alternatives (OR). Use >, <, <>, = and wildcards * ?.'), err
    ], buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
      const L = rangeOf(listIn.value, app);
      if (!L) { err.textContent = 'The list range isn\'t valid.'; return false; }
      const C = critIn.value.trim() ? rangeOf(critIn.value, app) : null;
      if (critIn.value.trim() && !C) { err.textContent = 'The criteria range isn\'t valid.'; return false; }
      let dest = null;
      if (copy.checked) {
        const D = rangeOf(copyIn.value, app);
        if (!D) { err.textContent = 'Enter where to copy the results.'; return false; }
        dest = { sheet: D.sheet, r: D.rect.r1, c: D.rect.c1 };
      }
      let n = 0;
      try { n = DT.advancedFilter(app.wb, L.sheet, { list: L.rect, critSheet: C ? C.sheet : null, crit: C ? C.rect : null, unique: uniq.checked, copyTo: dest }); }
      catch (e) { err.textContent = e.message; return false; }
      announce(n + ' record' + (n === 1 ? '' : 's') + ' found');
      app.toast(n + ' of ' + (L.rect.r2 - L.rect.r1) + ' records ' + (dest ? 'copied' : 'shown') + '.');
    } }] });
    void sh;
  };

  // ---------- Split column (Text to Columns with preview) ----------
  UI.splitColumn = function (app) {
    const sh = app.sheet;
    let r = app.range;
    if (r.c1 !== r.c2) { app.alert('Select a single column of data to split.', 'Split Column'); return; }
    if (r.r1 === r.r2) { const g = Ops.currentRegion(sh, r.r1, r.c1); r = { r1: g.r1, c1: r.c1, r2: g.r2, c2: r.c1 }; }
    if (Ops.isFullCols(r)) r = Ops.clipToUsed(sh, r);
    const samples = [];
    for (let rr = r.r1; rr <= r.r2 && samples.length < 8; rr++) { const v = sh.getValue(rr, r.c1); if (v !== null) samples.push(Ops.displayText(sh, rr, r.c1)); }
    const mode = h('select', { 'aria-label': 'Split mode' }, h('option', { value: 'delimited' }, 'Delimited — characters such as commas or tabs separate fields'), h('option', { value: 'fixed' }, 'Fixed width — fields are aligned in columns'));
    const dl = {};
    const dbox = h('div.split-delims');
    [['\t', 'Tab'], [';', 'Semicolon'], [',', 'Comma'], [' ', 'Space']].forEach(function (d) { dl[d[0]] = h('input', { type: 'checkbox', checked: d[0] === (samples.join('').indexOf('\t') >= 0 ? '\t' : samples.join('').indexOf(';') >= 0 ? ';' : ',') }); dbox.appendChild(h('label.check', dl[d[0]], ' ' + d[1])); });
    const other = h('input', { type: 'text', maxlength: 3, style: { width: '44px' }, 'aria-label': 'Other delimiter' });
    dbox.appendChild(h('label.check', 'Other: ', other));
    const consec = h('input', { type: 'checkbox' });
    const qual = h('select', { 'aria-label': 'Text qualifier' }, h('option', { value: '"' }, '"'), h('option', { value: "'" }, "'"), h('option', { value: '' }, '{none}'));
    const widths = h('input', { type: 'text', placeholder: 'e.g. 3, 8, 12', 'aria-label': 'Break positions' });
    const dest = h('input', { type: 'text', value: '$' + OX.colToName(r.c1) + '$' + (r.r1 + 1), 'aria-label': 'Destination' });
    const delimArea = h('div', dbox, h('div.btn-row', h('label.check', consec, ' Treat consecutive delimiters as one'), h('label.check', 'Text qualifier ', qual)));
    const fixedArea = h('div', h('label.field', h('span.field-label', 'Break after character positions'), widths));
    const preview = h('div.split-preview', { 'aria-live': 'polite' });
    const opts = function () {
      let ds = Object.keys(dl).filter(function (k) { return dl[k].checked; }).join('') + other.value;
      return { mode: mode.value, delims: ds || ',', consecutive: consec.checked, qualifier: qual.value || null, widths: widths.value.split(/[ ,;]+/).map(Number).filter(function (n) { return n > 0; }) };
    };
    const render = function () {
      delimArea.hidden = mode.value !== 'delimited'; fixedArea.hidden = mode.value !== 'fixed';
      const o = opts();
      const rows = samples.map(function (s) { return DT.split(s, o); });
      const n = Math.max.apply(null, rows.map(function (x) { return x.length; }).concat([1]));
      const t = h('table.ff-preview');
      t.appendChild(h('thead', h('tr', Array.from({ length: n }, function (_, i) { return h('th', 'Column ' + (i + 1)); }))));
      const b = h('tbody');
      rows.forEach(function (x) { b.appendChild(h('tr', Array.from({ length: n }, function (_, i) { return h('td', x[i] === undefined ? '' : x[i]); }))); });
      t.appendChild(b);
      preview.innerHTML = '';
      preview.appendChild(t);
    };
    [mode, other, consec, qual, widths].forEach(function (el) { el.addEventListener('input', render); el.addEventListener('change', render); });
    Object.keys(dl).forEach(function (k) { dl[k].addEventListener('change', render); });
    render();
    OX.Dialogs.dialog({ title: 'Split Column — Text to Columns', width: 600, body: [mode, delimArea, fixedArea, h('div.field-label', 'Data preview'), preview, h('label.field', h('span.field-label', 'Destination'), dest)],
      buttons: [{ label: 'Cancel' }, { label: 'Finish', primary: true, action: function () {
        const d = OX.parseAddr(dest.value.replace(/\$/g, '').replace(/^.*!/, '').trim());
        if (!d) { app.alert('The destination isn\'t valid.'); return false; }
        app.run(function () { DT.splitColumn(app.wb, sh, r, opts(), { r: d.r, c: d.c }); });
      } }] });
  };

  // ---------- commands, ribbon, keys ----------
  function cleanup(app, kind, label) {
    const g = targetRect(app);
    let n = 0;
    app.run(function () { n = kind === 'numbers' ? DT.textToNumbers(app.wb, app.sheet, g) : kind === 'blank' ? DT.removeBlankRows(app.wb, app.sheet, g) : DT.transform(app.wb, app.sheet, g, kind); });
    const msg = label + ': ' + n + (kind === 'blank' ? ' blank row' : ' cell') + (n === 1 ? '' : 's') + ' changed';
    announce(msg);
    app.toast(msg + '.');
  }
  OX.events.on('init', function (app) {
    const R = OX.CommandRegistry;
    const reg = function (d) { R.register(Object.assign({ category: 'Data Tools' }, d)); };
    reg({ id: 'data.flashFill', label: 'Flash Fill', icon: 'flashFill', shortcut: { mac: 'Mod+E', win: 'Ctrl+E' }, keywords: 'autofill pattern examples extract split combine names', run: function (a) { UI.flashFill(a); } });
    reg({ id: 'data.advancedFilter', label: 'Advanced Filter…', icon: 'advFilter', keywords: 'criteria range unique records copy to another location extract', run: function (a) { UI.advancedFilter(a); } });
    reg({ id: 'data.showAll', label: 'Clear Advanced Filter', keywords: 'show all data advanced filter', run: function (a) { a.run(function () { DT.clearAdvanced(a.wb, a.sheet); }); } });
    reg({ id: 'data.trim', label: 'Trim Spaces', icon: 'trim', keywords: 'clean whitespace extra spaces trim', run: function (a) { cleanup(a, 'trim', 'Trim Spaces'); } });
    reg({ id: 'data.clean', label: 'Clean Non-printing Characters', keywords: 'clean control characters line breaks', run: function (a) { cleanup(a, 'clean', 'Clean'); } });
    reg({ id: 'data.upper', label: 'Change Case: UPPERCASE', icon: 'changeCase', keywords: 'capitalize caps upper', run: function (a) { cleanup(a, 'upper', 'UPPERCASE'); } });
    reg({ id: 'data.lower', label: 'Change Case: lowercase', keywords: 'lower small letters', run: function (a) { cleanup(a, 'lower', 'lowercase'); } });
    reg({ id: 'data.proper', label: 'Change Case: Proper Case', keywords: 'title case capitalize each word', run: function (a) { cleanup(a, 'proper', 'Proper Case'); } });
    reg({ id: 'data.sentence', label: 'Change Case: Sentence case', keywords: 'sentence capitalize first letter', run: function (a) { cleanup(a, 'sentence', 'Sentence case'); } });
    reg({ id: 'data.removeBlankRows', label: 'Remove Blank Rows', icon: 'blankRows', keywords: 'delete empty rows compact', run: function (a) { cleanup(a, 'blank', 'Remove Blank Rows'); } });
    reg({ id: 'data.textToNumbers', label: 'Convert Text to Numbers', icon: 'toNumber', keywords: 'numbers stored as text convert value', run: function (a) { cleanup(a, 'numbers', 'Convert to Number'); } });
    reg({ id: 'textToColumns', label: 'Split Column (Text to Columns)…', keywords: 'split delimiter fixed width text to columns parse', run: function (a) { UI.splitColumn(a); } });
    const RB = OX.Ribbon;
    const origDefs = RB.defs;
    RB.defs = function (a) {
      const defs = origDefs.call(RB, a);
      const data = defs.find(function (t) { return t.id === 'data'; });
      if (data) {
        const sf = data.groups.find(function (g) { return g.label === 'Sort & Filter'; });
        if (sf && !sf.items.some(function (i) { return i.cmd === 'data.advancedFilter'; })) sf.items.push({ stack: [{ icon: 'advFilter', label: 'Advanced', cmd: 'data.advancedFilter' }] });
        const tools = data.groups.find(function (g) { return g.label === 'Data Tools'; });
        if (tools && !tools.items.some(function (i) { return i.cmd === 'data.flashFill'; })) tools.items.splice(1, 0, { big: true, icon: 'flashFill', label: 'Flash Fill', cmd: 'data.flashFill' });
        if (!data.groups.some(function (g) { return g.label === 'Data Cleanup'; })) {
          const idx = data.groups.indexOf(tools);
          data.groups.splice(idx >= 0 ? idx + 1 : data.groups.length, 0, { label: 'Data Cleanup', items: [
            { stack: [{ icon: 'trim', label: 'Trim Spaces', cmd: 'data.trim' }, { icon: 'cleanText', label: 'Clean', cmd: 'data.clean' }, { icon: 'toNumber', label: 'Text to Numbers', cmd: 'data.textToNumbers' }] },
            { stack: [{ icon: 'changeCase', label: 'Change Case', menu: function () { return [
              { label: 'UPPERCASE', action: function () { a.cmd('data.upper'); } }, { label: 'lowercase', action: function () { a.cmd('data.lower'); } },
              { label: 'Proper Case', action: function () { a.cmd('data.proper'); } }, { label: 'Sentence case', action: function () { a.cmd('data.sentence'); } }]; } },
            { icon: 'blankRows', label: 'Remove Blank Rows', cmd: 'data.removeBlankRows' }] }
          ] });
        }
      }
      return defs;
    };
    // clearing filters also clears an in-place advanced filter
    const cf = R.get('clearFilter'), orig = cf && cf.run;
    R.register({ id: 'clearFilter', run: function (a, arg) { if (a.sheet.advFilter) DT.clearAdvanced(a.wb, a.sheet); if (orig) orig(a, arg); } });
    // keyboard shortcut: in the keymap (keymap.ts)
  });
})(globalThis.OX = globalThis.OX || {});
