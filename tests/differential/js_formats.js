// usage: jsc <core files> js_formats.js -- pairs.txt   (see gen_formats.py); prints one canonical result per line
const lines = readFile(arguments[0]).split('\n').filter(Boolean);
const unhex = h => { let s = ''; for (let i = 0; i < h.length; i += 2) s += String.fromCharCode(parseInt(h.substr(i, 2), 16)); return decodeURIComponent(escape(s)); };
const enc = s => { const b = unescape(encodeURIComponent(s)); let h = ''; for (let i = 0; i < b.length; i++) { const c = b.charCodeAt(i); h += (c < 16 ? '0' : '') + c.toString(16); } return h; };
const out = [];
for (const line of lines) {
  const [vh, ch] = line.split('\t');
  const k = vh[0], rest = vh.slice(1);
  let v;
  if (k === 'N') { const dv = new DataView(new ArrayBuffer(8)); for (let i = 0; i < 8; i++) dv.setUint8(i, parseInt(rest.substr(i * 2, 2), 16)); v = dv.getFloat64(0); }
  else if (k === 'S') v = unhex(rest);
  else if (k === 'T') v = true; else if (k === 'F') v = false; else if (k === 'B') v = null;
  else v = OX.Err[{ '#N/A': 'NA', '#DIV/0!': 'DIV0' }[rest]];
  let r;
  try {
    const f = OX.NumFmt.format(v, unhex(ch));
    r = enc(f.text) + ' ' + (f.color || '-') + ' ' + (f.fill ? f.fill.pos : '-') + ' ' + (f.overflow ? 'O' : '-');
  } catch (e) { r = 'EXC ' + e.message; }
  out.push(r);
}
print(out.join('\n'));
