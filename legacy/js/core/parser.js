/* Formula tokenizer, Pratt parser, serializer and AST reference transforms.
 * AST nodes:
 *  {t:'num',v} {t:'str',v} {t:'bool',v} {t:'err',v}  {t:'missing'}
 *  {t:'ref', sheet:null|name, r1,c1,r2,c2, a:[absR1,absC1,absR2,absC2], kind:'cell'|'range'|'cols'|'rows'}
 *  {t:'name', name} {t:'fn', name, args:[...]} {t:'bin', op, a, b} {t:'un', op, a} {t:'pct', a}
 *  {t:'paren', a} {t:'arr', rows:[[node]]} {t:'referr', sheet} (#REF! produced by deletes) */
(function (OX) {
  'use strict';

  class ParseError extends Error {}
  OX.ParseError = ParseError;

  const ERR_LITS = ['#NULL!', '#DIV/0!', '#VALUE!', '#REF!', '#NAME?', '#NUM!', '#N/A', '#SPILL!', '#CALC!', '#GETTING_DATA'];

  // ---------- Tokenizer ----------
  function tokenize(src) {
    const toks = [];
    let i = 0;
    const n = src.length;
    while (i < n) {
      const ch = src[i];
      if (ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t') { i++; continue; }
      if (ch === '[' && /^\[\d+\]/.test(src.slice(i, i + 12))) throw new ParseError('External workbook references are not supported');
      if (ch === '[') { const sr = parseStructRef(src, i, null); toks.push({ t: 'sref', v: sr.node }); i = sr.end; continue; }
      if (ch === '"') {
        let j = i + 1, s = '';
        for (;;) {
          if (j >= n) throw new ParseError('Unterminated string');
          if (src[j] === '"') { if (src[j + 1] === '"') { s += '"'; j += 2; continue; } break; }
          s += src[j++];
        }
        toks.push({ t: 'str', v: s }); i = j + 1; continue;
      }
      if (ch === '#') {
        const rest = src.slice(i).toUpperCase();
        const e = ERR_LITS.find(function (x) { return rest.startsWith(x); });
        if (!e) throw new ParseError('Bad error literal');
        toks.push({ t: 'err', v: e }); i += e.length; continue;
      }
      // sheet-qualified reference: 'Sheet name'!A1  or  Sheet1!A1
      if (ch === "'") {
        let j = i + 1, s = '';
        for (;;) {
          if (j >= n) throw new ParseError('Unterminated sheet name');
          if (src[j] === "'") { if (src[j + 1] === "'") { s += "'"; j += 2; continue; } break; }
          s += src[j++];
        }
        if (src[j + 1] !== '!') throw new ParseError('Expected ! after sheet name');
        toks.push({ t: 'sheet', v: s }); i = j + 2; continue;
      }
      if (/[0-9.]/.test(ch)) {
        // number or row range like 1:3
        const m = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i));
        const rowRange = /^\$?\d+:\$?\d+/.exec(src.slice(i));
        if (rowRange && !/^\d*\.\d/.test(src.slice(i))) {
          toks.push({ t: 'refstr', v: rowRange[0] }); i += rowRange[0].length; continue;
        }
        if (!m) throw new ParseError('Bad number');
        toks.push({ t: 'num', v: parseFloat(m[0]) }); i += m[0].length; continue;
      }
      if (ch === '$' && /^\$\d+:\$?\d+/.test(src.slice(i))) {
        const rr = /^\$\d+:\$?\d+/.exec(src.slice(i))[0];
        toks.push({ t: 'refstr', v: rr }); i += rr.length; continue;
      }
      if (/[A-Za-z_\\$À-￿]/.test(ch)) {
        const m = /^[A-Za-z_\\$À-￿][A-Za-z0-9_.$À-￿]*/.exec(src.slice(i));
        let word = m[0];
        let j = i + word.length;
        // sheet prefix
        if (src[j] === '!') { toks.push({ t: 'sheet', v: word }); i = j + 1; continue; }
        // structured reference: Table1[Col], Table1[[#Headers],[A]:[B]]
        if (src[j] === '[' && !/^\$?[A-Za-z]{1,3}\$?\d+$/.test(word)) { const sr = parseStructRef(src, j, word); toks.push({ t: 'sref', v: sr.node }); i = sr.end; continue; }
        // range with column/row parts: A1:B2, A:B, $A$1:$B$2
        const rest = src.slice(i);
        const rm = /^(\$?[A-Za-z]{1,3}\$?\d+:\$?[A-Za-z]{1,3}\$?\d+|\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}|\$?[A-Za-z]{1,3}\$?\d+)(?![A-Za-z0-9_(.!])/.exec(rest);
        if (rm && OX.parseRange(rm[0].replace(/\$/g, '')) && !(src[i + rm[0].length] === '(')) {
          // Disambiguate names like "TRUE", or a column range that is really a function e.g. LOG10( -> not matched since followed by digit/paren
          const up = rm[0].toUpperCase();
          if (up !== 'TRUE' && up !== 'FALSE') {
            const after = i + rm[0].length;
            // spill reference operator: A1#  (the whole dynamic array anchored at A1)
            if (src[after] === '#' && rm[0].indexOf(':') < 0 && !/^#(N\/A|REF!|NAME\?|VALUE!|DIV\/0!|NUM!|NULL!|SPILL!|CALC!)/i.test(src.slice(after))) {
              toks.push({ t: 'refstr', v: rm[0], spill: true }); i = after + 1; continue;
            }
            toks.push({ t: 'refstr', v: rm[0] }); i += rm[0].length; continue;
          }
        }
        // function call?
        let k = j;
        while (k < n && src[k] === ' ') k++;
        if (src[k] === '(') { toks.push({ t: 'func', v: word.toUpperCase().replace(/^_XLFN\.(_XLWS\.)?|^_XLWS\./, '') }); i = k + 1; continue; }
        const up = word.toUpperCase();
        if (up === 'TRUE' || up === 'FALSE') { toks.push({ t: 'bool', v: up === 'TRUE' }); i = j; continue; }
        toks.push({ t: 'name', v: word }); i = j; continue;
      }
      const two = src.substr(i, 2);
      if (two === '<=' || two === '>=' || two === '<>') { toks.push({ t: 'op', v: two }); i += 2; continue; }
      if ('+-*/^&=<>%:'.indexOf(ch) >= 0) { toks.push({ t: 'op', v: ch }); i++; continue; }
      if (ch === '(' || ch === ')' || ch === ',' || ch === ';' || ch === '{' || ch === '}') { toks.push({ t: ch }); i++; continue; }
      if (ch === '@') { i++; continue; } // implicit intersection operator: ignored (dynamic arrays semantics)
      throw new ParseError('Unexpected character ' + ch);
    }
    toks.push({ t: 'eof' });
    return toks;
  }

  function makeRef(str, sheet) {
    const parts = str.split(':');
    const absOf = function (p) { return [/\$\d/.test(p) || /^\$\d/.test(p), /^\$[A-Za-z]/.test(p)]; };
    const rng = OX.parseRange(str.replace(/\$/g, ''));
    if (!rng) throw new ParseError('Bad reference ' + str);
    const node = { t: 'ref', sheet: sheet || null, r1: rng.r1, c1: rng.c1, r2: rng.r2, c2: rng.c2, a: [false, false, false, false], kind: 'cell' };
    if (parts.length === 1) {
      const ab = absOf(parts[0]);
      node.a = [ab[0], ab[1], ab[0], ab[1]];
      return node;
    }
    const p1 = parts[0], p2 = parts[1];
    if (/^\$?[A-Za-z]{1,3}$/.test(p1)) {
      node.kind = 'cols';
      const x = OX.nameToCol(p1.replace('$', '')), y = OX.nameToCol(p2.replace('$', ''));
      const ax = p1[0] === '$', ay = p2[0] === '$';
      node.a = x <= y ? [true, ax, true, ay] : [true, ay, true, ax];
      return node;
    }
    if (/^\$?\d+$/.test(p1)) {
      node.kind = 'rows';
      const x = parseInt(p1.replace('$', ''), 10), y = parseInt(p2.replace('$', ''), 10);
      const ax = p1[0] === '$', ay = p2[0] === '$';
      node.a = x <= y ? [ax, true, ay, true] : [ay, true, ax, true];
      return node;
    }
    node.kind = 'range';
    const a1 = absOf(p1), a2 = absOf(p2);
    const s1 = OX.parseAddr(p1.replace(/\$/g, '')), s2 = OX.parseAddr(p2.replace(/\$/g, ''));
    // keep abs flags attached to the corner they belong to after normalisation
    const rAbsTop = s1.r <= s2.r ? a1[0] : a2[0], rAbsBot = s1.r <= s2.r ? a2[0] : a1[0];
    const cAbsL = s1.c <= s2.c ? a1[1] : a2[1], cAbsR = s1.c <= s2.c ? a2[1] : a1[1];
    node.a = [rAbsTop, cAbsL, rAbsBot, cAbsR];
    return node;
  }

  // ---------- Structured references (Excel tables) ----------
  // AST: {t:'sref', table: name|null, items: ['#All'|'#Data'|'#Headers'|'#Totals'|'#This Row'...], c1: col|null, c2: col|null}
  const SREF_ITEMS = { '#ALL': '#All', '#DATA': '#Data', '#HEADERS': '#Headers', '#TOTALS': '#Totals', '#THIS ROW': '#This Row' };
  /** Read one bracketed name starting after '[' (handles ' escapes); returns {text, end (index after ']')}. */
  function readBracketName(src, i) {
    let s = '';
    for (;;) {
      if (i >= src.length) throw new ParseError('Unterminated structured reference');
      const ch = src[i];
      if (ch === "'") { if (i + 1 >= src.length) throw new ParseError('Bad escape in structured reference'); s += src[i + 1]; i += 2; continue; }
      if (ch === ']') return { text: s, end: i + 1 };
      if (ch === '[') throw new ParseError('Unexpected [ in structured reference');
      s += ch; i++;
    }
  }
  function srefItem(text, out) {
    const t = text.trim();
    if (t[0] === '#') {
      const it = SREF_ITEMS[t.toUpperCase().replace(/\s+/g, ' ')];
      if (!it) throw new ParseError('Unknown table item ' + t);
      out.items.push(it);
    } else {
      if (out.c1 !== null) throw new ParseError('Too many columns in structured reference');
      out.c1 = text;
    }
  }
  /** Parse a structured reference whose '[' is at src[i]. */
  function parseStructRef(src, i, table) {
    const node = { t: 'sref', table: table, items: [], c1: null, c2: null };
    const ws = function () { while (src[i] === ' ') i++; };
    i++; // '['
    ws();
    if (src[i] === ']') return { node: node, end: i + 1 };
    if (src[i] === '@') {
      node.items.push('#This Row');
      i++;
      ws();
      if (src[i] === ']') return { node: node, end: i + 1 };
      if (src[i] === '[') {
        const a = readBracketName(src, i + 1); node.c1 = a.text; i = a.end; ws();
        if (src[i] === ':') { i++; ws(); if (src[i] !== '[') throw new ParseError('Bad column range'); const b = readBracketName(src, i + 1); node.c2 = b.text; i = b.end; ws(); }
        if (src[i] !== ']') throw new ParseError('Expected ] in structured reference');
        return { node: node, end: i + 1 };
      }
      const a = readBracketName(src, i); node.c1 = a.text; return { node: node, end: a.end };
    }
    if (src[i] !== '[') {
      const a = readBracketName(src, i);
      srefItem(a.text, node);
      return { node: node, end: a.end };
    }
    for (;;) {
      ws();
      if (src[i] !== '[') throw new ParseError('Expected [ in structured reference');
      const a = readBracketName(src, i + 1); i = a.end; ws();
      if (src[i] === ':') {
        i++; ws();
        if (src[i] !== '[') throw new ParseError('Bad column range');
        const b = readBracketName(src, i + 1); i = b.end;
        if (node.c1 !== null || a.text.trim()[0] === '#') throw new ParseError('Bad column range');
        node.c1 = a.text; node.c2 = b.text;
      } else srefItem(a.text, node);
      ws();
      if (src[i] === ',') { i++; continue; }
      if (src[i] === ']') { i++; break; }
      throw new ParseError('Expected , or ] in structured reference');
    }
    const key = node.items.slice().sort().join(',');
    if (['', '#All', '#Data', '#Headers', '#Totals', '#This Row', '#Data,#Headers', '#Data,#Totals'].indexOf(key) < 0) throw new ParseError('Invalid combination of table items');
    return { node: node, end: i };
  }
  const SREF_SPECIAL = /[\s,:.[\]#'"{}$^&*+=\-<>/!%()@;|~`?\\]/;
  function srefEsc(name) { return String(name).replace(/['[\]#]/g, "'$&"); }
  /** Serialize a structured reference. file: true -> the canonical OOXML form ([#This Row], no '@'). */
  function srefToString(n, file) {
    const t = n.table || '';
    const items = n.items || [];
    const thisRow = items.length === 1 && items[0] === '#This Row';
    const colPart = function (inner) {
      if (n.c1 === null || n.c1 === undefined) return '';
      if (n.c2 !== null && n.c2 !== undefined) return '[' + srefEsc(n.c1) + ']:[' + srefEsc(n.c2) + ']';
      // plain Table[Col Name] may contain spaces; after '@' they need inner brackets ([@[Col Name]])
      const special = inner === 'at' ? SREF_SPECIAL.test(n.c1) : SREF_SPECIAL.test(n.c1.replace(/ /g, '')) || /^ | $/.test(n.c1);
      return inner && !special && n.c1 !== '' ? srefEsc(n.c1) : '[' + srefEsc(n.c1) + ']';
    };
    if (thisRow && !file) {
      if (n.c1 === null || n.c1 === undefined) return t + '[@]';
      return t + '[@' + colPart('at') + ']';
    }
    if (!items.length) {
      if (n.c1 === null || n.c1 === undefined) return t + '[]';
      if (n.c2 === null || n.c2 === undefined) return t + '[' + colPart(true) + ']';
      return t + '[' + colPart(false) + ']';
    }
    if (n.c1 === null || n.c1 === undefined) {
      if (items.length === 1) return t + '[' + items[0] + ']';
      return t + '[' + items.map(function (x) { return '[' + x + ']'; }).join(',') + ']';
    }
    return t + '[' + items.map(function (x) { return '[' + x + ']'; }).join(',') + ',' + colPart(false) + ']';
  }

  function spillRef(ref) { return { t: 'fn', name: 'ANCHORARRAY', args: [ref] }; }

  // ---------- Parser (Pratt) ----------
  const BIN_BP = { '=': 10, '<>': 10, '<': 10, '>': 10, '<=': 10, '>=': 10, '&': 20, '+': 30, '-': 30, '*': 40, '/': 40, '^': 50, ':': 90 };
  const UNARY_BP = 60;
  const PCT_BP = 70;

  function Parser(toks) { this.toks = toks; this.p = 0; }
  Parser.prototype.peek = function () { return this.toks[this.p]; };
  Parser.prototype.next = function () { return this.toks[this.p++]; };
  Parser.prototype.expect = function (t) {
    const k = this.next();
    if (k.t !== t) throw new ParseError('Expected ' + t);
    return k;
  };

  Parser.prototype.expr = function (minBp) {
    let left = this.prefix();
    for (;;) {
      const tk = this.peek();
      if (tk.t === 'op' && tk.v === '%') {
        if (PCT_BP < minBp) break;
        this.next(); left = { t: 'pct', a: left }; continue;
      }
      if (tk.t !== 'op') break;
      const bp = BIN_BP[tk.v];
      if (bp === undefined || bp < minBp) break;
      this.next();
      const right = this.expr(bp + 1); // all binary operators are left-associative in Excel (incl. ^)
      left = { t: 'bin', op: tk.v, a: left, b: right };
    }
    return left;
  };

  Parser.prototype.prefix = function () {
    const tk = this.next();
    switch (tk.t) {
      case 'num': return { t: 'num', v: tk.v };
      case 'str': return { t: 'str', v: tk.v };
      case 'bool': return { t: 'bool', v: tk.v };
      case 'err':
        if (tk.v === '#REF!') return { t: 'referr', sheet: null };
        return { t: 'err', v: tk.v };
      case 'refstr': return tk.spill ? spillRef(makeRef(tk.v, null)) : makeRef(tk.v, null);
      case 'sref': return tk.v;
      case 'sheet': {
        const nx = this.next();
        if (nx.t === 'refstr') return nx.spill ? spillRef(makeRef(nx.v, tk.v)) : makeRef(nx.v, tk.v);
        if (nx.t === 'err' && nx.v === '#REF!') return { t: 'referr', sheet: tk.v };
        if (nx.t === 'name') return { t: 'name', name: nx.v, sheet: tk.v };
        throw new ParseError('Bad sheet reference');
      }
      case 'name': return { t: 'name', name: tk.v };
      case 'func': {
        const args = [];
        if (this.peek().t === ')') { this.next(); return { t: 'fn', name: tk.v, args: args }; }
        for (;;) {
          const pk = this.peek();
          if (pk.t === ',' || pk.t === ')') args.push({ t: 'missing' });
          else args.push(this.expr(0));
          const sep = this.next();
          if (sep.t === ')') break;
          if (sep.t !== ',') throw new ParseError('Expected , or )');
        }
        return { t: 'fn', name: tk.v, args: args };
      }
      case '(': {
        const e = this.expr(0);
        this.expect(')');
        return { t: 'paren', a: e };
      }
      case '{': {
        const rows = [[]];
        for (;;) {
          let neg = false;
          let k = this.next();
          if (k.t === 'op' && (k.v === '-' || k.v === '+')) { neg = k.v === '-'; k = this.next(); }
          let node;
          if (k.t === 'num') node = { t: 'num', v: neg ? -k.v : k.v };
          else if (k.t === 'str' && !neg) node = { t: 'str', v: k.v };
          else if (k.t === 'bool' && !neg) node = { t: 'bool', v: k.v };
          else if (k.t === 'err' && !neg) node = { t: 'err', v: k.v };
          else throw new ParseError('Bad array constant');
          rows[rows.length - 1].push(node);
          const sep = this.next();
          if (sep.t === '}') break;
          if (sep.t === ',') continue;
          if (sep.t === ';') { rows.push([]); continue; }
          throw new ParseError('Bad array constant');
        }
        const w = rows[0].length;
        if (!rows.every(function (r) { return r.length === w; })) throw new ParseError('Array rows must be equal length');
        return { t: 'arr', rows: rows };
      }
      case 'op':
        if (tk.v === '-' || tk.v === '+') return { t: 'un', op: tk.v, a: this.expr(UNARY_BP) };
        throw new ParseError('Unexpected operator ' + tk.v);
      case 'eof': throw new ParseError('Unexpected end of formula');
      default: throw new ParseError('Unexpected token');
    }
  };

  /** Parse a formula (with or without leading '='). Throws OX.ParseError. */
  function parse(src) {
    let s = String(src);
    if (s[0] === '=') s = s.slice(1);
    const toks = tokenize(s);
    const p = new Parser(toks);
    const ast = p.expr(0);
    if (p.peek().t !== 'eof') throw new ParseError('Unexpected trailing input');
    return ast;
  }

  // ---------- Serializer ----------
  function refToString(n) {
    const sh = n.sheet ? OX.quoteSheetName(n.sheet) + '!' : '';
    const a = n.a;
    if (n.kind === 'cols') return sh + (a[1] ? '$' : '') + OX.colToName(n.c1) + ':' + (a[3] ? '$' : '') + OX.colToName(n.c2);
    if (n.kind === 'rows') return sh + (a[0] ? '$' : '') + (n.r1 + 1) + ':' + (a[2] ? '$' : '') + (n.r2 + 1);
    const p1 = (a[1] ? '$' : '') + OX.colToName(n.c1) + (a[0] ? '$' : '') + (n.r1 + 1);
    if (n.kind === 'cell') return sh + p1;
    return sh + p1 + ':' + (a[3] ? '$' : '') + OX.colToName(n.c2) + (a[2] ? '$' : '') + (n.r2 + 1);
  }

  function toString(n) {
    switch (n.t) {
      case 'num': return OX.numToString(n.v);
      case 'str': return '"' + n.v.replace(/"/g, '""') + '"';
      case 'bool': return n.v ? 'TRUE' : 'FALSE';
      case 'err': return n.v;
      case 'missing': return '';
      case 'sref': return srefToString(n, n.file);
      case 'ref': return refToString(n);
      case 'referr': return (n.sheet ? OX.quoteSheetName(n.sheet) + '!' : '') + '#REF!';
      case 'name': return (n.sheet ? OX.quoteSheetName(n.sheet) + '!' : '') + n.name;
      case 'fn':
        if (n.name === 'ANCHORARRAY' && n.args.length === 1 && n.args[0].t === 'ref' && n.args[0].kind === 'cell') return refToString(n.args[0]) + '#';
        return n.name + '(' + n.args.map(toString).join(',') + ')';
      case 'bin': return toString(n.a) + n.op + toString(n.b);
      case 'un': return n.op + toString(n.a);
      case 'pct': return toString(n.a) + '%';
      case 'paren': return '(' + toString(n.a) + ')';
      case 'arr': return '{' + n.rows.map(function (r) { return r.map(toString).join(','); }).join(';') + '}';
    }
    return '';
  }

  // ---------- Traversal & transforms ----------
  function walk(n, fn) {
    fn(n);
    switch (n.t) {
      case 'fn': n.args.forEach(function (a) { walk(a, fn); }); break;
      case 'bin': walk(n.a, fn); walk(n.b, fn); break;
      case 'un': case 'pct': case 'paren': walk(n.a, fn); break;
      case 'arr': n.rows.forEach(function (r) { r.forEach(function (x) { walk(x, fn); }); }); break;
    }
  }

  // Returns a deep-mapped copy; mapper(node) returns replacement or undefined to recurse
  function map(n, mapper) {
    const r = mapper(n);
    if (r !== undefined) return r;
    switch (n.t) {
      case 'fn': return { t: 'fn', name: n.name, args: n.args.map(function (a) { return map(a, mapper); }) };
      case 'bin': return { t: 'bin', op: n.op, a: map(n.a, mapper), b: map(n.b, mapper) };
      case 'un': return { t: 'un', op: n.op, a: map(n.a, mapper) };
      case 'pct': return { t: 'pct', a: map(n.a, mapper) };
      case 'paren': return { t: 'paren', a: map(n.a, mapper) };
      case 'arr': return { t: 'arr', rows: n.rows.map(function (row) { return row.map(function (x) { return map(x, mapper); }); }) };
      default: return Object.assign({}, n, n.a && Array.isArray(n.a) ? { a: n.a.slice() } : {});
    }
  }

  /** Shift relative references by (dr, dc) as when copying a formula. Out-of-bounds -> #REF! */
  function translate(ast, dr, dc) {
    if (!dr && !dc) return map(ast, function () { return undefined; });
    return map(ast, function (n) {
      if (n.t !== 'ref') return undefined;
      const m = Object.assign({}, n, { a: n.a.slice() });
      if (n.kind !== 'cols') {
        if (!n.a[0]) m.r1 = n.r1 + dr;
        if (!n.a[2]) m.r2 = n.r2 + dr;
      }
      if (n.kind !== 'rows') {
        if (!n.a[1]) m.c1 = n.c1 + dc;
        if (!n.a[3]) m.c2 = n.c2 + dc;
      }
      if (m.r1 < 0 || m.c1 < 0 || m.r2 >= OX.MAX_ROWS || m.c2 >= OX.MAX_COLS || m.r2 < 0 || m.c2 < 0) return { t: 'referr', sheet: n.sheet };
      if (m.r1 > m.r2) { const t = m.r1; m.r1 = m.r2; m.r2 = t; }
      if (m.c1 > m.c2) { const t = m.c1; m.c1 = m.c2; m.c2 = t; }
      return m;
    });
  }

  /**
   * Adjust references for inserted/deleted rows or columns.
   * spec: { sheet: name of the sheet being changed, hostSheet: name of sheet containing the formula,
   *         axis: 'row'|'col', at: index, count: n (positive insert, negative delete) }
   */
  function adjustForStructure(ast, spec) {
    let changed = false, lossy = false;
    // fast path: nothing to do unless some reference to the target sheet reaches index >= at
    const tl = spec.sheet.toLowerCase(), isRowAx = spec.axis === 'row';
    let touches = false;
    walk(ast, function (n) {
      if (touches || n.t !== 'ref') return;
      if ((n.sheet || spec.hostSheet).toLowerCase() !== tl) return;
      if (isRowAx ? n.kind !== 'cols' && n.r2 >= spec.at : n.kind !== 'rows' && n.c2 >= spec.at) touches = true;
    });
    if (!touches) return { ast: ast, changed: false, lossy: false };
    const out = map(ast, function (n) {
      if (n.t !== 'ref') return undefined;
      const target = n.sheet || spec.hostSheet;
      if (target.toLowerCase() !== spec.sheet.toLowerCase()) return undefined;
      const isRow = spec.axis === 'row';
      if (isRow && n.kind === 'cols') return undefined;
      if (!isRow && n.kind === 'rows') return undefined;
      let lo = isRow ? n.r1 : n.c1, hi = isRow ? n.r2 : n.c2;
      const at = spec.at, cnt = spec.count;
      const max = isRow ? OX.MAX_ROWS : OX.MAX_COLS;
      if (cnt > 0) {
        if (lo >= at) lo += cnt;
        if (hi >= at) hi += cnt;
        if (lo >= max) { changed = true; lossy = true; return { t: 'referr', sheet: n.sheet }; }
        if (hi >= max) { hi = max - 1; lossy = true; }
      } else {
        const del = -cnt, end = at + del - 1;
        if (lo >= at && hi <= end) { changed = true; lossy = true; return { t: 'referr', sheet: n.sheet }; }
        // an endpoint inside the deleted band can't be restored by re-inserting
        if ((lo >= at && lo <= end) || (hi >= at && hi <= end)) lossy = true;
        const shift = function (x, isHi) {
          if (x > end) return x - del;
          if (x >= at) return isHi ? at - 1 : at;
          return x;
        };
        lo = shift(lo, false); hi = shift(hi, true);
        if (hi < lo) { changed = true; lossy = true; return { t: 'referr', sheet: n.sheet }; }
      }
      const m = Object.assign({}, n, { a: n.a.slice() });
      if (isRow) { m.r1 = lo; m.r2 = hi; } else { m.c1 = lo; m.c2 = hi; }
      if (m.r1 !== n.r1 || m.r2 !== n.r2 || m.c1 !== n.c1 || m.c2 !== n.c2) changed = true;
      return m;
    });
    return { ast: changed ? out : ast, changed: changed, lossy: lossy };
  }

  /** Move references that point into a moved block (cut & paste). */
  function adjustForMove(ast, spec) {
    // spec: {sheet, hostSheet, r1,c1,r2,c2 (source rect), dr, dc, toSheet}
    let changed = false;
    const out = map(ast, function (n) {
      if (n.t !== 'ref') return undefined;
      const target = n.sheet || spec.hostSheet;
      if (target.toLowerCase() !== spec.sheet.toLowerCase()) return undefined;
      if (n.r1 >= spec.r1 && n.r2 <= spec.r2 && n.c1 >= spec.c1 && n.c2 <= spec.c2) {
        const m = Object.assign({}, n, { a: n.a.slice() });
        m.r1 += spec.dr; m.r2 += spec.dr; m.c1 += spec.dc; m.c2 += spec.dc;
        if (spec.toSheet && spec.toSheet.toLowerCase() !== target.toLowerCase()) m.sheet = spec.toSheet;
        else if (spec.toSheet && n.sheet) m.sheet = spec.toSheet;
        changed = true;
        return m;
      }
      return undefined;
    });
    return { ast: out, changed: changed };
  }

  function renameSheet(ast, oldName, newName) {
    let changed = false;
    const lo = oldName.toLowerCase();
    const out = map(ast, function (n) {
      if ((n.t === 'ref' || n.t === 'referr' || n.t === 'name') && n.sheet && n.sheet.toLowerCase() === lo) {
        changed = true;
        return Object.assign({}, n, { sheet: newName }, n.a && Array.isArray(n.a) ? { a: n.a.slice() } : {});
      }
      return undefined;
    });
    return { ast: out, changed: changed };
  }

  // References to a deleted sheet become #REF!
  function deleteSheetRefs(ast, name) {
    let changed = false;
    const lo = name.toLowerCase();
    const out = map(ast, function (n) {
      if ((n.t === 'ref' || n.t === 'name') && n.sheet && n.sheet.toLowerCase() === lo) { changed = true; return { t: 'referr', sheet: null }; }
      return undefined;
    });
    return { ast: out, changed: changed };
  }

  // A list validation's source that is its literal choices ("a,b,c", or anything quoted), not a formula
  // (Ops.validationList reads it so).
  function isListLiteral(src) {
    src = String(src || '').trim();
    return /^".*"$/.test(src) || (!/^=/.test(src) && !OX.parseRange(src.replace(/\$/g, '')) && src.indexOf('!') < 0);
  }

  // A conditional format's or a validation's formulas (f1, f2: text with or without '=') rewritten by
  // fn(ast) -> {ast, changed}: the rule itself when none changes; otherwise a copy, each changed formula
  // written back in the same form (a list validation's literal choices are left alone).
  function adjustRule(rule, isValidation, fn) {
    let out = rule;
    ['f1', 'f2'].forEach(function (k) {
      const v = rule[k];
      if (v === null || v === undefined || v === '') return;
      if (isValidation && k === 'f1' && rule.type === 'list' && isListLiteral(v)) return;
      const text = String(v), eq = text.charAt(0) === '=';
      let ast;
      try { ast = parse('=' + (eq ? text.slice(1) : text)); } catch (e) { return; }
      const res = fn(ast);
      if (!res.changed) return;
      if (out === rule) out = Object.assign({}, rule);
      out[k] = (eq ? '=' : '') + toString(res.ast);
    });
    return out;
  }

  function isVolatile(ast) {
    let v = false;
    walk(ast, function (n) { if (n.t === 'fn' && OX.VOLATILE && OX.VOLATILE[n.name]) v = true; });
    return v;
  }

  OX.Formula = {
    tokenize: tokenize, parse: parse, toString: toString, walk: walk, map: map, translate: translate,
    adjustForStructure: adjustForStructure, adjustForMove: adjustForMove, renameSheet: renameSheet,
    deleteSheetRefs: deleteSheetRefs, isVolatile: isVolatile, adjustRule: adjustRule, isListLiteral: isListLiteral, refToString: refToString, srefToString: srefToString
  };
})(globalThis.OX = globalThis.OX || {});
