/* Review: threaded comments (side panel, hover cards, navigation) and notes tools (Show All Notes, Next/Previous
 * Note, Convert to Comments), plus the Review ribbon tab.
 *   sheet.comments = Map(cellKey -> {id, resolved, items: [{id, author, text, t: ISO time, edited?}]})
 * All changes go through wb.tx + wb.setProp (undoable). Comments and hyperlinks (keyed by cell) follow inserted and
 * deleted rows/columns via a wrapper around OX.Ops.shift. */
(function (OX) {
  'use strict';
  const h = function () { return OX.h.apply(null, arguments); };
  const KEY = function (r, c) { return r * 16384 + c; };
  const PURPLE = '#7B4FBF', PURPLE_DIM = '#A99BC4';

  // ---------- keyed sheet maps follow structural changes ----------
  OX.keyedSheetMaps = OX.keyedSheetMaps || ['comments', 'hyperlinks'];
  function shiftKeyed(map, axis, at, count) {
    const out = new Map(), max = axis === 'row' ? OX.MAX_ROWS : OX.MAX_COLS;
    map.forEach(function (v, k) {
      let r = Math.floor(k / 16384), c = k % 16384;
      let i = axis === 'row' ? r : c;
      if (count > 0) { if (i >= at) i += count; if (i >= max) return; }
      else { const del = -count; if (i >= at && i < at + del) return; if (i >= at + del) i -= del; }
      if (axis === 'row') r = i; else c = i;
      out.set(r * 16384 + c, v);
    });
    return out;
  }
  OX.shiftKeyedMap = shiftKeyed;
  (function wrapShift() {
    const orig = OX.Ops.shift;
    if (orig._oxKeyed) return;
    const w = function (wb, sheet, axis, at, count) {
      const self = this, args = arguments;
      return wb.tx((count > 0 ? 'Insert ' : 'Delete ') + (axis === 'row' ? 'rows' : 'columns'), function () {
        const res = orig.apply(self, args);
        OX.keyedSheetMaps.forEach(function (name) {
          const m = sheet[name];
          if (m instanceof Map && m.size) wb.setProp(sheet, name, shiftKeyed(m, axis, at, count));
        });
        return res;
      });
    };
    w._oxKeyed = true; w._oxProt = orig._oxProt;
    OX.Ops.shift = w;
  })();

  // ---------- model helpers ----------
  function threads(sheet) { return sheet.comments instanceof Map ? sheet.comments : null; }
  function threadAt(sheet, r, c) {
    const m = threads(sheet);
    if (!m || !m.size) return null;
    const mg = sheet.merges.length ? sheet.mergeAt(r, c) : null;
    return m.get(mg ? KEY(mg.r1, mg.c1) : KEY(r, c)) || null;
  }
  function uid(p) { return p + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
  function putThread(app, sheet, key, th, label) {
    if (!OX.Protection.check(sheet, 'objects')) return false;
    app.run(function () {
      app.wb.tx(label, function () {
        const m = new Map(threads(sheet) || []);
        if (th) m.set(key, th); else m.delete(key);
        app.wb.setProp(sheet, 'comments', m);
      });
    });
    return true;
  }
  function sortedKeys(sheet, includeResolved) {
    const out = [];
    const m = threads(sheet);
    if (m) m.forEach(function (th, k) { if (includeResolved || !th.resolved) out.push(k); });
    return out.sort(function (a, b) { return Math.floor(a / 16384) - Math.floor(b / 16384) || a % 16384 - b % 16384; });
  }
  function fmtTime(t) {
    if (!t) return '';
    const d = new Date(t);
    if (isNaN(d)) return '';
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    return sameDay ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : d.toLocaleDateString([], { month: 'short', day: 'numeric', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' }) + ', ' + d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  function initials(name) { return String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map(function (w) { return w[0].toUpperCase(); }).join('') || '?'; }

  /** Author name from settings; asks once (callback receives the name). */
  function withAuthor(cb) {
    const n = OX.Settings.get('userName');
    if (n) { cb(n); return; }
    const inp = h('input', { type: 'text', value: '', placeholder: 'Your name', 'aria-label': 'Your name', autofocus: true });
    OX.Dialogs.dialog({ title: 'Your Name', width: 340, body: [h('p.hint', 'Comments show your name so others know who wrote them. You can change it later in Review › Comments › Your Name.'), h('label.field', h('span.field-label', 'Name'), inp)],
      buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
        const v = inp.value.trim();
        if (!v) { inp.focus(); return false; }
        OX.Settings.set('userName', v);
        setTimeout(function () { cb(v); }, 0);
      } }] });
  }
  OX.withAuthor = withAuthor;

  // ---------- API ----------
  const Review = OX.Review = {
    threadAt: threadAt,
    /** Add a comment (new thread or reply). */
    add: function (app, sheet, r, c, text, author) {
      text = String(text || '').trim();
      if (!text) return false;
      const key = KEY(r, c);
      const cur = threads(sheet) && threads(sheet).get(key);
      const item = { id: uid('c'), author: author || OX.Settings.get('userName') || 'Author', text: text, t: new Date().toISOString() };
      const th = cur ? Object.assign({}, cur, { items: cur.items.concat([item]) }) : { id: uid('t'), resolved: false, items: [item] };
      return putThread(app, sheet, key, th, cur ? 'Reply' : 'New Comment');
    },
    edit: function (app, sheet, key, itemId, text) {
      const cur = threads(sheet).get(key);
      if (!cur) return false;
      return putThread(app, sheet, key, Object.assign({}, cur, { items: cur.items.map(function (it) { return it.id === itemId ? Object.assign({}, it, { text: String(text).trim(), edited: new Date().toISOString() }) : it; }) }), 'Edit Comment');
    },
    removeItem: function (app, sheet, key, itemId) {
      const cur = threads(sheet).get(key);
      if (!cur) return false;
      if (cur.items[0].id === itemId) return putThread(app, sheet, key, null, 'Delete Thread');
      return putThread(app, sheet, key, Object.assign({}, cur, { items: cur.items.filter(function (it) { return it.id !== itemId; }) }), 'Delete Reply');
    },
    remove: function (app, sheet, key) { return putThread(app, sheet, key, null, 'Delete Comment'); },
    resolve: function (app, sheet, key, on) {
      const cur = threads(sheet).get(key);
      if (!cur) return false;
      const ok = putThread(app, sheet, key, Object.assign({}, cur, { resolved: !!on }), on ? 'Resolve Thread' : 'Reopen Thread');
      if (ok) OX.announce(on ? 'Thread resolved' : 'Thread reopened');
      return ok;
    }
  };

  // ---------- panel ----------
  const state = { composeKey: null, replyKey: null, editing: null, showResolved: true };

  function openPanel(app, focusKey) {
    if (focusKey !== undefined) state.focusKey = focusKey;
    if (OX.Panels.isOpen('comments')) { OX.Panels.refresh(); return; }
    OX.Panels.open('comments', { title: 'Comments', width: 320, render: renderPanel, refresh: renderPanel });
  }
  Review.openPanel = openPanel;

  function renderPanel(body, app) {
    const sheet = app.sheet;
    const prevScroll = body.scrollTop;
    body.innerHTML = '';
    body.classList.add('cmt-panel');
    const a = app.sel.active;
    const activeKey = (function () { const m = sheet.merges.length ? sheet.mergeAt(a.r, a.c) : null; return m ? KEY(m.r1, m.c1) : KEY(a.r, a.c); })();
    const bar = h('div.cmt-bar',
      h('button.btn.primary', { type: 'button', onclick: function () { Review.newComment(app); } }, 'New'),
      h('label.check.cmt-resolved', h('input', { type: 'checkbox', checked: state.showResolved, onchange: function (e) { state.showResolved = e.target.checked; renderPanel(body, app); } }), ' Show resolved'));
    body.appendChild(bar);
    const list = h('div.cmt-list', { role: 'list', 'aria-label': 'Comment threads on ' + sheet.name });
    body.appendChild(list);
    if (state.composeKey !== null && state.composeSheet === sheet && !(threads(sheet) && threads(sheet).get(state.composeKey))) {
      list.appendChild(composer(app, sheet, state.composeKey, true));
    }
    const keys = sortedKeys(sheet, state.showResolved);
    if (!keys.length && state.composeKey === null) {
      list.appendChild(h('div.cmt-empty', h('div.cmt-empty-title', 'No comments on this sheet'), h('div', 'Select a cell and choose New Comment (' + (OX.isMac ? '⌘⌥M' : 'Ctrl+Alt+M') + ').')));
    }
    keys.forEach(function (k) { list.appendChild(threadCard(app, sheet, k, k === activeKey)); });
    body.scrollTop = prevScroll;
    const fk = state.focusKey;
    state.focusKey = undefined;
    setTimeout(function () {
      const ta = body.querySelector('textarea.cmt-input[data-autofocus]');
      if (ta) { ta.focus(); return; }
      if (fk !== undefined && fk !== null) { const el = body.querySelector('[data-key="' + fk + '"]'); if (el) { el.scrollIntoView({ block: 'nearest' }); el.focus(); } }
    }, 0);
  }

  function composer(app, sheet, key, isNew) {
    const ta = h('textarea.cmt-input', { rows: 3, placeholder: isNew ? 'Start a conversation' : 'Reply', 'aria-label': isNew ? 'New comment' : 'Reply', 'data-autofocus': '' });
    const post = function () {
      const v = ta.value;
      if (!v.trim()) { ta.focus(); return; }
      withAuthor(function (name) {
        state.composeKey = null; state.replyKey = null;
        state.focusKey = key;
        Review.add(app, sheet, Math.floor(key / 16384), key % 16384, v, name);
        OX.announce(isNew ? 'Comment posted' : 'Reply posted');
      });
    };
    const cancel = function () { state.composeKey = null; state.replyKey = null; OX.Panels.refresh(); app.focusGrid(); };
    ta.addEventListener('keydown', function (e) {
      e.stopPropagation();
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); post(); }
      else if (e.key === 'Escape') { e.preventDefault(); cancel(); }
    });
    return h('div.cmt-compose' + (isNew ? '.cmt-thread.active' : ''), isNew ? h('div.cmt-ref', OX.addr(Math.floor(key / 16384), key % 16384)) : null, ta,
      h('div.cmt-actions', h('span.cmt-hint', (OX.isMac ? '⌘' : 'Ctrl+') + 'Enter to post'), h('button.btn', { type: 'button', onclick: cancel }, 'Cancel'), h('button.btn.primary.cmt-post', { type: 'button', onclick: post }, 'Post')));
  }

  function threadCard(app, sheet, key, active) {
    const th = threads(sheet).get(key);
    const r = Math.floor(key / 16384), c = key % 16384;
    const card = h('div.cmt-thread' + (active ? '.active' : '') + (th.resolved ? '.resolved' : ''), { role: 'listitem', tabindex: '0', 'data-key': key,
      'aria-label': 'Comment on ' + OX.addr(r, c) + ' by ' + th.items[0].author + (th.resolved ? ', resolved' : '') + ', ' + (th.items.length - 1) + ' replies' });
    const head = h('div.cmt-head', h('span.cmt-ref', OX.addr(r, c)), th.resolved ? h('span.cmt-badge', 'Resolved') : null, h('span.cmt-spacer'),
      h('button.cmt-icon', { type: 'button', title: th.resolved ? 'Reopen thread' : 'Resolve thread', 'aria-label': th.resolved ? 'Reopen thread' : 'Resolve thread', onclick: function (e) { e.stopPropagation(); Review.resolve(app, sheet, key, !th.resolved); } }, th.resolved ? '↺' : '✓'),
      h('button.cmt-icon', { type: 'button', title: 'Delete thread', 'aria-label': 'Delete thread', onclick: function (e) { e.stopPropagation(); Review.remove(app, sheet, key); OX.announce('Thread deleted'); } }, '🗑︎'));
    card.appendChild(head);
    th.items.forEach(function (it, i) {
      const editing = state.editing && state.editing.key === key && state.editing.id === it.id;
      const textEl = editing ? (function () {
        const ta = h('textarea.cmt-input', { rows: 3, 'aria-label': 'Edit comment', 'data-autofocus': '' });
        ta.value = it.text;
        const save = function () { state.editing = null; Review.edit(app, sheet, key, it.id, ta.value); };
        ta.addEventListener('keydown', function (e) { e.stopPropagation(); if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); } else if (e.key === 'Escape') { e.preventDefault(); state.editing = null; OX.Panels.refresh(); } });
        return h('div', ta, h('div.cmt-actions', h('button.btn', { type: 'button', onclick: function () { state.editing = null; OX.Panels.refresh(); } }, 'Cancel'), h('button.btn.primary', { type: 'button', onclick: save }, 'Save')));
      })() : h('div.cmt-text', it.text);
      card.appendChild(h('div.cmt-item' + (i ? '.reply' : ''),
        h('div.cmt-meta', h('span.cmt-avatar', { 'aria-hidden': 'true' }, initials(it.author)), h('span.cmt-author', it.author), h('span.cmt-time', fmtTime(it.t) + (it.edited ? ' (edited)' : '')),
          editing ? null : h('span.cmt-item-actions',
            h('button.cmt-link', { type: 'button', onclick: function (e) { e.stopPropagation(); state.editing = { key: key, id: it.id }; OX.Panels.refresh(); } }, 'Edit'),
            h('button.cmt-link', { type: 'button', onclick: function (e) { e.stopPropagation(); Review.removeItem(app, sheet, key, it.id); } }, 'Delete'))),
        textEl));
    });
    if (!th.resolved) {
      if (state.replyKey === key) card.appendChild(composer(app, sheet, key, false));
      else card.appendChild(h('button.cmt-reply-btn', { type: 'button', onclick: function (e) { e.stopPropagation(); state.replyKey = key; OX.Panels.refresh(); } }, 'Reply…'));
    }
    const go = function () { if (app.sheet === sheet) { app.grid.select(r, c); app.grid.scrollTo(r, c); } };
    card.addEventListener('click', function (e) { if (e.target.closest('button, textarea')) return; go(); });
    card.addEventListener('keydown', function (e) {
      if (e.target !== card) return;
      if (e.key === 'Enter') { e.preventDefault(); go(); state.replyKey = key; state.focusKey = key; OX.Panels.refresh(); }
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); const sib = e.key === 'ArrowDown' ? card.nextElementSibling : card.previousElementSibling; if (sib && sib.focus) sib.focus(); }
      else if (e.key === 'Delete') { e.preventDefault(); Review.remove(app, sheet, key); }
    });
    return card;
  }

  Review.newComment = function (app) {
    const sheet = app.sheet;
    if (!OX.Protection.check(sheet, 'objects')) return;
    const a = app.sel.active;
    const m = sheet.merges.length ? sheet.mergeAt(a.r, a.c) : null;
    const key = m ? KEY(m.r1, m.c1) : KEY(a.r, a.c);
    const cell = sheet.getCell(Math.floor(key / 16384), key % 16384);
    if (cell && cell.n) {
      OX.Dialogs.confirm('This cell has a note. A cell can have a note or a comment, not both. Convert the note to a comment?', function () { convertNotes(app, [key]); openPanel(app, key); }, 'Note already exists');
      return;
    }
    const go = function () {
      if (threads(sheet) && threads(sheet).get(key)) { state.replyKey = key; state.composeKey = null; }
      else { state.composeKey = key; state.composeSheet = sheet; }
      openPanel(app, key);
    };
    withAuthor(go);
  };

  function convertNotes(app, keys) {
    const sheet = app.sheet;
    if (!OX.Protection.check(sheet, 'objects')) return 0;
    const author = OX.Settings.get('userName') || (app.wb.props && app.wb.props.author) || 'Author';
    let n = 0;
    app.run(function () {
      app.wb.tx('Convert Notes to Comments', function () {
        const m = new Map(threads(sheet) || []);
        const todo = [];
        sheet.cells.forEach(function (cell, k) { if (cell.n && (!keys || keys.indexOf(k) >= 0)) todo.push([k, cell.n]); });
        todo.forEach(function (x) {
          const k = x[0];
          let text = String(x[1]), who = author;
          const mm = /^([^\n:]{1,60}):\n([\s\S]*)$/.exec(text); // Excel notes often start "Author:\n"
          if (mm) { who = mm[1].trim(); text = mm[2]; }
          if (!m.has(k)) m.set(k, { id: uid('t'), resolved: false, items: [{ id: uid('c'), author: who, text: text.trim() || String(x[1]), t: new Date().toISOString() }] });
          app.wb.setNote(sheet, Math.floor(k / 16384), k % 16384, null);
          n++;
        });
        app.wb.setProp(sheet, 'comments', m);
      });
    });
    return n;
  }
  Review.convertNotes = convertNotes;

  function navigate(app, kind, dir) {
    const sheets = app.wb.sheets.filter(function (s) { return !s.hidden; });
    const keysOf = function (sh) {
      if (kind === 'comment') return sortedKeys(sh, true);
      const out = [];
      sh.cells.forEach(function (cell, k) { if (cell.n) out.push(k); });
      return out.sort(function (a, b) { return Math.floor(a / 16384) - Math.floor(b / 16384) || a % 16384 - b % 16384; });
    };
    let si = sheets.indexOf(app.sheet);
    const a = app.sel.active;
    const cur = KEY(a.r, a.c);
    const cmp = function (k) { return Math.floor(k / 16384) - a.r || k % 16384 - a.c; };
    for (let step = 0; step <= sheets.length; step++) {
      const sh = sheets[(si + dir * step + sheets.length * 2) % sheets.length];
      let ks = keysOf(sh);
      if (dir < 0) ks = ks.reverse();
      let target = null;
      if (step === 0) target = ks.find(function (k) { return k !== cur && (dir > 0 ? cmp(k) > 0 : cmp(k) < 0); });
      else target = ks[0];
      if (step === sheets.length && sh === app.sheet) target = ks[0];
      if (target !== undefined && target !== null) {
        if (sh !== app.sheet) app.activateSheet(app.wb.sheets.indexOf(sh));
        const r = Math.floor(target / 16384), c = target % 16384;
        app.grid.select(r, c); app.grid.scrollTo(r, c);
        if (kind === 'comment') { if (OX.Panels.isOpen('comments')) { state.focusKey = target; OX.Panels.refresh(); } else showCard(app, r, c, true); }
        else showNoteCard(app, r, c);
        const th = kind === 'comment' ? threadAt(sh, r, c) : null;
        OX.announce((kind === 'comment' ? 'Comment' : 'Note') + ' at ' + OX.addr(r, c) + ': ' + (th ? th.items[0].author + ' says ' + th.items[0].text : (sh.getCell(r, c) || {}).n || ''));
        return;
      }
    }
    app.toast(kind === 'comment' ? 'There are no comments in this workbook.' : 'There are no notes in this workbook.');
  }
  Review.navigate = navigate;

  // ---------- hover cards ----------
  let card = null, cardKey = null, sticky = false;
  function hideCard() { if (card) card.style.display = 'none'; cardKey = null; sticky = false; }
  function showCard(app, r, c, stick, x, y) {
    const sh = app.sheet, th = threadAt(sh, r, c);
    if (!th) { hideCard(); return; }
    if (!card) { card = h('div.cmt-card', { role: 'tooltip' }); document.body.appendChild(card); }
    const key = KEY(r, c);
    if (cardKey !== key) {
      card.innerHTML = '';
      th.items.slice(0, 4).forEach(function (it, i) {
        card.appendChild(h('div.cmt-item' + (i ? '.reply' : ''), h('div.cmt-meta', h('span.cmt-avatar', initials(it.author)), h('span.cmt-author', it.author), h('span.cmt-time', fmtTime(it.t))), h('div.cmt-text', it.text)));
      });
      if (th.items.length > 4) card.appendChild(h('div.cmt-more', (th.items.length - 4) + ' more replies'));
      card.appendChild(h('div.cmt-card-foot', th.resolved ? 'Resolved · ' : '', h('button.cmt-link', { type: 'button', onmousedown: function (e) { e.preventDefault(); }, onclick: function () { hideCard(); state.replyKey = th.resolved ? null : key; openPanel(app, key); } }, th.resolved ? 'Open in Comments' : 'Reply')));
      cardKey = key;
    }
    if (x === undefined) {
      const rc = app.grid.cellRectScreen(r, c, r, c), b = app.gridHost.getBoundingClientRect();
      x = b.left + rc.x + rc.w; y = b.top + rc.y;
    }
    card.style.display = 'block';
    const w = 280;
    card.style.left = Math.min(window.innerWidth - w - 8, x + 12) + 'px';
    card.style.top = Math.min(window.innerHeight - card.offsetHeight - 8, y + 6) + 'px';
    sticky = !!stick;
  }
  function showNoteCard(app, r, c) {
    const rc = app.grid.cellRectScreen(r, c, r, c), b = app.gridHost.getBoundingClientRect();
    app.showNoteHover(r, c, b.left + rc.x + rc.w - 10, b.top + rc.y - 6);
  }

  // ---------- Show All Notes (persistent note boxes) ----------
  let notesLayer = null;
  function renderNotesLayer(ctx, grid) {
    const app = grid.app;
    if (!app.showAllNotes) { if (notesLayer) { notesLayer.remove(); notesLayer = null; } return; }
    if (!notesLayer || notesLayer.parentNode !== grid.overlay) { notesLayer = h('div.notes-layer', { 'aria-hidden': 'true' }); grid.overlay.appendChild(notesLayer); }
    const sh = app.sheet, frag = document.createDocumentFragment();
    const v = grid.visible;
    if (!v) return;
    const rows = v.rowsFrozen.concat(v.rowsMain), cols = v.colsFrozen.concat(v.colsMain);
    if (!rows.length || !cols.length) return;
    const r1 = rows[0].r, r2 = rows[rows.length - 1].r, c1 = cols[0].c, c2 = cols[cols.length - 1].c;
    let n = 0;
    sh.cells.forEach(function (cell, k) {
      if (!cell.n || n > 200) return;
      const r = Math.floor(k / 16384), c = k % 16384;
      if (r < r1 - 3 || r > r2 || c < c1 - 2 || c > c2) return;
      const rc = grid.cellRectScreen(r, c, r, c);
      const box = h('div.note-box', cell.n);
      box.style.left = (rc.x + rc.w + 10) + 'px'; box.style.top = Math.max(grid.headerH, rc.y - 4) + 'px';
      frag.appendChild(box); n++;
    });
    notesLayer.innerHTML = '';
    notesLayer.appendChild(frag);
    void ctx;
  }

  // ---------- cell indicator: purple corner for threads ----------
  OX.cellIndicators.push(function (ctx, sheet, r, c, rc, grid) {
    const m = threads(sheet);
    if (!m || !m.size) return;
    const th = m.get(KEY(r, c));
    if (!th) return;
    const z = grid.zoom || 1, s = 7 * z;
    ctx.fillStyle = th.resolved ? PURPLE_DIM : PURPLE;
    ctx.beginPath(); ctx.moveTo(rc.x + rc.w - s - 1, rc.y + 1); ctx.lineTo(rc.x + rc.w - 1, rc.y + 1); ctx.lineTo(rc.x + rc.w - 1, rc.y + s + 1); ctx.closePath(); ctx.fill();
  });

  // ---------- context menu ----------
  OX.contextMenuHooks = OX.contextMenuHooks || [];
  OX.contextMenuHooks.push(function (items, area, app) {
    if (area !== 'cell') return items;
    const a = app.sel.active, th = threadAt(app.sheet, a.r, a.c);
    const extra = th ? [
      { label: 'Reply to Comment', action: function () { state.replyKey = KEY(a.r, a.c); openPanel(app, KEY(a.r, a.c)); } },
      { label: th.resolved ? 'Reopen Thread' : 'Resolve Thread', action: function () { Review.resolve(app, app.sheet, KEY(a.r, a.c), !th.resolved); } },
      { label: 'Delete Comment', action: function () { app.cmd('deleteComment'); } }
    ] : [{ label: 'New Comment', shortcut: OX.isMac ? '⌘⌥M' : 'Ctrl+Alt+M', action: function () { app.cmd('newComment'); } }];
    const i = items.findIndex(function (it) { return it && /Note$/.test(it.label || ''); });
    items.splice(i >= 0 ? i : items.length, 0, ...extra);
    return items;
  });

  // ---------- wiring ----------
  OX.ICONS.person = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><circle cx="8" cy="5.5" r="2.8" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M2.8 14 C3.3 10.8 5.4 9.6 8 9.6 C10.6 9.6 12.7 10.8 13.2 14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>';
  OX.ICONS.comment = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M2.5 3.5 h11 v7 h-6 l-3 2.5 v-2.5 h-2 z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>';
  OX.ICONS.commentNew = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M2.5 3.5 h11 v7 h-6 l-3 2.5 v-2.5 h-2 z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M8 5 v4 M6 7 h4" stroke="currentColor" stroke-width="1.3"/></svg>';
  OX.ICONS.prev = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M10 3 L5 8 L10 13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>';
  OX.ICONS.next = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M6 3 L11 8 L6 13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>';
  OX.ICONS.lock = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="3" y="7" width="10" height="7" rx="1" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M5.5 7 V5 a2.5 2.5 0 0 1 5 0 V7" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>';
  OX.ICONS.lockBook = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M2.5 2.5 h7 v11 h-7 z" fill="none" stroke="currentColor" stroke-width="1.2"/><rect x="8" y="9" width="6" height="5" rx=".8" fill="currentColor"/><path d="M9.3 9 V7.8 a1.7 1.7 0 0 1 3.4 0 V9" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>';

  OX.events.on('init', function (app) {
    const reg = OX.CommandRegistry.register;
    const mod = { mac: 'Mod+Alt+M', win: 'Ctrl+Alt+M' };
    reg({ id: 'newComment', label: 'New Comment', category: 'Review', shortcut: mod, icon: 'commentNew', keywords: 'threaded comment add discussion reply mention', run: function (a) { Review.newComment(a); } });
    reg({ id: 'deleteComment', label: 'Delete Comment', category: 'Review', icon: 'comment', keywords: 'remove thread comment', run: function (a) {
      const s = a.sheet, ks = [];
      a.sel.ranges.forEach(function (r) { const m = threads(s); if (m) m.forEach(function (th, k) { const rr = Math.floor(k / 16384), cc = k % 16384; if (rr >= r.r1 && rr <= r.r2 && cc >= r.c1 && cc <= r.c2) ks.push(k); }); });
      if (!ks.length) { a.toast('There is no comment in the selection.'); return; }
      if (!OX.Protection.check(s, 'objects')) return;
      a.run(function () { a.wb.tx('Delete Comment', function () { const m = new Map(threads(s)); ks.forEach(function (k) { m.delete(k); }); a.wb.setProp(s, 'comments', m); }); });
      OX.announce(ks.length + ' comment' + (ks.length > 1 ? 's' : '') + ' deleted');
    } });
    reg({ id: 'prevComment', label: 'Previous Comment', category: 'Review', icon: 'prev', keywords: 'navigate comment back', run: function (a) { navigate(a, 'comment', -1); } });
    reg({ id: 'nextComment', label: 'Next Comment', category: 'Review', icon: 'next', keywords: 'navigate comment forward', run: function (a) { navigate(a, 'comment', 1); } });
    reg({ id: 'showComments', label: 'Show Comments', category: 'Review', icon: 'comment', keywords: 'comments pane panel threads list sidebar', run: function (a) { if (OX.Panels.isOpen('comments')) OX.Panels.close(); else openPanel(a); }, checked: function () { return OX.Panels.isOpen('comments'); } });
    reg({ id: 'resolveComment', label: 'Resolve / Reopen Comment Thread', category: 'Review', keywords: 'done complete resolve reopen thread', run: function (a) { const th = threadAt(a.sheet, a.sel.active.r, a.sel.active.c); if (th) Review.resolve(a, a.sheet, KEY(a.sel.active.r, a.sel.active.c), !th.resolved); else a.toast('There is no comment on this cell.'); } });
    reg({ id: 'commentAuthor', label: 'Your Name for Comments…', category: 'Review', keywords: 'author user name settings', run: function () {
      const inp = h('input', { type: 'text', value: OX.Settings.get('userName') || '', 'aria-label': 'Your name', autofocus: true });
      OX.Dialogs.dialog({ title: 'Your Name', width: 320, body: [h('label.field', h('span.field-label', 'Name'), inp)], buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () { if (inp.value.trim()) OX.Settings.set('userName', inp.value.trim()); } }] });
    } });
    reg({ id: 'showAllNotes', label: 'Show All Notes', category: 'Review', icon: 'note', keywords: 'notes display visible toggle', checked: function (a) { return !!a.showAllNotes; }, run: function (a) { a.showAllNotes = !a.showAllNotes; a.grid.requestRender(); OX.Ribbon.refresh(a); OX.announce(a.showAllNotes ? 'Showing all notes' : 'Notes hidden'); } });
    reg({ id: 'prevNote', label: 'Previous Note', category: 'Review', icon: 'prev', keywords: 'navigate note back', run: function (a) { navigate(a, 'note', -1); } });
    reg({ id: 'nextNote', label: 'Next Note', category: 'Review', icon: 'next', keywords: 'navigate note forward', run: function (a) { navigate(a, 'note', 1); } });
    reg({ id: 'convertNotes', label: 'Convert Notes to Comments', category: 'Review', keywords: 'notes comments threaded convert migrate', run: function (a) {
      let count = 0; a.sheet.cells.forEach(function (c) { if (c.n) count++; });
      if (!count) { a.toast('There are no notes on this sheet.'); return; }
      OX.Dialogs.confirm('Convert all ' + count + ' note' + (count > 1 ? 's' : '') + ' on this sheet to threaded comments?', function () { const n = convertNotes(a); a.toast('Converted ' + n + ' note' + (n === 1 ? '' : 's') + ' to comments.'); }, 'Convert Notes');
    } });

    OX.Grid.addDecorator(renderNotesLayer);
    // hover: comment card wins over the note tooltip
    const hover0 = app.showNoteHover;
    app.showNoteHover = function (r, c, x, y) {
      if (app.editor.active) { hideCard(); return hover0.apply(app, arguments); }
      if (threadAt(app.sheet, r, c)) { if (app._noteTip) app._noteTip.style.display = 'none'; showCard(app, r, c, false, x, y); return; }
      if (!sticky) hideCard();
      return hover0.apply(app, arguments);
    };
    app.gridHost.addEventListener('mouseleave', function (e) { if (!sticky && !(e.relatedTarget && card && card.contains(e.relatedTarget))) hideCard(); });
    OX.events.on('selection', function () {
      hideCard();
      if (OX.Panels.isOpen('comments')) {
        const ae = document.activeElement;
        if (!(ae && ae.closest && ae.closest('#side-panel') && ae.tagName === 'TEXTAREA' && ae.value)) OX.Panels.refresh();
      }
    });
    OX.events.on('change', function () { cardKey = null; if (OX.Panels.isOpen('comments')) OX.Panels.refresh(); });
    OX.events.on('sheet', function () { state.composeKey = null; state.replyKey = null; if (OX.Panels.isOpen('comments')) OX.Panels.refresh(); });
    // Ctrl/Cmd+Alt+M from the grid
    document.addEventListener('keydown', function (e) {
      if (e.target !== app.keysink || app.editor.active) return;
      // Ctrl+Alt+M (new comment): in the keymap (keymap.ts)
      if (e.key === 'Escape' && card && card.style.display === 'block') hideCard();
    }, true);

    OX.Ribbon.registerTab({ id: 'review', label: 'Review', groups: [
      { label: 'Proofing', items: [{ big: true, icon: 'find', label: 'Spelling', cmd: 'spelling', title: 'Check spelling (F7)' }] },
      { label: 'Comments', items: [
        { big: true, icon: 'commentNew', label: 'New Comment', cmd: 'newComment' },
        { stack: [{ icon: 'comment', label: 'Delete', cmd: 'deleteComment' }, { icon: 'prev', label: 'Previous', cmd: 'prevComment' }, { icon: 'next', label: 'Next', cmd: 'nextComment' }] },
        { big: true, icon: 'comment', label: 'Show Comments', cmd: 'showComments', active: function () { return OX.Panels.isOpen('comments'); } }
      ] },
      { label: 'Notes', items: [
        { big: true, icon: 'note', label: 'Notes', menu: function () { return [
          { label: 'New Note / Edit Note', shortcut: OX.isMac ? '⇧F2' : 'Shift+F2', action: function () { app.cmd('insertNote'); } },
          { label: 'Delete Note', action: function () { app.cmd('deleteNote'); } },
          { sep: true },
          { label: 'Previous Note', action: function () { app.cmd('prevNote'); } }, { label: 'Next Note', action: function () { app.cmd('nextNote'); } },
          { label: 'Show All Notes', checked: !!app.showAllNotes, action: function () { app.cmd('showAllNotes'); } },
          { sep: true },
          { label: 'Convert to Comments…', action: function () { app.cmd('convertNotes'); } }]; } }
      ] },
      { label: 'Protect', items: [
        { big: true, icon: 'lock', label: 'Protect Sheet', cmd: 'protectSheet' },
        { big: true, icon: 'lockBook', label: 'Protect Workbook', cmd: 'protectWorkbook' },
        { stack: [{ icon: 'lock', label: 'Lock Cell', cmd: 'lockCell' }, { icon: 'person', label: 'Your Name…', cmd: 'commentAuthor' }] }
      ] }
    ] }, { after: 'data' });
  });
})(globalThis.OX = globalThis.OX || {});
