/* Data tools core (no DOM):
 *  - OX.FlashFill: learn a string transformation from examples (substrings, delimiter fields, words/numbers,
 *    initials, case changes, concatenation of columns, constants) and apply it to the remaining rows.
 *  - OX.DataTools: Advanced Filter (criteria ranges), cleanup (trim, clean, change case, text -> numbers,
 *    remove blank rows) and split-column parsing (delimited / fixed width). */
(function (OX) {
  'use strict';
  const FF = OX.FlashFill = {};

  // ---------- expressions: functions of a row's input strings ----------
  const CASES = ['id', 'upper', 'lower', 'proper'];
  function applyCase(s, k) {
    if (k === 'upper') return s.toUpperCase();
    if (k === 'lower') return s.toLowerCase();
    if (k === 'proper') return s.toLowerCase().replace(/(^|[^A-Za-zÀ-ÿ'])([a-zà-ÿ])/g, function (m, a, b) { return a + b.toUpperCase(); });
    return s;
  }
  const DELIMS = [' ', ',', '-', '/', '.', '@', '_', '|', ';', ':', '\\', '\t'];
  const CLASSES = {
    word: /[A-Za-zÀ-ÿ]+(?:'[A-Za-z]+)?/g,
    num: /\d+(?:[.,]\d+)*/g,
    alnum: /[A-Za-z0-9À-ÿ]+/g
  };
  function tokens(s, cls) { const re = new RegExp(CLASSES[cls].source, 'g'); const out = []; let m; while ((m = re.exec(s))) out.push(m[0]); return out; }
  function pick(arr, i) { const k = i >= 0 ? i : arr.length + i; return k >= 0 && k < arr.length ? arr[k] : null; }
  /** Evaluate one expression on the inputs; null when it doesn't apply. */
  function evalExpr(e, inp) {
    if (e.k === 'const') return e.s;
    const src = inp[e.col];
    if (src === null || src === undefined) return null;
    let v = null;
    switch (e.k) {
      case 'col': v = src.trim(); break;
      case 'field': { const parts = src.split(e.d).map(function (x) { return x.trim(); }).filter(function (x) { return x !== ''; }); v = pick(parts, e.i); break; }
      case 'tok': v = pick(tokens(src, e.cls), e.i); break;
      case 'init': { const w = pick(tokens(src, 'word'), e.i); v = w ? w[0] : null; break; }
      case 'digits': v = src.replace(/\D+/g, ''); if (!v) v = null; break;
      case 'head': v = src.length >= e.n ? src.slice(0, e.n) : null; break;
      case 'tail': v = src.length >= e.n ? src.slice(src.length - e.n) : null; break;
      case 'after': { const i = src.indexOf(e.d); v = i >= 0 ? src.slice(i + e.d.length).trim() : null; break; }
      case 'before': { const i = src.indexOf(e.d); v = i >= 0 ? src.slice(0, i).trim() : null; break; }
      case 'afterLast': { const i = src.lastIndexOf(e.d); v = i >= 0 ? src.slice(i + e.d.length).trim() : null; break; }
      case 'beforeLast': { const i = src.lastIndexOf(e.d); v = i >= 0 ? src.slice(0, i).trim() : null; break; }
    }
    if (v === null || v === '') return v === '' ? null : v;
    return applyCase(v, e.c || 'id');
  }
  function cost(e) {
    switch (e.k) {
      case 'const': return 1 + e.s.length * 0.35 + (/[A-Za-z0-9]/.test(e.s) ? 1.5 : 0);
      case 'col': return 1;
      case 'field': case 'tok': return (e.k === 'tok' && e.cls === 'word' ? 1.15 : 1.2) + (e.i < 0 ? 0.05 : 0) + Math.abs(e.i) * 0.02;
      case 'init': return 1.1;
      case 'digits': return 1.3;
      case 'after': case 'before': case 'afterLast': case 'beforeLast': return 1.25;
      default: return 2.2; // positional substrings
    }
  }
  /** All expressions (for one example) that produce each substring of the output. */
  function candidates(inp, out) {
    const exprs = [];
    inp.forEach(function (src, col) {
      if (src === null || src === undefined || src === '') return;
      const add = function (base) { CASES.forEach(function (c) { exprs.push(Object.assign({ c: c }, base, { col: col })); }); };
      add({ k: 'col' });
      DELIMS.forEach(function (d) {
        if (src.indexOf(d) < 0) return;
        const n = src.split(d).filter(function (x) { return x.trim() !== ''; }).length;
        for (let i = 0; i < Math.min(n, 8); i++) { add({ k: 'field', d: d, i: i }); add({ k: 'field', d: d, i: -(i + 1) }); }
        ['after', 'before', 'afterLast', 'beforeLast'].forEach(function (k) { add({ k: k, d: d }); });
      });
      Object.keys(CLASSES).forEach(function (cls) {
        const n = tokens(src, cls).length;
        for (let i = 0; i < Math.min(n, 8); i++) { add({ k: 'tok', cls: cls, i: i }); add({ k: 'tok', cls: cls, i: -(i + 1) }); }
      });
      const nw = tokens(src, 'word').length;
      for (let i = 0; i < Math.min(nw, 8); i++) { add({ k: 'init', i: i }); add({ k: 'init', i: -(i + 1) }); }
      exprs.push({ k: 'digits', col: col, c: 'id' });
      for (let n = 1; n <= Math.min(src.length, 12); n++) { add({ k: 'head', n: n }); add({ k: 'tail', n: n }); }
    });
    // index by produced string
    const byStr = new Map();
    exprs.forEach(function (e) {
      const v = evalExpr(e, inp);
      if (v === null || out.indexOf(v) < 0) return;
      let a = byStr.get(v); if (!a) byStr.set(v, a = []);
      a.push(e);
    });
    return byStr;
  }
  function key(e) { return JSON.stringify(e); }
  /** Enumerate programs (lists of expressions) producing `out` from `inp`, cheapest first. */
  function programs(inp, out, limit) {
    const byStr = candidates(inp, out);
    const L = out.length;
    // edges[i] = [{j, e}]
    const edges = [];
    for (let i = 0; i < L; i++) {
      edges.push([]);
      for (let j = i + 1; j <= L; j++) {
        const sub = out.slice(i, j);
        const es = byStr.get(sub);
        if (es) {
          // keep a few of the cheapest distinct expressions for this segment
          es.slice().sort(function (a, b) { return cost(a) - cost(b); }).slice(0, 24).forEach(function (e) { edges[i].push({ j: j, e: e }); });
        }
        if (!/[A-Za-z0-9]/.test(sub) || sub.length <= 2 || (i === 0 && j === L)) edges[i].push({ j: j, e: { k: 'const', s: sub } });
      }
    }
    // cheapest remaining cost from each position
    const best = new Array(L + 1).fill(Infinity);
    best[L] = 0;
    for (let i = L - 1; i >= 0; i--) edges[i].forEach(function (x) { best[i] = Math.min(best[i], cost(x.e) + best[x.j]); });
    if (!isFinite(best[0])) return [];
    const res = [];
    const bound = best[0] + 3;
    const walk = function (i, acc, c) {
      if (res.length >= limit) return;
      if (i === L) { res.push({ p: acc.slice(), cost: c }); return; }
      const opts = edges[i].filter(function (x) { return c + cost(x.e) + best[x.j] <= bound; }).sort(function (a, b) { return (cost(a.e) + best[a.j]) - (cost(b.e) + best[b.j]); });
      for (let k = 0; k < opts.length && res.length < limit; k++) { acc.push(opts[k].e); walk(opts[k].j, acc, c + cost(opts[k].e)); acc.pop(); }
    };
    walk(0, [], 0);
    res.sort(function (a, b) { return a.cost - b.cost; });
    return res;
  }
  FF.run = function (prog, inp) {
    let s = '';
    for (let i = 0; i < prog.length; i++) { const v = evalExpr(prog[i], inp); if (v === null) return null; s += v; }
    return s;
  };
  /**
   * Learn a program from examples [{inputs: [string...], output: string}]. Returns {program, describe} or null.
   * `others` (optional) are inputs of rows to fill: programs that work on more of them are preferred.
   */
  FF.learn = function (examples, others) {
    examples = examples.filter(function (x) { return x.output !== '' && x.output !== null && x.output !== undefined; });
    if (!examples.length) return null;
    // start from the shortest example (fewest decompositions), validate on all
    const order = examples.slice().sort(function (a, b) { return a.output.length - b.output.length; });
    const cands = programs(order[0].inputs, order[0].output, 4000);
    let bestP = null, bestScore = -Infinity;
    const seen = new Set();
    for (let i = 0; i < cands.length; i++) {
      const p = cands[i].p;
      const k = p.map(key).join('|');
      if (seen.has(k)) continue;
      seen.add(k);
      let ok = true;
      for (let j = 0; j < examples.length && ok; j++) if (FF.run(p, examples[j].inputs) !== examples[j].output) ok = false;
      if (!ok) continue;
      // prefer programs that also apply to the rows being filled, then cheaper ones
      let applies = 0;
      if (others) for (let j = 0; j < others.length; j++) if (FF.run(p, others[j]) !== null) applies++;
      const allConst = p.every(function (e) { return e.k === 'const'; });
      const score = applies * 10 - cands[i].cost - (allConst && others && others.length ? 1000 : 0);
      if (score > bestScore) { bestScore = score; bestP = p; }
      if (!others && bestP) break;
    }
    return bestP ? { program: bestP } : null;
  };
  FF.describe = function (prog, names) {
    const nm = function (c) { return names && names[c] ? names[c] : 'column ' + (c + 1); };
    const cs = function (e) { return e.c && e.c !== 'id' ? ' (' + e.c + ')' : ''; };
    const ord = function (i) { return i >= 0 ? ['first', 'second', 'third', 'fourth', 'fifth'][i] || (i + 1) + 'th' : i === -1 ? 'last' : (-i) + 'th from last'; };
    return prog.map(function (e) {
      switch (e.k) {
        case 'const': return '"' + e.s + '"';
        case 'col': return nm(e.col) + cs(e);
        case 'field': return ord(e.i) + ' part of ' + nm(e.col) + ' split by "' + e.d + '"' + cs(e);
        case 'tok': return ord(e.i) + ' ' + (e.cls === 'num' ? 'number' : 'word') + ' of ' + nm(e.col) + cs(e);
        case 'init': return 'initial of the ' + ord(e.i) + ' word of ' + nm(e.col) + cs(e);
        case 'digits': return 'digits of ' + nm(e.col);
        case 'head': return 'first ' + e.n + ' characters of ' + nm(e.col) + cs(e);
        case 'tail': return 'last ' + e.n + ' characters of ' + nm(e.col) + cs(e);
        default: return e.k.replace(/([A-Z])/g, ' $1').toLowerCase() + ' "' + e.d + '" in ' + nm(e.col) + cs(e);
      }
    }).join(' + ');
  };

  /**
   * Plan a Flash Fill for the target column at (r, c): uses the contiguous region around it; rows with a value in
   * the target column are examples, blank ones are filled. Returns {program, rows: [{r, value}], examples, inputCols,
   * header} or {error}.
   */
  FF.plan = function (sheet, r, c) {
    const g = FF.gather(sheet, r, c);
    return g.error ? g : FF.planFrom(g);
  };
  /** The sheet part of plan: examples [{r, inputs, output, num}], blanks [{r, inputs}], inputCols, col, names. */
  FF.gather = function (sheet, r, c) {
    let rect = OX.Ops.currentRegion(sheet, r, c);
    const t = OX.Tables && OX.Tables.at(sheet, r, c);
    let header = -1;
    if (t) { const d = OX.Tables.dataRows(t); rect = { r1: d.r1, c1: t.ref.c1, r2: d.r2, c2: t.ref.c2 }; }
    else {
      // header row: text in the target column that doesn't look like an example of the others
      const v0 = sheet.getValue(rect.r1, c);
      if (rect.r2 > rect.r1 && OX.Tables && OX.Tables.guessHeaders(sheet, rect) && typeof v0 === 'string') header = rect.r1;
      // a new column right of the data: the region may not include it yet
      if (rect.r2 === rect.r1) rect = OX.Ops.currentRegion(sheet, r, Math.max(0, c - 1));
    }
    const r1 = header >= 0 ? header + 1 : rect.r1;
    const cols = [];
    for (let cc = Math.min(rect.c1, c); cc <= Math.max(rect.c2, c); cc++) if (cc !== c) cols.push(cc);
    if (!cols.length) return { error: 'Flash Fill needs a column of data next to the one you are filling.' };
    const text = function (rr, cc) { return OX.Ops.displayText(sheet, rr, cc); };
    const examples = [], blanks = [];
    for (let rr = r1; rr <= rect.r2; rr++) {
      if (sheet.isRowHidden(rr)) continue;
      const inputs = cols.map(function (cc) { const s = text(rr, cc); return s === '' ? null : s; });
      if (inputs.every(function (x) { return x === null; })) continue;
      const cell = sheet.getCell(rr, c);
      if (cell && cell.f) continue;
      const out = sheet.getValue(rr, c);
      if (out !== null && out !== '') examples.push({ r: rr, inputs: inputs, output: text(rr, c), num: typeof out === 'number' });
      else blanks.push({ r: rr, inputs: inputs });
    }
    if (!examples.length) return { error: 'Type an example of the result you want in the column first, then use Flash Fill.' };
    if (!blanks.length) return { error: 'There are no blank cells below or beside your examples to fill.' };
    const names = cols.map(function (cc) { return header >= 0 ? text(header, cc) : OX.colToName(cc); });
    return { examples: examples, blanks: blanks, inputCols: cols, col: c, names: names };
  };
  /** The learning part of plan (in Rust in the desktop app): {program, rows: [{r, value, inputs}], ...} | {error}. */
  FF.planFrom = function (g) {
    const examples = g.examples, blanks = g.blanks;
    const learned = FF.learn(examples, blanks.map(function (b) { return b.inputs; }));
    if (!learned) return { error: 'Flash Fill didn\'t recognize a pattern. Type one or two more examples and try again.' };
    const isNum = examples.every(function (e) { return e.num; });
    const rows = [];
    blanks.forEach(function (b) {
      const v = FF.run(learned.program, b.inputs);
      if (v !== null) rows.push({ r: b.r, value: v, inputs: b.inputs });
    });
    if (!rows.length) return { error: 'Flash Fill didn\'t recognize a pattern. Type one or two more examples and try again.' };
    return { program: learned.program, rows: rows, examples: examples, inputCols: g.inputCols, col: g.col, numeric: isNum, describe: FF.describe(learned.program, g.names) };
  };
  FF.fill = function (wb, sheet, plan) {
    wb.tx('Flash Fill', function () {
      plan.rows.forEach(function (x) {
        // rows the Rust engine planned carry their number (x.num)
        const n = plan.numeric ? (x.num !== undefined ? x.num : OX.parseNumberLike(x.value)) : null;
        wb.putCell(sheet, x.r, plan.col, { v: n !== null ? n : x.value, f: undefined, q: undefined });
      });
    });
  };

  // ---------- data tools ----------
  const DT = OX.DataTools = {};
  /** Excel criteria cell text -> test(value, text). Empty -> matches everything. */
  DT.criterion = function (crit) {
    if (crit === null || crit === undefined || crit === '') return null;
    if (typeof crit === 'number' || typeof crit === 'boolean') return function (v) { return OX.compare(v, crit) === 0; };
    const s = String(crit);
    const m = /^(<=|>=|<>|=|<|>)?([\s\S]*)$/.exec(s);
    const op = m[1] || '', rhs = m[2];
    const p = OX.NumFmt.parseInput(rhs);
    const n = rhs !== '' && p && typeof p.value === 'number' ? p.value : null;
    if (!op) {
      // plain text matches cells *beginning* with it (Excel); numbers match equal
      if (n !== null) return function (v) { return typeof v === 'number' && OX.numEq(v, n); };
      const re = wild(rhs + '*');
      return function (v, t) { return typeof v === 'string' && re.test(t); };
    }
    if (op === '=' || op === '<>') {
      let eq;
      if (rhs === '') eq = function (v) { return v === null || v === ''; };
      else if (n !== null) eq = function (v) { return typeof v === 'number' && OX.numEq(v, n); };
      else { const re = wild(rhs); eq = function (v, t) { return re.test(t); }; }
      return op === '=' ? eq : function (v, t) { return !eq(v, t); };
    }
    return function (v) {
      if (n !== null) {
        if (typeof v !== 'number') return false;
        return op === '<' ? v < n : op === '>' ? v > n : op === '<=' ? v <= n : v >= n;
      }
      if (typeof v !== 'string') return false;
      const c = v.toLowerCase().localeCompare(rhs.toLowerCase());
      return op === '<' ? c < 0 : op === '>' ? c > 0 : op === '<=' ? c <= 0 : c >= 0;
    };
  };
  function wild(p) {
    let out = '';
    for (let i = 0; i < p.length; i++) {
      const ch = p[i];
      if (ch === '~' && i + 1 < p.length) { out += p[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
      else if (ch === '*') out += '[\\s\\S]*';
      else if (ch === '?') out += '[\\s\\S]';
      else out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
    return new RegExp('^' + out + '$', 'i');
  }
  /**
   * Rows of `list` (header in first row) matching the criteria range (header row + condition rows; conditions in
   * one row are ANDed, rows are ORed). Returns data row indexes.
   */
  DT.matchRows = function (sheet, list, critSheet, crit, unique) {
    const heads = {};
    for (let c = list.c1; c <= list.c2; c++) { const v = sheet.getValue(list.r1, c); if (v !== null) heads[String(v).trim().toLowerCase()] = c; }
    const rules = [];
    if (crit) {
      for (let r = crit.r1 + 1; r <= crit.r2; r++) {
        const conds = [];
        for (let c = crit.c1; c <= crit.c2; c++) {
          const hv = critSheet.getValue(crit.r1, c);
          const col = hv === null ? undefined : heads[String(hv).trim().toLowerCase()];
          const cell = critSheet.getCell(r, c);
          const raw = cell && cell.f ? critSheet.getValue(r, c) : (cell ? cell.v : null);
          const test = DT.criterion(raw);
          if (!test) continue;
          if (col === undefined) throw new Error('The criteria heading "' + hv + '" doesn\'t match a column of the list range.');
          conds.push({ col: col, test: test });
        }
        rules.push(conds);
      }
    }
    const out = [], seen = new Set();
    for (let r = list.r1 + 1; r <= list.r2; r++) {
      const ok = !rules.length || rules.some(function (conds) {
        return conds.every(function (k) { const v = sheet.getValue(r, k.col); return k.test(v, OX.Ops.displayText(sheet, r, k.col)); });
      });
      if (!ok) continue;
      if (unique) {
        const parts = [];
        for (let c = list.c1; c <= list.c2; c++) { const v = sheet.getValue(r, c); parts.push(typeof v === 'string' ? 's' + v.toLowerCase() : typeof v + String(v)); }
        const k = parts.join('\u0000');
        if (seen.has(k)) continue;
        seen.add(k);
      }
      out.push(r);
    }
    return out;
  };
  /** Advanced filter. opts: {list, critSheet, crit, unique, copyTo: {sheet, r, c} | null}. Returns matched count. */
  DT.advancedFilter = function (wb, sheet, opts) {
    const rows = DT.matchRows(sheet, opts.list, opts.critSheet || sheet, opts.crit, opts.unique);
    const L = opts.list;
    if (opts.copyTo) {
      const dst = opts.copyTo.sheet || sheet;
      wb.tx('Advanced Filter', function () {
        const src = [L.r1].concat(rows);
        // clear the destination block first
        const h = L.r2 - L.r1 + 1;
        for (let i = 0; i < h; i++) for (let j = 0; j <= L.c2 - L.c1; j++) {
          const cell = dst.getCell(opts.copyTo.r + i, opts.copyTo.c + j);
          if (cell && OX.cellHasContent(cell)) wb.putCell(dst, opts.copyTo.r + i, opts.copyTo.c + j, { v: null, f: undefined });
        }
        src.forEach(function (r, i) {
          for (let c = L.c1; c <= L.c2; c++) {
            const v = sheet.getValue(r, c), cell = sheet.getCell(r, c);
            wb.putCell(dst, opts.copyTo.r + i, opts.copyTo.c + c - L.c1, { v: v instanceof OX.Ref ? null : v, f: undefined, s: cell ? cell.s : undefined });
          }
        });
      });
    } else {
      wb.tx('Advanced Filter', function () {
        const keep = new Set(rows);
        const hidden = [];
        for (let r = L.r1 + 1; r <= L.r2; r++) if (!keep.has(r)) hidden.push(r);
        wb.setProp(sheet, 'advFilter', { r1: L.r1, c1: L.c1, r2: L.r2, c2: L.c2, hidden: hidden });
        OX.Ops.applyFilter(wb, sheet);
      });
    }
    return rows.length;
  };
  DT.advancedHidden = function (sheet, hidden) { (sheet.advFilter.hidden || []).forEach(function (r) { hidden.add(r); }); };
  DT.clearAdvanced = function (wb, sheet) {
    if (!sheet.advFilter) return;
    wb.tx('Show All', function () { wb.setProp(sheet, 'advFilter', null); OX.Ops.applyFilter(wb, sheet); });
  };

  // ---------- cleanup ----------
  const sentence = function (s) { return s.toLowerCase().replace(/(^\s*|[.!?]\s+)([a-zà-ÿ])/g, function (m, a, b) { return a + b.toUpperCase(); }); };
  DT.TRANSFORMS = {
    trim: function (s) { return s.replace(/[  ]+/g, ' ').trim(); },
    clean: function (s) { return s.replace(/[\x00-\x1F\x7F]/g, ''); },
    upper: function (s) { return s.toUpperCase(); },
    lower: function (s) { return s.toLowerCase(); },
    proper: function (s) { return applyCase(s, 'proper'); },
    sentence: sentence
  };
  /** Apply a text transform to constant text cells in rect. Returns number of cells changed. */
  /** Text cells (constants) of rect: [{r, c, cell}]. */
  function textCells(sheet, rect) {
    const out = [];
    sheet.cells.forEach(function (cell, k) {
      const r = Math.floor(k / 16384), c = k % 16384;
      if (r < rect.r1 || r > rect.r2 || c < rect.c1 || c > rect.c2 || cell.f || typeof cell.v !== 'string') return;
      out.push({ r: r, c: c, cell: cell });
    });
    return out;
  }
  /** A transform of many texts at once (in Rust in the desktop app). */
  DT.transformTexts = function (kind, texts) { return texts.map(DT.TRANSFORMS[kind]); };
  /** Numbers stored as text, read as typed input: [{value, fmt} | null] (in Rust in the desktop app). */
  DT.parseNumbers = function (texts) {
    return texts.map(function (t) {
      const s = t.trim().replace(/^'/, '');
      if (s === '') return null;
      const p = OX.NumFmt.parseInput(s);
      return p && typeof p.value === 'number' ? { value: p.value, fmt: p.fmt || null } : null;
    });
  };
  /** Split many texts (in Rust in the desktop app). */
  DT.splitTexts = function (texts, opts) { return texts.map(function (s) { return DT.split(s, opts); }); };
  DT.transform = function (wb, sheet, rect, kind) {
    let n = 0;
    wb.tx(kind === 'trim' ? 'Trim Spaces' : kind === 'clean' ? 'Clean' : 'Change Case', function () {
      const cells = textCells(sheet, rect);
      const out = DT.transformTexts(kind, cells.map(function (x) { return x.cell.v; }));
      cells.forEach(function (x, i) {
        const nv = out[i];
        if (nv !== x.cell.v) { wb.putCell(sheet, x.r, x.c, { v: nv, f: undefined, q: x.cell.q }); n++; }
      });
    });
    return n;
  };
  /** Convert numbers stored as text into numbers. Returns count. */
  DT.textToNumbers = function (wb, sheet, rect) {
    let n = 0;
    wb.tx('Convert to Number', function () {
      const cells = textCells(sheet, rect);
      const parsed = DT.parseNumbers(cells.map(function (x) { return x.cell.v; }));
      cells.forEach(function (x, i) {
        const r = x.r, c = x.c, cell = x.cell, p = parsed[i];
        if (!p) return;
        let st = cell.s;
        if (st && st.nf === '@') st = OX.Style.merge(st, { nf: null });
        if (p.fmt && !(st && st.nf)) st = OX.Style.merge(st, { nf: p.fmt });
        wb.putCell(sheet, r, c, { v: p.value, f: undefined, q: undefined, s: st });
        n++;
      });
    });
    return n;
  };
  /** Remove rows of rect that are entirely blank (cells below move up within rect). Returns rows removed. */
  DT.removeBlankRows = function (wb, sheet, rect) {
    const keep = [];
    for (let r = rect.r1; r <= rect.r2; r++) {
      let blank = true;
      for (let c = rect.c1; c <= rect.c2 && blank; c++) { const v = sheet.getValue(r, c); if (v !== null && v !== '') blank = false; }
      if (!blank) keep.push(r);
    }
    const removed = rect.r2 - rect.r1 + 1 - keep.length;
    if (!removed) return 0;
    wb.tx('Remove Blank Rows', function () {
      const rows = keep.map(function (r) { const row = []; for (let c = rect.c1; c <= rect.c2; c++) row.push(sheet.getCell(r, c) || null); return { r: r, row: row }; });
      for (let r = rect.r1; r <= rect.r2; r++) for (let c = rect.c1; c <= rect.c2; c++) if (sheet.getCell(r, c)) wb._put(sheet, r * 16384 + c, null);
      rows.forEach(function (x, i) {
        const dst = rect.r1 + i;
        x.row.forEach(function (cell, j) {
          if (!cell) return;
          wb._put(sheet, dst * 16384 + rect.c1 + j, cell.f && dst !== x.r ? Object.assign({}, cell, { f: OX.Formula.translate(cell.f, dst - x.r, 0), _deps: null, val: undefined, _pass: undefined }) : cell);
        });
      });
    });
    return removed;
  };
  /**
   * Split text. opts: {mode: 'delimited'|'fixed', delims: string of delimiter chars, consecutive: bool,
   * qualifier: '"' | null, widths: [break positions]} -> array of fields.
   */
  DT.split = function (s, opts) {
    s = String(s === null || s === undefined ? '' : s);
    if (opts.mode === 'fixed') {
      const br = (opts.widths || []).filter(function (x) { return x > 0; }).sort(function (a, b) { return a - b; });
      const out = [];
      let prev = 0;
      br.forEach(function (b) { out.push(s.slice(prev, b)); prev = b; });
      out.push(s.slice(prev));
      return out.map(function (x) { return x.trim(); });
    }
    const ds = opts.delims || ',';
    const q = opts.qualifier;
    const out = [];
    let cur = '', inQ = false, i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (q && ch === q) {
        if (inQ && s[i + 1] === q) { cur += q; i += 2; continue; }
        inQ = !inQ; i++; continue;
      }
      if (!inQ && ds.indexOf(ch) >= 0) {
        out.push(cur); cur = ''; i++;
        if (opts.consecutive) while (i < s.length && ds.indexOf(s[i]) >= 0) i++;
        continue;
      }
      cur += ch; i++;
    }
    out.push(cur);
    return out;
  };
  /** Split column rect.c1 rows into columns starting at dest {r, c} (default: in place). */
  DT.splitColumn = function (wb, sheet, rect, opts, dest) {
    const d = dest || { r: rect.r1, c: rect.c1 };
    let maxCols = 0;
    // the texts are split at once unless the output lands on source cells not yet read (below, from the column on)
    const batch = d.r <= rect.r1 || d.c > rect.c1;
    wb.tx('Text to Columns', function () {
      let pre = null;
      if (batch) {
        const at = [], texts = [];
        for (let r = rect.r1; r <= rect.r2; r++) if (sheet.getValue(r, rect.c1) !== null) { at.push(r); texts.push(OX.Ops.displayText(sheet, r, rect.c1)); }
        const out = DT.splitTexts(texts, opts);
        pre = new Map();
        at.forEach(function (r, i) { pre.set(r, out[i]); });
      }
      for (let r = rect.r1; r <= rect.r2; r++) {
        let parts;
        if (pre) { parts = pre.get(r); if (!parts) continue; }
        else {
          const v = sheet.getValue(r, rect.c1);
          if (v === null) continue;
          parts = DT.split(OX.Ops.displayText(sheet, r, rect.c1), opts);
        }
        maxCols = Math.max(maxCols, parts.length);
        parts.forEach(function (p, j) {
          if (opts.skip && opts.skip[j]) return;
          const k = j - (opts.skip ? opts.skip.slice(0, j).filter(Boolean).length : 0);
          const txt = opts.asText && opts.asText[j] ? "'" + p : p;
          wb.setInput(sheet, d.r + r - rect.r1, d.c + k, txt);
        });
      }
    });
    return maxCols;
  };
})(globalThis.OX = globalThis.OX || {});
