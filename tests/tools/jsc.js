// SPDX-License-Identifier: WTFPL
// Stand-in for JavaScriptCore's jsc shell on Node: jsc file... -- args. Gives the scripts jsc's globals
// (print, printErr, read, readFile, writeFile, load, quit, arguments) and runs the files in one global scope.
const fs = require('fs'), vm = require('vm');
const argv = process.argv.slice(2), k = argv.indexOf('--');
const files = k < 0 ? argv : argv.slice(0, k);
globalThis.arguments = k < 0 ? [] : argv.slice(k + 1);
const out = (fd, a) => fs.writeSync(fd, a.map(String).join(' ') + '\n');
globalThis.print = (...a) => out(1, a);
globalThis.printErr = (...a) => out(2, a);
globalThis.debug = (...a) => out(2, a);
globalThis.read = globalThis.readFile = p => fs.readFileSync(p, 'utf8');
globalThis.writeFile = (p, d) => { fs.writeFileSync(p, d); return d.length; };
const run = f => vm.runInThisContext(fs.readFileSync(f, 'utf8'), { filename: f });
globalThis.load = run;
globalThis.quit = c => process.exit(c || 0);
for (const f of files) run(f);
