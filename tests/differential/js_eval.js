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
    hidden: G.hidden || [], filtered: G.filtered || [], subtotal: subtotal, formulas: formulas }));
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
