// usage: jsc util.js dates.js numfmt.js parser.js js_adjust.js -- cases.jsonl
// Applies each case's sheet change with the v0 parser's transforms; prints formula|changed|lossy per line.
const F = OX.Formula;
const out = [];
readFile(arguments[0]).split('\n').filter(Boolean).forEach(function (line) {
  const x = JSON.parse(line);
  let ast;
  try { ast = F.parse(x.f); } catch (e) { out.push('PARSE'); return; }
  let r;
  if (x.op === 'structure') r = F.adjustForStructure(ast, { sheet: x.sheet, hostSheet: x.host, axis: x.axis, at: x.at, count: x.count });
  else if (x.op === 'move') r = F.adjustForMove(ast, { sheet: x.sheet, hostSheet: x.host, r1: x.rect[0], c1: x.rect[1], r2: x.rect[2], c2: x.rect[3], dr: x.dr, dc: x.dc, toSheet: x.to });
  else if (x.op === 'rename') r = F.renameSheet(ast, x.old, x.new);
  else r = F.deleteSheetRefs(ast, x.name);
  out.push(F.toString(r.ast) + '|' + !!r.changed + '|' + !!r.lossy);
});
print(out.join('\n'));
