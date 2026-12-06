// SPDX-License-Identifier: MIT OR Apache-2.0
// Lists v0's registered functions as `NAME min max` lines (max `-` when unbounded), sorted.
const out = Object.keys(OX.Functions).sort().map(function (n) {
  const d = OX.Functions[n];
  const max = d.max === undefined || d.max === Infinity ? '-' : String(d.max);
  return n + ' ' + (d.min || 0) + ' ' + max + (OX.VOLATILE[n] ? ' volatile' : '');
});
print(out.join('\n'));
