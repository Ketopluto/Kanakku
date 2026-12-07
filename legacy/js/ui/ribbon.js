/* Ribbon toolbar, dropdown/context menus and color pickers. */
(function (OX) {
  'use strict';

  // ---------- Icons (inline SVG, 16x16 viewBox, currentColor) ----------
  const P = function (d, extra) { return '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"' + (extra || '') + '>' + d + '</svg>'; };
  const L = function (x1, y1, x2, y2, w) { return '<line x1="' + x1 + '" y1="' + y1 + '" x2="' + x2 + '" y2="' + y2 + '" stroke="currentColor" stroke-width="' + (w || 1.4) + '" stroke-linecap="round"/>'; };
  const ICONS = {
    undo: P('<path d="M5 3 L2 6 L5 9" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M2.5 6 H10 a3.5 3.5 0 0 1 0 7 H7" fill="none" stroke="currentColor" stroke-width="1.5"/>'),
    redo: P('<path d="M11 3 L14 6 L11 9" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M13.5 6 H6 a3.5 3.5 0 0 0 0 7 H9" fill="none" stroke="currentColor" stroke-width="1.5"/>'),
    save: P('<path d="M2.5 2.5 H11 L13.5 5 V13.5 H2.5 Z" fill="none" stroke="currentColor" stroke-width="1.3"/><rect x="5" y="2.5" width="5" height="3.5" fill="none" stroke="currentColor" stroke-width="1.2"/><rect x="4.5" y="9" width="7" height="4.5" fill="none" stroke="currentColor" stroke-width="1.2"/>'),
    paste: P('<rect x="3" y="3" width="10" height="11.5" rx="1" fill="none" stroke="currentColor" stroke-width="1.3"/><rect x="5.5" y="1.5" width="5" height="3" rx=".8" fill="currentColor"/>'),
    cut: P('<circle cx="4.5" cy="12" r="2" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="11.5" cy="12" r="2" fill="none" stroke="currentColor" stroke-width="1.3"/>' + L(5.8, 10.5, 11, 2) + L(10.2, 10.5, 5, 2)),
    copy: P('<rect x="5" y="5" width="8.5" height="9" rx="1" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M3 11 V2.5 H10" fill="none" stroke="currentColor" stroke-width="1.3"/>'),
    painter: P('<rect x="2" y="2" width="10" height="4" rx="1" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M12 4 H14 V8 H8 V10" fill="none" stroke="currentColor" stroke-width="1.3"/><rect x="6.8" y="10" width="2.4" height="4.5" fill="currentColor"/>'),
    bold: '<b class="glyph">B</b>', italic: '<i class="glyph serif">I</i>', underline: '<u class="glyph">U</u>', strike: '<s class="glyph">ab</s>',
    grow: '<span class="glyph sm">A<sup>▲</sup></span>', shrink: '<span class="glyph sm">A<sup>▼</sup></span>',
    alignLeft: P(L(2, 3, 14, 3) + L(2, 6.5, 10, 6.5) + L(2, 10, 14, 10) + L(2, 13.5, 10, 13.5)),
    alignCenter: P(L(2, 3, 14, 3) + L(4, 6.5, 12, 6.5) + L(2, 10, 14, 10) + L(4, 13.5, 12, 13.5)),
    alignRight: P(L(2, 3, 14, 3) + L(6, 6.5, 14, 6.5) + L(2, 10, 14, 10) + L(6, 13.5, 14, 13.5)),
    alignTop: P(L(2, 2, 14, 2) + '<path d="M8 4 V14 M5 7 L8 4 L11 7" fill="none" stroke="currentColor" stroke-width="1.4"/>'),
    alignMiddle: P(L(2, 8, 14, 8) + '<path d="M8 1 V6 M6 4 L8 6 L10 4 M8 15 V10 M6 12 L8 10 L10 12" fill="none" stroke="currentColor" stroke-width="1.3"/>'),
    alignBottom: P(L(2, 14, 14, 14) + '<path d="M8 2 V12 M5 9 L8 12 L11 9" fill="none" stroke="currentColor" stroke-width="1.4"/>'),
    wrap: P(L(2, 3, 14, 3) + '<path d="M2 7.5 H12 a2.5 2.5 0 0 1 0 5 H8 M9.5 10.5 L7.5 12.5 L9.5 14.5" fill="none" stroke="currentColor" stroke-width="1.3"/>' + L(2, 12.5, 5, 12.5)),
    merge: P('<rect x="1.5" y="3.5" width="13" height="9" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M4 8 H12 M10 6 L12 8 L10 10 M6 6 L4 8 L6 10" fill="none" stroke="currentColor" stroke-width="1.2"/>'),
    indentInc: P(L(7, 3, 14, 3) + L(7, 6.5, 14, 6.5) + L(7, 10, 14, 10) + L(2, 13.5, 14, 13.5) + '<path d="M2 5 L5 7 L2 9 Z" fill="currentColor"/>'),
    indentDec: P(L(7, 3, 14, 3) + L(7, 6.5, 14, 6.5) + L(7, 10, 14, 10) + L(2, 13.5, 14, 13.5) + '<path d="M5 5 L2 7 L5 9 Z" fill="currentColor"/>'),
    currency: '<span class="glyph">$</span>', percent: '<span class="glyph">%</span>', comma: '<span class="glyph">,</span>',
    decInc: '<span class="glyph xs">.0<sub>→</sub>.00</span>', decDec: '<span class="glyph xs">.00<sub>→</sub>.0</span>',
    borders: P('<rect x="2" y="2" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1" stroke-dasharray="1.5 1.5"/>' + L(2, 14, 14, 14, 2)),
    fill: P('<path d="M3 8 L8 3 L13 8 L8 13 Z" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M13 9 q1.5 2 0 3 q-1.5 -1 0 -3" fill="currentColor"/>'),
    fontColor: '<span class="glyph">A</span>',
    sum: '<span class="glyph">Σ</span>', fx: '<span class="glyph serif"><i>fx</i></span>',
    sortAsc: P('<text x="1" y="7" font-size="6.5" font-family="sans-serif" fill="currentColor">A</text><text x="1" y="15" font-size="6.5" font-family="sans-serif" fill="currentColor">Z</text><path d="M12 2 V13 M9.5 10.5 L12 13 L14.5 10.5" fill="none" stroke="currentColor" stroke-width="1.3"/>'),
    sortDesc: P('<text x="1" y="7" font-size="6.5" font-family="sans-serif" fill="currentColor">Z</text><text x="1" y="15" font-size="6.5" font-family="sans-serif" fill="currentColor">A</text><path d="M12 2 V13 M9.5 10.5 L12 13 L14.5 10.5" fill="none" stroke="currentColor" stroke-width="1.3"/>'),
    filter: P('<path d="M2 3 H14 L9.5 8.5 V13.5 L6.5 12 V8.5 Z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>'),
    find: P('<circle cx="6.5" cy="6.5" r="4" fill="none" stroke="currentColor" stroke-width="1.4"/>' + L(9.5, 9.5, 14, 14, 1.8)),
    clear: P('<path d="M9 2 L14 7 L8 13 H5 L2 10 Z" fill="none" stroke="currentColor" stroke-width="1.3"/>' + L(6, 6, 11, 11) + L(8, 14, 14, 14)),
    insertRow: P('<rect x="2" y="2" width="12" height="4" fill="none" stroke="currentColor"/><rect x="2" y="10" width="12" height="4" fill="none" stroke="currentColor"/>' + L(8, 6.5, 8, 9.5) + L(6.5, 8, 9.5, 8)),
    deleteRow: P('<rect x="2" y="2" width="12" height="4" fill="none" stroke="currentColor"/><rect x="2" y="10" width="12" height="4" fill="none" stroke="currentColor"/>' + L(6, 6.5, 10, 9.5) + L(10, 6.5, 6, 9.5)),
    format: P('<rect x="2" y="2" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.2"/>' + L(2, 6, 14, 6, 1) + L(2, 10, 14, 10, 1) + L(6, 2, 6, 14, 1)),
    cond: P('<rect x="2" y="2" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.2"/><rect x="3" y="3" width="5" height="4" fill="#E15759"/><rect x="8" y="7.5" width="5" height="3" fill="#59A14F"/><rect x="3" y="10.5" width="5" height="2.5" fill="#F1CE63"/>'),
    chartColumn: P('<rect x="2" y="8" width="3" height="6" fill="#4E79A7"/><rect x="6.5" y="4" width="3" height="10" fill="#F28E2B"/><rect x="11" y="6" width="3" height="8" fill="#59A14F"/>'),
    chartBar: P('<rect x="2" y="2" width="8" height="3" fill="#4E79A7"/><rect x="2" y="6.5" width="12" height="3" fill="#F28E2B"/><rect x="2" y="11" width="6" height="3" fill="#59A14F"/>'),
    chartLine: P('<path d="M1.5 13 L5 8 L8.5 10 L14.5 3" fill="none" stroke="#4E79A7" stroke-width="1.8" stroke-linejoin="round"/>'),
    chartPie: P('<circle cx="8" cy="8" r="6" fill="#4E79A7"/><path d="M8 8 V2 A6 6 0 0 1 14 8 Z" fill="#F28E2B"/><path d="M8 8 L14 8 A6 6 0 0 1 10 13.6 Z" fill="#59A14F"/>'),
    chartArea: P('<path d="M1.5 14 L1.5 9 L5 6 L9 9 L14.5 3 L14.5 14 Z" fill="#4E79A7" opacity=".85"/>'),
    chartScatter: P('<circle cx="4" cy="11" r="1.5" fill="#4E79A7"/><circle cx="7" cy="7" r="1.5" fill="#4E79A7"/><circle cx="10" cy="9" r="1.5" fill="#4E79A7"/><circle cx="12.5" cy="4" r="1.5" fill="#4E79A7"/>'),
    pivot: P('<rect x="2" y="2" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.2"/>' + L(2, 5.5, 14, 5.5, 1) + L(5.5, 2, 5.5, 14, 1) + '<rect x="2" y="2" width="3.5" height="3.5" fill="currentColor" opacity=".35"/>'),
    note: P('<path d="M2.5 2.5 H13.5 V10.5 H8 L5 13.5 V10.5 H2.5 Z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>'),
    name: P('<rect x="1.5" y="4" width="13" height="8" rx="1" fill="none" stroke="currentColor" stroke-width="1.2"/><text x="3.5" y="10.5" font-size="6" font-family="sans-serif" fill="currentColor">abc</text>'),
    calc: P('<rect x="3" y="1.5" width="10" height="13" rx="1" fill="none" stroke="currentColor" stroke-width="1.2"/><rect x="5" y="3.5" width="6" height="3" fill="currentColor"/><circle cx="6" cy="9" r=".8" fill="currentColor"/><circle cx="10" cy="9" r=".8" fill="currentColor"/><circle cx="6" cy="12" r=".8" fill="currentColor"/><circle cx="10" cy="12" r=".8" fill="currentColor"/>'),
    freeze: P('<rect x="2" y="2" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.2"/><rect x="2" y="2" width="12" height="3.5" fill="currentColor" opacity=".35"/><rect x="2" y="2" width="3.5" height="12" fill="currentColor" opacity=".35"/>'),
    zoom: P('<circle cx="6.5" cy="6.5" r="4.5" fill="none" stroke="currentColor" stroke-width="1.3"/>' + L(10, 10, 14, 14, 1.8) + L(4.5, 6.5, 8.5, 6.5) + L(6.5, 4.5, 6.5, 8.5)),
    grid: P('<rect x="2" y="2" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1"/>' + L(2, 6, 14, 6, 1) + L(2, 10, 14, 10, 1) + L(6, 2, 6, 14, 1) + L(10, 2, 10, 14, 1)),
    textcols: P('<rect x="2" y="3" width="5" height="10" fill="none" stroke="currentColor" stroke-width="1.2"/><rect x="9" y="3" width="5" height="10" fill="none" stroke="currentColor" stroke-width="1.2"/>'),
    dedupe: P('<rect x="2" y="2" width="9" height="4" fill="none" stroke="currentColor"/><rect x="5" y="9" width="9" height="4" fill="none" stroke="currentColor"/>' + L(11, 3, 14, 6) + L(14, 3, 11, 6)),
    validate: P('<rect x="2" y="2" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M4.5 8 L7 10.5 L11.5 5.5" fill="none" stroke="#2E9E46" stroke-width="1.6"/>'),
    open: P('<path d="M1.5 4 H6 L7.5 5.5 H14.5 V13 H1.5 Z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>'),
    newdoc: P('<path d="M3.5 1.5 H9.5 L12.5 4.5 V14.5 H3.5 Z M9.5 1.5 V4.5 H12.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>'),
    print: P('<rect x="4" y="1.5" width="8" height="4" fill="none" stroke="currentColor" stroke-width="1.2"/><rect x="1.5" y="5.5" width="13" height="6" rx="1" fill="none" stroke="currentColor" stroke-width="1.2"/><rect x="4" y="9.5" width="8" height="5" fill="none" stroke="currentColor" stroke-width="1.2"/>'),
    sheet: P('<rect x="2" y="2" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.2"/>' + L(8, 5, 8, 11) + L(5, 8, 11, 8)),
    help: P('<circle cx="8" cy="8" r="6.3" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M6 6.3 a2 2 0 1 1 2.8 1.8 c-.7.3 -.8.8 -.8 1.5" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="8" cy="11.6" r=".8" fill="currentColor"/>'),
    keyboard: P('<rect x="1.5" y="4" width="13" height="8" rx="1" fill="none" stroke="currentColor" stroke-width="1.2"/>' + L(4, 9.5, 12, 9.5) + '<circle cx="4" cy="6.5" r=".6" fill="currentColor"/><circle cx="6.5" cy="6.5" r=".6" fill="currentColor"/><circle cx="9" cy="6.5" r=".6" fill="currentColor"/><circle cx="11.5" cy="6.5" r=".6" fill="currentColor"/>')
  };
  OX.ICONS = ICONS;

  // ---------- Menus ----------
  const Menu = {
    stack: [],
    open: function (items, x, y, opts) {
      Menu.closeAll();
      return Menu._open(items, x, y, 0, opts);
    },
    _open: function (items, x, y, depth, opts) {
      const el = document.createElement('div');
      el.className = 'menu';
      el.setAttribute('role', 'menu');
      el.tabIndex = -1;
      let focusIdx = -1;
      const entries = [];
      items.forEach(function (it) {
        if (!it) return;
        if (it.sep) { const s = document.createElement('div'); s.className = 'menu-sep'; el.appendChild(s); return; }
        if (it.header) { const h = document.createElement('div'); h.className = 'menu-header'; h.textContent = it.header; el.appendChild(h); return; }
        if (it.element) { el.appendChild(it.element); return; }
        const row = document.createElement('div');
        row.className = 'menu-item' + (it.disabled ? ' disabled' : '') + (it.checked ? ' checked' : '');
        row.setAttribute('role', 'menuitem');
        const check = document.createElement('span'); check.className = 'mi-check'; check.textContent = it.checked ? '✓' : '';
        const icon = document.createElement('span'); icon.className = 'mi-icon';
        if (it.icon && ICONS[it.icon]) icon.innerHTML = ICONS[it.icon];
        if (it.color !== undefined) { icon.innerHTML = '<span class="swatch" style="background:' + (it.color || 'transparent') + '"></span>'; }
        const label = document.createElement('span'); label.className = 'mi-label'; label.textContent = it.label;
        if (it.style) label.setAttribute('style', it.style);
        const sc = document.createElement('span'); sc.className = 'mi-shortcut'; sc.textContent = it.shortcut || (it.submenu ? '›' : '');
        row.appendChild(check); row.appendChild(icon); row.appendChild(label); row.appendChild(sc);
        const activate = function () {
          if (it.disabled) return;
          if (it.submenu) {
            Menu.closeFrom(depth + 1);
            const r = row.getBoundingClientRect();
            Menu._open(it.submenu, r.right - 2, r.top - 4, depth + 1);
            return;
          }
          Menu.closeAll();
          if (it.action) setTimeout(it.action, 0);
        };
        row.addEventListener('mouseenter', function () {
          entries.forEach(function (e) { e.row.classList.remove('hover'); });
          row.classList.add('hover');
          focusIdx = entries.findIndex(function (e) { return e.row === row; });
          if (it.submenu && !it.disabled) activate(); else Menu.closeFrom(depth + 1);
        });
        row.addEventListener('mousedown', function (e) { e.preventDefault(); });
        row.addEventListener('click', function (e) { e.stopPropagation(); activate(); });
        entries.push({ row: row, it: it, activate: activate });
        el.appendChild(row);
      });
      document.body.appendChild(el);
      // keep on screen
      const r = el.getBoundingClientRect();
      const W = window.innerWidth, H = window.innerHeight;
      let left = x, top = y;
      if (left + r.width > W - 4) left = Math.max(4, depth ? x - r.width - (opts && opts.parentWidth || 200) : W - r.width - 4);
      if (top + r.height > H - 4) top = Math.max(4, H - r.height - 4);
      el.style.left = left + 'px'; el.style.top = top + 'px';
      el.addEventListener('keydown', function (e) {
        const enabled = entries.filter(function (x) { return !x.it.disabled; });
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          let i = enabled.findIndex(function (x) { return x.row.classList.contains('hover'); });
          i = e.key === 'ArrowDown' ? (i + 1) % enabled.length : (i - 1 + enabled.length) % enabled.length;
          entries.forEach(function (x) { x.row.classList.remove('hover'); });
          if (enabled[i]) enabled[i].row.classList.add('hover');
        } else if (e.key === 'Enter' || (e.key === 'ArrowRight')) {
          e.preventDefault();
          const cur = enabled.find(function (x) { return x.row.classList.contains('hover'); });
          if (cur) cur.activate();
        } else if (e.key === 'Escape' || e.key === 'ArrowLeft') {
          e.preventDefault();
          if (depth === 0 || e.key === 'Escape') Menu.closeAll(); else Menu.closeFrom(depth);
        }
      });
      Menu.stack[depth] = el;
      void focusIdx;
      setTimeout(function () { el.focus({ preventScroll: true }); }, 0);
      return el;
    },
    closeFrom: function (depth) {
      while (Menu.stack.length > depth) { const m = Menu.stack.pop(); if (m) m.remove(); }
    },
    closeAll: function () {
      const had = Menu.stack.length > 0;
      Menu.closeFrom(0);
      if (had && Menu.onClose) Menu.onClose();
    }
  };
  document.addEventListener('mousedown', function (e) {
    if (!Menu.stack.length) return;
    if (e.target.closest && e.target.closest('.menu')) return;
    Menu.closeAll();
  }, true);
  window.addEventListener('blur', function () { Menu.closeAll(); });
  OX.Menu = Menu;

  // ---------- Color picker ----------
  const THEME_COLORS = [
    ['#FFFFFF', '#000000', '#E7E6E6', '#44546A', '#4472C4', '#ED7D31', '#A5A5A5', '#FFC000', '#5B9BD5', '#70AD47'],
    ['#F2F2F2', '#7F7F7F', '#D0CECE', '#D6DCE4', '#D9E2F3', '#FBE5D5', '#EDEDED', '#FFF2CC', '#DEEBF6', '#E2EFD9'],
    ['#D8D8D8', '#595959', '#AEABAB', '#ADB9CA', '#B4C6E7', '#F7CBAC', '#DBDBDB', '#FEE599', '#BDD7EE', '#C5E0B3'],
    ['#BFBFBF', '#3F3F3F', '#757070', '#8496B0', '#8EAADB', '#F4B183', '#C9C9C9', '#FFD965', '#9CC3E5', '#A8D08D'],
    ['#A5A5A5', '#262626', '#3A3838', '#323F4F', '#2F5496', '#C55A11', '#7B7B7B', '#BF9000', '#2E75B5', '#538135'],
    ['#7F7F7F', '#0C0C0C', '#171616', '#222A35', '#1F3864', '#833C0B', '#525252', '#7F6000', '#1E4E79', '#375623']
  ];
  const STANDARD = ['#C00000', '#FF0000', '#FFC000', '#FFFF00', '#92D050', '#00B050', '#00B0F0', '#0070C0', '#002060', '#7030A0'];
  function colorPalette(onPick, noneLabel) {
    const box = document.createElement('div');
    box.className = 'palette';
    const none = document.createElement('div');
    none.className = 'palette-none';
    none.textContent = noneLabel || 'Automatic';
    none.addEventListener('click', function () { Menu.closeAll(); onPick(null); });
    box.appendChild(none);
    const addRow = function (cols, cls) {
      const row = document.createElement('div'); row.className = 'palette-row ' + (cls || '');
      cols.forEach(function (c) {
        const s = document.createElement('button');
        s.className = 'palette-swatch'; s.style.background = c; s.title = c; s.type = 'button';
        s.addEventListener('mousedown', function (e) { e.preventDefault(); });
        s.addEventListener('click', function () { Menu.closeAll(); onPick(c); });
        row.appendChild(s);
      });
      box.appendChild(row);
    };
    const h1 = document.createElement('div'); h1.className = 'palette-label'; h1.textContent = 'Theme Colors'; box.appendChild(h1);
    THEME_COLORS.forEach(function (r, i) { addRow(r, i === 0 ? 'first' : ''); });
    const h2 = document.createElement('div'); h2.className = 'palette-label'; h2.textContent = 'Standard Colors'; box.appendChild(h2);
    addRow(STANDARD);
    const more = document.createElement('label');
    more.className = 'palette-more';
    more.textContent = 'More Colors…';
    const inp = document.createElement('input'); inp.type = 'color';
    inp.addEventListener('change', function () { Menu.closeAll(); onPick(inp.value.toUpperCase()); });
    more.appendChild(inp);
    box.appendChild(more);
    return box;
  }
  OX.colorPalette = colorPalette;

  // ---------- Ribbon definition ----------
  const FONTS = ['Calibri', 'Arial', 'Helvetica', 'Times New Roman', 'Georgia', 'Verdana', 'Tahoma', 'Trebuchet MS', 'Courier New', 'Segoe UI', 'Cambria', 'Consolas', 'Garamond', 'Comic Sans MS', 'Impact'];
  const SIZES = [8, 9, 10, 11, 12, 14, 16, 18, 20, 22, 24, 26, 28, 36, 48, 72];
  const NUMFMTS = [
    ['General', 'General'], ['Number', '0.00'], ['Currency', '$#,##0.00'], ['Accounting', '_($* #,##0.00_);_($* (#,##0.00);_($* "-"??_);_(@_)'],
    ['Short Date', 'm/d/yyyy'], ['Long Date', 'dddd, mmmm d, yyyy'], ['Time', 'h:mm:ss AM/PM'], ['Percentage', '0.00%'],
    ['Fraction', '# ?/?'], ['Scientific', '0.00E+00'], ['Text', '@']
  ];

  function fnCategoryMenu(app, cat) {
    const names = Object.keys(OX.FnHelp || {}).filter(function (n) { return OX.FnHelp[n].c === cat && OX.Functions[n]; }).sort();
    return names.map(function (n) { return { label: n, action: function () { app.cmd('insertFn', n); } }; });
  }

  function tabs(app) {
    const c = function (id, arg) { return function () { app.cmd(id, arg); }; };
    const mod = OX.isMac ? '⌘' : 'Ctrl+';
    return [
      { id: 'file', label: 'File', groups: [
        { label: 'Workbook', items: [
          { big: true, icon: 'newdoc', label: 'New', cmd: 'new' },
          { big: true, icon: 'open', label: 'Open', cmd: 'open', title: 'Open .xlsx, .csv, .tsv or .osheet (' + mod + 'O)' },
          { big: true, icon: 'save', label: 'Save', cmd: 'save', title: 'Save (' + mod + 'S)' },
          { big: true, icon: 'save', label: 'Save As', cmd: 'saveAs' }
        ] },
        // desktop app: recently opened and saved files (js/ui/recent.js), AutoSave (js/ui/autosave.js)
        ...(OX.recentMenu ? [{ label: 'Recent', items: [
          { big: true, icon: 'open', label: 'Recent', title: 'Open a recently used file', menu: function () { return OX.recentMenu(app); } },
          { stack: [{ label: 'Open Recent…', cmd: 'openRecent' }, { label: 'AutoSave', cmd: 'toggleAutosave', active: function () { return OX.Settings.get('autosave', true) === true; } }] }
        ] }] : []),
        { label: 'Export', items: [
          { icon: 'save', label: 'Workbook (.xlsx)', cmd: 'exportXlsx' },
          { icon: 'save', label: 'CSV (active sheet)', cmd: 'exportCsv' },
          { icon: 'save', label: 'Kanakku Workbook (.osheet)', cmd: 'exportOsheet' },
          { icon: 'save', label: 'OpenDocument (.ods)', cmd: 'exportOds' },
          { icon: 'save', label: 'JSON (active sheet)', cmd: 'exportJson' }
        ] },
        { label: 'Print', items: [{ big: true, icon: 'print', label: 'Print / PDF', cmd: 'print', title: 'Print or save as PDF (' + mod + 'P)' }] }
      ] },
      { id: 'home', label: 'Home', groups: [
        { label: 'Clipboard', items: [
          { big: true, icon: 'paste', label: 'Paste', cmd: 'paste', menu: function () { return [
            { label: 'Paste', action: c('paste') }, { label: 'Paste Values', action: c('pasteValues') }, { label: 'Paste Formulas', action: c('pasteFormulas') },
            { label: 'Paste Formatting', action: c('pasteFormats') }, { label: 'Transpose', action: c('pasteTranspose') }, { sep: true }, { label: 'Paste Special…', action: c('pasteSpecial') }]; } },
          { stack: [
            { icon: 'cut', label: 'Cut', cmd: 'cut', title: 'Cut (' + mod + 'X)' },
            { icon: 'copy', label: 'Copy', cmd: 'copy', title: 'Copy (' + mod + 'C)' },
            { icon: 'painter', label: 'Format Painter', cmd: 'formatPainter' }
          ] }
        ] },
        { label: 'Font', items: [
          { row: [
            { select: 'font', options: FONTS, width: 120, onChange: function (v) { app.cmd('fontFamily', v); }, editable: true },
            { select: 'size', options: SIZES, width: 48, onChange: function (v) { app.cmd('fontSize', v); }, editable: true },
            { icon: 'grow', cmd: 'growFont', title: 'Increase Font Size' }, { icon: 'shrink', cmd: 'shrinkFont', title: 'Decrease Font Size' }
          ] },
          { row: [
            { icon: 'bold', cmd: 'bold', toggle: 'b', title: 'Bold (' + mod + 'B)' },
            { icon: 'italic', cmd: 'italic', toggle: 'i', title: 'Italic (' + mod + 'I)' },
            { icon: 'underline', cmd: 'underline', toggle: 'u', title: 'Underline (' + mod + 'U)' },
            { icon: 'strike', cmd: 'strike', toggle: 'st', title: 'Strikethrough' },
            { icon: 'borders', title: 'Borders', menu: function () { return borderMenu(app); }, split: function () { app.cmd('borders', app.lastBorder || 'bottom'); } },
            { icon: 'fill', title: 'Fill Color', color: 'fill', split: function () { app.cmd('fillColor', app.lastFill === undefined ? '#FFFF00' : app.lastFill); }, palette: function (v) { app.lastFill = v; app.cmd('fillColor', v); }, noneLabel: 'No Fill' },
            { icon: 'fontColor', title: 'Font Color', color: 'font', split: function () { app.cmd('fontColor', app.lastFont === undefined ? '#FF0000' : app.lastFont); }, palette: function (v) { app.lastFont = v; app.cmd('fontColor', v); } }
          ] }
        ] },
        { label: 'Alignment', items: [
          { row: [
            { icon: 'alignTop', cmd: 'alignTop', title: 'Top Align', active: function (st) { return st.va === 'top'; } },
            { icon: 'alignMiddle', cmd: 'alignMiddle', title: 'Middle Align', active: function (st) { return st.va === 'middle' || st.va === 'center'; } },
            { icon: 'alignBottom', cmd: 'alignBottom', title: 'Bottom Align', active: function (st) { return !st.va || st.va === 'bottom'; } },
            { icon: 'wrap', cmd: 'wrap', label: 'Wrap Text', toggle: 'wrap' }
          ] },
          { row: [
            { icon: 'alignLeft', cmd: 'alignLeft', title: 'Align Left', active: function (st) { return st.ha === 'left'; } },
            { icon: 'alignCenter', cmd: 'alignCenter', title: 'Center', active: function (st) { return st.ha === 'center'; } },
            { icon: 'alignRight', cmd: 'alignRight', title: 'Align Right', active: function (st) { return st.ha === 'right'; } },
            { icon: 'indentDec', cmd: 'indentDec', title: 'Decrease Indent' }, { icon: 'indentInc', cmd: 'indentInc', title: 'Increase Indent' },
            { icon: 'merge', label: 'Merge & Center', cmd: 'mergeCenter', menu: function () { return [
              { label: 'Merge & Center', action: c('mergeCenter') }, { label: 'Merge Across', action: c('mergeAcross') },
              { label: 'Merge Cells', action: c('mergeCells') }, { label: 'Unmerge Cells', action: c('unmerge') }]; } }
          ] }
        ] },
        { label: 'Number', items: [
          { row: [{ select: 'numfmt', options: NUMFMTS.map(function (x) { return x[0]; }).concat(['More Number Formats…']), width: 130, onChange: function (v) {
            if (v === 'More Number Formats…') { app.cmd('formatCells', 'number'); return; }
            const f = NUMFMTS.find(function (x) { return x[0] === v; }); if (f) app.cmd('numberFormat', f[1]);
          } }] },
          { row: [
            { icon: 'currency', cmd: 'accounting', title: 'Accounting Number Format', menu: function () { return [
              { label: '$ English (United States)', action: c('accounting') }, { label: 'Currency $', action: c('currency') },
              { label: '€ Euro', action: function () { app.setNumFmt('[$€-x-euro2] #,##0.00'); } },
              { label: '£ English (UK)', action: function () { app.setNumFmt('[$£-809]#,##0.00'); } },
              { label: '¥ Japanese', action: function () { app.setNumFmt('[$¥-411]#,##0'); } },
              { label: '₹ Indian', action: function () { app.setNumFmt('[$₹-4009] #,##0.00'); } }]; } },
            { icon: 'percent', cmd: 'percent', title: 'Percent Style' }, { icon: 'comma', cmd: 'comma', title: 'Comma Style' },
            { icon: 'decInc', cmd: 'decInc', title: 'Increase Decimal' }, { icon: 'decDec', cmd: 'decDec', title: 'Decrease Decimal' }
          ] }
        ] },
        { label: 'Styles', items: [
          { big: true, icon: 'cond', label: 'Conditional Formatting', menu: function () { return condMenu(app); } },
          { big: true, icon: 'format', label: 'Format Cells', cmd: 'formatCells' }
        ] },
        { label: 'Cells', items: [
          { stack: [
            { icon: 'insertRow', label: 'Insert', menu: function () { return [
              { label: 'Insert Cells…', action: c('insertDialog') }, { label: 'Insert Sheet Rows', action: c('insertRows') },
              { label: 'Insert Sheet Columns', action: c('insertCols') }, { label: 'Insert Sheet', action: c('insertSheet') }]; } },
            { icon: 'deleteRow', label: 'Delete', menu: function () { return [
              { label: 'Delete Cells…', action: c('deleteDialog') }, { label: 'Delete Sheet Rows', action: c('deleteRows') },
              { label: 'Delete Sheet Columns', action: c('deleteCols') }, { label: 'Delete Sheet', action: c('deleteSheet') }]; } },
            { icon: 'format', label: 'Format', menu: function () { return [
              { header: 'Cell Size' }, { label: 'Row Height…', action: c('rowHeight') }, { label: 'AutoFit Row Height', action: c('autofitRows') },
              { label: 'Column Width…', action: c('colWidth') }, { label: 'AutoFit Column Width', action: c('autofitCols') }, { label: 'Default Width…', action: c('defaultWidth') },
              { header: 'Visibility' }, { label: 'Hide Rows', action: c('hideRows') }, { label: 'Hide Columns', action: c('hideCols') },
              { label: 'Unhide Rows', action: c('unhideRows') }, { label: 'Unhide Columns', action: c('unhideCols') },
              { header: 'Organize Sheets' }, { label: 'Rename Sheet', action: c('renameSheet') }, { label: 'Duplicate Sheet', action: c('duplicateSheet') },
              { sep: true }, { label: 'Format Cells…', action: c('formatCells') }]; } }
          ] }
        ] },
        { label: 'Editing', items: [
          { stack: [
            { icon: 'sum', label: 'AutoSum', cmd: 'autosum', menu: function () { return ['SUM', 'AVERAGE', 'COUNT', 'MAX', 'MIN'].map(function (f) { return { label: f === 'COUNT' ? 'Count Numbers' : f.charAt(0) + f.slice(1).toLowerCase(), action: function () { app.cmd('autosum', f); } }; }).concat([{ sep: true }, { label: 'More Functions…', action: c('insertFunction') }]); } },
            { icon: 'fill', label: 'Fill', menu: function () { return [
              { label: 'Down', shortcut: mod + 'D', action: c('fillDown') }, { label: 'Right', shortcut: mod + 'R', action: c('fillRight') },
              { label: 'Up', action: c('fillUp') }, { label: 'Left', action: c('fillLeft') }, { sep: true }, { label: 'Series…', action: c('fillSeries') }]; } },
            { icon: 'clear', label: 'Clear', menu: function () { return [
              { label: 'Clear All', action: c('clearAll') }, { label: 'Clear Formats', action: c('clearFormats') },
              { label: 'Clear Contents', action: c('clearContents') }, { label: 'Clear Notes', action: c('clearNotes') }]; } }
          ] },
          { big: true, icon: 'sortAsc', label: 'Sort', menu: function () { return [
            { label: 'Sort A to Z', icon: 'sortAsc', action: c('sortAsc') }, { label: 'Sort Z to A', icon: 'sortDesc', action: c('sortDesc') },
            { label: 'Custom Sort…', action: c('customSort') }]; } },
          { big: true, icon: 'find', label: 'Find & Select', menu: function () { return [
            { label: 'Find…', shortcut: mod + 'F', action: c('find') }, { label: 'Replace…', shortcut: OX.isMac ? '⌃H' : 'Ctrl+H', action: c('replace') },
            { label: 'Go To…', shortcut: OX.isMac ? '⌘G' : 'Ctrl+G', action: c('goto') }, { label: 'Go To Special…', action: c('gotoSpecial') }]; } }
        ] },
        // its own group, a toggle: one click turns filtering on for the data around the selection, the next off
        { label: 'Filter', items: [
          { big: true, icon: 'filter', label: 'Filter', cmd: 'filter', title: 'Filter (' + (OX.isMac ? '⇧⌘F' : 'Ctrl+Shift+L') + '): turn filter buttons on or off',
            active: function () { return !!app.sheet.autoFilter; } },
          { stack: [{ label: 'Clear', cmd: 'clearFilter' }, { label: 'Reapply', cmd: 'reapplyFilter' }] }
        ] }
      ] },
      { id: 'insert', label: 'Insert', groups: [
        { label: 'Tables', items: [{ big: true, icon: 'pivot', label: 'PivotTable', cmd: 'pivot' }, { big: true, icon: 'pv_recommend', label: 'Recommended PivotTables', cmd: 'pivot.recommended' }] },
        { label: 'Charts', items: [
          { big: true, icon: 'ch_recommend', label: 'Recommended Charts', cmd: 'chart.recommended' },
          { big: true, icon: 'chartColumn', label: 'Column', cmd: 'chart', arg: 'column', menu: function () { return chartMenu(app, ['column', 'column-stacked', 'column-percent']); } },
          { big: true, icon: 'chartBar', label: 'Bar', cmd: 'chart', arg: 'bar', menu: function () { return chartMenu(app, ['bar', 'bar-stacked', 'bar-percent']); } },
          { big: true, icon: 'chartLine', label: 'Line', cmd: 'chart', arg: 'line', menu: function () { return chartMenu(app, ['line', 'line-markers', 'area', 'area-stacked']); } },
          { big: true, icon: 'chartPie', label: 'Pie', cmd: 'chart', arg: 'pie', menu: function () { return chartMenu(app, ['pie', 'doughnut']); } },
          { big: true, icon: 'chartScatter', label: 'Scatter', cmd: 'chart', arg: 'scatter', menu: function () { return chartMenu(app, ['scatter', 'scatter-lines', 'bubble']); } },
          { stack: [{ icon: 'ch_combo', label: 'Combo', cmd: 'chart', arg: 'combo' }, { icon: 'ch_histogram', label: 'Histogram', cmd: 'chart', arg: 'histogram' }, { icon: 'chartArea', label: 'Area', cmd: 'chart', arg: 'area-stacked' }] }
        ] },
        { label: 'Cells', items: [
          { big: true, icon: 'insertRow', label: 'Rows', cmd: 'insertRows' },
          { big: true, icon: 'insertRow', label: 'Columns', cmd: 'insertCols' },
          { big: true, icon: 'sheet', label: 'Sheet', cmd: 'insertSheet' }
        ] },
        { label: 'Other', items: [
          { big: true, icon: 'fx', label: 'Function', cmd: 'insertFunction' },
          { big: true, icon: 'note', label: 'Note', cmd: 'insertNote' }
        ] }
      ] },
      { id: 'formulas', label: 'Formulas', groups: [
        { label: 'Function Library', items: [
          { big: true, icon: 'fx', label: 'Insert Function', cmd: 'insertFunction' },
          { big: true, icon: 'sum', label: 'AutoSum', cmd: 'autosum' },
          { stack: [
            { label: 'Financial', menu: function () { return fnCategoryMenu(app, 'Financial'); } },
            { label: 'Logical', menu: function () { return fnCategoryMenu(app, 'Logical'); } },
            { label: 'Text', menu: function () { return fnCategoryMenu(app, 'Text'); } }
          ] },
          { stack: [
            { label: 'Date & Time', menu: function () { return fnCategoryMenu(app, 'Date & Time'); } },
            { label: 'Lookup & Reference', menu: function () { return fnCategoryMenu(app, 'Lookup & Reference'); } },
            { label: 'Math & Trig', menu: function () { return fnCategoryMenu(app, 'Math & Trig'); } }
          ] },
          { stack: [
            { label: 'Statistical', menu: function () { return fnCategoryMenu(app, 'Statistical'); } },
            { label: 'Information', menu: function () { return fnCategoryMenu(app, 'Information'); } },
            { label: 'Engineering', menu: function () { return fnCategoryMenu(app, 'Engineering'); } }
          ] },
          { stack: [{ label: 'More Functions', menu: function () { return ['Database', 'Compatibility', 'Web'].map(function (cat) { return { label: cat, submenu: fnCategoryMenu(app, cat) }; }); } }] }
        ] },
        { label: 'Defined Names', items: [
          { big: true, icon: 'name', label: 'Name Manager', cmd: 'nameManager' },
          { big: true, icon: 'name', label: 'Define Name', cmd: 'defineName' }
        ] },
        // Formula Auditing group: added by js/ui/audit.js via OX.Ribbon.addGroup
        { label: 'Calculation', items: [
          { big: true, icon: 'calc', label: 'Options', menu: function () { return [
            { label: 'Automatic', checked: app.wb.calcMode !== 'manual', action: c('calcAuto') },
            { label: 'Manual', checked: app.wb.calcMode === 'manual', action: c('calcManual') }]; } },
          { big: true, icon: 'calc', label: 'Calculate Now', cmd: 'calcNow', title: 'F9' }
        ] }
      ] },
      { id: 'data', label: 'Data', groups: [
        { label: 'Get Data', items: [{ big: true, icon: 'open', label: 'From Text/CSV', cmd: 'importText' }, { big: true, icon: 'open', label: 'From JSON', cmd: 'importJSON' }] },
        { label: 'Sort & Filter', items: [
          { stack: [{ icon: 'sortAsc', label: 'Sort A→Z', cmd: 'sortAsc' }, { icon: 'sortDesc', label: 'Sort Z→A', cmd: 'sortDesc' }] },
          { big: true, icon: 'sortAsc', label: 'Sort', cmd: 'customSort' },
          { big: true, icon: 'filter', label: 'Filter', cmd: 'filter', active: function () { return !!app.sheet.autoFilter; } },
          { stack: [{ label: 'Clear', cmd: 'clearFilter' }, { label: 'Reapply', cmd: 'reapplyFilter' }] }
        ] },
        { label: 'Data Tools', items: [
          { big: true, icon: 'textcols', label: 'Text to Columns', cmd: 'textToColumns' },
          { big: true, icon: 'dedupe', label: 'Remove Duplicates', cmd: 'removeDuplicates' },
          { big: true, icon: 'validate', label: 'Data Validation', cmd: 'validation' }
        ] },
        // js/ui/outline.js
        { label: 'Outline', items: [
          { stack: [{ label: 'Group', cmd: 'outline.group', title: 'Group rows or columns (' + (OX.isMac ? '⇧⌘K' : 'Alt+Shift+Right') + ')' }, { label: 'Ungroup', cmd: 'outline.ungroup', title: 'Ungroup (' + (OX.isMac ? '⇧⌘J' : 'Alt+Shift+Left') + ')' }, { label: 'Clear Outline', cmd: 'outline.clear' }] },
          { stack: [{ label: 'Show Detail', cmd: 'outline.showDetail' }, { label: 'Hide Detail', cmd: 'outline.hideDetail' }] }
        ] }
      ] },
      { id: 'view', label: 'View', groups: [
        { label: 'Show', items: [
          { check: 'Gridlines', get: function () { return app.sheet.showGrid !== false; }, cmd: 'gridlines' },
          { check: 'Formula Bar', get: function () { return !document.body.classList.contains('no-formula-bar'); }, cmd: 'formulaBar' },
          { check: 'Headings', get: function () { return app.grid.showHeaders; }, cmd: 'headings' }
        ] },
        { label: 'Zoom', items: [
          { big: true, icon: 'zoom', label: 'Zoom In', cmd: 'zoomIn' }, { big: true, icon: 'zoom', label: 'Zoom Out', cmd: 'zoomOut' },
          { big: true, icon: 'zoom', label: '100%', cmd: 'zoom100' }, { big: true, icon: 'zoom', label: 'Zoom to Selection', cmd: 'zoomSelection' }
        ] },
        { label: 'Window', items: [
          { big: true, icon: 'freeze', label: 'Freeze Panes', menu: function () { return [
            { label: app.sheet.freezeRows || app.sheet.freezeCols ? 'Unfreeze Panes' : 'Freeze Panes', action: c('freezePanes') },
            { label: 'Freeze Top Row', action: c('freezeTopRow') }, { label: 'Freeze First Column', action: c('freezeFirstCol') }]; } }
        ] },
        { label: 'Appearance', items: [
          { big: true, icon: 'fill', label: 'Accent Color', menu: function () { return [
            ['#217346', 'Green (default)'], ['#2B579A', 'Blue'], ['#7719AA', 'Purple'], ['#C43E1C', 'Orange'], ['#B7472A', 'Red'], ['#038387', 'Teal'], ['#5C5C5C', 'Graphite'], ['#E3008C', 'Pink']
          ].map(function (c) { return { label: c[1], color: c[0], checked: (OX.Settings.get('accent') || '#217346') === c[0], action: function () { app.cmd('accent', c[0]); } }; })
            .concat([{ sep: true }, { label: 'Custom…', action: function () { const i = document.createElement('input'); i.type = 'color'; i.value = OX.Settings.get('accent') || '#217346'; i.addEventListener('change', function () { app.cmd('accent', i.value); }); i.click(); } }]); } },
          { big: true, icon: 'grid', label: 'Theme', menu: function () { return [
            { label: 'Use System Setting', action: function () { app.cmd('theme', 'auto'); } }, { label: 'Light', action: function () { app.cmd('theme', 'light'); } }, { label: 'Dark', action: function () { app.cmd('theme', 'dark'); } }]; } }
        ] }
      ] },
      { id: 'help', label: 'Help', groups: [
        { label: 'Help', items: [
          { big: true, icon: 'keyboard', label: 'Keyboard Shortcuts', cmd: 'shortcuts' },
          { big: true, icon: 'help', label: 'About', cmd: 'about' }
        ] }
      ] }
    ];
  }

  function chartMenu(app, ids) {
    const V = (OX.ChartKit && OX.ChartKit.VARIANTS) || [];
    return ids.map(function (id) { const v = V.find(function (x) { return x[0] === id; }); return { label: v ? v[1] : id, action: function () { app.cmd('chart', id); } }; })
      .concat([{ sep: true }, { label: 'More Charts…', action: function () { app.cmd('chart.recommended'); } }]);
  }

  function borderMenu(app) {
    const b = function (p) { return function () { app.lastBorder = p; app.cmd('borders', p); }; };
    return [
      { label: 'Bottom Border', action: b('bottom') }, { label: 'Top Border', action: b('top') },
      { label: 'Left Border', action: b('left') }, { label: 'Right Border', action: b('right') }, { sep: true },
      { label: 'No Border', action: b('none') }, { label: 'All Borders', action: b('all') }, { label: 'Outside Borders', action: b('outer') },
      { label: 'Thick Outside Borders', action: b('thickOuter') }, { label: 'Inside Borders', action: b('inner') }, { label: 'Bottom Double Border', action: b('bottomDouble') },
      { sep: true },
      { label: 'Line Color', submenu: [{ element: colorPalette(function (c) { app.borderColor = c || '#000000'; }) }] },
      { label: 'Line Style', submenu: ['thin', 'medium', 'thick', 'dashed', 'dotted', 'double'].map(function (s) { return { label: s.charAt(0).toUpperCase() + s.slice(1), checked: (app.borderStyle || 'thin') === s, action: function () { app.borderStyle = s; } }; }) },
      { sep: true }, { label: 'More Borders…', action: function () { app.cmd('formatCells', 'border'); } }
    ];
  }

  function condMenu(app) {
    const k = function (kind) { return function () { app.cmd('condFormat', kind); }; };
    return [
      { label: 'Highlight Cells Rules', submenu: [
        { label: 'Greater Than…', action: k('greaterThan') }, { label: 'Less Than…', action: k('lessThan') }, { label: 'Between…', action: k('between') },
        { label: 'Equal To…', action: k('equal') }, { label: 'Text that Contains…', action: k('containsText') }, { label: 'A Date Occurring…', action: k('expression') },
        { label: 'Duplicate Values…', action: k('duplicate') }] },
      { label: 'Top/Bottom Rules', submenu: [
        { label: 'Top 10 Items…', action: k('top10') }, { label: 'Top 10%…', action: k('top10pct') }, { label: 'Bottom 10 Items…', action: k('bottom10') },
        { label: 'Above Average…', action: k('aboveAverage') }, { label: 'Below Average…', action: k('belowAverage') }] },
      { label: 'Data Bars', submenu: ['#638EC6', '#63C384', '#FF555A', '#FFB628', '#008AEF', '#D6007B'].map(function (col) { return { label: 'Data bar', color: col, action: function () { app.cmd('condFormat', { type: 'dataBar', color: col }); } }; }) },
      { label: 'Color Scales', submenu: [
        { label: 'Green - Yellow - Red', action: function () { app.cmd('condFormat', { type: 'colorScale', colors: ['#63BE7B', '#FFEB84', '#F8696B'] }); } },
        { label: 'Red - Yellow - Green', action: function () { app.cmd('condFormat', { type: 'colorScale', colors: ['#F8696B', '#FFEB84', '#63BE7B'] }); } },
        { label: 'Green - White - Red', action: function () { app.cmd('condFormat', { type: 'colorScale', colors: ['#63BE7B', '#FFFFFF', '#F8696B'] }); } },
        { label: 'Blue - White - Red', action: function () { app.cmd('condFormat', { type: 'colorScale', colors: ['#5A8AC6', '#FFFFFF', '#F8696B'] }); } },
        { label: 'White - Green', action: function () { app.cmd('condFormat', { type: 'colorScale', colors: ['#FFFFFF', '#63BE7B'] }); } }] },
      { label: 'Icon Sets', action: function () { app.cmd('condFormat', { type: 'iconSet' }); } },
      { sep: true },
      { label: 'New Rule…', action: k('new') },
      { label: 'Clear Rules from Selected Cells', action: function () { app.cmd('clearCondSel'); } },
      { label: 'Clear Rules from Entire Sheet', action: function () { app.cmd('clearCondSheet'); } },
      { label: 'Manage Rules…', action: function () { app.cmd('manageCond'); } }
    ];
  }

  // ---------- Build ----------
  // Extension points: feature modules / plugins add tabs and groups (before or after build).
  const extTabs = [];   // {def, after}
  const extGroups = []; // {tab, group, before}
  const Ribbon = {
    /** def: {id, label, groups:[...], contextual?: (app) => bool, color?} ; opts.after: tab id to insert after */
    registerTab: function (def, opts) {
      extTabs.push({ def: def, after: opts && opts.after });
      if (Ribbon.app) Ribbon.build(Ribbon.app);
    },
    /** Add a group to an existing tab (by id). group: {label, items:[...]} */
    addGroup: function (tabId, group, opts) {
      extGroups.push({ tab: tabId, group: group, before: opts && opts.before });
      if (Ribbon.app) Ribbon.build(Ribbon.app);
    },
    defs: function (app) {
      const defs = tabs(app);
      extTabs.forEach(function (x) {
        const d = typeof x.def === 'function' ? x.def(app) : x.def;
        const i = x.after ? defs.findIndex(function (t) { return t.id === x.after; }) : -1;
        const existing = defs.findIndex(function (t) { return t.id === d.id; });
        if (existing >= 0) defs.splice(existing, 1);
        if (i >= 0) defs.splice(i + 1, 0, d); else { const help = defs.findIndex(function (t) { return t.id === 'help'; }); defs.splice(help >= 0 ? help : defs.length, 0, d); }
      });
      extGroups.forEach(function (x) {
        const t = defs.find(function (d) { return d.id === x.tab; });
        if (!t) return;
        const g = typeof x.group === 'function' ? x.group(app) : x.group;
        const bi = x.before ? t.groups.findIndex(function (gg) { return gg.label === x.before; }) : -1;
        if (bi >= 0) t.groups.splice(bi, 0, g); else t.groups.push(g);
      });
      return defs;
    },
    build: function (app) {
      const tabBar = document.getElementById('ribbon-tabs');
      const body = document.getElementById('ribbon');
      const defs = Ribbon.defs(app);
      Ribbon.tabDefs = defs;
      Ribbon.app = app;
      Ribbon.toggles = [];
      Ribbon.selects = {};
      tabBar.innerHTML = '';
      body.innerHTML = '';
      let current = null;
      defs.forEach(function (t) {
        const btn = document.createElement('button');
        btn.className = 'rtab' + (t.id === 'file' ? ' file' : '') + (t.contextual ? ' contextual' : '');
        btn.textContent = t.label;
        btn.type = 'button';
        btn.setAttribute('role', 'tab');
        btn.dataset.tab = t.id;
        if (t.contextual) { btn.hidden = true; if (t.color) btn.style.setProperty('--ctx-color', t.color); }
        const panel = document.createElement('div');
        panel.className = 'rpanel';
        panel.dataset.tab = t.id;
        t.groups.forEach(function (g) { panel.appendChild(Ribbon.group(app, g)); });
        body.appendChild(panel);
        btn.addEventListener('click', function () {
          if (current) { current.btn.classList.remove('active'); current.panel.classList.remove('active'); }
          if (current) current.btn.setAttribute('aria-selected', 'false');
          btn.classList.add('active'); panel.classList.add('active');
          btn.setAttribute('aria-selected', 'true');
          current = { btn: btn, panel: panel };
          try { localStorage.setItem('opensheet.tab', t.id); } catch (e) { /* ignore */ }
          Ribbon.refresh(app);
          Ribbon.fit();
          app.focusGrid();
        });
        btn.addEventListener('mousedown', function (e) { e.preventDefault(); });
        tabBar.appendChild(btn);
        t._btn = btn;
      });
      let start = 'home';
      try { start = localStorage.getItem('opensheet.tab') || 'home'; } catch (e) { /* ignore */ }
      const st = defs.find(function (t) { return t.id === start; }) || defs[1];
      st._btn.click();
      if (!Ribbon.fitBound) {
        Ribbon.fitBound = true;
        let raf = 0;
        window.addEventListener('resize', function () { cancelAnimationFrame(raf); raf = requestAnimationFrame(Ribbon.fit); });
      }
      // quick access toolbar
      const qa = document.getElementById('quick-access');
      if (qa) {
        qa.innerHTML = '';
        [['save', 'save', 'Save'], ['undo', 'undo', 'Undo'], ['redo', 'redo', 'Redo']].forEach(function (x) {
          const b = document.createElement('button');
          b.type = 'button'; b.className = 'qa-btn'; b.innerHTML = ICONS[x[0]]; b.title = x[2] + ' (' + (OX.isMac ? '⌘' : 'Ctrl+') + (x[0] === 'save' ? 'S' : x[0] === 'undo' ? 'Z' : 'Y') + ')';
          b.addEventListener('mousedown', function (e) { e.preventDefault(); });
          b.addEventListener('click', function () { app.cmd(x[1]); });
          qa.appendChild(b);
          if (x[0] === 'undo') Ribbon.undoBtn = b;
          if (x[0] === 'redo') Ribbon.redoBtn = b;
        });
      }
      const zs = document.getElementById('zoom-slider');
      if (zs) zs.addEventListener('input', function () { app.setZoom(parseInt(zs.value, 10) / 100); });
      const zl = document.getElementById('zoom-label');
      if (zl) zl.addEventListener('click', function () { OX.Dialogs.prompt('Zoom (%):', String(Math.round((app.sheet.zoom || 1) * 100)), function (v) { const n = parseFloat(v); if (n >= 10 && n <= 400) app.setZoom(n / 100); }, 'Zoom'); });
      const zi = document.getElementById('zoom-in'), zo = document.getElementById('zoom-out');
      if (zi) zi.addEventListener('click', function () { app.zoomBy(0.1); });
      if (zo) zo.addEventListener('click', function () { app.zoomBy(-0.1); });
    },

    group: function (app, g) {
      const el = document.createElement('div');
      el.className = 'rgroup';
      const items = document.createElement('div');
      items.className = 'rgroup-items';
      g.items.forEach(function (it) { items.appendChild(Ribbon.item(app, it)); });
      el.appendChild(items);
      const lab = document.createElement('div');
      lab.className = 'rgroup-label';
      lab.textContent = g.label;
      el.appendChild(lab);
      // when the window is too narrow, the group folds into one button that opens its items (Ribbon.fit)
      const fold = document.createElement('button');
      fold.type = 'button';
      fold.className = 'rbtn rgroup-fold';   // not 'big': group layouts test :has(.big)
      fold.title = g.label;
      const ico = items.querySelector('.ricon');
      fold.innerHTML = '<span class="ricon">' + (ico ? ico.innerHTML : '') + '</span><span class="rlabel">' + g.label + '</span><span class="rcaret">▾</span>';
      fold.addEventListener('mousedown', function (e) { e.preventDefault(); });
      fold.addEventListener('click', function () { Ribbon.openFolded(el, fold); });
      el.appendChild(fold);
      return el;
    },

    /** Shows a folded group's items in a popover under its button, until a click outside, Escape or a command. */
    openFolded: function (el, fold) {
      if (Ribbon.closeFolded) Ribbon.closeFolded();
      const items = el.querySelector('.rgroup-items');
      if (!items) return;
      const pop = document.createElement('div');
      pop.className = 'rgroup-pop';
      pop.setAttribute('role', 'group');
      pop.setAttribute('aria-label', fold.title);
      pop.appendChild(items);
      document.body.appendChild(pop);
      const r = fold.getBoundingClientRect();
      pop.style.left = Math.max(4, Math.min(r.left, window.innerWidth - pop.offsetWidth - 4)) + 'px';
      pop.style.top = (r.bottom + 2) + 'px';
      fold.classList.add('on');
      const close = function () {
        if (Ribbon.closeFolded !== close) return;
        Ribbon.closeFolded = null;
        el.insertBefore(items, el.firstChild);
        pop.remove();
        fold.classList.remove('on');
        document.removeEventListener('mousedown', outside, true);
        document.removeEventListener('keydown', esc, true);
      };
      const outside = function (e) {
        // menus opened from the popover (dropdowns, palettes) live outside it; keep the popover open for them
        if (pop.contains(e.target) || fold.contains(e.target) || (e.target.closest && e.target.closest('.menu'))) return;
        close();
      };
      const esc = function (e) { if (e.key === 'Escape') close(); };
      pop.addEventListener('click', function (e) { if (e.target.closest && e.target.closest('.rbtn:not(.has-menu), .rcheck')) setTimeout(close, 0); });
      setTimeout(function () { document.addEventListener('mousedown', outside, true); document.addEventListener('keydown', esc, true); }, 0);
      Ribbon.closeFolded = close;
    },

    /** Folds groups of the active tab, rightmost first, until the tab fits the window (as Excel does). */
    fit: function () {
      const body = document.getElementById('ribbon');
      const panel = body && body.querySelector('.rpanel.active');
      if (!panel) return;
      if (Ribbon.closeFolded) Ribbon.closeFolded();
      const groups = Array.from(panel.children).filter(function (g) { return g.classList.contains('rgroup'); });
      groups.forEach(function (g) { g.classList.remove('collapsed'); });
      const avail = body.clientWidth;
      for (let i = groups.length - 1; i > 0 && panel.scrollWidth > avail; i--) groups[i].classList.add('collapsed');
    },

    item: function (app, it) {
      if (it.row) { const r = document.createElement('div'); r.className = 'rrow'; it.row.forEach(function (x) { r.appendChild(Ribbon.item(app, x)); }); return r; }
      if (it.stack) { const s = document.createElement('div'); s.className = 'rstack'; it.stack.forEach(function (x) { s.appendChild(Ribbon.item(app, Object.assign({ small: true }, x))); }); return s; }
      if (it.select) return Ribbon.select(app, it);
      if (it.check) {
        const lab = document.createElement('label'); lab.className = 'rcheck';
        const cb = document.createElement('input'); cb.type = 'checkbox';
        cb.addEventListener('change', function () { app.cmd(it.cmd); });
        lab.appendChild(cb); lab.appendChild(document.createTextNode(' ' + it.check));
        Ribbon.toggles.push({ el: cb, check: it.get });
        return lab;
      }
      if (it.cmd && OX.CommandRegistry) {
        const reg = OX.CommandRegistry.get(it.cmd);
        if (reg) {
          const sc = OX.CommandRegistry.shortcutText(reg);
          if (!it.title) it = Object.assign({}, it, { title: (it.label || reg.label) + (sc ? ' (' + sc + ')' : '') });
          if (!it.label && !it.icon) it = Object.assign({}, it, { label: reg.label });
          if (!it.icon && reg.icon) it = Object.assign({}, it, { icon: reg.icon });
        }
      }
      const wrap = document.createElement('div');
      wrap.className = 'rbtn-wrap' + (it.big ? ' big' : '') + (it.small ? ' small' : '');
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'rbtn' + (it.big ? ' big' : '') + (it.label && !it.big ? ' labeled' : '');
      b.title = it.title || it.label || '';
      b.innerHTML = (it.icon ? '<span class="ricon">' + (ICONS[it.icon] || '') + '</span>' : '') + (it.label ? '<span class="rlabel">' + it.label + '</span>' : '');
      if (it.color) {
        const bar = document.createElement('span');
        bar.className = 'color-bar';
        bar.style.background = it.color === 'fill' ? '#FFFF00' : '#FF0000';
        b.querySelector('.ricon').appendChild(bar);
        Ribbon['bar_' + it.color] = bar;
      }
      b.addEventListener('mousedown', function (e) { e.preventDefault(); });
      const openMenu = function () {
        const r = wrap.getBoundingClientRect();
        if (it.palette) Menu.open([{ element: colorPalette(function (v) { it.palette(v); const bar = Ribbon['bar_' + it.color]; if (bar) bar.style.background = v || (it.color === 'fill' ? 'transparent' : '#000'); }, it.noneLabel) }], r.left, r.bottom + 2);
        else Menu.open(it.menu(), r.left, r.bottom + 2);
      };
      if ((it.menu || it.palette) && (it.split || it.cmd)) {
        // split button: main action + dropdown arrow
        b.addEventListener('click', function () { if (it.split) it.split(); else app.cmd(it.cmd, it.arg); });
        const dd = document.createElement('button');
        dd.type = 'button'; dd.className = 'rdrop'; dd.innerHTML = '▾'; dd.title = (it.title || it.label || '') + ' options';
        dd.addEventListener('mousedown', function (e) { e.preventDefault(); });
        dd.addEventListener('click', openMenu);
        wrap.appendChild(b); wrap.appendChild(dd);
      } else if (it.menu || it.palette) {
        b.classList.add('has-menu');
        b.innerHTML += '<span class="rcaret">▾</span>';
        b.addEventListener('click', openMenu);
        wrap.appendChild(b);
      } else {
        b.addEventListener('click', function () { app.cmd(it.cmd, it.arg); });
        wrap.appendChild(b);
      }
      if (it.toggle || it.active) Ribbon.toggles.push({ el: b, toggle: it.toggle, active: it.active });
      return wrap;
    },

    select: function (app, it) {
      const wrap = document.createElement('div');
      wrap.className = 'rselect';
      wrap.style.width = it.width + 'px';
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.readOnly = !it.editable;
      inp.setAttribute('spellcheck', 'false');
      const dd = document.createElement('button');
      dd.type = 'button'; dd.className = 'rselect-drop'; dd.textContent = '▾';
      wrap.appendChild(inp); wrap.appendChild(dd);
      const open = function () {
        const r = wrap.getBoundingClientRect();
        Menu.open(it.options.map(function (o) {
          return { label: String(o), style: it.select === 'font' ? 'font-family:"' + o + '"' : '', checked: String(o) === inp.value, action: function () { inp.value = o; it.onChange(String(o)); } };
        }), r.left, r.bottom + 1);
      };
      dd.addEventListener('mousedown', function (e) { e.preventDefault(); });
      dd.addEventListener('click', open);
      if (!it.editable) inp.addEventListener('mousedown', function (e) { e.preventDefault(); open(); });
      inp.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); it.onChange(inp.value); app.focusGrid(); }
        if (e.key === 'Escape') { Ribbon.refresh(app); app.focusGrid(); }
      });
      Ribbon.selects[it.select] = inp;
      return wrap;
    },

    /** Show/hide contextual tabs for the current selection; activate a newly shown one like Office does. */
    updateContextual: function (app) {
      if (!Ribbon.tabDefs) return;
      Ribbon.tabDefs.forEach(function (t) {
        if (!t.contextual) return;
        const btn = t._btn;
        let on = false;
        try { on = !!t.contextual(app); } catch (e) { on = false; }
        if (btn && btn.hidden === on) {
          btn.hidden = !on;
          if (on && t.autoActivate !== false && !Ribbon._userPickedTab) btn.click();
          if (!on && btn.classList.contains('active')) { const home = Ribbon.tabDefs.find(function (d) { return d.id === 'home'; }); if (home && home._btn) home._btn.click(); }
        }
      });
    },
    refresh: function (app) {
      if (!Ribbon.toggles || !app.grid) return;
      Ribbon.updateContextual(app);
      const st = app.activeStyle();
      Ribbon.toggles.forEach(function (t) {
        if (t.check) { t.el.checked = !!t.check(); return; }
        const on = t.toggle ? !!st[t.toggle] : (t.active ? !!t.active(st) : false);
        t.el.classList.toggle('on', on);
      });
      const s = Ribbon.selects;
      if (s.font && document.activeElement !== s.font) s.font.value = st.font || OX.DEFAULT_FONT;
      if (s.size && document.activeElement !== s.size) s.size.value = String(st.sz || 11);
      if (s.numfmt) {
        const nf = st.nf || 'General';
        const f = NUMFMTS.find(function (x) { return x[1] === nf; });
        s.numfmt.value = f ? f[0] : (nf === '0' || /^#,##0/.test(nf) ? 'Number' : /%$/.test(nf) ? 'Percentage' : OX.NumFmt.isDateFormat(nf) ? (/[hs]/.test(nf) ? 'Time' : 'Date') : /\$/.test(nf) ? 'Currency' : 'Custom');
      }
      if (Ribbon.undoBtn) { Ribbon.undoBtn.disabled = !app.wb.canUndo(); Ribbon.redoBtn.disabled = !app.wb.canRedo(); }
    }
  };
  OX.Ribbon = Ribbon;
})(globalThis.OX = globalThis.OX || {});
