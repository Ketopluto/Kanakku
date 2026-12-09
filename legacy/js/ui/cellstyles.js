/* Cell Styles gallery (Home › Styles) with Excel's built-in styles, New/Modify/Delete custom styles (wb.cellStyles),
 * and text rotation rendering (style.rot: -90..90 degrees counterclockwise, 255 = vertical stacked) plus Home ›
 * Alignment › Orientation. A cell's applied style name is kept in `style.cs` so modifying a style updates its cells. */
(function (OX) {
  'use strict';
  const h = function () { return OX.h.apply(null, arguments); };

  // ---------- built-in styles (Office theme) ----------
  const ACCENTS = ['#4472C4', '#ED7D31', '#A5A5A5', '#FFC000', '#5B9BD5', '#70AD47'];
  function tint(hex, t) {
    const c = [1, 3, 5].map(function (i) { return parseInt(hex.slice(i, i + 2), 16); });
    return '#' + c.map(function (v) { return Math.round(v + (255 - v) * t).toString(16).padStart(2, '0'); }).join('').toUpperCase();
  }
  const thin = function (c) { return { s: 'thin', c: c }; };
  const box = function (b) { return { bt: b, bb: b, bl: b, br: b }; };
  const TEXT2 = '#44546A';
  const BUILTIN = [
    { group: 'Good, Bad and Neutral', name: 'Normal', style: {} },
    { group: 'Good, Bad and Neutral', name: 'Bad', style: { fill: '#FFC7CE', color: '#9C0006' } },
    { group: 'Good, Bad and Neutral', name: 'Good', style: { fill: '#C6EFCE', color: '#006100' } },
    { group: 'Good, Bad and Neutral', name: 'Neutral', style: { fill: '#FFEB9C', color: '#9C5700' } },
    { group: 'Data and Model', name: 'Calculation', style: Object.assign({ fill: '#F2F2F2', color: '#FA7D00', b: true }, box(thin('#7F7F7F'))) },
    { group: 'Data and Model', name: 'Check Cell', style: Object.assign({ fill: '#A5A5A5', color: '#FFFFFF', b: true }, box({ s: 'double', c: '#3F3F3F' })) },
    { group: 'Data and Model', name: 'Explanatory Text', style: { color: '#7F7F7F', i: true } },
    { group: 'Data and Model', name: 'Input', style: Object.assign({ fill: '#FFCC99', color: '#3F3F76' }, box(thin('#7F7F7F'))) },
    { group: 'Data and Model', name: 'Linked Cell', style: { color: '#FA7D00', bb: { s: 'double', c: '#FF8001' } } },
    { group: 'Data and Model', name: 'Note', style: Object.assign({ fill: '#FFFFCC' }, box(thin('#B2B2B2'))) },
    { group: 'Data and Model', name: 'Output', style: Object.assign({ fill: '#F2F2F2', color: '#3F3F3F', b: true }, box(thin('#3F3F3F'))) },
    { group: 'Data and Model', name: 'Warning Text', style: { color: '#FF0000' } },
    { group: 'Titles and Headings', name: 'Heading 1', style: { sz: 15, b: true, color: TEXT2, bb: { s: 'thick', c: '#4472C4' } } },
    { group: 'Titles and Headings', name: 'Heading 2', style: { sz: 13, b: true, color: TEXT2, bb: { s: 'thick', c: '#A2B8E1' } } },
    { group: 'Titles and Headings', name: 'Heading 3', style: { b: true, color: TEXT2, bb: { s: 'medium', c: '#8EA9DB' } } },
    { group: 'Titles and Headings', name: 'Heading 4', style: { b: true, color: TEXT2 } },
    { group: 'Titles and Headings', name: 'Title', style: { sz: 18, color: TEXT2, font: 'Calibri Light' } },
    { group: 'Titles and Headings', name: 'Total', style: { b: true, bt: thin('#4472C4'), bb: { s: 'double', c: '#4472C4' } } }
  ];
  [['20% - ', 0.8], ['40% - ', 0.6], ['60% - ', 0.4], ['', 0]].forEach(function (v) {
    ACCENTS.forEach(function (a, i) {
      BUILTIN.push({ group: 'Themed Cell Styles', name: v[0] + 'Accent' + (i + 1), style: { fill: v[1] ? tint(a, v[1]) : a, color: v[1] >= 0.6 ? '#000000' : '#FFFFFF' } });
    });
  });
  const NUMBER_STYLES = [
    ['Comma', '_(* #,##0.00_);_(* \\(#,##0.00\\);_(* "-"??_);_(@_)'], ['Comma [0]', '_(* #,##0_);_(* \\(#,##0\\);_(* "-"??_);_(@_)'],
    ['Currency', '_("$"* #,##0.00_);_("$"* \\(#,##0.00\\);_("$"* "-"??_);_(@_)'], ['Currency [0]', '_("$"* #,##0_);_("$"* \\(#,##0\\);_("$"* "-"??_);_(@_)'], ['Percent', '0%']];
  NUMBER_STYLES.forEach(function (n) { BUILTIN.push({ group: 'Number Format', name: n[0], style: { nf: n[1] }, numberOnly: true }); });
  // attributes a (non number-format) cell style controls
  const STYLE_KEYS = ['font', 'sz', 'b', 'i', 'u', 'st', 'color', 'fill', 'bt', 'bb', 'bl', 'br'];

  function customs(wb) { return Array.isArray(wb.cellStyles) ? wb.cellStyles : []; }
  /** All styles, with workbook overrides of built-ins applied. */
  function allStyles(wb) {
    const over = {};
    customs(wb).forEach(function (s) { over[s.name] = s; });
    const out = BUILTIN.map(function (b) { return over[b.name] ? Object.assign({}, b, { style: over[b.name].style, modified: true }) : b; });
    customs(wb).forEach(function (s) { if (!BUILTIN.some(function (b) { return b.name === s.name; })) out.push({ group: 'Custom', name: s.name, style: s.style, custom: true, numberOnly: s.numberOnly }); });
    return out;
  }
  function findStyle(wb, name) { return allStyles(wb).find(function (s) { return s.name.toLowerCase() === String(name).toLowerCase(); }) || null; }
  function patchFor(def) {
    const p = {};
    if (def.numberOnly) { p.nf = def.style.nf || null; p.cs = def.name; return p; }
    STYLE_KEYS.forEach(function (k) { p[k] = def.style[k] !== undefined ? def.style[k] : null; });
    if (def.style.nf !== undefined) p.nf = def.style.nf;
    if (def.name === 'Normal') { p.nf = null; p.ha = null; p.va = null; p.wrap = null; p.ind = null; p.rot = null; }
    p.cs = def.name === 'Normal' ? null : def.name;
    return p;
  }

  const CellStyles = OX.CellStyles = {
    builtin: BUILTIN, all: allStyles, find: findStyle,
    apply: function (app, name) {
      const def = findStyle(app.wb, name);
      if (!def) throw new Error('Unknown cell style: ' + name);
      app.applyStyle(patchFor(def), 'Cell Style');
      OX.announce('Applied cell style ' + def.name);
    },
    /** Create or replace a workbook style (built-in names override the built-in). Cells using it are updated. */
    define: function (app, name, style, numberOnly) {
      const wb = app.wb;
      name = String(name).trim();
      if (!name) throw new Error('Type a style name.');
      app.run(function () {
        wb.tx('Cell Style', function () {
          const list = customs(wb).filter(function (s) { return s.name.toLowerCase() !== name.toLowerCase(); });
          list.push({ name: name, style: Object.assign({}, style), numberOnly: !!numberOnly });
          wb.setProp(wb, 'cellStyles', list);
          // update cells that use this style
          const def = findStyle(wb, name);
          const p = patchFor(def);
          wb.sheets.forEach(function (sh) {
            const upd = [];
            sh.cells.forEach(function (cell, k) { if (cell.s && cell.s.cs === def.name) upd.push(k); });
            upd.forEach(function (k) { wb.setStyle(sh, Math.floor(k / 16384), k % 16384, OX.Style.merge(sh.cells.get(k).s, p)); });
          });
        });
      });
    },
    remove: function (app, name) {
      const wb = app.wb;
      app.run(function () { wb.tx('Delete Cell Style', function () { wb.setProp(wb, 'cellStyles', customs(wb).filter(function (s) { return s.name !== name; })); }); });
    }
  };

  // ---------- gallery ----------
  function tile(app, def, close) {
    const s = def.style;
    const b = h('button.cs-tile', { type: 'button', title: def.name + (def.modified ? ' (modified)' : ''), 'data-name': def.name });
    const label = h('span.cs-label', def.name);
    b.style.background = s.fill || '#FFFFFF';
    label.style.color = s.color || '#000000';
    if (s.b) label.style.fontWeight = '700';
    if (s.i) label.style.fontStyle = 'italic';
    if (s.font) label.style.fontFamily = '"' + s.font + '", ' + OX.DEFAULT_FONT_STACK;
    if (s.sz) label.style.fontSize = Math.min(16, Math.max(11, s.sz * 0.9)) + 'px';
    const bc = function (x) { return x ? (x.s === 'thick' ? 3 : x.s === 'medium' ? 2 : x.s === 'double' ? 3 : 1) + 'px ' + (x.s === 'double' ? 'double ' : 'solid ') + (x.c || '#000') : ''; };
    if (s.bt) b.style.borderTop = bc(s.bt);
    if (s.bb) b.style.borderBottom = bc(s.bb);
    if (s.bl) b.style.borderLeft = bc(s.bl);
    if (s.br) b.style.borderRight = bc(s.br);
    b.appendChild(label);
    const cur = app.activeStyle().cs || (Object.keys(app.activeStyle()).length ? null : 'Normal');
    if (cur === def.name) { b.classList.add('current'); b.setAttribute('aria-pressed', 'true'); }
    b.addEventListener('click', function () { close(); setTimeout(function () { app.cmd('cellStyle', def.name); }, 0); });
    b.addEventListener('contextmenu', function (e) {
      e.preventDefault(); e.stopPropagation();
      const items = [{ label: 'Apply', action: function () { app.cmd('cellStyle', def.name); } }, { label: 'Modify…', action: function () { styleDialog(app, def); } }, { label: 'Duplicate…', action: function () { styleDialog(app, Object.assign({}, def, { name: def.name + ' 2', custom: true, modified: false }), true); } }];
      if (def.custom) items.push({ label: 'Delete', action: function () { CellStyles.remove(app, def.name); } });
      if (def.modified) items.push({ label: 'Reset to Built-in', action: function () { CellStyles.remove(app, def.name); } });
      OX.Menu.open(items, e.clientX, e.clientY);
    });
    return b;
  }
  function gallery(app) {
    const wrap = h('div.cs-gallery', { role: 'group', 'aria-label': 'Cell styles' });
    const close = function () { OX.Menu.closeAll(); };
    const groups = [];
    allStyles(app.wb).forEach(function (d) { let g = groups.find(function (x) { return x.name === d.group; }); if (!g) { g = { name: d.group, items: [] }; groups.push(g); } g.items.push(d); });
    groups.forEach(function (g) {
      wrap.appendChild(h('div.cs-group-title', g.name));
      const grid = h('div.cs-grid');
      g.items.forEach(function (d) { grid.appendChild(tile(app, d, close)); });
      wrap.appendChild(grid);
    });
    wrap.appendChild(h('div.cs-actions',
      h('button.cs-action', { type: 'button', onclick: function () { close(); styleDialog(app, null); } }, 'New Cell Style…'),
      h('span.cs-hint', 'Right-click a style to modify it')));
    // arrow-key navigation between tiles
    wrap.addEventListener('keydown', function (e) {
      const tiles = Array.from(wrap.querySelectorAll('.cs-tile, .cs-action'));
      const i = tiles.indexOf(document.activeElement);
      if (i < 0) return;
      const cols = 4;
      let j = -1;
      if (e.key === 'ArrowRight') j = i + 1; else if (e.key === 'ArrowLeft') j = i - 1; else if (e.key === 'ArrowDown') j = i + cols; else if (e.key === 'ArrowUp') j = i - cols;
      else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); document.activeElement.click(); return; }
      else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); e.stopPropagation(); const r = document.activeElement.getBoundingClientRect(); document.activeElement.dispatchEvent(new MouseEvent('contextmenu', { clientX: r.left + 8, clientY: r.bottom, bubbles: true })); return; }
      else return;
      e.preventDefault(); e.stopPropagation();
      j = Math.max(0, Math.min(tiles.length - 1, j));
      tiles[j].focus();
    });
    setTimeout(function () { const t = wrap.querySelector('.cs-tile.current') || wrap.querySelector('.cs-tile'); if (t) t.focus(); }, 0);
    return wrap;
  }
  CellStyles.gallery = gallery;

  /** New / Modify Cell Style dialog: name + which attribute groups, formats taken from the active cell or edited. */
  function styleDialog(app, def, forceNew) {
    const isNew = !def || forceNew;
    const base = def ? Object.assign({}, def.style) : (function () { const s = Object.assign({}, app.activeStyle()); delete s.cs; delete s.unlocked; delete s.hideFormula; return s; })();
    const name = h('input', { type: 'text', value: def ? def.name : 'Style ' + (customs(app.wb).length + 1), 'aria-label': 'Style name', disabled: !isNew && !def.custom && !def.modified && false });
    if (!isNew) name.disabled = true;
    const fill = h('input', { type: 'color', value: base.fill || '#FFFFFF', 'aria-label': 'Fill color' });
    const noFill = h('input', { type: 'checkbox', checked: !base.fill });
    const color = h('input', { type: 'color', value: base.color || '#000000', 'aria-label': 'Font color' });
    const bold = h('input', { type: 'checkbox', checked: !!base.b }), ital = h('input', { type: 'checkbox', checked: !!base.i });
    const size = h('input', { type: 'number', min: 1, max: 409, value: base.sz || 11, style: { width: '70px' }, 'aria-label': 'Font size' });
    const nf = h('input', { type: 'text', value: base.nf || 'General', 'aria-label': 'Number format' });
    const border = h('select', { 'aria-label': 'Border' });
    [['keep', 'Keep current borders'], ['none', 'No border'], ['box', 'Thin box'], ['bottom', 'Bottom (thick)'], ['total', 'Top thin, bottom double']].forEach(function (o) { border.appendChild(h('option', { value: o[0] }, o[1])); });
    const preview = h('div.cs-preview', 'AaBbCc 1,234.50');
    const upd = function () {
      preview.style.background = noFill.checked ? '#FFFFFF' : fill.value;
      preview.style.color = color.value; preview.style.fontWeight = bold.checked ? '700' : '400'; preview.style.fontStyle = ital.checked ? 'italic' : 'normal';
      preview.style.fontSize = Math.min(24, (parseFloat(size.value) || 11) * 4 / 3) + 'px';
    };
    [fill, noFill, color, bold, ital, size].forEach(function (x) { x.addEventListener('input', upd); x.addEventListener('change', upd); });
    upd();
    const field = function (l, i) { return h('label.field', h('span.field-label', l), i); };
    OX.Dialogs.dialog({ title: isNew ? 'New Cell Style' : 'Modify Cell Style', width: 440, body: [
      field('Style name', name),
      h('div.grid3', h('div', field('Fill', fill), h('label.check', noFill, ' No fill')), field('Font color', color), field('Size', size)),
      h('div.grid3', h('label.check', bold, ' Bold'), h('label.check', ital, ' Italic'), field('Border', border)),
      field('Number format', nf), h('div.field-label', 'Preview'), preview,
      h('p.hint', isNew ? 'New styles start from the active cell\'s formatting.' : 'Cells that use this style are updated.')],
    buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
      const nm = name.value.trim();
      if (!nm) { name.focus(); return false; }
      if (isNew && findStyle(app.wb, nm)) { OX.Dialogs.alert('A style named "' + nm + '" already exists.'); return false; }
      const s = {};
      STYLE_KEYS.forEach(function (k) { if (base[k] !== undefined) s[k] = base[k]; });
      if (noFill.checked) delete s.fill; else s.fill = fill.value.toUpperCase();
      if (color.value.toUpperCase() === '#000000') delete s.color; else s.color = color.value.toUpperCase();
      if (bold.checked) s.b = true; else delete s.b;
      if (ital.checked) s.i = true; else delete s.i;
      const sz = parseFloat(size.value) || 11; if (sz !== 11) s.sz = sz; else delete s.sz;
      if (nf.value.trim() && nf.value.trim() !== 'General') s.nf = nf.value.trim();
      const B = border.value;
      if (B !== 'keep') { delete s.bt; delete s.bb; delete s.bl; delete s.br; }
      if (B === 'box') Object.assign(s, box(thin('#7F7F7F')));
      if (B === 'bottom') s.bb = { s: 'thick', c: '#4472C4' };
      if (B === 'total') { s.bt = thin('#4472C4'); s.bb = { s: 'double', c: '#4472C4' }; }
      CellStyles.define(app, nm, s, def && def.numberOnly);
      if (isNew) CellStyles.apply(app, nm);
    } }] });
  }
  CellStyles.dialog = styleDialog;

  // ---------- text rotation rendering (called from Grid.drawText) ----------
  OX.Grid.prototype.drawRotatedText = function (t, text, font, fontPx, color, ha, va, st) {
    const ctx = this.ctx, z = this.zoom;
    const pad = 3 * Math.max(0.6, z);
    text = String(text).replace(/\r?\n/g, ' ');
    ctx.save();
    ctx.beginPath(); ctx.rect(t.x, t.y, t.w - 1, t.h - 1); ctx.clip();
    ctx.font = font; ctx.fillStyle = color;
    if (st.rot === 255) {
      // vertical stacked: one character per line
      const lh = fontPx * 1.1;
      const chars = Array.from(text);
      const total = chars.length * lh;
      let y0 = va === 'top' ? t.y + pad : (va === 'middle' || va === 'center') ? t.y + (t.h - total) / 2 : t.y + t.h - pad - total;
      if (y0 < t.y + pad) y0 = t.y + pad;
      ctx.textBaseline = 'top';
      for (let i = 0; i < chars.length; i++) {
        const cw = this.measure(font, chars[i]);
        const x = ha === 'right' ? t.x + t.w - pad - cw : ha === 'left' ? t.x + pad : t.x + (t.w - cw) / 2;
        ctx.fillText(chars[i], x, y0 + i * lh);
      }
      ctx.restore();
      return;
    }
    const a = Math.max(-90, Math.min(90, st.rot)) * Math.PI / 180;
    const tw = this.measure(font, text);
    const bw = Math.abs(tw * Math.cos(a)) + Math.abs(fontPx * Math.sin(a)), bh = Math.abs(tw * Math.sin(a)) + Math.abs(fontPx * Math.cos(a));
    // rotated text defaults: left-aligned when angled up, right-aligned when angled down (like Excel)
    if (!st.ha || st.ha === 'general') ha = a > 0 ? 'left' : a < 0 ? 'right' : ha;
    const cx = ha === 'right' ? t.x + t.w - pad - bw / 2 : ha === 'center' ? t.x + t.w / 2 : t.x + pad + bw / 2;
    const cy = va === 'top' ? t.y + pad + bh / 2 : (va === 'middle' || va === 'center') ? t.y + t.h / 2 : t.y + t.h - pad - bh / 2;
    ctx.translate(cx, cy);
    ctx.rotate(-a);
    ctx.textBaseline = 'middle';
    ctx.fillText(text, -tw / 2, 0);
    if (st.u || st.st) this.decorate(st, -tw / 2, fontPx * 0.32, tw, fontPx, color);
    ctx.restore();
  };

  // ---------- ribbon: Cell Styles in Home › Styles, Orientation in Home › Alignment ----------
  OX.ICONS.cellStyles = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="1.5" y="3" width="6" height="4" fill="#C6EFCE" stroke="currentColor" stroke-width="1"/><rect x="8.5" y="3" width="6" height="4" fill="#FFC7CE" stroke="currentColor" stroke-width="1"/><rect x="1.5" y="9" width="6" height="4" fill="#FFEB9C" stroke="currentColor" stroke-width="1"/><rect x="8.5" y="9" width="6" height="4" fill="#4472C4" stroke="currentColor" stroke-width="1"/></svg>';
  // "ab" set on a slant with an arrow along it (Excel's Orientation), drawn as strokes so it stays sharp
  OX.ICONS.orientation = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 11.5 L4.2 5.5 L6.4 11.5 M2.9 9.2 H5.5"/><path d="M7.6 3.6 V11.5 M7.6 8.4 C7.6 6.8 10.6 6.8 10.6 9 C10.6 11.2 7.6 11.2 7.6 9.6"/><path d="M8.5 14 L14 8.5 M14 8.5 H11.4 M14 8.5 V11.1"/></g></svg>';
  const ORIENT = [[45, 'Angle Counterclockwise'], [-45, 'Angle Clockwise'], [255, 'Vertical Text'], [90, 'Rotate Text Up'], [-90, 'Rotate Text Down']];
  function orientMenu(app) {
    const cur = app.activeStyle().rot || 0;
    return ORIENT.map(function (o) { return { label: o[1], checked: cur === o[0], action: function () { app.cmd('orientation', o[0]); } }; })
      .concat([{ sep: true }, { label: 'Format Cell Alignment…', action: function () { app.cmd('formatCells', 'align'); } }]);
  }
  (function wrapDefs() {
    const defs0 = OX.Ribbon.defs;
    if (defs0._oxCellStyles) return;
    const w = function (app) {
      const defs = defs0.apply(this, arguments);
      const home = defs.find(function (t) { return t.id === 'home'; });
      if (home) {
        const styles = home.groups.find(function (g) { return g.label === 'Styles'; });
        if (styles && !styles.items.some(function (i) { return i._cs; })) styles.items.push({ _cs: true, big: true, icon: 'cellStyles', label: 'Cell Styles', menu: function () { return [{ element: gallery(app) }]; } });
        const al = home.groups.find(function (g) { return g.label === 'Alignment'; });
        if (al && al.items[0] && al.items[0].row && !al.items[0].row.some(function (i) { return i._or; })) al.items[0].row.push({ _or: true, icon: 'orientation', title: 'Orientation', menu: function () { return orientMenu(app); }, active: function (st) { return !!st.rot; } });
      }
      return defs;
    };
    w._oxCellStyles = true;
    OX.Ribbon.defs = w;
  })();

  /** Like Excel, make rows tall enough for rotated text in the selection (only ever grows rows). */
  function growRows(a, rot) {
    const sh = a.sheet, g = a.grid;
    a.sel.ranges.forEach(function (r) {
      const r2 = Math.min(r.r2, r.r1 + 500), c2 = Math.min(r.c2, r.c1 + 200);
      for (let i = r.r1; i <= r2; i++) {
        let need = 0;
        for (let j = r.c1; j <= c2; j++) {
          const v = sh.getValue(i, j);
          if (v === null) continue;
          const st = sh.styleAt(i, j) || {};
          const fpx = (st.sz || 11) * 4 / 3;
          const tw = g.measure(OX.fontCss(st, 1), String(g.displayFor(i, j, v, st).text));
          const hgt = rot === 255 ? String(v).length * fpx * 1.1 + 8 : Math.abs(tw * Math.sin(rot * Math.PI / 180)) + Math.abs(fpx * Math.cos(rot * Math.PI / 180)) + 8;
          need = Math.max(need, Math.ceil(hgt));
        }
        if (need > sh.rowHeight(i) && !sh.isRowHidden(i)) a.wb.setMapValue(sh.rowHeights, i, Math.min(409, need));
      }
    });
  }

  OX.events.on('init', function (app) {
    const reg = OX.CommandRegistry.register;
    reg({ id: 'cellStyle', label: 'Apply Cell Style…', category: 'Styles', icon: 'cellStyles', keywords: 'cell styles gallery good bad neutral heading title total accent', run: function (a, name) {
      if (name) { CellStyles.apply(a, name); return; }
      const r = document.querySelector('#ribbon') ? document.querySelector('#ribbon').getBoundingClientRect() : { left: 100, bottom: 120 };
      OX.Menu.open([{ element: gallery(a) }], Math.max(8, r.left + 300), r.bottom + 2);
    } });
    allStyles(app.wb).forEach(function (d) {
      reg({ id: 'cellStyle.' + d.name.replace(/\W+/g, '_'), label: 'Cell Style: ' + d.name, category: 'Styles', keywords: 'cell style ' + d.group.toLowerCase(), run: function (a) { CellStyles.apply(a, d.name); } });
    });
    reg({ id: 'newCellStyle', label: 'New Cell Style…', category: 'Styles', keywords: 'create custom cell style', run: function (a) { styleDialog(a, null); } });
    reg({ id: 'orientation', label: 'Text Orientation', category: 'Alignment', palette: false, run: function (a, deg) {
      const cur = a.activeStyle().rot || 0, rot = cur === deg ? null : deg;
      a.run(function () {
        a.wb.tx('Orientation', function () {
          a.sel.ranges.forEach(function (r) { OX.Ops.applyStyle(a.wb, a.sheet, r, { rot: rot }); });
          if (rot) growRows(a, rot);
        });
      });
    } });
    ORIENT.forEach(function (o) { reg({ id: 'orientation.' + String(o[0]).replace('-', 'm'), label: o[1], category: 'Alignment', icon: 'orientation', keywords: 'orientation rotate text angle vertical', run: function (a) { a.cmd('orientation', o[0]); } }); });
  });
})(globalThis.OX = globalThis.OX || {});
