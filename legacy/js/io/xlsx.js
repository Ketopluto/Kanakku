/* XLSX (Office Open XML spreadsheet) import/export in pure JS.
 *  OX.XLSX.write(wb, opts?) -> Uint8Array (.xlsx bytes)
 *  OX.XLSX.read(bytes, opts?) -> Workbook (recalculated). Warnings in wb.importWarnings.
 *  OX.XLSX.parseXml(text) -> element tree {n: localName, q: qname, a: {qname: value}, c: [children], t: text}
 * Depends on OX.Zip / OX.Utf8 (js/io/zip.js), resolved lazily so script order does not matter. */
(function (OX) {
  'use strict';

  // =====================================================================================
  // XML
  // =====================================================================================
  const ENT = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
  function decodeEntities(s) {
    if (s.indexOf('&') < 0) return s;
    return s.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, function (m, e) {
      if (e[0] === '#') {
        const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        if (!(cp >= 0 && cp <= 0x10FFFF)) return m;
        if (cp > 0xFFFF) { const v = cp - 0x10000; return String.fromCharCode(0xD800 + (v >> 10), 0xDC00 + (v & 1023)); }
        return String.fromCharCode(cp);
      }
      return Object.prototype.hasOwnProperty.call(ENT, e) ? ENT[e] : m;
    });
  }
  function localName(q) { const i = q.indexOf(':'); return i < 0 ? q : q.slice(i + 1); }

  /** Decode bytes [s,e) to a string (fast path for short ASCII). */
  function strOf(b, s, e) {
    if (e - s <= 48) {
      let r = '';
      for (let i = s; i < e; i++) { const x = b[i]; if (x >= 128) return OX.Utf8.decode(b, s, e); r += String.fromCharCode(x); }
      return r;
    }
    return OX.Utf8.decode(b, s, e);
  }
  function findSeq(b, seq, from) {
    const n = b.length, m = seq.length;
    for (let i = b.indexOf(seq[0], from); i >= 0 && i + m <= n; i = b.indexOf(seq[0], i + 1)) {
      let k = 1;
      while (k < m && b[i + k] === seq[k]) k++;
      if (k === m) return i;
    }
    return -1;
  }
  const SEQ_PI = [63, 62], SEQ_COM = [45, 45, 62], SEQ_CDATA = [93, 93, 62];
  function isWs(c) { return c === 32 || c === 9 || c === 10 || c === 13; }

  /**
   * Single-pass, non-validating XML parser over UTF-8 bytes. Builds a light element tree
   * {n: localName, q: qname, a: {qname: value}, c: [children], t: text}.
   * opts.stream = {parent, name, fn}: elements `name` directly inside `parent` are handed to fn(el) once complete
   * and NOT kept in the tree (so huge <sheetData>/<sst> never materialize as a whole).
   */
  function parseXmlBytes(b, opts) {
    const st = opts && opts.stream;
    const root = { n: '#document', q: '#document', a: {}, c: [], t: '' };
    const stack = [root];
    let cur = root;
    const n = b.length;
    let i = (n >= 3 && b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF) ? 3 : 0;
    const finish = function (el) { if (el.s_) { el.s_ = undefined; st.fn(el, stack); } };
    while (i < n) {
      let lt = b.indexOf(60, i);
      if (lt < 0) lt = n;
      if (lt > i && cur !== root) {
        // whitespace between child elements (e.g. pretty-printed rows) is not content: skip it
        let ws = cur.c.length > 0 || (st && cur.n === st.parent);
        if (ws) for (let k = i; k < lt; k++) if (!isWs(b[k])) { ws = false; break; }
        if (!ws) cur.t += decodeEntities(strOf(b, i, lt));
      }
      if (lt >= n) break;
      const c1 = b[lt + 1];
      if (c1 === 63) { const e = findSeq(b, SEQ_PI, lt + 2); i = e < 0 ? n : e + 2; continue; }
      if (c1 === 33) {
        if (b[lt + 2] === 45 && b[lt + 3] === 45) { const e = findSeq(b, SEQ_COM, lt + 4); i = e < 0 ? n : e + 3; continue; }
        if (b[lt + 2] === 91) { // <![CDATA[
          const e = findSeq(b, SEQ_CDATA, lt + 9);
          if (cur !== root) cur.t += strOf(b, lt + 9, e < 0 ? n : e);
          i = e < 0 ? n : e + 3; continue;
        }
        let j = lt + 2, depth = 0;
        while (j < n) { const ch = b[j]; if (ch === 91) depth++; else if (ch === 93) depth--; else if (ch === 62 && depth <= 0) break; j++; }
        i = j + 1; continue;
      }
      if (c1 === 47) { // end tag
        let e = b.indexOf(62, lt + 2);
        if (e < 0) e = n;
        let qe = e; while (qe > lt + 2 && isWs(b[qe - 1])) qe--;
        const q = strOf(b, lt + 2, qe);
        for (let k = stack.length - 1; k > 0; k--) {
          if (stack[k].q === q) {
            for (let m = stack.length - 1; m >= k; m--) finish(stack[m]);
            stack.length = k; break;
          }
        }
        cur = stack[stack.length - 1];
        i = e + 1;
        continue;
      }
      // start tag
      let j = lt + 1;
      while (j < n) { const ch = b[j]; if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 47 || ch === 62) break; j++; }
      const q = strOf(b, lt + 1, j);
      const el = { n: localName(q), q: q, a: {}, c: [], t: '' };
      let selfClose = false;
      for (;;) {
        while (j < n && isWs(b[j])) j++;
        if (j >= n) break;
        const ch = b[j];
        if (ch === 62) { j++; break; }
        if (ch === 47) { selfClose = true; const e = b.indexOf(62, j); j = e < 0 ? n : e + 1; break; }
        let k = j;
        while (k < n && b[k] !== 61 && b[k] !== 62 && b[k] !== 47 && !isWs(b[k])) k++;
        const an = strOf(b, j, k);
        while (k < n && isWs(b[k])) k++;
        if (b[k] !== 61) { j = k === j ? k + 1 : k; continue; }
        k++;
        while (k < n && isWs(b[k])) k++;
        const quote = b[k];
        if (quote !== 34 && quote !== 39) { j = k; continue; }
        let e = b.indexOf(quote, k + 1);
        if (e < 0) e = n;
        el.a[an] = decodeEntities(strOf(b, k + 1, e));
        j = e + 1;
      }
      if (st && el.n === st.name && cur.n === st.parent) el.s_ = true;
      else cur.c.push(el);
      if (selfClose) finish(el);
      else { stack.push(el); cur = el; }
      i = j;
    }
    for (let m = stack.length - 1; m > 0; m--) finish(stack[m]);
    return root;
  }
  /** Parse XML text (string) or UTF-8 bytes. */
  function parseXml(src, opts) {
    return parseXmlBytes(typeof src === 'string' ? OX.Utf8.encode(src) : OX.Zip.toBytes(src), opts);
  }
  function kids(node, name) { const r = []; if (!node) return r; for (let i = 0; i < node.c.length; i++) if (node.c[i].n === name) r.push(node.c[i]); return r; }
  function kid(node, name) { if (!node) return null; for (let i = 0; i < node.c.length; i++) if (node.c[i].n === name) return node.c[i]; return null; }
  /** Attribute by local name (unprefixed first, then any prefix). */
  function at(node, name) {
    if (!node) return undefined;
    const a = node.a;
    if (a[name] !== undefined) return a[name];
    for (const k in a) { const i = k.indexOf(':'); if (i >= 0 && k.slice(i + 1) === name && k.slice(0, i) !== 'xmlns') return a[k]; }
    return undefined;
  }
  function ratt(node) { // relationship id attribute (r:id with any prefix)
    for (const k in node.a) if (/(^|:)id$/.test(k) && k.indexOf(':') > 0 && k.indexOf('xmlns') !== 0) return node.a[k];
    return undefined;
  }
  function truthy(v, dflt) { if (v === undefined) return dflt; return v === '1' || v === 'true' || v === 'on'; }
  function boolEl(node) { if (!node) return false; const v = at(node, 'val'); return v === undefined || truthy(v, true); }
  function textOf(node) { // concatenated text of a rich-text container (si, is, text)
    if (!node) return '';
    let s = '';
    for (let i = 0; i < node.c.length; i++) {
      const k = node.c[i];
      if (k.n === 't') s += k.t;
      else if (k.n === 'r') { const t = kid(k, 't'); if (t) s += t.t; }
    }
    if (!node.c.length) s = node.t;
    return unescX(s);
  }
  function unescX(s) {
    if (s.indexOf('_x') < 0) return s;
    return s.replace(/_x([0-9A-Fa-f]{4})_/g, function (m, h) { return String.fromCharCode(parseInt(h, 16)); });
  }

  // ---- writing helpers ----
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  function escA(s) { return esc(s).replace(/"/g, '&quot;').replace(/\n/g, '&#10;').replace(/\r/g, '&#13;').replace(/\t/g, '&#9;'); }
  /** Escape text for an OOXML string (control characters -> _xHHHH_, literal _xHHHH_ protected). */
  function escStr(s) {
    s = String(s).replace(/_x([0-9A-Fa-f]{4})_/g, '_x005F_x$1_');
    // eslint-disable-next-line no-control-regex
    s = s.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F￾￿]/g, function (c) { return '_x' + ('000' + c.charCodeAt(0).toString(16).toUpperCase()).slice(-4) + '_'; });
    // lone surrogates are not valid XML
    s = s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/g, function (m, p) { return (p || '') + '�'; });
    return esc(s);
  }
  function tEl(s) {
    s = String(s);
    const sp = /^\s|\s$|\n|\t|  /.test(s) ? ' xml:space="preserve"' : '';
    return '<t' + sp + '>' + escStr(s) + '</t>';
  }
  const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  const NS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
  const CT = 'application/vnd.openxmlformats-officedocument.spreadsheetml.';

  // =====================================================================================
  // Shared tables
  // =====================================================================================
  const INDEXED = ['#000000', '#FFFFFF', '#FF0000', '#00FF00', '#0000FF', '#FFFF00', '#FF00FF', '#00FFFF',
    '#000000', '#FFFFFF', '#FF0000', '#00FF00', '#0000FF', '#FFFF00', '#FF00FF', '#00FFFF', '#800000', '#008000', '#000080', '#808000', '#800080', '#008080', '#C0C0C0', '#808080',
    '#9999FF', '#993366', '#FFFFCC', '#CCFFFF', '#660066', '#FF8080', '#0066CC', '#CCCCFF', '#000080', '#FF00FF', '#FFFF00', '#00FFFF', '#800080', '#800000', '#008080', '#0000FF',
    '#00CCFF', '#CCFFFF', '#CCFFCC', '#FFFF99', '#99CCFF', '#FF99CC', '#CC99FF', '#FFCC99', '#3366FF', '#33CCCC', '#99CC00', '#FFCC00', '#FF9900', '#FF6600', '#666699', '#969696',
    '#003366', '#339966', '#003300', '#333300', '#993300', '#993366', '#333399', '#333333'];
  // Office 2013+ default theme (used when the file has no theme part). Order: dk1 lt1 dk2 lt2 accent1-6 hlink folHlink
  const DEFAULT_THEME = ['#000000', '#FFFFFF', '#44546A', '#E7E6E6', '#4472C4', '#ED7D31', '#A5A5A5', '#FFC000', '#5B9BD5', '#70AD47', '#0563C1', '#954F72'];

  function builtinFormats() {
    const b = Object.assign({}, (OX.NumFmt && OX.NumFmt.BUILTIN) || {});
    const extra = {
      5: '$#,##0_);($#,##0)', 6: '$#,##0_);[Red]($#,##0)', 7: '$#,##0.00_);($#,##0.00)', 8: '$#,##0.00_);[Red]($#,##0.00)',
      41: '_(* #,##0_);_(* (#,##0);_(* "-"_);_(@_)', 42: '_($* #,##0_);_($* (#,##0);_($* "-"_);_(@_)',
      43: '_(* #,##0.00_);_(* (#,##0.00);_(* "-"??_);_(@_)', 44: '_($* #,##0.00_);_($* (#,##0.00);_($* "-"??_);_(@_)'
    };
    for (const k in extra) if (!b[k]) b[k] = extra[k];
    for (let i = 27; i <= 36; i++) if (!b[i]) b[i] = 'm/d/yyyy';
    for (let i = 50; i <= 58; i++) if (!b[i]) b[i] = 'm/d/yyyy';
    return b;
  }

  // Functions that Excel stores with a _xlfn. prefix (newer than Excel 2007).
  const XLFN = ('ACOT ACOTH AGGREGATE ARABIC ARRAYTOTEXT BASE BETA.DIST BETA.INV BINOM.DIST BINOM.DIST.RANGE BINOM.INV BITAND BITLSHIFT BITOR BITRSHIFT BITXOR ' +
    'BYCOL BYROW CEILING.MATH CEILING.PRECISE CHISQ.DIST CHISQ.DIST.RT CHISQ.INV CHISQ.INV.RT CHISQ.TEST CHOOSECOLS CHOOSEROWS COMBINA CONCAT ' +
    'CONFIDENCE.NORM CONFIDENCE.T COT COTH COVARIANCE.P COVARIANCE.S CSC CSCH DAYS DECIMAL DROP ECMA.CEILING ENCODEURL ERF.PRECISE ERFC.PRECISE EXPAND ' +
    'EXPON.DIST F.DIST F.DIST.RT F.INV F.INV.RT F.TEST FIELDVALUE FILTERXML FLOOR.MATH FLOOR.PRECISE FORECAST.ETS FORECAST.ETS.CONFINT ' +
    'FORECAST.ETS.SEASONALITY FORECAST.ETS.STAT FORECAST.LINEAR FORMULATEXT GAMMA GAMMA.DIST GAMMA.INV GAMMALN.PRECISE GAUSS GROUPBY HSTACK HYPGEOM.DIST ' +
    'IFNA IFS IMAGE IMCOSH IMCOT IMCSC IMCSCH IMSEC IMSECH IMSINH IMTAN ISFORMULA ISOMITTED ISOWEEKNUM LAMBDA LET LOGNORM.DIST LOGNORM.INV MAKEARRAY MAP ' +
    'MAXIFS MINIFS MODE.MULT MODE.SNGL MUNIT NEGBINOM.DIST NETWORKDAYS.INTL NORM.DIST NORM.INV NORM.S.DIST NORM.S.INV NUMBERVALUE PDURATION PERCENTILE.EXC ' +
    'PERCENTILE.INC PERCENTOF PERCENTRANK.EXC PERCENTRANK.INC PERMUTATIONA PHI PIVOTBY POISSON.DIST QUARTILE.EXC QUARTILE.INC QUERYSTRING RANDARRAY RANK.AVG RANK.EQ ' +
    'REDUCE REGEXEXTRACT REGEXREPLACE REGEXTEST RRI SCAN SEC SECH SEQUENCE SHEET SHEETS SKEW.P SORTBY STDEV.P STDEV.S SWITCH T.DIST T.DIST.2T T.DIST.RT T.INV ' +
    'T.INV.2T T.TEST TAKE TEXTAFTER TEXTBEFORE TEXTJOIN TEXTSPLIT TOCOL TOROW TRIMRANGE UNICHAR UNICODE UNIQUE VALUETOTEXT VAR.P VAR.S VSTACK WEBSERVICE ' +
    'WEIBULL.DIST WORKDAY.INTL WRAPCOLS WRAPROWS XLOOKUP XMATCH XOR Z.TEST').split(' ');
  const XLFN_SET = {};
  XLFN.forEach(function (f) { XLFN_SET[f] = '_xlfn.' + f; });
  XLFN_SET.ANCHORARRAY = '_xlfn.ANCHORARRAY';
  XLFN_SET.FILTER = '_xlfn._xlws.FILTER';
  XLFN_SET.SORT = '_xlfn._xlws.SORT';

  // ---------- units ----------
  /** Excel stored column width (chars incl. padding) -> px */
  function widthToPx(w) { return Math.trunc(((256 * w + Math.trunc(128 / 7)) / 256) * 7); }
  /** px -> stored column width that maps back to the same px */
  function pxToWidth(px) {
    px = Math.max(0, Math.round(px));
    if (px === 0) return 0;
    const chars = Math.trunc((px - 5) / 7 * 100 + 0.5) / 100;
    let w = Math.trunc((chars * 7 + 5) / 7 * 256) / 256;
    if (px < 12 || widthToPx(w) !== px) w = Math.ceil(px * 256 / 7 - 18) / 256;
    return w;
  }
  function ptToPx(pt) { return Math.round(pt * 4 / 3); }
  function pxToPt(px) { return Math.round(px * 0.75 * 100) / 100; }

  function hexColor(c) {
    if (!c || typeof c !== 'string') return null;
    let m = /^#?([0-9a-fA-F]{6})$/.exec(c);
    if (m) return m[1].toUpperCase();
    m = /^#?([0-9a-fA-F])([0-9a-fA-F])([0-9a-fA-F])$/.exec(c);
    if (m) return (m[1] + m[1] + m[2] + m[2] + m[3] + m[3]).toUpperCase();
    m = /^#?[0-9a-fA-F]{2}([0-9a-fA-F]{6})$/.exec(c);
    if (m) return m[1].toUpperCase();
    return null;
  }

  // ---------- formulas ----------
  function F() { return OX.Formula; }
  /** AST -> OOXML formula text (no '='), adding _xlfn./_xlpm. prefixes; refs without sheet get `qualify` sheet. */
  function astToXlsx(ast, qualify) {
    const params = {};
    F().walk(ast, function (n) {
      if (n.t === 'fn' && (n.name === 'LET' || n.name === 'LAMBDA')) {
        n.args.forEach(function (a, i) {
          if (i === n.args.length - 1) return;
          if (n.name === 'LET' && i % 2 === 1) return;
          if (a.t === 'name' && !a.sheet) params[a.name.toUpperCase()] = true;
        });
      }
    });
    const rec = function (node) {
      return F().map(node, function (n) {
        if (n.t === 'fn') return { t: 'fn', name: XLFN_SET[n.name] || n.name, args: n.args.map(rec) };
        if (n.t === 'name' && !n.sheet && params[n.name.toUpperCase()]) return { t: 'name', name: '_xlpm.' + n.name };
        if (qualify && n.t === 'ref' && !n.sheet) return Object.assign({}, n, { sheet: qualify, a: n.a.slice() });
        return undefined;
      });
    };
    return F().toString(rec(ast));
  }
  function textToXlsx(text, qualify) {
    if (text === null || text === undefined) return '';
    const s = String(text).replace(/^=/, '');
    try { return astToXlsx(F().parse(s), qualify); } catch (e) { return s; }
  }
  /** OOXML formula text -> AST (throws on unsupported syntax). */
  function xlsxToAst(text) {
    let s = String(text).replace(/_xlpm\./gi, '');
    const ast = F().parse(s);
    const fix = function (node) {
      return F().map(node, function (n) {
        if (n.t === 'fn' && (n.name === 'SINGLE' || n.name === '_XLFN.SINGLE') && n.args.length === 1) return fix(n.args[0]);
        if (n.t === 'fn') return { t: 'fn', name: n.name, args: n.args.map(fix) };
        return undefined;
      });
    };
    return fix(ast);
  }
  function xlsxFormulaText(text) {
    try { return F().toString(xlsxToAst(text)); } catch (e) { return String(text).replace(/_xlpm\./gi, '').replace(/_xlfn\.(_xlws\.)?/gi, ''); }
  }

  function rangeStr(r) { return OX.rangeAddr(r.r1, r.c1, r.r2, r.c2); }
  function sqrefStr(ranges) { return ranges.map(function (r) { return OX.addr(r.r1, r.c1) + (r.r1 === r.r2 && r.c1 === r.c2 ? '' : ':' + OX.addr(r.r2, r.c2)); }).join(' '); }
  function parseSqref(s) {
    const out = [];
    String(s || '').trim().split(/\s+/).forEach(function (p) { if (!p) return; const r = OX.parseRange(p.replace(/\$/g, '')); if (r) out.push(r); });
    return out;
  }

  // =====================================================================================
  // WRITE
  // =====================================================================================
  function StyleTable() {
    this.fonts = []; this.fontIdx = new Map();
    this.fills = []; this.fillIdx = new Map();
    this.borders = []; this.borderIdx = new Map();
    this.numFmts = []; this.numFmtIdx = new Map();
    this.xfs = []; this.xfIdx = new Map();
    this.dxfs = [];
    this.builtinRev = {};
    const B = (OX.NumFmt && OX.NumFmt.BUILTIN) || {};
    for (const id in B) if (this.builtinRev[B[id]] === undefined) this.builtinRev[B[id]] = +id;
    this.nextFmt = 164;
    this.cache = new Map(); this.cacheQ = new Map();
    this.font({});
    this.fill(null, 'none'); this.fill(null, 'gray125');
    this.border({});
    this.xf(null, false);
  }
  StyleTable.prototype.font = function (s) {
    const f = { b: !!s.b, i: !!s.i, st: !!s.st, u: s.u ? (s.u === 'double' ? 'double' : 'single') : '', sz: s.sz || 11, color: hexColor(s.color), name: s.font || 'Calibri' };
    const k = JSON.stringify(f);
    let i = this.fontIdx.get(k);
    if (i === undefined) { i = this.fonts.length; this.fonts.push(f); this.fontIdx.set(k, i); }
    return i;
  };
  StyleTable.prototype.fill = function (color, pattern) {
    const k = (pattern || 'solid') + ':' + (color || '');
    let i = this.fillIdx.get(k);
    if (i === undefined) { i = this.fills.length; this.fills.push({ pattern: pattern || 'solid', color: color }); this.fillIdx.set(k, i); }
    return i;
  };
  StyleTable.prototype.border = function (s) {
    const b = {};
    ['bl', 'br', 'bt', 'bb'].forEach(function (k) { if (s[k] && s[k].s) b[k] = { s: normBorder(s[k].s), c: hexColor(s[k].c) }; });
    const k = JSON.stringify(b);
    let i = this.borderIdx.get(k);
    if (i === undefined) { i = this.borders.length; this.borders.push(b); this.borderIdx.set(k, i); }
    return i;
  };
  StyleTable.prototype.numFmt = function (code) {
    if (!code || code === 'General') return 0;
    if (this.builtinRev[code] !== undefined) return this.builtinRev[code];
    let id = this.numFmtIdx.get(code);
    if (id === undefined) { id = this.nextFmt++; this.numFmts.push({ id: id, code: code }); this.numFmtIdx.set(code, id); }
    return id;
  };
  StyleTable.prototype.xf = function (s, quote) {
    s = s || {};
    const x = {
      numFmtId: this.numFmt(s.nf), fontId: this.font(s),
      fillId: hexColor(s.fill) ? this.fill(hexColor(s.fill)) : 0,
      borderId: this.border(s), align: alignOf(s), quote: !!quote,
      prot: OX.XLSXExtras ? OX.XLSXExtras.styleProtection(s) : null
    };
    const k = JSON.stringify(x);
    let i = this.xfIdx.get(k);
    if (i === undefined) { i = this.xfs.length; this.xfs.push(x); this.xfIdx.set(k, i); }
    return i;
  };
  /** xf index memoised by style object identity (styles are interned, so this avoids re-hashing per cell). */
  StyleTable.prototype.xfCached = function (s, quote) {
    const m = quote ? this.cacheQ : this.cache;
    const key = s || null;
    let i = m.get(key);
    if (i === undefined) { i = this.xf(s, quote); m.set(key, i); }
    return i;
  };
  StyleTable.prototype.dxf = function (s) {
    if (s && s.nf && s.nf !== 'General') this.numFmt(s.nf); // declare custom codes before <numFmts> is emitted
    this.dxfs.push(s || {});
    return this.dxfs.length - 1;
  };
  const BORDER_STYLES = { thin: 1, medium: 1, thick: 1, dashed: 1, dotted: 1, double: 1, hair: 1 };
  function normBorder(s) { return BORDER_STYLES[s] ? s : 'thin'; }
  function alignOf(s) {
    const a = {};
    if (s.ha) a.horizontal = s.ha === 'middle' ? 'center' : s.ha;
    if (s.va) a.vertical = s.va === 'middle' ? 'center' : s.va;
    if (s.wrap) a.wrapText = 1;
    if (s.ind) a.indent = Math.max(0, Math.round(s.ind));
    if (s.rot) { const r = Math.round(s.rot); a.textRotation = r === 255 ? 255 : (r < 0 ? 90 - Math.max(-90, r) : Math.min(90, r)); }
    return Object.keys(a).length ? a : null;
  }
  function colorXml(tag, hex) { return hex ? '<' + tag + ' rgb="FF' + hex + '"/>' : ''; }
  function fontXml(f, dxf) {
    let x = '<font>';
    if (f.b) x += '<b/>';
    if (f.i) x += '<i/>';
    if (f.st) x += '<strike/>';
    if (f.u) x += f.u === 'double' ? '<u val="double"/>' : '<u/>';
    if (!dxf) x += '<sz val="' + f.sz + '"/>';
    x += f.color ? colorXml('color', f.color) : (dxf ? '' : '<color rgb="FF000000"/>'); // no theme part is written
    if (!dxf) x += '<name val="' + escA(f.name) + '"/><family val="2"/>';
    return x + '</font>';
  }
  function borderXml(b) {
    let x = '<border>';
    [['left', 'bl'], ['right', 'br'], ['top', 'bt'], ['bottom', 'bb']].forEach(function (p) {
      const e = b[p[1]];
      if (e) x += '<' + p[0] + ' style="' + e.s + '">' + (e.c ? colorXml('color', e.c) : '<color indexed="64"/>') + '</' + p[0] + '>';
      else x += '<' + p[0] + '/>';
    });
    return x + '<diagonal/></border>';
  }
  StyleTable.prototype.toXml = function () {
    let x = XML_HEAD + '<styleSheet xmlns="' + NS_MAIN + '">';
    if (this.numFmts.length) {
      x += '<numFmts count="' + this.numFmts.length + '">';
      this.numFmts.forEach(function (n) { x += '<numFmt numFmtId="' + n.id + '" formatCode="' + escA(n.code) + '"/>'; });
      x += '</numFmts>';
    }
    x += '<fonts count="' + this.fonts.length + '">' + this.fonts.map(function (f) { return fontXml(f); }).join('') + '</fonts>';
    x += '<fills count="' + this.fills.length + '">' + this.fills.map(function (f) {
      if (f.pattern !== 'solid') return '<fill><patternFill patternType="' + f.pattern + '"/></fill>';
      return '<fill><patternFill patternType="solid"><fgColor rgb="FF' + f.color + '"/><bgColor indexed="64"/></patternFill></fill>';
    }).join('') + '</fills>';
    x += '<borders count="' + this.borders.length + '">' + this.borders.map(borderXml).join('') + '</borders>';
    x += '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>';
    x += '<cellXfs count="' + this.xfs.length + '">' + this.xfs.map(function (f) {
      let s = '<xf numFmtId="' + f.numFmtId + '" fontId="' + f.fontId + '" fillId="' + f.fillId + '" borderId="' + f.borderId + '" xfId="0"';
      if (f.numFmtId) s += ' applyNumberFormat="1"';
      if (f.fontId) s += ' applyFont="1"';
      if (f.fillId) s += ' applyFill="1"';
      if (f.borderId) s += ' applyBorder="1"';
      if (f.align) s += ' applyAlignment="1"';
      if (f.quote) s += ' quotePrefix="1"';
      if (f.prot) s += ' applyProtection="1"';
      if (!f.align && !f.prot) return s + '/>';
      if (!f.align) return s + '><protection' + f.prot + '/></xf>';
      let a = '<alignment';
      for (const k in f.align) a += ' ' + k + '="' + f.align[k] + '"';
      return s + '>' + a + '/>' + (f.prot ? '<protection' + f.prot + '/>' : '') + '</xf>';
    }).join('') + '</cellXfs>';
    x += '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>';
    const self = this;
    x += '<dxfs count="' + this.dxfs.length + '">' + this.dxfs.map(function (s) {
      let d = '<dxf>';
      if (s.b || s.i || s.u || s.st || hexColor(s.color)) {
        d += fontXml({ b: s.b, i: s.i, u: s.u ? 'single' : '', st: s.st, color: hexColor(s.color) }, true);
      }
      if (s.nf && s.nf !== 'General') {
        const id = self.builtinRev[s.nf] !== undefined ? self.builtinRev[s.nf] : self.numFmt(s.nf);
        d += '<numFmt numFmtId="' + id + '" formatCode="' + escA(s.nf) + '"/>';
      }
      if (hexColor(s.fill)) d += '<fill><patternFill patternType="solid"><fgColor rgb="FF' + hexColor(s.fill) + '"/><bgColor rgb="FF' + hexColor(s.fill) + '"/></patternFill></fill>';
      if (s.bl || s.br || s.bt || s.bb) {
        const b = {};
        ['bl', 'br', 'bt', 'bb'].forEach(function (k) { if (s[k] && s[k].s) b[k] = { s: normBorder(s[k].s), c: hexColor(s[k].c) }; });
        d += borderXml(b);
      }
      return d + '</dxf>';
    }).join('') + '</dxfs>';
    x += '<tableStyles count="0" defaultTableStyle="TableStyleMedium2" defaultPivotStyle="PivotStyleLight16"/>';
    return x + '</styleSheet>';
  };

  function numStr(n) {
    if (Object.is(n, -0)) return '0';
    return String(n);
  }

  function cellValueXml(v, sst) {
    // -> {t: type attr or '', v: inner <v> text or null}
    if (v === null || v === undefined) return { t: '', v: null };
    if (typeof v === 'number') return isFinite(v) ? { t: '', v: numStr(v) } : { t: 'e', v: '#NUM!' };
    if (typeof v === 'boolean') return { t: 'b', v: v ? '1' : '0' };
    if (v instanceof OX.FormulaError) return { t: 'e', v: v.code };
    if (sst) return { t: 's', v: String(sst(String(v))) };
    return { t: 'str', v: String(v) };
  }

  // ---------- Page setup / print settings (sheet.pageSetup) ----------
  const PAPER_CODES = { letter: 1, tabloid: 3, legal: 5, executive: 7, a3: 8, a4: 9, a5: 11, b4: 12, b5: 13 };
  const PAPER_BY_CODE = {};
  Object.keys(PAPER_CODES).forEach(function (k) { PAPER_BY_CODE[PAPER_CODES[k]] = k; });
  const HF_TO_XL = { Page: 'P', Pages: 'N', Date: 'D', Time: 'T', File: 'F', Path: 'Z', Tab: 'A' };
  const HF_FROM_XL = { P: 'Page', N: 'Pages', D: 'Date', T: 'Time', F: 'File', Z: 'Path', A: 'Tab' };
  function defaultPageSetup() {
    return {
      orientation: 'portrait', paper: 'letter', margins: { top: 0.75, bottom: 0.75, left: 0.7, right: 0.7, header: 0.3, footer: 0.3 },
      scale: 100, fitToPage: false, fitWidth: 1, fitHeight: 1, printArea: null, titleRows: null, titleCols: null,
      rowBreaks: [], colBreaks: [], gridlines: false, headings: false, centerH: false, centerV: false,
      header: { left: '', center: '', right: '' }, footer: { left: '', center: '', right: '' }, pageOrder: 'downThenOver', firstPageNumber: null
    };
  }
  /** Model header/footer section text -> SpreadsheetML (&P, &N, ..., literal & doubled). */
  function hfSectionXl(s) {
    return String(s || '').replace(/&\[(Page|Pages|Date|Time|File|Path|Tab)\]|&/g, function (m, code) { return code ? '&' + HF_TO_XL[code] : '&&'; });
  }
  function hfXl(sec) {
    if (!sec) return '';
    let out = '';
    if (sec.left) out += '&L' + hfSectionXl(sec.left);
    if (sec.center) out += '&C' + hfSectionXl(sec.center);
    if (sec.right) out += '&R' + hfSectionXl(sec.right);
    return out;
  }
  /** SpreadsheetML header/footer string -> {left, center, right, formatted} (formatting codes are dropped). */
  function hfParse(str) {
    const out = { left: '', center: '', right: '', formatted: false };
    let sec = 'center';
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch !== '&') { out[sec] += ch; continue; }
      const nx = s[i + 1];
      if (nx === undefined) break;
      i++;
      if (nx === '&') out[sec] += '&';
      else if (nx === 'L') sec = 'left';
      else if (nx === 'C') sec = 'center';
      else if (nx === 'R') sec = 'right';
      else if (HF_FROM_XL[nx]) out[sec] += '&[' + HF_FROM_XL[nx] + ']';
      else if (nx === '"') { const e = s.indexOf('"', i + 1); i = e < 0 ? s.length : e; out.formatted = true; }
      else if (/\d/.test(nx)) { while (/\d/.test(s[i + 1] || '')) i++; out.formatted = true; }
      else if (nx === 'K') { i += /^[0-9A-Fa-f]{6}/.test(s.slice(i + 1)) ? 6 : (/^\d\d[+-]\d\d\d/.test(s.slice(i + 1)) ? 6 : 0); out.formatted = true; }
      else if (/[BIUESXYOHG]/.test(nx)) out.formatted = true; // bold, italic, underline, strike, super/subscript, outline, shadow, picture
      else out[sec] += '&' + nx; // not a code: a lone '&' some writers leave unescaped
    }
    return out;
  }
  function num(v, d) { const n = parseFloat(v); return isFinite(n) ? n : d; }
  function marginStr(v) { return String(Math.round(v * 10000) / 10000); }
  /** printOptions, pageMargins, pageSetup, headerFooter, rowBreaks, colBreaks (CT_Worksheet order). */
  function pageSetupXml(ps) {
    const d = defaultPageSetup();
    const m = Object.assign({}, d.margins, ps.margins || {});
    let x = '';
    if (ps.gridlines || ps.headings || ps.centerH || ps.centerV) {
      x += '<printOptions' + (ps.centerH ? ' horizontalCentered="1"' : '') + (ps.centerV ? ' verticalCentered="1"' : '') +
        (ps.headings ? ' headings="1"' : '') + (ps.gridlines ? ' gridLines="1"' : '') + '/>';
    }
    x += '<pageMargins left="' + marginStr(m.left) + '" right="' + marginStr(m.right) + '" top="' + marginStr(m.top) + '" bottom="' + marginStr(m.bottom) +
      '" header="' + marginStr(m.header) + '" footer="' + marginStr(m.footer) + '"/>';
    const scale = Math.max(10, Math.min(400, Math.round(ps.scale || 100)));
    const fp = ps.firstPageNumber !== null && ps.firstPageNumber !== undefined && isFinite(ps.firstPageNumber);
    x += '<pageSetup paperSize="' + (PAPER_CODES[ps.paper] || 1) + '"' + (scale !== 100 ? ' scale="' + scale + '"' : '') +
      (fp ? ' firstPageNumber="' + Math.round(ps.firstPageNumber) + '"' : '') +
      (ps.fitToPage ? ' fitToWidth="' + Math.max(0, Math.round(ps.fitWidth === undefined || ps.fitWidth === null ? 1 : ps.fitWidth)) + '" fitToHeight="' + Math.max(0, Math.round(ps.fitHeight === undefined || ps.fitHeight === null ? 1 : ps.fitHeight)) + '"' : '') +
      (ps.pageOrder === 'overThenDown' ? ' pageOrder="overThenDown"' : '') +
      ' orientation="' + (ps.orientation === 'landscape' ? 'landscape' : 'portrait') + '"' + (fp ? ' useFirstPageNumber="1"' : '') + '/>';
    const hh = hfXl(ps.header), ff = hfXl(ps.footer);
    if (hh || ff) x += '<headerFooter>' + (hh ? '<oddHeader>' + esc(hh) + '</oddHeader>' : '') + (ff ? '<oddFooter>' + esc(ff) + '</oddFooter>' : '') + '</headerFooter>';
    const brks = function (tag, list, max, lim) {
      const ids = (list || []).filter(function (v) { return v > 0 && v < lim; }).map(Math.round).sort(function (a, b) { return a - b; })
        .filter(function (v, i, a) { return i === 0 || a[i - 1] !== v; });
      if (!ids.length) return '';
      return '<' + tag + ' count="' + ids.length + '" manualBreakCount="' + ids.length + '">' + ids.map(function (id) { return '<brk id="' + id + '" max="' + max + '" man="1"/>'; }).join('') + '</' + tag + '>';
    };
    x += brks('rowBreaks', ps.rowBreaks, OX.MAX_COLS - 1, OX.MAX_ROWS) + brks('colBreaks', ps.colBreaks, OX.MAX_ROWS - 1, OX.MAX_COLS);
    return x;
  }
  /** _xlnm.Print_Area / _xlnm.Print_Titles defined names for a sheet. */
  function printNamesXml(sh, i) {
    const ps = sh.pageSetup;
    if (!ps) return [];
    const q = OX.quoteSheetName(sh.name) + '!';
    const abs = function (r) { return '$' + OX.colToName(r.c1) + '$' + (r.r1 + 1) + ':$' + OX.colToName(r.c2) + '$' + (r.r2 + 1); };
    const out = [];
    const areas = (ps.printArea || []).filter(function (r) { return r && r.r2 >= r.r1 && r.c2 >= r.c1; });
    if (areas.length) out.push('<definedName name="_xlnm.Print_Area" localSheetId="' + i + '">' + esc(areas.map(function (r) { return q + abs(r); }).join(',')) + '</definedName>');
    const t = [];
    if (ps.titleCols) t.push(q + '$' + OX.colToName(ps.titleCols.c1) + ':$' + OX.colToName(ps.titleCols.c2));
    if (ps.titleRows) t.push(q + '$' + (ps.titleRows.r1 + 1) + ':$' + (ps.titleRows.r2 + 1));
    if (t.length) out.push('<definedName name="_xlnm.Print_Titles" localSheetId="' + i + '">' + esc(t.join(',')) + '</definedName>');
    return out;
  }
  /** Read print settings from a worksheet node into a pageSetup object (null when everything is default). */
  function readPageSetup(sheet, ws, warn) {
    const ps = defaultPageSetup();
    const pr = kid(ws, 'sheetPr');
    const psp = kid(pr, 'pageSetUpPr');
    if (psp && truthy(at(psp, 'fitToPage'), false)) ps.fitToPage = true;
    const po = kid(ws, 'printOptions');
    if (po) {
      ps.gridlines = truthy(at(po, 'gridLines'), false);
      ps.headings = truthy(at(po, 'headings'), false);
      ps.centerH = truthy(at(po, 'horizontalCentered'), false);
      ps.centerV = truthy(at(po, 'verticalCentered'), false);
    }
    const pm = kid(ws, 'pageMargins');
    if (pm) ['left', 'right', 'top', 'bottom', 'header', 'footer'].forEach(function (k) { ps.margins[k] = num(at(pm, k), ps.margins[k]); });
    const pg = kid(ws, 'pageSetup');
    if (pg) {
      const code = at(pg, 'paperSize');
      if (code !== undefined) {
        if (PAPER_BY_CODE[+code]) ps.paper = PAPER_BY_CODE[+code];
        else warn('Sheet "' + sheet.name + '": paper size code ' + code + ' is not supported; using Letter');
      }
      if (at(pg, 'orientation') === 'landscape') ps.orientation = 'landscape';
      if (at(pg, 'scale') !== undefined) ps.scale = Math.max(10, Math.min(400, Math.round(num(at(pg, 'scale'), 100))));
      if (at(pg, 'fitToWidth') !== undefined) ps.fitWidth = Math.max(0, Math.round(num(at(pg, 'fitToWidth'), 1)));
      if (at(pg, 'fitToHeight') !== undefined) ps.fitHeight = Math.max(0, Math.round(num(at(pg, 'fitToHeight'), 1)));
      if (at(pg, 'pageOrder') === 'overThenDown') ps.pageOrder = 'overThenDown';
      if (truthy(at(pg, 'useFirstPageNumber'), false) && at(pg, 'firstPageNumber') !== undefined) ps.firstPageNumber = Math.round(num(at(pg, 'firstPageNumber'), 1));
    }
    const hf = kid(ws, 'headerFooter');
    if (hf) {
      let formatted = false;
      [['oddHeader', 'header'], ['oddFooter', 'footer']].forEach(function (p) {
        const e = kid(hf, p[0]);
        if (!e) return;
        const r = hfParse(e.t);
        if (r.formatted) formatted = true;
        ps[p[1]] = { left: r.left, center: r.center, right: r.right };
      });
      if (formatted) warn('Sheet "' + sheet.name + '": header/footer font formatting (fonts, sizes, bold, colors, pictures) was not imported');
      const has = function (n) { const e = kid(hf, n); return !!(e && e.t); };
      const extra = (truthy(at(hf, 'differentFirst'), false) || has('firstHeader') || has('firstFooter') ? 1 : 0) +
        (truthy(at(hf, 'differentOddEven'), false) || has('evenHeader') || has('evenFooter') ? 2 : 0);
      if (extra) warn('Sheet "' + sheet.name + '": ' + (extra & 1 ? 'first-page ' : '') + (extra === 3 ? 'and ' : '') + (extra & 2 ? 'even-page ' : '') + 'headers/footers are not supported; the odd-page header/footer is used for every page');
    }
    const brks = function (tag) {
      const out = [];
      kids(kid(ws, tag), 'brk').forEach(function (b) { const id = Math.round(num(at(b, 'id'), 0)); if (id > 0 && truthy(at(b, 'man'), false) && out.indexOf(id) < 0) out.push(id); });
      return out.sort(function (a, b) { return a - b; });
    };
    ps.rowBreaks = brks('rowBreaks');
    ps.colBreaks = brks('colBreaks');
    if (JSON.stringify(ps) !== JSON.stringify(defaultPageSetup())) sheet.pageSetup = ps;
  }
  /** Apply _xlnm.Print_Area / _xlnm.Print_Titles to the scoped sheet. Returns true when handled. */
  function readPrintName(name, text, sheet, warn) {
    const kind = /^_xlnm\.Print_Area$/i.test(name) ? 'area' : /^_xlnm\.Print_Titles$/i.test(name) ? 'titles' : null;
    if (!kind) return false;
    if (!sheet) { warn('Skipped ' + name + ' without a sheet scope'); return true; }
    // split on commas outside quotes
    const parts = [];
    let cur = '', inQ = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === "'") inQ = !inQ;
      if (ch === ',' && !inQ) { parts.push(cur); cur = ''; } else cur += ch;
    }
    parts.push(cur);
    const ps = sheet.pageSetup || defaultPageSetup();
    let ok = false;
    parts.forEach(function (p) {
      p = p.trim();
      const bang = p.lastIndexOf('!');
      const ref = (bang >= 0 ? p.slice(bang + 1) : p).replace(/\$/g, '');
      const r = OX.parseRange(ref);
      if (!r) { warn('Skipped ' + name.replace(/^_xlnm\./, '') + ' part ' + p + ' on sheet "' + sheet.name + '"'); return; }
      ok = true;
      if (kind === 'area') { ps.printArea = (ps.printArea || []).concat([r]); return; }
      if (/^\d+:\d+$/.test(ref)) ps.titleRows = { r1: r.r1, r2: r.r2 };
      else if (/^[A-Za-z]+:[A-Za-z]+$/.test(ref)) ps.titleCols = { c1: r.c1, c2: r.c2 };
      else { ps.titleRows = { r1: r.r1, r2: r.r2 }; } // unusual: a cell range -> its rows
    });
    if (ok) sheet.pageSetup = ps;
    return true;
  }

  // ---------- filters & tables ----------
  const CF_OPS = { eq: 'equal', ne: 'notEqual', gt: 'greaterThan', ge: 'greaterThanOrEqual', lt: 'lessThan', le: 'lessThanOrEqual' };
  function customFilterXml(cond) {
    let op = cond.op, v = String(cond.v === undefined || cond.v === null ? '' : cond.v);
    const wild = function (x) { return x.replace(/[*?~]/g, '~$&'); };
    if (op === 'contains') { op = 'eq'; v = '*' + wild(v) + '*'; }
    else if (op === 'notContains') { op = 'ne'; v = '*' + wild(v) + '*'; }
    else if (op === 'begins') { op = 'eq'; v = wild(v) + '*'; }
    else if (op === 'ends') { op = 'eq'; v = '*' + wild(v); }
    else if (op === 'notBegins') { op = 'ne'; v = wild(v) + '*'; }
    else if (op === 'notEnds') { op = 'ne'; v = '*' + wild(v); }
    else if (cond.date || /[\/-]/.test(v)) { const p = OX.NumFmt.parseInput(v); if (p && typeof p.value === 'number') v = numStr(p.value); }
    return '<customFilter' + (op !== 'eq' ? ' operator="' + (CF_OPS[op] || 'equal') + '"' : '') + ' val="' + escA(v) + '"/>';
  }
  function filterColumnXml(off, f) {
    let x = '<filterColumn colId="' + off + '"' + (f.hidden ? ' hiddenButton="1"' : '') + '>';
    if (Array.isArray(f.values)) {
      const blank = f.values.some(function (v) { return v === '' || v === null; });
      x += '<filters' + (blank ? ' blank="1"' : '') + '>';
      f.values.forEach(function (v) { if (v !== '' && v !== null) x += '<filter val="' + escA(v) + '"/>'; });
      x += '</filters>';
    } else if (f.cond || f.cond2) {
      const cs = [f.cond, f.cond2].filter(function (c) { return c && c.op; });
      x += '<customFilters' + (cs.length > 1 && f.join !== 'or' ? ' and="1"' : '') + '>' + cs.map(customFilterXml).join('') + '</customFilters>';
    } else if (f.dyn) x += '<dynamicFilter type="' + escA(f.dyn) + '"/>';
    else if (f.top) x += '<top10' + (f.top.bottom ? ' top="0"' : '') + (f.top.percent ? ' percent="1"' : '') + ' val="' + (f.top.n || 10) + '"/>';
    else return '';
    return x + '</filterColumn>';
  }
  function autoFilterXml(rect, filters) {
    const keys = Object.keys(filters || {}).filter(function (k) { return filters[k]; }).sort(function (a, b) { return a - b; });
    const body = keys.map(function (k) { return filterColumnXml(k, filters[k]); }).join('');
    return '<autoFilter ref="' + OX.rangeAddr(rect.r1, rect.c1, rect.r2, rect.c2) + '"' + (body ? '>' + body + '</autoFilter>' : '/>');
  }
  function tableXml(wb, sheet, t, id) {
    const g = t.ref, TB = OX.Tables;
    let x = XML_HEAD + '<table xmlns="' + NS_MAIN + '" id="' + id + '" name="' + escA(t.name) + '" displayName="' + escA(t.name) + '" ref="' + OX.rangeAddr(g.r1, g.c1, g.r2, g.c2) + '"' +
      (t.headerRow ? '' : ' headerRowCount="0"') + (t.totalsRow ? ' totalsRowCount="1"' : ' totalsRowShown="0"') + '>';
    if (t.headerRow && t.showFilterButton !== false) x += autoFilterXml({ r1: g.r1, c1: g.c1, r2: g.r2 - (t.totalsRow ? 1 : 0), c2: g.c2 }, t.filters);
    x += '<tableColumns count="' + t.columns.length + '">';
    t.columns.forEach(function (col, i) {
      x += '<tableColumn id="' + (i + 1) + '" name="' + escA(col.name) + '"';
      if (t.totalsRow && col.totalsFn) x += ' totalsRowFunction="' + escA(col.totalsFn) + '"';
      else if (t.totalsRow && col.totalsLabel) x += ' totalsRowLabel="' + escA(col.totalsLabel) + '"';
      let inner = '';
      const cf = TB.calcFormulaForFile(wb, sheet, t, i);
      if (cf) { try { inner += '<calculatedColumnFormula>' + esc(astToXlsx(cf)) + '</calculatedColumnFormula>'; } catch (e) { /* skip */ } }
      if (t.totalsRow && col.totalsFn === 'custom') {
        const cell = sheet.getCell(g.r2, g.c1 + i);
        if (cell && cell.f) { try { inner += '<totalsRowFormula>' + esc(astToXlsx(TB.qualifyForFile(wb, sheet, g.r2, g.c1 + i, cell.f))) + '</totalsRowFormula>'; } catch (e) { /* skip */ } }
      }
      x += inner ? '>' + inner + '</tableColumn>' : '/>';
    });
    x += '</tableColumns>';
    if (t.style && t.style !== 'None') {
      x += '<tableStyleInfo name="' + escA(t.style) + '" showFirstColumn="' + (t.showFirstColumn ? 1 : 0) + '" showLastColumn="' + (t.showLastColumn ? 1 : 0) +
        '" showRowStripes="' + (t.showBandedRows ? 1 : 0) + '" showColumnStripes="' + (t.showBandedColumns ? 1 : 0) + '"/>';
    }
    return x + '</table>';
  }
  /** <autoFilter> children -> {colOffset: filter} (values, custom conditions, dynamic, top 10). */
  function readFilterColumns(afEl) {
    const filters = {};
    const unwild = function (s) { return s.replace(/~([*?~])/g, '$1'); };
    kids(afEl, 'filterColumn').forEach(function (fc) {
      const off = +at(fc, 'colId') || 0;
      const fl = kid(fc, 'filters'), cfs = kid(fc, 'customFilters'), dyn = kid(fc, 'dynamicFilter'), top = kid(fc, 'top10');
      if (fl) {
        const vals = kids(fl, 'filter').map(function (f) { return at(f, 'val') || ''; });
        if (truthy(at(fl, 'blank'), false)) vals.push('');
        filters[off] = { values: vals };
      } else if (cfs) {
        const conds = kids(cfs, 'customFilter').map(function (cf) {
          const opName = at(cf, 'operator') || 'equal';
          let op = Object.keys(CF_OPS).find(function (k) { return CF_OPS[k] === opName; }) || 'eq';
          let v = at(cf, 'val') || '';
          if ((op === 'eq' || op === 'ne') && /[*?]/.test(v.replace(/~./g, ''))) {
            const m = /^\*(.*)\*$/.exec(v), b = /^([^*]*)\*$/.exec(v), e = /^\*([^*]*)$/.exec(v);
            if (m && !/(^|[^~])[*?]/.test(m[1])) { op = op === 'eq' ? 'contains' : 'notContains'; v = unwild(m[1]); }
            else if (b && !/(^|[^~])[?]/.test(b[1])) { op = op === 'eq' ? 'begins' : 'notBegins'; v = unwild(b[1]); }
            else if (e && !/(^|[^~])[?]/.test(e[1])) { op = op === 'eq' ? 'ends' : 'notEnds'; v = unwild(e[1]); }
          }
          return { op: op, v: v };
        });
        if (conds.length) filters[off] = { cond: conds[0], cond2: conds[1] || null, join: truthy(at(cfs, 'and'), false) ? 'and' : 'or' };
      } else if (dyn && at(dyn, 'type')) filters[off] = { dyn: at(dyn, 'type') };
      else if (top) filters[off] = { top: { n: +at(top, 'val') || 10, bottom: !truthy(at(top, 'top'), true), percent: truthy(at(top, 'percent'), false) } };
    });
    return filters;
  }
  function readTable(doc, sheet, ctx) {
    const root = doc && kid(doc, 'table');
    if (!root) return null;
    const g = OX.parseRange((at(root, 'ref') || '').replace(/\$/g, ''));
    if (!g) return null;
    const name = at(root, 'displayName') || at(root, 'name') || 'Table' + (ctx.tableIds + 1);
    const t = {
      id: ++ctx.tableIds, name: name, ref: { r1: g.r1, c1: g.c1, r2: g.r2, c2: g.c2 },
      headerRow: at(root, 'headerRowCount') !== '0', totalsRow: (+at(root, 'totalsRowCount') || 0) > 0, columns: [],
      style: null, showBandedRows: true, showBandedColumns: false, showFirstColumn: false, showLastColumn: false, showFilterButton: false, filters: {}
    };
    kids(kid(root, 'tableColumns'), 'tableColumn').forEach(function (tc) {
      const col = { name: unescX(at(tc, 'name') || '') };
      const fn = at(tc, 'totalsRowFunction');
      if (fn && fn !== 'none') col.totalsFn = fn;
      if (at(tc, 'totalsRowLabel')) col.totalsLabel = unescX(at(tc, 'totalsRowLabel'));
      const cf = kid(tc, 'calculatedColumnFormula');
      if (cf && cf.t) { try { col.calcFormula = '=' + F().toString(xlsxToAst(cf.t)); } catch (e) { /* ignore */ } }
      const trf = kid(tc, 'totalsRowFormula');
      if (trf && trf.t) { try { col.totalsFormula = '=' + F().toString(xlsxToAst(trf.t)); } catch (e) { /* ignore */ } }
      t.columns.push(col);
    });
    while (t.columns.length < g.c2 - g.c1 + 1) t.columns.push({ name: 'Column' + (t.columns.length + 1) });
    t.columns.length = g.c2 - g.c1 + 1;
    const afEl = kid(root, 'autoFilter');
    if (afEl) { t.showFilterButton = true; t.filters = readFilterColumns(afEl); }
    const si = kid(root, 'tableStyleInfo');
    if (si) {
      t.style = at(si, 'name') || 'None';
      t.showBandedRows = truthy(at(si, 'showRowStripes'), false);
      t.showBandedColumns = truthy(at(si, 'showColumnStripes'), false);
      t.showFirstColumn = truthy(at(si, 'showFirstColumn'), false);
      t.showLastColumn = truthy(at(si, 'showLastColumn'), false);
    } else t.style = 'None';
    return t;
  }

  function writeSheet(wb, sheet, si, ctx) {
    const st = ctx.styles;
    const parts = OX.Utf8.builder();
    parts.push(XML_HEAD + '<worksheet xmlns="' + NS_MAIN + '" xmlns:r="' + NS_R + '">');
    const tab = hexColor(sheet.tabColor);
    const fitPr = !!(sheet.pageSetup && sheet.pageSetup.fitToPage);
    if (tab || fitPr) parts.push('<sheetPr>' + (tab ? '<tabColor rgb="FF' + tab + '"/>' : '') + (fitPr ? '<pageSetUpPr fitToPage="1"/>' : '') + '</sheetPr>');
    const ext = sheet.formattedExtent ? sheet.formattedExtent() : { r2: -1, c2: -1 };
    let r2 = ext.r2, c2 = ext.c2;
    sheet.spillMap.forEach(function (a, k) { r2 = Math.max(r2, OX.keyRow(k)); c2 = Math.max(c2, OX.keyCol(k)); });
    parts.push('<dimension ref="' + (r2 < 0 ? 'A1' : 'A1:' + OX.addr(Math.max(0, r2), Math.max(0, c2))) + '"/>');
    // view
    let sv = '<sheetView';
    if (sheet.showGrid === false) sv += ' showGridLines="0"';
    if (si === (wb.activeSheet || 0)) sv += ' tabSelected="1"';
    if (sheet.zoom && sheet.zoom !== 1) sv += ' zoomScale="' + Math.max(10, Math.min(400, Math.round(sheet.zoom * 100))) + '"';
    sv += ' workbookViewId="0"';
    const fr = sheet.freezeRows || 0, fc = sheet.freezeCols || 0;
    if (fr || fc) {
      const pane = fr && fc ? 'bottomRight' : fr ? 'bottomLeft' : 'topRight';
      sv += '><pane' + (fc ? ' xSplit="' + fc + '"' : '') + (fr ? ' ySplit="' + fr + '"' : '') + ' topLeftCell="' + OX.addr(fr, fc) + '" activePane="' + pane + '" state="frozen"/>' +
        '<selection pane="' + pane + '"/></sheetView>';
    } else sv += '/>';
    parts.push('<sheetViews>' + sv + '</sheetViews>');
    const defRowPt = pxToPt(sheet.defaultRowHeight || 20);
    parts.push('<sheetFormatPr defaultColWidth="' + pxToWidth(sheet.defaultColWidth || 64) + '" defaultRowHeight="' + defRowPt + '"' + (defRowPt !== 15 ? ' customHeight="1"' : '') + '/>');
    // columns
    const colSet = new Set();
    sheet.colWidths.forEach(function (v, c) { colSet.add(c); });
    sheet.hiddenCols.forEach(function (c) { colSet.add(c); });
    sheet.colStyles.forEach(function (v, c) { colSet.add(c); });
    if (sheet.colLevels) sheet.colLevels.forEach(function (v, c) { colSet.add(c); });
    const cols = Array.from(colSet).filter(function (c) { return c >= 0 && c < OX.MAX_COLS; }).sort(function (a, b) { return a - b; });
    if (cols.length) {
      const items = cols.map(function (c) {
        const cs = sheet.colStyles.get(c);
        return {
          c: c, w: sheet.colWidths.has(c) ? sheet.colWidths.get(c) : null, hidden: sheet.hiddenCols.has(c),
          s: cs ? st.xf(cs, false) : 0, lv: (sheet.colLevels && sheet.colLevels.get(c)) || 0
        };
      });
      let x = '<cols>';
      for (let i = 0; i < items.length;) {
        let j = i;
        while (j + 1 < items.length && items[j + 1].c === items[j].c + 1 && items[j + 1].w === items[i].w && items[j + 1].hidden === items[i].hidden && items[j + 1].s === items[i].s && items[j + 1].lv === items[i].lv) j++;
        const it = items[i];
        const w = pxToWidth(it.w !== null ? it.w : (sheet.defaultColWidth || 64));
        x += '<col min="' + (it.c + 1) + '" max="' + (items[j].c + 1) + '" width="' + w + '"' + (it.s ? ' style="' + it.s + '"' : '') +
          (it.hidden ? ' hidden="1"' : '') + (it.w !== null ? ' customWidth="1"' : '') + (it.lv ? ' outlineLevel="' + it.lv + '"' : '') + '/>';
        i = j + 1;
      }
      parts.push(x + '</cols>');
    }
    // cells grouped by row
    const keys = [];
    sheet.cells.forEach(function (cell, k) { keys.push(k); });
    sheet.spillMap.forEach(function (a, k) { if (!sheet.cells.has(k) || !OX.cellHasContent(sheet.cells.get(k))) keys.push(k); });
    keys.sort(function (a, b) { return a - b; });
    const rowSet = new Set();
    sheet.rowHeights.forEach(function (v, r) { rowSet.add(r); });
    sheet.hiddenRows.forEach(function (r) { rowSet.add(r); });
    if (sheet.filterHidden) sheet.filterHidden.forEach(function (r) { rowSet.add(r); });
    sheet.rowStyles.forEach(function (v, r) { rowSet.add(r); });
    if (sheet.rowLevels) sheet.rowLevels.forEach(function (v, r) { rowSet.add(r); });
    const byRow = new Map();
    let last = -1;
    keys.forEach(function (k) {
      if (k === last) return;
      last = k;
      const r = OX.keyRow(k);
      let arr = byRow.get(r);
      if (!arr) { arr = []; byRow.set(r, arr); rowSet.add(r); }
      arr.push(k);
    });
    const rows = Array.from(rowSet).filter(function (r) { return r >= 0 && r < OX.MAX_ROWS; }).sort(function (a, b) { return a - b; });
    parts.push('<sheetData>');
    rows.forEach(function (r) {
      let rx = '<row r="' + (r + 1) + '"';
      const rs = sheet.rowStyles.get(r);
      if (rs) rx += ' s="' + st.xf(rs, false) + '" customFormat="1"';
      if (sheet.rowHeights.has(r)) rx += ' ht="' + pxToPt(sheet.rowHeights.get(r)) + '"' + (sheet.autoRows && sheet.autoRows.has(r) ? '' : ' customHeight="1"');
      if (sheet.hiddenRows.has(r) || (sheet.filterHidden && sheet.filterHidden.has(r))) rx += ' hidden="1"';
      if (sheet.rowLevels && sheet.rowLevels.get(r)) rx += ' outlineLevel="' + sheet.rowLevels.get(r) + '"';
      const ks = byRow.get(r);
      if (!ks) { parts.push(rx + '/>'); return; }
      const cx = [];
      ks.forEach(function (k) {
        const c = OX.keyCol(k);
        const cell = sheet.cells.get(k);
        const ref = OX.addr(r, c);
        const style = cell && cell.s !== undefined ? cell.s : sheet.styleAt(r, c);
        const s = st.xfCached(style, !!(cell && cell.q));
        const sAttr = s ? ' s="' + s + '"' : '';
        if (cell && cell.f) {
          let ftext;
          const fast = OX.Tables && sheet.tables && sheet.tables.length ? OX.Tables.qualifyForFile(wb, sheet, r, c, cell.f) : cell.f;
          try { ftext = astToXlsx(fast); } catch (e) { ftext = F().toString(fast); }
          const val = cell.arr ? cell.arr[0][0] : cell.val;
          const cv = cellValueXml(val, null);
          let fx;
          if (cell.arr) {
            const R = cell.arr.length, C = cell.arr[0].length;
            fx = '<f t="array" ref="' + OX.rangeAddr(r, c, r + R - 1, c + C - 1) + '">' + esc(ftext) + '</f>';
            ctx.dynamicArrays = true;
          } else fx = '<f>' + esc(ftext) + '</f>';
          cx.push('<c r="' + ref + '"' + sAttr + (cv.t ? ' t="' + cv.t + '"' : '') + (cell.arr ? ' cm="1"' : '') + '>' + fx +
            (cv.v !== null ? '<v>' + escStr(cv.v) + '</v>' : '') + '</c>');
          return;
        }
        let v = cell && cell.v !== undefined ? cell.v : null;
        if (v === null && sheet.spillMap.has(k)) {
          v = sheet.getValue(r, c);
          if (v === null) v = undefined;
        }
        const cv = cellValueXml(v === undefined ? null : v, ctx.sst);
        if (cv.v === null) { if (s || v === undefined) cx.push('<c r="' + ref + '"' + sAttr + '/>'); return; }
        cx.push('<c r="' + ref + '"' + sAttr + (cv.t ? ' t="' + cv.t + '"' : '') + '><v>' + escStr(cv.v) + '</v></c>');
      });
      parts.push(rx + '>' + cx.join('') + '</row>');
    });
    parts.push('</sheetData>');
    const extras = OX.XLSXExtras ? OX.XLSXExtras.writeSheet(wb, sheet, si, ctx) : null; // protection, hyperlinks, threaded comments, drawing
    if (extras && extras.protection) parts.push(extras.protection);
    // autofilter
    if (sheet.autoFilter) {
      const af = sheet.autoFilter;
      parts.push(autoFilterXml(af, af.filters));
    }
    if (sheet.merges.length) {
      parts.push('<mergeCells count="' + sheet.merges.length + '">' + sheet.merges.map(function (m) {
        return '<mergeCell ref="' + OX.addr(m.r1, m.c1) + ':' + OX.addr(m.r2, m.c2) + '"/>';
      }).join('') + '</mergeCells>');
    }
    // conditional formatting
    (sheet.condFormats || []).forEach(function (cf) {
      const ranges = cf.ranges || [];
      if (!ranges.length) return;
      const x = cfRuleXml(cf, ranges, st, ctx);
      if (x) parts.push('<conditionalFormatting sqref="' + sqrefStr(ranges) + '">' + x + '</conditionalFormatting>');
    });
    // data validation
    const dvs = (sheet.validations || []).filter(function (v) { return v && v.ranges && v.ranges.length; });
    if (dvs.length) {
      parts.push('<dataValidations count="' + dvs.length + '">' + dvs.map(function (dv) {
        let x = '<dataValidation';
        if (dv.type && dv.type !== 'any') x += ' type="' + dv.type + '"';
        if (dv.errorStyle) x += ' errorStyle="' + dv.errorStyle + '"';
        if (dv.op && dv.type !== 'list' && dv.type !== 'custom') x += ' operator="' + dv.op + '"';
        if (dv.allowBlank !== false) x += ' allowBlank="1"';
        if (dv.showDropdown === false) x += ' showDropDown="1"'; // (sic) attribute means "hide"
        x += ' showInputMessage="1" showErrorMessage="' + (dv.showError === false ? 0 : 1) + '"';
        if (dv.errorTitle) x += ' errorTitle="' + escA(dv.errorTitle) + '"';
        if (dv.error) x += ' error="' + escA(dv.error) + '"';
        if (dv.promptTitle) x += ' promptTitle="' + escA(dv.promptTitle) + '"';
        if (dv.prompt) x += ' prompt="' + escA(dv.prompt) + '"';
        x += ' sqref="' + sqrefStr(dv.ranges) + '">';
        let f1 = dv.f1;
        if (dv.type === 'list' && f1 !== undefined && f1 !== null) {
          f1 = String(f1).replace(/^=/, '');
          let ok = true;
          try { F().parse(f1); } catch (e) { ok = false; }
          if (!ok) f1 = '"' + f1.replace(/"/g, '""') + '"';
        }
        if (f1 !== undefined && f1 !== null && f1 !== '') x += '<formula1>' + esc(textToXlsx(f1)) + '</formula1>';
        if (dv.f2 !== undefined && dv.f2 !== null && dv.f2 !== '') x += '<formula2>' + esc(textToXlsx(dv.f2)) + '</formula2>';
        return x + '</dataValidation>';
      }).join('') + '</dataValidations>');
    }
    if (extras && extras.hyperlinks) parts.push(extras.hyperlinks);
    if (sheet.pageSetup) parts.push(pageSetupXml(sheet.pageSetup));
    else parts.push('<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>');
    // comments
    const notes = [];
    sheet.cells.forEach(function (cell, k) { if (cell.n) notes.push({ r: OX.keyRow(k), c: OX.keyCol(k), text: String(cell.n) }); });
    if (extras) extras.notes.forEach(function (x) { notes.push(x); });
    notes.sort(function (a, b) { return a.r - b.r || a.c - b.c; });
    const rels = extras ? extras.rels.slice() : [];
    if (extras && extras.drawing) parts.push(extras.drawing);
    if (notes.length) {
      const n = ++ctx.commentSeq;
      rels.push({ id: 'rId1', type: REL + 'comments', target: '../comments' + n + '.xml' });
      rels.push({ id: 'rId2', type: REL + 'vmlDrawing', target: '../drawings/vmlDrawing' + n + '.vml' });
      parts.push('<legacyDrawing r:id="rId2"/>');
      ctx.files.push({ name: 'xl/comments' + n + '.xml', data: commentsXml(notes, wb.props && wb.props.author) });
      ctx.files.push({ name: 'xl/drawings/vmlDrawing' + n + '.vml', data: vmlXml(notes, n) });
      ctx.overrides.push(['/xl/comments' + n + '.xml', CT + 'comments+xml']);
      ctx.hasVml = true;
    }
    // tables (ListObjects): tableParts is the last element before extLst
    if (sheet.tables && sheet.tables.length) {
      const ids = sheet.tables.map(function (t) {
        const n = ctx.tableSeq = (ctx.tableSeq || 0) + 1;
        const id = 'rIdTbl' + n;
        rels.push({ id: id, type: REL + 'table', target: '../tables/table' + n + '.xml' });
        ctx.files.push({ name: 'xl/tables/table' + n + '.xml', data: tableXml(wb, sheet, t, n) });
        ctx.overrides.push(['/xl/tables/table' + n + '.xml', CT + 'table+xml']);
        return id;
      });
      parts.push('<tableParts count="' + ids.length + '">' + ids.map(function (id) { return '<tablePart r:id="' + id + '"/>'; }).join('') + '</tableParts>');
    }
    parts.push('</worksheet>');
    return { data: parts.toBytes(), rels: rels };
  }

  function cfRuleXml(cf, ranges, st, ctx) {
    const prio = ++ctx.cfPriority;
    const tl = OX.addr(ranges[0].r1, ranges[0].c1);
    const dxf = function () { return ' dxfId="' + st.dxf(cf.style || {}) + '"'; };
    const fx = function (t) { return '<formula>' + esc(textToXlsx(t)) + '</formula>'; };
    const stop = cf.stopIfTrue ? ' stopIfTrue="1"' : '';
    const cfvoXml = function (list) {
      return list.map(function (v) { return '<cfvo type="' + (v.type || 'min') + '"' + (v.val !== undefined && v.val !== null && v.val !== '' ? ' val="' + escA(v.val) + '"' : '') + '/>'; }).join('');
    };
    switch (cf.type) {
      case 'cellIs': {
        let x = '<cfRule type="cellIs"' + dxf() + ' priority="' + prio + '"' + stop + ' operator="' + (cf.op || 'equal') + '">' + fx(cf.f1);
        if (cf.op === 'between' || cf.op === 'notBetween') x += fx(cf.f2);
        return x + '</cfRule>';
      }
      case 'expression':
        return '<cfRule type="expression"' + dxf() + ' priority="' + prio + '"' + stop + '>' + fx(cf.f1) + '</cfRule>';
      case 'containsText': {
        const t = String(cf.text || '');
        return '<cfRule type="containsText"' + dxf() + ' priority="' + prio + '"' + stop + ' operator="containsText" text="' + escA(t) + '">' +
          fx('NOT(ISERROR(SEARCH("' + t.replace(/"/g, '""') + '",' + tl + ')))') + '</cfRule>';
      }
      case 'duplicate': return '<cfRule type="duplicateValues"' + dxf() + ' priority="' + prio + '"' + stop + '/>';
      case 'unique': return '<cfRule type="uniqueValues"' + dxf() + ' priority="' + prio + '"' + stop + '/>';
      case 'blanks': return '<cfRule type="containsBlanks"' + dxf() + ' priority="' + prio + '"' + stop + '>' + fx('LEN(TRIM(' + tl + '))=0') + '</cfRule>';
      case 'notBlanks': return '<cfRule type="notContainsBlanks"' + dxf() + ' priority="' + prio + '"' + stop + '>' + fx('LEN(TRIM(' + tl + '))>0') + '</cfRule>';
      case 'top10':
        return '<cfRule type="top10"' + dxf() + ' priority="' + prio + '"' + stop + (cf.percent ? ' percent="1"' : '') + (cf.bottom ? ' bottom="1"' : '') +
          ' rank="' + (cf.rank || 10) + '"/>';
      case 'aboveAverage':
        return '<cfRule type="aboveAverage"' + dxf() + ' priority="' + prio + '"' + stop + (cf.below ? ' aboveAverage="0"' : '') + '/>';
      case 'colorScale': {
        const colors = (cf.colors || []).map(hexColor).filter(Boolean);
        if (colors.length < 2) return '';
        const cfvo = cf.cfvo && cf.cfvo.length === colors.length ? cf.cfvo :
          (colors.length === 2 ? [{ type: 'min' }, { type: 'max' }] : [{ type: 'min' }, { type: 'percentile', val: 50 }, { type: 'max' }]);
        return '<cfRule type="colorScale" priority="' + prio + '"><colorScale>' + cfvoXml(cfvo) +
          colors.map(function (c) { return '<color rgb="FF' + c + '"/>'; }).join('') + '</colorScale></cfRule>';
      }
      case 'dataBar': {
        const color = hexColor(cf.color) || '638EC6';
        const cfvo = cf.cfvo && cf.cfvo.length === 2 ? cf.cfvo : [{ type: 'min' }, { type: 'max' }];
        return '<cfRule type="dataBar" priority="' + prio + '"><dataBar>' + cfvoXml(cfvo) + '<color rgb="FF' + color + '"/></dataBar></cfRule>';
      }
    }
    return '';
  }

  function commentsXml(notes, author) {
    const authors = [author || 'Author'];
    notes.forEach(function (n) { if (n.author && authors.indexOf(n.author) < 0) authors.push(n.author); });
    let x = XML_HEAD + '<comments xmlns="' + NS_MAIN + '"><authors>' + authors.map(function (a) { return '<author>' + escStr(a) + '</author>'; }).join('') + '</authors><commentList>';
    notes.forEach(function (n) {
      x += '<comment ref="' + OX.addr(n.r, n.c) + '" authorId="' + (n.author ? authors.indexOf(n.author) : 0) + '"><text><r><rPr><sz val="9"/><rFont val="Tahoma"/><family val="2"/></rPr>' + tEl(n.text) + '</r></text></comment>';
    });
    return x + '</commentList></comments>';
  }
  function vmlXml(notes, n) {
    let x = '<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel">\n' +
      '<o:shapelayout v:ext="edit"><o:idmap v:ext="edit" data="' + n + '"/></o:shapelayout>\n' +
      '<v:shapetype id="_x0000_t202" coordsize="21600,21600" o:spt="202" path="m,l,21600r21600,l21600,xe"><v:stroke joinstyle="miter"/>' +
      '<v:path gradientshapeok="t" o:connecttype="rect"/></v:shapetype>\n';
    notes.forEach(function (nt, i) {
      x += '<v:shape id="_x0000_s' + (n * 1024 + i + 1) + '" type="#_x0000_t202" style="position:absolute;margin-left:59.25pt;margin-top:1.5pt;width:108pt;height:59.25pt;z-index:' + (i + 1) +
        ';visibility:hidden" fillcolor="#ffffe1" o:insetmode="auto"><v:fill color2="#ffffe1"/><v:shadow on="t" color="black" obscured="t"/>' +
        '<v:path o:connecttype="none"/><v:textbox style="mso-direction-alt:auto"><div style="text-align:left"></div></v:textbox>' +
        '<x:ClientData ObjectType="Note"><x:MoveWithCells/><x:SizeWithCells/><x:Anchor>' + (nt.c + 1) + ', 15, ' + Math.max(0, nt.r - 1) + ', 2, ' + (nt.c + 3) + ', 15, ' + (nt.r + 3) +
        ', 16</x:Anchor><x:AutoFill>False</x:AutoFill><x:Row>' + nt.r + '</x:Row><x:Column>' + nt.c + '</x:Column></x:ClientData></v:shape>\n';
    });
    return x + '</xml>';
  }

  function relsXml(rels) {
    return XML_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + rels.map(function (r) {
      return '<Relationship Id="' + r.id + '" Type="' + r.type + '" Target="' + escA(r.target) + '"' + (r.external ? ' TargetMode="External"' : '') + '/>';
    }).join('') + '</Relationships>';
  }

  function isoNow() { return new Date().toISOString().replace(/\.\d+Z$/, 'Z'); }

  /** Workbook -> .xlsx bytes. opts: {level: deflate level 0-9} */
  function write(wb, opts) {
    opts = opts || {};
    const enc = function (s) { return OX.Utf8.encode(s); };
    const styles = new StyleTable();
    const sstMap = new Map(), sstList = [];
    let sstCount = 0;
    const ctx = {
      styles: styles, files: [], overrides: [], commentSeq: 0, cfPriority: 0, dynamicArrays: false, hasVml: false,
      sst: function (s) { sstCount++; let i = sstMap.get(s); if (i === undefined) { i = sstList.length; sstList.push(s); sstMap.set(s, i); } return i; }
    };
    const sheetFiles = [];
    wb.sheets.forEach(function (sh, i) {
      const res = writeSheet(wb, sh, i, ctx);
      sheetFiles.push({ name: 'xl/worksheets/sheet' + (i + 1) + '.xml', data: res.data });
      if (res.rels.length) sheetFiles.push({ name: 'xl/worksheets/_rels/sheet' + (i + 1) + '.xml.rels', data: relsXml(res.rels) });
    });
    // workbook
    let wx = XML_HEAD + '<workbook xmlns="' + NS_MAIN + '" xmlns:r="' + NS_R + '"><workbookPr/>';
    if (OX.XLSXExtras) wx += OX.XLSXExtras.writeWorkbook(wb, ctx); // workbookProtection (+ persons part)
    wx += '<bookViews><workbookView xWindow="0" yWindow="0" windowWidth="28800" windowHeight="16000"' + (wb.activeSheet ? ' activeTab="' + wb.activeSheet + '"' : '') + '/></bookViews><sheets>';
    wb.sheets.forEach(function (sh, i) {
      wx += '<sheet name="' + escA(sh.name) + '" sheetId="' + (i + 1) + '"' + (sh.hidden ? ' state="hidden"' : '') + ' r:id="rId' + (i + 1) + '"/>';
    });
    wx += '</sheets>';
    const names = [];
    wb.names.forEach(function (def) {
      const idx = def.sheet ? wb.sheets.findIndex(function (s) { return s.name.toLowerCase() === String(def.sheet).toLowerCase(); }) : -1;
      const qualify = def.sheet || (wb.sheets[0] && wb.sheets[0].name);
      let text;
      try { text = astToXlsx(def.ast, qualify); } catch (e) { return; }
      names.push('<definedName name="' + escA(def.name) + '"' + (idx >= 0 ? ' localSheetId="' + idx + '"' : '') + '>' + esc(text) + '</definedName>');
    });
    wb.sheets.forEach(function (sh, i) { printNamesXml(sh, i).forEach(function (x) { names.push(x); }); });
    wb.sheets.forEach(function (sh, i) {
      if (sh.autoFilter) {
        const af = sh.autoFilter;
        names.push('<definedName name="_xlnm._FilterDatabase" localSheetId="' + i + '" hidden="1">' +
          esc(OX.quoteSheetName(sh.name) + '!$' + OX.colToName(af.c1) + '$' + (af.r1 + 1) + ':$' + OX.colToName(af.c2) + '$' + (af.r2 + 1)) + '</definedName>');
      }
    });
    if (names.length) wx += '<definedNames>' + names.join('') + '</definedNames>';
    wx += '<calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>';
    const wbRels = wb.sheets.map(function (sh, i) { return { id: 'rId' + (i + 1), type: REL + 'worksheet', target: 'worksheets/sheet' + (i + 1) + '.xml' }; });
    (ctx.wbRels || []).forEach(function (r) { wbRels.push(r); });
    let rid = wb.sheets.length;
    wbRels.push({ id: 'rId' + (++rid), type: REL + 'styles', target: 'styles.xml' });
    wbRels.push({ id: 'rId' + (++rid), type: REL + 'sharedStrings', target: 'sharedStrings.xml' });
    if (ctx.dynamicArrays) wbRels.push({ id: 'rId' + (++rid), type: REL + 'sheetMetadata', target: 'metadata.xml' });
    // shared strings
    const sparts = OX.Utf8.builder();
    sparts.push(XML_HEAD + '<sst xmlns="' + NS_MAIN + '" count="' + sstCount + '" uniqueCount="' + sstList.length + '">');
    sstList.forEach(function (s) { sparts.push('<si>' + tEl(s) + '</si>'); });
    sparts.push('</sst>');
    // content types
    let ct = XML_HEAD + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
      (ctx.hasVml ? '<Default Extension="vml" ContentType="application/vnd.openxmlformats-officedocument.vmlDrawing"/>' : '') +
      '<Override PartName="/xl/workbook.xml" ContentType="' + CT + 'sheet.main+xml"/>';
    wb.sheets.forEach(function (sh, i) { ct += '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="' + CT + 'worksheet+xml"/>'; });
    ct += '<Override PartName="/xl/styles.xml" ContentType="' + CT + 'styles+xml"/>' +
      '<Override PartName="/xl/sharedStrings.xml" ContentType="' + CT + 'sharedStrings+xml"/>';
    if (ctx.dynamicArrays) ct += '<Override PartName="/xl/metadata.xml" ContentType="' + CT + 'sheetMetadata+xml"/>';
    ctx.overrides.forEach(function (o) { ct += '<Override PartName="' + o[0] + '" ContentType="' + o[1] + '"/>'; });
    ct += '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
      '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>';
    const props = wb.props || {};
    const now = isoNow();
    const core = XML_HEAD + '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" ' +
      'xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
      (props.title ? '<dc:title>' + escStr(props.title) + '</dc:title>' : '') + (props.author ? '<dc:creator>' + escStr(props.author) + '</dc:creator>' : '') +
      '<dcterms:created xsi:type="dcterms:W3CDTF">' + (props.created || now) + '</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">' + now + '</dcterms:modified></cp:coreProperties>';
    const app = XML_HEAD + '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">' +
      '<Application>Kanakku</Application><DocSecurity>0</DocSecurity><ScaleCrop>false</ScaleCrop>' +
      '<HeadingPairs><vt:vector size="2" baseType="variant"><vt:variant><vt:lpstr>Worksheets</vt:lpstr></vt:variant><vt:variant><vt:i4>' + wb.sheets.length + '</vt:i4></vt:variant></vt:vector></HeadingPairs>' +
      '<TitlesOfParts><vt:vector size="' + wb.sheets.length + '" baseType="lpstr">' + wb.sheets.map(function (s) { return '<vt:lpstr>' + escStr(s.name) + '</vt:lpstr>'; }).join('') + '</vt:vector></TitlesOfParts>' +
      '<AppVersion>16.0300</AppVersion></Properties>';
    const rootRels = relsXml([
      { id: 'rId1', type: REL + 'officeDocument', target: 'xl/workbook.xml' },
      { id: 'rId2', type: 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties', target: 'docProps/core.xml' },
      { id: 'rId3', type: REL + 'extended-properties', target: 'docProps/app.xml' }
    ]);
    const files = [
      { name: '[Content_Types].xml', data: ct },
      { name: '_rels/.rels', data: rootRels },
      { name: 'docProps/app.xml', data: app },
      { name: 'docProps/core.xml', data: core },
      { name: 'xl/workbook.xml', data: wx },
      { name: 'xl/_rels/workbook.xml.rels', data: relsXml(wbRels) },
      { name: 'xl/styles.xml', data: styles.toXml() },
      { name: 'xl/sharedStrings.xml', data: sparts.toBytes() }
    ].concat(sheetFiles, ctx.files);
    if (ctx.dynamicArrays) {
      files.push({
        name: 'xl/metadata.xml', data: XML_HEAD + '<metadata xmlns="' + NS_MAIN + '" xmlns:xda="http://schemas.microsoft.com/office/spreadsheetml/2017/dynamicarray">' +
          '<metadataTypes count="1"><metadataType name="XLDAPR" minSupportedVersion="120000" copy="1" pasteAll="1" pasteValues="1" merge="1" splitFirst="1" rowColShift="1" clearFormats="1" clearComments="1" assign="1" coerce="1" cellMeta="1"/></metadataTypes>' +
          '<futureMetadata name="XLDAPR" count="1"><bk><extLst><ext uri="{bdbb8cdc-fa1e-496e-a857-3c3f30c029c3}"><xda:dynamicArrayProperties fDynamic="1" fCollapsed="0"/></ext></extLst></bk></futureMetadata>' +
          '<cellMetadata count="1"><bk><rc t="1" v="0"/></bk></cellMetadata></metadata>'
      });
    }
    return OX.Zip.write(files.map(function (f) { return { name: f.name, data: typeof f.data === 'string' ? enc(f.data) : f.data }; }), { level: opts.level === undefined ? 6 : opts.level });
  }

  // =====================================================================================
  // READ
  // =====================================================================================
  /** Normalise a part to UTF-8 bytes (UTF-16 parts are re-encoded in chunks). */
  function utf8Bytes(b) {
    const le = b.length >= 2 && b[0] === 0xFF && b[1] === 0xFE, be = b.length >= 2 && b[0] === 0xFE && b[1] === 0xFF;
    if (!le && !be) return b;
    const out = OX.Utf8.builder();
    for (let p = 2; p < b.length; p += 16384) {
      const e = Math.min(b.length - 1, p + 16384);
      const codes = [];
      for (let i = p; i < e; i += 2) codes.push(le ? b[i] | (b[i + 1] << 8) : (b[i] << 8) | b[i + 1]);
      out.push(String.fromCharCode.apply(null, codes));
    }
    return out.toBytes();
  }
  function dirOf(p) { const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i + 1); }
  function resolvePath(base, target) {
    if (/^[a-z]+:/i.test(target)) return null;
    let path = target[0] === '/' ? target.slice(1) : dirOf(base) + target;
    const out = [];
    path.split('/').forEach(function (seg) { if (seg === '..') out.pop(); else if (seg !== '.' && seg !== '') out.push(seg); });
    return out.join('/');
  }

  function Package(files) {
    this.files = files;
    this.lower = {};
    for (const k in files) this.lower[k.toLowerCase().replace(/\\/g, '/')] = k;
  }
  /** Resolve a part name (exact, then case-insensitive) without touching lazy entry getters. */
  Package.prototype.key = function (path) {
    if (!path) return null;
    path = path.replace(/^\//, '');
    if (Object.prototype.hasOwnProperty.call(this.files, path)) return path;
    return this.lower[path.toLowerCase()] || null;
  };
  Package.prototype.has = function (path) { return this.key(path) !== null; };
  /** Part bytes (lazy entries are inflated exactly once per call; callers read each part once). */
  Package.prototype.get = function (path) {
    const k = this.key(path);
    if (k === null) return null;
    const b = this.files[k];
    return b || null;
  };
  Package.prototype.xml = function (path, opts) { const b = this.get(path); return b ? parseXmlBytes(utf8Bytes(b), opts) : null; };
  Package.prototype.rels = function (part) {
    const relPath = dirOf(part) + '_rels/' + part.slice(dirOf(part).length) + '.rels';
    const doc = this.xml(relPath);
    const out = [];
    if (!doc) return out;
    const root = kid(doc, 'Relationships');
    kids(root, 'Relationship').forEach(function (r) {
      const ext = at(r, 'TargetMode') === 'External';
      out.push({ id: at(r, 'Id'), type: at(r, 'Type') || '', target: ext ? null : resolvePath(part, at(r, 'Target') || ''), external: ext, raw: at(r, 'Target') || '' });
    });
    return out;
  };
  function relOfType(rels, suffix) { return rels.find(function (r) { return r.type.toLowerCase().endsWith('/' + suffix.toLowerCase()); }) || null; }

  // ---- colors ----
  // Windows integer HLS model (HLSMAX = 240), as used by Excel to apply theme tints.
  const HLSMAX = 240, RGBMAX = 255;
  const idiv = function (a, b) { return Math.floor(a / b); };
  function rgbToHls(R, G, B) {
    const mx = Math.max(R, G, B), mn = Math.min(R, G, B);
    const L = idiv((mx + mn) * HLSMAX + RGBMAX, 2 * RGBMAX);
    if (mx === mn) return [idiv(HLSMAX * 2, 3), L, 0];
    const S = L <= HLSMAX / 2 ? idiv((mx - mn) * HLSMAX + idiv(mx + mn, 2), mx + mn)
      : idiv((mx - mn) * HLSMAX + idiv(2 * RGBMAX - mx - mn, 2), 2 * RGBMAX - mx - mn);
    const d = function (x) { return idiv((mx - x) * (HLSMAX / 6) + idiv(mx - mn, 2), mx - mn); };
    let H;
    if (R === mx) H = d(B) - d(G); else if (G === mx) H = HLSMAX / 3 + d(R) - d(B); else H = 2 * HLSMAX / 3 + d(G) - d(R);
    if (H < 0) H += HLSMAX; if (H > HLSMAX) H -= HLSMAX;
    return [H, L, S];
  }
  function hueToRgb(n1, n2, h) {
    if (h < 0) h += HLSMAX; if (h > HLSMAX) h -= HLSMAX;
    if (h < HLSMAX / 6) return n1 + idiv((n2 - n1) * h + HLSMAX / 12, HLSMAX / 6);
    if (h < HLSMAX / 2) return n2;
    if (h < HLSMAX * 2 / 3) return n1 + idiv((n2 - n1) * (HLSMAX * 2 / 3 - h) + HLSMAX / 12, HLSMAX / 6);
    return n1;
  }
  function hlsToRgb(H, L, S) {
    if (S === 0) { const v = idiv(L * RGBMAX + HLSMAX / 2, HLSMAX); return [v, v, v]; }
    const m2 = L <= HLSMAX / 2 ? idiv(L * (HLSMAX + S) + HLSMAX / 2, HLSMAX) : L + S - idiv(L * S + HLSMAX / 2, HLSMAX);
    const m1 = 2 * L - m2;
    const c = function (h) { return Math.max(0, Math.min(255, idiv(hueToRgb(m1, m2, h) * RGBMAX + HLSMAX / 2, HLSMAX))); };
    return [c(H + HLSMAX / 3), c(H), c(H - HLSMAX / 3)];
  }
  function applyTint(hex, tint) {
    if (!tint) return hex;
    const hls = rgbToHls(parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16));
    let l = hls[1];
    l = tint < 0 ? l * (1 + tint) : l * (1 - tint) + (HLSMAX - HLSMAX * (1 - tint));
    const rgb = hlsToRgb(hls[0], Math.max(0, Math.min(HLSMAX, Math.floor(l + 1e-6))), hls[2]);
    return '#' + rgb.map(function (x) { return ('0' + x.toString(16)).slice(-2); }).join('').toUpperCase();
  }
  function readColor(node, theme) {
    if (!node) return null;
    if (truthy(at(node, 'auto'), false)) return null;
    let hex = null;
    const rgb = at(node, 'rgb');
    if (rgb) { const h = hexColor(rgb.length === 8 ? rgb.slice(2) : rgb); hex = h ? '#' + h : null; }
    else if (at(node, 'theme') !== undefined) {
      const t = +at(node, 'theme');
      const map = [1, 0, 3, 2];
      const idx = t < 4 ? map[t] : t;
      hex = theme[idx] || null;
    } else if (at(node, 'indexed') !== undefined) {
      const i = +at(node, 'indexed');
      hex = i === 64 ? null : INDEXED[i] || null;
    }
    if (hex && at(node, 'tint')) hex = applyTint(hex, parseFloat(at(node, 'tint')));
    return hex;
  }
  function readTheme(doc) {
    const theme = DEFAULT_THEME.slice();
    if (!doc) return theme;
    let scheme = null;
    (function find(n) { if (scheme) return; if (n.n === 'clrScheme') { scheme = n; return; } n.c.forEach(find); })(doc);
    if (!scheme) return theme;
    const order = ['dk1', 'lt1', 'dk2', 'lt2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'];
    order.forEach(function (nm, i) {
      const el = kid(scheme, nm);
      if (!el || !el.c.length) return;
      const c = el.c[0];
      const v = c.n === 'sysClr' ? at(c, 'lastClr') : at(c, 'val');
      const h = hexColor(v || '');
      if (h) theme[i] = '#' + h;
    });
    return theme;
  }

  // ---- styles ----
  const BORDER_MAP = { thin: 'thin', medium: 'medium', thick: 'thick', dashed: 'dashed', dotted: 'dotted', double: 'double', hair: 'hair',
    mediumDashed: 'dashed', dashDot: 'dashed', mediumDashDot: 'dashed', dashDotDot: 'dotted', mediumDashDotDot: 'dotted', slantDashDot: 'dashed' };
  const HA = { left: 'left', center: 'center', right: 'right', justify: 'justify', centerContinuous: 'center', distributed: 'justify', fill: 'left' };
  const VA = { top: 'top', center: 'middle', bottom: 'bottom', justify: 'middle', distributed: 'middle' };

  function readStyles(doc, theme) {
    const res = { xfs: [], quote: [], dxfs: [], fmts: builtinFormats(), defFont: { name: 'Calibri', sz: 11 } };
    const root = doc && kid(doc, 'styleSheet');
    if (!root) return res;
    kids(kid(root, 'numFmts'), 'numFmt').forEach(function (n) { res.fmts[+at(n, 'numFmtId')] = at(n, 'formatCode') || 'General'; });
    const readFont = function (f) {
      const o = {};
      if (!f) return o;
      if (boolEl(kid(f, 'b'))) o.b = true;
      if (boolEl(kid(f, 'i'))) o.i = true;
      if (boolEl(kid(f, 'strike'))) o.st = true;
      const u = kid(f, 'u');
      if (u && at(u, 'val') !== 'none') o.u = true;
      const sz = kid(f, 'sz'); if (sz) o.sz = parseFloat(at(sz, 'val'));
      const nm = kid(f, 'name') || kid(f, 'rFont'); if (nm) o.font = at(nm, 'val');
      const c = readColor(kid(f, 'color'), theme); if (c) o.color = c;
      return o;
    };
    const fonts = kids(kid(root, 'fonts'), 'font').map(readFont);
    if (fonts[0]) res.defFont = { name: fonts[0].font || 'Calibri', sz: fonts[0].sz || 11 };
    const readFill = function (f, dxf) {
      if (!f) return null;
      const p = kid(f, 'patternFill');
      if (p) {
        const type = at(p, 'patternType');
        const fg = readColor(kid(p, 'fgColor'), theme), bg = readColor(kid(p, 'bgColor'), theme);
        if (dxf) return (type === undefined || type === 'solid') ? (bg || fg) : (fg || bg);
        if (!type || type === 'none') return null;
        if (type === 'solid') return fg || bg;
        if (type === 'gray125' || type === 'gray0625') return null;
        return fg || null;
      }
      const g = kid(f, 'gradientFill');
      if (g) { const s = kid(g, 'stop'); if (s) return readColor(kid(s, 'color'), theme); }
      return null;
    };
    const fills = kids(kid(root, 'fills'), 'fill').map(function (f) { return readFill(f, false); });
    const readBorder = function (b) {
      const o = {};
      if (!b) return o;
      [['left', 'bl'], ['start', 'bl'], ['right', 'br'], ['end', 'br'], ['top', 'bt'], ['bottom', 'bb']].forEach(function (p) {
        const e = kid(b, p[0]);
        if (!e || o[p[1]]) return;
        const s = at(e, 'style');
        if (!s || s === 'none') return;
        o[p[1]] = { s: BORDER_MAP[s] || 'thin', c: readColor(kid(e, 'color'), theme) || '#000000' };
      });
      return o;
    };
    const borders = kids(kid(root, 'borders'), 'border').map(readBorder);
    const def = res.defFont;
    kids(kid(root, 'cellXfs'), 'xf').forEach(function (x) {
      const s = {};
      const f = fonts[+at(x, 'fontId') || 0] || {};
      if (f.b) s.b = true; if (f.i) s.i = true; if (f.u) s.u = true; if (f.st) s.st = true;
      if (f.font && f.font !== def.name) s.font = f.font;
      if (f.sz && f.sz !== def.sz) s.sz = f.sz;
      if (f.color && f.color !== '#000000') s.color = f.color;
      const fill = fills[+at(x, 'fillId') || 0];
      if (fill) s.fill = fill;
      const b = borders[+at(x, 'borderId') || 0] || {};
      for (const k in b) s[k] = b[k];
      const nf = res.fmts[+at(x, 'numFmtId') || 0];
      if (nf && nf !== 'General') s.nf = nf;
      const al = kid(x, 'alignment');
      if (al) {
        const h = HA[at(al, 'horizontal')]; if (h) s.ha = h;
        const v = VA[at(al, 'vertical')]; if (v) s.va = v;
        if (truthy(at(al, 'wrapText'), false)) s.wrap = true;
        const ind = +at(al, 'indent'); if (ind) s.ind = ind;
        const rot = +at(al, 'textRotation');
        if (rot) s.rot = rot === 255 ? 255 : rot > 90 ? -(rot - 90) : rot;
      }
      if (OX.XLSXExtras) OX.XLSXExtras.readStyleProtection(x, s);
      res.xfs.push(OX.Style.intern(s));
      res.quote.push(truthy(at(x, 'quotePrefix'), false));
    });
    kids(kid(root, 'dxfs'), 'dxf').forEach(function (d) {
      const s = {};
      const f = readFont(kid(d, 'font'));
      ['b', 'i', 'u', 'st', 'color'].forEach(function (k) { if (f[k]) s[k] = f[k]; });
      const fill = readFill(kid(d, 'fill'), true); if (fill) s.fill = fill;
      const nf = kid(d, 'numFmt'); if (nf && at(nf, 'formatCode')) s.nf = at(nf, 'formatCode');
      const b = readBorder(kid(d, 'border'));
      for (const k in b) s[k] = b[k];
      res.dxfs.push(s);
    });
    return res;
  }

  function isoToSerial(s) {
    const m = /^(?:(\d{4})-(\d{2})-(\d{2}))?(?:[T ]?(\d{2}):(\d{2})(?::(\d{2}(?:\.\d+)?))?)?/.exec(String(s).trim());
    if (!m || (!m[1] && !m[4])) return null;
    let v = 0;
    if (m[1]) v = OX.dateToSerial(+m[1], +m[2], +m[3]);
    if (m[4]) v += OX.timeToSerial(+m[4], +m[5], m[6] ? parseFloat(m[6]) : 0);
    return v;
  }

  function readSheet(wb, sheet, pkg, part, ctx) {
    const styles = ctx.styles;
    const warn = ctx.warn;
    const F_ = F();
    const shared = {};
    const arrays = [];
    const hiddenRowList = [];
    let ws = null, headerDone = false, rowIdx = -1, hasColStyles = false;
    // sheet-level settings that precede <sheetData> (complete by the time the first row streams in)
    const header = function () {
      if (headerDone) return;
      headerDone = true;
      const pr = kid(ws, 'sheetPr');
      if (pr) { const tc = readColor(kid(pr, 'tabColor'), ctx.theme); if (tc) sheet.tabColor = tc; }
      const view = kid(kid(ws, 'sheetViews'), 'sheetView');
      if (view) {
        if (at(view, 'showGridLines') !== undefined && !truthy(at(view, 'showGridLines'), true)) sheet.showGrid = false;
        const z = +at(view, 'zoomScale'); if (z && z !== 100) sheet.zoom = z / 100;
        const pane = kid(view, 'pane');
        if (pane && /^frozen/.test(at(pane, 'state') || '')) {
          sheet.freezeRows = Math.round(+at(pane, 'ySplit') || 0);
          sheet.freezeCols = Math.round(+at(pane, 'xSplit') || 0);
        }
      }
      const fmt = kid(ws, 'sheetFormatPr');
      sheet.defaultColWidth = 64;
      sheet.defaultRowHeight = 20;
      if (fmt) {
        if (at(fmt, 'defaultColWidth')) sheet.defaultColWidth = widthToPx(parseFloat(at(fmt, 'defaultColWidth')));
        else if (at(fmt, 'baseColWidth')) sheet.defaultColWidth = Math.ceil((parseFloat(at(fmt, 'baseColWidth')) * 7 + 5) / 8) * 8;
        if (at(fmt, 'defaultRowHeight')) sheet.defaultRowHeight = ptToPx(parseFloat(at(fmt, 'defaultRowHeight'))) || 20;
      }
      kids(kid(ws, 'cols'), 'col').forEach(function (col) {
        const mn = Math.max(1, +at(col, 'min') || 1), mx = Math.min(OX.MAX_COLS, +at(col, 'max') || mn);
        const w = at(col, 'width') !== undefined ? parseFloat(at(col, 'width')) : null;
        const px = w !== null ? widthToPx(w) : null;
        const hidden = truthy(at(col, 'hidden'), false);
        const st = at(col, 'style') !== undefined ? styles.xfs[+at(col, 'style')] : null;
        const setWidth = px !== null && (truthy(at(col, 'customWidth'), false) || px !== sheet.defaultColWidth) && !(hidden && px === 0);
        for (let c = mn - 1; c <= mx - 1; c++) {
          if (setWidth) sheet.colWidths.set(c, px);
          if (hidden) sheet.hiddenCols.add(c);
          if (st) sheet.colStyles.set(c, st);
          if (+at(col, 'outlineLevel') > 0) sheet.colLevels.set(c, Math.min(7, +at(col, 'outlineLevel')));
        }
      });
      hasColStyles = sheet.colStyles.size > 0;
    };
    const onRow = function (row) {
      header();
      rowIdx = at(row, 'r') ? (+at(row, 'r') - 1) : rowIdx + 1;
      const r = rowIdx;
      if (r < 0 || r >= OX.MAX_ROWS) return;
      if (at(row, 'ht') !== undefined) {
        const px = ptToPx(parseFloat(at(row, 'ht')));
        const custom = truthy(at(row, 'customHeight'), false);
        if (custom || px !== sheet.defaultRowHeight) sheet.rowHeights.set(r, px);
        // a height Excel worked out from the content (no customHeight) keeps following it
        if (!custom && px !== sheet.defaultRowHeight) sheet.autoRows.add(r);
      }
      if (truthy(at(row, 'hidden'), false)) hiddenRowList.push(r);
      if (+at(row, 'outlineLevel') > 0) sheet.rowLevels.set(r, Math.min(7, +at(row, 'outlineLevel')));
      let rowStyle = null;
      if (truthy(at(row, 'customFormat'), false) && at(row, 's') !== undefined) {
        rowStyle = styles.xfs[+at(row, 's')];
        if (rowStyle) sheet.rowStyles.set(r, rowStyle);
      }
      let colIdx = -1;
      const cs = row.c;
      for (let i = 0; i < cs.length; i++) {
        const ce = cs[i];
        if (ce.n !== 'c') continue;
        const ca = ce.a;
        const ref = ca.r;
        let c;
        if (ref) { const p = OX.parseAddr(ref); if (!p) continue; c = p.c; } else c = colIdx + 1;
        colIdx = c;
        const sIdx = ca.s !== undefined ? +ca.s : 0;
        const style = styles.xfs[sIdx] || null;
        const t = ca.t || 'n';
        let vEl = null, fEl = null, isEl = null;
        for (let k = 0; k < ce.c.length; k++) { const x = ce.c[k]; if (x.n === 'v') vEl = x; else if (x.n === 'f') fEl = x; else if (x.n === 'is') isEl = x; }
        let v = null;
        if (t === 'n') { if (vEl && vEl.t !== '') { v = +vEl.t; if (isNaN(v)) v = parseFloat(vEl.t); if (isNaN(v)) v = null; } }
        else if (t === 's') { if (vEl) { const s = ctx.sst[+vEl.t]; v = s === undefined ? '' : s; } }
        else if (t === 'inlineStr') v = textOf(isEl);
        else if (t === 'str') v = vEl ? unescX(vEl.t) : (fEl ? null : '');
        else if (t === 'b') v = vEl ? (vEl.t.trim() === '1' || vEl.t.trim().toLowerCase() === 'true') : null;
        else if (t === 'e') v = vEl ? OX.err(vEl.t.trim()) : null;
        else if (t === 'd') { if (vEl) { v = isoToSerial(vEl.t); if (v === null) v = vEl.t; } }
        const cell = {};
        let effStyle = style;
        if (t === 'd' && typeof v === 'number' && !(style && style.nf && OX.NumFmt.isDateFormat(style.nf))) {
          effStyle = OX.Style.merge(style, { nf: v % 1 ? (v < 1 ? 'h:mm:ss' : 'yyyy-mm-dd h:mm:ss') : 'yyyy-mm-dd' });
        } else if (ctx.date1904 && typeof v === 'number' && t === 'n' && style && style.nf && ctx.isDate(style.nf)) {
          v += 1462; // 1904 serial -> 1900 serial (time-only formats are excluded by ctx.isDate)
        }
        if (effStyle) cell.s = effStyle;
        else if (rowStyle || (hasColStyles && sheet.colStyles.has(c))) cell.s = null; // explicit "General" overrides row/col style
        if (styles.quote[sIdx] && typeof v === 'string') cell.q = true;
        let ast = null;
        if (fEl && fEl.a.t !== 'dataTable') {
          const ft = fEl.a.t || 'normal';
          const text = fEl.t;
          try {
            if (ft === 'shared') {
              const si = fEl.a.si;
              if (text && text.trim() !== '') { ast = xlsxToAst(text); shared[si] = { ast: ast, r: r, c: c }; }
              else if (shared[si]) ast = F_.translate(shared[si].ast, r - shared[si].r, c - shared[si].c);
            } else if (text && text.trim() !== '') {
              ast = xlsxToAst(text);
              if (ft === 'array' && fEl.a.ref) { const rg = OX.parseRange(fEl.a.ref.replace(/\$/g, '')); if (rg && (rg.r1 !== rg.r2 || rg.c1 !== rg.c2)) arrays.push(rg); }
            }
          } catch (e) {
            ast = null;
            warn('Unsupported formula in ' + sheet.name + '!' + OX.addr(r, c) + ': =' + text + ' (kept cached value)');
          }
        }
        if (ast) cell.f = ast;
        else if (v !== null && v !== undefined) cell.v = v;
        if (cell.f || cell.v !== undefined || cell.s || cell.s === null) sheet.cells.set(r * 16384 + c, cell);
      }
    };
    // rows stream in while parsing; stack[1] is the <worksheet> element (its earlier children are complete)
    const doc = pkg.xml(part, { stream: { parent: 'sheetData', name: 'row', fn: function (row, stack) { if (!ws) ws = stack[1]; onRow(row); } } });
    ws = doc && (kid(doc, 'worksheet') || doc.c[0]);
    if (!ws) return;
    header();
    // auto filter
    const afEl = kid(ws, 'autoFilter');
    if (afEl && at(afEl, 'ref')) {
      const r = OX.parseRange(at(afEl, 'ref').replace(/\$/g, ''));
      if (r) {
        const filters = readFilterColumns(afEl);
        sheet.autoFilter = { r1: r.r1, c1: r.c1, r2: r.r2, c2: r.c2, filters: filters };
      }
    }
    const af = sheet.autoFilter, afActive = af && Object.keys(af.filters).length > 0;
    hiddenRowList.forEach(function (r) {
      if (afActive && r > af.r1 && r <= af.r2) sheet.filterHidden.add(r); else sheet.hiddenRows.add(r);
    });
    // cells covered by an array formula hold cached results only
    arrays.forEach(function (rg) {
      for (let r = rg.r1; r <= rg.r2; r++) for (let c = rg.c1; c <= rg.c2; c++) {
        if (r === rg.r1 && c === rg.c1) continue;
        const k = r * 16384 + c;
        const cell = sheet.cells.get(k);
        if (!cell || cell.f) continue;
        if (cell.s) sheet.cells.set(k, { s: cell.s }); else sheet.cells.delete(k);
      }
    });
    readPageSetup(sheet, ws, warn);
    // merges
    kids(kid(ws, 'mergeCells'), 'mergeCell').forEach(function (m) {
      const r = OX.parseRange((at(m, 'ref') || '').replace(/\$/g, ''));
      if (r && (r.r1 !== r.r2 || r.c1 !== r.c2)) sheet.merges.push({ r1: r.r1, c1: r.c1, r2: r.r2, c2: r.c2 });
    });
    // conditional formatting (top-level only; x14 extensions are duplicates or unsupported)
    kids(ws, 'conditionalFormatting').forEach(function (cfEl) {
      const ranges = parseSqref(at(cfEl, 'sqref') || (kid(cfEl, 'sqref') || {}).t);
      if (!ranges.length) return;
      kids(cfEl, 'cfRule').sort(function (a, b) { return (+at(a, 'priority') || 0) - (+at(b, 'priority') || 0); }).forEach(function (rule) {
        const cf = readCfRule(rule, ranges, styles, ctx);
        if (cf) sheet.condFormats.push(cf);
      });
    });
    // data validation (incl. x14 extension list)
    const dvEls = kids(kid(ws, 'dataValidations'), 'dataValidation');
    (function findExt(n) {
      n.c.forEach(function (k) {
        if (k.n === 'dataValidations' && n.n !== 'worksheet') kids(k, 'dataValidation').forEach(function (d) { dvEls.push(d); });
        else if (k.n === 'extLst' || k.n === 'ext') findExt(k);
      });
    })(ws);
    dvEls.forEach(function (d) {
      const sq = at(d, 'sqref') || (kid(d, 'sqref') ? kid(d, 'sqref').t : '');
      const ranges = parseSqref(sq);
      if (!ranges.length) return;
      const fText = function (name) {
        const e = kid(d, name);
        if (!e) return undefined;
        const inner = kid(e, 'f');
        const t = inner ? inner.t : e.t;
        return t === '' ? undefined : xlsxFormulaText(t);
      };
      const dv = { ranges: ranges, type: at(d, 'type') || 'any' };
      if (at(d, 'operator')) dv.op = at(d, 'operator');
      else if (dv.type !== 'list' && dv.type !== 'custom' && dv.type !== 'any') dv.op = 'between';
      const f1 = fText('formula1'), f2 = fText('formula2');
      if (f1 !== undefined) dv.f1 = f1;
      if (f2 !== undefined) dv.f2 = f2;
      dv.allowBlank = truthy(at(d, 'allowBlank'), false);
      dv.showDropdown = !truthy(at(d, 'showDropDown'), false);
      if (at(d, 'showErrorMessage') !== undefined && !truthy(at(d, 'showErrorMessage'), true)) dv.showError = false;
      if (at(d, 'errorTitle')) dv.errorTitle = at(d, 'errorTitle');
      if (at(d, 'error')) dv.error = at(d, 'error');
      if (at(d, 'errorStyle')) dv.errorStyle = at(d, 'errorStyle');
      if (at(d, 'promptTitle')) dv.promptTitle = at(d, 'promptTitle');
      if (at(d, 'prompt')) dv.prompt = at(d, 'prompt');
      sheet.validations.push(dv);
    });
    // comments (legacy notes; threaded comments preferred when present)
    const rels = pkg.rels(part);
    // tables (ListObjects)
    rels.filter(function (r) { return /\/table$/i.test(r.type); }).forEach(function (rel) {
      let t = null;
      try { t = readTable(pkg.xml(rel.target), sheet, ctx); } catch (e) { ctx.warn('Skipped table ' + rel.target + ': ' + e.message); }
      if (!t) return;
      if (OX.Tables && OX.Tables.byName(wb, t.name)) { ctx.warn('Duplicate table name ' + t.name + ' renamed'); t.name = OX.Tables.uniqueName(wb); }
      if (t.headerRow) {
        // header cells are authoritative (Excel repairs files whose tableColumn names disagree with them)
        t.columns.forEach(function (col, i) {
          const v = sheet.getValue(t.ref.r1, t.ref.c1 + i);
          const txt = v === null || v === undefined ? '' : String(v instanceof OX.FormulaError ? v.code : v).trim();
          if (txt && txt !== col.name && !t.columns.some(function (o, j) { return j !== i && o.name.toLowerCase() === txt.toLowerCase(); })) col.name = txt;
          if (!txt) sheet.cells.set(t.ref.r1 * 16384 + t.ref.c1 + i, Object.assign({}, sheet.cells.get(t.ref.r1 * 16384 + t.ref.c1 + i) || {}, { v: col.name }));
        });
      }
      sheet.tables.push(t);
      if (OX.Tables) OX.Tables.unqualifyOwn(sheet, t);
      if (Object.keys(t.filters).length) {
        // rows hidden inside a filtered table are filter results, not manually hidden rows
        const d1 = t.ref.r1 + (t.headerRow ? 1 : 0), d2 = t.ref.r2 - (t.totalsRow ? 1 : 0);
        for (let r = d1; r <= d2; r++) if (sheet.hiddenRows.has(r)) { sheet.hiddenRows.delete(r); sheet.filterHidden.add(r); }
      }
    });
    const notes = {};
    rels.filter(function (r) { return /\/comments$/i.test(r.type); }).forEach(function (rel) {
      const cd = pkg.xml(rel.target);
      const root = cd && kid(cd, 'comments');
      kids(kid(root, 'commentList'), 'comment').forEach(function (cm) {
        const p = OX.parseAddr(at(cm, 'ref') || '');
        if (p) notes[p.r * 16384 + p.c] = textOf(kid(cm, 'text'));
      });
    });
    rels.filter(function (r) { return /\/threadedComment$/i.test(r.type); }).forEach(function (rel) {
      const cd = pkg.xml(rel.target);
      const root = cd && kid(cd, 'ThreadedComments');
      const byRef = {};
      kids(root, 'threadedComment').forEach(function (tc) {
        const p = OX.parseAddr(at(tc, 'ref') || '');
        if (!p) return;
        const k = p.r * 16384 + p.c;
        const txt = kid(tc, 'text') ? unescX(kid(tc, 'text').t) : '';
        byRef[k] = byRef[k] === undefined ? txt : byRef[k] + '\n' + txt;
      });
      for (const k in byRef) notes[k] = byRef[k];
    });
    if (OX.XLSXExtras) OX.XLSXExtras.readSheet(wb, sheet, pkg, part, ws, rels, ctx, notes); // protection, hyperlinks, threads, drawings
    for (const k in notes) {
      const key = +k;
      const cell = sheet.cells.get(key);
      sheet.cells.set(key, Object.assign({}, cell || {}, { n: notes[k] }));
    }
  }

  function readCfRule(rule, ranges, styles, ctx) {
    const type = at(rule, 'type');
    const dxfId = at(rule, 'dxfId');
    const style = {};
    const dx = dxfId !== undefined ? styles.dxfs[+dxfId] : null;
    if (dx) Object.keys(dx).sort().forEach(function (k) { style[k] = dx[k]; });
    const formulas = kids(rule, 'formula').map(function (f) { return xlsxFormulaText(f.t); });
    const base = { ranges: ranges.map(function (r) { return { r1: r.r1, c1: r.c1, r2: r.r2, c2: r.c2 }; }) };
    if (truthy(at(rule, 'stopIfTrue'), false)) base.stopIfTrue = true;
    const cfvos = function (el) {
      return kids(el, 'cfvo').map(function (v) { const o = { type: at(v, 'type') }; if (at(v, 'val') !== undefined) o.val = isNaN(+at(v, 'val')) ? at(v, 'val') : +at(v, 'val'); return o; });
    };
    switch (type) {
      case 'cellIs': {
        const cf = Object.assign(base, { type: 'cellIs', op: at(rule, 'operator') || 'equal', f1: formulas[0] || '', style: style });
        if (formulas[1] !== undefined) cf.f2 = formulas[1];
        return cf;
      }
      case 'expression': return Object.assign(base, { type: 'expression', f1: formulas[0] || 'FALSE', style: style });
      case 'containsText':
        if (at(rule, 'text') !== undefined) return Object.assign(base, { type: 'containsText', text: at(rule, 'text'), style: style });
        break;
      case 'duplicateValues': return Object.assign(base, { type: 'duplicate', style: style });
      case 'uniqueValues': return Object.assign(base, { type: 'unique', style: style });
      case 'containsBlanks': return Object.assign(base, { type: 'blanks', style: style });
      case 'notContainsBlanks': return Object.assign(base, { type: 'notBlanks', style: style });
      case 'top10': return Object.assign(base, { type: 'top10', rank: +at(rule, 'rank') || 10, bottom: truthy(at(rule, 'bottom'), false), percent: truthy(at(rule, 'percent'), false), style: style });
      case 'aboveAverage': return Object.assign(base, { type: 'aboveAverage', below: !truthy(at(rule, 'aboveAverage'), true), style: style });
      case 'colorScale': {
        const cs = kid(rule, 'colorScale');
        if (!cs) return null;
        const colors = kids(cs, 'color').map(function (c) { return readColor(c, ctx.theme) || '#FFFFFF'; });
        return Object.assign(base, { type: 'colorScale', colors: colors, cfvo: cfvos(cs) });
      }
      case 'dataBar': {
        const db = kid(rule, 'dataBar');
        if (!db) return null;
        return Object.assign(base, { type: 'dataBar', color: readColor(kid(db, 'color'), ctx.theme) || '#638EC6', cfvo: cfvos(db) });
      }
    }
    // other rule types with a formula (beginsWith, endsWith, notContainsText, containsErrors, timePeriod...) -> expression
    if (formulas.length && dxfId !== undefined) return Object.assign(base, { type: 'expression', f1: formulas[0], style: style });
    ctx.warn('Unsupported conditional format rule type: ' + type);
    return null;
  }

  /** .xlsx bytes -> Workbook. opts: {recalc: true} */
  function read(bytes, opts) {
    opts = opts || {};
    const pkg = new Package(OX.Zip.read(bytes, { lazy: true }));
    const warnings = [];
    const warn = function (m) { if (warnings.length < 200) warnings.push(m); };
    // locate workbook part
    let wbPart = null;
    const rootRels = pkg.rels('');
    const rootRel = relOfType(rootRels, 'officeDocument');
    if (rootRel && pkg.has(rootRel.target)) wbPart = rootRel.target;
    if (!wbPart) wbPart = pkg.has('xl/workbook.xml') ? 'xl/workbook.xml' : Object.keys(pkg.files).find(function (k) { return /(^|\/)workbook\.xml$/i.test(k); });
    if (!wbPart) throw new Error('Not an XLSX file (no workbook part found)');
    const wdoc = pkg.xml(wbPart);
    const wroot = wdoc && kid(wdoc, 'workbook');
    if (!wroot) throw new Error('Invalid workbook.xml');
    const wrels = pkg.rels(wbPart);
    const relById = {};
    wrels.forEach(function (r) { relById[r.id] = r; });
    const wbPr = kid(wroot, 'workbookPr');
    const themeRel = relOfType(wrels, 'theme');
    const theme = readTheme(themeRel ? pkg.xml(themeRel.target) : null);
    const stylesRel = relOfType(wrels, 'styles');
    const styles = readStyles(stylesRel ? pkg.xml(stylesRel.target) : pkg.xml('xl/styles.xml'), theme);
    const sstRel = relOfType(wrels, 'sharedStrings');
    const sst = [];
    pkg.xml(sstRel ? sstRel.target : 'xl/sharedStrings.xml', { stream: { parent: 'sst', name: 'si', fn: function (si) { sst.push(textOf(si)); } } });
    const dateCache = new Map();
    const ctx = {
      styles: styles, sst: sst, theme: theme, warn: warn, date1904: wbPr ? truthy(at(wbPr, 'date1904'), false) : false,
      tableIds: 0,
      isDate: function (nf) { // date formats that include a calendar part (pure time formats are epoch independent)
        let r = dateCache.get(nf);
        if (r === undefined) { r = OX.NumFmt.isDateFormat(nf) && /[dy]|m{3,}/i.test(nf.replace(/"[^"]*"|\[[^\]]*\]|\\./g, '')); dateCache.set(nf, r); }
        return r;
      }
    };

    const wb = new OX.Workbook();
    const sheetEls = kids(kid(wroot, 'sheets'), 'sheet');
    const sheetByIndex = [];
    sheetEls.forEach(function (se, i) {
      const rel = relById[ratt(se)];
      let target = rel && rel.target;
      if (!target) { const guess = 'xl/worksheets/sheet' + (i + 1) + '.xml'; if (pkg.has(guess)) target = guess; }
      if (!target || (rel && !/\/worksheet$/i.test(rel.type))) { sheetByIndex.push(null); if (rel) warn('Skipped non-worksheet sheet "' + at(se, 'name') + '"'); return; }
      let name = at(se, 'name') || ('Sheet' + (i + 1));
      if (wb.getSheet(name)) name = wb.uniqueSheetName(name);
      const sh = new OX.Sheet(wb, name);
      const state = at(se, 'state');
      if (state === 'hidden' || state === 'veryHidden') sh.hidden = true;
      wb.sheets.push(sh);
      sheetByIndex.push(sh);
      readSheet(wb, sh, pkg, target, ctx);
    });
    if (!wb.sheets.length) wb.sheets.push(new OX.Sheet(wb, 'Sheet1'));
    const bv = kid(kid(wroot, 'bookViews'), 'workbookView');
    if (bv && at(bv, 'activeTab') !== undefined) {
      const sh = sheetByIndex[+at(bv, 'activeTab')];
      wb.activeSheet = Math.max(0, sh ? wb.sheets.indexOf(sh) : 0);
    }
    // defined names
    kids(kid(wroot, 'definedNames'), 'definedName').forEach(function (dn) {
      const name = at(dn, 'name') || '';
      if (/^_xlnm\.Print_(Area|Titles)$/i.test(name)) { readPrintName(name, dn.t.trim(), at(dn, 'localSheetId') !== undefined ? sheetByIndex[+at(dn, 'localSheetId')] : null, warn); return; }
      if (/^_xlnm\./i.test(name)) return;
      let scope = null;
      if (at(dn, 'localSheetId') !== undefined) {
        const sh = sheetByIndex[+at(dn, 'localSheetId')];
        if (!sh) return;
        scope = sh.name;
      }
      const text = dn.t.trim();
      try {
        const ast = xlsxToAst(text);
        wb.defineName(name, F().toString(ast), scope);
      } catch (e) { warn('Skipped defined name ' + name + ': ' + text); }
    });
    // document properties
    const coreRel = relOfType(rootRels, 'core-properties');
    const core = pkg.xml(coreRel ? coreRel.target : 'docProps/core.xml');
    const cp = core && kid(core, 'coreProperties');
    if (cp) {
      const t = kid(cp, 'title'), cr = kid(cp, 'creator'), cd = kid(cp, 'created');
      if (t) wb.props.title = t.t;
      if (cr) wb.props.author = cr.t;
      if (cd && cd.t) wb.props.created = cd.t.trim();
    }
    if (OX.XLSXExtras) OX.XLSXExtras.readWorkbook(wb, wroot);
    wb.importWarnings = warnings;
    wb.undoStack = []; wb.redoStack = [];
    wb.version++;
    if (opts.recalc !== false) wb.recalc();
    return wb;
  }

  OX.XLSX = {
    write: write, read: read, parseXml: parseXml,
    widthToPx: widthToPx, pxToWidth: pxToWidth, astToXlsx: astToXlsx, xlsxToAst: xlsxToAst, applyTint: applyTint,
    XLFN: XLFN_SET
  };
})(globalThis.OX = globalThis.OX || {});
