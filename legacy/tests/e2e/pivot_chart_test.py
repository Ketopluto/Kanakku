"""PivotTables v2 and Charts v2, driven end to end in headless Chrome (real keys and mouse where it matters)."""
import os, sys, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cdp import Chrome
root = sys.argv[1]
ok = []
def check(name, got, want):
    ok.append(got == want); print(("PASS " if got == want else "FAIL ") + name + ("" if got == want else f"  got={got!r} want={want!r}"))

MOD = 4 if sys.platform == "darwin" else 2  # Meta on macOS, Ctrl elsewhere (CDP modifier bits)

DATA = """[['Region','Product','Sales','Units'],['East','A','100','1'],['East','B','200','2'],['West','A','150','3'],
['West','B','50','4'],['East','A','300','5'],['North','A','90','6']]"""

def cell_xy(c, r, col):
    return c.ev(f"(function(){{const g=OX.app.grid, b=g.scroller.getBoundingClientRect(), rc=g.cellRectScreen({r},{col},{r},{col}); return [b.left+rc.x+rc.w/2, b.top+rc.y+rc.h/2];}})()")

def mouse(c, x, y, count=1):
    for t in ("mousePressed", "mouseReleased"):
        c.call("Input.dispatchMouseEvent", {"type": t, "x": x, "y": y, "button": "left", "clickCount": count})

with Chrome(os.path.join(root, 'index.html'), port=9381) as c:
    c.wait_ready(40)
    c.ev("window.__errs=[]; window.addEventListener('error', e => window.__errs.push(e.message)); 1")
    c.ev(f"(function(){{const a=OX.app, sh=a.sheet; a.wb.tx('data', () => {DATA}.forEach((r,i)=>r.forEach((v,j)=>a.wb.setInput(sh,i,j,v)))); a.grid.select(1,1); a.focusGrid(); return 1;}})()")

    # ---------- create a PivotTable through the Insert dialog ----------
    c.ev("OX.app.cmd('pivot'); 1"); time.sleep(0.2)
    check("insert dialog shows current region", c.ev("document.querySelector('.dialog input[type=text]').value"), "Sheet1!A1:D7")
    c.ev("document.querySelector('.dialog .btn.primary').click(); 1"); time.sleep(0.3)
    check("new sheet active", c.ev("OX.app.sheet.name !== 'Sheet1'"), True)
    check("empty pivot placeholder", c.ev("OX.app.sheet.pivots.length === 1 && !!OX.app.sheet.pivots[0].placeholder"), True)
    check("field panel opened", c.ev("OX.Panels.isOpen('pivotFields')"), True)
    check("contextual tab shown", c.ev("!document.querySelector('.rtab[data-tab=pivotAnalyze]').hidden"), True)

    # ---------- add fields with the panel ----------
    c.ev("document.querySelector('.pv-field[data-field=Region] input').click(); 1"); time.sleep(0.2)
    c.ev("document.querySelector('.pv-field[data-field=Sales] input').click(); 1"); time.sleep(0.2)
    vals = lambda: c.ev("(function(){const s=OX.app.sheet, o=s.pivots[0].out, out=[]; for(let r=o.r1;r<=o.r2;r++){const row=[]; for(let cc=o.c1;cc<=o.c2;cc++) row.push(s.getValue(r,cc)); out.push(row);} return out;})()")
    check("rows + values", vals(), [["Row Labels", "Sum of Sales"], ["East", 600], ["North", 90], ["West", 200], ["Grand Total", 890]])
    check("chips in areas", c.ev("Array.from(document.querySelectorAll('.pv-area[data-area=rows] .pv-chip-label, .pv-area[data-area=values] .pv-chip-label')).map(e=>e.textContent)"), ["Region", "Sum of Sales"])
    # keyboard alternative to drag and drop: Alt+Left moves Region from Rows to Columns
    c.ev("document.querySelector('.pv-area[data-area=rows] .pv-chip').focus(); 1")
    c.key("ArrowLeft", "ArrowLeft", 1, None, 37); time.sleep(0.2)
    check("keyboard move to columns", c.ev("OX.app.sheet.pivots[0].config.cols"), ["Region"])
    check("focus follows the moved chip", c.ev("document.activeElement.classList.contains('pv-chip') && document.activeElement.textContent.indexOf('Region') === 0"), True)
    c.ev("OX.app.focusGrid(); 1")
    c.key("z", "KeyZ", MOD, None, 90); time.sleep(0.2)
    check("undo restores layout", c.ev("OX.app.sheet.pivots[0].config.rows"), ["Region"])
    # add Product to columns via the panel API (drag-and-drop equivalent)
    c.ev("""(function(){const a=OX.app, p=a.sheet.pivots[0], cfg=JSON.parse(JSON.stringify(p.config)); const d=OX.PivotUI.resultOf(a.wb,a.sheet,p).data;
      OX.PivotUI.placeField(cfg, d, 'Product', 'cols', 0); OX.PivotUI.setConfig(a, a.sheet, p, cfg, 'Move Field'); return 1;})()"""); time.sleep(0.2)
    check("cross tab header", vals()[1], ["Row Labels", "A", "B", "Grand Total"])
    check("cross tab East", vals()[2], ["East", 400, 200, 600])

    # ---------- editing inside the pivot is prevented ----------
    c.ev("OX.app.grid.select(4,1); OX.app.focusGrid(); 1")
    c.typ("9"); time.sleep(0.2)
    check("edit blocked with message", c.ev("!!document.querySelector('.dialog') && /PivotTable/.test(document.querySelector('.dialog').textContent)"), True)
    c.ev("document.querySelector('.dialog .btn.primary').click(); 1"); time.sleep(0.1)
    check("cell unchanged", c.ev("OX.app.sheet.getValue(4,1)"), 400)

    # ---------- refresh after a source edit ----------
    pv_sheet = c.ev("OX.app.sheet.name")
    c.ev("(function(){const a=OX.app; const s1=a.wb.getSheet('Sheet1'); a.wb.tx('edit', () => a.wb.setInput(s1, 1, 2, '1000')); return 1;})()")
    check("not refreshed automatically", vals()[2], ["East", 400, 200, 600])
    c.ev("OX.app.grid.select(4,1); OX.app.focusGrid(); 1")
    c.key("F5", "F5", 1, None, 116); time.sleep(0.3)   # Alt+F5 = Refresh
    check("refresh picks up source edit", vals()[2], ["East", 1300, 200, 1500])

    # ---------- structural edits that would shift the pivot are blocked ----------
    c.ev("OX.app.grid.selectRect({r1:0,c1:0,r2:0,c2:OX.MAX_COLS-1}); OX.app.cmd('deleteRows'); 1"); time.sleep(0.1)
    check("delete row above pivot blocked", c.ev("!!document.querySelector('.dialog') && /move part of a PivotTable/.test(document.querySelector('.dialog').textContent)"), True)
    c.ev("document.querySelector('.dialog .btn.primary').click(); 1")
    check("pivot unchanged after blocked delete", vals()[2], ["East", 1300, 200, 1500])

    # ---------- drill-down by double-clicking a value ----------
    x, y = cell_xy(c, 4, 1)
    nsheets = c.ev("OX.app.wb.sheets.length")
    mouse(c, x, y, 1); mouse(c, x, y, 2); time.sleep(0.3)
    check("drill-down adds a sheet", c.ev("OX.app.wb.sheets.length"), nsheets + 1)
    check("drill-down rows (East, A)", c.ev("[OX.app.sheet.getValue(0,0), OX.app.sheet.getValue(1,0), OX.app.sheet.getValue(2,0), OX.app.sheet.getValue(3,0)]"), ["Region", "East", "East", None])
    c.ev(f"OX.app.activateSheet(OX.app.wb.sheets.indexOf(OX.app.wb.getSheet('{pv_sheet}'))); OX.app.grid.select(4,1); 1")

    # ---------- PivotChart follows refresh ----------
    c.ev("OX.app.cmd('pivot.chart'); 1"); time.sleep(0.2)
    check("pivot chart inserted", c.ev("OX.app.sheet.charts.length === 1 && !!OX.app.sheet.charts[0].pivotId"), True)
    first = lambda: c.ev("OX.ChartKit.chartData(OX.app.sheet, OX.app.sheet.charts[0], OX.app.wb).series[0].values[0]")
    check("pivot chart data", first(), 1300)
    c.ev("(function(){const a=OX.app; const s1=a.wb.getSheet('Sheet1'); a.wb.tx('edit', () => a.wb.setInput(s1, 1, 2, '100')); a.grid.select(4,1); a.cmd('pivot.refresh'); return 1;})()"); time.sleep(0.2)
    check("pivot chart updates on refresh", first(), 400)

    # ---------- native (.osheet) round trip keeps live pivots and pivot charts ----------
    c.ev(f"""(function(){{const a=OX.app, j=OX.Native.serialize(a.wb); a.setWorkbook(OX.Native.deserialize(j));
      a.activateSheet(a.wb.sheets.indexOf(a.wb.getSheet('{pv_sheet}'))); a.grid.select(4,1); return 1;}})()"""); time.sleep(0.2)
    check("round trip keeps pivot", c.ev("OX.app.sheet.pivots.length === 1 && OX.app.sheet.pivots[0].out.r1 === 2"), True)
    check("round trip pivot style", c.ev("!!(OX.app.sheet.displayStyle(3,0) || {}).b"), True)
    c.ev("OX.app.cmd('pivot.refresh'); 1"); time.sleep(0.2)
    check("refresh after round trip", vals()[2], ["East", 400, 200, 600])
    check("pivot chart after round trip", first(), 400)

    # ---------- charts ----------
    c.ev("OX.app.activateSheet(OX.app.wb.sheets.indexOf(OX.app.wb.getSheet('Sheet1'))); OX.app.grid.selectRect(OX.parseRange('A1:A7')); OX.app.grid.selectRect(OX.parseRange('A1:C7')); OX.app.focusGrid(); 1")
    if MOD == 4:
        c.key("F11", "F11", 0, None, 122); time.sleep(0.3)   # Excel for Mac: F11 inserts a chart
    else:
        c.key("F1", "F1", 1, None, 112); time.sleep(0.3)   # Alt+F1 quick chart
    check("Alt+F1 / F11 inserts a chart", c.ev("OX.app.sheet.charts.length"), 1)
    check("chart selected with design tab", c.ev("!!OX.app.charts.selected && !document.querySelector('.rtab[data-tab=chartDesign]').hidden"), True)
    cid = c.ev("OX.app.sheet.charts[0].id")
    x0 = c.ev("OX.app.sheet.charts[0].x")
    c.ev("OX.app.focusGrid(); 1")
    c.key("ArrowRight", "ArrowRight", 0, None, 39); c.key("ArrowRight", "ArrowRight", 8, None, 39); time.sleep(0.1)
    check("arrow keys nudge the chart", c.ev("OX.app.sheet.charts[0].x") - x0, 11)
    check("chart stays selected", c.ev("OX.app.charts.selected"), cid)
    # change type through the Format Chart pane
    c.ev("OX.app.cmd('chart.format'); 1"); time.sleep(0.2)
    check("format pane open", c.ev("OX.Panels.isOpen('chartFormat')"), True)
    c.ev("(function(){const s=document.querySelector('.cf-panel select[data-k=type]'); s.value='line-markers'; s.dispatchEvent(new Event('change')); return 1;})()"); time.sleep(0.2)
    check("change type", c.ev("[OX.app.sheet.charts[0].type, !!OX.app.sheet.charts[0].markers]"), ["line", True])
    c.ev("(function(){const s=document.querySelector('.cf-panel input[type=checkbox][data-k=labels]'); s.click(); return 1;})()"); time.sleep(0.2)
    check("data labels on", c.ev("OX.app.sheet.charts[0].dataLabels.show"), True)
    c.ev("OX.app.cmd('undo'); 1"); time.sleep(0.1)
    check("undo data labels", c.ev("!OX.app.sheet.charts[0].dataLabels"), True)
    c.ev("OX.app.charts.select(OX.app.sheet.charts[0].id); OX.app.cmd('chart.dataLabels'); 1"); time.sleep(0.1)
    check("data labels via command", c.ev("OX.app.sheet.charts[0].dataLabels.show"), True)
    # recommended charts: pick the second suggestion
    c.ev("OX.app.charts.deselect(); OX.app.grid.selectRect(OX.parseRange('A1:C7')); OX.app.cmd('chart.recommended'); 1"); time.sleep(0.3)
    want = c.ev("document.querySelectorAll('.chart-rec-item')[1].dataset.id")
    c.ev("document.querySelectorAll('.chart-rec-item')[1].click(); document.querySelector('.dialog .btn.primary').click(); 1"); time.sleep(0.3)
    check("recommended chart picked", c.ev("OX.ChartKit.variantOf(OX.app.sheet.charts[1])"), want)
    # Delete removes the selected chart; undo brings it back
    c.ev("OX.app.focusGrid(); 1")
    c.key("Delete", "Delete", 0, None, 46); time.sleep(0.2)
    check("Delete removes chart", c.ev("OX.app.sheet.charts.length"), 1)
    c.key("z", "KeyZ", MOD, None, 90); time.sleep(0.2)
    check("undo restores chart", c.ev("OX.app.sheet.charts.length"), 2)
    check("no page errors", c.ev("window.__errs"), [])
print(f"{sum(ok)}/{len(ok)} passed")
sys.exit(0 if all(ok) else 1)
