/* ZIP container support in pure JS (works in browsers from file:// and in jsc):
 *  OX.Utf8.encode(str) -> Uint8Array, OX.Utf8.decode(bytes) -> str
 *  OX.Base64.encode(bytes) -> str,     OX.Base64.decode(str) -> Uint8Array
 *  OX.Zip.crc32(bytes), OX.Zip.deflateRaw(bytes, level), OX.Zip.inflateRaw(bytes, expectedSize)
 *  OX.Zip.write([{name, data, store?}], {level}) -> Uint8Array  (store: true keeps that entry uncompressed)
 *  OX.Zip.read(bytes) -> { name: Uint8Array } (synchronous) */
(function (OX) {
  'use strict';

  function toBytes(x) {
    if (x instanceof Uint8Array) return x;
    if (x instanceof ArrayBuffer) return new Uint8Array(x);
    if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
    if (typeof x === 'string') return Utf8.encode(x);
    if (Array.isArray(x)) return new Uint8Array(x);
    throw new Error('Expected binary data');
  }

  // ---------- UTF-8 ----------
  const Utf8 = {
    encode: function (str) {
      str = String(str);
      const n = str.length;
      const out = new Uint8Array(n * 3);
      let p = 0;
      for (let i = 0; i < n; i++) {
        let c = str.charCodeAt(i);
        if (c < 0x80) { out[p++] = c; continue; }
        if (c >= 0xD800 && c <= 0xDBFF && i + 1 < n) {
          const d = str.charCodeAt(i + 1);
          if (d >= 0xDC00 && d <= 0xDFFF) { c = 0x10000 + ((c - 0xD800) << 10) + (d - 0xDC00); i++; }
          else c = 0xFFFD;
        } else if (c >= 0xD800 && c <= 0xDFFF) c = 0xFFFD;
        if (c < 0x800) { out[p++] = 0xC0 | (c >> 6); out[p++] = 0x80 | (c & 63); }
        else if (c < 0x10000) { out[p++] = 0xE0 | (c >> 12); out[p++] = 0x80 | ((c >> 6) & 63); out[p++] = 0x80 | (c & 63); }
        else { out[p++] = 0xF0 | (c >> 18); out[p++] = 0x80 | ((c >> 12) & 63); out[p++] = 0x80 | ((c >> 6) & 63); out[p++] = 0x80 | (c & 63); }
      }
      return out.slice(0, p);
    },
    decode: function (bytes, start, end) {
      bytes = toBytes(bytes);
      let i = start || 0;
      end = end === undefined ? bytes.length : end;
      if (i === 0 && end >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) i = 3;
      const parts = [];
      let buf = [];
      while (i < end) {
        const b = bytes[i];
        let c;
        if (b < 0x80) { c = b; i++; }
        else if (b >= 0xC2 && b < 0xE0 && i + 1 < end && (bytes[i + 1] & 0xC0) === 0x80) { c = ((b & 31) << 6) | (bytes[i + 1] & 63); i += 2; }
        else if (b >= 0xE0 && b < 0xF0 && i + 2 < end && (bytes[i + 1] & 0xC0) === 0x80 && (bytes[i + 2] & 0xC0) === 0x80) {
          c = ((b & 15) << 12) | ((bytes[i + 1] & 63) << 6) | (bytes[i + 2] & 63); i += 3;
          if (c < 0x800) c = 0xFFFD;
        } else if (b >= 0xF0 && b < 0xF5 && i + 3 < end && (bytes[i + 1] & 0xC0) === 0x80 && (bytes[i + 2] & 0xC0) === 0x80 && (bytes[i + 3] & 0xC0) === 0x80) {
          c = ((b & 7) << 18) | ((bytes[i + 1] & 63) << 12) | ((bytes[i + 2] & 63) << 6) | (bytes[i + 3] & 63); i += 4;
          if (c < 0x10000 || c > 0x10FFFF) c = 0xFFFD;
        } else { c = 0xFFFD; i++; }
        if (c >= 0x10000) { c -= 0x10000; buf.push(0xD800 + (c >> 10), 0xDC00 + (c & 1023)); }
        else buf.push(c);
        if (buf.length >= 8192) { parts.push(String.fromCharCode.apply(null, buf)); buf = []; }
      }
      if (buf.length) parts.push(String.fromCharCode.apply(null, buf));
      return parts.join('');
    }
  };

  /** Chunked UTF-8 byte builder: push strings/bytes, get one Uint8Array (no giant intermediate strings). */
  function Builder() { this.chunks = []; this.pend = []; this.pendLen = 0; this.size = 0; }
  Builder.prototype.push = function (s) {
    if (!s) return this;
    this.pend.push(s); this.pendLen += s.length;
    if (this.pendLen >= 1 << 20) this.flush();
    return this;
  };
  Builder.prototype.flush = function () {
    if (!this.pend.length) return;
    const b = Utf8.encode(this.pend.length === 1 ? this.pend[0] : this.pend.join(''));
    this.pend = []; this.pendLen = 0;
    this.chunks.push(b); this.size += b.length;
  };
  Builder.prototype.pushBytes = function (b) { this.flush(); this.chunks.push(b); this.size += b.length; return this; };
  Builder.prototype.toBytes = function () {
    this.flush();
    if (this.chunks.length === 1) return this.chunks[0];
    const out = new Uint8Array(this.size);
    let p = 0;
    for (let i = 0; i < this.chunks.length; i++) { out.set(this.chunks[i], p); p += this.chunks[i].length; }
    this.chunks = [out];
    return out;
  };
  Utf8.builder = function () { return new Builder(); };

  // ---------- Base64 ----------
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const B64REV = new Int16Array(256).fill(-1);
  for (let i = 0; i < 64; i++) B64REV[B64.charCodeAt(i)] = i;
  B64REV[45] = 62; B64REV[95] = 63; // URL-safe variants
  const Base64 = {
    encode: function (bytes) {
      bytes = toBytes(bytes);
      const parts = [];
      let s = '';
      const n = bytes.length;
      let i = 0;
      for (; i + 2 < n; i += 3) {
        const v = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
        s += B64[v >> 18] + B64[(v >> 12) & 63] + B64[(v >> 6) & 63] + B64[v & 63];
        if (s.length > 16384) { parts.push(s); s = ''; }
      }
      if (i < n) {
        const v = (bytes[i] << 16) | (i + 1 < n ? bytes[i + 1] << 8 : 0);
        s += B64[v >> 18] + B64[(v >> 12) & 63] + (i + 1 < n ? B64[(v >> 6) & 63] : '=') + '=';
      }
      parts.push(s);
      return parts.join('');
    },
    decode: function (str) {
      str = String(str);
      const out = new Uint8Array(Math.ceil(str.length * 3 / 4));
      let p = 0, acc = 0, bits = 0;
      for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        if (c === 61) break; // '='
        const v = c < 256 ? B64REV[c] : -1;
        if (v < 0) continue; // whitespace etc.
        acc = (acc << 6) | v; bits += 6;
        if (bits >= 8) { bits -= 8; out[p++] = (acc >> bits) & 255; }
      }
      return out.slice(0, p);
    }
  };

  // ---------- CRC32 ----------
  const CRC_TABLE = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    CRC_TABLE[n] = c;
  }
  function crc32(bytes, crc) {
    bytes = toBytes(bytes);
    let c = (crc === undefined ? 0 : crc) ^ -1;
    for (let i = 0, n = bytes.length; i < n; i++) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
  }

  // ---------- DEFLATE constants ----------
  const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
  const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
  const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
  const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
  const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

  // ---------- INFLATE ----------
  // Build a fast lookup table: index = next `maxLen` bits (LSB-first), entry = (symbol << 4) | codeLength
  function buildDecode(lengths, n) {
    let maxLen = 0;
    for (let i = 0; i < n; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
    if (maxLen === 0) return { table: new Int32Array(2), bits: 1 };
    const blCount = new Int32Array(16);
    for (let i = 0; i < n; i++) if (lengths[i]) blCount[lengths[i]]++;
    const nextCode = new Int32Array(16);
    let code = 0;
    for (let b = 1; b <= 15; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
    const size = 1 << maxLen;
    const table = new Int32Array(size);
    for (let sym = 0; sym < n; sym++) {
      const len = lengths[sym];
      if (!len) continue;
      let c = nextCode[len]++;
      // reverse bits (Huffman codes are packed MSB-first)
      let rev = 0;
      for (let k = 0; k < len; k++) { rev = (rev << 1) | (c & 1); c >>= 1; }
      const entry = (sym << 4) | len;
      for (let j = rev; j < size; j += 1 << len) table[j] = entry;
    }
    return { table: table, bits: maxLen };
  }

  let FIXED_LIT = null, FIXED_DIST = null;
  function fixedTables() {
    if (!FIXED_LIT) {
      const l = new Uint8Array(288);
      for (let i = 0; i < 144; i++) l[i] = 8;
      for (let i = 144; i < 256; i++) l[i] = 9;
      for (let i = 256; i < 280; i++) l[i] = 7;
      for (let i = 280; i < 288; i++) l[i] = 8;
      FIXED_LIT = buildDecode(l, 288);
      const d = new Uint8Array(30).fill(5);
      FIXED_DIST = buildDecode(d, 30);
    }
  }

  function inflateRaw(input, expected) {
    input = toBytes(input);
    let out = new Uint8Array(expected > 0 ? expected : Math.max(1024, input.length * 4));
    let op = 0;
    let pos = 0, bitBuf = 0, bitCnt = 0, pad = 0;
    const inLen = input.length;
    function need(n) {
      while (bitCnt < n) {
        if (pos < inLen) bitBuf |= input[pos++] << bitCnt;
        else if (++pad > 4) throw new Error('inflate: unexpected end of data');
        bitCnt += 8; // zero padding past the end is allowed for the final table lookups
      }
    }
    function bits(n) {
      if (!n) return 0;
      need(n);
      const v = bitBuf & ((1 << n) - 1);
      bitBuf >>>= n; bitCnt -= n;
      return v;
    }
    function ensure(extra) {
      if (op + extra <= out.length) return;
      let sz = out.length * 2;
      while (sz < op + extra) sz *= 2;
      const nb = new Uint8Array(sz);
      nb.set(out.subarray(0, op));
      out = nb;
    }
    function decodeSym(t) {
      need(t.bits);
      const e = t.table[bitBuf & ((1 << t.bits) - 1)];
      const len = e & 15;
      if (!len) throw new Error('inflate: invalid Huffman code');
      bitBuf >>>= len; bitCnt -= len;
      return e >> 4;
    }
    let final = 0;
    while (!final) {
      final = bits(1);
      const type = bits(2);
      if (type === 0) {
        // stored: align to byte
        // whole bytes already pulled into the bit buffer belong to the stored block: give them back
        pos -= Math.max(0, (bitCnt >> 3) - pad); pad = 0;
        bitBuf = 0; bitCnt = 0;
        if (pos + 4 > inLen) throw new Error('inflate: truncated stored block');
        const len = input[pos] | (input[pos + 1] << 8);
        const nlen = input[pos + 2] | (input[pos + 3] << 8);
        if ((len ^ 0xFFFF) !== nlen) throw new Error('inflate: bad stored block length');
        pos += 4;
        if (pos + len > inLen) throw new Error('inflate: truncated stored block');
        ensure(len);
        out.set(input.subarray(pos, pos + len), op);
        op += len; pos += len;
        continue;
      }
      let lit, dist;
      if (type === 1) { fixedTables(); lit = FIXED_LIT; dist = FIXED_DIST; }
      else if (type === 2) {
        const hlit = bits(5) + 257, hdist = bits(5) + 1, hclen = bits(4) + 4;
        const cl = new Uint8Array(19);
        for (let i = 0; i < hclen; i++) cl[CL_ORDER[i]] = bits(3);
        const clt = buildDecode(cl, 19);
        const lens = new Uint8Array(hlit + hdist);
        let i = 0;
        while (i < hlit + hdist) {
          const sym = decodeSym(clt);
          if (sym < 16) lens[i++] = sym;
          else {
            let rep, val = 0;
            if (sym === 16) { if (!i) throw new Error('inflate: bad repeat'); val = lens[i - 1]; rep = 3 + bits(2); }
            else if (sym === 17) rep = 3 + bits(3);
            else rep = 11 + bits(7);
            if (i + rep > hlit + hdist) throw new Error('inflate: bad code lengths');
            while (rep--) lens[i++] = val;
          }
        }
        lit = buildDecode(lens.subarray(0, hlit), hlit);
        dist = buildDecode(lens.subarray(hlit), hdist);
      } else throw new Error('inflate: invalid block type');
      for (;;) {
        const sym = decodeSym(lit);
        if (sym < 256) {
          if (op >= out.length) ensure(1);
          out[op++] = sym;
        } else if (sym === 256) break;
        else {
          const li = sym - 257;
          if (li >= 29) throw new Error('inflate: bad length symbol');
          const len = LEN_BASE[li] + bits(LEN_EXTRA[li]);
          const di = decodeSym(dist);
          if (di >= 30) throw new Error('inflate: bad distance symbol');
          const d = DIST_BASE[di] + bits(DIST_EXTRA[di]);
          if (d > op) throw new Error('inflate: distance too far back');
          ensure(len);
          let from = op - d;
          for (let k = 0; k < len; k++) out[op++] = out[from++];
        }
      }
    }
    return op === out.length ? out : out.slice(0, op);
  }

  // ---------- DEFLATE ----------
  // Bit writer (LSB-first)
  function BitWriter(cap) { this.buf = new Uint8Array(cap || 65536); this.p = 0; this.acc = 0; this.n = 0; }
  BitWriter.prototype.grow = function (extra) {
    if (this.p + extra <= this.buf.length) return;
    let sz = this.buf.length * 2;
    while (sz < this.p + extra) sz *= 2;
    const nb = new Uint8Array(sz); nb.set(this.buf.subarray(0, this.p)); this.buf = nb;
  };
  BitWriter.prototype.put = function (v, n) {
    this.acc |= v << this.n; this.n += n;
    if (this.n >= 16) {
      this.grow(4);
      while (this.n >= 8) { this.buf[this.p++] = this.acc & 255; this.acc >>>= 8; this.n -= 8; }
    }
  };
  BitWriter.prototype.align = function () {
    this.grow(4);
    while (this.n > 0) { this.buf[this.p++] = this.acc & 255; this.acc >>>= 8; this.n -= 8; }
    this.acc = 0; this.n = 0;
  };
  BitWriter.prototype.bytes = function (b) { this.align(); this.grow(b.length); this.buf.set(b, this.p); this.p += b.length; };
  BitWriter.prototype.result = function () { this.align(); return this.buf.slice(0, this.p); };

  // Huffman code lengths limited to maxBits (retries with flattened frequencies on overflow)
  function huffLengths(freqs, maxBits) {
    const n = freqs.length;
    const lengths = new Uint8Array(n);
    let f = Array.prototype.slice.call(freqs);
    for (;;) {
      const syms = [];
      for (let i = 0; i < n; i++) if (f[i] > 0) syms.push(i);
      lengths.fill(0);
      if (syms.length === 0) return lengths;
      if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
      // build tree with a simple sorted-merge (two queues)
      const leaves = syms.map(function (s) { return { w: f[s], s: s }; }).sort(function (a, b) { return a.w - b.w || a.s - b.s; });
      const q2 = [];
      let i1 = 0, i2 = 0;
      const take = function () {
        if (i1 < leaves.length && (i2 >= q2.length || leaves[i1].w <= q2[i2].w)) return leaves[i1++];
        return q2[i2++];
      };
      for (let k = 0; k < syms.length - 1; k++) {
        const a = take(), b = take();
        q2.push({ w: a.w + b.w, l: a, r: b });
      }
      const root = q2[q2.length - 1];
      let over = false;
      const stack = [[root, 0]];
      while (stack.length) {
        const it = stack.pop(), node = it[0], d = it[1];
        if (node.s !== undefined) { lengths[node.s] = d; if (d > maxBits) over = true; }
        else { stack.push([node.l, d + 1]); stack.push([node.r, d + 1]); }
      }
      if (!over) return lengths;
      f = f.map(function (x) { return x > 0 ? (x >> 1) + 1 : 0; });
    }
  }
  // Canonical codes (bit-reversed for LSB-first output)
  function huffCodes(lengths) {
    const n = lengths.length;
    const blCount = new Int32Array(16);
    for (let i = 0; i < n; i++) if (lengths[i]) blCount[lengths[i]]++;
    const next = new Int32Array(16);
    let code = 0;
    for (let b = 1; b <= 15; b++) { code = (code + blCount[b - 1]) << 1; next[b] = code; }
    const codes = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      const len = lengths[i];
      if (!len) continue;
      let c = next[len]++, rev = 0;
      for (let k = 0; k < len; k++) { rev = (rev << 1) | (c & 1); c >>= 1; }
      codes[i] = rev;
    }
    return codes;
  }

  const LEN_SYM = new Uint16Array(259), DIST_SYM_LO = new Uint8Array(512), DIST_SYM_HI = new Uint8Array(256);
  (function () {
    for (let i = 0; i < 29; i++) {
      const hi = i === 28 ? 258 : LEN_BASE[i] + (1 << LEN_EXTRA[i]) - 1;
      for (let l = LEN_BASE[i]; l <= hi && l <= 258; l++) LEN_SYM[l] = i;
    }
    LEN_SYM[258] = 28;
    for (let i = 0; i < 30; i++) {
      const lo = DIST_BASE[i], hi = lo + (1 << DIST_EXTRA[i]) - 1;
      for (let d = lo; d <= hi; d++) {
        if (d <= 512) DIST_SYM_LO[d - 1] = i;
        else DIST_SYM_HI[(d - 1) >> 7] = i;
      }
    }
  })();
  function distSym(d) { return d <= 512 ? DIST_SYM_LO[d - 1] : DIST_SYM_HI[(d - 1) >> 7]; }

  /** Incremental LZ77 state over `data` (hash chains persist across blocks). */
  function lzInit(data, level) {
    return {
      data: data, i: 0, maxChain: level >= 9 ? 256 : level >= 6 ? 64 : level >= 3 ? 16 : 6,
      niceLen: level >= 9 ? 258 : level >= 6 ? 128 : 32,
      head: new Int32Array(1 << 15).fill(-1), prev: new Int32Array(32768)
    };
  }
  /** Produce up to `max` tokens into `toks` (literal = byte, match = (1<<31)|(len<<16)|dist). Returns count. */
  function lzRun(st, toks, max) {
    const data = st.data, n = data.length, head = st.head, prev = st.prev;
    const maxChain = st.maxChain, niceLen = st.niceLen;
    const WMASK = 32767, HSHIFT = 17, HMASK = 32767;
    let i = st.i, nt = 0;
    while (i < n && nt < max) {
      let bestLen = 0, bestDist = 0;
      if (i + 2 < n) {
        const h = (Math.imul((data[i] << 16) | (data[i + 1] << 8) | data[i + 2], 2654435761) >>> HSHIFT) & HMASK;
        let cand = head[h];
        prev[i & WMASK] = cand;
        head[h] = i;
        let chain = maxChain;
        const maxLen = Math.min(258, n - i);
        while (cand >= 0 && i - cand <= 32506 && chain-- > 0) {
          if (data[cand + bestLen] === data[i + bestLen] && data[cand] === data[i]) {
            let l = 0;
            while (l < maxLen && data[cand + l] === data[i + l]) l++;
            if (l > bestLen) { bestLen = l; bestDist = i - cand; if (l >= niceLen) break; }
          }
          const pc = prev[cand & WMASK];
          if (pc >= cand) break;
          cand = pc;
        }
      }
      if (bestLen >= 3) {
        toks[nt++] = (0x80000000 | (bestLen << 16) | bestDist) >>> 0;
        const end = i + bestLen;
        i++;
        for (; i < end; i++) {
          if (i + 2 < n) {
            const h = (Math.imul((data[i] << 16) | (data[i + 1] << 8) | data[i + 2], 2654435761) >>> HSHIFT) & HMASK;
            prev[i & WMASK] = head[h];
            head[h] = i;
          }
        }
      } else {
        toks[nt++] = data[i++];
      }
    }
    st.i = i;
    return nt;
  }

  function writeBlock(bw, toks, start, end, final) {
    const lf = new Int32Array(286), df = new Int32Array(30);
    for (let k = start; k < end; k++) {
      const t = toks[k];
      if (t & 0x80000000) { lf[257 + LEN_SYM[(t >>> 16) & 0x1FF]]++; df[distSym(t & 0xFFFF)]++; }
      else lf[t]++;
    }
    lf[256] = 1;
    const ll = huffLengths(lf, 15);
    let dl = huffLengths(df, 15);
    let hasDist = false;
    for (let k = 0; k < 30; k++) if (dl[k]) hasDist = true;
    if (!hasDist) { dl = new Uint8Array(30); dl[0] = 1; }
    let hlit = 286; while (hlit > 257 && !ll[hlit - 1]) hlit--;
    let hdist = 30; while (hdist > 1 && !dl[hdist - 1]) hdist--;
    // run-length encode code lengths
    const all = new Uint8Array(hlit + hdist);
    all.set(ll.subarray(0, hlit)); all.set(dl.subarray(0, hdist), hlit);
    const rle = [];
    for (let k = 0; k < all.length;) {
      const v = all[k];
      let run = 1;
      while (k + run < all.length && all[k + run] === v) run++;
      if (v === 0 && run >= 3) {
        let r = run;
        while (r >= 11) { const m = Math.min(r, 138); rle.push([18, m - 11]); r -= m; }
        if (r >= 3) { rle.push([17, r - 3]); r = 0; }
        while (r-- > 0) rle.push([0, -1]);
        k += run;
      } else if (v !== 0 && run >= 4) {
        rle.push([v, -1]);
        let r = run - 1;
        while (r >= 3) { const m = Math.min(r, 6); rle.push([16, m - 3]); r -= m; }
        while (r-- > 0) rle.push([v, -1]);
        k += run;
      } else { rle.push([v, -1]); k++; }
    }
    const cf = new Int32Array(19);
    rle.forEach(function (x) { cf[x[0]]++; });
    const cl = huffLengths(cf, 7);
    let hclen = 19; while (hclen > 4 && !cl[CL_ORDER[hclen - 1]]) hclen--;
    const lc = huffCodes(ll), dc = huffCodes(dl), cc = huffCodes(cl);
    bw.put(final ? 1 : 0, 1); bw.put(2, 2);
    bw.put(hlit - 257, 5); bw.put(hdist - 1, 5); bw.put(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) bw.put(cl[CL_ORDER[k]], 3);
    rle.forEach(function (x) {
      bw.put(cc[x[0]], cl[x[0]]);
      if (x[0] === 16) bw.put(x[1], 2); else if (x[0] === 17) bw.put(x[1], 3); else if (x[0] === 18) bw.put(x[1], 7);
    });
    for (let k = start; k < end; k++) {
      const t = toks[k];
      if (t & 0x80000000) {
        const len = (t >>> 16) & 0x1FF, d = t & 0xFFFF;
        const ls = LEN_SYM[len];
        bw.put(lc[257 + ls], ll[257 + ls]);
        if (LEN_EXTRA[ls]) bw.put(len - LEN_BASE[ls], LEN_EXTRA[ls]);
        const ds = distSym(d);
        bw.put(dc[ds], dl[ds]);
        if (DIST_EXTRA[ds]) bw.put(d - DIST_BASE[ds], DIST_EXTRA[ds]);
      } else bw.put(lc[t], ll[t]);
    }
    bw.put(lc[256], ll[256]);
  }

  /** Raw DEFLATE (RFC 1951). level 0 = stored blocks only. */
  function deflateRaw(data, level) {
    data = toBytes(data);
    level = level === undefined ? 6 : level;
    const bw = new BitWriter(Math.max(1024, Math.min(data.length >> 2, 1 << 26)));
    if (level === 0 || data.length === 0) {
      if (data.length === 0) { bw.put(1, 1); bw.put(1, 2); bw.put(0, 7); return bw.result(); } // empty fixed block
      for (let p = 0; p < data.length; p += 65535) {
        const len = Math.min(65535, data.length - p);
        bw.put(p + len >= data.length ? 1 : 0, 1); bw.put(0, 2); bw.align();
        bw.bytes(new Uint8Array([len & 255, len >> 8, ~len & 255, (~len >> 8) & 255]));
        bw.bytes(data.subarray(p, p + len));
      }
      return bw.result();
    }
    const st = lzInit(data, level);
    const BLOCK = 32768;
    const toks = new Uint32Array(BLOCK);
    for (;;) {
      const nt = lzRun(st, toks, BLOCK);
      const done = st.i >= data.length;
      writeBlock(bw, toks, 0, nt, done);
      if (done) break;
    }
    return bw.result();
  }

  // ---------- ZIP ----------
  function u16(b, o) { return b[o] | (b[o + 1] << 8); }
  function u32(b, o) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0; }

  function dosDateTime(d) {
    const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const date = ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    return { time: time, date: date };
  }

  function setU64(v, o, x) { v.setUint32(o, x % 4294967296, true); v.setUint32(o + 4, Math.floor(x / 4294967296), true); }

  /** files: [{name, data: Uint8Array|string, store?: true (never compress this entry)}] -> Uint8Array zip archive.
   * opts: {level (0-9, default 6), date, zip64: force ZIP64 records}. ZIP64 is used automatically past 4 GB / 65535 entries. */
  function write(files, opts) {
    opts = opts || {};
    const level = opts.level === undefined ? 6 : opts.level;
    const dt = dosDateTime(opts.date || new Date());
    const LIM = 0xFFFFFFFF;
    const chunks = [];
    const central = [];
    let offset = 0;
    files.forEach(function (f) {
      const name = Utf8.encode(f.name);
      const data = toBytes(f.data);
      const crc = crc32(data);
      let method = 0, comp = data;
      if (level > 0 && data.length > 0 && !f.store) {
        const d = deflateRaw(data, level);
        if (d.length < data.length) { method = 8; comp = d; }
      }
      const z64 = !!opts.zip64 || data.length >= LIM || comp.length >= LIM || offset >= LIM;
      const h = new Uint8Array(30 + name.length + (z64 ? 20 : 0));
      const v = new DataView(h.buffer);
      v.setUint32(0, 0x04034b50, true); v.setUint16(4, z64 ? 45 : 20, true); v.setUint16(6, 0x0800, true); v.setUint16(8, method, true);
      v.setUint16(10, dt.time, true); v.setUint16(12, dt.date, true); v.setUint32(14, crc, true);
      v.setUint32(18, z64 ? LIM : comp.length, true); v.setUint32(22, z64 ? LIM : data.length, true);
      v.setUint16(26, name.length, true); v.setUint16(28, z64 ? 20 : 0, true);
      h.set(name, 30);
      if (z64) { const o = 30 + name.length; v.setUint16(o, 1, true); v.setUint16(o + 2, 16, true); setU64(v, o + 4, data.length); setU64(v, o + 12, comp.length); }
      chunks.push(h, comp);
      const c = new Uint8Array(46 + name.length + (z64 ? 28 : 0));
      const cv = new DataView(c.buffer);
      cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, z64 ? 45 : 20, true); cv.setUint16(6, z64 ? 45 : 20, true); cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, method, true); cv.setUint16(12, dt.time, true); cv.setUint16(14, dt.date, true); cv.setUint32(16, crc, true);
      cv.setUint32(20, z64 ? LIM : comp.length, true); cv.setUint32(24, z64 ? LIM : data.length, true); cv.setUint16(28, name.length, true);
      cv.setUint16(30, z64 ? 28 : 0, true);
      cv.setUint32(42, z64 ? LIM : offset, true);
      c.set(name, 46);
      if (z64) { const o = 46 + name.length; cv.setUint16(o, 1, true); cv.setUint16(o + 2, 24, true); setU64(cv, o + 4, data.length); setU64(cv, o + 12, comp.length); setU64(cv, o + 20, offset); }
      central.push(c);
      offset += h.length + comp.length;
    });
    let cdSize = 0;
    central.forEach(function (c) { cdSize += c.length; });
    const tail = [];
    const z64end = !!opts.zip64 || offset >= LIM || cdSize >= LIM || files.length >= 0xFFFF;
    if (z64end) {
      const z = new Uint8Array(56 + 20);
      const zv = new DataView(z.buffer);
      zv.setUint32(0, 0x06064b50, true); setU64(zv, 4, 44); zv.setUint16(12, 45, true); zv.setUint16(14, 45, true);
      setU64(zv, 24, files.length); setU64(zv, 32, files.length); setU64(zv, 40, cdSize); setU64(zv, 48, offset);
      zv.setUint32(56, 0x07064b50, true); setU64(zv, 64, offset + cdSize); zv.setUint32(72, 1, true);
      tail.push(z);
    }
    const end = new Uint8Array(22);
    const ev = new DataView(end.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, z64end ? 0xFFFF : files.length, true); ev.setUint16(10, z64end ? 0xFFFF : files.length, true);
    ev.setUint32(12, z64end ? LIM : cdSize, true); ev.setUint32(16, z64end ? LIM : offset, true);
    tail.push(end);
    const all = chunks.concat(central, tail);
    let total = 0;
    all.forEach(function (c) { total += c.length; });
    const out = new Uint8Array(total);
    let p = 0;
    all.forEach(function (c) { out.set(c, p); p += c.length; });
    return out;
  }

  /** Read a zip archive synchronously -> object map name -> Uint8Array.
   * opts.lazy: entries are inflated on each property access (not cached) to keep peak memory low. */
  function read(input, opts) {
    const lazy = !!(opts && opts.lazy);
    const b = toBytes(input);
    let eocd = -1;
    for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 65535); i--) {
      if (b[i] === 0x50 && b[i + 1] === 0x4b && b[i + 2] === 5 && b[i + 3] === 6) { eocd = i; break; }
    }
    const files = {};
    const entries = [];
    if (eocd >= 0) {
      let count = u16(b, eocd + 10);
      let cdOff = u32(b, eocd + 16);
      // ZIP64 end of central directory locator
      if (eocd >= 20 && u32(b, eocd - 20) === 0x07064b50) {
        const z = u32(b, eocd - 12) + u32(b, eocd - 8) * 4294967296;
        if (u32(b, z) === 0x06064b50) { count = u32(b, z + 32) + u32(b, z + 36) * 4294967296; cdOff = u32(b, z + 48) + u32(b, z + 52) * 4294967296; }
      }
      let p = cdOff;
      for (let k = 0; k < count && p + 46 <= b.length; k++) {
        if (u32(b, p) !== 0x02014b50) break;
        const flags = u16(b, p + 8), method = u16(b, p + 10);
        let csize = u32(b, p + 20), usize = u32(b, p + 24);
        const nlen = u16(b, p + 28), xlen = u16(b, p + 30), clen = u16(b, p + 32);
        let loff = u32(b, p + 42);
        const name = (flags & 0x800) ? Utf8.decode(b, p + 46, p + 46 + nlen) : latin1(b, p + 46, p + 46 + nlen);
        // zip64 extra field
        let x = p + 46 + nlen;
        const xend = x + xlen;
        while (x + 4 <= xend) {
          const id = u16(b, x), sz = u16(b, x + 2);
          if (id === 1) {
            let q = x + 4;
            if (usize === 0xFFFFFFFF) { usize = u32(b, q) + u32(b, q + 4) * 4294967296; q += 8; }
            if (csize === 0xFFFFFFFF) { csize = u32(b, q) + u32(b, q + 4) * 4294967296; q += 8; }
            if (loff === 0xFFFFFFFF) { loff = u32(b, q) + u32(b, q + 4) * 4294967296; q += 8; }
          }
          x += 4 + sz;
        }
        entries.push({ name: name, method: method, csize: csize, usize: usize, loff: loff, flags: flags });
        p += 46 + nlen + xlen + clen;
      }
    }
    if (!entries.length) {
      // No usable central directory: scan local headers (sizes must be present)
      let p = 0;
      while (p + 30 <= b.length && u32(b, p) === 0x04034b50) {
        const flags = u16(b, p + 6), method = u16(b, p + 8), csize = u32(b, p + 18), usize = u32(b, p + 22);
        const nlen = u16(b, p + 26), xlen = u16(b, p + 28);
        const name = (flags & 0x800) ? Utf8.decode(b, p + 30, p + 30 + nlen) : latin1(b, p + 30, p + 30 + nlen);
        entries.push({ name: name, method: method, csize: csize, usize: usize, loff: p, flags: flags });
        if ((flags & 8) && !csize) break;
        p += 30 + nlen + xlen + csize;
      }
      if (!entries.length) throw new Error('Not a zip file');
    }
    entries.forEach(function (e) {
      if (/\/$/.test(e.name)) return;
      const lo = e.loff;
      if (u32(b, lo) !== 0x04034b50) throw new Error('Corrupt zip entry: ' + e.name);
      const start = lo + 30 + u16(b, lo + 26) + u16(b, lo + 28);
      const raw = b.subarray(start, start + e.csize);
      if (e.flags & 1) throw new Error('Encrypted zip entries are not supported');
      if (e.method !== 0 && e.method !== 8) throw new Error('Unsupported zip compression method ' + e.method);
      const get = function () { return e.method === 0 ? (lazy ? raw : raw.slice()) : inflateRaw(raw, e.usize); };
      if (lazy) Object.defineProperty(files, e.name, { get: get, enumerable: true, configurable: true });
      else files[e.name] = get();
    });
    return files;
  }
  function latin1(b, s, e) { let r = ''; for (let i = s; i < e; i++) r += String.fromCharCode(b[i]); return r; }

  OX.Utf8 = Utf8;
  OX.Base64 = Base64;
  OX.Zip = { crc32: crc32, deflateRaw: deflateRaw, inflateRaw: inflateRaw, write: write, read: read, toBytes: toBytes };
})(globalThis.OX = globalThis.OX || {});
