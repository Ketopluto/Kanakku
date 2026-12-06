// usage: jsc <core files> js_eval.js -- grid_inputs.json formulas.hex
const G = JSON.parse(readFile(arguments[0]));
const lines = readFile(arguments[1]).split('\n').filter(Boolean);
const wb = OX.Workbook.create(2);
const s1 = wb.sheets[0], s2 = wb.sheets[1];
wb.renameSheet ? 0 : 0;
G.sheet1.forEach((row, r) => row.forEach((t, c) => { if (t !== '') wb.setInput(s1, r, c, t); }));
G.sheet2.forEach((row, r) => row.forEach((t, c) => { if (t !== '') wb.setInput(s2, r, c, t); }));
(G.hidden || []).forEach(r => s1.hiddenRows.add(r));
(G.filtered || []).forEach(r => s1.filterHidden.add(r));
// a few styles and widths for CELL
const setStyle = (sh, r, c, st) => { const cell = sh.getCell(r, c); cell.s = Object.assign({}, cell.s || {}, st); };
setStyle(s1, 2, 3, { align: 'right' }); setStyle(s1, 3, 3, { align: 'center' }); setStyle(s1, 8, 0, { align: 'fill' });
setStyle(s1, 0, 0, { locked: false }); setStyle(s1, 6, 0, { nf: '#,##0.00_);[Red](#,##0.00)' });
setStyle(s1, 6, 1, { nf: '0.00E+00' }); setStyle(s1, 6, 2, { nf: 'hh:mm:ss AM/PM' }); setStyle(s1, 7, 0, { nf: '[$€-2] #,##0' });
setStyle(s1, 7, 1, { nf: 'dd-mmm' }); setStyle(s1, 7, 2, { nf: '# ?/?' }); setStyle(s1, 7, 3, { nf: '"x"@' });
s1.colWidths.set(2, 120); s1.colWidths.set(4, 3);
wb.recalc(); // the grid's own formulas (row 5)
const f64 = new Float64Array(1), u8 = new Uint8Array(f64.buffer);
const hex = v => { f64[0] = v; let s = ''; for (let i = 7; i >= 0; i--) s += (u8[i] < 16 ? '0' : '') + u8[i].toString(16); return s; };
const enc = s => { const b = unescape(encodeURIComponent(s)); let h = ''; for (let i = 0; i < b.length; i++) { const c = b.charCodeAt(i); h += (c < 16 ? '0' : '') + c.toString(16); } return h; };
function canon(v) {
  if (v === null || v === undefined) return 'B';
  if (typeof v === 'number') return 'N' + hex(v);
  if (typeof v === 'string') return 'S' + enc(v);
  if (typeof v === 'boolean') return v ? 'T' : 'F';
  if (v instanceof OX.FormulaError) return 'E' + v.code;
  if (Array.isArray(v)) return 'A' + v.length + 'x' + v[0].length + '[' + v.map(r => r.map(canon).join(',')).join(';') + ']';
  return '?';
}
// the typed grid values, for the Rust host
if (arguments[2] === 'dump') {
  const dump = sh => { const out = []; for (let r = 0; r < 12; r++) { const row = []; for (let c = 0; c < 6; c++) row.push(canon(sh.getValue(r, c))); out.push(row); } return out; };
  const subtotal = [], formulas = [];
  [G.sheet1, G.sheet2].forEach((g, k) => g.forEach((row, r) => row.forEach((t, c) => { if (/^=./.test(t)) formulas.push([k, r, c, t]); })));
  G.sheet1.forEach((row, r) => row.forEach((t, c) => { if (/^=.*\b(SUBTOTAL|AGGREGATE)\(/i.test(t)) subtotal.push([r, c]); }));
  print(JSON.stringify({ sheet1: dump(s1), sheet2: dump(s2), names: wb.sheets.map(s => s.name),
    hidden: G.hidden || [], filtered: G.filtered || [], subtotal: subtotal, formulas: formulas,
    styles: [s1, s2].map(sh => { const out = []; for (let r = 0; r < 12; r++) for (let c = 0; c < 6; c++) { const st = sh.styleAt(r, c); if (st) out.push([r, c, st.nf === undefined ? null : st.nf, st.align || st.halign || null, st.locked === undefined ? null : st.locked]); } return out; }),
    widths: [s1, s2].map(sh => Array.from(sh.colWidths.entries())) }));
} else {
  const out = [];
  for (const h of lines) {
    let s = ''; for (let i = 0; i < h.length; i += 2) s += String.fromCharCode(parseInt(h.substr(i, 2), 16)); s = decodeURIComponent(escape(s));
    printErr(out.length + ' ' + s); // progress: the last line names a formula that stalls
    let r;
    try { r = canon(wb.evaluateFormula(s, s1, 14, 7)); } catch (e) { r = e instanceof OX.ParseError ? 'PARSE' : 'EXC ' + e.message; }
    out.push(r);
  }
  print(out.join('\n'));
}
