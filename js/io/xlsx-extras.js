/* XLSX extras (no DOM): sheet/workbook protection, hyperlinks, threaded comments (+ persons) and drawings
 * (pictures, shapes, text boxes). Called from js/io/xlsx.js through OX.XLSXExtras; also provides OX.Hash
 * (SHA-512 + Excel's protection password hashes) used by the protection UI.
 *
 * Model (all serialized generically by the native format):
 *   sheet.protection = {hash?: {algorithmName, hashValue, saltValue, spinCount}, legacy?: 'ABCD', allow: {...}}
 *   wb.protection    = {structure: true, hash?, legacy?}
 *   sheet.hyperlinks = Map(cellKey -> {url?, loc?, tip?})
 *   sheet.comments   = Map(cellKey -> {id, resolved, items: [{id, author, text, t}]})
 *   sheet.objects    = [{id, type: 'picture'|'shape'|'textbox', shape, x, y, w, h, rot, fill, line, lineW, text, src, ...}]
 *   cell style flags: unlocked: true, hideFormula: true   (Excel defaults: locked, formula visible) */
(function (OX) {
  'use strict';

  // =====================================================================================
  // SHA-512 (pure JS, 32-bit halves) and Excel password hashing
  // =====================================================================================
  const K = new Int32Array(160), H0 = new Int32Array(16);
  (function initConstants() {
    // K: first 64 bits of the fractional parts of the cube roots of the first 80 primes;
    // H0: same for the square roots of the first 8 primes. Computed exactly with BigInt.
    const primes = [];
    for (let n = 2; primes.length < 80; n++) { let p = true; for (let i = 0; i < primes.length && primes[i] * primes[i] <= n; i++) if (n % primes[i] === 0) { p = false; break; } if (p) primes.push(n); }
    const iroot = function (x, k) { // floor(x^(1/k)) for BigInt x
      // start from a guaranteed overestimate so Newton descends monotonically (a guess below the root would
      // stop Newton at once and leave a long +1 walk: that cost ~5 s at startup)
      const g = BigInt(Math.floor(Math.pow(Number(x), 1 / k)));
      let r = g + (g >> 16n) + 2n;
      const kk = BigInt(k);
      for (;;) { const nr = ((kk - 1n) * r + x / (r ** (kk - 1n))) / kk; if (nr >= r) break; r = nr; }
      while (r ** kk > x) r--;
      while ((r + 1n) ** kk <= x) r++;
      return r;
    };
    const M64 = (1n << 64n) - 1n, M32 = (1n << 32n) - 1n;
    const put = function (arr, i, v) { v &= M64; arr[2 * i] = Number((v >> 32n) & M32) | 0; arr[2 * i + 1] = Number(v & M32) | 0; };
    for (let i = 0; i < 80; i++) put(K, i, iroot(BigInt(primes[i]) << 192n, 3));
    for (let i = 0; i < 8; i++) put(H0, i, iroot(BigInt(primes[i]) << 128n, 2));
  })();

  const W = new Int32Array(160);
  function addTo(h, i, vh, vl) { const x = (h[i + 1] >>> 0) + (vl >>> 0); h[i] = (h[i] + vh + (x > 4294967295 ? 1 : 0)) | 0; h[i + 1] = x | 0; }
  function sha512(bytes) {
    const len = bytes.length;
    const nblk = Math.ceil((len + 17) / 128);
    const m = new Uint8Array(nblk * 128);
    m.set(bytes); m[len] = 0x80;
    const bitsHi = Math.floor(len / 0x20000000), bitsLo = (len * 8) >>> 0, e = m.length;
    m[e - 8] = bitsHi >>> 24; m[e - 7] = bitsHi >>> 16; m[e - 6] = bitsHi >>> 8; m[e - 5] = bitsHi;
    m[e - 4] = bitsLo >>> 24; m[e - 3] = bitsLo >>> 16; m[e - 2] = bitsLo >>> 8; m[e - 1] = bitsLo;
    const h = H0.slice();
    for (let off = 0; off < m.length; off += 128) {
      for (let t = 0; t < 32; t++) { const o = off + t * 4; W[t] = (m[o] << 24) | (m[o + 1] << 16) | (m[o + 2] << 8) | m[o + 3]; }
      for (let t = 16; t < 80; t++) {
        let xh = W[2 * (t - 15)], xl = W[2 * (t - 15) + 1];
        // s0 = rotr1 ^ rotr8 ^ shr7
        const s0h = ((xh >>> 1) | (xl << 31)) ^ ((xh >>> 8) | (xl << 24)) ^ (xh >>> 7);
        const s0l = ((xl >>> 1) | (xh << 31)) ^ ((xl >>> 8) | (xh << 24)) ^ ((xl >>> 7) | (xh << 25));
        xh = W[2 * (t - 2)]; xl = W[2 * (t - 2) + 1];
        // s1 = rotr19 ^ rotr61 ^ shr6
        const s1h = ((xh >>> 19) | (xl << 13)) ^ ((xl >>> 29) | (xh << 3)) ^ (xh >>> 6);
        const s1l = ((xl >>> 19) | (xh << 13)) ^ ((xh >>> 29) | (xl << 3)) ^ ((xl >>> 6) | (xh << 26));
        let lo = (s1l >>> 0) + (W[2 * (t - 7) + 1] >>> 0) + (s0l >>> 0) + (W[2 * (t - 16) + 1] >>> 0);
        const hi = s1h + W[2 * (t - 7)] + s0h + W[2 * (t - 16)] + ((lo / 4294967296) | 0);
        W[2 * t] = hi | 0; W[2 * t + 1] = lo | 0;
      }
      let ah = h[0], al = h[1], bh = h[2], bl = h[3], ch = h[4], cl = h[5], dh = h[6], dl = h[7];
      let eh = h[8], el = h[9], fh = h[10], fl = h[11], gh = h[12], gl = h[13], hh = h[14], hl = h[15];
      for (let t = 0; t < 80; t++) {
        // S1(e) = rotr14 ^ rotr18 ^ rotr41
        const S1h = ((eh >>> 14) | (el << 18)) ^ ((eh >>> 18) | (el << 14)) ^ ((el >>> 9) | (eh << 23));
        const S1l = ((el >>> 14) | (eh << 18)) ^ ((el >>> 18) | (eh << 14)) ^ ((eh >>> 9) | (el << 23));
        const chh = (eh & fh) ^ (~eh & gh), chl = (el & fl) ^ (~el & gl);
        let t1l = (hl >>> 0) + (S1l >>> 0) + (chl >>> 0) + (K[2 * t + 1] >>> 0) + (W[2 * t + 1] >>> 0);
        const t1h = hh + S1h + chh + K[2 * t] + W[2 * t] + ((t1l / 4294967296) | 0);
        t1l = t1l | 0;
        // S0(a) = rotr28 ^ rotr34 ^ rotr39
        const S0h = ((ah >>> 28) | (al << 4)) ^ ((al >>> 2) | (ah << 30)) ^ ((al >>> 7) | (ah << 25));
        const S0l = ((al >>> 28) | (ah << 4)) ^ ((ah >>> 2) | (al << 30)) ^ ((ah >>> 7) | (al << 25));
        const mjh = (ah & bh) ^ (ah & ch) ^ (bh & ch), mjl = (al & bl) ^ (al & cl) ^ (bl & cl);
        const t2l = (S0l >>> 0) + (mjl >>> 0);
        const t2h = S0h + mjh + (t2l > 4294967295 ? 1 : 0);
        hh = gh; hl = gl; gh = fh; gl = fl; fh = eh; fl = el;
        let x = (dl >>> 0) + (t1l >>> 0);
        eh = (dh + t1h + (x > 4294967295 ? 1 : 0)) | 0; el = x | 0;
        dh = ch; dl = cl; ch = bh; cl = bl; bh = ah; bl = al;
        x = (t1l >>> 0) + (t2l >>> 0);
        ah = (t1h + t2h + (x > 4294967295 ? 1 : 0)) | 0; al = x | 0;
      }
      addTo(h, 0, ah, al); addTo(h, 2, bh, bl); addTo(h, 4, ch, cl); addTo(h, 6, dh, dl); addTo(h, 8, eh, el); addTo(h, 10, fh, fl); addTo(h, 12, gh, gl); addTo(h, 14, hh, hl);
    }
    const out = new Uint8Array(64);
    for (let i = 0; i < 16; i++) { out[i * 4] = h[i] >>> 24; out[i * 4 + 1] = h[i] >>> 16; out[i * 4 + 2] = h[i] >>> 8; out[i * 4 + 3] = h[i]; }
    return out;
  }

  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  function toBase64(b) {
    let s = '';
    for (let i = 0; i < b.length; i += 3) {
      const n = (b[i] << 16) | ((b[i + 1] || 0) << 8) | (b[i + 2] || 0);
      s += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (i + 1 < b.length ? B64[(n >> 6) & 63] : '=') + (i + 2 < b.length ? B64[n & 63] : '=');
    }
    return s;
  }
  function fromBase64(s) {
    s = String(s || '').replace(/[^A-Za-z0-9+/]/g, '');
    const out = new Uint8Array(Math.floor(s.length * 3 / 4));
    let o = 0;
    for (let i = 0; i < s.length; i += 4) {
      const n = (B64.indexOf(s[i]) << 18) | (B64.indexOf(s[i + 1]) << 12) | ((i + 2 < s.length ? B64.indexOf(s[i + 2]) : 0) << 6) | (i + 3 < s.length ? B64.indexOf(s[i + 3]) : 0);
      if (o < out.length) out[o++] = (n >> 16) & 255;
      if (o < out.length && i + 2 < s.length) out[o++] = (n >> 8) & 255;
      if (o < out.length && i + 3 < s.length) out[o++] = n & 255;
    }
    return out.slice(0, o);
  }
  function utf16le(s) { const b = new Uint8Array(s.length * 2); for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); b[2 * i] = c & 255; b[2 * i + 1] = c >> 8; } return b; }
  function concat(a, b) { const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; }
  function randomBytes(n) {
    const b = new Uint8Array(n);
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(b);
    else for (let i = 0; i < n; i++) b[i] = Math.floor(Math.random() * 256);
    return b;
  }

  /** ECMA-376 password hash (the scheme Excel uses for sheet/workbook protection): H0 = SHA512(salt + UTF16LE(pw)), Hn = SHA512(Hn-1 + LE32(n)). */
  function excelHash(password, saltB64, spinCount) {
    let hsh = sha512(concat(fromBase64(saltB64), utf16le(password)));
    const it = new Uint8Array(68);
    for (let i = 0; i < spinCount; i++) {
      it.set(hsh, 0);
      it[64] = i & 255; it[65] = (i >>> 8) & 255; it[66] = (i >>> 16) & 255; it[67] = (i >>> 24) & 255;
      hsh = sha512(it);
    }
    return toBase64(hsh);
  }
  /** Legacy 16-bit protection hash (the `password` attribute), e.g. "CBEB". */
  function legacyHash(pw) {
    let h = 0;
    for (let i = 0; i < pw.length; i++) { let v = pw.charCodeAt(i) << (i + 1); const rot = v >> 15; v &= 0x7FFF; h ^= (v | rot); }
    h ^= pw.length; h ^= 0xCE4B;
    return h.toString(16).toUpperCase();
  }
  OX.Hash = {
    sha512: sha512, toBase64: toBase64, fromBase64: fromBase64, excelHash: excelHash, legacyHash: legacyHash,
    /** -> {algorithmName, hashValue, saltValue, spinCount} or null for an empty password */
    makePassword: function (pw, spinCount) {
      if (!pw) return null;
      const salt = toBase64(randomBytes(16));
      const spin = spinCount === undefined ? 100000 : spinCount;
      return { algorithmName: 'SHA-512', hashValue: excelHash(pw, salt, spin), saltValue: salt, spinCount: spin };
    },
    /** Check a password against a protection record ({hash} and/or {legacy}). No password set -> true. */
    verify: function (prot, pw) {
      if (!prot) return true;
      pw = pw || '';
      if (prot.hash && prot.hash.hashValue) {
        if (!/^SHA-?512$/i.test(prot.hash.algorithmName || 'SHA-512')) return false;
        return excelHash(pw, prot.hash.saltValue || '', prot.hash.spinCount || 0) === prot.hash.hashValue;
      }
      if (prot.legacy) return legacyHash(pw) === String(prot.legacy).toUpperCase().replace(/^0+(?=.)/, '');
      return true;
    },
    hasPassword: function (prot) { return !!(prot && ((prot.hash && prot.hash.hashValue) || prot.legacy)); }
  };

  // =====================================================================================
  // XLSX hooks (called by js/io/xlsx.js)
  // =====================================================================================
  const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
  const REL_TC = 'http://schemas.microsoft.com/office/2017/10/relationships/threadedComment';
  const REL_PERSON = 'http://schemas.microsoft.com/office/2017/10/relationships/person';
  const NS_TC = 'http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments';
  const NS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const NS_XDR = 'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing';
  const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
  const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const EMU = 9525; // per CSS pixel
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, ''); }
  function escA(s) { return esc(s).replace(/"/g, '&quot;').replace(/\n/g, '&#10;').replace(/\r/g, '&#13;').replace(/\t/g, '&#9;'); }
  function kids(node, name) { const r = []; if (!node) return r; for (let i = 0; i < node.c.length; i++) if (node.c[i].n === name) r.push(node.c[i]); return r; }
  function kid(node, name) { if (!node) return null; for (let i = 0; i < node.c.length; i++) if (node.c[i].n === name) return node.c[i]; return null; }
  function at(node, name) {
    if (!node) return undefined;
    const a = node.a;
    if (a[name] !== undefined) return a[name];
    for (const k in a) { const i = k.indexOf(':'); if (i >= 0 && k.slice(i + 1) === name && k.slice(0, i) !== 'xmlns') return a[k]; }
    return undefined;
  }
  function rid(node, name) { // r:id / r:embed with any prefix
    if (!node) return undefined;
    for (const k in node.a) { const i = k.indexOf(':'); if (i > 0 && k.slice(0, i) !== 'xmlns' && k.slice(i + 1) === (name || 'id')) return node.a[k]; }
    return undefined;
  }
  function find(node, name) { if (!node) return null; if (node.n === name) return node; for (let i = 0; i < node.c.length; i++) { const f = find(node.c[i], name); if (f) return f; } return null; }
  function bool(v, d) { return v === undefined ? d : (v === '1' || v === 'true'); }
  function unescX(s) { return String(s || '').replace(/_x([0-9A-Fa-f]{4})_/g, function (m, h) { return String.fromCharCode(parseInt(h, 16)); }); }
  function guid() {
    const b = randomBytes(16); b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
    const h = Array.from(b).map(function (x) { return ('0' + x.toString(16)).slice(-2); }).join('').toUpperCase();
    return '{' + h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20) + '}';
  }
  function hex6(c) { const m = /^#?([0-9a-f]{6})$/i.exec(String(c || '')); return m ? m[1].toUpperCase() : null; }

  // sheetProtection attribute names (value "1" = action is protected) and our `allow` keys
  const PROT_ATTRS = [['formatCells', 'formatCells'], ['formatColumns', 'formatColumns'], ['formatRows', 'formatRows'], ['insertColumns', 'insertColumns'],
    ['insertRows', 'insertRows'], ['insertHyperlinks', 'insertHyperlinks'], ['deleteColumns', 'deleteColumns'], ['deleteRows', 'deleteRows'],
    ['sort', 'sort'], ['autoFilter', 'autoFilter'], ['pivotTables', 'pivotTables']];
  const DEFAULT_ALLOW = { selectLocked: true, selectUnlocked: true, formatCells: false, formatColumns: false, formatRows: false, insertColumns: false, insertRows: false,
    insertHyperlinks: false, deleteColumns: false, deleteRows: false, sort: false, autoFilter: false, pivotTables: false, objects: false };

  function hashAttrs(h, prefix) {
    if (!h) return '';
    const p = prefix || '';
    const cap = function (n) { return p ? p + n.charAt(0).toUpperCase() + n.slice(1) : n; };
    return ' ' + cap('algorithmName') + '="' + escA(h.algorithmName || 'SHA-512') + '" ' + cap('hashValue') + '="' + escA(h.hashValue) + '" ' + cap('saltValue') + '="' + escA(h.saltValue) + '" ' + cap('spinCount') + '="' + (h.spinCount | 0) + '"';
  }
  function readHash(node, prefix) {
    const p = prefix || '';
    const cap = function (n) { return p ? p + n.charAt(0).toUpperCase() + n.slice(1) : n; };
    const hv = at(node, cap('hashValue'));
    if (!hv) return null;
    return { algorithmName: at(node, cap('algorithmName')) || 'SHA-512', hashValue: hv, saltValue: at(node, cap('saltValue')) || '', spinCount: +at(node, cap('spinCount')) || 0 };
  }

  // ---- drawings: px <-> cell anchors ----
  function anchorFrom(sheet, x, y) {
    let c = 0, acc = 0;
    while (c < OX.MAX_COLS - 1) { const w = sheet.colWidth(c); if (acc + w > x) break; acc += w; c++; }
    const colOff = Math.max(0, Math.round((x - acc) * EMU));
    let r = 0; acc = 0;
    while (r < OX.MAX_ROWS - 1) { const h = sheet.rowHeight(r); if (acc + h > y) break; acc += h; r++; }
    return { c: c, colOff: colOff, r: r, rowOff: Math.max(0, Math.round((y - acc) * EMU)) };
  }
  function anchorToPx(sheet, node) {
    if (!node) return null;
    const num = function (n) { const k = kid(node, n); return k ? +k.t || 0 : 0; };
    let x = 0, y = 0;
    const col = num('col'), row = num('row');
    for (let c = 0; c < Math.min(col, OX.MAX_COLS); c++) x += sheet.colWidth(c);
    for (let r = 0; r < Math.min(row, OX.MAX_ROWS); r++) y += sheet.rowHeight(r);
    return { x: x + num('colOff') / EMU, y: y + num('rowOff') / EMU };
  }
  const PRESET = { rect: 'rect', roundRect: 'roundRect', ellipse: 'ellipse', triangle: 'triangle', rightArrow: 'rightArrow', callout: 'wedgeRoundRectCallout', line: 'line', arrow: 'line' };
  const PRESET_IN = { rect: 'rect', roundRect: 'roundRect', ellipse: 'ellipse', triangle: 'triangle', rightArrow: 'rightArrow', wedgeRoundRectCallout: 'callout', wedgeRectCallout: 'callout', line: 'line', straightConnector1: 'line' };
  function solidFill(c) { const h = hex6(c); return h ? '<a:solidFill><a:srgbClr val="' + h + '"/></a:solidFill>' : '<a:noFill/>'; }
  function xfrm(o) {
    const rot = o.rot ? ' rot="' + Math.round(((o.rot % 360) + 360) % 360 * 60000) + '"' : '';
    return '<a:xfrm' + rot + (o.flipH ? ' flipH="1"' : '') + (o.flipV ? ' flipV="1"' : '') + '><a:off x="' + Math.round(o.x * EMU) + '" y="' + Math.round(o.y * EMU) + '"/><a:ext cx="' + Math.max(1, Math.round(o.w * EMU)) + '" cy="' + Math.max(1, Math.round(o.h * EMU)) + '"/></a:xfrm>';
  }
  function txBody(o) {
    const lines = String(o.text || '').split('\n');
    const algn = o.align === 'left' ? 'l' : o.align === 'right' ? 'r' : 'ctr';
    const anchor = o.valign === 'top' ? 't' : o.valign === 'bottom' ? 'b' : 'ctr';
    const color = hex6(o.textColor) || (o.type === 'textbox' ? '000000' : 'FFFFFF');
    const sz = Math.round((o.fontSize || 11) * 100);
    return '<xdr:txBody><a:bodyPr vertOverflow="clip" wrap="square" rtlCol="0" anchor="' + anchor + '"/><a:lstStyle/>' + lines.map(function (ln) {
      return '<a:p><a:pPr algn="' + algn + '"/>' + (ln ? '<a:r><a:rPr lang="en-US" sz="' + sz + '"' + (o.bold ? ' b="1"' : '') + (o.italic ? ' i="1"' : '') + '><a:solidFill><a:srgbClr val="' + color + '"/></a:solidFill></a:rPr><a:t>' + esc(ln) + '</a:t></a:r>' : '<a:endParaRPr lang="en-US" sz="' + sz + '"/>') + '</a:p>';
    }).join('') + '</xdr:txBody>';
  }
  function dataUrlInfo(src) {
    const m = /^data:image\/(png|jpe?g|gif|bmp|webp|svg\+xml);base64,(.*)$/i.exec(String(src || ''));
    if (!m) return null;
    let ext = m[1].toLowerCase(); if (ext === 'jpg') ext = 'jpeg';
    if (ext === 'svg+xml' || ext === 'webp') return null; // not supported by Excel's drawing parts
    return { ext: ext === 'jpeg' ? 'jpeg' : ext, mime: 'image/' + ext, bytes: fromBase64(m[2]) };
  }

  function threadLegacyText(th) {
    const items = th.items || [];
    let t = '[Threaded comment]\n\nYour version of Excel allows you to read this threaded comment; however, any edits to it will get removed if the file is opened in a newer version of Excel. Learn more: https://go.microsoft.com/fwlink/?linkid=870924\n\nComment:\n    ' + (items[0] ? items[0].text : '');
    for (let i = 1; i < items.length; i++) t += '\nReply:\n    ' + items[i].text;
    return t;
  }

  OX.XLSXExtras = {
    DEFAULT_ALLOW: DEFAULT_ALLOW,
    /** <protection> attributes for a cellXfs entry, or null (Excel default: locked, not hidden). */
    styleProtection: function (s) {
      if (!s || (!s.unlocked && !s.hideFormula)) return null;
      return (s.unlocked ? ' locked="0"' : '') + (s.hideFormula ? ' hidden="1"' : '');
    },
    readStyleProtection: function (xf, s) {
      const p = kid(xf, 'protection');
      if (!p) return;
      if (at(p, 'locked') !== undefined && !bool(at(p, 'locked'), true)) s.unlocked = true;
      if (bool(at(p, 'hidden'), false)) s.hideFormula = true;
    },

    /** Everything a worksheet part needs: {protection, hyperlinks, drawing, notes: [{r,c,text,author}], rels: []} */
    writeSheet: function (wb, sheet, si, ctx) {
      const out = { protection: '', hyperlinks: '', drawing: '', notes: [], rels: [] };
      const n = si + 1;
      // protection
      const pr = sheet.protection;
      if (pr) {
        const allow = Object.assign({}, DEFAULT_ALLOW, pr.allow || {});
        let x = '<sheetProtection' + (pr.hash ? hashAttrs(pr.hash) : '') + (pr.legacy && !pr.hash ? ' password="' + escA(pr.legacy) + '"' : '') + ' sheet="1"';
        x += ' objects="' + (allow.objects ? 0 : 1) + '" scenarios="1"';
        PROT_ATTRS.forEach(function (p) { if (allow[p[1]]) x += ' ' + p[0] + '="0"'; });
        if (!allow.selectLocked) x += ' selectLockedCells="1"';
        if (!allow.selectUnlocked) x += ' selectUnlockedCells="1"';
        out.protection = x + '/>';
      }
      // hyperlinks
      const links = sheet.hyperlinks;
      if (links && links.size) {
        const list = [];
        links.forEach(function (l, k) { if (l && (l.url || l.loc)) list.push({ k: k, l: l }); });
        list.sort(function (a, b) { return a.k - b.k; });
        let hn = 0;
        const items = list.map(function (x) {
          const ref = OX.addr(Math.floor(x.k / 16384), x.k % 16384);
          let a = '<hyperlink ref="' + ref + '"';
          if (x.l.url) {
            const id = 'rIdHl' + (++hn);
            out.rels.push({ id: id, type: REL + 'hyperlink', target: x.l.url, external: true });
            a += ' r:id="' + id + '"';
          }
          if (x.l.loc) a += ' location="' + escA(x.l.loc) + '"';
          if (x.l.tip) a += ' tooltip="' + escA(x.l.tip) + '"';
          const v = sheet.getValue(Math.floor(x.k / 16384), x.k % 16384);
          if (typeof v === 'string' && v) a += ' display="' + escA(v) + '"';
          return a + '/>';
        });
        if (items.length) out.hyperlinks = '<hyperlinks>' + items.join('') + '</hyperlinks>';
      }
      // threaded comments (+ their legacy-comment fallbacks)
      const threads = [];
      if (sheet.comments && sheet.comments.size) {
        sheet.comments.forEach(function (th, k) {
          const cell = sheet.cells.get(k);
          if (!th || !th.items || !th.items.length || (cell && cell.n)) return; // a note on the same cell wins
          threads.push({ k: k, th: th });
        });
        threads.sort(function (a, b) { return a.k - b.k; });
      }
      if (threads.length) {
        ctx.persons = ctx.persons || new Map();
        let x = XML_HEAD + '<ThreadedComments xmlns="' + NS_TC + '" xmlns:x="' + NS_MAIN + '">';
        threads.forEach(function (t) {
          const ref = OX.addr(Math.floor(t.k / 16384), t.k % 16384);
          let rootId = null;
          t.th.items.forEach(function (it, i) {
            const author = it.author || 'Author';
            if (!ctx.persons.has(author)) ctx.persons.set(author, guid());
            const id = guid();
            if (!i) rootId = id;
            const dT = (it.t ? new Date(it.t) : new Date()).toISOString().replace(/Z$/, '').replace(/(\.\d{2})\d$/, '$1');
            x += '<threadedComment ref="' + ref + '" dT="' + dT + '" personId="' + ctx.persons.get(author) + '" id="' + id + '"' + (i ? ' parentId="' + rootId + '"' : (t.th.resolved ? ' done="1"' : '')) + '><text>' + esc(it.text) + '</text></threadedComment>';
          });
          out.notes.push({ r: Math.floor(t.k / 16384), c: t.k % 16384, text: threadLegacyText(t.th), author: 'tc=' + rootId });
        });
        x += '</ThreadedComments>';
        const name = 'xl/threadedComments/threadedComment' + n + '.xml';
        ctx.files.push({ name: name, data: x });
        ctx.overrides.push(['/' + name, 'application/vnd.ms-excel.threadedcomments+xml']);
        out.rels.push({ id: 'rIdTc1', type: REL_TC, target: '../threadedComments/threadedComment' + n + '.xml' });
      }
      // drawing: pictures, shapes, text boxes
      const objs = (sheet.objects || []).filter(function (o) { return o && (o.type !== 'picture' || dataUrlInfo(o.src)); });
      if (objs.length) {
        const drels = [];
        let id = 1, x = XML_HEAD + '<xdr:wsDr xmlns:xdr="' + NS_XDR + '" xmlns:a="' + NS_A + '" xmlns:r="' + NS_R + '">';
        objs.forEach(function (o) {
          const f = anchorFrom(sheet, o.x, o.y);
          x += '<xdr:oneCellAnchor><xdr:from><xdr:col>' + f.c + '</xdr:col><xdr:colOff>' + f.colOff + '</xdr:colOff><xdr:row>' + f.r + '</xdr:row><xdr:rowOff>' + f.rowOff + '</xdr:rowOff></xdr:from>' +
            '<xdr:ext cx="' + Math.max(1, Math.round(o.w * EMU)) + '" cy="' + Math.max(1, Math.round(o.h * EMU)) + '"/>';
          id++;
          const nm = escA(o.name || ((o.type === 'picture' ? 'Picture ' : o.type === 'textbox' ? 'TextBox ' : 'Shape ') + (id - 1)));
          if (o.type === 'picture') {
            const info = dataUrlInfo(o.src);
            ctx.mediaSeq = (ctx.mediaSeq || 0) + 1;
            const mname = 'image' + ctx.mediaSeq + '.' + (info.ext === 'jpeg' ? 'jpeg' : info.ext);
            ctx.files.push({ name: 'xl/media/' + mname, data: info.bytes });
            ctx.overrides.push(['/xl/media/' + mname, info.mime]);
            const rId = 'rId' + (drels.length + 1);
            drels.push({ id: rId, type: REL + 'image', target: '../media/' + mname });
            x += '<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="' + id + '" name="' + nm + '"' + (o.alt ? ' descr="' + escA(o.alt) + '"' : '') + '/><xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr>' +
              '<xdr:blipFill><a:blip r:embed="' + rId + '"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill><xdr:spPr>' + xfrm(o) + '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>' +
              (o.line ? '<a:ln w="' + Math.round((o.lineW || 1) * 12700) + '">' + solidFill(o.line) + '</a:ln>' : '') + '</xdr:spPr></xdr:pic>';
          } else {
            const isLine = o.shape === 'line' || o.shape === 'arrow';
            const prst = o.type === 'textbox' ? 'rect' : (PRESET[o.shape] || 'rect');
            x += '<xdr:sp macro="" textlink=""><xdr:nvSpPr><xdr:cNvPr id="' + id + '" name="' + nm + '"/><xdr:cNvSpPr' + (o.type === 'textbox' ? ' txBox="1"' : '') + '/></xdr:nvSpPr><xdr:spPr>' + xfrm(o) +
              '<a:prstGeom prst="' + prst + '"><a:avLst/></a:prstGeom>' + (isLine ? '<a:noFill/>' : solidFill(o.fill)) +
              '<a:ln w="' + Math.round((o.lineW || 1) * 12700) + '">' + solidFill(o.line) + (o.shape === 'arrow' ? '<a:tailEnd type="triangle"/>' : '') + '</a:ln></xdr:spPr>' +
              (isLine ? '' : txBody(o)) + '</xdr:sp>';
          }
          x += '<xdr:clientData/></xdr:oneCellAnchor>';
        });
        x += '</xdr:wsDr>';
        const dname = 'xl/drawings/drawing' + n + '.xml';
        ctx.files.push({ name: dname, data: x });
        ctx.overrides.push(['/' + dname, 'application/vnd.openxmlformats-officedocument.drawing+xml']);
        if (drels.length) ctx.files.push({ name: 'xl/drawings/_rels/drawing' + n + '.xml.rels', data: XML_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + drels.map(function (r) { return '<Relationship Id="' + r.id + '" Type="' + r.type + '" Target="' + escA(r.target) + '"/>'; }).join('') + '</Relationships>' });
        out.rels.push({ id: 'rIdDr1', type: REL + 'drawing', target: '../drawings/drawing' + n + '.xml' });
        out.drawing = '<drawing r:id="rIdDr1"/>';
      }
      return out;
    },

    /** Workbook-level parts: returns the <workbookProtection> element (or ''), adds the persons part. */
    writeWorkbook: function (wb, ctx) {
      if (ctx.persons && ctx.persons.size) {
        let x = XML_HEAD + '<personList xmlns="' + NS_TC + '" xmlns:x="' + NS_MAIN + '">';
        ctx.persons.forEach(function (id, name) { x += '<person displayName="' + escA(name) + '" id="' + id + '" userId="' + escA(name) + '" providerId="None"/>'; });
        ctx.files.push({ name: 'xl/persons/person.xml', data: x + '</personList>' });
        ctx.overrides.push(['/xl/persons/person.xml', 'application/vnd.ms-excel.person+xml']);
        ctx.wbRels = (ctx.wbRels || []).concat([{ id: 'rIdPerson1', type: REL_PERSON, target: 'persons/person.xml' }]);
      }
      const p = wb.protection;
      if (!p || !p.structure) return '';
      return '<workbookProtection' + (p.hash ? hashAttrs(p.hash, 'workbook') : '') + (p.legacy && !p.hash ? ' workbookPassword="' + escA(p.legacy) + '"' : '') + ' lockStructure="1"/>';
    },

    readWorkbook: function (wb, wroot) {
      const wp = kid(wroot, 'workbookProtection');
      if (wp && bool(at(wp, 'lockStructure'), false)) {
        wb.protection = { structure: true };
        const h = readHash(wp, 'workbook');
        if (h) wb.protection.hash = h;
        else if (at(wp, 'workbookPassword')) wb.protection.legacy = at(wp, 'workbookPassword');
      }
    },

    /** Reads protection, hyperlinks, threaded comments and drawings. `notes` (key -> text) may be edited. */
    readSheet: function (wb, sheet, pkg, part, ws, rels, ctx, notes) {
      const warn = ctx.warn || function () {};
      // protection
      const sp = kid(ws, 'sheetProtection');
      if (sp && bool(at(sp, 'sheet'), false)) {
        const allow = Object.assign({}, DEFAULT_ALLOW);
        PROT_ATTRS.forEach(function (p) { allow[p[1]] = !bool(at(sp, p[0]), true); });
        allow.objects = !bool(at(sp, 'objects'), false);
        allow.selectLocked = !bool(at(sp, 'selectLockedCells'), false);
        allow.selectUnlocked = !bool(at(sp, 'selectUnlockedCells'), false);
        sheet.protection = { allow: allow };
        const h = readHash(sp);
        if (h) sheet.protection.hash = h; else if (at(sp, 'password')) sheet.protection.legacy = at(sp, 'password');
      }
      const relById = {};
      rels.forEach(function (r) { relById[r.id] = r; });
      // hyperlinks
      const hl = kid(ws, 'hyperlinks');
      if (hl) {
        const map = new Map();
        kids(hl, 'hyperlink').forEach(function (h) {
          const rg = OX.parseRange(String(at(h, 'ref') || '').replace(/\$/g, ''));
          if (!rg) return;
          const link = {};
          const id = rid(h, 'id');
          if (id && relById[id]) link.url = relById[id].raw || relById[id].target;
          if (at(h, 'location')) link.loc = at(h, 'location');
          if (at(h, 'tooltip')) link.tip = at(h, 'tooltip');
          if (!link.url && !link.loc) return;
          let n = 0;
          for (let r = rg.r1; r <= rg.r2 && n < 10000; r++) for (let c = rg.c1; c <= rg.c2 && n < 10000; c++, n++) map.set(r * 16384 + c, Object.assign({}, link));
        });
        if (map.size) sheet.hyperlinks = map;
      }
      // threaded comments
      rels.filter(function (r) { return r.type === REL_TC || /\/threadedComment$/i.test(r.type); }).forEach(function (rel) {
        const doc = rel.target && pkg.xml(rel.target);
        const root = doc && (kid(doc, 'ThreadedComments') || doc.c[0]);
        if (!root) return;
        if (ctx._persons === undefined) {
          ctx._persons = {};
          const key = Object.keys(pkg.files).find(function (k) { return /(^|\/)persons\/person[^/]*\.xml$/i.test(k); });
          const pd = key && pkg.xml(key);
          const pl = pd && (kid(pd, 'personList') || pd.c[0]);
          kids(pl, 'person').forEach(function (p) { ctx._persons[at(p, 'id')] = at(p, 'displayName') || 'Author'; });
        }
        const byId = {}, map = sheet.comments instanceof Map ? sheet.comments : new Map();
        kids(root, 'threadedComment').forEach(function (tc) {
          const p = OX.parseAddr(at(tc, 'ref') || '');
          if (!p) return;
          const k = p.r * 16384 + p.c;
          const t = kid(tc, 'text');
          const item = { id: 'c' + Math.random().toString(36).slice(2, 10), author: ctx._persons[at(tc, 'personId')] || 'Author', text: t ? unescX(t.t) : '', t: at(tc, 'dT') ? new Date(at(tc, 'dT') + (/Z|[+-]\d\d:?\d\d$/.test(at(tc, 'dT')) ? '' : 'Z')).toISOString() : null };
          const parent = at(tc, 'parentId');
          if (parent && byId[parent]) { byId[parent].items.push(item); return; }
          const th = { id: 't' + Math.random().toString(36).slice(2, 10), resolved: bool(at(tc, 'done'), false), items: [item] };
          byId[at(tc, 'id')] = th;
          map.set(k, th);
          delete notes[k];
        });
        if (map.size) sheet.comments = map;
      });
      // drawings
      const dr = kid(ws, 'drawing');
      const drel = dr && relById[rid(dr, 'id')];
      if (drel && drel.target) {
        const doc = pkg.xml(drel.target);
        const root = doc && (kid(doc, 'wsDr') || doc.c[0]);
        const mrels = {};
        pkg.rels(drel.target).forEach(function (r) { mrels[r.id] = r; });
        const objs = [];
        (root ? root.c : []).forEach(function (anc) {
          if (!/Anchor$/.test(anc.n)) return;
          let pos, w = 0, h = 0;
          if (anc.n === 'absoluteAnchor') { const p = kid(anc, 'pos'); pos = { x: (+at(p, 'x') || 0) / EMU, y: (+at(p, 'y') || 0) / EMU }; }
          else pos = anchorToPx(sheet, kid(anc, 'from'));
          const ext = kid(anc, 'ext');
          if (ext) { w = (+at(ext, 'cx') || 0) / EMU; h = (+at(ext, 'cy') || 0) / EMU; }
          else if (kid(anc, 'to')) { const p2 = anchorToPx(sheet, kid(anc, 'to')); w = p2.x - pos.x; h = p2.y - pos.y; }
          const el = anc.c.find(function (k) { return k.n === 'pic' || k.n === 'sp' || k.n === 'cxnSp' || k.n === 'graphicFrame' || k.n === 'grpSp'; });
          if (!el || !pos) return;
          if (el.n === 'graphicFrame') return; // charts are handled by the charts module
          if (el.n === 'grpSp') { warn('Skipped grouped shapes on ' + sheet.name); return; }
          const xf = find(el, 'xfrm');
          if (!w || !h) { const e2 = kid(xf, 'ext'); if (e2) { w = (+at(e2, 'cx') || 0) / EMU; h = (+at(e2, 'cy') || 0) / EMU; } }
          const o = { id: 'o' + Math.random().toString(36).slice(2, 10), x: Math.round(pos.x), y: Math.round(pos.y), w: Math.max(1, Math.round(w)), h: Math.max(1, Math.round(h)) };
          if (xf && at(xf, 'rot')) o.rot = Math.round((+at(xf, 'rot') || 0) / 60000);
          if (xf && bool(at(xf, 'flipH'), false)) o.flipH = true;
          if (xf && bool(at(xf, 'flipV'), false)) o.flipV = true;
          const nv = find(el, 'cNvPr');
          if (nv && at(nv, 'name')) o.name = at(nv, 'name');
          if (nv && at(nv, 'descr')) o.alt = at(nv, 'descr');
          const spPr = kid(el, 'spPr');
          const lnEl = kid(spPr, 'ln');
          const color = function (node) { const s = node && find(node, 'srgbClr'); return s && at(s, 'val') ? '#' + at(s, 'val').toUpperCase() : null; };
          if (el.n === 'pic') {
            const blip = find(el, 'blip');
            const mr = blip && mrels[rid(blip, 'embed')];
            const bytes = mr && mr.target && pkg.get(mr.target);
            if (!bytes) { warn('Skipped a linked or missing picture on ' + sheet.name); return; }
            const ext2 = String(mr.target.split('.').pop()).toLowerCase();
            const mime = ext2 === 'jpg' || ext2 === 'jpeg' ? 'image/jpeg' : ext2 === 'gif' ? 'image/gif' : ext2 === 'bmp' ? 'image/bmp' : ext2 === 'png' ? 'image/png' : null;
            if (!mime) { warn('Skipped a picture in an unsupported format (' + ext2 + ') on ' + sheet.name); return; }
            o.type = 'picture'; o.src = 'data:' + mime + ';base64,' + toBase64(OX.Zip && OX.Zip.toBytes ? OX.Zip.toBytes(bytes) : bytes);
            if (lnEl && !kid(lnEl, 'noFill')) { o.line = color(lnEl); o.lineW = (+at(lnEl, 'w') || 12700) / 12700; }
          } else {
            const geom = find(spPr, 'prstGeom');
            const prst = geom ? at(geom, 'prst') : 'rect';
            const cnv = find(el, 'cNvSpPr');
            o.type = cnv && bool(at(cnv, 'txBox'), false) ? 'textbox' : 'shape';
            o.shape = PRESET_IN[prst] || 'rect';
            if (o.shape === 'line' && lnEl && (kid(lnEl, 'tailEnd') && at(kid(lnEl, 'tailEnd'), 'type') && at(kid(lnEl, 'tailEnd'), 'type') !== 'none')) o.shape = 'arrow';
            if (!PRESET_IN[prst] && o.type === 'shape') warn('Shape "' + prst + '" on ' + sheet.name + ' shown as a rectangle');
            o.fill = kid(spPr, 'noFill') ? null : (color(kid(spPr, 'solidFill')) || (o.type === 'textbox' ? '#FFFFFF' : '#4472C4'));
            o.line = lnEl && kid(lnEl, 'noFill') ? null : (color(lnEl) || (o.type === 'textbox' ? null : '#2F528F'));
            o.lineW = lnEl && at(lnEl, 'w') ? (+at(lnEl, 'w')) / 12700 : 1;
            const tb = kid(el, 'txBody');
            if (tb) {
              o.text = kids(tb, 'p').map(function (p) { return kids(p, 'r').map(function (r) { const t = kid(r, 't'); return t ? t.t : ''; }).join(''); }).join('\n');
              const rPr = find(tb, 'rPr');
              if (rPr) { if (at(rPr, 'sz')) o.fontSize = (+at(rPr, 'sz')) / 100; if (bool(at(rPr, 'b'), false)) o.bold = true; if (bool(at(rPr, 'i'), false)) o.italic = true; const tc = color(rPr); if (tc) o.textColor = tc; }
              const pPr = find(tb, 'pPr'); const al = pPr && at(pPr, 'algn'); if (al) o.align = al === 'l' ? 'left' : al === 'r' ? 'right' : 'center';
              const bp = kid(tb, 'bodyPr'); const an = bp && at(bp, 'anchor'); if (an) o.valign = an === 't' ? 'top' : an === 'b' ? 'bottom' : 'middle';
            }
          }
          objs.push(o);
        });
        if (objs.length) sheet.objects = objs;
      }
    }
  };
})(globalThis.OX = globalThis.OX || {});
