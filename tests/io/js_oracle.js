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

/** A package the page wrote, its XML damaged at random (cut, junk inserted, numbers changed): the forgiving
 * reader must read the same thing either way. */
const FUZZ_SNIPPETS = ['<table:table-cell office:value-type="float" office:value="1e400"/>', '&#xD800;', '&bogus;', '&#99999999;',
  '<![CDATA[x<y]]>', '<!-- c -->', '</table:table-row>', '</table:table>', '<table:table-row>', ' table:number-columns-repeated="-3"', ' text:c="-2"',
  '<table:table-cell table:number-columns-repeated="70000" table:style-name="ce1"/>',
  '<table:table-row table:number-rows-repeated="2000000"><table:table-cell office:value-type="string"><text:p>far</text:p></table:table-cell></table:table-row>',
  '<table:table-cell office:value-type="date" office:date-value="2024-13-45T25:61:61"/>', '<table:table-cell office:value-type="time" office:time-value="PT25H61M"/>',
  '<table:table-cell table:formula="of:=SUM([.A1:.B2];[$\'O\'\'x\'.C3])"/>', '<table:table-cell table:formula="oooc:=[.A1]+1" office:value-type="float" office:value="2"/>',
  '<table:table-cell table:formula="of:=[.A1]~[.B1]"/>', '<table:table-cell table:formula="of:=[\'file:///x\'#$S.A1]"/>',
  '<table:table-cell office:value-type="percentage" office:value="0.5"/>', '<table:table-cell office:value-type="boolean" office:boolean-value="1"/>',
  '<table:table-cell table:number-columns-spanned="3" table:number-rows-spanned="2"/>', ' ', '<x', '<', '>', '"', "'", '=',
  '<table:table-cell office:value-type="string" calcext:value-type="error"><text:p>#DIV/0!</text:p></table:table-cell>',
  '<text:p>a<text:s text:c="3"/>b<text:tab/>c<text:line-break/>d</text:p>', '<office:annotation><text:p>n</text:p></office:annotation>',
  '<draw:frame/>', '<table:shapes><draw:g/></table:shapes>',
  '<table:named-expressions><table:named-range table:name="R1" table:cell-range-address=".A1:.B2"/><table:named-expression table:name="TRUE" table:expression="of:=1"/></table:named-expressions>'];
function fuzzOds(bytes, seed) {
  const R = rng(seed * 7 + 3);
  const files = OX.Zip.read(bytes);
  const list = Object.keys(files).map(function (k) { return { name: k, data: files[k] }; });
  list.forEach(function (f) {
    if (!/\.xml$/.test(f.name) || (f.name !== 'content.xml' && !R.chance(0.3))) return;
    let x = OX.Utf8.decode(f.data);
    const n = 1 + R.int(4);
    for (let k = 0; k < n; k++) {
      const op = R.int(3), at = R.int(x.length + 1);
      if (op === 0) x = x.slice(0, at) + R.pick(FUZZ_SNIPPETS) + x.slice(at);
      else if (op === 1) x = x.slice(0, at) + x.slice(Math.min(x.length, at + 1 + R.int(40)));
      else x = x.replace(/"(-?\d+(\.\d+)?)"/g, function (m) { return R.chance(0.05) ? '"' + R.pick(['0', '-1', '1e3', '', 'x', '999999', 'Infinity', '2.5', '99999999']) + '"' : m; });
    }
    f.data = OX.Utf8.encode(x);
  });
  return OX.Zip.write(list);
}

/** OX.Persistence.validateExport, taken from js/ui/persistence.js as it is (that file needs the page to load). */
let validateExportFn = null;
function validateExport(wb, fmt, bytes) {
  if (!validateExportFn) {
    const src = OX.Utf8.decode(bytesOf('js/ui/persistence.js'));
    const a = src.indexOf('  function sameValue('), b = src.indexOf('  /** Ask before saving a file that failed validation. */');
    if (a < 0 || b < a) throw new Error('validateExport not found in js/ui/persistence.js');
    validateExportFn = new Function('OX', src.slice(a, b) + '\nreturn validateExport;')(OX);
  }
  return validateExportFn(wb, fmt, bytes);
}
/** A package's entries in order, as text; meta.xml's time stamps (the time of writing) as NOW. */
function odsEntries(bytes) {
  const z = OX.Zip.read(bytes);
  const names = Object.keys(z);
  return '#ENTRIES ' + names.join(',') + names.map(function (n) {
    let t = OX.Utf8.decode(z[n]);
    if (n === 'meta.xml') { const m = /<dc:date>([^<]*)<\/dc:date>/.exec(t); if (m) t = t.split('>' + m[1] + '<').join('>NOW<'); }
    return '\n#ENTRY ' + n + '\n' + t;
  }).join('');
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
  /** Opening an .ods file (job.seed: a random workbook the page writes to job.in first): the .osheet document
   * and the import notes, or the error. */
  ods_open: function (job) {
    if (job.seed !== undefined) {
      let bytes = OX.ODS.write(genBook(job.seed, job.opts));
      if (job.fuzz) bytes = fuzzOds(bytes, job.seed);
      writeFile(job.in, bytes);
    }
    try {
      const wb = OX.ODS.read(bytesOf(job.in));
      return OX.Native.serialize(wb) + '\n#NOTES ' + JSON.stringify(wb.importWarnings || []);
    } catch (e) { return errText(e); }
  },
  /** Saving a random workbook as .ods: writes what the page sends Rust (job.payload) and the page's file
   * (job.jsods); returns the package's entries and the page's read-back check of it. */
  ods_write: function (job) {
    const wb = genBook(job.seed, job.opts);
    writeFile(job.payload, OX.FilePayload.build(wb));
    const bytes = OX.ODS.write(wb);
    writeFile(job.jsods, bytes);
    return odsEntries(bytes) + '\n#CHECK ' + JSON.stringify(validateExport(wb, 'ods', bytes));
  },
  /** Number format codes (job.in: a JSON list) as ODS data styles: [kind, currency code, xml] per line. */
  ods_nf: function (job) {
    return JSON.parse(OX.Utf8.decode(bytesOf(job.in))).map(function (nf) {
      try { const d = OX.ODS._nfToDataStyle(nf, 'N1'); return JSON.stringify([d.kind, d.code || null, d.xml]); } catch (e) { return errText(e); }
    }).join('\n');
  },
  /** (after the Rust side) The page reads the file Rust wrote (job.rsods) as it reads its own (job.jsods). */
  ods_rt: function (job) {
    const one = function (p) {
      try { const wb = OX.ODS.read(bytesOf(p)); return OX.Native.serialize(wb) + '\n#NOTES ' + JSON.stringify(wb.importWarnings || []); } catch (e) { return errText(e); }
    };
    const a = one(job.jsods), b = one(job.rsods);
    return a === b ? 'SAME' : 'JS:\n' + a + '\n#RUST:\n' + b;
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
