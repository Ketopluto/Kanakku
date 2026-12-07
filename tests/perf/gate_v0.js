// Performance gate, v0 side (run by tests/perf/gate.sh in JavaScriptCore): builds the workbook gate_rs builds
// and prints the time of a full recalculation and of an incremental one after an edit at the top.
// Usage (from legacy/): jsc <core files> ../tests/perf/gate_v0.js -- chain|mixed N
const kind = arguments[0], N = parseInt(arguments[1], 10);
const wb = OX.Workbook.create(1), sh = wb.sheets[0];
const t0 = Date.now();
wb.calcMode = 'manual'; // build without recalculating
wb.tx('build', function () {
  if (kind === 'chain') {
    wb.setInput(sh, 0, 0, '1');
    for (let r = 1; r < N; r++) wb.setInput(sh, r, 0, '=A' + r + '+1');
  } else {
    // N formulas, five a row: arithmetic, a link to the row above, IF, SUM over the row, ROUND
    const rows = Math.ceil(N / 5);
    for (let r = 0; r < rows; r++) {
      const i = r + 1;
      wb.setInput(sh, r, 0, String(i % 97));
      wb.setInput(sh, r, 1, '=A' + i + '*2');
      wb.setInput(sh, r, 2, i === 1 ? '=B1+A1' : '=B' + i + '+C' + (i - 1) + '/1000');
      wb.setInput(sh, r, 3, '=IF(C' + i + '>100,C' + i + '-1,C' + i + '+1)');
      wb.setInput(sh, r, 4, '=SUM(A' + i + ':D' + i + ')');
      wb.setInput(sh, r, 5, '=ROUND(E' + i + '/3,2)');
    }
  }
});
wb.calcMode = 'auto';
const built = Date.now() - t0;
let t = Date.now();
wb._fullRecalc();
wb._needsCalc = false; // the build was calculated by the full pass just timed
const full = Date.now() - t;
const last = kind === 'chain' ? sh.getValue(N - 1, 0) : sh.getValue(Math.ceil(N / 5) - 1, 5);
t = Date.now();
wb.tx('edit', function () { wb.setInput(sh, 0, 0, '5'); });
const incr = Date.now() - t;
const last2 = kind === 'chain' ? sh.getValue(N - 1, 0) : sh.getValue(Math.ceil(N / 5) - 1, 5);
t = Date.now();
wb.tx('edit', function () { wb.setInput(sh, 0, 0, '6'); });
const again = Date.now() - t;
const lastRow = kind === 'chain' ? N - 1 : Math.ceil(N / 5) - 1;
t = Date.now();
wb.tx('edit', function () { wb.setInput(sh, lastRow, 0, kind === 'chain' ? '7' : '3'); });
const local = Date.now() - t;
print(JSON.stringify({ engine: 'v0', kind: kind, n: N, build_ms: built, full_ms: full, edit_ms: incr, again_ms: again, local_ms: local, last: last, after_edit: last2, end: sh.getValue(lastRow, kind === 'chain' ? 0 : 5) }));
