#!/usr/bin/env python3
"""Generate docs/COMPATIBILITY.md: the function compatibility matrix.

Loads the engine and js/ui/fnhelp.js in JavaScriptCore (jsc, built into macOS; set JSC=/path/to/jsc elsewhere),
dumps every registered function with its category, signature and description, counts how many test assertions
mention it, and merges the known differences from Excel listed in NOTES below (collected from the README, the
function sources and the test suites). Run from anywhere:  python3 tools/gen_compat.py
"""
import glob, json, os, re, subprocess, sys, tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
JSC = os.environ.get("JSC", "/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc")

# Known differences from Excel. Status: "Partial" = works, but differs in the noted way.
NOTES = {
    "RATE": ("Partial", "Keeps iterating beyond Excel's 20 iterations, so it can return a result where Excel gives #NUM!."),
    "IRR": ("Partial", "Keeps iterating beyond Excel's 20 iterations, so it can return a result where Excel gives #NUM!."),
    "XIRR": ("Partial", "Keeps iterating beyond Excel's 20 iterations, so it can return a result where Excel gives #NUM!."),
    "COUPDAYSNC": ("Partial", "Basis 4 follows the European 30/360 convention."),
    "GETPIVOTDATA": ("Partial", "Pivot tables are static summaries, so GETPIVOTDATA returns #REF!."),
    "INFO": ("Partial", "Environment values (directory, osversion, system, release) are fixed placeholders."),
    "CELL": ("Partial", "Covers the common info_types; values that depend on the host app (e.g. \"filename\" paths) are approximations."),
    "LEFTB": ("Partial", "Counts characters, as Excel does when the default language is single-byte."),
    "RIGHTB": ("Partial", "Counts characters, as Excel does when the default language is single-byte."),
    "MIDB": ("Partial", "Counts characters, as Excel does when the default language is single-byte."),
    "LENB": ("Partial", "Counts characters, as Excel does when the default language is single-byte."),
    "FINDB": ("Partial", "Counts characters, as Excel does when the default language is single-byte."),
    "SEARCHB": ("Partial", "Counts characters, as Excel does when the default language is single-byte."),
    "REPLACEB": ("Partial", "Counts characters, as Excel does when the default language is single-byte."),
    "ANCHORARRAY": ("Supported", "Internal form of the A1# spill-reference operator; type A1# in formulas."),
    "RAND": ("Supported", "Volatile: recalculates on every change and once a minute."),
    "LOOKUP": ("Supported", "Approximate matches over unsorted data with mixed types may pick a different row than Excel's binary search."),
    "VLOOKUP": ("Supported", "Approximate matches over unsorted data with mixed types may pick a different row than Excel's binary search."),
    "HLOOKUP": ("Supported", "Approximate matches over unsorted data with mixed types may pick a different row than Excel's binary search."),
    "MATCH": ("Supported", "Approximate matches over unsorted data with mixed types may pick a different row than Excel's binary search."),
    "INDIRECT": ("Supported", "A1-style references only (R1C1 text is not supported)."),
}
for d in ("DSUM", "DAVERAGE", "DCOUNT", "DCOUNTA", "DGET", "DMAX", "DMIN", "DPRODUCT", "DSTDEV", "DSTDEVP", "DVAR", "DVARP"):
    NOTES[d] = ("Supported", "Computed (formula) criteria are re-evaluated per record; cells they reference are not tracked as "
                "dependencies of the D-function cell unless they lie in the database or criteria ranges.")

# Excel functions that are deliberately or currently absent (only listed if not registered).
NOT_SUPPORTED = {
    "WEBSERVICE": "Needs network access.", "FILTERXML": "XML parsing not implemented.", "RTD": "Real-time data servers are not supported.",
    "CALL": "Calling DLLs is not supported.", "REGISTER.ID": "Calling DLLs is not supported.", "EUROCONVERT": "Add-in function.",
    "CUBEVALUE": "No OLAP/cube connections.", "CUBEMEMBER": "No OLAP/cube connections.", "CUBESET": "No OLAP/cube connections.",
    "CUBESETCOUNT": "No OLAP/cube connections.", "CUBERANKEDMEMBER": "No OLAP/cube connections.", "CUBEKPIMEMBER": "No OLAP/cube connections.",
    "CUBEMEMBERPROPERTY": "No OLAP/cube connections.", "STOCKHISTORY": "Needs an online data service.", "IMAGE": "In-cell images are not supported.",
    "TRANSLATE": "Needs an online service.", "DETECTLANGUAGE": "Needs an online service.", "PY": "Python in Excel is not supported.",
    "COPILOT": "Not supported.", "FIELDVALUE": "Linked data types are not supported.", "GROUPBY": "Not implemented yet.",
    "PIVOTBY": "Not implemented yet.", "PERCENTOF": "Not implemented yet.", "TRIMRANGE": "Not implemented yet.",
    "REGEXTEST": "Not implemented yet.", "REGEXEXTRACT": "Not implemented yet.", "REGEXREPLACE": "Not implemented yet.",
    "ASC": "Double-byte conversion not implemented.", "DBCS": "Double-byte conversion not implemented.", "JIS": "Double-byte conversion not implemented.",
    "PHONETIC": "Furigana not supported.", "BAHTTEXT": "Not implemented yet.", "HYPERLINK": "Not implemented yet.",
    "SHEET": "Not implemented yet.", "FORMULATEXT": "Not implemented yet.", "ISFORMULA": "Not implemented yet.",
}

DUMP = r"""
var out = Object.keys(OX.Functions).sort().map(function (n) {
  var d = OX.Functions[n], h = OX.FnHelp[n] || {};
  return { name: n, c: h.c || '', a: h.a || '', d: h.d || '', lazy: !!d.lazy, volatile: !!(OX.VOLATILE && OX.VOLATILE[n]), alias: d.name !== n ? d.name : null };
});
print(JSON.stringify(out));
"""


def engine_files():
    core = ["js/core/util.js", "js/core/dates.js", "js/core/numfmt.js", "js/core/parser.js", "js/core/engine.js", "js/core/functions/base.js", "js/core/ops.js"]
    fns = [f for f in sorted(glob.glob("js/core/functions/*.js", root_dir=ROOT)) if not f.endswith("/base.js")]
    rest = [f for f in sorted(glob.glob("js/core/*.js", root_dir=ROOT)) if f not in core]
    return core + fns + rest + ["js/ui/fnhelp.js"]


def dump():
    with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as t:
        t.write(DUMP)
        path = t.name
    try:
        res = subprocess.run([JSC] + engine_files() + [path], cwd=ROOT, capture_output=True, text=True, check=True)
    finally:
        os.unlink(path)
    return json.loads(res.stdout.strip().splitlines()[-1])


def test_mentions(names):
    text = ""
    for f in glob.glob(os.path.join(ROOT, "tests", "*.test.js")):
        with open(f, encoding="utf-8") as fh:
            text += fh.read().upper()
    counts = {}
    for n in names:
        counts[n] = len(re.findall(r"(?<![A-Z0-9_.])" + re.escape(n) + r"\(", text))
    return counts


def md_escape(s):
    return s.replace("|", "\\|")


def main():
    fns = dump()
    names = [f["name"] for f in fns]
    tests = test_mentions(names)
    by_cat = {}
    for f in fns:
        by_cat.setdefault(f["c"] or "Uncategorized", []).append(f)
    order = ["Math & Trig", "Statistical", "Financial", "Logical", "Text", "Date & Time", "Lookup & Reference", "Information",
             "Engineering", "Database", "Web", "Compatibility"]
    cats = [c for c in order if c in by_cat] + sorted(c for c in by_cat if c not in order)
    partial = sum(1 for n in names if NOTES.get(n, ("Supported",))[0] == "Partial")
    tested = sum(1 for n in names if tests[n])
    missing = sorted(n for n in NOT_SUPPORTED if n not in names)

    L = []
    L.append("# Function compatibility")
    L.append("")
    L.append("<!-- Generated by tools/gen_compat.py — do not edit by hand. -->")
    L.append("")
    L.append(f"OpenSheet implements **{len(names)} functions**. {len(names) - partial} behave like Excel; {partial} work with the "
             f"differences noted below. {tested} of them are exercised by name in the engine test suites (`tests/*.test.js`).")
    L.append("")
    L.append("Status values:")
    L.append("")
    L.append("- **Supported**: matches Excel's results for documented behaviour. A note describes an edge case or a convention.")
    L.append("- **Partial**: works, but differs from Excel in the way described.")
    L.append("- **Not supported**: the Excel function isn't available; formulas that use it return `#NAME?`.")
    L.append("")
    L.append("The *Tests* column counts formulas in the test suites that call the function.")
    L.append("")
    L.append("| Category | Functions |")
    L.append("|---|---|")
    for c in cats:
        L.append(f"| [{c}](#{re.sub(r'[^a-z0-9 -]', '', c.lower()).replace(' ', '-')}) | {len(by_cat[c])} |")
    L.append("")
    for c in cats:
        L.append(f"## {c}")
        L.append("")
        L.append("| Function | Syntax | Status | Tests | Notes |")
        L.append("|---|---|---|---|---|")
        for f in by_cat[c]:
            st, note = NOTES.get(f["name"], ("Supported", ""))
            if f["volatile"] and not note:
                note = "Volatile: recalculates on every change."
            desc = f["d"]
            notes = md_escape(desc + (" " + note if note else ""))
            L.append(f"| `{f['name']}` | `{md_escape(f['name'] + '(' + f['a'] + ')')}` | {st} | {tests[f['name']] or ''} | {notes} |")
        L.append("")
    L.append("## Not supported")
    L.append("")
    L.append("| Function | Notes |")
    L.append("|---|---|")
    for n in missing:
        L.append(f"| `{n}` | {NOT_SUPPORTED[n]} |")
    L.append("")
    out = os.path.join(ROOT, "docs", "COMPATIBILITY.md")
    with open(out, "w", encoding="utf-8") as fh:
        fh.write("\n".join(L))
    print(f"wrote {os.path.relpath(out, ROOT)}: {len(names)} functions, {partial} partial, {len(missing)} not supported")


if __name__ == "__main__":
    sys.exit(main())
