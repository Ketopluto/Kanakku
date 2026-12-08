// Grid smoothness benchmark in the app (measured, not guessed). On the opened data table and on a fresh normal
// workbook it builds (50k rows x 20 columns of numbers, text, dates, formulas, styles, borders, merges, wrapped
// text, conditional formats and a frozen pane), it scrolls, holds arrow keys, pages and drag-selects the way a
// person does (one step per display frame, each arriving between frames like an input event) and logs, per
// scenario:
//   gap      time between display frames (rAF timestamps; ~16.7 ms at 60 Hz): what the eye sees
//   long     frames whose gap exceeded 16.7 ms by a quarter or more (a dropped frame)
//   paint    time in grid.render() (the canvas repaint) per frame
//   input    time in the input handler (keydown / mousemove / scroll step)
//   work     input + paint per step (main-thread work the step caused)
//   lat      from the input to the end of the repaint that shows it
// and a synchronous sweep (repaint at 100 scroll positions back to back) for a precise mean paint cost.
// Usage: KANAKKU_APP=$PWD/target/release/desktop bash tests/app/run_app_check.sh <csv> tests/app/grid_perf.js 600
// A larger CSV (e.g. 200k rows of the same 6 columns) gives the data-table scenarios more rows to scroll through.
const app = OX.app;
const g = app.grid;
const raf = () => new Promise(r => requestAnimationFrame(r));
const between = () => new Promise(r => setTimeout(r, 0));
const pct = (a, p) => { if (!a.length) return 0; const s = a.slice().sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))]; };
const f1 = (x) => x.toFixed(1);
const f2 = (x) => x.toFixed(2);

// ---- instrumentation: the repaint, and an independent frame clock ----
const paints = [];   // {t0, d}
const render0 = g.render;
g.render = function () { const t0 = performance.now(); const out = render0.apply(this, arguments); paints.push({ t0: t0, d: performance.now() - t0 }); return out; };
let frames = null;
(function clock(ts) { if (frames) frames.push(ts); requestAnimationFrame(clock); })(0);

/** One step per display frame, each arriving between frames as an input event does. */
async function scenario(name, steps, step) {
  await raf(); await raf();
  paints.length = 0;
  const starts = [], inputs = [];
  frames = [];
  for (let i = 0; i < steps; i++) {
    await raf(); await between();
    const t0 = performance.now();
    step(i);
    starts.push(t0); inputs.push(performance.now() - t0);
  }
  await raf(); await raf();
  const fr = frames; frames = null;
  const gaps = []; for (let i = 1; i < fr.length; i++) gaps.push(fr[i] - fr[i - 1]);
  const long = gaps.filter(x => x > 16.7 * 1.25).length;
  const pd = paints.map(p => p.d);
  const mean = pd.length ? pd.reduce((a, b) => a + b, 0) / pd.length : 0;
  // per step: its input time plus the repaints before the next step; latency to the end of its first repaint
  const works = [], lats = [];
  for (let i = 0; i < starts.length; i++) {
    const a = starts[i], b = i + 1 < starts.length ? starts[i + 1] : Infinity;
    let w = inputs[i], first = null;
    for (const p of paints) if (p.t0 >= a && p.t0 < b) { w += p.d; if (first === null) first = p.t0 + p.d; }
    works.push(w); if (first !== null) lats.push(first - a);
  }
  log(name + ': frames ' + gaps.length + ' | gap p50 ' + f1(pct(gaps, 0.5)) + ' p95 ' + f1(pct(gaps, 0.95)) + ' max ' + f1(Math.max(0, ...gaps)) + ' long ' + long +
    ' | paint mean ' + f2(mean) + ' p95 ' + f1(pct(pd, 0.95)) + ' max ' + f1(Math.max(0, ...pd)) +
    ' | input p50 ' + f1(pct(inputs, 0.5)) + ' p95 ' + f1(pct(inputs, 0.95)) + ' max ' + f1(Math.max(0, ...inputs)) +
    ' | work p50 ' + f1(pct(works, 0.5)) + ' p95 ' + f1(pct(works, 0.95)) + ' max ' + f1(Math.max(0, ...works)) + ' >16.7: ' + works.filter(x => x > 16.7).length +
    ' | lat p50 ' + f1(pct(lats, 0.5)) + ' p95 ' + f1(pct(lats, 0.95)));
}

/** Repaint at n scroll positions back to back: a precise mean paint cost (performance.now is coarse in WebKit). */
function sweep(name, n, stepPx) {
  const y0 = g.scrollY;
  g.render(); // warm
  const t0 = performance.now();
  for (let i = 0; i < n; i++) { g.scrollY = y0 + (i + 1) * stepPx; if (g.raf) { cancelAnimationFrame(g.raf); g.raf = 0; } g.render(); }
  const t = performance.now() - t0;
  // the same position again: what a repaint costs when nothing moved (caches warm)
  const t2 = performance.now();
  for (let i = 0; i < n; i++) g.render();
  const s = performance.now() - t2;
  log(name + ': ' + n + ' repaints at new positions, mean ' + f2(t / n) + ' ms; same position, mean ' + f2(s / n) + ' ms');
  g.scrollY = y0;
}

const key = (k, opts) => app.keysink.dispatchEvent(new KeyboardEvent('keydown', Object.assign({ key: k, code: k, bubbles: true, cancelable: true }, opts || {})));
const cellPoint = (r, c) => {
  const b = g.scroller.getBoundingClientRect();
  const rc = g.cellRectScreen(r, c, r, c);
  return { x: b.left + rc.x + rc.w / 2, y: b.top + rc.y + rc.h / 2 };
};
const mouse = (target, type, x, y, opts) => target.dispatchEvent(new MouseEvent(type, Object.assign({ clientX: x, clientY: y, button: 0, buttons: type === 'mouseup' ? 0 : 1, bubbles: true, cancelable: true }, opts || {})));

async function suite(tag, rows) {
  const sh = app.sheet;
  g.scrollY = 0; g.scroller.scrollLeft = 0; g.select(sh.freezeRows || 0, sh.freezeCols || 0);
  await raf(); await raf();
  log(tag + ': view ' + g.cssW + 'x' + g.cssH + ' css px at dpr ' + g.dpr + ', ' + (g.visible ? g.visible.rowsMain.length + ' rows x ' + g.visible.colsMain.length + ' columns visible' : ''));
  sweep(tag + ' sweep', 100, 700);
  await scenario(tag + ' scroll 60px/frame', 240, () => { g.scrollY = g.scrollY + 60; });
  await scenario(tag + ' scroll 1500px/frame', 120, () => { g.scrollY = g.scrollY + 1500; });
  g.scrollY = 0;
  await scenario(tag + ' scroll sideways 40px/frame', 90, () => { g.scroller.scrollLeft += 40; });
  g.scroller.scrollLeft = 0; g.scrollY = 0;
  g.select(sh.freezeRows || 0, sh.freezeCols || 0); app.focusGrid();
  await scenario(tag + ' hold ArrowDown', 240, () => key('ArrowDown'));
  await scenario(tag + ' hold ArrowRight', 40, () => key('ArrowRight'));
  g.select((sh.freezeRows || 0) + 2, (sh.freezeCols || 0) + 1);
  await scenario(tag + ' hold Shift+ArrowDown', 120, () => key('ArrowDown', { shiftKey: true }));
  g.select(sh.freezeRows || 0, sh.freezeCols || 0); g.scrollY = 0;
  await scenario(tag + ' hold PageDown', 60, () => key('PageDown'));
  g.scrollY = 0; g.scroller.scrollLeft = 0; await raf(); await raf();
  // drag-select from B3 down and right, one cell per frame
  const r0 = (sh.freezeRows || 0) + 2, c0 = (sh.freezeCols || 0) + 1;
  let p = cellPoint(r0, c0);
  mouse(g.scroller, 'mousedown', p.x, p.y);
  await scenario(tag + ' drag-select', Math.min(rows, 25), (i) => { const q = cellPoint(r0 + i, c0 + (i % 6)); mouse(window, 'mousemove', q.x, q.y); });
  p = cellPoint(r0 + 20, c0 + 4);
  mouse(window, 'mouseup', p.x, p.y);
  // drag below the grid: the selection grows and the grid scrolls by itself
  p = cellPoint(r0, c0);
  mouse(g.scroller, 'mousedown', p.x, p.y);
  const b = g.scroller.getBoundingClientRect();
  mouse(window, 'mousemove', p.x, b.top + g.scroller.clientHeight - 2);
  await scenario(tag + ' drag-select autoscroll', 90, () => { mouse(window, 'mousemove', p.x, b.top + g.scroller.clientHeight - 2); });
  mouse(window, 'mouseup', p.x, b.top + g.scroller.clientHeight - 2);
  g.select(sh.freezeRows || 0, sh.freezeCols || 0); g.scrollY = 0;
}

// ---------------- data table ----------------
const dt = await table();
for (let i = 0; i < 100 && !dt.isLoaded(1); i++) await sleep(20);
await sleep(300);
log('data table: ' + dt.info.rows + ' rows x ' + dt.ncols + ' columns');
await suite('table', dt.info.rows);

// ---------------- normal workbook ----------------
app.setWorkbook(OX.Workbook.create(1));
await sleep(100);
const wb = app.wb, sh = app.sheet;
const ROWS = 50000, COLS = 20;
const WORDS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet', 'kilo', 'lima'];
const t0 = performance.now();
const S = OX.Style.intern;
const stNum = S({ nf: '#,##0.00' }), stPct = S({ nf: '0.0%' }), stDate = S({ nf: 'm/d/yyyy' }), stBold = S({ b: true, fill: '#DDEBF7', bb: { s: 'thin', c: '#000000' } });
const stBand = S({ fill: '#F2F2F2' }), stRed = S({ color: '#C00000', i: true }), stWrap = S({ wrap: true }), stBorder = S({ bt: { s: 'thin', c: '#7F7F7F' }, bb: { s: 'thin', c: '#7F7F7F' }, bl: { s: 'thin', c: '#7F7F7F' }, br: { s: 'thin', c: '#7F7F7F' } });
wb.tx('bench', () => {
  for (let c = 0; c < COLS; c++) wb.putCell(sh, 0, c, { v: 'Column ' + (c + 1), s: stBold });
  for (let r = 1; r < ROWS; r++) {
    const band = r % 5 === 0 ? stBand : undefined;
    for (let c = 0; c < COLS; c++) {
      let v, s = band;
      switch (c % 10) {
        case 0: v = r; break;
        case 1: v = Math.round(((r * 7919) % 100000) * 1.37) / 100; s = stNum; break;
        case 2: v = WORDS[(r + c) % WORDS.length] + ' ' + WORDS[(r * 3) % WORDS.length]; break;
        case 3: v = 40000 + (r % 3000); s = stDate; break;
        case 4: v = ((r * 37) % 1000) / 1000; s = stPct; break;
        case 5: v = (r * 13) % 997; break;
        case 6: v = r % 7 === 0 ? 'a longer line of text that overflows into the next cells' : WORDS[r % WORDS.length]; break;
        case 7: v = -((r * 31) % 500); s = stRed; break;
        case 8: v = r % 50 === 0 ? 'wrapped text in a cell that is narrow' : ((r * 17) % 10000) / 7; s = r % 50 === 0 ? stWrap : band; break;
        default: v = r % 11 === 0 ? null : 'x' + (r % 100); s = r % 40 < 4 ? stBorder : band;
      }
      if (v !== null) wb.putCell(sh, r, c, s ? { v: v, s: s } : { v: v });
    }
  }
  for (let r = 1; r < ROWS; r++) wb.setInput(sh, r, 10, '=B' + (r + 1) + '*2+F' + (r + 1));     // K: formulas
  for (let r = 1; r < ROWS; r += 3) wb.setInput(sh, r, 15, '=K' + (r + 1) + '/100');             // P: every third row
  wb.setProp(sh, 'merges', sh.merges.concat(Array.from({ length: 200 }, (_, i) => ({ r1: 20 + i * 250, c1: 12, r2: 21 + i * 250, c2: 14 }))));
  wb.setProp(sh, 'condFormats', [
    { type: 'dataBar', ranges: [{ r1: 1, c1: 5, r2: 20000, c2: 5 }], color: '#638EC6' },
    { type: 'colorScale', ranges: [{ r1: 1, c1: 4, r2: 20000, c2: 4 }], colors: ['#F8696B', '#FFEB84', '#63BE7B'] },
    { type: 'iconSet', ranges: [{ r1: 1, c1: 1, r2: 20000, c2: 1 }] }
  ]);
  wb.setProp(sh, 'freezeRows', 1); wb.setProp(sh, 'freezeCols', 1);
  for (let r = 50; r < ROWS; r += 50) wb.setMapValue(sh.rowHeights, r, 34);
  wb.setMapValue(sh.colWidths, 2, 110); wb.setMapValue(sh.colWidths, 6, 90);
});
app.grid.axisKey = null; app.grid.updateSpacer(); app.grid.requestRender();
await sleep(200);
log('normal workbook built: ' + sh.cells.size + ' cells in ' + Math.round(performance.now() - t0) + ' ms');
if (sh.getValue(1, 10) !== sh.getValue(1, 1) * 2 + sh.getValue(1, 5)) log('note: formulas not calculated: K2 = ' + sh.getValue(1, 10));
await suite('sheet', ROWS);
// zoomed and without gridlines: other paths through the painter
app.setZoom(1.5); await raf(); await raf();
await scenario('sheet zoom 150% scroll 60px/frame', 120, () => { g.scrollY = g.scrollY + 60; });
app.setZoom(1); g.scrollY = 0;
log('DONE');
