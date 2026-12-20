"""Import/export, page layout, print preview, paste, save status and crash recovery, driven in headless Chrome.
Usage: python3 -I tests/e2e/import_layout_test.py "$PWD"
"""
import json, os, shutil, sys, tempfile, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cdp
from cdp import Chrome

root = sys.argv[1]
INDEX = os.path.join(root, 'index.html')
results = []


def check(name, got, want):
    ok = got == want
    results.append(ok)
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f"  got={got!r} want={want!r}"))


def wait(c, expr, timeout=8.0):
    t0 = time.time()
    while time.time() - t0 < timeout:
        try:
            if c.ev(expr):
                return True
        except Exception:
            pass
        time.sleep(0.1)
    return False


def chrome_with_profile(port, prof):
    """Chrome on a fixed profile directory (so IndexedDB survives a crash/restart)."""
    orig = cdp.tempfile.mkdtemp
    cdp.tempfile.mkdtemp = lambda: prof
    try:
        return Chrome(INDEX + '?journalStaleMs=1500', port=port)
    finally:
        cdp.tempfile.mkdtemp = orig


def close_dialogs(c):
    c.ev("document.querySelectorAll('.dialog-backdrop').forEach(function(d){ d.remove(); }); 1")


def click_button(c, label):
    return c.ev("""(function(){ var b = Array.from(document.querySelectorAll('.dialog .btn')).filter(function(x){ return x.textContent.trim() === %s; }).pop(); if (!b) return false; b.click(); return true; })()""" % json.dumps(label))


with Chrome(INDEX, port=9391) as c:
    c.wait_ready()
    mac = c.ev("OX.isMac")
    MOD = 4 if mac else 2
    c.ev("window.showSaveFilePicker = undefined; window.showOpenFilePicker = undefined; OX.app.toast = function(){}; 1")

    # ---------- save status ----------
    check("status empty on a new workbook", c.ev("document.getElementById('save-status').textContent"), "")
    c.ev("OX.app.grid.select(0,0); OX.app.focusGrid(); 1")
    c.typ("42"); c.key("Enter", "Enter", 0, "\r", 13)
    check("status: unsaved changes", c.ev("document.getElementById('save-status').textContent"), "Unsaved changes")
    check("status: backed up", wait(c, "document.getElementById('save-status').textContent === 'Backed up'"), True)
    c.ev("OX.app.saveAs('osheet', 'StatusTest', false); 1")
    check("status: saved", wait(c, "document.getElementById('save-status').textContent === 'Saved'"), True)
    check("status has a description", bool(c.ev("document.getElementById('save-status').title")), True)

    # ---------- text import preview (file open) ----------
    csv = "id;zip;amount;when;skip me\n1;02134;1.234,50;31/12/2024;x\n2;10001;7,25;01/02/2024;y\n3;00501;3;15/03/2024;z\n"
    c.ev("OX.app.openFile(new File([%s], 'orders.csv')); 1" % json.dumps(csv))
    check("import dialog opens", wait(c, "!!document.querySelector('.import-dialog')"), True)
    st = c.ev("JSON.stringify(OX.Import.current.state)")
    st = json.loads(st)
    check("detects decimal comma", st["decimal"], ",")
    check("detects day-first dates", st["dateOrder"], "DMY")
    check("detects header", st["hasHeader"], True)
    check("leading-zero column defaults to Text", c.ev("document.querySelectorAll('select.imp-type')[1].value"), "text")
    check("notice shown", c.ev("/leading zeros/.test(document.querySelector('.imp-notes').textContent)"), True)
    check("preview renders converted number", c.ev("document.querySelector('.imp-table tbody tr:nth-child(2) td:nth-child(4)').textContent"), "1,234.50")
    # user choices: skip the last column, re-type the date column as text
    c.ev("var s=document.querySelectorAll('select.imp-type'); s[4].value='skip'; s[4].dispatchEvent(new Event('change')); 1")
    c.ev("var s=document.querySelectorAll('select.imp-type'); s[3].value='text'; s[3].dispatchEvent(new Event('change')); 1")
    check("skip column greyed", c.ev("document.querySelectorAll('.imp-table thead th.skip').length > 0"), True)
    click_button(c, "Load")
    check("workbook loaded from CSV", wait(c, "OX.app.fileName === 'orders' && OX.app.sheet.getValue(1,1) === '02134'"), True)
    check("decimal comma parsed", c.ev("OX.app.sheet.getValue(1,2)"), 1234.5)
    check("text column kept verbatim", c.ev("OX.app.sheet.getValue(2,3)"), "01/02/2024")
    check("skipped column not imported", c.ev("OX.app.sheet.getValue(1,4)"), None)
    check("header bold", c.ev("!!OX.app.sheet.styleAt(0,0).b"), True)

    # Windows-1252 bytes -> sniffed, explained, decoded
    c.ev("OX.app.openFile(new File([new Uint8Array([0x6E,0x61,0x6D,0x65,0x0A,0x63,0x61,0x66,0xE9,0x0A,0x80,0x35,0x0A])], 'latin.txt')); 1")
    check("1252 dialog", wait(c, "!!document.querySelector('.import-dialog') && OX.Import.current.state.encoding === 'windows-1252'"), True)
    check("encoding notice", c.ev("/not valid UTF-8/.test(document.querySelector('.imp-notes').textContent)"), True)
    click_button(c, "Load")
    check("1252 decoded", wait(c, "OX.app.sheet.getValue(1,0) === 'café' && OX.app.sheet.getValue(2,0) === '€5'"), True)

    # Data > From Text/CSV into the current sheet (undoable), via the dialog API
    c.ev("OX.app.grid.select(5,6); 1")
    c.ev("OX.Import.textDialog(OX.app, {text: 'a,b\\n1,2\\n3,4\\n', name: 'clip.csv', dest: 'sheet'}); 1")
    click_button(c, "Load")
    check("import at active cell", wait(c, "OX.app.sheet.getValue(7,7) === 4"), True)
    c.ev("OX.app.undo(); 1")
    check("import is one undo step", c.ev("OX.app.sheet.getValue(7,7)"), None)

    # ---------- JSON open ----------
    js = json.dumps([{"id": "007", "name": "Ann", "address": {"city": "Oslo"}, "big": 12345678901234567890}, {"id": "008", "name": "Bob", "when": "2024-03-01"}])
    c.ev("OX.app.openFile(new File([%s], 'people.json')); 1" % json.dumps(js))
    check("json opened", wait(c, "OX.app.fileFormat === 'json'"), True)
    check("json headers union + flatten", c.ev("[0,1,2,3,4].map(function(c){return OX.app.sheet.getValue(0,c)}).join('|')"), "id|name|address.city|big|when")
    check("json leading zeros kept", c.ev("OX.app.sheet.getValue(1,0)"), "007")
    check("json big integer kept exactly", c.ev("OX.app.sheet.getValue(1,3)"), "12345678901234567890")
    check("compat notes panel", c.ev("OX.Panels.isOpen('compat-notes')"), True)
    c.ev("OX.Panels.close(); 1")

    # ---------- ODS open (bytes produced by the ODS writer) ----------
    c.ev("""(function(){ var wb = OX.Workbook.create(2); var s = wb.sheets[0]; wb.setInput(s,0,0,'x'); wb.setInput(s,1,0,'5'); wb.setInput(s,2,0,'=A2*2');
      wb.setInput(wb.sheets[1],0,0,'=Sheet1!A2+1'); s.merges.push({r1:4,c1:0,r2:4,c2:2}); wb.recalc();
      window.__ods = OX.ODS.write(wb); OX.app.openFile(new File([window.__ods], 'book.ods')); return 1; })()""")
    check("ods opened", wait(c, "OX.app.fileFormat === 'ods' && OX.app.wb.sheets.length === 2"), True)
    check("ods formula", c.ev("OX.app.sheet.getInput(2,0) + '=' + OX.app.sheet.getValue(2,0)"), "=A2*2=10")
    check("ods cross-sheet formula", c.ev("OX.app.wb.sheets[1].getValue(0,0)"), 6)
    check("ods merge", c.ev("OX.app.sheet.merges.length"), 1)
    check("ods export validates", c.ev("OX.Persistence.validateExport(OX.app.wb, 'ods', OX.ODS.write(OX.app.wb)).ok"), True)
    check("xlsx export validates", c.ev("OX.Persistence.validateExport(OX.app.wb, 'xlsx', OX.XLSX.write(OX.app.wb)).ok"), True)
    check("validation catches a mismatch", c.ev("""(function(){ var other = OX.Workbook.create(2); return OX.Persistence.validateExport(OX.app.wb, 'xlsx', OX.XLSX.write(other)).ok; })()"""), False)

    # ---------- clipboard: HTML table paste through a real paste event ----------
    c.ev("OX.app.newWorkbook(); 1"); time.sleep(0.2)
    close_dialogs(c)
    excel_html = ("<html xmlns:x='urn:schemas-microsoft-com:office:excel'><head><style>.xl65{mso-number-format:'\\@';}.xl66{font-weight:700;background:#FFFF00;}</style></head>"
                  "<body><table><tr><td class=xl66 colspan=2>Title</td></tr><tr><td class=xl65>00123</td><td x:num='1234.5'>1,234.50</td></tr>"
                  "<tr><td rowspan=2 style='font-style:italic;color:#FF0000'>R</td><td>2024-01-05</td></tr><tr><td><img src='x' onerror='window.__pwned=1'>3</td></tr></table></body></html>")
    c.ev("OX.app.grid.select(2,1); OX.app.focusGrid(); 1")
    c.ev("""(function(){ var dt = new DataTransfer(); dt.setData('text/html', %s); dt.setData('text/plain', 'Title\\n00123\\t1,234.50');
      document.getElementById('keysink').dispatchEvent(new ClipboardEvent('paste', {clipboardData: dt, bubbles: true, cancelable: true})); return 1; })()""" % json.dumps(excel_html))
    check("html paste: text format kept", c.ev("OX.app.sheet.getValue(3,1)"), "00123")
    check("html paste: raw number", c.ev("OX.app.sheet.getValue(3,2)"), 1234.5)
    check("html paste: bold + fill from class", c.ev("JSON.stringify([OX.app.sheet.styleAt(2,1).b, OX.app.sheet.styleAt(2,1).fill])"), '[true,"#FFFF00"]')
    check("html paste: colspan/rowspan merges", c.ev("JSON.stringify(OX.app.sheet.merges.map(function(m){return OX.rangeAddr(m.r1,m.c1,m.r2,m.c2)}).sort())"), '["B3:C3","B5:B6"]')
    check("html paste: italic red", c.ev("JSON.stringify([OX.app.sheet.styleAt(4,1).i, OX.app.sheet.styleAt(4,1).color])"), '[true,"#FF0000"]')
    check("html paste: ISO date becomes a date", c.ev("OX.app.sheet.getValue(4,2)"), 45296)
    check("html paste: inert parsing (no script/img handlers)", c.ev("window.__pwned === undefined"), True)
    # Google Sheets style raw values
    gs = "<google-sheets-html-origin><table><tr><td data-sheets-value='{\"1\":3,\"3\":0.25}'>25%</td><td data-sheets-value='{\"1\":2,\"2\":\"0042\"}'>0042</td></tr></table>"
    c.ev("OX.app.grid.select(10,0); 1")
    c.ev("""(function(){ var dt = new DataTransfer(); dt.setData('text/html', %s); dt.setData('text/plain', '25%%\\t0042');
      document.getElementById('keysink').dispatchEvent(new ClipboardEvent('paste', {clipboardData: dt, bubbles: true, cancelable: true})); return 1; })()""" % json.dumps(gs))
    check("google sheets raw values", c.ev("JSON.stringify([OX.app.sheet.getValue(10,0), OX.app.sheet.getValue(10,1)])"), '[0.25,"0042"]')
    # large comma-delimited text paste -> import preview
    big = "\n".join("%d,item %d,%d.5" % (i, i, i) for i in range(30))
    c.ev("OX.app.grid.select(20,0); 1")
    c.ev("""(function(){ var dt = new DataTransfer(); dt.setData('text/plain', %s);
      document.getElementById('keysink').dispatchEvent(new ClipboardEvent('paste', {clipboardData: dt, bubbles: true, cancelable: true})); return 1; })()""" % json.dumps(big))
    check("large delimited paste opens import preview", wait(c, "!!document.querySelector('.import-dialog')"), True)
    click_button(c, "Import")
    check("delimited paste imported into columns", wait(c, "OX.app.sheet.getValue(49,2) === 29.5"), True)
    # tab-delimited text is never intercepted
    c.ev("OX.app.grid.select(60,0); OX.app.doPaste('a\\tb\\n1\\t2', 'all'); 1")
    check("tab text pastes directly", c.ev("!document.querySelector('.import-dialog') && OX.app.sheet.getValue(61,1) === 2"), True)

    # ---------- Paste Special via the real shortcut ----------
    c.ev("""(function(){ var a = OX.app; a.wb.tx('x', function(){ a.wb.setInput(a.sheet,70,0,'1'); a.wb.setInput(a.sheet,70,1,'2'); a.wb.setInput(a.sheet,70,2,'=A71+B71'); a.wb.setInput(a.sheet,72,0,'10'); a.wb.setInput(a.sheet,72,1,'10'); a.wb.setInput(a.sheet,72,2,'10'); });
      a.grid.selectRect({r1:70,c1:0,r2:70,c2:2}); a.doCopy(false, null); a.grid.select(72,0); a.focusGrid(); return 1; })()""")
    if mac:
        c.key("v", "KeyV", 4 | 2, None, 86)
    else:
        c.key("v", "KeyV", 2 | 1, None, 86)
    check("paste special dialog opens from shortcut", wait(c, "!!document.querySelector('.paste-special-dialog')"), True)
    c.ev("document.querySelector('input[name=psw][value=values]').click(); document.querySelector('input[name=pso][value=add]').click(); 1")
    click_button(c, "OK")
    check("paste special values + add", c.ev("[0,1,2].map(function(c){return OX.app.sheet.getValue(72,c)}).join(',')"), "11,12,13")
    check("paste special values: no formula", c.ev("!OX.app.sheet.getCell(72,2).f"), True)
    c.ev("OX.app.grid.select(80,0); OX.app.cmd('pasteSpecial'); 1")
    c.ev("document.querySelector('.paste-special-dialog input[name=psw][value=values]').click(); Array.from(document.querySelectorAll('.paste-special-dialog label.check')).filter(function(l){return /Transpose/.test(l.textContent)})[0].querySelector('input').click(); 1")
    click_button(c, "OK")
    check("paste special values transposed", c.ev("[80,81,82].map(function(r){return OX.app.sheet.getValue(r,0)}).join(',')"), "1,2,3")

    # ---------- Page Layout tab, page setup and print preview ----------
    c.ev("""(function(){ var a = OX.app; a.newWorkbook(); return 1; })()"""); time.sleep(0.2); close_dialogs(c)
    c.ev("""(function(){ var a = OX.app; a.wb.tx('fill', function(){ for (var r=0;r<100;r++) for (var k=0;k<3;k++) a.wb.setInput(a.sheet,r,k,String(r*10+k)); }); return 1; })()""")
    c.ev("document.querySelector('.rtab[data-tab=pageLayout]').click(); 1")
    check("page layout tab after insert", c.ev("Array.from(document.querySelectorAll('.rtab')).map(function(b){return b.dataset.tab}).indexOf('pageLayout') === Array.from(document.querySelectorAll('.rtab')).map(function(b){return b.dataset.tab}).indexOf('insert') + 1"), True)
    c.ev("OX.app.cmd('pageLayout.size.letter'); OX.app.cmd('pageLayout.margins.normal'); 1")
    check("letter portrait: 3 pages", c.ev("OX.PageSetup.paginate(OX.app.sheet).pages.length"), 3)
    c.ev("OX.app.grid.select(0,0); OX.app.focusGrid(); 1")
    c.key("p", "KeyP", MOD, None, 80)
    check("Ctrl/Cmd+P opens print preview", wait(c, "!!document.querySelector('.print-preview')"), True)
    check("preview page count", c.ev("OX.Print.current.count()"), 3)
    check("preview shows page 1", c.ev("document.querySelector('.pp-count').textContent + '|' + document.querySelector('.pp-num').value"), "of 3|1")
    wait(c, "document.activeElement && document.activeElement.classList.contains('pp-stage')")   # focused 30 ms after opening
    c.key("PageDown", "PageDown", 0, None, 34)
    check("PageDown navigates", c.ev("OX.Print.current.index()"), 1)
    c.ev("var s=document.querySelector('.print-preview select[aria-label=Scaling]'); s.value='sheet'; s.dispatchEvent(new Event('change')); 1")
    check("fit sheet on one page", c.ev("OX.Print.current.count()"), 1)
    check("scaling recorded in page setup", c.ev("OX.PageSetup.get(OX.app.sheet).fitToPage"), True)
    c.ev("var s=document.querySelector('.print-preview select[aria-label=Scaling]'); s.value='none'; s.dispatchEvent(new Event('change')); 1")
    c.ev("var s=document.querySelector('.print-preview select[aria-label=Orientation]'); s.value='landscape'; s.dispatchEvent(new Event('change')); 1")
    check("landscape: more pages", c.ev("OX.Print.current.count()"), 4)
    check("rendered page has paper size", c.ev("document.querySelector('.pp-paper .ox-page').style.width"), "1056px")
    c.key("Escape", "Escape", 0, None, 27)
    check("escape closes preview", wait(c, "!document.querySelector('.print-preview')"), True)
    # breaks, titles, print area, header/footer — all undoable
    c.ev("OX.app.cmd('pageLayout.portrait'); OX.app.grid.select(20,0); OX.app.cmd('pageLayout.insertBreak'); 1")
    check("manual break", c.ev("JSON.stringify(OX.PageSetup.get(OX.app.sheet).rowBreaks)"), "[20]")
    check("break splits pages", c.ev("OX.PageSetup.paginate(OX.app.sheet).pages[0].r2"), 19)
    c.ev("OX.app.undo(); 1")
    check("break undo", c.ev("OX.PageSetup.get(OX.app.sheet).rowBreaks.length"), 0)
    c.ev("OX.app.grid.selectRect({r1:0,c1:0,r2:9,c2:1}); OX.app.cmd('pageLayout.setPrintArea'); 1")
    check("print area -> 1 page", c.ev("OX.PageSetup.paginate(OX.app.sheet).pages.length"), 1)
    c.ev("OX.app.cmd('pageLayout.clearPrintArea'); 1")
    c.ev("OX.app.cmd('pageLayout.printTitles'); 1")
    check("print titles dialog", wait(c, "!!document.querySelector('.page-setup-dialog')"), True)
    c.ev("""(function(){ var i = document.querySelector('.page-setup-dialog input[aria-label="Rows to repeat at top"]'); i.value = '$1:$1'; return 1; })()""")
    click_button(c, "OK")
    check("titles set", c.ev("JSON.stringify(OX.PageSetup.get(OX.app.sheet).titleRows)"), '{"r1":0,"r2":0}')
    check("titles repeat on page 2", c.ev("OX.PageSetup.paginate(OX.app.sheet).pages[1].titleRows !== null"), True)
    c.ev("OX.PageSetup.update(OX.app, OX.app.sheet, {footer: {left:'', center:'Page &[Page] of &[Pages]', right:''}}); 1")
    html = c.ev("(function(){ var j = OX.Print.buildJob(OX.app, 'sheet'); return OX.Print.renderPage(OX.app, j[1]); })()")
    check("footer codes rendered", "Page 2 of 3" in html, True)
    check("title row printed on page 2", ">0<" in html and ">460<" in html, True)
    c.ev("OX.app.cmd('view.pageBreakPreview'); OX.app.grid.render(); 1")
    check("page break preview mode", c.ev("!!OX.app.sheet._pageBreakView"), True)
    c.ev("OX.app.cmd('view.normal'); 1")
    check("page setup survives xlsx round trip", c.ev("OX.XLSX.read(OX.XLSX.write(OX.app.wb)).sheets[0].pageSetup.titleRows.r2"), 0)
    check("page setup survives ods round trip", c.ev("OX.ODS.read(OX.ODS.write(OX.app.wb)).sheets[0].pageSetup.footer.center"), "Page &[Page] of &[Pages]")
    check("commands searchable", c.ev("['pageLayout.setPrintArea','importText','pasteSpecial','printPreview','compatNotes'].every(function(id){ var d = OX.CommandRegistry.get(id); return d && d.label && d.keywords && d.run; })"), True)

# ---------- crash recovery (same browser profile, process killed without unload) ----------
prof = tempfile.mkdtemp()
try:
    c1 = chrome_with_profile(9392, prof)
    c1.wait_ready()
    c1.ev("""(function(){ var a = OX.app; a.fileName = 'Crashy'; a.wb.tx('x', function(){ for (var r=0;r<50;r++) a.wb.setInput(a.sheet, r, 0, 'row ' + r); a.wb.setInput(a.sheet, 0, 1, '=COUNTA(A1:A50)'); }); return 1; })()""")
    wait(c1, "document.getElementById('save-status').textContent === 'Backed up'")
    c1.ev("OX.app.grid.select(0,0); OX.app.cmd('insertRows'); OX.app.wb.tx('y', function(){ OX.app.wb.setInput(OX.app.sheet, 0, 0, 'inserted'); }); 1")
    time.sleep(0.3)
    check("journal written", wait(c1, "document.getElementById('save-status').textContent === 'Backed up' && !OX.Persistence.session().basing"), True)
    time.sleep(0.4)
    c1.proc.kill(); c1.proc.wait()
    time.sleep(2.0)
    c2 = chrome_with_profile(9393, prof)
    c2.wait_ready()
    check("recovery prompt after crash", wait(c2, "!!document.querySelector('.dialog') && /Recover unsaved changes/.test(document.querySelector('.dialog').textContent)"), True)
    check("prompt names the file", c2.ev("/Crashy/.test(document.querySelector('.dialog').textContent)"), True)
    click_button(c2, "Recover")
    check("recovered contents", wait(c2, "OX.app.sheet.getValue(0,0) === 'inserted' && OX.app.sheet.getValue(50,0) === 'row 49'"), True)
    check("recovered formula recalculated", c2.ev("OX.app.sheet.getInput(1,1) + '=' + OX.app.sheet.getValue(1,1)"), "=COUNTA(A2:A51)=50")
    check("status: recovered", c2.ev("document.getElementById('save-status').textContent"), "Recovered")
    check("recovered file name", c2.ev("OX.app.fileName"), "Crashy")
    c2.ev("OX.app.wb.tx('z', function(){ OX.app.wb.setInput(OX.app.sheet, 60, 0, 'after recovery'); }); 1")
    wait(c2, "!OX.Persistence.session().basing"); time.sleep(1.2)
    c2.proc.kill(); c2.proc.wait()
    time.sleep(2.0)
    c3 = chrome_with_profile(9394, prof)
    c3.wait_ready()
    check("recovered session keeps journaling", wait(c3, "!!document.querySelector('.dialog') && /Crashy/.test(document.querySelector('.dialog').textContent)"), True)
    # a second recovery brings back everything: the first recovery's cells and the edit made after it
    click_button(c3, "Recover")
    check("second recovery keeps the contents", wait(c3, "OX.app.sheet.getValue(0,0) === 'inserted' && OX.app.sheet.getValue(50,0) === 'row 49' && OX.app.sheet.getValue(60,0) === 'after recovery'"), True)
    wait(c3, "!OX.Persistence.session().basing"); time.sleep(1.2)
    c3.proc.kill(); c3.proc.wait()
    time.sleep(2.0)
    c4 = chrome_with_profile(9395, prof)
    c4.wait_ready()
    check("third start offers it again", wait(c4, "!!document.querySelector('.dialog') && /Crashy/.test(document.querySelector('.dialog').textContent)"), True)
    click_button(c4, "Discard")
    time.sleep(0.8)
    check("discard leaves a blank workbook", c4.ev("OX.app.sheet.cells.size"), 0)
    c4.proc.kill(); c4.proc.wait()
    time.sleep(2.0)
    c5 = chrome_with_profile(9396, prof)
    c5.wait_ready(); time.sleep(1.5)
    check("no prompt after discard", c5.ev("!document.querySelector('.dialog')"), True)
    c5.proc.kill()
finally:
    shutil.rmtree(prof, ignore_errors=True)

print(f"{sum(results)}/{len(results)} passed")
sys.exit(0 if all(results) else 1)
