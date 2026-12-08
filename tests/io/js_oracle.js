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
  /** Data › Get Data › From JSON into a random workbook: the JavaScript command against the Rust reader's sheet
   * (job.doc, written by the Rust side) added by OX.FilePayload.importSheet. Both workbooks are compared after
   * the import, after Undo and after Redo; "SAME" when they match. */
  json_import: function (job) {
    const name = job.name;
    const run = function (viaRust) {
      const wb = genBook(job.seed, job.opts);
      let err = null;
      try {
        if (viaRust) {
          const doc = bytesOf(job.doc);
          if (OX.Utf8.decode(doc, 0, Math.min(6, doc.length)) === 'ERROR ') throw new Error(OX.Utf8.decode(doc).slice(6));
          OX.FilePayload.importSheet(wb, doc, 'Import JSON');
        } else {
          const parsed = OX.JSONIO.parse(bytesOf(job.in));
          let sheet = null;
          wb.tx('Import JSON', function () {
            sheet = wb.addSheet(wb.uniqueSheetName(sheetNameFrom(name)));
            OX.JSONIO.toSheet(wb, sheet, parsed, { label: 'Import JSON' });
          });
        }
      } catch (e) { err = errText(e); }
      const out = [err || '', OX.Native.serialize(wb), wb.undoStack.length, wb.undoStack.map(function (t) { return t.label; }).join('|')];
      wb.undo(); out.push(OX.Native.serialize(wb));
      wb.redo(); out.push(OX.Native.serialize(wb));
      return out.join('\n#--\n');
    };
    const a = run(false), b = run(true);
    return a === b ? 'SAME' : 'JS:\n' + a + '\n#RUST:\n' + b;
  },
  /** The Import Text wizard's encoding guess and decoding of a file. */
  text_decode: function (job) {
    const b = bytesOf(job.in);
    const sn = OX.TextImport.sniff(b);
    let text;
    try { text = OX.TextImport.decode(b, job.encoding || sn.encoding); } catch (e) { text = errText(e); }
    return JSON.stringify({ encoding: sn.encoding, bom: sn.bom, note: sn.note, text: text });
  },
  /** OX.TextImport.parse of a text with options: the records. */
  text_parse: function (job) {
    const res = OX.TextImport.parse(OX.Utf8.decode(bytesOf(job.in)), job.opts || {});
    return JSON.stringify(res.rows) + '\n' + res.more;
  },
  /** File › Open of a delimited text file with the wizard's settings and Load: the workbook and the notes.
   * job.utf8 (encodings JavaScriptCore has no TextDecoder for): the same text as UTF-8, read as such. */
  text_load: function (job) {
    try {
      const text = job.utf8 ? OX.TextImport.decode(bytesOf(job.utf8), 'utf-8') : OX.TextImport.decode(bytesOf(job.in), job.encoding);
      const rows = OX.TextImport.parse(text, job.parse).rows;
      if (rows.length > OX.MAX_ROWS) return 'TOO MANY ' + rows.length;
      const wb = OX.Workbook.create(1);
      wb.sheets[0].name = sheetNameFrom(job.name);
      const o = Object.assign({}, job.conv, { hasHeader: job.hasHeader, columns: job.columns.map(function (t) { return { type: t }; }), direct: true });
      const out = OX.TextImport.load(wb, wb.sheets[0], rows, o);
      wb.undoStack = []; wb.redoStack = [];
      wb.recalc();
      return OX.Native.serialize(wb) + '\n#NOTES ' + JSON.stringify(out.notes) + ' ' + out.rows + 'x' + out.cols;
    } catch (e) { return errText(e); }
  },
  /** CSV/TSV export of the active sheet of a random workbook: writes the payload, returns the file. */
  csv_export: function (job) {
    const wb = genBook(job.seed, job.opts);
    const sheet = wb.sheets[wb.activeSheet];
    writeFile(job.payload, OX.FilePayload.build(wb, [sheet]));
    return OX.CSV.toBytes(OX.CSV.sheetToRows(sheet, {}), job.delim, { bom: true });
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
