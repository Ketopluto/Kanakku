/* Excel tables (ListObjects): model, structured-reference resolution, table styles (via OX.styleLayers),
 * per-table filters, totals rows, calculated columns, auto-expansion and structural adjustments.
 *
 * sheet.tables = [{ id, name, ref: {r1,c1,r2,c2} (header + data + totals), headerRow, totalsRow,
 *                   columns: [{name, totalsFn, totalsLabel, calcFormula}], style, showBandedRows, showBandedColumns,
 *                   showFirstColumn, showLastColumn, showFilterButton, filters: {colOffset: filter} }]
 * Table objects are treated as immutable: changes replace the object (and the sheet's array) so undo is cheap.
 * Structured references ({t:'sref'} AST nodes) are resolved by name at evaluation time, so inserting or deleting
 * rows/columns never needs to rewrite them; renaming a table or a column does (renameTable / renameColumn). */
(function (OX) {
  'use strict';
  const F = OX.Formula, Ops = OX.Ops;
  const T = OX.Tables = {};
  const MAXR = function () { return OX.MAX_ROWS; };

  // ---------- lookup ----------
  T.list = function (wb) {
    const out = [];
    wb.sheets.forEach(function (sh) { (sh.tables || []).forEach(function (t) { out.push({ sheet: sh, t: t }); }); });
    return out;
  };
  T.byName = function (wb, name) {
    if (!name) return null;
    const lo = String(name).toLowerCase();
    for (let i = 0; i < wb.sheets.length; i++) {
      const ts = wb.sheets[i].tables;
      if (!ts) continue;
      for (let j = 0; j < ts.length; j++) if (ts[j].name.toLowerCase() === lo) return { sheet: wb.sheets[i], t: ts[j] };
    }
    return null;
  };
  T.byId = function (sheet, id) { return (sheet.tables || []).find(function (t) { return t.id === id; }) || null; };
  /** Table containing (r, c) on the sheet, or null. */
  T.at = function (sheet, r, c) {
    const ts = sheet && sheet.tables;
    if (!ts || !ts.length) return null;
    for (let i = 0; i < ts.length; i++) {
      const g = ts[i].ref;
      if (r >= g.r1 && r <= g.r2 && c >= g.c1 && c <= g.c2) return ts[i];
    }
    return null;
  };
  T.dataRows = function (t) { return { r1: t.ref.r1 + (t.headerRow ? 1 : 0), r2: t.ref.r2 - (t.totalsRow ? 1 : 0) }; };
  T.dataRect = function (t) { const d = T.dataRows(t); return { r1: d.r1, c1: t.ref.c1, r2: d.r2, c2: t.ref.c2 }; };
  T.colIndex = function (t, name) {
    if (name === null || name === undefined) return -1;
    const lo = String(name).toLowerCase();
    for (let i = 0; i < t.columns.length; i++) if (t.columns[i].name.toLowerCase() === lo) return i;
    return -1;
  };
  /** 'header' | 'totals' | 'data' | null for a cell. */
  T.role = function (t, r) {
    if (t.headerRow && r === t.ref.r1) return 'header';
    if (t.totalsRow && r === t.ref.r2) return 'totals';
    return 'data';
  };

  // ---------- names ----------
  T.isValidName = function (name) {
    name = String(name || '');
    if (!name || name.length > 255) return false;
    if (!/^[A-Za-z_\\À-￿][A-Za-z0-9_.\\À-￿]*$/.test(name)) return false;
    if (/^[RrCc]$/.test(name) || /^R\d*C\d*$/i.test(name)) return false;
    if (OX.parseRange(name) || /^[A-Za-z]{1,3}\d+$/.test(name)) return false;
    const up = name.toUpperCase();
    return up !== 'TRUE' && up !== 'FALSE';
  };
  T.nameTaken = function (wb, name, except) {
    const ex = T.byName(wb, name);
    if (ex && ex.t !== except) return true;
    let taken = false;
    const up = String(name).toUpperCase();
    wb.names.forEach(function (d) { if (d.name.toUpperCase() === up) taken = true; });
    return taken;
  };
  T.uniqueName = function (wb, base) {
    base = base || 'Table';
    let n = 1;
    while (T.nameTaken(wb, base + n)) n++;
    return base + n;
  };
  function nextId(wb) {
    let id = 0;
    T.list(wb).forEach(function (x) { if (x.t.id > id) id = x.t.id; });
    return id + 1;
  }
  function uniqueColName(cols, base, skip) {
    const taken = function (nm) { return cols.some(function (c, i) { return i !== skip && c && c.name.toLowerCase() === nm.toLowerCase(); }); };
    if (base && !taken(base)) return base;
    if (base) { let k = 2; while (taken(base + k)) k++; return base + k; }
    let k = 1; while (taken('Column' + k)) k++;
    return 'Column' + k;
  }
  T.uniqueColName = uniqueColName;

  // ---------- mutation helpers ----------
  function bump(wb) { wb._namesVer = (wb._namesVer || 0) + 1; wb.version++; }
  T.bump = bump;
  /** Replace a sheet's table list (undoable). */
  function setTables(wb, sheet, arr) {
    const old = sheet.tables;
    sheet.tables = arr;
    bump(wb);
    wb.recordOp(function () { sheet.tables = old; bump(wb); }, function () { sheet.tables = arr; bump(wb); });
  }
  /** Replace table `t` with a patched copy (undoable). Returns the new table object. */
  function update(wb, sheet, t, patch) {
    const nt = Object.assign({}, t, patch);
    setTables(wb, sheet, sheet.tables.map(function (x) { return x.id === t.id ? nt : x; }));
    return nt;
  }
  T.update = update;
  /** Write a cell without recording undo (only inside Ops.structural, whose snapshot covers it). */
  function dput(sheet, r, c, fields) {
    const key = r * 16384 + c, old = sheet.cells.get(key);
    const cell = Object.assign({}, old ? { s: old.s, n: old.n } : {}, fields);
    if (old && old.s !== undefined && !('s' in fields)) cell.s = old.s;
    delete cell.val; delete cell.arr; delete cell._pass; delete cell._st; delete cell._deps;
    if (!cell.f) delete cell.f;
    if (cell.v === undefined) delete cell.v;
    if (cell.s === undefined) delete cell.s;
    if (cell.n === undefined) delete cell.n;
    const empty = !cell.f && (cell.v === null || cell.v === undefined) && !cell.s && !cell.n;
    if (empty) sheet.cells.delete(key); else sheet.cells.set(key, cell);
  }
  /** Set only the style of a cell without recording undo (inside Ops.structural). */
  function dstyle(sheet, r, c, st) {
    const key = r * 16384 + c, old = sheet.cells.get(key);
    const cell = Object.assign({}, old || {}, { s: st });
    delete cell._deps;
    if (!st && !OX.cellHasContent(cell) && !cell.n) sheet.cells.delete(key); else sheet.cells.set(key, cell);
  }
  function structural(wb, label, fn) {
    let out;
    Ops.structural(wb, label, function () { out = fn(); bump(wb); wb.sheets.forEach(function (sh) { sh.invalidateExtents(); }); });
    return out;
  }
  function textOf(sheet, r, c) {
    const v = sheet.getValue(r, c);
    if (v === null || v === undefined) return '';
    const st = sheet.styleAt(r, c);
    return OX.NumFmt.format(v, st && st.nf).text;
  }
  function overlaps(a, b) { return a.r1 <= b.r2 && a.r2 >= b.r1 && a.c1 <= b.c2 && a.c2 >= b.c1; }
  function inRect(g, r, c) { return r >= g.r1 && r <= g.r2 && c >= g.c1 && c <= g.c2; }

  // ---------- structured reference resolution ----------
  /** Resolve a structured reference node -> {sheet, r1,c1,r2,c2} or a FormulaError. row/col: host cell. */
  T.resolve = function (wb, n, hostSheet, row, col, loose) {
    let sheet, t;
    if (n.table) {
      const x = T.byName(wb, n.table);
      if (!x) return OX.Err.REF;
      sheet = x.sheet; t = x.t;
    } else {
      t = hostSheet ? T.at(hostSheet, row, col) : null;
      if (!t) return OX.Err.REF;
      sheet = hostSheet;
    }
    const ref = t.ref;
    let c1 = ref.c1, c2 = ref.c2;
    if (n.c1 !== null && n.c1 !== undefined) {
      const i = T.colIndex(t, n.c1);
      if (i < 0) return OX.Err.REF;
      c1 = c2 = ref.c1 + i;
      if (n.c2 !== null && n.c2 !== undefined) {
        const j = T.colIndex(t, n.c2);
        if (j < 0) return OX.Err.REF;
        c2 = ref.c1 + j;
        if (c2 < c1) { const x = c1; c1 = c2; c2 = x; }
      }
    }
    const d = T.dataRows(t);
    const items = (n.items || []).slice().sort().join(',');
    let r1, r2;
    switch (items) {
      case '': case '#Data': r1 = d.r1; r2 = d.r2; break;
      case '#All': r1 = ref.r1; r2 = ref.r2; break;
      case '#Headers': if (!t.headerRow) return OX.Err.REF; r1 = r2 = ref.r1; break;
      case '#Totals': if (!t.totalsRow) return OX.Err.REF; r1 = r2 = ref.r2; break;
      case '#Data,#Headers': r1 = t.headerRow ? ref.r1 : d.r1; r2 = d.r2; break;
      case '#Data,#Totals': r1 = d.r1; r2 = t.totalsRow ? ref.r2 : d.r2; break;
      case '#This Row':
        if (loose) { r1 = d.r1; r2 = d.r2; break; }
        if (row === undefined || row === null || row < d.r1 || row > d.r2 || hostSheet !== sheet) return OX.Err.VALUE;
        r1 = r2 = row; break;
      default: return OX.Err.REF;
    }
    if (r2 < r1) return OX.Err.REF;
    return { sheet: sheet, r1: r1, c1: c1, r2: r2, c2: c2 };
  };
  T.evalRef = function (wb, n, ctx) {
    const g = T.resolve(wb, n, ctx.sheet, ctx.row, ctx.col);
    if (g instanceof OX.FormulaError) return g;
    return new OX.Ref(g.sheet, g.r1, g.c1, g.r2, g.c2);
  };
  /** Precedent range of a structured reference in a formula at `key` (undefined key -> whole column). */
  T.depRange = function (wb, n, host, key) {
    const row = key === undefined || key === null ? undefined : Math.floor(key / 16384);
    const col = key === undefined || key === null ? undefined : key % 16384;
    let g;
    if (!n.table && row === undefined) return null;
    g = T.resolve(wb, n, host, row, col, row === undefined);
    if (g instanceof OX.FormulaError) {
      if (g === OX.Err.VALUE) g = T.resolve(wb, n, host, row, col, true);
      if (g instanceof OX.FormulaError) return null;
    }
    return g;
  };
  /** A bare table name used as a reference (=SUM(Table1)) means its data body. */
  T.nameRef = function (wb, name) {
    const x = T.byName(wb, name);
    if (!x) return null;
    const d = T.dataRows(x.t);
    return new OX.Ref(x.sheet, d.r1, x.t.ref.c1, d.r2, x.t.ref.c2);
  };

  // ---------- formula rewriting ----------
  function hasSref(ast) { let y = false; F.walk(ast, function (n) { if (n.t === 'sref' || n.t === 'name') y = true; }); return y; }
  /** Apply mapper(node, hostSheet, r, c) to every formula (and defined name) in the workbook (undoable). */
  function rewriteFormulas(wb, mapper, direct) {
    wb.sheets.forEach(function (sh) {
      const upd = [];
      sh.cells.forEach(function (cell, k) {
        if (!cell.f || !hasSref(cell.f)) return;
        const r = Math.floor(k / 16384), c = k % 16384;
        let changed = false;
        const ast = F.map(cell.f, function (n) { const m = mapper(n, sh, r, c); if (m !== undefined) { changed = true; return m; } return undefined; });
        if (changed) upd.push([k, Object.assign({}, cell, { f: ast, _deps: null })]);
      });
      upd.forEach(function (x) { if (direct) sh.cells.set(x[0], x[1]); else wb._put(sh, x[0], x[1]); });
    });
    wb.names.forEach(function (def) {
      if (!hasSref(def.ast)) return;
      let changed = false;
      const host = def.sheet ? wb.getSheet(def.sheet) : null;
      const ast = F.map(def.ast, function (n) { const m = mapper(n, host, -1, -1); if (m !== undefined) { changed = true; return m; } return undefined; });
      if (changed) { if (direct) def.ast = ast; else wb.setProp(def, 'ast', ast); }
    });
    wb._namesVer = (wb._namesVer || 0) + 1;
  }
  function targetsTable(n, t, host, r, c) {
    if (n.t !== 'sref') return false;
    if (n.table) return n.table.toLowerCase() === t.name.toLowerCase();
    return !!host && T.at(host, r, c) === t;
  }

  T.rename = function (wb, sheet, t, newName) {
    newName = String(newName || '').trim();
    if (newName === t.name) return t;
    if (!T.isValidName(newName)) throw new Error('"' + newName + '" is not a valid table name. Names start with a letter or underscore and contain no spaces or special characters, and can\'t look like a cell reference.');
    if (T.nameTaken(wb, newName, t)) throw new Error('The name "' + newName + '" is already in use. Enter a unique name.');
    let nt;
    wb.tx('Rename table', function () {
      const old = t.name.toLowerCase();
      rewriteFormulas(wb, function (n) {
        if (n.t === 'sref' && n.table && n.table.toLowerCase() === old) return Object.assign({}, n, { table: newName });
        if (n.t === 'name' && !n.sheet && n.name.toLowerCase() === old) return { t: 'name', name: newName };
        return undefined;
      });
      nt = update(wb, sheet, t, { name: newName });
    });
    return nt;
  };

  /** Rename column idx of t (rewrites references; recorded in the current transaction). */
  function renameColumn(wb, sheet, t, idx, newName, direct) {
    const oldName = t.columns[idx].name, lo = oldName.toLowerCase();
    const fix = function (n, host, r, c) {
      if (!targetsTable(n, t, host, r, c)) return undefined;
      const m = {};
      if (n.c1 !== null && n.c1 !== undefined && n.c1.toLowerCase() === lo) m.c1 = newName;
      if (n.c2 !== null && n.c2 !== undefined && n.c2.toLowerCase() === lo) m.c2 = newName;
      return Object.keys(m).length ? Object.assign({}, n, m) : undefined;
    };
    rewriteFormulas(wb, fix, direct);
    const cols = t.columns.map(function (col, i) {
      if (i === idx) return Object.assign({}, col, { name: newName });
      if (!col.calcFormula) return col;
      try {
        const host = { sheet: sheet };
        let changed = false;
        const ast = F.map(F.parse(col.calcFormula), function (n) { const m = fix(n, sheet, T.dataRows(t).r1, t.ref.c1 + i); if (m) changed = true; return m; });
        void host;
        return changed ? Object.assign({}, col, { calcFormula: '=' + F.toString(ast) }) : col;
      } catch (e) { return col; }
    });
    return cols;
  }

  // ---------- creation ----------
  T.STYLE_DEFAULT = 'TableStyleMedium2';
  /** Guess whether the first row of rect is a header row (all text, and the row below has some non-text). */
  T.guessHeaders = function (sheet, rect) {
    let allText = true, any = false;
    for (let c = rect.c1; c <= rect.c2; c++) {
      const v = sheet.getValue(rect.r1, c);
      if (v === null) continue;
      any = true;
      if (typeof v !== 'string') allText = false;
    }
    if (!any || !allText) return false;
    if (rect.r2 === rect.r1) return true;
    // header text values are unique and differ in type/format from the data below
    const seen = new Set();
    for (let c = rect.c1; c <= rect.c2; c++) {
      const v = sheet.getValue(rect.r1, c);
      if (v === null) continue;
      const k = String(v).toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
    }
    let diff = false;
    for (let c = rect.c1; c <= rect.c2; c++) {
      const v = sheet.getValue(rect.r1 + 1, c);
      if (v !== null && typeof v !== 'string') diff = true;
    }
    if (diff) return true;
    // all-text data: headers if the first row is styled differently (e.g. bold) or no first-row value repeats below
    const st = sheet.styleAt(rect.r1, rect.c1), st2 = sheet.styleAt(rect.r1 + 1, rect.c1);
    if (st && st.b && !(st2 && st2.b)) return true;
    for (let c = rect.c1; c <= rect.c2; c++) {
      const v = sheet.getValue(rect.r1, c);
      for (let r = rect.r1 + 1; r <= Math.min(rect.r2, rect.r1 + 200); r++) if (v !== null && sheet.getValue(r, c) === v) return false;
    }
    return true;
  };
  /** Range a new table would cover for a selection (single cell -> current region). */
  T.guessRange = function (sheet, range) {
    let rect = range;
    if (range.r1 === range.r2 && range.c1 === range.c2) rect = Ops.currentRegion(sheet, range.r1, range.c1);
    else if (Ops.isFullCols(range) || Ops.isFullRows(range)) rect = Ops.clipToUsed(sheet, range);
    return { r1: rect.r1, c1: rect.c1, r2: rect.r2, c2: rect.c2 };
  };

  /** Create a table over rect. opts: {hasHeaders, style, name}. Returns the table. */
  T.create = function (wb, sheet, rect, opts) {
    opts = opts || {};
    rect = { r1: rect.r1, c1: rect.c1, r2: rect.r2, c2: rect.c2 };
    if (rect.c2 - rect.c1 > 16383 || rect.r2 >= MAXR()) throw new Error('The table range is too large.');
    (sheet.tables || []).forEach(function (t) { if (overlaps(t.ref, rect)) throw new Error('A table can\'t overlap another table.'); });
    if (sheet.merges.some(function (m) { return overlaps(m, rect); })) throw new Error('A table can\'t contain merged cells. Unmerge the cells first.');
    if (!opts.hasHeaders && rect.r2 + 1 >= MAXR()) throw new Error('There is no room to add a header row.');
    const hasHeaders = !!opts.hasHeaders;
    const name = opts.name || T.uniqueName(wb);
    if (!T.isValidName(name) || T.nameTaken(wb, name)) throw new Error('The name "' + name + '" is not available.');
    let created;
    const label = 'Create table';
    const build = function () {
      if (!hasHeaders) {
        // move the data down one row (within the table's columns) to make room for a header row
        shiftBlockDown(wb, sheet, rect.r1, rect.c1, rect.c2, 1);
        rect.r2++;
      }
      if (rect.r2 === rect.r1) rect.r2++; // at least one data row
      const cols = [];
      for (let c = rect.c1; c <= rect.c2; c++) {
        const txt = hasHeaders ? textOf(sheet, rect.r1, c).trim() : '';
        const nm = uniqueColName(cols, txt.replace(/[\r\n]+/g, ' ') || null);
        cols.push({ name: nm });
        dput(sheet, rect.r1, c, { v: nm, f: undefined, q: undefined });
      }
      if (sheet.autoFilter && overlaps(sheet.autoFilter, rect)) { sheet.autoFilter = null; sheet.filterHidden = new Set(); }
      const t = {
        id: nextId(wb), name: name, ref: rect, headerRow: true, totalsRow: false, columns: cols,
        style: opts.style || T.STYLE_DEFAULT, showBandedRows: true, showBandedColumns: false,
        showFirstColumn: false, showLastColumn: false, showFilterButton: true, filters: {}
      };
      sheet.tables = (sheet.tables || []).concat([t]);
      created = t;
      return t;
    };
    structural(wb, label, build);
    return created;
  };

  /** Move cells in columns c1..c2 at rows >= r down by n (adjusting references), inside a structural op. */
  function shiftBlockDown(wb, sheet, r, c1, c2, n) {
    const moved = [];
    sheet.cells.forEach(function (cell, k) {
      const rr = Math.floor(k / 16384), cc = k % 16384;
      if (cc >= c1 && cc <= c2 && rr >= r) moved.push([k, cell]);
    });
    moved.forEach(function (x) { sheet.cells.delete(x[0]); });
    moved.forEach(function (x) { const rr = Math.floor(x[0] / 16384) + n; if (rr < MAXR()) sheet.cells.set(rr * 16384 + x[0] % 16384, x[1]); });
    const spec = { r1: r, c1: c1, r2: MAXR() - 1 - n, c2: c2, dr: n, dc: 0 };
    wb.sheets.forEach(function (hs) {
      hs.cells.forEach(function (cell, k) {
        if (!cell.f) return;
        const res = F.adjustForMove(cell.f, Object.assign({ sheet: sheet.name, hostSheet: hs.name }, spec));
        if (res.changed) hs.cells.set(k, Object.assign({}, cell, { f: res.ast, _deps: null, _pass: undefined }));
      });
    });
    sheet.invalidateExtents();
  }

  // ---------- calculated columns ----------
  function formulaAt(sheet, r, c) { const cell = sheet.getCell(r, c); return cell && cell.f ? cell.f : null; }
  /** Formula text of `ast` (entered at row fromR) as if entered at row toR. */
  function moved(ast, fromR, toR) { return F.toString(F.translate(ast, toR - fromR, 0)); }
  /** Template formula for column idx (nearest formula cell in the data body, else the stored calcFormula). */
  function calcTemplate(sheet, t, idx, nearRow) {
    const col = t.columns[idx];
    if (!col || !col.calcFormula) return null;
    const d = T.dataRows(t), c = t.ref.c1 + idx;
    for (let dist = 0; dist <= d.r2 - d.r1 + 1; dist++) {
      const a = nearRow - dist, b = nearRow + dist;
      if (a >= d.r1 && a <= d.r2) { const f = formulaAt(sheet, a, c); if (f) return { ast: f, row: a }; }
      if (b >= d.r1 && b <= d.r2) { const f = formulaAt(sheet, b, c); if (f) return { ast: f, row: b }; }
    }
    try { return { ast: F.parse(col.calcFormula), row: d.r1 }; } catch (e) { return null; }
  }
  /** Fill calculated columns into rows r1..r2 (empty cells only). put(r, c, fields). */
  function fillCalcRows(sheet, t, r1, r2, put) {
    t.columns.forEach(function (col, i) {
      if (!col.calcFormula) return;
      const tpl = calcTemplate(sheet, t, i, r1 - 1);
      if (!tpl) return;
      for (let r = r1; r <= r2; r++) {
        const c = t.ref.c1 + i;
        if (r === tpl.row) continue;
        const cell = sheet.getCell(r, c);
        if (cell && OX.cellHasContent(cell)) continue;
        put(r, c, { f: F.translate(tpl.ast, r - tpl.row, 0), v: undefined });
      }
    });
  }
  T.fillCalcRows = fillCalcRows;

  /**
   * After a formula was typed at (r, c): if the cell is in a table column whose other data cells are empty (or all
   * hold the column's calculated formula), fill the whole column. Runs as its own undo step ('Calculated Column').
   * Returns true if a calculated column was created/updated.
   */
  T.applyCalculatedColumn = function (wb, sheet, r, c) {
    const t = T.at(sheet, r, c);
    if (!t || T.role(t, r) !== 'data') return false;
    const ast = formulaAt(sheet, r, c);
    if (!ast) return false;
    const idx = c - t.ref.c1, col = t.columns[idx];
    const d = T.dataRows(t);
    const typed = F.toString(ast);
    let fill = true, needed = false;
    for (let rr = d.r1; rr <= d.r2 && fill; rr++) {
      if (rr === r) continue;
      const cell = sheet.getCell(rr, c);
      if (!cell || !OX.cellHasContent(cell)) { needed = true; continue; }
      if (!col.calcFormula || !cell.f) { fill = false; break; }
      if (moved(cell.f, rr, r) !== typed) needed = true;
    }
    if (!fill) return false;
    const text = '=' + moved(ast, r, d.r1);
    if (!needed && col.calcFormula === text) return false;
    wb.tx('Calculated Column', function () {
      for (let rr = d.r1; rr <= d.r2; rr++) {
        if (rr === r) continue;
        wb.putCell(sheet, rr, c, { f: F.translate(ast, rr - r, 0), v: undefined, q: undefined });
      }
      const cols = t.columns.slice();
      cols[idx] = Object.assign({}, col, { calcFormula: text });
      update(wb, sheet, t, { columns: cols });
    });
    return true;
  };

  // ---------- auto-expansion ----------
  /**
   * Typing directly below or to the right of a table extends it (Excel's "AutoExpansion"). Runs as its own undo
   * step so a single Ctrl+Z undoes just the expansion. Returns the expanded table or null.
   */
  T.autoExpand = function (wb, sheet, r, c) {
    if (!sheet.tables || !sheet.tables.length) return null;
    if (sheet.getValue(r, c) === null && !formulaAt(sheet, r, c)) return null;
    if (T.at(sheet, r, c)) return null;
    let res = null;
    sheet.tables.forEach(function (t) {
      if (res) return;
      const g = t.ref;
      let nref = null, dir = null;
      if (r === g.r2 + 1 && c >= g.c1 && c <= g.c2 && !t.totalsRow) { nref = { r1: g.r1, c1: g.c1, r2: g.r2 + 1, c2: g.c2 }; dir = 'down'; }
      else if (c === g.c2 + 1 && r >= g.r1 && r <= g.r2 - (t.totalsRow ? 1 : 0) && c < OX.MAX_COLS) { nref = { r1: g.r1, c1: g.c1, r2: g.r2, c2: g.c2 + 1 }; dir = 'right'; }
      if (!nref) return;
      if (sheet.tables.some(function (o) { return o !== t && overlaps(o.ref, nref); })) return;
      if (sheet.merges.some(function (m) { return overlaps(m, nref) && !overlaps(m, g); })) return;
      wb.tx('Table AutoExpansion', function () {
        if (dir === 'down') {
          // new row: copy the previous row's formatting into blank cells, then calculated columns
          for (let cc = g.c1; cc <= g.c2; cc++) {
            const above = sheet.getCell(g.r2, cc), cur = sheet.getCell(r, cc);
            if (above && above.s && !(cur && cur.s)) wb.setStyle(sheet, r, cc, above.s);
          }
          const nt = Object.assign({}, t, { ref: nref });
          fillCalcRows(sheet, nt, r, r, function (rr, cc, f) { wb.putCell(sheet, rr, cc, f); });
          res = update(wb, sheet, t, { ref: nref });
        } else {
          const cols = t.columns.slice();
          let nm = t.headerRow ? textOf(sheet, g.r1, c).trim() : '';
          nm = uniqueColName(cols, nm || null);
          cols.push({ name: nm });
          if (t.headerRow) wb.putCell(sheet, g.r1, c, { v: nm, f: undefined, q: undefined });
          res = update(wb, sheet, t, { ref: nref, columns: cols });
        }
      });
    });
    return res;
  };

  /** Everything Excel does after a value is typed into a cell. Returns {expanded, calc}. */
  T.afterTyping = function (wb, sheet, r, c) {
    const out = { expanded: null, calc: false };
    out.expanded = T.autoExpand(wb, sheet, r, c);
    out.calc = T.applyCalculatedColumn(wb, sheet, r, c);
    return out;
  };

  // ---------- header / totals cell edits (pre-commit hook) ----------
  const TOTALS = {
    none: null, average: 101, count: 103, countNums: 102, max: 104, min: 105, sum: 109, stdDev: 107, var: 110
  };
  T.TOTALS = TOTALS;
  T.TOTAL_LABELS = [['none', 'None'], ['average', 'Average'], ['count', 'Count'], ['countNums', 'Count Numbers'], ['max', 'Max'], ['min', 'Min'], ['sum', 'Sum'], ['stdDev', 'StdDev'], ['var', 'Var']];
  function totalsAst(t, idx, fn) {
    const code = TOTALS[fn];
    if (!code) return null;
    return { t: 'fn', name: 'SUBTOTAL', args: [{ t: 'num', v: code }, { t: 'sref', table: null, items: [], c1: t.columns[idx].name, c2: null }] };
  }
  T.totalsFormula = function (t, idx, fn) { const a = totalsAst(t, idx, fn); return a ? '=' + F.toString(a) : null; };
  function totalsFnOf(ast) {
    if (!ast || ast.t !== 'fn' || ast.name !== 'SUBTOTAL' || ast.args.length !== 2 || ast.args[0].t !== 'num' || ast.args[1].t !== 'sref') return 'custom';
    const code = ast.args[0].v;
    for (const k in TOTALS) if (TOTALS[k] === code || TOTALS[k] === code + 100) return k;
    return 'custom';
  }

  OX.txHooks = OX.txHooks || [];
  OX.txHooks.push(function (wb, tx) {
    if (!tx.cells.size) return;
    const work = [];
    tx.cells.forEach(function (rec) {
      const sh = rec.sheet;
      if (!sh.tables || !sh.tables.length) return;
      const r = Math.floor(rec.key / 16384), c = rec.key % 16384;
      const t = T.at(sh, r, c);
      if (!t) return;
      const role = T.role(t, r);
      if (role !== 'data') work.push({ sh: sh, id: t.id, r: r, c: c, role: role });
    });
    if (work.length > 5000) return;
    work.forEach(function (w) {
      const t = T.byId(w.sh, w.id);
      if (!t || T.role(t, w.r) !== w.role || w.c < t.ref.c1 || w.c > t.ref.c2) return;
      const idx = w.c - t.ref.c1;
      const cell = w.sh.getCell(w.r, w.c);
      if (w.role === 'header') {
        let v = cell ? (cell.f ? wb.evaluateFormula(cell.f, w.sh, w.r, w.c) : cell.v) : null;
        if (Array.isArray(v)) v = v[0][0];
        let name = v === null || v === undefined ? '' : (v instanceof OX.FormulaError ? v.code : OX.NumFmt.format(v, cell && cell.s && cell.s.nf).text);
        name = String(name).replace(/[\r\n]+/g, ' ').trim();
        name = uniqueColName(t.columns, name || null, idx);
        if (!cell || cell.f || cell.v !== name) wb.putCell(w.sh, w.r, w.c, { v: name, f: undefined, q: undefined });
        if (name !== t.columns[idx].name) {
          const cols = renameColumn(wb, w.sh, t, idx, name);
          update(wb, w.sh, t, { columns: cols });
        }
      } else {
        // totals row: remember the label / function for this column
        const col = t.columns[idx];
        let patch;
        if (!cell || !OX.cellHasContent(cell)) patch = { totalsFn: null, totalsLabel: null };
        else if (cell.f) { const fn = totalsFnOf(cell.f); patch = { totalsFn: fn, totalsLabel: null, totalsFormula: fn === 'custom' ? '=' + F.toString(cell.f) : null }; }
        else patch = { totalsFn: null, totalsLabel: String(cell.v), totalsFormula: null };
        if (col.totalsFn !== patch.totalsFn || col.totalsLabel !== patch.totalsLabel || (col.totalsFormula || null) !== (patch.totalsFormula || null)) {
          const cols = t.columns.slice();
          cols[idx] = Object.assign({}, col, patch);
          update(wb, w.sh, t, { columns: cols });
        }
      }
    });
  });

  // ---------- totals row ----------
  T.setTotalsFn = function (wb, sheet, t, idx, fn) {
    if (!t.totalsRow) return;
    wb.tx('Total Row', function () {
      const r = t.ref.r2, c = t.ref.c1 + idx;
      const a = totalsAst(t, idx, fn);
      if (a) wb.putCell(sheet, r, c, { f: a, v: undefined, q: undefined });
      else wb.putCell(sheet, r, c, { v: null, f: undefined, q: undefined });
      const cur = T.byId(sheet, t.id);
      const cols = cur.columns.slice();
      cols[idx] = Object.assign({}, cols[idx], { totalsFn: a ? fn : null, totalsLabel: null, totalsFormula: null });
      update(wb, sheet, cur, { columns: cols });
    });
  };
  function isNumericColumn(sheet, t, idx) {
    const d = T.dataRows(t), c = t.ref.c1 + idx;
    let n = 0, s = 0;
    for (let r = d.r1; r <= Math.min(d.r2, d.r1 + 500); r++) {
      const v = sheet.getValue(r, c);
      if (typeof v === 'number') n++; else if (v !== null && v !== '') s++;
    }
    return n > 0 && n >= s;
  }
  function writeTotals(sheet, t, put) {
    const r = t.ref.r2;
    t.columns.forEach(function (col, i) {
      const c = t.ref.c1 + i;
      if (col.totalsFn === 'custom' && col.totalsFormula) { try { put(r, c, { f: F.parse(col.totalsFormula), v: undefined }); return; } catch (e) { /* fall through */ } }
      const a = col.totalsFn ? totalsAst(t, i, col.totalsFn) : null;
      if (a) put(r, c, { f: a, v: undefined });
      else if (col.totalsLabel) put(r, c, { v: col.totalsLabel, f: undefined });
      else put(r, c, { v: null, f: undefined });
    });
  }
  /** Turn the totals row on/off. On: uses the row below (moving any content there down). */
  T.setTotalsRow = function (wb, sheet, t, on) {
    if (!!t.totalsRow === !!on) return t;
    return structural(wb, 'Total Row', function () {
      const cur = T.byId(sheet, t.id);
      const g = cur.ref;
      let nt;
      if (on) {
        if (g.r2 + 1 >= MAXR()) throw new Error('There is no room for a total row.');
        let busy = false;
        for (let c = g.c1; c <= g.c2; c++) if (OX.cellHasContent(sheet.getCell(g.r2 + 1, c))) busy = true;
        if (busy) shiftBlockDown(wb, sheet, g.r2 + 1, g.c1, g.c2, 1);
        let cols = cur.columns;
        if (!cols.some(function (col) { return col.totalsFn || col.totalsLabel; })) {
          cols = cols.map(function (col) { return Object.assign({}, col); });
          const last = cols.length - 1;
          cols[last].totalsFn = isNumericColumn(sheet, cur, last) ? 'sum' : 'count';
          if (last > 0) cols[0].totalsLabel = 'Total';
        }
        nt = Object.assign({}, cur, { ref: { r1: g.r1, c1: g.c1, r2: g.r2 + 1, c2: g.c2 }, totalsRow: true, columns: cols });
        writeTotals(sheet, nt, function (r, c, f) { dput(sheet, r, c, f); });
        // match the data's number format for the totals
        nt.columns.forEach(function (col, i) {
          const above = sheet.getCell(g.r2, g.c1 + i), cell = sheet.getCell(g.r2 + 1, g.c1 + i);
          if (above && above.s && above.s.nf && !(cell && cell.s)) dstyle(sheet, g.r2 + 1, g.c1 + i, OX.Style.intern({ nf: above.s.nf }));
        });
      } else {
        for (let c = g.c1; c <= g.c2; c++) dput(sheet, g.r2, c, { v: null, f: undefined });
        nt = Object.assign({}, cur, { ref: { r1: g.r1, c1: g.c1, r2: g.r2 - 1, c2: g.c2 }, totalsRow: false });
      }
      sheet.tables = sheet.tables.map(function (x) { return x.id === cur.id ? nt : x; });
      return nt;
    });
  };

  /** Turn the header row on/off. */
  T.setHeaderRow = function (wb, sheet, t, on) {
    if (!!t.headerRow === !!on) return t;
    return structural(wb, 'Header Row', function () {
      const cur = T.byId(sheet, t.id);
      const g = cur.ref;
      let nt;
      if (on) {
        let busy = g.r1 === 0;
        if (!busy) for (let c = g.c1; c <= g.c2; c++) if (OX.cellHasContent(sheet.getCell(g.r1 - 1, c))) busy = true;
        let r1 = g.r1 - 1, r2 = g.r2;
        if (busy) { shiftBlockDown(wb, sheet, g.r1, g.c1, g.c2, 1); r1 = g.r1; r2 = g.r2 + 1; }
        nt = Object.assign({}, cur, { ref: { r1: r1, c1: g.c1, r2: r2, c2: g.c2 }, headerRow: true });
        cur.columns.forEach(function (col, i) { dput(sheet, r1, g.c1 + i, { v: col.name, f: undefined }); });
      } else {
        for (let c = g.c1; c <= g.c2; c++) dput(sheet, g.r1, c, { v: null, f: undefined });
        nt = Object.assign({}, cur, { ref: { r1: g.r1 + 1, c1: g.c1, r2: g.r2, c2: g.c2 }, headerRow: false, filters: {}, showFilterButton: false });
      }
      sheet.tables = sheet.tables.map(function (x) { return x.id === cur.id ? nt : x; });
      return nt;
    });
  };

  /** Set boolean style options (showBandedRows, showFirstColumn, ...) or style name. */
  T.setOption = function (wb, sheet, t, key, value) {
    let nt;
    wb.tx('Table Style Options', function () {
      const patch = {};
      patch[key] = value;
      if (key === 'showFilterButton' && !value) patch.filters = {};
      nt = update(wb, sheet, t, patch);
      if (key === 'showFilterButton' && !value && Object.keys(t.filters || {}).length) Ops.applyFilter(wb, sheet);
    });
    return nt;
  };

  // ---------- resize / convert ----------
  T.resize = function (wb, sheet, t, rect) {
    rect = { r1: rect.r1, c1: rect.c1, r2: rect.r2, c2: rect.c2 };
    const g = t.ref;
    if (rect.r1 !== g.r1) throw new Error('The headers must remain in the same row, and the resulting table range must overlap the original table range.');
    if (!overlaps(rect, g)) throw new Error('The resulting table range must overlap the original table range.');
    if (rect.r2 - rect.r1 < (t.headerRow ? 1 : 0) + (t.totalsRow ? 1 : 0)) throw new Error('A table must contain at least one data row.');
    sheet.tables.forEach(function (o) { if (o.id !== t.id && overlaps(o.ref, rect)) throw new Error('A table can\'t overlap another table.'); });
    if (sheet.merges.some(function (m) { return overlaps(m, rect); })) throw new Error('A table can\'t contain merged cells.');
    return structural(wb, 'Resize table', function () {
      const cur = T.byId(sheet, t.id);
      // columns: keep names of columns that stay, add new ones from header cells
      const cols = [];
      for (let c = rect.c1; c <= rect.c2; c++) {
        const i = c - cur.ref.c1;
        if (i >= 0 && i < cur.columns.length) cols.push(cur.columns[i]);
        else cols.push(null);
      }
      for (let c = rect.c1; c <= rect.c2; c++) {
        const i = c - rect.c1;
        if (cols[i]) continue;
        const txt = cur.headerRow ? textOf(sheet, rect.r1, c).trim() : '';
        cols[i] = { name: uniqueColName(cols, txt || null, i) };
        if (cur.headerRow) dput(sheet, rect.r1, c, { v: cols[i].name, f: undefined });
      }
      // totals row moves to the new last row
      if (cur.totalsRow) {
        for (let c = cur.ref.c1; c <= cur.ref.c2; c++) dput(sheet, cur.ref.r2, c, { v: null, f: undefined });
      }
      const filters = {};
      Object.keys(cur.filters || {}).forEach(function (off) { const c = cur.ref.c1 + parseInt(off, 10); if (c >= rect.c1 && c <= rect.c2) filters[c - rect.c1] = cur.filters[off]; });
      const nt = Object.assign({}, cur, { ref: rect, columns: cols, filters: filters });
      if (cur.totalsRow) writeTotals(sheet, nt, function (r, c, f) { dput(sheet, r, c, f); });
      const oldD = T.dataRows(cur), d = T.dataRows(nt);
      if (d.r2 > oldD.r2) fillCalcRows(sheet, nt, oldD.r2 + 1, d.r2, function (r, c, f) { dput(sheet, r, c, f); });
      sheet.tables = sheet.tables.map(function (x) { return x.id === cur.id ? nt : x; });
      Ops.applyFilter(wb, sheet);
      return nt;
    });
  };

  /** Convert a table to a normal range: structured references become A1 references, table formatting is kept. */
  T.convertToRange = function (wb, sheet, t) {
    structural(wb, 'Convert to Range', function () {
      const cur = T.byId(sheet, t.id);
      // bake the table style into the cells (explicit formatting still wins)
      const g = cur.ref;
      const patches = [];
      for (let r = g.r1; r <= g.r2; r++) for (let c = g.c1; c <= g.c2; c++) {
        const p = T.cellStyle(sheet, cur, r, c);
        if (p) patches.push([r, c, p]);
      }
      patches.forEach(function (x) {
        const base = sheet.styleAt(x[0], x[1]);
        dstyle(sheet, x[0], x[1], OX.Style.intern(Object.assign({}, x[2], base || {})));
      });
      const lo = cur.name.toLowerCase();
      const toA1 = function (n, host, r, c) {
        if (n.t === 'name' && !n.sheet && n.name.toLowerCase() === lo) {
          const d = T.dataRows(cur);
          return refNode(sheet, host, d.r1, g.c1, d.r2, g.c2, false);
        }
        if (!targetsTable(n, cur, host, r, c)) return undefined;
        const res = T.resolve(wb, n, host, r, c);
        if (res instanceof OX.FormulaError) return { t: 'referr', sheet: null };
        const thisRow = (n.items || []).indexOf('#This Row') >= 0;
        return refNode(sheet, host, res.r1, res.c1, res.r2, res.c2, thisRow);
      };
      rewriteFormulas(wb, toA1, true);
      sheet.tables = sheet.tables.filter(function (x) { return x.id !== cur.id; });
      Ops.applyFilter(wb, sheet);
    });
  };
  function refNode(sheet, host, r1, c1, r2, c2, relRow) {
    const kind = r1 === r2 && c1 === c2 ? 'cell' : 'range';
    return { t: 'ref', sheet: host === sheet ? null : sheet.name, r1: r1, c1: c1, r2: r2, c2: c2, a: [!relRow, true, !relRow, true], kind: kind };
  }

  /** Delete the whole table (cells and object). */
  T.remove = function (wb, sheet, t) {
    structural(wb, 'Delete table', function () {
      const g = t.ref;
      for (let r = g.r1; r <= g.r2; r++) for (let c = g.c1; c <= g.c2; c++) sheet.cells.delete(r * 16384 + c);
      sheet.tables = sheet.tables.filter(function (x) { return x.id !== t.id; });
      Ops.applyFilter(wb, sheet);
    });
  };

  // ---------- table rows / columns ----------
  /** Insert n rows into the table at row `at` (cells below shift down within the table's columns). */
  T.insertRows = function (wb, sheet, t, at, n) {
    n = n || 1;
    const d = T.dataRows(t);
    at = Math.max(d.r1, Math.min(at, d.r2 + 1));
    Ops.shiftCells(wb, sheet, { r1: at, c1: t.ref.c1, r2: at + n - 1, c2: t.ref.c2 }, 'down', 'Insert Table Rows');
  };
  T.deleteRows = function (wb, sheet, t, r1, r2) {
    const d = T.dataRows(t);
    r1 = Math.max(r1, d.r1); r2 = Math.min(r2, d.r2);
    if (r2 < r1) return;
    if (r1 === d.r1 && r2 === d.r2) {
      // keep one empty data row, like Excel
      if (r2 > r1) Ops.shiftCells(wb, sheet, { r1: r1 + 1, c1: t.ref.c1, r2: r2, c2: t.ref.c2 }, 'up', 'Delete Table Rows');
      wb.tx('Delete Table Rows', function () { for (let c = t.ref.c1; c <= t.ref.c2; c++) wb.putCell(sheet, r1, c, { v: null, f: undefined }); });
      return;
    }
    Ops.shiftCells(wb, sheet, { r1: r1, c1: t.ref.c1, r2: r2, c2: t.ref.c2 }, 'up', 'Delete Table Rows');
  };
  T.insertCols = function (wb, sheet, t, at, n) {
    n = n || 1;
    at = Math.max(t.ref.c1, Math.min(at, t.ref.c2 + 1));
    Ops.shiftCells(wb, sheet, { r1: t.ref.r1, c1: at, r2: t.ref.r2, c2: at + n - 1 }, 'right', 'Insert Table Columns');
  };
  T.deleteCols = function (wb, sheet, t, c1, c2) {
    c1 = Math.max(c1, t.ref.c1); c2 = Math.min(c2, t.ref.c2);
    if (c2 < c1) return;
    if (c1 === t.ref.c1 && c2 === t.ref.c2) { T.remove(wb, sheet, t); return; }
    Ops.shiftCells(wb, sheet, { r1: t.ref.r1, c1: c1, r2: t.ref.r2, c2: c2 }, 'left', 'Delete Table Columns');
  };

  function remapFilters(filters, fn) {
    const out = {};
    Object.keys(filters || {}).forEach(function (off) { const n = fn(parseInt(off, 10)); if (n !== null) out[n] = filters[off]; });
    return out;
  }
  function insertColumns(sheet, t, off, n, ref) {
    const cols = t.columns.slice();
    const added = [];
    for (let i = 0; i < n; i++) {
      const nm = uniqueColName(cols.concat(added), null);
      added.push({ name: nm });
    }
    cols.splice.apply(cols, [off, 0].concat(added));
    if (t.headerRow) added.forEach(function (col, i) { dput(sheet, ref.r1, ref.c1 + off + i, { v: col.name, f: undefined }); });
    return cols;
  }

  /** Validate insert/delete of whole rows/columns against tables (throws). */
  T.checkShift = function (sheet, axis, at, count) {
    if (count >= 0 || axis !== 'row') return;
    const end = at - count - 1;
    (sheet.tables || []).forEach(function (t) {
      const g = t.ref;
      if (g.r1 >= at && g.r2 <= end) return; // whole table deleted
      if (t.headerRow && g.r1 >= at && g.r1 <= end) throw new Error('This operation would delete the header row of table "' + t.name + '". Delete the whole table, or convert it to a range first.');
    });
  };
  /** Called by Ops.shift (inside its transaction) after cells moved: keep tables in step. */
  T.onShift = function (wb, sheet, axis, at, count, collect, shiftRect) {
    const isRow = axis === 'row', del = count < 0 ? -count : 0, end = at + del - 1;
    const out = [];
    sheet.tables.forEach(function (t0) {
      const t = OX.deepClone(t0), g = t0.ref;
      if (isRow) {
        if (count > 0) {
          const inside = at > g.r1 && at <= g.r2;
          t.ref = shiftRect(g, 'row', at, count);
          if (!t.ref) return;
          if (inside) fillCalcRows(sheet, t, at, Math.min(at + count - 1, T.dataRows(t).r2), function (r, c, f) { dput(sheet, r, c, f); });
        } else {
          if (g.r1 >= at && g.r2 <= end) return;
          if (t.totalsRow && g.r2 >= at && g.r2 <= end) t.totalsRow = false;
          const nr = shiftRect(g, 'row', at, count);
          if (!nr) return;
          if (nr.r2 - nr.r1 + 1 - (t.headerRow ? 1 : 0) - (t.totalsRow ? 1 : 0) < 1) nr.r2++;
          t.ref = nr;
        }
      } else {
        if (count > 0) {
          const inside = at > g.c1 && at <= g.c2;
          const nr = shiftRect(g, 'col', at, count);
          if (!nr) return;
          if (inside) {
            const off = at - g.c1;
            t.columns = insertColumns(sheet, t, off, nr.c2 - g.c2, nr);
            t.filters = remapFilters(t.filters, function (o) { return o >= off ? o + count : o; });
          }
          t.ref = nr;
        } else {
          if (g.c1 >= at && g.c2 <= end) return;
          const lo = Math.max(at, g.c1) - g.c1, hi = Math.min(end, g.c2) - g.c1;
          if (hi >= lo) {
            t.columns = t.columns.filter(function (col, i) { return i < lo || i > hi; });
            t.filters = remapFilters(t.filters, function (o) { return o < lo ? o : o > hi ? o - (hi - lo + 1) : null; });
          }
          const nr = shiftRect(g, 'col', at, count);
          if (!nr) return;
          t.ref = nr;
        }
      }
      if (t.columns.length !== t.ref.c2 - t.ref.c1 + 1) {
        // clipped at the sheet edge: trim / pad columns to the new width
        while (t.columns.length > t.ref.c2 - t.ref.c1 + 1) t.columns.pop();
        while (t.columns.length < t.ref.c2 - t.ref.c1 + 1) t.columns.push({ name: uniqueColName(t.columns, null) });
      }
      out.push(t);
    });
    sheet.tables = out;
    wb._namesVer = (wb._namesVer || 0) + 1;
  };
  /** Insert/delete cells (shift down/right/up/left) against tables. Returns a function applying the table change. */
  T.planShiftCells = function (sheet, rect, dir) {
    const h = rect.r2 - rect.r1 + 1, w = rect.c2 - rect.c1 + 1;
    const NOPE = 'This operation is not allowed. The operation is attempting to shift cells in a table on your worksheet.';
    const plans = [];
    sheet.tables.forEach(function (t) {
      const g = t.ref;
      if (dir === 'down' || dir === 'up') {
        if (g.c2 < rect.c1 || g.c1 > rect.c2) return;               // other columns
        if (g.r2 < rect.r1) return;                                   // above
        const fullSpan = rect.c1 <= g.c1 && rect.c2 >= g.c2;
        if (g.r1 >= (dir === 'down' ? rect.r1 : rect.r2 + 1) && fullSpan) { plans.push({ t: t, move: true }); return; } // moves as a whole
        const d = T.dataRows(t);
        if (rect.c1 === g.c1 && rect.c2 === g.c2) {
          if (dir === 'down' && rect.r1 > g.r1 - (t.headerRow ? 0 : 1) && rect.r1 <= g.r2 + (t.totalsRow ? 0 : 0)) { plans.push({ t: t, grow: true }); return; }
          if (dir === 'up' && rect.r1 >= d.r1 && rect.r2 <= d.r2 && h < d.r2 - d.r1 + 1) { plans.push({ t: t, shrink: true }); return; }
        }
        throw new Error(NOPE);
      } else {
        if (g.r2 < rect.r1 || g.r1 > rect.r2) return;
        if (g.c2 < rect.c1) return;
        const fullSpan = rect.r1 <= g.r1 && rect.r2 >= g.r2;
        if (g.c1 >= (dir === 'right' ? rect.c1 : rect.c2 + 1) && fullSpan) { plans.push({ t: t, move: true }); return; }
        if (rect.r1 === g.r1 && rect.r2 === g.r2) {
          if (dir === 'right' && rect.c1 > g.c1 && rect.c1 <= g.c2) { plans.push({ t: t, grow: true }); return; }
          if (dir === 'left' && rect.c1 >= g.c1 && rect.c2 <= g.c2 && w < g.c2 - g.c1 + 1) { plans.push({ t: t, shrink: true }); return; }
        }
        throw new Error(NOPE);
      }
    });
    if (!plans.length) return null;
    return function (wb) {
      sheet.tables = sheet.tables.map(function (t0) {
        const p = plans.find(function (x) { return x.t.id === t0.id; });
        if (!p) return t0;
        const t = OX.deepClone(t0), g = t0.ref;
        if (p.move) {
          if (dir === 'down') t.ref = { r1: g.r1 + h, c1: g.c1, r2: g.r2 + h, c2: g.c2 };
          else if (dir === 'up') t.ref = { r1: g.r1 - h, c1: g.c1, r2: g.r2 - h, c2: g.c2 };
          else if (dir === 'right') t.ref = { r1: g.r1, c1: g.c1 + w, r2: g.r2, c2: g.c2 + w };
          else t.ref = { r1: g.r1, c1: g.c1 - w, r2: g.r2, c2: g.c2 - w };
        } else if (dir === 'down') {
          t.ref = { r1: g.r1, c1: g.c1, r2: g.r2 + h, c2: g.c2 };
          fillCalcRows(sheet, t, rect.r1, rect.r2, function (r, c, f) { dput(sheet, r, c, f); });
        } else if (dir === 'up') {
          t.ref = { r1: g.r1, c1: g.c1, r2: g.r2 - h, c2: g.c2 };
        } else if (dir === 'right') {
          t.ref = { r1: g.r1, c1: g.c1, r2: g.r2, c2: g.c2 + w };
          const off = rect.c1 - g.c1;
          t.columns = insertColumns(sheet, t, off, w, t.ref);
          t.filters = remapFilters(t.filters, function (o) { return o >= off ? o + w : o; });
        } else {
          t.ref = { r1: g.r1, c1: g.c1, r2: g.r2, c2: g.c2 - w };
          const lo = rect.c1 - g.c1, hi = rect.c2 - g.c1;
          t.columns = t.columns.filter(function (col, i) { return i < lo || i > hi; });
          t.filters = remapFilters(t.filters, function (o) { return o < lo ? o : o > hi ? o - w : null; });
        }
        return t;
      });
      bump(wb);
      Ops.applyFilter(wb, sheet);
    };
  };

  /** Copy tables from sheet `src` to its duplicate `dst` with new unique names (references on dst follow). */
  T.copyTables = function (wb, src, dst) {
    if (!src.tables || !src.tables.length) return;
    const map = {};
    const old = dst.tables;
    dst.tables = [];
    src.tables.forEach(function (t) {
      // one at a time so each new name is taken before the next is chosen (Table3, Table4, ...)
      const nt = OX.deepClone(t);
      nt.id = nextId(wb);
      nt.name = T.uniqueName(wb, t.name.replace(/\d+$/, '') || 'Table');
      map[t.name.toLowerCase()] = nt.name;
      dst.tables = dst.tables.concat([nt]);
    });
    const upd = [];
    dst.cells.forEach(function (cell, k) {
      if (!cell.f || !hasSref(cell.f)) return;
      const ast = F.map(cell.f, function (n) {
        if (n.t === 'sref' && n.table && map[n.table.toLowerCase()]) return Object.assign({}, n, { table: map[n.table.toLowerCase()] });
        if (n.t === 'name' && !n.sheet && map[n.name.toLowerCase()]) return { t: 'name', name: map[n.name.toLowerCase()] };
        return undefined;
      });
      upd.push([k, Object.assign({}, cell, { f: ast, _deps: null })]);
    });
    upd.forEach(function (x) { wb._put(dst, x[0], x[1]); });
    void old;
    const tbl = dst.tables;
    wb.recordOp(function () { dst.tables = []; bump(wb); }, function () { dst.tables = tbl; bump(wb); });
    bump(wb);
  };

  /** Remove duplicate rows of the table (by the given column offsets); the table shrinks. Returns count removed. */
  T.removeDuplicates = function (wb, sheet, t, offsets) {
    const d = T.dataRows(t), g = t.ref;
    const seen = new Set(), keep = [];
    for (let r = d.r1; r <= d.r2; r++) {
      const key = offsets.map(function (o) { const v = sheet.getValue(r, g.c1 + o); return typeof v === 'string' ? 's' + v.toLowerCase() : typeof v + String(v); }).join('\u0000');
      if (seen.has(key)) continue;
      seen.add(key);
      keep.push(r);
    }
    const removed = d.r2 - d.r1 + 1 - keep.length;
    if (!removed) return 0;
    structural(wb, 'Remove Duplicates', function () {
      const rows = keep.map(function (r) { const row = []; for (let c = g.c1; c <= g.c2; c++) row.push(sheet.getCell(r, c) || null); return { r: r, row: row }; });
      for (let r = d.r1; r <= d.r2; r++) for (let c = g.c1; c <= g.c2; c++) sheet.cells.delete(r * 16384 + c);
      rows.forEach(function (x, i) {
        const dst = d.r1 + i;
        x.row.forEach(function (cell, j) {
          if (!cell) return;
          sheet.cells.set(dst * 16384 + g.c1 + j, cell.f && dst !== x.r ? Object.assign({}, cell, { f: F.translate(cell.f, dst - x.r, 0), _deps: null }) : cell);
        });
      });
      // pull the totals row (and anything below the table in its columns) up
      const moved = [];
      sheet.cells.forEach(function (cell, k) { const r = Math.floor(k / 16384), c = k % 16384; if (c >= g.c1 && c <= g.c2 && r > d.r2) moved.push([k, cell]); });
      moved.forEach(function (x) { sheet.cells.delete(x[0]); });
      moved.forEach(function (x) { sheet.cells.set(x[0] - removed * 16384, x[1]); });
      const spec = { r1: d.r2 + 1, c1: g.c1, r2: MAXR() - 1, c2: g.c2, dr: -removed, dc: 0 };
      wb.sheets.forEach(function (hs) {
        hs.cells.forEach(function (cell, k) {
          if (!cell.f) return;
          const res = F.adjustForMove(cell.f, Object.assign({ sheet: sheet.name, hostSheet: hs.name }, spec));
          if (res.changed) hs.cells.set(k, Object.assign({}, cell, { f: res.ast, _deps: null, _pass: undefined }));
        });
      });
      sheet.tables = sheet.tables.map(function (x) { return x.id === t.id ? Object.assign({}, x, { ref: { r1: g.r1, c1: g.c1, r2: g.r2 - removed, c2: g.c2 } }) : x; });
      Ops.applyFilter(wb, sheet);
    });
    return removed;
  };

  // ---------- sorting & filtering ----------
  T.sort = function (wb, sheet, t, keys) {
    const d = T.dataRows(t);
    if (d.r2 <= d.r1) return;
    Ops.sort(wb, sheet, { r1: d.r1, c1: t.ref.c1, r2: d.r2, c2: t.ref.c2 }, keys, false);
  };
  T.setFilter = function (wb, sheet, t, off, filter) {
    wb.tx('Filter', function () {
      const filters = Object.assign({}, t.filters || {});
      if (!filter) delete filters[off]; else filters[off] = filter;
      update(wb, sheet, t, { filters: filters, showFilterButton: true });
      Ops.applyFilter(wb, sheet);
    });
  };
  T.clearFilters = function (wb, sheet, t) {
    if (!Object.keys(t.filters || {}).length) return;
    wb.tx('Clear filter', function () { update(wb, sheet, t, { filters: {} }); Ops.applyFilter(wb, sheet); });
  };
  /** Union the rows hidden by each table's filters into `hidden`. */
  T.addHiddenRows = function (sheet, hidden) {
    if (sheet.advFilter && OX.DataTools) OX.DataTools.advancedHidden(sheet, hidden);
    (sheet.tables || []).forEach(function (t) {
      const fs = t.filters;
      const offs = fs ? Object.keys(fs) : [];
      if (!offs.length) return;
      const d = T.dataRows(t);
      for (let r = d.r1; r <= d.r2; r++) {
        for (let i = 0; i < offs.length; i++) {
          if (!Ops.testFilter(sheet, r, t.ref.c1 + parseInt(offs[i], 10), fs[offs[i]], t)) { hidden.add(r); break; }
        }
      }
    });
  };
  /** Rows a filter source covers: table data body, or a sheet AutoFilter's rows below its header. */
  T.filterRows = function (sheet, src) {
    if (src && src.columns) return T.dataRows(src);
    const lastRow = Math.min(src.r2, Math.max(sheet.usedExtent().r2, src.r1));
    return { r1: src.r1 + 1, r2: lastRow };
  };

  // Extended filter test: values, two conditions (and/or, wildcards, dates), dynamic date/average, top/bottom N, color.
  const statsCache = new WeakMap();
  function colStats(sheet, c, f, src) {
    let s = statsCache.get(f);
    if (s && s.ver === sheet.wb.version && s.c === c && s.sheet === sheet) return s;
    const rows = src ? T.filterRows(sheet, src) : { r1: 0, r2: sheet.usedExtent().r2 };
    const nums = [];
    for (let r = rows.r1; r <= rows.r2; r++) { const v = sheet.getValue(r, c); if (typeof v === 'number') nums.push(v); }
    nums.sort(function (a, b) { return a - b; });
    const avg = nums.length ? nums.reduce(function (a, b) { return a + b; }, 0) / nums.length : 0;
    s = { ver: sheet.wb.version, c: c, sheet: sheet, nums: nums, avg: avg };
    statsCache.set(f, s);
    return s;
  }
  function condValue(s) {
    const p = OX.NumFmt.parseInput(String(s === undefined || s === null ? '' : s));
    return p && typeof p.value === 'number' ? p.value : null;
  }
  function wildRe(s) {
    let out = '';
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '~' && i + 1 < s.length) { out += s[i + 1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); i++; }
      else if (ch === '*') out += '[\\s\\S]*';
      else if (ch === '?') out += '[\\s\\S]';
      else out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
    return new RegExp('^' + out + '$', 'i');
  }
  function testCond(v, text, cond) {
    if (!cond || !cond.op) return true;
    const s = String(cond.v === undefined || cond.v === null ? '' : cond.v);
    const tl = text.toLowerCase(), sl = s.toLowerCase();
    const n = condValue(s);
    switch (cond.op) {
      case 'contains': return tl.indexOf(sl) >= 0;
      case 'notContains': return tl.indexOf(sl) < 0;
      case 'begins': return tl.startsWith(sl);
      case 'ends': return tl.endsWith(sl);
      case 'notBegins': return !tl.startsWith(sl);
      case 'notEnds': return !tl.endsWith(sl);
      case 'eq': case 'ne': {
        let eq;
        if (n !== null && typeof v === 'number') eq = OX.numEq(v, n) || (cond.date && Math.floor(v) === Math.floor(n));
        else if (/[*?]/.test(s)) eq = wildRe(s).test(text);
        else eq = tl === sl;
        return cond.op === 'eq' ? eq : !eq;
      }
    }
    if (typeof v !== 'number' || n === null) return false;
    const x = cond.date ? Math.floor(v) : v, y = cond.date ? Math.floor(n) : n;
    switch (cond.op) {
      case 'gt': return x > y; case 'lt': return x < y; case 'ge': return x >= y; case 'le': return x <= y;
    }
    return true;
  }
  T.testCond = testCond;
  function todaySerial() { const d = new Date(); return OX.dateToSerial(d.getFullYear(), d.getMonth() + 1, d.getDate()); }
  T.todaySerial = todaySerial;
  function dynTest(v, dyn, today) {
    if (typeof v !== 'number') return false;
    const day = Math.floor(v);
    const d = OX.serialToDate(day), td = OX.serialToDate(today);
    if (!d || !td) return false;
    const q = function (m) { return Math.floor((m - 1) / 3); };
    const monthIdx = d.y * 12 + d.m - 1, tMonth = td.y * 12 + td.m - 1;
    const qIdx = d.y * 4 + q(d.m), tQ = td.y * 4 + q(td.m);
    const weekStart = today - td.dow;
    switch (dyn) {
      case 'today': return day === today;
      case 'yesterday': return day === today - 1;
      case 'tomorrow': return day === today + 1;
      case 'thisWeek': return day >= weekStart && day < weekStart + 7;
      case 'lastWeek': return day >= weekStart - 7 && day < weekStart;
      case 'nextWeek': return day >= weekStart + 7 && day < weekStart + 14;
      case 'thisMonth': return monthIdx === tMonth;
      case 'lastMonth': return monthIdx === tMonth - 1;
      case 'nextMonth': return monthIdx === tMonth + 1;
      case 'thisQuarter': return qIdx === tQ;
      case 'lastQuarter': return qIdx === tQ - 1;
      case 'nextQuarter': return qIdx === tQ + 1;
      case 'thisYear': return d.y === td.y;
      case 'lastYear': return d.y === td.y - 1;
      case 'nextYear': return d.y === td.y + 1;
      case 'yearToDate': return d.y === td.y && day <= today;
    }
    let m = /^Q([1-4])$/.exec(dyn);
    if (m) return q(d.m) === +m[1] - 1;
    m = /^M(\d{1,2})$/.exec(dyn);
    if (m) return d.m === +m[1];
    return true;
  }
  T.dynTest = dynTest;
  T.DYN_LABELS = [['today', 'Today'], ['yesterday', 'Yesterday'], ['tomorrow', 'Tomorrow'], ['thisWeek', 'This Week'], ['lastWeek', 'Last Week'], ['nextWeek', 'Next Week'],
    ['thisMonth', 'This Month'], ['lastMonth', 'Last Month'], ['nextMonth', 'Next Month'], ['thisQuarter', 'This Quarter'], ['lastQuarter', 'Last Quarter'], ['nextQuarter', 'Next Quarter'],
    ['thisYear', 'This Year'], ['lastYear', 'Last Year'], ['nextYear', 'Next Year'], ['yearToDate', 'Year to Date']];
  Ops.testFilter = function (sheet, r, c, f, src) {
    if (!f) return true;
    const v = sheet.getValue(r, c);
    let text = null;
    const tx = function () { if (text === null) text = Ops.displayText(sheet, r, c); return text; };
    if (f.values && !(OX.Ops.filterValueSet ? OX.Ops.filterValueSet(f.values).has(tx()) : f.values.indexOf(tx()) >= 0)) return false;
    if (f.cond || f.cond2) {
      const a = f.cond ? testCond(v, tx(), f.cond) : true;
      if (f.cond2) { const b = testCond(v, tx(), f.cond2); if (f.join === 'or' ? !(a || b) : !(a && b)) return false; }
      else if (!a) return false;
    }
    if (f.dyn) {
      if (f.dyn === 'aboveAverage' || f.dyn === 'belowAverage') {
        if (typeof v !== 'number') return false;
        const st = colStats(sheet, c, f, src);
        if (f.dyn === 'aboveAverage' ? !(v > st.avg) : !(v < st.avg)) return false;
      } else if (!dynTest(v, f.dyn, todaySerial())) return false;
    }
    if (f.top) {
      if (typeof v !== 'number') return false;
      const st = colStats(sheet, c, f, src);
      const nums = st.nums;
      if (!nums.length) return false;
      let k = Math.max(1, f.top.n || 10);
      if (f.top.percent) k = Math.max(1, Math.floor(nums.length * k / 100));
      k = Math.min(k, nums.length);
      if (f.top.bottom ? v > nums[k - 1] : v < nums[nums.length - k]) return false;
    }
    if (f.color && Ops.cellColor(sheet, r, c, f.color.by) !== String(f.color.color || '').toUpperCase()) return false;
    return true;
  };

  // ---------- table styles ----------
  const ACCENTS = ['#000000', '#4472C4', '#ED7D31', '#A5A5A5', '#FFC000', '#5B9BD5', '#70AD47'];
  const ACCENT_NAMES = ['Black', 'Blue', 'Orange', 'Gray', 'Gold', 'Light Blue', 'Green'];
  function mix(hex, t) {
    const n = parseInt(hex.slice(1), 16);
    const ch = function (x) { return Math.max(0, Math.min(255, Math.round(t >= 0 ? x + (255 - x) * t : x * (1 + t)))); };
    const r = ch((n >> 16) & 255), g = ch((n >> 8) & 255), b = ch(n & 255);
    return '#' + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1).toUpperCase();
  }
  function lum(hex) {
    const n = parseInt(hex.slice(1), 16);
    const f = function (x) { x /= 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); };
    return 0.2126 * f((n >> 16) & 255) + 0.7152 * f((n >> 8) & 255) + 0.0722 * f(n & 255);
  }
  /** Black or white, whichever reads better on `fill`. */
  function onFill(fill) { const L = lum(fill); return (1.05 / (L + 0.05)) >= ((L + 0.05) / 0.05) * 0.9 ? '#FFFFFF' : '#000000'; }
  T.textOn = onFill;
  const specCache = new Map();
  /** Parse a style name (Excel built-in names) into a rendering spec. Unknown names render like Medium 2. */
  T.styleSpec = function (name) {
    if (!name || name === 'None') return null;
    let s = specCache.get(name);
    if (s !== undefined) return s;
    const m = /^TableStyle(Light|Medium|Dark)(\d+)$/i.exec(name);
    let fam = 'medium', n = 2;
    if (m) { fam = m[1].toLowerCase(); n = parseInt(m[2], 10); }
    let pat, ai;
    if (fam === 'light') { pat = n <= 7 ? 'L1' : n <= 14 ? 'L2' : 'L3'; ai = (n - 1) % 7; }
    else if (fam === 'medium') { pat = n <= 7 ? 'M1' : n <= 14 ? 'M2' : n <= 21 ? 'M3' : 'M4'; ai = (n - 1) % 7; }
    else { pat = n <= 7 ? 'D1' : 'D2'; ai = n <= 7 ? (n - 1) % 7 : [0, 1, 3, 5][(n - 8) % 4]; }
    const A = ACCENTS[ai], neutral = ai === 0;
    s = {
      name: name, fam: fam, n: n, pat: pat, accent: A, accentName: ACCENT_NAMES[ai],
      t80: neutral ? '#D9D9D9' : mix(A, 0.8), t60: neutral ? '#BFBFBF' : mix(A, 0.6), t40: neutral ? '#A6A6A6' : mix(A, 0.4),
      s25: neutral ? '#595959' : mix(A, -0.25), s50: neutral ? '#262626' : mix(A, -0.5), body: neutral ? '#737373' : A
    };
    specCache.set(name, s);
    return s;
  };
  T.GALLERY = ['TableStyleLight1', 'TableStyleLight9', 'TableStyleLight14', 'TableStyleLight16',
    'TableStyleMedium2', 'TableStyleMedium3', 'TableStyleMedium4', 'TableStyleMedium7', 'TableStyleMedium9',
    'TableStyleDark1', 'TableStyleDark2', 'TableStyleDark7'];
  T.styleLabel = function (name) {
    const s = T.styleSpec(name);
    if (!s) return 'None';
    return s.accentName + ', Table Style ' + s.fam.charAt(0).toUpperCase() + s.fam.slice(1) + ' ' + s.n;
  };
  const thin = function (c) { return { s: 'thin', c: c }; };
  const dbl = function (c) { return { s: 'double', c: c }; };
  const medB = function (c) { return { s: 'medium', c: c }; };
  const WHITE = '#FFFFFF';
  /** Style patch for a role. role: {k:'h'|'d'|'t', sr, sc, fc, lc, top, bottom, left, right}. */
  function rolePatch(s, role) {
    const p = {};
    const A = s.accent, k = role.k;
    const fillWith = function (fill, bold) { p.fill = fill; p.color = onFill(fill); if (bold) p.b = true; };
    const outline = function (c) { if (role.top) p.bt = thin(c); if (role.bottom) p.bb = thin(c); if (role.left) p.bl = thin(c); if (role.right) p.br = thin(c); };
    const grid = function (c) { p.bt = thin(c); p.bb = thin(c); p.bl = thin(c); p.br = thin(c); };
    const stripe = role.sr || role.sc;
    switch (s.pat) {
      case 'L1':
        if (k === 'h') { p.b = true; p.bb = thin(A); }
        else if (k === 't') { p.b = true; p.bt = dbl(A); }
        else if (stripe) p.fill = s.t80;
        if (role.top) p.bt = p.bt || thin(A);
        if (role.bottom) p.bb = thin(A);
        break;
      case 'L2':
        if (k === 'h') fillWith(A, true);
        else if (k === 't') { p.b = true; p.bt = dbl(A); }
        else if (role.sr) { p.bt = thin(A); p.bb = thin(A); }
        else if (role.sc) { p.bl = thin(A); p.br = thin(A); }
        outline(A);
        break;
      case 'L3':
        grid(s.t40);
        if (k === 'h') { p.b = true; p.bb = thin(A); }
        else if (k === 't') { p.b = true; p.bt = dbl(A); }
        else if (stripe) p.fill = s.t80;
        outline(A);
        break;
      case 'M1':
        if (k === 'h') fillWith(A, true);
        else if (k === 't') { p.b = true; p.bt = dbl(A); }
        else { if (stripe) p.fill = s.t80; p.bt = thin(s.t40); p.bb = thin(s.t40); }
        if (role.top && k !== 'h') p.bt = thin(s.t40);
        if (role.bottom && k !== 't') p.bb = thin(s.t40);
        break;
      case 'M2':
        if (k === 'h') { fillWith(A, true); p.bb = medB(WHITE); }
        else if (k === 't') { fillWith(A, true); p.bt = medB(WHITE); }
        else {
          if (role.fc || role.lc) fillWith(A, true);
          else { p.fill = stripe ? s.t60 : s.t80; p.color = '#000000'; }
          p.bt = thin(WHITE); p.bb = thin(WHITE); p.bl = thin(WHITE); p.br = thin(WHITE);
        }
        break;
      case 'M3':
        grid(s.t40);
        if (k === 'h') fillWith(s.s25, true);
        else if (k === 't') { p.b = true; p.bt = dbl(A); }
        else if (stripe) p.fill = s.t80;
        break;
      case 'M4':
        grid(s.t40);
        if (k === 'h') { p.b = true; p.fill = s.t60; p.color = '#000000'; }
        else if (k === 't') { p.b = true; p.fill = s.t80; p.bt = dbl(A); }
        else { p.fill = stripe ? s.t60 : s.t80; p.color = '#000000'; }
        break;
      case 'D1':
        if (k === 'h') { fillWith(s.accent === '#000000' ? '#000000' : s.s50, true); p.bb = medB(WHITE); }
        else if (k === 't') { fillWith(s.accent === '#000000' ? '#262626' : s.s50, true); p.bt = dbl(WHITE); }
        else if (role.fc || role.lc) fillWith(s.s25, true);
        else fillWith(stripe ? s.s25 : s.body, false);
        break;
      case 'D2':
        if (k === 'h') fillWith('#000000', true);
        else if (k === 't') { p.b = true; p.fill = s.t80; p.color = '#000000'; p.bt = dbl('#000000'); }
        else { p.fill = stripe ? s.t60 : s.t80; p.color = '#000000'; }
        break;
    }
    if ((role.fc || role.lc) && k !== 'h') p.b = true;
    return p;
  }
  const patchCache = new Map();
  function patchFor(s, role) {
    const key = s.name + '|' + role.k + (role.sr ? 1 : 0) + (role.sc ? 1 : 0) + (role.fc ? 1 : 0) + (role.lc ? 1 : 0) + (role.top ? 1 : 0) + (role.bottom ? 1 : 0) + (role.left ? 1 : 0) + (role.right ? 1 : 0);
    let p = patchCache.get(key);
    if (!p) { p = rolePatch(s, role); if (!Object.keys(p).length) p = null; patchCache.set(key, p); if (patchCache.size > 5000) patchCache.clear(); }
    return p;
  }
  T.rolePatch = function (styleName, role) { const s = T.styleSpec(styleName); return s ? patchFor(s, role) : null; };
  // banding follows visible rows when a filter hides some (cached per filter state)
  const bandCache = new WeakMap();
  function bandIndex(sheet, t, r, d) {
    const fh = sheet.filterHidden;
    if (!fh || !fh.size) return r - d.r1;
    let m = bandCache.get(fh);
    if (!m) { m = new Map(); bandCache.set(fh, m); }
    const key = t.id + ':' + d.r1 + ':' + d.r2;
    let arr = m.get(key);
    if (!arr) {
      arr = new Int32Array(d.r2 - d.r1 + 1);
      let k = 0;
      for (let rr = d.r1; rr <= d.r2; rr++) { arr[rr - d.r1] = k; if (!fh.has(rr)) k++; }
      m.set(key, arr);
    }
    return arr[r - d.r1];
  }
  /** Display style patch of the table style at (r, c) of table t (null if none). */
  T.cellStyle = function (sheet, t, r, c) {
    const s = T.styleSpec(t.style);
    if (!s) return null;
    const g = t.ref, d = T.dataRows(t);
    const k = t.headerRow && r === g.r1 ? 'h' : t.totalsRow && r === g.r2 ? 't' : 'd';
    const role = { k: k, top: r === g.r1, bottom: r === g.r2, left: c === g.c1, right: c === g.c2 };
    if (k === 'd') {
      if (t.showBandedRows) role.sr = bandIndex(sheet, t, r, d) % 2 === 0;
      if (t.showBandedColumns) role.sc = (c - g.c1) % 2 === 0;
    }
    if (t.showFirstColumn && c === g.c1) role.fc = true;
    if (t.showLastColumn && c === g.c2) role.lc = true;
    return patchFor(s, role);
  };
  OX.styleLayers = OX.styleLayers || [];
  OX.styleLayers.push(function tableStyleLayer(sheet, r, c) {
    const ts = sheet.tables;
    if (!ts || !ts.length) return null;
    for (let i = 0; i < ts.length; i++) {
      const g = ts[i].ref;
      if (r >= g.r1 && r <= g.r2 && c >= g.c1 && c <= g.c2) return T.cellStyle(sheet, ts[i], r, c);
    }
    return null;
  });

  // ---------- file-format helpers ----------
  /** After loading: show references to a cell's own table unqualified ([@Col]) like Excel does. */
  T.unqualifyOwn = function (sheet, t) {
    const lo = t.name.toLowerCase();
    const strip = function (ast) {
      let hit = false;
      F.walk(ast, function (n) { if (n.t === 'sref' && n.table && n.table.toLowerCase() === lo) hit = true; });
      if (!hit) return null;
      return F.map(ast, function (n) { return n.t === 'sref' && n.table && n.table.toLowerCase() === lo ? Object.assign({}, n, { table: null }) : undefined; });
    };
    const g = t.ref;
    sheet.cells.forEach(function (cell, k) {
      const r = Math.floor(k / 16384), c = k % 16384;
      if (!cell.f || r < g.r1 || r > g.r2 || c < g.c1 || c > g.c2) return;
      const a = strip(cell.f);
      if (a) sheet.cells.set(k, Object.assign({}, cell, { f: a }));
    });
    t.columns.forEach(function (col) {
      if (!col.calcFormula) return;
      try { const a = strip(F.parse(col.calcFormula)); if (a) col.calcFormula = '=' + F.toString(a); } catch (e) { /* keep */ }
    });
  };
  /** Copy of a formula AST with every structured reference qualified by its table and in canonical file form. */
  T.qualifyForFile = function (wb, sheet, r, c, ast) {
    let need = false;
    F.walk(ast, function (n) { if (n.t === 'sref') need = true; });
    if (!need) return ast;
    return F.map(ast, function (n) {
      if (n.t !== 'sref') return undefined;
      let table = n.table;
      if (!table) { const t = T.at(sheet, r, c); table = t ? t.name : null; }
      if (!table) return { t: 'referr', sheet: null };
      return Object.assign({}, n, { table: table, file: true });
    });
  };
  /** Calculated-column formula of column idx in file form (no '='), or null. */
  T.calcFormulaForFile = function (wb, sheet, t, idx) {
    const col = t.columns[idx];
    if (!col || !col.calcFormula) return null;
    const d = T.dataRows(t), c = t.ref.c1 + idx;
    let ast = formulaAt(sheet, d.r1, c);
    if (!ast) { try { ast = F.parse(col.calcFormula); } catch (e) { return null; } }
    return T.qualifyForFile(wb, sheet, d.r1, c, ast);
  };
})(globalThis.OX = globalThis.OX || {});
