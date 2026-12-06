/* Data-table storage engine: column-oriented, disk-backed tables for 100M+ rows (docs/bigtable-api.md).
 * Runs inside ONE dedicated Web Worker created from OX.BIG_WORKER_SRC (js/big/worker-bundle.js), which
 * embeds the core engine before this file, so OX.NumFmt / OX.Formula / OX.Functions are available here.
 *
 * Layers:
 *   backends  - OPFS (FileSystemSyncAccessHandle) or chunked in-memory files with the same interface
 *   CFile     - a file of fixed-size entries (1/4/8 bytes) read/written through the page cache
 *   cache     - LRU of 65,536-entry pages; each page is filled lazily in 16 sub-blocks of 4,096 entries
 *               so scattered reads (a sorted view) don't pull in whole pages
 *   tables    - meta.json + per-column tag/value/heap files + optional order/view permutations
 *   ops       - import, getRows, setCells, sort, filter, distinct, aggregate, calculated columns, ...
 * Long operations are async: they yield to the event loop about every 100 ms to post progress and to
 * receive 'cancel' messages, and they only commit (switch meta) at the end, so a cancelled operation
 * leaves the table unchanged. */
(function (OX) {
  'use strict';
  if (typeof WorkerGlobalScope === 'undefined' || !(self instanceof WorkerGlobalScope)) return;

  // ---------------------------------------------------------------------------------------------
  // Constants & small helpers
  // ---------------------------------------------------------------------------------------------
  const PR = 65536;            // entries per page
  const SUBR = 4096;           // entries per sub-block (16 per page)
  const T_BLANK = 0, T_NUM = 1, T_TEXT = 2, T_BOOL = 3, T_ERR = 4;
  const ERRS = OX.ERRORS;
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const POW10 = []; for (let i = 0; i <= 22; i++) POW10.push(Math.pow(10, i));
  const AGG_FNS = { SUM: 1, AVERAGE: 1, COUNT: 1, COUNTA: 1, MIN: 1, MAX: 1, COUNTIF: 1, SUMIF: 1, AVERAGEIF: 1 };
  let sortBudget = 256 * 1048576;     // bytes for in-memory sort runs (records + scratch); config({sortBudgetMB})

  function now() { return performance.now(); }
  function abortErr() { const e = new Error('The operation was cancelled.'); e.name = 'AbortError'; return e; }
  function userErr(msg) { const e = new Error(msg); e.name = 'TableError'; return e; }

  function utf8(b, s, e) {
    if (e - s < 40) {
      let r = '';
      for (let k = s; k < e; k++) { const x = b[k]; if (x >= 128) return dec.decode(b.subarray(s, e)); r += String.fromCharCode(x); }
      return r;
    }
    return dec.decode(b.subarray(s, e));
  }

  // Yield to the event loop (MessageChannel: no 4 ms timer clamping)
  const yChan = new MessageChannel();
  const yQueue = [];
  yChan.port1.onmessage = function () { const r = yQueue.shift(); if (r) r(); };
  function yieldNow() { return new Promise(function (r) { yQueue.push(r); yChan.port2.postMessage(0); }); }

  // ---------------------------------------------------------------------------------------------
  // Backends
  // ---------------------------------------------------------------------------------------------
  const MEMBLK = 16 * 1048576;
  /** In-RAM file with the FileSystemSyncAccessHandle interface, stored in lazily allocated 16 MB blocks. */
  class MemFile {
    constructor() { this.blocks = []; this.size = 0; }
    read(u8, o) {
      const at = (o && o.at) || 0;
      const n = Math.max(0, Math.min(u8.length, this.size - at));
      let done = 0;
      while (done < n) {
        const p = at + done, bi = Math.floor(p / MEMBLK), bo = p - bi * MEMBLK, k = Math.min(n - done, MEMBLK - bo);
        const b = this.blocks[bi];
        if (b) u8.set(b.subarray(bo, bo + k), done); else u8.fill(0, done, done + k);
        done += k;
      }
      return n;
    }
    write(u8, o) {
      const at = (o && o.at) || 0;
      let done = 0;
      const n = u8.length;
      while (done < n) {
        const p = at + done, bi = Math.floor(p / MEMBLK), bo = p - bi * MEMBLK, k = Math.min(n - done, MEMBLK - bo);
        let b = this.blocks[bi];
        if (!b) b = this.blocks[bi] = new Uint8Array(MEMBLK);
        b.set(k === n && done === 0 ? u8 : u8.subarray(done, done + k), bo);
        done += k;
      }
      if (at + n > this.size) this.size = at + n;
      return n;
    }
    getSize() { return this.size; }
    truncate(n) {
      const keep = Math.ceil(n / MEMBLK);
      if (this.blocks.length > keep) this.blocks.length = keep;
      const tail = n - (keep - 1) * MEMBLK;
      if (keep > 0 && this.blocks[keep - 1] && tail < MEMBLK) this.blocks[keep - 1].fill(0, tail);
      this.size = n;
    }
    flush() {}
    close() {}
  }

  const memoryBackend = {
    kind: 'memory',
    dirs: new Map(),
    async init() {},
    async open(dir, name) {
      let d = this.dirs.get(dir);
      if (!d) { d = new Map(); this.dirs.set(dir, d); }
      let f = d.get(name);
      if (!f) { f = new MemFile(); d.set(name, f); }
      return f;
    },
    async exists(dir, name) { const d = this.dirs.get(dir); return !!(d && d.has(name)); },
    async remove(dir, name) { const d = this.dirs.get(dir); if (d) d.delete(name); },
    async listDirs() { return Array.from(this.dirs.keys()); },
    async removeDir(dir) { this.dirs.delete(dir); }
  };

  const opfsBackend = {
    kind: 'opfs',
    root: null,
    handles: new Map(),   // 'dir/name' -> sync access handle
    dirHandles: new Map(),
    async init() {
      const root = await navigator.storage.getDirectory();
      const os = await root.getDirectoryHandle('opensheet', { create: true });
      this.root = await os.getDirectoryHandle('tables', { create: true });
      const fh = await os.getFileHandle('.probe', { create: true });
      const h = await fh.createSyncAccessHandle();
      h.close();
      await os.removeEntry('.probe');
    },
    async dirHandle(dir) {
      let d = this.dirHandles.get(dir);
      if (!d) { d = await this.root.getDirectoryHandle(dir, { create: true }); this.dirHandles.set(dir, d); }
      return d;
    },
    async open(dir, name) {
      const key = dir + '/' + name;
      let h = this.handles.get(key);
      if (h) return h;
      const d = await this.dirHandle(dir);
      const fh = await d.getFileHandle(name, { create: true });
      h = await fh.createSyncAccessHandle();
      this.handles.set(key, h);
      return h;
    },
    async exists(dir, name) {
      try { const d = await this.dirHandle(dir); await d.getFileHandle(name); return true; } catch (e) { return false; }
    },
    async remove(dir, name) {
      const key = dir + '/' + name;
      const h = this.handles.get(key);
      if (h) { try { h.close(); } catch (e) { /* closed */ } this.handles.delete(key); }
      try { const d = await this.dirHandle(dir); await d.removeEntry(name); } catch (e) { /* missing */ }
    },
    async listDirs() {
      const out = [];
      for await (const entry of this.root.entries()) { if (entry[1].kind === 'directory') out.push(entry[0]); }
      return out;
    },
    async removeDir(dir) {
      const pre = dir + '/';
      this.handles.forEach(function (h, k) { if (k.startsWith(pre)) { try { h.close(); } catch (e) { /* closed */ } } });
      Array.from(this.handles.keys()).forEach(function (k) { if (k.startsWith(pre)) opfsBackend.handles.delete(k); });
      this.dirHandles.delete(dir);
      try { await this.root.removeEntry(dir, { recursive: true }); } catch (e) { /* missing */ }
    }
  };

  let backend = null;

  // ---------------------------------------------------------------------------------------------
  // Cached files and the page cache
  // ---------------------------------------------------------------------------------------------
  let fileUid = 1;
  class CFile {
    constructor(h, es, dir, name) {
      this.h = h; this.es = es; this.dir = dir; this.name = name;
      this.uid = fileUid++;
      this.size = h.getSize();
      this.P = PR * es;          // page bytes
      this.SB = SUBR * es;       // sub-block bytes
      this.npages = 0;
      this.pages = new Map();    // page index -> Page
      this.lastIdx = -1; this.lastPage = null;
      this.dead = false;
    }
  }
  async function openCFile(dir, name, es) { return new CFile(await backend.open(dir, name), es, dir, name); }

  // All cached pages in insertion order; eviction is second-chance (clock): a page touched since it was
  // last considered gets moved to the back once instead of being evicted. Hits cost one Map lookup.
  const cache = { budget: 256 * 1048576, used: 0, set: new Set(), hits: 0, misses: 0 };

  class Page {
    constructor(f, idx) {
      this.f = f; this.idx = idx;
      this.buf = new Uint8Array(f.P);
      this.loaded = 0; this.dirty = 0;
      this.f64 = f.es === 8 ? new Float64Array(this.buf.buffer) : null;
      this.u32 = f.es === 4 ? new Uint32Array(this.buf.buffer) : null;
    }
  }

  function getPage(f, idx) {
    if (idx === f.lastIdx) { const q = f.lastPage; q.ref = 1; return q; }
    let p = f.pages.get(idx);
    if (p) {
      cache.hits++;
      p.ref = 1;
      f.lastIdx = idx; f.lastPage = p;
      return p;
    }
    cache.misses++;
    p = new Page(f, idx);
    p.ref = 0;
    f.pages.set(idx, p);
    cache.set.add(p);
    cache.used += f.P;
    f.npages++;
    f.lastIdx = idx; f.lastPage = p;
    if (cache.used > cache.budget) evict(p);
    return p;
  }
  function unlinkPage(p) {
    const f = p.f;
    f.pages.delete(p.idx);
    cache.set.delete(p);
    cache.used -= f.P;
    f.npages--;
    if (f.lastPage === p) { f.lastIdx = -1; f.lastPage = null; }
  }
  function evict(keep) {
    let guard = cache.set.size * 2 + 2;
    for (const p of cache.set) {
      if (cache.used <= cache.budget || cache.set.size <= 1 || guard-- <= 0) break;
      if (p === keep) continue;
      if (p.ref) { p.ref = 0; cache.set.delete(p); cache.set.add(p); continue; }
      writeBack(p);
      unlinkPage(p);
    }
  }
  function readInto(f, u8, off) {
    const avail = f.size - off;
    if (avail <= 0) { u8.fill(0); return; }
    const n = avail >= u8.length ? u8.length : avail;
    let done = 0;
    while (done < n) {
      const r = f.h.read(done === 0 && n === u8.length ? u8 : u8.subarray(done, n), { at: off + done });
      if (!r) break;
      done += r;
    }
    if (done < u8.length) u8.fill(0, done);
  }
  function writeAll(f, u8, off) {
    let done = 0;
    while (done < u8.length) {
      const w = f.h.write(done === 0 ? u8 : u8.subarray(done), { at: off + done });
      if (!w) throw new Error('Write failed (disk full?)');
      done += w;
    }
    if (off + u8.length > f.size) f.size = off + u8.length;
    f.wrote = true;
  }
  function loadSubs(p, s0, s1) {
    const f = p.f;
    let s = s0;
    while (s <= s1) {
      if (p.loaded & (1 << s)) { s++; continue; }
      let e = s;
      while (e + 1 <= s1 && !(p.loaded & (1 << (e + 1)))) e++;
      readInto(f, p.buf.subarray(s * f.SB, (e + 1) * f.SB), p.idx * f.P + s * f.SB);
      for (let q = s; q <= e; q++) p.loaded |= 1 << q;
      s = e + 1;
    }
  }
  function writeBack(p) {
    if (!p.dirty || p.f.dead) { p.dirty = 0; return; }
    const f = p.f;
    let s = 0;
    while (s < 16) {
      if (!(p.dirty & (1 << s))) { s++; continue; }
      let e = s;
      while (e + 1 < 16 && (p.dirty & (1 << (e + 1)))) e++;
      writeAll(f, p.buf.subarray(s * f.SB, (e + 1) * f.SB), p.idx * f.P + s * f.SB);
      s = e + 1;
    }
    p.dirty = 0;
  }
  function flushFile(f) {
    if (f.npages) f.pages.forEach(function (p) { if (p.dirty) writeBack(p); });
    if (f.wrote) { f.h.flush(); f.wrote = false; }
  }
  function dropFile(f) {
    f.dead = true;
    if (!f.npages) return;

    Array.from(f.pages.values()).forEach(unlinkPage);
  }
  /** Bring every cached page of f (overlapping entries [e0, e1)) back to disk and out of the cache. */
  function uncache(f, e0, e1) {
    if (!f.npages) return;
    const p0 = Math.floor(e0 / PR), p1 = Math.floor((e1 - 1) / PR);
    for (let i = p0; i <= p1; i++) {
      const p = f.pages.get(i);
      if (p) { writeBack(p); unlinkPage(p); }
    }
  }

  // element access through the cache
  function tagAt(f, row) {
    const p = getPage(f, row >>> 16), bit = 1 << ((row >>> 12) & 15);
    if (!(p.loaded & bit)) loadSubs(p, (row >>> 12) & 15, (row >>> 12) & 15);
    return p.buf[row & 65535];
  }
  function f64At(f, row) {
    const p = getPage(f, row >>> 16), bit = 1 << ((row >>> 12) & 15);
    if (!(p.loaded & bit)) loadSubs(p, (row >>> 12) & 15, (row >>> 12) & 15);
    return p.f64[row & 65535];
  }
  function u32At(f, i) {
    const p = getPage(f, i >>> 16), bit = 1 << ((i >>> 12) & 15);
    if (!(p.loaded & bit)) loadSubs(p, (i >>> 12) & 15, (i >>> 12) & 15);
    return p.u32[i & 65535];
  }
  function setTag(f, row, x) {
    const p = getPage(f, row >>> 16), s = (row >>> 12) & 15, bit = 1 << s;
    if (!(p.loaded & bit)) loadSubs(p, s, s);
    p.buf[row & 65535] = x; p.dirty |= bit;
  }
  function setF64(f, row, x) {
    const p = getPage(f, row >>> 16), s = (row >>> 12) & 15, bit = 1 << s;
    if (!(p.loaded & bit)) loadSubs(p, s, s);
    p.f64[row & 65535] = x; p.dirty |= bit;
  }
  /** Copy bytes [off, off+len) of a byte file (es=1) into out[o..]. */
  function readBytes(f, off, len, out, o) {
    while (len > 0) {
      const pi = Math.floor(off / PR), lo = off - pi * PR, k = Math.min(len, PR - lo);
      const p = getPage(f, pi);
      loadSubs(p, lo >>> 12, (lo + k - 1) >>> 12);
      out.set(p.buf.subarray(lo, lo + k), o);
      off += k; o += k; len -= k;
    }
  }
  function writeBytes(f, off, src) {
    let o = 0, len = src.length;
    while (len > 0) {
      const pi = Math.floor(off / PR), lo = off - pi * PR, k = Math.min(len, PR - lo);
      const p = getPage(f, pi);
      const s0 = lo >>> 12, s1 = (lo + k - 1) >>> 12;
      loadSubs(p, s0, s1);
      p.buf.set(o === 0 && k === src.length ? src : src.subarray(o, o + k), lo);
      for (let s = s0; s <= s1; s++) p.dirty |= 1 << s;
      off += k; o += k; len -= k;
    }
  }
  /** Bulk read of entries [e0, e0+n) into a byte view (coherent with dirty cached pages, no cache pollution). */
  function readRange(f, e0, n, out) {
    const es = f.es, end = e0 + n;
    let e = e0, o = 0;
    while (e < end) {
      const pi = Math.floor(e / PR), pe = Math.min(end, (pi + 1) * PR), cnt = pe - e;
      const p = f.npages ? f.pages.get(pi) : undefined;
      if (p) {
        const a = e - pi * PR, b = pe - pi * PR;
        loadSubs(p, a >>> 12, (b - 1) >>> 12);
        out.set(p.buf.subarray(a * es, b * es), o);
      } else {
        readInto(f, out.subarray(o, o + cnt * es), e * es);
      }
      o += cnt * es; e = pe;
    }
  }
  /** Bulk write of entries starting at e0 (bypasses the cache; cached overlapping pages are written back first). */
  function writeRange(f, e0, bytes) {
    const n = bytes.length / f.es;
    if (n <= 0) return;
    uncache(f, e0, e0 + n);
    writeAll(f, bytes, e0 * f.es);
  }

  // heap records: [u32 len][utf-8 bytes]. heapRec() sets HB/HS/HE to a view of the bytes.
  let HB = null, HS = 0, HE = 0;
  const hscratch = { b: new Uint8Array(4096) };
  function heapRec(f, off) {
    const pi = Math.floor(off / PR), lo = off - pi * PR;
    if (lo + 4 <= PR) {
      const p = getPage(f, pi);
      if (!(p.loaded & (1 << (lo >>> 12))) || !(p.loaded & (1 << ((lo + 3) >>> 12)))) loadSubs(p, lo >>> 12, (lo + 3) >>> 12);
      const b = p.buf;
      const len = (b[lo] | (b[lo + 1] << 8) | (b[lo + 2] << 16) | (b[lo + 3] << 24)) >>> 0;
      if (lo + 4 + len <= PR) {
        if (len) loadSubs(p, (lo + 4) >>> 12, (lo + 3 + len) >>> 12);
        HB = b; HS = lo + 4; HE = lo + 4 + len;
        return len;
      }
      return heapSlow(f, off, len);
    }
    const hb = new Uint8Array(4);
    readBytes(f, off, 4, hb, 0);
    return heapSlow(f, off, (hb[0] | (hb[1] << 8) | (hb[2] << 16) | (hb[3] << 24)) >>> 0);
  }
  function heapSlow(f, off, len) {
    if (hscratch.b.length < len) hscratch.b = new Uint8Array(Math.max(len, hscratch.b.length * 2));
    readBytes(f, off + 4, len, hscratch.b, 0);
    HB = hscratch.b; HS = 0; HE = len;
    return len;
  }

  // ---------------------------------------------------------------------------------------------
  // Tables
  // ---------------------------------------------------------------------------------------------
  const tables = new Map();   // id -> Table

  class Table {
    constructor(meta) {
      this.meta = meta;
      this.id = meta.id;
      this.files = new Map();   // file name -> CFile
      this.cf = new Map();      // sid -> {t, v, h, memo, dict}
      this.opening = null;
      this.metaFile = null;
    }
  }

  function newId() { return 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

  async function tfile(T, name, es) {
    let f = T.files.get(name);
    if (!f) { f = await openCFile(T.id, name, es); T.files.set(name, f); }
    return f;
  }
  async function openColFiles(T, sid) {
    let c = T.cf.get(sid);
    if (c) return c;
    c = {
      sid: sid,
      t: await tfile(T, 'c' + sid + '.t', 1),
      v: await tfile(T, 'c' + sid + '.v', 8),
      h: await tfile(T, 'c' + sid + '.h', 1),
      memo: new Map(), dict: new Map()
    };
    T.cf.set(sid, c);
    return c;
  }
  async function removeFile(T, name) {
    const f = T.files.get(name);
    if (f) { dropFile(f); T.files.delete(name); }
    await backend.remove(T.id, name);
  }
  async function removeColFiles(T, sid) {
    T.cf.delete(sid);
    await removeFile(T, 'c' + sid + '.t');
    await removeFile(T, 'c' + sid + '.v');
    await removeFile(T, 'c' + sid + '.h');
  }
  async function ensureOpen(T) {
    if (T.ready) return;
    if (!T.opening) {
      T.opening = (async function () {
        for (const c of T.meta.cols) {
          const cf = await openColFiles(T, c.sid);
          if (cf.h.size > (c.heap || 0)) c.heap = cf.h.size;
        }
        if (T.meta.order) await tfile(T, T.meta.order, 4);
        if (T.meta.view) await tfile(T, T.meta.view, 4);
        T.ready = true;
      })();
    }
    await T.opening;
  }
  function colFiles(T, c) { return (T.pending && T.pending.get(c.cid)) || T.cf.get(c.sid); }

  async function writeMeta(T) {
    T.files.forEach(function (f) { flushFile(f); });
    if (!T.metaFile) T.metaFile = await backend.open(T.id, 'meta.json');
    const bytes = enc.encode(JSON.stringify(T.meta));
    const h = T.metaFile;
    h.truncate(0);
    let done = 0;
    while (done < bytes.length) done += h.write(bytes.subarray(done), { at: done });
    h.flush();
  }
  async function readMeta(dir) {
    if (!(await backend.exists(dir, 'meta.json'))) return null;
    const h = await backend.open(dir, 'meta.json');
    const n = h.getSize();
    if (!n) return null;
    const u8 = new Uint8Array(n);
    h.read(u8, { at: 0 });
    try { return { meta: JSON.parse(dec.decode(u8)), h: h }; } catch (e) { return null; }
  }

  function blankMeta(id, name) {
    return {
      format: 'opensheet-table', version: 1, id: id, name: name || 'Table',
      rows: 0, totalRows: 0, physRows: 0, cols: [], nextCid: 1, nextSid: 1, gen: 1,
      order: null, view: null, viewRows: 0, filters: null, sort: null, created: Date.now()
    };
  }
  function newCol(m, name) {
    const id = m.nextCid++;
    const sid = m.nextSid++;
    return { cid: id, sid: sid, name: name, nf: null, width: null, style: null, formula: null, mask: 0, heap: 0 };
  }

  function displayRows(m) { return m.view ? m.viewRows : m.totalRows; }
  function colIndexOfCid(m, cid) { for (let i = 0; i < m.cols.length; i++) if (m.cols[i].cid === cid) return i; return -1; }
  function colAt(T, col) {
    const c = T.meta.cols[col];
    if (!c) throw userErr('Column ' + col + ' does not exist.');
    return c;
  }

  function kindOf(c) {
    const m = c.mask & ~((1 << T_BLANK) | (1 << T_ERR));
    if (!m) return c.mask & (1 << T_ERR) ? 'mixed' : 'empty';
    if (m === (1 << T_NUM)) return c.nf && OX.NumFmt.isDateFormat(c.nf) ? 'date' : 'number';
    if (m === (1 << T_TEXT)) return 'text';
    if (m === (1 << T_BOOL)) return 'bool';
    return 'mixed';
  }

  function tableBytes(T) {
    let b = 0;
    T.files.forEach(function (f) { b += f.size; });
    return b;
  }

  function info(T) {
    const m = T.meta;
    const cols = m.cols.map(function (c) {
      return { name: c.name, kind: kindOf(c), nf: c.nf || null, width: c.width == null ? null : c.width, formula: c.formula ? formulaText(T, c.formula) : null, style: c.style || null };
    });
    let sort = null;
    if (m.sort) {
      sort = [];
      m.sort.forEach(function (k) { const i = colIndexOfCid(m, k.cid); if (i >= 0) sort.push({ col: i, asc: k.asc }); });
      if (!sort.length) sort = null;
    }
    let filters = null;
    if (m.filters) {
      filters = {};
      Object.keys(m.filters).forEach(function (cid) { const i = colIndexOfCid(m, +cid); if (i >= 0) filters[i] = m.filters[cid]; });
    }
    return { id: m.id, name: m.name, rows: displayRows(m), totalRows: m.totalRows, cols: cols, sort: sort, filters: filters, backend: backend.kind, bytes: tableBytes(T) };
  }

  // ---------------------------------------------------------------------------------------------
  // Values
  // ---------------------------------------------------------------------------------------------
  function textOf(c, off) {
    const memo = c.memo;
    let s = memo.get(off);
    if (s !== undefined) return s;
    heapRec(c.h, off);
    s = utf8(HB, HS, HE);
    if (memo.size >= 65536) memo.clear();
    memo.set(off, s);
    return s;
  }
  /** JS value (for formulas): number | string | boolean | FormulaError | null */
  function jsValue(c, tag, v) {
    switch (tag) {
      case T_NUM: return v;
      case T_TEXT: return textOf(c, v);
      case T_BOOL: return v !== 0;
      case T_ERR: return OX.err(ERRS[v] || '#VALUE!');
    }
    return null;
  }
  function wireValue(c, tag, v) {
    switch (tag) {
      case T_NUM: return v;
      case T_TEXT: return textOf(c, v);
      case T_BOOL: return v !== 0;
      case T_ERR: return { e: ERRS[v] || '#VALUE!' };
    }
    return null;
  }
  function readCell(c, row) {
    const tag = tagAt(c.t, row);
    return tag === T_BLANK ? null : wireValue(c, tag, f64At(c.v, row));
  }

  /** Append a text record to the column heap (through the cache). Returns the record offset. */
  function appendText(c, col, s) {
    const d = c.dict.get(s);
    if (d !== undefined) return d;
    const bytes = enc.encode(s);
    const off = col.heap;
    const rec = new Uint8Array(4 + bytes.length);
    rec[0] = bytes.length & 255; rec[1] = (bytes.length >>> 8) & 255; rec[2] = (bytes.length >>> 16) & 255; rec[3] = (bytes.length >>> 24) & 255;
    rec.set(bytes, 4);
    writeBytes(c.h, off, rec);
    col.heap = off + rec.length;
    if (bytes.length <= 64) { if (c.dict.size >= 65536) c.dict.clear(); c.dict.set(s, off); }
    return off;
  }
  /** Encode a wire/JS value into (tag, number) */
  function encodeValue(c, col, val) {
    if (val === null || val === undefined || val === '') return [T_BLANK, 0];
    if (typeof val === 'number') return isFinite(val) ? [T_NUM, val === 0 ? 0 : val] : [T_ERR, ERRS.indexOf('#NUM!')];
    if (typeof val === 'boolean') return [T_BOOL, val ? 1 : 0];
    if (typeof val === 'string') return [T_TEXT, appendText(c, col, val)];
    if (val instanceof OX.FormulaError) { const i = ERRS.indexOf(val.code); return [T_ERR, i < 0 ? 2 : i]; }
    if (typeof val === 'object' && typeof val.e === 'string') { const i = ERRS.indexOf(val.e); return [T_ERR, i < 0 ? 2 : i]; }
    return [T_TEXT, appendText(c, col, String(val))];
  }

  // Display text (value formatted with the column number format)
  function dispNumFn(nf) {
    if (!nf || nf === 'General') {
      return function (v) { return (v === Math.floor(v) && v < 1e11 && v > -1e11) ? String(v) : OX.formatGeneral(v); };
    }
    const memo = new Map();
    return function (v) {
      let s = memo.get(v);
      if (s === undefined) {
        s = OX.NumFmt.format(v, nf).text;
        if (memo.size > 200000) memo.clear();
        memo.set(v, s);
      }
      return s;
    };
  }
  function displayText(c, dn, tag, v) {
    switch (tag) {
      case T_NUM: return dn(v);
      case T_TEXT: return textOf(c, v);
      case T_BOOL: return v ? 'TRUE' : 'FALSE';
      case T_ERR: return ERRS[v] || '#VALUE!';
    }
    return '';
  }

  // ---------------------------------------------------------------------------------------------
  // Row mapping (display -> physical) and bitsets
  // ---------------------------------------------------------------------------------------------
  function mapRows(T, row0, n, out) {
    const m = T.meta;
    const name = m.view || m.order;
    if (name) {
      const f = T.files.get(name);
      readRange(f, row0, n, new Uint8Array(out.buffer, out.byteOffset, n * 4));
    } else {
      for (let i = 0; i < n; i++) out[i] = row0 + i;
    }
    return out;
  }
  function physOf(T, row) {
    const m = T.meta;
    const name = m.view || m.order;
    return name ? u32At(T.files.get(name), row) : row;
  }
  function bitsNew(n, fill) { const b = new Uint8Array((n + 7) >>> 3); if (fill) b.fill(255); return b; }
  /** Bitset of physical rows in the display sequence [r0, r1) (whole table when omitted). null = all phys rows. */
  async function displayBits(ctx, T, r0, r1, useView) {
    const m = T.meta;
    const name = useView ? (m.view || m.order) : m.order;
    const total = useView ? displayRows(m) : m.totalRows;
    if (r0 === undefined) { r0 = 0; r1 = total; }
    if (!name && r0 === 0 && r1 >= m.physRows) return null;
    const bits = bitsNew(m.physRows, false);
    if (!name) {
      for (let p = r0; p < r1; p++) bits[p >>> 3] |= 1 << (p & 7);
      return bits;
    }
    const f = T.files.get(name);
    const buf = new Uint32Array(PR);
    const u8 = new Uint8Array(buf.buffer);
    for (let i = r0; i < r1; i += PR) {
      const n = Math.min(PR, r1 - i);
      readRange(f, i, n, u8);
      for (let k = 0; k < n; k++) { const p = buf[k]; bits[p >>> 3] |= 1 << (p & 7); }
      if (ctx) await ctx.tick();
    }
    return bits;
  }

  /** Scan column chunks in physical order. fn(p0, n, tags, vals) */
  async function scanCol(ctx, c, P, fn, prog) {
    const tags = new Uint8Array(PR), vals = new Float64Array(PR), vb = new Uint8Array(vals.buffer);
    for (let p0 = 0; p0 < P; p0 += PR) {
      const n = Math.min(PR, P - p0);
      readRange(c.t, p0, n, tags);
      readRange(c.v, p0, n, vb);
      fn(p0, n, tags, vals);
      if (ctx) await ctx.tick(prog ? function () { return prog(p0 + n); } : null);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Operation context: progress, cancellation, yielding
  // ---------------------------------------------------------------------------------------------
  const cancelled = new Set();
  const ackWaiters = new Map();
  class Ctx {
    constructor(id) { this.id = id; this.last = now(); }
    async tick(prog) {
      const t = now();
      if (t - this.last < 100) return;
      this.last = t;
      if (prog) post({ id: this.id, progress: typeof prog === 'function' ? prog() : prog });
      await yieldNow();
      this.check();
    }
    check() { if (cancelled.has(this.id)) throw abortErr(); }
    progress(p) { post({ id: this.id, progress: p }); }
  }
  function post(msg, transfer) { self.postMessage(msg, transfer || []); }

  // ---------------------------------------------------------------------------------------------
  // CSV import (streaming byte parser)
  // ---------------------------------------------------------------------------------------------
  const DELIMS = [44, 59, 9, 124]; // , ; \t |
  function detectDelimiter(b, s, e) {
    const lines = [];
    let cur = [0, 0, 0, 0], inQ = false;
    for (let i = s; i < e && lines.length < 30; i++) {
      const ch = b[i];
      if (ch === 34) inQ = !inQ;
      else if (!inQ && (ch === 10 || ch === 13)) {
        if (ch === 13 && b[i + 1] === 10) i++;
        lines.push(cur); cur = [0, 0, 0, 0];
      } else if (!inQ) { const k = DELIMS.indexOf(ch); if (k >= 0) cur[k]++; }
    }
    if (lines.length < 30) lines.push(cur);
    let best = 44, bestScore = 0;
    for (let d = 0; d < 4; d++) {
      const first = lines[0][d];
      if (!first) continue;
      let consistent = 0;
      for (let i = 0; i < lines.length; i++) if (lines[i][d] === first) consistent++;
      const score = consistent * 1000 + Math.min(first, 999);
      if (score > bestScore) { bestScore = score; best = DELIMS[d]; }
    }
    return best;
  }

  /** RFC 4180 record scanner over bytes. Splitting on ASCII delimiter/quote/newline bytes is UTF-8 safe.
   * scan() returns the offset after the last complete record; the caller carries the rest into the next chunk. */
  class Scanner {
    constructor(delim) {
      this.d = delim;
      this.fs = new Int32Array(64); this.fe = new Int32Array(64); this.fl = new Int32Array(64); this.fq = new Int32Array(64);
      this.stop = false;
    }
    grow() {
      const g = function (a) { const b = new Int32Array(a.length * 2); b.set(a); return b; };
      this.fs = g(this.fs); this.fe = g(this.fe); this.fl = g(this.fl); this.fq = g(this.fq);
    }
    scan(b, i, n, eof, onRecord) {
      const D = this.d;
      this.stop = false;
      while (i < n) {
        const recStart = i;
        let nf = 0;
        for (;;) {
          let s, e, fl = 0, q = 0, c = 0;
          if (b[i] === 34) {
            fl = 1; s = i + 1;
            let j = s;
            for (;;) {
              const k = b.indexOf(34, j);
              if (k < 0 || k >= n) {
                if (!eof) return recStart;
                e = n; i = n; q = n; break;          // unterminated quote at EOF: take the rest
              }
              if (k + 1 < n && b[k + 1] === 34) { fl |= 2; j = k + 2; continue; }
              if (k + 1 >= n && !eof) return recStart;
              e = k; q = k; i = k + 1; break;
            }
            while (i < n && (c = b[i]) !== D && c !== 10 && c !== 13) i++;
            if (i > q + 1) { fl |= 4; e = i; }       // junk after the closing quote
          } else {
            s = i;
            while (i < n && (c = b[i]) !== D && c !== 10 && c !== 13) i++;
            e = i;
          }
          if (i >= n && !eof) return recStart;
          if (nf >= this.fs.length) this.grow();
          this.fs[nf] = s; this.fe[nf] = e; this.fl[nf] = fl; this.fq[nf] = q; nf++;
          if (i >= n) { onRecord(b, nf); return n; }
          c = b[i];
          if (c === D) {
            i++;
            if (i >= n) {
              if (!eof) return recStart;
              if (nf >= this.fs.length) this.grow();
              this.fs[nf] = i; this.fe[nf] = i; this.fl[nf] = 0; nf++;
              onRecord(b, nf); return n;
            }
            continue;
          }
          if (c === 13) {
            if (i + 1 < n) i += b[i + 1] === 10 ? 2 : 1;
            else if (!eof) return recStart;
            else i++;
          } else i++;
          onRecord(b, nf);
          if (this.stop) return recStart;
          break;
        }
      }
      return i;
    }
    /** Field k as a string (quotes unescaped) */
    fieldStr(b, k) {
      const s = this.fs[k], fl = this.fl[k];
      const e = fl & 4 ? this.fq[k] : this.fe[k];
      let str = utf8(b, s, e);
      if (fl & 2) str = str.replace(/""/g, '"');
      if (fl & 4) str += utf8(b, this.fq[k] + 1, this.fe[k]);
      return str;
    }
  }

  // serial of Jan 1 and leap flag per year (for the ISO-date fast path); matches OX.dateToSerial for y >= 1901
  const MDAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const MOFF = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
  const yearCache = new Map();
  function yearSerial(y) {
    let r = yearCache.get(y);
    if (!r) { const leap = OX.isLeapYear(y) ? 1 : 0; r = [OX.dateToSerial(y, 1, 1), leap]; yearCache.set(y, r); }
    return r;
  }
  function fnv(b, s, e) {
    let h = 2166136261;
    for (let k = s; k < e; k++) { h ^= b[k]; h = Math.imul(h, 16777619); }
    return h >>> 0;
  }

  /** Per-column import writer: stages 65,536-row blocks and a heap buffer, written with large sequential writes. */
  class ColWriter {
    constructor(col, cf) {
      this.col = col; this.cf = cf;
      this.tags = new Uint8Array(PR); this.vals = new Float64Array(PR);
      this.hb = new Uint8Array(65536); this.hn = 0; this.hstart = col.heap || 0;
      // dedup dictionary: open addressing on the FNV hash; slots hold entry index + 1
      this.slots = new Int32Array(1 << 17); this.dHash = new Uint32Array(65536); this.dOff = new Float64Array(65536);
      this.dA = new Int32Array(65536); this.dn = 0; this.arena = new Uint8Array(1 << 20); this.an = 0;
      this.fmts = new Map(); this.nums = 0;
      this.mask = 0;
    }
    heapFlush() {
      if (this.hn) { writeRange(this.cf.h, this.hstart, this.hb.subarray(0, this.hn)); this.hstart += this.hn; this.hn = 0; }
    }
    /** Store bytes b[s..e) as text; returns heap offset (deduplicated for short repeated values).
     * h is the FNV-1a hash of the bytes, or -1 to compute it here. */
    text(b, s, e, h) {
      const len = e - s;
      let slot = -1;
      if (len <= 48) {
        if (h < 0) h = fnv(b, s, e);
        const slots = this.slots, mask = slots.length - 1;
        let i = h & mask;
        for (;;) {
          const x = slots[i];
          if (x === 0) { slot = i; break; }
          const di = x - 1;
          if (this.dHash[di] === h) {
            const a = this.dA[di], ar = this.arena;
            let same = ar[a] === len;
            for (let k = 0; same && k < len; k++) if (ar[a + 1 + k] !== b[s + k]) same = false;
            if (same) return this.dOff[di];
          }
          i = (i + 1) & mask;
        }
      }
      const need = 4 + len;
      if (this.hn + need > this.hb.length) {
        this.heapFlush();
        if (need > this.hb.length) this.hb = new Uint8Array(Math.max(need, this.hb.length * 2));
        else if (this.hb.length < 4194304) this.hb = new Uint8Array(this.hb.length * 2);
      }
      const off = this.hstart + this.hn, hb = this.hb;
      let o = this.hn;
      hb[o] = len & 255; hb[o + 1] = (len >>> 8) & 255; hb[o + 2] = (len >>> 16) & 255; hb[o + 3] = (len >>> 24) & 255;
      o += 4;
      if (len < 32) { for (let k = s; k < e; k++) hb[o++] = b[k]; } else { hb.set(b.subarray(s, e), o); o += len; }
      this.hn = o;
      if (slot >= 0 && this.dn < 65536 && this.an + len + 1 <= this.arena.length) {
        const di = this.dn++;
        this.slots[slot] = di + 1;
        this.dHash[di] = h; this.dOff[di] = off; this.dA[di] = this.an;
        const ar = this.arena;
        ar[this.an] = len;
        for (let k = 0; k < len; k++) ar[this.an + 1 + k] = b[s + k];
        this.an += len + 1;
      }
      return off;
    }
    num(i, v, fmt) {
      this.tags[i] = T_NUM; this.vals[i] = v; this.mask |= 2; this.nums++;
      if (fmt) this.fmts.set(fmt, (this.fmts.get(fmt) || 0) + 1);
    }
    flushBlock(row0, n) {
      if (n <= 0) return;
      writeRange(this.cf.t, row0, this.tags.subarray(0, n));
      writeRange(this.cf.v, row0, new Uint8Array(this.vals.buffer, 0, n * 8));
      this.tags.fill(0, 0, n);
      this.vals.fill(0, 0, n);
    }
    finish() {
      this.heapFlush();
      const col = this.col;
      col.heap = this.hstart;
      col.mask |= this.mask;
      let best = null, bestN = 0;
      this.fmts.forEach(function (n, f) { if (n > bestN) { best = f; bestN = n; } });
      if (best && bestN * 2 > this.nums) col.nf = best;
    }
  }

  async function opImportCSV(ctx, a) {
    const blob = a.file;
    const opts = a.opts || {};
    const total = blob.size;
    // The source is a Blob/File, or {url, size, name}: a desktop-served file read in ranges (?off=&len=), so a
    // file of any size is streamed from disk without being copied into the page first.
    const readRange = blob.url
      ? function (a0, a1) {
        return fetch(blob.url + '?off=' + a0 + '&len=' + (a1 - a0)).then(function (r) {
          if (!r.ok) throw new Error('Reading the file failed (HTTP ' + r.status + ')');
          return r.arrayBuffer();
        });
      }
      : function (a0, a1) { return blob.slice(a0, a1).arrayBuffer(); };
    const id = newId();
    const m = blankMeta(id, opts.name || (blob.name ? String(blob.name).replace(/\.[^.]*$/, '') : 'Table'));
    const T = new Table(m);
    T.ready = true;
    const CH = 8 * 1048576;
    let off = 0, carry = null, first = true;
    let scanner = null, writers = [], rows = 0, blockBase = 0, headerPending = false;
    const pmemo = new Map();
    let curRow = 0, w = null;

    function typeField(sc, b, k) {
      const s = sc.fs[k], e = sc.fe[k], fl = sc.fl[k];
      if (s === e && !(fl & 4)) return;          // blank
      const i = curRow - blockBase;
      if (fl === 0) {
        // fast numeric path: -?\d+(\.\d*)?  (<= 15 significant digits: m / 10^k is correctly rounded)
        let k2 = s, neg = false;
        if (b[k2] === 45) { neg = true; k2++; }
        let mant = 0, nd = 0, dot = -1, ok = k2 < e, anyDigit = false;
        for (; k2 < e; k2++) {
          const c = b[k2];
          if (c >= 48 && c <= 57) { mant = mant * 10 + (c - 48); nd++; } else if (c === 46 && dot < 0) dot = k2; else { ok = false; break; }
        }
        if (ok && nd > 0 && nd <= 15) {
          const fd = dot < 0 ? 0 : e - dot - 1;
          let v = fd ? mant / POW10[fd] : mant;
          if (neg) v = -v;
          w.num(i, v === 0 ? 0 : v, null);
          return;
        }
        // ISO date yyyy-mm-dd
        if (e - s === 10 && b[s + 4] === 45 && b[s + 7] === 45) {
          let y = 0, mo = 0, d = 0, good = true;
          for (let q = 0; q < 10; q++) {
            if (q === 4 || q === 7) continue;
            const c = b[s + q] - 48;
            if (c < 0 || c > 9) { good = false; break; }
            if (q < 4) y = y * 10 + c; else if (q < 7) mo = mo * 10 + c; else d = d * 10 + c;
          }
          if (good && mo >= 1 && mo <= 12 && d >= 1 && y >= 1900 && y <= 9999) {
            const ys = yearSerial(y), leap = ys[1];
            if (d <= (mo === 2 ? 28 + leap : MDAYS[mo - 1])) {
              w.num(i, ys[0] + MOFF[mo - 1] + (mo > 2 ? leap : 0) + d - 1, 'm/d/yyyy');
              return;
            }
          }
        }
        // anything parseInput could turn into a non-text value contains a digit or is TRUE/FALSE/#ERR/'...
        let need = false, h = 2166136261;
        const c0 = b[s];
        if (c0 === 39 || c0 === 35 || c0 === 32 || c0 === 9 || b[e - 1] === 32 || ((c0 | 32) === 116 || (c0 | 32) === 102) && e - s <= 5) need = true;
        else for (let q = s; q < e; q++) { const c = b[q]; if (c >= 48 && c <= 57) { need = true; break; } h = Math.imul(h ^ c, 16777619); }
        if (!need) {
          w.tags[i] = T_TEXT; w.vals[i] = w.text(b, s, e, h >>> 0); w.mask |= 4;
          return;
        }
      }
      const str = (fl === 1) ? utf8(b, s, e) : sc.fieldStr(b, k);
      if (str === '') return;
      let p = pmemo.get(str);
      if (p === undefined) {
        p = OX.NumFmt.parseInput(str);
        if (pmemo.size > 50000) pmemo.clear();
        pmemo.set(str, p);
      }
      const v = p.formula ? str : p.value;
      if (v === null || v === undefined) return;
      if (typeof v === 'number') { w.num(i, v, p.fmt || null); return; }
      if (typeof v === 'boolean') { w.tags[i] = T_BOOL; w.vals[i] = v ? 1 : 0; w.mask |= 8; return; }
      if (v instanceof OX.FormulaError) { w.tags[i] = T_ERR; w.vals[i] = Math.max(0, ERRS.indexOf(v.code)); w.mask |= 16; return; }
      const sv = String(v);
      let bs, be, bb;
      if (fl === 0 && !p.text && sv === str) { bb = b; bs = s; be = e; } else { bb = enc.encode(sv); bs = 0; be = bb.length; }
      w.tags[i] = T_TEXT; w.vals[i] = w.text(bb, bs, be, -1); w.mask |= 4;
    }

    function onRecord(b, nf) {
      if (headerPending) {
        headerPending = false;
        for (let k = 0; k < nf; k++) {
          const nm = scanner.fieldStr(b, k).trim();
          if (k < m.cols.length) m.cols[k].name = nm || ('Column' + (k + 1));
        }
        return;
      }
      if (nf > writers.length) { scanner.stop = true; scanner.want = nf; return; }
      if (curRow - blockBase >= PR) {
        for (let k = 0; k < writers.length; k++) writers[k].flushBlock(blockBase, PR);
        blockBase += PR;
      }
      for (let k = 0; k < nf; k++) { w = writers[k]; typeField(scanner, b, k); }
      curRow++;
    }

    async function addCols(n) {
      while (writers.length < n) {
        const k = writers.length;
        const col = k < m.cols.length ? m.cols[k] : null;
        const c = col || newCol(m, 'Column' + (k + 1));
        if (!col) m.cols.push(c);
        const cf = await openColFiles(T, c.sid);
        writers.push(new ColWriter(c, cf));
      }
    }

    try {
      let next = total > 0 ? readRange(0, Math.min(total, CH)) : null;
      while (next) {
        const bytes = new Uint8Array(await next);
        off += bytes.length;
        next = off < total ? readRange(off, Math.min(total, off + CH)) : null;
        const eof = !next;
        let buf = bytes;
        if (carry) { buf = new Uint8Array(carry.length + bytes.length); buf.set(carry); buf.set(bytes, carry.length); }
        let pos = 0;
        if (first) {
          first = false;
          if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) pos = 3;
          let delim = opts.delimiter ? String(opts.delimiter).charCodeAt(0) : 0;
          if (!delim) delim = detectDelimiter(buf, pos, Math.min(buf.length, pos + 65536));
          scanner = new Scanner(delim);
          // sample the first records to decide on the header row and the initial column count
          const sample = [];
          const sc2 = new Scanner(delim);
          sc2.scan(buf.subarray(0, Math.min(buf.length, pos + 1048576)), pos, Math.min(buf.length, pos + 1048576), eof && buf.length <= pos + 1048576, function (bb, nf) {
            if (sample.length >= 50) { sc2.stop = true; return; }
            const r = []; for (let k = 0; k < nf; k++) r.push(sc2.fieldStr(bb, k)); sample.push(r);
          });
          let header = opts.header === undefined ? 'auto' : opts.header;
          if (header === 'auto') {
            const h = sample[0] || [];
            const seen = new Set();
            // A blank first cell is allowed: files written by data tools often start with an unnamed index column.
            header = sample.length > 1 && h.length > 0 && h.some(function (s) { return s.trim() !== ''; }) && h.every(function (s, k) {
              const t = s.trim();
              if (!t) return k === 0;
              if (seen.has(t.toLowerCase())) return false;
              seen.add(t.toLowerCase());
              const p = OX.NumFmt.parseInput(t);
              return !p.formula && typeof p.value === 'string';
            });
          }
          let ncols = 0;
          sample.forEach(function (r) { if (r.length > ncols) ncols = r.length; });
          for (let k = 0; k < ncols; k++) m.cols.push(newCol(m, 'Column' + (k + 1)));
          await addCols(ncols);
          headerPending = !!header;
        }
        for (;;) {
          pos = scanner.scan(buf, pos, buf.length, eof, onRecord);
          if (!scanner.stop) break;
          await addCols(scanner.want);
        }
        carry = pos < buf.length ? buf.slice(pos) : null;
        rows = curRow;
        await ctx.tick(function () { return { phase: 'import', bytes: off, totalBytes: total, rows: rows }; });
      }
      const n = curRow - blockBase;
      for (let k = 0; k < writers.length; k++) { writers[k].flushBlock(blockBase, n); writers[k].finish(); }
      m.totalRows = m.physRows = curRow;
      m.rows = curRow;
      await writeMeta(T);
      tables.set(id, T);
      ctx.progress({ phase: 'import', bytes: total, totalBytes: total, rows: curRow, done: true });
      return info(T);
    } catch (e) {
      T.files.forEach(function (f) { dropFile(f); });
      await backend.removeDir(id);
      throw e;
    }
  }

  async function opCreateEmpty(ctx, a) {
    const id = newId();
    const m = blankMeta(id, a.name || 'Table');
    const T = new Table(m);
    (a.colNames || []).forEach(function (nm) { m.cols.push(newCol(m, String(nm))); });
    for (const c of m.cols) await openColFiles(T, c.sid);
    T.ready = true;
    await writeMeta(T);
    tables.set(id, T);
    return info(T);
  }

  async function opDeleteTable(ctx, a) {
    const T = tables.get(a.table);
    if (!T) return true;
    tables.delete(a.table);
    T.files.forEach(function (f) { dropFile(f); });
    await backend.removeDir(T.id);
    return true;
  }

  // ---------------------------------------------------------------------------------------------
  // getRows / setCells
  // ---------------------------------------------------------------------------------------------
  // ---- scattered access: point reads that don't allocate pages, and a sorted windowed gather ----
  const ptBuf = new Uint8Array(256), ptF = new Float64Array(1), ptF8 = new Uint8Array(ptF.buffer);
  function cachedSub(f, i) {
    const pg = f.npages ? f.pages.get(i >>> 16) : undefined;
    return pg && (pg.loaded & (1 << ((i >>> 12) & 15))) ? pg : null;
  }
  function ptTag(f, i) {
    const pg = cachedSub(f, i);
    if (pg) return pg.buf[i & 65535];
    if (i >= f.size) return 0;
    readInto(f, ptBuf.subarray(0, 1), i);
    return ptBuf[0];
  }
  function ptF64(f, i) {
    const pg = cachedSub(f, i);
    if (pg) return pg.f64[i & 65535];
    readInto(f, ptF8, i * 8);
    return ptF[0];
  }
  function ptText(c, off) {
    const memo = c.memo;
    let s = memo.get(off);
    if (s !== undefined) return s;
    const pi = Math.floor(off / PR);
    if (c.h.npages && (c.h.pages.get(pi) || c.h.pages.get(pi + 1))) return textOf(c, off);
    readInto(c.h, ptBuf, off);
    const len = (ptBuf[0] | (ptBuf[1] << 8) | (ptBuf[2] << 16) | (ptBuf[3] << 24)) >>> 0;
    if (len + 4 <= ptBuf.length) s = utf8(ptBuf, 4, 4 + len);
    else { if (c.h.npages) return textOf(c, off); const b = new Uint8Array(len); readInto(c.h, b, off + 4); s = utf8(b, 0, len); }
    if (memo.size >= 65536) memo.clear();
    memo.set(off, s);
    return s;
  }
  /** Sort indices 0..n-1 by phys[i] (two 16-bit radix passes). */
  function orderByPhys(phys, n) {
    let a = new Uint32Array(n), b = new Uint32Array(n);
    for (let i = 0; i < n; i++) a[i] = i;
    const cnt = new Uint32Array(65536);
    for (let sh = 0; sh <= 16; sh += 16) {
      cnt.fill(0);
      for (let i = 0; i < n; i++) cnt[(phys[a[i]] >>> sh) & 0xFFFF]++;
      let sum = 0;
      for (let d = 0; d < 65536; d++) { const c = cnt[d]; cnt[d] = sum; sum += c; }
      for (let i = 0; i < n; i++) { const x = a[i]; b[cnt[(phys[x] >>> sh) & 0xFFFF]++] = x; }
      const t = a; a = b; b = t;
    }
    return a;
  }
  /** Values of physical rows phys[0..n) for one column, read in physical order through 64K-entry windows. */
  function gather(cf, phys, n, ord, wantText) {
    const t = new Uint8Array(n), v = new Float64Array(n);
    const W = PR;
    const tb = new Uint8Array(W), vb = new Float64Array(W), vb8 = new Uint8Array(vb.buffer);
    let ws = 0, we = 0, s = null;
    for (let k = 0; k < n; k++) {
      const i = ord[k], p = phys[i];
      if (p >= we || p < ws) { ws = p; we = p + W; readRange(cf.t, ws, W, tb); readRange(cf.v, ws, W, vb8); }
      t[i] = tb[p - ws]; v[i] = vb[p - ws];
    }
    if (wantText) {
      // heap offsets mostly increase with the physical row (appended on import); repeats hit the memo
      const HW = 1 << 20;
      let hb = new Uint8Array(HW), hs = 0, he = 0;
      const memo = new Map();
      for (let k = 0; k < n; k++) {
        const i = ord[k];
        if (t[i] !== T_TEXT) continue;
        const off = v[i];
        let str = memo.get(off);
        if (str === undefined) {
          if (!(off >= hs && off + 4 <= he)) { hs = off; he = Math.min(off + hb.length, Math.max(cf.h.size, off + 4)); readRange(cf.h, hs, hb.length, hb); he = hs + hb.length; }
          let o = off - hs;
          let len = (hb[o] | (hb[o + 1] << 8) | (hb[o + 2] << 16) | (hb[o + 3] << 24)) >>> 0;
          if (o + 4 + len > hb.length) {
            if (4 + len > hb.length) hb = new Uint8Array(4 + len);
            hs = off; readRange(cf.h, hs, hb.length, hb); he = hs + hb.length; o = 0;
            len = (hb[0] | (hb[1] << 8) | (hb[2] << 16) | (hb[3] << 24)) >>> 0;
          }
          str = utf8(hb, o + 4, o + 4 + len);
          if (memo.size > 65536) memo.clear();
          memo.set(off, str);
        }
        if (!s) s = new Array(n);
        s[i] = str;
      }
    }
    return { t: t, v: v, s: s };
  }

  function opGetRows(T, a) {
    const m = T.meta;
    const total = displayRows(m);
    const row0 = Math.max(0, a.row0 | 0);
    let count = Math.min(a.count === undefined ? 100 : a.count, 10000, Math.max(0, total - row0));
    if (count < 0) count = 0;
    const ncols = m.cols.length;
    const col0 = Math.max(0, a.col0 === undefined || a.col0 === null ? 0 : a.col0);
    const col1 = Math.min(ncols - 1, a.col1 === undefined || a.col1 === null ? ncols - 1 : a.col1);
    const phys = mapRows(T, row0, count, new Uint32Array(count));
    // scattered rows (sorted/filtered views): point reads instead of pulling whole sub-blocks into the cache
    const subs = new Set();
    for (let i = 0; i < count; i++) subs.add(phys[i] >>> 12);
    const sparse = subs.size * 8 > count;
    const cols = [], transfer = [];
    for (let j = col0; j <= col1; j++) {
      const c = T.cf.get(m.cols[j].sid);
      const t = new Uint8Array(count), v = new Float64Array(count);
      let s = null;
      for (let i = 0; i < count; i++) {
        const p = phys[i];
        const tag = sparse ? ptTag(c.t, p) : tagAt(c.t, p);
        t[i] = tag;
        if (tag === T_BLANK) continue;
        const x = sparse ? ptF64(c.v, p) : f64At(c.v, p);
        if (tag === T_TEXT) { if (!s) s = []; s[i] = sparse ? ptText(c, x) : textOf(c, x); } else v[i] = x;
      }
      cols.push({ t: t, v: v, s: s });
      transfer.push(t.buffer, v.buffer);
    }
    return { result: { row0: row0, count: count, col0: col0, cols: cols }, transfer: transfer };
  }

  async function opSetCells(ctx, T, a) {
    const m = T.meta;
    const changed = new Set();
    const physList = [];
    const list = a.cells || [];
    // validate first (all or nothing)
    for (const x of list) {
      const c = colAt(T, x.col);
      if (c.formula) throw userErr('"' + c.name + '" is a calculated column; change its formula instead of editing cells.');
      if (!(x.row >= 0 && x.row < displayRows(m))) throw userErr('Row ' + x.row + ' is outside the table.');
    }
    for (const x of list) {
      const c = m.cols[x.col];
      const cf = T.cf.get(c.sid);
      const p = physOf(T, x.row);
      const ev = encodeValue(cf, c, x.value);
      setTag(cf.t, p, ev[0]);
      setF64(cf.v, p, ev[1]);
      if (ev[0] !== T_BLANK) c.mask |= 1 << ev[0];
      changed.add(c.cid);
      physList.push(p);
    }
    const old = changed.size ? await recalcDependents(ctx, T, changed, Uint32Array.from(physList), false) : [];
    await writeMeta(T);
    for (const s of old) await removeColFiles(T, s);
    return info(T);
  }

  // ---------------------------------------------------------------------------------------------
  // Sorting
  // ---------------------------------------------------------------------------------------------
  const f64s = new Float64Array(1), u32s = new Uint32Array(f64s.buffer);
  const lowBuf = new Uint8Array(16);

  /** Lower-case UTF-8 sort key of a text record, sets KH/KL: bytes 0..6 big-endian, then a last byte that is 0
   * when the string has <= 7 bytes, else min(byte 7, 254) + 1. Records whose words tie and whose last byte is
   * non-zero may still differ and are refined by a full comparison. */
  let KH = 0, KL = 0;
  function textKey(c, off) {
    const len = heapRec(c.h, off);
    const b = HB, s = HS;
    let ascii = true;
    const lim = len < 9 ? len : 9;
    for (let k = 0; k < len; k++) if (b[s + k] >= 128) { ascii = false; break; }
    let src = b, ss = s, L = len;
    if (!ascii) {
      const low = enc.encode(utf8(b, s, s + len).toLowerCase());
      src = low; ss = 0; L = low.length;
    }
    let hi = 0, lo = 0;
    for (let k = 0; k < 7; k++) {
      let x = k < L ? src[ss + k] : 0;
      if (ascii && x >= 65 && x <= 90) x += 32;
      if (k < 4) hi = (hi << 8) | x; else lo = (lo << 8) | x;
    }
    let last = 0;
    if (L >= 8) { let x = src[ss + 7]; if (ascii && x >= 65 && x <= 90) x += 32; last = (x > 254 ? 254 : x) + 1; }
    void lim;
    KH = hi >>> 0; KL = ((lo << 8) | last) >>> 0;
    return 0;
  }
  function lowerText(c, off) { return textOf(c, off).toLowerCase(); }

  /** Fill sort records for physical rows [p0, p1). Returns record count. */
  function fillSortRecords(T, keys, kc, recs, S, SK, p0, p1, inv, nTotal, hasOrder) {
    let cnt = 0;
    const n = p1 - p0;
    // which rows participate
    const posArr = new Uint32Array(n);
    const take = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const p = p0 + i;
      const pos = hasOrder ? inv[p] : p;
      if (hasOrder ? pos !== 0xFFFFFFFF : p < nTotal) { take[i] = 1; posArr[i] = pos; }
    }
    const tags = new Uint8Array(PR), vals = new Float64Array(PR), vu8 = new Uint8Array(vals.buffer), vu = new Uint32Array(vals.buffer);
    const mOff = new Float64Array(16384).fill(-1), mHi = new Uint32Array(16384), mLo = new Uint32Array(16384);
    for (let q = 0; q < keys.length; q++) {
      mOff.fill(-1);
      const c = kc[q], asc = keys[q].asc !== false, w0 = 3 * q;
      let r = 0;
      for (let b0 = p0; b0 < p1; b0 += PR) {
        const bn = Math.min(PR, p1 - b0);
        readRange(c.t, b0, bn, tags);
        readRange(c.v, b0, bn, vu8);
        for (let i = 0; i < bn; i++) {
          if (!take[b0 - p0 + i]) continue;
          const o = r * S + w0;
          r++;
          const tag = tags[i];
          let cls, hi = 0, lo = 0;
          switch (tag) {
            case T_NUM: {
              lo = vu[2 * i]; hi = vu[2 * i + 1];
              if (hi === 0x80000000 && lo === 0) hi = 0;   // -0
              if (hi & 0x80000000) { hi = ~hi >>> 0; lo = ~lo >>> 0; } else hi = (hi | 0x80000000) >>> 0;
              cls = 0; break;
            }
            case T_TEXT: {
              const off = vals[i];
              const slot = ((off >>> 2) ^ (off >>> 15)) & 16383;
              if (mOff[slot] === off) { hi = mHi[slot]; lo = mLo[slot]; }
              else { textKey(c, off); hi = KH; lo = KL; mOff[slot] = off; mHi[slot] = hi; mLo[slot] = lo; }
              cls = 2; break;
            }
            case T_BOOL: lo = vals[i] ? 1 : 0; cls = 4; break;
            case T_ERR: cls = 6; break;
            default: cls = -1;
          }
          if (cls < 0) { recs[o] = 0xFFFFFFFF; recs[o + 1] = 0; recs[o + 2] = 0; continue; }
          if (asc) { recs[o] = cls; recs[o + 1] = hi; recs[o + 2] = lo; } else { recs[o] = 7 - cls; recs[o + 1] = ~hi >>> 0; recs[o + 2] = ~lo >>> 0; }
        }
      }
      cnt = r;
    }
    if (!keys.length) { for (let i = 0; i < n; i++) if (take[i]) cnt++; }
    let r = 0;
    for (let i = 0; i < n; i++) {
      if (!take[i]) continue;
      const o = r * S;
      recs[o + SK - 1] = posArr[i];
      if (hasOrder) recs[o + SK] = p0 + i;
      r++;
    }
    return r;
  }

  /** Stable LSD radix sort of fixed-size records (16-bit digits, skipping constant digits). */
  async function radixSort(ctx, a, b, cnt, S, SK, skipPos) {
    const count = new Uint32Array(65536);
    let src = a, dst = b;
    for (let w = SK - 1; w >= 0; w--) {
      if (w === SK - 1 && skipPos) continue;
      for (let sh = 0; sh <= 16; sh += 16) {
        count.fill(0);
        for (let i = 0, o = w; i < cnt; i++, o += S) count[(src[o] >>> sh) & 0xFFFF]++;
        if (count[(src[w] >>> sh) & 0xFFFF] === cnt) continue;
        let sum = 0;
        for (let d = 0; d < 65536; d++) { const c = count[d]; count[d] = sum; sum += c; }
        if (S === 4) {
          for (let i = 0, o = 0; i < cnt; i++, o += 4) {
            const t = count[(src[o + w] >>> sh) & 0xFFFF]++ * 4;
            dst[t] = src[o]; dst[t + 1] = src[o + 1]; dst[t + 2] = src[o + 2]; dst[t + 3] = src[o + 3];
          }
        } else if (S === 5) {
          for (let i = 0, o = 0; i < cnt; i++, o += 5) {
            const t = count[(src[o + w] >>> sh) & 0xFFFF]++ * 5;
            dst[t] = src[o]; dst[t + 1] = src[o + 1]; dst[t + 2] = src[o + 2]; dst[t + 3] = src[o + 3]; dst[t + 4] = src[o + 4];
          }
        } else {
          for (let i = 0, o = 0; i < cnt; i++, o += S) {
            const t = count[(src[o + w] >>> sh) & 0xFFFF]++ * S;
            for (let k = 0; k < S; k++) dst[t + k] = src[o + k];
          }
        }
        const x = src; src = dst; dst = x;
        if (ctx) await ctx.tick();
      }
    }
    return src;
  }

  /** Comparator for records with equal key words whose text keys are longer than the 8-byte prefix. */
  function makeRefiner(T, keys, kc, S, SK, hasOrder) {
    const textKeys = [];
    keys.forEach(function (k, q) { textKeys.push(q); });
    return function (A, ia, B, ib) {
      for (let q = 0; q < keys.length; q++) {
        const asc = keys[q].asc !== false;
        if (!textTie(A, ia + 3 * q, asc)) continue;   // only long text keys need refinement
        const pa = hasOrder ? A[ia + SK] : A[ia + SK - 1], pb = hasOrder ? B[ib + SK] : B[ib + SK - 1];
        const c = kc[q];
        const sa = lowerText(c, f64At(c.v, pa)), sb = lowerText(c, f64At(c.v, pb));
        if (sa !== sb) { const r = sa < sb ? -1 : 1; return asc ? r : -r; }
      }
      return 0;
    };
  }
  function textTie(recs, o, asc) {
    return asc ? recs[o] === 2 && (recs[o + 2] & 255) !== 0 : recs[o] === 5 && (~recs[o + 2] & 255) !== 0;
  }
  function needsRefine(keys, recs, o) {
    for (let q = 0; q < keys.length; q++) if (textTie(recs, o + 3 * q, keys[q].asc !== false)) return true;
    return false;
  }
  /** Sort groups of records with identical key words by full text (stable by position). */
  async function refineGroups(ctx, keys, recs, cnt, S, SK, refine) {
    const KW = SK - 1;
    let g0 = 0;
    while (g0 < cnt) {
      let g1 = g0 + 1;
      const o0 = g0 * S;
      while (g1 < cnt) {
        const o1 = g1 * S;
        let same = true;
        for (let k = 0; k < KW; k++) if (recs[o0 + k] !== recs[o1 + k]) { same = false; break; }
        if (!same) break;
        g1++;
      }
      if (g1 - g0 > 1 && needsRefine(keys, recs, o0)) {
        const n = g1 - g0;
        const idx = new Array(n);
        for (let i = 0; i < n; i++) idx[i] = i;
        const copy = recs.slice(o0, g1 * S);
        idx.sort(function (x, y) {
          const r = refine(copy, x * S, copy, y * S);
          if (r) return r;
          return copy[x * S + SK - 1] - copy[y * S + SK - 1];
        });
        for (let i = 0; i < n; i++) for (let k = 0; k < S; k++) recs[o0 + i * S + k] = copy[idx[i] * S + k];
        if (ctx) await ctx.tick();
      }
      g0 = g1;
    }
  }

  async function sortOrder(ctx, T, keys) {
    const m = T.meta;
    const P = m.physRows, nTotal = m.totalRows;
    const kc = keys.map(function (k) { return colFiles(T, m.cols[colIndexOfCid(m, k.cid)]); });
    const hasOrder = !!m.order;
    const K = keys.length;
    const SK = 3 * K + 1, S = SK + (hasOrder ? 1 : 0);
    const prog = function (done) { return { phase: 'sort', done: done, total: nTotal }; };
    let inv = null;
    if (hasOrder) {
      inv = new Uint32Array(P).fill(0xFFFFFFFF);
      const f = T.files.get(m.order);
      const buf = new Uint32Array(PR), u8 = new Uint8Array(buf.buffer);
      for (let i = 0; i < nTotal; i += PR) {
        const n = Math.min(PR, nTotal - i);
        readRange(f, i, n, u8);
        for (let k = 0; k < n; k++) inv[buf[k]] = i + k;
        await ctx.tick();
      }
    }
    let CHN = Math.floor(sortBudget / (S * 8));
    CHN = Math.max(PR, Math.floor(CHN / PR) * PR);
    if (CHN > P) CHN = Math.max(1, P);
    const recA = new Uint32Array(CHN * S), recB = new Uint32Array(CHN * S);
    const refine = makeRefiner(T, keys, kc, S, SK, hasOrder);
    const anyText = true;
    const outName = 'order.' + (m.gen++) + '.u32';
    const out = await tfile(T, outName, 4);
    out.h.truncate(0); out.size = 0;
    const runs = [];
    let runFile = null, runOff = 0, done = 0;
    try {
      for (let p0 = 0; p0 < P; p0 += CHN) {
        const p1 = Math.min(P, p0 + CHN);
        const cnt = fillSortRecords(T, keys, kc, recA, S, SK, p0, p1, inv, nTotal, hasOrder);
        await ctx.tick(prog(done));
        const sorted = await radixSort(ctx, recA, recB, cnt, S, SK, !hasOrder);
        if (anyText) await refineGroups(ctx, keys, sorted, cnt, S, SK, refine);
        done += cnt;
        if (p0 === 0 && p1 >= P) {
          // single run: write the permutation directly
          const ob = new Uint32Array(PR);
          const pi = hasOrder ? SK : SK - 1;
          for (let i = 0; i < cnt; i += PR) {
            const n = Math.min(PR, cnt - i);
            for (let k = 0; k < n; k++) ob[k] = sorted[(i + k) * S + pi];
            writeRange(out, i, new Uint8Array(ob.buffer, 0, n * 4));
          }
        } else {
          if (!runFile) { runFile = await tfile(T, 'sort.tmp', 4); runFile.h.truncate(0); runFile.size = 0; }
          writeRange(runFile, runOff, new Uint8Array(sorted.buffer, 0, cnt * S * 4));
          runs.push({ off: runOff, n: cnt });
          runOff += cnt * S;
        }
        await ctx.tick(prog(done));
      }
      if (runs.length) await mergeRuns(ctx, T, runs, runFile, out, S, SK, keys, refine, hasOrder, nTotal);
    } catch (e) {
      await removeFile(T, outName);
      if (runFile) await removeFile(T, 'sort.tmp');
      throw e;
    }
    if (runFile) await removeFile(T, 'sort.tmp');
    return outName;
  }

  async function mergeRuns(ctx, T, runs, runFile, out, S, SK, keys, refine, hasOrder, nTotal) {
    const B = 8192;
    const k = runs.length;
    const bufs = runs.map(function () { return new Uint32Array(B * S); });
    const pos = new Float64Array(k), lim = new Float64Array(k), cur = new Int32Array(k), have = new Int32Array(k);
    function fill(r) {
      const n = Math.min(B, runs[r].n - pos[r]);
      if (n > 0) readRange(runFile, runs[r].off + pos[r] * S, n * S, new Uint8Array(bufs[r].buffer, 0, n * S * 4));
      have[r] = n; cur[r] = 0; pos[r] += n;
    }
    for (let r = 0; r < k; r++) { lim[r] = runs[r].n; fill(r); }
    const KW = SK - 1;
    function less(a, b) {
      const A = bufs[a], B2 = bufs[b], ia = cur[a] * S, ib = cur[b] * S;
      for (let w = 0; w < KW; w++) { const x = A[ia + w], y = B2[ib + w]; if (x !== y) return x < y; }
      if (needsRefine(keys, A, ia)) { const r = refine(A, ia, B2, ib); if (r) return r < 0; }
      return A[ia + KW] < B2[ib + KW];
    }
    // binary heap of run ids
    const heap = [];
    for (let r = 0; r < k; r++) if (have[r] > 0) heap.push(r);
    function down(i) {
      const n = heap.length;
      for (;;) {
        const l = 2 * i + 1, rr = l + 1;
        let s = i;
        if (l < n && less(heap[l], heap[s])) s = l;
        if (rr < n && less(heap[rr], heap[s])) s = rr;
        if (s === i) return;
        const t = heap[i]; heap[i] = heap[s]; heap[s] = t; i = s;
      }
    }
    for (let i = (heap.length >> 1) - 1; i >= 0; i--) down(i);
    const ob = new Uint32Array(PR);
    let on = 0, written = 0;
    const pi = hasOrder ? SK : SK - 1;
    while (heap.length) {
      const r = heap[0];
      ob[on++] = bufs[r][cur[r] * S + pi];
      if (on === PR) {
        writeRange(out, written, new Uint8Array(ob.buffer));
        written += on; on = 0;
        await ctx.tick({ phase: 'sort', done: written, total: nTotal, merging: true });
      }
      cur[r]++;
      if (cur[r] >= have[r]) {
        if (pos[r] < lim[r]) fill(r);
        else { have[r] = 0; }
      }
      if (have[r] === 0) { heap[0] = heap[heap.length - 1]; heap.pop(); }
      if (heap.length) down(0);
    }
    if (on) writeRange(out, written, new Uint8Array(ob.buffer, 0, on * 4));
  }

  async function opSort(ctx, T, a) {
    const m = T.meta;
    const keys = (a.keys || []).map(function (k) {
      const c = colAt(T, k.col);
      return { cid: c.cid, asc: k.asc !== false };
    });
    if (!keys.length) return info(T);
    const oldOrder = m.order, oldView = m.view;
    const name = await sortOrder(ctx, T, keys);
    let view = null;
    const saved = { order: m.order, view: m.view, viewRows: m.viewRows };
    m.order = name;
    try {
      if (m.filters) view = await buildView(ctx, T, m.filters);
    } catch (e) {
      m.order = saved.order;
      await removeFile(T, name);
      throw e;
    }
    m.sort = keys;
    if (view) { m.view = view.name; m.viewRows = view.count; }
    await writeMeta(T);
    if (oldOrder) await removeFile(T, oldOrder);
    if (view && oldView) await removeFile(T, oldView);
    return info(T);
  }

  // ---------------------------------------------------------------------------------------------
  // Filtering
  // ---------------------------------------------------------------------------------------------
  function isNumLike(v) { return typeof v === 'number' || (typeof v === 'string' && OX.isNumericString(v)); }

  /** Returns pred(tag, v) -> bool for one column filter. */
  function buildPredicate(T, c, cf, flt) {
    const dn = dispNumFn(c.nf);
    const disp = function (tag, v) { return displayText(cf, dn, tag, v).toLowerCase(); };
    let vals = null;
    if (flt.values) {
      vals = new Set(flt.values.map(function (s) { return String(s == null ? '' : s).toLowerCase(); }));
    }
    let cond = null;
    if (flt.cond && flt.cond.op) {
      const op = flt.cond.op;
      const raw = flt.cond.v;
      const numeric = isNumLike(raw) && ['gt', 'lt', 'ge', 'le', 'eq', 'ne'].indexOf(op) >= 0;
      const nv = numeric ? +raw : 0;
      const sv = String(raw == null ? '' : raw).toLowerCase();
      const wild = (op === 'eq' || op === 'ne') && OX.FH && OX.FH.hasWildcard(sv) ? OX.FH.wildcardToRegex(sv) : null;
      cond = function (tag, v) {
        if (tag === T_BLANK) return op === 'ne' || op === 'notContains' || ((op === 'eq') && sv === '');
        if (numeric && tag === T_NUM) {
          switch (op) {
            case 'gt': return v > nv && !OX.numEq(v, nv);
            case 'lt': return v < nv && !OX.numEq(v, nv);
            case 'ge': return v >= nv || OX.numEq(v, nv);
            case 'le': return v <= nv || OX.numEq(v, nv);
            case 'eq': return OX.numEq(v, nv);
            case 'ne': return !OX.numEq(v, nv);
          }
        }
        const t = disp(tag, v);
        switch (op) {
          case 'eq': return wild ? wild.test(t) : t === sv;
          case 'ne': return wild ? !wild.test(t) : t !== sv;
          case 'contains': return t.indexOf(sv) >= 0;
          case 'notContains': return t.indexOf(sv) < 0;
          case 'begins': return t.startsWith(sv);
          case 'ends': return t.endsWith(sv);
          case 'gt': return !numeric && tag === T_TEXT && t > sv;
          case 'lt': return !numeric && tag === T_TEXT && t < sv;
          case 'ge': return !numeric && tag === T_TEXT && t >= sv;
          case 'le': return !numeric && tag === T_TEXT && t <= sv;
        }
        return false;
      };
    }
    // memoize text-cell decisions per heap offset (dictionary-encoded columns repeat offsets)
    const tmemo = new Map();
    return function (tag, v) {
      if (tag === T_TEXT) {
        let r = tmemo.get(v);
        if (r === undefined) {
          r = (!vals || vals.has(disp(tag, v))) && (!cond || cond(tag, v));
          if (tmemo.size > 200000) tmemo.clear();
          tmemo.set(v, r);
        }
        return r;
      }
      if (vals && !vals.has(tag === T_BLANK ? '' : disp(tag, v))) return false;
      return !cond || cond(tag, v);
    };
  }

  /** AND of all filters (except excludeCid) as a physical-row bitset; null when there are none. */
  async function filterBits(ctx, T, filters, excludeCid, prog) {
    const m = T.meta;
    const P = m.physRows;
    let bits = null;
    const cids = Object.keys(filters || {}).map(Number).filter(function (cid) { return cid !== excludeCid && colIndexOfCid(m, cid) >= 0; });
    let k = 0;
    for (const cid of cids) {
      const c = m.cols[colIndexOfCid(m, cid)];
      const cf = colFiles(T, c);
      const pred = buildPredicate(T, c, cf, filters[cid]);
      if (!bits) bits = bitsNew(P, true);
      const b = bits;
      const kk = k++;
      await scanCol(ctx, cf, P, function (p0, n, tags, vals) {
        for (let i = 0; i < n; i++) {
          const p = p0 + i;
          const bi = p >>> 3, bm = 1 << (p & 7);
          if ((b[bi] & bm) && !pred(tags[i], vals[i])) b[bi] &= ~bm;
        }
      }, prog ? function (d) { return prog(kk, cids.length, d); } : null);
    }
    return bits;
  }

  /** Write a new view file: rows of `order` whose bits are set. */
  async function buildView(ctx, T, filters) {
    const m = T.meta;
    if (!filters || !Object.keys(filters).length) return null;
    const bits = await filterBits(ctx, T, filters, -1, function (k, n, d) { return { phase: 'filter', done: k * m.physRows + d, total: n * m.physRows }; });
    if (!bits) return null;
    const name = 'view.' + (m.gen++) + '.u32';
    const out = await tfile(T, name, 4);
    out.h.truncate(0); out.size = 0;
    const ob = new Uint32Array(PR);
    let on = 0, count = 0;
    const of = m.order ? T.files.get(m.order) : null;
    const ib = new Uint32Array(PR), iu8 = new Uint8Array(ib.buffer);
    try {
      for (let i = 0; i < m.totalRows; i += PR) {
        const n = Math.min(PR, m.totalRows - i);
        if (of) readRange(of, i, n, iu8); else for (let k = 0; k < n; k++) ib[k] = i + k;
        for (let k = 0; k < n; k++) {
          const p = ib[k];
          if (bits[p >>> 3] & (1 << (p & 7))) {
            ob[on++] = p;
            if (on === PR) { writeRange(out, count, new Uint8Array(ob.buffer)); count += on; on = 0; }
          }
        }
        await ctx.tick();
      }
      if (on) { writeRange(out, count, new Uint8Array(ob.buffer, 0, on * 4)); count += on; }
    } catch (e) {
      await removeFile(T, name);
      throw e;
    }
    return { name: name, count: count };
  }

  function normFilters(T, filters) {
    if (!filters) return null;
    const out = {};
    let any = false;
    Object.keys(filters).forEach(function (k) {
      const f = filters[k];
      if (!f || (!f.values && !(f.cond && f.cond.op))) return;
      const c = colAt(T, +k);
      const nf = {};
      if (f.values) nf.values = f.values.map(function (s) { return s == null ? '' : String(s); });
      if (f.cond && f.cond.op) nf.cond = { op: f.cond.op, v: f.cond.v };
      out[c.cid] = nf; any = true;
    });
    return any ? out : null;
  }

  async function opFilter(ctx, T, a) {
    const m = T.meta;
    const filters = normFilters(T, a.filters);
    const oldView = m.view;
    let view = null;
    if (filters) view = await buildView(ctx, T, filters);
    m.filters = filters;
    m.view = view ? view.name : null;
    m.viewRows = view ? view.count : 0;
    await writeMeta(T);
    if (oldView) await removeFile(T, oldView);
    return info(T);
  }

  // ---------------------------------------------------------------------------------------------
  // distinct / aggregate
  // ---------------------------------------------------------------------------------------------
  function andBits(a, b) { if (!a) return b; if (!b) return a; for (let i = 0; i < a.length; i++) a[i] &= b[i]; return a; }

  async function opDistinct(ctx, T, a) {
    const m = T.meta;
    const c = colAt(T, a.col);
    const cf = colFiles(T, c);
    const limit = a.limit === undefined ? 10000 : a.limit;
    let bits = await filterBits(ctx, T, m.filters, c.cid, null);
    bits = andBits(bits, await displayBits(ctx, T, undefined, undefined, false));
    const dn = dispNumFn(c.nf);
    const map = new Map();   // lower display -> {display, count, tag, v}
    const tmemo = new Map(); // heap offset -> entry
    let truncated = false;
    await scanCol(ctx, cf, m.physRows, function (p0, n, tags, vals) {
      for (let i = 0; i < n; i++) {
        const p = p0 + i;
        if (bits && !(bits[p >>> 3] & (1 << (p & 7)))) continue;
        const tag = tags[i], v = vals[i];
        let e;
        if (tag === T_TEXT) {
          e = tmemo.get(v);
          if (e) { e.count++; continue; }
        }
        const d = tag === T_BLANK ? '' : displayText(cf, dn, tag, v);
        const key = d.toLowerCase();
        e = map.get(key);
        if (!e) {
          if (map.size >= limit) { truncated = true; continue; }
          e = { display: d, count: 0, tag: tag, v: tag === T_TEXT ? key : v };
          map.set(key, e);
        }
        e.count++;
        if (tag === T_TEXT && tmemo.size < 100000) tmemo.set(v, e);
      }
    }, function (d) { return { phase: 'distinct', done: d, total: m.physRows }; });
    const list = Array.from(map.values());
    const rank = function (t) { return t === T_BLANK ? 9 : t === T_NUM ? 0 : t === T_TEXT ? 1 : t === T_BOOL ? 2 : 3; };
    list.sort(function (x, y) {
      const rx = rank(x.tag), ry = rank(y.tag);
      if (rx !== ry) return rx - ry;
      if (x.tag === T_NUM || x.tag === T_BOOL) return x.v - y.v;
      if (x.tag === T_TEXT) return x.v < y.v ? -1 : x.v > y.v ? 1 : 0;
      return 0;
    });
    return { values: list.map(function (e) { return { display: e.display, count: e.count }; }), truncated: truncated };
  }

  async function opAggregate(ctx, T, a) {
    const m = T.meta;
    const c = colAt(T, a.col);
    const cf = colFiles(T, c);
    const total = displayRows(m);
    const r0 = Math.max(0, a.row0 === undefined ? 0 : a.row0);
    const r1 = Math.min(total - 1, a.row1 === undefined ? total - 1 : a.row1);
    const res = { sum: 0, count: 0, numCount: 0, min: null, max: null };
    if (r1 < r0) return res;
    let sum = 0, comp = 0, cnt = 0, nc = 0, mn = Infinity, mx = -Infinity;
    // Neumaier compensated summation: plain summation of 100M doubles drifts in the last digits
    const add = function (v) { const t = sum + v; comp += Math.abs(sum) >= Math.abs(v) ? (sum - t) + v : (v - t) + sum; sum = t; };
    const n = r1 - r0 + 1;
    if (n <= 200000) {
      const phys = mapRows(T, r0, n, new Uint32Array(n));
      for (let i = 0; i < n; i++) {
        const p = phys[i];
        const tag = tagAt(cf.t, p);
        if (tag === T_BLANK) continue;
        cnt++;
        if (tag === T_NUM) { const v = f64At(cf.v, p); add(v); nc++; if (v < mn) mn = v; if (v > mx) mx = v; }
      }
    } else {
      const bits = await displayBits(ctx, T, r0, r1 + 1, true);
      await scanCol(ctx, cf, m.physRows, function (p0, k, tags, vals) {
        if (!bits) {
          for (let i = 0; i < k; i++) {
            const tag = tags[i];
            if (tag === T_BLANK) continue;
            cnt++;
            if (tag === T_NUM) { const v = vals[i]; add(v); nc++; if (v < mn) mn = v; if (v > mx) mx = v; }
          }
          return;
        }
        for (let i = 0; i < k; i++) {
          const p = p0 + i;
          if (!(bits[p >>> 3] & (1 << (p & 7)))) continue;
          const tag = tags[i];
          if (tag === T_BLANK) continue;
          cnt++;
          if (tag === T_NUM) { const v = vals[i]; add(v); nc++; if (v < mn) mn = v; if (v > mx) mx = v; }
        }
      }, function (d) { return { phase: 'aggregate', done: d, total: m.physRows }; });
    }
    res.sum = sum + comp; res.count = cnt; res.numCount = nc;
    if (nc) { res.min = mn; res.max = mx; }
    return res;
  }

  // ---------------------------------------------------------------------------------------------
  // Calculated columns
  // ---------------------------------------------------------------------------------------------
  const evalWB = OX.Workbook.create(1);
  const evalSheet = evalWB.sheets[0];
  let rowVals = [];
  evalWB.cellValue = function (sheet, r, c) { return r === 1 && c < rowVals.length ? rowVals[c] : null; };

  /** Display-space AST -> stored AST (column refs by stable cid). Throws a clear error when not allowed. */
  function toStored(T, ast, targetCid) {
    const m = T.meta;
    const cidAt = function (ci) {
      if (ci < 0 || ci >= m.cols.length) throw userErr('The formula refers to column ' + OX.colToName(ci) + ', which is not in the table.');
      return m.cols[ci].cid;
    };
    function conv(n, aggParent) {
      switch (n.t) {
        case 'ref': {
          if (n.sheet) throw userErr('A calculated column can only refer to columns of this table.');
          if (n.kind === 'cell' || n.kind === 'range') {
            if (n.r1 !== 1 || n.r2 !== 1) throw userErr('A calculated column can only refer to cells in the same row (row 2 in the formula), e.g. =C2*D2.');
            const ids = [];
            for (let ci = n.c1; ci <= n.c2; ci++) ids.push(cidAt(ci));
            if (ids.indexOf(targetCid) >= 0) throw userErr("A calculated column can't refer to itself.");
            return { t: 'ref', sheet: null, kind: n.kind, ids: ids, a: (n.a || [false, false, false, false]).slice() };
          }
          if (n.kind === 'cols') {
            if (!aggParent) throw userErr('Whole-column references like C:C are only allowed inside SUM, AVERAGE, COUNT, COUNTA, MIN, MAX, COUNTIF, SUMIF or AVERAGEIF.');
            if (n.c1 !== n.c2) throw userErr('Use one whole column per reference, e.g. SUM(C:C).');
            const id = cidAt(n.c1);
            if (id === targetCid) throw userErr("A calculated column can't refer to itself.");
            return { t: 'ref', sheet: null, kind: 'cols', ids: [id], a: (n.a || [false, false, false, false]).slice() };
          }
          throw userErr('A calculated column can only refer to cells in the same row (row 2 in the formula), e.g. =C2*D2.');
        }
        case 'fn': {
          const isAgg = !!AGG_FNS[n.name];
          const hasCols = isAgg && n.args.some(function (x) { return x.t === 'ref' && x.kind === 'cols'; });
          if (hasCols) {
            n.args.forEach(function (x) {
              if (x.t === 'ref' && x.kind === 'cols') return;
              OX.Formula.walk(x, function (y) { if (y.t === 'ref') throw userErr('In ' + n.name + '(C:C, ...), the other arguments must be constants (no same-row references).'); });
            });
          }
          return { t: 'fn', name: n.name, args: n.args.map(function (x) { return conv(x, hasCols); }) };
        }
        case 'bin': return { t: 'bin', op: n.op, a: conv(n.a, false), b: conv(n.b, false) };
        case 'un': return { t: 'un', op: n.op, a: conv(n.a, false) };
        case 'pct': return { t: 'pct', a: conv(n.a, false) };
        case 'paren': return { t: 'paren', a: conv(n.a, false) };
        case 'arr': return { t: 'arr', rows: n.rows.map(function (r) { return r.map(function (x) { return conv(x, false); }); }) };
        default: return Object.assign({}, n);
      }
    }
    return conv(ast, false);
  }

  function walkStored(n, fn) {
    fn(n);
    if (n.t === 'fn') n.args.forEach(function (x) { walkStored(x, fn); });
    else if (n.t === 'bin') { walkStored(n.a, fn); walkStored(n.b, fn); }
    else if (n.t === 'un' || n.t === 'pct' || n.t === 'paren') walkStored(n.a, fn);
    else if (n.t === 'arr') n.rows.forEach(function (r) { r.forEach(function (x) { walkStored(x, fn); }); });
  }
  function formulaDeps(f) {
    const row = new Set(), agg = new Set();
    walkStored(f.ast, function (n) {
      if (n.t !== 'ref') return;
      n.ids.forEach(function (id) { (n.kind === 'cols' ? agg : row).add(id); });
    });
    return { row: row, agg: agg };
  }
  function mapStored(n, fn) {
    const r = fn(n);
    if (r !== undefined) return r;
    switch (n.t) {
      case 'fn': return { t: 'fn', name: n.name, args: n.args.map(function (x) { return mapStored(x, fn); }) };
      case 'bin': return { t: 'bin', op: n.op, a: mapStored(n.a, fn), b: mapStored(n.b, fn) };
      case 'un': return { t: 'un', op: n.op, a: mapStored(n.a, fn) };
      case 'pct': return { t: 'pct', a: mapStored(n.a, fn) };
      case 'paren': return { t: 'paren', a: mapStored(n.a, fn) };
      case 'arr': return { t: 'arr', rows: n.rows.map(function (r) { return r.map(function (x) { return mapStored(x, fn); }); }) };
    }
    return n;
  }
  /** Stored AST -> display formula text (row-2 form). */
  function formulaText(T, f) {
    const m = T.meta;
    const ast = mapStored(f.ast, function (n) {
      if (n.t !== 'ref') return undefined;
      const idx = n.ids.map(function (id) { return colIndexOfCid(m, id); }).filter(function (i) { return i >= 0; });
      if (!idx.length) return { t: 'referr' };
      const c1 = Math.min.apply(null, idx), c2 = Math.max.apply(null, idx);
      if (n.kind === 'cols') return { t: 'ref', sheet: null, kind: 'cols', r1: 0, r2: OX.MAX_ROWS - 1, c1: c1, c2: c1, a: n.a };
      return { t: 'ref', sheet: null, kind: c1 === c2 ? 'cell' : 'range', r1: 1, r2: 1, c1: c1, c2: c2, a: n.a };
    });
    return '=' + OX.Formula.toString(ast);
  }

  // Numeric fast path helpers (mirror OX.binaryOp; NaN means "fall back to the general evaluator"). Every
  // operation gives NaN for a non-finite result, so an intermediate infinity or NaN never reaches a later
  // operation (=1/(A2/0) used to give 0 here where the general evaluator gives #DIV/0!).
  const fin = function (r) { return r - r === 0 ? r : NaN; };
  const FH = {
    add: function (x, y) { const r = x + y; if (r !== 0 && Math.abs(r) < Math.max(Math.abs(x), Math.abs(y)) * 1e-15) return 0; return fin(r); },
    sub: function (x, y) { const r = x - y; if (r !== 0 && Math.abs(r) < Math.max(Math.abs(x), Math.abs(y)) * 1e-15) return 0; return fin(r); },
    mul: function (x, y) { return fin(x * y); },
    div: function (x, y) { return fin(x / y); },
    pow: function (x, y) { if (x !== x || y !== y) return NaN; if (x === 0 && y <= 0) return NaN; if (x < 0 && Math.floor(y) !== y) return NaN; return fin(Math.pow(x, y)); },
    eq: function (a, b) { return a === b || OX.round15(a) === OX.round15(b); },
    fin: function (a, b) { return a - a === 0 && b - b === 0; },
    cmp: function (op, a, b) {
      if (!(a - a === 0 && b - b === 0)) return NaN;
      const e = a === b || OX.round15(a) === OX.round15(b);
      switch (op) {
        case 0: return e; case 1: return !e; case 2: return !e && a < b; case 3: return !e && a > b; case 4: return e || a < b; case 5: return e || a > b;
      }
      return NaN;
    }
  };
  const CMP_OPS = { '=': 0, '<>': 1, '<': 2, '>': 3, '<=': 4, '>=': 5 };
  function compileFast(ast) {
    function gen(n) {
      switch (n.t) {
        case 'num': return '(' + String(n.v) + ')';
        case 'ref': return n.kind === 'cell' && n.c1 === n.c2 ? 'v[' + n.c1 + ']' : null;
        case 'paren': { const a = gen(n.a); return a && '(' + a + ')'; }
        case 'un': { const a = gen(n.a); return a && (n.op === '-' ? '(-' + a + ')' : a); }
        case 'pct': { const a = gen(n.a); return a && '(' + a + '/100)'; }
        case 'bin': {
          const a = gen(n.a), b = gen(n.b);
          if (!a || !b) return null;
          switch (n.op) {
            case '+': return 'H.add(' + a + ',' + b + ')';
            case '-': return 'H.sub(' + a + ',' + b + ')';
            case '*': return 'H.mul(' + a + ',' + b + ')';
            case '/': return 'H.div(' + a + ',' + b + ')';
            case '^': return 'H.pow(' + a + ',' + b + ')';
          }
          return null;
        }
      }
      return null;
    }
    let top = ast;
    while (top.t === 'paren') top = top.a;
    let body;
    if (top.t === 'bin' && CMP_OPS[top.op] !== undefined) {
      const a = gen(top.a), b = gen(top.b);
      if (!a || !b) return null;
      body = 'H.cmp(' + CMP_OPS[top.op] + ',' + a + ',' + b + ')';
    } else {
      body = gen(top);
      if (!body) return null;
    }
    try { return new Function('v', 'H', 'return ' + body + ';'); } catch (e) { return null; }
  }

  /** Compute one whole-column aggregate (SUM(C:C), COUNTIF(C:C,"x"), ...) into a literal node. */
  async function wholeAgg(ctx, T, n, bitsP) {
    const m = T.meta;
    const name = n.name;
    const colOf = function (x) { const i = colIndexOfCid(m, x.ids[0]); return i < 0 ? null : m.cols[i]; };
    const constVal = function (x) {
      const ast = mapStored(x, function () { return undefined; });
      rowVals = [];
      const v = evalWB.eval(ast, { wb: evalWB, sheet: evalSheet, row: 1, col: 0 });
      return OX.finalizeValue(evalWB, v, false);
    };
    // a wrong argument count is #VALUE!, as everywhere else (COUNTIF(C:C) used to fail the whole operation)
    const def = OX.Functions[name];
    if (n.args.length < def.min || (def.max !== undefined && n.args.length > def.max)) return { t: 'err', v: '#VALUE!' };
    const bits = await bitsP();
    const P = m.physRows;
    const scanVals = async function (c, fn) {
      const cf = colFiles(T, c);
      await scanCol(ctx, cf, P, function (p0, k, tags, vals) {
        for (let i = 0; i < k; i++) {
          const p = p0 + i;
          if (bits && !(bits[p >>> 3] & (1 << (p & 7)))) continue;
          fn(tags[i], vals[i], cf, p);
        }
      });
    };
    try {
      if (name === 'COUNTIF' || name === 'SUMIF' || name === 'AVERAGEIF') {
        const rc = n.args[0].t === 'ref' && n.args[0].kind === 'cols' ? colOf(n.args[0]) : null;
        if (!rc) return { t: 'err', v: '#REF!' };
        const crit = constVal(n.args[1]);
        const pred = OX.FH.criteria(crit);
        if (name === 'COUNTIF') {
          let cnt = 0;
          await scanVals(rc, function (tag, v, cf) { if (pred(jsValue(cf, tag, v))) cnt++; });
          return { t: 'num', v: cnt };
        }
        const sc = n.args[2] && n.args[2].t === 'ref' && n.args[2].kind === 'cols' ? colOf(n.args[2]) : rc;
        if (!sc) return { t: 'err', v: '#REF!' };
        // two-column scan: collect matches of the criteria column, then sum the target column
        const match = bitsNew(P, false);
        await scanVals(rc, function (tag, v, cf, p) { if (pred(jsValue(cf, tag, v))) match[p >>> 3] |= 1 << (p & 7); });
        let s = 0, c = 0, err = null;
        await scanVals(sc, function (tag, v, cf, p) {
          if (!(match[p >>> 3] & (1 << (p & 7)))) return;
          if (tag === T_ERR && !err) err = ERRS[v];
          if (tag === T_NUM) { s += v; c++; }
        });
        if (err) return { t: 'err', v: err };
        if (name === 'AVERAGEIF') return c ? { t: 'num', v: s / c } : { t: 'err', v: '#DIV/0!' };
        return { t: 'num', v: s };
      }
      let s = 0, cnt = 0, cntA = 0, mn = Infinity, mx = -Infinity, err = null;
      for (const x of n.args) {
        if (x.t === 'ref' && x.kind === 'cols') {
          const c = colOf(x);
          if (!c) return { t: 'err', v: '#REF!' };
          await scanVals(c, function (tag, v) {
            if (tag === T_BLANK) return;
            cntA++;
            if (tag === T_NUM) { s += v; cnt++; if (v < mn) mn = v; if (v > mx) mx = v; } else if (tag === T_ERR && !err) err = ERRS[v];
          });
        } else {
          const v = constVal(x);
          if (v === null) continue;
          cntA++;
          if (v instanceof OX.FormulaError) { if (name !== 'COUNT' && name !== 'COUNTA' && !err) err = v.code; continue; }
          let num = null;
          if (typeof v === 'number') num = v; else if (typeof v === 'boolean') num = v ? 1 : 0; else if (typeof v === 'string') num = OX.parseNumberLike(v);
          if (num === null) { if (name !== 'COUNTA' && name !== 'COUNT') err = err || '#VALUE!'; continue; }
          s += num; cnt++; if (num < mn) mn = num; if (num > mx) mx = num;
        }
      }
      switch (name) {
        case 'COUNT': return { t: 'num', v: cnt };
        case 'COUNTA': return { t: 'num', v: cntA };
      }
      if (err) return { t: 'err', v: err };
      switch (name) {
        case 'SUM': return { t: 'num', v: s };
        case 'AVERAGE': return cnt ? { t: 'num', v: s / cnt } : { t: 'err', v: '#DIV/0!' };
        case 'MIN': return { t: 'num', v: cnt ? mn : 0 };
        case 'MAX': return { t: 'num', v: cnt ? mx : 0 };
      }
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      if (e instanceof OX.FormulaError) return { t: 'err', v: e.code };
      throw e;
    }
    return { t: 'err', v: '#VALUE!' };
  }

  /** Stored formula -> evaluation plan {ast, deps:[{c, cf}], fast} (virtual columns 0..nv-1 hold the row's inputs). */
  async function preparePlan(ctx, T, f) {
    const m = T.meta;
    const deps = [];
    let bitsCache;
    const bitsP = async function () {
      if (bitsCache === undefined) bitsCache = await displayBits(ctx, T, undefined, undefined, false);
      return bitsCache;
    };
    // first resolve whole-column aggregates
    const aggs = [];
    walkStored(f.ast, function (n) { if (n.t === 'fn' && AGG_FNS[n.name] && n.args.some(function (x) { return x.t === 'ref' && x.kind === 'cols'; })) aggs.push(n); });
    const aggVals = new Map();
    for (const n of aggs) aggVals.set(n, await wholeAgg(ctx, T, n, bitsP));
    const ast = mapStored(f.ast, function (n) {
      if (aggVals.has(n)) return aggVals.get(n);
      if (n.t !== 'ref') return undefined;
      const present = n.ids.filter(function (id) { return colIndexOfCid(m, id) >= 0; });
      if (!present.length || (n.kind === 'cell' && present.length !== n.ids.length)) return { t: 'referr' };
      const v0 = deps.length;
      present.forEach(function (id) { const c = m.cols[colIndexOfCid(m, id)]; deps.push({ c: c, cf: colFiles(T, c) }); });
      return { t: 'ref', sheet: null, kind: present.length === 1 ? 'cell' : 'range', r1: 1, r2: 1, c1: v0, c2: deps.length - 1, a: [false, false, false, false] };
    });
    return { ast: ast, deps: deps, fast: compileFast(ast) };
  }

  function evalGeneral(plan) {
    let v;
    try {
      v = evalWB.eval(plan.ast, { wb: evalWB, sheet: evalSheet, row: 1, col: plan.deps.length });
      v = OX.finalizeValue(evalWB, v, false);
      if (Array.isArray(v)) v = v.length && v[0].length ? v[0][0] : OX.Err.CALC;
    } catch (e) {
      if (e instanceof OX.FormulaError) v = e; else v = OX.Err.VALUE;
    }
    if (v === null || v === undefined) v = 0;
    return v;
  }

  /** Full evaluation of a formula column into fresh storage; returns {sid, cf, mask, heap}. */
  async function computeFull(ctx, T, col, prog) {
    const m = T.meta;
    const plan = await preparePlan(ctx, T, col.formula);
    const sid = m.nextSid++;
    const cf = await openColFiles(T, sid);
    cf.t.h.truncate(0); cf.t.size = 0; cf.v.h.truncate(0); cf.v.size = 0; cf.h.h.truncate(0); cf.h.size = 0;
    const tmpCol = { heap: 0, mask: 0 };
    const P = m.physRows;
    const nd = plan.deps.length;
    const dt = [], dv = [], du8 = [];
    for (let j = 0; j < nd; j++) { dt.push(new Uint8Array(PR)); const f = new Float64Array(PR); dv.push(f); du8.push(new Uint8Array(f.buffer)); }
    const ot = new Uint8Array(PR), ov = new Float64Array(PR);
    const fv = new Float64Array(Math.max(1, nd));
    const fast = plan.fast;
    // heap output buffered and written sequentially
    let hb = new Uint8Array(1 << 20), hn = 0, hstart = 0;
    const sdict = new Map();
    const putText = function (s) {
      const d = sdict.get(s);
      if (d !== undefined) return d;
      const bytes = enc.encode(s);
      const need = 4 + bytes.length;
      if (hn + need > hb.length) {
        if (hn) { writeRange(cf.h, hstart, hb.subarray(0, hn)); hstart += hn; hn = 0; }
        if (need > hb.length) hb = new Uint8Array(need * 2);
      }
      const off = hstart + hn;
      hb[hn] = bytes.length & 255; hb[hn + 1] = (bytes.length >>> 8) & 255; hb[hn + 2] = (bytes.length >>> 16) & 255; hb[hn + 3] = (bytes.length >>> 24) & 255;
      hb.set(bytes, hn + 4); hn += need;
      if (bytes.length <= 64) { if (sdict.size > 65536) sdict.clear(); sdict.set(s, off); }
      return off;
    };
    let mask = 0;
    rowVals = new Array(nd);
    try {
      for (let p0 = 0; p0 < P; p0 += PR) {
        const n = Math.min(PR, P - p0);
        for (let j = 0; j < nd; j++) { readRange(plan.deps[j].cf.t, p0, n, dt[j]); readRange(plan.deps[j].cf.v, p0, n, du8[j]); }
        for (let i = 0; i < n; i++) {
          if (fast) {
            let ok = true;
            for (let j = 0; j < nd; j++) { if (dt[j][i] !== T_NUM) { ok = false; break; } fv[j] = dv[j][i]; }
            if (ok) {
              const r = fast(fv, FH);
              if (r === true || r === false) { ot[i] = T_BOOL; ov[i] = r ? 1 : 0; mask |= 8; continue; }
              if (r - r === 0) { ot[i] = T_NUM; ov[i] = r === 0 ? 0 : r; mask |= 2; continue; }
            }
          }
          for (let j = 0; j < nd; j++) rowVals[j] = jsValue(plan.deps[j].cf, dt[j][i], dv[j][i]);
          const v = evalGeneral(plan);
          // negative zero is stored as 0, as encodeValue (row-by-row recomputes) and the fast path store it
          if (typeof v === 'number') { if (isFinite(v)) { ot[i] = T_NUM; ov[i] = v === 0 ? 0 : v; mask |= 2; } else { ot[i] = T_ERR; ov[i] = 5; mask |= 16; } }
          else if (typeof v === 'string') { ot[i] = T_TEXT; ov[i] = putText(v); mask |= 4; }
          else if (typeof v === 'boolean') { ot[i] = T_BOOL; ov[i] = v ? 1 : 0; mask |= 8; }
          else if (v instanceof OX.FormulaError) { const k = ERRS.indexOf(v.code); ot[i] = T_ERR; ov[i] = k < 0 ? 2 : k; mask |= 16; }
          else { ot[i] = T_ERR; ov[i] = 2; mask |= 16; }
        }
        writeRange(cf.t, p0, ot.subarray(0, n));
        writeRange(cf.v, p0, new Uint8Array(ov.buffer, 0, n * 8));
        ot.fill(0); ov.fill(0);
        await ctx.tick(prog ? function () { return prog(p0 + n); } : null);
      }
      if (hn) { writeRange(cf.h, hstart, hb.subarray(0, hn)); hstart += hn; }
    } catch (e) {
      await removeColFiles(T, sid);
      throw e;
    }
    tmpCol.heap = hstart; tmpCol.mask = mask;
    return { sid: sid, cf: cf, mask: mask, heap: hstart };
  }

  /** Recompute a formula column for some physical rows in place (through the cache). */
  async function computeRows(ctx, T, col, physList) {
    const plan = await preparePlan(ctx, T, col.formula);
    const cf = colFiles(T, col);
    const nd = plan.deps.length;
    const fv = new Float64Array(Math.max(1, nd));
    rowVals = new Array(nd);
    for (let k = 0; k < physList.length; k++) {
      const p = physList[k];
      let done = false;
      if (plan.fast) {
        let ok = true;
        for (let j = 0; j < nd; j++) { const d = plan.deps[j].cf; if (tagAt(d.t, p) !== T_NUM) { ok = false; break; } fv[j] = f64At(d.v, p); }
        if (ok) {
          const r = plan.fast(fv, FH);
          if (r === true || r === false) { setTag(cf.t, p, T_BOOL); setF64(cf.v, p, r ? 1 : 0); col.mask |= 8; done = true; }
          else if (r - r === 0) { setTag(cf.t, p, T_NUM); setF64(cf.v, p, r === 0 ? 0 : r); col.mask |= 2; done = true; }
        }
      }
      if (!done) {
        for (let j = 0; j < nd; j++) { const d = plan.deps[j].cf; const tag = tagAt(d.t, p); rowVals[j] = jsValue(d, tag, f64At(d.v, p)); }
        const v = evalGeneral(plan);
        const ev = v === '' ? [T_TEXT, appendText(cf, col, '')] : encodeValue(cf, col, v);
        setTag(cf.t, p, ev[0]); setF64(cf.v, p, ev[1]);
        if (ev[0] !== T_BLANK) col.mask |= 1 << ev[0];
      }
      if ((k & 4095) === 4095) await ctx.tick();
    }
  }

  /** Formula columns in dependency order. */
  function formulaOrder(T) {
    const m = T.meta;
    const fcols = m.cols.filter(function (c) { return c.formula; });
    const byCid = new Map(fcols.map(function (c) { return [c.cid, c]; }));
    const out = [], state = new Map();
    function visit(c) {
      const s = state.get(c.cid);
      if (s === 2) return;
      if (s === 1) return;   // cycle (rejected at definition time)
      state.set(c.cid, 1);
      const d = formulaDeps(c.formula);
      d.row.forEach(function (id) { const x = byCid.get(id); if (x) visit(x); });
      d.agg.forEach(function (id) { const x = byCid.get(id); if (x) visit(x); });
      state.set(c.cid, 2);
      out.push(c);
    }
    fcols.forEach(visit);
    return out;
  }

  /** After cells of `changed` columns changed (rows = physList, or all rows when null), recompute
   * dependent formula columns. Full recomputes go to fresh storage and are committed together. */
  async function recalcDependents(ctx, T, changed, physList, allRows, o) {
    o = o || {};
    const order = formulaOrder(T);
    const partial = new Set(), full = new Set(), aggOnly = new Set();
    changed.forEach(function (cid) { (o.aggOnly ? aggOnly : allRows ? full : partial).add(cid); });
    const pend = [];
    T.pending = new Map(o.pending || []);
    if (o.skipCid !== undefined) full.add(o.skipCid);
    try {
      for (const c of order) {
        if (c.cid === o.skipCid) continue;
        const d = formulaDeps(c.formula);
        let needFull = false, needPart = !!(o.everyRow && physList);
        d.row.forEach(function (id) { if (full.has(id)) needFull = true; else if (partial.has(id)) needPart = true; });
        d.agg.forEach(function (id) { if (full.has(id) || partial.has(id) || aggOnly.has(id)) needFull = true; });
        if (needFull) {
          const r = await computeFull(ctx, T, c, function (d2) { return { phase: 'formula', column: c.name, done: d2, total: T.meta.physRows }; });
          T.pending.set(c.cid, r.cf);
          pend.push({ c: c, r: r });
          full.add(c.cid);
        } else if (needPart) {
          await computeRows(ctx, T, c, physList);
          partial.add(c.cid);
        }
      }
    } catch (e) {
      for (const p of pend) await removeColFiles(T, p.r.sid);
      T.pending = null;
      throw e;
    }
    T.pending = null;
    const old = [];
    pend.forEach(function (p) { old.push(p.c.sid); p.c.sid = p.r.sid; p.c.mask = p.r.mask; p.c.heap = p.r.heap; });
    return old;   // caller removes old storage after writing meta
  }

  function dependsOn(T, cid, target, seen) {
    const m = T.meta;
    const c = m.cols[colIndexOfCid(m, cid)];
    if (!c || !c.formula) return false;
    seen = seen || new Set();
    if (seen.has(cid)) return false;
    seen.add(cid);
    const d = formulaDeps(c.formula);
    for (const id of d.row) { if (id === target || dependsOn(T, id, target, seen)) return true; }
    for (const id of d.agg) { if (id === target || dependsOn(T, id, target, seen)) return true; }
    return false;
  }

  async function opSetColumnFormula(ctx, T, a) {
    const m = T.meta;
    const col = colAt(T, a.col);
    if (a.formula === null || a.formula === undefined || a.formula === '') {
      col.formula = null;
      await writeMeta(T);
      return info(T);
    }
    let ast;
    try { ast = OX.Formula.parse(String(a.formula)); } catch (e) { throw userErr('There is a problem with this formula: ' + (e.message || e)); }
    const stored = { ast: toStored(T, ast, col.cid) };
    const d = formulaDeps(stored);
    for (const id of d.row) if (dependsOn(T, id, col.cid)) throw userErr('This formula would create a circular reference between calculated columns.');
    for (const id of d.agg) if (dependsOn(T, id, col.cid)) throw userErr('This formula would create a circular reference between calculated columns.');
    const prevFormula = col.formula;
    col.formula = stored;
    let r;
    let oldDeps;
    try {
      r = await computeFull(ctx, T, col, function (done) { return { phase: 'formula', column: col.name, done: done, total: m.physRows }; });
      // dependents read the new values through T.pending
      oldDeps = await recalcDependents(ctx, T, new Set([col.cid]), null, true, { skipCid: col.cid, pending: [[col.cid, r.cf]] });
    } catch (e) {
      col.formula = prevFormula;
      if (r) await removeColFiles(T, r.sid);
      T.pending = null;
      throw e;
    }
    const oldSid = col.sid;
    col.sid = r.sid; col.mask = r.mask; col.heap = r.heap;
    await writeMeta(T);
    await removeColFiles(T, oldSid);
    for (const s of oldDeps) await removeColFiles(T, s);
    return info(T);
  }

  // ---------------------------------------------------------------------------------------------
  // Column structure / props
  // ---------------------------------------------------------------------------------------------
  async function opSetColumnProps(ctx, T, a) {
    const c = colAt(T, a.col);
    const p = a.props || {};
    if ('name' in p) c.name = String(p.name);
    if ('nf' in p) c.nf = p.nf || null;
    if ('width' in p) c.width = p.width;
    if ('style' in p) c.style = p.style || null;
    await writeMeta(T);
    return info(T);
  }
  async function opAddColumn(ctx, T, a) {
    const m = T.meta;
    const c = newCol(m, a.name || ('Column' + (m.cols.length + 1)));
    await openColFiles(T, c.sid);
    const at = a.at === undefined || a.at === null ? m.cols.length : Math.max(0, Math.min(m.cols.length, a.at));
    m.cols.splice(at, 0, c);
    await writeMeta(T);
    return info(T);
  }
  async function opDeleteColumns(ctx, T, a) {
    const m = T.meta;
    const c0 = Math.max(0, a.c0), c1 = Math.min(m.cols.length - 1, a.c1 === undefined ? a.c0 : a.c1);
    if (c1 < c0) return info(T);
    const gone = m.cols.slice(c0, c1 + 1);
    const goneIds = new Set(gone.map(function (c) { return c.cid; }));
    const saved = m.cols.slice();
    m.cols.splice(c0, c1 - c0 + 1);
    let old;
    try { old = await recalcDependents(ctx, T, goneIds, null, true); } catch (e) { m.cols = saved; throw e; }
    let oldView = null;
    if (m.filters) {
      let changedF = false;
      goneIds.forEach(function (id) { if (m.filters[id]) { delete m.filters[id]; changedF = true; } });
      if (!Object.keys(m.filters).length) m.filters = null;
      if (changedF) {
        oldView = m.view;
        const v = m.filters ? await buildView(ctx, T, m.filters) : null;
        m.view = v ? v.name : null; m.viewRows = v ? v.count : 0;
      }
    }
    if (m.sort) { m.sort = m.sort.filter(function (k) { return !goneIds.has(k.cid); }); if (!m.sort.length) m.sort = null; }
    await writeMeta(T);
    for (const c of gone) await removeColFiles(T, c.sid);
    for (const s of old) await removeColFiles(T, s);
    if (oldView) await removeFile(T, oldView);
    return info(T);
  }

  // ---------------------------------------------------------------------------------------------
  // Row structure
  // ---------------------------------------------------------------------------------------------
  /** Copy u32 file entries [i0, i0+n) from src (or identity when src null) to dst at d0. */
  async function copyU32(ctx, src, i0, n, dst, d0) {
    const buf = new Uint32Array(PR), u8 = new Uint8Array(buf.buffer);
    for (let k = 0; k < n; k += PR) {
      const c = Math.min(PR, n - k);
      if (src) readRange(src, i0 + k, c, u8); else for (let q = 0; q < c; q++) buf[q] = i0 + k + q;
      writeRange(dst, d0 + k, new Uint8Array(buf.buffer, 0, c * 4));
      await ctx.tick();
    }
  }
  async function findInU32(ctx, f, n, value) {
    if (!f) return value < n ? value : -1;
    const buf = new Uint32Array(PR), u8 = new Uint8Array(buf.buffer);
    for (let i = 0; i < n; i += PR) {
      const c = Math.min(PR, n - i);
      readRange(f, i, c, u8);
      for (let k = 0; k < c; k++) if (buf[k] === value) return i + k;
      await ctx.tick();
    }
    return -1;
  }

  async function opInsertRows(ctx, T, a) {
    const m = T.meta;
    const n = Math.max(0, a.n | 0);
    if (!n) return info(T);
    const total = displayRows(m);
    const row = Math.max(0, Math.min(total, a.row | 0));
    const newPhys0 = m.physRows;
    const oldOrder = m.order, oldView = m.view;
    const created = [];
    let orderName = m.order, viewName = m.view;
    try {
      if (!m.order && !m.view && row === m.totalRows && m.physRows === m.totalRows) {
        // append to identity order: nothing to rewrite
      } else {
        // position in order
        let opos;
        if (m.view) {
          if (row < m.viewRows) opos = await findInU32(ctx, m.order ? T.files.get(m.order) : null, m.totalRows, u32At(T.files.get(m.view), row));
          else opos = m.totalRows;
        } else opos = row;
        orderName = 'order.' + (m.gen++) + '.u32';
        const of = await tfile(T, orderName, 4); of.h.truncate(0); of.size = 0;
        created.push(orderName);
        const src = m.order ? T.files.get(m.order) : null;
        await copyU32(ctx, src, 0, opos, of, 0);
        await copyU32(ctx, null, newPhys0, n, of, opos);
        await copyU32(ctx, src, opos, m.totalRows - opos, of, opos + n);
        if (m.view) {
          viewName = 'view.' + (m.gen++) + '.u32';
          const vf = await tfile(T, viewName, 4); vf.h.truncate(0); vf.size = 0;
          created.push(viewName);
          const vs = T.files.get(m.view);
          await copyU32(ctx, vs, 0, row, vf, 0);
          await copyU32(ctx, null, newPhys0, n, vf, row);
          await copyU32(ctx, vs, row, m.viewRows - row, vf, row + n);
        }
      }
    } catch (e) {
      for (const f of created) await removeFile(T, f);
      throw e;
    }
    // new physical rows are blank (files read as zero beyond their end; make sure stale bytes can't exist)
    const P0 = m.physRows;
    m.physRows += n; m.totalRows += n;
    if (m.view) m.viewRows += n;
    m.order = orderName === oldOrder ? m.order : orderName;
    m.view = viewName;
    for (const c of m.cols) {
      const cf = T.cf.get(c.sid);
      if (cf.t.size > P0) { uncache(cf.t, P0, P0 + n); cf.t.h.truncate(P0); cf.t.size = P0; }
      if (cf.v.size > P0 * 8) { uncache(cf.v, P0, P0 + n); cf.v.h.truncate(P0 * 8); cf.v.size = P0 * 8; }
    }
    // formula columns: evaluate the new rows
    const phys = new Uint32Array(n);
    for (let i = 0; i < n; i++) phys[i] = newPhys0 + i;
    const dataCids = new Set(m.cols.filter(function (c) { return !c.formula; }).map(function (c) { return c.cid; }));
    const oldSids = await recalcDependents(new Ctx(-1), T, dataCids, phys, false, { everyRow: true });
    await writeMeta(T);
    if (oldOrder && oldOrder !== m.order) await removeFile(T, oldOrder);
    if (oldView && oldView !== m.view) await removeFile(T, oldView);
    for (const s of oldSids) await removeColFiles(T, s);
    return info(T);
  }

  async function opDeleteRows(ctx, T, a) {
    const m = T.meta;
    const total = displayRows(m);
    const row = Math.max(0, a.row | 0);
    const n = Math.min(Math.max(0, a.n | 0), total - row);
    if (n <= 0) return info(T);
    const oldOrder = m.order, oldView = m.view;
    const created = [];
    let orderName, viewName = null, viewRows = 0;
    try {
      orderName = 'order.' + (m.gen++) + '.u32';
      const of = await tfile(T, orderName, 4); of.h.truncate(0); of.size = 0;
      created.push(orderName);
      const src = m.order ? T.files.get(m.order) : null;
      if (!m.view) {
        await copyU32(ctx, src, 0, row, of, 0);
        await copyU32(ctx, src, row + n, m.totalRows - row - n, of, row);
      } else {
        const vs = T.files.get(m.view);
        const del = bitsNew(m.physRows, false);
        const buf = new Uint32Array(PR), u8 = new Uint8Array(buf.buffer);
        for (let i = row; i < row + n; i += PR) {
          const c = Math.min(PR, row + n - i);
          readRange(vs, i, c, u8);
          for (let k = 0; k < c; k++) del[buf[k] >>> 3] |= 1 << (buf[k] & 7);
        }
        const ob = new Uint32Array(PR);
        let on = 0, w = 0;
        for (let i = 0; i < m.totalRows; i += PR) {
          const c = Math.min(PR, m.totalRows - i);
          if (src) readRange(src, i, c, u8); else for (let k = 0; k < c; k++) buf[k] = i + k;
          for (let k = 0; k < c; k++) {
            const p = buf[k];
            if (del[p >>> 3] & (1 << (p & 7))) continue;
            ob[on++] = p;
            if (on === PR) { writeRange(of, w, new Uint8Array(ob.buffer)); w += on; on = 0; }
          }
          await ctx.tick();
        }
        if (on) writeRange(of, w, new Uint8Array(ob.buffer, 0, on * 4));
        viewName = 'view.' + (m.gen++) + '.u32';
        const vf = await tfile(T, viewName, 4); vf.h.truncate(0); vf.size = 0;
        created.push(viewName);
        await copyU32(ctx, vs, 0, row, vf, 0);
        await copyU32(ctx, vs, row + n, m.viewRows - row - n, vf, row);
        viewRows = m.viewRows - n;
      }
    } catch (e) {
      for (const f of created) await removeFile(T, f);
      throw e;
    }
    m.order = orderName;
    m.totalRows -= n;
    if (m.view) { m.view = viewName; m.viewRows = viewRows; }
    // whole-column aggregates change when rows disappear
    const aggCols = formulaOrder(T).filter(function (c) { return formulaDeps(c.formula).agg.size > 0; });
    let oldSids = [];
    if (aggCols.length) {
      const base = new Set(m.cols.filter(function (c) { return !c.formula; }).map(function (c) { return c.cid; }));
      oldSids = await recalcDependents(new Ctx(-1), T, base, null, true, { aggOnly: true });
    }
    await writeMeta(T);
    if (oldOrder) await removeFile(T, oldOrder);
    if (oldView) await removeFile(T, oldView);
    for (const s of oldSids) await removeColFiles(T, s);
    return info(T);
  }

  // ---------------------------------------------------------------------------------------------
  // find / replaceAll
  // ---------------------------------------------------------------------------------------------
  function makeMatcher(text, opts) {
    const mc = !!opts.matchCase, whole = !!opts.wholeCell;
    const needle = mc ? String(text) : String(text).toLowerCase();
    const wild = OX.FH && OX.FH.hasWildcard(needle);
    let re = null;
    if (wild) {
      const r = OX.FH.wildcardToRegex(needle).source.slice(1, -1);
      re = new RegExp(whole ? '^' + r + '$' : r, mc ? '' : 'i');
    }
    return function (s) {
      if (re) return re.test(s);
      if (!mc) s = s.toLowerCase();
      return whole ? s === needle : s.indexOf(needle) >= 0;
    };
  }

  async function opFind(ctx, T, a) {
    const m = T.meta;
    const opts = a.opts || {};
    const total = displayRows(m), ncols = m.cols.length;
    if (!total || !ncols || a.text === '' || a.text == null) return null;
    const match = makeMatcher(a.text, opts);
    const back = !!opts.backwards;
    const cfs = m.cols.map(function (c) { return colFiles(T, c); });
    const dns = m.cols.map(function (c) { return dispNumFn(c.nf); });
    const tmemo = m.cols.map(function () { return new Map(); });
    const fr = opts.fromRow === undefined ? (back ? total - 1 : 0) : Math.max(0, Math.min(total - 1, opts.fromRow));
    const fc = opts.fromCol === undefined ? (back ? ncols : -1) : opts.fromCol;
    const B = 4096;
    const test = function (p, j) {
      const cf = cfs[j];
      const tag = tagAt(cf.t, p);
      if (tag === T_BLANK) return false;
      const v = f64At(cf.v, p);
      if (tag === T_TEXT) {
        let r = tmemo[j].get(v);
        if (r === undefined) { r = match(textOf(cf, v)); if (tmemo[j].size > 100000) tmemo[j].clear(); tmemo[j].set(v, r); }
        return r;
      }
      return match(displayText(cf, dns[j], tag, v));
    };
    // iterate rows starting at fr (wrapping), cells after/before fc on the first row, and the first row again at the end
    const phys = new Uint32Array(B);
    let scanned = 0;
    for (let pass = 0; pass <= total; pass += B) {
      const cnt = Math.min(B, total + 1 - pass);
      // rows in this block, in search order
      for (let k = 0; k < cnt; k++) {
        const step = pass + k;
        const r = back ? ((fr - step) % total + total) % total : (fr + step) % total;
        const p = physOf(T, r);
        if (back) {
          const startC = step === 0 ? Math.min(ncols - 1, fc - 1) : ncols - 1;
          const endC = step === total ? fc : 0;
          for (let j = startC; j >= endC; j--) if (test(p, j)) return { row: r, col: j };
        } else {
          const startC = step === 0 ? fc + 1 : 0;
          const endC = step === total ? fc : ncols - 1;
          for (let j = Math.max(0, startC); j <= endC; j++) if (test(p, j)) return { row: r, col: j };
        }
      }
      scanned += cnt;
      await ctx.tick({ phase: 'find', done: scanned, total: total });
    }
    void phys;
    return null;
  }

  function inputText(cf, tag, v) {
    switch (tag) {
      case T_NUM: return OX.numToString(v);
      case T_TEXT: return textOf(cf, v);
      case T_BOOL: return v ? 'TRUE' : 'FALSE';
      case T_ERR: return ERRS[v] || '#VALUE!';
    }
    return '';
  }

  async function opReplaceAll(ctx, T, a) {
    const m = T.meta;
    const opts = a.opts || {};
    if (a.text === '' || a.text == null) return 0;
    const match = makeMatcher(a.text, opts);
    const mc = !!opts.matchCase, whole = !!opts.wholeCell;
    const repl = String(a.repl == null ? '' : a.repl);
    const re = new RegExp(OX.FH && OX.FH.hasWildcard(String(a.text)) ? OX.FH.wildcardToRegex(String(a.text)).source.slice(1, -1) : String(a.text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), mc ? 'g' : 'gi');
    const bits = await displayBits(ctx, T, undefined, undefined, true);
    // phase 1: find matching cells (cancellable, no changes)
    const hits = [];
    let count = 0;
    const dataCols = m.cols.filter(function (c) { return !c.formula; });
    for (const c of dataCols) {
      const cf = colFiles(T, c);
      let list = new Uint32Array(1024), ln = 0;
      const tmemo = new Map();
      await scanCol(ctx, cf, m.physRows, function (p0, n, tags, vals) {
        for (let i = 0; i < n; i++) {
          const tag = tags[i];
          if (tag === T_BLANK) continue;
          const p = p0 + i;
          if (bits && !(bits[p >>> 3] & (1 << (p & 7)))) continue;
          let r;
          if (tag === T_TEXT) {
            r = tmemo.get(vals[i]);
            if (r === undefined) { r = match(textOf(cf, vals[i])); if (tmemo.size > 100000) tmemo.clear(); tmemo.set(vals[i], r); }
          } else r = match(inputText(cf, tag, vals[i]));
          if (r) { if (ln === list.length) { const nl = new Uint32Array(ln * 2); nl.set(list); list = nl; } list[ln++] = p; }
        }
      }, function (d) { return { phase: 'replace', column: c.name, done: d, total: m.physRows }; });
      if (ln) { hits.push({ c: c, cf: cf, list: list.subarray(0, ln) }); count += ln; }
    }
    if (!count) return 0;
    // phase 2: apply (not cancellable)
    const changed = new Set();
    const touched = [];
    for (const h of hits) {
      for (let k = 0; k < h.list.length; k++) {
        const p = h.list[k];
        const tag = tagAt(h.cf.t, p);
        const old = inputText(h.cf, tag, f64At(h.cf.v, p));
        const nt = whole ? repl : old.replace(re, function () { return repl; });
        const pi = OX.NumFmt.parseInput(nt);
        const val = pi.formula ? nt : pi.value;
        const ev = encodeValue(h.cf, h.c, val);
        setTag(h.cf.t, p, ev[0]); setF64(h.cf.v, p, ev[1]);
        if (ev[0] !== T_BLANK) h.c.mask |= 1 << ev[0];
        touched.push(p);
      }
      changed.add(h.c.cid);
    }
    const ctx2 = new Ctx(-1);
    const old = await recalcDependents(ctx2, T, changed, Uint32Array.from(touched), false);
    await writeMeta(T);
    for (const s of old) await removeColFiles(T, s);
    return count;
  }

  // ---------------------------------------------------------------------------------------------
  // CSV export
  // ---------------------------------------------------------------------------------------------
  async function opExportCSV(ctx, T, a) {
    const m = T.meta;
    const opts = a.opts || {};
    const delim = opts.delimiter || ',';
    const total = displayRows(m);
    const row0 = Math.max(0, opts.row0 || 0);
    const limit = opts.limit === undefined || opts.limit === null ? total : opts.limit;
    const row1 = Math.min(total, row0 + limit);
    const stream = !!a.stream;
    const cols = m.cols;
    const cfs = cols.map(function (c) { return colFiles(T, c); });
    const dns = cols.map(function (c) { return dispNumFn(c.nf); });
    const needQ = new RegExp('[' + delim.replace(/[\]\\^-]/g, '\\$&') + '"\\r\\n]');
    const q = function (s) { return needQ.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const tq = cols.map(function () { return new Map(); });
    const parts = [];
    let blob = null, blobParts = [], blobBytes = 0, inflight = 0, written = 0;
    const emit = async function (str) {
      const bytes = enc.encode(str);
      written += bytes.length;
      if (stream) {
        inflight++;
        post({ id: ctx.id, chunk: bytes.buffer }, [bytes.buffer]);
        while (inflight >= 4) {
          await new Promise(function (r) { ackWaiters.set(ctx.id, function () { inflight--; r(); }); });
          ctx.check();
        }
      } else {
        blobParts.push(bytes);
        blobBytes += bytes.length;
        if (blobBytes > 64 * 1048576) { blob = new Blob(blob ? [blob].concat(blobParts) : blobParts); blobParts = []; blobBytes = 0; }
      }
    };
    let line = cols.map(function (c) { return q(c.name); }).join(delim) + '\r\n';
    if (opts.bom) line = '﻿' + line;
    parts.push(line);
    let plen = line.length;
    const B = 262144;
    const phys = new Uint32Array(B);
    const ncols = cols.length;
    const rowCells = new Array(ncols);
    for (let r = row0; r < row1; r += B) {
      const n = Math.min(B, row1 - r);
      mapRows(T, r, n, phys);
      const ord = orderByPhys(phys, n);
      const g = cfs.map(function (cf) { return gather(cf, phys, n, ord, true); });
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < ncols; j++) {
          const gj = g[j];
          const tag = gj.t[i];
          let s;
          if (tag === T_BLANK) s = '';
          else {
            const v = gj.v[i];
            if (tag === T_TEXT) {
              s = tq[j].get(v);
              if (s === undefined) { s = q(gj.s[i]); if (tq[j].size > 65536) tq[j].clear(); tq[j].set(v, s); }
            } else if (tag === T_NUM) s = dns[j](v);
            else s = q(displayText(cfs[j], dns[j], tag, v));
          }
          rowCells[j] = s;
        }
        const ln = rowCells.join(delim) + '\r\n';
        parts.push(ln);
        plen += ln.length;
        if (plen > 2000000) { await emit(parts.join('')); parts.length = 0; plen = 0; }
        if ((i & 16383) === 16383) await ctx.tick({ phase: 'export', done: r + i - row0, total: row1 - row0 });
      }
      await ctx.tick({ phase: 'export', done: r + n - row0, total: row1 - row0 });
    }
    if (parts.length) await emit(parts.join(''));
    if (stream) {
      while (inflight > 0) { await new Promise(function (r) { ackWaiters.set(ctx.id, function () { inflight--; r(); }); }); }
      return { bytes: written, rows: row1 - row0 };
    }
    return new Blob(blob ? [blob].concat(blobParts) : blobParts, { type: 'text/csv' });
  }

  // ---------------------------------------------------------------------------------------------
  // compact
  // ---------------------------------------------------------------------------------------------
  async function opCompact(ctx, T, a) {
    const m = T.meta;
    const n = m.totalRows;
    const of = m.order ? T.files.get(m.order) : null;
    const created = [];
    const B = PR;
    const ord = new Uint32Array(B), ou8 = new Uint8Array(ord.buffer);
    const results = [];
    try {
      for (let ci = 0; ci < m.cols.length; ci++) {
        const c = m.cols[ci];
        const src = colFiles(T, c);
        const sid = m.nextSid++;
        const cf = await openColFiles(T, sid);
        created.push(sid);
        cf.t.h.truncate(0); cf.t.size = 0; cf.v.h.truncate(0); cf.v.size = 0; cf.h.h.truncate(0); cf.h.size = 0;
        const tmp = { heap: 0, mask: 0 };
        const ot = new Uint8Array(B), ov = new Float64Array(B);
        let hb = new Uint8Array(1 << 20), hn = 0, hstart = 0;
        const sdict = new Map();
        for (let r = 0; r < n; r += B) {
          const k = Math.min(B, n - r);
          if (of) readRange(of, r, k, ou8); else for (let i = 0; i < k; i++) ord[i] = r + i;
          const g = gather(src, ord, k, orderByPhys(ord, k), true);
          for (let i = 0; i < k; i++) {
            const tag = g.t[i];
            ot[i] = tag;
            if (tag === T_BLANK) { ov[i] = 0; continue; }
            let v = g.v[i];
            tmp.mask |= 1 << tag;
            if (tag === T_TEXT) {
              const str = g.s[i];
              let nv = sdict.get(str);
              if (nv === undefined) {
                const bytes = enc.encode(str), len = bytes.length;
                if (hn + 4 + len > hb.length) {
                  if (hn) { writeRange(cf.h, hstart, hb.subarray(0, hn)); hstart += hn; hn = 0; }
                  if (4 + len > hb.length) hb = new Uint8Array((4 + len) * 2);
                }
                nv = hstart + hn;
                hb[hn] = len & 255; hb[hn + 1] = (len >>> 8) & 255; hb[hn + 2] = (len >>> 16) & 255; hb[hn + 3] = (len >>> 24) & 255;
                hb.set(bytes, hn + 4);
                hn += 4 + len;
                if (len <= 64) { if (sdict.size > 200000) sdict.clear(); sdict.set(str, nv); }
              }
              v = nv;
            }
            ov[i] = v;
          }
          writeRange(cf.t, r, ot.subarray(0, k));
          writeRange(cf.v, r, new Uint8Array(ov.buffer, 0, k * 8));
          await ctx.tick({ phase: 'compact', column: c.name, done: ci * n + r + k, total: n * m.cols.length });
        }
        if (hn) { writeRange(cf.h, hstart, hb.subarray(0, hn)); hstart += hn; }
        results.push({ c: c, sid: sid, heap: hstart, mask: tmp.mask });
      }
      // remap the view: entries of view are a subsequence of order -> their positions in order
      let viewName = null;
      if (m.view) {
        viewName = 'view.' + (m.gen++) + '.u32';
        const vf = await tfile(T, viewName, 4); vf.h.truncate(0); vf.size = 0;
        const vs = T.files.get(m.view);
        const vb = new Uint32Array(B), vu8 = new Uint8Array(vb.buffer), ob = new Uint32Array(B);
        let vi = 0, vn = 0, vbi = 0, on = 0, w = 0;
        const loadV = function () { vn = Math.min(B, m.viewRows - vi); if (vn > 0) readRange(vs, vi, vn, vu8); vbi = 0; };
        loadV();
        for (let r = 0; r < n && vn > 0; r += B) {
          const k = Math.min(B, n - r);
          if (of) readRange(of, r, k, ou8); else for (let i = 0; i < k; i++) ord[i] = r + i;
          for (let i = 0; i < k && vn > 0; i++) {
            if (ord[i] === vb[vbi]) {
              ob[on++] = r + i;
              if (on === B) { writeRange(vf, w, new Uint8Array(ob.buffer)); w += on; on = 0; }
              vbi++; vi++;
              if (vbi >= vn) loadV();
            }
          }
          await ctx.tick();
        }
        if (on) writeRange(vf, w, new Uint8Array(ob.buffer, 0, on * 4));
      }
      const oldSids = [], oldOrder = m.order, oldView = m.view;
      results.forEach(function (r) { oldSids.push(r.c.sid); r.c.sid = r.sid; r.c.heap = r.heap; r.c.mask = r.mask; });
      m.order = null;
      if (viewName) m.view = viewName;
      m.physRows = n;
      await writeMeta(T);
      for (const s of oldSids) await removeColFiles(T, s);
      if (oldOrder) await removeFile(T, oldOrder);
      if (oldView && viewName) await removeFile(T, oldView);
      return info(T);
    } catch (e) {
      for (const s of created) await removeColFiles(T, s);
      throw e;
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Init / listing / dispatch
  // ---------------------------------------------------------------------------------------------
  async function opInit(a) {
    if (!backend) {
      if (!(a && a.forceMemory)) {
        try { await opfsBackend.init(); backend = opfsBackend; } catch (e) { backend = null; }
      }
      if (!backend) { backend = memoryBackend; await backend.init(); }
      if (backend === opfsBackend) {
        const dirs = await backend.listDirs();
        for (const d of dirs) {
          const r = await readMeta(d);
          if (!r || !r.meta || r.meta.format !== 'opensheet-table') { await backend.removeDir(d); continue; }
          const T = new Table(r.meta);
          T.metaFile = r.h;
          tables.set(d, T);
        }
      }
    }
    if (a && a.cacheMB) cache.budget = a.cacheMB * 1048576;
    return { backend: backend.kind };
  }

  async function opListTables() {
    const out = [];
    for (const T of tables.values()) {
      await ensureOpen(T);
      out.push(info(T));
    }
    out.sort(function (x, y) { return x.name < y.name ? -1 : x.name > y.name ? 1 : 0; });
    return out;
  }

  function opStats() {
    let dirty = 0;
    cache.set.forEach(function (p) { if (p.dirty) dirty++; });
    return { cacheMB: cache.budget / 1048576, usedMB: Math.round(cache.used / 1048576), pages: cache.set.size, dirtyPages: dirty, hits: cache.hits, misses: cache.misses };
  }

  async function getTable(id) {
    const T = tables.get(id);
    if (!T) throw userErr('Table not found: ' + id);
    await ensureOpen(T);
    return T;
  }

  const TABLE_OPS = {
    setCells: opSetCells, sort: opSort, filter: opFilter, distinct: opDistinct, aggregate: opAggregate,
    setColumnFormula: opSetColumnFormula, setColumnProps: opSetColumnProps, addColumn: opAddColumn,
    deleteColumns: opDeleteColumns, insertRows: opInsertRows, deleteRows: opDeleteRows, find: opFind,
    replaceAll: opReplaceAll, exportCSV: opExportCSV, compact: opCompact
  };

  let queue = Promise.resolve();
  function reply(id, result, transfer) { post({ id: id, ok: true, result: result }, transfer); }
  function fail(id, e) {
    post({ id: id, ok: false, error: { name: (e && e.name) || 'Error', message: (e && e.message) || String(e) } });
  }

  async function run(msg) {
    const ctx = new Ctx(msg.id);
    const a = msg.args || {};
    switch (msg.op) {
      case 'importCSV': return opImportCSV(ctx, a);
      case 'createEmpty': return opCreateEmpty(ctx, a);
      case 'deleteTable': return opDeleteTable(ctx, a);
    }
    const fn = TABLE_OPS[msg.op];
    if (!fn) throw userErr('Unknown operation: ' + msg.op);
    const T = await getTable(a.table);
    return fn(ctx, T, a);
  }

  self.onmessage = function (e) {
    const msg = e.data;
    if (!msg) return;
    if (msg.op === 'cancel') {
      cancelled.add(msg.target);
      const w = ackWaiters.get(msg.target);
      if (w) { ackWaiters.delete(msg.target); w(); }
      return;
    }
    if (msg.op === 'ack') {
      const w = ackWaiters.get(msg.target);
      if (w) { ackWaiters.delete(msg.target); w(); }
      return;
    }
    const id = msg.id;
    // immediate (read-only / control) operations
    if (msg.op === 'init') { opInit(msg.args).then(function (r) { reply(id, r); }, function (er) { fail(id, er); }); return; }
    if (msg.op === 'config') {
      if (msg.args && msg.args.cacheMB) { cache.budget = Math.max(1, msg.args.cacheMB) * 1048576; evict(); }
      if (msg.args && msg.args.sortBudgetMB) sortBudget = msg.args.sortBudgetMB * 1048576;
      reply(id, opStats());
      return;
    }
    if (msg.op === 'stats') { reply(id, opStats()); return; }
    if (msg.op === 'getRows' || msg.op === 'info' || msg.op === 'listTables') {
      (async function () {
        if (msg.op === 'listTables') return { result: await opListTables() };
        const T = await getTable(msg.args.table);
        if (msg.op === 'info') return { result: info(T) };
        return opGetRows(T, msg.args);
      })().then(function (r) { reply(id, r.result, r.transfer); }, function (er) { fail(id, er); });
      return;
    }
    // everything else runs serially
    queue = queue.then(function () {
      if (cancelled.has(id)) { fail(id, abortErr()); return; }
      return run(msg).then(function (r) { reply(id, r); }, function (er) { fail(id, er); });
    }).then(function () { cancelled.delete(id); ackWaiters.delete(id); });
  };
})(globalThis.OX = globalThis.OX || {});
