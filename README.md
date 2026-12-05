# OpenSheet

A free, open-source spreadsheet application with an Excel-compatible engine. It runs in any modern browser
on **macOS, Windows and Linux** with nothing to install, and it can be packaged as a desktop app.

- **Familiar:** the Excel ribbon, shortcuts, formulas, file format and behaviors you already know.
- **Better in places:**
  - command search: Alt/Option+Q, natural language ("convert to percentage");
  - plain-language error explanations and formula syntax highlighting;
  - an import preview that won't silently corrupt IDs or dates;
  - crash recovery.
- **Big data:** data tables handle **100 million rows and more**, stored on disk and processed in the
  background. Regular sheets match Excel's 1,048,576 × 16,384 grid.
- **479 functions**, including dynamic arrays (`FILTER`, `SORT`, `UNIQUE`, `SEQUENCE` …), `XLOOKUP`, `LET`,
  `LAMBDA` and the database functions.
- **Files:** `.xlsx`, `.ods`, CSV/TSV, JSON, and the lossless native format `.osheet`. Your files never leave
  your computer.

The full checklist, UX-debt list and known limitations are in **[docs/STATUS.md](docs/STATUS.md)**.

## Getting started

**Browser:** double-click `index.html`, or open it in Chrome, Edge, Firefox or Safari. Everything works offline.

**Large data on disk:** browsers only allow on-disk storage for pages served over `http(s)`. When the app is
opened from a double-clicked file, data tables are kept in RAM instead. To store them on disk, serve the folder
and open `http://localhost:8000`:

```sh
python3 -m http.server 8000      # or any static file server
```

**Desktop app (optional):** requires [Node.js](https://nodejs.org).

```sh
npm install
npm start            # run as a desktop app
npm run dist:mac     # build a .dmg (on macOS)
npm run dist:win     # build an installer (on Windows)
```

> The desktop wrapper (`desktop/main.js`) serves the app from a secure `app://` origin, so data tables can use
> disk storage there too. It has **not been built or run yet**, because no Node.js was available during
> development. The browser version is what has been tested.

## Highlights

| Area | What's included |
|---|---|
| Grid & editing | Canvas grid with frozen panes and zoom; multi-range selection, fill handle with series, drag-move; in-cell and formula-bar editing with point mode, F4 and Alt/Option+Enter; Excel's full keyboard model on Mac and Windows |
| Formula IDE | Syntax highlighting, autocomplete with argument hints, paren matching, Format Formula, error explanations, Evaluate Formula, trace precedents/dependents/error, Watch Window, error checking |
| Engine | Dependency-ordered **incremental** recalculation, dynamic arrays and `A1#`, structured references, names, LET/LAMBDA, circular-reference detection |
| Formatting | Number formats (incl. custom codes), fonts, fills, borders, alignment, rotation, merge, cell styles gallery, conditional formatting (rules, data bars, color scales, icon sets) |
| Data | Excel tables (Ctrl/⌘+L) with totals and calculated columns; multi-level and color sort; text, number, date, color and top-10 filters; Advanced Filter; Flash Fill (Ctrl/⌘+E); validation; remove duplicates; split columns; cleanup tools |
| Analysis | Live PivotTables with a field list, grouping, Show Values As, drill-down and refresh; charts (column, bar, line, area, pie, doughnut, scatter, bubble, histogram, combo) with Recommended Charts and a Format panel |
| Data tables | 100M+ rows: streamed CSV import, scrolling, sort, filter, find, calculated columns, column totals, CSV export |
| Layout & review | Page Layout (margins, size, print area, breaks, titles, scaling, header/footer), print preview, PDF; threaded comments, notes, protection, hyperlinks, pictures, shapes, text boxes |
| Reliability | Autosave journal with crash recovery, save status, validation of exported files, compatibility notes after import |
| Extensibility | Command registry, plugins, custom functions, scripting console, documented APIs ([docs/EXTENDING.md](docs/EXTENDING.md), [docs/PLUGINS.md](docs/PLUGINS.md)) |

Shortcuts:
- **Help › Keyboard Shortcuts** in the app lists every shortcut.
- **Alt/Option+Q** opens command search.
- **F6** moves between the regions of the window.

## Performance (measured)

| Scenario | Result |
|---|---|
| Editing a cell on a 100k-cell sheet with 50k dependent formulas | ~20 ms (incremental recalc) |
| Opening a 1.4M-cell `.xlsx` | Seconds (see the workflow E timings in `tests/e2e/workflows_test.py`) |
| **Data table: 100,000,000 rows × 6 columns (4.36 GB CSV)**, 8 GB RAM, served over localhost | Import 75 s; jump to the last row 35 ms; random jumps 24–36 ms; sum of 100M values 2.3 s; sort 28.5 s; filter 25 s; calculated column 2.6 s; cell edit about 15 ms; about 650 MB memory |

## Limits and what hasn't been tested

- **Regular sheets:**
  - The grid is Excel's 1,048,576 × 16,384.
  - A single sheet holds up to about 16.7 million non-empty cells (a JavaScript `Map` limit), within the
    browser tab's memory (a few GB).
  - Bigger datasets belong in data tables. Large CSV files open as data tables automatically; large `.xlsx`
    files open as regular sheets.
- **Data tables:**
  - The data lives in this browser's storage on this computer (on disk when served over `http(s)`), not inside
    `.osheet` or `.xlsx` files. An `.osheet` keeps a link to it.
  - Saving to `.xlsx` or `.ods` asks whether to include the data, up to the formats' 1,048,576 rows.
  - CSV export always has everything.
- **Not tested yet:**
  - Microsoft Excel opening our exports. They are verified with openpyxl, in both directions.
  - Safari and Firefox. All code parses in JavaScriptCore, Safari's engine, but the app hasn't been run there.
  - A real Windows machine. Windows keyboard behavior was tested in Chrome's Windows emulation.
  - The Electron desktop build.

## Development

Plain JavaScript loaded with classic `<script>` tags. There is no build step and there are no runtime
dependencies.

The data-table worker is bundled by running `python3 tools/build_worker.py`; `--check` exits non-zero if the
bundle is stale. Run it after changing `js/core`.

```
index.html          app shell
css/app.css         design tokens and styles (light/dark)
js/core/            engine — parser, evaluator, recalc, ops, tables, pivots, flash fill, 479 functions (no DOM)
js/io/              zip/deflate, xlsx (+extras), ods, csv/text import, json, native format
js/big/             data tables: Web Worker with columnar OPFS/RAM storage, and its client
js/ui/              grid, editor, ribbon, framework (commands, search, panels), features
docs/               EXTENDING, PLUGINS, STATUS, COMPATIBILITY, bigtable-api, adr/ (decision records), plan/
tests/              unit (jsc), xlsx cross-checks (openpyxl), UI smoke, end-to-end (Chrome DevTools protocol)
```

### Tests (macOS)

```sh
./tests/run.sh                                  # ~5,500 engine/function/IO tests (JavaScriptCore, no Node)
./tests/verify_xlsx.sh                          # .xlsx interoperability via openpyxl, both directions
./tests/ui-smoke.sh                             # every ribbon control and dialog, full-sweep undo
python3 -I tests/e2e/keyboard_test.py "$PWD"    # real keystrokes (add --windows for Windows mode)
python3 -I tests/e2e/workflows_test.py "$PWD"   # the spec's workflows A–E end to end
python3 -I tests/big/run_tests.py               # data-table storage engine (OPFS + RAM)
python3 -I tests/e2e/datatable_ui_test.py "$PWD"  # data tables through the UI (2M rows)
```

Further end-to-end suites in `tests/e2e/`:

| Suite | Covers |
|---|---|
| `palette_test.py` | command search |
| `formula_ide_test.py` | formula IDE |
| `tables_test.py` | tables |
| `pivot_chart_test.py` | pivots and charts |
| `import_layout_test.py` | import and page layout |
| `review_objects_test.py` | review and objects |
| `datatable_100m_test.py` | 100M rows; see the file header for generating the data |

"Excel" is a trademark of Microsoft Corporation. OpenSheet is an independent project and is not affiliated
with Microsoft.
