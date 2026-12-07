// usage: jsc <core files> js_book.js -- steps.json
// Replays edit steps in the v0 engine; after each prints the window's values (2 sheets x 14 rows x 8 columns)
// and the circular-reference list, in the canonical form of book_steps.rs.
const steps = JSON.parse(readFile(arguments[0]));
const wb = OX.Workbook.create(2);
const f64 = new Float64Array(1), u8 = new Uint8Array(f64.buffer);
const hex = v => { f64[0] = v; let s = ''; for (let i = 7; i >= 0; i--) s += (u8[i] < 16 ? '0' : '') + u8[i].toString(16); return s; };
const enc = s => { const b = unescape(encodeURIComponent(s)); let h = ''; for (let i = 0; i < b.length; i++) { const c = b.charCodeAt(i); h += (c < 16 ? '0' : '') + c.toString(16); } return h; };
function canon(v) {
  if (v === null || v === undefined) return 'B';
  if (typeof v === 'number') return 'N' + hex(v);
  if (typeof v === 'string') return 'S' + enc(v);
  if (typeof v === 'boolean') return v ? 'T' : 'F';
  if (v instanceof OX.FormulaError) return 'E' + v.code;
  return '?';
}
const out = [];
steps.forEach((st, i) => {
  printErr(i + ' ' + JSON.stringify(st));
  try {
    if (st.op === 'set') wb.tx('t', () => wb.setInput(wb.sheets[st.s], st.r, st.c, st.t));
    else if (st.op === 'multi') wb.tx('m', () => st.sets.forEach(x => wb.setInput(wb.sheets[x.s], x.r, x.c, x.t)));
    else if (st.op === 'style') wb.tx('s', () => wb.setStyle(wb.sheets[st.s], st.r, st.c, st.nf === null ? null : { nf: st.nf }));
    else if (st.op === 'filter') wb.tx('f', () => wb.setSetMember(wb.sheets[st.s].filterHidden, st.r, st.on));
    else if (st.op === 'merge') OX.Ops.merge(wb, wb.sheets[st.s], { r1: st.rect[0], c1: st.rect[1], r2: st.rect[2], c2: st.rect[3] }, 'merge');
    else if (st.op === 'bandstyle') wb.tx('b', () => wb.setMapValue(wb.sheets[st.s][st.axis === 'row' ? 'rowStyles' : 'colStyles'], st.i, st.nf === null ? null : { nf: st.nf }));
    else if (st.op === 'shift') OX.Ops.shift(wb, wb.sheets[st.s], st.axis, st.at, st.count);
    else if (st.op === 'shiftcells') OX.Ops.shiftCells(wb, wb.sheets[st.s], { r1: st.rect[0], c1: st.rect[1], r2: st.rect[2], c2: st.rect[3] }, st.dir);
    else if (st.op === 'applystyle') OX.Ops.applyStyle(wb, wb.sheets[st.s], { r1: st.rect[0], c1: st.rect[1], r2: st.rect[2], c2: st.rect[3] }, st.patch);
    else if (st.op === 'clear') OX.Ops.clear(wb, wb.sheets[st.s], { r1: st.rect[0], c1: st.rect[1], r2: st.rect[2], c2: st.rect[3] }, st.what);
    else if (st.op === 'fillinput') OX.Ops.fillInput(wb, wb.sheets[st.s], { r1: st.rect[0], c1: st.rect[1], r2: st.rect[2], c2: st.rect[3] }, st.t, st.r0, st.c0);
    else if (st.op === 'sort') OX.Ops.sort(wb, wb.sheets[st.s], { r1: st.rect[0], c1: st.rect[1], r2: st.rect[2], c2: st.rect[3] }, st.keys, st.header);
    else if (st.op === 'dedup') OX.Ops.removeDuplicates(wb, wb.sheets[st.s], { r1: st.rect[0], c1: st.rect[1], r2: st.rect[2], c2: st.rect[3] }, st.cols, st.header);
    else if (st.op === 't2c') OX.Ops.textToColumns(wb, wb.sheets[st.s], { r1: st.rect[0], c1: st.rect[1], r2: st.rect[2], c2: st.rect[1] }, st.d);
    else if (st.op === 'replace') OX.Ops.replaceAll(wb, wb.sheets[st.s], st.q, st.repl, st.opts);
    else if (st.op === 'fill') OX.Ops.fill(wb, wb.sheets[st.s], { r1: st.rect[0], c1: st.rect[1], r2: st.rect[2], c2: st.rect[3] }, { r1: st.target[0], c1: st.target[1], r2: st.target[2], c2: st.target[3] }, st.copy);
    else if (st.op === 'paste') {
      const clip = OX.Ops.copy(wb, wb.sheets[st.s], { r1: st.rect[0], c1: st.rect[1], r2: st.rect[2], c2: st.rect[3] }, st.cut);
      OX.Ops.paste(wb, wb.sheets[st.ts], { r1: st.target[0], c1: st.target[1], r2: st.target[2], c2: st.target[3] }, clip, st.mode);
    }
    else if (st.op === 'rename') wb.tx('r', () => wb.renameSheet(wb.sheets[st.s], st.name));
    else if (st.op === 'resheet') wb.tx('r', () => { const nm = wb.sheets[st.s].name; wb.removeSheet(wb.sheets[st.s]); wb.addSheet(nm, st.s); });
    else if (st.op === 'movesheet') wb.tx('m', () => wb.moveSheet(wb.sheets[st.s], 1 - st.s));
    else if (st.op === 'note') wb.tx('n', () => wb.setNote(wb.sheets[st.s], st.r, st.c, st.note));
    else if (st.op === 'borders') OX.Ops.applyBorders(wb, wb.sheets[st.s], { r1: st.rect[0], c1: st.rect[1], r2: st.rect[2], c2: st.rect[3] }, st.preset, st.color, st.line);
    else if (st.op === 'copytext') OX.Ops.pasteText(wb, wb.sheets[st.ts], { r1: st.at[0], c1: st.at[1] }, OX.Ops.parseTSV(OX.Ops.toTSV(wb, wb.sheets[st.s], { r1: st.rect[0], c1: st.rect[1], r2: st.rect[2], c2: st.rect[3] })));
    else if (st.op === 'pastetext') OX.Ops.pasteText(wb, wb.sheets[st.s], { r1: st.at[0], c1: st.at[1] }, OX.Ops.parseTSV(st.text));
    else if (st.op === 'cf') wb.tx('cf', () => wb.setProp(wb.sheets[st.s], 'condFormats', wb.sheets[st.s].condFormats.concat([st.rule])));
    else if (st.op === 'dv') wb.tx('dv', () => wb.setProp(wb.sheets[st.s], 'validations', wb.sheets[st.s].validations.concat([st.rule])));
    else if (st.op === 'unmerge') OX.Ops.unmerge(wb, wb.sheets[st.s], { r1: st.rect[0], c1: st.rect[1], r2: st.rect[2], c2: st.rect[3] });
    else if (st.op === 'name') wb.tx('n', () => wb.defineName(st.n, st.f, st.scope));
    else if (st.op === 'delname') wb.tx('d', () => wb.deleteName(st.n, st.scope));
    else if (st.op === 'hide') wb.tx('h', () => wb.setSetMember(wb.sheets[st.s].hiddenRows, st.r, st.on));
  } catch (e) { /* refused, as the Rust side */ }
  const cells = [];
  wb.sheets.forEach(sh => { for (let r = 0; r < 14; r++) for (let c = 0; c < 8; c++) cells.push(canon(sh.getValue(r, c))); });
  // what the cells hold: formula text or the stored constant (structural changes must move the same cells)
  const held = [];
  wb.sheets.forEach(sh => { for (let r = 0; r < 14; r++) for (let c = 0; c < 8; c++) { const x = sh.cells.get(r * 16384 + c); held.push(!x ? 'B' : x.f ? 'F' + enc(OX.Formula.toString(x.f)) : canon(x.v === undefined ? null : x.v)); } });
  // merges, sorted (they block spills)
  const merges = wb.sheets.map(sh => sh.merges.map(m => [m.r1, m.c1, m.r2, m.c2].join(' ')).sort().join(';')).join('/');
  // each window cell as typed (getInput) and as shown (displayText)
  const typed = [], shown = [];
  wb.sheets.forEach(sh => { for (let r = 0; r < 14; r++) for (let c = 0; c < 8; c++) { typed.push(enc(sh.getInput(r, c))); shown.push(enc(OX.Ops.displayText(sh, r, c))); } });
  // notes and the style in effect (keys sorted), each window cell; sheet names and defined names
  const canonJSON = x => x === null || typeof x !== 'object' ? JSON.stringify(x) : Array.isArray(x) ? '[' + x.map(canonJSON).join(',') + ']' : '{' + Object.keys(x).sort().map(k => JSON.stringify(k) + ':' + canonJSON(x[k])).join(',') + '}';
  const notes = [], styles = [];
  wb.sheets.forEach(sh => { for (let r = 0; r < 14; r++) for (let c = 0; c < 8; c++) { const x = sh.cells.get(r * 16384 + c); notes.push(enc(x && x.n ? x.n : '')); const st = sh.styleAt(r, c); styles.push(enc(st && Object.keys(st).length ? canonJSON(st) : '')); } });
  // conditional formatting and validation of each window cell (validation: the verdict on sample inputs and
  // a list's choices)
  const SAMPLES = ['5', 'abc', '', '12', '2.5', '=1', 'A', 'b', 'x, y'];
  const cond = [], valid = [];
  wb.sheets.forEach(sh => {
    const ev = OX.Ops.condFormatEvaluator(wb, sh);
    for (let r = 0; r < 14; r++) for (let c = 0; c < 8; c++) {
      const x = ev ? ev(r, c) : null;
      cond.push(enc(!x ? '' : [x.style ? canonJSON(x.style) : '', x.bar ? String(x.bar.pct) + ' ' + x.bar.color : '', x.scale || '', x.icon === undefined ? '' : String(x.icon)].join('/')));
      const rule = OX.Ops.validationAt(sh, r, c);
      valid.push(enc(!rule ? '' : SAMPLES.map(t => { const m = OX.Ops.validate(wb, sh, r, c, t); return m === null ? 'ok' : m; }).join(';') + (rule.type === 'list' ? '|' + OX.Ops.validationList(wb, sh, rule, r, c).join(';') : '')));
    }
  });
  // each rule's areas and the rest of it (its formulas as rewritten by inserts, deletes and renames)
  const ranges = rs => rs.map(x => { const rest = Object.assign({}, x); delete rest.ranges; return x.ranges.map(g => [g.r1, g.c1, g.r2, g.c2].join(' ')).join(',') + ' ' + canonJSON(rest); }).join(';');
  const book = wb.sheets.map(sh => sh.name + '[' + ranges(sh.condFormats) + '][' + ranges(sh.validations) + ']').join('/') + ':' + Array.from(wb.names.entries()).map(e => e[0] + '=' + OX.Formula.toString(e[1].ast)).sort().join(';');
  out.push(cells.join(',') + '|' + wb.circular.join(';') + '|' + held.join(',') + '|' + merges + '|' + typed.join(',') + '|' + shown.join(',') + '|' + notes.join(',') + '|' + styles.join(',') + '|' + enc(book) + '|' + cond.join(',') + '|' + valid.join(','));
});
print(out.join('\n'));
