/* Function documentation (js/ui/fnhelp.js) covers every registered function with a consistent signature. */
(function () {
  if (typeof load === 'function' && !OX.FnHelp) load('js/ui/fnhelp.js');
  T.suite('fnhelp: every function documented', function () {
    const H = OX.FnHelp;
    const CATS = ['Math & Trig', 'Statistical', 'Financial', 'Engineering', 'Text', 'Date & Time', 'Lookup & Reference', 'Logical', 'Information', 'Database', 'Compatibility', 'Web'];
    Object.keys(OX.Functions).sort().forEach(function (n) {
      const h = H[n], def = OX.Functions[n];
      if (!h) { T.fail(n + ': no FnHelp entry'); return; }
      T.ok(CATS.indexOf(h.c) >= 0, n + ': unknown category ' + h.c);
      T.ok(h.d && h.d.length > 10 && /\.$/.test(h.d), n + ': missing one-line description');
      T.ok(h.a !== '…' && typeof h.a === 'string', n + ': missing signature');
      if (def.lazy) return; // lazy functions validate their own arity
      const parts = h.a ? h.a.split(/,\s*/) : [];
      const variadic = parts.some(function (p) { return p.indexOf('...') >= 0; });
      const req = parts.filter(function (p) { return p && p[0] !== '[' && p.indexOf('...') < 0; }).length;
      const listed = parts.filter(function (p) { return p && p.indexOf('...') < 0; }).length;
      if (def.min !== undefined) T.ok(req === def.min, n + ': signature has ' + req + ' required args, function needs ' + def.min + ' (' + h.a + ')');
      if (def.max !== undefined && def.max >= 0) T.ok(variadic ? def.max > listed + 5 : listed === def.max, n + ': signature lists ' + listed + (variadic ? '+' : '') + ' args, function takes at most ' + def.max + ' (' + h.a + ')');
    });
  });
})();
