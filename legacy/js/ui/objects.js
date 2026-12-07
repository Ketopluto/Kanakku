/* Floating objects: pictures, shapes and text boxes over the grid.
 *   sheet.objects = [{id, type: 'picture'|'shape'|'textbox', shape: 'rect'|'roundRect'|'ellipse'|'triangle'|'rightArrow'|'callout'|'line'|'arrow',
 *                     x, y, w, h (sheet px at 100% zoom), rot (deg), flipH, flipV, fill, line, lineW, text, textColor, fontSize,
 *                     bold, italic, align, valign, src (data URL), alt, name}]   (array order = z-order, last on top)
 * Insert from file / drag-drop / clipboard paste; select, move, resize (Shift keeps aspect), rotate, arrange, delete,
 * keyboard nudge (arrows; Ctrl/Cmd+arrows for 1px; Shift+arrows to resize). Every change is one undoable wb.tx. */
(function (OX) {
  'use strict';
  const h = function () { return OX.h.apply(null, arguments); };
  const SVGNS = 'http://www.w3.org/2000/svg';
  const SHAPES = [['rect', 'Rectangle'], ['roundRect', 'Rounded Rectangle'], ['ellipse', 'Oval'], ['triangle', 'Triangle'], ['rightArrow', 'Block Arrow'], ['callout', 'Callout'], ['line', 'Line'], ['arrow', 'Arrow']];
  const DEFAULTS = { fill: '#4472C4', line: '#2F528F', lineW: 1, textColor: '#FFFFFF', fontSize: 11 };

  function uid() { return 'o' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
  function objs(sheet) { return Array.isArray(sheet.objects) ? sheet.objects : []; }
  function isLine(o) { return o.type === 'shape' && (o.shape === 'line' || o.shape === 'arrow'); }

  /** SVG markup for a shape (in a w x h box). */
  function shapeSvg(o, w, hgt) {
    const sw = Math.max(0, o.line ? (o.lineW || 1) : 0);
    const fill = o.fill ? o.fill : 'none', stroke = o.line ? o.line : 'none';
    const i = sw / 2;
    let body = '';
    const W = Math.max(1, w), H = Math.max(1, hgt);
    switch (o.shape) {
      case 'roundRect': { const rr = Math.min(W, H) * 0.16; body = '<rect x="' + i + '" y="' + i + '" width="' + Math.max(0, W - sw) + '" height="' + Math.max(0, H - sw) + '" rx="' + rr + '"/>'; break; }
      case 'ellipse': body = '<ellipse cx="' + W / 2 + '" cy="' + H / 2 + '" rx="' + Math.max(0, W / 2 - i) + '" ry="' + Math.max(0, H / 2 - i) + '"/>'; break;
      case 'triangle': body = '<polygon points="' + W / 2 + ',' + i + ' ' + (W - i) + ',' + (H - i) + ' ' + i + ',' + (H - i) + '"/>'; break;
      case 'rightArrow': { const hy1 = H * 0.25, hy2 = H * 0.75, hx = W - Math.min(W * 0.5, H * 0.5); body = '<polygon points="' + i + ',' + hy1 + ' ' + hx + ',' + hy1 + ' ' + hx + ',' + i + ' ' + (W - i) + ',' + H / 2 + ' ' + hx + ',' + (H - i) + ' ' + hx + ',' + hy2 + ' ' + i + ',' + hy2 + '"/>'; break; }
      case 'callout': { const bh = H * 0.78; body = '<path d="M' + (i + 4) + ',' + i + ' H' + (W - i - 4) + ' Q' + (W - i) + ',' + i + ' ' + (W - i) + ',' + (i + 4) + ' V' + (bh - 4) + ' Q' + (W - i) + ',' + bh + ' ' + (W - i - 4) + ',' + bh + ' H' + W * 0.42 + ' L' + W * 0.22 + ',' + (H - i) + ' L' + W * 0.26 + ',' + bh + ' H' + (i + 4) + ' Q' + i + ',' + bh + ' ' + i + ',' + (bh - 4) + ' V' + (i + 4) + ' Q' + i + ',' + i + ' ' + (i + 4) + ',' + i + ' Z"/>'; break; }
      case 'line': case 'arrow': {
        const x1 = o.flipH ? W : 0, x2 = o.flipH ? 0 : W, y1 = o.flipV ? H : 0, y2 = o.flipV ? 0 : H;
        const lw = Math.max(1, o.lineW || 1);
        let head = '';
        if (o.shape === 'arrow') {
          const ang = Math.atan2(y2 - y1, x2 - x1), L = 6 + lw * 2.5, A = 0.45;
          head = '<polygon fill="' + stroke + '" stroke="none" points="' + x2 + ',' + y2 + ' ' + (x2 - L * Math.cos(ang - A)) + ',' + (y2 - L * Math.sin(ang - A)) + ' ' + (x2 - L * Math.cos(ang + A)) + ',' + (y2 - L * Math.sin(ang + A)) + '"/>';
        }
        return '<svg xmlns="' + SVGNS + '" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" overflow="visible" aria-hidden="true"><line x1="' + x1 + '" y1="' + y1 + '" x2="' + x2 + '" y2="' + y2 + '" stroke="' + (stroke === 'none' ? '#000' : stroke) + '" stroke-width="' + lw + '" stroke-linecap="round"/>' + head + '</svg>';
      }
      default: body = '<rect x="' + i + '" y="' + i + '" width="' + Math.max(0, W - sw) + '" height="' + Math.max(0, H - sw) + '"/>';
    }
    return '<svg xmlns="' + SVGNS + '" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" aria-hidden="true"><g fill="' + fill + '" stroke="' + stroke + '" stroke-width="' + sw + '" stroke-linejoin="round">' + body + '</g></svg>';
  }
  function escHtml(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function textCss(o, z) {
    return 'font-size:' + ((o.fontSize || DEFAULTS.fontSize) * 4 / 3 * z).toFixed(2) + 'px;color:' + (o.textColor || (o.type === 'textbox' ? '#000000' : DEFAULTS.textColor)) + ';' +
      (o.bold ? 'font-weight:bold;' : '') + (o.italic ? 'font-style:italic;' : '') + 'text-align:' + (o.align || (o.type === 'textbox' ? 'left' : 'center')) + ';' +
      'justify-content:' + ({ top: 'flex-start', bottom: 'flex-end' }[o.valign || (o.type === 'textbox' ? 'top' : 'middle')] || 'center') + ';';
  }
  /** Static HTML for an object (used for printing). */
  function objectHtml(o, z) {
    const w = o.w * z, hh = o.h * z;
    let inner = '';
    if (o.type === 'picture') inner = '<img src="' + escHtml(o.src) + '" alt="' + escHtml(o.alt || '') + '" style="width:100%;height:100%;display:block">';
    else if (o.type === 'textbox') inner = '<div class="ox-obj-text" style="' + textCss(o, z) + '">' + escHtml(o.text || '') + '</div>';
    else inner = shapeSvg(o, w, hh) + (isLine(o) ? '' : '<div class="ox-obj-text" style="' + textCss(o, z) + '">' + escHtml(o.text || '') + '</div>');
    const box = o.type === 'textbox' ? 'background:' + (o.fill || 'transparent') + ';border:' + (o.line ? Math.max(1, o.lineW || 1) + 'px solid ' + o.line : 'none') + ';' :
      o.type === 'picture' && o.line ? 'outline:' + Math.max(1, o.lineW || 1) + 'px solid ' + o.line + ';' : '';
    const tf = (o.rot ? 'rotate(' + o.rot + 'deg) ' : '') + (o.type === 'picture' && (o.flipH || o.flipV) ? 'scale(' + (o.flipH ? -1 : 1) + ',' + (o.flipV ? -1 : 1) + ')' : '');
    return '<div class="ox-obj ox-' + o.type + '" style="position:absolute;left:' + o.x * z + 'px;top:' + o.y * z + 'px;width:' + w + 'px;height:' + hh + 'px;' + box + (tf ? 'transform:' + tf + ';' : '') + '">' + inner + '</div>';
  }

  class Objects {
    constructor(app) {
      this.app = app;
      this.selected = null;
      this.nodes = new Map();
      this.layer = null;
      this.sheetId = null;
    }
    get grid() { return this.app.grid; }
    sheet() { return this.app.sheet; }
    find(id) { return objs(this.sheet()).find(function (o) { return o.id === id; }) || null; }

    ensureLayer() {
      const ov = this.grid.overlay;
      if (!this.layer || this.layer.parentNode !== ov) {
        this.layer = h('div.obj-layer');
        ov.appendChild(this.layer);
      }
      return this.layer;
    }

    /** Commit a new objects array (one undoable step). */
    commit(label, list) {
      const app = this.app, sh = this.sheet();
      app.run(function () { app.wb.tx(label, function () { app.wb.setProp(sh, 'objects', list); }); });
    }
    update(id, patch, label) {
      this.commit(label || 'Format Object', objs(this.sheet()).map(function (o) { return o.id === id ? Object.assign({}, o, patch) : o; }));
    }
    canEdit() { return OX.Protection.check(this.sheet(), 'objects'); }

    add(o, label) {
      if (!this.canEdit()) return null;
      o.id = o.id || uid();
      const n = objs(this.sheet()).filter(function (x) { return x.type === o.type; }).length + 1;
      o.name = o.name || ((o.type === 'picture' ? 'Picture ' : o.type === 'textbox' ? 'TextBox ' : (SHAPES.find(function (s) { return s[0] === o.shape; }) || ['', 'Shape'])[1] + ' ') + n);
      this.commit(label || 'Insert Object', objs(this.sheet()).concat([o]));
      this.select(o.id);
      OX.announce((o.type === 'picture' ? 'Picture' : o.type === 'textbox' ? 'Text box' : 'Shape') + ' inserted. Use arrow keys to move, Shift+arrows to resize, Delete to remove.');
      return o;
    }
    /** Sheet px point at the top-left of the active cell (the default insertion point). */
    activeCellPoint() {
      const g = this.grid, a = this.app.sel.active, z = this.app.sheet.zoom || 1;
      g.ensureAxes();
      return { x: g.colX(a.c) / z, y: g.rowY(a.r) / z };
    }
    clientToSheet(cx, cy) {
      const g = this.grid, z = this.app.sheet.zoom || 1, b = this.app.gridHost.getBoundingClientRect();
      const base = this.base();
      return { x: (cx - b.left - base.x) / z, y: (cy - b.top - base.y) / z };
    }
    base() {
      const g = this.grid, sh = this.app.sheet;
      g.ensureAxes();
      const sy = g.scrollY !== undefined ? g.scrollY : g.scroller.scrollTop;
      return { x: g.rowHeaderW + g.frozenW - g.colX(sh.freezeCols) - g.scroller.scrollLeft, y: g.headerH + g.frozenH - g.rowY(sh.freezeRows) - sy };
    }

    insertShape(shape, at) {
      const p = at || this.activeCellPoint();
      const line = shape === 'line' || shape === 'arrow';
      const o = line ? { type: 'shape', shape: shape, x: p.x, y: p.y, w: at && at.w ? at.w : 140, h: at && at.h !== undefined ? at.h : 0, line: '#4472C4', lineW: 1.5, flipH: !!(at && at.flipH), flipV: !!(at && at.flipV) }
        : { type: 'shape', shape: shape, x: p.x, y: p.y, w: at && at.w ? at.w : 144, h: at && at.h ? at.h : 96, fill: DEFAULTS.fill, line: DEFAULTS.line, lineW: 1, text: '', textColor: DEFAULTS.textColor, fontSize: 11 };
      if (line && o.h === 0) o.h = 1;
      return this.add(o, 'Insert Shape');
    }
    insertTextBox(at) {
      const p = at || this.activeCellPoint();
      const o = this.add({ type: 'textbox', x: p.x, y: p.y, w: at && at.w ? at.w : 180, h: at && at.h ? at.h : 60, fill: '#FFFFFF', line: '#A6A6A6', lineW: 1, text: '', textColor: '#000000', fontSize: 11, align: 'left', valign: 'top' }, 'Insert Text Box');
      if (o) { const self = this; setTimeout(function () { self.editText(o.id); }, 0); }
      return o;
    }
    insertPicture(dataUrl, at, alt) {
      const self = this;
      const img = new Image();
      img.onload = function () {
        let w = img.naturalWidth || 200, hh = img.naturalHeight || 150;
        const s = Math.min(1, 480 / w, 360 / hh);
        w = Math.max(8, Math.round(w * s)); hh = Math.max(8, Math.round(hh * s));
        const p = at || self.activeCellPoint();
        self.add({ type: 'picture', src: dataUrl, x: p.x, y: p.y, w: w, h: hh, alt: alt || '' }, 'Insert Picture');
      };
      img.onerror = function () { self.app.alert('This picture format isn\'t supported.'); };
      img.src = dataUrl;
    }
    insertPictureFiles(files, at) {
      const self = this;
      Array.from(files).filter(function (f) { return /^image\//.test(f.type); }).slice(0, 10).forEach(function (f, i) {
        if (f.size > 25 * 1024 * 1024) { self.app.alert('"' + f.name + '" is larger than 25 MB.'); return; }
        const rd = new FileReader();
        rd.onload = function () { self.insertPicture(rd.result, at ? { x: at.x + i * 16, y: at.y + i * 16 } : null, f.name.replace(/\.[^.]+$/, '')); };
        rd.readAsDataURL(f);
      });
    }
    pickPicture() {
      if (!this.canEdit()) return;
      const self = this;
      const inp = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/gif,image/bmp,image/webp,image/svg+xml', multiple: true, hidden: true });
      document.body.appendChild(inp);
      inp.addEventListener('change', function () { if (inp.files && inp.files.length) self.insertPictureFiles(inp.files); inp.remove(); });
      inp.click();
    }

    // ---------- draw mode: click-and-drag on the sheet to draw a shape ----------
    startDraw(kind) {
      if (!this.canEdit()) return;
      const self = this, app = this.app;
      this.cancelDraw();
      const cap = h('div.obj-draw-capture', { tabindex: '-1', 'aria-label': 'Drawing ' + kind });
      app.gridHost.appendChild(cap);
      this.drawCap = cap;
      app.toast('Drag on the sheet to draw. Press Enter to insert at the active cell, Esc to cancel.');
      const make = function (rect) {
        self.cancelDraw();
        if (kind === 'textbox') self.insertTextBox(rect); else self.insertShape(kind, rect);
      };
      // keys work wherever focus is while drawing (Enter inserts at the active cell, Esc cancels)
      const onKey = function (e) {
        if (app.editor.active || (e.target !== app.keysink && e.target !== cap && e.target !== document.body)) return;
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); self.cancelDraw(); app.focusGrid(); }
        else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); make(null); }
      };
      document.addEventListener('keydown', onKey, true);
      this.drawKey = onKey;
      cap.addEventListener('mousedown', function (e) {
        if (e.button !== 0) return;
        e.preventDefault(); e.stopPropagation();
        const p0 = self.clientToSheet(e.clientX, e.clientY);
        const ghost = h('div.obj-ghost');
        cap.appendChild(ghost);
        const hb = app.gridHost.getBoundingClientRect();
        let p1 = p0;
        const mv = function (ev) {
          p1 = self.clientToSheet(ev.clientX, ev.clientY);
          if (ev.shiftKey && kind !== 'line' && kind !== 'arrow') { const d = Math.max(Math.abs(p1.x - p0.x), Math.abs(p1.y - p0.y)); p1 = { x: p0.x + Math.sign(p1.x - p0.x || 1) * d, y: p0.y + Math.sign(p1.y - p0.y || 1) * d }; }
          ghost.style.left = (Math.min(e.clientX, ev.clientX) - hb.left) + 'px'; ghost.style.top = (Math.min(e.clientY, ev.clientY) - hb.top) + 'px';
          ghost.style.width = Math.abs(ev.clientX - e.clientX) + 'px'; ghost.style.height = Math.abs(ev.clientY - e.clientY) + 'px';
        };
        const up = function () {
          window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up);
          const w = Math.abs(p1.x - p0.x), hh = Math.abs(p1.y - p0.y);
          if (w < 4 && hh < 4) make({ x: p0.x, y: p0.y });
          else make({ x: Math.min(p0.x, p1.x), y: Math.min(p0.y, p1.y), w: Math.max(1, w), h: Math.max(1, hh), flipH: p1.x < p0.x, flipV: p1.y < p0.y });
        };
        window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
      });
      setTimeout(function () { cap.focus(); }, 0);
    }
    cancelDraw() {
      if (this.drawKey) { document.removeEventListener('keydown', this.drawKey, true); this.drawKey = null; }
      if (this.drawCap) { this.drawCap.remove(); this.drawCap = null; }
    }

    // ---------- rendering ----------
    render() {
      const sh = this.sheet(), self = this;
      const layer = this.ensureLayer();
      const list = objs(sh);
      const ids = new Set(list.map(function (o) { return o.id; }));
      if (this.sheetId !== sh.id) { this.nodes.forEach(function (n) { n.el.remove(); }); this.nodes.clear(); this.sheetId = sh.id; if (this.selected && !ids.has(this.selected)) this.selected = null; }
      this.nodes.forEach(function (n, id) { if (!ids.has(id)) { n.el.remove(); self.nodes.delete(id); } });
      if (this.selected && !ids.has(this.selected)) { this.selected = null; OX.Ribbon.refresh(this.app); }
      const z = sh.zoom || 1;
      list.forEach(function (o, i) {
        let n = self.nodes.get(o.id);
        if (!n) { n = self.create(o); self.nodes.set(o.id, n); }
        if (n.o !== o || n.z !== z || n.key !== 'ok') { n.o = o; n.z = z; n.key = 'ok'; self.paint(n, z); }
        n.el.style.zIndex = String(10 + i);
        n.el.classList.toggle('selected', o.id === self.selected);
      });
      this.position();
    }
    paint(n, z) {
      const o = n.o, el = n.el;
      const w = o.w * z, hh = o.h * z;
      el.className = 'ox-obj ox-' + o.type + (o.id === this.selected ? ' selected' : '') + (isLine(o) ? ' ox-line' : '');
      el.setAttribute('aria-label', (o.name || o.type) + (o.alt ? ': ' + o.alt : o.text ? ': ' + o.text : ''));
      n.content.innerHTML = '';
      n.content.style.cssText = '';
      if (o.type === 'picture') {
        const img = h('img', { src: o.src, alt: o.alt || '', draggable: 'false' });
        if (o.flipH || o.flipV) img.style.transform = 'scale(' + (o.flipH ? -1 : 1) + ',' + (o.flipV ? -1 : 1) + ')';
        n.content.appendChild(img);
        n.content.style.outline = o.line ? Math.max(1, (o.lineW || 1) * z) + 'px solid ' + o.line : '';
      } else if (o.type === 'textbox') {
        n.content.style.background = o.fill || 'transparent';
        n.content.style.border = o.line ? Math.max(1, (o.lineW || 1) * z) + 'px solid ' + o.line : 'none';
        n.content.appendChild(h('div.ox-obj-text', { style: { cssText: textCss(o, z) } }, o.text || ''));
      } else {
        n.content.innerHTML = shapeSvg(o, w, hh);
        if (!isLine(o)) n.content.appendChild(h('div.ox-obj-text', { style: { cssText: textCss(o, z) } }, o.text || ''));
      }
      el.style.width = w + 'px'; el.style.height = hh + 'px';
      el.style.transform = o.rot ? 'rotate(' + o.rot + 'deg)' : '';
    }
    create(o) {
      const self = this;
      const el = h('div.ox-obj', { tabindex: '-1', role: 'img' });
      const content = h('div.ox-obj-content');
      el.appendChild(content);
      ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].forEach(function (d) { el.appendChild(h('div.ox-handle.h-' + d, { 'data-dir': d })); });
      el.appendChild(h('div.ox-rot', { 'data-dir': 'rot', title: 'Rotate (Shift snaps to 15°)' }));
      this.ensureLayer().appendChild(el);
      const n = { el: el, content: content, o: o, key: null };
      el.addEventListener('mousedown', function (e) { self.onMouseDown(n, e); });
      el.addEventListener('dblclick', function (e) { e.stopPropagation(); if (n.o.type !== 'picture' && !isLine(n.o)) self.editText(n.o.id); else self.formatDialog(n.o.id); });
      el.addEventListener('keydown', function (e) { self.onKey(n, e); });
      el.addEventListener('contextmenu', function (e) { e.preventDefault(); e.stopPropagation(); self.select(n.o.id); self.contextMenu(n.o, e.clientX, e.clientY); });
      return n;
    }
    position() {
      if (!this.layer) return;
      const g = this.grid, sh = this.sheet(), z = sh.zoom || 1;
      if (!g.rowAxis) return;
      const b = this.base();
      const top = g.headerH + g.frozenH, left = g.rowHeaderW + g.frozenW;
      this.layer.style.clipPath = 'inset(' + (sh.freezeRows ? g.headerH : top) + 'px 0 0 ' + (sh.freezeCols ? g.rowHeaderW : left) + 'px)';
      this.nodes.forEach(function (n) {
        n.el.style.left = (b.x + n.o.x * z) + 'px';
        n.el.style.top = (b.y + n.o.y * z) + 'px';
      });
    }

    // ---------- selection & interaction ----------
    select(id) {
      const prev = this.selected;
      this.selected = id;
      this.nodes.forEach(function (n, k) { n.el.classList.toggle('selected', k === id); n.el.tabIndex = k === id ? 0 : -1; });
      // refresh first: showing the contextual tab activates it, which moves focus to the grid
      if (prev !== id) { OX.Ribbon.refresh(this.app); OX.events.emit('objectSelection', id); }
      if (id) {
        if (this.app.charts && this.app.charts.deselect) this.app.charts.deselect();
        if (!this.nodes.get(id)) this.render();
        const n = this.nodes.get(id);
        if (n) n.el.focus({ preventScroll: true });
      }
    }
    deselect() { if (this.selected) this.select(null); }
    deleteSelected() {
      const id = this.selected;
      if (!id || !this.canEdit()) return;
      this.selected = null;
      this.commit('Delete Object', objs(this.sheet()).filter(function (o) { return o.id !== id; }));
      OX.Ribbon.refresh(this.app);
      this.app.focusGrid();
      OX.announce('Object deleted');
    }
    duplicate(id) {
      const o = this.find(id || this.selected);
      if (!o) return;
      this.add(Object.assign({}, OX.deepClone(o), { id: uid(), name: null, x: o.x + 16, y: o.y + 16 }), 'Duplicate Object');
    }
    arrange(how) {
      const id = this.selected, list = objs(this.sheet()).slice();
      const i = list.findIndex(function (o) { return o.id === id; });
      if (i < 0 || !this.canEdit()) return;
      const o = list.splice(i, 1)[0];
      const j = how === 'front' ? list.length : how === 'back' ? 0 : how === 'forward' ? Math.min(list.length, i + 1) : Math.max(0, i - 1);
      list.splice(j, 0, o);
      this.commit({ front: 'Bring to Front', back: 'Send to Back', forward: 'Bring Forward', backward: 'Send Backward' }[how], list);
      this.select(id);
    }

    onMouseDown(n, e) {
      if (e.button !== 0) return;
      e.preventDefault(); e.stopPropagation();
      const app = this.app, self = this;
      if (app.editor.active && !app.editor.commit()) return;
      if (this.textEditor) return;
      this.select(n.o.id);
      const dir = e.target.dataset && e.target.dataset.dir;
      const canEdit = OX.Protection.can(this.sheet(), 'objects');
      const z = this.sheet().zoom || 1;
      const o0 = Object.assign({}, n.o);
      const sx = e.clientX, sy = e.clientY;
      let moved = false, cur = o0;
      const mv = function (ev) {
        const dx = (ev.clientX - sx) / z, dy = (ev.clientY - sy) / z;
        if (!moved && Math.abs(dx) + Math.abs(dy) < 2) return;
        if (!moved && !canEdit) { OX.Protection.notify(OX.Protection.OBJ_MSG); window.removeEventListener('mousemove', mv); return; }
        moved = true;
        if (!dir) cur = Object.assign({}, o0, { x: Math.max(0, Math.round(o0.x + dx)), y: Math.max(0, Math.round(o0.y + dy)) });
        else if (dir === 'rot') {
          const r = n.el.getBoundingClientRect();
          const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
          let a = Math.atan2(ev.clientY - cy, ev.clientX - cx) * 180 / Math.PI + 90;
          if (ev.shiftKey) a = Math.round(a / 15) * 15;
          a = Math.round(((a % 360) + 360) % 360);
          cur = Object.assign({}, o0, { rot: a || 0 });
        } else cur = Object.assign({}, o0, self.resized(o0, dir, dx, dy, ev.shiftKey));
        n.o = cur; n.key = null;
        self.paint(n, z); self.position();
        n.el.classList.add('selected');
      };
      const up = function () {
        window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up);
        if (moved) {
          n.o = o0;
          const patch = { x: cur.x, y: cur.y, w: cur.w, h: cur.h, rot: cur.rot, flipH: cur.flipH, flipV: cur.flipV };
          self.update(o0.id, patch, !dir ? 'Move Object' : dir === 'rot' ? 'Rotate Object' : 'Resize Object');
          OX.announce(!dir ? 'Moved' : dir === 'rot' ? 'Rotated to ' + (cur.rot || 0) + ' degrees' : 'Resized to ' + Math.round(cur.w) + ' by ' + Math.round(cur.h));
        }
        const el = self.nodes.get(o0.id); if (el) el.el.focus({ preventScroll: true });
      };
      window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
    }
    /** New geometry for a resize drag from handle `dir` by (dx, dy) sheet px. Pictures keep their aspect from corners. */
    resized(o, dir, dx, dy, shift) {
      let x = o.x, y = o.y, w = o.w, hh = o.h;
      const rad = (o.rot || 0) * Math.PI / 180;
      if (rad) { const c = Math.cos(-rad), s = Math.sin(-rad); const ddx = dx * c - dy * s, ddy = dx * s + dy * c; dx = ddx; dy = ddy; }
      if (/e/.test(dir)) w = o.w + dx;
      if (/w/.test(dir)) { w = o.w - dx; x = o.x + dx; }
      if (/s/.test(dir)) hh = o.h + dy;
      if (/^n/.test(dir)) { hh = o.h - dy; y = o.y + dy; }
      const corner = dir.length === 2;
      const keep = corner && (shift !== (o.type === 'picture'));
      if (keep && o.w > 0 && o.h > 0) {
        const ratio = o.w / o.h;
        if (Math.abs(w / o.w) > Math.abs(hh / o.h)) { hh = w / ratio; } else { w = hh * ratio; }
        if (/w/.test(dir)) x = o.x + o.w - w;
        if (/^n/.test(dir)) y = o.y + o.h - hh;
      }
      const out = { x: x, y: y, w: w, h: hh, flipH: o.flipH, flipV: o.flipV };
      const min = isLine(o) ? 1 : 8;
      if (out.w < 0 && isLine(o)) { out.x += out.w; out.w = -out.w; out.flipH = !o.flipH; }
      if (out.h < 0 && isLine(o)) { out.y += out.h; out.h = -out.h; out.flipV = !o.flipV; }
      out.w = Math.max(min, Math.round(out.w)); out.h = Math.max(isLine(o) ? 1 : min, Math.round(out.h));
      out.x = Math.max(0, Math.round(out.x)); out.y = Math.max(0, Math.round(out.y));
      return out;
    }
    onKey(n, e) {
      if (e.target !== n.el) return;
      const app = this.app, o = n.o, mod = e.ctrlKey || e.metaKey;
      const step = mod ? 1 : 5;
      const k = e.key;
      const stop = function () { e.preventDefault(); e.stopPropagation(); };
      if (k === 'Delete' || k === 'Backspace') { stop(); this.deleteSelected(); return; }
      if (k === 'Escape') { stop(); this.deselect(); app.focusGrid(); return; }
      if (k === 'Tab') {
        stop();
        if (OX.Floating && OX.Floating.count(app) > 1) { OX.Floating.next(app, e.shiftKey); return; } // charts too (js/ui/floating.js)
        const list = objs(this.sheet()), i = list.findIndex(function (x) { return x.id === o.id; });
        const nx = list[(i + (e.shiftKey ? list.length - 1 : 1)) % list.length];
        if (nx) { this.select(nx.id); OX.announce(nx.name || nx.type); }
        return;
      }
      if ((k === 'Enter' || k === 'F2') && o.type !== 'picture' && !isLine(o)) { stop(); this.editText(o.id); return; }
      if (/^Arrow/.test(k)) {
        stop();
        if (!this.canEdit()) return;
        const dx = k === 'ArrowLeft' ? -step : k === 'ArrowRight' ? step : 0, dy = k === 'ArrowUp' ? -step : k === 'ArrowDown' ? step : 0;
        if (e.shiftKey) this.update(o.id, { w: Math.max(isLine(o) ? 1 : 8, o.w + dx), h: Math.max(isLine(o) ? 1 : 8, o.h + dy) }, 'Resize Object');
        else this.update(o.id, { x: Math.max(0, o.x + dx), y: Math.max(0, o.y + dy) }, 'Move Object');
        const nn = this.nodes.get(o.id); if (nn) nn.el.focus({ preventScroll: true });
        return;
      }
      if (mod && (k === 'z' || k === 'Z')) { stop(); if (e.shiftKey) app.redo(); else app.undo(); return; }
      if (mod && (k === 'y' || k === 'Y')) { stop(); app.redo(); return; }
      if (mod && (k === 'd' || k === 'D')) { stop(); this.duplicate(o.id); return; }
      if (mod && (k === 'c' || k === 'C' || k === 'x' || k === 'X')) { stop(); this.clip = OX.deepClone(o); if (k === 'x' || k === 'X') this.deleteSelected(); app.toast('Object copied. Press ' + (OX.isMac ? '⌘V' : 'Ctrl+V') + ' to paste it.'); return; }
      if (mod && (k === 'v' || k === 'V') && this.clip) { stop(); this.add(Object.assign({}, OX.deepClone(this.clip), { id: uid(), name: null, x: this.clip.x + 16, y: this.clip.y + 16 }), 'Paste Object'); return; }
      if (mod && k === ']') { stop(); this.arrange(e.shiftKey ? 'front' : 'forward'); return; }
      if (mod && k === '[') { stop(); this.arrange(e.shiftKey ? 'back' : 'backward'); return; }
      if (e.key === 'ContextMenu' || (e.shiftKey && k === 'F10')) { stop(); const r = n.el.getBoundingClientRect(); this.contextMenu(o, r.left + 10, r.top + 10); }
    }

    editText(id) {
      const n = this.nodes.get(id);
      if (!n || !this.canEdit()) return;
      const self = this, o = n.o, z = this.sheet().zoom || 1;
      this.select(id);
      const ta = h('textarea.ox-obj-editor', { 'aria-label': 'Text in ' + (o.name || 'shape'), spellcheck: 'true' });
      ta.value = o.text || '';
      ta.style.cssText = textCss(o, z);
      n.el.appendChild(ta);
      n.el.classList.add('editing');
      this.textEditor = ta;
      let done = false;
      const finish = function (save) {
        if (done) return; done = true;
        self.textEditor = null;
        n.el.classList.remove('editing');
        const v = ta.value;
        ta.remove();
        if (save && v !== (o.text || '')) self.update(id, { text: v }, 'Edit Text');
        const nn = self.nodes.get(id); if (nn) nn.el.focus({ preventScroll: true });
      };
      ta.addEventListener('keydown', function (e) {
        e.stopPropagation();
        if (e.key === 'Escape') { e.preventDefault(); finish(true); }
        else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); finish(true); }
      });
      ta.addEventListener('mousedown', function (e) { e.stopPropagation(); });
      ta.addEventListener('blur', function () { finish(true); });
      setTimeout(function () { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }, 0);
    }

    contextMenu(o, x, y) {
      const self = this, app = this.app;
      const items = [
        { label: 'Cut', action: function () { self.clip = OX.deepClone(o); self.deleteSelected(); } },
        { label: 'Copy', action: function () { self.clip = OX.deepClone(o); } },
        { label: 'Duplicate', shortcut: OX.isMac ? '⌘D' : 'Ctrl+D', action: function () { self.duplicate(o.id); } },
        { sep: true }
      ];
      if (o.type !== 'picture' && !isLine(o)) items.push({ label: 'Edit Text', action: function () { self.editText(o.id); } });
      items.push(
        { label: 'Bring to Front', action: function () { self.arrange('front'); } }, { label: 'Bring Forward', action: function () { self.arrange('forward'); } },
        { label: 'Send Backward', action: function () { self.arrange('backward'); } }, { label: 'Send to Back', action: function () { self.arrange('back'); } },
        { sep: true },
        { label: 'Format ' + (o.type === 'picture' ? 'Picture' : 'Shape') + '…', action: function () { self.formatDialog(o.id); } },
        { label: 'Delete', action: function () { self.deleteSelected(); } });
      OX.Menu.open(items, x, y);
      void app;
    }

    /** Size, position, rotation, colors and alt text. */
    formatDialog(id) {
      const o = this.find(id);
      if (!o) return;
      const self = this;
      const num = function (v, attrs) { return h('input', Object.assign({ type: 'number', value: Math.round(v * 100) / 100, style: { width: '80px' } }, attrs || {})); };
      const field = function (l, i) { return h('label.field', h('span.field-label', l), i); };
      const w = num(o.w, { min: 1, 'aria-label': 'Width' }), hh = num(o.h, { min: 1, 'aria-label': 'Height' }), rot = num(o.rot || 0, { min: -360, max: 360, 'aria-label': 'Rotation' });
      const x = num(o.x, { min: 0, 'aria-label': 'Left' }), y = num(o.y, { min: 0, 'aria-label': 'Top' });
      const lock = h('input', { type: 'checkbox', checked: o.type === 'picture' });
      const ratio = o.w / Math.max(1, o.h);
      w.addEventListener('input', function () { if (lock.checked) hh.value = Math.round(parseFloat(w.value) / ratio); });
      hh.addEventListener('input', function () { if (lock.checked) w.value = Math.round(parseFloat(hh.value) * ratio); });
      const colorIn = function (v, label) { return h('input', { type: 'color', value: v || '#000000', 'aria-label': label }); };
      const fill = colorIn(o.fill, 'Fill color'), noFill = h('input', { type: 'checkbox', checked: !o.fill });
      const line = colorIn(o.line, 'Outline color'), noLine = h('input', { type: 'checkbox', checked: !o.line });
      const lineW = num(o.lineW || 1, { min: 0.25, max: 20, step: 0.25, 'aria-label': 'Outline weight' });
      const alt = h('textarea', { rows: 2, 'aria-label': 'Alt text' }); alt.value = o.alt || '';
      const body = [h('div.grid3', field('Width (px)', w), field('Height (px)', hh), field('Rotation (°)', rot)), h('div.grid3', field('Left (px)', x), field('Top (px)', y), h('label.check', lock, ' Lock aspect ratio'))];
      if (o.type !== 'picture') body.push(h('div.grid3', isLine(o) ? null : h('div', field('Fill', fill), h('label.check', noFill, ' No fill')), h('div', field('Outline', line), h('label.check', noLine, ' No outline')), field('Weight (pt)', lineW)));
      body.push(field('Alt text (describes the object for screen readers)', alt));
      OX.Dialogs.dialog({ title: 'Format ' + (o.type === 'picture' ? 'Picture' : o.type === 'textbox' ? 'Text Box' : 'Shape'), width: 440, body: body, buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
        if (!self.canEdit()) return;
        const p = { w: Math.max(1, parseFloat(w.value) || o.w), h: Math.max(1, parseFloat(hh.value) || o.h), rot: ((parseFloat(rot.value) || 0) % 360 + 360) % 360, x: Math.max(0, parseFloat(x.value) || 0), y: Math.max(0, parseFloat(y.value) || 0), alt: alt.value.trim() || null };
        if (o.type !== 'picture') { if (!isLine(o)) p.fill = noFill.checked ? null : fill.value.toUpperCase(); p.line = noLine.checked ? null : line.value.toUpperCase(); p.lineW = parseFloat(lineW.value) || 1; }
        self.update(o.id, p, 'Format Object');
      } }] });
    }
  }
  OX.Objects = Objects;
  OX.objectHtml = objectHtml;
  OX.shapeSvg = shapeSvg;

  // ---------- printing: add objects over each printed sheet ----------
  window.addEventListener('beforeprint', function () {
    const app = OX.app;
    const root = document.getElementById('print-root');
    if (!app || !root) return;
    const secs = root.querySelectorAll('.print-sheet');
    if (!secs.length) return;
    const sheets = secs.length === app.wb.sheets.length && secs.length > 1 ? app.wb.sheets : [app.sheet];
    Array.from(secs).forEach(function (sec, i) {
      const sh = sheets[i];
      if (!sh || !objs(sh).length || sec.querySelector('.print-objects')) return;
      const table = sec.querySelector('table');
      if (!table) return;
      sec.style.position = 'relative';
      const layer = document.createElement('div');
      layer.className = 'print-objects';
      layer.style.cssText = 'position:absolute;left:' + table.offsetLeft + 'px;top:' + table.offsetTop + 'px;width:0;height:0;overflow:visible;pointer-events:none';
      layer.innerHTML = objs(sh).map(function (o) { return objectHtml(o, 1); }).join('');
      sec.appendChild(layer);
    });
  });

  // ---------- wiring ----------
  OX.ICONS.picture = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="5.5" cy="6.5" r="1.2" fill="currentColor"/><path d="M3 12 L7 8 L9.5 10.5 L11 9 L13.5 11.5" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>';
  OX.ICONS.shapes = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="2" y="7" width="7" height="7" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="10.5" cy="5.5" r="3.5" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>';
  OX.ICONS.textbox = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" fill="none" stroke="currentColor" stroke-width="1.2" stroke-dasharray="2 1.5"/><path d="M5 5.5 h6 M8 5.5 v6" stroke="currentColor" stroke-width="1.4"/></svg>';
  OX.ICONS.front = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="2" y="2" width="8" height="8" fill="none" stroke="currentColor" stroke-width="1.2"/><rect x="6" y="6" width="8" height="8" fill="currentColor"/></svg>';
  OX.ICONS.back = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="2" y="2" width="8" height="8" fill="currentColor"/><rect x="6" y="6" width="8" height="8" fill="var(--bg, #fff)" stroke="currentColor" stroke-width="1.2"/></svg>';
  OX.ICONS.rotate = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M12.5 8 a4.5 4.5 0 1 1 -1.6 -3.4" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M11.5 2 v3 h-3" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>';
  OX.ICONS.outline = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="2.5" y="2.5" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2"/></svg>';

  function shapeMenu(app) {
    return SHAPES.map(function (s) {
      return { label: s[1], action: function () { app.cmd('drawShape', s[0]); } };
    });
  }

  OX.events.on('init', function (app) {
    const objects = app.objects = new Objects(app);
    OX.Grid.addDecorator(function () { objects.render(); });
    OX.events.on('selection', function () { objects.deselect(); objects.cancelDraw(); });
    OX.events.on('sheet', function () { objects.deselect(); objects.render(); });
    OX.events.on('change', function () { objects.render(); });

    // drop image files on the sheet; paste images from the clipboard
    window.addEventListener('drop', function (e) {
      const files = e.dataTransfer && e.dataTransfer.files;
      if (!files || !files.length || !Array.from(files).every(function (f) { return /^image\//.test(f.type); })) return;
      e.preventDefault(); e.stopPropagation();
      document.body.classList.remove('drag-file');
      if (!objects.canEdit()) return;
      const b = app.gridHost.getBoundingClientRect();
      const inGrid = e.clientX >= b.left && e.clientX <= b.right && e.clientY >= b.top && e.clientY <= b.bottom;
      objects.insertPictureFiles(files, inGrid ? objects.clientToSheet(e.clientX, e.clientY) : null);
    }, true);
    document.addEventListener('paste', function (e) {
      const cd = e.clipboardData;
      if (!cd || app.editor.active || (e.target && e.target.closest && e.target.closest('.dialog, #side-panel, textarea.ox-obj-editor'))) return;
      if (e.target !== app.keysink && !(e.target.classList && e.target.classList.contains('ox-obj'))) return;
      const items = Array.from(cd.items || []);
      const img = items.find(function (it) { return it.kind === 'file' && /^image\//.test(it.type); });
      if (!img || (cd.getData('text/plain') || '').trim()) return;
      e.preventDefault(); e.stopPropagation();
      if (!objects.canEdit()) return;
      const f = img.getAsFile();
      if (f) objects.insertPictureFiles([f]);
    }, true);

    const reg = OX.CommandRegistry.register;
    reg({ id: 'insertPicture', label: 'Insert Picture…', category: 'Insert', icon: 'picture', keywords: 'image photo png jpeg logo illustration', run: function () { objects.pickPicture(); } });
    reg({ id: 'insertShape', label: 'Insert Shape', category: 'Insert', icon: 'shapes', keywords: 'rectangle oval circle arrow line drawing', run: function (a, kind) { objects.startDraw(kind || 'rect'); } });
    reg({ id: 'drawShape', label: 'Draw Shape', category: 'Insert', palette: false, run: function (a, kind) { objects.startDraw(kind || 'rect'); } });
    SHAPES.forEach(function (s) { reg({ id: 'shape.' + s[0], label: 'Insert Shape: ' + s[1], category: 'Insert', icon: 'shapes', keywords: 'shape draw ' + s[1].toLowerCase(), run: function () { objects.startDraw(s[0]); } }); });
    reg({ id: 'insertTextBox', label: 'Insert Text Box', category: 'Insert', icon: 'textbox', keywords: 'text box label caption annotation', run: function () { objects.startDraw('textbox'); } });
    const sel = function () { return !!objects.selected; };
    reg({ id: 'objBringForward', label: 'Bring Forward', category: 'Shape Format', icon: 'front', keywords: 'arrange order z', enabled: sel, run: function () { objects.arrange('forward'); } });
    reg({ id: 'objBringToFront', label: 'Bring to Front', category: 'Shape Format', icon: 'front', keywords: 'arrange order z top', enabled: sel, run: function () { objects.arrange('front'); } });
    reg({ id: 'objSendBackward', label: 'Send Backward', category: 'Shape Format', icon: 'back', keywords: 'arrange order z', enabled: sel, run: function () { objects.arrange('backward'); } });
    reg({ id: 'objSendToBack', label: 'Send to Back', category: 'Shape Format', icon: 'back', keywords: 'arrange order z bottom', enabled: sel, run: function () { objects.arrange('back'); } });
    reg({ id: 'objDelete', label: 'Delete Object', category: 'Shape Format', keywords: 'remove shape picture', enabled: sel, run: function () { objects.deleteSelected(); } });
    reg({ id: 'objFormat', label: 'Format Shape / Picture…', category: 'Shape Format', keywords: 'size position rotation alt text outline fill', enabled: sel, run: function () { objects.formatDialog(objects.selected); } });
    reg({ id: 'objRotate', label: 'Rotate Right 90°', category: 'Shape Format', icon: 'rotate', keywords: 'turn', enabled: sel, run: function () { const o = objects.find(objects.selected); if (o) objects.update(o.id, { rot: ((o.rot || 0) + 90) % 360 }, 'Rotate Object'); } });
    reg({ id: 'objFlipH', label: 'Flip Horizontal', category: 'Shape Format', keywords: 'mirror', enabled: sel, run: function () { const o = objects.find(objects.selected); if (o) objects.update(o.id, { flipH: !o.flipH }, 'Flip'); } });
    reg({ id: 'objFlipV', label: 'Flip Vertical', category: 'Shape Format', keywords: 'mirror', enabled: sel, run: function () { const o = objects.find(objects.selected); if (o) objects.update(o.id, { flipV: !o.flipV }, 'Flip'); } });
    reg({ id: 'objEditText', label: 'Edit Shape Text', category: 'Shape Format', keywords: 'type label', enabled: sel, run: function () { objects.editText(objects.selected); } });

    const keepSel = function (fn) { return function (v) { const id = objects.selected; if (!id) return; fn(objects.find(id), v); }; };
    const weights = [0.25, 0.5, 0.75, 1, 1.5, 2.25, 3, 4.5, 6];
    OX.Ribbon.addGroup('insert', { label: 'Illustrations', items: [
      { big: true, icon: 'picture', label: 'Pictures', cmd: 'insertPicture' },
      { big: true, icon: 'shapes', label: 'Shapes', menu: function () { return shapeMenu(app); } },
      { big: true, icon: 'textbox', label: 'Text Box', cmd: 'insertTextBox' }
    ] }, { before: 'Charts' });
    OX.Ribbon.addGroup('insert', { label: 'Links', items: [{ big: true, icon: 'link', label: 'Link', cmd: 'insertLink' }] }, { before: 'Other' });
    OX.Ribbon.registerTab({ id: 'shapeFormat', label: 'Shape Format', color: '#8E5CC9', contextual: function () { return !!objects.selected; }, groups: [
      { label: 'Insert Shapes', items: [{ big: true, icon: 'shapes', label: 'Shapes', menu: function () { return shapeMenu(app); } }, { big: true, icon: 'textbox', label: 'Text Box', cmd: 'insertTextBox' }] },
      { label: 'Shape Styles', items: [
        { big: true, icon: 'fill', label: 'Fill', palette: keepSel(function (o, v) { if (!isLine(o)) objects.update(o.id, { fill: v || null }, 'Shape Fill'); }), noneLabel: 'No Fill' },
        { big: true, icon: 'outline', label: 'Outline', menu: function () {
          const o = objects.find(objects.selected) || {};
          return [{ element: OX.colorPalette(keepSel(function (ob, v) { objects.update(ob.id, { line: v || null }, 'Shape Outline'); }), 'No Outline') }, { sep: true }, { header: 'Weight' }]
            .concat(weights.map(function (w) { return { label: w + ' pt', checked: (o.lineW || 1) === w, action: function () { if (objects.selected) objects.update(objects.selected, { lineW: w }, 'Outline Weight'); } }; }));
        } },
        { big: true, icon: 'fontColor', label: 'Text', menu: function () {
          const o = objects.find(objects.selected) || {};
          return [{ header: 'Text color' }, { element: OX.colorPalette(keepSel(function (ob, v) { objects.update(ob.id, { textColor: v || '#000000' }, 'Text Color'); })) },
            { sep: true }, { label: 'Bold', checked: !!o.bold, action: function () { objects.update(o.id, { bold: !o.bold }, 'Bold'); } },
            { label: 'Italic', checked: !!o.italic, action: function () { objects.update(o.id, { italic: !o.italic }, 'Italic'); } },
            { label: 'Font Size', submenu: [8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 36, 48].map(function (s) { return { label: String(s), checked: (o.fontSize || 11) === s, action: function () { objects.update(o.id, { fontSize: s }, 'Font Size'); } }; }) },
            { label: 'Align', submenu: [['left', 'Left'], ['center', 'Center'], ['right', 'Right']].map(function (al) { return { label: al[1], checked: (o.align || (o.type === 'textbox' ? 'left' : 'center')) === al[0], action: function () { objects.update(o.id, { align: al[0] }, 'Align Text'); } }; }) },
            { label: 'Vertical Align', submenu: [['top', 'Top'], ['middle', 'Middle'], ['bottom', 'Bottom']].map(function (al) { return { label: al[1], checked: (o.valign || (o.type === 'textbox' ? 'top' : 'middle')) === al[0], action: function () { objects.update(o.id, { valign: al[0] }, 'Align Text'); } }; }) },
            { sep: true }, { label: 'Edit Text', action: function () { objects.editText(o.id); } }];
        } }
      ] },
      { label: 'Arrange', items: [
        { stack: [{ icon: 'front', label: 'Bring Forward', cmd: 'objBringForward' }, { icon: 'back', label: 'Send Backward', cmd: 'objSendBackward' }, { icon: 'rotate', label: 'Rotate', menu: function () { return [
          { label: 'Rotate Right 90°', action: function () { app.cmd('objRotate'); } }, { label: 'Flip Vertical', action: function () { app.cmd('objFlipV'); } }, { label: 'Flip Horizontal', action: function () { app.cmd('objFlipH'); } }]; } }] },
        { stack: [{ label: 'Bring to Front', cmd: 'objBringToFront' }, { label: 'Send to Back', cmd: 'objSendToBack' }, { label: 'Delete', cmd: 'objDelete' }] }
      ] },
      { label: 'Size', items: [{ big: true, icon: 'format', label: 'Size & Properties', cmd: 'objFormat' }] }
    ] }, { after: 'help' });
  });
})(globalThis.OX = globalThis.OX || {});
