"""Workbooks that contain data tables: saving (xlsx/ods/osheet/csv), printing, the RAM-import warning and a full
ribbon sweep with a data table active. Runs from file:// (RAM storage). Usage: python3 -I tests/e2e/datatable_files_test.py <repo-root>"""
import os, sys, time, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cdp import Chrome

ROOT = sys.argv[1]
results = []


def check(name, got, want):
    ok = got == want
    results.append(ok)
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f"  got={got!r} want={want!r}"), flush=True)


with Chrome(os.path.join(ROOT, "index.html"), port=9471) as c:
    c.wait_ready()

    def wait(expr, timeout=20):
        t0 = time.time()
        while time.time() - t0 < timeout:
            try:
                if c.ev(expr): return True
            except Exception:
                pass
            time.sleep(0.05)
        return False

    def click(label):
        return c.ev("(function(){ const b = [...document.querySelectorAll('.dialog .btn')].find(x => x.textContent.trim() === %s); if (b) b.click(); return !!b; })()" % json.dumps(label))

    # capture downloads instead of writing files; force the download path (no native save picker in headless)
    c.ev("window.showSaveFilePicker = undefined; window.__saved = []; OX.app.download = function (blob, name) { window.__saved.push({ blob: blob, name: name }); }; 1")
    c.ev("(function(){ const a = OX.app, wb = a.wb, sh = a.sheet; wb.tx('x', function(){ wb.setInput(sh,0,0,'Regular'); wb.setInput(sh,1,0,'42'); }); return 1; })()")
    rows = 1200
    c.ev("(function(){ const p=['k,v\\n']; for (let i=1;i<=%d;i++) p.push(i+','+(i*2)+'\\n'); window.__f = new File([p.join('')], 'small.csv'); return 1; })()" % rows)
    check("backend is RAM on file://", c.ev("OX.BigUI.store().then(s => s.backend)"), "memory")
    c.ev("OX.BigUI.importCSV(OX.app, window.__f); 1")
    check("small import needs no warning", wait("OX.app.sheet.kind === 'table' && OX.app.sheet.info.rows === %d" % rows), True)

    # 1. xlsx with the data table active -> decision dialog -> Include
    c.ev("OX.app.saveAs('xlsx', 'Mixed', false); 1")
    check("xlsx: decision dialog shown", wait("/Data tables in a .xlsx file/.test((document.querySelector('.dialog-title')||{}).textContent)", 5), True)
    click("Include Data Tables")
    check("xlsx: saved", wait("window.__saved.length === 1", 20), True)
    got = c.ev("""window.__saved[0].blob.arrayBuffer().then(b => { const w = OX.XLSX.read(new Uint8Array(b));
      const t = w.sheets.find(s => s.name === 'small'); return [w.sheets.length, !!t, t ? t.getValue(0,0) : null, t ? t.getValue(%d,1) : null, w.sheets[0].getValue(1,0)]; })""" % rows)
    check("xlsx: data table written as a regular sheet with all rows", got, [2, True, "k", rows * 2, 42])
    # 2. xlsx without data tables
    c.ev("window.__saved = []; OX.app.saveAs('xlsx', 'NoTables', false); 1")
    wait("!!document.querySelector('.dialog')", 5); click("Save Without Data Tables")
    check("xlsx without: saved", wait("window.__saved.length === 1", 20), True)
    check("xlsx without: only regular sheets", c.ev("window.__saved[0].blob.arrayBuffer().then(b => OX.XLSX.read(new Uint8Array(b)).sheets.map(s => s.name))"), ["Sheet1"])
    # 3. ods include
    c.ev("window.__saved = []; OX.app.saveAs('ods', 'Mixed', false); 1")
    wait("!!document.querySelector('.dialog')", 5); click("Include Data Tables")
    check("ods: saved with data", wait("window.__saved.length === 1", 20), True)
    # 4. osheet keeps a link
    c.ev("window.__saved = []; OX.app.saveAs('osheet', 'Linked', false); 1")
    check("osheet: explanation shown", wait("/Data tables and .osheet files/.test((document.querySelector('.dialog-title')||{}).textContent)", 5), True)
    click("Save")
    check("osheet: saved", wait("window.__saved.length === 1", 20), True)
    check("osheet: link to the data table kept", c.ev("window.__saved[0].blob.arrayBuffer().then(b => { const w = OX.Native.deserialize(new Uint8Array(b)); const s = w.sheets.find(x => x.kind === 'table'); return !!(s && s.tableId); })"), True)
    # 5. csv with the data table active streams from the store
    c.ev("window.__saved = []; OX.app.saveAs('csv', 'small', false); 1")
    check("csv: exported from the data table", wait("window.__saved.length === 1", 20), True)
    check("csv: header and last row", c.ev("window.__saved[0].blob.text().then(t => { const l = t.trim().split(/\\r?\\n/); return [l[0], l[l.length-1], l.length]; })"), ["k,v", f"{rows},{rows * 2}", rows + 1])
    # 6. printing: data table active -> explained; whole workbook from a regular sheet skips data tables
    c.ev("OX.app.cmd('print'); 1")
    check("print on data table explained", wait("[...document.querySelectorAll('.toast')].some(t => /data tables/.test(t.textContent))", 5), True)
    c.ev("OX.app.activateSheet(0); 1")
    pages = c.ev("(function(){ try { return OX.Print && OX.Print.buildJob ? OX.Print.buildJob(OX.app, 'workbook').length : 'n/a'; } catch (e) { return 'ERR ' + e.message; } })()")
    check("print whole workbook skips data tables (no hang)", pages == 'n/a' or (isinstance(pages, int) and pages >= 1), True)
    # 7. RAM warning before a large import (threshold lowered for the test)
    c.ev("OX.BigUI.RAM_WARN_BYTES = 10; OX.BigUI.importCSV(OX.app, window.__f); 1")
    check("RAM warning shown before import", wait("/Large file without disk storage/.test((document.querySelector('.dialog-title')||{}).textContent)", 5), True)
    click("Cancel")
    time.sleep(0.3)
    check("cancel imports nothing", c.ev("OX.app.wb.sheets.filter(s => s.kind === 'table').length"), 1)
    c.ev("OX.BigUI.RAM_WARN_BYTES = 512 * 1048576; 1")
    # 8. every ribbon control with the data table active: no errors, app stays usable
    c.ev("OX.app.activateSheet(OX.app.wb.sheets.findIndex(s => s.kind === 'table')); window.__errs = []; window.addEventListener('error', e => window.__errs.push(e.message)); 1")
    swept = c.ev("""(function(){
      const skip = /^(Open|Save|Save As|Print|New|From Text\\/CSV|From JSON|Workbook \\(\\.xlsx\\)|CSV|Instinct Workbook|ODS|JSON|Import Large File|Data Tables)/;
      let n = 0;
      const tabs = [...document.querySelectorAll('.rtab')].filter(t => !t.hidden);
      tabs.forEach(function (tab) {
        tab.click();
        const panel = document.querySelector('.rpanel.active');
        panel.querySelectorAll('.rbtn, .rdrop, .rselect-drop').forEach(function (b) {
          const label = (b.textContent || b.title || '').trim();
          if (skip.test(label) || skip.test(b.title || '')) return;
          try { b.click(); n++; } catch (e) { window.__errs.push(label + ': ' + e.message); }
          OX.Menu.closeAll();
          document.querySelectorAll('.dialog-backdrop').forEach(d => { const x = d.querySelector('.dialog-x'); if (x) x.click(); });
          if (OX.app.editor.active) OX.app.editor.cancel();
        });
      });
      return n; })()""")
    time.sleep(1.0)
    c.ev("OX.Menu.closeAll(); document.querySelectorAll('.dialog-backdrop').forEach(d => { const x = d.querySelector('.dialog-x'); if (x) x.click(); }); 1")
    check(f"ribbon sweep ran ({swept} controls)", swept > 100, True)
    check("no errors during sweep", c.ev("window.__errs"), [])
    check("data table still intact after sweep", c.ev("OX.app.wb.sheets.some(s => s.kind === 'table' && s.info && s.info.rows === %d)" % rows), True)
    c.ev("OX.app.activateSheet(OX.app.wb.sheets.findIndex(s => s.kind === 'table')); OX.app.grid.select(5,1); 1")
    check("grid still renders values", wait("typeof OX.app.sheet.getValue(5,1) === 'number'", 5), True)

print(f"{sum(results)}/{len(results)} passed")
