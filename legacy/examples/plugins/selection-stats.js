/* Example OpenSheet plugin: a side panel with live statistics for the selection, and a STDDEVRANGE()
 * function that takes a whole range (raw: true). Demonstrates panels, events and settings. */
OpenSheet.Plugins.register({
  id: 'example.selection-stats',
  name: 'Selection Statistics',
  version: '1.0.0',
  description: 'Shows count, sum, mean, median and standard deviation of the selected numbers in a side panel.',
  activate: function (api) {
    function numbers(rows) {
      const out = [];
      rows.forEach(function (r) { r.forEach(function (v) { if (typeof v === 'number') out.push(v); }); });
      return out;
    }
    function stats(xs) {
      const n = xs.length;
      if (!n) return null;
      const sum = xs.reduce(function (a, b) { return a + b; }, 0), mean = sum / n;
      const sorted = xs.slice().sort(function (a, b) { return a - b; });
      const median = n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
      const sd = n > 1 ? Math.sqrt(xs.reduce(function (a, x) { return a + (x - mean) * (x - mean); }, 0) / (n - 1)) : 0;
      return { Count: n, Sum: sum, Mean: mean, Median: median, 'Std. dev.': sd, Min: sorted[0], Max: sorted[n - 1] };
    }
    api.functions.define('STDDEVRANGE', function (range) {
      const s = stats(numbers(Array.isArray(range) ? range : [[range]]));
      return s ? s['Std. dev.'] : 0;
    }, { raw: true, description: 'Sample standard deviation of the numbers in a range.', category: 'Statistical', args: [{ name: 'range' }] });

    const digits = api.settings.get('digits', 4);
    function render(el) {
      el.innerHTML = '';
      const ref = api.workbook.selection();
      const s = stats(numbers(api.workbook.getValues(ref)));
      el.appendChild(api.ui.h('div', { style: { fontWeight: '600', marginBottom: '8px' } }, ref));
      if (!s) { el.appendChild(api.ui.h('div', 'Select some numbers.')); return; }
      const table = api.ui.h('table', { style: { width: '100%', borderCollapse: 'collapse' } });
      Object.keys(s).forEach(function (k) {
        table.appendChild(api.ui.h('tr', api.ui.h('td', { style: { padding: '3px 0', color: 'var(--text-dim)' } }, k), api.ui.h('td', { style: { textAlign: 'right' } }, String(Math.round(s[k] * Math.pow(10, digits)) / Math.pow(10, digits)))));
      });
      el.appendChild(table);
    }
    api.commands.register({
      id: 'example.statsPanel', label: 'Selection Statistics Panel', keywords: 'stats mean median standard deviation',
      run: function (api) {
        if (api.panels.isOpen('stats')) { api.panels.close(); return; }
        api.panels.open('stats', { title: 'Selection Statistics', width: 260, render: render, refresh: render });
      }
    });
    api.events.on('selection', function () { if (api.panels.isOpen('stats')) OX.Panels.refresh(); });
    api.events.on('change', function () { if (api.panels.isOpen('stats')) OX.Panels.refresh(); });
    api.ribbon.addGroup({ label: 'Statistics', items: [{ big: true, icon: 'sum', label: 'Selection Stats', cmd: 'example.statsPanel' }] });
  },
  deactivate: function () { if (OX.Panels.isOpen('plugin.example.selection-stats.stats')) OX.Panels.close(); }
});
