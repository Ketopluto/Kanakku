/* In-cell editor + formula bar, function autocomplete, point mode (click/arrow to insert references). */
(function (OX) {
  'use strict';

  class Editor {
    constructor(app, gridHost, formulaInput) {
      this.app = app;
      this.active = false;
      this.mode = 'enter'; // 'enter' (arrows commit) | 'edit' (arrows move caret) | 'point'
      this.ta = document.createElement('textarea');
      this.ta.rows = 1; // measured at height auto: two rows by default would make every edit two lines tall
      this.ta.className = 'cell-editor';
      this.ta.setAttribute('spellcheck', 'false');
      this.ta.setAttribute('autocomplete', 'off');
      this.ta.setAttribute('autocapitalize', 'off');
      this.ta.style.display = 'none';
      gridHost.appendChild(this.ta);
      this.fb = formulaInput;
      this.ac = document.createElement('div');
      this.ac.className = 'autocomplete';
      this.ac.style.display = 'none';
      document.body.appendChild(this.ac);
      this.tip = document.createElement('div');
      this.tip.className = 'fn-tip';
      this.tip.style.display = 'none';
      document.body.appendChild(this.tip);
      this.acItems = []; this.acIndex = 0;
      this.point = null; // {start, end} of inserted reference text in the formula
      this.focusTarget = this.ta;
      this.bind();
    }

    get text() { return this.ta.value; }
    set text(v) { this.ta.value = v; this.fb.value = v; }

    start(initial, mode, fromFormulaBar) {
      const app = this.app, grid = app.grid;
      if (app.sheetProtected && app.sheetProtected()) return;
      const a = grid.sel.active;
      // spilled cells can't be edited except the anchor
      const anc = app.sheet.spillAnchor(a.r, a.c);
      if (anc && initial !== '') { /* typing over a spilled cell -> creates #SPILL! at anchor, allowed */ }
      this.r = a.r; this.c = a.c; this.sheet = app.sheet;
      this.active = true;
      this.mode = mode || 'enter';
      this.original = app.sheet.getInput(a.r, a.c);
      this.text = initial !== undefined ? initial : this.original;
      this.point = null;
      grid.scrollTo(a.r, a.c);
      this.position();
      this.ta.style.display = 'block';
      this.focusTarget = fromFormulaBar ? this.fb : this.ta;
      this.focus();
      const len = this.text.length;
      try { this.focusTarget.setSelectionRange(len, len); } catch (e) { /* ignore */ }
      this.updateHighlights();
      this.autosize();
      app.onEditStart && app.onEditStart();
      grid.requestRender();
    }

    focus() { this.focusTarget.focus(); }

    position() {
      const grid = this.app.grid, sh = this.app.sheet;
      grid.ensureAxes();
      const m = sh.mergeAt(this.r, this.c);
      const rc = m ? grid.cellRectScreen(m.r1, m.c1, m.r2, m.c2) : grid.cellRectScreen(this.r, this.c, this.r, this.c);
      const st = sh.styleAt(this.r, this.c) || {};
      const z = grid.zoom;
      this.baseRect = rc;
      const ta = this.ta.style;
      ta.left = Math.max(grid.rowHeaderW, rc.x) + 'px';
      ta.top = Math.max(grid.headerH, rc.y) + 'px';
      ta.minWidth = Math.max(20, rc.w - 1) + 'px';
      // the box covers the cell and its gridlines (border-box, a 2 px border); the font shorthand resets
      // line-height to "normal" (taller than a row), so the line is set to what the cell holds
      ta.minHeight = Math.max(10, rc.h + 1) + 'px';
      ta.width = Math.max(20, rc.w - 1) + 'px';
      ta.height = Math.max(10, rc.h + 1) + 'px';
      ta.font = OX.fontCss(st, z);
      ta.lineHeight = Math.max(10, Math.min(Math.round((st.sz || 11) * 4 / 3 * z * 1.25), rc.h - 3)) + 'px';
      ta.color = st.color || '';
      ta.background = st.fill || '';
      ta.fontWeight = st.b ? 'bold' : 'normal';
      ta.fontStyle = st.i ? 'italic' : 'normal';
      ta.textDecoration = st.u ? 'underline' : (st.st ? 'line-through' : 'none');
      ta.textAlign = st.ha === 'center' ? 'center' : st.ha === 'right' ? 'right' : 'left';
      ta.whiteSpace = st.wrap ? 'pre-wrap' : 'pre';
      if (OX.events) OX.events.emit('editor', this); // e.g. syntax-highlight overlay re-aligns
    }

    autosize() {
      if (!this.active) return;
      const grid = this.app.grid;
      const ta = this.ta;
      const st = this.app.sheet.styleAt(this.r, this.c) || {};
      const font = OX.fontCss(st, grid.zoom);
      const lines = ta.value.split('\n');
      let w = 0;
      lines.forEach(function (l) { w = Math.max(w, grid.measure(font, l + 'MM')); });
      const maxW = grid.cssW - parseFloat(ta.style.left) - 4;
      const base = this.baseRect;
      ta.style.width = Math.max(base.w - 1, Math.min(maxW, st.wrap ? base.w - 1 : w + 8)) + 'px';
      ta.style.height = 'auto';
      ta.style.height = Math.max(base.h + 1, ta.scrollHeight + 4) + 'px';
      if (OX.events) OX.events.emit('editor', this);
    }

    isFormula() { return this.text[0] === '=' || ((this.text[0] === '+' || this.text[0] === '-') && this.text.length > 1 && !OX.isNumericString(this.text)); }

    /** Can a click on the grid insert a reference at the caret? */
    canPoint() {
      if (!this.active || !this.isFormula()) return false;
      const el = this.focusTarget;
      const pos = el.selectionStart;
      if (this.point && pos === this.point.end) return true;
      const before = el.value.slice(0, pos).replace(/\s+$/, '');
      return /[=(,+\-*/^&<>:%;{]$/.test(before);
    }

    refText(r1, c1, r2, c2, sheet) {
      let t = OX.rangeAddr(Math.min(r1, r2), Math.min(c1, c2), Math.max(r1, r2), Math.max(c1, c2));
      if (sheet && sheet !== this.sheet) t = OX.quoteSheetName(sheet.name) + '!' + t;
      return t;
    }
    beginPoint(r, c, sheet) {
      const el = this.focusTarget;
      let start, end;
      if (this.point && el.selectionStart === this.point.end) { start = this.point.start; end = this.point.end; }
      else { start = el.selectionStart; end = el.selectionEnd; }
      const m = sheet.mergeAt(r, c);
      const t = m ? this.refText(m.r1, m.c1, m.r2, m.c2, sheet) : this.refText(r, c, r, c, sheet);
      this.replaceRange(start, end, t);
      this.point = { start: start, end: start + t.length, r: r, c: c, r2: r, c2: c, sheet: sheet };
      this.mode = 'point';
    }
    extendPoint(r, c) {
      if (!this.point) return;
      const p = this.point;
      const t = this.refText(p.r, p.c, r, c, p.sheet);
      this.replaceRange(p.start, p.end, t);
      p.end = p.start + t.length; p.r2 = r; p.c2 = c;
    }
    movePoint(dr, dc, extend) {
      const p = this.point;
      const app = this.app;
      if (!p) {
        const a = app.grid.sel.active;
        const r = Math.max(0, a.r + dr), c = Math.max(0, a.c + dc);
        this.beginPoint(r, c, app.sheet);
        app.grid.scrollTo(r, c);
        return;
      }
      if (extend) { const r2 = Math.max(0, p.r2 + dr), c2 = Math.max(0, p.c2 + dc); this.extendPoint(r2, c2); app.grid.scrollTo(r2, c2); }
      else { const r = Math.max(0, p.r + dr), c = Math.max(0, p.c + dc); p.r = r; p.c = c; this.extendPoint(r, c); app.grid.scrollTo(r, c); }
    }
    replaceRange(start, end, t) {
      const el = this.focusTarget;
      const v = el.value;
      const nv = v.slice(0, start) + t + v.slice(end);
      this.text = nv;
      el.focus();
      el.setSelectionRange(start + t.length, start + t.length);
      this.onInput(true);
    }

    onInput(fromPoint) {
      if (!fromPoint) { this.point = null; if (this.mode === 'point') this.mode = 'enter'; }
      this.autosize();
      this.updateHighlights();
      this.updateAutocomplete();
      this.updateTip();
    }

    updateHighlights() {
      const grid = this.app.grid;
      grid.refHighlights = [];
      if (!this.active || !this.isFormula()) { grid.requestRender(); return; }
      let toks;
      try { toks = OX.Formula.tokenize(this.text.slice(1)); } catch (e) { grid.requestRender(); return; }
      let ci = 0, pendingSheet = null;
      const self = this;
      toks.forEach(function (t) {
        if (t.t === 'sheet') { pendingSheet = t.v; return; }
        if (t.t === 'refstr') {
          const r = OX.parseRange(t.v.replace(/\$/g, ''));
          const sh = pendingSheet ? self.app.wb.getSheet(pendingSheet) : self.sheet;
          if (r && sh) grid.refHighlights.push({ r1: r.r1, c1: r.c1, r2: r.r2, c2: r.c2, sheetId: sh.id, color: OX.REF_COLORS[ci++ % OX.REF_COLORS.length] });
        }
        pendingSheet = null;
      });
      this.fb.style.color = '';
      grid.requestRender();
    }

    currentWord() {
      const el = this.focusTarget;
      const pos = el.selectionStart;
      const before = el.value.slice(0, pos);
      const m = /(^|[=(,+\-*/^&<>: ;{])([A-Za-z_][A-Za-z0-9_.]*)$/.exec(before);
      if (!m) return null;
      // inside a string literal?
      const quotes = (before.match(/"/g) || []).length;
      if (quotes % 2) return null;
      return { word: m[2], start: pos - m[2].length, end: pos };
    }

    updateAutocomplete() {
      if (!this.active || !this.isFormula()) { this.hideAC(); return; }
      const w = this.currentWord();
      if (!w || w.word.length < 1) { this.hideAC(); return; }
      const up = w.word.toUpperCase();
      const names = Object.keys(OX.Functions).filter(function (n) { return n.indexOf(up) === 0; }).sort();
      const defNames = [];
      this.app.wb.names.forEach(function (d) { if (d.name.toUpperCase().indexOf(up) === 0) defNames.push(d.name); });
      const items = defNames.map(function (n) { return { name: n, kind: 'name' }; }).concat(names.slice(0, 50).map(function (n) { return { name: n, kind: 'fn' }; }));
      if (!items.length || (items.length === 1 && items[0].name.toUpperCase() === up && items[0].kind === 'name')) { this.hideAC(); return; }
      this.acItems = items; this.acIndex = 0; this.acWord = w;
      const self = this;
      this.ac.innerHTML = '';
      items.forEach(function (it, i) {
        const d = document.createElement('div');
        d.className = 'ac-item' + (i === 0 ? ' sel' : '');
        const help = OX.FnHelp && OX.FnHelp[it.name];
        d.innerHTML = '<span class="ac-icon">' + (it.kind === 'fn' ? 'ƒ' : '▦') + '</span><b></b>';
        d.querySelector('b').textContent = it.name;
        if (help) { const s = document.createElement('span'); s.className = 'ac-desc'; s.textContent = help.d; d.appendChild(s); }
        d.addEventListener('mousedown', function (e) { e.preventDefault(); self.acIndex = i; self.acceptAC(); });
        self.ac.appendChild(d);
      });
      const r = this.focusTarget.getBoundingClientRect();
      this.ac.style.left = r.left + 'px';
      this.ac.style.top = (r.bottom + 2) + 'px';
      this.ac.style.display = 'block';
    }
    hideAC() { this.ac.style.display = 'none'; this.acItems = []; }
    moveAC(d) {
      if (!this.acItems.length) return;
      this.acIndex = (this.acIndex + d + this.acItems.length) % this.acItems.length;
      Array.from(this.ac.children).forEach(function (el, i) { el.classList.toggle('sel', i === this.acIndex); }, this);
      const sel = this.ac.children[this.acIndex];
      if (sel && sel.scrollIntoView) sel.scrollIntoView({ block: 'nearest' });
    }
    acceptAC() {
      const it = this.acItems[this.acIndex];
      if (!it) return;
      const w = this.acWord;
      const t = it.kind === 'fn' ? it.name + '(' : it.name;
      this.replaceRange(w.start, w.end, t);
      this.hideAC();
      this.updateTip();
    }

    /** Show function argument help for the innermost function call around the caret. */
    updateTip() {
      if (!this.active || !this.isFormula() || !OX.FnHelp) { this.tip.style.display = 'none'; return; }
      const el = this.focusTarget;
      const before = el.value.slice(0, el.selectionStart);
      // find innermost unclosed '(' outside strings
      let depth = 0, inStr = false, argIdx = 0;
      let fnName = null;
      for (let i = before.length - 1; i >= 0; i--) {
        const ch = before[i];
        if (ch === '"') { inStr = !inStr; continue; }
        if (inStr) continue;
        if (ch === ')') depth++;
        else if (ch === '(') {
          if (depth === 0) { const m = /([A-Za-z_][A-Za-z0-9_.]*)\s*$/.exec(before.slice(0, i)); fnName = m ? m[1].toUpperCase() : null; break; }
          depth--;
        } else if (ch === ',' && depth === 0) argIdx++;
      }
      const help = fnName && OX.FnHelp[fnName];
      if (!help) { this.tip.style.display = 'none'; return; }
      const args = help.a.split(/,\s*/);
      this.tip.innerHTML = '';
      const b = document.createElement('span'); b.textContent = fnName + '('; this.tip.appendChild(b);
      const self = this;
      args.forEach(function (a, i) {
        const s = document.createElement('span');
        s.textContent = a + (i < args.length - 1 ? ', ' : '');
        if (i === argIdx || (a.indexOf('...') >= 0 && argIdx >= i && i === args.length - 1)) s.className = 'cur';
        self.tip.appendChild(s);
      });
      this.tip.appendChild(document.createTextNode(')'));
      const r = this.focusTarget.getBoundingClientRect();
      this.tip.style.left = r.left + 'px';
      this.tip.style.top = (r.top - 26) + 'px';
      this.tip.style.display = 'block';
    }

    commit(move) {
      if (!this.active) return true;
      const app = this.app;
      let text = this.text;
      if (OX.BigUI && OX.BigUI.isBig(this.sheet)) {
        // data tables: values go to the columnar store; formulas become calculated columns
        if (text !== this.original) OX.BigUI.commitEdit(app, this.sheet, this.r, this.c, text);
        this.close();
        if (move) app.moveAfterEntry(move);
        return true;
      }
      if ((text[0] === '+' || text[0] === '-') && text.length > 1 && !OX.isNumericString(text) && !OX.NumFmt.parseInput(text).fmt && typeof OX.NumFmt.parseInput(text).value === 'string') {
        // "+A1" style formula entry
        try { OX.Formula.parse('=' + text); text = '=' + text; } catch (e) { /* keep text */ }
      }
      if (text[0] === '=') {
        // auto-close parentheses like Excel
        let depth = 0, inStr = false;
        for (const ch of text) { if (ch === '"') inStr = !inStr; else if (!inStr && ch === '(') depth++; else if (!inStr && ch === ')') depth--; }
        if (depth > 0 && !inStr) text += ')'.repeat(depth);
      }
      if (text !== this.original || this.ctrlEnter) {
        // data validation
        const bad = OX.Ops.validate(app.wb, this.sheet, this.r, this.c, text);
        if (bad) {
          app.alert(bad, 'Data Validation');
          this.focus();
          return false;
        }
        let res;
        const sel = app.grid.range;
        const multi = this.ctrlEnter && !(sel.r1 === sel.r2 && sel.c1 === sel.c2);
        try {
          if (multi) {
            OX.Ops.fillInput(app.wb, this.sheet, sel, text, this.r, this.c);
            res = { ok: true };
          } else {
            res = app.wb.tx('Typing', function () { return app.wb.setInput(app.sheet, this.r, this.c, text); }.bind(this));
          }
        } catch (e) {
          res = { ok: false, error: e.message };
        }
        if (!res.ok) {
          app.alert('There\'s a problem with this formula.\n\n' + (res.error || ''), 'Formula error');
          this.focus();
          return false;
        }
        if (this.mode !== 'point' && app.wb.calcMode !== 'manual') { /* recalculated by tx */ }
      }
      this.close();
      if (move) app.moveAfterEntry(move);
      return true;
    }

    cancel() { this.close(); }

    close() {
      this.active = false;
      this.ctrlEnter = false;
      this.ta.style.display = 'none';
      this.ta.value = '';
      this.hideAC();
      this.tip.style.display = 'none';
      this.point = null;
      const grid = this.app.grid;
      grid.refHighlights = [];
      this.app.onEditEnd && this.app.onEditEnd();
      this.app.focusGrid();
      grid.requestRender();
      if (OX.events) OX.events.emit('editor', this);
    }

    bind() {
      const self = this, ta = this.ta, fb = this.fb;
      const onInput = function (src, other) {
        return function () { other.value = src.value; self.onInput(); };
      };
      ta.addEventListener('input', onInput(ta, fb));
      fb.addEventListener('input', function () {
        if (!self.active) { self.start(fb.value, 'edit', true); return; }
        ta.value = fb.value; self.onInput();
      });
      fb.addEventListener('focus', function () {
        if (!self.active && !self.app.sheetProtected()) {
          const v = self.app.sheet.getInput(self.app.grid.sel.active.r, self.app.grid.sel.active.c);
          self.start(v, 'edit', true);
        } else { self.focusTarget = fb; }
      });
      ta.addEventListener('focus', function () { self.focusTarget = ta; });
      const keydown = function (e) { self.onKeyDown(e); };
      ta.addEventListener('keydown', keydown);
      fb.addEventListener('keydown', keydown);
      ta.addEventListener('click', function () { if (self.mode === 'enter') self.mode = 'edit'; self.point = null; self.updateTip(); });
      fb.addEventListener('click', function () { self.mode = 'edit'; self.point = null; self.updateTip(); });
      ta.addEventListener('blur', function () { setTimeout(function () { if (document.activeElement !== fb && document.activeElement !== ta) { self.hideAC(); } }, 100); });
    }

    onKeyDown(e) {
      const app = this.app;
      const mod = e.ctrlKey || e.metaKey;
      if (this.ac.style.display === 'block' && this.acItems.length) {
        if (e.key === 'ArrowDown') { e.preventDefault(); this.moveAC(1); return; }
        if (e.key === 'ArrowUp') { e.preventDefault(); this.moveAC(-1); return; }
        if (e.key === 'Tab') { e.preventDefault(); this.acceptAC(); return; }
        if (e.key === 'Escape') { e.preventDefault(); this.hideAC(); return; }
      }
      if (OX.Keymap && OX.Keymap.handle(app, e, 'edit')) return;
      switch (e.key) {
        case 'Enter':
          if (e.altKey || (OX.isMac && e.ctrlKey && e.altKey)) {
            // newline inside cell
            e.preventDefault();
            const el = this.focusTarget, s = el.selectionStart;
            this.replaceRange(s, el.selectionEnd, '\n');
            this.point = null;
            const st = app.sheet.styleAt(this.r, this.c);
            if (!st || !st.wrap) this.wantWrap = true;
            return;
          }
          e.preventDefault();
          if (mod) { this.ctrlEnter = true; this.commit(null); return; }
          if (this.wantWrap) { const r = this.r, c = this.c; this.wantWrap = false; const ok = this.commit(e.shiftKey ? 'up' : 'down'); if (ok) OX.Ops.applyStyle(app.wb, app.sheet, { r1: r, c1: c, r2: r, c2: c }, { wrap: true }); return; }
          this.commit(e.shiftKey ? 'up' : 'down');
          return;
        case 'Tab':
          e.preventDefault();
          this.commit(e.shiftKey ? 'left' : 'right');
          return;
        case 'Escape':
          e.preventDefault();
          this.cancel();
          return;
        case 'F2':
          e.preventDefault();
          this.mode = this.mode === 'edit' ? 'enter' : 'edit';
          app.setStatus(this.mode === 'edit' ? 'Edit' : 'Enter');
          return;
        case 'F4':
          e.preventDefault();
          this.cycleAbsolute();
          return;
        case 'ArrowUp': case 'ArrowDown': case 'ArrowLeft': case 'ArrowRight': {
          if (this.focusTarget === this.fb && this.mode !== 'point') return;
          const d = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[e.key];
          if ((this.mode === 'enter' || this.mode === 'point') && this.canPoint()) { e.preventDefault(); this.movePoint(d[0], d[1], e.shiftKey); return; }
          if (this.mode === 'enter') {
            e.preventDefault();
            this.commit(e.key === 'ArrowUp' ? 'up' : e.key === 'ArrowDown' ? 'down' : e.key === 'ArrowLeft' ? 'left' : 'right');
          }
          return;
        }
      }
      if (mod && (e.key === 'z' || e.key === 'Z') && !this.text) { e.preventDefault(); this.cancel(); app.undo(); }
    }

    /** F4: cycle $ anchoring of the reference at the caret. */
    cycleAbsolute() {
      const el = this.focusTarget;
      const v = el.value, pos = el.selectionStart;
      const re = /(\$?[A-Za-z]{1,3}\$?\d+)(:\$?[A-Za-z]{1,3}\$?\d+)?/g;
      let m;
      while ((m = re.exec(v))) {
        const s = m.index, e = s + m[0].length;
        if (pos >= s && pos <= e) {
          const cycle = function (ref) {
            const mm = /^(\$?)([A-Za-z]{1,3})(\$?)(\d+)$/.exec(ref);
            if (!mm) return ref;
            const ca = !!mm[1], ra = !!mm[3];
            // A1 -> $A$1 -> A$1 -> $A1 -> A1
            let nc, nr;
            if (!ca && !ra) { nc = true; nr = true; } else if (ca && ra) { nc = false; nr = true; } else if (!ca && ra) { nc = true; nr = false; } else { nc = false; nr = false; }
            return (nc ? '$' : '') + mm[2] + (nr ? '$' : '') + mm[4];
          };
          const parts = m[0].split(':');
          const out = parts.map(cycle).join(':');
          this.replaceRange(s, e, out);
          el.setSelectionRange(s + out.length, s + out.length);
          return;
        }
      }
    }
  }
  OX.Editor = Editor;
})(globalThis.OX = globalThis.OX || {});
