/* Formula editing like a lightweight IDE:
 *  - OX.FormulaIDE.lex(text): lenient, position-preserving tokenizer (never throws) used for syntax colouring.
 *  - Syntax highlighting overlay for the formula bar and the in-cell editor (functions, references in the same
 *    colours as the grid's reference highlights, strings, numbers, operators, errors, names), matching-paren
 *    highlight at the caret and unbalanced-paren indication.
 *  - Format Formula: pretty-print with line breaks + indentation for nested functions, and back to one line.
 *  - Evaluate Formula: Excel-style step-by-step evaluation (OX.EvalSession is DOM-free; the dialog wraps it).
 * The pure parts (lex, format, compact, EvalSession) load without a DOM so they can be unit-tested under jsc. */
(function (OX) {
  'use strict';

  // ---------------------------------------------------------------------------------------------------
  // Lexer
  // ---------------------------------------------------------------------------------------------------
  const ERR_RE = /^#(NULL!|DIV\/0!|VALUE!|REF!|NAME\?|NUM!|N\/A|SPILL!|CALC!|GETTING_DATA)/i;
  const RANGE_RE = /^(\$?[A-Za-z]{1,3}\$?\d+:\$?[A-Za-z]{1,3}\$?\d+|\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}|\$?[A-Za-z]{1,3}\$?\d+)(?![A-Za-z0-9_(.!])/;
  const WORD_RE = /^[A-Za-z_\\$À-￿][A-Za-z0-9_.$À-￿]*/;

  /** Read a bracketed structured-reference tail starting at src[i] === '['. Returns the end index. */
  function bracketEnd(src, i) {
    let depth = 0;
    for (let j = i; j < src.length; j++) {
      const ch = src[j];
      if (ch === "'" ) { j++; continue; }
      if (ch === '[') depth++;
      else if (ch === ']') { depth--; if (depth === 0) return j + 1; }
    }
    return src.length;
  }

  /**
   * Tokenize formula text (including the leading '=') into spans {s, e, t, ...}.
   * t: eq ws str num bool err ref sref fn name op paren comma semi brace unknown.
   * ref spans carry {ref: 'A1:B2', sheet: name|null}; paren spans carry {open: bool, fn: bool}.
   */
  function lex(text) {
    const out = [];
    const src = String(text);
    const n = src.length;
    let i = 0;
    if (src[0] === '=' || src[0] === '+' || src[0] === '-') { out.push({ s: 0, e: 1, t: src[0] === '=' ? 'eq' : 'op' }); i = 1; }
    const push = function (s, e, t, extra) { const o = { s: s, e: e, t: t }; if (extra) for (const k in extra) o[k] = extra[k]; out.push(o); return o; };
    while (i < n) {
      const ch = src[i];
      const rest = src.slice(i);
      if (/\s/.test(ch)) { let j = i + 1; while (j < n && /\s/.test(src[j])) j++; push(i, j, 'ws'); i = j; continue; }
      if (ch === '"') {
        let j = i + 1, closed = false;
        while (j < n) {
          if (src[j] === '"') { if (src[j + 1] === '"') { j += 2; continue; } j++; closed = true; break; }
          j++;
        }
        push(i, j, 'str', { open: !closed }); i = j; continue;
      }
      if (ch === '#') {
        const m = ERR_RE.exec(rest);
        if (m) { push(i, i + m[0].length, 'err'); i += m[0].length; continue; }
        push(i, i + 1, 'unknown'); i++; continue;
      }
      // sheet prefix: 'Sheet name'!  or  Sheet1!
      let sheet = null, refStart = i, j0 = i;
      if (ch === "'") {
        let j = i + 1, s = '';
        while (j < n) { if (src[j] === "'") { if (src[j + 1] === "'") { s += "'"; j += 2; continue; } break; } s += src[j++]; }
        if (src[j] === "'" && src[j + 1] === '!') { sheet = s; j0 = j + 2; }
        else { push(i, Math.min(n, j + 1), 'unknown'); i = Math.min(n, j + 1); continue; }
      } else if (/[A-Za-z_\\À-￿]/.test(ch)) {
        const m = WORD_RE.exec(rest);
        if (m && src[i + m[0].length] === '!') { sheet = m[0]; j0 = i + m[0].length + 1; }
      }
      if (sheet !== null) {
        const r2 = src.slice(j0);
        const rm = RANGE_RE.exec(r2);
        if (rm && OX.parseRange(rm[0].replace(/\$/g, '')) && src[j0 + rm[0].length] !== '(') {
          let e = j0 + rm[0].length;
          const spill = src[e] === '#' && rm[0].indexOf(':') < 0 && !ERR_RE.test(src.slice(e));
          if (spill) e++;
          push(refStart, e, 'ref', { ref: rm[0], sheet: sheet, spill: spill }); i = e; continue;
        }
        const em = ERR_RE.exec(r2);
        if (em) { push(refStart, j0 + em[0].length, 'err'); i = j0 + em[0].length; continue; }
        const wm = WORD_RE.exec(r2);
        if (wm) { push(refStart, j0 + wm[0].length, 'name', { sheet: sheet }); i = j0 + wm[0].length; continue; }
        push(refStart, j0, 'unknown'); i = j0; continue;
      }
      if (/[0-9.]/.test(ch)) {
        const rr = /^\$?\d+:\$?\d+/.exec(rest);
        if (rr && !/^\d*\.\d/.test(rest)) { push(i, i + rr[0].length, 'ref', { ref: rr[0], sheet: null }); i += rr[0].length; continue; }
        const m = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(rest);
        if (m) { push(i, i + m[0].length, 'num'); i += m[0].length; continue; }
        push(i, i + 1, 'unknown'); i++; continue;
      }
      if (ch === '$' && /^\$\d+:\$?\d+/.test(rest)) {
        const rr = /^\$\d+:\$?\d+/.exec(rest)[0];
        push(i, i + rr.length, 'ref', { ref: rr, sheet: null }); i += rr.length; continue;
      }
      if (ch === '[') { const e = bracketEnd(src, i); push(i, e, 'sref'); i = e; continue; }
      if (/[A-Za-z_\\$À-￿]/.test(ch)) {
        const m = WORD_RE.exec(rest);
        const word = m[0];
        let j = i + word.length;
        if (src[j] === '[' && !/^\$?[A-Za-z]{1,3}\$?\d+$/.test(word)) { const e = bracketEnd(src, j); push(i, e, 'sref'); i = e; continue; }
        const rm = RANGE_RE.exec(rest);
        if (rm && OX.parseRange(rm[0].replace(/\$/g, '')) && src[i + rm[0].length] !== '(') {
          const up = rm[0].toUpperCase();
          if (up !== 'TRUE' && up !== 'FALSE') {
            let e = i + rm[0].length;
            const spill = src[e] === '#' && rm[0].indexOf(':') < 0 && !ERR_RE.test(src.slice(e));
            if (spill) e++;
            push(i, e, 'ref', { ref: rm[0], sheet: null, spill: spill }); i = e; continue;
          }
        }
        let k = j;
        while (k < n && src[k] === ' ') k++;
        if (src[k] === '(') { push(i, j, 'fn', { name: word.toUpperCase().replace(/^_XLFN\.(_XLWS\.)?|^_XLWS\./, '') }); i = j; continue; }
        const up = word.toUpperCase();
        push(i, j, up === 'TRUE' || up === 'FALSE' ? 'bool' : 'name'); i = j; continue;
      }
      const two = src.substr(i, 2);
      if (two === '<=' || two === '>=' || two === '<>') { push(i, i + 2, 'op'); i += 2; continue; }
      if ('+-*/^&=<>%:@'.indexOf(ch) >= 0) { push(i, i + 1, 'op'); i++; continue; }
      if (ch === '(' || ch === ')') { push(i, i + 1, 'paren', { open: ch === '(' }); i++; continue; }
      if (ch === ',') { push(i, i + 1, 'comma'); i++; continue; }
      if (ch === ';') { push(i, i + 1, 'semi'); i++; continue; }
      if (ch === '{' || ch === '}') { push(i, i + 1, 'brace', { open: ch === '{' }); i++; continue; }
      push(i, i + 1, 'unknown'); i++;
    }
    // pair parentheses
    const stack = [];
    let prevSig = null;
    for (let q = 0; q < out.length; q++) {
      const t = out[q];
      if (t.t === 'paren') {
        if (t.open) { t.fn = !!(prevSig && prevSig.t === 'fn'); stack.push(q); }
        else if (stack.length) { const o = stack.pop(); out[o].match = q; t.match = o; }
        else t.unbalanced = true;
      }
      if (t.t !== 'ws') prevSig = t;
    }
    stack.forEach(function (q) { out[q].unbalanced = true; });
    return out;
  }

  /**
   * Colour index for each ref span, numbered exactly like the grid's reference highlights
   * (editor.updateHighlights): only references whose sheet exists consume a colour.
   */
  function assignRefColors(spans, wb, hostSheet) {
    let ci = 0;
    spans.forEach(function (t) {
      if (t.t !== 'ref') return;
      const sh = t.sheet ? (wb ? wb.getSheet(t.sheet) : null) : hostSheet;
      if (sh || !wb) { t.color = ci++ % (OX.REF_COLORS ? OX.REF_COLORS.length : 7); }
    });
    return spans;
  }

  // ---------------------------------------------------------------------------------------------------
  // Format Formula (pretty-print) and compact
  // ---------------------------------------------------------------------------------------------------
  const F = function () { return OX.Formula; };
  function containsFn(n) { let found = false; F().walk(n, function (x) { if (x !== n && x.t === 'fn' && x.name !== 'ANCHORARRAY') found = true; }); return found; }

  function pretty(n, ind, top) {
    const ts = F().toString;
    const inline = ts(n);
    switch (n.t) {
      case 'fn': {
        if (n.name === 'ANCHORARRAY' || !n.args.length) return inline;
        const nested = containsFn(n);
        const brk = (top && nested) || (nested && inline.length > 30) || inline.length > 70;
        if (!brk) return inline;
        const ind2 = ind + '    ';
        const args = n.args.map(function (a) { return pretty(a, ind2, false); });
        let lines;
        if (n.name === 'LET' && args.length >= 3) {
          // name/value pairs on one line each, final calculation last
          lines = [];
          for (let i = 0; i + 1 < args.length; i += 2) lines.push(ind2 + args[i] + ', ' + args[i + 1]);
          if (args.length % 2) lines.push(ind2 + args[args.length - 1]);
        } else lines = args.map(function (a) { return ind2 + a; });
        return n.name + '(\n' + lines.join(',\n') + '\n' + ind + ')';
      }
      case 'bin': return pretty(n.a, ind, false) + n.op + pretty(n.b, ind, false);
      case 'un': return n.op + pretty(n.a, ind, false);
      case 'pct': return pretty(n.a, ind, false) + '%';
      case 'paren': return '(' + pretty(n.a, ind, top) + ')';
      default: return inline;
    }
  }
  /** Pretty-print a formula (text with leading '='). Throws OX.ParseError for invalid formulas. */
  function format(text) {
    const ast = F().parse(text);
    return '=' + pretty(ast, '', true);
  }
  /** Back to a single line. Falls back to stripping whitespace outside strings / quoted names. */
  function compact(text) {
    try { return '=' + F().toString(F().parse(text)); } catch (e) {
      let out = '', q = null;
      for (const ch of String(text)) {
        if (q) { out += ch; if (ch === q) q = null; continue; }
        if (ch === '"' || ch === "'") { q = ch; out += ch; continue; }
        if (/\s/.test(ch)) continue;
        out += ch;
      }
      return out;
    }
  }
  function toggleFormat(text) { return /\n/.test(text) ? compact(text) : format(text); }

  // ---------------------------------------------------------------------------------------------------
  // Value display (shared with audit.js)
  // ---------------------------------------------------------------------------------------------------
  function fmtScalar(v) {
    if (v === null || v === undefined) return '0';
    if (v === OX.MISSING) return '';
    if (v instanceof OX.FormulaError) return v.code;
    if (typeof v === 'number') return OX.numToString(v);
    if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
    if (typeof v === 'string') return '"' + v.replace(/"/g, '""') + '"';
    if (v && v.lambda) return 'LAMBDA';
    return String(v);
  }
  /** Literal-style rendering of any evaluated value; arrays/ranges are truncated. */
  function fmtValue(v, wb, max) {
    max = max || 24;
    if (v instanceof OX.Ref) {
      if (v.isCell()) return fmtScalar(v.sheet.wb.cellValue(v.sheet, v.r1, v.c1));
      if (v.rows * v.cols > 2000) return OX.Formula.refToString({ t: 'ref', kind: 'range', sheet: null, r1: v.r1, c1: v.c1, r2: v.r2, c2: v.c2, a: [false, false, false, false] });
      v = v.sheet.wb.matrix(v);
    }
    if (Array.isArray(v)) {
      let count = 0, cut = false;
      const rows = [];
      for (let i = 0; i < v.length && !cut; i++) {
        const row = [];
        for (let j = 0; j < v[i].length; j++) { if (count++ >= max) { cut = true; break; } row.push(fmtScalar(v[i][j])); }
        rows.push(row.join(','));
      }
      return '{' + rows.join(';') + (cut ? ',…' : '') + '}';
    }
    return fmtScalar(v);
  }

  // ---------------------------------------------------------------------------------------------------
  // Evaluate Formula engine
  // ---------------------------------------------------------------------------------------------------
  const BRANCHING = { IF: 1, IFERROR: 1, IFNA: 1, IFS: 1, CHOOSE: 1, SWITCH: 1 };

  function makeNode(n) {
    const w = { n: n, kids: [], done: false, val: undefined, atomic: false };
    switch (n.t) {
      case 'num': case 'str': case 'bool': case 'err': case 'missing': case 'arr':
        w.done = true; w.literal = true; break;
      case 'ref':
        // ranges stay as references until the function that consumes them is evaluated (like Excel)
        if (!(n.r1 === n.r2 && n.c1 === n.c2)) { w.done = true; w.literal = true; }
        break;
      case 'fn': {
        const def = OX.Functions[n.name];
        if (n.name === 'ANCHORARRAY' || (def && def.lazy && !BRANCHING[n.name])) w.atomic = true;
        else w.kids = n.args.map(makeNode);
        break;
      }
      case 'bin':
        if (n.op === ':') w.atomic = true; else w.kids = [makeNode(n.a), makeNode(n.b)];
        break;
      case 'un': case 'pct': case 'paren': w.kids = [makeNode(n.a)]; break;
      default: break; // name, sref, referr, ...: evaluated in one step
    }
    return w;
  }

  function truthy(v) {
    if (v instanceof OX.FormulaError) return null;
    if (v === null || v === OX.MISSING || v === undefined) return false;
    try { return OX.toBool(v); } catch (e) { return null; }
  }

  /** One frame = one formula being evaluated (Step In pushes the referenced cell's formula). */
  class EvalFrame {
    constructor(wb, sheet, r, c, ast) {
      this.wb = wb; this.sheet = sheet; this.r = r; this.c = c;
      this.ast = ast;
      this.root = makeNode(ast);
      this.ctx = { wb: wb, sheet: sheet, row: r, col: c };
      this.last = null;
    }
    /** The next node to evaluate (leftmost-innermost, honouring IF-style branching), or null when done. */
    next(w) {
      w = w || this.root;
      if (w.done) return null;
      if (w.atomic) return w;
      if (w.n.t === 'fn' && BRANCHING[w.n.name]) return this.nextBranch(w);
      for (let i = 0; i < w.kids.length; i++) { const x = this.next(w.kids[i]); if (x) return x; }
      return w;
    }
    nextBranch(w) {
      const k = w.kids, name = w.n.name;
      const first = this.next(k[0]);
      if (first) return first;
      const v0 = this.valueOf(k[0]);
      if (name === 'IF') {
        const t = truthy(v0);
        if (t === null) return w;
        const ch = t ? k[1] : k[2];
        return (ch && this.next(ch)) || w;
      }
      if (name === 'IFERROR' || name === 'IFNA') {
        const isE = v0 instanceof OX.FormulaError && (name === 'IFERROR' || v0.code === '#N/A');
        return (isE && k[1] && this.next(k[1])) || w;
      }
      if (name === 'CHOOSE') {
        const idx = typeof v0 === 'number' ? Math.trunc(v0) : NaN;
        const ch = k[idx];
        return (idx >= 1 && ch && this.next(ch)) || w;
      }
      if (name === 'IFS') {
        for (let i = 0; i + 1 < k.length; i += 2) {
          const x = this.next(k[i]); if (x) return x;
          const t = truthy(this.valueOf(k[i]));
          if (t === null) return w;
          if (t) return this.next(k[i + 1]) || w;
        }
        return w;
      }
      return w; // SWITCH: evaluate the expression, then the whole call
    }
    valueOf(w) {
      if (w.val !== undefined) return w.val;
      return this.evalNode(w);
    }
    evalNode(w) {
      let v;
      try { v = this.wb.eval(w.n, this.ctx); } catch (e) { v = e instanceof OX.FormulaError ? e : OX.Err.VALUE; }
      if (v instanceof OX.Ref && v.isCell()) v = this.wb.cellValue(v.sheet, v.r1, v.c1);
      return v;
    }
    /** Evaluate the next node. Returns false when already finished. */
    step() {
      const w = this.next();
      if (!w) return false;
      w.val = this.evalNode(w);
      w.done = true;
      this.last = w;
      return true;
    }
    get done() { return this.root.done; }
    get result() { return this.root.val; }
    /** If the next node is a single-cell reference to a formula cell, describe it for Step In. */
    stepInTarget() {
      const w = this.next();
      if (!w || w.n.t !== 'ref' || w.n.r1 !== w.n.r2 || w.n.c1 !== w.n.c2) return null;
      const sh = w.n.sheet ? this.wb.getSheet(w.n.sheet) : this.sheet;
      if (!sh) return null;
      const cell = sh.getCell(w.n.r1, w.n.c1);
      if (!cell || !cell.f) return null;
      return { node: w, sheet: sh, r: w.n.r1, c: w.n.c1, cell: cell };
    }
    /** Render as segments [{text, cls}] — cls: 'next' (to evaluate), 'last' (latest result). */
    render() {
      const segs = [];
      const nx = this.next();
      const self = this;
      const emit = function (text, cls) { segs.push({ text: text, cls: cls || '' }); };
      const ts = OX.Formula.toString;
      const rec = function (w) {
        const cls = w === nx ? 'next' : (w === self.last ? 'last' : '');
        if (cls) { const sub = []; const save = segs.length; inner(w); const parts = segs.splice(save); sub.push.apply(sub, parts); segs.push({ text: sub.map(function (p) { return p.text; }).join(''), cls: cls, parts: sub }); return; }
        inner(w);
      };
      const inner = function (w) {
        const n = w.n;
        if (w.done) { emit(w.literal ? ts(n) : fmtValue(w.val, self.wb)); return; }
        if (w.atomic || !w.kids.length) { emit(ts(n)); return; }
        switch (n.t) {
          case 'fn':
            emit(n.name + '(');
            w.kids.forEach(function (k, i) { if (i) emit(','); rec(k); });
            emit(')');
            return;
          case 'bin': rec(w.kids[0]); emit(n.op); rec(w.kids[1]); return;
          case 'un': emit(n.op); rec(w.kids[0]); return;
          case 'pct': rec(w.kids[0]); emit('%'); return;
          case 'paren': emit('('); rec(w.kids[0]); emit(')'); return;
        }
        emit(ts(n));
      };
      rec(this.root);
      return segs;
    }
    text() { return '=' + this.render().map(function (s) { return s.text; }).join(''); }
  }

  /** A whole Evaluate Formula session (with Step In / Step Out). */
  class EvalSession {
    constructor(wb, sheet, r, c) {
      this.wb = wb; this.sheet = sheet; this.r = r; this.c = c;
      this.restart();
    }
    restart() {
      const cell = this.sheet.getCell(this.r, this.c);
      if (!cell || !cell.f) throw new Error('The cell doesn\'t contain a formula.');
      this.frames = [new EvalFrame(this.wb, this.sheet, this.r, this.c, cell.f)];
    }
    get top() { return this.frames[this.frames.length - 1]; }
    get done() { return this.frames.length === 1 && this.top.done; }
    evaluate() { if (this.top.done && this.frames.length > 1) return this.stepOut(); return this.top.step(); }
    canStepIn() { return !!this.top.stepInTarget(); }
    stepIn() {
      const t = this.top.stepInTarget();
      if (!t) return false;
      const f = new EvalFrame(this.wb, t.sheet, t.r, t.c, t.cell.f);
      f.parentNode = t.node;
      this.frames.push(f);
      return true;
    }
    canStepOut() { return this.frames.length > 1; }
    stepOut() {
      if (this.frames.length < 2) return false;
      const f = this.frames.pop();
      // the reference in the parent becomes the referenced cell's value
      const p = this.top, w = f.parentNode;
      w.val = p.evalNode(w); w.done = true; p.last = w;
      return true;
    }
  }

  OX.EvalSession = EvalSession;
  OX.FormulaIDE = {
    lex: lex, assignRefColors: assignRefColors, format: format, compact: compact, toggleFormat: toggleFormat,
    fmtValue: fmtValue, fmtScalar: fmtScalar
  };

  if (typeof document === 'undefined') return; // engine-only environment (unit tests)

  // ---------------------------------------------------------------------------------------------------
  // Highlighting overlay
  // ---------------------------------------------------------------------------------------------------
  const COPY = ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontStretch', 'letterSpacing', 'wordSpacing', 'lineHeight',
    'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
    'textAlign', 'whiteSpace', 'overflowWrap', 'wordBreak', 'tabSize', 'textIndent', 'textTransform', 'direction', 'textDecorationLine'];

  function esc(s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

  class Highlighter {
    constructor(ta, kind) {
      this.ta = ta;
      this.kind = kind; // 'bar' | 'cell'
      this.el = document.createElement('div');
      this.el.className = 'fx-hl fx-hl-' + kind;
      this.el.setAttribute('aria-hidden', 'true');
      this.inner = document.createElement('div');
      this.inner.className = 'fx-hl-inner';
      this.el.appendChild(this.inner);
      ta.parentNode.insertBefore(this.el, ta.nextSibling);
      this.on = false;
      this.lastHtml = '';
      const self = this;
      const later = function () { requestAnimationFrame(function () { self.update(); }); };
      ['input', 'keyup', 'mouseup', 'focus', 'blur', 'select', 'selectionchange'].forEach(function (ev) { ta.addEventListener(ev, function () { self.update(); }); });
      ta.addEventListener('keydown', later);
      ta.addEventListener('scroll', function () { self.syncScroll(); });
      if (typeof ResizeObserver !== 'undefined') new ResizeObserver(function () { if (self.on) self.layout(); }).observe(ta);
    }
    enabled() { return OX.Settings ? OX.Settings.get('formulaHighlight', true) : true; }
    isFormula(v) { return v[0] === '=' && v.length > 1; }
    update() {
      const ta = this.ta, v = ta.value;
      const visible = ta.offsetParent !== null && getComputedStyle(ta).display !== 'none';
      if (!this.enabled() || !visible || !this.isFormula(v)) { this.hide(); return; }
      const app = OX.app;
      const ed = app && app.editor;
      const host = ed && ed.active ? ed.sheet : app && app.sheet;
      const spans = assignRefColors(lex(v), app && app.wb, host);
      // caret-adjacent paren
      let matchA = -1, matchB = -1;
      const focused = document.activeElement === ta;
      if (focused && ta.selectionStart === ta.selectionEnd) {
        const p = ta.selectionStart;
        for (let i = 0; i < spans.length; i++) {
          const t = spans[i];
          if (t.t === 'paren' && (t.e === p || t.s === p) && t.match !== undefined) {
            // prefer the paren just before the caret (like most editors)
            if (t.e === p || matchA < 0) { matchA = i; matchB = t.match; }
          }
        }
      }
      let html = '';
      for (let i = 0; i < spans.length; i++) {
        const t = spans[i];
        const txt = esc(v.slice(t.s, t.e));
        let cls = 'fx-' + t.t, style = '';
        if (t.t === 'ref') { if (t.color !== undefined) style = ' style="--ref-c:' + OX.REF_COLORS[t.color] + '"'; else cls += ' fx-ref-bad'; }
        if (t.t === 'fn' && !OX.Functions[t.name] && !(app && app.wb && app.wb.lookupName && app.wb.lookupName(t.name, host))) cls += ' fx-unknown-fn';
        if (t.t === 'paren') {
          if (t.unbalanced) cls += t.open ? ' fx-unclosed' : ' fx-unbalanced';
          if (i === matchA || i === matchB) cls += ' fx-match';
        }
        if (t.t === 'str' && t.open) cls += ' fx-unclosed';
        html += t.t === 'ws' ? txt : '<span class="' + cls + '"' + style + '>' + txt + '</span>';
      }
      if (/\n$/.test(v) || v === '') html += '&#8203;';
      if (!this.on) { this.on = true; this.el.style.display = 'block'; ta.classList.add('fx-hl-src'); }
      this.el.classList.toggle('ghost', ta.classList.contains('ghost'));
      if (html !== this.lastHtml) { this.inner.innerHTML = html; this.lastHtml = html; }
      this.layout();
    }
    hide() {
      if (!this.on) return;
      this.on = false;
      this.el.style.display = 'none';
      this.ta.classList.remove('fx-hl-src');
      this.lastHtml = '';
    }
    layout() {
      const ta = this.ta, s = this.el.style;
      const cs = getComputedStyle(ta);
      for (let i = 0; i < COPY.length; i++) s[COPY[i]] = cs[COPY[i]];
      s.borderStyle = 'solid'; s.borderColor = 'transparent';
      s.left = ta.offsetLeft + 'px'; s.top = ta.offsetTop + 'px';
      const bl = parseFloat(cs.borderLeftWidth) || 0, br = parseFloat(cs.borderRightWidth) || 0;
      const bt = parseFloat(cs.borderTopWidth) || 0, bb = parseFloat(cs.borderBottomWidth) || 0;
      s.width = (ta.clientWidth + bl + br) + 'px';    // excludes a vertical scrollbar
      s.height = (ta.clientHeight + bt + bb) + 'px';
      s.zIndex = String((parseInt(cs.zIndex, 10) || 0) + 1);
      ta.style.caretColor = cs.color;
      this.syncScroll();
    }
    syncScroll() { this.inner.style.transform = 'translate(' + (-this.ta.scrollLeft) + 'px,' + (-this.ta.scrollTop) + 'px)'; }
  }

  // ---------------------------------------------------------------------------------------------------
  // Wiring
  // ---------------------------------------------------------------------------------------------------
  const IDE = OX.FormulaIDE;

  function formatNow(app) {
    const ed = app.editor;
    let text = ed.active ? ed.text : app.sheet.getInput(app.sel.active.r, app.sel.active.c);
    if (!text || text[0] !== '=') { app.toast('Select a cell with a formula to format it.'); return; }
    let out;
    try { out = toggleFormat(text); } catch (e) { app.toast('The formula can\'t be formatted until it\'s valid: ' + (e.message || e)); return; }
    if (!document.body.classList.contains('fb-expanded') && /\n/.test(out)) { document.body.classList.add('fb-expanded'); app.grid.resize(); }
    if (!ed.active) ed.start(out, 'edit', true);
    else { ed.text = out; ed.focusTarget = ed.fb; ed.onInput(true); }
    ed.focusTarget = ed.fb;
    ed.fb.focus();
    try { ed.fb.setSelectionRange(out.length, out.length); } catch (e) { /* ignore */ }
    ed.fb.scrollTop = 0;
    if (IDE.bar) IDE.bar.update();
    if (IDE.cell) IDE.cell.update();
    OX.announce && OX.announce(/\n/.test(out) ? 'Formula formatted on multiple lines' : 'Formula on one line');
  }
  IDE.formatNow = formatNow;

  // ----- Evaluate Formula dialog -----
  function segHtml(segs) {
    return segs.map(function (s) {
      const t = esc(s.text);
      if (s.cls === 'next') return '<span class="eval-next">' + t + '</span>';
      if (s.cls === 'last') return '<span class="eval-last">' + t + '</span>';
      return t;
    }).join('');
  }
  IDE.evaluateDialog = function (app, at) {
    if (app.editor.active && !app.editor.commit()) return;
    const sheet = at ? at.sheet : app.sheet;
    const r = at ? at.r : app.sel.active.r, c = at ? at.c : app.sel.active.c;
    let sess;
    try { sess = new EvalSession(app.wb, sheet, r, c); } catch (e) {
      const anc = sheet.spillAnchor(r, c);
      if (anc) { IDE.evaluateDialog(app, { sheet: sheet, r: anc.r, c: anc.c }); return; }
      app.alert('The active cell doesn\'t contain a formula.', 'Evaluate Formula');
      return;
    }
    const h = OX.h;
    const frames = h('div.eval-frames', { 'aria-live': 'polite' });
    const hint = h('p.eval-hint');
    const body = h('div.eval-body', frames, hint);
    let dlg = null;
    const refName = function (f) { return OX.quoteSheetName(f.sheet.name) + '!' + OX.addr(f.r, f.c).replace(/^([A-Z]+)(\d+)$/, '$$$1$$$2'); };
    const render = function () {
      frames.innerHTML = '';
      sess.frames.forEach(function (f, i) {
        const isTop = i === sess.frames.length - 1;
        const box = h('div.eval-box' + (isTop ? '.current' : ''), { role: 'group', 'aria-label': 'Evaluation of ' + refName(f) },
          h('div.eval-ref', h('span.dim', 'Reference '), h('b', refName(f))),
          h('div.eval-formula.mono'));
        box.querySelector('.eval-formula').innerHTML = '=' + segHtml(f.render());
        frames.appendChild(box);
      });
      const top = sess.top;
      hint.textContent = top.done
        ? (sess.frames.length > 1 ? 'This is the value of the referenced cell. Click Step Out to return to the previous formula.' : 'Evaluation complete. Click Restart to see the evaluation again.')
        : 'To show the result of the underlined expression, click Evaluate. The most recent result appears in italics.' + (sess.canStepIn() ? ' The underlined reference is a formula: click Step In to evaluate it.' : '');
      if (dlg) {
        const btns = dlg.box.querySelectorAll('.dialog-foot .btn');
        btns[0].textContent = sess.done ? 'Restart' : 'Evaluate';
        btns[1].disabled = !sess.canStepIn();
        btns[2].disabled = !sess.canStepOut();
      }
      const n = top.next();
      if (n) OX.announce && OX.announce('Next: ' + (n.atomic || !n.kids.length ? OX.Formula.toString(n.n) : OX.Formula.toString(n.n)));
      else OX.announce && OX.announce('Result ' + fmtValue(top.result, app.wb));
    };
    dlg = OX.Dialogs.dialog({
      title: 'Evaluate Formula', width: 560, modeless: true, body: body,
      buttons: [
        { label: 'Evaluate', primary: true, action: function () { if (sess.done) sess.restart(); else sess.evaluate(); render(); return false; } },
        { label: 'Step In', action: function () { sess.stepIn(); render(); return false; } },
        { label: 'Step Out', action: function () { sess.stepOut(); render(); return false; } },
        { label: 'Close' }
      ]
    });
    dlg.box.classList.add('eval-dialog');
    render();
    setTimeout(function () { const b = dlg.box.querySelector('.dialog-foot .btn.primary'); if (b) b.focus(); }, 0);
    IDE.lastEvalDialog = { dlg: dlg, session: sess };
    return dlg;
  };

  OX.events.on('init', function (app) {
    const ed = app.editor;
    IDE.bar = new Highlighter(ed.fb, 'bar');
    IDE.cell = new Highlighter(ed.ta, 'cell');
    const upd = function () { IDE.bar.update(); IDE.cell.update(); };
    IDE.update = upd;
    const soon = function () { Promise.resolve().then(upd); };
    OX.events.on('editor', function () { upd(); });
    OX.events.on('selection', soon);
    OX.events.on('change', soon);
    OX.events.on('sheet', soon);
    OX.events.on('settings', function (s) { if (!s || s.key === 'formulaHighlight' || s.key === 'theme') soon(); });
    window.addEventListener('resize', soon);
    // Format Formula shortcut inside the editors: Alt/Option+Shift+F
    const onKey = function (e) {
      if (e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyF') { e.preventDefault(); e.stopPropagation(); formatNow(app); }
    };
    ed.fb.addEventListener('keydown', onKey, true);
    ed.ta.addEventListener('keydown', onKey, true);
    // formula-bar button
    const expand = document.getElementById('formula-expand');
    if (expand && !document.getElementById('formula-format')) {
      const b = document.createElement('button');
      b.id = 'formula-format'; b.type = 'button';
      b.title = 'Format Formula (' + (OX.isMac ? '⌥⇧F' : 'Alt+Shift+F') + ')';
      b.setAttribute('aria-label', 'Format Formula');
      b.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M2 3.5h12M5 6.5h9M5 9.5h7M2 12.5h12" stroke="currentColor" stroke-width="1.4" fill="none" stroke-linecap="round"/></svg>';
      b.addEventListener('mousedown', function (e) { e.preventDefault(); });
      b.addEventListener('click', function () { formatNow(app); });
      expand.parentNode.insertBefore(b, expand);
    }
    OX.CommandRegistry.register({ id: 'formula.format', label: 'Format Formula', category: 'Formulas', shortcut: { mac: 'Alt+Shift+F', win: 'Alt+Shift+F' },
      keywords: 'pretty print indent beautify line breaks readable nested functions unformat one line', run: function (a) { formatNow(a); } });
    OX.CommandRegistry.register({ id: 'audit.evaluateFormula', label: 'Evaluate Formula…', category: 'Formula Auditing', icon: 'evaluate',
      keywords: 'step through calculation steps debug evaluate step in', run: function (a) { IDE.evaluateDialog(a); } });
    OX.CommandRegistry.register({ id: 'formula.toggleHighlight', label: 'Formula Syntax Highlighting', category: 'View', keywords: 'color colour syntax formula bar editor',
      checked: function () { return OX.Settings.get('formulaHighlight', true); }, run: function () { OX.Settings.set('formulaHighlight', !OX.Settings.get('formulaHighlight', true)); } });
  });
})(globalThis.OX = globalThis.OX || {});
