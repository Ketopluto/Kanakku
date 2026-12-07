/* Extensions: plugin architecture, Plugin Manager, Custom Functions (named LAMBDAs) and the Automation Script panel.
 *
 *   OX.Plugins.register({id, name, version, description, activate(api), deactivate()})
 *
 * Plugins get a stable API object (api.version = 1) — see docs/PLUGINS.md. Installed plugin sources are kept in
 * IndexedDB (OX.Store key 'opensheet.plugins.v1') and enabled ones load at startup. Third-party code only runs after
 * the user confirms a trust warning. Everything a plugin contributes (commands, ribbon groups, functions, event
 * handlers, grid hooks) is tracked and removed when it is disabled. */
(function (OX) {
  'use strict';
  const h = function () { return OX.h.apply(null, arguments); };
  const STORE_KEY = 'opensheet.plugins.v1';
  const API_VERSION = 1;
  const plugins = new Map();       // id -> {def, record, active, disposers, groups}
  let records = [];                // persisted [{id, name, version, description, source, origin, enabled, trusted}]
  let capturing = null;            // registrations made while evaluating a source
  let loaded = false;

  function app() { return OX.app; }
  function warn(msg) { if (app()) app().toast(msg); console.warn(msg); }

  // ---------- reference helpers ----------
  function resolveRef(wb, ref, defSheet) {
    let t = String(ref).trim().replace(/^=/, ''), sheet = defSheet;
    const def = wb.lookupName && wb.lookupName(t, defSheet);
    if (def && def.ast && def.ast.t === 'ref') return { sheet: def.ast.sheet ? wb.getSheet(def.ast.sheet) : defSheet, rect: { r1: def.ast.r1, c1: def.ast.c1, r2: def.ast.r2, c2: def.ast.c2 } };
    const bang = t.lastIndexOf('!');
    if (bang > 0) { sheet = wb.getSheet(t.slice(0, bang).replace(/^'|'$/g, '').replace(/''/g, "'")); t = t.slice(bang + 1); }
    const rect = OX.parseRange(t.replace(/\$/g, ''));
    if (!sheet || !rect) throw new Error('Not a valid reference: ' + ref);
    return { sheet: sheet, rect: rect };
  }
  function plainValue(v) {
    if (v instanceof OX.FormulaError) return { error: v.code };
    return v === undefined ? null : v;
  }
  function inputOf(v) {
    if (v === null || v === undefined) return '';
    if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
    if (typeof v === 'number') return String(v);
    if (v instanceof Date) return (v.getMonth() + 1) + '/' + v.getDate() + '/' + v.getFullYear();
    return String(v);
  }

  /** Build the API object handed to a plugin (or a script). `track` receives disposer functions. */
  function makeApi(id, track) {
    const A = app();
    const tracked = function (dispose) { if (track) track(dispose); };
    const mut = function (label, fn) { return A.wb.tx(label || 'Plugin', fn); };
    const api = {
      version: API_VERSION,
      id: id,
      isMac: !!OX.isMac,
      commands: {
        register: function (def) {
          if (!def || !def.id) throw new Error('Command needs an id');
          const d = Object.assign({ category: 'Extensions' }, def);
          const run = def.run;
          d.run = function (a, arg) { return run ? run(api, arg) : undefined; };
          OX.CommandRegistry.register(d);
          tracked(function () { OX.CommandRegistry.register({ id: def.id, run: undefined, palette: false }); });
          return def.id;
        },
        run: function (cmdId, arg) { return A.cmd(cmdId, arg); },
        list: function () { return OX.CommandRegistry.all().filter(function (c) { return c.run && c.label; }).map(function (c) { return { id: c.id, label: c.label, category: c.category }; }); }
      },
      ribbon: {
        /** Add a group to a ribbon tab (default: the Extensions tab). Items use command ids: {big, icon, label, cmd}. */
        addGroup: function (group, tabId) {
          const g = { plugin: id, tab: tabId || 'extensions', group: group };
          pluginGroups.push(g);
          ribbonDirty = true;
          tracked(function () { const i = pluginGroups.indexOf(g); if (i >= 0) { pluginGroups.splice(i, 1); ribbonDirty = true; } });
          scheduleRibbon();
        },
        addIcon: function (name, svg) { if (!OX.ICONS[name]) OX.ICONS[name] = String(svg); }
      },
      panels: {
        open: function (pid, opts) { return OX.Panels.open('plugin.' + id + '.' + pid, opts); },
        close: function () { OX.Panels.close(); },
        isOpen: function (pid) { return OX.Panels.isOpen('plugin.' + id + '.' + pid); }
      },
      events: {
        on: function (name, fn) { const off = OX.events.on(name, fn); tracked(off); return off; }
      },
      ui: {
        toast: function (m) { A.toast(String(m)); },
        alert: function (m, title) { A.alert(String(m), title); },
        announce: function (m) { OX.announce(String(m)); },
        dialog: function (opts) { return OX.Dialogs.dialog(opts); },
        h: OX.h
      },
      grid: {
        addDecorator: function (fn) { OX.Grid.addDecorator(fn); tracked(function () { const i = OX.gridDecorators.indexOf(fn); if (i >= 0) OX.gridDecorators.splice(i, 1); }); },
        addCellIndicator: function (fn) { OX.cellIndicators.push(fn); tracked(function () { const i = OX.cellIndicators.indexOf(fn); if (i >= 0) OX.cellIndicators.splice(i, 1); }); },
        addStyleLayer: function (fn) { OX.styleLayers.push(fn); tracked(function () { const i = OX.styleLayers.indexOf(fn); if (i >= 0) OX.styleLayers.splice(i, 1); }); },
        refresh: function () { A.grid.requestRender(); }
      },
      functions: {
        /**
         * define('NAME', fn(...args), {description, args: [{name, description, optional}], category, minArgs, maxArgs, raw, volatile})
         * Arguments arrive as plain values (numbers, strings, booleans, null); with raw: true, ranges arrive as 2D arrays.
         * Return a value or a 2D array (spills). Throw api.functions.error('#VALUE!') for an Excel error.
         */
        define: function (name, fn, meta) {
          meta = meta || {};
          const NAME = String(name).toUpperCase();
          if (!/^[A-Z_][A-Z0-9_.]*$/.test(NAME)) throw new Error('Invalid function name: ' + name);
          if (OX.Functions[NAME] && !OX.Functions[NAME]._plugin) throw new Error(NAME + ' is a built-in function');
          const nargs = (meta.args || []).length;
          const min = meta.minArgs !== undefined ? meta.minArgs : (meta.args || []).filter(function (a) { return !a.optional; }).length;
          const max = meta.maxArgs !== undefined ? meta.maxArgs : (nargs || 255);
          const impl = function (args, ctx) {
            const wb = ctx && ctx.wb ? ctx.wb : A.wb;
            const vals = args.map(function (v) {
              if (v === OX.MISSING) return undefined;
              if (v instanceof OX.Ref) return (wb.matrix ? wb.matrix(v) : [[null]]).map(function (row) { return row.map(plainValue); });
              if (Array.isArray(v)) return v.map(function (row) { return row.map(plainValue); });
              if (v instanceof OX.FormulaError) throw v;
              return v;
            });
            let out;
            try { out = fn.apply(null, vals); } catch (e) { if (e instanceof OX.FormulaError) throw e; throw OX.Err.VALUE; }
            if (out === undefined || out === null) return 0;
            if (out instanceof Date) return OX.Dates ? OX.Dates.toSerial(out) : out.getTime();
            if (typeof out === 'number' && !isFinite(out)) throw OX.Err.NUM;
            if (out && out.error) return OX.err(out.error);
            return out;
          };
          OX.FH.def(NAME, impl, { min: min, max: max, scalar: !meta.raw, volatile: !!meta.volatile, _plugin: id });
          OX.FnHelp[NAME] = { c: meta.category || 'Custom', a: (meta.args || []).map(function (a) { return a.optional ? '[' + a.name + ']' : a.name; }).join(', '), d: meta.description || '', plugin: id };
          tracked(function () { if (OX.Functions[NAME] && OX.Functions[NAME]._plugin === id) { delete OX.Functions[NAME]; delete OX.FnHelp[NAME]; } });
          scheduleRecalc();
          return NAME;
        },
        error: function (code) { return OX.err(code || '#VALUE!'); }
      },
      workbook: {
        tx: function (label, fn) { return mut(label, fn); },
        sheets: function () { return A.wb.sheets.map(function (s) { return s.name; }); },
        activeSheet: function () { return A.sheet.name; },
        activate: function (name) { const i = A.wb.sheets.findIndex(function (s) { return s.name === name; }); if (i >= 0) A.activateSheet(i); },
        addSheet: function (name) { let sh; mut('Add sheet', function () { sh = A.wb.addSheet(name ? A.wb.uniqueSheetName(name) : null); }); return sh.name; },
        selection: function () { const r = A.range; return OX.quoteSheetName(A.sheet.name) + '!' + OX.rangeAddr(r.r1, r.c1, Math.min(r.r2, OX.MAX_ROWS - 1), Math.min(r.c2, OX.MAX_COLS - 1)); },
        select: function (ref) { return A.gotoRef(ref); },
        getValue: function (ref) { const x = resolveRef(A.wb, ref, A.sheet); return plainValue(x.sheet.getValue(x.rect.r1, x.rect.c1)); },
        getValues: function (ref) {
          const x = resolveRef(A.wb, ref, A.sheet), out = [];
          const r2 = Math.min(x.rect.r2, Math.max(x.rect.r1, x.sheet.usedExtent().r2)), c2 = Math.min(x.rect.c2, Math.max(x.rect.c1, x.sheet.usedExtent().c2));
          for (let r = x.rect.r1; r <= r2; r++) { const row = []; for (let c = x.rect.c1; c <= c2; c++) row.push(plainValue(x.sheet.getValue(r, c))); out.push(row); }
          return out;
        },
        getFormula: function (ref) { const x = resolveRef(A.wb, ref, A.sheet); return x.sheet.getInput(x.rect.r1, x.rect.c1); },
        /** Set one cell: numbers/booleans/strings; strings starting with "=" are formulas. */
        setValue: function (ref, v) { const x = resolveRef(A.wb, ref, A.sheet); mut('Set value', function () { const res = A.wb.setInput(x.sheet, x.rect.r1, x.rect.c1, inputOf(v)); if (res && res.ok === false) throw new Error(res.error); }); },
        /** Write a 2D array starting at the top-left of ref. */
        setValues: function (ref, rows) {
          const x = resolveRef(A.wb, ref, A.sheet);
          if (!Array.isArray(rows)) rows = [[rows]];
          mut('Set values', function () { rows.forEach(function (row, i) { (Array.isArray(row) ? row : [row]).forEach(function (v, j) { A.wb.setInput(x.sheet, x.rect.r1 + i, x.rect.c1 + j, inputOf(v)); }); }); });
        },
        clear: function (ref) { const x = resolveRef(A.wb, ref, A.sheet); mut('Clear', function () { OX.Ops.clear(A.wb, x.sheet, x.rect, 'contents'); }); },
        /** Apply a style patch: {b, i, u, color: '#RRGGBB', fill, nf: '0.00', ha: 'center', ...}. */
        setFormat: function (ref, patch) { const x = resolveRef(A.wb, ref, A.sheet); mut('Format', function () { OX.Ops.applyStyle(A.wb, x.sheet, x.rect, patch); }); },
        defineName: function (name, refersTo) { mut('Define name', function () { A.wb.defineName(name, refersTo); }); },
        evaluate: function (formula) { return plainValue(A.wb.evaluateFormula(String(formula)[0] === '=' ? formula : '=' + formula, A.sheet, A.sel.active.r, A.sel.active.c)); },
        recalc: function () { A.cmd('calcNow'); },
        usedRange: function (sheetName) { const sh = sheetName ? A.wb.getSheet(sheetName) : A.sheet; const e = sh.usedExtent(); return e.r2 < 0 ? null : OX.quoteSheetName(sh.name) + '!' + OX.rangeAddr(0, 0, e.r2, e.c2); }
      },
      settings: {
        get: function (k, d) { return OX.Settings.get('plugin.' + id + '.' + k, d); },
        set: function (k, v) { OX.Settings.set('plugin.' + id + '.' + k, v); }
      }
    };
    return api;
  }

  // ---------- ribbon contributions (injected into Ribbon.defs) ----------
  const pluginGroups = [];
  let ribbonTimer = null, recalcTimer = null;
  let ribbonDirty = false;
  /** Rebuild the ribbon only when plugin groups changed (a rebuild re-activates a tab and moves focus to the grid). */
  function scheduleRibbon() {
    if (!ribbonDirty) return;
    clearTimeout(ribbonTimer);
    ribbonTimer = setTimeout(function () {
      ribbonDirty = false;
      if (!OX.Ribbon.app) return;
      const ae = document.activeElement;
      OX.Ribbon.build(OX.Ribbon.app);
      if (ae && ae !== document.body && document.contains(ae) && ae !== OX.app.keysink) ae.focus();
    }, 0);
  }
  function scheduleRecalc() {
    clearTimeout(recalcTimer);
    recalcTimer = setTimeout(function () {
      const A = app(); if (!A) return;
      A.wb._forceCalc = true; A.wb.version++; A.wb.recalc(); A.wb._forceCalc = false;
      A.grid.requestRender(); A.updateFormulaBar(); A.updateStatus();
    }, 0);
  }
  (function wrapDefs() {
    const defs0 = OX.Ribbon.defs;
    const w = function (a) {
      const defs = defs0.apply(this, arguments);
      pluginGroups.forEach(function (g) {
        const t = defs.find(function (d) { return d.id === g.tab; }) || defs.find(function (d) { return d.id === 'extensions'; });
        if (t) t.groups.push(g.group);
      });
      void a;
      return defs;
    };
    OX.Ribbon.defs = w;
  })();

  // ---------- registry ----------
  const Plugins = OX.Plugins = {
    API_VERSION: API_VERSION,
    /** Called by plugin code. */
    register: function (def) {
      if (!def || !def.id || typeof def.activate !== 'function') throw new Error('A plugin needs an id and an activate(api) function');
      if (!/^[A-Za-z0-9_.-]+$/.test(def.id)) throw new Error('Plugin id may only contain letters, digits, "_", "." and "-"');
      if (capturing) { capturing.push(def); return def.id; }
      // registered directly by a script tag / built-in module: available and enabled unless the user disabled it
      const prev = plugins.get(def.id);
      if (prev && prev.active) Plugins.deactivate(def.id);
      plugins.set(def.id, { def: def, record: prev && prev.record || null, active: false, disposers: [] });
      const rec = records.find(function (r) { return r.id === def.id; });
      if (loaded && (!rec || rec.enabled !== false)) Plugins.activate(def.id);
      return def.id;
    },
    list: function () {
      const out = [];
      plugins.forEach(function (p, id) { out.push({ id: id, name: p.def.name || id, version: p.def.version || '', description: p.def.description || '', active: p.active, origin: p.record ? p.record.origin : 'built-in', enabled: p.record ? p.record.enabled !== false : true }); });
      records.forEach(function (r) { if (!plugins.has(r.id)) out.push({ id: r.id, name: r.name, version: r.version, description: r.description, active: false, origin: r.origin, enabled: false, error: r.error }); });
      return out.sort(function (a, b) { return a.name.localeCompare(b.name); });
    },
    get: function (id) { return plugins.get(id) || null; },
    activate: function (id) {
      const p = plugins.get(id);
      if (!p || p.active) return !!p;
      p.disposers = [];
      const api = makeApi(id, function (d) { p.disposers.push(d); });
      try {
        p.def.activate(api);
        p.active = true;
        OX.events.emit('plugins', { id: id, active: true });
        return true;
      } catch (e) {
        console.error('Plugin ' + id + ' failed to activate', e);
        disposeAll(p);
        warn('The plugin "' + (p.def.name || id) + '" failed to start: ' + (e.message || e));
        return false;
      }
    },
    deactivate: function (id) {
      const p = plugins.get(id);
      if (!p || !p.active) return;
      try { if (p.def.deactivate) p.def.deactivate(); } catch (e) { console.error(e); }
      disposeAll(p);
      p.active = false;
      scheduleRibbon(); scheduleRecalc();
      OX.events.emit('plugins', { id: id, active: false });
    },
    /** Evaluate plugin source. Returns the registered definitions (not yet activated). */
    evaluate: function (source) {
      capturing = [];
      try {
        const fn = new Function('OX', 'Kanakku', 'OpenSheet', '"use strict";\n' + source + '\n//# sourceURL=plugin.js');
        const pluginApi = { Plugins: { register: Plugins.register }, version: API_VERSION };
        fn(OX, pluginApi, pluginApi);
        return capturing;
      } finally { capturing = null; }
    },
    /** Install from source: evaluates, stores (IndexedDB), and enables when `enable` is true. */
    install: function (source, origin, enable) {
      const defs = Plugins.evaluate(source);
      if (!defs.length) throw new Error('The file did not register a plugin. Plugins call Kanakku.Plugins.register({...}).');
      const def = defs[0];
      if (plugins.get(def.id) && plugins.get(def.id).active) Plugins.deactivate(def.id);
      const rec = { id: def.id, name: def.name || def.id, version: String(def.version || ''), description: def.description || '', source: source, origin: origin || 'file', enabled: !!enable, trusted: !!enable, installed: new Date().toISOString() };
      records = records.filter(function (r) { return r.id !== def.id; }).concat([rec]);
      plugins.set(def.id, { def: def, record: rec, active: false, disposers: [] });
      if (enable) Plugins.activate(def.id);
      save();
      scheduleRibbon();
      return def.id;
    },
    setEnabled: function (id, on) {
      const rec = records.find(function (r) { return r.id === id; });
      const p = plugins.get(id);
      if (rec) rec.enabled = !!on; else if (p) records.push({ id: id, name: p.def.name || id, version: p.def.version || '', enabled: !!on, origin: 'built-in' });
      if (on) { if (rec) rec.trusted = true; if (!p && rec && rec.source) { const d = Plugins.evaluate(rec.source)[0]; if (d) plugins.set(id, { def: d, record: rec, active: false, disposers: [] }); } Plugins.activate(id); }
      else Plugins.deactivate(id);
      save();
      scheduleRibbon();
    },
    uninstall: function (id) {
      Plugins.deactivate(id);
      const p = plugins.get(id);
      if (p && p.record && p.record.origin !== 'built-in') plugins.delete(id);
      records = records.filter(function (r) { return r.id !== id; });
      save();
      scheduleRibbon();
    },
    /** Load stored plugins (called once at startup). */
    load: function () {
      return OX.Store.get(STORE_KEY).then(function (list) {
        records = Array.isArray(list) ? list : [];
        records.forEach(function (rec) {
          if (!rec.source) return;
          try {
            const d = Plugins.evaluate(rec.source)[0];
            if (!d) return;
            plugins.set(d.id, { def: d, record: rec, active: false, disposers: [] });
          } catch (e) { rec.error = String(e.message || e); console.error('Plugin ' + rec.id + ' could not be loaded', e); }
        });
      }).catch(function () { records = []; }).then(function () {
        loaded = true;
        plugins.forEach(function (p, id) {
          const rec = records.find(function (r) { return r.id === id; });
          const enabled = rec ? rec.enabled !== false && (rec.origin === 'built-in' || rec.trusted) : !p.record;
          if (enabled) Plugins.activate(id);
        });
        scheduleRibbon(); scheduleRecalc();
        OX.events.emit('plugins', { loaded: true });
      });
    },
    ready: function () { return loaded; }
  };
  function disposeAll(p) { (p.disposers || []).splice(0).reverse().forEach(function (d) { try { d(); } catch (e) { console.error(e); } }); }
  function save() { OX.Store.set(STORE_KEY, records.map(function (r) { const o = Object.assign({}, r); delete o.error; return o; })).catch(function (e) { warn('Could not store plugins: ' + (e && e.message)); }); }

  // ---------- UI: trust warning + Plugin Manager ----------
  function trustDialog(name, origin, onYes) {
    const cb = h('input', { type: 'checkbox' });
    OX.Dialogs.dialog({ title: 'Enable Third-Party Code?', width: 440, body: [
      h('p.trust-warn', h('strong', 'Only enable plugins from people you trust.'), ' A plugin runs as code inside Kanakku. It can read and change your open workbooks and anything this page can access.'),
      h('p', 'Plugin: ', h('strong', name), origin ? ' (' + origin + ')' : ''),
      h('label.check', cb, ' I trust the source of this plugin')],
    buttons: [{ label: 'Cancel' }, { label: 'Enable', primary: true, action: function () { if (!cb.checked) { cb.focus(); OX.announce('Confirm that you trust this plugin first', true); return false; } onYes(); } }] });
  }
  Plugins.installFromSource = function (source, origin) {
    let def;
    try { def = Plugins.evaluate(source)[0]; } catch (e) { app().alert('This plugin has an error: ' + (e.message || e)); return; }
    if (!def) { app().alert('The file did not register a plugin. Plugins call Kanakku.Plugins.register({...}).'); return; }
    trustDialog(def.name || def.id, origin, function () {
      try { Plugins.install(source, origin, true); app().toast('Installed and enabled "' + (def.name || def.id) + '".'); OX.announce('Plugin enabled'); }
      catch (e) { app().alert(e.message || String(e)); }
      if (OX.Panels.isOpen('plugins')) OX.Panels.refresh();
    });
  };
  function pickFile() {
    const inp = h('input', { type: 'file', accept: '.js,text/javascript', hidden: true });
    document.body.appendChild(inp);
    inp.addEventListener('change', function () {
      const f = inp.files && inp.files[0]; inp.remove();
      if (!f) return;
      const rd = new FileReader();
      rd.onload = function () { Plugins.installFromSource(String(rd.result), f.name); };
      rd.readAsText(f);
    });
    inp.click();
  }
  function fromUrl() {
    // the desktop app never connects to the internet (its content security policy allows no other server)
    if (typeof window !== 'undefined' && window.__TAURI_INTERNALS__) {
      OX.Dialogs.alert('The desktop app doesn\'t connect to the internet, so it can\'t download plugins. Download the .js file yourself, check it, and use Install from File.');
      return;
    }
    const url = h('input', { type: 'url', placeholder: 'https://example.com/plugin.js', 'aria-label': 'Plugin URL', autofocus: true });
    OX.Dialogs.dialog({ title: 'Install Plugin from URL', width: 420, body: [h('label.field', h('span.field-label', 'Address of a .js file'), url), h('p.hint', 'The server must allow cross-origin requests (CORS).')],
      buttons: [{ label: 'Cancel' }, { label: 'Download', primary: true, action: function () {
        const u = url.value.trim();
        if (!/^https:\/\//i.test(u) && !/^http:\/\/(localhost|127\.0\.0\.1)/i.test(u)) { OX.Dialogs.alert('Use an https:// address.'); return false; }
        fetch(u).then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); })
          .then(function (src) { Plugins.installFromSource(src, u); })
          .catch(function (e) { app().alert('Could not download the plugin: ' + e.message); });
      } }] });
  }

  function renderManager(body) {
    body.innerHTML = '';
    body.classList.add('ext-panel');
    body.appendChild(h('div.cmt-bar', h('button.btn.primary', { type: 'button', onclick: pickFile }, 'Install from File…'), h('button.btn', { type: 'button', onclick: fromUrl }, 'From URL…')));
    const list = Plugins.list();
    if (!list.length) body.appendChild(h('div.cmt-empty', h('div.cmt-empty-title', 'No plugins installed'), h('div', 'Plugins add commands, functions and panels. See docs/PLUGINS.md for examples.')));
    const ul = h('div.ext-list', { role: 'list', 'aria-label': 'Installed plugins' });
    list.forEach(function (p) {
      const toggle = h('input', { type: 'checkbox', checked: p.active, 'aria-label': (p.active ? 'Disable ' : 'Enable ') + p.name });
      toggle.addEventListener('change', function () {
        if (toggle.checked) {
          const rec = records.find(function (r) { return r.id === p.id; });
          if (rec && rec.origin !== 'built-in' && !rec.trusted) { toggle.checked = false; trustDialog(p.name, rec.origin, function () { Plugins.setEnabled(p.id, true); renderManager(body); }); return; }
          Plugins.setEnabled(p.id, true);
        } else Plugins.setEnabled(p.id, false);
        OX.announce(p.name + (toggle.checked ? ' enabled' : ' disabled'));
        renderManager(body);
      });
      ul.appendChild(h('div.ext-item', { role: 'listitem' },
        h('div.ext-head', h('label.ext-switch', toggle, h('span.ext-name', p.name)), h('span.ext-ver', p.version ? 'v' + p.version : '')),
        p.description ? h('div.ext-desc', p.description) : null,
        h('div.ext-meta', h('span', p.origin === 'built-in' ? 'Built-in' : 'From ' + p.origin), p.error ? h('span.prot-error', ' · ' + p.error) : null,
          p.origin !== 'built-in' ? h('button.cmt-link', { type: 'button', onclick: function () { OX.Dialogs.confirm('Remove the plugin "' + p.name + '"?', function () { Plugins.uninstall(p.id); renderManager(body); }, 'Remove Plugin'); } }, 'Remove') : null)));
    });
    body.appendChild(ul);
  }
  Plugins.openManager = function () { OX.Panels.open('plugins', { title: 'Plugins', width: 320, render: renderManager, refresh: renderManager }); };

  // ---------- Custom Functions (named LAMBDA) ----------
  function lambdaNames(wb) {
    const out = [];
    wb.names.forEach(function (d) { if (d.ast && d.ast.t === 'fn' && String(d.ast.name).toUpperCase() === 'LAMBDA') out.push(d); });
    return out.sort(function (a, b) { return a.name.localeCompare(b.name); });
  }
  function lambdaParts(d) {
    const args = d.ast.args || [];
    const params = args.slice(0, -1).map(function (a) { return OX.Formula.toString(a); });
    return { params: params, body: args.length ? OX.Formula.toString(args[args.length - 1]) : '' };
  }
  const Custom = OX.CustomFunctions = {
    list: function (wb) { return lambdaNames(wb).map(function (d) { const p = lambdaParts(d); return { name: d.name, params: p.params, body: p.body, description: (wb.functionDocs || {})[d.name.toUpperCase()] || '' }; }); },
    /** Define/replace NAME = LAMBDA(params..., body) with a description (undoable). */
    define: function (a, name, params, body, description) {
      const wb = a.wb;
      name = String(name).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(name)) throw new Error('Use letters, digits, "_" or "." for the name, starting with a letter.');
      if (OX.Functions[name.toUpperCase()]) throw new Error(name.toUpperCase() + ' is already a function name.');
      const ps = params.map(function (p) { return String(p).trim(); }).filter(Boolean);
      ps.forEach(function (p) { if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(p) || OX.parseRange(p)) throw new Error('"' + p + '" can\'t be used as a parameter name.'); });
      const src = '=LAMBDA(' + ps.concat([String(body).trim().replace(/^=/, '')]).join(', ') + ')';
      OX.Formula.parse(src); // syntax check
      wb.tx('Custom Function', function () {
        wb.defineName(name, src);
        const docs = Object.assign({}, wb.functionDocs || {});
        if (description) docs[name.toUpperCase()] = description; else delete docs[name.toUpperCase()];
        wb.setProp(wb, 'functionDocs', docs);
      });
      a.wb._forceCalc = true; a.wb.recalc(); a.wb._forceCalc = false; a.grid.requestRender();
    },
    remove: function (a, name) {
      a.wb.tx('Delete Custom Function', function () {
        a.wb.deleteName(name);
        const docs = Object.assign({}, a.wb.functionDocs || {}); delete docs[name.toUpperCase()];
        a.wb.setProp(a.wb, 'functionDocs', docs);
      });
    }
  };
  function functionsDialog(a, editName) {
    const list = h('select', { size: 8, 'aria-label': 'Custom functions', style: { width: '100%' } });
    const name = h('input', { type: 'text', 'aria-label': 'Function name', placeholder: 'e.g. TAX' });
    const params = h('input', { type: 'text', 'aria-label': 'Parameters', placeholder: 'e.g. amount, rate' });
    const body = h('textarea.mono', { rows: 3, 'aria-label': 'Formula', placeholder: 'e.g. amount * rate' });
    const desc = h('input', { type: 'text', 'aria-label': 'Description', placeholder: 'What it calculates' });
    const err = h('div.prot-error', { role: 'alert' });
    const fill = function () {
      list.innerHTML = '';
      Custom.list(a.wb).forEach(function (f) { list.appendChild(h('option', { value: f.name }, f.name + '(' + f.params.join(', ') + ')' + (f.description ? ' — ' + f.description : ''))); });
      if (!list.options.length) list.appendChild(h('option', { value: '', disabled: true }, '(no custom functions yet)'));
    };
    const load = function (n) {
      const f = Custom.list(a.wb).find(function (x) { return x.name === n; });
      if (!f) return;
      name.value = f.name; params.value = f.params.join(', '); body.value = f.body; desc.value = f.description;
    };
    list.addEventListener('change', function () { load(list.value); });
    fill();
    if (editName) { list.value = editName; load(editName); }
    const field = function (l, i) { return h('label.field', h('span.field-label', l), i); };
    OX.Dialogs.dialog({ title: 'Custom Functions', width: 500, body: [
      h('p.hint', 'Custom functions are saved in the workbook as named LAMBDA formulas, so they keep working when the file is opened in other apps compatible with Excel files. Use them like any function: =' + 'NAME(arguments).'),
      list, h('div.grid2', field('Name', name), field('Parameters (comma-separated)', params)), field('Formula (use the parameter names)', body), field('Description', desc), err,
      h('div.btn-row', h('button.btn', { type: 'button', onclick: function () { name.value = ''; params.value = ''; body.value = ''; desc.value = ''; name.focus(); } }, 'New'),
        h('button.btn', { type: 'button', onclick: function () { if (!list.value) return; Custom.remove(a, list.value); fill(); name.value = ''; params.value = ''; body.value = ''; desc.value = ''; } }, 'Delete'),
        h('button.btn', { type: 'button', onclick: function () { OX.Dialogs.closeAll ? OX.Dialogs.closeAll() : null; Script.open(a, TEMPLATE_FN); } }, 'JavaScript Function…'))],
    buttons: [{ label: 'Close' }, { label: 'Save', primary: true, action: function () {
      try { Custom.define(a, name.value, params.value.split(','), body.value, desc.value.trim()); }
      catch (e) { err.textContent = e.message || String(e); return false; }
      fill(); list.value = name.value.trim(); err.textContent = ''; OX.announce('Saved ' + name.value.trim());
      return false;
    } }] });
  }

  // ---------- Automation: Script panel ----------
  const TEMPLATE = '// The `api` object is the plugin API (see docs/PLUGINS.md). All changes are one undoable step.\n' +
    'const rows = api.workbook.getValues(api.workbook.selection());\nconsole.log("Selected " + rows.length + " row(s)");\n';
  const TEMPLATE_FN = '// Define a JavaScript worksheet function for this session (make it permanent by packaging it as a plugin).\n' +
    'api.functions.define("DOUBLE", function (x) { return x * 2; }, {\n  description: "Doubles a number.",\n  args: [{ name: "number", description: "The value to double" }]\n});\nconsole.log("Try =DOUBLE(21) in a cell.");\n';
  const Script = OX.Script = {
    /** Run code with `api` and `console`; synchronous changes form one undoable transaction (rolled back on error). */
    run: function (a, code, log) {
      log = log || function () {};
      const fmt = function (args) { return Array.prototype.map.call(args, function (x) { if (typeof x === 'string') return x; try { return JSON.stringify(x); } catch (e) { return String(x); } }).join(' '); };
      const cons = { log: function () { log(fmt(arguments), 'log'); }, info: function () { log(fmt(arguments), 'log'); }, warn: function () { log(fmt(arguments), 'warn'); }, error: function () { log(fmt(arguments), 'error'); } };
      const api = makeApi('script', null);
      const wb = a.wb, before = wb.undoStack.length;
      let result, failed = false;
      try {
        const fn = new Function('api', 'console', 'OX', '"use strict";\n' + code + '\n//# sourceURL=opensheet-script.js');
        wb.tx('Run Script', function () { result = fn(api, cons, OX); });
      } catch (e) {
        failed = true;
        log((e && e.name ? e.name + ': ' : '') + (e && e.message || e), 'error');
        if (wb.undoStack.length > before) { wb.undo(); wb.redoStack.pop(); log('Changes made by the script were rolled back.', 'warn'); }
      }
      if (!failed) {
        if (result && typeof result.then === 'function') { log('The script returned a promise: changes made after it awaits are separate undo steps.', 'warn'); result.then(function (v) { if (v !== undefined) log('← ' + fmt([v]), 'result'); }, function (e) { log(String(e && e.message || e), 'error'); }); }
        else if (result !== undefined) log('← ' + fmt([result]), 'result');
        log('Done' + (wb.undoStack.length > before ? ' (undo with ' + (OX.isMac ? '⌘Z' : 'Ctrl+Z') + ')' : '') + '.', 'ok');
      }
      a.grid.requestRender();
      return !failed;
    },
    open: function (a, initial) {
      const render = function (bodyEl) {
        bodyEl.innerHTML = '';
        bodyEl.classList.add('script-panel');
        const ta = h('textarea.script-code.mono', { spellcheck: 'false', 'aria-label': 'Script', rows: 14 });
        ta.value = initial || OX.Settings.get('script.last', TEMPLATE);
        initial = null;
        const out = h('div.script-out', { role: 'log', 'aria-live': 'polite', 'aria-label': 'Script output' });
        const log = function (text, kind) { out.appendChild(h('div.script-line.' + (kind || 'log'), text)); out.scrollTop = out.scrollHeight; };
        const run = function (selOnly) {
          OX.Settings.set('script.last', ta.value);
          const code = selOnly && ta.selectionEnd > ta.selectionStart ? ta.value.slice(ta.selectionStart, ta.selectionEnd) : ta.value;
          log('▶ Run' + (selOnly && ta.selectionEnd > ta.selectionStart ? ' selection' : ''), 'cmd');
          Script.run(a, code, log);
        };
        ta.addEventListener('keydown', function (e) {
          e.stopPropagation();
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); run(e.shiftKey); }
          else if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.altKey) { e.preventDefault(); const s = ta.selectionStart; ta.setRangeText('  ', s, ta.selectionEnd, 'end'); }
          else if (e.key === 'Escape') { e.preventDefault(); a.focusGrid(); }
        });
        bodyEl.appendChild(h('div.cmt-bar', h('button.btn.primary.script-run', { type: 'button', onclick: function () { run(false); }, title: (OX.isMac ? '⌘' : 'Ctrl+') + 'Enter' }, 'Run'),
          h('button.btn', { type: 'button', onclick: function () { run(true); }, title: (OX.isMac ? '⇧⌘' : 'Ctrl+Shift+') + 'Enter' }, 'Run Selection'),
          h('button.btn', { type: 'button', onclick: function () { out.innerHTML = ''; } }, 'Clear Output')));
        bodyEl.appendChild(ta);
        bodyEl.appendChild(h('div.script-hint', (OX.isMac ? '⌘' : 'Ctrl+') + 'Enter runs · Tab indents · Esc returns to the sheet'));
        bodyEl.appendChild(out);
        setTimeout(function () { ta.focus(); }, 0);
        return function () { OX.Settings.set('script.last', ta.value); };
      };
      OX.Panels.open('script', { title: 'Script', width: 420, render: render });
    }
  };

  OX.ICONS.plugin = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M6 2.5 h4 v2 a1.5 1.5 0 0 0 3 0 h.5 v4 h-2 a1.5 1.5 0 0 0 0 3 h2 v2 h-11 v-11 z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>';
  OX.ICONS.script = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="1" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M4 6 l2 2 l-2 2 M7.5 10.5 h4" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>';
  OX.ICONS.lambda = '<span class="glyph serif">λ</span>';

  OX.events.on('init', function (a) {
    const reg = OX.CommandRegistry.register;
    reg({ id: 'pluginManager', label: 'Plugin Manager', category: 'Extensions', icon: 'plugin', keywords: 'plugins extensions add-ins addins install enable disable', run: function () { Plugins.openManager(); } });
    reg({ id: 'installPlugin', label: 'Install Plugin from File…', category: 'Extensions', icon: 'plugin', keywords: 'add-in plugin extension js', run: function () { pickFile(); } });
    reg({ id: 'installPluginUrl', label: 'Install Plugin from URL…', category: 'Extensions', keywords: 'add-in plugin extension download', run: function () { fromUrl(); } });
    reg({ id: 'customFunctions', label: 'Custom Functions…', category: 'Extensions', icon: 'lambda', keywords: 'lambda user defined function udf named formula', run: function (x, n) { functionsDialog(x, n); } });
    reg({ id: 'scriptPanel', label: 'Script (Automation)', category: 'Extensions', icon: 'script', keywords: 'macro automation javascript console run code', run: function (x) { if (OX.Panels.isOpen('script')) OX.Panels.close(); else Script.open(x); } });
    OX.Ribbon.registerTab({ id: 'extensions', label: 'Extensions', groups: [
      { label: 'Plugins', items: [{ big: true, icon: 'plugin', label: 'Plugin Manager', cmd: 'pluginManager' }, { stack: [{ label: 'Install from File…', cmd: 'installPlugin' }, { label: 'Install from URL…', cmd: 'installPluginUrl' }] }] },
      { label: 'Functions', items: [{ big: true, icon: 'lambda', label: 'Custom Functions', cmd: 'customFunctions' }] },
      { label: 'Automation', items: [{ big: true, icon: 'script', label: 'Script', cmd: 'scriptPanel', active: function () { return OX.Panels.isOpen('script'); } }] }
    ] }, { after: 'view' });
    Plugins.load();
  });
})(globalThis.OX = globalThis.OX || {});
