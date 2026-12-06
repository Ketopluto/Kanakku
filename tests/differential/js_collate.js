// usage: jsc js_collate.js -- pairs.txt   (prints localeCompare sign, base sensitivity, for each pair)
const unhex = h => { let s = ''; for (let i = 0; i < h.length; i += 2) s += String.fromCharCode(parseInt(h.substr(i, 2), 16)); return decodeURIComponent(escape(s)); };
const out = [];
for (const line of readFile(arguments[0]).split('\n')) {
  if (!line) continue;
  const [a, b] = line.split(' ').map(x => unhex(x || ''));
  const c = a.localeCompare(b, undefined, { sensitivity: 'base', numeric: false });
  out.push(c < 0 ? -1 : c > 0 ? 1 : 0);
}
print(out.join('\n'));
