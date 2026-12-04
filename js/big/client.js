/* Main-thread API for data tables (docs/bigtable-api.md). All storage work runs in one Web Worker built
 * from OX.BIG_WORKER_SRC (js/big/worker-bundle.js); this file only marshals Promise calls to it.
 *
 *   const store = await OX.BigStore.open();       // singleton; store.backend = 'opfs' | 'memory'
 *   const t = store.table(id);
 *   const { row0, values } = await t.getRows(0, 50, 0, 5);   // col1 is inclusive
 *
 * Long operations accept { onProgress, signal }. Aborting the signal sends a 'cancel' message; the
 * Promise then rejects with a DOMException named 'AbortError' and the table is left unchanged. */
(function (OX) {
  'use strict';

  let opening = null;

  function toError(e) {
    if (e && e.name === 'AbortError') {
      try { return new DOMException(e.message || 'The operation was cancelled.', 'AbortError'); } catch (x) { /* old engines */ }
    }
    const err = new Error((e && e.message) || 'Data table operation failed');
    if (e && e.name) err.name = e.name;
    return err;
  }

  /** Worker payload {row0, count, col0, cols:[{t,v,s}]} -> {row0, values[i][j]} */
  function rowsFromPayload(p) {
    const n = p.count, cols = p.cols, nc = cols.length;
    const values = new Array(n);
    for (let i = 0; i < n; i++) values[i] = new Array(nc);
    for (let j = 0; j < nc; j++) {
      const t = cols[j].t, v = cols[j].v, s = cols[j].s;
      for (let i = 0; i < n; i++) {
        let x;
        switch (t[i]) {
          case 1: x = v[i]; break;
          case 2: x = s[i]; break;
          case 3: x = v[i] !== 0; break;
          case 4: x = { e: OX.ERRORS ? OX.ERRORS[v[i]] : ERRORS[v[i]] }; break;
          default: x = null;
        }
        values[i][j] = x;
      }
    }
    return { row0: p.row0, values: values };
  }
  const ERRORS = ['#NULL!', '#DIV/0!', '#VALUE!', '#REF!', '#NAME?', '#NUM!', '#N/A', '#SPILL!', '#CALC!', '#GETTING_DATA'];

  class BigStore {
    constructor(worker) {
      this.worker = worker;
      this.backend = null;
      this.seq = 1;
      this.calls = new Map();
      const self = this;
      worker.onmessage = function (e) { self._onMessage(e.data); };
      worker.onerror = function (e) {
        const err = new Error('Data table worker failed: ' + (e && e.message ? e.message : 'unknown error'));
        self.calls.forEach(function (c) { c.reject(err); });
        self.calls.clear();
      };
    }

    /** Open (or return) the singleton store. opts: {cacheMB, forceMemory} */
    static open(opts) {
      if (!opening) {
        opening = (async function () {
          if (!OX.BIG_WORKER_SRC) throw new Error('js/big/worker-bundle.js is not loaded');
          const url = URL.createObjectURL(new Blob([OX.BIG_WORKER_SRC], { type: 'text/javascript' }));
          const w = new Worker(url, { name: 'opensheet-tables' });
          const store = new BigStore(w);
          const r = await store._call('init', { cacheMB: opts && opts.cacheMB, forceMemory: !!(opts && opts.forceMemory) });
          store.backend = r.backend;
          return store;
        })();
        opening.catch(function () { opening = null; });
      }
      return opening;
    }
    /** Terminate the worker (tests / page teardown). The next open() starts a fresh one. */
    close() {
      this.worker.terminate();
      opening = null;
    }

    _onMessage(m) {
      const c = this.calls.get(m.id);
      if (!c) return;
      if (m.progress) { if (c.onProgress) { try { c.onProgress(m.progress); } catch (e) { console.error(e); } } return; }
      if (m.chunk) { if (c.onChunk) c.onChunk(m.chunk); return; }
      this.calls.delete(m.id);
      if (c.cleanup) c.cleanup();
      if (m.ok) c.resolve(m.result); else c.reject(toError(m.error));
    }

    _call(op, args, opts) {
      opts = opts || {};
      const id = this.seq++;
      const self = this;
      return new Promise(function (resolve, reject) {
        const signal = opts.signal;
        if (signal && signal.aborted) { reject(toError({ name: 'AbortError' })); return; }
        const entry = { resolve: resolve, reject: reject, onProgress: opts.onProgress, onChunk: opts.onChunk };
        if (signal) {
          const onAbort = function () { self.worker.postMessage({ op: 'cancel', target: id }); };
          signal.addEventListener('abort', onAbort);
          entry.cleanup = function () { signal.removeEventListener('abort', onAbort); };
        }
        self.calls.set(id, entry);
        self.worker.postMessage({ id: id, op: op, args: args }, opts.transfer || []);
      });
    }
    _ack(id) { this.worker.postMessage({ op: 'ack', target: id }); }

    config(o) { return this._call('config', o || {}); }
    /** Cache statistics {cacheMB, usedMB, pages, dirtyPages, hits, misses} */
    stats() { return this._call('stats', {}); }
    listTables() { return this._call('listTables', {}); }
    importCSV(file, opts) {
      opts = opts || {};
      const o = { name: opts.name, delimiter: opts.delimiter, header: opts.header };
      return this._call('importCSV', { file: file, opts: o }, { onProgress: opts.onProgress, signal: opts.signal });
    }
    createEmpty(name, colNames) { return this._call('createEmpty', { name: name, colNames: colNames || [] }); }
    deleteTable(id) { return this._call('deleteTable', { table: id }); }
    table(id) { return new BigTable(this, id); }
  }

  class BigTable {
    constructor(store, id) { this.store = store; this.id = id; }
    _c(op, args, opts) { args = args || {}; args.table = this.id; return this.store._call(op, args, opts); }

    info() { return this._c('info'); }
    /** Rows [row0, row0+count) (count <= 10,000) of display columns col0..col1 (inclusive). */
    getRows(row0, count, col0, col1) {
      return this._c('getRows', { row0: row0, count: count, col0: col0, col1: col1 }).then(rowsFromPayload);
    }
    setCells(cells) { return this._c('setCells', { cells: cells }); }
    sort(keys, opts) { opts = opts || {}; return this._c('sort', { keys: keys }, opts); }
    filter(filters, opts) { opts = opts || {}; return this._c('filter', { filters: filters }, opts); }
    distinct(col, limit, opts) { return this._c('distinct', { col: col, limit: limit === undefined ? 10000 : limit }, opts || {}); }
    aggregate(col, row0, row1, opts) { return this._c('aggregate', { col: col, row0: row0, row1: row1 }, opts || {}); }
    setColumnFormula(col, formula, opts) { return this._c('setColumnFormula', { col: col, formula: formula }, opts || {}); }
    setColumnProps(col, props) { return this._c('setColumnProps', { col: col, props: props || {} }); }
    addColumn(name, at) { return this._c('addColumn', { name: name, at: at }); }
    deleteColumns(c0, c1) { return this._c('deleteColumns', { c0: c0, c1: c1 === undefined ? c0 : c1 }); }
    insertRows(row, n) { return this._c('insertRows', { row: row, n: n === undefined ? 1 : n }); }
    deleteRows(row, n) { return this._c('deleteRows', { row: row, n: n === undefined ? 1 : n }); }
    find(text, opts) {
      opts = opts || {};
      const o = { fromRow: opts.fromRow, fromCol: opts.fromCol, matchCase: opts.matchCase, wholeCell: opts.wholeCell, backwards: opts.backwards };
      return this._c('find', { text: text, opts: o }, { onProgress: opts.onProgress, signal: opts.signal });
    }
    replaceAll(text, repl, opts) {
      opts = opts || {};
      const o = { matchCase: opts.matchCase, wholeCell: opts.wholeCell };
      return this._c('replaceAll', { text: text, repl: repl, opts: o }, { onProgress: opts.onProgress, signal: opts.signal });
    }
    /** Stream CSV to a WritableStream (closed when done) or, with null, resolve to a Blob.
     * opts: {delimiter, bom, row0, limit, onProgress, signal} */
    exportCSV(writable, opts) {
      opts = opts || {};
      const o = { delimiter: opts.delimiter, bom: opts.bom, row0: opts.row0, limit: opts.limit };
      if (!writable) return this._c('exportCSV', { opts: o, stream: false }, { onProgress: opts.onProgress, signal: opts.signal });
      const store = this.store;
      const writer = writable.getWriter ? writable.getWriter() : writable;
      let chain = Promise.resolve(), failed = null, callId = 0;
      const call = this._c('exportCSV', { opts: o, stream: true }, {
        onProgress: opts.onProgress, signal: opts.signal,
        onChunk: function (buf) {
          chain = chain.then(function () { return failed ? null : writer.write(new Uint8Array(buf)); })
            .catch(function (e) { failed = failed || e; store.worker.postMessage({ op: 'cancel', target: callId }); })
            .then(function () { store._ack(callId); });
        }
      });
      callId = store.seq - 1;
      return call.then(function (r) {
        return chain.then(function () {
          if (failed) throw failed;
          return writer.close().then(function () { return r; });
        });
      }, function (e) {
        return chain.then(function () { try { if (writer.abort) writer.abort(e); } catch (x) { /* ignore */ } throw failed || e; });
      });
    }
    compact(opts) { return this._c('compact', {}, opts || {}); }
  }

  OX.BigStore = BigStore;
  OX.BigTable = BigTable;
})(globalThis.OX = globalThis.OX || {});
