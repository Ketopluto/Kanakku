/* PivotTables v2 (UI): live pivot objects on sheets, refresh, field-list panel, value/field settings, filter dropdowns,
 * drill-down, styles, Insert / Recommended PivotTables dialogs and the PivotTable Analyze / Design contextual tabs.
 *
 * Model: sheet.pivots = [{id, name, source, anchor: {r, c}, config, out: {r1, c1, r2, c2}}]. Pivot objects are immutable:
 * every change replaces the object through wb.setProp(sheet, 'pivots', ...) so undo/redo restore the matching output.
 * The engine is OX.Pivot (js/core/pivot.js). */
(function (OX) {
  'use strict';
  const h = function () { return OX.h.apply(null, arguments); };
  const P = function () { return OX.Pivot; };
  const PANEL = 'pivotFields';
  const MSG_EDIT = 'You can\'t change this part of a PivotTable. To change the numbers, edit the source data and then refresh the PivotTable (PivotTable Analyze › Refresh).';

  // ---------- model helpers ----------
  const cache = new WeakMap();   // pivot object -> {res, data} (transient)
  function pivotsOf(sh) { return (sh && sh.pivots) || []; }
  function inRect(o, r, c) { return o && r >= o.r1 && r <= o.r2 && c >= o.c1 && c <= o.c2; }
  function at(sh, r, c) { const a = pivotsOf(sh); for (let i = 0; i < a.length; i++) if (inRect(a[i].out, r, c)) return a[i]; return null; }
  function byId(wb, id) {
    for (let i = 0; i < wb.sheets.length; i++) { const p = pivotsOf(wb.sheets[i]).find(function (x) { return x.id === id; }); if (p) return { sheet: wb.sheets[i], pivot: p }; }
    return null;
  }
  function current(app) { const a = app.sel.active, p = at(app.sheet, a.r, a.c); return p ? { sheet: app.sheet, pivot: p } : null; }
  function isEmptyCfg(cfg) { return !cfg || (!cfg.rows.length && !cfg.cols.length && !cfg.values.length && !cfg.filters.length); }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function uniqueName(wb) {
    const used = new Set();
    wb.sheets.forEach(function (s) { pivotsOf(s).forEach(function (p) { used.add(p.name.toLowerCase()); }); });
    let i = 1; while (used.has('pivottable' + i)) i++;
    return 'PivotTable' + i;
  }
  /** Computed result for a pivot (cached per immutable pivot object). */
  function resultOf(wb, sh, p) {
    let e = cache.get(p);
    if (!e) {
      const data = P().readSource(wb, p.source, sh);
      const cfg = P().normalize(p.config);
      e = { data: data, res: data.error || isEmptyCfg(cfg) ? null : P().compute(data, cfg) };
      cache.set(p, e);
    }
    return e;
  }

  // ---------- styles ----------
  const STYLES = {
    light: { label: 'Light Blue', hdr: '#DDEBF7', line: '#9BC2E6', band: '#F2F7FC', hdrText: null },
    medium: { label: 'Medium Blue', hdr: '#4472C4', line: '#4472C4', band: '#E9EEF8', hdrText: '#FFFFFF', grand: '#D9E1F2' },
    green: { label: 'Light Green', hdr: '#E2EFDA', line: '#A9D08E', band: '#F4F9F0', hdrText: null },
    orange: { label: 'Light Orange', hdr: '#FCE4D6', line: '#F4B084', band: '#FEF5EF', hdrText: null },
    gray: { label: 'Light Gray', hdr: '#EDEDED', line: '#A5A5A5', band: '#F7F7F7', hdrText: null },
    dark: { label: 'Dark', hdr: '#305496', line: '#305496', band: '#E7ECF6', hdrText: '#FFFFFF', grand: '#D9E1F2' },
    none: { label: 'None', hdr: null, line: '#BFBFBF', band: '#F5F5F5', hdrText: null }
  };
  const patchCache = new Map();
  function rolePatch(styleId, cell, cfg) {
    const k = styleId + '|' + cell.k + '|' + (cell.l || 0) + '|' + (cell.b || 0) + '|' + (cell.t ? 1 : 0) + '|' + (cfg.rowHeaders === false ? 0 : 1) + (cfg.colHeaders === false ? 0 : 1);
    let p = patchCache.get(k);
    if (p !== undefined) return p;
    const S = STYLES[styleId] || STYLES.light;
    const line = { s: 'thin', c: S.line };
    p = {};
    switch (cell.k) {
      case 'cap': case 'ch': case 'chs': case 'chg': case 'rh':
        if (cfg.colHeaders !== false) { p.b = true; if (S.hdr) p.fill = S.hdr; if (S.hdrText) p.color = S.hdrText; p.bb = line; }
        break;
      case 'p': case 's': p.b = true; if (cell.l) p.ind = cell.l; if (cell.k === 's') p.bt = { s: 'thin', c: S.line }; break;
      case 'g': p.b = true; p.bt = { s: 'thin', c: S.line }; if (S.grand) p.fill = S.grand; else if (S.hdr && cfg.colHeaders !== false) p.fill = S.hdr; break;
      case 'r': if (cell.l) p.ind = cell.l; if (cell.b) p.fill = S.band; break;
      case 'fl': p.b = true; break;
      case 'fv': break;
    }
    if (cfg.rowHeaders === false && (cell.k === 'r' || cell.k === 'p') && !cell.d) delete p.b;
    if (!Object.keys(p).length) p = null;
    patchCache.set(k, p);
    return p;
  }
  OX.styleLayers.push(function pivotStyleLayer(sh, r, c) {
    const a = sh.pivots;
    if (!a || !a.length) return null;
    for (let i = 0; i < a.length; i++) {
      const p = a[i], o = p.out;
      if (!o || r < o.r1 || r > o.r2 || c < o.c1 || c > o.c2) continue;
      const e = resultOf(sh.wb, sh, p);
      if (!e.res) return null;
      const row = e.res.cells[r - o.r1], cell = row && row[c - o.c1];
      return cell ? rolePatch(p.config.style || 'light', cell, p.config) : null;
    }
    return null;
  });

  // ---------- writing output ----------
  let measureCtx = null;
  function textWidth(text, bold) {
    if (!measureCtx) { const cv = document.createElement('canvas'); measureCtx = cv.getContext('2d'); }
    measureCtx.font = (bold ? 'bold ' : '') + '14.67px ' + (OX.DEFAULT_FONT || 'Calibri') + ', Carlito, Arial, sans-serif';
    return measureCtx.measureText(text).width;
  }
  /** Rewrite a pivot's output. Must run inside a transaction. Returns the new pivot object, or {conflict} / throws on errors. */
  function apply(wb, sh, pivot, opts) {
    opts = opts || {};
    const data = P().readSource(wb, pivot.source, sh);
    if (data.error) throw new Error('The PivotTable data source isn\'t valid. ' + data.error);
    const cfg = P().normalize(pivot.config);
    const empty = isEmptyCfg(cfg);
    const res = empty ? null : P().compute(data, cfg);
    const anchor = pivot.anchor;
    let out;
    if (empty) out = { r1: anchor.r, c1: anchor.c, r2: anchor.r + 17, c2: anchor.c + 2 };
    else {
      const r1 = Math.max(0, anchor.r - res.bodyTop);
      out = { r1: r1, c1: anchor.c, r2: r1 + res.height - 1, c2: anchor.c + res.width - 1 };
    }
    const old = pivot.out;
    // overlap with other pivots / existing data
    const others = pivotsOf(sh).filter(function (p) { return p.id !== pivot.id && p.out; });
    if (others.some(function (p) { return !(out.r2 < p.out.r1 || out.r1 > p.out.r2 || out.c2 < p.out.c1 || out.c1 > p.out.c2); }))
      throw new Error('A PivotTable report can\'t overlap another PivotTable report. Move one of them first.');
    if (!empty && !opts.force) {
      for (let r = out.r1; r <= out.r2; r++) for (let c = out.c1; c <= out.c2; c++) {
        if (inRect(old, r, c)) continue;
        const cell = sh.getCell(r, c);
        if (cell && (cell.f || (cell.v !== undefined && cell.v !== null))) return { conflict: out };
      }
    }
    // clear the previous output
    if (old) for (let r = old.r1; r <= old.r2; r++) for (let c = old.c1; c <= old.c2; c++) {
      const cell = sh.getCell(r, c);
      if (cell && !pivot.placeholder) wb.putCell(sh, r, c, { v: undefined, f: undefined, s: undefined });
    }
    if (res) {
      const widths = [];
      for (let i = 0; i < res.height; i++) for (let j = 0; j < res.width; j++) {
        const cell = res.cells[i][j];
        if (!cell || (cell.v === null && !cell.nf)) continue;
        wb.putCell(sh, out.r1 + i, out.c1 + j, { v: cell.v === null ? undefined : cell.v, f: undefined, s: cell.nf ? OX.Style.intern({ nf: cell.nf }) : undefined });
        if (cell.v !== null && cfg.autofit !== false) {
          const txt = P().displayText(cell.v, cell.nf);
          const bold = cell.k !== 'r' && cell.k !== 'fv';
          const w = Math.ceil(textWidth(txt, bold) + 12 + (cell.l || 0) * 9 + (cell.k === 'rh' || cell.k === 'fv' || (cell.k === 'cap' && j > 0) ? 18 : 0));
          widths[j] = Math.max(widths[j] || 0, w);
        }
      }
      if (cfg.autofit !== false) widths.forEach(function (w, j) {
        const c = out.c1 + j, cur = sh.colWidths.has(c) ? sh.colWidths.get(c) : sh.defaultColWidth;
        const want = Math.min(360, Math.max(sh.defaultColWidth, w));
        if (want > cur || (sh.colWidths.has(c) && want < cur && opts.shrink !== false)) wb.setMapValue(sh.colWidths, c, want);
      });
    }
    const np = Object.assign({}, pivot, { out: out, config: pivot.config });
    if (empty) np.placeholder = true; else delete np.placeholder;
    cache.set(np, { data: data, res: res });
    const list = pivotsOf(sh);
    const idx = list.findIndex(function (p) { return p.id === pivot.id; });
    wb.setProp(sh, 'pivots', idx >= 0 ? list.slice(0, idx).concat([np], list.slice(idx + 1)) : list.concat([np]));
    return np;
  }

  /** Run apply() in a transaction with conflict confirmation. done(newPivot) on success. */
  function commit(app, sh, pivot, label, done, force) {
    let result = null;
    app.run(function () {
      app.wb.tx(label, function () { result = apply(app.wb, sh, pivot, { force: force }); });
    });
    if (result && result.conflict) {
      const o = result.conflict;
      OX.Dialogs.confirm('There\'s already data in ' + OX.rangeAddr(o.r1, o.c1, o.r2, o.c2) + '. Do you want to replace it?', function () { commit(app, sh, pivot, label, done, true); }, 'PivotTable', 'Replace');
      return null;
    }
    if (result && done) done(result);
    if (result) { OX.events.emit('pivot', { sheet: sh, pivot: result }); }
    return result;
  }

  function setConfig(app, sh, pivot, cfg, label) {
    const np = Object.assign({}, pivot, { config: cfg });
    return commit(app, sh, np, label || 'Change PivotTable');
  }
  function refresh(app, sh, pivot) {
    const r = commit(app, sh, pivot, 'Refresh PivotTable');
    if (r) OX.announce('PivotTable ' + pivot.name + ' refreshed');
    return r;
  }
  function refreshAll(app) {
    let n = 0, failed = null;
    app.run(function () {
      app.wb.tx('Refresh All', function () {
        app.wb.sheets.forEach(function (sh) {
          pivotsOf(sh).slice().forEach(function (p) {
            const cur = pivotsOf(sh).find(function (x) { return x.id === p.id; });
            try { const r = apply(app.wb, sh, cur, { force: true }); if (r && !r.conflict) n++; } catch (e) { failed = failed || e; }
          });
        });
      });
    });
    if (failed) app.alert(failed.message);
    OX.announce(n + ' PivotTable' + (n === 1 ? '' : 's') + ' refreshed');
    return n;
  }

  /** Create a pivot. dest: 'new' | {sheet, r, c}. Returns the pivot. */
  function create(app, source, dest, config, opts) {
    opts = opts || {};
    const wb = app.wb;
    let made = null;
    const data = P().readSource(wb, source, app.sheet);
    if (data.error) { app.alert(data.error); return null; }
    const srcSheet = data.sheet;
    app.run(function () {
      wb.tx('Insert PivotTable', function () {
        let sh, anchor;
        if (dest === 'new' || !dest) {
          sh = wb.addSheet(wb.nextSheetName ? wb.nextSheetName() : wb.uniqueSheetName('Sheet'), wb.sheets.indexOf(srcSheet));
          anchor = opts.anchor || { r: 2, c: 0 };
        } else { sh = dest.sheet; anchor = { r: dest.r, c: dest.c }; }
        const src = data.table ? data.table : OX.quoteSheetName(srcSheet.name) + '!' + OX.rangeAddr(data.rect.r1, data.rect.c1, data.rect.r2, data.rect.c2).replace(/([A-Z]+)(\d+)/g, '$$$1$$$2');
        const p = { id: 'pv' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name: opts.name || uniqueName(wb), source: src, anchor: anchor,
          config: P().normalize(config || {}) };
        made = apply(wb, sh, p, { force: dest === 'new' });
        if (made && made.conflict) throw new Error('The destination range already contains data. Choose an empty location.');
        made._sheet = sh;
      });
    });
    if (!made || made.conflict) return null;
    const sh = made._sheet; delete made._sheet;
    const idx = wb.sheets.indexOf(sh);
    if (sh !== app.sheet) app.activateSheet(idx);
    app.grid.select(made.anchor.r, made.anchor.c);
    app.grid.scrollTo(made.out.r1, made.out.c1);
    OX.events.emit('pivot', { sheet: sh, pivot: made });
    if (opts.openPanel !== false) openPanel(app, true);
    return made;
  }

  function removePivot(app, sh, pivot) {
    app.run(function () {
      app.wb.tx('Clear PivotTable', function () {
        const o = pivot.out;
        if (o && !pivot.placeholder) for (let r = o.r1; r <= o.r2; r++) for (let c = o.c1; c <= o.c2; c++) if (sh.getCell(r, c)) app.wb.putCell(sh, r, c, { v: undefined, f: undefined, s: undefined });
        app.wb.setProp(sh, 'pivots', pivotsOf(sh).filter(function (p) { return p.id !== pivot.id; }));
        // pivot charts lose their binding
        if (sh.charts && sh.charts.some(function (c) { return c.pivotId === pivot.id; })) app.wb.setProp(sh, 'charts', sh.charts.filter(function (c) { return c.pivotId !== pivot.id; }));
      });
    });
    if (OX.Panels.isOpen(PANEL)) OX.Panels.close();
  }

  // ---------- drill-down ----------
  function drill(app, sh, r, c) {
    const p = at(sh, r, c);
    if (!p || p.placeholder) return false;
    const e = resultOf(app.wb, sh, p);
    if (!e.res) return false;
    const rows = P().drillRows(e.data, e.res, r - p.out.r1, c - p.out.c1);
    if (!rows) return false;
    const data = e.data;
    let made = null;
    app.run(function () {
      app.wb.tx('Show Details', function () {
        const ns = app.wb.addSheet(app.wb.nextSheetName ? app.wb.nextSheetName() : app.wb.uniqueSheetName('Details'), app.wb.sheets.indexOf(sh));
        const hdr = OX.Style.intern({ b: true, fill: '#DDEBF7', bb: { s: 'thin', c: '#9BC2E6' } });
        data.fields.forEach(function (f, j) {
          app.wb.putCell(ns, 0, j, { v: f.name, s: hdr });
          app.wb.setMapValue(ns.colWidths, j, Math.min(240, Math.max(ns.defaultColWidth, Math.ceil(textWidth(f.name, true) + 30))));
        });
        const nfs = data.fields.map(function (f) { return f.nf ? OX.Style.intern({ nf: f.nf }) : undefined; });
        rows.forEach(function (ri, i) {
          data.rows[ri].forEach(function (v, j) { if (v !== null) app.wb.putCell(ns, i + 1, j, { v: v, s: nfs[j] }); });
        });
        app.wb.setProp(ns, 'freezeRows', 1);
        made = ns;
      });
    });
    if (made) {
      app.activateSheet(app.wb.sheets.indexOf(made));
      app.grid.select(0, 0);
      OX.announce('Details: ' + rows.length + ' source row' + (rows.length === 1 ? '' : 's') + ' on sheet ' + made.name);
    }
    return true;
  }

  // ---------- edit guard ----------
  function touchesPivot(app, rects) {
    const sh = app.sheet;
    return pivotsOf(sh).find(function (p) {
      const o = p.out; if (!o || p.placeholder) return false;
      return rects.some(function (r) { return !(r.r2 < o.r1 || r.r1 > o.r2 || r.c2 < o.c1 || r.c1 > o.c2); });
    }) || null;
  }
  function blocked(app) {
    // typing reaches the editor twice (keydown and input); show one message
    if (document.querySelector('.dialog-backdrop')) return;
    app.alert(MSG_EDIT, 'PivotTable');
  }
  const GUARDED = ['clearContents', 'clearAll', 'cut', 'paste', 'pasteValues', 'pasteFormulas', 'pasteTranspose', 'fillDown', 'fillRight', 'fillUp', 'fillLeft', 'fillSeries',
    'insertRows', 'deleteRows', 'insertCols', 'deleteCols', 'insertDialog', 'deleteDialog', 'autosum', 'textToColumns', 'removeDuplicates', 'mergeCenter', 'mergeAcross', 'mergeCells', 'customSort'];
  function installGuards(app) {
    const ed = app.editor, origStart = ed.start;
    ed.start = function (initial, mode, fromFB) {
      const a = app.sel.active, p = at(app.sheet, a.r, a.c);
      if (p && !p.placeholder) { blocked(app); return; }
      return origStart.apply(this, arguments);
    };
    const origRun = OX.Commands.run;
    OX.Commands.run = function (a, id, arg) {
      if (GUARDED.indexOf(id) >= 0 && a === app) {
        // structural edits that would shift a PivotTable (rows/columns at or before it, shifted cells in its band)
        // are blocked: the pivot's position isn't tracked through shifts yet
        const MR = OX.MAX_ROWS - 1, MC = OX.MAX_COLS - 1;
        const structural = /^(insert|delete)(Rows|Cols|Dialog)$/.test(id);
        let rects = a.sel.ranges;
        if (id === 'insertRows' || id === 'deleteRows') rects = rects.map(function (r) { return { r1: r.r1, c1: 0, r2: MR, c2: MC }; });
        if (id === 'insertCols' || id === 'deleteCols') rects = rects.map(function (r) { return { r1: 0, c1: r.c1, r2: MR, c2: MC }; });
        if (id === 'insertDialog' || id === 'deleteDialog') rects = rects.reduce(function (acc, r) { return acc.concat([{ r1: r.r1, c1: r.c1, r2: r.r2, c2: MC }, { r1: r.r1, c1: r.c1, r2: MR, c2: r.c2 }]); }, []);
        const p = touchesPivot(a, rects);
        if (p) {
          const o = p.out, r = a.range;
          // selecting the whole PivotTable and pressing Delete clears it, like Excel
          if ((id === 'clearContents' || id === 'clearAll') && a.sel.ranges.length === 1 && r.r1 <= o.r1 && r.c1 <= o.c1 && r.r2 >= o.r2 && r.c2 >= o.c2) { removePivot(a, a.sheet, p); return; }
          if (structural) { if (!document.querySelector('.dialog-backdrop')) a.alert('That would move part of a PivotTable (' + p.name + '). Move the PivotTable first (PivotTable Analyze › Move PivotTable), or make the change below or to the right of it.', 'PivotTable'); return; }
          blocked(a); return;
        }
      }
      if ((id === 'sortAsc' || id === 'sortDesc') && a === app) {
        const cur = current(a);
        if (cur && !cur.pivot.placeholder) { sortFromCell(a, cur, id === 'sortAsc' ? 'asc' : 'desc'); return; }
      }
      return origRun.apply(this, arguments);
    };
    if (typeof app.doPaste === 'function') {
      const origPaste = app.doPaste;
      app.doPaste = function () {
        const r = app.range;
        if (touchesPivot(app, [r])) { blocked(app); return; }
        // cutting out of a PivotTable would clear part of it
        const clip = app.clip;
        if (clip && clip.cut && clip.rect) {
          const src = app.wb.sheetById ? app.wb.sheetById(clip.sheetId) : null;
          if (src && pivotsOf(src).some(function (pv) { const o = pv.out; return o && !pv.placeholder && !(clip.rect.r2 < o.r1 || clip.rect.r1 > o.r2 || clip.rect.c2 < o.c1 || clip.rect.c1 > o.c2); })) { blocked(app); return; }
        }
        return origPaste.apply(this, arguments);
      };
    }
  }

  /** Sort A→Z / Z→A on a pivot cell sorts the field under it (labels) or the row field by that value column. */
  function sortFromCell(app, cur, dir) {
    const p = cur.pivot, e = resultOf(app.wb, cur.sheet, p);
    if (!e.res) return;
    const a = app.sel.active, rr = a.r - p.out.r1, cc = a.c - p.out.c1;
    const cell = e.res.cells[rr] && e.res.cells[rr][cc];
    const cfg = clone(p.config);
    cfg.fields = cfg.fields || {};
    let field = null, spec;
    if (cell && cell.d) {
      field = cfg.rows[cfg.rows.length - 1]; const dc = e.res.colRefs[cc];
      spec = { by: 'value', dir: dir, vi: dc ? dc.vi : 0 };
    } else {
      const ri = e.res.rowRefs[rr];
      if (ri && ri.node && ri.node.level) field = ri.node.level.field;
      else if (cfg.rows.length) field = cfg.rows[0];
      spec = { by: 'label', dir: dir };
    }
    if (!field) return;
    cfg.fields[field] = Object.assign({}, cfg.fields[field], { sort: spec });
    setConfig(app, cur.sheet, p, cfg, 'Sort PivotTable');
  }

  // ---------- grid interaction: filter buttons, drill-down, placeholder ----------
  function buttonCells(sh, p) {
    if (p.placeholder || p.config.showButtons === false) return [];
    const e = resultOf(sh.wb, sh, p);
    if (!e.res) return [];
    const out = [];
    e.res.filterCells.forEach(function (f) { out.push({ r: p.out.r1 + f.r, c: p.out.c1 + f.c, kind: 'filter', field: f.field }); });
    e.res.headerCells.forEach(function (hc) { out.push({ r: p.out.r1 + hc.r, c: p.out.c1 + hc.c, kind: hc.axis, field: hc.field || null }); });
    return out;
  }
  function fieldFiltered(cfg, name) {
    const fs = (cfg.fields || {})[name] || {};
    return !!((fs.hidden && fs.hidden.length) || (fs.labelFilter && fs.labelFilter.op) || (fs.valueFilter && fs.valueFilter.op) || (fs.top && fs.top.n));
  }
  function buttonActive(p, b) {
    const cfg = p.config;
    if (b.field) return fieldFiltered(cfg, b.field);
    const names = b.kind === 'row' ? cfg.rows : cfg.cols;
    return names.some(function (n) { return fieldFiltered(cfg, n); });
  }
  function installGrid(app) {
    const grid = app.grid;
    OX.Grid.addDecorator(function (ctx, g) {
      const sh = app.sheet;
      pivotsOf(sh).forEach(function (p) {
        if (p.placeholder) {
          const rc = g.cellRectScreen(p.out.r1, p.out.c1, p.out.r2, p.out.c2);
          if (rc.x + rc.w < 0 || rc.y + rc.h < 0) return;
          ctx.save();
          ctx.fillStyle = '#F3F6FA'; ctx.fillRect(rc.x + 1, rc.y + 1, rc.w - 2, rc.h - 2);
          ctx.strokeStyle = '#A6B8D0'; ctx.lineWidth = 1; ctx.strokeRect(rc.x + 0.5, rc.y + 0.5, rc.w - 1, rc.h - 1);
          const z = sh.zoom || 1, cx = rc.x + rc.w / 2;
          ctx.fillStyle = '#44546A'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.font = '600 ' + Math.round(13 * z) + 'px ' + 'system-ui, -apple-system, "Segoe UI", sans-serif';
          ctx.fillText(p.name, cx, rc.y + rc.h * 0.38);
          ctx.font = Math.round(11.5 * z) + 'px system-ui, -apple-system, "Segoe UI", sans-serif'; ctx.fillStyle = '#5A6B80';
          ctx.fillText('To build a report, choose fields', cx, rc.y + rc.h * 0.38 + 22 * z);
          ctx.fillText('from the PivotTable Fields list', cx, rc.y + rc.h * 0.38 + 38 * z);
          ctx.restore();
          return;
        }
        buttonCells(sh, p).forEach(function (b) {
          const rc = g.cellRectScreen(b.r, b.c, b.r, b.c);
          if (rc.w < 20 || rc.h < 10) return;
          const s = Math.min(16, rc.h - 2);
          g.drawDropButton(rc.x + rc.w - s - 1, rc.y + rc.h - s - 1, s, buttonActive(p, b));
        });
      });
    });
    const host = app.gridHost;
    host.addEventListener('mousedown', function (e) {
      if (e.button !== 0 || !grid.rowAxis) return;
      const sh = app.sheet;
      if (!sh.pivots || !sh.pivots.length) return;
      const pt = grid.localXY(e), hit = grid.hit(pt.x, pt.y);
      if (!hit || hit.area !== 'cell') return;
      const p = at(sh, hit.r, hit.c);
      if (!p) return;
      const b = buttonCells(sh, p).find(function (x) { return x.r === hit.r && x.c === hit.c; });
      if (!b) return;
      const rc = grid.cellRectScreen(b.r, b.c, b.r, b.c);
      if (pt.x < rc.x + rc.w - 18 || pt.y < rc.y + rc.h - 18) return;
      e.preventDefault(); e.stopPropagation();
      if (app.editor.active && !app.editor.commit()) return;
      grid.select(b.r, b.c);
      filterPopup(app, sh, p, b, e.clientX, e.clientY);
    }, true);
    host.addEventListener('dblclick', function (e) {
      const sh = app.sheet;
      if (!sh.pivots || !sh.pivots.length || !grid.rowAxis) return;
      const pt = grid.localXY(e), hit = grid.hit(pt.x, pt.y);
      if (!hit || hit.area !== 'cell') return;
      const p = at(sh, hit.r, hit.c);
      if (!p) return;
      e.preventDefault(); e.stopPropagation();
      if (p.placeholder) { openPanel(app, true); return; }
      const ev = resultOf(app.wb, sh, p);
      const cell = ev.res && ev.res.cells[hit.r - p.out.r1][hit.c - p.out.c1];
      if (cell && cell.d) drill(app, sh, hit.r, hit.c);
      else if (cell && (cell.k === 'p' || cell.k === 'r') && ev.res.rowRefs[hit.r - p.out.r1] && !cell.d) { /* item label: open field settings */ fieldSettings(app, ev.res.rowRefs[hit.r - p.out.r1].node.level.field); }
      else blocked(app);
    }, true);
  }

  // ---------- filter / sort popup for header and report filter buttons ----------
  function filterPopup(app, sh, p, b, x, y) {
    const cfg = P().normalize(clone(p.config));
    const e = resultOf(app.wb, sh, p);
    const names = b.field ? [b.field] : (b.kind === 'row' ? cfg.rows : cfg.cols);
    if (!names.length) return;
    let field = names[0];
    const box = h('div.filter-pop.pivot-pop', { role: 'dialog', 'aria-label': 'Filter ' + field });
    const isFilterArea = b.kind === 'filter';
    const build = function () {
      box.innerHTML = '';
      const fs = cfg.fields[field] = cfg.fields[field] || {};
      if (names.length > 1) {
        const pick = h('select', { 'aria-label': 'Select field' });
        names.forEach(function (n) { pick.appendChild(h('option', { value: n }, n)); });
        pick.value = field;
        pick.addEventListener('change', function () { field = pick.value; build(); });
        box.appendChild(h('label.field', h('span.field-label', 'Select field'), pick));
      }
      const doSort = function (spec) { return function () { OX.Menu.closeAll(); cfg.fields[field] = Object.assign({}, cfg.fields[field], { sort: spec }); setConfig(app, sh, p, cfg, 'Sort PivotTable'); }; };
      if (!isFilterArea) {
        box.appendChild(h('button.menu-like', { type: 'button', onclick: doSort({ by: 'label', dir: 'asc' }) }, '↑ Sort A to Z'));
        box.appendChild(h('button.menu-like', { type: 'button', onclick: doSort({ by: 'label', dir: 'desc' }) }, '↓ Sort Z to A'));
        if (cfg.values.length) {
          box.appendChild(h('button.menu-like', { type: 'button', onclick: doSort({ by: 'value', dir: 'desc', vi: 0 }) }, '↓ Sort by ' + P().valueName(cfg.values[0]) + ' (Largest to Smallest)'));
          box.appendChild(h('button.menu-like', { type: 'button', onclick: doSort({ by: 'value', dir: 'asc', vi: 0 }) }, '↑ Sort by ' + P().valueName(cfg.values[0]) + ' (Smallest to Largest)'));
        }
        box.appendChild(h('div.menu-sep'));
        box.appendChild(h('button.menu-like', { type: 'button', onclick: function () { OX.Menu.closeAll(); labelFilterDialog(app, sh, p, field); } }, 'Label Filters…'));
        if (cfg.values.length) {
          box.appendChild(h('button.menu-like', { type: 'button', onclick: function () { OX.Menu.closeAll(); valueFilterDialog(app, sh, p, field); } }, 'Value Filters…'));
          box.appendChild(h('button.menu-like', { type: 'button', onclick: function () { OX.Menu.closeAll(); topDialog(app, sh, p, field); } }, 'Top 10…'));
        }
      }
      box.appendChild(h('button.menu-like', { type: 'button', disabled: !fieldFiltered(cfg, field), onclick: function () {
        OX.Menu.closeAll();
        const f = Object.assign({}, cfg.fields[field]); delete f.hidden; delete f.labelFilter; delete f.valueFilter; delete f.top;
        cfg.fields[field] = f; setConfig(app, sh, p, cfg, 'Clear Filter');
      } }, 'Clear Filter From "' + field + '"'));
      box.appendChild(h('div.menu-sep'));
      const items = P().fieldItems(e.data, cfg, field);
      const hidden = new Set(fs.hidden || []);
      const search = h('input', { type: 'search', placeholder: 'Search', 'aria-label': 'Search items' });
      const list = h('div.filter-list', { role: 'group', 'aria-label': 'Items' });
      const all = h('input', { type: 'checkbox', checked: !hidden.size });
      list.appendChild(h('label.check', all, ' (Select All)'));
      const cbs = items.map(function (it) {
        const cb = h('input', { type: 'checkbox', checked: !hidden.has(it.key) });
        cb.dataset.key = it.key; cb.dataset.text = it.text.toLowerCase();
        list.appendChild(h('label.check', cb, ' ' + it.text));
        return cb;
      });
      all.addEventListener('change', function () { cbs.forEach(function (cb) { if (cb.parentNode.style.display !== 'none') cb.checked = all.checked; }); });
      search.addEventListener('input', function () { const q = search.value.toLowerCase(); cbs.forEach(function (cb) { cb.parentNode.style.display = cb.dataset.text.indexOf(q) >= 0 ? '' : 'none'; }); });
      const ok = h('button.btn.primary', { type: 'button' }, 'OK');
      const cancel = h('button.btn', { type: 'button', onclick: function () { OX.Menu.closeAll(); } }, 'Cancel');
      ok.addEventListener('click', function () {
        const hid = cbs.filter(function (cb) { return !cb.checked; }).map(function (cb) { return cb.dataset.key; });
        if (hid.length === cbs.length && cbs.length) { OX.Dialogs.alert('Select at least one item.'); return; }
        OX.Menu.closeAll();
        const f = Object.assign({}, cfg.fields[field]);
        if (hid.length) f.hidden = hid; else delete f.hidden;
        cfg.fields[field] = f;
        setConfig(app, sh, p, cfg, 'Filter PivotTable');
      });
      box.appendChild(search); box.appendChild(list); box.appendChild(h('div.btn-row.right', cancel, ok));
      setTimeout(function () { search.focus(); }, 10);
      box._ok = ok;
    };
    build();
    box.addEventListener('keydown', function (ev) { ev.stopPropagation(); if (ev.key === 'Escape') { OX.Menu.closeAll(); app.focusGrid(); } if (ev.key === 'Enter' && ev.target.tagName !== 'BUTTON') box._ok.click(); });
    OX.Menu.open([{ element: box }], x, y);
  }

  function opSelect(ops, val) { const s = h('select'); ops.forEach(function (o) { s.appendChild(h('option', { value: o[0] }, o[1])); }); if (val) s.value = val; return s; }
  function field(label, input) { return h('label.field', h('span.field-label', label), input); }
  function valueSelect(cfg, vi) { const s = h('select'); cfg.values.forEach(function (v, i) { s.appendChild(h('option', { value: String(i) }, P().valueName(v))); }); s.value = String(vi || 0); return s; }

  function labelFilterDialog(app, sh, p, name) {
    const cfg = P().normalize(clone(p.config)), fs = cfg.fields[name] = cfg.fields[name] || {};
    const cur = fs.labelFilter || {};
    const op = opSelect(P().LABEL_OPS, cur.op || 'eq');
    const v1 = h('input', { type: 'text', value: cur.v === undefined ? '' : cur.v, 'aria-label': 'Value' });
    const v2 = h('input', { type: 'text', value: cur.v2 === undefined ? '' : cur.v2, 'aria-label': 'Second value' });
    const and = h('span.field-label', 'and');
    const sync = function () { const two = /between/i.test(op.value); v2.style.display = and.style.display = two ? '' : 'none'; };
    op.addEventListener('change', sync); sync();
    OX.Dialogs.dialog({ title: 'Label Filter (' + name + ')', width: 440, body: [h('div.field-label', 'Show items for which the label'), h('div.cond-row', op, v1, and, v2)],
      buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
        fs.labelFilter = { op: op.value, v: v1.value, v2: v2.value };
        setConfig(app, sh, p, cfg, 'Label Filter');
      } }] });
  }
  function valueFilterDialog(app, sh, p, name) {
    const cfg = P().normalize(clone(p.config)), fs = cfg.fields[name] = cfg.fields[name] || {};
    const cur = fs.valueFilter || {};
    const vs = valueSelect(cfg, cur.vi);
    const op = opSelect(P().VALUE_OPS, cur.op || 'gt');
    const v1 = h('input', { type: 'number', value: cur.v === undefined ? '' : cur.v, 'aria-label': 'Value' });
    const v2 = h('input', { type: 'number', value: cur.v2 === undefined ? '' : cur.v2, 'aria-label': 'Second value' });
    const and = h('span.field-label', 'and');
    const sync = function () { const two = /between/i.test(op.value); v2.style.display = and.style.display = two ? '' : 'none'; };
    op.addEventListener('change', sync); sync();
    OX.Dialogs.dialog({ title: 'Value Filter (' + name + ')', width: 520, body: [h('div.field-label', 'Show items for which'), h('div.cond-row', vs, op, v1, and, v2)],
      buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
        if (v1.value === '' || isNaN(Number(v1.value))) { OX.Dialogs.alert('Enter a number.'); return false; }
        fs.valueFilter = { op: op.value, v: Number(v1.value), v2: Number(v2.value || 0), vi: parseInt(vs.value, 10) };
        setConfig(app, sh, p, cfg, 'Value Filter');
      } }] });
  }
  function topDialog(app, sh, p, name) {
    const cfg = P().normalize(clone(p.config)), fs = cfg.fields[name] = cfg.fields[name] || {};
    const cur = fs.top || {};
    const dir = opSelect([['top', 'Top'], ['bottom', 'Bottom']], cur.dir || 'top');
    const n = h('input', { type: 'number', min: '1', value: cur.n || 10, style: { width: '70px' }, 'aria-label': 'Count' });
    const by = opSelect([['items', 'Items'], ['percent', 'Percent'], ['sum', 'Sum']], cur.by || 'items');
    const vs = valueSelect(cfg, cur.vi);
    OX.Dialogs.dialog({ title: 'Top 10 Filter (' + name + ')', width: 520, body: [h('div.field-label', 'Show'), h('div.cond-row', dir, n, by, h('span.field-label', 'by'), vs)],
      buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
        const k = parseInt(n.value, 10); if (!(k > 0)) { OX.Dialogs.alert('Enter a whole number greater than 0.'); return false; }
        fs.top = { n: k, dir: dir.value, by: by.value, vi: parseInt(vs.value, 10) };
        setConfig(app, sh, p, cfg, 'Top 10 Filter');
      } }] });
  }

  // ---------- settings dialogs ----------
  const NUMFMTS = [['', 'General'], ['#,##0', 'Number (1,235)'], ['#,##0.00', 'Number (1,234.57)'], ['$#,##0.00', 'Currency ($1,234.57)'], ['0.00%', 'Percentage (12.35%)'], ['0%', 'Percentage (12%)'], ['custom', 'Custom…']];
  function valueSettings(app, vi, ctx) {
    ctx = ctx || current(app) || panelTarget(app);
    if (!ctx) return;
    const sh = ctx.sheet, p = ctx.pivot;
    const cfg = P().normalize(clone(panelConfig(p)));
    const v = cfg.values[vi];
    if (!v) return;
    const data = resultOf(app.wb, sh, p).data;
    const nameIn = h('input', { type: 'text', value: P().valueName(v), 'aria-label': 'Custom name' });
    const agg = h('select', { size: 8, 'aria-label': 'Summarize value field by' });
    P().AGGS.forEach(function (a) { agg.appendChild(h('option', { value: a[0] }, a[1])); });
    agg.value = v.agg || 'sum';
    const auto = function () { return (P().AGG_LABEL[agg.value] || 'Sum') + ' of ' + v.field; };
    let lastAuto = P().valueName(Object.assign({}, v, { name: null }));
    agg.addEventListener('change', function () { if (nameIn.value === lastAuto) nameIn.value = auto(); lastAuto = auto(); });
    const sa = v.showAs || {};
    const show = opSelect(P().SHOW_AS, sa.type || 'normal');
    const baseF = h('select', { 'aria-label': 'Base field' });
    cfg.rows.concat(cfg.cols).forEach(function (n) { baseF.appendChild(h('option', { value: n }, n)); });
    if (sa.field) baseF.value = sa.field;
    const baseI = h('select', { 'aria-label': 'Base item' });
    const fillItems = function () {
      baseI.innerHTML = '';
      baseI.appendChild(h('option', { value: '(previous)' }, '(previous)'));
      baseI.appendChild(h('option', { value: '(next)' }, '(next)'));
      if (!data.error && baseF.value) P().fieldItems(data, cfg, baseF.value).forEach(function (it) { baseI.appendChild(h('option', { value: it.key }, it.text)); });
      if (sa.item && baseF.value === sa.field) baseI.value = sa.item;
    };
    baseF.addEventListener('change', fillItems); fillItems();
    const baseRow = h('div.cond-row', field('Base field', baseF), field('Base item', baseI));
    const sync = function () {
      const t = show.value;
      baseRow.style.display = /diff|pctOf|pctDiff|running/.test(t) ? '' : 'none';
      baseI.parentNode.style.display = t === 'running' ? 'none' : '';
    };
    show.addEventListener('change', sync); sync();
    const nf = opSelect(NUMFMTS, NUMFMTS.some(function (x) { return x[0] === (v.nf || ''); }) ? (v.nf || '') : 'custom');
    const nfCustom = h('input', { type: 'text', value: v.nf || '', placeholder: 'Format code, e.g. #,##0.0', 'aria-label': 'Custom number format' });
    const nfSync = function () { nfCustom.style.display = nf.value === 'custom' ? '' : 'none'; };
    nf.addEventListener('change', nfSync); nfSync();
    OX.Dialogs.dialog({ title: 'Value Field Settings', width: 420, body: [
      h('div.field-label', 'Source Name: ' + v.field), field('Custom Name', nameIn),
      field('Summarize value field by', agg), field('Show values as', show), baseRow, field('Number format', h('div.cond-row', nf, nfCustom))],
    buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
      const nv = { field: v.field, agg: agg.value };
      const nm = nameIn.value.trim();
      if (nm && nm !== auto()) nv.name = nm;
      if (show.value !== 'normal') nv.showAs = { type: show.value, field: baseF.value || null, item: show.value === 'running' ? null : baseI.value };
      if (/diff|pctOf|pctDiff|running/.test(show.value) && !baseF.value) { OX.Dialogs.alert('Add a field to Rows or Columns to use as the base field.'); return false; }
      const code = nf.value === 'custom' ? nfCustom.value.trim() : nf.value;
      if (code) nv.nf = code;
      cfg.values[vi] = nv;
      changeConfig(app, ctx, cfg, 'Value Field Settings');
    } }] });
  }

  function fieldSettings(app, name, ctx) {
    ctx = ctx || current(app) || panelTarget(app);
    if (!ctx || !name) return;
    const sh = ctx.sheet, p = ctx.pivot;
    const cfg = P().normalize(clone(panelConfig(p)));
    const fs = cfg.fields[name] = cfg.fields[name] || {};
    const data = resultOf(app.wb, sh, p).data;
    const f = data.fields && data.fields.find(function (x) { return x.name === name; });
    const sub = opSelect([['auto', 'Automatic'], ['none', 'None']], fs.subtotal === false ? 'none' : 'auto');
    const sort = opSelect([['', 'Ascending (A to Z) by label'], ['label:desc', 'Descending (Z to A) by label']].concat(cfg.values.map(function (v, i) { return [['value:desc:' + i, 'Descending by ' + P().valueName(v)], ['value:asc:' + i, 'Ascending by ' + P().valueName(v)]]; }).reduce(function (a, b) { return a.concat(b); }, [])));
    if (fs.sort) sort.value = fs.sort.by === 'value' ? 'value:' + fs.sort.dir + ':' + (fs.sort.vi || 0) : (fs.sort.dir === 'desc' ? 'label:desc' : '');
    const body = [h('div.field-label', 'Source Name: ' + name), field('Subtotals', sub), field('Sort', sort)];
    let groupGet = null;
    const g = fs.group || {};
    if (f && f.date) {
      const cbs = P().DATE_PARTS.map(function (part) { const cb = h('input', { type: 'checkbox', checked: g.type === 'date' && g.by.indexOf(part) >= 0 }); cb.dataset.part = part; return cb; });
      body.push(h('fieldset.pv-group', h('legend', 'Group dates by'), cbs.map(function (cb) { return h('label.check', cb, ' ' + cb.dataset.part.charAt(0).toUpperCase() + cb.dataset.part.slice(1)); })));
      groupGet = function () { const by = cbs.filter(function (cb) { return cb.checked; }).map(function (cb) { return cb.dataset.part; }); return by.length ? { type: 'date', by: by } : null; };
    } else if (f && f.numeric) {
      const on = h('input', { type: 'checkbox', checked: g.type === 'number' });
      const st = h('input', { type: 'number', value: g.start !== undefined && g.start !== null ? g.start : '', placeholder: 'auto', 'aria-label': 'Starting at' });
      const en = h('input', { type: 'number', value: g.end !== undefined && g.end !== null ? g.end : '', placeholder: 'auto', 'aria-label': 'Ending at' });
      const by = h('input', { type: 'number', value: g.by || 10, min: '0', 'aria-label': 'By' });
      body.push(h('fieldset.pv-group', h('legend', h('label.check', on, ' Group into intervals')), h('div.cond-row', field('Starting at', st), field('Ending at', en), field('By', by))));
      groupGet = function () {
        if (!on.checked) return null;
        const b = Number(by.value); if (!(b > 0)) throw new Error('The interval must be greater than 0.');
        return { type: 'number', start: st.value === '' ? null : Number(st.value), end: en.value === '' ? null : Number(en.value), by: b };
      };
    }
    OX.Dialogs.dialog({ title: 'Field Settings', width: 400, body: body, buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
      if (sub.value === 'none') fs.subtotal = false; else delete fs.subtotal;
      const sv = sort.value.split(':');
      if (!sort.value) delete fs.sort; else fs.sort = sv[0] === 'label' ? { by: 'label', dir: 'desc' } : { by: 'value', dir: sv[1], vi: parseInt(sv[2], 10) };
      if (groupGet) { const gg = groupGet(); if (gg) fs.group = gg; else delete fs.group; delete fs.hidden; }
      changeConfig(app, ctx, cfg, 'Field Settings');
    } }] });
  }

  function optionsDialog(app) {
    const ctx = current(app); if (!ctx) return;
    const p = ctx.pivot, cfg = P().normalize(clone(p.config));
    const name = h('input', { type: 'text', value: p.name, 'aria-label': 'PivotTable name' });
    const empty = h('input', { type: 'text', value: cfg.emptyText || '', 'aria-label': 'For empty cells show' });
    const autofit = h('input', { type: 'checkbox', checked: cfg.autofit !== false });
    const buttons = h('input', { type: 'checkbox', checked: cfg.showButtons !== false });
    OX.Dialogs.dialog({ title: 'PivotTable Options', width: 380, body: [field('PivotTable Name', name), field('For empty cells show', empty),
      h('label.check', autofit, ' Autofit column widths on update'), h('label.check', buttons, ' Display field captions and filter drop-downs')],
    buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
      const nm = name.value.trim();
      if (!nm) { OX.Dialogs.alert('Enter a PivotTable name.'); return false; }
      const clash = app.wb.sheets.some(function (s) { return pivotsOf(s).some(function (x) { return x.id !== p.id && x.name.toLowerCase() === nm.toLowerCase(); }); });
      if (clash) { OX.Dialogs.alert('A PivotTable named "' + nm + '" already exists.'); return false; }
      cfg.emptyText = empty.value;
      if (autofit.checked) delete cfg.autofit; else cfg.autofit = false;
      if (buttons.checked) delete cfg.showButtons; else cfg.showButtons = false;
      commit(app, ctx.sheet, Object.assign({}, p, { name: nm, config: cfg }), 'PivotTable Options');
    } }] });
  }

  // ---------- field list panel ----------
  const PS = { id: null, deferred: false, pending: null, userHidden: false, search: '', focusKey: null };
  function panelTarget(app) {
    if (PS.id) { const f = byId(app.wb, PS.id); if (f) return f; }
    return current(app);
  }
  function panelConfig(p) { return PS.pending && PS.id === p.id ? PS.pending : P().normalize(p.config); }
  /** Apply a config change from the panel (respects Defer Layout Update). */
  function changeConfig(app, ctx, cfg, label) {
    if (PS.deferred && OX.Panels.isOpen(PANEL) && PS.id === ctx.pivot.id) { PS.pending = cfg; renderPanel(app); return; }
    PS.pending = null;
    setConfig(app, ctx.sheet, ctx.pivot, cfg, label);
    // the workbook 'change' handler re-renders the panel for the new pivot object; render only if it didn't
    const f = byId(app.wb, ctx.pivot.id);
    if (OX.Panels.isOpen(PANEL) && (!f || PS.shownFor !== f.pivot)) renderPanel(app);
  }
  function openPanel(app, force) {
    const ctx = current(app);
    if (!ctx) { if (force) app.alert('Select a cell in a PivotTable to show its field list.'); return; }
    if (force) PS.userHidden = false;
    if (PS.id !== ctx.pivot.id) { PS.pending = null; PS.id = ctx.pivot.id; }
    if (OX.Panels.isOpen(PANEL)) { renderPanel(app); return; }
    OX.Panels.open(PANEL, { title: 'PivotTable Fields', width: 300, render: function (body) { body.classList.add('pv-panel'); renderPanel(app); return function () { PS.panelBody = null; }; }, refresh: function () { renderPanel(app); } });
  }
  const AREAS = [['filters', 'Filters', 'filter'], ['cols', 'Columns', 'cols'], ['rows', 'Rows', 'rows'], ['values', 'Values', 'sum']];
  const AREA_NAME = { filters: 'Filters', cols: 'Columns', rows: 'Rows', values: 'Values' };
  function areaOf(cfg, name) {
    if (cfg.filters.indexOf(name) >= 0) return 'filters';
    if (cfg.rows.indexOf(name) >= 0) return 'rows';
    if (cfg.cols.indexOf(name) >= 0) return 'cols';
    if (cfg.values.some(function (v) { return v.field === name; })) return 'values';
    return null;
  }
  /** Move/insert a field into an area at index (null = end). For values, `from` may be a value index. */
  function placeField(cfg, data, name, area, index, fromVi) {
    const f = data.fields.find(function (x) { return x.name === name; });
    if (area !== 'values') {
      ['filters', 'rows', 'cols'].forEach(function (a) { const i = cfg[a].indexOf(name); if (i >= 0) { cfg[a].splice(i, 1); if (a === area && index !== null && i < index) index--; } });
      if (fromVi !== undefined && fromVi !== null) cfg.values.splice(fromVi, 1);
      const arr = cfg[area];
      arr.splice(index === null || index === undefined ? arr.length : Math.min(index, arr.length), 0, name);
      // dates added to rows/columns are grouped automatically, like Excel
      if (f && f.date && (area === 'rows' || area === 'cols')) {
        const fs = cfg.fields[name] = cfg.fields[name] || {};
        if (!fs.group && !fs._ungrouped && f.distinct > 12) fs.group = { type: 'date', by: ['years', 'quarters', 'months'] };
      }
    } else {
      let v;
      if (fromVi !== undefined && fromVi !== null) { v = cfg.values.splice(fromVi, 1)[0]; if (index !== null && fromVi < index) index--; }
      else v = { field: name, agg: f && f.numeric && !f.date ? 'sum' : 'count' };
      cfg.values.splice(index === null || index === undefined ? cfg.values.length : Math.min(index, cfg.values.length), 0, v);
    }
  }
  function removeField(cfg, name) {
    ['filters', 'rows', 'cols'].forEach(function (a) { cfg[a] = cfg[a].filter(function (x) { return x !== name; }); });
    cfg.values = cfg.values.filter(function (v) { return v.field !== name; });
    if (cfg.fields[name]) { const fs = Object.assign({}, cfg.fields[name]); delete fs.hidden; delete fs.labelFilter; delete fs.valueFilter; delete fs.top; cfg.fields[name] = fs; }
  }

  function renderPanel(app) {
    const cur = OX.Panels.current;
    if (!cur || cur.id !== PANEL) return;
    const body = cur.body;
    const ctx = PS.id ? byId(app.wb, PS.id) : null;
    const focusSel = PS.focusKey;
    body.innerHTML = '';
    if (!ctx) { body.appendChild(h('p.pv-empty', 'Select a cell in a PivotTable to see its fields.')); return; }
    const sh = ctx.sheet, p = ctx.pivot;
    PS.shownFor = p;
    const data = resultOf(app.wb, sh, p).data;
    if (data.error) {
      body.appendChild(h('p.pv-empty', data.error));
      body.appendChild(h('button.btn', { type: 'button', onclick: function () { app.cmd('pivot.changeSource'); } }, 'Change Data Source…'));
      return;
    }
    const cfg = P().normalize(clone(panelConfig(p)));
    const apply = function (mut, label, focusKey) {
      const c = P().normalize(clone(panelConfig(p)));
      mut(c);
      PS.focusKey = (typeof focusKey === 'function' ? focusKey() : focusKey) || null;
      changeConfig(app, { sheet: sh, pivot: byId(app.wb, p.id).pivot }, c, label);
    };
    body.appendChild(h('div.pv-caption', 'Choose fields to add to report:'));
    const search = h('input.pv-search', { type: 'search', placeholder: 'Search fields', 'aria-label': 'Search fields', value: PS.search });
    body.appendChild(search);
    const list = h('div.pv-fields', { role: 'list', 'aria-label': 'PivotTable fields' });
    body.appendChild(list);
    const fillList = function () {
      list.innerHTML = '';
      const q = PS.search.toLowerCase();
      data.fields.forEach(function (f) {
        if (q && f.name.toLowerCase().indexOf(q) < 0) return;
        const inArea = areaOf(cfg, f.name);
        const cb = h('input', { type: 'checkbox', checked: !!inArea, 'aria-label': f.name + (inArea ? ', in ' + AREA_NAME[inArea] : '') });
        cb.addEventListener('change', function () {
          apply(function (c) {
            if (cb.checked) placeField(c, data, f.name, f.numeric && !f.date ? 'values' : 'rows', null);
            else removeField(c, f.name);
          }, cb.checked ? 'Add Field' : 'Remove Field', 'f:' + f.name);
          OX.announce(f.name + (cb.checked ? ' added to ' + AREA_NAME[f.numeric && !f.date ? 'values' : 'rows'] : ' removed'));
        });
        const more = h('button.pv-more', { type: 'button', 'aria-label': 'More options for ' + f.name, title: 'Add to…' }, '▾');
        const row = h('div.pv-field' + (inArea ? '.on' : ''), { role: 'listitem', draggable: 'true', 'data-field': f.name },
          h('label.pv-field-label', cb, h('span', f.name)), h('span.pv-type', { 'aria-hidden': 'true' }, f.date ? 'date' : f.numeric ? '123' : 'abc'), more);
        const menu = function (x, y) {
          OX.Menu.open([
            { label: 'Add to Report Filter', action: function () { apply(function (c) { placeField(c, data, f.name, 'filters', null); }, 'Move Field'); } },
            { label: 'Add to Row Labels', action: function () { apply(function (c) { placeField(c, data, f.name, 'rows', null); }, 'Move Field'); } },
            { label: 'Add to Column Labels', action: function () { apply(function (c) { placeField(c, data, f.name, 'cols', null); }, 'Move Field'); } },
            { label: 'Add to Values', action: function () { apply(function (c) { placeField(c, data, f.name, 'values', null); }, 'Add Value'); } },
            { sep: true },
            { label: 'Field Settings…', disabled: !inArea || inArea === 'values', action: function () { fieldSettings(app, f.name, { sheet: sh, pivot: p }); } }
          ], x, y);
        };
        more.addEventListener('click', function () { const r = more.getBoundingClientRect(); menu(r.left, r.bottom + 2); });
        row.addEventListener('contextmenu', function (e) { e.preventDefault(); menu(e.clientX, e.clientY); });
        cb.addEventListener('keydown', function (e) { if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); const r = row.getBoundingClientRect(); menu(r.left + 20, r.bottom); } });
        row.addEventListener('dragstart', function (e) { e.dataTransfer.setData('text/plain', JSON.stringify({ field: f.name })); e.dataTransfer.effectAllowed = 'copyMove'; PS.drag = { field: f.name }; });
        row.addEventListener('dragend', function () { PS.drag = null; });
        list.appendChild(row);
      });
    };
    fillList();
    search.addEventListener('input', function () { PS.search = search.value; fillList(); });
    body.appendChild(h('div.pv-caption', 'Drag fields between areas below:'));
    const grid = h('div.pv-areas');
    body.appendChild(grid);
    AREAS.forEach(function (A) {
      const area = A[0];
      const box = h('div.pv-area', { role: 'listbox', 'aria-label': A[1], 'data-area': area });
      const items = area === 'values' ? cfg.values.map(function (v, i) { return { name: v.field, label: P().valueName(v), vi: i }; }) : cfg[area].map(function (n) { return { name: n, label: n }; });
      const list2 = h('div.pv-chips');
      items.forEach(function (it, i) {
        const key = area + ':' + i;
        const filtered = area !== 'values' && fieldFiltered(cfg, it.name);
        const chip = h('div.pv-chip', { role: 'option', tabindex: '0', draggable: 'true', 'aria-label': it.label + ' in ' + A[1] + ', position ' + (i + 1) + ' of ' + items.length + (filtered ? ', filtered' : ''), 'data-key': key },
          h('span.pv-chip-label', it.label), filtered ? h('span.pv-chip-flag', { title: 'Filtered', 'aria-hidden': 'true' }, '⏷') : null,
          h('button.pv-more', { type: 'button', tabindex: '-1', 'aria-hidden': 'true', title: 'Options' }, '▾'));
        const move = function (toArea, idx) {
          let fk = null;
          apply(function (c) {
            if (toArea === null) { if (area === 'values') c.values.splice(it.vi, 1); else c[area] = c[area].filter(function (x) { return x !== it.name; }); return; }
            placeField(c, data, it.name, toArea, idx, area === 'values' ? it.vi : null);
            const arr = toArea === 'values' ? c.values.map(function (v) { return v.field; }) : c[toArea];
            const ni = toArea === 'values' && area === 'values' ? Math.min(idx === null ? arr.length - 1 : (idx > it.vi ? idx - 1 : idx), arr.length - 1) : arr.lastIndexOf(it.name);
            fk = toArea + ':' + ni;
          }, toArea === null ? 'Remove Field' : 'Move Field', function () { return fk; });
        };
        const menu = function (x, y) {
          const n = items.length;
          OX.Menu.open([
            { label: 'Move Up', disabled: i === 0, action: function () { move(area, i - 1); } },
            { label: 'Move Down', disabled: i === n - 1, action: function () { move(area, i + 2); } },
            { label: 'Move to Beginning', disabled: i === 0, action: function () { move(area, 0); } },
            { label: 'Move to End', disabled: i === n - 1, action: function () { move(area, null); } },
            { sep: true },
            { label: 'Move to Report Filter', disabled: area === 'filters', action: function () { move('filters', null); } },
            { label: 'Move to Row Labels', disabled: area === 'rows', action: function () { move('rows', null); } },
            { label: 'Move to Column Labels', disabled: area === 'cols', action: function () { move('cols', null); } },
            { label: 'Move to Values', disabled: area === 'values', action: function () { move('values', null); } },
            { sep: true },
            { label: 'Remove Field', action: function () { move(null); } },
            { sep: true },
            area === 'values' ? { label: 'Value Field Settings…', action: function () { valueSettings(app, it.vi, { sheet: sh, pivot: p }); } }
              : { label: 'Field Settings…', action: function () { fieldSettings(app, it.name, { sheet: sh, pivot: p }); } }
          ], x, y);
        };
        chip.querySelector('.pv-more').addEventListener('click', function (e) { e.stopPropagation(); const r = chip.getBoundingClientRect(); menu(r.left, r.bottom + 2); });
        chip.addEventListener('dblclick', function () { if (area === 'values') valueSettings(app, it.vi, { sheet: sh, pivot: p }); else fieldSettings(app, it.name, { sheet: sh, pivot: p }); });
        chip.addEventListener('keydown', function (e) {
          const k = e.key, mv = e.altKey || e.ctrlKey || e.metaKey;
          const idxOf = AREAS.findIndex(function (x) { return x[0] === area; });
          if (mv && k === 'ArrowUp' && i > 0) { e.preventDefault(); move(area, i - 1); OX.announce(it.label + ' moved up'); }
          else if (mv && k === 'ArrowDown' && i < items.length - 1) { e.preventDefault(); move(area, i + 2); OX.announce(it.label + ' moved down'); }
          else if (mv && (k === 'ArrowLeft' || k === 'ArrowRight')) {
            e.preventDefault();
            const to = AREAS[(idxOf + (k === 'ArrowRight' ? 1 : AREAS.length - 1)) % AREAS.length][0];
            move(to, null); OX.announce(it.label + ' moved to ' + AREA_NAME[to]);
          }
          else if (k === 'ArrowUp' || k === 'ArrowDown') { e.preventDefault(); const sib = k === 'ArrowUp' ? chip.previousElementSibling : chip.nextElementSibling; if (sib) sib.focus(); }
          else if (k === 'Delete' || k === 'Backspace') { e.preventDefault(); move(null); OX.announce(it.label + ' removed'); }
          else if (k === 'Enter' || k === ' ' || k === 'F2' || k === 'ContextMenu' || (e.shiftKey && k === 'F10')) { e.preventDefault(); const r = chip.getBoundingClientRect(); menu(r.left, r.bottom + 2); }
          else return;
          e.stopPropagation();
        });
        chip.addEventListener('dragstart', function (e) { e.dataTransfer.setData('text/plain', JSON.stringify({ field: it.name, from: area, vi: it.vi })); e.dataTransfer.effectAllowed = 'move'; PS.drag = { field: it.name, from: area, vi: it.vi }; chip.classList.add('dragging'); });
        chip.addEventListener('dragend', function () { chip.classList.remove('dragging'); PS.drag = null; });
        list2.appendChild(chip);
      });
      if (area === 'cols' && cfg.values.length > 1) list2.appendChild(h('div.pv-chip.pv-sigma', { 'aria-label': 'Values (multiple value fields are shown in columns)' }, 'Σ Values'));
      if (!items.length && !(area === 'cols' && cfg.values.length > 1)) list2.appendChild(h('div.pv-drop-hint', { 'aria-hidden': 'true' }, 'Drag fields here'));
      box.appendChild(h('div.pv-area-head', A[1]));
      box.appendChild(list2);
      // drag and drop target
      const indexAt = function (y) {
        const chips = Array.from(list2.querySelectorAll('.pv-chip:not(.pv-sigma)'));
        for (let j = 0; j < chips.length; j++) { const r = chips[j].getBoundingClientRect(); if (y < r.top + r.height / 2) return j; }
        return chips.length;
      };
      let marker = null;
      box.addEventListener('dragover', function (e) {
        if (!PS.drag) return;
        e.preventDefault(); e.dataTransfer.dropEffect = 'move';
        box.classList.add('over');
        const j = indexAt(e.clientY);
        const chips = list2.querySelectorAll('.pv-chip:not(.pv-sigma)');
        if (!marker) marker = h('div.pv-insert');
        if (j < chips.length) list2.insertBefore(marker, chips[j]); else list2.appendChild(marker);
      });
      box.addEventListener('dragleave', function (e) { if (!box.contains(e.relatedTarget)) { box.classList.remove('over'); if (marker) marker.remove(); } });
      box.addEventListener('drop', function (e) {
        e.preventDefault(); box.classList.remove('over'); if (marker) marker.remove();
        let d = PS.drag; try { d = JSON.parse(e.dataTransfer.getData('text/plain')) || d; } catch (er) { /* use PS.drag */ }
        if (!d) return;
        const j = indexAt(e.clientY);
        apply(function (c) { placeField(c, data, d.field, area, j, d.from === 'values' ? d.vi : null); }, 'Move Field');
        OX.announce(d.field + ' moved to ' + AREA_NAME[area]);
      });
      grid.appendChild(box);
    });
    // defer layout update
    const defer = h('input', { type: 'checkbox', checked: PS.deferred });
    const upd = h('button.btn.small', { type: 'button', disabled: !PS.pending }, 'Update');
    defer.addEventListener('change', function () {
      PS.deferred = defer.checked;
      if (!PS.deferred && PS.pending) { const pend = PS.pending; PS.pending = null; setConfig(app, sh, byId(app.wb, p.id).pivot, pend, 'Change PivotTable'); }
      renderPanel(app);
    });
    upd.addEventListener('click', function () { const pend = PS.pending; PS.pending = null; if (pend) setConfig(app, sh, byId(app.wb, p.id).pivot, pend, 'Change PivotTable'); renderPanel(app); });
    body.appendChild(h('div.pv-foot', h('label.check', defer, ' Defer Layout Update'), upd));
    if (PS.pending) body.appendChild(h('div.pv-pending', { role: 'status' }, 'Layout changes are pending. Click Update to apply them.'));
    if (focusSel) {
      PS.focusKey = null;
      let el = null;
      if (focusSel.indexOf('f:') === 0) { const row = body.querySelector('.pv-field[data-field="' + CSS.escape(focusSel.slice(2)) + '"] input'); el = row; }
      else el = body.querySelector('.pv-chip[data-key="' + CSS.escape(focusSel) + '"]');
      if (el) el.focus();
    }
  }

  function syncPanelToSelection(app) {
    const ctx = current(app);
    if (ctx) {
      if (PS.id !== ctx.pivot.id) { PS.id = ctx.pivot.id; PS.pending = null; }
      if (OX.Panels.isOpen(PANEL)) { if (PS.shownFor !== ctx.pivot) { PS.shownFor = ctx.pivot; renderPanel(app); } }
      else if (!PS.userHidden && !OX.Panels.current) { PS.shownFor = ctx.pivot; openPanel(app); }
    } else if (OX.Panels.isOpen(PANEL)) {
      const ae = document.activeElement;
      if (!(ae && ae.closest && ae.closest('#side-panel'))) { PS.autoClosing = true; OX.Panels.close(); PS.autoClosing = false; }
    }
  }

  // ---------- Insert PivotTable / Recommended ----------
  function rangePicker(input, dialogBox, app) {
    const backdrop = dialogBox.closest('.dialog-backdrop');
    backdrop.style.display = 'none';
    const bar = h('div.pv-picker', { role: 'dialog', 'aria-label': 'Select a range' }, h('span', 'Select the range on the sheet, then press Enter'));
    const inp = h('input', { type: 'text', value: input.value, 'aria-label': 'Range' });
    const done = h('button.btn.primary.small', { type: 'button' }, 'Done');
    bar.appendChild(inp); bar.appendChild(done);
    document.body.appendChild(bar);
    const off = OX.events.on('selection', function () { const r = app.range; inp.value = OX.quoteSheetName(app.sheet.name) + '!' + OX.rangeAddr(r.r1, r.c1, Math.min(r.r2, OX.MAX_ROWS - 1), Math.min(r.c2, OX.MAX_COLS - 1)); });
    const finish = function () { off(); bar.remove(); document.removeEventListener('keydown', key, true); input.value = inp.value; backdrop.style.display = ''; input.focus(); };
    const key = function (e) { if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (e.key === 'Escape') inp.value = input.value; finish(); } };
    document.addEventListener('keydown', key, true);
    done.addEventListener('click', finish);
    app.focusGrid();
  }
  function tableNames(app) {
    const T = OX.Tables;
    try { if (T && typeof T.list === 'function') return (T.list(app.wb) || []).map(function (x) { return typeof x === 'string' ? x : (x.t ? x.t.name : x.name); }).filter(Boolean); } catch (e) { /* ignore */ }
    return [];
  }
  function defaultSource(app) {
    const a = app.sel.active;
    const p = at(app.sheet, a.r, a.c);
    if (p) return p.source;
    if (OX.Tables && typeof OX.Tables.at === 'function') { try { const t = OX.Tables.at(app.sheet, a.r, a.c); if (t && t.name) return t.name; } catch (e) { /* ignore */ } }
    const rect = OX.dataRect(app);
    return OX.quoteSheetName(app.sheet.name) + '!' + OX.rangeAddr(rect.r1, rect.c1, rect.r2, rect.c2);
  }
  function insertDialog(app) {
    const src = h('input', { type: 'text', value: defaultSource(app), 'aria-label': 'Table or range' });
    const pick = h('button.btn.small', { type: 'button', title: 'Select range on the sheet', 'aria-label': 'Select range on the sheet' }, 'Select…');
    const tables = tableNames(app);
    const tsel = tables.length ? h('select', { 'aria-label': 'Table' }) : null;
    if (tsel) { tsel.appendChild(h('option', { value: '' }, '(choose a table)')); tables.forEach(function (t) { tsel.appendChild(h('option', { value: t }, t)); }); tsel.addEventListener('change', function () { if (tsel.value) src.value = tsel.value; }); }
    const rNew = h('input', { type: 'radio', name: 'pvdest', checked: true }), rHere = h('input', { type: 'radio', name: 'pvdest' });
    const loc = h('input', { type: 'text', value: '', placeholder: 'e.g. Sheet1!H3', disabled: true, 'aria-label': 'Location' });
    const sync = function () { loc.disabled = !rHere.checked; if (rHere.checked && !loc.value) { const r = OX.dataRect(app); loc.value = OX.quoteSheetName(app.sheet.name) + '!' + OX.addr(r.r1, r.c2 + 2); } };
    rNew.addEventListener('change', sync); rHere.addEventListener('change', sync);
    const dlg = OX.Dialogs.dialog({ title: 'Create PivotTable', width: 460, body: [
      h('div.field-label', 'Choose the data that you want to analyze'),
      field('Table/Range', h('div.cond-row', src, pick)), tsel ? field('Or a table', tsel) : null,
      h('div.field-label', 'Choose where you want the PivotTable to be placed'),
      h('label.check', rNew, ' New Worksheet'), h('label.check', rHere, ' Existing Worksheet'), field('Location', loc)],
    buttons: [{ label: 'Recommended…', left: true, action: function () { setTimeout(function () { recommendedDialog(app, src.value); }, 0); } }, { label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
      const data = P().readSource(app.wb, src.value, app.sheet);
      if (data.error) { OX.Dialogs.alert(data.error); return false; }
      let dest = 'new';
      if (rHere.checked) {
        let t = loc.value.trim(), sheet = app.sheet;
        const bang = t.lastIndexOf('!');
        if (bang > 0) { sheet = app.wb.getSheet(t.slice(0, bang).replace(/^'|'$/g, '').replace(/''/g, "'")); t = t.slice(bang + 1); }
        const r = OX.parseRange(t.replace(/\$/g, ''));
        if (!r || !sheet) { OX.Dialogs.alert('The destination reference isn\'t valid.'); return false; }
        if (sheet === data.sheet && !(r.r1 > data.rect.r2 || r.c1 > data.rect.c2 || r.r1 + 17 < data.rect.r1 || r.c1 + 2 < data.rect.c1)) { OX.Dialogs.alert('The PivotTable can\'t be placed on top of its source data.'); return false; }
        dest = { sheet: sheet, r: r.r1, c: r.c1 };
      }
      setTimeout(function () { create(app, src.value, dest, {}); }, 0);
    } }] });
    pick.addEventListener('click', function () { rangePicker(src, dlg.box, app); });
  }

  function previewTable(data, cfg, maxRows) {
    const res = P().compute(data, cfg);
    const t = h('table.pv-preview');
    res.cells.slice(0, maxRows || 12).forEach(function (row) {
      const tr = h('tr');
      row.forEach(function (c) {
        const td = h(c && /cap|ch|rh/.test(c.k) ? 'th' : 'td');
        if (c && c.v !== null) td.textContent = P().displayText(c.v, c.nf);
        if (c && c.l) td.style.paddingLeft = (4 + c.l * 10) + 'px';
        if (c && (c.k === 'g' || c.k === 'p' || c.k === 's')) td.className = 'tot';
        if (c && typeof c.v === 'number') td.className += ' num';
        tr.appendChild(td);
      });
      t.appendChild(tr);
    });
    if (res.cells.length > (maxRows || 12)) { const tr = h('tr'); tr.appendChild(h('td.more', { colspan: String(res.width) }, '…')); t.appendChild(tr); }
    return t;
  }
  function recommendedDialog(app, source) {
    source = source || defaultSource(app);
    const data = P().readSource(app.wb, source, app.sheet);
    if (data.error) { app.alert(data.error); return; }
    const sugg = P().suggest(data);
    if (!sugg.length) { app.alert('There are no recommended PivotTables for this data. Create a blank PivotTable and choose fields yourself.'); return; }
    let chosen = 0;
    const list = h('div.pv-rec-list', { role: 'listbox', 'aria-label': 'Recommended PivotTables' });
    const big = h('div.pv-rec-preview', { 'aria-live': 'polite' });
    const show = function () {
      Array.from(list.children).forEach(function (el, i) { el.classList.toggle('sel', i === chosen); el.setAttribute('aria-selected', i === chosen ? 'true' : 'false'); });
      big.innerHTML = ''; big.appendChild(h('div.pv-rec-title', sugg[chosen].title)); big.appendChild(previewTable(data, sugg[chosen].config, 16));
    };
    sugg.forEach(function (s, i) {
      const it = h('div.pv-rec-item', { role: 'option', tabindex: i === 0 ? '0' : '-1' }, h('div.pv-rec-name', s.title), previewTable(data, s.config, 5));
      it.addEventListener('click', function () { chosen = i; show(); });
      it.addEventListener('dblclick', function () { chosen = i; dlg.box.querySelector('.btn.primary').click(); });
      it.addEventListener('keydown', function (e) {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); chosen = Math.max(0, Math.min(sugg.length - 1, chosen + (e.key === 'ArrowDown' ? 1 : -1))); show(); list.children[chosen].focus(); }
      });
      list.appendChild(it);
    });
    const dlg = OX.Dialogs.dialog({ title: 'Recommended PivotTables', width: 760, body: [h('div.pv-rec', list, big)],
      buttons: [{ label: 'Blank PivotTable', left: true, action: function () { setTimeout(function () { create(app, source, 'new', {}); }, 0); } }, { label: 'Cancel' },
        { label: 'OK', primary: true, action: function () { const cfg = sugg[chosen].config; setTimeout(function () { create(app, source, 'new', cfg); }, 0); } }] });
    show();
    setTimeout(function () { list.children[0].focus(); }, 20);
  }

  function changeSourceDialog(app) {
    const ctx = current(app); if (!ctx) return;
    const src = h('input', { type: 'text', value: ctx.pivot.source, 'aria-label': 'Table or range' });
    const pick = h('button.btn.small', { type: 'button' }, 'Select…');
    const dlg = OX.Dialogs.dialog({ title: 'Change PivotTable Data Source', width: 440, body: [field('Table/Range', h('div.cond-row', src, pick))], buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
      const data = P().readSource(app.wb, src.value, app.sheet);
      if (data.error) { OX.Dialogs.alert(data.error); return false; }
      const s = data.table || OX.quoteSheetName(data.sheet.name) + '!' + OX.rangeAddr(data.rect.r1, data.rect.c1, data.rect.r2, data.rect.c2);
      commit(app, ctx.sheet, Object.assign({}, ctx.pivot, { source: s }), 'Change Data Source');
      if (OX.Panels.isOpen(PANEL)) renderPanel(app);
    } }] });
    pick.addEventListener('click', function () { rangePicker(src, dlg.box, app); });
  }

  function moveDialog(app) {
    const ctx = current(app); if (!ctx) return;
    const loc = h('input', { type: 'text', value: OX.quoteSheetName(ctx.sheet.name) + '!' + OX.addr(ctx.pivot.anchor.r, ctx.pivot.anchor.c), 'aria-label': 'Location' });
    OX.Dialogs.dialog({ title: 'Move PivotTable', width: 380, body: [field('Location', loc)], buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
      let t = loc.value.trim(), sheet = ctx.sheet;
      const bang = t.lastIndexOf('!');
      if (bang > 0) { sheet = app.wb.getSheet(t.slice(0, bang).replace(/^'|'$/g, '').replace(/''/g, "'")); t = t.slice(bang + 1); }
      const r = OX.parseRange(t.replace(/\$/g, ''));
      if (!r || !sheet) { OX.Dialogs.alert('Reference isn\'t valid.'); return false; }
      let ok = false;
      app.run(function () {
        app.wb.tx('Move PivotTable', function () {
          const p = ctx.pivot, o = p.out;
          if (o && !p.placeholder) for (let rr = o.r1; rr <= o.r2; rr++) for (let cc = o.c1; cc <= o.c2; cc++) if (ctx.sheet.getCell(rr, cc)) app.wb.putCell(ctx.sheet, rr, cc, { v: undefined, f: undefined, s: undefined });
          app.wb.setProp(ctx.sheet, 'pivots', pivotsOf(ctx.sheet).filter(function (x) { return x.id !== p.id; }));
          const np = Object.assign({}, p, { anchor: { r: r.r1, c: r.c1 } }); delete np.out;
          const res = apply(app.wb, sheet, np, {});
          if (res && res.conflict) throw new Error('The destination range already contains data. Choose an empty location.');
          ok = true;
        });
      });
      if (ok) { if (sheet !== app.sheet) app.activateSheet(app.wb.sheets.indexOf(sheet)); app.grid.select(r.r1, r.c1); }
    } }] });
  }

  function selectPart(app, part) {
    const ctx = current(app); if (!ctx) return;
    const p = ctx.pivot, o = p.out, e = resultOf(app.wb, ctx.sheet, p);
    let rect = o;
    if (e.res && part === 'values') rect = { r1: o.r1 + e.res.dataTop, c1: o.c1 + e.res.labelCols, r2: o.r2, c2: o.c2 };
    else if (e.res && part === 'labels') rect = { r1: o.r1 + e.res.dataTop, c1: o.c1, r2: o.r2, c2: o.c1 + Math.max(0, e.res.labelCols - 1) };
    app.grid.selectRect(rect, { r: rect.r1, c: rect.c1 });
  }

  // ---------- pivot chart data ----------
  /** {cats, series} for charts bound to a pivot (leaf rows × leaf columns, no totals). */
  function chartData(wb, pivotId) {
    const f = byId(wb, pivotId);
    if (!f) return null;
    const e = resultOf(wb, f.sheet, f.pivot);
    if (!e.res) return { cats: [], series: [], title: f.pivot.name };
    const res = e.res, cfg = res.cfg;
    const leafRows = [];
    res.rowRefs.forEach(function (ri) { if (ri && ri.type === 'item' && !ri.parent && ri.node) leafRows.push(ri); });
    const cats = leafRows.map(function (ri) {
      const parts = []; let n = ri.node; while (n && n.depth > 0) { parts.unshift(P().displayText(n.label, n.level && n.level.nf)); n = n.parent; }
      return parts.join(' / ') || (cfg.values.length === 1 ? P().valueName(cfg.values[0]) : 'Total');
    });
    const series = [];
    res.colRefs.forEach(function (dc) {
      if (!dc || dc.item.type !== 'item') return;
      const parts = []; let n = dc.item.node; while (n && n.depth > 0) { parts.unshift(P().displayText(n.label, n.level && n.level.nf)); n = n.parent; }
      const nm = (parts.join(' / ') || '') + (cfg.values.length > 1 || !parts.length ? (parts.length ? ' - ' : '') + P().valueName(cfg.values[dc.vi]) : '');
      const col = res.colRefs.indexOf(dc);
      series.push({ name: nm, values: leafRows.map(function (ri) { const r = res.rowRefs.indexOf(ri); const c = res.cells[r][col]; return c && typeof c.v === 'number' ? c.v : null; }) });
    });
    return { cats: cats, series: series, title: cfg.values.length === 1 ? P().valueName(cfg.values[0]) : f.pivot.name, nf: cfg.values[0] && cfg.values[0].nf };
  }

  // ---------- compatibility: the old static builder API ----------
  function buildPivotCompat(app, sh, rect, rf, cf, vf, agg, dest) {
    const src = OX.quoteSheetName(sh.name) + '!' + OX.rangeAddr(rect.r1, rect.c1, rect.r2, rect.c2);
    const data = P().readSource(app.wb, src, sh);
    if (data.error) { app.alert(data.error); return; }
    const nm = function (i) { return data.fields[i] && data.fields[i].name; };
    const cfg = { rows: [nm(rf)], cols: cf === null || cf === undefined ? [] : [nm(cf)], values: [{ field: nm(vf), agg: String(agg || 'sum').toLowerCase() === 'average' ? 'average' : String(agg || 'sum').toLowerCase() }] };
    if (dest === 'new') create(app, src, 'new', cfg, { anchor: { r: 1, c: 0 }, openPanel: false });
    else create(app, src, { sheet: sh, r: rect.r1, c: rect.c2 + 2 }, cfg, { openPanel: false });
  }

  // ---------- commands, ribbon, wiring ----------
  const inPivot = function (app) { return !!current(app); };
  const withPivot = function (fn) { return function (app, arg) { const ctx = current(app); if (!ctx) { app.alert('Select a cell in a PivotTable first.'); return; } return fn(app, ctx, arg); }; };
  const setOpt = function (label, mut) { return withPivot(function (app, ctx) { const cfg = P().normalize(clone(ctx.pivot.config)); mut(cfg); setConfig(app, ctx.sheet, ctx.pivot, cfg, label); }); };
  function activeFieldName(app) {
    const ctx = current(app); if (!ctx) return null;
    const e = resultOf(app.wb, ctx.sheet, ctx.pivot); if (!e.res) return null;
    const a = app.sel.active, rr = a.r - ctx.pivot.out.r1, cc = a.c - ctx.pivot.out.c1;
    const cell = e.res.cells[rr] && e.res.cells[rr][cc];
    if (cell && cell.d) { const dc = e.res.colRefs[cc]; return { value: dc ? dc.vi : 0 }; }
    const ri = e.res.rowRefs[rr];
    if (ri && ri.node && ri.node.level) return { field: ri.node.level.field };
    const f = e.res.filterCells.find(function (x) { return x.r === rr; });
    if (f) return { field: f.field };
    const hc = e.res.headerCells.find(function (x) { return x.r === rr && x.c === cc; });
    if (hc) return { field: hc.field || (hc.axis === 'row' ? e.res.cfg.rows[0] : e.res.cfg.cols[0]) };
    if (rr > 0 && rr < e.res.dataTop) { const dc = e.res.colRefs[cc]; if (dc && dc.item.node && dc.item.node.level) return { field: dc.item.node.level.field }; }
    return null;
  }

  const CMDS = [
    ['pivot', 'Insert PivotTable…', 'Insert', 'pivot table summarize aggregate report crosstab', function (app) { insertDialog(app); }],
    ['pivot.recommended', 'Recommended PivotTables…', 'Insert', 'pivot table suggest summarize automatic', function (app) { recommendedDialog(app); }],
    ['pivot.refresh', 'Refresh PivotTable', 'PivotTable', 'pivot update reload data', withPivot(function (app, ctx) { refresh(app, ctx.sheet, ctx.pivot); }), true, { mac: 'Alt+F5', win: 'Alt+F5' }],
    ['pivot.refreshAll', 'Refresh All PivotTables', 'PivotTable', 'pivot update reload all data', function (app) { refreshAll(app); }, false, { mac: 'Ctrl+Alt+F5', win: 'Ctrl+Alt+F5' }],
    ['pivot.changeSource', 'Change PivotTable Data Source…', 'PivotTable', 'pivot source range', function (app) { changeSourceDialog(app); }, true],
    ['pivot.fieldList', 'PivotTable Field List', 'PivotTable', 'pivot fields panel show hide', function (app) {
      if (OX.Panels.isOpen(PANEL)) { PS.userHidden = true; OX.Panels.close(); } else openPanel(app, true);
    }, true],
    ['pivot.clear', 'Clear PivotTable', 'PivotTable', 'pivot delete remove', withPivot(function (app, ctx) { removePivot(app, ctx.sheet, ctx.pivot); }), true],
    ['pivot.selectAll', 'Select Entire PivotTable', 'PivotTable', 'pivot select', function (app) { selectPart(app, 'all'); }, true],
    ['pivot.selectValues', 'Select PivotTable Values', 'PivotTable', 'pivot select values', function (app) { selectPart(app, 'values'); }, true],
    ['pivot.selectLabels', 'Select PivotTable Labels', 'PivotTable', 'pivot select labels', function (app) { selectPart(app, 'labels'); }, true],
    ['pivot.move', 'Move PivotTable…', 'PivotTable', 'pivot relocate', function (app) { moveDialog(app); }, true],
    ['pivot.options', 'PivotTable Options…', 'PivotTable', 'pivot name empty cells autofit', function (app) { optionsDialog(app); }, true],
    ['pivot.fieldSettings', 'PivotTable Field Settings…', 'PivotTable', 'pivot active field value settings summarize show values as', function (app) {
      const f = activeFieldName(app);
      if (!f) { app.alert('Select a field label or value in the PivotTable.'); return; }
      if (f.value !== undefined) valueSettings(app, f.value); else fieldSettings(app, f.field);
    }, true],
    ['pivot.group', 'Group PivotTable Field…', 'PivotTable', 'pivot group dates months years quarters intervals bins', function (app) {
      const f = activeFieldName(app);
      if (!f || !f.field) { app.alert('Select an item of a row or column field to group.'); return; }
      fieldSettings(app, f.field);
    }, true],
    ['pivot.ungroup', 'Ungroup PivotTable Field', 'PivotTable', 'pivot ungroup', setOpt('Ungroup', function (cfg) { void cfg; }), true],
    ['pivot.chart', 'Insert PivotChart', 'PivotTable', 'pivot chart graph', withPivot(function (app, ctx) { if (app.charts && app.charts.insertPivotChart) app.charts.insertPivotChart(ctx.sheet, ctx.pivot); }), true],
    ['pivot.layout.compact', 'PivotTable Layout: Compact Form', 'PivotTable Design', 'pivot report layout compact', setOpt('Report Layout', function (c) { c.layout = 'compact'; }), true],
    ['pivot.layout.outline', 'PivotTable Layout: Outline Form', 'PivotTable Design', 'pivot report layout outline', setOpt('Report Layout', function (c) { c.layout = 'outline'; }), true],
    ['pivot.layout.tabular', 'PivotTable Layout: Tabular Form', 'PivotTable Design', 'pivot report layout tabular', setOpt('Report Layout', function (c) { c.layout = 'tabular'; }), true],
    ['pivot.repeatLabels', 'PivotTable: Repeat All Item Labels', 'PivotTable Design', 'pivot repeat labels fill', setOpt('Repeat Item Labels', function (c) { c.repeatLabels = !c.repeatLabels; }), true],
    ['pivot.subtotals.none', 'PivotTable: Do Not Show Subtotals', 'PivotTable Design', 'pivot subtotals off hide', setOpt('Subtotals', function (c) { c.subtotals = 'none'; }), true],
    ['pivot.subtotals.bottom', 'PivotTable: Show Subtotals at Bottom', 'PivotTable Design', 'pivot subtotals bottom', setOpt('Subtotals', function (c) { c.subtotals = 'bottom'; }), true],
    ['pivot.subtotals.top', 'PivotTable: Show Subtotals at Top', 'PivotTable Design', 'pivot subtotals top', setOpt('Subtotals', function (c) { c.subtotals = 'top'; }), true],
    ['pivot.grand.off', 'PivotTable: Grand Totals Off', 'PivotTable Design', 'pivot grand totals off hide', setOpt('Grand Totals', function (c) { c.rowGrand = false; c.colGrand = false; }), true],
    ['pivot.grand.on', 'PivotTable: Grand Totals On for Rows and Columns', 'PivotTable Design', 'pivot grand totals on', setOpt('Grand Totals', function (c) { c.rowGrand = true; c.colGrand = true; }), true],
    ['pivot.grand.rows', 'PivotTable: Grand Totals On for Rows Only', 'PivotTable Design', 'pivot grand totals rows', setOpt('Grand Totals', function (c) { c.rowGrand = true; c.colGrand = false; }), true],
    ['pivot.grand.cols', 'PivotTable: Grand Totals On for Columns Only', 'PivotTable Design', 'pivot grand totals columns', setOpt('Grand Totals', function (c) { c.rowGrand = false; c.colGrand = true; }), true],
    ['pivot.banded', 'PivotTable: Banded Rows', 'PivotTable Design', 'pivot banded rows stripes zebra', setOpt('Banded Rows', function (c) { c.banded = !c.banded; }), true],
    ['pivot.rowHeaders', 'PivotTable: Row Headers', 'PivotTable Design', 'pivot row headers bold', setOpt('Row Headers', function (c) { c.rowHeaders = c.rowHeaders === false; }), true],
    ['pivot.colHeaders', 'PivotTable: Column Headers', 'PivotTable Design', 'pivot column headers style', setOpt('Column Headers', function (c) { c.colHeaders = c.colHeaders === false; }), true]
  ];

  function pivotIcon(kind) {
    const L = function (x1, y1, x2, y2) { return '<line x1="' + x1 + '" y1="' + y1 + '" x2="' + x2 + '" y2="' + y2 + '" stroke="currentColor" stroke-width="1.2"/>'; };
    const S = function (d) { return '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">' + d + '</svg>'; };
    switch (kind) {
      case 'refresh': return S('<path d="M13 8 A5 5 0 1 1 11.5 4.5" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M12 1.5 V5 H8.5" fill="none" stroke="currentColor" stroke-width="1.4"/>');
      case 'source': return S('<rect x="2" y="2" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.2"/>' + L(2, 6, 14, 6) + L(6, 2, 6, 14) + '<path d="M9 10 L13 10 M11 8 L13 10 L11 12" fill="none" stroke="currentColor" stroke-width="1.2"/>');
      case 'fields': return S('<rect x="2" y="2" width="5" height="12" fill="none" stroke="currentColor" stroke-width="1.2"/><rect x="9" y="2" width="5" height="5" fill="none" stroke="currentColor" stroke-width="1.2"/><rect x="9" y="9" width="5" height="5" fill="none" stroke="currentColor" stroke-width="1.2"/>');
      case 'layout': return S('<rect x="2" y="2" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.2"/>' + L(2, 5.5, 14, 5.5) + L(6, 5.5, 6, 14) + '<rect x="2" y="2" width="12" height="3.5" fill="currentColor" opacity=".3"/>');
      case 'subtot': return S(L(2, 3, 14, 3) + L(4, 6, 14, 6) + L(4, 9, 14, 9) + '<rect x="2" y="11" width="12" height="3" fill="currentColor" opacity=".45"/>');
      case 'grand': return S('<rect x="2" y="2" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.2"/><rect x="2" y="10.5" width="12" height="3.5" fill="currentColor" opacity=".45"/><rect x="10.5" y="2" width="3.5" height="12" fill="currentColor" opacity=".3"/>');
      case 'clear': return S('<rect x="2" y="2" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M5 5 L11 11 M11 5 L5 11" stroke="currentColor" stroke-width="1.4"/>');
      case 'select': return S('<rect x="2.5" y="2.5" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.2" stroke-dasharray="2 1.5"/><path d="M6 6 L6 13 L8 11 L10 14 L11 13.4 L9.2 10.5 L12 10.5 Z" fill="currentColor"/>');
      case 'move': return S('<path d="M8 1.5 V14.5 M1.5 8 H14.5 M6 3.5 L8 1.5 L10 3.5 M6 12.5 L8 14.5 L10 12.5 M3.5 6 L1.5 8 L3.5 10 M12.5 6 L14.5 8 L12.5 10" fill="none" stroke="currentColor" stroke-width="1.2"/>');
      case 'group': return S('<rect x="2" y="2" width="5" height="4" fill="none" stroke="currentColor"/><rect x="2" y="10" width="5" height="4" fill="none" stroke="currentColor"/><path d="M7 4 H10 V12 H7 M10 8 H14" fill="none" stroke="currentColor" stroke-width="1.2"/>');
      case 'settings': return S('<circle cx="8" cy="8" r="2.4" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M8 1.5 V4 M8 12 V14.5 M1.5 8 H4 M12 8 H14.5 M3.4 3.4 L5.2 5.2 M10.8 10.8 L12.6 12.6 M3.4 12.6 L5.2 10.8 M10.8 5.2 L12.6 3.4" stroke="currentColor" stroke-width="1.3"/>');
      case 'styles': return S('<rect x="1.5" y="2" width="13" height="12" fill="none" stroke="currentColor" stroke-width="1.1"/><rect x="1.5" y="2" width="13" height="3" fill="#5B9BD5"/><rect x="1.5" y="8" width="13" height="2" fill="#DDEBF7"/>');
      case 'options': return S('<rect x="2" y="2" width="12" height="12" rx="1" fill="none" stroke="currentColor" stroke-width="1.2"/>' + L(5, 6, 11, 6) + L(5, 10, 11, 10) + '<circle cx="9" cy="6" r="1.3" fill="currentColor"/><circle cx="7" cy="10" r="1.3" fill="currentColor"/>');
      case 'recommend': return S('<rect x="2" y="2" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.2"/>' + L(2, 5.5, 14, 5.5) + L(5.5, 2, 5.5, 14) + '<path d="M10 7.5 L10.8 9.2 L12.6 9.4 L11.2 10.6 L11.6 12.4 L10 11.5 L8.4 12.4 L8.8 10.6 L7.4 9.4 L9.2 9.2 Z" fill="#F2B01E"/>');
    }
    return '';
  }

  function styleMenu(app) {
    const ctx = current(app);
    const cur = ctx ? (ctx.pivot.config.style || 'light') : 'light';
    return Object.keys(STYLES).map(function (k) {
      return { label: STYLES[k].label, color: STYLES[k].hdr || 'transparent', checked: k === cur, action: setOpt('PivotTable Style', function (c) { c.style = k; }).bind(null, app) };
    });
  }

  OX.events.on('init', function (app) {
    CMDS.forEach(function (d) {
      OX.CommandRegistry.register({ id: d[0], label: d[1], category: d[2], keywords: d[3], run: d[4], enabled: d[5] ? inPivot : undefined, shortcut: d[6] || '' });
    });
    OX.CommandRegistry.register({ id: 'pivot.ungroup', run: setOpt('Ungroup', function (cfg) {
      const f = activeFieldName(app);
      if (f && f.field && cfg.fields[f.field]) { const fs = Object.assign({}, cfg.fields[f.field]); delete fs.group; fs._ungrouped = true; delete fs.hidden; cfg.fields[f.field] = fs; }
    }) });
    ['styles', 'refresh', 'source', 'fields', 'layout', 'subtot', 'grand', 'clear', 'select', 'move', 'group', 'settings', 'options', 'recommend'].forEach(function (k) { OX.ICONS['pv_' + k] = pivotIcon(k); });
    const c = function (id) { return function () { app.cmd(id); }; };
    const cfgOf = function () { const x = current(app); return x ? P().normalize(x.pivot.config) : P().defaultConfig(); };
    OX.Ribbon.registerTab({ id: 'pivotAnalyze', label: 'PivotTable Analyze', color: '#3A78C9', contextual: inPivot, groups: [
      { label: 'PivotTable', items: [{ big: true, icon: 'pv_options', label: 'Options', cmd: 'pivot.options' }] },
      { label: 'Active Field', items: [{ big: true, icon: 'pv_settings', label: 'Field Settings', cmd: 'pivot.fieldSettings' }] },
      { label: 'Group', items: [{ stack: [{ icon: 'pv_group', label: 'Group Field', cmd: 'pivot.group' }, { label: 'Ungroup', cmd: 'pivot.ungroup' }] }] },
      { label: 'Data', items: [
        { big: true, icon: 'pv_refresh', label: 'Refresh', cmd: 'pivot.refresh', menu: function () { return [{ label: 'Refresh', shortcut: 'Alt+F5', action: c('pivot.refresh') }, { label: 'Refresh All', shortcut: OX.isMac ? '⌃⌥F5' : 'Ctrl+Alt+F5', action: c('pivot.refreshAll') }]; } },
        { big: true, icon: 'pv_source', label: 'Change Data Source', cmd: 'pivot.changeSource' }] },
      { label: 'Actions', items: [
        { big: true, icon: 'pv_clear', label: 'Clear', cmd: 'pivot.clear' },
        { big: true, icon: 'pv_select', label: 'Select', menu: function () { return [{ label: 'Entire PivotTable', action: c('pivot.selectAll') }, { label: 'Values', action: c('pivot.selectValues') }, { label: 'Labels', action: c('pivot.selectLabels') }]; } },
        { big: true, icon: 'pv_move', label: 'Move PivotTable', cmd: 'pivot.move' }] },
      { label: 'Tools', items: [{ big: true, icon: 'chartColumn', label: 'PivotChart', cmd: 'pivot.chart' }] },
      { label: 'Show', items: [{ big: true, icon: 'pv_fields', label: 'Field List', cmd: 'pivot.fieldList', active: function () { return OX.Panels.isOpen(PANEL); } }] }
    ] }, { after: 'view' });
    OX.Ribbon.registerTab({ id: 'pivotDesign', label: 'Design', color: '#3A78C9', contextual: inPivot, autoActivate: false, groups: [
      { label: 'Layout', items: [
        { big: true, icon: 'pv_subtot', label: 'Subtotals', menu: function () { const k = cfgOf(); return [
          { label: 'Do Not Show Subtotals', checked: k.subtotals === 'none', action: c('pivot.subtotals.none') },
          { label: 'Show all Subtotals at Bottom of Group', checked: k.subtotals === 'bottom', action: c('pivot.subtotals.bottom') },
          { label: 'Show all Subtotals at Top of Group', checked: k.subtotals === 'top', action: c('pivot.subtotals.top') }]; } },
        { big: true, icon: 'pv_grand', label: 'Grand Totals', menu: function () { const k = cfgOf(); return [
          { label: 'Off for Rows and Columns', checked: !k.rowGrand && !k.colGrand, action: c('pivot.grand.off') },
          { label: 'On for Rows and Columns', checked: k.rowGrand && k.colGrand, action: c('pivot.grand.on') },
          { label: 'On for Rows Only', checked: k.rowGrand && !k.colGrand, action: c('pivot.grand.rows') },
          { label: 'On for Columns Only', checked: !k.rowGrand && k.colGrand, action: c('pivot.grand.cols') }]; } },
        { big: true, icon: 'pv_layout', label: 'Report Layout', menu: function () { const k = cfgOf(); return [
          { label: 'Show in Compact Form', checked: k.layout === 'compact', action: c('pivot.layout.compact') },
          { label: 'Show in Outline Form', checked: k.layout === 'outline', action: c('pivot.layout.outline') },
          { label: 'Show in Tabular Form', checked: k.layout === 'tabular', action: c('pivot.layout.tabular') },
          { sep: true }, { label: 'Repeat All Item Labels', checked: !!k.repeatLabels, action: c('pivot.repeatLabels') }]; } }
      ] },
      { label: 'PivotTable Style Options', items: [
        { check: 'Row Headers', get: function () { return cfgOf().rowHeaders !== false; }, cmd: 'pivot.rowHeaders' },
        { check: 'Column Headers', get: function () { return cfgOf().colHeaders !== false; }, cmd: 'pivot.colHeaders' },
        { check: 'Banded Rows', get: function () { return !!cfgOf().banded; }, cmd: 'pivot.banded' }
      ] },
      { label: 'PivotTable Styles', items: [{ big: true, icon: 'pv_styles', label: 'Styles', menu: function () { return styleMenu(app); } }] }
    ] }, { after: 'pivotAnalyze' });
    Object.keys(STYLES).forEach(function (k) {
      OX.CommandRegistry.register({ id: 'pivot.style.' + k, label: 'PivotTable Style: ' + STYLES[k].label, category: 'PivotTable Design', keywords: 'pivot style color theme', enabled: inPivot, run: setOpt('PivotTable Style', function (cfg) { cfg.style = k; }) });
    });
    // Insert tab entry points (Recommended PivotTables next to PivotTable)
    OX.Dialogs.pivot = insertDialog;
    OX.Dialogs.buildPivot = buildPivotCompat;
    installGuards(app);
    installGrid(app);
    OX.events.on('selection', function () { syncPanelToSelection(app); });
    // closing the field list while in a PivotTable keeps it hidden until Field List is used again (like Excel)
    OX.events.on('panel', function (e) { if (e.id === PANEL && !e.open && current(app) && !PS.autoClosing) PS.userHidden = true; });
    OX.events.on('sheet', function () { syncPanelToSelection(app); });
    OX.events.on('change', function () {
      if (!OX.Panels.isOpen(PANEL)) return;
      const f = PS.id && byId(app.wb, PS.id);
      if (!f) { OX.Panels.close(); return; }
      if (PS.shownFor !== f.pivot) { PS.shownFor = f.pivot; renderPanel(app); }
    });
    // Excel shortcuts: Alt+F5 refresh, Ctrl+Alt+F5 refresh all
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'F5' || !e.altKey || e.metaKey) return;
      if (e.target && e.target.closest && e.target.closest('.dialog')) return;
      e.preventDefault(); e.stopPropagation();
      app.cmd(e.ctrlKey ? 'pivot.refreshAll' : 'pivot.refresh');
    }, true);
  });

  OX.PivotUI = {
    at: at, byId: byId, current: current, pivotsOf: pivotsOf, resultOf: resultOf, create: create, setConfig: setConfig, refresh: refresh, refreshAll: refreshAll,
    remove: removePivot, drill: drill, openPanel: openPanel, renderPanel: renderPanel, insertDialog: insertDialog, recommendedDialog: recommendedDialog,
    valueSettings: valueSettings, fieldSettings: fieldSettings, chartData: chartData, placeField: placeField, STYLES: STYLES, panelState: PS
  };
})(globalThis.OX = globalThis.OX || {});
