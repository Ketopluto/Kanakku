/* Workbook model, formula evaluator and recalculation (dependency-ordered, with dynamic-array spills).
 * Cell objects are treated as immutable by mutation APIs (replaced, never edited), except for computed
 * fields (val, arr, _pass, _st) that the calculator writes. */
(function (OX) {
  'use strict';
  const F = OX.Formula;

  // Sentinel for omitted function arguments, e.g. IF(A1,,2)
  const MISSING = Object.freeze({ missing: true });
  OX.MISSING = MISSING;

  // ---------- Reference values ----------
  class Ref {
    constructor(sheet, r1, c1, r2, c2) { this.sheet = sheet; this.r1 = r1; this.c1 = c1; this.r2 = r2; this.c2 = c2; }
    get rows() { return this.r2 - this.r1 + 1; }
    get cols() { return this.c2 - this.c1 + 1; }
    isCell() { return this.r1 === this.r2 && this.c1 === this.c2; }
    toString() { return OX.rangeAddr(this.r1, this.c1, this.r2, this.c2); }
  }
  OX.Ref = Ref;

  // ---------- Styles ----------
  const styleCache = new Map();
  OX.Style = {
    intern: function (s) {
      if (!s) return null;
      const clean = {};
      Object.keys(s).sort().forEach(function (k) { if (s[k] !== null && s[k] !== undefined && s[k] !== false && s[k] !== '') clean[k] = s[k]; });
      if (clean.nf === 'General') delete clean.nf;
      const keys = Object.keys(clean);
      if (!keys.length) return null;
      const key = JSON.stringify(clean);
      let st = styleCache.get(key);
      if (!st) { st = Object.freeze(clean); styleCache.set(key, st); }
      return st;
    },
    merge: function (base, patch) {
      const o = Object.assign({}, base || {});
      for (const k in patch) {
        if (patch[k] === null || patch[k] === undefined) delete o[k];
        else o[k] = patch[k];
      }
      return OX.Style.intern(o);
    }
  };

  // ---------- Sheet ----------
  let sheetIdSeq = 1;
  class Sheet {
    constructor(wb, name) {
      this.wb = wb;
      this.id = sheetIdSeq++;
      this.name = name;
      this.cells = new Map();
      this.colWidths = new Map();
      this.rowHeights = new Map();
      this.autoRows = new Set(); // rows whose height follows their content (wrapped text), not set by hand
      this.rowLevels = new Map(); // outline (Group): row -> level 1..7
      this.colLevels = new Map(); // outline (Group): column -> level 1..7
      this.hiddenRows = new Set();
      this.hiddenCols = new Set();
      this.filterHidden = new Set();
      this.colStyles = new Map();
      this.rowStyles = new Map();
      this.merges = [];
      this.freezeRows = 0;
      this.freezeCols = 0;
      this.condFormats = [];
      this.validations = [];
      this.autoFilter = null;
      this.tables = [];            // Excel tables (ListObjects), see js/core/tables.js
      this.charts = [];
      this.defaultColWidth = 64;
      this.defaultRowHeight = 20;
      this.spillMap = new Map();   // key -> anchor key (current calc pass)
      this.tabColor = null;
      this.showGrid = true;
      this.zoom = 1;
    }
    getCell(r, c) { return this.cells.get(r * 16384 + c); }
    colWidth(c) { return this.hiddenCols.has(c) ? 0 : (this.colWidths.has(c) ? this.colWidths.get(c) : this.defaultColWidth); }
    rowHeight(r) { return (this.hiddenRows.has(r) || this.filterHidden.has(r)) ? 0 : (this.rowHeights.has(r) ? this.rowHeights.get(r) : this.defaultRowHeight); }
    isRowHidden(r) { return this.hiddenRows.has(r) || this.filterHidden.has(r); }
    isRowFiltered(r) { return this.filterHidden.has(r); }

    /** Computed value at (r,c) for display/outside use (after recalc). */
    getValue(r, c) {
      const k = r * 16384 + c;
      const cell = this.cells.get(k);
      if (cell) {
        if (cell.f) return cell.val === undefined ? null : cell.val;
        if (cell.v !== undefined && cell.v !== null) return cell.v;
      }
      const a = this.spillMap.get(k);
      if (a !== undefined) {
        const ac = this.cells.get(a);
        if (ac && ac.arr) return ac.arr[r - OX.keyRow(a)][c - OX.keyCol(a)];
      }
      return null;
    }
    /** Is the cell spilled into by a dynamic array (and not the anchor)? */
    spillAnchor(r, c) { const a = this.spillMap.get(r * 16384 + c); return a === undefined ? null : { r: OX.keyRow(a), c: OX.keyCol(a) }; }

    /** Effective style: cell style, else row style, else column style. */
    styleAt(r, c) {
      const cell = this.cells.get(r * 16384 + c);
      if (cell && cell.s !== undefined) return cell.s;
      const rs = this.rowStyles.get(r);
      if (rs) return rs;
      return this.colStyles.get(c) || null;
    }

    /**
     * Style used for display/print/export: the stored cell style merged over any style layers
     * (e.g. table styles). Layers: OX.styleLayers = [fn(sheet, r, c) -> style patch | null].
     */
    displayStyle(r, c) {
      const base = this.styleAt(r, c);
      const layers = OX.styleLayers;
      if (!layers || !layers.length) return base;
      let out = null;
      for (let i = 0; i < layers.length; i++) {
        const p = layers[i](this, r, c);
        if (p) out = Object.assign(out || {}, p);
      }
      if (!out) return base;
      // explicit cell formatting wins over layer formatting
      return Object.assign(out, base || {});
    }

    /** Text the user edits in the formula bar. */
    getInput(r, c) {
      const cell = this.getCell(r, c);
      if (!cell) return '';
      if (cell.f) return '=' + F.toString(cell.f);
      const v = cell.v;
      if (v === null || v === undefined) return '';
      if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
      if (v instanceof OX.FormulaError) return v.code;
      if (typeof v === 'number') {
        const nf = cell.s && cell.s.nf;
        if (nf && OX.NumFmt.isDateFormat(nf)) {
          const hasDate = /[dy]/i.test(nf.replace(/"[^"]*"/g, '')) || /m{3,}/i.test(nf);
          const hasTime = /[hs]/i.test(nf.replace(/"[^"]*"/g, ''));
          const fmt = (hasDate || !hasTime) && Math.floor(v) !== 0 ? (hasTime || v % 1 ? 'm/d/yyyy h:mm:ss' : 'm/d/yyyy') : 'h:mm:ss';
          if (v >= 0) return OX.NumFmt.format(v, fmt).text.replace(/ 0:00:00$/, '');
        }
        if (nf && /%/.test(nf) && !/"[^"]*%/.test(nf)) return OX.numToString(OX.round15(v * 100)) + '%';
        return OX.numToString(v);
      }
      const s = String(v);
      if (cell.q) return "'" + s;
      // text that would otherwise be interpreted as number/formula gets the quote prefix
      if (s[0] === '=' || (OX.NumFmt.parseInput(s).value !== s && !(cell.s && cell.s.nf === '@'))) return "'" + s;
      return s;
    }

    /** Extent of used cells {r2, c2} (-1 if empty). */
    usedExtent() {
      if (this._extent) return this._extent;
      let r2 = -1, c2 = -1;
      this.cells.forEach(function (cell, k) {
        if (!cellHasContent(cell)) return;
        const r = Math.floor(k / 16384), c = k % 16384;
        if (r > r2) r2 = r;
        if (c > c2) c2 = c;
      });
      this.spillMap.forEach(function (a, k) { const r = Math.floor(k / 16384), c = k % 16384; if (r > r2) r2 = r; if (c > c2) c2 = c; });
      this._extent = { r2: r2, c2: c2 };
      return this._extent;
    }
    /** Keep cached extents current after a cell write (O(1)); a removal on the boundary forces a rescan. */
    noteWrite(r, c, oldCell, newCell) {
      const had = cellHasContent(oldCell), has = cellHasContent(newCell);
      const e = this._extent;
      if (e) {
        if (has) { if (r > e.r2) e.r2 = r; if (c > e.c2) e.c2 = c; }
        else if (had && (r === e.r2 || c === e.c2)) this._extent = null;
      }
      const f = this._fext;
      if (f) {
        if (newCell) { if (r > f.r2) f.r2 = r; if (c > f.c2) f.c2 = c; }
        else if (oldCell && (r === f.r2 || c === f.c2)) this._fext = null;
      }
    }
    invalidateExtents() { this._extent = null; this._fext = null; }

    /** Extent including formatted-but-empty cells. */
    formattedExtent() {
      if (this._fext) return { r2: this._fext.r2, c2: this._fext.c2 };
      let r2 = -1, c2 = -1;
      this.cells.forEach(function (cell, k) {
        const r = Math.floor(k / 16384), c = k % 16384;
        if (r > r2) r2 = r;
        if (c > c2) c2 = c;
      });
      this._fext = { r2: r2, c2: c2 };
      return { r2: r2, c2: c2 };
    }

    mergeAt(r, c) {
      for (let i = 0; i < this.merges.length; i++) {
        const m = this.merges[i];
        if (r >= m.r1 && r <= m.r2 && c >= m.c1 && c <= m.c2) return m;
      }
      return null;
    }
  }
  OX.Sheet = Sheet;
  OX.styleLayers = OX.styleLayers || [];
  OX.txHooks = OX.txHooks || []; // fn(wb, tx): runs before a top-level transaction commits (changes join that undo step)

  function cellHasContent(cell) {
    return !!(cell && (cell.f || (cell.v !== null && cell.v !== undefined)));
  }
  OX.cellHasContent = cellHasContent;

  // ---------- Workbook ----------
  class Workbook {
    constructor() {
      this.sheets = [];
      this.names = new Map(); // UPPER name -> {name, ast, sheet (scope name or null)}
      this.activeSheet = 0;
      this.version = 0;
      this.pass = 0;
      this.undoStack = [];
      this.redoStack = [];
      this._tx = null;
      this.listeners = [];
      this.circular = [];
      this.props = { title: '', author: '' };
      this.calcMode = 'auto';
    }

    static create(nSheets) {
      const wb = new Workbook();
      for (let i = 0; i < (nSheets || 1); i++) wb.sheets.push(new Sheet(wb, 'Sheet' + (i + 1)));
      return wb;
    }

    on(fn) { this.listeners.push(fn); }
    emit(evt) { this.listeners.forEach(function (fn) { try { fn(evt); } catch (e) { console.error(e); } }); }

    getSheet(name) {
      if (name === null || name === undefined) return null;
      const lo = String(name).toLowerCase();
      for (let i = 0; i < this.sheets.length; i++) if (this.sheets[i].name.toLowerCase() === lo) return this.sheets[i];
      return null;
    }
    sheetById(id) { return this.sheets.find(function (s) { return s.id === id; }) || null; }
    sheetIndex(sheet) { return this.sheets.indexOf(sheet); }

    // ----- transactions / undo -----
    beginTx(label) {
      if (this._tx) { this._tx.depth++; return; }
      this._tx = { label: label || '', cells: new Map(), ops: [], depth: 1 };
    }
    commitTx() {
      const tx = this._tx;
      if (!tx) return;
      // pre-commit hooks (e.g. table header edits rename columns) run inside the same undo step
      if (tx.depth === 1 && !tx._hooked && OX.txHooks && OX.txHooks.length && (tx.cells.size || tx.ops.length)) {
        tx._hooked = true;
        for (let i = 0; i < OX.txHooks.length; i++) { try { OX.txHooks[i](this, tx); } catch (e) { console.error(e); } }
      }
      if (--tx.depth > 0) return;
      this._tx = null;
      if (tx.cells.size || tx.ops.length) {
        // Undo history is bounded by memory weight (cells retained), not just step count, so editing
        // very large workbooks can't exhaust memory through the undo stack.
        tx.weight = tx.cells.size + tx.ops.reduce(function (a, o) { return a + (o.weight || 1); }, 0);
        this.undoStack.push(tx);
        this.undoWeight = (this.undoWeight || 0) + tx.weight;
        while (this.undoStack.length > 1 && (this.undoStack.length > 200 || this.undoWeight > Workbook.UNDO_WEIGHT_LIMIT)) {
          this.undoWeight -= this.undoStack.shift().weight || 0;
        }
        this.redoStack = [];
      }
      this.version++;
      this.recalc(tx);
      this.emit({ type: 'change', label: tx.label, tx: tx });
    }
    /** Run fn inside a transaction (undoable unit). */
    tx(label, fn) {
      this.beginTx(label);
      try { return fn(); } finally { this.commitTx(); }
    }
    recordOp(undo, redo, weight) { if (this._tx) this._tx.ops.push({ undo: undo, redo: redo, weight: weight || 1, seq: this._tx.cells.size + this._tx.ops.length }); }

    _put(sheet, key, cell) {
      const old = sheet.cells.get(key);
      if (this._tx) {
        const tk = sheet.id * 34359738368 + key;   // numeric composite key (cell keys < 2^35): much faster than strings
        const rec = this._tx.cells.get(tk);
        if (rec) rec.after = cell;
        else this._tx.cells.set(tk, { sheet: sheet, key: key, before: old || null, after: cell });
      }
      if (cell) sheet.cells.set(key, cell); else sheet.cells.delete(key);
      sheet.noteWrite(Math.floor(key / 16384), key % 16384, old, cell);
    }

    canUndo() { return this.undoStack.length > 0; }
    canRedo() { return this.redoStack.length > 0; }
    undo() {
      const tx = this.undoStack.pop();
      if (!tx) return null;
      this.undoWeight = (this.undoWeight || 0) - (tx.weight || 0);
      // ops in reverse; cells restored
      for (let i = tx.ops.length - 1; i >= 0; i--) tx.ops[i].undo();
      this.sheets.forEach(function (sh) { sh.invalidateExtents(); });
      tx.cells.forEach(function (rec) { if (rec.before) rec.sheet.cells.set(rec.key, rec.before); else rec.sheet.cells.delete(rec.key); });
      this.sheets.forEach(function (sh) { sh.invalidateExtents(); });
      this.redoStack.push(tx);
      this.version++;
      this.recalc(tx);
      this.emit({ type: 'change', label: 'undo' });
      return tx;
    }
    redo() {
      const tx = this.redoStack.pop();
      if (!tx) return null;
      this.undoWeight = (this.undoWeight || 0) + (tx.weight || 0);
      tx.cells.forEach(function (rec) { if (rec.after) rec.sheet.cells.set(rec.key, rec.after); else rec.sheet.cells.delete(rec.key); });
      for (let i = 0; i < tx.ops.length; i++) tx.ops[i].redo();
      this.sheets.forEach(function (sh) { sh.invalidateExtents(); });
      this.undoStack.push(tx);
      this.version++;
      this.recalc(tx);
      this.emit({ type: 'change', label: 'redo' });
      return tx;
    }

    // ----- cell mutation API -----
    /** Low-level: replace cell content fields, keep style unless given. fields: {v, f, s, q, n} */
    putCell(sheet, r, c, fields) {
      const key = r * 16384 + c;
      const old = sheet.cells.get(key);
      const cell = Object.assign({}, old ? { s: old.s, n: old.n } : {}, fields);
      if (old && old.s !== undefined && !('s' in fields)) cell.s = old.s;
      if (cell.s === undefined && !old) {
        const inherited = sheet.styleAt(r, c);
        if (inherited) cell.s = inherited;
      }
      delete cell.val; delete cell.arr; delete cell._pass; delete cell._st; delete cell._deps;
      if (!cell.f) delete cell.f;
      if (cell.v === undefined) delete cell.v;
      const empty = !cell.f && (cell.v === null || cell.v === undefined) && !cell.s && !cell.n;
      this._put(sheet, key, empty ? null : cell);
    }

    /** Set what the user typed. Returns {ok:true} or {ok:false, error}. */
    setInput(sheet, r, c, text) {
      const p = OX.NumFmt.parseInput(text);
      const old = sheet.getCell(r, c);
      const curStyle = old && old.s !== undefined ? old.s : sheet.styleAt(r, c);
      if (p.formula !== undefined) {
        let ast;
        try { ast = F.parse(p.formula); } catch (e) {
          return { ok: false, error: e instanceof OX.ParseError ? e.message : String(e) };
        }
        let s = curStyle;
        this.putCell(sheet, r, c, { f: ast, v: undefined, s: s, q: undefined });
        return { ok: true };
      }
      if (curStyle && curStyle.nf === '@' && text !== null && text !== '') {
        this.putCell(sheet, r, c, { v: String(text), f: undefined, s: curStyle, q: undefined });
        return { ok: true };
      }
      let s = curStyle;
      if (p.fmt && (!curStyle || !curStyle.nf || (OX.NumFmt.isDateFormat(p.fmt) && !OX.NumFmt.isDateFormat(curStyle.nf) && false))) {
        s = OX.Style.merge(curStyle, { nf: p.fmt });
      }
      this.putCell(sheet, r, c, { v: p.value, f: undefined, s: s, q: p.text ? true : undefined });
      return { ok: true };
    }

    setStyle(sheet, r, c, style) {
      const key = r * 16384 + c;
      const old = sheet.cells.get(key);
      const cell = Object.assign({}, old || {});
      cell.s = style || undefined;
      delete cell.val; delete cell.arr; delete cell._pass; delete cell._st; delete cell._deps;
      if (old && old.f) { cell.val = old.val; cell.arr = old.arr; }
      const empty = !cell.f && (cell.v === null || cell.v === undefined) && !cell.s && !cell.n;
      this._put(sheet, key, empty ? null : cell);
    }

    setNote(sheet, r, c, note) {
      const key = r * 16384 + c;
      const old = sheet.cells.get(key);
      const cell = Object.assign({}, old || {});
      if (note) cell.n = note; else delete cell.n;
      delete cell._deps;
      const empty = !cell.f && (cell.v === null || cell.v === undefined) && !cell.s && !cell.n;
      this._put(sheet, key, empty ? null : cell);
    }

    // property setters with undo support
    setMapValue(map, k, v) {
      const had = map.has(k), old = map.get(k);
      if (v === undefined || v === null) map.delete(k); else map.set(k, v);
      this.recordOp(function () { if (had) map.set(k, old); else map.delete(k); },
        function () { if (v === undefined || v === null) map.delete(k); else map.set(k, v); });
    }
    setSetMember(set, k, on) {
      const had = set.has(k);
      if (on) set.add(k); else set.delete(k);
      this.recordOp(function () { if (had) set.add(k); else set.delete(k); }, function () { if (on) set.add(k); else set.delete(k); });
    }
    setProp(obj, k, v) {
      const old = obj[k];
      obj[k] = v;
      this.recordOp(function () { obj[k] = old; }, function () { obj[k] = v; });
    }

    // ----- names -----
    defineName(name, formula, scopeSheet) {
      const up = name.toUpperCase();
      if (!/^[A-Za-z_\\][A-Za-z0-9_.]*$/.test(name) || OX.parseRange(name) || up === 'TRUE' || up === 'FALSE' || /^R\d*C\d*$/i.test(name)) {
        throw new Error('Invalid name: ' + name);
      }
      const ast = F.parse(String(formula).replace(/^=?/, '='));
      const key = (scopeSheet ? scopeSheet.toLowerCase() + '!' : '') + up;
      const old = this.names.get(key);
      const entry = { name: name, ast: ast, sheet: scopeSheet || null };
      const names = this.names;
      names.set(key, entry);
      const self = this;
      this.recordOp(function () { if (old) names.set(key, old); else names.delete(key); self._namesVer = (self._namesVer || 0) + 1; },
        function () { names.set(key, entry); self._namesVer = (self._namesVer || 0) + 1; });
      this._namesVer = (this._namesVer || 0) + 1;
      this.version++;
    }
    deleteName(name, scopeSheet) {
      const key = (scopeSheet ? scopeSheet.toLowerCase() + '!' : '') + name.toUpperCase();
      const old = this.names.get(key);
      if (!old) return;
      const names = this.names;
      names.delete(key);
      const self = this;
      this.recordOp(function () { names.set(key, old); self._namesVer = (self._namesVer || 0) + 1; }, function () { names.delete(key); self._namesVer = (self._namesVer || 0) + 1; });
      this._namesVer = (this._namesVer || 0) + 1;
      this.version++;
    }
    lookupName(name, sheet) {
      const up = name.toUpperCase();
      if (sheet) {
        const local = this.names.get(sheet.name.toLowerCase() + '!' + up);
        if (local) return local;
      }
      return this.names.get(up) || null;
    }

    // ----- evaluation -----
    /** Evaluate a formula string/AST in the context of a cell, returning a scalar or matrix (no spill). */
    evaluateFormula(src, sheet, r, c) {
      const ast = typeof src === 'string' ? F.parse(src) : src;
      const ctx = { wb: this, sheet: sheet, row: r || 0, col: c || 0 };
      let v = this.eval(ast, ctx);
      return finalizeValue(this, v, true);
    }

    eval(n, ctx) {
      switch (n.t) {
        case 'num': return n.v;
        case 'str': return n.v;
        case 'bool': return n.v;
        case 'err': return OX.err(n.v);
        case 'missing': return MISSING;
        case 'referr': return OX.Err.REF;
        case 'paren': return this.eval(n.a, ctx);
        case 'ref': {
          const sh = n.sheet ? this.getSheet(n.sheet) : ctx.sheet;
          if (!sh) return OX.Err.REF;
          return new Ref(sh, n.r1, n.c1, n.r2, n.c2);
        }
        case 'name': return this.evalName(n, ctx);
        case 'sref': return OX.Tables ? OX.Tables.evalRef(this, n, ctx) : OX.Err.REF;
        case 'arr': {
          const self = this;
          return n.rows.map(function (row) { return row.map(function (x) { return self.eval(x, ctx); }); });
        }
        case 'fn': return this.callFunction(n, ctx);
        case 'un': {
          const a = this.deref(this.eval(n.a, ctx));
          return mapUnary(a, n.op === '-' ? function (x) { return -OX.toNumber(x); } : function (x) { return x; /* unary plus keeps value */ });
        }
        case 'pct': {
          const a = this.deref(this.eval(n.a, ctx));
          return mapUnary(a, function (x) { return OX.toNumber(x) / 100; });
        }
        case 'bin': {
          if (n.op === ':') {
            const a = this.eval(n.a, ctx), b = this.eval(n.b, ctx);
            if (a instanceof OX.FormulaError) return a;
            if (b instanceof OX.FormulaError) return b;
            if (!(a instanceof Ref) || !(b instanceof Ref) || a.sheet !== b.sheet) return OX.Err.VALUE;
            return new Ref(a.sheet, Math.min(a.r1, b.r1), Math.min(a.c1, b.c1), Math.max(a.r2, b.r2), Math.max(a.c2, b.c2));
          }
          const a = this.deref(this.eval(n.a, ctx));
          const b = this.deref(this.eval(n.b, ctx));
          return binary(n.op, a, b);
        }
      }
      return OX.Err.VALUE;
    }

    evalName(n, ctx) {
      // LET / LAMBDA variables
      if (ctx.vars && !n.sheet) {
        const up = n.name.toUpperCase();
        for (let s = ctx.vars; s; s = s.parent) if (Object.prototype.hasOwnProperty.call(s.map, up)) return s.map[up];
      }
      const scope = n.sheet ? this.getSheet(n.sheet) : ctx.sheet;
      const def = this.lookupName(n.name, scope);
      if (!def) { const tr = !n.sheet && OX.Tables ? OX.Tables.nameRef(this, n.name) : null; return tr || OX.Err.NAME; }
      ctx._nameDepth = (ctx._nameDepth || 0) + 1;
      if (ctx._nameDepth > 50) { ctx._nameDepth--; return OX.Err.NAME; }
      const hostSheet = def.sheet ? this.getSheet(def.sheet) : (ctx.sheet || this.sheets[0]);
      const v = this.eval(def.ast, Object.assign({}, ctx, { sheet: hostSheet }));
      ctx._nameDepth--;
      return v;
    }

    callFunction(n, ctx) {
      const def = OX.Functions[n.name];
      if (!def) {
        // LET-bound (or workbook-level named) LAMBDA called by name, e.g. =LET(f,LAMBDA(x,x*2),f(3))
        let lam = null;
        for (let s = ctx.vars; s; s = s.parent) {
          if (Object.prototype.hasOwnProperty.call(s.map, n.name)) { lam = s.map[n.name]; break; }
        }
        if (!lam && !ctx.vars) {
          const nd = this.lookupName(n.name, ctx.sheet);
          if (nd) lam = this.eval(nd.ast, ctx);
        }
        if (lam && lam.lambda && OX.callLambda) {
          const args = new Array(n.args.length);
          for (let i = 0; i < n.args.length; i++) args[i] = this.eval(n.args[i], ctx);
          return OX.callLambda(lam, args);
        }
        return OX.Err.NAME;
      }
      if (def.lazy) {
        try { return def.fn(n.args, ctx, this); } catch (e) { if (e instanceof OX.FormulaError) return e; throw e; }
      }
      const nargs = n.args.length;
      if ((def.min !== undefined && nargs < def.min) || (def.max !== undefined && def.max >= 0 && nargs > def.max)) return OX.Err.VALUE;
      const args = new Array(nargs);
      for (let i = 0; i < nargs; i++) args[i] = this.eval(n.args[i], ctx);
      return this.invoke(def, args, ctx);
    }

    invoke(def, args, ctx) {
      try {
        if (def.scalar) {
          // deref scalar args, broadcast over arrays (dynamic-array lifting)
          let lift = false, R = 1, C = 1;
          const arrayArgs = def.arrayArgs || [];
          for (let i = 0; i < args.length; i++) {
            if (arrayArgs.indexOf(i) >= 0) continue;
            let a = args[i];
            if (a instanceof Ref) { a = a.isCell() ? this.cellValue(a.sheet, a.r1, a.c1) : this.matrix(a); args[i] = a; }
            if (Array.isArray(a)) {
              if (a.length === 1 && a[0].length === 1) { args[i] = a[0][0]; continue; }
              lift = true; R = Math.max(R, a.length); C = Math.max(C, a[0].length);
            }
          }
          if (!lift) return def.fn(args, ctx);
          if (R * C > MAX_ARRAY_CELLS) throw OX.Err.NUM;
          const out = [];
          for (let i = 0; i < R; i++) {
            const row = [];
            for (let j = 0; j < C; j++) {
              const sa = args.map(function (a, k) {
                if (arrayArgs.indexOf(k) >= 0 || !Array.isArray(a)) return a;
                const ri = a.length === 1 ? 0 : i, ci = a[0].length === 1 ? 0 : j;
                if (ri >= a.length || ci >= a[0].length) return OX.Err.NA;
                return a[ri][ci];
              });
              let v;
              try { v = def.fn(sa, ctx); } catch (e) { if (e instanceof OX.FormulaError) v = e; else throw e; }
              row.push(Array.isArray(v) ? v[0][0] : v);
            }
            out.push(row);
          }
          return out;
        }
        return def.fn(args, ctx);
      } catch (e) {
        if (e instanceof OX.FormulaError) return e;
        if (e instanceof RangeError) return OX.Err.NUM;
        throw e;
      }
    }

    /** Ref -> scalar (single cell) or matrix; other values pass through. */
    deref(v) {
      if (v instanceof Ref) {
        if (v.isCell()) return this.cellValue(v.sheet, v.r1, v.c1);
        return this.matrix(v);
      }
      return v;
    }

    /** Value of a cell during calculation (evaluates the cell first if needed). */
    cellValue(sheet, r, c) {
      const k = r * 16384 + c;
      const cell = sheet.cells.get(k);
      if (cell) {
        if (cell.f) { this.ensureCalc(sheet, k, cell); return cell.val === undefined ? null : cell.val; }
        if (cell.v !== undefined && cell.v !== null) return cell.v;
      }
      return this.spillValue(sheet, k, r, c);
    }

    spillValue(sheet, k, r, c) {
      let a = sheet.spillMap.get(k);
      if (a === undefined && sheet._prevSpill && sheet._prevSpill.size) {
        // anchor not calculated yet this pass?
        const pa = sheet._prevSpill.get(k);
        if (pa !== undefined) {
          const ac = sheet.cells.get(pa);
          if (ac && ac.f && ac._pass !== this.pass) { this.ensureCalc(sheet, pa, ac); a = sheet.spillMap.get(k); }
        }
      }
      if (a !== undefined) {
        const ac = sheet.cells.get(a);
        if (ac && ac.arr) {
          const v = ac.arr[r - Math.floor(a / 16384)][c - a % 16384];
          return v;
        }
      }
      return null;
    }

    /** Matrix of values for a range (whole-column/row refs are trimmed to the used area). */
    matrix(ref) {
      let r2 = ref.r2, c2 = ref.c2;
      const area = (r2 - ref.r1 + 1) * (c2 - ref.c1 + 1);
      if (area > 100000) {
        const ext = ref.sheet.usedExtent();
        r2 = Math.min(r2, Math.max(ext.r2, ref.r1));
        c2 = Math.min(c2, Math.max(ext.c2, ref.c1));
      }
      const out = new Array(r2 - ref.r1 + 1);
      for (let r = ref.r1; r <= r2; r++) {
        const row = new Array(c2 - ref.c1 + 1);
        for (let c = ref.c1; c <= c2; c++) row[c - ref.c1] = this.cellValue(ref.sheet, r, c);
        out[r - ref.r1] = row;
      }
      return out;
    }

    /** Iterate non-blank values of a ref efficiently (sparse). fn(value, r, c) */
    forEachValue(ref, fn) {
      const area = (ref.r2 - ref.r1 + 1) * (ref.c2 - ref.c1 + 1);
      const sheet = ref.sheet;
      if (area <= 4096 || area < sheet.cells.size) {
        const m = this.matrix(ref);
        for (let i = 0; i < m.length; i++) for (let j = 0; j < m[i].length; j++) { if (m[i][j] !== null) fn(m[i][j], ref.r1 + i, ref.c1 + j); }
        return;
      }
      // sparse scan, row-major order
      const keys = [];
      sheet.cells.forEach(function (cell, k) {
        const r = Math.floor(k / 16384), c = k % 16384;
        if (r >= ref.r1 && r <= ref.r2 && c >= ref.c1 && c <= ref.c2) keys.push(k);
      });
      sheet.spillMap.forEach(function (a, k) {
        const r = Math.floor(k / 16384), c = k % 16384;
        if (r >= ref.r1 && r <= ref.r2 && c >= ref.c1 && c <= ref.c2) keys.push(k);
      });
      keys.sort(function (a, b) { return a - b; });
      let last = -1;
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (k === last) continue;
        last = k;
        const r = Math.floor(k / 16384), c = k % 16384;
        const v = this.cellValue(sheet, r, c);
        if (v !== null) fn(v, r, c);
      }
    }

    ensureCalc(sheet, k, cell) {
      if (cell._pass === this.pass) return;
      if (cell._st === 1) {
        // circular reference
        const a = sheet.name + '!' + OX.addr(Math.floor(k / 16384), k % 16384);
        if (this.circular.indexOf(a) < 0) this.circular.push(a);
        return;
      }
      this.calcCell(sheet, k, cell);
    }

    calcCell(sheet, k, cell) {
      const r = Math.floor(k / 16384), c = k % 16384;
      cell._st = 1;
      cell.val = 0; // what a circular reader sees (deterministic, like Excel's 0 for a new circular formula)
      cell.arr = cell.arr; // keep old array until replaced below
      const ctx = { wb: this, sheet: sheet, row: r, col: c };
      let v;
      try {
        v = this.eval(cell.f, ctx);
      } catch (e) {
        if (e instanceof OX.FormulaError) v = e;
        else if (e instanceof RangeError) v = OX.Err.NUM; // stack overflow etc.
        else { console.error(e); v = OX.Err.VALUE; }
      }
      v = finalizeValue(this, v, false);
      // spill handling
      if (cell.arr) {
        // clear previous spill of this anchor in this pass (re-evaluation)
        const ar = cell.arr;
        for (let i = 0; i < ar.length; i++) for (let j = 0; j < ar[i].length; j++) {
          if (i || j) { const kk = (r + i) * 16384 + c + j; if (sheet.spillMap.get(kk) === k) sheet.spillMap.delete(kk); }
        }
      }
      cell.arr = undefined;
      if (Array.isArray(v)) {
        const R = v.length, C = v[0].length;
        let blocked = r + R > OX.MAX_ROWS || c + C > OX.MAX_COLS;
        for (let i = 0; i < R && !blocked; i++) for (let j = 0; j < C; j++) {
          if (!i && !j) continue;
          const kk = (r + i) * 16384 + c + j;
          const oc = sheet.cells.get(kk);
          const otherSpill = sheet.spillMap.has(kk) && sheet.spillMap.get(kk) !== k;
          // the array spilling here before keeps the cell until it is calculated (an existing spill isn't
          // displaced by a newcomer, whatever the calculation order; if it no longer reaches here, the
          // changed spill map brings another pass)
          let reserved = false;
          if (!otherSpill && sheet._prevSpill) {
            const y = sheet._prevSpill.get(kk);
            if (y !== undefined && y !== k) { const yc = sheet.cells.get(y); reserved = !!(yc && yc.f && yc._pass !== this.pass); }
          }
          if (cellHasContent(oc) || otherSpill || reserved || sheet.mergeAt(r + i, c + j)) { blocked = true; if (otherSpill || reserved) this._spillConflict = true; break; }
        }
        if (blocked) {
          cell.val = OX.Err.SPILL;
          // remembered so that clearing a blocking cell re-spills it (see _incremental)
          if (!this._blocked) this._blocked = new Map();
          this._blocked.set(cell, { sheet: sheet, key: k, r2: r + R - 1, c2: c + C - 1 });
        }
        else {
          for (let i = 0; i < R; i++) for (let j = 0; j < C; j++) {
            if (v[i][j] === null || v[i][j] === undefined || v[i][j] === MISSING) v[i][j] = 0;
            else if (typeof v[i][j] === 'number' && !isFinite(v[i][j])) v[i][j] = OX.Err.NUM;
            else if (v[i][j] instanceof Ref) v[i][j] = OX.Err.VALUE;
            if (i || j) sheet.spillMap.set((r + i) * 16384 + c + j, k);
          }
          cell.arr = v;
          cell.val = v[0][0];
        }
      } else {
        cell.val = v;
      }
      cell._st = 0;
      cell._pass = this.pass;
    }

    /** Whether a formula is volatile, through the names it uses too (a name for INDIRECT(...) is). */
    isVolatile(ast, host) {
      const self = this, seen = new Set();
      let v = false;
      const visit = function (a, h) {
        F.walk(a, function (n) {
          if (v) return;
          if (n.t === 'fn' && OX.VOLATILE && OX.VOLATILE[n.name]) v = true;
          else if (n.t === 'name') {
            const def = self.lookupName(n.name, n.sheet ? self.getSheet(n.sheet) : h);
            if (def && !seen.has(def)) { seen.add(def); visit(def.ast, def.sheet ? self.getSheet(def.sheet) : h); }
          }
        });
      };
      visit(ast, host);
      return v;
    }

    /** Static precedents of a formula: array of {sheet, r1,c1,r2,c2}. */
    precedents(sheet, cell, key) {
      if (cell._deps && cell._depsVer === this.namesVersion && cell._depsKey === key) return cell._deps;
      const out = [];
      const self = this;
      const seenNames = new Set();
      const visit = function (ast, host) {
        F.walk(ast, function (n) {
          if (n.t === 'ref') {
            out.push({ sheetName: n.sheet || null, host: host, r1: n.r1, c1: n.c1, r2: n.r2, c2: n.c2 });
          } else if (n.t === 'name') {
            const def = self.lookupName(n.name, n.sheet ? self.getSheet(n.sheet) : host);
            if (def && !seenNames.has(def)) { seenNames.add(def); visit(def.ast, def.sheet ? self.getSheet(def.sheet) : host); }
            else if (!def && !n.sheet && OX.Tables) { const tr = OX.Tables.nameRef(self, n.name); if (tr) out.push({ sheetName: null, host: tr.sheet, r1: tr.r1, c1: tr.c1, r2: tr.r2, c2: tr.c2 }); }
          } else if (n.t === 'sref' && OX.Tables) {
            const tr = OX.Tables.depRange(self, n, host, key);
            if (tr) out.push({ sheetName: null, host: tr.sheet, r1: tr.r1, c1: tr.c1, r2: tr.r2, c2: tr.c2 });
          }
        });
      };
      visit(cell.f, sheet);
      cell._deps = out;
      cell._depsVer = this.namesVersion;
      cell._depsKey = key;
      return out;
    }

    /**
     * Recalculate. With a transaction whose only changes are cell edits, only the formulas that depend
     * (transitively) on the edited cells are recalculated; otherwise a full recalculation runs.
     */
    recalc(tx) {
      if (this.calcMode === 'manual' && !this._forceCalc) { this._needsCalc = true; return; }
      // Very large changes (sorting 200k rows, pasting a huge block) are cheaper as one full pass than as
      // per-cell dependency propagation.
      const huge = tx && tx.cells.size > 20000 + 0.25 * (this._formulaCount || 0);
      if (tx && !huge && !this._respill && tx.ops.length === 0 && !this._needsCalc && !this.circular.length && this._lastFullPass) {
        if (this._incremental(tx)) return;
      }
      this._fullRecalc();
    }

    // ----- dependency index for incremental recalculation -----
    _buildDepIndex() {
      const self = this;
      const idx = new Map();
      const volatile = [];
      const get = function (sh) {
        let x = idx.get(sh);
        if (!x) idx.set(sh, x = { cells: new Map(), blocks: new Map(), long: new Map(), wide: [] });
        return x;
      };
      this.sheets.forEach(function (sh) {
        sh.cells.forEach(function (cell, k) { if (cell.f) self._indexFormula(sh, k, cell, get, volatile); });
      });
      this._depIndex = { idx: idx, get: get, volatile: volatile };
    }
    _indexFormula(sh, k, cell, get, volatile) {
      const e = { sheet: sh, key: k, cell: cell };
      if (this.isVolatile(cell.f, sh)) volatile.push(e);
      const deps = this.precedents(sh, cell, k);
      for (let i = 0; i < deps.length; i++) {
        const d = deps[i];
        const ts = d.sheetName ? this.getSheet(d.sheetName) : d.host;
        if (!ts) continue;
        const x = get(ts);
        const ent = { r1: d.r1, c1: d.c1, r2: d.r2, c2: d.c2, e: e };
        if (d.r1 === d.r2 && d.c1 === d.c2) {
          const kk = d.r1 * 16384 + d.c1;
          let a = x.cells.get(kk); if (!a) x.cells.set(kk, a = []); a.push(e);
        } else if (d.c2 - d.c1 < 16) {
          const b1 = d.r1 >> 8, b2 = d.r2 >> 8;
          for (let c = d.c1; c <= d.c2; c++) {
            if (b2 - b1 < 8) {
              for (let b = b1; b <= b2; b++) { const kk = c * 4096 + b; let a = x.blocks.get(kk); if (!a) x.blocks.set(kk, a = []); a.push(ent); }
            } else { let a = x.long.get(c); if (!a) x.long.set(c, a = []); a.push(ent); }
          }
        } else x.wide.push(ent);
      }
    }
    _dependents(sheet, r, c, fn) {
      const x = this._depIndex.idx.get(sheet);
      if (!x) return;
      const valid = function (e) { return e.sheet.cells.get(e.key) === e.cell; };
      const a = x.cells.get(r * 16384 + c);
      if (a) for (let i = 0; i < a.length; i++) if (valid(a[i])) fn(a[i]);
      const scan = function (list) {
        if (!list) return;
        for (let i = 0; i < list.length; i++) {
          const t = list[i];
          if (r >= t.r1 && r <= t.r2 && c >= t.c1 && c <= t.c2 && valid(t.e)) fn(t.e);
        }
      };
      scan(x.blocks.get(c * 4096 + (r >> 8)));
      scan(x.long.get(c));
      scan(x.wide);
    }

    _incremental(tx) {
      if (!this._depIndex) this._buildDepIndex();
      const self = this, D = this._depIndex;
      const dirty = new Map();
      const queue = [];
      const add = function (e) { if (!dirty.has(e.cell)) { dirty.set(e.cell, e); queue.push(e); } };
      const touchRect = function (sh, r1, c1, r2, c2) {
        for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) self._dependents(sh, r, c, add);
      };
      const oldSpill = [];
      let bad = false;
      // arrays blocked (#SPILL!) by something in an area that changes: clearing it may let them spill
      const unblock = function (sh, r1, c1, r2, c2, except) {
        if (self._blocked) self._blocked.forEach(function (b, bc) {
          if (b.sheet.cells.get(b.key) !== bc || bc.val !== OX.Err.SPILL) { self._blocked.delete(bc); return; }
          if (b.sheet !== sh || b.key === except) return;
          const ar = Math.floor(b.key / 16384), ac = b.key % 16384;
          if (ar <= r2 && b.r2 >= r1 && ac <= c2 && b.c2 >= c1) add({ sheet: sh, key: b.key, cell: bc });
        });
      };
      tx.cells.forEach(function (rec) {
        const sh = rec.sheet;
        if (self.sheets.indexOf(sh) < 0) { bad = true; return; }
        const r = Math.floor(rec.key / 16384), c = rec.key % 16384;
        const cur = sh.cells.get(rec.key);
        if (cur && cur.f) { self._indexFormula(sh, rec.key, cur, D.get, D.volatile); add({ sheet: sh, key: rec.key, cell: cur }); }
        self._dependents(sh, r, c, add);
        if (rec.before && rec.before.arr) {
          oldSpill.push({ sheet: sh, key: rec.key, rows: rec.before.arr.length, cols: rec.before.arr[0].length });
          touchRect(sh, r, c, r + rec.before.arr.length - 1, c + rec.before.arr[0].length - 1);
        }
        // a cell edited inside someone's spill area changes that anchor's result (#SPILL!)
        const anc = sh.spillMap.get(rec.key);
        if (anc !== undefined) { const ac = sh.cells.get(anc); if (ac && ac.f) add({ sheet: sh, key: anc, cell: ac }); }
        // an array blocked (#SPILL!) by this cell, or by the array it held
        unblock(sh, r, c, r, c, rec.key);
        if (rec.before && rec.before.arr) unblock(sh, r, c, r + rec.before.arr.length - 1, c + rec.before.arr[0].length - 1, rec.key);
      });
      if (bad) return false;
      D.volatile.forEach(function (e) { if (e.sheet.cells.get(e.key) === e.cell) add(e); });
      for (let qi = 0; qi < queue.length; qi++) {
        const e = queue[qi];
        const r = Math.floor(e.key / 16384), c = e.key % 16384;
        this._dependents(e.sheet, r, c, add);
        if (e.cell.arr) {
          oldSpill.push({ sheet: e.sheet, key: e.key, rows: e.cell.arr.length, cols: e.cell.arr[0].length });
          touchRect(e.sheet, r, c, r + e.cell.arr.length - 1, c + e.cell.arr[0].length - 1);
          // its area is released: arrays it blocked may spill
          unblock(e.sheet, r, c, r + e.cell.arr.length - 1, c + e.cell.arr[0].length - 1, e.key);
        }
        if (queue.length > 2000000) return false;
      }
      // Everything not dirty keeps its value: stay on the current pass and invalidate only dirty cells.
      const pass = this.pass;
      this.circular = [];
      dirty.forEach(function (e) { e.cell._pass = -1; e.cell._st = 0; });
      // release old spill areas of dirty anchors; a read of a released cell (through OFFSET or INDIRECT,
      // which order nothing) calculates its anchor first, as in _fullRecalc (spillValue's _prevSpill)
      const released = new Map();
      oldSpill.forEach(function (o) {
        const r = Math.floor(o.key / 16384), c = o.key % 16384;
        let rel = released.get(o.sheet); if (!rel) released.set(o.sheet, rel = new Map());
        for (let i = 0; i < o.rows; i++) for (let j = 0; j < o.cols; j++) { const kk = (r + i) * 16384 + c + j; if (o.sheet.spillMap.get(kk) === o.key) { o.sheet.spillMap.delete(kk); rel.set(kk, o.key); } }
      });
      released.forEach(function (rel, sh) { sh._prevSpill = rel; });
      // order dirty formulas by dependency (DFS restricted to the dirty set)
      const byCol = new Map();
      dirty.forEach(function (e) {
        let m = byCol.get(e.sheet); if (!m) byCol.set(e.sheet, m = new Map());
        const c = e.key % 16384; let a = m.get(c); if (!a) m.set(c, a = []); a.push(Math.floor(e.key / 16384));
      });
      byCol.forEach(function (m) { m.forEach(function (a) { a.sort(function (x, y) { return x - y; }); }); });
      // dirty anchors' released spill areas: a reader of one goes after the anchor (as in _fullRecalc)
      const dirtyRects = [];
      oldSpill.forEach(function (o) {
        const ce = o.sheet.cells.get(o.key);
        if (ce && dirty.has(ce)) {
          const r = Math.floor(o.key / 16384), c = o.key % 16384;
          dirtyRects.push({ sheet: o.sheet, e: dirty.get(ce), r1: r, c1: c, r2: r + o.rows - 1, c2: c + o.cols - 1 });
        }
      });
      const pre = function (e) {
        const deps = self.precedents(e.sheet, e.cell, e.key), out = [];
        for (let i = 0; i < deps.length; i++) {
          const d = deps[i];
          const sh = d.sheetName ? self.getSheet(d.sheetName) : d.host;
          for (let j = 0; j < dirtyRects.length; j++) {
            const x = dirtyRects[j];
            if (x.sheet === sh && x.r1 <= d.r2 && x.r2 >= d.r1 && x.c1 <= d.c2 && x.c2 >= d.c1) out.push(x.e);
          }
          const m = sh && byCol.get(sh);
          if (!m) continue;
          m.forEach(function (rows, c) {
            if (c < d.c1 || c > d.c2) return;
            let lo = 0, hi = rows.length;
            while (lo < hi) { const mid = (lo + hi) >> 1; if (rows[mid] < d.r1) lo = mid + 1; else hi = mid; }
            for (let k = lo; k < rows.length && rows[k] <= d.r2; k++) { const kk = rows[k] * 16384 + c; const ce = sh.cells.get(kk); if (ce && dirty.has(ce)) out.push(dirty.get(ce)); }
          });
        }
        return out;
      };
      const state = new Map(), order = [];
      dirty.forEach(function (e0) {
        if (state.get(e0.cell)) return;
        state.set(e0.cell, 1);
        const stack = [{ f: e0, deps: null, i: 0 }];
        while (stack.length) {
          const top = stack[stack.length - 1];
          if (!top.deps) top.deps = pre(top.f);
          if (top.i < top.deps.length) { const d = top.deps[top.i++]; if (!state.get(d.cell)) { state.set(d.cell, 1); stack.push({ f: d, deps: null, i: 0 }); } }
          else { state.set(top.f.cell, 2); order.push(top.f); stack.pop(); }
        }
      });
      this._spillConflict = false;
      for (let i = 0; i < order.length; i++) {
        const e = order[i];
        if (e.cell._pass !== pass) { e.cell._st = 0; this.calcCell(e.sheet, e.key, e.cell); }
      }
      released.forEach(function (rel, sh) { sh._prevSpill = null; });
      // if any array changed shape, spill layout may affect other cells: fall back to a full pass
      let reshaped = false;
      const shapes = new Map();
      oldSpill.forEach(function (o) { shapes.set(o.sheet.id + ':' + o.key, o.rows + 'x' + o.cols); });
      dirty.forEach(function (e) {
        const cur = e.sheet.cells.get(e.key);
        const now = cur && cur.arr ? cur.arr.length + 'x' + cur.arr[0].length : null;
        const was = shapes.get(e.sheet.id + ':' + e.key) || null;
        if (now !== was) reshaped = true;
      });
      // arrays competing for cells that none of them spilled into before: the order of a full pass decides,
      // so take one (the incremental order would favour whichever came first in it)
      if (reshaped || this.circular.length || this._spillConflict) {
        // the full pass keeps the spills from before this edit (an array already spilling keeps its cells),
        // not those this pass laid out: drop the recalculated arrays' entries and restore what they released
        this.sheets.forEach(function (sh) {
          sh.spillMap.forEach(function (a, kk) { const ac = sh.cells.get(a); if (ac && dirty.has(ac)) sh.spillMap.delete(kk); });
        });
        released.forEach(function (rel, sh) { rel.forEach(function (a, kk) { sh.spillMap.set(kk, a); }); });
        this._fullRecalc();
      }
      return true;
    }

    _fullRecalc() {
      this._depIndex = null;
      this._blocked = null;
      this._needsCalc = false;
      this.pass++;
      this._lastFullPass = this.pass;
      this.namesVersion = this._namesVer || 0;
      this.circular = [];
      const self = this;
      const formulas = [];
      const index = new Map(); // sheet -> Map(col -> sorted rows)
      this.sheets.forEach(function (sh) {
        sh._prevSpill = sh.spillMap;
        sh.spillMap = new Map();
        const byCol = new Map();
        sh.cells.forEach(function (cell, k) {
          if (!cell.f) return;
          cell._st = 0;
          formulas.push({ sheet: sh, key: k, cell: cell });
          const c = k % 16384;
          let arr = byCol.get(c);
          if (!arr) byCol.set(c, arr = []);
          arr.push(Math.floor(k / 16384));
        });
        byCol.forEach(function (arr) { arr.sort(function (a, b) { return a - b; }); });
        index.set(sh, byCol);
      });
      this._formulaCount = formulas.length;
      // previous spill rects (for ordering readers after anchors)
      const spillRects = [];
      this.sheets.forEach(function (sh) {
        const seen = new Set();
        sh._prevSpill.forEach(function (a) {
          if (seen.has(a)) return; seen.add(a);
          const cell = sh.cells.get(a);
          if (!cell || !cell.f || !cell.arr) return;
          const r = Math.floor(a / 16384), c = a % 16384;
          spillRects.push({ sheet: sh, key: a, cell: cell, r1: r, c1: c, r2: r + cell.arr.length - 1, c2: c + cell.arr[0].length - 1 });
        });
      });

      const precedentFormulas = function (f) {
        const deps = self.precedents(f.sheet, f.cell, f.key);
        const out = [];
        for (let i = 0; i < deps.length; i++) {
          const d = deps[i];
          const sh = d.sheetName ? self.getSheet(d.sheetName) : d.host;
          if (!sh) continue;
          const byCol = index.get(sh);
          if (byCol && byCol.size) {
            if (d.c2 - d.c1 + 1 > byCol.size) {
              byCol.forEach(function (rows, c) { if (c >= d.c1 && c <= d.c2) collectRows(sh, rows, c, d.r1, d.r2, out); });
            } else {
              for (let c = d.c1; c <= d.c2; c++) { const rows = byCol.get(c); if (rows) collectRows(sh, rows, c, d.r1, d.r2, out); }
            }
          }
          for (let s = 0; s < spillRects.length; s++) {
            const sr = spillRects[s];
            if (sr.sheet === sh && sr.r1 <= d.r2 && sr.r2 >= d.r1 && sr.c1 <= d.c2 && sr.c2 >= d.c1) out.push(sr);
          }
        }
        return out;
      };
      function collectRows(sh, rows, c, r1, r2, out) {
        // binary search first row >= r1
        let lo = 0, hi = rows.length;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (rows[mid] < r1) lo = mid + 1; else hi = mid; }
        for (let i = lo; i < rows.length && rows[i] <= r2; i++) {
          const k = rows[i] * 16384 + c;
          out.push({ sheet: sh, key: k, cell: sh.cells.get(k) });
        }
      }

      // iterative DFS topological order
      const state = new Map();
      const order = [];
      for (let i = 0; i < formulas.length; i++) {
        const f0 = formulas[i];
        if (state.get(f0.cell)) continue;
        state.set(f0.cell, 1);
        const stack = [{ f: f0, deps: null, i: 0 }];
        while (stack.length) {
          const top = stack[stack.length - 1];
          if (!top.deps) top.deps = precedentFormulas(top.f);
          if (top.i < top.deps.length) {
            const d = top.deps[top.i++];
            if (!state.get(d.cell)) { state.set(d.cell, 1); stack.push({ f: d, deps: null, i: 0 }); }
          } else {
            state.set(top.f.cell, 2);
            order.push(top.f);
            stack.pop();
          }
        }
      }
      for (let i = 0; i < order.length; i++) {
        const f = order[i];
        if (f.cell._pass !== this.pass) this.calcCell(f.sheet, f.key, f.cell);
      }
      // A spill layout change can affect cells calculated earlier in this pass (they were ordered by the old
      // layout): pass again until the layout settles. It can take more than one: an array that a stale spill
      // area held back spills only in the next pass, and its readers are ordered after it only in the one after.
      // Capped, so that a layout that keeps flipping still ends (the Rust workbook uses the same cap).
      let changed = false;
      this.sheets.forEach(function (sh) {
        if (changed) return;
        if (sh._prevSpill.size !== sh.spillMap.size) { changed = true; return; }
        sh._prevSpill.forEach(function (a, k) { if (sh.spillMap.get(k) !== a) changed = true; });
      });
      this.sheets.forEach(function (sh) { sh._prevSpill = null; });
      const respills = this._respill || 0;
      if (changed && respills < Workbook.MAX_RESPILL) {
        this._respill = respills + 1;
        try { this.recalc(); } finally { this._respill = respills; }
      }
      this.sheets.forEach(function (sh) { sh._extent = null; });
    }

    // ----- sheets -----
    uniqueSheetName(base) {
      let n = 1, name = base;
      while (this.getSheet(name)) name = base + ' (' + (++n) + ')';
      return name;
    }
    nextSheetName() {
      let n = this.sheets.length + 1;
      while (this.getSheet('Sheet' + n)) n++;
      return 'Sheet' + n;
    }
    addSheet(name, index) {
      name = name || this.nextSheetName();
      if (this.getSheet(name)) throw new Error('A sheet named "' + name + '" already exists.');
      validateSheetName(name);
      const sh = new Sheet(this, name);
      const sheets = this.sheets;
      const idx = index === undefined ? sheets.length : index;
      sheets.splice(idx, 0, sh);
      this.recordOp(function () { sheets.splice(sheets.indexOf(sh), 1); }, function () { sheets.splice(idx, 0, sh); });
      this.version++;
      return sh;
    }
    removeSheet(sheet) {
      if (this.sheets.length <= 1) throw new Error('A workbook must contain at least one visible sheet.');
      const self = this;
      const idx = this.sheets.indexOf(sheet);
      // formulas referencing it become #REF!
      this.sheets.forEach(function (sh) {
        if (sh === sheet) return;
        sh.cells.forEach(function (cell, k) {
          if (!cell.f) return;
          const res = F.deleteSheetRefs(cell.f, sheet.name);
          if (res.changed) self._put(sh, k, Object.assign({}, cell, { f: res.ast, val: undefined, arr: undefined, _deps: null, _pass: undefined }));
        });
      });
      // its own names go with it; other names' references to it become #REF! (as in Excel)
      const names = this.names, lo = sheet.name.toLowerCase();
      const before = new Map(names);
      names.forEach(function (def, key) {
        if (def.sheet && def.sheet.toLowerCase() === lo) { names.delete(key); return; }
        const res = F.deleteSheetRefs(def.ast, sheet.name);
        if (res.changed) names.set(key, Object.assign({}, def, { ast: res.ast }));
      });
      const after = new Map(names);
      const setNames = function (m) { names.clear(); m.forEach(function (v, k) { names.set(k, v); }); self._namesVer = (self._namesVer || 0) + 1; };
      this.recordOp(function () { setNames(before); }, function () { setNames(after); });
      this._namesVer = (this._namesVer || 0) + 1;
      this.sheets.forEach(function (sh) { if (sh !== sheet) self._adjustRules(sh, function (ast) { return F.deleteSheetRefs(ast, sheet.name); }); });
      this.sheets.splice(idx, 1);
      const sheets = this.sheets;
      this.recordOp(function () { sheets.splice(idx, 0, sheet); }, function () { sheets.splice(sheets.indexOf(sheet), 1); });
      this.version++;
    }
    /** Rewrites the formulas of a sheet's conditional formats and validations (undoably). */
    _adjustRules(sh, fn) {
      const self = this;
      ['condFormats', 'validations'].forEach(function (prop) {
        let changed = false;
        const next = sh[prop].map(function (x) { const y = F.adjustRule(x, prop === 'validations', fn); if (y !== x) changed = true; return y; });
        if (changed) self.setProp(sh, prop, next);
      });
    }
    renameSheet(sheet, newName) {
      newName = String(newName).trim();
      validateSheetName(newName);
      const ex = this.getSheet(newName);
      if (ex && ex !== sheet) throw new Error('A sheet named "' + newName + '" already exists.');
      const old = sheet.name;
      const self = this;
      this.sheets.forEach(function (sh) {
        sh.cells.forEach(function (cell, k) {
          if (!cell.f) return;
          const res = F.renameSheet(cell.f, old, newName);
          if (res.changed) self._put(sh, k, Object.assign({}, cell, { f: res.ast, _deps: null }));
        });
      });
      // names: references renamed; names local to the sheet re-keyed under its new name (they were left under
      // the old one, where lookups no longer found them)
      const names = this.names, before = new Map(names), moved = [];
      names.forEach(function (def, key) {
        const res = F.renameSheet(def.ast, old, newName);
        const local = def.sheet && def.sheet.toLowerCase() === old.toLowerCase();
        if (!res.changed && !local) return;
        const nd = Object.assign({}, def, { ast: res.ast }, local ? { sheet: newName } : {});
        if (local) { names.delete(key); moved.push(nd); } else names.set(key, nd);
      });
      moved.forEach(function (nd) { names.set(newName.toLowerCase() + '!' + nd.name.toUpperCase(), nd); });
      this.sheets.forEach(function (sh) { self._adjustRules(sh, function (ast) { return F.renameSheet(ast, old, newName); }); });
      const after = new Map(names);
      const setNames = function (m) { names.clear(); m.forEach(function (v, k) { names.set(k, v); }); self._namesVer = (self._namesVer || 0) + 1; };
      this.recordOp(function () { setNames(before); }, function () { setNames(after); });
      this._namesVer = (this._namesVer || 0) + 1;
      this.setProp(sheet, 'name', newName);
      this.version++;
    }
    moveSheet(sheet, toIndex) {
      const sheets = this.sheets;
      const from = sheets.indexOf(sheet);
      if (from < 0 || from === toIndex) return;
      sheets.splice(from, 1);
      sheets.splice(toIndex, 0, sheet);
      this.recordOp(function () { sheets.splice(sheets.indexOf(sheet), 1); sheets.splice(from, 0, sheet); },
        function () { sheets.splice(sheets.indexOf(sheet), 1); sheets.splice(toIndex, 0, sheet); });
      this.version++;
    }
  }
  Workbook.UNDO_WEIGHT_LIMIT = 3000000; // retained cell records across the undo history
  Workbook.MAX_RESPILL = 8; // extra full passes while the spill layout keeps changing
  OX.Workbook = Workbook;

  function validateSheetName(name) {
    if (!name || name.length > 31) throw new Error('Sheet names must be 1-31 characters long.');
    if (/[\\/?*[\]:]/.test(name)) throw new Error('Sheet names cannot contain : \\ / ? * [ ]');
    if (name[0] === "'" || name[name.length - 1] === "'") throw new Error('Sheet names cannot begin or end with an apostrophe.');
    if (name.toLowerCase() === 'history') throw new Error('"History" is a reserved sheet name.');
  }
  OX.validateSheetName = validateSheetName;

  // ---------- operators ----------
  function mapUnary(a, fn) {
    if (Array.isArray(a)) return a.map(function (row) { return row.map(function (x) { return applySafe(fn, x); }); });
    return applySafe(fn, a);
  }
  function applySafe(fn, x) {
    if (x instanceof OX.FormulaError) return x;
    if (x === MISSING) x = 0;
    try { return fn(x); } catch (e) { if (e instanceof OX.FormulaError) return e; throw e; }
  }

  // largest array an operator or a lifted function builds by broadcasting (as SEQUENCE's limit); past it the
  // result is #NUM! instead of running out of memory (=1:1*A:A would be 17 billion cells)
  const MAX_ARRAY_CELLS = 5000000;
  function binary(op, a, b) {
    if (Array.isArray(a) || Array.isArray(b)) {
      const A = Array.isArray(a) ? a : [[a]], B = Array.isArray(b) ? b : [[b]];
      const R = Math.max(A.length, B.length), C = Math.max(A[0].length, B[0].length);
      if (R * C > MAX_ARRAY_CELLS) return OX.Err.NUM;
      const out = [];
      for (let i = 0; i < R; i++) {
        const row = [];
        for (let j = 0; j < C; j++) {
          const x = pick(A, i, j), y = pick(B, i, j);
          row.push(x === undefined || y === undefined ? OX.Err.NA : scalarBinary(op, x, y));
        }
        out.push(row);
      }
      return out;
    }
    return scalarBinary(op, a, b);
  }
  function pick(M, i, j) {
    const ri = M.length === 1 ? 0 : i, ci = M[0].length === 1 ? 0 : j;
    if (ri >= M.length || ci >= M[0].length) return undefined;
    return M[ri][ci];
  }

  function scalarBinary(op, a, b) {
    if (a === MISSING) a = null;
    if (b === MISSING) b = null;
    if (a instanceof OX.FormulaError) return a;
    if (b instanceof OX.FormulaError) return b;
    try {
      switch (op) {
        case '+': case '-': {
          const x = OX.toNumber(a), y = OX.toNumber(b);
          const r = op === '+' ? x + y : x - y;
          // Excel snaps results that are cancellation noise to zero
          if (r !== 0 && Math.abs(r) < Math.max(Math.abs(x), Math.abs(y)) * 1e-15) return 0;
          return checkNum(r);
        }
        case '*': return checkNum(OX.toNumber(a) * OX.toNumber(b));
        case '/': {
          const x = OX.toNumber(a), y = OX.toNumber(b);
          if (y === 0) return OX.Err.DIV0;
          return checkNum(x / y);
        }
        case '^': {
          const x = OX.toNumber(a), y = OX.toNumber(b);
          if (x === 0 && y === 0) return OX.Err.NUM;
          if (x === 0 && y < 0) return OX.Err.DIV0;
          if (x < 0 && Math.floor(y) !== y) {
            // allow odd roots like (-8)^(1/3)
            const inv = 1 / y;
            if (Math.abs(inv - Math.round(inv)) < 1e-10 && Math.round(inv) % 2 !== 0) return -Math.pow(-x, y);
            return OX.Err.NUM;
          }
          return checkNum(Math.pow(x, y));
        }
        case '&': return OX.toText(a) + OX.toText(b);
        case '=': return OX.compare(a, b) === 0;
        case '<>': return OX.compare(a, b) !== 0;
        case '<': return OX.compare(a, b) < 0;
        case '>': return OX.compare(a, b) > 0;
        case '<=': return OX.compare(a, b) <= 0;
        case '>=': return OX.compare(a, b) >= 0;
      }
    } catch (e) {
      if (e instanceof OX.FormulaError) return e;
      throw e;
    }
    return OX.Err.VALUE;
  }
  function checkNum(x) { return isFinite(x) ? x : OX.Err.NUM; }
  OX.binaryOp = binary;

  /** Normalise a formula result: refs -> values, blank -> 0, NaN/Inf -> #NUM!, 1x1 arrays -> scalar. */
  function finalizeValue(wb, v, keepArray) {
    if (v instanceof Ref) {
      if (v.isCell()) v = wb.cellValue(v.sheet, v.r1, v.c1);
      else v = wb.matrix(v);
    }
    if (Array.isArray(v)) {
      if (!v.length || !v[0] || !v[0].length) return OX.Err.CALC;
      if (v.length === 1 && v[0].length === 1) v = v[0][0];
      else return v.map(function (row) { return row.map(function (x) { return x instanceof Ref ? OX.Err.VALUE : x; }); });
    }
    if (v === null || v === undefined || v === MISSING) return 0;
    if (typeof v === 'number' && !isFinite(v)) return OX.Err.NUM;
    if (typeof v === 'function' || (v && v.lambda)) return OX.Err.CALC;
    return v;
  }
  OX.finalizeValue = finalizeValue;

  OX.Functions = OX.Functions || {};
  OX.VOLATILE = OX.VOLATILE || {};
})(globalThis.OX = globalThis.OX || {});
