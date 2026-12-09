#!/usr/bin/env node
// SPDX-License-Identifier: WTFPL
/* Writes target/shortcuts.md from the keymap (js/ui/keymap.js, built from ts/ui/keymap.ts) and checks the table:
 * no key runs two commands in the same place, every key parses. `--check` fails when target/shortcuts.md is stale.
 * Usage: node tools/gen_shortcuts.js [--check] */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const out = path.join(root, '..', 'target', 'shortcuts.md');

function load(isMac) {
  const ctx = { OX: { isMac: isMac }, console: console };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(root, 'js', 'ui', 'keymap.js'), 'utf8'), ctx, { filename: 'keymap.js' });
  return ctx.OX.Keymap;
}

const errors = [];
const KEY = /^(?:[A-Z0-9;'`\-=[\]\\/.,]|F(?:[1-9]|1[0-2])|Up|Down|Left|Right|Home|End|PageUp|PageDown|Enter|Tab|Space|Escape|Delete|Backspace|ContextMenu|NumAdd|NumSub|Alt)$/;
for (const mac of [false, true]) {
  const km = load(mac);
  const seen = new Map();
  for (const b of km.table) {
    for (const spec of mac ? b.mac : b.win) {
      const parts = spec.split('+');
      const key = parts.pop();
      if (!KEY.test(key)) errors.push(`${b.id}: unknown key "${key}" in "${spec}"`);
      for (const m of parts) if (!['Ctrl', 'Alt', 'Shift', 'Cmd'].includes(m) || (m === 'Cmd' && !mac)) errors.push(`${b.id}: bad modifier "${m}" in "${spec}" (${mac ? 'mac' : 'win'})`);
      if (b.status !== 'run') continue;
      const c = km.canon(spec);
      for (const where of b.when === 'both' ? ['grid', 'edit'] : [b.when]) {
        const k = where + ' ' + c;
        const prev = seen.get(k);
        if (prev && !prev.test) errors.push(`${mac ? 'mac' : 'win'} ${c} (${where}): both ${prev.id} and ${b.id}`);
        if (!prev || prev.test) seen.set(k, b);
      }
    }
  }
}
if (errors.length) { console.error(errors.join('\n')); process.exit(1); }

const md = load(false).markdown();
if (process.argv.includes('--check')) {
  const cur = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : '';
  if (cur !== md) { console.error('target/shortcuts.md is out of date: run node legacy/tools/gen_shortcuts.js'); process.exit(1); }
  console.log('target/shortcuts.md is up to date');
} else {
  fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, md);
  console.log('wrote ' + path.relative(process.cwd(), out));
}
