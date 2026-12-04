/* Modal dialogs. */
(function (OX) {
  'use strict';
  const Ops = OX.Ops;

  // tiny DOM helper: h('div.cls', {attr}, children...)
  function h(tag, attrs) {
    const m = /^([a-z0-9]+)((?:\.[\w-]+)*)$/i.exec(tag);
    const el = document.createElement(m ? m[1] : tag);
    if (m && m[2]) el.className = m[2].slice(1).replace(/\./g, ' ');
    let kids = Array.prototype.slice.call(arguments, 2);
    if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) { kids.unshift(attrs); attrs = null; }
    if (attrs) for (const k in attrs) {
      const v = attrs[k];
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k === 'value') el.value = v;
      else if (k === 'checked') el.checked = !!v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    const add = function (c) {
      if (c === null || c === undefined || c === false) return;
      if (Array.isArray(c)) { c.forEach(add); return; }
      el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
    };
    kids.forEach(add);
    return el;
  }
  OX.h = h;

  let openCount = 0;
  /** Generic modal. opts: {title, body, buttons:[{label, primary, action(close)->false keeps open}], width, onClose, modeless} */
  function dialog(opts) {
    const app = OX.app;
    const backdrop = h('div.dialog-backdrop' + (opts.modeless ? '.modeless' : ''));
    const box = h('div.dialog', { role: 'dialog', 'aria-modal': opts.modeless ? 'false' : 'true', 'aria-label': opts.title, tabindex: '-1' });
    if (opts.width) box.style.width = opts.width + 'px';
    const head = h('div.dialog-head', h('span.dialog-title', opts.title), h('button.dialog-x', { type: 'button', title: 'Close', 'aria-label': 'Close' }, '×'));
    const body = h('div.dialog-body', opts.body);
    const foot = h('div.dialog-foot');
    let closed = false;
    const close = function () {
      if (closed) return;
      closed = true;
      backdrop.remove();
      openCount--;
      if (opts.onClose) opts.onClose();
      if (app && openCount === 0 && !(app.editor && app.editor.active)) app.focusGrid();
    };
    (opts.buttons || [{ label: 'OK', primary: true }]).forEach(function (b) {
      const btn = h('button.btn' + (b.primary ? '.primary' : ''), { type: 'button' }, b.label);
      btn.addEventListener('click', function () {
        let keep = false;
        if (b.action) { try { keep = b.action(close) === false; } catch (e) { console.error(e); OX.Dialogs.alert(e.message || String(e)); keep = true; } }
        if (!keep) close();
      });
      if (b.left) btn.classList.add('left');
      foot.appendChild(btn);
    });
    head.querySelector('.dialog-x').addEventListener('click', close);
    box.appendChild(head); box.appendChild(body); box.appendChild(foot);
    backdrop.appendChild(box);
    document.body.appendChild(backdrop);
    openCount++;
    // drag by header
    head.addEventListener('mousedown', function (e) {
      if (e.target.closest('.dialog-x')) return;
      const r = box.getBoundingClientRect();
      const ox = e.clientX - r.left, oy = e.clientY - r.top;
      box.style.position = 'fixed'; box.style.margin = '0';
      const mv = function (ev) { box.style.left = Math.max(0, ev.clientX - ox) + 'px'; box.style.top = Math.max(0, ev.clientY - oy) + 'px'; };
      const up = function () { window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up); };
      window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
    });
    box.addEventListener('keydown', function (e) {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); close(); }
      else if (e.key === 'Enter' && !e.shiftKey && e.target.tagName !== 'TEXTAREA' && !(e.target.tagName === 'BUTTON' && !e.target.classList.contains('primary'))) {
        const p = foot.querySelector('.btn.primary');
        if (p) { e.preventDefault(); p.click(); }
      } else if (e.key === 'Tab') {
        // focus trap
        const f = Array.from(box.querySelectorAll('input,select,textarea,button')).filter(function (x) { return !x.disabled && x.offsetParent !== null; });
        if (!f.length) return;
        const i = f.indexOf(document.activeElement);
        if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); }
        else if (!e.shiftKey && i === f.length - 1) { e.preventDefault(); f[0].focus(); }
      }
    });
    setTimeout(function () {
      const first = box.querySelector('[autofocus]') || box.querySelector('input:not([type=checkbox]):not([type=radio]),select,textarea') || foot.querySelector('.btn.primary');
      if (first) { first.focus(); if (first.select) first.select(); }
    }, 0);
    return { close: close, box: box, body: body };
  }

  function field(label, input) { return h('label.field', h('span.field-label', label), input); }
  function sel(options, value) {
    const s = h('select');
    options.forEach(function (o) { const v = Array.isArray(o) ? o[0] : o, t = Array.isArray(o) ? o[1] : o; s.appendChild(h('option', { value: v }, t)); });
    if (value !== undefined) s.value = value;
    return s;
  }
  function rangeStr(app, r, withSheet) {
    const a = OX.rangeAddr(r.r1, r.c1, Math.min(r.r2, OX.MAX_ROWS - 1), Math.min(r.c2, OX.MAX_COLS - 1));
    return withSheet ? OX.quoteSheetName(app.sheet.name) + '!' + a : a;
  }
  function parseRangeInput(app, text) {
    let t = String(text).trim().replace(/^=/, ''), sheet = app.sheet;
    const bang = t.lastIndexOf('!');
    if (bang > 0) { sheet = app.wb.getSheet(t.slice(0, bang).replace(/^'|'$/g, '').replace(/''/g, "'")); t = t.slice(bang + 1); }
    const r = OX.parseRange(t.replace(/\$/g, ''));
    if (!r || !sheet) throw new Error('Reference isn\'t valid: ' + text);
    return { sheet: sheet, rect: r };
  }

  const D = OX.Dialogs = {};
  D.dialog = dialog;

  D.alert = function (msg, title) {
    dialog({ title: title || 'OpenSheet', body: h('div.msg', String(msg).split('\n').map(function (l) { return h('div', l || ' '); })), buttons: [{ label: 'OK', primary: true }] });
  };
  D.confirm = function (msg, onOk, title, okLabel) {
    dialog({ title: title || 'OpenSheet', body: h('div.msg', msg), buttons: [{ label: 'Cancel' }, { label: okLabel || 'OK', primary: true, action: function () { onOk(); } }] });
  };
  D.prompt = function (msg, value, onOk, title, multiline) {
    const inp = multiline ? h('textarea', { rows: 5, style: { width: '100%' } }) : h('input', { type: 'text', style: { width: '100%' } });
    inp.value = value || '';
    dialog({ title: title || 'OpenSheet', body: [h('div.msg', msg), inp], buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () { return onOk(inp.value); } }] });
  };

  // ---------- Save As ----------
  D.saveAs = function (app) {
    const name = h('input', { type: 'text', value: app.fileName, style: { width: '100%' } });
    const fmt = sel([['xlsx', 'Excel Workbook (*.xlsx)'], ['osheet', 'OpenSheet Workbook (*.osheet) — lossless'], ['csv', 'CSV UTF-8 (*.csv) — active sheet'], ['tsv', 'Text, tab-delimited (*.tsv) — active sheet'], ['html', 'Web Page (*.html) — active sheet']], app.fileFormat === 'osheet' ? 'osheet' : 'xlsx');
    dialog({ title: 'Save As', width: 440, body: [field('File name', name), field('Save as type', fmt)],
      buttons: [{ label: 'Cancel' }, { label: 'Save', primary: true, action: function () {
        const n = name.value.trim().replace(/\.(xlsx|osheet|csv|tsv|html)$/i, '') || 'Book1';
        app.saveAs(fmt.value, n, false);
      } }] });
  };

  // ---------- Format Cells ----------
  D.formatCells = function (app, startTab) {
    const st = Object.assign({}, app.activeStyle());
    const v = app.sheet.getValue(app.sel.active.r, app.sel.active.c);
    const patch = {};
    const tabsEl = h('div.tabs');
    const pages = h('div.tab-pages');
    const tabs = {};
    const addTab = function (id, label, content) {
      const b = h('button.tab-btn', { type: 'button' }, label);
      const p = h('div.tab-page', content);
      b.addEventListener('click', function () { Object.keys(tabs).forEach(function (k) { tabs[k].b.classList.remove('active'); tabs[k].p.classList.remove('active'); }); b.classList.add('active'); p.classList.add('active'); });
      tabs[id] = { b: b, p: p };
      tabsEl.appendChild(b); pages.appendChild(p);
    };
    // --- Number ---
    const cats = ['General', 'Number', 'Currency', 'Accounting', 'Date', 'Time', 'Percentage', 'Fraction', 'Scientific', 'Text', 'Special', 'Custom'];
    const catList = h('select.listbox', { size: 12 });
    cats.forEach(function (c) { catList.appendChild(h('option', { value: c }, c)); });
    const sample = h('div.sample');
    const opts = h('div.num-opts');
    const code = h('input', { type: 'text', style: { width: '100%' } });
    const decimals = h('input', { type: 'number', min: 0, max: 30, value: 2, style: { width: '60px' } });
    const sep = h('input', { type: 'checkbox' });
    const neg = h('select.listbox', { size: 4 });
    const symbol = sel([['$', '$'], ['€', '€ Euro'], ['£', '£'], ['¥', '¥'], ['₹', '₹'], ['', 'None']], '$');
    const dateList = h('select.listbox', { size: 8 });
    ['m/d/yyyy', 'dddd, mmmm d, yyyy', 'm/d/yy', 'mm/dd/yy', 'yyyy-mm-dd', 'd-mmm', 'd-mmm-yy', 'dd-mmm-yy', 'mmm-yy', 'mmmm-yy', 'mmmm d, yyyy', 'm/d/yyyy h:mm', 'd/m/yyyy', 'dd.mm.yyyy'].forEach(function (f) { dateList.appendChild(h('option', { value: f }, OX.NumFmt.format(45383.5625, f).text + '   (' + f + ')')); });
    const timeList = h('select.listbox', { size: 8 });
    ['h:mm', 'h:mm AM/PM', 'h:mm:ss', 'h:mm:ss AM/PM', 'mm:ss', 'mm:ss.0', '[h]:mm:ss', 'm/d/yyyy h:mm'].forEach(function (f) { timeList.appendChild(h('option', { value: f }, OX.NumFmt.format(45383.5625, f).text + '   (' + f + ')')); });
    const fracList = sel([['# ?/?', 'Up to one digit (1/4)'], ['# ??/??', 'Up to two digits (21/25)'], ['# ???/???', 'Up to three digits (312/943)'], ['# ?/2', 'As halves (1/2)'], ['# ?/4', 'As quarters (2/4)'], ['# ?/8', 'As eighths (4/8)'], ['# ??/16', 'As sixteenths (8/16)'], ['# ?/10', 'As tenths (3/10)'], ['# ??/100', 'As hundredths (30/100)']]);
    const specialList = sel([['00000', 'Zip Code'], ['00000-0000', 'Zip Code + 4'], ['[<=9999999]###-####;(###) ###-####', 'Phone Number'], ['000-00-0000', 'Social Security Number']]);
    const customList = h('select.listbox', { size: 8 });
    ['General', '0', '0.00', '#,##0', '#,##0.00', '#,##0;-#,##0', '#,##0;[Red]-#,##0', '#,##0.00;[Red]-#,##0.00', '$#,##0_);($#,##0)', '$#,##0.00_);[Red]($#,##0.00)', '0%', '0.00%', '0.00E+00', '##0.0E+0', '# ?/?', 'm/d/yyyy', 'd-mmm-yy', 'mmm-yy', 'h:mm AM/PM', 'h:mm:ss', '[h]:mm:ss', 'mm:ss.0', '@', '"Total: "0.00', '0.0,,"M"', '0.0,"K"']
      .forEach(function (f) { customList.appendChild(h('option', { value: f }, f)); });
    let currentCode = st.nf || 'General';
    const negOptions = function (prefix, dec) {
      neg.innerHTML = '';
      const base = prefix + (sep.checked || prefix ? '#,##0' : '0') + (dec > 0 ? '.' + '0'.repeat(dec) : '');
      [[base, '-' + OX.NumFmt.format(1234.1, base).text], [base + ';[Red]' + base, OX.NumFmt.format(1234.1, base).text + ' (red)'], [base + '_);(' + base + ')', '(' + OX.NumFmt.format(1234.1, base).text + ')'], [base + '_);[Red](' + base + ')', '(' + OX.NumFmt.format(1234.1, base).text + ') (red)']]
        .forEach(function (o, i) { const op = h('option', { value: o[0] }, o[1]); if (i === 0) op.selected = true; neg.appendChild(op); });
    };
    const rebuild = function () {
      const cat = catList.value;
      const dec = Math.max(0, Math.min(30, parseInt(decimals.value, 10) || 0));
      const d = dec > 0 ? '.' + '0'.repeat(dec) : '';
      let c = currentCode;
      if (cat === 'General') c = 'General';
      else if (cat === 'Number') c = neg.value || ((sep.checked ? '#,##0' : '0') + d);
      else if (cat === 'Currency') c = neg.value || (symbol.value + '#,##0' + d);
      else if (cat === 'Accounting') { const s = symbol.value ? '"' + symbol.value + '"' : ''; c = '_(' + s + '* #,##0' + d + '_);_(' + s + '* (#,##0' + d + ');_(' + s + '* "-"' + (dec ? '?'.repeat(dec) : '') + '_);_(@_)'; }
      else if (cat === 'Percentage') c = '0' + d + '%';
      else if (cat === 'Scientific') c = '0' + d + 'E+00';
      else if (cat === 'Date') c = dateList.value || 'm/d/yyyy';
      else if (cat === 'Time') c = timeList.value || 'h:mm:ss AM/PM';
      else if (cat === 'Fraction') c = fracList.value;
      else if (cat === 'Special') c = specialList.value;
      else if (cat === 'Text') c = '@';
      else if (cat === 'Custom') c = code.value || 'General';
      currentCode = c;
      if (cat !== 'Custom') code.value = c;
      let s;
      try { s = OX.NumFmt.format(v === null ? (cat === 'Text' ? '' : 1234.5678) : v, c); sample.textContent = 'Sample: ' + s.text; sample.style.color = s.color || ''; }
      catch (e) { sample.textContent = 'Invalid format'; }
      patch.nf = c === 'General' ? null : c;
    };
    const showOpts = function () {
      const cat = catList.value;
      opts.innerHTML = '';
      const add = function () { Array.prototype.forEach.call(arguments, function (x) { opts.appendChild(x); }); };
      if (cat === 'Number') { add(field('Decimal places', decimals), h('label.check', sep, ' Use 1000 Separator (,)'), h('div.field-label', 'Negative numbers:'), neg); negOptions('', parseInt(decimals.value, 10) || 0); }
      else if (cat === 'Currency') { add(field('Decimal places', decimals), field('Symbol', symbol), h('div.field-label', 'Negative numbers:'), neg); negOptions(symbol.value, parseInt(decimals.value, 10) || 0); }
      else if (cat === 'Accounting') add(field('Decimal places', decimals), field('Symbol', symbol));
      else if (cat === 'Percentage' || cat === 'Scientific') add(field('Decimal places', decimals));
      else if (cat === 'Date') add(h('div.field-label', 'Type:'), dateList);
      else if (cat === 'Time') add(h('div.field-label', 'Type:'), timeList);
      else if (cat === 'Fraction') add(field('Type', fracList));
      else if (cat === 'Special') add(field('Type', specialList));
      else if (cat === 'Custom') add(field('Type', code), customList);
      else if (cat === 'General') add(h('p.hint', 'General format cells have no specific number format.'));
      else if (cat === 'Text') add(h('p.hint', 'Text format cells are treated as text even when a number is in the cell.'));
      rebuild();
    };
    // initial category
    const initCat = (function (nf) {
      if (!nf || nf === 'General') return 'General';
      if (nf === '@') return 'Text';
      if (/^_\(.*\*/.test(nf)) return 'Accounting';
      if (OX.NumFmt.isDateFormat(nf)) return /[dy]|m{3}/i.test(nf.replace(/"[^"]*"/g, '')) || /^m\/|\/m/.test(nf) ? 'Date' : 'Time';
      if (/%/.test(nf)) return 'Percentage';
      if (/E[+-]/i.test(nf)) return 'Scientific';
      if (/\?\/|#\s\?/.test(nf)) return 'Fraction';
      return 'Custom';
    })(st.nf);
    catList.value = initCat;
    code.value = currentCode;
    if (initCat === 'Date') dateList.value = st.nf; if (initCat === 'Time') timeList.value = st.nf;
    const m = /\.(0+)/.exec(st.nf || ''); decimals.value = m ? m[1].length : (initCat === 'General' ? 2 : 0);
    catList.addEventListener('change', showOpts);
    [decimals, sep, symbol].forEach(function (x) { x.addEventListener('input', function () { if (catList.value === 'Number' || catList.value === 'Currency') negOptions(catList.value === 'Currency' ? symbol.value : '', parseInt(decimals.value, 10) || 0); rebuild(); }); x.addEventListener('change', rebuild); });
    [neg, dateList, timeList, fracList, specialList].forEach(function (x) { x.addEventListener('change', rebuild); });
    code.addEventListener('input', rebuild);
    customList.addEventListener('change', function () { code.value = customList.value; rebuild(); });
    addTab('number', 'Number', h('div.two-col', h('div', h('div.field-label', 'Category:'), catList), h('div.grow', sample, opts)));

    // --- Alignment ---
    const ha = sel([['general', 'General'], ['left', 'Left (Indent)'], ['center', 'Center'], ['right', 'Right (Indent)'], ['justify', 'Justify'], ['centerContinuous', 'Center Across Selection']], st.ha || 'general');
    const va = sel([['top', 'Top'], ['middle', 'Center'], ['bottom', 'Bottom']], st.va === 'center' ? 'middle' : (st.va || 'bottom'));
    const indent = h('input', { type: 'number', min: 0, max: 15, value: st.ind || 0, style: { width: '60px' } });
    const wrapCb = h('input', { type: 'checkbox', checked: !!st.wrap });
    const mergeCb = h('input', { type: 'checkbox', checked: app.isMergeSel() && !!app.sheet.mergeAt(app.range.r1, app.range.c1) });
    const mergeInit = mergeCb.checked;
    addTab('align', 'Alignment', h('div', h('fieldset', h('legend', 'Text alignment'), field('Horizontal', ha), field('Indent', indent), field('Vertical', va)),
      h('fieldset', h('legend', 'Text control'), h('label.check', wrapCb, ' Wrap text'), h('label.check', mergeCb, ' Merge cells'))));

    // --- Font ---
    const fontSel = h('input', { type: 'text', value: st.font || OX.DEFAULT_FONT, list: 'font-list' });
    const fontList = h('datalist', { id: 'font-list' }, ['Calibri', 'Arial', 'Helvetica', 'Times New Roman', 'Georgia', 'Verdana', 'Tahoma', 'Trebuchet MS', 'Courier New', 'Segoe UI', 'Cambria', 'Consolas'].map(function (f) { return h('option', { value: f }); }));
    const styleSel = sel([['', 'Regular'], ['i', 'Italic'], ['b', 'Bold'], ['bi', 'Bold Italic']], (st.b ? 'b' : '') + (st.i ? 'i' : ''));
    const sizeInp = h('input', { type: 'number', min: 1, max: 409, step: 0.5, value: st.sz || 11, style: { width: '70px' } });
    const ul = sel([['', 'None'], ['single', 'Single'], ['double', 'Double']], st.u === 'double' ? 'double' : st.u ? 'single' : '');
    const strikeCb = h('input', { type: 'checkbox', checked: !!st.st });
    const fcolor = h('input', { type: 'color', value: st.color || '#000000' });
    let fcolorTouched = false; fcolor.addEventListener('input', function () { fcolorTouched = true; updPreview(); });
    const preview = h('div.font-preview', 'AaBbCcYyZz');
    const updPreview = function () {
      preview.style.fontFamily = '"' + fontSel.value + '", ' + OX.DEFAULT_FONT_STACK;
      preview.style.fontWeight = /b/.test(styleSel.value) ? 'bold' : 'normal';
      preview.style.fontStyle = /i/.test(styleSel.value) ? 'italic' : 'normal';
      preview.style.fontSize = (parseFloat(sizeInp.value) || 11) * 4 / 3 + 'px';
      preview.style.textDecoration = (ul.value ? 'underline ' : '') + (strikeCb.checked ? 'line-through' : '');
      preview.style.color = fcolor.value;
    };
    [fontSel, styleSel, sizeInp, ul, strikeCb].forEach(function (x) { x.addEventListener('input', updPreview); x.addEventListener('change', updPreview); });
    updPreview();
    addTab('font', 'Font', h('div', fontList, h('div.grid3', field('Font', fontSel), field('Font style', styleSel), field('Size', sizeInp)), h('div.grid3', field('Underline', ul), field('Color', fcolor), h('label.check', strikeCb, ' Strikethrough')), h('fieldset', h('legend', 'Preview'), preview)));

    // --- Border ---
    const bStyle = sel(['thin', 'medium', 'thick', 'dashed', 'dotted', 'double', 'hair'], 'thin');
    const bColor = h('input', { type: 'color', value: '#000000' });
    let borderPreset = null;
    const presetBtn = function (p, label) { return h('button.btn', { type: 'button', onclick: function () { borderPreset = p; Array.from(this.parentNode.children).forEach(function (x) { x.classList.remove('primary'); }); this.classList.add('primary'); } }, label); };
    addTab('border', 'Border', h('div', h('div.grid3', field('Line style', bStyle), field('Color', bColor)),
      h('div.field-label', 'Presets:'),
      h('div.btn-row', presetBtn('none', 'None'), presetBtn('outer', 'Outline'), presetBtn('inner', 'Inside'), presetBtn('all', 'All')),
      h('div.btn-row', presetBtn('top', 'Top'), presetBtn('bottom', 'Bottom'), presetBtn('left', 'Left'), presetBtn('right', 'Right'))));

    // --- Fill ---
    let fillVal = st.fill || null, fillTouched = false;
    const fillPreview = h('div.fill-preview', { style: { background: fillVal || 'transparent' } }, fillVal ? '' : 'No Color');
    const pal = OX.colorPalette(function (c) { fillVal = c; fillTouched = true; fillPreview.style.background = c || 'transparent'; fillPreview.textContent = c ? '' : 'No Color'; }, 'No Color');
    pal.classList.add('inline');
    addTab('fill', 'Fill', h('div.two-col', pal, h('div', h('div.field-label', 'Sample'), fillPreview)));

    tabs[startTab && tabs[startTab] ? startTab : 'number'].b.click();
    showOpts();
    if (initCat === 'Custom') { code.value = st.nf; rebuild(); }

    dialog({ title: 'Format Cells', width: 560, body: [tabsEl, pages], buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
      const p = {};
      if ((st.nf || null) !== (patch.nf === undefined ? (st.nf || null) : patch.nf)) p.nf = patch.nf;
      if ((ha.value === 'general' ? undefined : ha.value) !== st.ha) p.ha = ha.value === 'general' ? null : ha.value;
      const vv = va.value === 'bottom' ? undefined : va.value;
      if (vv !== st.va) p.va = vv || null;
      const ind = parseInt(indent.value, 10) || 0;
      if (ind !== (st.ind || 0)) p.ind = ind || null;
      if (wrapCb.checked !== !!st.wrap) p.wrap = wrapCb.checked || null;
      if (fontSel.value !== (st.font || OX.DEFAULT_FONT)) p.font = fontSel.value === OX.DEFAULT_FONT ? null : fontSel.value;
      const bb = /b/.test(styleSel.value), ii = /i/.test(styleSel.value);
      if (bb !== !!st.b) p.b = bb || null;
      if (ii !== !!st.i) p.i = ii || null;
      const sz = parseFloat(sizeInp.value) || 11;
      if (sz !== (st.sz || 11)) p.sz = sz === 11 ? null : sz;
      const u = ul.value === 'double' ? 'double' : ul.value ? true : null;
      if ((u || null) !== (st.u || null)) p.u = u;
      if (strikeCb.checked !== !!st.st) p.st = strikeCb.checked || null;
      if (fcolorTouched) p.color = fcolor.value.toUpperCase() === '#000000' ? null : fcolor.value.toUpperCase();
      if (fillTouched) p.fill = fillVal;
      app.run(function () {
        app.wb.tx('Format Cells', function () {
          if (Object.keys(p).length) app.sel.ranges.forEach(function (r) { Ops.applyStyle(app.wb, app.sheet, r, p); });
          if (borderPreset) app.sel.ranges.forEach(function (r) { Ops.applyBorders(app.wb, app.sheet, r, borderPreset, bColor.value.toUpperCase(), bStyle.value); });
          if (mergeCb.checked !== mergeInit) { if (mergeCb.checked) Ops.merge(app.wb, app.sheet, app.range, 'merge'); else Ops.unmerge(app.wb, app.sheet, app.range); }
        });
      });
    } }] });
  };

  // ---------- Find / Replace ----------
  D.find = function (app, replaceMode) {
    const what = h('input', { type: 'text', value: app._findText || '' });
    const repl = h('input', { type: 'text', value: app._replText || '' });
    const within = sel([['sheet', 'Sheet'], ['workbook', 'Workbook']], app._findWithin || 'sheet');
    const lookIn = sel([['formulas', 'Formulas'], ['values', 'Values'], ['notes', 'Notes']], 'formulas');
    const matchCase = h('input', { type: 'checkbox' });
    const whole = h('input', { type: 'checkbox' });
    const status = h('div.status-line');
    const replRow = field('Replace with', repl);
    if (!replaceMode) replRow.style.display = 'none';
    const resultsBox = h('div.find-results');
    let hits = [], idx = -1;
    const opts = function () { return { matchCase: matchCase.checked, wholeCell: whole.checked, lookIn: lookIn.value, allSheets: within.value === 'workbook' }; };
    const search = function () {
      app._findText = what.value; app._replText = repl.value; app._findWithin = within.value;
      hits = what.value ? Ops.findAll(app.wb, app.sheet, what.value, opts()) : [];
      return hits;
    };
    const goTo = function (hit) {
      if (hit.sheet !== app.sheet) app.activateSheet(app.wb.sheets.indexOf(hit.sheet));
      app.grid.select(hit.r, hit.c); app.grid.scrollTo(hit.r, hit.c);
    };
    const findNext = function () {
      search();
      if (!hits.length) { status.textContent = 'We couldn\'t find what you were looking for.'; return; }
      const a = app.sel.active;
      // next after active cell (row-major on current sheet)
      const cur = app.wb.sheets.indexOf(app.sheet) * 1e12 + a.r * 16384 + a.c;
      const key = function (x) { return app.wb.sheets.indexOf(x.sheet) * 1e12 + x.r * 16384 + x.c; };
      let next = hits.find(function (x) { return key(x) > cur; }) || hits[0];
      idx = hits.indexOf(next);
      goTo(next);
      status.textContent = (idx + 1) + ' of ' + hits.length;
    };
    const findAll = function () {
      search();
      resultsBox.innerHTML = '';
      status.textContent = hits.length + ' cell(s) found';
      hits.slice(0, 1000).forEach(function (x) {
        const row = h('div.find-row', h('span', x.sheet.name), h('span', OX.addr(x.r, x.c)), h('span', x.text));
        row.addEventListener('click', function () { goTo(x); });
        resultsBox.appendChild(row);
      });
    };
    const replaceOne = function () {
      const a = app.sel.active;
      const inp = app.sheet.getInput(a.r, a.c);
      const hit = Ops.findAll(app.wb, app.sheet, what.value, Object.assign(opts(), { allSheets: false, lookIn: 'formulas' })).find(function (x) { return x.r === a.r && x.c === a.c; });
      if (hit) {
        const re = new RegExp(what.value.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[\\s\\S]*').replace(/\?/g, '[\\s\\S]'), matchCase.checked ? '' : 'i');
        const out = whole.checked ? repl.value : inp.replace(re, function () { return repl.value; });
        app.run(function () { app.wb.tx('Replace', function () { app.wb.setInput(app.sheet, a.r, a.c, out); }); });
      }
      findNext();
    };
    const replaceAll = function () {
      let n = 0;
      app.run(function () {
        if (within.value === 'workbook') { app.wb.tx('Replace All', function () { app.wb.sheets.forEach(function (sh) { n += Ops.replaceAll(app.wb, sh, what.value, repl.value, opts()); }); }); }
        else n = Ops.replaceAll(app.wb, app.sheet, what.value, repl.value, opts());
      });
      status.textContent = 'All done. We made ' + n + ' replacement(s).';
    };
    const toggle = h('button.btn.link', { type: 'button' }, replaceMode ? 'Find only' : 'Replace…');
    toggle.addEventListener('click', function () { replaceMode = !replaceMode; replRow.style.display = replaceMode ? '' : 'none'; toggle.textContent = replaceMode ? 'Find only' : 'Replace…'; rBtns.forEach(function (b) { b.style.display = replaceMode ? '' : 'none'; }); });
    const d = dialog({ title: 'Find and Replace', width: 520, modeless: true, body: [field('Find what', what), replRow,
      h('div.grid3', field('Within', within), field('Look in', lookIn), h('div', h('label.check', matchCase, ' Match case'), h('label.check', whole, ' Match entire cell contents'))), toggle, status, resultsBox],
      buttons: [
        { label: 'Replace All', action: function () { replaceAll(); return false; } },
        { label: 'Replace', action: function () { replaceOne(); return false; } },
        { label: 'Find All', action: function () { findAll(); return false; } },
        { label: 'Find Next', primary: true, action: function () { findNext(); return false; } },
        { label: 'Close' }] });
    const rBtns = Array.from(d.box.querySelectorAll('.dialog-foot .btn')).slice(0, 2);
    rBtns.forEach(function (b) { b.style.display = replaceMode ? '' : 'none'; });
  };

  D.goto = function (app) {
    const inp = h('input', { type: 'text', placeholder: 'e.g. B12, Sheet2!A1:C5, MyName' });
    const list = h('select.listbox', { size: 6 });
    app.wb.names.forEach(function (d) { list.appendChild(h('option', { value: d.name }, d.name)); });
    list.addEventListener('change', function () { inp.value = list.value; });
    list.addEventListener('dblclick', function () { inp.value = list.value; dlg.box.querySelector('.btn.primary').click(); });
    const dlg = dialog({ title: 'Go To', width: 360, body: [h('div.field-label', 'Go to:'), list, field('Reference', inp)], buttons: [
      { label: 'Special…', left: true, action: function () { setTimeout(function () { D.gotoSpecial(app); }, 0); } },
      { label: 'Cancel' }, { label: 'OK', primary: true, action: function () { if (!app.gotoRef(inp.value)) { D.alert('Reference isn\'t valid.'); return false; } } }] });
  };

  D.gotoSpecial = function (app) {
    const kind = sel([['blanks', 'Blanks'], ['constants', 'Constants'], ['formulas', 'Formulas'], ['notes', 'Notes'], ['errors', 'Formulas with errors'], ['lastcell', 'Last cell'], ['validation', 'Data validation'], ['cf', 'Conditional formats']], 'constants');
    dialog({ title: 'Go To Special', width: 320, body: field('Select', kind), buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
      const sh = app.sheet;
      if (kind.value === 'lastcell') { const e = sh.usedExtent(); app.grid.select(Math.max(0, e.r2), Math.max(0, e.c2)); app.grid.scrollTo(Math.max(0, e.r2), Math.max(0, e.c2)); return; }
      let area = app.range;
      if (area.r1 === area.r2 && area.c1 === area.c2) { const e = sh.usedExtent(); area = { r1: 0, c1: 0, r2: Math.max(0, e.r2), c2: Math.max(0, e.c2) }; }
      else if (Ops.isFullCols(area) || Ops.isFullRows(area)) area = Ops.clipToUsed(sh, area);
      const cells = [];
      for (let r = area.r1; r <= area.r2; r++) for (let c = area.c1; c <= area.c2; c++) {
        const cell = sh.getCell(r, c), v = sh.getValue(r, c);
        let ok = false;
        switch (kind.value) {
          case 'blanks': ok = v === null; break;
          case 'constants': ok = !!cell && !cell.f && v !== null; break;
          case 'formulas': ok = !!(cell && cell.f); break;
          case 'notes': ok = !!(cell && cell.n); break;
          case 'errors': ok = !!(cell && cell.f) && v instanceof OX.FormulaError; break;
          case 'validation': ok = !!Ops.validationAt(sh, r, c); break;
          case 'cf': ok = sh.condFormats.some(function (cf) { return cf.ranges.some(function (g) { return r >= g.r1 && r <= g.r2 && c >= g.c1 && c <= g.c2; }); }); break;
        }
        if (ok) cells.push({ r1: r, c1: c, r2: r, c2: c });
        if (cells.length > 5000) break;
      }
      if (!cells.length) { D.alert('No cells were found.'); return false; }
      app.grid.sel.ranges = cells;
      app.grid.sel.active = { r: cells[0].r1, c: cells[0].c1 }; app.grid.sel.anchor = { r: cells[0].r1, c: cells[0].c1 };
      app.onSelectionChange(); app.grid.scrollTo(cells[0].r1, cells[0].c1); app.grid.requestRender();
    } }] });
  };

  D.insertDelete = function (app, insert) {
    const opts = insert ? [['right', 'Shift cells right'], ['down', 'Shift cells down'], ['row', 'Entire row'], ['col', 'Entire column']]
      : [['left', 'Shift cells left'], ['up', 'Shift cells up'], ['row', 'Entire row'], ['col', 'Entire column']];
    const radios = opts.map(function (o, i) { return h('label.check', h('input', { type: 'radio', name: 'insdel', value: o[0], checked: i === 1 }), ' ' + o[1]); });
    dialog({ title: insert ? 'Insert' : 'Delete', width: 280, body: radios, buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function (close) {
      const v = (document.querySelector('input[name=insdel]:checked') || {}).value;
      const r = app.range;
      app.run(function () {
        if (v === 'row') { if (insert) Ops.insertRows(app.wb, app.sheet, r.r1, r.r2 - r.r1 + 1); else Ops.deleteRows(app.wb, app.sheet, r.r1, r.r2 - r.r1 + 1); }
        else if (v === 'col') { if (insert) Ops.insertCols(app.wb, app.sheet, r.c1, r.c2 - r.c1 + 1); else Ops.deleteCols(app.wb, app.sheet, r.c1, r.c2 - r.c1 + 1); }
        else Ops.shiftCells(app.wb, app.sheet, r, v);
      });
      void close;
    } }] });
  };

  D.sizeDialog = function (app, axis) {
    const sh = app.sheet, a = app.sel.active;
    const cur = axis === 'row' ? sh.rowHeight(a.r) : sh.colWidth(a.c);
    const inp = h('input', { type: 'number', min: 0, max: axis === 'row' ? 546 : 2000, value: axis === 'row' ? (cur * 0.75).toFixed(2) : ((cur - 5) / 7).toFixed(2) });
    dialog({ title: axis === 'row' ? 'Row Height' : 'Column Width', width: 300, body: field(axis === 'row' ? 'Row height (points)' : 'Column width (characters)', inp),
      buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
        const n = parseFloat(inp.value);
        if (!(n >= 0)) return false;
        const px = axis === 'row' ? Math.round(n / 0.75) : Math.round(n * 7 + 5);
        const idx = [];
        app.sel.ranges.forEach(function (r) {
          if (axis === 'row') for (let i = r.r1; i <= Math.min(r.r2, Math.max(r.r1, sh.formattedExtent().r2 + 100)); i++) idx.push(i);
          else for (let i = r.c1; i <= Math.min(r.c2, r.c1 + 16383); i++) idx.push(i);
        });
        if (axis === 'row') Ops.setRowHeight(app.wb, sh, idx, px); else Ops.setColWidth(app.wb, sh, idx, n === 0 ? 0 : px);
      } }] });
  };

  D.series = function (app) {
    const type = sel([['linear', 'Linear'], ['growth', 'Growth'], ['date', 'Date']], 'linear');
    const dir = sel([['col', 'Columns'], ['row', 'Rows']], app.range.r2 - app.range.r1 >= app.range.c2 - app.range.c1 ? 'col' : 'row');
    const unit = sel([['day', 'Day'], ['weekday', 'Weekday'], ['month', 'Month'], ['year', 'Year']], 'day');
    const step = h('input', { type: 'number', value: 1 });
    const stop = h('input', { type: 'number', value: '' });
    dialog({ title: 'Series', width: 340, body: [field('Series in', dir), field('Type', type), field('Date unit', unit), field('Step value', step), field('Stop value', stop)],
      buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
        const r = app.range, sh = app.sheet;
        const s = parseFloat(step.value) || 1, stopV = stop.value === '' ? null : parseFloat(stop.value);
        app.run(function () {
          app.wb.tx('Series', function () {
            const lines = dir.value === 'col' ? r.c2 - r.c1 + 1 : r.r2 - r.r1 + 1;
            const len = dir.value === 'col' ? r.r2 - r.r1 + 1 : r.c2 - r.c1 + 1;
            for (let l = 0; l < lines; l++) {
              const r0 = dir.value === 'col' ? r.r1 : r.r1 + l, c0 = dir.value === 'col' ? r.c1 + l : r.c1;
              let v = sh.getValue(r0, c0);
              if (typeof v !== 'number') continue;
              for (let i = 1; i < len; i++) {
                if (type.value === 'linear') v = v + s;
                else if (type.value === 'growth') v = v * s;
                else {
                  const d = OX.serialToDate(v);
                  if (unit.value === 'day') v += s;
                  else if (unit.value === 'weekday') { let k = 0; while (k < s) { v++; const dow = OX.serialToDate(v).dow; if (dow !== 0 && dow !== 6) k++; } }
                  else if (unit.value === 'month') v = OX.dateToSerial(d.y, d.m + s * 1, Math.min(d.d, OX.daysInMonth(d.y + Math.floor((d.m - 1 + s) / 12), ((d.m - 1 + s) % 12 + 12) % 12 + 1)));
                  else v = OX.dateToSerial(d.y + s, d.m, d.d);
                }
                if (stopV !== null && (s > 0 ? v > stopV : v < stopV)) break;
                const rr = dir.value === 'col' ? r0 + i : r0, cc = dir.value === 'col' ? c0 : c0 + i;
                app.wb.putCell(sh, rr, cc, { v: OX.round15(v), f: undefined, s: sh.getCell(r0, c0) ? sh.getCell(r0, c0).s : undefined });
              }
            }
          });
        });
      } }] });
  };

  // ---------- Sort ----------
  D.sort = function (app) {
    const sh = app.sheet;
    let rect = OX.dataRect(app);
    if (sh.autoFilter) rect = { r1: sh.autoFilter.r1, c1: sh.autoFilter.c1, r2: Math.min(sh.autoFilter.r2, Math.max(sh.usedExtent().r2, sh.autoFilter.r1)), c2: sh.autoFilter.c2 };
    const header = h('input', { type: 'checkbox', checked: OX.guessHeader(sh, rect) });
    const levels = h('div.sort-levels');
    const colOptions = function () {
      const out = [];
      for (let c = rect.c1; c <= rect.c2; c++) {
        const hv = header.checked ? sh.getValue(rect.r1, c) : null;
        out.push([String(c), header.checked && hv !== null ? OX.NumFmt.format(hv).text : 'Column ' + OX.colToName(c)]);
      }
      return out;
    };
    const addLevel = function (col, asc) {
      const cs = sel(colOptions(), String(col === undefined ? app.sel.active.c : col));
      const os = sel([['asc', 'A to Z / Smallest to Largest'], ['desc', 'Z to A / Largest to Smallest']], asc === false ? 'desc' : 'asc');
      const rm = h('button.btn.small', { type: 'button' }, '✕');
      const row = h('div.sort-level', h('span', levels.children.length ? 'Then by' : 'Sort by'), cs, os, rm);
      rm.addEventListener('click', function () { row.remove(); });
      levels.appendChild(row);
    };
    addLevel();
    header.addEventListener('change', function () { Array.from(levels.querySelectorAll('select:first-of-type')).forEach(function (s) { const v = s.value; s.innerHTML = ''; colOptions().forEach(function (o) { s.appendChild(h('option', { value: o[0] }, o[1])); }); s.value = v; }); });
    dialog({ title: 'Sort — ' + rangeStr(app, rect), width: 560, body: [h('div.btn-row', h('button.btn', { type: 'button', onclick: function () { addLevel(); } }, '+ Add Level'), h('label.check', header, ' My data has headers')), levels],
      buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
        const keys = Array.from(levels.children).map(function (row) { const s = row.querySelectorAll('select'); return { col: parseInt(s[0].value, 10), asc: s[1].value === 'asc' }; });
        if (!keys.length) return;
        app.run(function () { Ops.sort(app.wb, sh, rect, keys, header.checked); });
      } }] });
  };

  // ---------- AutoFilter dropdown ----------
  D.filterMenu = function (app, c, x, y) {
    if (OX.TablesUI) return OX.TablesUI.filterMenu(app, c, x, y); // shared dropdown: text/number/date/color filters
    const sh = app.sheet, af = sh.autoFilter;
    const off = c - af.c1;
    const cur = af.filters[off] || null;
    const lastRow = Math.min(af.r2, Math.max(sh.usedExtent().r2, af.r1));
    const counts = new Map();
    for (let r = af.r1 + 1; r <= lastRow; r++) {
      // values visible considering *other* columns' filters
      let hiddenByOther = false;
      for (const k in af.filters) {
        if (parseInt(k, 10) === off) continue;
        const f = af.filters[k];
        const t = Ops.displayText(sh, r, af.c1 + parseInt(k, 10));
        if ((f.values && f.values.indexOf(t) < 0) || (f.cond && !Ops.testCondition(sh.getValue(r, af.c1 + parseInt(k, 10)), t, f.cond))) { hiddenByOther = true; break; }
      }
      if (hiddenByOther) continue;
      const t = Ops.displayText(sh, r, c);
      counts.set(t, (counts.get(t) || 0) + 1);
    }
    const vals = Array.from(counts.keys()).sort(function (a, b) {
      if (a === '') return 1; if (b === '') return -1;
      const na = OX.parseNumberLike(a), nb = OX.parseNumberLike(b);
      if (na !== null && nb !== null) return na - nb;
      return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
    });
    const box = h('div.filter-pop');
    const search = h('input', { type: 'search', placeholder: 'Search' });
    const list = h('div.filter-list');
    const all = h('input', { type: 'checkbox', checked: !cur || !cur.values });
    const cbs = [];
    list.appendChild(h('label.check', all, ' (Select All)'));
    vals.forEach(function (v) {
      const cb = h('input', { type: 'checkbox', checked: !cur || !cur.values || cur.values.indexOf(v) >= 0 });
      cb.dataset.v = v;
      cbs.push(cb);
      list.appendChild(h('label.check', cb, ' ' + (v === '' ? '(Blanks)' : v)));
    });
    all.addEventListener('change', function () { cbs.forEach(function (cb) { if (cb.parentNode.style.display !== 'none') cb.checked = all.checked; }); });
    search.addEventListener('input', function () { const q = search.value.toLowerCase(); cbs.forEach(function (cb) { cb.parentNode.style.display = cb.dataset.v.toLowerCase().indexOf(q) >= 0 ? '' : 'none'; }); });
    const condOp = sel([['', '(no condition)'], ['eq', 'equals'], ['ne', 'does not equal'], ['gt', 'is greater than'], ['ge', 'is greater than or equal to'], ['lt', 'is less than'], ['le', 'is less than or equal to'], ['contains', 'contains'], ['notContains', 'does not contain'], ['begins', 'begins with'], ['ends', 'ends with']], cur && cur.cond ? cur.cond.op : '');
    const condV = h('input', { type: 'text', value: cur && cur.cond ? cur.cond.v : '', placeholder: 'value' });
    const sortA = h('button.menu-like', { type: 'button' }, '↑ Sort A to Z');
    const sortZ = h('button.menu-like', { type: 'button' }, '↓ Sort Z to A');
    const clearB = h('button.menu-like', { type: 'button', disabled: !cur }, 'Clear Filter From Column');
    const ok = h('button.btn.primary', { type: 'button' }, 'OK');
    const cancel = h('button.btn', { type: 'button' }, 'Cancel');
    box.appendChild(sortA); box.appendChild(sortZ); box.appendChild(clearB);
    box.appendChild(h('div.menu-sep'));
    box.appendChild(h('div.field-label', 'Condition'));
    box.appendChild(h('div.cond-row', condOp, condV));
    box.appendChild(search); box.appendChild(list);
    box.appendChild(h('div.btn-row.right', cancel, ok));
    const rect = { r1: af.r1, c1: af.c1, r2: lastRow, c2: af.c2 };
    sortA.addEventListener('click', function () { OX.Menu.closeAll(); app.run(function () { Ops.sort(app.wb, sh, rect, [{ col: c, asc: true }], true); }); });
    sortZ.addEventListener('click', function () { OX.Menu.closeAll(); app.run(function () { Ops.sort(app.wb, sh, rect, [{ col: c, asc: false }], true); }); });
    clearB.addEventListener('click', function () { OX.Menu.closeAll(); app.run(function () { Ops.setColumnFilter(app.wb, sh, off, null); }); });
    cancel.addEventListener('click', function () { OX.Menu.closeAll(); });
    ok.addEventListener('click', function () {
      const chosen = cbs.filter(function (cb) { return cb.checked; }).map(function (cb) { return cb.dataset.v; });
      const allChecked = chosen.length === cbs.length;
      const cond = condOp.value ? { op: condOp.value, v: condV.value } : null;
      OX.Menu.closeAll();
      app.run(function () { Ops.setColumnFilter(app.wb, sh, off, allChecked ? null : chosen, cond); });
    });
    box.addEventListener('keydown', function (e) { e.stopPropagation(); if (e.key === 'Escape') OX.Menu.closeAll(); if (e.key === 'Enter') ok.click(); });
    OX.Menu.open([{ element: box }], x, y);
    setTimeout(function () { search.focus(); }, 10);
  };

  // ---------- Conditional formatting ----------
  const CF_STYLES = [
    ['Light Red Fill with Dark Red Text', { fill: '#FFC7CE', color: '#9C0006' }],
    ['Yellow Fill with Dark Yellow Text', { fill: '#FFEB9C', color: '#9C5700' }],
    ['Green Fill with Dark Green Text', { fill: '#C6EFCE', color: '#006100' }],
    ['Light Red Fill', { fill: '#FFC7CE' }], ['Red Text', { color: '#9C0006' }], ['Red Border', { bt: { s: 'thin', c: '#FF0000' }, bb: { s: 'thin', c: '#FF0000' }, bl: { s: 'thin', c: '#FF0000' }, br: { s: 'thin', c: '#FF0000' } }],
    ['Bold', { b: true }]
  ];
  D.condFormat = function (app, kind) {
    const sh = app.sheet;
    const ranges = app.sel.ranges.map(function (r) { return Ops.isFullCols(r) || Ops.isFullRows(r) ? Ops.clipToUsed(sh, r) : Object.assign({}, r); });
    const add = function (rule) {
      app.run(function () { app.wb.tx('Conditional Formatting', function () { app.wb.setProp(sh, 'condFormats', sh.condFormats.concat([Object.assign({ ranges: ranges }, rule)])); }); });
    };
    if (kind && typeof kind === 'object') { add(kind); return; }
    const styleSel = sel(CF_STYLES.map(function (s, i) { return [String(i), s[0]]; }), '0');
    const st = function () { return CF_STYLES[parseInt(styleSel.value, 10)][1]; };
    const v1 = h('input', { type: 'text' }), v2 = h('input', { type: 'text' });
    // prefill with average of selection
    const r0 = ranges[0];
    const simple = { greaterThan: 'Format cells that are GREATER THAN:', lessThan: 'Format cells that are LESS THAN:', equal: 'Format cells that are EQUAL TO:', between: 'Format cells that are BETWEEN:', containsText: 'Format cells that contain the text:' };
    if (simple[kind]) {
      if (kind !== 'containsText') { try { const avg = app.wb.evaluateFormula('=AVERAGE(' + rangeStr(app, r0) + ')', sh, 0, 0); if (typeof avg === 'number') v1.value = String(OX.round15(avg)); } catch (e) { /* ignore */ } }
      dialog({ title: 'Conditional Formatting', width: 440, body: [h('div.msg', simple[kind]), kind === 'between' ? h('div.cond-row', v1, h('span', ' and '), v2) : v1, field('with', styleSel)],
        buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
          if (kind === 'containsText') add({ type: 'containsText', text: v1.value, style: st() });
          else add({ type: 'cellIs', op: kind, f1: toFormulaArg(v1.value), f2: kind === 'between' ? toFormulaArg(v2.value) : undefined, style: st() });
        } }] });
      return;
    }
    if (kind === 'duplicate') { const which = sel([['duplicate', 'Duplicate'], ['unique', 'Unique']]); dialog({ title: 'Duplicate Values', width: 400, body: [field('Format cells that contain', which), field('values with', styleSel)], buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () { add({ type: which.value, style: st() }); } }] }); return; }
    if (kind === 'top10' || kind === 'top10pct' || kind === 'bottom10') {
      const n = h('input', { type: 'number', value: 10, min: 1 });
      dialog({ title: kind === 'bottom10' ? 'Bottom Items' : 'Top Items', width: 380, body: [field(kind === 'top10pct' ? 'Top %' : 'Number of items', n), field('with', styleSel)], buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () { add({ type: 'top10', rank: parseInt(n.value, 10) || 10, percent: kind === 'top10pct', bottom: kind === 'bottom10', style: st() }); } }] });
      return;
    }
    if (kind === 'aboveAverage' || kind === 'belowAverage') { dialog({ title: kind === 'aboveAverage' ? 'Above Average' : 'Below Average', width: 380, body: field('Format cells with', styleSel), buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () { add({ type: 'aboveAverage', below: kind === 'belowAverage', style: st() }); } }] }); return; }
    // new rule (formula based or cell value)
    const type = sel([['cellIs', 'Format only cells that contain (cell value)'], ['expression', 'Use a formula to determine which cells to format'], ['containsText', 'Format only cells containing text'], ['blanks', 'Format blank cells'], ['notBlanks', 'Format non-blank cells'], ['errors', 'Format cells with errors']], kind === 'expression' ? 'expression' : 'cellIs');
    const op = sel([['between', 'between'], ['notBetween', 'not between'], ['equal', 'equal to'], ['notEqual', 'not equal to'], ['greaterThan', 'greater than'], ['lessThan', 'less than'], ['greaterThanOrEqual', 'greater than or equal to'], ['lessThanOrEqual', 'less than or equal to']], 'greaterThan');
    const formula = h('input', { type: 'text', placeholder: '=$B2>100  (relative to the top-left cell ' + OX.addr(r0.r1, r0.c1) + ')' });
    const area = h('div');
    const upd = function () {
      area.innerHTML = '';
      if (type.value === 'cellIs') area.appendChild(h('div.cond-row', op, v1, op.value.indexOf('etween') >= 0 ? v2 : null));
      else if (type.value === 'expression') area.appendChild(field('Format values where this formula is true', formula));
      else if (type.value === 'containsText') area.appendChild(field('Text', v1));
    };
    type.addEventListener('change', upd); op.addEventListener('change', upd); upd();
    const fill = h('input', { type: 'color', value: '#FFC7CE' }), color = h('input', { type: 'color', value: '#9C0006' });
    const useFill = h('input', { type: 'checkbox', checked: true }), useColor = h('input', { type: 'checkbox', checked: true }), bold = h('input', { type: 'checkbox' });
    dialog({ title: 'New Formatting Rule', width: 520, body: [field('Rule type', type), area, h('fieldset', h('legend', 'Format'), h('div.grid3', h('label.check', useFill, ' Fill ', fill), h('label.check', useColor, ' Font ', color), h('label.check', bold, ' Bold')))],
      buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
        const style = {};
        if (useFill.checked) style.fill = fill.value.toUpperCase();
        if (useColor.checked) style.color = color.value.toUpperCase();
        if (bold.checked) style.b = true;
        const t = type.value;
        if (t === 'cellIs') add({ type: 'cellIs', op: op.value, f1: toFormulaArg(v1.value), f2: op.value.indexOf('etween') >= 0 ? toFormulaArg(v2.value) : undefined, style: style });
        else if (t === 'expression') { const f = formula.value.replace(/^=/, ''); OX.Formula.parse('=' + f); add({ type: 'expression', f1: f, style: style }); }
        else if (t === 'containsText') add({ type: 'containsText', text: v1.value, style: style });
        else add({ type: t, style: style });
      } }] });
  };
  function toFormulaArg(v) {
    v = String(v).trim();
    if (v[0] === '=') return v.slice(1);
    const p = OX.NumFmt.parseInput(v);
    if (typeof p.value === 'number') return OX.numToString(p.value);
    return '"' + v.replace(/"/g, '""') + '"';
  }

  D.manageCond = function (app) {
    const sh = app.sheet;
    const list = h('div.rule-list');
    let rules = sh.condFormats.slice();
    const describe = function (r) {
      switch (r.type) {
        case 'cellIs': return 'Cell value ' + r.op.replace(/([A-Z])/g, ' $1').toLowerCase() + ' ' + r.f1 + (r.f2 ? ' and ' + r.f2 : '');
        case 'expression': return 'Formula: =' + r.f1;
        case 'containsText': return 'Cell contains "' + r.text + '"';
        case 'colorScale': return 'Graded color scale';
        case 'dataBar': return 'Data bar';
        case 'top10': return (r.bottom ? 'Bottom ' : 'Top ') + r.rank + (r.percent ? '%' : '');
        case 'aboveAverage': return r.below ? 'Below average' : 'Above average';
        default: return r.type;
      }
    };
    const render = function () {
      list.innerHTML = '';
      if (!rules.length) list.appendChild(h('div.hint', 'No rules on this sheet.'));
      rules.forEach(function (r, i) {
        const sw = h('span.swatch', { style: { background: (r.style && r.style.fill) || (r.colors && r.colors[0]) || r.color || 'transparent', color: (r.style && r.style.color) || '' } }, 'Ab');
        const del = h('button.btn.small', { type: 'button' }, 'Delete');
        const up = h('button.btn.small', { type: 'button', disabled: i === 0 }, '▲');
        const dn = h('button.btn.small', { type: 'button', disabled: i === rules.length - 1 }, '▼');
        del.addEventListener('click', function () { rules.splice(i, 1); render(); });
        up.addEventListener('click', function () { const t = rules[i - 1]; rules[i - 1] = rules[i]; rules[i] = t; render(); });
        dn.addEventListener('click', function () { const t = rules[i + 1]; rules[i + 1] = rules[i]; rules[i] = t; render(); });
        list.appendChild(h('div.rule-row', sw, h('span.grow', describe(r)), h('span.mono', r.ranges.map(function (g) { return rangeStr(app, g); }).join(',')), up, dn, del));
      });
    };
    render();
    dialog({ title: 'Conditional Formatting Rules Manager', width: 640, body: list, buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () { app.run(function () { app.wb.tx('Manage rules', function () { app.wb.setProp(sh, 'condFormats', rules); }); }); } }] });
  };

  // ---------- Data validation ----------
  D.validation = function (app) {
    const sh = app.sheet, a = app.sel.active;
    const cur = Ops.validationAt(sh, a.r, a.c) || { type: 'any', op: 'between', allowBlank: true };
    const type = sel([['any', 'Any value'], ['whole', 'Whole number'], ['decimal', 'Decimal'], ['list', 'List'], ['date', 'Date'], ['time', 'Time'], ['textLength', 'Text length'], ['custom', 'Custom']], cur.type);
    const op = sel([['between', 'between'], ['notBetween', 'not between'], ['equal', 'equal to'], ['notEqual', 'not equal to'], ['greaterThan', 'greater than'], ['lessThan', 'less than'], ['greaterThanOrEqual', 'greater than or equal to'], ['lessThanOrEqual', 'less than or equal to']], cur.op || 'between');
    const f1 = h('input', { type: 'text', value: cur.f1 ? String(cur.f1).replace(/^"|"$/g, '') : '' });
    const f2 = h('input', { type: 'text', value: cur.f2 || '' });
    const blank = h('input', { type: 'checkbox', checked: cur.allowBlank !== false });
    const errMsg = h('input', { type: 'text', value: cur.error || '', placeholder: 'Error message (optional)' });
    const area = h('div');
    const upd = function () {
      area.innerHTML = '';
      const t = type.value;
      if (t === 'any') return;
      if (t === 'list') { area.appendChild(field('Source (comma-separated values, or a range like =$A$1:$A$10)', f1)); return; }
      if (t === 'custom') { area.appendChild(field('Formula', f1)); return; }
      area.appendChild(field('Data', op));
      area.appendChild(field(op.value.indexOf('etween') >= 0 ? 'Minimum' : 'Value', f1));
      if (op.value.indexOf('etween') >= 0) area.appendChild(field('Maximum', f2));
    };
    type.addEventListener('change', upd); op.addEventListener('change', upd); upd();
    dialog({ title: 'Data Validation', width: 460, body: [field('Allow', type), h('label.check', blank, ' Ignore blank'), area, field('Error alert', errMsg)],
      buttons: [
        { label: 'Clear All', left: true, action: function () { const r = app.range; app.run(function () { app.wb.tx('Validation', function () { app.wb.setProp(sh, 'validations', sh.validations.filter(function (v) { return !v.ranges.some(function (g) { return g.r1 <= r.r2 && g.r2 >= r.r1 && g.c1 <= r.c2 && g.c2 >= r.c1; }); })); }); }); } },
        { label: 'Cancel' },
        { label: 'OK', primary: true, action: function () {
          const ranges = app.sel.ranges.map(function (r) { return Object.assign({}, r); });
          const t = type.value;
          let src = f1.value.trim();
          if (t === 'list' && src && src[0] !== '=') src = '"' + src.replace(/"/g, '') + '"';
          else if (src[0] === '=') src = src.slice(1);
          const rule = { ranges: ranges, type: t, op: op.value, f1: src, f2: f2.value.trim().replace(/^=/, ''), allowBlank: blank.checked, showDropdown: true, error: errMsg.value || undefined };
          app.run(function () { app.wb.tx('Validation', function () {
            const rest = sh.validations.filter(function (v) { return !v.ranges.some(function (g) { return ranges.some(function (r) { return g.r1 >= r.r1 && g.r2 <= r.r2 && g.c1 >= r.c1 && g.c2 <= r.c2; }); }); });
            app.wb.setProp(sh, 'validations', t === 'any' ? rest : rest.concat([rule]));
          }); });
        } }] });
  };

  // ---------- Names ----------
  D.defineName = function (app, existing) {
    const r = app.range;
    const name = h('input', { type: 'text', value: existing ? existing.name : '' });
    const scope = sel([['', 'Workbook']].concat(app.wb.sheets.map(function (s) { return [s.name, s.name]; })), existing && existing.sheet ? existing.sheet : '');
    const ref = h('input', { type: 'text', value: existing ? '=' + OX.Formula.toString(existing.ast) : '=' + OX.quoteSheetName(app.sheet.name) + '!' + OX.Formula.refToString({ kind: r.r1 === r.r2 && r.c1 === r.c2 ? 'cell' : 'range', r1: r.r1, c1: r.c1, r2: Math.min(r.r2, OX.MAX_ROWS - 1), c2: Math.min(r.c2, OX.MAX_COLS - 1), a: [true, true, true, true] }) });
    if (!existing) { const v = app.sheet.getValue(r.r1, r.c1); if (typeof v === 'string' && /^[A-Za-z_][A-Za-z0-9_ ]*$/.test(v)) name.value = v.trim().replace(/\s+/g, '_'); }
    dialog({ title: existing ? 'Edit Name' : 'New Name', width: 440, body: [field('Name', name), field('Scope', scope), field('Refers to', ref)],
      buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
        app.wb.tx('Define name', function () {
          if (existing && (existing.name !== name.value || (existing.sheet || '') !== scope.value)) app.wb.deleteName(existing.name, existing.sheet);
          app.wb.defineName(name.value.trim(), ref.value, scope.value || null);
        });
      } }] });
  };
  D.nameManager = function (app) {
    const list = h('div.rule-list');
    const render = function () {
      list.innerHTML = '';
      if (!app.wb.names.size) list.appendChild(h('div.hint', 'No defined names.'));
      app.wb.names.forEach(function (d) {
        let val = '';
        try { const v = app.wb.evaluateFormula(d.ast, d.sheet ? app.wb.getSheet(d.sheet) : app.sheet, 0, 0); val = Array.isArray(v) ? '{…}' : OX.NumFmt.format(v).text; } catch (e) { val = '#ERR'; }
        const edit = h('button.btn.small', { type: 'button' }, 'Edit'), del = h('button.btn.small', { type: 'button' }, 'Delete');
        edit.addEventListener('click', function () { dlg.close(); D.defineName(app, d); });
        del.addEventListener('click', function () { app.wb.tx('Delete name', function () { app.wb.deleteName(d.name, d.sheet); }); render(); });
        list.appendChild(h('div.rule-row', h('b', d.name), h('span.grow.mono', '=' + OX.Formula.toString(d.ast)), h('span', val), h('span.dim', d.sheet || 'Workbook'), edit, del));
      });
    };
    render();
    const dlg = dialog({ title: 'Name Manager', width: 680, body: list, buttons: [{ label: 'New…', left: true, action: function () { setTimeout(function () { D.defineName(app); }, 0); } }, { label: 'Close', primary: true }] });
  };

  // ---------- Insert function ----------
  D.insertFunction = function (app) {
    const help = OX.FnHelp || {};
    const cats = ['Most Recently Used', 'All'].concat(Array.from(new Set(Object.keys(help).map(function (n) { return help[n].c; }))).sort());
    const search = h('input', { type: 'search', placeholder: 'Search for a function' });
    const cat = sel(cats, 'Most Recently Used');
    const list = h('select.listbox', { size: 10 });
    const desc = h('div.fn-desc');
    const recent = (function () { try { return JSON.parse(localStorage.getItem('opensheet.recentFns') || 'null'); } catch (e) { return null; } })() || ['SUM', 'AVERAGE', 'IF', 'VLOOKUP', 'XLOOKUP', 'COUNT', 'MAX', 'MIN', 'SUMIF', 'INDEX', 'MATCH'];
    const fill = function () {
      const q = search.value.trim().toUpperCase();
      let names = Object.keys(OX.Functions).sort();
      if (q) names = names.filter(function (n) { return n.indexOf(q) >= 0 || (help[n] && help[n].d.toUpperCase().indexOf(q) >= 0); });
      else if (cat.value === 'Most Recently Used') names = recent.filter(function (n) { return OX.Functions[n]; });
      else if (cat.value !== 'All') names = names.filter(function (n) { return help[n] && help[n].c === cat.value; });
      list.innerHTML = '';
      names.forEach(function (n) { list.appendChild(h('option', { value: n }, n)); });
      if (names.length) { list.value = names[0]; show(); }
    };
    const show = function () {
      const n = list.value, hp = help[n];
      desc.innerHTML = '';
      desc.appendChild(h('b', n + '(' + (hp ? hp.a : '…') + ')'));
      desc.appendChild(h('div', hp ? hp.d : 'No description available.'));
    };
    search.addEventListener('input', fill); cat.addEventListener('change', fill); list.addEventListener('change', show);
    list.addEventListener('dblclick', function () { dlg.box.querySelector('.btn.primary').click(); });
    fill();
    const dlg = dialog({ title: 'Insert Function', width: 520, body: [search, field('Category', cat), list, desc], buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
      const n = list.value; if (!n) return false;
      const rec = [n].concat(recent.filter(function (x) { return x !== n; })).slice(0, 12);
      try { localStorage.setItem('opensheet.recentFns', JSON.stringify(rec)); } catch (e) { /* ignore */ }
      setTimeout(function () { app.cmd('insertFn', n); }, 0);
    } }] });
  };

  // ---------- PivotTable ----------
  D.pivot = function (app) {
    const sh = app.sheet;
    const rect = OX.dataRect(app);
    if (rect.r2 <= rect.r1) { D.alert('Select a range with a header row and at least one row of data.'); return; }
    const src = h('input', { type: 'text', value: rangeStr(app, rect, true) });
    const headers = [];
    for (let c = rect.c1; c <= rect.c2; c++) { const v = sh.getValue(rect.r1, c); headers.push([String(c - rect.c1), v === null ? 'Column ' + OX.colToName(c) : OX.NumFmt.format(v).text]); }
    const none = [['', '(none)']];
    const rowF = sel(headers, '0'), colF = sel(none.concat(headers), ''), valF = sel(headers, String(Math.min(headers.length - 1, 1)));
    const agg = sel([['SUM', 'Sum'], ['COUNT', 'Count'], ['AVERAGE', 'Average'], ['MAX', 'Max'], ['MIN', 'Min']], 'SUM');
    const dest = sel([['new', 'New Worksheet'], ['here', 'Existing Worksheet (to the right of the data)']], 'new');
    dialog({ title: 'Create PivotTable', width: 460, body: [field('Table/Range', src), field('Rows', rowF), field('Columns', colF), field('Values', valF), field('Summarize by', agg), field('Location', dest)],
      buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
        const p = parseRangeInput(app, src.value);
        buildPivot(app, p.sheet, p.rect, parseInt(rowF.value, 10), colF.value === '' ? null : parseInt(colF.value, 10), parseInt(valF.value, 10), agg.value, dest.value);
      } }] });
  };
  function buildPivot(app, sh, rect, rf, cf, vf, agg, dest) {
    const keyOf = function (v) { return v === null ? '(blank)' : OX.NumFmt.format(v, (sh.styleAt(rect.r1 + 1, rect.c1 + rf) || {}).nf).text; };
    const rows = new Map(), cols = new Map(), cells = new Map();
    const rowVals = [], colVals = [];
    for (let r = rect.r1 + 1; r <= rect.r2; r++) {
      if (sh.isRowFiltered(r)) continue;
      const rvRaw = sh.getValue(r, rect.c1 + rf);
      const rk = keyOf(rvRaw);
      const ck = cf === null ? '' : keyOf(sh.getValue(r, rect.c1 + cf));
      if (!rows.has(rk)) { rows.set(rk, rvRaw); rowVals.push(rk); }
      if (!cols.has(ck)) { cols.set(ck, cf === null ? null : sh.getValue(r, rect.c1 + cf)); colVals.push(ck); }
      const v = sh.getValue(r, rect.c1 + vf);
      const k = rk + '\u0000' + ck;
      let acc = cells.get(k);
      if (!acc) cells.set(k, acc = { sum: 0, n: 0, cnt: 0, min: Infinity, max: -Infinity });
      if (v !== null) acc.cnt++;
      if (typeof v === 'number') { acc.sum += v; acc.n++; acc.min = Math.min(acc.min, v); acc.max = Math.max(acc.max, v); }
    }
    const sortKeys = function (arr, map) { return arr.sort(function (a, b) { return OX.sortCompare(map.get(a), map.get(b)); }); };
    sortKeys(rowVals, rows); sortKeys(colVals, cols);
    const fin = function (acc) {
      if (!acc) return null;
      switch (agg) { case 'SUM': return acc.sum; case 'COUNT': return acc.cnt; case 'AVERAGE': return acc.n ? acc.sum / acc.n : OX.Err.DIV0; case 'MAX': return acc.n ? acc.max : 0; case 'MIN': return acc.n ? acc.min : 0; }
      return null;
    };
    const merge = function (a, b) { if (!b) return a; return { sum: a.sum + b.sum, n: a.n + b.n, cnt: a.cnt + b.cnt, min: Math.min(a.min, b.min), max: Math.max(a.max, b.max) }; };
    const zero = function () { return { sum: 0, n: 0, cnt: 0, min: Infinity, max: -Infinity }; };
    const hdr = function (c) { const v = sh.getValue(rect.r1, rect.c1 + c); return v === null ? 'Column ' + (c + 1) : OX.NumFmt.format(v).text; };
    const aggName = { SUM: 'Sum', COUNT: 'Count', AVERAGE: 'Average', MAX: 'Max', MIN: 'Min' }[agg] + ' of ' + hdr(vf);
    app.run(function () {
      app.wb.tx('PivotTable', function () {
        let out, R = 0, C = 0;
        if (dest === 'new') { out = app.wb.addSheet(app.wb.uniqueSheetName('Pivot'), app.wb.sheets.indexOf(sh)); }
        else { out = sh; R = rect.r1; C = rect.c2 + 2; }
        const put = function (r, c, v, style) { app.wb.putCell(out, R + r, C + c, { v: v, f: undefined, s: style ? OX.Style.intern(style) : undefined }); };
        const bold = { b: true, fill: '#DDEBF7' };
        put(0, 0, aggName, bold);
        put(1, 0, hdr(rf), bold);
        if (cf !== null) { put(0, 1, hdr(cf), bold); colVals.forEach(function (ck, j) { put(1, j + 1, cols.get(ck) === null ? '(blank)' : cols.get(ck), bold); }); put(1, colVals.length + 1, 'Grand Total', bold); }
        else put(1, 1, aggName, bold);
        const nc = cf === null ? 1 : colVals.length;
        const colTotals = colVals.map(zero);
        let grand = zero();
        rowVals.forEach(function (rk, i) {
          put(i + 2, 0, rows.get(rk) === null ? '(blank)' : rows.get(rk));
          let rowAcc = zero();
          colVals.forEach(function (ck, j) {
            const acc = cells.get(rk + '\u0000' + ck);
            if (acc) { rowAcc = merge(rowAcc, acc); colTotals[j] = merge(colTotals[j], acc); }
            put(i + 2, j + 1, fin(acc));
          });
          grand = merge(grand, rowAcc);
          if (cf !== null) put(i + 2, nc + 1, fin(rowAcc), { b: true });
        });
        const tr = rowVals.length + 2;
        put(tr, 0, 'Grand Total', bold);
        colTotals.forEach(function (acc, j) { put(tr, j + 1, fin(acc), bold); });
        if (cf !== null) put(tr, nc + 1, fin(grand), bold);
        app.wb.setMapValue(out.colWidths, C, 140);
        if (dest === 'new') app._activateAfter = app.wb.sheets.indexOf(out);
      });
    });
    if (app._activateAfter !== undefined) { app.activateSheet(app._activateAfter); app._activateAfter = undefined; }
  }
  D.buildPivot = buildPivot;

  D.textToColumns = function (app) {
    const r = app.range;
    if (r.c1 !== r.c2) { D.alert('Text to Columns can only convert one column at a time.'); return; }
    const delim = sel([[',', 'Comma'], ['\t', 'Tab'], [';', 'Semicolon'], [' ', 'Space'], ['|', 'Pipe'], ['other', 'Other…']], ',');
    const other = h('input', { type: 'text', maxlength: 5, style: { width: '60px' } });
    dialog({ title: 'Convert Text to Columns', width: 380, body: [field('Delimiter', delim), field('Other', other)], buttons: [{ label: 'Cancel' }, { label: 'Finish', primary: true, action: function () {
      const d = delim.value === 'other' ? other.value : delim.value;
      if (!d) return false;
      const rect = Ops.isFullCols(r) ? Ops.clipToUsed(app.sheet, r) : r;
      app.run(function () { Ops.textToColumns(app.wb, app.sheet, rect, d); });
    } }] });
  };

  D.removeDuplicates = function (app) {
    const sh = app.sheet;
    const rect = OX.dataRect(app);
    const header = h('input', { type: 'checkbox', checked: OX.guessHeader(sh, rect) });
    const cbs = [];
    const list = h('div.filter-list');
    for (let c = rect.c1; c <= rect.c2; c++) {
      const cb = h('input', { type: 'checkbox', checked: true }); cb.dataset.c = c; cbs.push(cb);
      const v = sh.getValue(rect.r1, c);
      list.appendChild(h('label.check', cb, ' ' + (header.checked && v !== null ? OX.NumFmt.format(v).text : 'Column ' + OX.colToName(c))));
    }
    dialog({ title: 'Remove Duplicates — ' + rangeStr(app, rect), width: 400, body: [h('label.check', header, ' My data has headers'), list], buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
      const cols = cbs.filter(function (cb) { return cb.checked; }).map(function (cb) { return parseInt(cb.dataset.c, 10); });
      if (!cols.length) return false;
      let n = 0;
      app.run(function () { n = Ops.removeDuplicates(app.wb, sh, rect, cols, header.checked); });
      const total = rect.r2 - rect.r1 + 1 - (header.checked ? 1 : 0);
      setTimeout(function () { D.alert(n + ' duplicate value(s) found and removed; ' + (total - n) + ' unique value(s) remain.', 'Remove Duplicates'); }, 0);
    } }] });
  };

  D.shortcuts = function () {
    const m = OX.isMac ? '⌘' : 'Ctrl+';
    const rows = [
      ['Navigation', ''], ['Arrow keys', 'Move one cell'], [m + 'Arrow', 'Jump to edge of data'], ['Shift+Arrow', 'Extend selection'], [m + 'Shift+Arrow', 'Extend to edge of data'],
      ['Home / ' + m + 'Home', 'Start of row / A1'], [m + 'End', 'Last used cell'], ['Page Up / Down', 'Move one screen'], [m + 'G or F5', 'Go To'], [m + 'Page Up / Down', 'Previous / next sheet'],
      ['Editing', ''], ['F2', 'Edit active cell'], ['Enter / Tab', 'Commit and move down / right'], [m + 'Enter', 'Fill selection with entry'], [(OX.isMac ? '⌥' : 'Alt+') + 'Enter', 'New line in cell'],
      ['Esc', 'Cancel edit'], ['F4 (while editing)', 'Toggle $ absolute reference'], ['Delete', 'Clear contents'], [m + 'D / ' + m + 'R', 'Fill down / right'], [m + ';', 'Insert today\'s date'], [m + 'Shift+;', 'Insert current time'],
      [(OX.isMac ? '⌘⇧T' : 'Alt+='), 'AutoSum'], ['Shift+F2', 'Insert / edit note'], [(OX.isMac ? '⌥' : 'Alt+') + '↓', 'Pick from drop-down list'],
      ['Clipboard & history', ''], [m + 'C / X / V', 'Copy / Cut / Paste'], [m + 'Shift+V', 'Paste values'], [m + 'Z', 'Undo'], [m + 'Y / ' + m + 'Shift+Z', 'Redo'],
      ['Formatting', ''], [m + 'B / I / U', 'Bold / Italic / Underline'], [m + '5', 'Strikethrough'], [m + '1', 'Format Cells'], [m + 'Shift+$ / % / # / !', 'Currency / Percent / Date / Number'], [m + 'Shift+~', 'General format'],
      ['Rows & columns', ''], [m + 'Space / Shift+Space', 'Select column / row'], [m + 'A', 'Select region / all'], [m + '+ / ' + m + '-', 'Insert / delete cells'], [m + '9 / ' + m + '0', 'Hide rows / columns'],
      ['Other', ''], [m + 'F / ' + (OX.isMac ? '⌃H' : 'Ctrl+H'), 'Find / Replace'], [m + 'Shift+L', 'Toggle filter'], [m + '`', 'Show formulas'], ['F9', 'Calculate now'], ['Shift+F11', 'New sheet'], [m + 'S / ' + m + 'O / ' + m + 'P', 'Save / Open / Print'], [m + 'Wheel', 'Zoom']
    ];
    const tbl = h('table.shortcuts');
    rows.forEach(function (r) { tbl.appendChild(r[1] ? h('tr', h('td', h('kbd', r[0])), h('td', r[1])) : h('tr.sec', h('td', { colspan: 2 }, r[0]))); });
    dialog({ title: 'Keyboard Shortcuts', width: 520, body: h('div.scroll', tbl), buttons: [{ label: 'Close', primary: true }] });
  };

  D.about = function () {
    const n = Object.keys(OX.Functions).length;
    dialog({ title: 'About OpenSheet', width: 440, body: h('div.msg',
      h('p', h('b', 'OpenSheet'), ' — a free, open-source spreadsheet that runs in any modern browser on macOS, Windows and Linux. No installation, no account, no size caps: your files stay on your computer.'),
      h('p', n + ' built-in functions · .xlsx / .csv / .osheet files · dynamic arrays · charts · pivot tables · conditional formatting · data validation.'),
      h('p.dim', 'MIT licensed. Not affiliated with Microsoft. “Excel” is a trademark of Microsoft Corporation.')), buttons: [{ label: 'OK', primary: true }] });
  };
})(globalThis.OX = globalThis.OX || {});
