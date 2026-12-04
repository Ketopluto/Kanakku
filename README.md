# OpenSheet

A free, open-source spreadsheet application with an Excel-compatible formula engine. It runs in any modern
browser on **macOS, Windows and Linux** with nothing to install, and can optionally be packaged as a native
desktop app.

- **No size caps.** Workbooks are limited only by your machine's memory. There is no cloud quota and no
  per-file cell limit. Your files never leave your computer.
- **Opens and saves `.xlsx`**, as well as CSV/TSV and a lossless native format (`.osheet`).
- **424 Excel functions**, including dynamic arrays (`FILTER`, `SORT`, `UNIQUE`, `SEQUENCE`, …), `XLOOKUP`,
  `LET` and `LAMBDA`.

## Getting started

**Browser (macOS / Windows / Linux):** double-click `index.html`, or open it in Chrome, Edge, Firefox or
Safari. That's it — no server, no build step, no internet connection needed.

**Desktop app (optional):** requires [Node.js](https://nodejs.org).

```sh
npm install
npm start            # run as a desktop app
npm run dist:mac     # build a .dmg   (run on macOS)
npm run dist:win     # build an installer (run on Windows)
```

> The desktop wrapper (`desktop/main.js`, `package.json`) is a minimal standard Electron shell. It was not
> built or run during development (no Node.js was available); the browser version is what has been tested.

## Features

| Area | What's included |
|---|---|
| Grid | 1,048,576 rows × 16,384 columns (same as Excel), smooth canvas rendering, frozen panes, zoom 10–400%, hidden rows/columns, resizing & auto-fit, merged cells, text overflow and wrapping |
| Editing | In-cell editing and formula bar, function autocomplete with argument hints, click/arrow "point mode" to insert references, F4 to toggle `$`, colored reference highlights, Alt/Option+Enter line breaks, Ctrl/⌘+Enter to fill a selection |
| Formulas | Full operator precedence (incl. Excel quirks like `-2^2 = 4`), absolute/relative/mixed refs, whole rows/columns, cross-sheet refs, defined names, array constants, dynamic-array spilling with `#SPILL!`, circular-reference detection, incremental recalculation, manual/automatic calculation |
| Functions | Math & trig, statistical (incl. distributions and regression), financial (incl. bonds), text, date & time, lookup & reference, logical, information, engineering, dynamic arrays and LAMBDA helpers |
| Formatting | Fonts, sizes, bold/italic/underline/strike, colors, fills, borders, alignment, indent, number formats (General, number, currency, accounting, date/time, percent, fraction, scientific, text, and custom format codes with sections, colors and conditions) |
| Data | Sort (multi-level), AutoFilter (values and conditions), find & replace (sheet or workbook, wildcards), Go To / Go To Special, remove duplicates, text to columns, data validation (lists with drop-downs, numbers, dates, text length, custom), fill series (numbers, dates, months, weekdays, "Item 1"…) |
| Tables & data tools | Excel tables (Insert › Table, Ctrl/⌘+T or Ctrl/⌘+L) with structured references (`Table1[Col]`, `[@Col]`, `Table1[#Totals]`…), 12 table styles, totals row, calculated columns, auto-expansion, independent per-table filters (text, number, date, color, top 10) and sort by color; Flash Fill (Ctrl/⌘+E), Advanced Filter, data cleanup (trim, clean, change case, remove blank rows, text → numbers), split column with live preview |
| Conditional formatting | Highlight rules, top/bottom, above/below average, duplicates, formulas, color scales, data bars, icon sets, rules manager |
| Insert | Charts (column, bar, line, area, pie, doughnut, scatter), pivot tables, pictures, shapes, text boxes, hyperlinks (Ctrl/⌘+K), notes, sheets |
| Review | Threaded comments with replies and resolve, notes (show all, next/previous, convert to comments), sheet and workbook protection with locked/hidden cells and passwords |
| Styles & extensions | Cell Styles gallery (Good/Bad/Neutral, headings, accents, number styles, custom styles), text orientation, plugins ([docs/PLUGINS.md](docs/PLUGINS.md)), LAMBDA custom functions, a JavaScript automation console, View › New Window |
| Clipboard | Copy/cut/paste within the app (formulas adjust), paste values/formulas/formats/transpose, and plain-text exchange with Excel, Google Sheets, Numbers and other apps |
| Files | `.xlsx` read/write, CSV/TSV (auto-detected delimiters, UTF-8 with BOM), `.osheet` (lossless), HTML export, print / Save as PDF, drag-and-drop to open, autosave of your session |
| Undo | Undo/redo (up to 200 steps) for every operation, including structural changes |
| Platform | ⌘ shortcuts on macOS and Ctrl on Windows/Linux, light/dark theme, works offline |

See **Help › Keyboard Shortcuts** in the app for the full list.

## File-format notes

`.xlsx` import and export cover:

- values and formulas (with cached results)
- styles and number formats
- column widths and row heights, hidden rows and columns, merged cells, frozen panes
- defined names
- AutoFilter, data validation and conditional formatting
- notes, tab colors and hidden sheets
- threaded comments (with replies, authors and resolved state; older Excel versions see them as notes)
- hyperlinks (web, email and links to places in the workbook)
- sheet and workbook protection, including passwords (SHA-512, compatible with Excel) and locked/hidden cells
- pictures (PNG, JPEG, GIF, BMP), shapes and text boxes

These are **not** written to `.xlsx` yet: charts and print setup. Charts are preserved in `.osheet`. SVG and WebP
pictures are kept in `.osheet` only. Custom cell style names and comment descriptions of custom functions are also
`.osheet`-only, but the formatting itself is written. When an imported file contains something unsupported, the app says so after
opening it, and the browser console lists each item.

Legacy binary `.xls` files are not supported. Save them as `.xlsx` first.

## Size and performance

There are no artificial limits on file size. Measured on the development Mac:

- A 200,000-cell workbook writes to `.xlsx` in about 0.5 s and reads back in under 1 s.
- On a sheet with 100,000 cells and 50,000 dependent formulas, an edit recalculates in about 20 ms, because
  only the formulas that depend on the edited cell are recomputed.

The real ceilings come from your hardware and browser:

- Each browser tab has a JavaScript memory budget of a few GB.
- JavaScript engines cap a single sheet at roughly 16 million non-empty cells (one `Map`).

The desktop build gives the most headroom. Autosave uses IndexedDB, which is limited only by free disk space,
and backs off automatically for very large workbooks.

## Known differences from Excel

- **Not included:** VBA/macros, Power Query, external data connections, the `A1#` spill-reference operator,
  sparklines, @mentions in comments, split panes (use View › New Window), slicers, real-time collaboration.
- **Partly different:**
  - Pivot tables are created as static summaries.
  - Charts cover the common types only.
  - Sort works top-to-bottom only, not left-to-right.
- **Circular references:** cells in a cycle read 0 and a warning appears. Iterative calculation isn't supported.
- **Locale:** dates typed as text are read in US order (`m/d/yyyy`).
- **Function edge cases:** a few rarely used functions may differ from Excel in extreme cases.
  - RATE, IRR and XIRR keep searching beyond Excel's 20 iterations, so they may return a result where Excel
    gives `#NUM!`.
  - `COUPDAYSNC` with basis 4 follows the European 30/360 convention.

"Excel" is a trademark of Microsoft Corporation. OpenSheet is an independent project and is not affiliated
with Microsoft.

## Development

The code is plain JavaScript loaded with classic `<script>` tags. There is no bundler and there are no runtime
dependencies.

```
index.html            app shell
css/app.css           styles (light/dark)
js/core/              engine — pure JS, no DOM
  util.js dates.js numfmt.js parser.js engine.js ops.js
  functions/*.js      function library
js/io/                zip (deflate/inflate), xlsx, csv, native format
js/ui/                grid (canvas), editor, ribbon, commands, dialogs, charts, print
tests/                test suites
```

### Running the tests (macOS)

```sh
./tests/run.sh                 # 2,150 engine/function/IO tests (uses the built-in JavaScriptCore; no Node)
./tests/verify_xlsx.sh         # cross-checks .xlsx output/input with Python's openpyxl
./tests/ui-smoke.sh            # drives the real UI in headless Chrome
python3 tests/e2e/keyboard_test.py "$PWD"   # real keystrokes via the Chrome DevTools protocol
```

On other systems, the engine tests run in any JavaScript shell that can load the files in `tests/run.sh` order.
