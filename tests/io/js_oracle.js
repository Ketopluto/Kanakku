// SPDX-License-Identifier: MIT OR Apache-2.0
// The v0 side of the file-format differential tests (tests/io/run.sh): runs the page's readers and writers in
// JavaScriptCore (the engine the app's WebKit view runs) on each job and writes what they give, in the form the
// Rust side (crates/io-*/examples/*_lines.rs) writes for the same job.
//   jsc <legacy engine + io files> tests/io/js_oracle.js -- jobs.txt
// jobs.txt: one JSON job per line: {"k": kind, "in": input path, "out": output path, ...options}.
/* global readFile, writeFile, print, OX */
'use strict';

function bytesOf(path) { return readFile(path, 'binary'); }
function errText(e) { return 'ERROR ' + (e && e.message !== undefined ? e.message : String(e)); }

/** jsonWorkbook (ui/import.js) for a file named `name`: the workbook opening a .json file gives. */
function sheetNameFrom(name) { return String(name || '').replace(/\.[^.]+$/, '').slice(0, 31).replace(/[\\/?*[\]:]/g, '_') || 'Sheet1'; }
function isNativeJSON(bytes) {
  const head = OX.Utf8.decode(bytes, 0, Math.min(bytes.length, 400));
  return /^\s*\{\s*"format"\s*:\s*"opensheet"/.test(head.replace(/^﻿/, ''));
}

const KINDS = {
  /** Opening a .json file: the .osheet document and the notes, or the error. */
  json_open: function (job) {
    const bytes = bytesOf(job.in);
    try {
      if (isNativeJSON(bytes)) return 'NATIVE';
      const parsed = OX.JSONIO.parse(bytes);
      const wb = OX.Workbook.create(1);
      wb.sheets[0].name = sheetNameFrom(job.name);
      OX.JSONIO.toSheet(wb, wb.sheets[0], parsed, { direct: true });
      wb.undoStack = []; wb.redoStack = [];
      wb.recalc();
      return OX.Native.serialize(wb) + '\n#NOTES ' + JSON.stringify(parsed.notes);
    } catch (e) { return errText(e); }
  },
  /** Exporting the active sheet of a random workbook as JSON: writes what the page sends Rust (job.payload) and
   * returns the text the page writes. */
  json_export: function (job) {
    const wb = genBook(job.seed, job.opts);
    const sheet = wb.sheets[wb.activeSheet];
    writeFile(job.payload, OX.FilePayload.build(wb, [sheet]));
    return OX.Utf8.decode(OX.JSONIO.toBytes(sheet, {}));
  }
};

const jobs = readFile(arguments[0]).split('\n').filter(Boolean).map(function (l) { return JSON.parse(l); });
let n = 0;
for (const job of jobs) {
  const fn = KINDS[job.k];
  if (!fn) throw new Error('unknown job kind ' + job.k);
  const out = fn(job);
  writeFile(job.out, out);
  n++;
}
print('jobs ' + n);
