const lines = readFile(arguments[0]).split('\n').filter(Boolean);
function strOfHex(h) { let b = ''; for (let i = 0; i < h.length; i += 2) b += String.fromCharCode(parseInt(h.substr(i, 2), 16)); return decodeURIComponent(escape(b)); }
const out = [];
for (const h of lines) {
  const s = strOfHex(h.trim());
  try { const ast = OX.Formula.parse(s); out.push(JSON.stringify(ast) + '\t' + OX.Formula.toString(ast)); }
  catch (e) { out.push('ERR'); }
}
print(out.join('\n'));
