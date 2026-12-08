/* Import & clipboard: the Text Import preview dialog (CSV/TSV/TXT files, Data › From Text/CSV, large delimited
 * pastes), JSON and ODS opening, rich HTML paste (Excel / Google Sheets / web tables) and Paste Special.
 *  OX.Import.openFile(app, file, ext, done, handle) -> true when this module handles the file type
 *  OX.Import.textDialog(app, {bytes|text, name, dest, target, onPlain})
 *  OX.Import.pasteHTML(app, html, text, target) -> true when an HTML table was pasted
 *  OX.Import.maybeImportPaste(app, text, target) -> true when a large delimited paste opened the import dialog
 *  OX.Import.pasteSpecial(app)                  Paste Special dialog
 *  OX.Import.shouldUseBigTable(file) -> boolean (very large delimited files go to data tables) */
(function (OX) {
  'use strict';
  const TI = OX.TextImport;
  const h = function () { return OX.h.apply(null, arguments); };
  const PREVIEW_BYTES = 1 << 20, PREVIEW_ROWS = 100, SAMPLE_ROWS = 1000, BIG_BYTES = 200 * 1048576, PASTE_DIALOG_LINES = 20;

  function localeDateOrder() {
    try {
      const parts = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(2024, 10, 22));
      const order = parts.filter(function (p) { return p.type === 'year' || p.type === 'month' || p.type === 'day'; }).map(function (p) { return p.type[0]; }).join('');
      return order === 'dmy' ? 'DMY' : order === 'ymd' ? 'YMD' : 'MDY';
    } catch (e) { return 'MDY'; }
  }
  function sheetNameFrom(name) { return String(name || '').replace(/\.[^.]+$/, '').slice(0, 31).replace(/[\\/?*[\]:]/g, '_') || 'Sheet1'; }
  function notes(title, list, source) { if (OX.Persistence && list && list.length) OX.Persistence.showNotes(title, list, source); }

  /** Very large delimited files are opened as disk-backed data tables (no 1,048,576-row limit). */
  function shouldUseBigTable(file, estimatedRows) {
    if (!file) return false;
    if (file.size > BIG_BYTES) return true;
    return estimatedRows > OX.MAX_ROWS;
  }

  // =====================================================================================================
  // Text Import preview dialog
  // =====================================================================================================
  const DELIMS = [['auto', 'Detect automatically'], [',', 'Comma'], [';', 'Semicolon'], ['\t', 'Tab'], [' ', 'Space'], ['|', 'Pipe'], ['custom', 'Custom']];
  const TYPES = [['general', 'General'], ['text', 'Text'], ['number', 'Number'], ['date', 'Date'], ['skip', 'Do not import']];
  /**
   * opts: {bytes | text, name, dest: 'newWorkbook' | 'sheet' (choose existing/new sheet) | 'paste',
   *        target: {r, c}, onLoad(wb) for newWorkbook, onPlain() for paste fallback, file (for big-table routing),
   *        head: {size, sniff, prefix} instead of bytes (the desktop app reads the file in Rust: ts/ui/rustio.ts),
   *        rustLoad(settings, jsLoad) for newWorkbook: Load in Rust; jsLoad(bytes) is the JavaScript Load}
   */
  function textDialog(app, opts) {
    const head = opts.head || null;
    let bytes = head ? null : opts.bytes ? OX.Zip.toBytes(opts.bytes) : null;
    const size = head ? head.size : bytes ? bytes.length : 0;
    const sn = head ? head.sniff : bytes ? TI.sniff(bytes) : { encoding: 'utf-8', note: null };
    const prefix = head ? head.prefix : bytes ? bytes.subarray(0, Math.min(bytes.length, PREVIEW_BYTES)) : null;
    const complete = !prefix || size <= PREVIEW_BYTES;
    const locale = localeDateOrder();
    const st = { encoding: sn.encoding, delimiter: 'auto', custom: '', consecutive: false, qualifier: '"', startRow: 1, hasHeader: true,
      dateOrder: locale, decimal: '.', thousands: ',', types: [], dest: opts.dest === 'sheet' ? 'existing' : opts.dest };
    let text = '', det = null, rows = [], cols = [], more = false;
    const decodePreview = function () {
      if (!prefix) { text = opts.text; return; }
      text = TI.decode(prefix, st.encoding);
    };
    const effDelim = function () { return st.delimiter === 'auto' ? det.delimiter : st.delimiter === 'custom' ? (st.custom || ',') : st.delimiter; };
    const popts = function (max) { return { delimiter: effDelim(), consecutive: st.consecutive, qualifier: st.qualifier, startRow: st.startRow - 1, maxRows: max }; };
    const copts = function () { return { hasHeader: st.hasHeader, dateOrder: st.dateOrder, decimal: st.decimal, thousands: st.thousands }; };
    const redetect = function () {
      det = TI.detect(text, { dateOrder: locale });
      st.hasHeader = det.hasHeader; st.dateOrder = det.dateOrder; st.decimal = det.decimal; st.thousands = det.thousands;
    };
    const reparse = function () {
      const res = TI.parse(text, popts(SAMPLE_ROWS));
      rows = res.rows; more = res.more || !complete;
      cols = TI.analyze(rows, copts());
    };
    decodePreview(); redetect(); reparse();
    // ----- controls -----
    const encSel = h('select', { 'aria-label': 'File origin' }, TI.ENCODINGS.map(function (e) { return h('option', { value: e.id, disabled: !TI.supported(e.id) }, e.label + (TI.supported(e.id) ? '' : ' — not available in this browser')); }));
    encSel.value = st.encoding;
    const delSel = h('select', { 'aria-label': 'Delimiter' }, DELIMS.map(function (d) { return h('option', { value: d[0] }, d[1]); }));
    const customIn = h('input', { type: 'text', maxlength: 5, 'aria-label': 'Custom delimiter', placeholder: 'e.g. ~', style: { width: '56px' }, hidden: true });
    const consec = h('input', { type: 'checkbox' });
    const qualSel = h('select', { 'aria-label': 'Text qualifier' }, [['"', '" (double quote)'], ["'", "' (single quote)"], ['', '{none}']].map(function (q) { return h('option', { value: q[0] }, q[1]); }));
    const startIn = h('input', { type: 'number', min: 1, value: 1, style: { width: '72px' }, 'aria-label': 'Start import at row' });
    const headerCb = h('input', { type: 'checkbox' });
    const dateSel = h('select', { 'aria-label': 'Date order' }, [['MDY', 'Month/Day/Year'], ['DMY', 'Day/Month/Year'], ['YMD', 'Year/Month/Day']].map(function (o) { return h('option', { value: o[0] }, o[1]); }));
    const decSel = h('select', { 'aria-label': 'Decimal separator' }, [['.', 'Period ( . )'], [',', 'Comma ( , )']].map(function (o) { return h('option', { value: o[0] }, o[1]); }));
    const thSel = h('select', { 'aria-label': 'Thousands separator' }, [[',', 'Comma ( , )'], ['.', 'Period ( . )'], [' ', 'Space'], ["'", "Apostrophe ( ' )"], ['', 'None']].map(function (o) { return h('option', { value: o[0] }, o[1]); }));
    const destBox = h('div.imp-dest');
    let destExisting = null, destNew = null;
    if (st.dest === 'existing') {
      const a = app.sel.active;
      destExisting = h('input', { type: 'radio', name: 'imp-dest', checked: true });
      destNew = h('input', { type: 'radio', name: 'imp-dest' });
      destBox.appendChild(h('span.field-label', 'Put data in'));
      destBox.appendChild(h('div.btn-row', h('label.check', destExisting, ' Existing sheet at ' + OX.addr(a.r, a.c)), h('label.check', destNew, ' New sheet')));
    }
    const noteBox = h('div.imp-notes', { role: 'status', 'aria-live': 'polite' });
    const grid = h('div.imp-preview', { tabindex: '0', role: 'region', 'aria-label': 'Preview of the first ' + PREVIEW_ROWS + ' rows' });
    const count = h('span.imp-count');
    const syncControls = function () {
      delSel.value = st.delimiter; customIn.hidden = st.delimiter !== 'custom';
      delSel.options[0].textContent = 'Detect automatically (' + ({ ',': 'comma', ';': 'semicolon', '\t': 'tab', '|': 'pipe', ' ': 'space' }[det.delimiter] || det.delimiter) + ')';
      consec.checked = st.consecutive; qualSel.value = st.qualifier; startIn.value = st.startRow; headerCb.checked = st.hasHeader;
      dateSel.value = st.dateOrder; decSel.value = st.decimal; thSel.value = st.thousands;
    };
    const typeOf = function (j) { return st.types[j] || (cols[j] && cols[j].auto) || 'general'; };
    const render = function () {
      // notices
      noteBox.innerHTML = '';
      const ns = [];
      if (sn.note && st.encoding === sn.encoding) ns.push(sn.note);
      if (/�/.test(text.slice(0, 200000)) && st.encoding === 'utf-8') ns.push('Some characters could not be decoded as UTF-8 (shown as �). Try a different File origin.');
      cols.forEach(function (c, j) { if (c.notice && !st.types[j]) ns.push(c.notice); });
      const formulaCols = cols.filter(function (c) { return c.formula; }).length;
      if (formulaCols) ns.push('Values starting with "=" are imported as text, not as formulas.');
      ns.forEach(function (n) { noteBox.appendChild(h('div.imp-note', n)); });
      noteBox.hidden = !ns.length;
      // table
      const ncol = cols.length;
      const tbl = h('table.imp-table');
      const thead = h('thead'), hr = h('tr'), hr2 = h('tr');
      hr.appendChild(h('th.imp-rn', { scope: 'col' }, ''));
      hr2.appendChild(h('th.imp-rn', ''));
      for (let j = 0; j < ncol; j++) {
        const t = typeOf(j);
        const s = h('select.imp-type', { 'aria-label': 'Data type for column ' + (j + 1) }, TYPES.map(function (x) { return h('option', { value: x[0] }, x[1] + (x[0] === cols[j].auto && !st.types[j] ? ' (detected)' : '')); }));
        s.value = t;
        s.addEventListener('change', (function (jj, sel) { return function () { st.types[jj] = sel.value === cols[jj].auto ? null : sel.value; render(); const n = grid.querySelectorAll('select.imp-type')[jj]; if (n) n.focus(); }; })(j, s));
        hr.appendChild(h('th' + (t === 'skip' ? '.skip' : ''), { scope: 'col' }, s));
        hr2.appendChild(h('th.imp-col' + (t === 'skip' ? '.skip' : ''), 'Column ' + (j + 1)));
      }
      thead.appendChild(hr); thead.appendChild(hr2);
      tbl.appendChild(thead);
      const tb = h('tbody');
      const o = copts();
      const lim = Math.min(rows.length, PREVIEW_ROWS);
      for (let i = 0; i < lim; i++) {
        const tr = h('tr' + (st.hasHeader && i === 0 ? '.hdr' : ''));
        tr.appendChild(h('th.imp-rn', String(st.startRow + i)));
        for (let j = 0; j < ncol; j++) {
          const raw = rows[i][j] === undefined ? '' : rows[i][j];
          const t = typeOf(j);
          let td;
          if (t === 'skip') td = h('td.skip', raw);
          else if (st.hasHeader && i === 0) td = h('td', raw);
          else {
            const res = TI.convert(raw, t, o);
            if (res.v === null) td = h('td', '');
            else if (typeof res.v === 'number') td = h('td.num', OX.NumFmt.format(res.v, res.nf || null).text);
            else if (typeof res.v === 'boolean') td = h('td.ctr', res.v ? 'TRUE' : 'FALSE');
            else td = h('td' + (!res.ok ? '.bad' : res.flag ? '.kept' : ''), { title: !res.ok ? 'Not a valid ' + (t === 'date' ? 'date' : 'number') + ' — will be kept as text' : res.flag === 'leadingZero' || res.flag === 'precision' ? 'Kept as text so no digits are lost' : res.flag === 'formula' ? 'Imported as text, not as a formula' : null }, res.v);
          }
          tr.appendChild(td);
        }
        tb.appendChild(tr);
      }
      tbl.appendChild(tb);
      grid.innerHTML = '';
      if (!rows.length) grid.appendChild(h('div.imp-empty', 'No data found with these settings.'));
      else grid.appendChild(tbl);
      const dataRows = rows.length - (st.hasHeader ? 1 : 0);
      let est = '';
      if (more && prefix) {
        const frac = prefix.length / size;
        const approx = Math.round(rows.length >= SAMPLE_ROWS ? (rows.length / Math.min(1, text.length ? TI.parse(text, popts(SAMPLE_ROWS)).rows.length / Math.max(1, rows.length) : 1)) / frac * (SAMPLE_ROWS / rows.length) : rows.length / frac);
        est = 'about ' + Math.max(rows.length, approx).toLocaleString() + ' rows';
      } else if (more) est = 'more than ' + SAMPLE_ROWS.toLocaleString() + ' rows';
      else est = dataRows.toLocaleString() + ' row' + (dataRows === 1 ? '' : 's') + (st.hasHeader ? ' + header' : '');
      count.textContent = est + ' × ' + ncol + ' column' + (ncol === 1 ? '' : 's') + (rows.length > PREVIEW_ROWS ? ' · showing the first ' + PREVIEW_ROWS : '');
    };
    const changed = function (redo) {
      try { if (redo === 'decode') { decodePreview(); redetect(); } reparse(); syncControls(); render(); }
      catch (e) { noteBox.hidden = false; noteBox.innerHTML = ''; noteBox.appendChild(h('div.imp-note.err', e.message || String(e))); }
    };
    encSel.addEventListener('change', function () { st.encoding = encSel.value; changed('decode'); });
    delSel.addEventListener('change', function () { st.delimiter = delSel.value; st.types = []; changed(); if (st.delimiter === 'custom') customIn.focus(); });
    customIn.addEventListener('input', function () { st.custom = customIn.value; st.types = []; changed(); });
    consec.addEventListener('change', function () { st.consecutive = consec.checked; changed(); });
    qualSel.addEventListener('change', function () { st.qualifier = qualSel.value; changed(); });
    startIn.addEventListener('change', function () { st.startRow = Math.max(1, parseInt(startIn.value, 10) || 1); changed(); });
    headerCb.addEventListener('change', function () { st.hasHeader = headerCb.checked; changed(); });
    dateSel.addEventListener('change', function () { st.dateOrder = dateSel.value; changed(); });
    decSel.addEventListener('change', function () { st.decimal = decSel.value; if (st.decimal === st.thousands) st.thousands = st.decimal === ',' ? '.' : ','; changed(); });
    thSel.addEventListener('change', function () { st.thousands = thSel.value; if (st.decimal === st.thousands) st.decimal = st.thousands === ',' ? '.' : ','; changed(); });
    const f = function (label, el, extra) { return h('label.field', h('span.field-label', label), h('div.imp-ctl', el, extra || null)); };
    const body = [
      h('div.imp-opts',
        f('File origin', encSel),
        f('Delimiter', delSel, customIn),
        f('Text qualifier', qualSel),
        f('Start import at row', startIn),
        f('Date order', dateSel),
        f('Decimal / thousands', decSel, thSel)),
      h('div.btn-row.imp-checks', h('label.check', headerCb, ' My data has headers'), h('label.check', consec, ' Treat consecutive delimiters as one')),
      destBox.childNodes.length ? destBox : null,
      noteBox, grid, h('div.imp-foot', count)
    ];
    syncControls(); render();
    // ----- load -----
    const doLoad = function (fullBytes) {
      if (fullBytes) bytes = fullBytes;
      // the desktop app loads a new workbook in Rust (the same result; JavaScript if Rust fails inside)
      if (opts.rustLoad && opts.dest === 'newWorkbook' && !fullBytes) {
        const columns = [];
        for (let j = 0; j < cols.length; j++) columns.push(typeOf(j));
        opts.rustLoad({ encoding: st.encoding, parse: popts(0), conv: { dateOrder: st.dateOrder, decimal: st.decimal, thousands: st.thousands }, hasHeader: st.hasHeader, columns: columns }, doLoad);
        return;
      }
      let full = text, res;
      if (bytes && !complete) full = TI.decode(bytes, st.encoding);
      res = TI.parse(full, popts(0));
      const fullRows = res.rows;
      const types = [];
      const ncol = fullRows.reduce(function (m, r) { return Math.max(m, r.length); }, 0);
      for (let j = 0; j < ncol; j++) types.push({ type: typeOf(j) });
      const o = Object.assign(copts(), { columns: types });
      if (opts.dest === 'newWorkbook') {
        if (fullRows.length > OX.MAX_ROWS && OX.BigUI && opts.file) {
          OX.Dialogs.confirm('This file has ' + fullRows.length.toLocaleString() + ' rows, more than a sheet can hold (' + OX.MAX_ROWS.toLocaleString() + '). Open it as a data table instead (no row limit)?', function () { OX.BigUI.importCSV(app, opts.file); }, 'Large file', 'Open as Data Table');
          return;
        }
        const wb = OX.Workbook.create(1);
        wb.sheets[0].name = sheetNameFrom(opts.name);
        const out = TI.load(wb, wb.sheets[0], fullRows, Object.assign(o, { direct: true }));
        wb.undoStack = []; wb.redoStack = [];
        opts.onLoad(wb, out);
        return;
      }
      let sheet = app.sheet, r0 = opts.target ? opts.target.r : app.sel.active.r, c0 = opts.target ? opts.target.c : app.sel.active.c;
      let out;
      app.run(function () {
        app.wb.tx(opts.dest === 'paste' ? 'Paste' : 'Import Text', function () {
          if (destNew && destNew.checked) { sheet = app.wb.addSheet(app.wb.uniqueSheetName(sheetNameFrom(opts.name))); r0 = 0; c0 = 0; }
          out = TI.load(app.wb, sheet, fullRows, Object.assign(o, { r0: r0, c0: c0, label: 'Import Text' }));
        });
      });
      if (!out) return;
      if (sheet !== app.sheet) app.activateSheet(app.wb.sheets.indexOf(sheet));
      if (out.rows && out.cols) { app.grid.selectRect({ r1: r0, c1: c0, r2: r0 + out.rows - 1, c2: c0 + out.cols - 1 }, { r: r0, c: c0 }); app.grid.scrollTo(r0, c0); }
      OX.announce('Imported ' + out.rows + ' rows and ' + out.cols + ' columns');
      notes('Notes from importing ' + (opts.name || 'text') + ':', out.notes, 'the import');
    };
    const buttons = [];
    if (opts.dest === 'paste') buttons.push({ label: 'Paste as Plain Text', left: true, action: function () { opts.onPlain && opts.onPlain(); } });
    buttons.push({ label: 'Cancel' });
    buttons.push({ label: opts.dest === 'paste' ? 'Import' : 'Load', primary: true, action: function () { doLoad(); } });
    const d = OX.Dialogs.dialog({ title: (opts.name ? opts.name + ' — ' : '') + 'Import Text', width: 900, body: body, buttons: buttons });
    d.box.classList.add('import-dialog');
    OX.Import.current = { dialog: d, state: st, rows: function () { return rows; }, cols: function () { return cols; }, load: function () { doLoad(); } };
    return d;
  }

  // =====================================================================================================
  // File open routing
  // =====================================================================================================
  function readBytes(file, fn) {
    const reader = new FileReader();
    reader.onerror = function () { OX.app.alert('Could not read the file.'); };
    reader.onload = function () { fn(new Uint8Array(reader.result)); };
    reader.readAsArrayBuffer(file);
  }
  function isNativeJSON(bytes) {
    const head = OX.Utf8.decode(bytes, 0, Math.min(bytes.length, 400));
    return /^\s*\{\s*"format"\s*:\s*"opensheet"/.test(head.replace(/^﻿/, ''));
  }
  function jsonWorkbook(bytes, name) {
    const parsed = OX.JSONIO.parse(bytes);
    const wb = OX.Workbook.create(1);
    wb.sheets[0].name = sheetNameFrom(name);
    OX.JSONIO.toSheet(wb, wb.sheets[0], parsed, { direct: true });
    wb.undoStack = []; wb.redoStack = [];
    wb.recalc();
    wb.importWarnings = (wb.importWarnings || []).concat(parsed.notes || []);
    return wb;
  }
  /** Called from app.openFile; returns true when the file type is handled here. */
  function openFile(app, file, ext, done) {
    const name = file.name || 'Untitled';
    if (ext === 'csv' || ext === 'tsv' || ext === 'txt' || ext === 'prn' || ext === 'tab') {
      readBytes(file, function (bytes) {
        app.run(function () {
          textDialog(app, { bytes: bytes, name: name, dest: 'newWorkbook', file: file, onLoad: function (wb, out) {
            wb.recalc();
            wb.importWarnings = (wb.importWarnings || []).concat(out.notes || []);
            done(wb, 'csv');
          } });
        });
      });
      return true;
    }
    if (ext === 'json') {
      readBytes(file, function (bytes) {
        app.run(function () {
          if (isNativeJSON(bytes)) { done(OX.Native.deserialize(bytes), 'osheet'); return; }
          done(jsonWorkbook(bytes, name), 'json');
        });
      });
      return true;
    }
    if (ext === 'ods' || ext === 'fods') {
      readBytes(file, function (bytes) {
        app.run(function () {
          if (!OX.ODS) throw new Error('OpenDocument support is not available.');
          if (bytes[0] !== 0x50 || bytes[1] !== 0x4B) throw new Error('This file is not a valid .ods spreadsheet.');
          done(OX.ODS.read(bytes), 'ods');
        });
      });
      return true;
    }
    return false;
  }
  function pickFile(accept, fn) {
    const inp = h('input', { type: 'file', accept: accept, hidden: true });
    document.body.appendChild(inp);
    inp.addEventListener('change', function () { const f = inp.files && inp.files[0]; inp.remove(); if (f) fn(f); });
    inp.click();
    setTimeout(function () { if (document.body.contains(inp) && !inp.files.length) inp.remove(); }, 120000);
  }
  function importTextCmd(app) {
    pickFile('.csv,.tsv,.txt,.prn,.tab,text/csv,text/plain', function (file) {
      if (OX.BigUI && shouldUseBigTable(file)) { OX.BigUI.importCSV(app, file); return; }
      readBytes(file, function (bytes) { app.run(function () { textDialog(app, { bytes: bytes, name: file.name, dest: 'sheet' }); }); });
    });
  }
  function importJSONCmd(app) {
    pickFile('.json,application/json', function (file) {
      readBytes(file, function (bytes) {
        app.run(function () {
          const parsed = OX.JSONIO.parse(bytes);
          let sheet = null, res = null;
          app.wb.tx('Import JSON', function () {
            sheet = app.wb.addSheet(app.wb.uniqueSheetName(sheetNameFrom(file.name)));
            res = OX.JSONIO.toSheet(app.wb, sheet, parsed, { label: 'Import JSON' });
          });
          app.activateSheet(app.wb.sheets.indexOf(sheet));
          OX.announce('Imported ' + (res ? res.rows : 0) + ' rows from JSON');
          notes('Notes from importing ' + file.name + ':', parsed.notes, 'the import');
        });
      });
    });
  }

  // =====================================================================================================
  // HTML clipboard (Excel, Google Sheets, web pages)
  // =====================================================================================================
  function cssColor(v) {
    if (!v) return null;
    v = v.trim().toLowerCase();
    if (v === 'transparent' || v === 'inherit' || v === 'initial' || v === 'none' || v === 'windowtext' || v === 'auto') return null;
    let m = /^#([0-9a-f]{3})$/.exec(v);
    if (m) return '#' + m[1].split('').map(function (x) { return x + x; }).join('').toUpperCase();
    m = /^#([0-9a-f]{6})/.exec(v);
    if (m) return '#' + m[1].toUpperCase();
    m = /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?\s*\)$/.exec(v);
    if (m) { if (m[4] !== undefined && +m[4] === 0) return null; return '#' + [m[1], m[2], m[3]].map(function (x) { return (+x).toString(16).padStart(2, '0'); }).join('').toUpperCase(); }
    const named = { black: '#000000', white: '#FFFFFF', red: '#FF0000', green: '#008000', blue: '#0000FF', yellow: '#FFFF00', gray: '#808080', grey: '#808080', orange: '#FFA500', purple: '#800080' };
    return named[v] || null;
  }
  function parseDecls(text) {
    const out = {};
    String(text || '').split(';').forEach(function (d) {
      const i = d.indexOf(':');
      if (i < 0) return;
      out[d.slice(0, i).trim().toLowerCase()] = d.slice(i + 1).trim();
    });
    return out;
  }
  function msoFormat(v) {
    if (!v) return null;
    let s = v.replace(/^["']|["']$/g, '').replace(/\\(.)/g, '$1');
    if (s === '@') return '@';
    const named = { 'short date': 'm/d/yyyy', 'long date': 'dddd, mmmm d, yyyy', 'medium date': 'd-mmm-yy', 'short time': 'h:mm', 'long time': 'h:mm:ss AM/PM', 'medium time': 'h:mm AM/PM', percent: '0.00%', fixed: '0.00', standard: '#,##0.00', general: null, 'general date': 'm/d/yyyy h:mm' };
    if (Object.prototype.hasOwnProperty.call(named, s.toLowerCase())) return named[s.toLowerCase()];
    s = s.replace(/&quot;/g, '"');
    return s || null;
  }
  function borderOf(v) {
    if (!v || /none/.test(v)) return null;
    const m = /([\d.]+)(pt|px)?\s+(solid|dashed|dotted|double)\s*(.*)$/.exec(v.trim());
    if (!m) return null;
    const w = parseFloat(m[1]) * (m[2] === 'px' ? 0.75 : 1);
    const s = m[3] === 'double' ? 'double' : m[3] === 'dashed' ? 'dashed' : m[3] === 'dotted' ? 'dotted' : w >= 2 ? 'thick' : w >= 1.2 ? 'medium' : 'thin';
    return { s: s, c: cssColor(m[4]) || '#000000' };
  }
  function styleFrom(decl) {
    const s = {};
    const fw = decl['font-weight'];
    if (fw && (/bold/.test(fw) || +fw >= 600)) s.b = true;
    if (/italic/.test(decl['font-style'] || '')) s.i = true;
    const td = (decl['text-decoration'] || '') + ' ' + (decl['text-decoration-line'] || '');
    if (/underline/.test(td) || decl['text-underline-style'] && !/none/.test(decl['text-underline-style'])) s.u = true;
    if (/line-through/.test(td)) s.st = true;
    const color = cssColor(decl.color);
    if (color && color !== '#000000') s.color = color;
    const bg = cssColor(decl['background-color'] || (decl.background && decl.background.split(/\s+/).find(function (x) { return cssColor(x); })) || decl.background);
    if (bg && bg !== '#FFFFFF') s.fill = bg;
    const ta = (decl['text-align'] || '').toLowerCase();
    if (ta === 'center' || ta === 'right' || ta === 'left' || ta === 'justify') s.ha = ta;
    const va = (decl['vertical-align'] || '').toLowerCase();
    if (va === 'top' || va === 'middle' || va === 'bottom') s.va = va;
    const fs = /^([\d.]+)(pt|px)$/.exec(decl['font-size'] || '');
    if (fs) { const pt = fs[2] === 'px' ? parseFloat(fs[1]) * 0.75 : parseFloat(fs[1]); if (Math.abs(pt - 11) > 0.6 && Math.abs(pt - 10) > 0.6 && pt >= 6 && pt <= 72) s.sz = Math.round(pt * 2) / 2; }
    if (/wrap|normal/.test(decl['white-space'] || '') && /wrap/.test(decl['white-space'] || '')) s.wrap = true;
    [['border-top', 'bt'], ['border-bottom', 'bb'], ['border-left', 'bl'], ['border-right', 'br']].forEach(function (p) { const b = borderOf(decl[p[0]] || decl.border); if (b) s[p[1]] = b; });
    const nf = msoFormat(decl['mso-number-format']);
    if (nf) s.nf = nf;
    return s;
  }
  function cellText(td) {
    // innerText-like: <br> and block children become line breaks; nbsp -> space
    const clone = td.cloneNode(true);
    clone.querySelectorAll('br').forEach(function (b) { b.replaceWith('\n'); });
    clone.querySelectorAll('p,div').forEach(function (b, i) { if (i) b.insertAdjacentText('beforebegin', '\n'); });
    clone.querySelectorAll('style,script').forEach(function (x) { x.remove(); });
    return clone.textContent.replace(/ /g, ' ').replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '').replace(/[ \t]*\n[ \t]*/g, '\n');
  }
  /** Parse an HTML table into a cell grid. -> {rows: [[{v, s}]], merges, notes} | null */
  function parseHTMLTable(html) {
    if (typeof DOMParser === 'undefined') return null;
    const doc = new DOMParser().parseFromString(html, 'text/html');   // inert document: no scripts or image loads
    const table = doc.querySelector('table');
    if (!table) return null;
    const rules = {};
    doc.querySelectorAll('style').forEach(function (el) {
      const css = el.textContent.replace(/<!--|-->/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
      css.replace(/([^{}]+)\{([^}]*)\}/g, function (m, sel, body) {
        sel.split(',').forEach(function (x) { const k = x.trim().replace(/^td/i, '').replace(/^\./, ''); if (k && /^[\w-]+$/.test(k)) rules[k] = Object.assign(rules[k] || {}, parseDecls(body)); });
        return m;
      });
    });
    const out = [], merges = [], occ = new Set(), notesOut = [];
    const trs = Array.prototype.filter.call(table.querySelectorAll('tr'), function (tr) { return tr.closest('table') === table; });
    let skippedImg = 0;
    trs.forEach(function (tr, r) {
      let c = 0;
      out[r] = out[r] || [];
      Array.prototype.forEach.call(tr.children, function (td) {
        if (!/^t[dh]$/i.test(td.tagName)) return;
        while (occ.has(r * 16384 + c)) c++;
        const rs = Math.max(1, Math.min(10000, parseInt(td.getAttribute('rowspan'), 10) || 1)), cs = Math.max(1, Math.min(1000, parseInt(td.getAttribute('colspan'), 10) || 1));
        let decl = {};
        const trDecl = parseDecls(tr.getAttribute('style'));
        if (tr.className) tr.className.split(/\s+/).forEach(function (k) { if (rules[k]) decl = Object.assign(decl, rules[k]); });
        decl = Object.assign(decl, trDecl);
        if (td.className) td.className.split(/\s+/).forEach(function (k) { if (rules[k]) decl = Object.assign(decl, rules[k]); });
        decl = Object.assign(decl, parseDecls(td.getAttribute('style')));
        if (/^th$/i.test(td.tagName) && !decl['font-weight']) decl['font-weight'] = 'bold';
        td.querySelectorAll('b,strong').length && td.textContent.trim() === Array.prototype.map.call(td.querySelectorAll('b,strong'), function (x) { return x.textContent; }).join('').trim() && (decl['font-weight'] = 'bold');
        td.querySelectorAll('i,em').length && td.textContent.trim() === Array.prototype.map.call(td.querySelectorAll('i,em'), function (x) { return x.textContent; }).join('').trim() && (decl['font-style'] = 'italic');
        if (td.querySelector('img')) skippedImg++;
        const style = styleFrom(decl);
        const text = cellText(td);
        let v = text === '' ? null : text;
        // raw values: Google Sheets (data-sheets-value) and Excel (x:num / x:bool)
        const gs = td.getAttribute('data-sheets-value');
        let raw = false;
        if (gs) {
          try {
            const o = JSON.parse(gs);
            if (o['1'] === 3 && typeof o['3'] === 'number') { v = o['3']; raw = true; }
            else if (o['1'] === 4) { v = !!o['4']; raw = true; }
            else if (o['1'] === 2) { v = String(o['2']); raw = true; }
          } catch (e) { /* ignore */ }
        }
        const xn = td.getAttribute('x:num');
        if (!raw && xn !== null && xn !== undefined) { const n = xn === '' ? NaN : parseFloat(xn); if (isFinite(n)) { v = n; raw = true; } }
        if (!raw && td.getAttribute('x:bool') !== null && td.getAttribute('x:bool') !== undefined) { v = /true/i.test(td.getAttribute('x:bool') || text); raw = true; }
        out[r][c] = { v: v, raw: raw, s: style };
        if (rs > 1 || cs > 1) merges.push({ r1: r, c1: c, r2: r + rs - 1, c2: c + cs - 1 });
        for (let i = 0; i < rs; i++) for (let j = 0; j < cs; j++) { occ.add((r + i) * 16384 + c + j); if (i || j) { out[r + i] = out[r + i] || []; out[r + i][c + j] = out[r + i][c + j] || { v: null, s: style }; } }
        c += cs;
      });
    });
    if (skippedImg) notesOut.push(skippedImg + ' image(s) in the pasted table were not pasted.');
    if (!out.length) return null;
    return { rows: out, merges: merges, notes: notesOut };
  }
  /** Paste an HTML table at target. Returns true if handled. */
  function pasteHTML(app, html, text, target) {
    if (!html || !/<table[\s>]/i.test(html)) return false;
    let parsed;
    try { parsed = parseHTMLTable(html); } catch (e) { console.warn('HTML paste failed, using text', e); return false; }
    if (!parsed) return false;
    const rows = parsed.rows;
    const R = target.r1, C = target.c1;
    let w = 0;
    rows.forEach(function (r) { if (r && r.length > w) w = r.length; });
    if (R + rows.length > OX.MAX_ROWS || C + w > OX.MAX_COLS) throw new Error('The paste area is outside the sheet.');
    const us = { decimal: '.', thousands: ',', dateOrder: 'MDY' };
    const wb = app.wb, sh = app.sheet;
    let kept = 0;
    app.run(function () {
      wb.tx('Paste', function () {
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i] || [];
          for (let j = 0; j < w; j++) {
            const cell = row[j];
            const r = R + i, c = C + j;
            if (!cell) { if (sh.getCell(r, c)) wb.putCell(sh, r, c, { v: undefined, f: undefined, s: undefined }); continue; }
            let v = cell.v, s = Object.assign({}, cell.s), q;
            if (typeof v === 'string' && !cell.raw) {
              if (s.nf === '@') { /* text format: keep as typed */ }
              else {
                const res = TI.convert(v, 'general', us);
                if (res.flag === 'leadingZero' || res.flag === 'precision') kept++;
                v = res.v;
                if (res.nf && !s.nf) s.nf = res.nf;
              }
            }
            if (typeof v === 'string' && s.nf !== '@' && (v[0] === '=' || OX.NumFmt.parseInput(v).value !== v)) q = true;
            const style = OX.Style.intern(s);
            wb.putCell(sh, r, c, { v: v === null ? undefined : v, f: undefined, s: style || undefined, q: q });
          }
        }
        const rect = { r1: R, c1: C, r2: R + rows.length - 1, c2: C + w - 1 };
        let merges = sh.merges.filter(function (m) { return !(m.r1 <= rect.r2 && m.r2 >= rect.r1 && m.c1 <= rect.c2 && m.c2 >= rect.c1); });
        parsed.merges.forEach(function (m) { merges.push({ r1: R + m.r1, c1: C + m.c1, r2: R + m.r2, c2: C + m.c2 }); });
        if (parsed.merges.length || merges.length !== sh.merges.length) wb.setProp(sh, 'merges', merges);
      });
    });
    app.grid.selectRect({ r1: R, c1: C, r2: R + rows.length - 1, c2: C + w - 1 }, { r: R, c: C });
    const ns = parsed.notes.slice();
    if (kept) ns.push(kept + ' value(s) with leading zeros or more than 15 digits were pasted as text so no digits are lost.');
    if (ns.length) notes('Notes from pasting:', ns, 'the paste');
    OX.announce('Pasted ' + rows.length + ' rows and ' + w + ' columns');
    return true;
  }

  /** Large delimited (non-tab) text on the clipboard opens the import preview instead of landing in one column. */
  function maybeImportPaste(app, text, target) {
    if (!text || text.indexOf('\t') >= 0) return false;
    const lines = text.replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n');
    if (lines.length < PASTE_DIALOG_LINES) return false;
    const d = TI.detectDelimiter(text);
    const sample = lines.slice(0, 50);
    const withDelim = sample.filter(function (l) { return l.indexOf(d) >= 0; }).length;
    if (withDelim < sample.length * 0.9) return false;
    textDialog(app, { text: text, name: 'Clipboard', dest: 'paste', target: { r: target.r1, c: target.c1 }, onPlain: function () {
      const rows = OX.Ops.parseTSV(text);
      app.run(function () { const out = OX.Ops.pasteText(app.wb, app.sheet, target, rows); app.grid.selectRect(out, { r: out.r1, c: out.c1 }); });
    } });
    return true;
  }

  // =====================================================================================================
  // Paste Special
  // =====================================================================================================
  const OPS = { add: function (a, b) { return a + b; }, subtract: function (a, b) { return a - b; }, multiply: function (a, b) { return a * b; }, divide: function (a, b) { return b === 0 ? OX.err('#DIV/0!') : a / b; } };
  const OPSYM = { add: '+', subtract: '-', multiply: '*', divide: '/' };
  /** Apply a paste-special to target from rows of source cells {v, f, s, n, q, val}. */
  function applySpecial(app, src, o) {
    const wb = app.wb, sh = app.sheet, F = OX.Formula;
    const target = app.range;
    const R = target.r1, C = target.c1;
    const srcH = src.rows.length, srcW = src.rows[0].length;
    const bh = o.transpose ? srcW : srcH, bw = o.transpose ? srcH : srcW;
    if (R + bh > OX.MAX_ROWS || C + bw > OX.MAX_COLS) throw new Error('The paste area is outside the sheet.');
    wb.tx('Paste Special', function () {
      if (o.what === 'widths') {
        for (let j = 0; j < srcW; j++) { const w = src.colW ? src.colW[j] : undefined; wb.setMapValue(sh.colWidths, C + (o.transpose ? 0 : j), w === undefined ? null : w); }
        return;
      }
      for (let i = 0; i < srcH; i++) for (let j = 0; j < srcW; j++) {
        const s = src.rows[i][j] || {};
        const di = o.transpose ? j : i, dj = o.transpose ? i : j;
        const r = R + di, c = C + dj;
        const sval = s.f ? s.val : s.v;
        const blank = (sval === null || sval === undefined || sval === '') && !s.f;
        if (o.skipBlanks && blank) continue;
        const old = sh.getCell(r, c);
        const oldStyle = old && old.s !== undefined ? old.s : sh.styleAt(r, c);
        let style = oldStyle;
        if (o.what === 'all' || o.what === 'formats' || o.what === 'noBorders') {
          style = s.s || null;
          if (o.what === 'noBorders' && style) style = OX.Style.merge(style, { bt: null, bb: null, bl: null, br: null });
        }
        if (o.what === 'formats') { wb.setStyle(sh, r, c, style); continue; }
        if (o.what === 'notes') { wb.setNote(sh, r, c, s.n || null); continue; }
        // content
        let fields;
        const dr = r - ((src.rect ? src.rect.r1 : 0) + i), dc = c - ((src.rect ? src.rect.c1 : 0) + j);
        if (o.what === 'values' || !s.f) fields = { v: Array.isArray(sval) ? sval[0][0] : sval, f: undefined, q: s.q };
        else fields = { f: src.isCut ? s.f : F.translate(s.f, dr, dc), v: undefined };
        if (o.op && o.op !== 'none' && !blank) {
          const sv = fields.f ? null : fields.v;
          if (typeof sv === 'number' || (fields.f && typeof sval === 'number')) {
            const curVal = sh.getValue(r, c);
            if (old && old.f) {
              const rhs = fields.f ? '(' + F.toString(fields.f) + ')' : OX.numToString(sv);
              try { fields = { f: F.parse('(' + F.toString(old.f) + ')' + OPSYM[o.op] + rhs), v: undefined }; } catch (e) { /* keep plain paste */ }
            } else if (curVal === null || typeof curVal === 'number') {
              const base = curVal === null ? 0 : curVal;
              if (fields.f) fields = { f: F.parse(OX.numToString(base) + OPSYM[o.op] + '(' + F.toString(fields.f) + ')'), v: undefined };
              else fields = { v: OPS[o.op](base, sv), f: undefined };
            } else continue;   // text in the destination: Excel leaves it unchanged
          } else if (blank) continue;
          else if (typeof sv === 'string') continue;
        }
        if (o.op && o.op !== 'none' && blank) continue;
        const cell = Object.assign({}, fields, { s: style || undefined });
        if (o.what === 'all' && s.n) cell.n = s.n;
        wb.putCell(sh, r, c, cell);
      }
    });
    app.grid.selectRect({ r1: R, c1: C, r2: R + bh - 1, c2: C + bw - 1 }, { r: R, c: C });
  }
  function pasteSpecial(app) {
    const internal = app.clip;
    const radio = function (name, value, label, checked, disabled) {
      const i = h('input', { type: 'radio', name: name, value: value, checked: checked, disabled: disabled });
      return h('label.check' + (disabled ? '.disabled' : ''), i, ' ' + label);
    };
    const what = [['all', 'All'], ['formulas', 'Formulas'], ['values', 'Values'], ['formats', 'Formats'], ['notes', 'Notes'], ['widths', 'Column widths'], ['noBorders', 'All except borders']];
    const ops = [['none', 'None'], ['add', 'Add'], ['subtract', 'Subtract'], ['multiply', 'Multiply'], ['divide', 'Divide']];
    const textOnly = !internal;
    const skip = h('input', { type: 'checkbox' }), tr = h('input', { type: 'checkbox' });
    const body = [
      textOnly ? h('p.hint', 'The clipboard holds text from another application, so only values can be pasted.') : null,
      h('div.ps-cols',
        h('fieldset.ps-set', h('legend', 'Paste'), h('div.ps-radios', what.map(function (w) { return radio('psw', w[0], w[1], w[0] === (textOnly ? 'values' : 'all'), textOnly && w[0] !== 'values'); }))),
        h('fieldset.ps-set', h('legend', 'Operation'), h('div.ps-radios', ops.map(function (w) { return radio('pso', w[0], w[1], w[0] === 'none'); })))),
      h('div.btn-row', h('label.check', skip, ' Skip blanks'), h('label.check', tr, ' Transpose'))
    ];
    const d = OX.Dialogs.dialog({ title: 'Paste Special', width: 420, body: body, buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
      const o = {
        what: d.box.querySelector('input[name=psw]:checked').value, op: d.box.querySelector('input[name=pso]:checked').value,
        skipBlanks: skip.checked, transpose: tr.checked
      };
      const go = function (src) { app.run(function () { applySpecial(app, src, o); if (src.isCut) { app.clip = null; app.grid.copyRect = null; } }); };
      if (internal) {
        const simple = o.op === 'none' && !o.skipBlanks && !internal.cut && ((!o.transpose && ['all', 'values', 'formulas', 'formats'].indexOf(o.what) >= 0) || (o.transpose && o.what === 'all'));
        if (simple) { app.doPaste(null, o.transpose ? 'transpose' : o.what); return; }
        go({ rows: internal.rows, rect: internal.rect, colW: internal.colW, isCut: false });
        return;
      }
      const fromText = function (text) {
        if (!text) { app.toast('The clipboard is empty.'); return; }
        const rows = OX.Ops.parseTSV(text);
        const w = rows.reduce(function (m, r) { return Math.max(m, r.length); }, 0);
        go({ rows: rows.map(function (r) { const out = []; for (let j = 0; j < w; j++) { const p = OX.NumFmt.parseInput(r[j] || ''); out.push({ v: p.formula !== undefined ? r[j] : p.value }); } return out; }) });
      };
      if (navigator.clipboard && navigator.clipboard.readText) navigator.clipboard.readText().then(fromText, function () { app.toast('Allow clipboard access, or use ' + (OX.isMac ? '⌘V' : 'Ctrl+V') + ' to paste text from other applications.'); });
      else app.toast('Use ' + (OX.isMac ? '⌘V' : 'Ctrl+V') + ' to paste text from other applications.');
    } }] });
    d.box.classList.add('paste-special-dialog');
    return d;
  }

  // =====================================================================================================
  // Export helpers
  // =====================================================================================================
  function exportJSON(app) { app.saveAs('json'); }

  OX.Import = {
    shouldUseBigTable: shouldUseBigTable, textDialog: textDialog, openFile: openFile, pasteHTML: pasteHTML, parseHTMLTable: parseHTMLTable,
    maybeImportPaste: maybeImportPaste, pasteSpecial: pasteSpecial, applySpecial: applySpecial, jsonWorkbook: jsonWorkbook, isNativeJSON: isNativeJSON,
    importText: importTextCmd, importJSON: importJSONCmd
  };

  OX.events.on('init', function (app) {
    const R = function (d) { OX.CommandRegistry.register(d); };
    R({ id: 'importText', label: 'From Text/CSV…', category: 'Data', keywords: 'import csv tsv txt text file delimited get data load', icon: 'open', run: importTextCmd });
    R({ id: 'importJSON', label: 'From JSON…', category: 'Data', keywords: 'import json file get data load', icon: 'open', run: importJSONCmd });
    R({ id: 'pasteSpecial', label: 'Paste Special…', category: 'Clipboard', shortcut: { mac: 'Mod+Ctrl+V', win: 'Ctrl+Alt+V' }, keywords: 'paste values formats transpose skip blanks add multiply column widths operation', run: pasteSpecial });
    R({ id: 'exportJson', label: 'Export Sheet as JSON', category: 'File', keywords: 'save json array objects', run: exportJSON });
    R({ id: 'exportOds', label: 'Export as OpenDocument (.ods)', category: 'File', keywords: 'save ods libreoffice openoffice opendocument', run: function (a) { a.saveAs('ods'); } });
    // Paste Special: Ctrl+Alt+V (Windows/Linux), Cmd+Ctrl+V (Mac); capture phase so it wins over plain paste
    // keyboard shortcut: in the keymap (keymap.ts)
    void app;
  });
})(globalThis.OX = globalThis.OX || {});
