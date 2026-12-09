// SPDX-License-Identifier: MIT OR Apache-2.0
// Loaded before the JavaScript io tests (tests/io/run.py): wraps the readers so every input the tests give them
// is saved to the folder named on the command line, with a manifest line per input. The tests build their
// fixtures in code, so this is how the differential test sees all of them.
/* global OX, writeFile */
'use strict';
(function (dir) {
  const seen = new Set();
  const manifest = [];
  let n = 0;
  const bytesOf = function (x) { return typeof x === 'string' ? OX.Utf8.encode(x) : OX.Zip.toBytes(x); };
  const save = function (fn, input, opts, isText) {
    try {
      const b = bytesOf(input);
      let h = fn + ':' + JSON.stringify(opts || null) + ':' + b.length + ':';
      for (let i = 0; i < b.length; i += Math.max(1, Math.floor(b.length / 64))) h += b[i] + ',';
      if (seen.has(h)) return;
      seen.add(h);
      const file = dir + '/in' + (n++) + '.bin';
      writeFile(file, b);
      manifest.push(JSON.stringify({ fn: fn, file: file, opts: opts || null, text: !!isText }));
      writeFile(dir + '/manifest.jsonl', manifest.join('\n') + '\n');
    } catch (e) { /* not capturable */ }
  };
  const wrap = function (obj, name, fn, isTextArg) {
    const orig = obj[name];
    obj[name] = function (input, opts) {
      if (typeof input === 'string' || input instanceof Uint8Array || input instanceof ArrayBuffer || Array.isArray(input)) save(fn, input, opts, isTextArg && typeof input === 'string');
      return orig.apply(this, arguments);
    };
  };
  wrap(OX.JSONIO, 'parse', 'json');
  wrap(OX.ODS, 'read', 'ods');
  wrap(OX.CSV, 'parse', 'csv', true);
  wrap(OX.TextImport, 'parse', 'text_parse', true);
  wrap(OX.TextImport, 'detect', 'text_detect', true);
  wrap(OX.TextImport, 'sniff', 'text_bytes');
  wrap(OX.TextImport, 'decode', 'text_bytes');
})(arguments[0]);
