/* Printing / PDF export: renders the active sheet's used range as an HTML table and opens the
 * browser print dialog (which offers "Save as PDF" on macOS and Windows). */
(function (OX) {
  'use strict';
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  function borderCss(b) {
    if (!b) return '';
    const w = b.s === 'medium' ? 2 : b.s === 'thick' ? 3 : 1;
    const st = b.s === 'dashed' ? 'dashed' : b.s === 'dotted' || b.s === 'hair' ? 'dotted' : b.s === 'double' ? 'double' : 'solid';
    return (b.s === 'double' ? 3 : w) + 'px ' + st + ' ' + (b.c || '#000');
  }

  /** HTML table for a rect of a sheet. */
  function tableHTML(app, sheet, rect, gridlines) {
    const cf = OX.Ops.condFormatEvaluator(app.wb, sheet);
    const covered = new Set();
    let html = '<table class="print-table' + (gridlines ? ' gridlines' : '') + '"><colgroup>';
    for (let c = rect.c1; c <= rect.c2; c++) html += '<col style="width:' + sheet.colWidth(c) + 'px">';
    html += '</colgroup>';
    for (let r = rect.r1; r <= rect.r2; r++) {
      if (sheet.isRowHidden(r)) continue;
      html += '<tr style="height:' + sheet.rowHeight(r) + 'px">';
      for (let c = rect.c1; c <= rect.c2; c++) {
        if (sheet.hiddenCols.has(c) || covered.has(r * 16384 + c)) continue;
        const m = sheet.mergeAt(r, c);
        let span = '';
        if (m && m.r1 === r && m.c1 === c) {
          for (let i = m.r1; i <= m.r2; i++) for (let j = m.c1; j <= m.c2; j++) if (i !== r || j !== c) covered.add(i * 16384 + j);
          span = ' rowspan="' + (m.r2 - m.r1 + 1) + '" colspan="' + (m.c2 - m.c1 + 1) + '"';
        }
        let st = sheet.displayStyle(r, c) || {};
        const rule = cf ? cf(r, c) : null;
        if (rule && rule.style) st = Object.assign({}, st, rule.style);
        const v = sheet.getValue(r, c);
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
        css += 'text-align:' + ha + ';';
        css += 'vertical-align:' + (st.va === 'middle' || st.va === 'center' ? 'middle' : st.va === 'top' ? 'top' : 'bottom') + ';';
        css += st.wrap ? 'white-space:pre-wrap;' : 'white-space:pre;';
        if (st.ind) css += 'padding-left:' + (3 + st.ind * 9) + 'px;';
        if (st.bt) css += 'border-top:' + borderCss(st.bt) + ';';
        if (st.bb) css += 'border-bottom:' + borderCss(st.bb) + ';';
        if (st.bl) css += 'border-left:' + borderCss(st.bl) + ';';
        if (st.br) css += 'border-right:' + borderCss(st.br) + ';';
        html += '<td' + span + ' style="' + css + '">' + esc(f.text) + '</td>';
      }
      html += '</tr>';
    }
    return html + '</table>';
  }

  function printRect(app) {
    const sh = app.sheet, r = app.range;
    if (!(r.r1 === r.r2 && r.c1 === r.c2) && !OX.Ops.isFullCols(r) && !OX.Ops.isFullRows(r) && app._printSelection) return r;
    const ext = sh.usedExtent();
    let r2 = Math.max(0, ext.r2), c2 = Math.max(0, ext.c2);
    sh.merges.forEach(function (m) { r2 = Math.max(r2, m.r2); c2 = Math.max(c2, m.c2); });
    return { r1: 0, c1: 0, r2: r2, c2: c2 };
  }

  OX.Print = {
    tableHTML: tableHTML,
    print: function (app) {
      const h = OX.h;
      const scope = document.createElement('select');
      [['sheet', 'Active sheet'], ['selection', 'Selection'], ['workbook', 'Entire workbook']].forEach(function (o) { const op = document.createElement('option'); op.value = o[0]; op.textContent = o[1]; scope.appendChild(op); });
      const orient = document.createElement('select');
      [['portrait', 'Portrait'], ['landscape', 'Landscape']].forEach(function (o) { const op = document.createElement('option'); op.value = o[0]; op.textContent = o[1]; orient.appendChild(op); });
      const grid = h('input', { type: 'checkbox' });
      const fit = h('input', { type: 'checkbox', checked: true });
      OX.Dialogs.dialog({ title: 'Print', width: 380, body: [
        h('label.field', h('span.field-label', 'Print'), scope), h('label.field', h('span.field-label', 'Orientation'), orient),
        h('label.check', grid, ' Print gridlines'), h('label.check', fit, ' Fit all columns on one page'),
        h('p.hint', 'Choose “Save as PDF” as the printer to export a PDF.')],
      buttons: [{ label: 'Cancel' }, { label: 'Print', primary: true, action: function () {
        const host = document.getElementById('print-root');
        let html = '<style>@page { size: ' + orient.value + '; margin: 12mm; }</style>';
        const sheets = scope.value === 'workbook' ? app.wb.sheets : [app.sheet];
        sheets.forEach(function (sh, i) {
          const saved = app.sheet;
          app.sheet = sh;
          app._printSelection = scope.value === 'selection';
          const rect = printRect(app);
          app._printSelection = false;
          app.sheet = saved;
          html += '<section class="print-sheet' + (fit.checked ? ' fit' : '') + '"' + (i ? ' style="page-break-before:always"' : '') + '>' + (sheets.length > 1 ? '<h2>' + esc(sh.name) + '</h2>' : '') + tableHTML(app, sh, rect, grid.checked) + '</section>';
        });
        host.innerHTML = html;
        setTimeout(function () { window.print(); }, 50);
      } }] });
    },
    toHTMLDocument: function (app) {
      const sh = app.sheet;
      return '<!doctype html><html><head><meta charset="utf-8"><title>' + esc(sh.name) + '</title><style>table{border-collapse:collapse;font-family:Calibri,Carlito,Arial,sans-serif;font-size:11pt}td{padding:1px 4px;overflow:hidden}table.gridlines td{border:1px solid #d4d4d4}</style></head><body>' + tableHTML(app, sh, printRect(app), true) + '</body></html>';
    }
  };
  window.addEventListener('afterprint', function () { const r = document.getElementById('print-root'); if (r) r.innerHTML = ''; });
})(globalThis.OX = globalThis.OX || {});
