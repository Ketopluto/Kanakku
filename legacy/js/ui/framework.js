/* UI framework: event bus, settings, command registry (+ metadata), command search palette, side panels,
 * accessibility announcer and keyboard region cycling. Feature modules and plugins build on these. */
(function (OX) {
  'use strict';

  /** Row count of the active sheet (data tables can exceed Excel's 1,048,576). */
  OX.ROWS = function () { const sh = OX.app && OX.app.sheet; return (sh && sh.maxRows) || OX.MAX_ROWS; };

  // ---------- Event bus ----------
  const handlers = new Map();
  OX.events = {
    on: function (name, fn) { if (!handlers.has(name)) handlers.set(name, []); handlers.get(name).push(fn); return function () { OX.events.off(name, fn); }; },
    off: function (name, fn) { const a = handlers.get(name); if (a) { const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); } },
    emit: function (name, data) { (handlers.get(name) || []).slice().forEach(function (fn) { try { fn(data); } catch (e) { console.error('event handler for ' + name, e); } }); }
  };

  // ---------- Settings (per-user preferences) ----------
  const SKEY = 'opensheet.settings.v1';
  let settings = {};
  try { settings = JSON.parse(localStorage.getItem(SKEY) || '{}') || {}; } catch (e) { settings = {}; }
  OX.Settings = {
    get: function (k, dflt) { return Object.prototype.hasOwnProperty.call(settings, k) ? settings[k] : dflt; },
    set: function (k, v) {
      settings[k] = v;
      try { localStorage.setItem(SKEY, JSON.stringify(settings)); } catch (e) { /* ignore */ }
      OX.events.emit('settings', { key: k, value: v });
    }
  };

  // ---------- Command registry ----------
  // def: {id, label, category, description, keywords, shortcut: {mac, win} | string, icon, run(app, arg),
  //       enabled(app) -> bool, checked(app) -> bool, palette: false to hide from search}
  const registry = new Map();
  OX.CommandRegistry = {
    register: function (def) {
      if (!def || !def.id) throw new Error('Command needs an id');
      const existing = registry.get(def.id) || {};
      registry.set(def.id, Object.assign({}, existing, def));
      return def.id;
    },
    get: function (id) { return registry.get(id) || null; },
    all: function () { return Array.from(registry.values()); },
    shortcutText: function (def) {
      if (!def || !def.shortcut) return '';
      const s = typeof def.shortcut === 'string' ? def.shortcut : (OX.isMac ? def.shortcut.mac : def.shortcut.win) || '';
      return OX.isMac ? s.replace(/Mod\+/g, '⌘').replace(/Shift\+/g, '⇧').replace(/Alt\+/g, '⌥').replace(/Ctrl\+/g, '⌃') : s.replace(/Mod\+/g, 'Ctrl+');
    }
  };

  // Metadata for built-in commands: id | label | category | shortcut (Mod = Cmd on Mac, Ctrl elsewhere) | keywords
  const META = `
new|New Workbook|File|Mod+N|create blank empty window
closeWorkbook|Close Workbook|File|Mod+W|close window
open|Open…|File|Mod+O|load import xlsx csv file
save|Save|File|Mod+S|write store
saveAs|Save As…|File|Mod+Shift+S|export download copy
exportXlsx|Export as Workbook (.xlsx) — compatible with Excel files|File||save xlsx excel
exportCsv|Export Sheet as CSV|File||save csv comma
exportOsheet|Export as Kanakku Workbook (.osheet)|File||save native json
print|Print / Save as PDF…|File|Mod+P|pdf printer
undo|Undo|Edit|Mod+Z|revert back
redo|Redo|Edit|Mod+Y|repeat again
cut|Cut|Clipboard|Mod+X|move
copy|Copy|Clipboard|Mod+C|duplicate
paste|Paste|Clipboard|Mod+V|insert clipboard
pasteValues|Paste Values|Clipboard|Mod+Shift+V|paste special values only
pasteFormulas|Paste Formulas|Clipboard||paste special formulas only
pasteFormats|Paste Formatting|Clipboard||paste special formats only
pasteTranspose|Paste Transposed|Clipboard||paste special transpose rotate rows columns
formatPainter|Format Painter|Clipboard||copy formatting brush
clearAll|Clear All|Edit||erase delete everything
clearContents|Clear Contents|Edit|Delete|erase delete values
clearFormats|Clear Formats|Edit||remove formatting reset style
clearNotes|Clear Notes|Edit||remove comments
fillDown|Fill Down|Edit|Mod+D|copy down
fillRight|Fill Right|Edit|Mod+R|copy right
fillUp|Fill Up|Edit||copy up
fillLeft|Fill Left|Edit||copy left
fillSeries|Fill Series…|Edit||sequence linear growth dates
find|Find…|Edit|Mod+F|search look for
replace|Replace…|Edit|{"mac":"Ctrl+H","win":"Ctrl+H"}|find and replace substitute
goto|Go To…|Edit|Mod+G|jump navigate reference
gotoSpecial|Go To Special…|Edit||blanks constants formulas errors select
selectAll|Select All|Edit|Mod+A|whole sheet region
bold|Bold|Font|Mod+B|strong heavy
italic|Italic|Font|Mod+I|slant
underline|Underline|Font|Mod+U|
doubleUnderline|Double Underline|Font||
strike|Strikethrough|Font|Mod+5|cross out
growFont|Increase Font Size|Font||bigger larger
shrinkFont|Decrease Font Size|Font||smaller
alignLeft|Align Left|Alignment||left justify
alignCenter|Center|Alignment||center horizontal middle
alignRight|Align Right|Alignment||right justify
alignTop|Top Align|Alignment||vertical top
alignMiddle|Middle Align|Alignment||vertical center
alignBottom|Bottom Align|Alignment||vertical bottom
wrap|Wrap Text|Alignment||multiline line break
indentInc|Increase Indent|Alignment||
indentDec|Decrease Indent|Alignment||outdent
mergeCenter|Merge & Center|Alignment||combine cells
mergeAcross|Merge Across|Alignment||combine rows
mergeCells|Merge Cells|Alignment||combine
unmerge|Unmerge Cells|Alignment||split
currency|Currency Format|Number|Mod+Shift+$|money dollar
accounting|Accounting Number Format|Number||money currency
percent|Percent Style|Number|Mod+Shift+%|percentage convert to percentage
comma|Comma Style|Number||thousands separator
decInc|Increase Decimal|Number||more decimals precision
decDec|Decrease Decimal|Number||fewer decimals round
formatCells|Format Cells…|Number|Mod+1|change number format font border fill alignment
insertRows|Insert Sheet Rows|Cells||add row
insertCols|Insert Sheet Columns|Cells||add column
deleteRows|Delete Sheet Rows|Cells||remove row
deleteCols|Delete Sheet Columns|Cells||remove column
insertDialog|Insert Cells…|Cells|Mod+Shift+=|shift down right
deleteDialog|Delete Cells…|Cells|Mod+-|shift up left
rowHeight|Row Height…|Cells||size
colWidth|Column Width…|Cells||size
defaultWidth|Default Column Width…|Cells||standard width
autofitCols|AutoFit Column Width|Cells||fit content resize
autofitRows|AutoFit Row Height|Cells||fit content resize
hideRows|Hide Rows|Cells|Mod+9|
unhideRows|Unhide Rows|Cells|Mod+Shift+9|show
hideCols|Hide Columns|Cells|Mod+0|
unhideCols|Unhide Columns|Cells||show
insertSheet|Insert Sheet|Sheets|Shift+F11|new worksheet tab add
deleteSheet|Delete Sheet|Sheets||remove worksheet tab
renameSheet|Rename Sheet|Sheets||tab name
duplicateSheet|Duplicate Sheet|Sheets||copy worksheet clone
pivot|Insert PivotTable…|Insert||summarize aggregate report
insertFunction|Insert Function…|Formulas|Shift+F3|fx formula
insertNote|Insert / Edit Note|Review|Shift+F2|comment annotation
deleteNote|Delete Note|Review||remove comment
autosum|AutoSum|Formulas|{"mac":"Mod+Shift+T","win":"Alt+="}|sum total add
nameManager|Name Manager|Formulas|Mod+F3|defined names ranges
defineName|Define Name…|Formulas||named range create
showFormulas|Show Formulas|Formulas|Mod+\`|formula view
calcNow|Calculate Now|Formulas|F9|recalculate refresh
calcAuto|Automatic Calculation|Formulas||calculation options
calcManual|Manual Calculation|Formulas||calculation options
sortAsc|Sort A to Z|Data||ascending smallest largest order
sortDesc|Sort Z to A|Data||descending largest smallest order
customSort|Custom Sort…|Data||multi-level sort order
filter|Filter|Data|Mod+Shift+L|autofilter toggle
clearFilter|Clear Filter|Data||remove filter show all
reapplyFilter|Reapply Filter|Data||refresh filter
filterBySelection|Filter by Selected Cell's Value|Data||
textToColumns|Text to Columns…|Data||split delimiter
removeDuplicates|Remove Duplicates…|Data||dedupe unique distinct
validation|Data Validation…|Data||dropdown list restrict input rules
clearCondSel|Clear Rules from Selected Cells|Styles||conditional formatting remove
clearCondSheet|Clear Rules from Entire Sheet|Styles||conditional formatting remove
manageCond|Manage Conditional Formatting Rules…|Styles||rules manager edit reorder
freezePanes|Freeze Panes|View||lock rows columns unfreeze toggle
freezeTopRow|Freeze Top Row|View||lock header
freezeFirstCol|Freeze First Column|View||lock
unfreeze|Unfreeze Panes|View||
gridlines|Toggle Gridlines|View||show hide grid lines
headings|Toggle Headings|View||row column headers
formulaBar|Toggle Formula Bar|View||show hide
zoomIn|Zoom In|View|Mod+=|bigger magnify
zoomOut|Zoom Out|View|Mod+-|smaller
zoom100|Zoom to 100%|View||actual size reset zoom
zoomSelection|Zoom to Selection|View||fit
shortcuts|Keyboard Shortcuts|Help|Mod+/|hotkeys keys help
about|About Kanakku|Help||version license
commandSearch|Search Commands…|Help|{"mac":"Mod+Shift+P","win":"Alt+Q"}|command palette tell me
toggleRibbon|Collapse / Expand Ribbon|View|Mod+F1|hide show ribbon toolbar
`;
  OX.registerBuiltinCommands = function () {
    const impl = OX.Commands.list;
    META.trim().split('\n').forEach(function (line) {
      const p = line.split('|');
      let sc = p[3] || '';
      if (sc[0] === '{') { try { sc = JSON.parse(sc); } catch (e) { sc = ''; } }
      OX.CommandRegistry.register({ id: p[0], label: p[1], category: p[2], shortcut: sc, keywords: p[4] || '', run: impl[p[0]] ? impl[p[0]] : undefined });
    });
    // parameterized commands exposed as distinct palette entries
    [['column', 'Column'], ['bar', 'Bar'], ['line', 'Line'], ['area', 'Area'], ['pie', 'Pie'], ['doughnut', 'Doughnut'], ['scatter', 'Scatter']].forEach(function (t) {
      OX.CommandRegistry.register({ id: 'chart.' + t[0], label: 'Insert ' + t[1] + ' Chart', category: 'Insert', keywords: 'chart graph plot visualize ' + t[0], run: function (app) { app.cmd('chart', t[0]); } });
    });
    [['General', 'General'], ['Number', '0.00'], ['Currency', '$#,##0.00'], ['Short Date', 'm/d/yyyy'], ['Long Date', 'dddd, mmmm d, yyyy'], ['Time', 'h:mm:ss AM/PM'], ['Percentage', '0.00%'], ['Fraction', '# ?/?'], ['Scientific', '0.00E+00'], ['Text', '@']].forEach(function (f) {
      OX.CommandRegistry.register({ id: 'numfmt.' + f[0], label: 'Number Format: ' + f[0], category: 'Number', keywords: 'change number format ' + f[0].toLowerCase(), run: function (app) { app.cmd('numberFormat', f[1]); } });
    });
    [['greaterThan', 'Highlight Cells Greater Than…'], ['lessThan', 'Highlight Cells Less Than…'], ['between', 'Highlight Cells Between…'], ['equal', 'Highlight Cells Equal To…'], ['containsText', 'Highlight Cells Containing Text…'], ['duplicate', 'Highlight Duplicate Values…'], ['top10', 'Top 10 Items…'], ['aboveAverage', 'Above Average…'], ['new', 'New Conditional Formatting Rule…']].forEach(function (k) {
      OX.CommandRegistry.register({ id: 'cf.' + k[0], label: k[1], category: 'Conditional Formatting', keywords: 'conditional formatting highlight rule', run: function (app) { app.cmd('condFormat', k[0]); } });
    });
    [['all', 'All Borders'], ['outer', 'Outside Borders'], ['none', 'No Border'], ['bottom', 'Bottom Border'], ['thickOuter', 'Thick Outside Borders']].forEach(function (b) {
      OX.CommandRegistry.register({ id: 'border.' + b[0], label: b[1], category: 'Font', keywords: 'border lines', run: function (app) { app.cmd('borders', b[0]); } });
    });
    OX.CommandRegistry.register({ id: 'commandSearch', run: function (app) { OX.Palette.open(app); } });
    OX.CommandRegistry.register({ id: 'toggleRibbon', run: function (app) { if (OX.Ribbon && OX.Ribbon.endPeek) OX.Ribbon.endPeek(); document.body.classList.toggle('ribbon-collapsed'); OX.Settings.set('ribbonCollapsed', document.body.classList.contains('ribbon-collapsed')); app.grid.resize(); } });
    OX.CommandRegistry.register({ id: 'insertFunction', shortcut: 'Shift+F3' });
  };

  // ---------- Fuzzy matching ----------
  /** Score how well `q` matches `text` (higher is better, 0 = no match). Word-prefix and consecutive matches score higher. */
  function fuzzyScore(q, text) {
    q = q.toLowerCase(); text = text.toLowerCase();
    if (!q) return 1;
    const idx = text.indexOf(q);
    if (idx === 0) return 1000 - text.length;
    if (idx > 0) return (text[idx - 1] === ' ' ? 800 : 600) - text.length;
    // all query words appear as word prefixes
    const words = q.split(/\s+/).filter(Boolean);
    if (words.length > 1 && words.every(function (w) { return new RegExp('(^|\\s|[(/-])' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(text); })) return 500 - text.length;
    // subsequence with bonuses
    let ti = 0, score = 0, streak = 0;
    for (let qi = 0; qi < q.length; qi++) {
      const ch = q[qi];
      if (ch === ' ') continue;
      let found = false;
      while (ti < text.length) {
        if (text[ti] === ch) {
          streak++;
          score += 1 + streak * 2 + (ti === 0 || text[ti - 1] === ' ' ? 6 : 0);
          ti++; found = true; break;
        }
        streak = 0; ti++;
      }
      if (!found) return 0;
    }
    return Math.max(1, score);
  }
  OX.fuzzyScore = fuzzyScore;

  // ---------- Command search palette ----------
  OX.Palette = {
    open: function (app, initial) {
      if (document.querySelector('.palette-overlay')) return;
      if (app.editor && app.editor.active) app.editor.commit();
      const h = OX.h;
      const overlay = h('div.palette-overlay', { role: 'presentation' });
      const box = h('div.cmd-palette', { role: 'dialog', 'aria-label': 'Search commands' });
      const input = h('input.cmd-input', { type: 'text', placeholder: 'Search commands, functions, sheets, or type a cell reference (e.g. B12)…', 'aria-label': 'Search', 'aria-autocomplete': 'list', 'aria-controls': 'cmd-results', autocomplete: 'off', spellcheck: 'false' });
      const list = h('div.cmd-results', { id: 'cmd-results', role: 'listbox' });
      const hint = h('div.cmd-hint', '↑↓ to navigate · Enter to run · Esc to close');
      box.appendChild(input); box.appendChild(list); box.appendChild(hint);
      overlay.appendChild(box);
      document.body.appendChild(overlay);
      let items = [], sel = 0;
      const recentIds = OX.Settings.get('recentCommands', []);
      const close = function () { overlay.remove(); app.focusGrid(); };
      const run = function (it) {
        close();
        if (!it) return;
        if (it.cmd) {
          OX.Settings.set('recentCommands', [it.cmd.id].concat(recentIds.filter(function (x) { return x !== it.cmd.id; })).slice(0, 8));
          setTimeout(function () { app.cmd(it.cmd.id); }, 0);
        } else if (it.action) setTimeout(it.action, 0);
      };
      const render = function () {
        const q = input.value.trim();
        items = [];
        // cell / range reference
        if (q && /^(('[^']+'|[A-Za-z0-9_.]+)!)?\$?[A-Za-z]{1,3}\$?\d+(:\$?[A-Za-z]{1,3}\$?\d+)?$/.test(q)) items.push({ label: 'Go to ' + q.toUpperCase(), category: 'Navigate', score: 2000, action: function () { if (!app.gotoRef(q)) app.alert('Reference isn\'t valid.'); } });
        // commands
        OX.CommandRegistry.all().forEach(function (c) {
          if (!c.run || c.palette === false || !c.label) return;
          let s = Math.max(fuzzyScore(q, c.label), q ? fuzzyScore(q, c.keywords || '') * 0.6 : 0, q ? fuzzyScore(q, c.category + ' ' + c.label) * 0.5 : 0);
          if (!q) s = recentIds.indexOf(c.id) >= 0 ? 100 - recentIds.indexOf(c.id) : 0;
          if (s > 0) items.push({ label: c.label, category: c.category, shortcut: OX.CommandRegistry.shortcutText(c), score: s + (recentIds.indexOf(c.id) >= 0 ? 5 : 0), cmd: c, disabled: c.enabled ? !c.enabled(app) : false });
        });
        if (q) {
          // functions
          Object.keys(OX.Functions).forEach(function (n) {
            const s = fuzzyScore(q, n);
            if (s > 300 || (q.length >= 3 && s > 0 && n.toLowerCase().indexOf(q.toLowerCase()) >= 0)) {
              const hp = OX.FnHelp && OX.FnHelp[n];
              items.push({ label: 'Insert function ' + n, category: 'Function', detail: hp && hp.d, score: s * 0.7, action: function () { app.cmd('insertFn', n); } });
            }
          });
          // sheets
          app.wb.sheets.forEach(function (sh, i) {
            const s = fuzzyScore(q, sh.name);
            if (s > 0) items.push({ label: 'Go to sheet "' + sh.name + '"', category: 'Sheet', score: s * 0.9, action: function () { app.activateSheet(i); } });
          });
          // defined names
          app.wb.names.forEach(function (d) { const s = fuzzyScore(q, d.name); if (s > 0) items.push({ label: 'Go to name ' + d.name, category: 'Name', score: s * 0.85, action: function () { app.gotoRef(d.name); } }); });
        }
        items.sort(function (a, b) { return b.score - a.score; });
        items = items.slice(0, 60);
        sel = Math.min(sel, Math.max(0, items.length - 1));
        list.innerHTML = '';
        if (!items.length) list.appendChild(h('div.cmd-empty', q ? 'No matching commands' : 'Start typing to search all commands'));
        items.forEach(function (it, i) {
          const row = h('div.cmd-item' + (i === sel ? '.sel' : '') + (it.disabled ? '.disabled' : ''), { role: 'option', id: 'cmd-opt-' + i, 'aria-selected': i === sel ? 'true' : 'false' },
            h('span.cmd-label', it.label), it.detail ? h('span.cmd-detail', it.detail) : null, h('span.cmd-cat', it.category || ''), it.shortcut ? h('kbd', it.shortcut) : null);
          row.addEventListener('mousedown', function (e) { e.preventDefault(); });
          row.addEventListener('click', function () { if (!it.disabled) run(it); });
          row.addEventListener('mousemove', function () { if (sel !== i) { sel = i; mark(); } });
          list.appendChild(row);
        });
        input.setAttribute('aria-activedescendant', items.length ? 'cmd-opt-' + sel : '');
      };
      const mark = function () {
        Array.from(list.children).forEach(function (el, i) { el.classList.toggle('sel', i === sel); el.setAttribute('aria-selected', i === sel ? 'true' : 'false'); });
        input.setAttribute('aria-activedescendant', 'cmd-opt-' + sel);
        const el = list.children[sel]; if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
      };
      input.addEventListener('input', function () { sel = 0; render(); });
      input.addEventListener('keydown', function (e) {
        e.stopPropagation();
        if (e.key === 'ArrowDown') { e.preventDefault(); sel = Math.min(items.length - 1, sel + 1); mark(); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); sel = Math.max(0, sel - 1); mark(); }
        else if (e.key === 'Enter') { e.preventDefault(); const it = items[sel]; if (it && !it.disabled) run(it); }
        else if (e.key === 'Escape') { e.preventDefault(); close(); }
      });
      overlay.addEventListener('mousedown', function (e) { if (e.target === overlay) close(); });
      input.value = initial || '';
      render();
      setTimeout(function () { input.focus(); input.select(); }, 0);
    }
  };

  // ---------- Side panels ----------
  // OX.Panels.open(id, {title, width, render(container, app) -> optional cleanup fn})
  OX.Panels = {
    current: null,
    open: function (id, opts) {
      const app = OX.app;
      const host = document.getElementById('side-panel');
      if (!host) return null;
      OX.Panels.close();
      host.innerHTML = '';
      const head = OX.h('div.panel-head', OX.h('span.panel-title', opts.title || ''), OX.h('button.dialog-x', { type: 'button', 'aria-label': 'Close panel', title: 'Close' }, '×'));
      const body = OX.h('div.panel-body');
      // the left edge drags to resize the pane, as Excel's task panes; the width is kept per pane
      const grip = OX.h('div.panel-grip', { role: 'separator', 'aria-orientation': 'vertical', 'aria-label': 'Resize panel', title: 'Drag to resize' });
      host.appendChild(grip); host.appendChild(head); host.appendChild(body);
      const saved = Number(OX.Settings.get('panelWidth.' + id, 0));
      host.style.width = (saved >= 220 ? saved : (opts.width || 300)) + 'px';
      grip.addEventListener('mousedown', function (e) {
        if (e.button !== 0) return;
        e.preventDefault();
        const x0 = e.clientX, w0 = host.getBoundingClientRect().width;
        const max = Math.max(220, Math.floor(window.innerWidth * 0.5));
        let raf = 0, w = w0;
        document.body.classList.add('panel-resizing');
        const move = function (ev) {
          w = Math.round(Math.max(220, Math.min(max, w0 + (x0 - ev.clientX))));
          host.style.width = w + 'px';
          if (!raf) raf = requestAnimationFrame(function () { raf = 0; if (app && app.grid) app.grid.resize(); });
        };
        const up = function () {
          window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up);
          document.body.classList.remove('panel-resizing');
          OX.Settings.set('panelWidth.' + id, w);
          if (app && app.grid) app.grid.resize();
        };
        window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
      });
      // double-click the edge: back to the pane's own width
      grip.addEventListener('dblclick', function () { OX.Settings.set('panelWidth.' + id, 0); host.style.width = (opts.width || 300) + 'px'; if (app && app.grid) app.grid.resize(); });
      // Escape in the pane goes back to the sheet (the pane stays open), as in Excel
      host.onkeydown = function (e) {
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        if (e.target && e.target.closest && e.target.closest('.menu, .dialog')) return;
        e.preventDefault(); e.stopPropagation();
        if (app && app.focusGrid) app.focusGrid();
      };
      host.hidden = false;
      host.setAttribute('aria-label', opts.title || 'Panel');
      head.querySelector('.dialog-x').addEventListener('click', function () { OX.Panels.close(); });
      const cleanup = opts.render ? opts.render(body, app) : null;
      OX.Panels.current = { id: id, cleanup: cleanup, opts: opts, body: body };
      if (app && app.grid) app.grid.resize();
      OX.events.emit('panel', { id: id, open: true });
      return body;
    },
    close: function () {
      const cur = OX.Panels.current;
      const host = document.getElementById('side-panel');
      if (!cur || !host) return;
      if (typeof cur.cleanup === 'function') { try { cur.cleanup(); } catch (e) { console.error(e); } }
      OX.Panels.current = null;
      // focus inside the pane goes back to the sheet, not to nowhere
      const hadFocus = host.contains(document.activeElement);
      host.hidden = true; host.innerHTML = ''; host.onkeydown = null;
      if (hadFocus && OX.app && OX.app.focusGrid) OX.app.focusGrid();
      if (OX.app && OX.app.grid) OX.app.grid.resize();
      OX.events.emit('panel', { id: cur.id, open: false });
    },
    isOpen: function (id) { return !!(OX.Panels.current && OX.Panels.current.id === id); },
    refresh: function () { const c = OX.Panels.current; if (c && c.opts.refresh) c.opts.refresh(c.body, OX.app); }
  };

  // ---------- Accessibility ----------
  let announceTimer = null;
  OX.announce = function (text, assertive) {
    const el = document.getElementById(assertive ? 'a11y-alert' : 'a11y-status');
    if (!el) return;
    clearTimeout(announceTimer);
    announceTimer = setTimeout(function () { el.textContent = ''; el.textContent = text; }, 60);
  };
  /** F6 / Shift+F6 cycles focus between the main regions, like Office. */
  OX.cycleRegion = function (app, back) {
    const regions = [
      function () { const t = document.querySelector('.rtab.active'); if (t) t.focus(); return !!t; },
      function () { app.nameBox.focus(); return true; },
      function () { app.focusGrid(); return true; },
      function () { const t = document.querySelector('.sheet-tab.active'); if (t) { t.tabIndex = 0; t.focus(); } return !!t; },
      function () { const p = document.querySelector('#side-panel:not([hidden]) button, #side-panel:not([hidden]) input, #side-panel:not([hidden]) select'); if (p) p.focus(); return !!p; }
    ];
    const ae = document.activeElement;
    let cur = 2;
    if (ae && ae.closest) {
      if (ae.closest('#ribbon-tabs, #ribbon')) cur = 0;
      else if (ae === app.nameBox || ae === app.formulaInput) cur = 1;
      else if (ae.closest('#bottom')) cur = 3;
      else if (ae.closest('#side-panel')) cur = 4;
    }
    for (let i = 1; i <= regions.length; i++) {
      const n = (cur + (back ? -i : i) + regions.length * 2) % regions.length;
      if (regions[n]()) return;
    }
  };
})(globalThis.OX = globalThis.OX || {});
