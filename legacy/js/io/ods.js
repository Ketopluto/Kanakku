/* OpenDocument Spreadsheet (.ods) import & export.
 *  OX.ODS.read(bytes, {recalc}) -> Workbook (recalculated unless recalc === false). Skipped or unsupported
 *      content is listed in wb.importWarnings (nothing is dropped silently).
 *  OX.ODS.write(wb) -> Uint8Array (ODF 1.2 package; `mimetype` first and stored uncompressed)
 *  OX.ODS.toOpenFormula(astOrText, hostSheet) -> 'of:=...'      OX.ODS.fromOpenFormula('of:=...') -> 'SUM(A1:B2)'
 * Covered: multiple sheets; float/percentage/currency/date/time/boolean/string values; formulas (OpenFormula <->
 * our syntax incl. sheet refs); merges; repeated rows/columns (trailing empty repeats are never expanded); column
 * widths, row heights, hidden rows/columns/sheets; cell styles (font, colors, fill, borders, alignment, number
 * formats); notes; named ranges; frozen panes and gridlines (settings.xml); basic page setup.
 * Pure JS, no DOM. OX.Zip / OX.Utf8 are resolved lazily (zip.js may load after this file). */
(function (OX) {
  'use strict';

  const MIME = 'application/vnd.oasis.opendocument.spreadsheet';
  const STYLE_CAP = 20000;      // max empty-but-styled cells applied per repeated run
  const DAY_MS = 86400000;

  // ---------------------------------------------------------------- XML (order-preserving, streaming)
  const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  function decEnt(s) {
    if (s.indexOf('&') < 0) return s;
    return s.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, function (m, e) {
      if (e[0] === '#') {
        const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return isFinite(cp) && cp >= 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : m;
      }
      return ENT[e] !== undefined ? ENT[e] : m;
    });
  }
  /** Parse XML text into nodes {q, a, c:[node|string]} (mixed content order kept). h.open(el, stack) / h.close(el, stack)
   * -> return true from close to drop the element from its parent (streaming). */
  function parseXml(src, h) {
    h = h || {};
    const root = { q: '#doc', a: {}, c: [] };
    const stack = [root];
    let cur = root, i = 0;
    const n = src.length;
    if (src.charCodeAt(0) === 0xFEFF) i = 1;
    while (i < n) {
      let lt = src.indexOf('<', i);
      if (lt < 0) lt = n;
      if (lt > i && cur !== root) {
        const t = src.slice(i, lt);
        if (!/^\s*$/.test(t) || isTextEl(cur.q)) cur.c.push(decEnt(t));
      }
      if (lt >= n) break;
      const c1 = src.charCodeAt(lt + 1);
      if (c1 === 63) { const e = src.indexOf('?>', lt + 2); i = e < 0 ? n : e + 2; continue; }
      if (c1 === 33) {
        if (src.startsWith('<!--', lt)) { const e = src.indexOf('-->', lt + 4); i = e < 0 ? n : e + 3; continue; }
        if (src.startsWith('<![CDATA[', lt)) { const e = src.indexOf(']]>', lt + 9); if (cur !== root) cur.c.push(src.slice(lt + 9, e < 0 ? n : e)); i = e < 0 ? n : e + 3; continue; }
        const e = src.indexOf('>', lt); i = e < 0 ? n : e + 1; continue;
      }
      if (c1 === 47) {
        const e = src.indexOf('>', lt + 2);
        const q = src.slice(lt + 2, e < 0 ? n : e).trim();
        for (let k = stack.length - 1; k > 0; k--) {
          if (stack[k].q === q) {
            for (let m = stack.length - 1; m >= k; m--) closeEl(stack[m], stack[m - 1], stack.slice(0, m), h);
            stack.length = k; break;
          }
        }
        cur = stack[stack.length - 1];
        i = e < 0 ? n : e + 1;
        continue;
      }
      let j = lt + 1;
      while (j < n) { const ch = src.charCodeAt(j); if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 47 || ch === 62) break; j++; }
      const el = { q: src.slice(lt + 1, j), a: {}, c: [] };
      let selfClose = false;
      for (;;) {
        while (j < n && isWsC(src.charCodeAt(j))) j++;
        if (j >= n) break;
        const ch = src[j];
        if (ch === '>') { j++; break; }
        if (ch === '/') { selfClose = true; const e = src.indexOf('>', j); j = e < 0 ? n : e + 1; break; }
        let k = j;
        while (k < n && src[k] !== '=' && src[k] !== '>' && src[k] !== '/' && !isWsC(src.charCodeAt(k))) k++;
        const an = src.slice(j, k);
        while (k < n && isWsC(src.charCodeAt(k))) k++;
        if (src[k] !== '=') { j = k === j ? k + 1 : k; continue; }
        k++;
        while (k < n && isWsC(src.charCodeAt(k))) k++;
        const quote = src[k];
        if (quote !== '"' && quote !== "'") { j = k; continue; }
        let e = src.indexOf(quote, k + 1);
        if (e < 0) e = n;
        el.a[an] = decEnt(src.slice(k + 1, e));
        j = e + 1;
      }
      cur.c.push(el);
      if (h.open) h.open(el, stack);
      if (selfClose) closeEl(el, cur, stack, h);
      else { stack.push(el); cur = el; }
      i = j;
    }
    for (let m = stack.length - 1; m > 0; m--) closeEl(stack[m], stack[m - 1], stack.slice(0, m), h);
    return root;
  }
  function isWsC(c) { return c === 32 || c === 9 || c === 10 || c === 13; }
  function closeEl(el, parent, stack, h) {
    if (h.close && h.close(el, stack) === true && parent) {
      const i = parent.c.lastIndexOf(el);
      if (i >= 0) parent.c.splice(i, 1);
    }
  }
  function isTextEl(q) { return /^text:|^office:annotation$|^number:(text|currency-symbol)$/.test(q) || q === 'dc:creator' || q === 'dc:date'; }
  function lname(q) { const i = q.indexOf(':'); return i < 0 ? q : q.slice(i + 1); }
  function kidsQ(el, q) { const r = []; if (!el) return r; for (let i = 0; i < el.c.length; i++) { const x = el.c[i]; if (typeof x !== 'string' && x.q === q) r.push(x); } return r; }
  function kidQ(el, q) { if (!el) return null; for (let i = 0; i < el.c.length; i++) { const x = el.c[i]; if (typeof x !== 'string' && x.q === q) return x; } return null; }
  function att(el, q) {
    if (!el) return undefined;
    return el.a[q]; // ODF producers use the standard namespace prefixes
  }
  function findDeep(el, q) {
    if (!el) return null;
    for (let i = 0; i < el.c.length; i++) {
      const x = el.c[i];
      if (typeof x === 'string') continue;
      if (x.q === q) return x;
      const f = findDeep(x, q);
      if (f) return f;
    }
    return null;
  }
  /** Plain text of a text:p (or span) honoring text:s / text:tab / text:line-break. */
  function textOf(el) {
    let s = '';
    for (let i = 0; i < el.c.length; i++) {
      const x = el.c[i];
      if (typeof x === 'string') { s += x; continue; }
      const ln = lname(x.q);
      if (ln === 's') s += ' '.repeat(Math.max(1, +att(x, 'text:c') || 1));
      else if (ln === 'tab') s += '\t';
      else if (ln === 'line-break') s += '\n';
      else if (ln === 'annotation' || ln === 'note') continue;
      else s += textOf(x);
    }
    return s;
  }
  function parasText(el) {
    const ps = [];
    for (let i = 0; i < el.c.length; i++) {
      const x = el.c[i];
      if (typeof x !== 'string' && (x.q === 'text:p' || x.q === 'text:h')) ps.push(textOf(x));
    }
    return ps;
  }

  // ---------------------------------------------------------------- units & dates
  function lengthToIn(s) {
    const m = /^(-?[\d.]+)\s*(cm|mm|in|inch|pt|pc|px)?$/.exec(String(s || '').trim());
    if (!m) return null;
    const v = parseFloat(m[1]);
    switch (m[2]) {
      case 'cm': return v / 2.54;
      case 'mm': return v / 25.4;
      case 'pt': return v / 72;
      case 'pc': return v / 6;
      case 'px': return v / 96;
      default: return v;
    }
  }
  function lengthToPx(s) { const v = lengthToIn(s); return v === null ? null : Math.round(v * 96); }
  function lengthToPt(s) { const v = lengthToIn(s); return v === null ? null : v * 72; }
  function inStr(v) { return (Math.round(v * 10000) / 10000) + 'in'; }

  function isoToSerial(s) {
    const m = /^(-?\d{4,})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}(?:\.\d+)?))?)?/.exec(String(s).trim());
    if (!m) return null;
    const y = +m[1], mo = +m[2], d = +m[3];
    let serial;
    if (y < 1900 || (y === 1900 && mo < 3)) {
      // before Excel's fake 1900-02-29: plain day count from 1899-12-30 keeps ODS semantics (may be <= 60)
      serial = Math.round((Date.UTC(y, mo - 1, d) - Date.UTC(1899, 11, 30)) / DAY_MS);
      if (serial >= 61) serial = OX.dateToSerial(y, mo, d);
      if (y === 1900 && mo <= 2 && serial >= 1) serial -= 1; // 1900-01-01 is serial 1 in Excel
    } else serial = OX.dateToSerial(y, mo, d);
    if (m[4] !== undefined) serial += ((+m[4]) * 3600 + (+m[5]) * 60 + (m[6] ? parseFloat(m[6]) : 0)) / 86400;
    return serial;
  }
  function serialToIso(v) {
    const p = OX.serialToDate(v);
    if (!p || p.d === 0 || (p.y === 1900 && p.m === 2 && p.d === 29)) return null;
    const pad = function (x, n) { return String(x).padStart(n || 2, '0'); };
    let s = pad(p.y, 4) + '-' + pad(p.m) + '-' + pad(p.d);
    if (v % 1) s += 'T' + pad(p.H) + ':' + pad(p.M) + ':' + pad(p.S) + (p.ms ? '.' + pad(p.ms, 3) : '');
    return s;
  }
  function durationToFraction(s) {
    const m = /^(-)?P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?)?$/.exec(String(s).trim());
    if (!m) return null;
    const v = ((+(m[2] || 0)) * 86400 + (+(m[3] || 0)) * 3600 + (+(m[4] || 0)) * 60 + parseFloat(m[5] || 0)) / 86400;
    return m[1] ? -v : v;
  }
  function fractionToDuration(v) {
    const neg = v < 0;
    let secs = Math.round(Math.abs(v) * 86400 * 1000) / 1000;
    const h = Math.floor(secs / 3600); secs -= h * 3600;
    const mi = Math.floor(secs / 60); secs = Math.round((secs - mi * 60) * 1000) / 1000;
    return (neg ? '-' : '') + 'PT' + String(h).padStart(2, '0') + 'H' + String(mi).padStart(2, '0') + 'M' + (secs < 10 ? '0' : '') + secs + 'S';
  }

  // ---------------------------------------------------------------- formulas
  const FN_PREFIX = /^(ORG\.OPENOFFICE\.|COM\.MICROSOFT\.|ORG\.LIBREOFFICE\.|_XLFN\.|_XLWS\.)/i;

  /** Convert the inside of an OpenFormula [reference] to our syntax. */
  function ofRefToOurs(inner) {
    let s = inner.trim();
    if (/^'?(file|https?):/i.test(s) || /'#\$/.test(s)) throw new Error('External references are not supported');
    // split at ':' outside quotes
    const parts = [];
    let cur = '', q = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === "'") { if (q && s[i + 1] === "'") { cur += "''"; i++; continue; } q = !q; cur += ch; continue; }
      if (ch === ':' && !q) { parts.push(cur); cur = ''; continue; }
      cur += ch;
    }
    parts.push(cur);
    if (parts.length > 2) throw new Error('Unsupported reference ' + inner);
    let sheet = null;
    const cells = parts.map(function (p, idx) {
      p = p.trim();
      let sh = null, cell = p;
      if (p[0] === '$') p = p.slice(1);
      if (p[0] === "'") {
        let j = 1, name = '';
        for (;;) {
          if (j >= p.length) throw new Error('Bad sheet name in ' + inner);
          if (p[j] === "'") { if (p[j + 1] === "'") { name += "'"; j += 2; continue; } break; }
          name += p[j++];
        }
        sh = name; cell = p.slice(j + 1);
        if (cell[0] !== '.') throw new Error('Bad reference ' + inner);
        cell = cell.slice(1);
      } else {
        const dot = p.lastIndexOf('.');
        if (dot < 0) cell = p;
        else { sh = dot > 0 ? p.slice(0, dot) : null; cell = p.slice(dot + 1); }
      }
      if (sh !== null && sh !== '') {
        if (idx === 0) sheet = sh;
        else if (sheet === null || sh.toLowerCase() !== sheet.toLowerCase()) throw new Error('3D references are not supported: [' + inner + ']');
      }
      if (/#REF!/i.test(cell) || /#REF!/i.test(sh || '')) return '#REF!';
      if (!/^\$?[A-Za-z]{0,3}\$?\d*$/.test(cell) || cell.replace(/\$/g, '') === '') throw new Error('Bad reference ' + inner);
      return cell.toUpperCase();
    });
    if (cells.indexOf('#REF!') >= 0) return (sheet ? OX.quoteSheetName(sheet) + '!' : '') + '#REF!';
    return (sheet ? OX.quoteSheetName(sheet) + '!' : '') + cells.join(':');
  }

  /** OpenFormula text ('of:=SUM([.A1:.B2];2)') -> our formula text without '=' ('SUM(A1:B2,2)'). Throws when unsupported. */
  function fromOpenFormula(text) {
    let s = String(text || '');
    const pm = /^([a-z][a-z0-9]*):/i.exec(s);
    if (pm && !/^\[/.test(s)) {
      const ns = pm[1].toLowerCase();
      if (ns !== 'of' && ns !== 'oooc' && ns !== 'msoxl') throw new Error('Unsupported formula syntax ' + pm[1]);
      s = s.slice(pm[0].length);
    }
    s = s.replace(/^\s*=/, '');
    let out = '', brace = 0;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '"') {
        let j = i + 1;
        for (;;) {
          if (j >= s.length) throw new Error('Unterminated string');
          if (s[j] === '"') { if (s[j + 1] === '"') { j += 2; continue; } break; }
          j++;
        }
        out += s.slice(i, j + 1); i = j; continue;
      }
      if (ch === '[') {
        let j = i + 1, q = false;
        while (j < s.length && (s[j] !== ']' || q)) { if (s[j] === "'") q = !q; j++; }
        if (j >= s.length) throw new Error('Unterminated reference');
        out += ofRefToOurs(s.slice(i + 1, j)); i = j; continue;
      }
      if (ch === '{') { brace++; out += ch; continue; }
      if (ch === '}') { brace--; out += ch; continue; }
      if (ch === ';') { out += ','; continue; }
      if (ch === '|' && brace > 0) { out += ';'; continue; }
      if (ch === '~') throw new Error('Reference union (~) is not supported');
      if (/[A-Za-z_]/.test(ch)) {
        const m = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(s.slice(i));
        let w = m[0];
        let k = i + w.length;
        while (s[k] === ' ') k++;
        if (s[k] === '(' && FN_PREFIX.test(w)) w = w.replace(FN_PREFIX, '');
        out += w; i += m[0].length - 1; continue;
      }
      out += ch;
    }
    return out;
  }

  function ofRef(n) {
    const sh = n.sheet ? '$' + ofSheet(n.sheet) : '';
    const cA = function (b) { return b ? '$' : ''; };
    if (n.kind === 'cols') return '[' + sh + '.' + cA(n.a[1]) + OX.colToName(n.c1) + ':' + sh + '.' + cA(n.a[3]) + OX.colToName(n.c2) + ']';
    if (n.kind === 'rows') return '[' + sh + '.' + cA(n.a[0]) + (n.r1 + 1) + ':' + sh + '.' + cA(n.a[2]) + (n.r2 + 1) + ']';
    const p1 = sh + '.' + cA(n.a[1]) + OX.colToName(n.c1) + cA(n.a[0]) + (n.r1 + 1);
    if (n.kind === 'cell') return '[' + p1 + ']';
    return '[' + p1 + ':' + sh + '.' + cA(n.a[3]) + OX.colToName(n.c2) + cA(n.a[2]) + (n.r2 + 1) + ']';
  }
  function ofSheet(name) {
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : "'" + name.replace(/'/g, "''") + "'";
  }
  function ofString(n) {
    switch (n.t) {
      case 'num': return OX.numToString(n.v);
      case 'str': return '"' + n.v.replace(/"/g, '""') + '"';
      case 'bool': return n.v ? 'TRUE()' : 'FALSE()';
      case 'err': return n.v;
      case 'missing': return '';
      case 'ref': return ofRef(n);
      case 'referr': return '[' + (n.sheet ? '$' + ofSheet(n.sheet) : '') + '.#REF!]';
      case 'name': return n.name;
      case 'fn':
        if (n.name === 'ANCHORARRAY' && n.args.length === 1 && n.args[0].t === 'ref') return ofRef(n.args[0]);
        return n.name + '(' + n.args.map(ofString).join(';') + ')';
      case 'bin': return ofString(n.a) + n.op + ofString(n.b);
      case 'un': return n.op + ofString(n.a);
      case 'pct': return ofString(n.a) + '%';
      case 'paren': return '(' + ofString(n.a) + ')';
      case 'arr': return '{' + n.rows.map(function (r) { return r.map(ofString).join(';'); }).join('|') + '}';
      case 'sref': throw new Error('Structured references cannot be written to ODS');
    }
    throw new Error('Unsupported formula element ' + n.t);
  }
  /** Our formula (AST or text, with or without '=') -> 'of:=...'. */
  function toOpenFormula(f) {
    const ast = typeof f === 'string' ? OX.Formula.parse(f) : f;
    return 'of:=' + ofString(ast);
  }

  // ---------------------------------------------------------------- number formats
  function quoteLit(t, dateCtx) {
    if (t === '') return '';
    if (dateCtx && /^[-/:\s.,()]+$/.test(t)) return t;
    if (!dateCtx && /^[-\s()+/:$]+$/.test(t)) return t;
    if (t === '%') return '%';
    return '"' + t.replace(/"/g, '') + '"';
  }
  /** number:*-style element -> Excel-style format code (one section). */
  function dataStyleSection(el) {
    const kind = lname(el.q);
    if (kind === 'boolean-style') return null;
    let out = '';
    const dateCtx = kind === 'date-style' || kind === 'time-style';
    el.c.forEach(function (x) {
      if (typeof x === 'string') return;
      const ln = lname(x.q), long = att(x, 'number:style') === 'long';
      switch (ln) {
        case 'number': {
          const dp = +att(x, 'number:decimal-places') || 0;
          const minInt = att(x, 'number:min-integer-digits');
          const grp = att(x, 'number:grouping') === 'true';
          const minDec = att(x, 'number:min-decimal-places');
          let ip = minInt === '0' ? '#' : '0';
          if (grp) ip = '#,##' + (minInt === '0' ? '#' : '0');
          let dec = '';
          if (dp) { const md = minDec === undefined ? dp : Math.min(dp, +minDec || 0); dec = '.' + '0'.repeat(md) + '#'.repeat(dp - md); }
          out += ip + dec; break;
        }
        case 'scientific-number': {
          const dp = +att(x, 'number:decimal-places') || 0;
          out += '0' + (dp ? '.' + '0'.repeat(dp) : '') + 'E+' + '0'.repeat(Math.max(2, +att(x, 'number:min-exponent-digits') || 2)); break;
        }
        case 'fraction': {
          const dd = att(x, 'number:denominator-value');
          const nd = Math.max(1, +att(x, 'number:min-denominator-digits') || 1);
          out += '# ' + '?'.repeat(nd) + '/' + (dd ? dd : '?'.repeat(nd)); break;
        }
        case 'currency-symbol': { const sym = textOf(x); out += sym === '$' ? '$' : quoteLit(sym, false); break; }
        case 'text': out += quoteLit(textOf(x), dateCtx); break;
        case 'text-content': out += '@'; break;
        case 'year': out += long ? 'yyyy' : 'yy'; break;
        case 'month': out += att(x, 'number:textual') === 'true' ? (long ? 'mmmm' : 'mmm') : (long ? 'mm' : 'm'); break;
        case 'day': out += long ? 'dd' : 'd'; break;
        case 'day-of-week': out += long ? 'dddd' : 'ddd'; break;
        case 'hours': out += (kind === 'time-style' && att(el, 'number:truncate-on-overflow') === 'false') ? (long ? '[hh]' : '[h]') : (long ? 'hh' : 'h'); break;
        case 'minutes': out += long ? 'mm' : 'm'; break;
        case 'seconds': { const dp = +att(x, 'number:decimal-places') || 0; out += (long ? 'ss' : 's') + (dp ? '.' + '0'.repeat(dp) : ''); break; }
        case 'am-pm': out += 'AM/PM'; break;
        default: break;
      }
    });
    if (kind === 'text-style' && out.indexOf('@') < 0) out += '@';
    if (kind === 'percentage-style' && out.indexOf('%') < 0) out += '%';
    const tp = kidQ(el, 'style:text-properties');
    const col = tp && att(tp, 'fo:color');
    if (col && /^#ff0000$/i.test(col)) out = '[Red]' + out;
    return out || null;
  }

  /** Excel-style format code -> {kind, xml} for an ODS data style. */
  function nfToDataStyle(nf, name) {
    const sec = splitSections(nf)[0];
    const clean = sec.replace(/"[^"]*"|\\./g, '').replace(/\[[^\]]*\]/g, '');
    const esc = escX;
    const lits = function (t) { return '<number:text>' + esc(t) + '</number:text>'; };
    if (OX.NumFmt.isDateFormat(sec)) {
      const hasDate = /[dy]/i.test(clean) || /m{3,}/i.test(clean);
      const kind = hasDate ? 'date-style' : 'time-style';
      let x = '';
      const toks = tokenizeNf(sec);
      for (let i = 0; i < toks.length; i++) {
        const t = toks[i];
        if (t.lit !== undefined) { x += lits(t.lit); continue; }
        const v = t.v, lo = v.toLowerCase();
        if (/^y+$/.test(lo)) x += '<number:year' + (lo.length > 2 ? ' number:style="long"' : '') + '/>';
        else if (/^d+$/.test(lo)) x += lo.length >= 4 ? '<number:day-of-week number:style="long"/>' : lo.length === 3 ? '<number:day-of-week/>' : '<number:day' + (lo.length === 2 ? ' number:style="long"' : '') + '/>';
        else if (/^\[?h+\]?$/.test(lo)) x += '<number:hours' + (lo.replace(/[[\]]/g, '').length === 2 ? ' number:style="long"' : '') + '/>';
        else if (/^\[?s+\]?(\.0+)?$/.test(lo)) { const dp = (/\.(0+)/.exec(lo) || [0, ''])[1].length; x += '<number:seconds' + (lo.replace(/\..*/, '').length === 2 ? ' number:style="long"' : '') + (dp ? ' number:decimal-places="' + dp + '"' : '') + '/>'; }
        else if (/^m+$/.test(lo)) {
          // minutes when next to h / s
          let isMin = false;
          for (let p = i - 1; p >= 0; p--) { if (toks[p].lit !== undefined) continue; isMin = /^\[?h/i.test(toks[p].v); break; }
          for (let p = i + 1; p < toks.length && !isMin; p++) { if (toks[p].lit !== undefined) continue; isMin = /^\[?s/i.test(toks[p].v); break; }
          if (isMin && lo.length <= 2) x += '<number:minutes' + (lo.length === 2 ? ' number:style="long"' : '') + '/>';
          else x += '<number:month' + (lo.length >= 3 ? ' number:textual="true"' : '') + (lo.length === 2 || lo.length >= 4 ? ' number:style="long"' : '') + '/>';
        } else if (/^(am\/pm|a\/p)$/.test(lo)) x += '<number:am-pm/>';
        else x += lits(v);
      }
      const trunc = /\[h/i.test(sec) ? ' number:truncate-on-overflow="false"' : '';
      return { kind: kind, xml: '<number:' + kind + ' style:name="' + name + '"' + trunc + '>' + x + '</number:' + kind + '>' };
    }
    if (/@/.test(clean)) {
      return { kind: 'text-style', xml: '<number:text-style style:name="' + name + '"><number:text-content/></number:text-style>' };
    }
    const m = /([#0?,]*0?)(\.([0#?]+))?(E[+-]0+)?/i.exec(clean.replace(/[^#0?,.E+\-%/ ]/gi, ' ').trim().split(/\s+/).find(function (p) { return /[0#?]/.test(p); }) || '0');
    const intPart = m ? m[1] || '0' : '0';
    const dp = m && m[3] ? m[3].length : 0;
    const minDp = m && m[3] ? (m[3].match(/0/g) || []).length : 0;
    const grp = /,/.test(intPart);
    const minInt = /0/.test(intPart) ? 1 : 0;
    let numEl;
    if (/\?\/[?\d]/.test(clean)) {
      const fm = /(\?+)\/(\?+|\d+)/.exec(clean);
      numEl = '<number:fraction number:min-integer-digits="0" number:min-numerator-digits="' + fm[1].length + '" ' + (/^\d+$/.test(fm[2]) ? 'number:denominator-value="' + fm[2] + '"' : 'number:min-denominator-digits="' + fm[2].length + '"') + '/>';
    } else if (m && m[4]) numEl = '<number:scientific-number number:decimal-places="' + dp + '" number:min-integer-digits="1" number:min-exponent-digits="' + (m[4].length - 2) + '"/>';
    else numEl = '<number:number number:decimal-places="' + dp + '"' + (minDp !== dp ? ' number:min-decimal-places="' + minDp + '"' : '') + ' number:min-integer-digits="' + minInt + '"' + (grp ? ' number:grouping="true"' : '') + '/>';
    const cur = currencyOf(sec);
    // literal prefix / suffix text
    const pre = [], post = [];
    let seenNum = false;
    tokenizeNf(sec).forEach(function (t) {
      if (t.lit === undefined) { if (/[0#?]/.test(t.v)) seenNum = true; return; }
      if (cur && t.lit.indexOf(cur.sym) >= 0) return;
      (seenNum ? post : pre).push(t.lit);
    });
    const preX = pre.length ? lits(pre.join('')) : '', postX = post.length ? lits(post.join('')) : '';
    if (/%/.test(clean)) return { kind: 'percentage-style', xml: '<number:percentage-style style:name="' + name + '">' + preX + numEl + '<number:text>%</number:text></number:percentage-style>' };
    if (cur) {
      const sym = '<number:currency-symbol' + (cur.lang ? ' number:language="' + cur.lang + '" number:country="' + cur.country + '"' : '') + '>' + esc(cur.sym) + '</number:currency-symbol>';
      const before = sec.indexOf(cur.sym) < sec.search(/[0#?]/);
      return { kind: 'currency-style', code: cur.code, xml: '<number:currency-style style:name="' + name + '">' + (before ? sym : '') + preX + numEl + postX + (before ? '' : '<number:text> </number:text>' + sym) + '</number:currency-style>' };
    }
    return { kind: 'number-style', xml: '<number:number-style style:name="' + name + '">' + preX + numEl + postX + '</number:number-style>' };
  }
  const CURRENCIES = [['$', 'USD', 'en', 'US'], ['€', 'EUR', 'de', 'DE'], ['£', 'GBP', 'en', 'GB'], ['¥', 'JPY', 'ja', 'JP'], ['₹', 'INR', 'hi', 'IN']];
  function currencyOf(sec) {
    const s = sec.replace(/\[\$([^\]-]*)[^\]]*\]/g, '$1').replace(/"([^"]*)"/g, '$1');
    for (let i = 0; i < CURRENCIES.length; i++) if (s.indexOf(CURRENCIES[i][0]) >= 0) return { sym: CURRENCIES[i][0], code: CURRENCIES[i][1], lang: CURRENCIES[i][2], country: CURRENCIES[i][3] };
    return null;
  }
  function splitSections(nf) {
    const out = [];
    let cur = '', q = false;
    for (let i = 0; i < nf.length; i++) {
      const ch = nf[i];
      if (ch === '"') q = !q;
      if (ch === '\\' && !q) { cur += ch + (nf[i + 1] || ''); i++; continue; }
      if (ch === ';' && !q) { out.push(cur); cur = ''; continue; }
      cur += ch;
    }
    out.push(cur);
    return out;
  }
  /** Tokens of one format section: {v: code run} or {lit: literal text}. */
  function tokenizeNf(sec) {
    const toks = [];
    let i = 0;
    const pushLit = function (t) { if (toks.length && toks[toks.length - 1].lit !== undefined) toks[toks.length - 1].lit += t; else toks.push({ lit: t }); };
    while (i < sec.length) {
      const ch = sec[i];
      if (ch === '"') { const e = sec.indexOf('"', i + 1); pushLit(sec.slice(i + 1, e < 0 ? sec.length : e)); i = e < 0 ? sec.length : e + 1; continue; }
      if (ch === '\\') { pushLit(sec[i + 1] || ''); i += 2; continue; }
      if (ch === '[') {
        const e = sec.indexOf(']', i);
        const inner = sec.slice(i + 1, e < 0 ? sec.length : e);
        if (/^h+$|^m+$|^s+$/i.test(inner)) toks.push({ v: '[' + inner + ']' });
        else if (/^\$/.test(inner)) pushLit(inner.slice(1).replace(/-.*$/, ''));
        i = e < 0 ? sec.length : e + 1; continue;
      }
      if (/^(am\/pm|a\/p)/i.test(sec.slice(i))) { const m = /^(am\/pm|a\/p)/i.exec(sec.slice(i))[0]; toks.push({ v: m }); i += m.length; continue; }
      if (/[ymdhs]/i.test(ch)) {
        let j = i; while (j < sec.length && sec[j].toLowerCase() === ch.toLowerCase()) j++;
        let v = sec.slice(i, j);
        if (/s/i.test(ch) && sec[j] === '.' && sec[j + 1] === '0') { let k = j + 1; while (sec[k] === '0') k++; v += sec.slice(j, k); j = k; }
        toks.push({ v: v }); i = j; continue;
      }
      if (/[0#?,.%E+]/.test(ch) && !(/[E+]/.test(ch) && !/[0#?]/.test(sec[i - 1] || ''))) {
        let j = i; while (j < sec.length && /[0#?,.%E+\-/]/.test(sec[j])) { if (sec[j] === '-' && !/E/i.test(sec[j - 1])) break; j++; }
        toks.push({ v: sec.slice(i, j) }); i = j; continue;
      }
      if (ch === '_' || ch === '*') { i += 2; continue; }
      if (ch === '@') { toks.push({ v: '@' }); i++; continue; }
      pushLit(ch); i++;
    }
    return toks;
  }

  // ---------------------------------------------------------------- styles (read)
  const BORDER_W = function (spec) {
    const m = /([\d.]+)(pt|cm|mm|in)?/.exec(spec);
    const pt = m ? lengthToPt(m[1] + (m[2] || 'pt')) : 1;
    return pt;
  };
  function readBorder(spec) {
    if (!spec || /^none$/i.test(spec.trim()) || /hidden/.test(spec)) return null;
    const color = /#([0-9a-fA-F]{6})/.exec(spec);
    let s = 'thin';
    const w = BORDER_W(spec);
    if (/double/.test(spec)) s = 'double';
    else if (/dotted/.test(spec)) s = 'dotted';
    else if (/dash/.test(spec)) s = 'dashed';
    else if (w >= 2.2) s = 'thick';
    else if (w >= 1.2) s = 'medium';
    return { s: s, c: color ? '#' + color[1].toUpperCase() : '#000000' };
  }
  function StyleBook(warn) {
    this.styles = {};     // family|name -> element
    this.dataStyles = {}; // name -> element
    this.cache = {};
    this.warn = warn;
    this.defaultCell = null;
    this.masterPages = {}; this.pageLayouts = {};
  }
  StyleBook.prototype.add = function (container) {
    if (!container) return;
    const self = this;
    container.c.forEach(function (el) {
      if (typeof el === 'string') return;
      const ln = lname(el.q);
      if (ln === 'style') { const fam = att(el, 'style:family') || ''; self.styles[fam + '|' + att(el, 'style:name')] = el; }
      else if (ln === 'default-style') { if (att(el, 'style:family') === 'table-cell') self.defaultCell = el; }
      else if (/-style$/.test(ln) && /^number:/.test(el.q)) self.dataStyles[att(el, 'style:name')] = el;
      else if (ln === 'page-layout') self.pageLayouts[att(el, 'style:name')] = el;
      else if (ln === 'master-page') self.masterPages[att(el, 'style:name')] = el;
    });
  };
  StyleBook.prototype.get = function (family, name) { return name ? this.styles[family + '|' + name] || null : null; };
  StyleBook.prototype.nf = function (name, depth) {
    const el = this.dataStyles[name];
    if (!el) return null;
    let main = dataStyleSection(el);
    const maps = kidsQ(el, 'style:map');
    if (maps.length && (depth || 0) < 3) {
      const secs = [];
      maps.forEach(function (m) {
        const cond = att(m, 'style:condition') || '';
        const sub = this.nf(att(m, 'style:apply-style-name'), (depth || 0) + 1);
        if (!sub) return;
        if (/value\(\)\s*>=\s*0$/.test(cond)) secs.unshift(sub);
        else if (/value\(\)\s*>\s*0$/.test(cond)) secs.unshift(sub);
        else secs.push('[' + cond.replace(/^value\(\)/, '') + ']' + sub);
      }, this);
      if (secs.length) main = secs.concat(main ? [main] : []).join(';');
    }
    return main;
  };
  /** Our (interned) style for a table-cell style name. */
  StyleBook.prototype.cell = function (name) {
    if (!name) return null;
    if (this.cache[name] !== undefined) return this.cache[name];
    const chain = [];
    let el = this.get('table-cell', name), guard = 0;
    while (el && guard++ < 20) {
      const nm = att(el, 'style:name');
      if (nm === 'Default' && chain.length) break; // the document default style is our baseline
      chain.unshift(el);
      el = this.get('table-cell', att(el, 'style:parent-style-name'));
    }
    const s = {};
    const self = this;
    chain.forEach(function (st) {
      const nm = att(st, 'style:name');
      const base = nm === 'Default';
      const tp = kidQ(st, 'style:text-properties');
      if (tp) {
        const fw = att(tp, 'fo:font-weight'); if (fw !== undefined) s.b = fw === 'bold' || +fw >= 600 ? true : undefined;
        const fs = att(tp, 'fo:font-style'); if (fs !== undefined) s.i = fs === 'italic' || fs === 'oblique' ? true : undefined;
        const us = att(tp, 'style:text-underline-style'); if (us !== undefined) s.u = us !== 'none' ? (att(tp, 'style:text-underline-type') === 'double' ? 'double' : true) : undefined;
        const ls = att(tp, 'style:text-line-through-style'); if (ls !== undefined) s.st = ls !== 'none' ? true : undefined;
        const col = att(tp, 'fo:color'); if (col !== undefined && !base) s.color = /^#[0-9a-f]{6}$/i.test(col) && col.toLowerCase() !== '#000000' ? col.toUpperCase() : undefined;
        const sz = att(tp, 'fo:font-size'); if (sz !== undefined && !base && !/%$/.test(sz)) { const p = lengthToPt(sz); s.sz = p ? Math.round(p * 10) / 10 : undefined; }
        const fn = att(tp, 'style:font-name') || att(tp, 'fo:font-family'); if (fn !== undefined && !base) s.font = fn.replace(/^['"]|['"]$/g, '');
      }
      const cp = kidQ(st, 'style:table-cell-properties');
      if (cp) {
        const bg = att(cp, 'fo:background-color'); if (bg !== undefined) s.fill = /^#[0-9a-f]{6}$/i.test(bg) ? bg.toUpperCase() : undefined;
        const all = att(cp, 'fo:border');
        if (all !== undefined) { const b = readBorder(all); s.bl = s.br = s.bt = s.bb = b || undefined; }
        [['fo:border-left', 'bl'], ['fo:border-right', 'br'], ['fo:border-top', 'bt'], ['fo:border-bottom', 'bb']].forEach(function (p) {
          const v = att(cp, p[0]); if (v !== undefined) s[p[1]] = readBorder(v) || undefined;
        });
        const va = att(cp, 'style:vertical-align'); if (va !== undefined) s.va = va === 'top' ? 'top' : va === 'middle' ? 'middle' : va === 'bottom' ? 'bottom' : undefined;
        const wr = att(cp, 'fo:wrap-option'); if (wr !== undefined) s.wrap = wr === 'wrap' ? true : undefined;
        const rot = att(cp, 'style:rotation-angle'); if (rot !== undefined && +rot) { const r = Math.round(+rot) % 360; s.rot = r > 180 ? r - 360 : r; if (s.rot > 90 || s.rot < -90) s.rot = undefined; }
      }
      const pp = kidQ(st, 'style:paragraph-properties');
      if (pp) {
        const ta = att(pp, 'fo:text-align');
        if (ta !== undefined) s.ha = ta === 'center' ? 'center' : (ta === 'end' || ta === 'right') ? 'right' : ta === 'justify' ? 'justify' : (ta === 'start' || ta === 'left') ? 'left' : undefined;
        const ml = att(pp, 'fo:margin-left'); if (ml !== undefined) { const v = lengthToPt(ml); s.ind = v && v > 1 ? Math.max(1, Math.round(v / 9)) : undefined; }
      }
      const ds = att(st, 'style:data-style-name');
      if (ds !== undefined) { const nf = self.nf(ds); s.nf = nf || undefined; }
      if (kidsQ(st, 'style:map').length && !self._mapWarned) { self._mapWarned = true; self.warn('Conditional cell styles (style:map) were not imported; base formatting was kept.'); }
    });
    if (s.ha === 'left' && !s.ind) delete s.ha; // "start" alignment equals our default for text
    const out = OX.Style.intern(s);
    this.cache[name] = out;
    return out;
  };

  // ---------------------------------------------------------------- read
  const PAPERS = { letter: [8.5, 11], legal: [8.5, 14], tabloid: [11, 17], executive: [7.25, 10.5], a3: [11.69, 16.54], a4: [8.27, 11.69], a5: [5.83, 8.27], b4: [10.12, 14.33], b5: [7.17, 10.12] };
  function paperFor(w, h) {
    const a = Math.min(w, h), b = Math.max(w, h);
    let best = 'letter', bd = Infinity;
    for (const k in PAPERS) { const d = Math.abs(PAPERS[k][0] - a) + Math.abs(PAPERS[k][1] - b); if (d < bd) { bd = d; best = k; } }
    return bd < 0.3 ? best : null;
  }

  function read(bytes, opts) {
    opts = opts || {};
    const files = OX.Zip.read(bytes, { lazy: true });
    const warnings = [];
    const warnSet = new Set();
    const warn = function (m) { if (warnSet.has(m)) return; warnSet.add(m); if (warnings.length < 300) warnings.push(m); };
    const mt = files.mimetype ? OX.Utf8.decode(files.mimetype).trim() : '';
    if (mt && mt !== MIME) {
      if (/opendocument\.spreadsheet-template/.test(mt)) { /* .ots: same structure */ } else throw new Error('Not an OpenDocument spreadsheet (' + mt + ')');
    }
    if (!files['content.xml']) throw new Error('Not an OpenDocument spreadsheet (content.xml missing)');
    const book = new StyleBook(warn);
    const stylesXml = files['styles.xml'] ? parseXml(OX.Utf8.decode(files['styles.xml'])) : null;
    if (stylesXml) {
      const ds = findDeep(stylesXml, 'office:document-styles');
      book.add(kidQ(ds, 'office:styles'));
      book.add(kidQ(ds, 'office:automatic-styles'));
      book.add(kidQ(ds, 'office:master-styles'));
    }
    const wb = new OX.Workbook();
    let nullOffset = 0;      // serial offset for float values formatted as dates when null-date != 1899-12-30
    let st = null;           // current table state
    const tableEnd = function () { if (st) finishTable(st); st = null; };

    const handlers = {
      open: function (el, stack) {
        if (el.q === 'office:automatic-styles' || el.q === 'office:font-face-decls') return;
        if (el.q === 'table:table' && stack[stack.length - 1].q === 'office:spreadsheet') {
          let name = att(el, 'table:name') || ('Sheet' + (wb.sheets.length + 1));
          if (wb.getSheet(name)) name = wb.uniqueSheetName(name);
          const sh = new OX.Sheet(wb, name);
          wb.sheets.push(sh);
          st = { el: el, sheet: sh, row: 0, col: 0, colDefaults: [], colStyleCount: 0, merges: [], styledSkipped: 0, maxRow: -1 };
          const ts = book.get('table', att(el, 'table:style-name'));
          const tp = ts && kidQ(ts, 'style:table-properties');
          if (tp && att(tp, 'table:display') === 'false') sh.hidden = true;
          const tc = tp && (att(tp, 'tableooo:tab-color') || att(tp, 'table:tab-color'));
          if (tc && /^#[0-9a-f]{6}$/i.test(tc)) sh.tabColor = tc.toUpperCase();
          st.master = ts ? att(ts, 'style:master-page-name') : null;
          st.printRanges = att(el, 'table:print-ranges');
        }
      },
      close: function (el, stack) {
        const q = el.q;
        if (q === 'office:automatic-styles' && stack[stack.length - 1].q === 'office:document-content') { book.add(el); return true; }
        if (q === 'table:calculation-settings') {
          const nd = kidQ(el, 'table:null-date');
          const dv = nd && att(nd, 'table:date-value');
          if (dv && !/^1899-12-30/.test(dv)) {
            const base = isoToSerial(dv);
            if (base !== null) nullOffset = base;
          }
          return false;
        }
        if (!st) return false;
        if (q === 'table:table-column') { readColumn(st, el); return true; }
        if (q === 'table:table-row') { readRow(st, el); return true; }
        if (q === 'table:table') { tableEnd(); return true; }
        if (q === 'table:shapes' || q === 'draw:frame' || q === 'draw:custom-shape' || q === 'draw:g') {
          if (stack.some(function (s) { return s.q === 'table:table-cell'; }) && q !== 'table:shapes') { warn('Skipped a drawing/chart/image anchored in ' + st.sheet.name + ' (not supported).'); return true; }
          if (q === 'table:shapes') { warn('Skipped drawings/charts/images on ' + st.sheet.name + ' (not supported).'); return true; }
        }
        return false;
      }
    };

    const readColumn = function (t, el) {
      const rep = Math.max(1, +att(el, 'table:number-columns-repeated') || 1);
      const c0 = t.col;
      const end = Math.min(OX.MAX_COLS, c0 + rep);
      t.col = c0 + rep;
      const cs = book.get('table-column', att(el, 'table:style-name'));
      const cp = cs && kidQ(cs, 'style:table-column-properties');
      const w = cp && att(cp, 'style:column-width');
      const px = w ? lengthToPx(w) : null;
      const brk = cp && att(cp, 'fo:break-before') === 'page';
      const hidden = /collapse|filter/.test(att(el, 'table:visibility') || '');
      const defStyle = book.cell(att(el, 'table:default-cell-style-name'));
      const bounded = rep <= 4096 || end - c0 <= 4096;
      for (let c = c0; c < end; c++) {
        t.colDefaults[c] = att(el, 'table:default-cell-style-name') || null;
        if (!bounded && c >= c0 + 1) break;
        if (px !== null && Math.abs(px - 64) > 1) t.sheet.colWidths.set(c, px);
        if (hidden) t.sheet.hiddenCols.add(c);
        if (defStyle) t.sheet.colStyles.set(c, defStyle);
      }
      if (!bounded && (px !== null || hidden || defStyle)) {
        // a huge trailing run: apply only to the first column of the run
        for (let c = c0 + 1; c < end; c++) t.colDefaults[c] = t.colDefaults[c0];
      }
      if (brk && c0 > 0) (t.colBreaks = t.colBreaks || []).push(c0);
    };

    const cellInfo = function (t, ce, c) {
      const vt = att(ce, 'office:value-type') || att(ce, 'calcext:value-type');
      const formula = att(ce, 'table:formula');
      const paras = parasText(ce);
      const ann = kidQ(ce, 'office:annotation');
      const hasContent = !!(vt || formula || paras.length || ann);
      return { vt: vt, formula: formula, paras: paras, ann: ann, hasContent: hasContent, styleName: att(ce, 'table:style-name') || t.colDefaults[c] || null };
    };

    const buildCell = function (t, ce, info, r, c) {
      const cell = {};
      const style = book.cell(info.styleName);
      let v = null;
      const vt = info.vt;
      const calcVt = att(ce, 'calcext:value-type');
      if (vt === 'float' || vt === 'percentage' || vt === 'currency') {
        v = parseFloat(att(ce, 'office:value'));
        if (isNaN(v)) v = null;
        if (v !== null && nullOffset && style && style.nf && OX.NumFmt.isDateFormat(style.nf)) v += nullOffset;
      } else if (vt === 'date') {
        v = isoToSerial(att(ce, 'office:date-value') || '');
        if (v === null) { v = info.paras.join('\n'); warn('Unreadable date in ' + t.sheet.name + '!' + OX.addr(r, c) + ' kept as text.'); }
      } else if (vt === 'time') {
        v = durationToFraction(att(ce, 'office:time-value') || '');
        if (v === null) v = info.paras.join('\n');
      } else if (vt === 'boolean') {
        const b = att(ce, 'office:boolean-value');
        v = b === 'true' || b === '1';
      } else if (vt === 'string' || info.paras.length) {
        const sv = att(ce, 'office:string-value');
        v = sv !== undefined ? sv : info.paras.join('\n');
        if (calcVt === 'error' && OX.ERRORS.indexOf(String(v).trim()) >= 0) v = OX.err(String(v).trim());
      }
      if (info.formula) {
        try {
          const text = fromOpenFormula(info.formula);
          cell.f = OX.Formula.parse(text);
        } catch (e) {
          warn('Formula not supported in ' + t.sheet.name + '!' + OX.addr(r, c) + ': ' + info.formula + ' (kept its last value: ' + e.message + ')');
        }
      }
      if (!cell.f && v !== null && v !== '') cell.v = v;
      let s = style;
      if (!cell.f && typeof v === 'number' && (!s || !s.nf)) {
        if (vt === 'date') s = OX.Style.merge(s, { nf: v % 1 ? 'yyyy-mm-dd h:mm:ss' : 'yyyy-mm-dd' });
        else if (vt === 'time') s = OX.Style.merge(s, { nf: Math.abs(v) >= 1 ? '[h]:mm:ss' : 'h:mm:ss' });
        else if (vt === 'percentage') s = OX.Style.merge(s, { nf: '0%' });
      }
      if (s) cell.s = s;
      if (info.ann) {
        const note = parasText(info.ann).join('\n');
        if (note) cell.n = note;
      }
      return (cell.f || cell.v !== undefined || cell.s || cell.n) ? cell : null;
    };

    const readRow = function (t, el) {
      const rep = Math.max(1, +att(el, 'table:number-rows-repeated') || 1);
      const r0 = t.row;
      t.row = r0 + rep;
      if (r0 >= OX.MAX_ROWS) { if (rowHasContent(el)) warn('Rows beyond ' + OX.MAX_ROWS + ' in ' + t.sheet.name + ' were not imported.'); return; }
      const sh = t.sheet;
      const rs = book.get('table-row', att(el, 'table:style-name'));
      const rp = rs && kidQ(rs, 'style:table-row-properties');
      const optimal = rp && att(rp, 'style:use-optimal-row-height') === 'true';
      const hgt = rp && !optimal ? att(rp, 'style:row-height') : null;
      const px = hgt ? lengthToPx(hgt) : null;
      const hidden = /collapse|filter/.test(att(el, 'table:visibility') || '');
      if (rp && att(rp, 'fo:break-before') === 'page' && r0 > 0) (t.rowBreaks = t.rowBreaks || []).push(r0);
      // gather cells with their column positions
      const items = [];
      let c = 0, any = false;
      for (let i = 0; i < el.c.length; i++) {
        const ce = el.c[i];
        if (typeof ce === 'string') continue;
        if (ce.q !== 'table:table-cell' && ce.q !== 'table:covered-table-cell') continue;
        const crep = Math.max(1, +att(ce, 'table:number-columns-repeated') || 1);
        const info = cellInfo(t, ce, c);
        if (info.hasContent) any = true;
        items.push({ el: ce, c: c, rep: crep, info: info });
        c += crep;
      }
      const rowsToApply = Math.min(rep, OX.MAX_ROWS - r0);
      const metaRows = any ? rowsToApply : (rowsToApply <= 10000 ? rowsToApply : 0);
      if (!any && rowsToApply > 10000 && (px !== null || hidden)) warn('Row height/visibility for ' + rowsToApply + ' empty repeated rows in ' + sh.name + ' was not imported.');
      for (let r = r0; r < r0 + metaRows; r++) {
        if (px !== null && Math.abs(px - 20) > 1) sh.rowHeights.set(r, px);
        if (hidden) sh.hiddenRows.add(r);
      }
      for (let k = 0; k < items.length; k++) {
        const it = items[k];
        const info = it.info;
        if (it.c >= OX.MAX_COLS) { if (info.hasContent) warn('Columns beyond ' + OX.MAX_COLS + ' in ' + sh.name + ' were not imported.'); continue; }
        const cEnd = Math.min(OX.MAX_COLS, it.c + it.rep);
        if (!info.hasContent) {
          // empty cell(s): only formatting may matter
          const sname = att(it.el, 'table:style-name');
          if (!sname || sname === t.colDefaults[it.c]) continue;
          const style = book.cell(sname);
          if (!style) continue;
          const count = (cEnd - it.c) * rowsToApply;
          const trailing = k === items.length - 1 && cEnd >= 1024;
          if (trailing && it.c === 0 && rowsToApply <= 10000) {
            // a whole-row style written as one repeated run
            for (let r = r0; r < r0 + rowsToApply; r++) sh.rowStyles.set(r, style);
            continue;
          }
          if (count > STYLE_CAP || trailing) { t.styledSkipped += count; continue; }
          for (let r = r0; r < r0 + rowsToApply; r++) for (let cc = it.c; cc < cEnd; cc++) sh.cells.set(r * 16384 + cc, { s: style });
          continue;
        }
        const cell = buildCell(t, it.el, info, r0, it.c);
        const cs = +att(it.el, 'table:number-columns-spanned') || 1, rsp = +att(it.el, 'table:number-rows-spanned') || 1;
        for (let r = r0; r < r0 + rowsToApply; r++) {
          for (let cc = it.c; cc < cEnd; cc++) {
            if (cell) {
              const copy = (r === r0 && cc === it.c) ? cell : Object.assign({}, cell);
              if (copy.f && (r !== r0 || cc !== it.c)) copy.f = OX.Formula.translate(cell.f, r - r0, cc - it.c);
              sh.cells.set(r * 16384 + cc, copy);
            }
            if ((cs > 1 || rsp > 1) && it.el.q === 'table:table-cell') t.merges.push({ r1: r, c1: cc, r2: Math.min(OX.MAX_ROWS - 1, r + rsp - 1), c2: Math.min(OX.MAX_COLS - 1, cc + cs - 1) });
          }
        }
        if (r0 + rowsToApply - 1 > t.maxRow) t.maxRow = r0 + rowsToApply - 1;
      }
      // merges declared on empty anchors
      for (let k = 0; k < items.length; k++) {
        const it = items[k];
        if (it.info.hasContent || it.el.q !== 'table:table-cell') continue;
        const cs = +att(it.el, 'table:number-columns-spanned') || 1, rsp = +att(it.el, 'table:number-rows-spanned') || 1;
        if ((cs > 1 || rsp > 1) && it.rep * rowsToApply <= STYLE_CAP) {
          for (let r = r0; r < r0 + rowsToApply; r++) for (let cc = it.c; cc < Math.min(OX.MAX_COLS, it.c + it.rep); cc++) t.merges.push({ r1: r, c1: cc, r2: Math.min(OX.MAX_ROWS - 1, r + rsp - 1), c2: Math.min(OX.MAX_COLS - 1, cc + cs - 1) });
        }
      }
    };
    const rowHasContent = function (el) {
      return el.c.some(function (ce) { return typeof ce !== 'string' && /table-cell$/.test(ce.q) && (att(ce, 'office:value-type') || att(ce, 'table:formula') || parasText(ce).length); });
    };
    const finishTable = function (t) {
      const sh = t.sheet;
      sh.merges = t.merges;
      if (t.styledSkipped) warn('Formatting on ' + t.styledSkipped + ' empty cells in ' + sh.name + ' was not imported (very large repeated ranges).');
      const ps = {};
      if (t.rowBreaks) ps.rowBreaks = t.rowBreaks.sort(function (a, b) { return a - b; });
      if (t.colBreaks) ps.colBreaks = t.colBreaks.sort(function (a, b) { return a - b; });
      if (t.printRanges) {
        const areas = [];
        splitRanges(t.printRanges).forEach(function (p) {
          try {
            const txt = ofRefToOurs(p);
            const rr = OX.parseRange(txt.replace(/^.*!/, '').replace(/\$/g, ''));
            if (rr) areas.push({ r1: rr.r1, c1: rr.c1, r2: rr.r2, c2: rr.c2 });
          } catch (e) { warn('Print range ignored on ' + sh.name + ': ' + p); }
        });
        if (areas.length) ps.printArea = areas;
      }
      Object.assign(ps, readPageLayout(book, t.master, warn));
      if (Object.keys(ps).length) sh.pageSetup = ps;
      // named expressions scoped to this sheet
      const ne = kidQ(t.el, 'table:named-expressions');
      if (ne) t.scopedNames = ne;
      if (t.el.c.some(function (x) { return typeof x !== 'string' && x.q === 'table:table-source'; })) warn('Linked table source on ' + sh.name + ' is not supported; values were imported.');
      sheetNames.push(t);
    };
    const sheetNames = [];

    const content = parseXml(OX.Utf8.decode(files['content.xml']), handlers);
    const docEl = kidQ(content, 'office:document-content');
    const spreadsheet = findDeep(docEl, 'office:spreadsheet');
    if (!wb.sheets.length) wb.sheets.push(new OX.Sheet(wb, 'Sheet1'));
    if (spreadsheet) {
      if (kidQ(spreadsheet, 'table:content-validations')) warn('Data validation rules were not imported (not supported for .ods yet).');
      if (kidQ(spreadsheet, 'table:data-pilot-tables')) warn('Pivot tables (DataPilot) were not imported; their values are kept as cells.');
      if (kidQ(spreadsheet, 'table:database-ranges')) warn('Database ranges / AutoFilters were not imported.');
      if (findDeep(spreadsheet, 'calcext:conditional-formats')) warn('Conditional formatting was not imported (not supported for .ods yet).');
      readNames(wb, kidQ(spreadsheet, 'table:named-expressions'), null, warn);
    }
    sheetNames.forEach(function (t) { if (t.scopedNames) readNames(wb, t.scopedNames, t.sheet.name, warn); });
    if (files['settings.xml']) {
      try { readSettings(wb, parseXml(OX.Utf8.decode(files['settings.xml']))); } catch (e) { warn('settings.xml could not be read (view settings skipped).'); }
    }
    if (files['meta.xml']) {
      try {
        const meta = parseXml(OX.Utf8.decode(files['meta.xml']));
        const t = findDeep(meta, 'dc:title'), cr = findDeep(meta, 'meta:initial-creator') || findDeep(meta, 'dc:creator');
        if (t) wb.props.title = textOf(t);
        if (cr) wb.props.author = textOf(cr);
      } catch (e) { /* ignore metadata */ }
    }
    Object.keys(files).forEach(function (k) {
      if (/^Object \d+\//.test(k) && /content\.xml$/.test(k)) warn('Embedded chart/object "' + k.split('/')[0] + '" was not imported.');
      if (/^Basic\//.test(k) && /\.xml$/.test(k) && !/script-lc|dialog-lc/.test(k)) warn('Macros (' + k + ') were not imported.');
    });
    wb.importWarnings = warnings;
    wb.undoStack = []; wb.redoStack = [];
    wb.version++;
    if (opts.recalc !== false) wb.recalc();
    return wb;
  }

  function splitRanges(s) {
    const out = [];
    let cur = '', q = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === "'") q = !q;
      if (ch === ' ' && !q) { if (cur) out.push(cur); cur = ''; continue; }
      cur += ch;
    }
    if (cur) out.push(cur);
    return out;
  }

  function readNames(wb, ne, scope, warn) {
    if (!ne) return;
    ne.c.forEach(function (el) {
      if (typeof el === 'string') return;
      const name = att(el, 'table:name');
      if (!name) return;
      try {
        let text;
        if (el.q === 'table:named-range') {
          const parts = splitRanges(att(el, 'table:cell-range-address') || '');
          if (parts.length !== 1) throw new Error('multiple ranges');
          text = ofRefToOurs(parts[0]);
          // ODS range addresses are absolute unless written relative; keep as written
        } else if (el.q === 'table:named-expression') {
          text = fromOpenFormula(att(el, 'table:expression') || '');
        } else return;
        wb.defineName(name, text, scope || undefined);
      } catch (e) { warn('Skipped named range ' + name + ' (' + e.message + ').'); }
    });
  }

  function readSettings(wb, doc) {
    const items = {};
    const views = findDeep(doc, 'config:config-item-map-indexed');
    if (!views) return;
    const entry = findDeep(views, 'config:config-item-map-entry');
    if (!entry) return;
    const val = function (el, name) {
      const it = kidsQ(el, 'config:config-item').find(function (x) { return att(x, 'config:name') === name; });
      return it ? textOf(it) : undefined;
    };
    const active = val(entry, 'ActiveTable');
    const showGridGlobal = val(entry, 'ShowGrid');
    const tables = kidsQ(entry, 'config:config-item-map-named').find(function (x) { return att(x, 'config:name') === 'Tables'; });
    if (tables) {
      kidsQ(tables, 'config:config-item-map-entry').forEach(function (te) {
        const sh = wb.getSheet(att(te, 'config:name'));
        if (!sh) return;
        if (val(te, 'HorizontalSplitMode') === '2') sh.freezeCols = Math.max(0, +val(te, 'HorizontalSplitPosition') || 0);
        if (val(te, 'VerticalSplitMode') === '2') sh.freezeRows = Math.max(0, +val(te, 'VerticalSplitPosition') || 0);
        const g = val(te, 'ShowGrid');
        if (g === 'false' || (g === undefined && showGridGlobal === 'false')) sh.showGrid = false;
        const z = +val(te, 'ZoomValue');
        if (z && z !== 100) sh.zoom = Math.max(0.1, Math.min(4, z / 100));
      });
    } else if (showGridGlobal === 'false') wb.sheets.forEach(function (s) { s.showGrid = false; });
    void items;
    if (active) { const sh = wb.getSheet(active); if (sh) wb.activeSheet = wb.sheets.indexOf(sh); }
  }

  /** pageSetup fields from the table's master page / page layout (only non-default values). */
  function readPageLayout(book, master, warn) {
    const ps = {};
    const mp = master ? book.masterPages[master] : null;
    if (!mp) return ps;
    const pl = book.pageLayouts[att(mp, 'style:page-layout-name')];
    const pp = pl && kidQ(pl, 'style:page-layout-properties');
    if (pp) {
      const w = lengthToIn(att(pp, 'fo:page-width')), h = lengthToIn(att(pp, 'fo:page-height'));
      if (w && h) { const p = paperFor(w, h); if (p && p !== 'letter') ps.paper = p; }
      const o = att(pp, 'style:print-orientation');
      if (o === 'landscape' || (!o && w && h && w > h)) ps.orientation = 'landscape';
      const m = {};
      let anyM = false;
      [['top', 'fo:margin-top'], ['bottom', 'fo:margin-bottom'], ['left', 'fo:margin-left'], ['right', 'fo:margin-right']].forEach(function (x) {
        const v = lengthToIn(att(pp, x[1]));
        if (v !== null) { m[x[0]] = Math.round(v * 100) / 100; anyM = true; }
      });
      const hs = kidQ(mp, 'style:header'), fs = kidQ(mp, 'style:footer');
      const hdrProps = function (which) { const e = kidQ(pl, which); return e && kidQ(e, 'style:header-footer-properties'); };
      const hp = hdrProps('style:header-style'), fp = hdrProps('style:footer-style');
      if (anyM) {
        // ODS margins exclude the header/footer area: Excel's top margin = header margin + header height
        const hh = hp && (lengthToIn(att(hp, 'svg:height')) || lengthToIn(att(hp, 'fo:min-height')) || 0) + (lengthToIn(att(hp, 'fo:margin-bottom')) || 0);
        const fh = fp && (lengthToIn(att(fp, 'svg:height')) || lengthToIn(att(fp, 'fo:min-height')) || 0) + (lengthToIn(att(fp, 'fo:margin-top')) || 0);
        const mg = { top: 0.75, bottom: 0.75, left: 0.7, right: 0.7, header: 0.3, footer: 0.3 };
        if (m.top !== undefined) { if (hs && hh && att(hs, 'style:display') !== 'false') { mg.header = m.top; mg.top = Math.round((m.top + hh) * 100) / 100; } else mg.top = m.top; }
        if (m.bottom !== undefined) { if (fs && fh && att(fs, 'style:display') !== 'false') { mg.footer = m.bottom; mg.bottom = Math.round((m.bottom + fh) * 100) / 100; } else mg.bottom = m.bottom; }
        if (m.left !== undefined) mg.left = m.left;
        if (m.right !== undefined) mg.right = m.right;
        const def = { top: 0.75, bottom: 0.75, left: 0.7, right: 0.7, header: 0.3, footer: 0.3 };
        if (Object.keys(mg).some(function (k) { return Math.abs(mg[k] - def[k]) > 0.005; })) ps.margins = mg;
      }
      const sc = att(pp, 'style:scale-to');
      if (sc) { const v = Math.round(parseFloat(sc)); if (v && v !== 100) ps.scale = Math.max(10, Math.min(400, v)); }
      const sx = att(pp, 'style:scale-to-X'), sy = att(pp, 'style:scale-to-Y');
      if (sx !== undefined || sy !== undefined) { ps.fitToPage = true; ps.fitWidth = +sx || 0; ps.fitHeight = +sy || 0; }
      const spp = att(pp, 'style:scale-to-pages');
      if (spp) warn('Page scaling "fit to ' + spp + ' pages" was approximated as fit to width.');
      if (spp) { ps.fitToPage = true; ps.fitWidth = +spp || 1; ps.fitHeight = 0; }
      const pr = (att(pp, 'style:print') || '').split(/\s+/);
      if (pr.indexOf('grid') >= 0) ps.gridlines = true;
      if (pr.indexOf('headers') >= 0) ps.headings = true;
      const tc = att(pp, 'style:table-centering');
      if (tc === 'horizontal' || tc === 'both') ps.centerH = true;
      if (tc === 'vertical' || tc === 'both') ps.centerV = true;
      if (att(pp, 'style:print-page-order') === 'ltr') ps.pageOrder = 'overThenDown';
      const fpn = att(pp, 'style:first-page-number');
      if (fpn && fpn !== 'continue' && +fpn) ps.firstPageNumber = +fpn;
    }
    const hf = function (el) {
      if (!el || att(el, 'style:display') === 'false') return null;
      const o = { left: '', center: '', right: '' };
      const rl = kidQ(el, 'style:region-left'), rc = kidQ(el, 'style:region-center'), rr = kidQ(el, 'style:region-right');
      if (rl || rc || rr) { o.left = hfText(rl); o.center = hfText(rc); o.right = hfText(rr); }
      else o.center = hfText(el);
      return o.left || o.center || o.right ? o : null;
    };
    const h = hf(kidQ(mp, 'style:header')), f = hf(kidQ(mp, 'style:footer'));
    // LibreOffice's default master page shows the sheet name / "Page N": only keep non-trivial custom ones
    if (h && !(h.center === '&[Tab]' && !h.left && !h.right)) ps.header = h;
    if (f && !(f.center === 'Page &[Page]' && !f.left && !f.right)) ps.footer = f;
    return ps;
  }
  function hfText(el) {
    if (!el) return '';
    const walk = function (x) {
      let s = '';
      x.c.forEach(function (k) {
        if (typeof k === 'string') { s += k; return; }
        switch (k.q) {
          case 'text:page-number': s += '&[Page]'; break;
          case 'text:page-count': s += '&[Pages]'; break;
          case 'text:date': s += '&[Date]'; break;
          case 'text:time': s += '&[Time]'; break;
          case 'text:file-name': s += att(k, 'text:display') === 'full' ? '&[Path]&[File]' : '&[File]'; break;
          case 'text:sheet-name': s += '&[Tab]'; break;
          case 'text:title': s += textOf(k); break;
          case 'text:s': s += ' '.repeat(+att(k, 'text:c') || 1); break;
          case 'text:tab': s += '\t'; break;
          case 'text:line-break': s += '\n'; break;
          default: s += walk(k);
        }
      });
      return s;
    };
    return kidsQ(el, 'text:p').map(walk).join('\n');
  }

  // ---------------------------------------------------------------- write
  function stripInvalid(s) {
    return String(s).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F￾￿]/g, '').replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/g, function (m, p) { return (p || '') + '�'; });
  }
  function escX(s) { return stripInvalid(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  function escA(s) { return escX(s).replace(/"/g, '&quot;').replace(/\n/g, '&#10;').replace(/\r/g, '&#13;').replace(/\t/g, '&#9;'); }
  /** One line of text as ODF paragraph content (runs of spaces -> text:s, tabs -> text:tab). */
  function paraXml(line) {
    let out = '';
    const s = stripInvalid(line);
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (ch === '\t') { out += '<text:tab/>'; i++; continue; }
      if (ch === ' ' && (i === 0 || s[i + 1] === ' ' || i === s.length - 1)) {
        let j = i; while (s[j] === ' ') j++;
        let n = j - i;
        if (i > 0 && n > 1) { out += ' '; n--; }
        if (n) out += n === 1 ? '<text:s/>' : '<text:s text:c="' + n + '"/>';
        i = j; continue;
      }
      let j = i; while (j < s.length && s[j] !== '\t' && !(s[j] === ' ' && (s[j + 1] === ' ' || j === s.length - 1))) j++;
      out += escX(s.slice(i, j)); i = j;
    }
    return out;
  }
  function parasXml(text) { return String(text).split(/\r\n|\r|\n/).map(function (l) { return '<text:p>' + paraXml(l) + '</text:p>'; }).join(''); }

  const NS = 'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" ' +
    'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" ' +
    'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" ' +
    'xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0" ' +
    'xmlns:number="urn:oasis:names:tc:opendocument:xmlns:datastyle:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" ' +
    'xmlns:of="urn:oasis:names:tc:opendocument:xmlns:of:1.2" xmlns:tableooo="http://openoffice.org/2009/table" ' +
    'xmlns:config="urn:oasis:names:tc:opendocument:xmlns:config:1.0" xmlns:ooo="http://openoffice.org/2004/office"';
  const HEAD = '<?xml version="1.0" encoding="UTF-8"?>\n';

  function borderSpec(b) {
    const w = b.s === 'thick' ? '2.5pt' : b.s === 'medium' ? '1.75pt' : b.s === 'double' ? '2.01pt' : b.s === 'hair' ? '0.5pt' : '0.74pt';
    const kind = b.s === 'double' ? 'double' : b.s === 'dashed' ? 'dashed' : (b.s === 'dotted' || b.s === 'hair') ? 'dotted' : 'solid';
    return w + ' ' + kind + ' ' + (/^#[0-9a-f]{6}$/i.test(b.c || '') ? b.c : '#000000');
  }
  function isDateNf(nf) { return !!nf && OX.NumFmt.isDateFormat(nf); }
  function nfHasDate(nf) { const c = nf.replace(/"[^"]*"|\\.|\[[^\]]*\]/g, ''); return /[dy]/i.test(c) || /m{3,}/i.test(c); }
  function nfKind(nf) {
    if (!nf) return 'float';
    if (isDateNf(nf)) return nfHasDate(nf) ? 'date' : 'time';
    const sec = splitSections(nf)[0].replace(/"[^"]*"|\\./g, '');
    if (/%/.test(sec)) return 'percentage';
    if (currencyOf(splitSections(nf)[0])) return 'currency';
    return 'float';
  }

  function write(wb, opts) {
    opts = opts || {};
    const enc = function (s) { return OX.Utf8.encode(s); };
    // ---- styles registry
    const cellStyles = new Map(); // style obj -> name
    const cellStyleXml = [];
    const dataStyles = new Map(); // nf -> {name, kind, code}
    const dataXml = [];
    const colStyles = new Map(), colXml = [];
    const rowStyles = new Map(), rowXml = [];
    const dataStyle = function (nf) {
      if (!nf || nf === 'General') return null;
      let d = dataStyles.get(nf);
      if (d === undefined) {
        try {
          const name = 'N' + (dataStyles.size + 1);
          const ds = nfToDataStyle(nf, name);
          d = { name: name, kind: ds.kind, code: ds.code };
          dataXml.push(ds.xml);
        } catch (e) { d = null; }
        dataStyles.set(nf, d);
      }
      return d;
    };
    const cellStyle = function (s) {
      if (!s) return null;
      let nm = cellStyles.get(s);
      if (nm !== undefined) return nm;
      nm = 'ce' + (cellStyles.size + 1);
      cellStyles.set(s, nm);
      const ds = dataStyle(s.nf);
      let x = '<style:style style:name="' + nm + '" style:family="table-cell" style:parent-style-name="Default"' + (ds ? ' style:data-style-name="' + ds.name + '"' : '') + '>';
      let cp = '';
      if (s.fill && /^#[0-9a-f]{6}$/i.test(s.fill)) cp += ' fo:background-color="' + s.fill + '"';
      [['bl', 'fo:border-left'], ['br', 'fo:border-right'], ['bt', 'fo:border-top'], ['bb', 'fo:border-bottom']].forEach(function (p) { if (s[p[0]] && s[p[0]].s) cp += ' ' + p[1] + '="' + borderSpec(s[p[0]]) + '"'; });
      if (s.va) cp += ' style:vertical-align="' + (s.va === 'top' ? 'top' : s.va === 'bottom' ? 'bottom' : 'middle') + '"';
      if (s.wrap) cp += ' fo:wrap-option="wrap"';
      if (s.rot && s.rot !== 255) cp += ' style:rotation-angle="' + ((Math.round(s.rot) + 360) % 360) + '"';
      if (s.ha) cp += ' style:text-align-source="fix" style:repeat-content="false"';
      if (cp) x += '<style:table-cell-properties' + cp + '/>';
      let pp = '';
      if (s.ha) pp += ' fo:text-align="' + (s.ha === 'center' || s.ha === 'middle' ? 'center' : s.ha === 'right' ? 'end' : s.ha === 'justify' ? 'justify' : 'start') + '"';
      if (s.ind) pp += ' fo:margin-left="' + (Math.round(s.ind * 9 * 100) / 100) + 'pt"';
      if (pp) x += '<style:paragraph-properties' + pp + '/>';
      let tp = '';
      if (s.b) tp += ' fo:font-weight="bold" style:font-weight-asian="bold" style:font-weight-complex="bold"';
      if (s.i) tp += ' fo:font-style="italic" style:font-style-asian="italic" style:font-style-complex="italic"';
      if (s.u) tp += ' style:text-underline-style="solid" style:text-underline-width="auto" style:text-underline-color="font-color"' + (s.u === 'double' ? ' style:text-underline-type="double"' : '');
      if (s.st) tp += ' style:text-line-through-style="solid"';
      if (s.color && /^#[0-9a-f]{6}$/i.test(s.color)) tp += ' fo:color="' + s.color + '"';
      if (s.sz) tp += ' fo:font-size="' + s.sz + 'pt" style:font-size-asian="' + s.sz + 'pt" style:font-size-complex="' + s.sz + 'pt"';
      if (s.font) tp += ' fo:font-family="' + escA(/\s/.test(s.font) ? "'" + s.font + "'" : s.font) + '"';
      if (tp) x += '<style:text-properties' + tp + '/>';
      x += '</style:style>';
      cellStyleXml.push(x);
      return nm;
    };
    const colStyle = function (px) {
      let nm = colStyles.get(px);
      if (!nm) { nm = 'co' + (colStyles.size + 1); colStyles.set(px, nm); colXml.push('<style:style style:name="' + nm + '" style:family="table-column"><style:table-column-properties fo:break-before="auto" style:column-width="' + inStr(px / 96) + '"/></style:style>'); }
      return nm;
    };
    const colBreakStyle = function (px) {
      const k = 'b' + px;
      let nm = colStyles.get(k);
      if (!nm) { nm = 'co' + (colStyles.size + 1); colStyles.set(k, nm); colXml.push('<style:style style:name="' + nm + '" style:family="table-column"><style:table-column-properties fo:break-before="page" style:column-width="' + inStr(px / 96) + '"/></style:style>'); }
      return nm;
    };
    const rowStyle = function (px, custom, brk) {
      const k = px + '|' + (custom ? 1 : 0) + '|' + (brk ? 1 : 0);
      let nm = rowStyles.get(k);
      if (!nm) {
        nm = 'ro' + (rowStyles.size + 1); rowStyles.set(k, nm);
        rowXml.push('<style:style style:name="' + nm + '" style:family="table-row"><style:table-row-properties style:row-height="' + inStr(px / 96) + '" fo:break-before="' + (brk ? 'page' : 'auto') + '" style:use-optimal-row-height="' + (custom ? 'false' : 'true') + '"/></style:style>');
      }
      return nm;
    };
    const tableStyleXml = [];
    const masterXml = [], pageLayoutXml = [];

    // ---- content
    const out = OX.Utf8.builder();
    const body = OX.Utf8.builder();
    const settingsTables = [];
    wb.sheets.forEach(function (sh, si) {
      const ps = sh.pageSetup || null;
      const master = ps ? 'PageStyle_' + (si + 1) : 'Default';
      if (ps) writePageStyle(ps, master, 'pm' + (si + 2), pageLayoutXml, masterXml);
      const tsName = 'ta' + (si + 1);
      tableStyleXml.push('<style:style style:name="' + tsName + '" style:family="table" style:master-page-name="' + master + '"><style:table-properties table:display="' + (sh.hidden ? 'false' : 'true') + '" style:writing-mode="lr-tb"' + (sh.tabColor && /^#[0-9a-f]{6}$/i.test(sh.tabColor) ? ' tableooo:tab-color="' + sh.tabColor + '"' : '') + '/></style:style>');
      let printRanges = '';
      if (ps && ps.printArea && ps.printArea.length) printRanges = ps.printArea.map(function (a) { return ofRef({ kind: 'range', sheet: sh.name, r1: a.r1, c1: a.c1, r2: a.r2, c2: a.c2, a: [true, true, true, true] }).slice(1, -1); }).join(' ');
      body.push('<table:table table:name="' + escA(sh.name) + '" table:style-name="' + tsName + '"' + (printRanges ? ' table:print-ranges="' + escA(printRanges) + '"' : '') + '>');
      // extent
      const keys = [];
      sh.cells.forEach(function (cell, k) { keys.push(k); });
      keys.sort(function (a, b) { return a - b; });
      let maxR = -1, maxC = -1;
      keys.forEach(function (k) { const r = Math.floor(k / 16384), c = k % 16384; if (r > maxR) maxR = r; if (c > maxC) maxC = c; });
      sh.merges.forEach(function (m) { if (m.r2 > maxR) maxR = m.r2; if (m.c2 > maxC) maxC = m.c2; });
      const colBreaks = new Set(ps && ps.colBreaks || []), rowBreaks = new Set(ps && ps.rowBreaks || []);
      let colMax = maxC;
      sh.colWidths.forEach(function (v, c) { if (c > colMax) colMax = c; });
      sh.hiddenCols.forEach(function (c) { if (c > colMax) colMax = c; });
      sh.colStyles.forEach(function (v, c) { if (c > colMax) colMax = c; });
      colBreaks.forEach(function (c) { if (c > colMax) colMax = c; });
      colMax = Math.min(colMax, OX.MAX_COLS - 1);
      // columns
      const defW = sh.defaultColWidth || 64;
      let prev = null, run = 0;
      const flushCol = function () {
        if (!prev) return;
        body.push('<table:table-column table:style-name="' + prev.st + '"' + (run > 1 ? ' table:number-columns-repeated="' + run + '"' : '') + (prev.hidden ? ' table:visibility="collapse"' : '') + ' table:default-cell-style-name="' + (prev.def || 'Default') + '"/>');
      };
      for (let c = 0; c <= Math.max(colMax, 0); c++) {
        const w = sh.colWidths.has(c) ? sh.colWidths.get(c) : defW;
        const cur = { st: colBreaks.has(c) ? colBreakStyle(w) : colStyle(w), hidden: sh.hiddenCols.has(c), def: cellStyle(sh.colStyles.get(c) || null) };
        if (prev && prev.st === cur.st && prev.hidden === cur.hidden && prev.def === cur.def) run++;
        else { flushCol(); prev = cur; run = 1; }
      }
      flushCol();
      // rows
      const rowSet = new Set();
      sh.rowHeights.forEach(function (v, r) { rowSet.add(r); });
      sh.hiddenRows.forEach(function (r) { rowSet.add(r); });
      if (sh.filterHidden) sh.filterHidden.forEach(function (r) { rowSet.add(r); });
      rowBreaks.forEach(function (r) { rowSet.add(r); });
      let rowMax = maxR;
      rowSet.forEach(function (r) { if (r > rowMax) rowMax = r; });
      rowMax = Math.min(rowMax, OX.MAX_ROWS - 1);
      const covered = new Map(); // key -> true for covered positions
      const anchors = new Map();
      sh.merges.forEach(function (m) {
        anchors.set(m.r1 * 16384 + m.c1, m);
        const area = (m.r2 - m.r1 + 1) * (m.c2 - m.c1 + 1);
        if (area > 4e6) return;
        for (let r = m.r1; r <= m.r2; r++) for (let c = m.c1; c <= m.c2; c++) if (r !== m.r1 || c !== m.c1) covered.set(r * 16384 + c, true);
      });
      // keys per row incl. covered positions
      const byRow = new Map();
      const addKey = function (k) { const r = Math.floor(k / 16384); let a = byRow.get(r); if (!a) byRow.set(r, a = []); a.push(k); };
      keys.forEach(addKey);
      covered.forEach(function (v, k) { if (!sh.cells.has(k)) addKey(k); });
      anchors.forEach(function (m, k) { if (!sh.cells.has(k)) addKey(k); });
      const defH = sh.defaultRowHeight || 20;
      const defRowStyle = rowStyle(defH, false, false);
      let emptyRun = 0, emptyStyle = null, emptyHidden = false;
      const flushEmpty = function () {
        if (!emptyRun) return;
        body.push('<table:table-row table:style-name="' + emptyStyle + '"' + (emptyRun > 1 ? ' table:number-rows-repeated="' + emptyRun + '"' : '') + (emptyHidden ? ' table:visibility="collapse"' : '') + '><table:table-cell' + (colMax > 0 ? ' table:number-columns-repeated="' + (colMax + 1) + '"' : '') + '/></table:table-row>');
        emptyRun = 0;
      };
      for (let r = 0; r <= rowMax; r++) {
        const custom = sh.rowHeights.has(r);
        const rs = (custom || rowBreaks.has(r)) ? rowStyle(custom ? sh.rowHeights.get(r) : defH, custom, rowBreaks.has(r)) : defRowStyle;
        const hidden = sh.hiddenRows.has(r) || (sh.filterHidden && sh.filterHidden.has(r));
        const ks = byRow.get(r);
        if (!ks) {
          if (emptyRun && (emptyStyle !== rs || emptyHidden !== hidden)) flushEmpty();
          emptyRun++; emptyStyle = rs; emptyHidden = hidden;
          continue;
        }
        flushEmpty();
        ks.sort(function (a, b) { return a - b; });
        body.push('<table:table-row table:style-name="' + rs + '"' + (hidden ? ' table:visibility="collapse"' : '') + '>');
        let col = 0;
        for (let i = 0; i < ks.length; i++) {
          const k = ks[i];
          if (i && ks[i - 1] === k) continue;
          const c = k % 16384;
          if (c > col) body.push('<table:table-cell' + (c - col > 1 ? ' table:number-columns-repeated="' + (c - col) + '"' : '') + '/>');
          body.push(cellXml(sh, k, covered.has(k), anchors.get(k)));
          col = c + 1;
        }
        body.push('</table:table-row>');
      }
      flushEmpty();
      if (rowMax < 0) body.push('<table:table-row table:style-name="' + defRowStyle + '"><table:table-cell/></table:table-row>');
      // sheet-scoped names
      const scoped = [];
      wb.names.forEach(function (d) { if (d.sheet && d.sheet.toLowerCase() === sh.name.toLowerCase()) scoped.push(d); });
      if (scoped.length) body.push('<table:named-expressions>' + scoped.map(function (d) { return namedXml(d, sh.name); }).join('') + '</table:named-expressions>');
      body.push('</table:table>');
      settingsTables.push(sh);
    });
    const globalNames = [];
    wb.names.forEach(function (d) { if (!d.sheet) globalNames.push(d); });
    if (globalNames.length) body.push('<table:named-expressions>' + globalNames.map(function (d) { return namedXml(d, wb.sheets[0] && wb.sheets[0].name); }).join('') + '</table:named-expressions>');

    function cellXml(sh, k, isCovered, merge) {
      const cell = sh.cells.get(k);
      const tag = isCovered ? 'table:covered-table-cell' : 'table:table-cell';
      let a = '';
      if (merge && !isCovered) a += ' table:number-columns-spanned="' + (merge.c2 - merge.c1 + 1) + '" table:number-rows-spanned="' + (merge.r2 - merge.r1 + 1) + '"';
      if (!cell) return '<' + tag + a + '/>';
      const st = cell.s || null;
      const sn = cellStyle(st);
      if (sn) a += ' table:style-name="' + sn + '"';
      let inner = '';
      let v;
      if (cell.f) {
        try { a += ' table:formula="' + escA(toOpenFormula(cell.f)) + '"'; }
        catch (e) { /* not representable: write the cached value only */ }
        v = cell.arr ? cell.arr[0][0] : cell.val;
      } else v = cell.v;
      if (v !== null && v !== undefined) {
        if (typeof v === 'number' && isFinite(v)) {
          const nf = st && st.nf;
          let kind = nfKind(nf);
          if (kind === 'date') {
            const iso = v >= 1 ? serialToIso(v) : null;
            if (iso) a += ' office:value-type="date" office:date-value="' + iso + '"';
            else kind = 'float';
          } else if (kind === 'time') a += ' office:value-type="time" office:time-value="' + fractionToDuration(v) + '"';
          if (kind === 'currency') {
            const ds = dataStyle(nf);
            a += ' office:value-type="currency"' + (ds && ds.code ? ' office:currency="' + ds.code + '"' : '') + ' office:value="' + OX.numToString(v) + '"';
          } else if (kind === 'percentage') a += ' office:value-type="percentage" office:value="' + OX.numToString(v) + '"';
          else if (kind === 'float') a += ' office:value-type="float" office:value="' + OX.numToString(v) + '"';
          const disp = safeFormat(v, nf);
          inner = '<text:p>' + paraXml(disp) + '</text:p>';
        } else if (typeof v === 'boolean') {
          a += ' office:value-type="boolean" office:boolean-value="' + (v ? 'true' : 'false') + '"';
          inner = '<text:p>' + (v ? 'TRUE' : 'FALSE') + '</text:p>';
        } else if (v instanceof OX.FormulaError) {
          a += cell.f ? ' office:value-type="float" office:value="0"' : ' office:value-type="string"';
          inner = '<text:p>' + escX(v.code) + '</text:p>';
        } else {
          a += ' office:value-type="string"';
          inner = parasXml(String(v));
        }
      }
      if (cell.n) inner = '<office:annotation><text:p>' + paraXml(String(cell.n).split(/\r?\n/)[0]) + '</text:p>' + String(cell.n).split(/\r?\n/).slice(1).map(function (l) { return '<text:p>' + paraXml(l) + '</text:p>'; }).join('') + '</office:annotation>' + inner;
      return inner ? '<' + tag + a + '>' + inner + '</' + tag + '>' : '<' + tag + a + '/>';
    }
    function namedXml(d, host) {
      const ast = d.ast;
      if (ast && ast.t === 'ref') {
        const sheet = ast.sheet || host;
        const r = ofRef(Object.assign({}, ast, { sheet: sheet })).slice(1, -1);
        const base = '$' + ofSheet(sheet) + '.$' + OX.colToName(ast.c1) + '$' + (ast.r1 + 1);
        return '<table:named-range table:name="' + escA(d.name) + '" table:base-cell-address="' + escA(base) + '" table:cell-range-address="' + escA(r) + '"/>';
      }
      try { return '<table:named-expression table:name="' + escA(d.name) + '" table:base-cell-address="$' + escA(ofSheet(host || 'Sheet1')) + '.$A$1" table:expression="' + escA(toOpenFormula(ast)) + '"/>'; }
      catch (e) { return ''; }
    }

    out.push(HEAD + '<office:document-content ' + NS + ' office:version="1.2"><office:scripts/>');
    out.push('<office:font-face-decls/>');
    out.push('<office:automatic-styles>');
    // data styles must be emitted before referencing cell styles (all are known only after the body pass)
    const autoStylesPos = out;
    void autoStylesPos;
    const bodyBytes = body.toBytes();
    out.push(dataXml.join('') + colXml.join('') + rowXml.join('') + tableStyleXml.join('') + cellStyleXml.join(''));
    out.push('</office:automatic-styles><office:body><office:spreadsheet>');
    out.push('<table:calculation-settings table:automatic-find-labels="false"/>');
    out.pushBytes(bodyBytes);
    out.push('</office:spreadsheet></office:body></office:document-content>');
    const content = out.toBytes();

    const styles = HEAD + '<office:document-styles ' + NS + ' office:version="1.2"><office:font-face-decls/>' +
      '<office:styles><style:default-style style:family="table-cell"><style:table-cell-properties style:decimal-places="2"/><style:paragraph-properties style:tab-stop-distance="0.5in"/><style:text-properties fo:font-size="11pt" fo:font-family="Calibri"/></style:default-style>' +
      '<style:style style:name="Default" style:family="table-cell"/></office:styles>' +
      '<office:automatic-styles><style:page-layout style:name="pm1"><style:page-layout-properties style:writing-mode="lr-tb"/>' +
      '<style:header-style><style:header-footer-properties fo:min-height="0.2953in" fo:margin-bottom="0.0984in"/></style:header-style>' +
      '<style:footer-style><style:header-footer-properties fo:min-height="0.2953in" fo:margin-top="0.0984in"/></style:footer-style></style:page-layout>' +
      pageLayoutXml.join('') + '</office:automatic-styles>' +
      '<office:master-styles><style:master-page style:name="Default" style:page-layout-name="pm1"><style:header style:display="false"/><style:footer style:display="false"/></style:master-page>' +
      masterXml.join('') + '</office:master-styles></office:document-styles>';

    const props = wb.props || {};
    const now = new Date().toISOString().replace(/\.\d+Z$/, '');
    const meta = HEAD + '<office:document-meta ' + NS + ' office:version="1.2"><office:meta><meta:generator>OpenSheet</meta:generator>' +
      (props.title ? '<dc:title>' + escX(props.title) + '</dc:title>' : '') +
      (props.author ? '<meta:initial-creator>' + escX(props.author) + '</meta:initial-creator><dc:creator>' + escX(props.author) + '</dc:creator>' : '') +
      '<meta:creation-date>' + escX(props.created || now) + '</meta:creation-date><dc:date>' + now + '</dc:date></office:meta></office:document-meta>';

    const ci = function (name, type, v) { return '<config:config-item config:name="' + name + '" config:type="' + type + '">' + escX(String(v)) + '</config:config-item>'; };
    const active = wb.sheets[wb.activeSheet || 0] || wb.sheets[0];
    const settings = HEAD + '<office:document-settings ' + NS + ' office:version="1.2"><office:settings><config:config-item-set config:name="ooo:view-settings">' +
      '<config:config-item-map-indexed config:name="Views"><config:config-item-map-entry>' + ci('ViewId', 'string', 'view1') +
      '<config:config-item-map-named config:name="Tables">' + settingsTables.map(function (sh) {
      const fr = sh.freezeRows || 0, fc = sh.freezeCols || 0;
      return '<config:config-item-map-entry config:name="' + escA(sh.name) + '">' +
          ci('HorizontalSplitMode', 'short', fc ? 2 : 0) + ci('VerticalSplitMode', 'short', fr ? 2 : 0) +
          ci('HorizontalSplitPosition', 'int', fc) + ci('VerticalSplitPosition', 'int', fr) +
          ci('ActiveSplitRange', 'short', fr && fc ? 3 : fr ? 2 : fc ? 3 : 2) + ci('PositionLeft', 'int', 0) + ci('PositionRight', 'int', fc) +
          ci('PositionTop', 'int', 0) + ci('PositionBottom', 'int', fr) + ci('ShowGrid', 'boolean', sh.showGrid === false ? 'false' : 'true') +
          ci('ZoomType', 'short', 0) + ci('ZoomValue', 'int', Math.round((sh.zoom || 1) * 100)) +
          '</config:config-item-map-entry>';
    }).join('') + '</config:config-item-map-named>' + ci('ActiveTable', 'string', active ? active.name : '') +
      ci('ShowGrid', 'boolean', 'true') + ci('HasColumnRowHeaders', 'boolean', 'true') + ci('HasSheetTabs', 'boolean', 'true') +
      '</config:config-item-map-entry></config:config-item-map-indexed></config:config-item-set></office:settings></office:document-settings>';

    const manifest = HEAD + '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2">' +
      '<manifest:file-entry manifest:full-path="/" manifest:version="1.2" manifest:media-type="' + MIME + '"/>' +
      '<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>' +
      '<manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/>' +
      '<manifest:file-entry manifest:full-path="meta.xml" manifest:media-type="text/xml"/>' +
      '<manifest:file-entry manifest:full-path="settings.xml" manifest:media-type="text/xml"/>' +
      '</manifest:manifest>';
    return OX.Zip.write([
      { name: 'mimetype', data: enc(MIME), store: true },
      { name: 'META-INF/manifest.xml', data: enc(manifest) },
      { name: 'content.xml', data: content },
      { name: 'styles.xml', data: enc(styles) },
      { name: 'meta.xml', data: enc(meta) },
      { name: 'settings.xml', data: enc(settings) }
    ], { level: opts.level === undefined ? 6 : opts.level });
  }
  function safeFormat(v, nf) {
    try { return OX.NumFmt.format(v, nf || null).text; } catch (e) { return OX.numToString(v); }
  }

  function writePageStyle(ps, master, plName, plXml, mXml) {
    const paper = PAPERS[ps.paper] || PAPERS.letter;
    const land = ps.orientation === 'landscape';
    const w = land ? paper[1] : paper[0], h = land ? paper[0] : paper[1];
    const mg = Object.assign({ top: 0.75, bottom: 0.75, left: 0.7, right: 0.7, header: 0.3, footer: 0.3 }, ps.margins || {});
    const hasH = ps.header && (ps.header.left || ps.header.center || ps.header.right);
    const hasF = ps.footer && (ps.footer.left || ps.footer.center || ps.footer.right);
    const hh = Math.max(0.1, mg.top - mg.header), fh = Math.max(0.1, mg.bottom - mg.footer);
    let p = ' fo:page-width="' + inStr(w) + '" fo:page-height="' + inStr(h) + '" style:print-orientation="' + (land ? 'landscape' : 'portrait') + '"';
    p += ' fo:margin-top="' + inStr(hasH ? mg.header : mg.top) + '" fo:margin-bottom="' + inStr(hasF ? mg.footer : mg.bottom) + '" fo:margin-left="' + inStr(mg.left) + '" fo:margin-right="' + inStr(mg.right) + '"';
    if (ps.fitToPage) {
      const fw = ps.fitWidth === undefined ? 1 : ps.fitWidth, fhh = ps.fitHeight === undefined ? 1 : ps.fitHeight;
      if (fw || fhh) p += ' style:scale-to-X="' + (fw || 0) + '" style:scale-to-Y="' + (fhh || 0) + '"';
    } else if (ps.scale && ps.scale !== 100) p += ' style:scale-to="' + ps.scale + '%"';
    const pr = ['annotations', 'charts', 'drawings', 'objects', 'zero-values'];
    if (ps.gridlines) pr.push('grid');
    if (ps.headings) pr.push('headers');
    p += ' style:print="' + pr.join(' ') + '"';
    if (ps.centerH || ps.centerV) p += ' style:table-centering="' + (ps.centerH && ps.centerV ? 'both' : ps.centerH ? 'horizontal' : 'vertical') + '"';
    if (ps.pageOrder === 'overThenDown') p += ' style:print-page-order="ltr"';
    if (ps.firstPageNumber) p += ' style:first-page-number="' + ps.firstPageNumber + '"';
    p += ' style:writing-mode="lr-tb"';
    plXml.push('<style:page-layout style:name="' + plName + '"><style:page-layout-properties' + p + '/>' +
      '<style:header-style><style:header-footer-properties fo:min-height="' + inStr(hh * 0.6) + '" fo:margin-bottom="' + inStr(hh * 0.4) + '"/></style:header-style>' +
      '<style:footer-style><style:header-footer-properties fo:min-height="' + inStr(fh * 0.6) + '" fo:margin-top="' + inStr(fh * 0.4) + '"/></style:footer-style></style:page-layout>');
    const region = function (tag, text) { return '<style:' + tag + '>' + String(text || '').split('\n').map(function (l) { return '<text:p>' + hfXml(l) + '</text:p>'; }).join('') + '</style:' + tag + '>'; };
    const hf = function (tag, o) {
      if (!o || !(o.left || o.center || o.right)) return '<style:' + tag + ' style:display="false"/>';
      return '<style:' + tag + '>' + region('region-left', o.left) + region('region-center', o.center) + region('region-right', o.right) + '</style:' + tag + '>';
    };
    mXml.push('<style:master-page style:name="' + master + '" style:page-layout-name="' + plName + '">' + hf('header', ps.header) + hf('footer', ps.footer) + '</style:master-page>');
  }
  function hfXml(line) {
    const CODES = { '&[Page]': '<text:page-number>1</text:page-number>', '&[Pages]': '<text:page-count>1</text:page-count>', '&[Date]': '<text:date/>', '&[Time]': '<text:time/>', '&[File]': '<text:file-name text:display="name-and-extension"/>', '&[Path]': '<text:file-name text:display="path"/>', '&[Tab]': '<text:sheet-name/>' };
    let out = '';
    const re = /&\[(Page|Pages|Date|Time|File|Path|Tab)\]/g;
    let last = 0, m;
    while ((m = re.exec(line))) { out += paraXml(line.slice(last, m.index)) + CODES[m[0]]; last = m.index + m[0].length; }
    return out + paraXml(line.slice(last));
  }

  OX.ODS = {
    read: read, write: write, toOpenFormula: toOpenFormula, fromOpenFormula: fromOpenFormula,
    MIME: MIME, _nfToDataStyle: nfToDataStyle, _isoToSerial: isoToSerial, _parseXml: parseXml
  };
})(globalThis.OX = globalThis.OX || {});
