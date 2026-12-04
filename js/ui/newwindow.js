/* View › New Window: a second, synchronized window on the same workbook (Excel's "New Window").
 * Chosen over split panes: grid.js owns a single scroller with frozen-pane regions and virtual scrolling, so 2/4
 * independently scrolling panes would not be a small, isolated change there. Each window has its own sheet,
 * selection, scroll position and zoom.
 * Transport: window.postMessage between the opener and the windows it opened (works for file:// pages, where
 * BroadcastChannel is unreliable because file origins are opaque). After an edit, the edited window sends the
 * whole workbook (.osheet bytes, debounced); the other side swaps it in and keeps its view. Undo history is per
 * window and restarts when the other window's changes arrive. */
(function (OX) {
  'use strict';
  const params = new URLSearchParams(location.search);
  const viewId = params.get('view');
  const MSG = 'opensheet-view';
  const children = [];
  let applying = false, timer = null, seq = 0;

  function peers() {
    const out = children.filter(function (w) { return w && !w.closed; });
    if (viewId && window.opener && !window.opener.closed) out.push(window.opener);
    return out;
  }
  function snapshot(app) { return { type: 'state', id: viewId || 'main', seq: ++seq, bytes: OX.Native.serialize(app.wb), fileName: app.fileName }; }
  function send(app, target) {
    const list = target ? [target] : peers();
    if (!list.length) return;
    const msg = snapshot(app);
    msg.kind = MSG;
    list.forEach(function (w) { try { w.postMessage(msg, '*'); } catch (e) { /* closed */ } });
  }
  function apply(app, msg) {
    let wb;
    try { wb = OX.Native.deserialize(msg.bytes); } catch (e) { console.warn('New Window sync failed', e); return; }
    const si = app.wb.activeSheet, sel = OX.deepClone(app.grid.sel), sl = app.grid.scroller.scrollLeft, sy = app.grid.scrollY;
    if (app.editor.active) app.editor.cancel();
    applying = true;
    try {
      const dirty = app.dirty;
      wb.activeSheet = Math.min(si, wb.sheets.length - 1);
      app.setWorkbook(wb);
      if (wb.activeSheet !== 0 || si !== 0) app.activateSheet(wb.activeSheet);
      app.grid.sel = sel; app.grid.scroller.scrollLeft = sl; app.grid.scrollY = sy;
      app.onSelectionChange(); app.grid.requestRender();
      app.dirty = viewId ? false : true;
      void dirty;
      app.updateTitle();
      if (!viewId) app.scheduleAutosave();
    } finally { applying = false; }
  }

  OX.NewWindow = {
    open: function (app) {
      const id = Date.now().toString(36);
      const w = window.open(location.pathname + '?view=' + id, '_blank');
      if (!w) { app.alert('The browser blocked the new window. Allow pop-ups for OpenSheet, then try again.'); return; }
      children.push(w);
      app.toast('Opened a second window on this workbook. Edits in either window appear in both.');
    },
    isView: function () { return !!viewId; },
    _apply: apply
  };

  OX.events.on('init', function (app) {
    if (viewId && OX.Store) {
      // the view gets the workbook from its opener, not from the autosave copy (init restores it after this event)
      const get0 = OX.Store.get;
      OX.Store.get = function (k) { return /autosave/.test(k) ? Promise.resolve(null) : get0.apply(this, arguments); };
    }
    window.addEventListener('message', function (e) {
      const m = e.data;
      if (!m || m.kind !== MSG) return;
      if (m.type === 'hello') { if (children.indexOf(e.source) < 0) children.push(e.source); send(app, e.source); return; }
      if (m.type === 'state') apply(app, m);
    });
    OX.events.on('change', function () {
      if (applying || !peers().length) return;
      clearTimeout(timer);
      timer = setTimeout(function () { send(app); }, 250);
    });
    if (viewId) {
      // a secondary view: never autosave or prompt on close (the main window owns the file)
      app.scheduleAutosave = function () {};
      app.autosaveNow = function () {};
      document.title = 'Window 2 — OpenSheet';
      const t = document.getElementById('doc-title');
      const upd = app.updateTitle.bind(app);
      app.updateTitle = function () { upd(); document.title = app.fileName + ' : 2 — OpenSheet'; if (t) t.textContent = app.fileName + ' : 2'; };
      OX.events.on('change', function () { app.dirty = false; });
      if (window.opener) window.opener.postMessage({ kind: MSG, type: 'hello', id: viewId }, '*');
      else app.toast('This window was opened as a view, but the original window is closed.');
    }
    OX.CommandRegistry.register({ id: 'newWindow', label: 'New Window', category: 'View', icon: 'newWindow', keywords: 'second view window side by side synchronized duplicate', run: function (a) { OX.NewWindow.open(a); } });
    const defs0 = OX.Ribbon.defs;
    OX.Ribbon.defs = function (a) {
      const defs = defs0.apply(this, arguments);
      const view = defs.find(function (d) { return d.id === 'view'; });
      const win = view && view.groups.find(function (g) { return g.label === 'Window'; });
      if (win && !win.items.some(function (i) { return i.cmd === 'newWindow'; })) win.items.unshift({ big: true, icon: 'newWindow', label: 'New Window', cmd: 'newWindow' });
      void a;
      return defs;
    };
  });
  OX.ICONS.newWindow = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="1.5" y="4" width="9" height="8" rx="1" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M5 4 V2.5 h9.5 v8 H10.5" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>';
})(globalThis.OX = globalThis.OX || {});
