/* Number format engine (Excel format codes) and typed-input parsing.
 * OX.NumFmt.format(value, code) -> { text, color }
 * OX.NumFmt.parseInput(text)    -> { value, fmt } | { formula } | null */
(function (OX) {
  'use strict';

  const COLORS = { black: '#000000', blue: '#0000FF', cyan: '#00FFFF', green: '#00FF00', magenta: '#FF00FF', red: '#FF0000', white: '#FFFFFF', yellow: '#FFFF00' };
  const INDEXED = ['#000000', '#FFFFFF', '#FF0000', '#00FF00', '#0000FF', '#FFFF00', '#FF00FF', '#00FFFF', '#800000', '#008000', '#000080', '#808000', '#800080', '#008080', '#C0C0C0', '#808080',
    '#9999FF', '#993366', '#FFFFCC', '#CCFFFF', '#660066', '#FF8080', '#0066CC', '#CCCCFF', '#000080', '#FF00FF', '#FFFF00', '#00FFFF', '#800080', '#800000', '#008080', '#0000FF',
    '#00CCFF', '#CCFFFF', '#CCFFCC', '#FFFF99', '#99CCFF', '#FF99CC', '#CC99FF', '#FFCC99', '#3366FF', '#33CCCC', '#99CC00', '#FFCC00', '#FF9900', '#FF6600', '#666699', '#969696',
    '#003366', '#339966', '#003300', '#333300', '#993300', '#993366', '#333399', '#333333'];

  // ---------- Exact decimal rounding (half away from zero at 15 significant digits) ----------
  function decimalDigits(x) {
    if (x === 0) return { digits: '0', exp: 1 };
    const s = x.toExponential(14);
    const i = s.indexOf('e');
    let digits = s.slice(0, i).replace('.', '');
    const exp = parseInt(s.slice(i + 1), 10) + 1; // value = 0.digits * 10^exp
    digits = digits.replace(/0+$/, '') || '0';
    return { digits: digits, exp: exp };
  }

  // abs(x) rounded to n decimals -> {int: '123', frac: '4500'}
  function fixedParts(x, n) {
    x = Math.abs(x);
    let dd = decimalDigits(x), d = dd.digits, exp = dd.exp;
    if (x === 0) return { int: '0', frac: '0'.repeat(n) };
    let keep = exp + n;
    if (keep < 0) return { int: '0', frac: '0'.repeat(n) };
    if (d.length > keep) {
      const up = d.charCodeAt(keep) >= 53;
      d = d.slice(0, keep);
      if (up) {
        const arr = d.split('');
        let i = arr.length - 1;
        while (i >= 0) {
          if (arr[i] === '9') { arr[i] = '0'; i--; } else { arr[i] = String.fromCharCode(arr[i].charCodeAt(0) + 1); break; }
        }
        if (i < 0) { arr.unshift('1'); exp++; keep++; }
        d = arr.join('');
      }
    }
    while (d.length < keep) d += '0';
    let ip, fp;
    if (exp > 0) { ip = d.slice(0, exp); fp = d.slice(exp); }
    else { ip = '0'; fp = '0'.repeat(-exp) + d; fp = fp.slice(0, n); }
    ip = ip.replace(/^0+(?=\d)/, '');
    if (ip === '') ip = '0';
    while (fp.length < n) fp += '0';
    return { int: ip, frac: fp };
  }
  OX.fixedParts = fixedParts;

  OX.roundHalfAway = function (x, n) {
    if (!isFinite(x)) return x;
    if (n > 15) return x;
    if (n >= 0) {
      const p = fixedParts(x, n);
      const v = parseFloat(p.int + (n > 0 ? '.' + p.frac : ''));
      return x < 0 ? -v : v;
    }
    const f = Math.pow(10, -n);
    const p = fixedParts(x / f, 0);
    const v = parseFloat(p.int) * f;
    return x < 0 ? -v : v;
  };

  function groupThousands(s) {
    let out = '';
    for (let i = 0; i < s.length; i++) {
      if (i > 0 && (s.length - i) % 3 === 0) out += ',';
      out += s[i];
    }
    return out;
  }

  // ---------- General format ----------
  function stripDec(o) {
    const e = o.indexOf('E');
    let m = e >= 0 ? o.slice(0, e) : o;
    const ex = e >= 0 ? o.slice(e) : '';
    if (m.indexOf('.') >= 0) m = m.replace(/0+$/, '').replace(/\.$/, '');
    return m + ex;
  }
  function normExp(o) {
    return o.toUpperCase().replace(/E([+-])(\d)$/, 'E$10$2');
  }
  // Excel's General format (standard column width): up to 11 characters, switching to scientific
  // notation when plain notation would lose too many significant digits.
  function formatGeneral(v, maxLen) {
    if (maxLen && maxLen !== 11) return formatGeneralFit(v, maxLen);
    if (v === 0) return '0';
    const a = Math.abs(v);
    const V = Math.floor(Math.log10(a));
    const w = v < 0 ? 12 : 11;
    let o;
    if (V >= -4 && V <= -1) {
      o = stripDec(v.toPrecision(10 + V));
      if (o.length > w) o = stripDec(normExp(v.toExponential(5)));
    } else if (Math.abs(V) <= 9) {
      o = stripDec(v.toFixed(12));
      if (o.length > w) { o = stripDec(v.toPrecision(10)); if (/e/.test(o)) o = stripDec(normExp(o)); }
      if (o.length > w) o = stripDec(normExp(v.toExponential(5)));
    } else if (V === 10) {
      o = stripDec(v.toFixed(10).substr(0, 12));
      if (o.length > w) o = stripDec(normExp(v.toExponential(5)));
    } else {
      o = stripDec(normExp(v.toExponential(5)));
    }
    return o;
  }
  // Narrow-column variant: fit into maxLen characters, dropping decimals first.
  function formatGeneralFit(v, maxLen) {
    if (v === 0) return '0';
    const neg = v < 0, a = Math.abs(v);
    const sign = neg ? '-' : '';
    const budget = maxLen - (neg ? 1 : 0);
    if (a >= 1e-9 && a < 1e11) {
      const intDigits = a >= 1 ? Math.floor(Math.log10(a)) + 1 : 1;
      let dec = Math.max(0, budget - intDigits - 1);
      dec = Math.min(dec, Math.max(0, 15 - intDigits + (a < 1 ? countLeadingZeros(a) : 0)));
      const p = fixedParts(a, dec);
      let s = p.int + (dec > 0 ? '.' + p.frac : '');
      if (s.indexOf('.') >= 0) s = s.replace(/0+$/, '').replace(/\.$/, '');
      if (s.length <= budget && !(s === '0' && a !== 0)) return sign + s;
    }
    // scientific
    let e = Math.floor(Math.log10(a));
    let mantDigits = Math.max(0, budget - 6); // "d.ddE+XX"
    for (; mantDigits >= 0; mantDigits--) {
      let m = a / Math.pow(10, e);
      let p = fixedParts(m, mantDigits);
      let ee = e;
      if (p.int === '10') { ee += 1; p = fixedParts(a / Math.pow(10, ee), mantDigits); }
      let ms = p.int + (mantDigits > 0 ? '.' + p.frac : '');
      if (ms.indexOf('.') >= 0) ms = ms.replace(/0+$/, '').replace(/\.$/, '');
      const es = (ee < 0 ? '-' : '+') + (Math.abs(ee) < 10 ? '0' : '') + Math.abs(ee);
      const out = ms + 'E' + es;
      if (out.length <= budget || mantDigits === 0) return sign + out;
    }
    return sign + a.toExponential();
  }
  function countLeadingZeros(a) {
    let n = 0;
    while (a < 0.1 && n < 20) { a *= 10; n++; }
    return n;
  }
  OX.formatGeneral = formatGeneral;

  // ---------- Format code compiler ----------
  const cache = new Map();

  function splitSections(code) {
    const out = [];
    let cur = '', inQ = false, inB = false;
    for (let i = 0; i < code.length; i++) {
      const ch = code[i];
      if (ch === '\\' && !inQ && i + 1 < code.length) { cur += ch + code[i + 1]; i++; continue; }
      if (ch === '"' && !inB) inQ = !inQ;
      else if (ch === '[' && !inQ) inB = true;
      else if (ch === ']' && !inQ) inB = false;
      if (ch === ';' && !inQ && !inB) { out.push(cur); cur = ''; continue; }
      cur += ch;
    }
    out.push(cur);
    return out;
  }

  function tokenizeSection(src) {
    const toks = [];
    const sec = { tokens: toks, color: null, cond: null, isDate: false, isText: false, hasAmPm: false, elapsed: false, isGeneral: false, src: src };
    let i = 0;
    const lower = src.toLowerCase();
    while (i < src.length) {
      const ch = src[i];
      const lc = lower[i];
      if (ch === '"') {
        let j = i + 1, s = '';
        while (j < src.length && src[j] !== '"') s += src[j++];
        toks.push({ t: 'lit', v: s }); i = j + 1; continue;
      }
      if (ch === '\\') { if (i + 1 < src.length) toks.push({ t: 'lit', v: src[i + 1] }); i += 2; continue; }
      if (ch === '_') { toks.push({ t: 'lit', v: ' ' }); i += 2; continue; }
      if (ch === '*') { toks.push({ t: 'fill', v: src[i + 1] || ' ' }); i += 2; continue; }
      if (ch === '[') {
        const j = src.indexOf(']', i);
        if (j < 0) { toks.push({ t: 'lit', v: src.slice(i) }); break; }
        const inner = src.slice(i + 1, j);
        const il = inner.toLowerCase();
        if (COLORS[il]) sec.color = COLORS[il];
        else if (/^color\s*\d+$/.test(il)) { const n = parseInt(il.replace(/\D/g, ''), 10); sec.color = INDEXED[(n - 1) % INDEXED.length] || null; }
        else if (/^(<=|>=|<>|<|>|=)\s*-?[\d.]+$/.test(inner)) {
          const m = /^(<=|>=|<>|<|>|=)\s*(-?[\d.]+)$/.exec(inner);
          sec.cond = { op: m[1], v: parseFloat(m[2]) };
        } else if (/^(h+|m+|s+)$/i.test(inner)) {
          toks.push({ t: 'elapsed', v: il[0], n: inner.length }); sec.isDate = true; sec.elapsed = true;
        } else if (inner[0] === '$') {
          const sym = inner.slice(1).split('-')[0];
          toks.push({ t: 'lit', v: sym });
        }
        i = j + 1; continue;
      }
      if (lower.startsWith('general', i)) { toks.push({ t: 'general' }); sec.isGeneral = true; i += 7; continue; }
      if (lower.startsWith('am/pm', i)) { toks.push({ t: 'ampm', v: src.slice(i, i + 5) }); sec.hasAmPm = true; sec.isDate = true; i += 5; continue; }
      if (lower.startsWith('a/p', i)) { toks.push({ t: 'ap', v: src.slice(i, i + 3) }); sec.hasAmPm = true; sec.isDate = true; i += 3; continue; }
      if (lc === 'y' || lc === 'd' || lc === 'h' || lc === 's' || lc === 'm' || lc === 'e' && /^e{1,4}(?![+-])/.test(lower.slice(i)) && !/[0#?]/.test(lower.slice(0, i))) {
        let j = i;
        while (j < src.length && lower[j] === lc) j++;
        toks.push({ t: 'date', v: lc === 'e' ? 'y' : lc, n: j - i });
        sec.isDate = true; i = j; continue;
      }
      if (lc === 'b' && /^b{1,4}/.test(lower.slice(i)) && sec.isDate) { let j = i; while (lower[j] === 'b') j++; toks.push({ t: 'date', v: 'y', n: j - i }); i = j; continue; }
      if (ch === '0' || ch === '#' || ch === '?') { toks.push({ t: 'dig', v: ch }); i++; continue; }
      if (ch === '.') { toks.push({ t: 'dot' }); i++; continue; }
      if (ch === ',') { toks.push({ t: 'comma' }); i++; continue; }
      if (ch === '%') { toks.push({ t: 'pct' }); i++; continue; }
      if ((ch === 'E' || ch === 'e') && (src[i + 1] === '+' || src[i + 1] === '-')) { toks.push({ t: 'exp', v: src[i + 1] }); i += 2; continue; }
      if (ch === '@') { toks.push({ t: 'text' }); sec.isText = true; i++; continue; }
      if (ch === '/') { toks.push({ t: 'slash' }); i++; continue; }
      toks.push({ t: 'lit', v: ch }); i++;
    }
    // Resolve m/mm as minutes: after an hour token or before a seconds token
    for (let k = 0; k < toks.length; k++) {
      const t = toks[k];
      if (t.t === 'date' && t.v === 'm' && t.n <= 2) {
        let prev = null, next = null;
        for (let p = k - 1; p >= 0; p--) if (toks[p].t === 'date' || toks[p].t === 'elapsed') { prev = toks[p]; break; }
        for (let p = k + 1; p < toks.length; p++) if (toks[p].t === 'date' || toks[p].t === 'elapsed') { next = toks[p]; break; }
        if ((prev && prev.v === 'h') || (next && next.v === 's')) t.v = 'M';
      }
    }
    // Fractional seconds: ".0", ".00" right after seconds in date formats
    if (sec.isDate) {
      for (let k = 0; k < toks.length; k++) {
        if (toks[k].t === 'dot' && k + 1 < toks.length && toks[k + 1].t === 'dig' && toks[k + 1].v === '0') {
          let n = 0, j = k + 1;
          while (j < toks.length && toks[j].t === 'dig' && toks[j].v === '0') { n++; j++; }
          toks.splice(k, j - k, { t: 'fsec', n: n });
        }
      }
      // in date sections remaining digit/comma tokens are literals
      for (let k = 0; k < toks.length; k++) {
        const t = toks[k];
        if (t.t === 'dig') toks[k] = { t: 'lit', v: t.v };
        else if (t.t === 'comma') toks[k] = { t: 'lit', v: ',' };
        else if (t.t === 'dot') toks[k] = { t: 'lit', v: '.' };
        else if (t.t === 'slash') toks[k] = { t: 'lit', v: '/' };
      }
    } else {
      analyzeNumber(sec);
    }
    return sec;
  }

  function analyzeNumber(sec) {
    const toks = sec.tokens;
    sec.pct = toks.filter(function (t) { return t.t === 'pct'; }).length;
    const expIdx = toks.findIndex(function (t) { return t.t === 'exp'; });
    const slashIdx = toks.findIndex(function (t) { return t.t === 'slash'; });
    sec.hasExp = expIdx >= 0;
    sec.isFraction = slashIdx >= 0 && !sec.hasExp && toks.some(function (t) { return t.t === 'dig'; });
    if (!sec.isFraction && slashIdx >= 0) toks[slashIdx] = { t: 'lit', v: '/' };
    let dotIdx = toks.findIndex(function (t) { return t.t === 'dot'; });
    // second dots are literals
    for (let k = dotIdx + 1; dotIdx >= 0 && k < toks.length; k++) if (toks[k].t === 'dot') toks[k] = { t: 'lit', v: '.' };
    const mantEnd = sec.hasExp ? expIdx : toks.length;
    // digit placeholders
    let firstDig = -1, lastDig = -1;
    for (let k = 0; k < mantEnd; k++) if (toks[k].t === 'dig') { if (firstDig < 0) firstDig = k; lastDig = k; }
    // commas: thousands separator if between digit placeholders in integer part; trailing commas scale
    sec.group = false; sec.scale = 0;
    const intEnd = dotIdx >= 0 ? dotIdx : mantEnd;
    for (let k = 0; k < toks.length; k++) {
      if (toks[k].t !== 'comma') continue;
      // trailing scaling commas: immediately after last digit placeholder of integer part (or before dot)
      let after = k + 1;
      while (after < toks.length && toks[after].t === 'comma') after++;
      const prevIsDig = k > 0 && (toks[k - 1].t === 'dig' || toks[k - 1].t === 'comma');
      const nextIsDig = after < toks.length && toks[after].t === 'dig';
      if (prevIsDig && !nextIsDig && (after >= intEnd || toks[after].t === 'dot' || toks[after].t !== 'dig')) {
        if (k < intEnd || dotIdx < 0 || k > lastDig) {
          sec.scale += after - k;
          for (let z = k; z < after; z++) toks[z] = { t: 'nop' };
          k = after - 1;
          continue;
        }
      }
      if (k > firstDig && k < intEnd && firstDig >= 0) { sec.group = true; toks[k] = { t: 'nop' }; }
      else toks[k] = { t: 'lit', v: ',' };
    }
    if (sec.isFraction) { analyzeFraction(sec); return; }
    // count integer & fractional placeholders
    sec.intPh = []; sec.fracPh = [];
    for (let k = 0; k < mantEnd; k++) {
      if (toks[k].t !== 'dig') continue;
      if (dotIdx >= 0 && k > dotIdx) sec.fracPh.push(toks[k].v); else sec.intPh.push(toks[k].v);
    }
    sec.dotIdx = dotIdx;
    if (sec.hasExp) {
      sec.expPh = [];
      for (let k = expIdx + 1; k < toks.length; k++) if (toks[k].t === 'dig') sec.expPh.push(toks[k].v);
      sec.expIdx = expIdx;
    }
  }

  function analyzeFraction(sec) {
    const toks = sec.tokens;
    const slash = toks.findIndex(function (t) { return t.t === 'slash'; });
    // numerator digits: contiguous digits immediately before slash (allowing spaces? no)
    let ns = slash - 1;
    while (ns >= 0 && toks[ns].t === 'dig') ns--;
    ns++;
    let de = slash + 1;
    let denomFixed = '';
    while (de < toks.length && (toks[de].t === 'dig' || (toks[de].t === 'lit' && /\d/.test(toks[de].v)))) {
      if (toks[de].t === 'lit') denomFixed += toks[de].v; de++;
    }
    const denomToks = toks.slice(slash + 1, de);
    // integer part: digit tokens before numerator separated by a literal
    let intToks = [];
    for (let k = 0; k < ns; k++) if (toks[k].t === 'dig') intToks.push(k);
    sec.frac = {
      numStart: ns, slash: slash, denEnd: de,
      numPh: toks.slice(ns, slash).map(function (t) { return t.v; }),
      denPh: denomToks.filter(function (t) { return t.t === 'dig'; }).map(function (t) { return t.v; }),
      denFixed: denomFixed ? parseInt(denomToks.map(function (t) { return t.v; }).join(''), 10) : 0,
      intIdx: intToks
    };
  }

  function compile(code) {
    let c = cache.get(code);
    if (c) return c;
    const parts = splitSections(code);
    const sections = parts.map(tokenizeSection);
    c = { sections: sections, code: code };
    cache.set(code, c);
    return c;
  }

  // ---------- Formatting ----------
  function fillDigits(ph, digits, isInt) {
    // ph: placeholder chars, digits: digit string. Returns array (same length as ph) of strings
    const out = new Array(ph.length).fill('');
    if (isInt) {
      let di = digits.length - 1;
      for (let k = ph.length - 1; k >= 0; k--) {
        if (di >= 0) { out[k] = digits[di--]; }
        else out[k] = ph[k] === '0' ? '0' : ph[k] === '?' ? ' ' : '';
      }
      if (di >= 0 && ph.length > 0) out[0] = digits.slice(0, di + 1) + out[0];
      else if (di >= 0) out.unshift(digits.slice(0, di + 1));
    } else {
      // fractional: digits already rounded to ph.length; trailing zeros dropped for '#', spaced for '?'
      let lastSig = digits.length - 1;
      while (lastSig >= 0 && digits[lastSig] === '0') lastSig--;
      for (let k = 0; k < ph.length; k++) {
        const d = digits[k] || '0';
        if (k <= lastSig) out[k] = d;
        else out[k] = ph[k] === '0' ? '0' : ph[k] === '?' ? ' ' : '';
      }
    }
    return out;
  }

  function formatNumberSection(v, sec, useMinus) {
    let x = Math.abs(v);
    x = x * Math.pow(100, sec.pct) / Math.pow(1000, sec.scale);
    const toks = sec.tokens;
    let out = '';
    if (sec.isFraction) return (useMinus && v < 0 ? '-' : '') + formatFraction(x, sec);
    if (sec.hasExp) {
      const intN = sec.intPh.length || 1, fracN = sec.fracPh.length;
      let e = x === 0 ? 0 : Math.floor(Math.log10(x));
      // engineering-style when more than 1 integer placeholder with '#': exponent multiple of intN
      if (sec.intPh.length > 1 && sec.intPh[0] === '#') e = Math.floor(e / intN) * intN;
      else e = e - (intN - 1);
      let m = x === 0 ? 0 : x / Math.pow(10, e);
      let p = fixedParts(m, fracN);
      if (x !== 0 && p.int.length > intN && !(sec.intPh.length > 1 && sec.intPh[0] === '#')) { e += 1; m = x / Math.pow(10, e); p = fixedParts(m, fracN); }
      const intD = fillDigits(sec.intPh.length ? sec.intPh : ['0'], p.int === '0' && sec.intPh[0] === '#' ? '' : p.int, true);
      const fracD = fillDigits(sec.fracPh, p.frac, false);
      const expStr = String(Math.abs(e));
      const expD = fillDigits(sec.expPh, expStr, true);
      let ii = 0, fi = 0, ei = 0, afterExp = false;
      for (let k = 0; k < toks.length; k++) {
        const t = toks[k];
        if (t.t === 'dig') {
          if (afterExp) out += expD[ei++] || '';
          else if (sec.dotIdx >= 0 && k > sec.dotIdx) out += fracD[fi++] || '';
          else out += intD[ii++] || '';
        } else if (t.t === 'dot') out += (sec.fracPh.length || true) ? '.' : '';
        else if (t.t === 'exp') { out += 'E' + (e < 0 ? '-' : (t.v === '+' ? '+' : '')); afterExp = true; }
        else out += tokText(t, v);
      }
      return (useMinus && v < 0 && /[1-9]/.test(out) ? '-' : '') + out;
    }
    const p = fixedParts(x, sec.fracPh.length);
    let intStr = p.int === '0' ? '' : p.int;
    if (sec.group && intStr) intStr = groupThousands(intStr);
    const intD = fillDigits(sec.intPh, intStr, true);
    const fracD = fillDigits(sec.fracPh, p.frac, false);
    let ii = 0, fi = 0;
    let hasInt = sec.intPh.length > 0;
    for (let k = 0; k < toks.length; k++) {
      const t = toks[k];
      if (t.t === 'dig') {
        if (sec.dotIdx >= 0 && k > sec.dotIdx) out += fracD[fi++];
        else out += intD[ii++];
      } else if (t.t === 'dot') out += '.';
      else out += tokText(t, v);
    }
    if (!hasInt && intStr) out = intStr + out; // e.g. format ".00" with value 12.5
    const isZero = !/[1-9]/.test(p.int + p.frac);
    return (useMinus && v < 0 && !isZero ? '-' : '') + out;
  }

  function tokText(t, v) {
    switch (t.t) {
      case 'lit': return t.v;
      case 'pct': return '%';
      case 'fill': return '\u0001';
      case 'nop': return '';
      case 'general': return formatGeneral(Math.abs(v));
      case 'text': return '';
      default: return '';
    }
  }

  function bestFraction(x, maxDen) {
    let bestN = Math.round(x), bestD = 1, bestErr = Math.abs(x - bestN);
    for (let d = 1; d <= maxDen; d++) {
      const n = Math.round(x * d);
      const err = Math.abs(x - n / d);
      if (err < bestErr - 1e-12) { bestErr = err; bestN = n; bestD = d; }
    }
    return [bestN, bestD];
  }

  function formatFraction(x, sec) {
    const f = sec.frac, toks = sec.tokens;
    const hasInt = f.intIdx.length > 0;
    let whole = hasInt ? Math.floor(x) : 0;
    let rem = x - whole;
    let n, d;
    if (f.denFixed) { d = f.denFixed; n = Math.round(rem * d); }
    else { const r = bestFraction(rem, Math.pow(10, f.denPh.length) - 1); n = r[0]; d = r[1]; }
    if (n === d && hasInt) { whole += 1; n = 0; }
    let out = '';
    const wholeStr = whole === 0 && hasInt && n !== 0 ? '' : String(whole);
    let intDone = false;
    for (let k = 0; k < toks.length; k++) {
      const t = toks[k];
      if (k < f.numStart) {
        if (t.t === 'dig') { if (!intDone) { out += hasInt ? (wholeStr === '' ? (f.intIdx.length && toks[f.intIdx[0]].v === '0' ? '0' : '') : wholeStr) : ''; intDone = true; } }
        else if (n === 0 && hasInt && t.t === 'lit' && t.v === ' ') out += ' ';
        else out += tokText(t, x);
        continue;
      }
      if (k === f.numStart) {
        if (n === 0 && hasInt) {
          // Excel blanks out the fraction part when it is zero
          const width = f.numPh.length + 1 + Math.max(f.denPh.length, String(f.denFixed || '').length);
          out += ' '.repeat(width);
        } else {
          const ns = String(n);
          out += padPh(ns, f.numPh) + '/' + (f.denFixed ? String(d) : padPhRight(String(d), f.denPh));
        }
        k = f.denEnd - 1;
        continue;
      }
      out += tokText(t, x);
    }
    return out.replace(/\s+$/, function (m) { return m; });
  }
  function padPh(s, ph) {
    let out = s;
    for (let k = ph.length - s.length - 1; k >= 0; k--) out = (ph[k] === '0' ? '0' : ph[k] === '?' ? ' ' : '') + out;
    return out;
  }
  function padPhRight(s, ph) {
    let out = s;
    for (let k = s.length; k < ph.length; k++) out += ph[k] === '0' ? '0' : ph[k] === '?' ? ' ' : '';
    return out;
  }

  function formatDateSection(v, sec) {
    if (v < 0 || v >= 2958466) return null;
    // round to precision shown: if fractional seconds shown keep ms else round to seconds
    const fsec = sec.tokens.find(function (t) { return t.t === 'fsec'; });
    let vv = v;
    if (!fsec) vv = Math.round(v * 86400) / 86400;
    const dt = OX.serialToDate(vv);
    if (!dt) return null;
    let out = '';
    const toks = sec.tokens;
    for (let k = 0; k < toks.length; k++) {
      const t = toks[k];
      if (t.t === 'date') {
        switch (t.v) {
          case 'y': out += t.n <= 2 ? String(dt.y % 100).padStart(2, '0') : String(dt.y).padStart(4, '0'); break;
          case 'm':
            if (t.n === 1) out += dt.m;
            else if (t.n === 2) out += String(dt.m).padStart(2, '0');
            else if (t.n === 3) out += OX.MONTHS[dt.m - 1].slice(0, 3);
            else if (t.n === 5) out += OX.MONTHS[dt.m - 1][0];
            else out += OX.MONTHS[dt.m - 1];
            break;
          case 'd':
            if (t.n === 1) out += dt.d;
            else if (t.n === 2) out += String(dt.d).padStart(2, '0');
            else if (t.n === 3) out += OX.DAYS[dt.dow].slice(0, 3);
            else out += OX.DAYS[dt.dow];
            break;
          case 'h': {
            let h = dt.H;
            if (sec.hasAmPm) { h = h % 12; if (h === 0) h = 12; }
            out += t.n >= 2 ? String(h).padStart(2, '0') : h; break;
          }
          case 'M': out += t.n >= 2 ? String(dt.M).padStart(2, '0') : dt.M; break;
          case 's': out += t.n >= 2 ? String(dt.S).padStart(2, '0') : dt.S; break;
        }
      } else if (t.t === 'elapsed') {
        let val;
        if (t.v === 'h') val = Math.floor(vv * 24 + 1e-9);
        else if (t.v === 'm') val = Math.floor(vv * 1440 + 1e-9);
        else val = Math.floor(vv * 86400 + 0.5);
        out += String(val).padStart(t.n, '0');
      } else if (t.t === 'fsec') {
        const frac = (dt.ms / 1000).toFixed(t.n).slice(1);
        out += frac;
      } else if (t.t === 'ampm') {
        out += dt.H < 12 ? 'AM' : 'PM';
      } else if (t.t === 'ap') {
        const lower = t.v[0] === 'a';
        out += dt.H < 12 ? (lower ? 'a' : 'A') : (lower ? 'p' : 'P');
      } else if (t.t === 'text') {
        out += '';
      } else out += tokText(t, v);
    }
    return out;
  }

  function condMatch(cond, v) {
    switch (cond.op) {
      case '<': return v < cond.v; case '>': return v > cond.v; case '=': return v === cond.v;
      case '<=': return v <= cond.v; case '>=': return v >= cond.v; case '<>': return v !== cond.v;
    }
    return false;
  }

  /** Format a cell value with an Excel number format code.
   * Result: {text, color, fill?: {pos, ch}} — fill marks where a '*x' repeat-fill expands to the cell width. */
  function format(v, code) {
    const r = formatInner(v, code);
    const i = r.text.indexOf('\u0001');
    if (i >= 0) {
      r.text = r.text.replace(/\u0001/g, '');
      r.fill = { pos: i, ch: ' ' };
    }
    return r;
  }
  function formatInner(v, code) {
    if (v === null || v === undefined) return { text: '', color: null };
    if (v instanceof OX.FormulaError) return { text: v.code, color: null };
    if (typeof v === 'boolean') return { text: v ? 'TRUE' : 'FALSE', color: null };
    if (!code || code === 'General' || code === 'general') {
      if (typeof v === 'number') return { text: formatGeneral(v), color: null };
      return { text: String(v), color: null };
    }
    const c = compile(code);
    const secs = c.sections;
    if (typeof v === 'string') {
      let sec = secs.length >= 4 ? secs[3] : (secs[0].isText ? secs[0] : null);
      if (!sec) return { text: v, color: null };
      let out = '';
      sec.tokens.forEach(function (t) { out += t.t === 'text' ? v : (t.t === 'lit' ? t.v : ''); });
      return { text: out, color: sec.color };
    }
    if (typeof v !== 'number' || !isFinite(v)) return { text: String(v), color: null };
    // choose section
    let sec, useMinus = false;
    const numSecs = secs.filter(function (s, i) { return i < 3; });
    const hasCond = numSecs.some(function (s) { return s.cond; });
    if (hasCond) {
      if (secs[0].cond && condMatch(secs[0].cond, v)) sec = secs[0];
      else if (secs[1] && secs[1].cond && condMatch(secs[1].cond, v)) sec = secs[1];
      else if (secs[1] && !secs[1].cond && !secs[0].cond) sec = secs[1];
      else sec = secs[2] && !secs[2].isText ? secs[2] : (secs[1] && !secs[1].cond ? secs[1] : secs[0]);
      useMinus = v < 0 && !(sec === secs[1] && !sec.cond && false);
      // Excel: in conditional formats negative numbers keep their sign only in the first section
      useMinus = v < 0 && (sec === secs[0] || sec.cond !== null || secs.length < 2);
    } else if (numSecs.length === 1 || (numSecs.length >= 2 && numSecs[1].isText && numSecs[1].tokens.length === 0)) {
      sec = secs[0]; useMinus = true;
    } else if (v > 0 || (v === 0 && numSecs.length < 3)) {
      sec = secs[0];
      if (v === 0 && numSecs.length < 3) sec = secs[0];
    } else if (v < 0) {
      sec = secs[1];
    } else {
      sec = secs[2];
    }
    if (!sec) sec = secs[0];
    if (sec.isText && !sec.isDate && !sec.tokens.some(function (t) { return t.t === 'dig' || t.t === 'general'; })) {
      // number shown with a text-only section: show as General (Excel shows the number)
      if (sec.tokens.length === 1 && sec.tokens[0].t === 'text') return { text: formatGeneral(v), color: sec.color };
    }
    if (sec.isDate) {
      const t = formatDateSection(v, sec);
      if (t === null) return { text: '#'.repeat(10), color: sec.color, overflow: true };
      return { text: t, color: sec.color };
    }
    if (sec.isGeneral && !sec.tokens.some(function (t) { return t.t === 'dig'; })) {
      let out = '';
      sec.tokens.forEach(function (t) { out += tokText(t, v); });
      return { text: (useMinus && v < 0 ? '-' : '') + out, color: sec.color };
    }
    const hasDigits = sec.tokens.some(function (t) { return t.t === 'dig'; });
    if (!hasDigits) {
      let out = '';
      sec.tokens.forEach(function (t) { out += tokText(t, v); });
      return { text: out, color: sec.color };
    }
    return { text: formatNumberSection(v, sec, useMinus), color: sec.color };
  }

  function isDateFormat(code) {
    if (!code || code === 'General') return false;
    const c = compile(code);
    return c.sections[0].isDate;
  }

  // ---------- Parsing typed input ----------
  const MONTH_MAP = {};
  OX.MONTHS.forEach(function (m, i) { MONTH_MAP[m.toLowerCase()] = i + 1; MONTH_MAP[m.slice(0, 3).toLowerCase()] = i + 1; });
  MONTH_MAP['sept'] = 9;

  function year2(y) {
    if (y.length <= 2) { const n = parseInt(y, 10); return n < 30 ? 2000 + n : 1900 + n; }
    return parseInt(y, 10);
  }
  function validDate(y, m, d) { return m >= 1 && m <= 12 && d >= 1 && d <= OX.daysInMonth(y, m) && y >= 1900 && y <= 9999; }

  function parseTime(s) {
    const m = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2}(?:\.\d+)?))?\s*(am|pm|a|p)?$/i.exec(s);
    if (!m) return null;
    let h = parseInt(m[1], 10);
    const mi = parseInt(m[2], 10), sec = m[3] ? parseFloat(m[3]) : 0;
    if (mi > 59 || sec >= 60) return null;
    if (m[4]) {
      if (h > 12 || h === 0) return null;
      const pm = m[4][0].toLowerCase() === 'p';
      if (h === 12) h = 0;
      if (pm) h += 12;
    } else if (h > 23) {
      // Excel accepts [h] style input such as 25:00 as duration
    }
    let fmt = m[4] ? (m[3] ? 'h:mm:ss AM/PM' : 'h:mm AM/PM') : (m[3] ? 'h:mm:ss' : 'h:mm');
    if (!m[4] && h > 23) fmt = m[3] ? '[h]:mm:ss' : '[h]:mm';
    return { value: OX.timeToSerial(h, mi, sec), fmt: fmt };
  }

  function parseDate(s) {
    let m, y, mo, d, fmt = 'm/d/yyyy';
    if ((m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(s))) { y = +m[1]; mo = +m[2]; d = +m[3]; }
    else if ((m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})$/.exec(s))) { mo = +m[1]; d = +m[2]; y = year2(m[3]); }
    else if ((m = /^(\d{1,2})\/(\d{1,2})$/.exec(s))) { mo = +m[1]; d = +m[2]; y = new Date().getFullYear(); fmt = 'd-mmm'; }
    else if ((m = /^(\d{1,2})[-\s]([A-Za-z]{3,9})[-\s,]*(\d{2}|\d{4})?$/.exec(s)) && MONTH_MAP[m[2].toLowerCase()]) {
      d = +m[1]; mo = MONTH_MAP[m[2].toLowerCase()]; y = m[3] ? year2(m[3]) : new Date().getFullYear(); fmt = m[3] ? 'd-mmm-yy' : 'd-mmm';
    }
    else if ((m = /^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})$/.exec(s)) && MONTH_MAP[m[1].toLowerCase()]) {
      mo = MONTH_MAP[m[1].toLowerCase()]; d = +m[2]; y = +m[3]; fmt = 'd-mmm-yy';
    }
    else if ((m = /^([A-Za-z]{3,9})[-\s](\d{2}|\d{4})$/.exec(s)) && MONTH_MAP[m[1].toLowerCase()]) {
      mo = MONTH_MAP[m[1].toLowerCase()]; d = 1; y = year2(m[2]); fmt = 'mmm-yy';
    }
    else return null;
    if (!validDate(y, mo, d)) return null;
    return { value: OX.dateToSerial(y, mo, d), fmt: fmt };
  }

  /**
   * Interpret text typed into a cell. Returns:
   *  { formula: '=...' } | { value: <number|string|boolean|FormulaError|null>, fmt?: string }
   */
  function parseInput(raw) {
    if (raw === null || raw === undefined) return { value: null };
    let s = String(raw);
    if (s === '') return { value: null };
    if (s[0] === '=' && s.length > 1) return { formula: s };
    if (s[0] === "'") return { value: s.slice(1), text: true };
    const t = s.trim();
    if (t === '') return { value: s };
    const u = t.toUpperCase();
    if (u === 'TRUE') return { value: true };
    if (u === 'FALSE') return { value: false };
    if (OX.ERRORS.indexOf(u) >= 0) return { value: OX.err(u) };
    // plain numbers
    if (OX.isNumericString(t)) {
      const v = parseFloat(t);
      if (/e/i.test(t)) return { value: v, fmt: '0.00E+00' };
      return { value: v };
    }
    let m;
    // negative in parentheses
    let neg = false, body = t;
    if ((m = /^\((.*)\)$/.exec(body))) { neg = true; body = m[1].trim(); }
    if (body[0] === '-' || body[0] === '+') { if (body[0] === '-') neg = !neg; body = body.slice(1).trim(); }
    // currency
    let currency = false;
    if (body[0] === '$') { currency = true; body = body.slice(1).trim(); if (body[0] === '-') { neg = !neg; body = body.slice(1); } }
    // percent
    let pct = false;
    if (body.endsWith('%')) { pct = true; body = body.slice(0, -1).trim(); }
    if ((m = /^(\d{1,3}(?:,\d{3})+|\d+)?(\.\d*)?$/.exec(body)) && (m[1] || (m[2] && m[2].length > 1))) {
      let v = parseFloat((m[1] || '0').replace(/,/g, '') + (m[2] && m[2] !== '.' ? m[2] : ''));
      const decs = m[2] && m[2].length > 1 ? m[2].length - 1 : 0;
      const grouped = m[1] && m[1].indexOf(',') >= 0;
      if (neg) v = -v;
      if (pct) return { value: v / 100, fmt: decs ? '0.' + '0'.repeat(decs) + '%' : '0%' };
      if (currency) return { value: v, fmt: decs ? '$#,##0.00' : '$#,##0' };
      if (grouped) return { value: v, fmt: decs ? '#,##0.00' : '#,##0' };
      if (body !== t) return { value: v };
      return { value: v };
    }
    // fraction "1 1/2" or "3/4" (only when it isn't a valid date)
    if ((m = /^(-?)(\d+)\s+(\d+)\/(\d+)$/.exec(t))) {
      const den = +m[4];
      if (den > 0) {
        const v = +m[2] + (+m[3]) / den;
        return { value: m[1] ? -v : v, fmt: '# ?/?' };
      }
    }
    // time
    let r = parseTime(t);
    if (r) return r;
    // date (+ optional time)
    r = parseDate(t);
    if (r) return r;
    if ((m = /^(.+?)\s+(\d{1,2}:\d{1,2}(?::\d{1,2}(?:\.\d+)?)?\s*(?:am|pm|a|p)?)$/i.exec(t))) {
      const d1 = parseDate(m[1]), t1 = parseTime(m[2]);
      if (d1 && t1) return { value: d1.value + t1.value, fmt: 'm/d/yyyy h:mm' };
    }
    return { value: s };
  }

  OX.NumFmt = {
    format: format,
    formatGeneral: formatGeneral,
    parseInput: parseInput,
    isDateFormat: isDateFormat,
    compile: compile,
    PRESETS: {
      general: 'General',
      number: '0.00',
      numberSep: '#,##0.00',
      currency: '$#,##0.00',
      accounting: '_($* #,##0.00_);_($* (#,##0.00);_($* "-"??_);_(@_)',
      shortDate: 'm/d/yyyy',
      longDate: 'dddd, mmmm d, yyyy',
      time: 'h:mm:ss AM/PM',
      percent: '0.00%',
      fraction: '# ?/?',
      scientific: '0.00E+00',
      text: '@'
    },
    // Built-in format ids used by XLSX (numFmtId -> code)
    BUILTIN: {
      0: 'General', 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 9: '0%', 10: '0.00%', 11: '0.00E+00', 12: '# ?/?', 13: '# ??/??',
      14: 'm/d/yyyy', 15: 'd-mmm-yy', 16: 'd-mmm', 17: 'mmm-yy', 18: 'h:mm AM/PM', 19: 'h:mm:ss AM/PM', 20: 'h:mm', 21: 'h:mm:ss', 22: 'm/d/yyyy h:mm',
      37: '#,##0 ;(#,##0)', 38: '#,##0 ;[Red](#,##0)', 39: '#,##0.00;(#,##0.00)', 40: '#,##0.00;[Red](#,##0.00)', 45: 'mm:ss', 46: '[h]:mm:ss', 47: 'mmss.0', 48: '##0.0E+0', 49: '@'
    }
  };
})(globalThis.OX = globalThis.OX || {});
