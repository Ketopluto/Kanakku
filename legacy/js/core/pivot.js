/* PivotTable engine: pure JS (no DOM). Reads a source range, aggregates it and lays the result out as a grid
 * of cells with display roles. The UI (js/ui/pivot.js) writes the grid onto a sheet and styles it.
 *
 *  data   = OX.Pivot.readSource(wb, sourceText)        -> {fields:[{name, date, nf, numeric}], rows:[[v...]], srcRows, sheet, rect} | {error}
 *  result = OX.Pivot.compute(data, config)              -> {cells:[[{v, k, l, nf}]], width, height, bodyTop, valueAt(r,c), drill(r,c), ...}
 *  rows   = OX.Pivot.drillRows(data, config, result, r, c) -> source row indexes behind a value cell
 *
 * config = {
 *   rows: ['Region'], cols: ['Year'], filters: ['Rep'],
 *   values: [{field: 'Sales', agg: 'sum', name?, nf?, showAs?: {type: 'pctGrand'|'pctCol'|'pctRow'|'diff'|'pctOf'|'pctDiff'|'running', field?, item?}}],
 *   fields: { Region: { hidden: [itemKey...], sort: {by: 'label'|'value', dir: 'asc'|'desc', vi}, subtotal: bool,
 *                       labelFilter: {op, v, v2}, valueFilter: {op, v, v2, vi}, top: {n, dir: 'top'|'bottom', vi, by: 'items'|'percent'},
 *                       group: {type: 'date', by: ['years','quarters','months','days']} | {type: 'number', start, end, by} } },
 *   layout: 'compact'|'outline'|'tabular', subtotals: 'top'|'bottom'|'none', repeatLabels: bool,
 *   rowGrand: bool (grand total column), colGrand: bool (grand total row), emptyText: '', banded: bool, valuesAxis: 'cols'
 * }
 * Item keys are stable strings ('s:east', 'n:5', 'b:true', 'e:#N/A', 'blank', 'y2024', 'q1', 'm3', 'd0315', 'g10').
 */
(function (OX) {
  'use strict';

  const AGGS = [['sum', 'Sum'], ['count', 'Count'], ['average', 'Average'], ['max', 'Max'], ['min', 'Min'], ['product', 'Product'],
    ['countNums', 'Count Numbers'], ['stdDev', 'StdDev'], ['stdDevp', 'StdDevp'], ['var', 'Var'], ['varp', 'Varp']];
  const AGG_LABEL = {};
  AGGS.forEach(function (a) { AGG_LABEL[a[0]] = a[1]; });
  const SHOW_AS = [['normal', 'No Calculation'], ['pctGrand', '% of Grand Total'], ['pctCol', '% of Column Total'], ['pctRow', '% of Row Total'],
    ['pctOf', '% Of'], ['diff', 'Difference From'], ['pctDiff', '% Difference From'], ['running', 'Running Total In']];
  const PCT_SHOW = { pctGrand: 1, pctCol: 1, pctRow: 1, pctOf: 1, pctDiff: 1 };
  const DATE_PARTS = ['years', 'quarters', 'months', 'days'];
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const SEP = '\u0001';
  const BLANK_LABEL = '(blank)';

  // ---------- source ----------
  /** Resolve a source description ('Sheet1!A1:D20', 'A1:D20' with contextSheet, a defined name, or a table name). */
  function resolveSource(wb, text, contextSheet) {
    if (!text) return { error: 'No data source.' };
    const t = String(text).trim().replace(/^=/, '');
    for (let i = 0; i < Pivot.sourceResolvers.length; i++) {
      const r = Pivot.sourceResolvers[i](wb, t);
      if (r) return r;
    }
    // tables (OX.Tables, js/core/tables.js): header row + data rows, excluding a totals row
    const T = OX.Tables;
    if (T && typeof T.byName === 'function' && /^[A-Za-z_\\][\w.]*$/.test(t)) {
      const hit = T.byName(wb, t);
      if (hit && hit.t && hit.t.ref) {
        const ref = hit.t.ref;
        return { sheet: hit.sheet, rect: { r1: ref.r1, c1: ref.c1, r2: ref.r2 - (hit.t.totalsRow ? 1 : 0), c2: ref.c2 }, table: hit.t.name };
      }
    }
    let sheet = contextSheet || wb.sheets[0], ref = t;
    const bang = t.lastIndexOf('!');
    if (bang > 0) {
      sheet = wb.getSheet(t.slice(0, bang).replace(/^'|'$/g, '').replace(/''/g, "'"));
      ref = t.slice(bang + 1);
      if (!sheet) return { error: 'The source sheet no longer exists.' };
    }
    let rect = OX.parseRange(ref.replace(/\$/g, ''));
    if (!rect && /^[A-Za-z_\\][\w.]*$/.test(t)) {
      const def = wb.lookupName(t, contextSheet);
      if (def && def.ast && def.ast.t === 'ref') {
        const a = def.ast;
        sheet = a.sheet ? wb.getSheet(a.sheet) : contextSheet;
        rect = { r1: a.r1, c1: a.c1, r2: a.r2, c2: a.c2 };
      }
    }
    if (!rect || !sheet) return { error: 'The PivotTable data source reference isn\'t valid.' };
    if (OX.Ops && (OX.Ops.isFullCols(rect) || OX.Ops.isFullRows(rect))) rect = OX.Ops.clipToUsed(sheet, rect);
    return { sheet: sheet, rect: { r1: rect.r1, c1: rect.c1, r2: rect.r2, c2: rect.c2 } };
  }

  function displayText(v, nf) {
    if (v === null || v === undefined) return '';
    if (v instanceof OX.FormulaError) return v.code;
    return OX.NumFmt ? OX.NumFmt.format(v, nf || null).text : String(v);
  }

  /** Read the source cells: headings (values and number formats), the non-blank rows, and each column's first
   *  number format on a number. typeSource types the fields from these (in Rust in the desktop app). */
  function readRaw(wb, text, contextSheet) {
    const src = resolveSource(wb, text, contextSheet);
    if (src.error) return src;
    const sh = src.sheet, rect = src.rect;
    if (rect.r2 <= rect.r1) return { error: 'The PivotTable source needs a header row and at least one row of data.' };
    const headers = [], hnfs = [], cols = [];
    for (let c = rect.c1; c <= rect.c2; c++) { headers.push(sh.getValue(rect.r1, c)); hnfs.push((sh.styleAt(rect.r1, c) || {}).nf || null); cols.push(c); }
    const rows = [], srcRows = [];
    const W = cols.length;
    for (let r = rect.r1 + 1; r <= rect.r2; r++) {
      const row = new Array(W);
      let any = false;
      for (let j = 0; j < W; j++) { const v = sh.getValue(r, cols[j]); row[j] = v === '' ? null : v; if (row[j] !== null) any = true; }
      if (!any) continue;
      rows.push(row); srcRows.push(r);
    }
    const nfs = cols.map(function (c, j) {
      for (let i = 0; i < rows.length; i++) if (typeof rows[i][j] === 'number') { const st = sh.styleAt(srcRows[i], c); if (st && st.nf) return st.nf; }
      return null;
    });
    return { headers: headers, hnfs: hnfs, cols: cols, nfs: nfs, rows: rows, srcRows: srcRows, sheet: sh, rect: rect, table: src.table || null };
  }

  /** Field descriptors from the cells readRaw read: {fields, rows, srcRows, sheet, rect, table} | {error}. */
  function typeSource(raw) {
    const fields = [], seen = {};
    for (let j = 0; j < raw.cols.length; j++) {
      const c = raw.cols[j];
      let name = displayText(raw.headers[j], raw.hnfs[j]).trim();
      if (!name) return { error: 'The PivotTable field name is not valid. Every column of the source needs a heading (column ' + (OX.colToName ? OX.colToName(c) : c + 1) + ' is blank).' };
      let n = name, i = 2;
      while (seen[n.toLowerCase()]) n = name + i++;
      seen[n.toLowerCase()] = true;
      fields.push({ name: n, col: c, nf: null, date: false, numeric: false, text: 0, nums: 0, distinct: 0 });
    }
    const rows = raw.rows;
    // field typing
    fields.forEach(function (f, j) {
      const keys = new Set();
      let dates = 0;
      for (let i = 0; i < rows.length; i++) {
        const v = rows[i][j];
        if (typeof v === 'number') f.nums++;
        else if (typeof v === 'string') f.text++;
        if (keys.size < 100000) keys.add(itemKey(v));
      }
      f.nf = raw.nfs[j] || null;
      if (f.nf && OX.NumFmt && OX.NumFmt.isDateFormat(f.nf)) dates = f.nums;
      f.distinct = keys.size;
      f.numeric = f.nums > 0 && f.nums >= f.text;
      f.date = dates > 0 && dates >= f.text;
    });
    return { fields: fields, rows: rows, srcRows: raw.srcRows, sheet: raw.sheet, rect: raw.rect, table: raw.table };
  }

  /** Read the source into field descriptors and row arrays. */
  function readSource(wb, text, contextSheet) {
    const raw = readRaw(wb, text, contextSheet);
    return raw.error ? raw : Pivot.typeSource(raw);
  }

  /** Build a data object from plain arrays (tests, recommendations): headers + rows. */
  function fromArrays(headers, rows, opts) {
    const fields = headers.map(function (h, j) {
      let nums = 0, text = 0; const keys = new Set();
      rows.forEach(function (r) { const v = r[j]; if (typeof v === 'number') nums++; else if (typeof v === 'string') text++; keys.add(itemKey(v)); });
      const date = !!(opts && opts.dates && opts.dates.indexOf(h) >= 0);
      return { name: String(h), col: j, nf: date ? 'm/d/yyyy' : null, date: date, numeric: nums > 0 && nums >= text, text: text, nums: nums, distinct: keys.size };
    });
    return { fields: fields, rows: rows.map(function (r) { return r.map(function (v) { return v === undefined || v === '' ? null : v; }); }), srcRows: rows.map(function (_, i) { return i + 1; }) };
  }

  // ---------- items ----------
  function itemKey(v) {
    if (v === null || v === undefined || v === '') return 'blank';
    if (typeof v === 'number') return 'n:' + v;
    if (typeof v === 'string') return 's:' + v.toLowerCase();
    if (typeof v === 'boolean') return 'b:' + v;
    if (v instanceof OX.FormulaError) return 'e:' + v.code;
    return 's:' + String(v).toLowerCase();
  }

  /** A level extracts an item {key, label, sort} from a row. */
  function makeLevel(field, fi, part, grp, nf) {
    const lv = { field: field, fi: fi, part: part, grp: grp, nf: nf };
    if (part === 'num') {
      const st = grp.start, en = grp.end, by = grp.by > 0 ? grp.by : 1;
      const intg = Number.isInteger(by) && Number.isInteger(st);
      lv.get = function (v) {
        if (typeof v !== 'number') return plain(v);
        if (v < st) return { key: 'g<', label: '<' + st, sort: -Infinity };
        if (v > en) return { key: 'g>', label: '>' + en, sort: Infinity };
        const b = OX.round15(st + Math.floor(OX.round15((v - st) / by)) * by);
        return { key: 'g' + b, label: b + '-' + OX.round15(intg ? b + by - 1 : b + by), sort: b };
      };
    } else if (part) {
      lv.get = function (v) {
        const d = typeof v === 'number' ? OX.serialToDate(v) : null;
        if (!d) return plain(v);
        switch (part) {
          case 'years': return { key: 'y' + d.y, label: String(d.y), sort: d.y };
          case 'quarters': { const q = Math.floor((d.m - 1) / 3) + 1; return { key: 'q' + q, label: 'Qtr' + q, sort: q }; }
          case 'months': return { key: 'm' + d.m, label: MON[d.m - 1], sort: d.m };
          default: return { key: 'd' + (d.m * 100 + d.d), label: d.d + '-' + MON[d.m - 1], sort: d.m * 100 + d.d };
        }
      };
    } else lv.get = plain;
    return lv;
  }
  function plain(v) {
    const k = itemKey(v);
    return { key: k, label: k === 'blank' ? BLANK_LABEL : v, sort: k === 'blank' ? null : v, blank: k === 'blank' };
  }

  // ---------- aggregation ----------
  function Acc() { this.n = 0; this.nn = 0; this.sum = 0; this.prod = 1; this.min = Infinity; this.max = -Infinity; this.mean = 0; this.m2 = 0; this.err = null; }
  Acc.prototype.add = function (v) {
    if (v === null || v === undefined || v === '') return;
    this.n++;
    if (v instanceof OX.FormulaError) { if (!this.err) this.err = v; return; }
    if (typeof v !== 'number') return;
    this.nn++; this.sum += v; this.prod *= v;
    if (v < this.min) this.min = v;
    if (v > this.max) this.max = v;
    const d = v - this.mean; this.mean += d / this.nn; this.m2 += d * (v - this.mean);
  };
  function finish(acc, agg) {
    if (!acc) return null;
    const E = OX.Err;
    switch (agg) {
      case 'count': return acc.n;
      case 'countNums': return acc.nn;
    }
    if (acc.err) return acc.err;
    switch (agg) {
      case 'average': return acc.nn ? acc.sum / acc.nn : E.DIV0;
      case 'max': return acc.nn ? acc.max : 0;
      case 'min': return acc.nn ? acc.min : 0;
      case 'product': return acc.nn ? acc.prod : 0;
      case 'stdDev': return acc.nn > 1 ? Math.sqrt(Math.max(0, acc.m2 / (acc.nn - 1))) : E.DIV0;
      case 'stdDevp': return acc.nn > 0 ? Math.sqrt(Math.max(0, acc.m2 / acc.nn)) : E.DIV0;
      case 'var': return acc.nn > 1 ? acc.m2 / (acc.nn - 1) : E.DIV0;
      case 'varp': return acc.nn > 0 ? acc.m2 / acc.nn : E.DIV0;
      default: return acc.sum;
    }
  }

  function valueName(v) { return v.name || ((AGG_LABEL[v.agg || 'sum'] || 'Sum') + ' of ' + v.field); }

  // ---------- filters ----------
  function cmpLabel(a, b) {
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    return String(a).toLowerCase().localeCompare(String(b).toLowerCase());
  }
  function testOp(op, x, v, v2) {
    switch (op) {
      case 'eq': return cmpLabel(x, v) === 0;
      case 'ne': return cmpLabel(x, v) !== 0;
      case 'gt': return cmpLabel(x, v) > 0;
      case 'ge': return cmpLabel(x, v) >= 0;
      case 'lt': return cmpLabel(x, v) < 0;
      case 'le': return cmpLabel(x, v) <= 0;
      case 'between': return cmpLabel(x, v) >= 0 && cmpLabel(x, v2) <= 0;
      case 'notBetween': return cmpLabel(x, v) < 0 || cmpLabel(x, v2) > 0;
      case 'begins': return String(x).toLowerCase().indexOf(String(v).toLowerCase()) === 0;
      case 'notBegins': return String(x).toLowerCase().indexOf(String(v).toLowerCase()) !== 0;
      case 'ends': { const s = String(x).toLowerCase(), t = String(v).toLowerCase(); return s.slice(s.length - t.length) === t; }
      case 'notEnds': { const s = String(x).toLowerCase(), t = String(v).toLowerCase(); return s.slice(s.length - t.length) !== t; }
      case 'contains': return String(x).toLowerCase().indexOf(String(v).toLowerCase()) >= 0;
      case 'notContains': return String(x).toLowerCase().indexOf(String(v).toLowerCase()) < 0;
    }
    return true;
  }
  const LABEL_OPS = [['eq', 'Equals'], ['ne', 'Does Not Equal'], ['begins', 'Begins With'], ['notBegins', 'Does Not Begin With'], ['ends', 'Ends With'], ['notEnds', 'Does Not End With'],
    ['contains', 'Contains'], ['notContains', 'Does Not Contain'], ['gt', 'Is Greater Than'], ['ge', 'Is Greater Than or Equal To'], ['lt', 'Is Less Than'], ['le', 'Is Less Than or Equal To'],
    ['between', 'Is Between'], ['notBetween', 'Is Not Between']];
  const VALUE_OPS = [['eq', 'Equals'], ['ne', 'Does Not Equal'], ['gt', 'Is Greater Than'], ['ge', 'Is Greater Than or Equal To'], ['lt', 'Is Less Than'], ['le', 'Is Less Than or Equal To'],
    ['between', 'Is Between'], ['notBetween', 'Is Not Between']];

  // ---------- config ----------
  function normalize(cfg) {
    const c = Object.assign({ rows: [], cols: [], filters: [], values: [], fields: {}, layout: 'compact', subtotals: 'top', rowGrand: true, colGrand: true, emptyText: '', banded: false, repeatLabels: false }, cfg || {});
    c.rows = (c.rows || []).slice(); c.cols = (c.cols || []).slice(); c.filters = (c.filters || []).slice();
    c.values = (c.values || []).map(function (v) { return Object.assign({ agg: 'sum' }, v); });
    c.fields = c.fields || {};
    return c;
  }
  function defaultConfig() { return normalize({}); }

  /** Expand an area's field names into levels (date grouping can turn one field into several levels). */
  function levelsFor(data, cfg, names) {
    const out = [];
    names.forEach(function (name) {
      const fi = fieldIndex(data, name);
      if (fi < 0) return;
      const f = data.fields[fi];
      const g = (cfg.fields[name] || {}).group;
      if (g && g.type === 'date' && g.by && g.by.length) {
        DATE_PARTS.forEach(function (p) { if (g.by.indexOf(p) >= 0) out.push(makeLevel(name, fi, p, g, null)); });
      } else if (g && g.type === 'number') {
        let st = g.start, en = g.end;
        if (st === undefined || st === null || en === undefined || en === null) {
          let mn = Infinity, mx = -Infinity;
          data.rows.forEach(function (r) { const v = r[fi]; if (typeof v === 'number') { if (v < mn) mn = v; if (v > mx) mx = v; } });
          if (st === undefined || st === null) st = isFinite(mn) ? Math.floor(mn) : 0;
          if (en === undefined || en === null) en = isFinite(mx) ? Math.ceil(mx) : st;
        }
        out.push(makeLevel(name, fi, 'num', { start: st, end: en, by: g.by || 10 }, null));
      } else out.push(makeLevel(name, fi, null, null, f.nf));
    });
    return out;
  }
  function fieldIndex(data, name) {
    const lo = String(name).toLowerCase();
    for (let i = 0; i < data.fields.length; i++) if (data.fields[i].name.toLowerCase() === lo) return i;
    return -1;
  }

  // ---------- trees ----------
  function Node(parent, item, depth, lv) {
    this.parent = parent; this.depth = depth; this.children = []; this.map = new Map(); this.level = lv;
    this.key = item ? item.key : ''; this.label = item ? item.label : ''; this.sort = item ? item.sort : null; this.blank = !!(item && item.blank);
    this.path = !parent ? '' : (parent.depth === 0 ? this.key : parent.path + SEP + this.key);
  }
  function child(node, item, lv) {
    let ch = node.map.get(item.key);
    if (!ch) { ch = new Node(node, item, node.depth + 1, lv); node.map.set(item.key, ch); node.children.push(ch); }
    return ch;
  }

  /** Aggregate included rows; returns {rowRoot, colRoot, accs: Map(rowPath + SEP2 + colPath -> [Acc per value])}. */
  function aggregate(data, cfg, rowLv, colLv, include) {
    const rowRoot = new Node(null, null, 0, null), colRoot = new Node(null, null, 0, null);
    const accs = new Map();
    const V = cfg.values.length;
    const vfi = cfg.values.map(function (v) { return fieldIndex(data, v.field); });
    const rowNodes = new Array(rowLv.length + 1), colNodes = new Array(colLv.length + 1);
    for (let i = 0; i < data.rows.length; i++) {
      if (!include[i]) continue;
      const row = data.rows[i];
      rowNodes[0] = rowRoot;
      for (let a = 0; a < rowLv.length; a++) rowNodes[a + 1] = child(rowNodes[a], rowLv[a].get(row[rowLv[a].fi]), rowLv[a]);
      colNodes[0] = colRoot;
      for (let b = 0; b < colLv.length; b++) colNodes[b + 1] = child(colNodes[b], colLv[b].get(row[colLv[b].fi]), colLv[b]);
      for (let a = 0; a <= rowLv.length; a++) {
        const rp = rowNodes[a].path;
        for (let b = 0; b <= colLv.length; b++) {
          const k = rp + '\u0002' + colNodes[b].path;
          let arr = accs.get(k);
          if (!arr) { arr = new Array(V); for (let x = 0; x < V; x++) arr[x] = new Acc(); accs.set(k, arr); }
          for (let x = 0; x < V; x++) { arr[x].add(vfi[x] >= 0 ? row[vfi[x]] : null); }
        }
      }
    }
    return { rowRoot: rowRoot, colRoot: colRoot, accs: accs };
  }

  function rawValue(agg, cfg, rp, cp, vi) {
    const arr = agg.accs.get(rp + '\u0002' + cp);
    return arr ? finish(arr[vi], cfg.values[vi].agg) : null;
  }

  /** Rows to include, after report filters, manual item filters and label filters. */
  function baseInclude(data, cfg, levels) {
    const inc = new Uint8Array(data.rows.length);
    const checks = [];
    levels.forEach(function (lv) {
      const fs = cfg.fields[lv.field] || {};
      const hidden = fs.hidden && fs.hidden.length ? new Set(fs.hidden) : null;
      const lf = fs.labelFilter && fs.labelFilter.op && lv === lastLevelOf(levels, lv.field) ? fs.labelFilter : null;
      if (hidden || lf) checks.push({ lv: lv, hidden: hidden, lf: lf });
    });
    for (let i = 0; i < data.rows.length; i++) {
      let ok = true;
      for (let j = 0; j < checks.length && ok; j++) {
        const ch = checks[j], it = ch.lv.get(data.rows[i][ch.lv.fi]);
        if (ch.hidden && ch.hidden.has(it.key)) ok = false;
        else if (ch.lf) {
          const lab = it.blank ? BLANK_LABEL : (typeof it.label === 'number' && ch.lv.nf && typeof ch.lf.v === 'string' ? displayText(it.label, ch.lv.nf) : it.label);
          if (!testOp(ch.lf.op, lab, coerce(ch.lf.v, lab), coerce(ch.lf.v2, lab))) ok = false;
        }
      }
      inc[i] = ok ? 1 : 0;
    }
    return inc;
  }
  function coerce(v, like) {
    if (typeof like === 'number' && typeof v === 'string' && v.trim() !== '' && isFinite(Number(v))) return Number(v);
    return v;
  }
  function lastLevelOf(levels, field) { let l = null; levels.forEach(function (x) { if (x.field === field) l = x; }); return l; }

  /** Value filters / top N: hide nodes (by their totals within their parent) and return the excluded path prefixes. */
  function valueFilterExclusions(agg, cfg, levels, axis) {
    const out = [];
    const root = axis === 'row' ? agg.rowRoot : agg.colRoot;
    levels.forEach(function (lv, depth) {
      if (lv !== lastLevelOf(levels, lv.field)) return;
      const fs = cfg.fields[lv.field] || {};
      const vf = fs.valueFilter && fs.valueFilter.op ? fs.valueFilter : null, top = fs.top && fs.top.n > 0 ? fs.top : null;
      if (!vf && !top) return;
      const parents = [];
      (function walk(n) { if (n.depth === depth) { parents.push(n); return; } n.children.forEach(walk); })(root);
      parents.forEach(function (p) {
        const val = function (n, vi) {
          const v = axis === 'row' ? rawValue(agg, cfg, n.path, '', vi || 0) : rawValue(agg, cfg, '', n.path, vi || 0);
          return typeof v === 'number' ? v : null;
        };
        let keep = p.children.slice();
        if (vf) keep = keep.filter(function (n) { const v = val(n, vf.vi); return v !== null && testOp(vf.op, v, Number(vf.v), Number(vf.v2)); });
        if (top && cfg.values.length) {
          const sorted = keep.slice().sort(function (a, b) { const x = val(a, top.vi), y = val(b, top.vi); return top.dir === 'bottom' ? (x === null ? 1 : y === null ? -1 : x - y) : (x === null ? 1 : y === null ? -1 : y - x); });
          let n = top.n;
          if (top.by === 'percent') n = Math.max(1, Math.ceil(sorted.length * top.n / 100));
          else if (top.by === 'sum') {
            const total = sorted.reduce(function (s, x) { return s + (val(x, top.vi) || 0); }, 0);
            let acc = 0; n = 0;
            while (n < sorted.length && acc < total * top.n / 100) { acc += val(sorted[n], top.vi) || 0; n++; }
          }
          const set = new Set(sorted.slice(0, n));
          keep = keep.filter(function (x) { return set.has(x); });
        }
        const ks = new Set(keep);
        p.children.forEach(function (n) { if (!ks.has(n)) out.push(n.path); });
      });
    });
    return out;
  }

  function sortTree(root, levels, cfg, agg, axis) {
    (function walk(n) {
      if (!n.children.length) return;
      const lv = levels[n.depth];
      const fs = (lv && cfg.fields[lv.field]) || {};
      const s = fs.sort || {};
      const dir = s.dir === 'desc' ? -1 : 1;
      if (s.by === 'value' && cfg.values.length) {
        const vi = Math.min(s.vi || 0, cfg.values.length - 1);
        const val = function (x) { const v = axis === 'row' ? rawValue(agg, cfg, x.path, '', vi) : rawValue(agg, cfg, '', x.path, vi); return typeof v === 'number' ? v : null; };
        n.children.sort(function (a, b) { const x = val(a), y = val(b); if (x === null || y === null) return x === y ? 0 : (x === null ? 1 : -1); return (x - y) * dir; });
      } else {
        n.children.sort(function (a, b) {
          if (a.blank || b.blank) return a.blank === b.blank ? 0 : (a.blank ? 1 : -1);
          return OX.sortCompare(a.sort, b.sort) * dir;
        });
      }
      n.children.forEach(walk);
    })(root);
  }

  // ---------- compute + layout ----------
  function compute(data, config) {
    const cfg = normalize(config);
    if (!data || data.error) return { error: (data && data.error) || 'No data.', cells: [], width: 0, height: 0 };
    // drop references to fields that no longer exist (source changed)
    const exists = function (n) { return fieldIndex(data, n) >= 0; };
    cfg.rows = cfg.rows.filter(exists); cfg.cols = cfg.cols.filter(exists); cfg.filters = cfg.filters.filter(exists);
    cfg.values = cfg.values.filter(function (v) { return exists(v.field); });
    const rowLv = levelsFor(data, cfg, cfg.rows), colLv = levelsFor(data, cfg, cfg.cols), filLv = levelsFor(data, cfg, cfg.filters);
    const allLv = rowLv.concat(colLv, filLv);
    const include = baseInclude(data, cfg, allLv);
    let agg = aggregate(data, cfg, rowLv, colLv, include);
    const exR = valueFilterExclusions(agg, cfg, rowLv, 'row'), exC = valueFilterExclusions(agg, cfg, colLv, 'col');
    if (exR.length || exC.length) {
      const sr = new Set(exR), sc = new Set(exC);
      for (let i = 0; i < data.rows.length; i++) {
        if (!include[i]) continue;
        const row = data.rows[i];
        let p = '';
        for (let a = 0; a < rowLv.length; a++) { p = (a ? p + SEP : '') + rowLv[a].get(row[rowLv[a].fi]).key; if (sr.has(p)) { include[i] = 0; break; } }
        if (!include[i]) continue;
        p = '';
        for (let b = 0; b < colLv.length; b++) { p = (b ? p + SEP : '') + colLv[b].get(row[colLv[b].fi]).key; if (sc.has(p)) { include[i] = 0; break; } }
      }
      agg = aggregate(data, cfg, rowLv, colLv, include);
    }
    sortTree(agg.rowRoot, rowLv, cfg, agg, 'row');
    sortTree(agg.colRoot, colLv, cfg, agg, 'col');
    const res = layout(data, cfg, agg, rowLv, colLv, filLv);
    res.include = include;
    res.cfg = cfg;
    res.rowLevels = rowLv; res.colLevels = colLv;
    return res;
  }

  function subtotalOn(cfg, lv) {
    if (cfg.subtotals === 'none') return false;
    const fs = cfg.fields[lv.field] || {};
    return fs.subtotal !== false;
  }

  function layout(data, cfg, agg, rowLv, colLv, filLv) {
    const V = cfg.values.length;
    const R = rowLv.length, M = colLv.length;
    const tab = cfg.layout === 'tabular', outline = cfg.layout === 'outline', compact = !tab && !outline;
    const subBottom = tab || cfg.subtotals === 'bottom';
    // ----- columns -----
    const colItems = []; // {node, type: 'item'|'sub'|'grand'}
    if (M) {
      (function walk(n) {
        n.children.forEach(function (ch) {
          if (ch.children.length) {
            walk(ch);
            if (subtotalOn(cfg, colLv[ch.depth - 1])) colItems.push({ node: ch, type: 'sub' });
          } else colItems.push({ node: ch, type: 'item' });
        });
      })(agg.colRoot);
      if (cfg.rowGrand) colItems.push({ node: agg.colRoot, type: 'grand' });
    } else colItems.push({ node: agg.colRoot, type: 'item' });
    const dataCols = []; // {ci, vi}
    colItems.forEach(function (ci) { for (let vi = 0; vi < V; vi++) dataCols.push({ item: ci, vi: vi }); });
    // ----- rows -----
    const rowItems = []; // {node, type: 'item'|'head'|'sub'|'grand', lead: node for tabular label display}
    if (R) {
      (function walk(n) {
        n.children.forEach(function (ch) {
          const lv = rowLv[ch.depth - 1];
          if (ch.children.length) {
            const sub = subtotalOn(cfg, lv);
            if (tab) { walk(ch); if (sub) rowItems.push({ node: ch, type: 'sub' }); return; }
            rowItems.push({ node: ch, type: sub && !subBottom ? 'item' : 'head', parent: true });
            walk(ch);
            if (sub && subBottom) rowItems.push({ node: ch, type: 'sub' });
          } else rowItems.push({ node: ch, type: 'item' });
        });
      })(agg.rowRoot);
      if (cfg.colGrand) rowItems.push({ node: agg.rowRoot, type: 'grand' });
    } else if (V) rowItems.push({ node: agg.rowRoot, type: 'item', solo: true });
    // ----- geometry -----
    const labelCols = R ? (compact ? 1 : R) : (M ? 1 : 0);
    const hdrRows = M ? 1 + M + (V > 1 ? 1 : 0) : (V || R ? 1 : 0);
    const width = Math.max(cfg.filters.length ? 2 : 1, labelCols + dataCols.length);
    const F = filLv.length ? cfg.filters.length : 0;
    const bodyTop = F ? F + 1 : 0;
    const height = bodyTop + hdrRows + rowItems.length;
    const cells = [];
    for (let r = 0; r < height; r++) cells.push(new Array(width).fill(null));
    const put = function (r, c, v, k, l, nf) { cells[r][c] = { v: v === undefined ? null : v, k: k, l: l || 0, nf: nf || null }; };
    // ----- report filters -----
    const filterCells = [];
    cfg.filters.forEach(function (name, i) {
      const fs = cfg.fields[name] || {};
      const hid = fs.hidden || [];
      let label = '(All)';
      if (hid.length) {
        const fi = fieldIndex(data, name);
        const seen = new Map();
        data.rows.forEach(function (r) { const it = plain(r[fi]); if (!seen.has(it.key)) seen.set(it.key, it); });
        const vis = Array.from(seen.keys()).filter(function (k) { return hid.indexOf(k) < 0; });
        label = vis.length === 1 ? displayText(seen.get(vis[0]).label, data.fields[fi].nf) || BLANK_LABEL : (vis.length ? '(Multiple Items)' : '(None)');
      }
      put(i, 0, name, 'fl');
      put(i, 1, label, 'fv');
      filterCells.push({ r: i, c: 1, field: name });
    });
    // ----- header -----
    const top = bodyTop;
    const vname = function (vi) { return valueName(cfg.values[vi]); };
    const headerCells = [];
    if (hdrRows) {
      if (M) {
        put(top, 0, V === 1 ? vname(0) : null, 'cap');
        for (let c = 1; c < width; c++) put(top, c, null, 'cap');
        if (labelCols < width) { put(top, labelCols, 'Column Labels', 'cap'); headerCells.push({ r: top, c: labelCols, axis: 'col' }); }
        for (let lvl = 0; lvl < M + (V > 1 ? 1 : 0); lvl++) for (let c = 0; c < width; c++) put(top + 1 + lvl, c, null, 'ch');
        // column item labels: each item is labelled above its first column
        let prev = null;
        dataCols.forEach(function (dc, j) {
          const c = labelCols + j, it = dc.item;
          if (it.type === 'item') {
            const chain = chainOf(it.node);
            chain.forEach(function (nd, d) { if (!prev || prev[d] !== nd) put(top + 1 + d, c, nd.label, 'ch', 0, nd.level.nf); });
            prev = chain;
          } else {
            prev = null;
            if (dc.vi === 0) put(it.type === 'grand' ? top + 1 : top + it.node.depth, c, it.type === 'grand' ? 'Grand Total' : labelText(it.node) + ' Total', it.type === 'grand' ? 'chg' : 'chs');
            else if (cells[top + 1][c].k === 'ch') cells[top + 1][c].k = it.type === 'grand' ? 'chg' : 'chs';
          }
          if (V > 1) {
            const lab = it.type === 'grand' ? 'Total ' + vname(dc.vi) : it.type === 'sub' ? labelText(it.node) + ' ' + vname(dc.vi) : vname(dc.vi);
            put(top + M + 1, c, lab, it.type === 'item' ? 'ch' : it.type === 'grand' ? 'chg' : 'chs');
          }
        });
      } else {
        for (let c = 0; c < width; c++) put(top, c, null, 'ch');
        dataCols.forEach(function (dc, j) { put(top, labelCols + j, vname(dc.vi), 'ch'); });
      }
      // row header captions in the last header row
      const hr = top + hdrRows - 1;
      if (R) {
        if (compact) { put(hr, 0, 'Row Labels', 'rh'); headerCells.push({ r: hr, c: 0, axis: 'row' }); }
        else rowLv.forEach(function (lv, i) {
          put(hr, i, lv.part && lv.part !== 'num' && lv !== lastLevelOf(rowLv, lv.field) ? cap(lv.part) : lv.field, 'rh');
          headerCells.push({ r: hr, c: i, axis: 'row', field: lv.field });
        });
      }
    }
    // ----- body -----
    const rowRefs = new Array(height).fill(null);
    const colRefs = new Array(width).fill(null);
    dataCols.forEach(function (dc, j) { colRefs[labelCols + j] = dc; });
    const pctNf = '0.00%';
    let band = 0;
    rowItems.forEach(function (ri, i) {
      const r = top + hdrRows + i;
      const n = ri.node;
      const isGrand = ri.type === 'grand', isSub = ri.type === 'sub', isHead = ri.type === 'head';
      const role = isGrand ? 'g' : isSub ? 's' : ri.parent ? 'p' : 'r';
      if (!isGrand && !isSub && !ri.parent) band++;
      for (let c = 0; c < width; c++) put(r, c, null, role, 0);
      if (role === 'r' && cfg.banded) for (let c = 0; c < width; c++) cells[r][c].b = band % 2;
      // labels
      if (isGrand) put(r, 0, 'Grand Total', 'g');
      else if (ri.solo) put(r, 0, labelCols ? (V === 1 ? vname(0) : 'Values') : null, 'r');
      else if (compact) put(r, 0, isSub ? labelText(n) + ' Total' : n.label, role, n.depth - 1, isSub ? null : n.level.nf);
      else {
        const col = Math.min(labelCols - 1, n.depth - 1);
        put(r, col, isSub ? labelText(n) + ' Total' : n.label, role, 0, isSub ? null : n.level.nf);
        if (tab && !isSub) {
          // tabular: parent labels share the row of their first descendant
          let p = n.parent, cc = col - 1, cur = n;
          while (p && p.depth > 0 && cc >= 0) {
            if (p.children[0] === cur || cfg.repeatLabels) put(r, cc, p.label, role, 0, p.level.nf);
            cur = p; p = p.parent; cc--;
          }
        } else if (cfg.repeatLabels && !isSub) {
          let p = n.parent, cc = col - 1;
          while (p && p.depth > 0 && cc >= 0) { put(r, cc, p.label, role, 0, p.level.nf); p = p.parent; cc--; }
        }
      }
      rowRefs[r] = ri;
      if (isHead) return;
      dataCols.forEach(function (dc, j) {
        const c = labelCols + j;
        const vdef = cfg.values[dc.vi];
        let v = showAs(agg, cfg, n, dc.item.node, dc.vi, rowLv, colLv);
        if (v === null && cfg.emptyText !== '' && cfg.emptyText !== null && cfg.emptyText !== undefined) v = cfg.emptyText;
        const sa = vdef.showAs && vdef.showAs.type;
        put(r, c, v, role, 0, vdef.nf || (sa && PCT_SHOW[sa] ? pctNf : null));
        if (role === 'r' && cfg.banded) cells[r][c].b = band % 2;
        cells[r][c].d = 1; // data cell
        if (dc.item.type === 'grand' || dc.item.type === 'sub') cells[r][c].t = 1; // total column
      });
    });
    return { cells: cells, width: width, height: height, bodyTop: bodyTop, hdrRows: hdrRows, labelCols: labelCols, rowRefs: rowRefs, colRefs: colRefs,
      filterCells: filterCells, headerCells: headerCells, valueCount: V, dataTop: top + hdrRows, agg: agg };
  }
  function chainOf(n) { const out = []; while (n && n.depth > 0) { out.unshift(n); n = n.parent; } return out; }
  function labelText(n) { return typeof n.label === 'string' ? n.label : displayText(n.label, n.level && n.level.nf); }
  function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }

  // ---------- show values as ----------
  function showAs(agg, cfg, rn, cn, vi, rowLv, colLv) {
    const vdef = cfg.values[vi];
    const sa = vdef.showAs || {};
    const raw = rawValue(agg, cfg, rn.path, cn.path, vi);
    const t = sa.type || 'normal';
    if (t === 'normal' || raw === null) return raw;
    if (raw instanceof OX.FormulaError) return raw;
    const div = function (a, b) { if (typeof a !== 'number') return a; if (b instanceof OX.FormulaError) return b; if (typeof b !== 'number' || b === 0) return OX.Err.DIV0; return a / b; };
    switch (t) {
      case 'pctGrand': return div(raw, rawValue(agg, cfg, '', '', vi));
      case 'pctCol': return div(raw, rawValue(agg, cfg, '', cn.path, vi));
      case 'pctRow': return div(raw, rawValue(agg, cfg, rn.path, '', vi));
    }
    // base-field calculations
    const onRows = rowLv.some(function (l) { return l.field === sa.field; });
    const levels = onRows ? rowLv : colLv;
    let depth = -1;
    levels.forEach(function (l, i) { if (l.field === sa.field && depth < 0) depth = i; });
    if (depth < 0) return t === 'running' ? raw : OX.Err.NA;
    const node = onRows ? rn : cn;
    if (node.depth <= depth) return t === 'running' ? null : null; // totals above the base field: blank like Excel
    let target = node; while (target.depth > depth + 1) target = target.parent;
    const parent = target.parent, sibs = parent.children;
    const idx = sibs.indexOf(target);
    const swap = function (base) {
      // path with `target` replaced by `base`
      const tail = node.path.slice(target.path.length);
      const p = base.path + tail;
      return onRows ? rawValue(agg, cfg, p, cn.path, vi) : rawValue(agg, cfg, rn.path, p, vi);
    };
    if (t === 'running') {
      let sum = 0;
      for (let i = 0; i <= idx; i++) { const v = swap(sibs[i]); if (v instanceof OX.FormulaError) return v; if (typeof v === 'number') sum += v; }
      return sum;
    }
    let base = null;
    if (sa.item === '(previous)') base = sibs[idx - 1] || null;
    else if (sa.item === '(next)') base = sibs[idx + 1] || null;
    else base = parent.map.get(sa.item) || null;
    if (sa.item === '(previous)' && idx === 0 || sa.item === '(next)' && idx === sibs.length - 1) return t === 'pctOf' ? 1 : null;
    if (base === target) return t === 'pctOf' ? 1 : null;
    if (!base) return OX.Err.NA;
    const bv = swap(base);
    if (bv === null) return OX.Err.NA;
    if (t === 'diff') return typeof bv === 'number' ? raw - bv : bv;
    if (t === 'pctOf') return div(raw, bv);
    if (t === 'pctDiff') { const d = div(raw - (typeof bv === 'number' ? bv : 0), bv); return d; }
    return raw;
  }

  // ---------- drill-down ----------
  /** Indexes into data.rows behind the value cell (r, c) of a computed result (or null when not a value cell). */
  function drillRows(data, res, r, c) {
    const ri = res.rowRefs && res.rowRefs[r], dc = res.colRefs && res.colRefs[c];
    if (!ri || !dc || ri.type === 'head') return null;
    const rows = [];
    const matchPath = function (row, node, levels) {
      const chain = chainOf(node);
      for (let d = 0; d < chain.length; d++) if (levels[d].get(row[levels[d].fi]).key !== chain[d].key) return false;
      return true;
    };
    for (let i = 0; i < data.rows.length; i++) {
      if (!res.include[i]) continue;
      if (!matchPath(data.rows[i], ri.node, res.rowLevels)) continue;
      if (!matchPath(data.rows[i], dc.item.node, res.colLevels)) continue;
      rows.push(i);
    }
    return rows;
  }

  /** Distinct items of a field (for filter lists): [{key, label, text}], sorted like the pivot would. */
  function fieldItems(data, cfg, name) {
    cfg = normalize(cfg);
    const fi = fieldIndex(data, name);
    if (fi < 0) return [];
    const lvls = levelsFor(data, cfg, [name]);
    const lv = lvls[lvls.length - 1];
    const map = new Map();
    data.rows.forEach(function (r) { const it = lv.get(r[fi]); if (!map.has(it.key)) map.set(it.key, it); });
    const items = Array.from(map.values());
    items.sort(function (a, b) { if (a.blank || b.blank) return a.blank === b.blank ? 0 : (a.blank ? 1 : -1); return OX.sortCompare(a.sort, b.sort); });
    return items.map(function (it) { return { key: it.key, label: it.label, text: it.blank ? BLANK_LABEL : displayText(it.label, lv.nf) }; });
  }

  // ---------- recommendations ----------
  /** Suggest 2–4 layouts from the data shape: [{title, config}] */
  function suggest(data) {
    if (!data || data.error) return [];
    const n = data.rows.length;
    const nums = data.fields.filter(function (f) { return f.numeric && !f.date && f.distinct > 1; });
    const dates = data.fields.filter(function (f) { return f.date; });
    const cats = data.fields.filter(function (f) { return !f.numeric && !f.date && f.distinct > 1 && f.distinct <= Math.max(12, n * 0.6); });
    const out = [];
    const add = function (title, cfg) { if (out.length < 4) out.push({ title: title, config: normalize(cfg) }); };
    const v0 = nums[0], v1 = nums[1];
    if (cats[0] && v0) add('Sum of ' + v0.name + ' by ' + cats[0].name, { rows: [cats[0].name], values: [{ field: v0.name, agg: 'sum' }] });
    if (dates[0] && v0) add('Sum of ' + v0.name + ' by ' + dates[0].name, { rows: [dates[0].name], values: [{ field: v0.name, agg: 'sum' }], fields: (function () { const o = {}; o[dates[0].name] = { group: { type: 'date', by: ['years', 'months'] } }; return o; })() });
    if (cats[0] && cats[1] && v0 && cats[1].distinct <= 10) add('Sum of ' + v0.name + ' by ' + cats[0].name + ' and ' + cats[1].name, { rows: [cats[0].name], cols: [cats[1].name], values: [{ field: v0.name, agg: 'sum' }] });
    if (cats[0] && v1) add('Sum of ' + v1.name + ' by ' + cats[0].name, { rows: [cats[0].name], values: [{ field: v1.name, agg: 'sum' }] });
    if (cats[1] && v0) add('Sum of ' + v0.name + ' by ' + cats[1].name, { rows: [cats[1].name], values: [{ field: v0.name, agg: 'sum' }] });
    if (cats[0]) add('Count of ' + cats[0].name, { rows: [cats[0].name], values: [{ field: cats[0].name, agg: 'count' }] });
    if (!out.length && v0) add('Sum of ' + v0.name, { values: [{ field: v0.name, agg: 'sum' }] });
    return out;
  }

  const Pivot = OX.Pivot = {
    AGGS: AGGS, AGG_LABEL: AGG_LABEL, SHOW_AS: SHOW_AS, LABEL_OPS: LABEL_OPS, VALUE_OPS: VALUE_OPS, DATE_PARTS: DATE_PARTS, BLANK_LABEL: BLANK_LABEL,
    sourceResolvers: [],
    resolveSource: resolveSource, readRaw: readRaw, typeSource: typeSource, readSource: readSource, fromArrays: fromArrays, compute: compute, drillRows: drillRows,
    fieldItems: fieldItems, suggest: suggest, normalize: normalize, defaultConfig: defaultConfig, valueName: valueName, itemKey: itemKey,
    displayText: displayText, finish: finish, Acc: Acc
  };
})(globalThis.OX = globalThis.OX || {});
