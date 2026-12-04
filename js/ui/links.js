/* Hyperlinks: Insert Link dialog (Ctrl/Cmd+K), link rendering (style layer), following links (click on the text,
 * Ctrl/Cmd+click), HYPERLINK() results, context-menu Edit/Open/Remove.
 *   sheet.hyperlinks = Map(cellKey -> {url?: 'https://…' | 'mailto:…', loc?: "Sheet2!A1" | "Name", tip?: 'ScreenTip'}) */
(function (OX) {
  'use strict';
  const h = function () { return OX.h.apply(null, arguments); };
  const KEY = function (r, c) { return r * 16384 + c; };
  const LINK_STYLE = Object.freeze({ color: '#0563C1', u: true });
  const SAFE_URL = /^(https?:|mailto:|ftp:|tel:|file:)/i;

  function linksOf(sheet) { return sheet.hyperlinks instanceof Map ? sheet.hyperlinks : null; }
  function anchorKey(sheet, r, c) { const m = sheet.merges.length ? sheet.mergeAt(r, c) : null; return m ? KEY(m.r1, m.c1) : KEY(r, c); }
  function isHyperlinkFormula(cell) { return !!(cell && cell.f && cell.f.t === 'fn' && String(cell.f.name).toUpperCase() === 'HYPERLINK'); }

  /** The link at a cell: stored link or the target of a HYPERLINK() formula. -> {url?, loc?, tip?, formula?} | null */
  function linkAt(sheet, r, c) {
    const m = linksOf(sheet);
    const k = anchorKey(sheet, r, c);
    if (m && m.size) { const l = m.get(k); if (l) return l; }
    const cell = sheet.cells.get(k);
    if (isHyperlinkFormula(cell) && cell.f.args && cell.f.args[0]) {
      let target = null;
      try {
        const v = sheet.wb.evaluateFormula('=' + OX.Formula.toString(cell.f.args[0]), sheet, Math.floor(k / 16384), k % 16384);
        target = v && v.sheet ? null : v;
        if (Array.isArray(target)) target = target[0] && target[0][0];
      } catch (e) { target = null; }
      if (target === null || target === undefined || target instanceof OX.FormulaError) return null;
      return parseTarget(String(target), true);
    }
    return null;
  }
  function parseTarget(t, formula) {
    t = String(t).trim();
    if (!t) return null;
    if (t[0] === '#') return { loc: t.slice(1), formula: formula };
    if (/^[a-z][a-z0-9+.-]*:/i.test(t)) return { url: t, formula: formula };
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t)) return { url: 'mailto:' + t, formula: formula };
    if (/^www\./i.test(t) || /^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(t)) return { url: 'https://' + t, formula: formula };
    return { loc: t, formula: formula };
  }

  // Display: link color + underline (explicit cell formatting wins, like a cell style).
  OX.styleLayers.push(function (sheet, r, c) {
    const m = sheet.hyperlinks;
    if (m && m.size && m.has(KEY(r, c))) return LINK_STYLE;
    const cell = sheet.cells.get(KEY(r, c));
    return cell && cell.f && cell.f.t === 'fn' && cell.f.name === 'HYPERLINK' ? LINK_STYLE : null;
  });

  function describe(l) {
    if (!l) return '';
    if (l.url) return l.url.replace(/^mailto:/i, '');
    return l.loc;
  }

  const Links = OX.Links = {
    linkAt: linkAt, parseTarget: parseTarget,
    /** Set/replace (or remove with null) the link at a cell, optionally changing its display text. */
    set: function (app, sheet, r, c, link, display) {
      const k = anchorKey(sheet, r, c);
      const rr = Math.floor(k / 16384), cc = k % 16384;
      if (!OX.Protection.check(sheet, 'insertHyperlinks', { r1: rr, c1: cc, r2: rr, c2: cc })) return false;
      app.run(function () {
        app.wb.tx(link ? 'Hyperlink' : 'Remove Hyperlink', function () {
          const m = new Map(linksOf(sheet) || []);
          if (link) m.set(k, link); else m.delete(k);
          app.wb.setProp(sheet, 'hyperlinks', m);
          if (link && display !== undefined && display !== null && display !== sheet.getInput(rr, cc)) {
            OX.Protection.bypass(function () { app.wb.setInput(sheet, rr, cc, display); });
          }
        });
      });
      return true;
    },
    follow: function (app, link) {
      if (!link) return;
      if (link.url) {
        if (!SAFE_URL.test(link.url)) { app.alert('This link can\'t be opened: ' + link.url); return; }
        const w = window.open(link.url, '_blank', 'noopener');
        if (!w && !/^mailto:|^tel:/i.test(link.url)) app.toast('The browser blocked the link. Allow pop-ups to follow links.');
        OX.announce('Opening ' + describe(link));
        return;
      }
      if (link.loc) {
        if (!app.gotoRef(link.loc.replace(/^#/, ''))) app.alert('Reference isn\'t valid: ' + link.loc);
        else OX.announce('Went to ' + link.loc);
      }
    }
  };

  // ---------- Insert / Edit Link dialog ----------
  Links.dialog = function (app) {
    const sheet = app.sheet, a = app.sel.active;
    const k = anchorKey(sheet, a.r, a.c);
    const r = Math.floor(k / 16384), c = k % 16384;
    if (!OX.Protection.check(sheet, 'insertHyperlinks', { r1: r, c1: c, r2: r, c2: c })) return;
    const cur = (linksOf(sheet) && linksOf(sheet).get(k)) || null;
    const cell = sheet.getCell(r, c);
    if (isHyperlinkFormula(cell) && !cur) { app.toast('This link comes from a HYPERLINK formula. Edit the formula to change it.'); return; }
    const v = sheet.getValue(r, c);
    const hasFormula = !!(cell && cell.f);
    let kind = cur ? (cur.loc ? 'place' : /^mailto:/i.test(cur.url || '') ? 'email' : 'web') : 'web';
    const display = h('input', { type: 'text', value: v === null ? '' : String(OX.NumFmt.format(v, (sheet.styleAt(r, c) || {}).nf).text), 'aria-label': 'Text to display', disabled: hasFormula });
    let displayTouched = false;
    display.addEventListener('input', function () { displayTouched = true; });
    const tip = h('input', { type: 'text', value: cur && cur.tip || '', 'aria-label': 'ScreenTip', placeholder: 'Shown when pointing at the link' });
    // web
    const url = h('input', { type: 'text', value: cur && cur.url && !/^mailto:/i.test(cur.url) ? cur.url : '', placeholder: 'https://example.com', 'aria-label': 'Address' });
    // email
    const mm = cur && /^mailto:([^?]*)(\?subject=(.*))?/i.exec(cur.url || '');
    const email = h('input', { type: 'email', value: mm ? decodeURIComponent(mm[1]) : '', placeholder: 'name@example.com', 'aria-label': 'Email address' });
    const subject = h('input', { type: 'text', value: mm && mm[3] ? decodeURIComponent(mm[3]) : '', 'aria-label': 'Subject' });
    // place in document
    const sheetSel = h('select', { 'aria-label': 'Sheet' });
    app.wb.sheets.forEach(function (s) { sheetSel.appendChild(h('option', { value: s.name }, s.name)); });
    app.wb.names.forEach(function (d) { sheetSel.appendChild(h('option', { value: '=' + d.name }, 'Name: ' + d.name)); });
    const cellRef = h('input', { type: 'text', value: 'A1', 'aria-label': 'Cell reference' });
    if (cur && cur.loc) {
      const bang = cur.loc.lastIndexOf('!');
      if (bang > 0) { sheetSel.value = cur.loc.slice(0, bang).replace(/^'|'$/g, '').replace(/''/g, "'"); cellRef.value = cur.loc.slice(bang + 1); }
      else { sheetSel.value = '=' + cur.loc; }
    }
    const syncPlace = function () { cellRef.disabled = sheetSel.value[0] === '='; };
    sheetSel.addEventListener('change', syncPlace); syncPlace();
    const field = function (l, i) { return h('label.field', h('span.field-label', l), i); };
    const pages = {
      web: h('div.link-page', field('Address', url)),
      email: h('div.link-page', field('Email address', email), field('Subject', subject)),
      place: h('div.link-page', field('Sheet or name', sheetSel), field('Cell reference', cellRef))
    };
    const kinds = [['web', 'Web address'], ['email', 'Email'], ['place', 'Place in this document']];
    const seg = h('div.seg', { role: 'radiogroup', 'aria-label': 'Link to' });
    const show = function (kk) {
      kind = kk;
      Object.keys(pages).forEach(function (p) { pages[p].hidden = p !== kk; });
      Array.from(seg.children).forEach(function (b) { const on = b.dataset.kind === kk; b.classList.toggle('on', on); b.setAttribute('aria-checked', on ? 'true' : 'false'); b.tabIndex = on ? 0 : -1; });
    };
    kinds.forEach(function (x) {
      const b = h('button.seg-btn', { type: 'button', role: 'radio', 'data-kind': x[0] }, x[1]);
      b.addEventListener('click', function () { show(x[0]); const f = pages[x[0]].querySelector('input,select'); if (f) f.focus(); });
      b.addEventListener('keydown', function (e) {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        e.preventDefault();
        const i = kinds.findIndex(function (y) { return y[0] === kind; });
        const n = kinds[(i + (e.key === 'ArrowRight' ? 1 : kinds.length - 1)) % kinds.length][0];
        show(n); seg.querySelector('[data-kind="' + n + '"]').focus();
      });
      seg.appendChild(b);
    });
    const autoDisplay = function () { if (!displayTouched && !hasFormula && v === null) display.value = kind === 'web' ? url.value : kind === 'email' ? email.value : (sheetSel.value[0] === '=' ? sheetSel.value.slice(1) : OX.quoteSheetName(sheetSel.value) + '!' + cellRef.value); };
    [url, email, sheetSel, cellRef].forEach(function (i) { i.addEventListener('input', autoDisplay); i.addEventListener('change', autoDisplay); });
    const err = h('div.prot-error', { role: 'alert' });
    const buttons = [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
      let link;
      if (kind === 'web') {
        const t = url.value.trim();
        if (!t) { err.textContent = 'Type a web address.'; url.focus(); return false; }
        link = parseTarget(t);
        if (link && link.loc) link = { url: 'https://' + t };
        if (!SAFE_URL.test(link.url)) { err.textContent = 'Only http, https, mailto, ftp and file links are allowed.'; url.focus(); return false; }
      } else if (kind === 'email') {
        const e = email.value.trim();
        if (!/^[^\s@]+@[^\s@]+$/.test(e)) { err.textContent = 'Type a valid email address.'; email.focus(); return false; }
        link = { url: 'mailto:' + e + (subject.value.trim() ? '?subject=' + encodeURIComponent(subject.value.trim()) : '') };
      } else {
        if (sheetSel.value[0] === '=') link = { loc: sheetSel.value.slice(1) };
        else {
          const ref = cellRef.value.trim().replace(/\$/g, '') || 'A1';
          if (!OX.parseRange(ref)) { err.textContent = 'Type a valid cell reference, such as A1 or B2:C5.'; cellRef.focus(); return false; }
          link = { loc: OX.quoteSheetName(sheetSel.value) + '!' + ref.toUpperCase() };
        }
      }
      delete link.formula;
      if (tip.value.trim()) link.tip = tip.value.trim();
      const disp = hasFormula ? undefined : (display.value === '' ? describe(link) : display.value);
      Links.set(app, sheet, r, c, link, disp);
      OX.announce('Link inserted');
    } }];
    if (cur) buttons.unshift({ label: 'Remove Link', left: true, action: function () { Links.set(app, sheet, r, c, null); OX.announce('Link removed'); } });
    OX.Dialogs.dialog({ title: cur ? 'Edit Link' : 'Insert Link', width: 440, body: [h('div.field-label', 'Link to'), seg, pages.web, pages.email, pages.place,
      h('hr.sep'), field('Text to display', display), field('ScreenTip', tip), err], buttons: buttons });
    show(kind);
    setTimeout(function () { const f = pages[kind].querySelector('input,select'); if (f) { f.focus(); if (f.select) f.select(); } }, 10);
  };

  // ---------- pointer: hover cursor/tooltip, click to follow ----------
  /** Is the point (local grid px) over the link cell's text? */
  function overText(grid, r, c, x) {
    const sh = grid.sheet;
    const v = sh.getValue(r, c);
    if (v === null) return false;
    const m = sh.merges.length ? sh.mergeAt(r, c) : null;
    const rc = m ? grid.cellRectScreen(m.r1, m.c1, m.r2, m.c2) : grid.cellRectScreen(r, c, r, c);
    const st = sh.displayStyle(m ? m.r1 : r, m ? m.c1 : c) || {};
    const text = grid.displayFor(m ? m.r1 : r, m ? m.c1 : c, v, st, rc.w).text;
    const tw = Math.min(grid.measure(OX.fontCss(st, grid.zoom), String(text)), st.wrap ? rc.w : 1e9);
    let ha = st.ha;
    if (!ha || ha === 'general') ha = typeof v === 'number' ? 'right' : (typeof v === 'boolean' ? 'center' : 'left');
    const pad = 3;
    let x0 = ha === 'right' ? rc.x + rc.w - pad - tw : ha === 'center' ? rc.x + (rc.w - tw) / 2 : rc.x + pad + (st.ind || 0) * 9 * grid.zoom;
    if (st.wrap) x0 = rc.x;
    return x >= x0 - 2 && x <= x0 + tw + 2;
  }
  let linkTip = null;
  function showLinkTip(x, y, text) {
    if (!linkTip) { linkTip = h('div.link-tip', { role: 'tooltip' }); document.body.appendChild(linkTip); }
    linkTip.textContent = text;
    linkTip.style.left = (x + 14) + 'px'; linkTip.style.top = (y + 18) + 'px';
    linkTip.style.display = 'block';
  }
  function hideLinkTip() { if (linkTip) linkTip.style.display = 'none'; }

  OX.events.on('init', function (app) {
    const G = OX.Grid.prototype;
    if (!G._oxLinks) {
      G._oxLinks = true;
      const md = G.onMouseDown;
      G.onMouseDown = function (e) {
        const grid = this;
        if (e.button === 0 && !e.shiftKey && !grid.app.editor.active) {
          const p = grid.localXY(e);
          if (p.x <= grid.scroller.clientWidth && p.y <= grid.scroller.clientHeight) {
            const hh = grid.hit(p.x, p.y);
            const link = hh.area === 'cell' ? linkAt(grid.sheet, hh.r, hh.c) : null;
            if (link && (e.ctrlKey || e.metaKey)) { e.preventDefault(); hideLinkTip(); Links.follow(grid.app, link); return; }
            if (link && overText(grid, hh.r, hh.c, p.x) && !grid.resizeTarget(p.x, p.y) && !grid.onSelectionEdge(p.x, p.y)) {
              // Excel: click follows; click-and-hold selects the cell
              const t0 = Date.now(), x0 = e.clientX, y0 = e.clientY;
              const up = function (ev) {
                window.removeEventListener('mouseup', up);
                if (Date.now() - t0 < 500 && Math.abs(ev.clientX - x0) + Math.abs(ev.clientY - y0) < 5) { hideLinkTip(); Links.follow(grid.app, link); }
              };
              window.addEventListener('mouseup', up);
            }
          }
        }
        return md.apply(this, arguments);
      };
      const hv = G.onHover;
      G.onHover = function (e) {
        const res = hv.apply(this, arguments);
        if (this.dragging) { hideLinkTip(); return res; }
        const p = this.localXY(e);
        const hh = this.hit(p.x, p.y);
        const link = hh.area === 'cell' && !this.resizeTarget(p.x, p.y) ? linkAt(this.sheet, hh.r, hh.c) : null;
        if (link && overText(this, hh.r, hh.c, p.x)) {
          this.scroller.style.cursor = 'pointer';
          showLinkTip(e.clientX, e.clientY, (link.tip || describe(link)) + '\n' + 'Click once to follow. Click and hold to select this cell.');
        } else hideLinkTip();
        return res;
      };
    }
    app.gridHost.addEventListener('mouseleave', hideLinkTip);

    const reg = OX.CommandRegistry.register;
    reg({ id: 'insertLink', label: 'Insert Link…', category: 'Insert', shortcut: 'Mod+K', icon: 'link', keywords: 'hyperlink url web address email bookmark anchor', run: function (a) { Links.dialog(a); } });
    reg({ id: 'editLink', label: 'Edit Link…', category: 'Insert', icon: 'link', keywords: 'hyperlink change', run: function (a) { Links.dialog(a); } });
    reg({ id: 'openLink', label: 'Open Link', category: 'Insert', icon: 'link', keywords: 'follow hyperlink go', run: function (a) { const l = linkAt(a.sheet, a.sel.active.r, a.sel.active.c); if (l) Links.follow(a, l); else a.toast('The active cell has no link.'); } });
    reg({ id: 'removeLink', label: 'Remove Hyperlinks', category: 'Insert', keywords: 'delete clear hyperlink unlink', run: function (a) {
      const sh = a.sheet, m = linksOf(sh);
      if (!m || !m.size) return;
      const ks = [];
      m.forEach(function (l, k) { const r = Math.floor(k / 16384), c = k % 16384; if (a.sel.ranges.some(function (g) { return r >= g.r1 && r <= g.r2 && c >= g.c1 && c <= g.c2; })) ks.push(k); });
      if (!ks.length) return;
      if (!a.sel.ranges.every(function (g) { return OX.Protection.check(sh, 'insertHyperlinks', g); })) return;
      a.run(function () { a.wb.tx('Remove Hyperlinks', function () { const n = new Map(m); ks.forEach(function (k) { n.delete(k); }); a.wb.setProp(sh, 'hyperlinks', n); }); });
      OX.announce(ks.length + ' link' + (ks.length > 1 ? 's' : '') + ' removed');
    } });
    // Ctrl/Cmd+K: Insert Link (Excel). Captured before the grid's own handler.
    document.addEventListener('keydown', function (e) {
      if (e.target !== app.keysink || app.editor.active) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 'k' || e.key === 'K')) { e.preventDefault(); e.stopPropagation(); app.cmd('insertLink'); }
    }, true);
    OX.contextMenuHooks = OX.contextMenuHooks || [];
    OX.contextMenuHooks.push(function (items, area, a) {
      if (area !== 'cell') return items;
      const l = linkAt(a.sheet, a.sel.active.r, a.sel.active.c);
      const extra = l ? [{ label: 'Edit Hyperlink…', action: function () { a.cmd('editLink'); }, disabled: !!l.formula }, { label: 'Open Hyperlink', action: function () { a.cmd('openLink'); } }, { label: 'Remove Hyperlink', action: function () { a.cmd('removeLink'); }, disabled: !!l.formula }]
        : [{ label: 'Link…', shortcut: OX.isMac ? '⌘K' : 'Ctrl+K', action: function () { a.cmd('insertLink'); } }];
      const i = items.findIndex(function (it) { return it && /^Format Cells/.test(it.label || ''); });
      items.splice(i >= 0 ? i : items.length, 0, ...extra);
      return items;
    });
  });

  OX.ICONS.link = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M7 9.5 a2.5 2.5 0 0 0 3.5 0 l2.3-2.3 a2.5 2.5 0 0 0 -3.5 -3.5 l-1 1" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><path d="M9 6.5 a2.5 2.5 0 0 0 -3.5 0 l-2.3 2.3 a2.5 2.5 0 0 0 3.5 3.5 l1 -1" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';
})(globalThis.OX = globalThis.OX || {});
