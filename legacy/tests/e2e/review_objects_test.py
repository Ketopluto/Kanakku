"""End-to-end test: threaded comments, protection, links, floating objects, cell styles, plugins (real Chrome via CDP).
Usage: python3 -I tests/e2e/review_objects_test.py /path/to/repo [--screenshots DIR]"""
import json, os, sys, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cdp import Chrome

ROOT = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 and not sys.argv[1].startswith('--') else os.path.join(os.path.dirname(__file__), '..', '..'))
SHOTS = sys.argv[sys.argv.index('--screenshots') + 1] if '--screenshots' in sys.argv else None
CTRL, ALT, META, SHIFT = 2, 1, 4, 8
results = []


def check(name, ok, detail=''):
    results.append((name, bool(ok)))
    print(('PASS ' if ok else 'FAIL ') + name + ('' if ok else '  -> ' + str(detail)))


def mouse(c, typ, x, y, mods=0, buttons=1):
    c.call('Input.dispatchMouseEvent', {'type': typ, 'x': x, 'y': y, 'button': 'left', 'buttons': buttons if typ != 'mouseReleased' else 0, 'clickCount': 1, 'modifiers': mods})


def click(c, x, y, mods=0):
    mouse(c, 'mouseMoved', x, y, mods, 0)
    mouse(c, 'mousePressed', x, y, mods)
    mouse(c, 'mouseReleased', x, y, mods)


def drag(c, x0, y0, x1, y1, mods=0):
    mouse(c, 'mouseMoved', x0, y0, mods, 0)
    mouse(c, 'mousePressed', x0, y0, mods)
    for i in range(1, 6):
        mouse(c, 'mouseMoved', x0 + (x1 - x0) * i / 5, y0 + (y1 - y0) * i / 5, mods)
    mouse(c, 'mouseReleased', x1, y1, mods)


def insert_text(c, text):
    c.call('Input.insertText', {'text': text})


def cell_center(c, r, col):
    return c.ev("(function(){const g=OX.app.grid, rc=g.cellRectScreen(%d,%d,%d,%d), b=OX.app.gridHost.getBoundingClientRect(); return [b.left+rc.x+rc.w/2, b.top+rc.y+rc.h/2, b.left+rc.x];})()" % (r, col, r, col))


def screenshot(c, path):
    import base64
    r = c.call('Page.captureScreenshot', {'format': 'png'})
    with open(path, 'wb') as f:
        f.write(base64.b64decode(r['result']['data']))


with Chrome(os.path.join(ROOT, 'index.html'), port=9403) as c:
    c.wait_ready()
    c.ev("window.__errs=[]; window.addEventListener('error', e => window.__errs.push(String(e.message))); window.__opened=[]; window.open = function(u){ window.__opened.push(u); return {}; }; true")
    c.ev("localStorage.clear(); OX.Settings.set('userName','Tess Tester'); OX.app.newWorkbook(); true")
    time.sleep(0.3)
    mod = META if c.ev("OX.isMac") else CTRL

    # ---------- threaded comments ----------
    c.ev("OX.app.grid.select(1,1); OX.app.focusGrid(); true")
    c.key('m', code='KeyM', mods=mod | ALT, vk=77)
    time.sleep(0.2)
    check('new comment opens composer', c.ev("!!document.querySelector('#side-panel textarea.cmt-input') && document.activeElement.classList.contains('cmt-input')"))
    insert_text(c, 'Please check this total')
    c.key('Enter', code='Enter', mods=mod, vk=13)
    time.sleep(0.2)
    th = c.ev("JSON.stringify(OX.Review.threadAt(OX.app.sheet,1,1))")
    check('comment posted with author', th and 'Please check this total' in th and 'Tess Tester' in th, th)
    c.ev("document.querySelector('.cmt-reply-btn').click(); true")
    time.sleep(0.1)
    insert_text(c, 'Looks right to me')
    c.key('Enter', code='Enter', mods=mod, vk=13)
    time.sleep(0.2)
    check('reply added to thread', c.ev("OX.Review.threadAt(OX.app.sheet,1,1).items.length") == 2)
    c.ev("OX.Review.resolve(OX.app, OX.app.sheet, 16385, true); true")
    check('thread resolved', c.ev("OX.Review.threadAt(OX.app.sheet,1,1).resolved") is True)
    c.ev("OX.app.focusGrid(); OX.app.undo(); true")
    check('resolve is undoable', c.ev("OX.Review.threadAt(OX.app.sheet,1,1).resolved") is False)
    c.ev("OX.app.grid.select(10,5); OX.app.cmd('nextComment'); true")
    check('next comment wraps to B2', c.ev("OX.app.sel.active.r===1 && OX.app.sel.active.c===1"))
    c.ev("OX.app.focusGrid(); true")
    x, y, _ = cell_center(c, 1, 1)
    mouse(c, 'mouseMoved', x, y, 0, 0)
    time.sleep(0.1)
    check('hover shows comment card', c.ev("(function(){const k=document.querySelector('.cmt-card'); return !!k && k.style.display==='block' && /check this total/.test(k.textContent);})()"))
    c.ev("OX.app.cmd('deleteComment'); true")
    check('delete comment', c.ev("OX.Review.threadAt(OX.app.sheet,1,1)") is None)
    c.ev("OX.app.undo(); true")
    check('delete comment undo restores thread', c.ev("!!OX.Review.threadAt(OX.app.sheet,1,1)"))
    c.ev("OX.Panels.close(); true")

    # notes -> comments
    c.ev("OX.app.wb.tx('n', ()=>OX.app.wb.setNote(OX.app.sheet, 4, 0, 'Old note')); OX.Review.convertNotes(OX.app); true")
    check('convert notes to comments', c.ev("!OX.app.sheet.getCell(4,0) || !OX.app.sheet.getCell(4,0).n") and c.ev("OX.Review.threadAt(OX.app.sheet,4,0).items[0].text") == 'Old note')

    # ---------- protection ----------
    c.ev("""(function(){const a=OX.app; a.wb.tx('x',()=>{a.wb.setInput(a.sheet,0,0,'locked'); a.wb.setInput(a.sheet,0,1,'=1+1');});
      a.grid.select(0,2); a.applyStyle({unlocked:true}); a.grid.select(0,1); a.applyStyle({hideFormula:true}); a.grid.select(0,0); return true;})()""")
    c.ev("OX.app.cmd('protectSheet'); true")
    time.sleep(0.2)
    check('protect sheet dialog', c.ev("!!Array.from(document.querySelectorAll('.dialog-title')).find(t=>t.textContent==='Protect Sheet')"))
    insert_text(c, 'pw1')
    c.key('Enter', code='Enter', vk=13)
    time.sleep(0.2)
    insert_text(c, 'pw1')
    c.key('Enter', code='Enter', vk=13)
    for _ in range(40):
        if c.ev("!!OX.app.sheet.protection"):
            break
        time.sleep(0.1)
    check('sheet protected with password hash', c.ev("!!(OX.app.sheet.protection && OX.app.sheet.protection.hash && OX.app.sheet.protection.hash.hashValue)"))
    c.ev("OX.app.grid.select(0,0); OX.app.focusGrid(); true")
    c.key('x', code='KeyX', text='x', vk=88)
    time.sleep(0.1)
    check('typing into locked cell blocked', c.ev("!OX.app.editor.active && OX.app.sheet.getValue(0,0)==='locked'"))
    check('protection message shown', c.ev("Array.from(document.querySelectorAll('.toast')).some(t=>/protected/.test(t.textContent))"))
    c.key('Delete', code='Delete', vk=46)
    check('delete on locked cell blocked', c.ev("OX.app.sheet.getValue(0,0)==='locked'"))
    c.ev("OX.app.doPaste('pasted','all'); true")
    check('paste on locked cell blocked', c.ev("OX.app.sheet.getValue(0,0)==='locked'"))
    check('no modal alert for protection', c.ev("!document.querySelector('.dialog-backdrop')"))
    check('hidden formula not in formula bar', c.ev("OX.app.grid.select(0,1); document.getElementById('formula-input').value===''"))
    c.ev("OX.app.grid.select(0,2); OX.app.focusGrid(); true")
    c.key('7', code='Digit7', text='7', vk=55)
    c.key('Enter', code='Enter', vk=13)
    check('unlocked cell editable', c.ev("OX.app.sheet.getValue(0,2)") == 7)
    c.ev("OX.app.cmd('insertRows'); true")
    check('insert rows blocked', c.ev("OX.app.sheet.getValue(0,0)==='locked'"))
    c.ev("OX.app.cmd('protectSheet'); true")  # toggles to unprotect (password prompt)
    time.sleep(0.2)
    insert_text(c, 'wrong')
    c.key('Enter', code='Enter', vk=13)
    time.sleep(0.2)
    check('wrong password rejected', c.ev("!!OX.app.sheet.protection && /not correct/.test(document.querySelector('.dialog .prot-error').textContent)"))
    c.ev("(function(){const i=document.querySelector('.dialog input[type=password]'); i.value='pw1'; document.querySelector('.dialog .btn.primary').click(); return true;})()")
    time.sleep(0.3)
    check('unprotect with password', c.ev("!OX.app.sheet.protection"))
    c.ev("OX.app.grid.select(0,0); OX.app.focusGrid(); true")
    c.key('Delete', code='Delete', vk=46)
    check('cell editable after unprotect', c.ev("OX.app.sheet.getValue(0,0)") is None)
    c.ev("OX.app.wb.tx('p',()=>{OX.app.wb.protection={structure:true};}); true")
    c.ev("OX.app.cmd('insertSheet'); true")
    check('workbook structure protection blocks insert sheet', c.ev("OX.app.wb.sheets.length") == 1)
    c.ev("OX.app.wb.protection=null; true")

    # ---------- links ----------
    c.ev("OX.app.wb.tx('x',()=>OX.app.wb.setInput(OX.app.sheet,2,2,'Example')); OX.app.grid.select(2,2); OX.app.focusGrid(); true")
    c.key('k', code='KeyK', mods=mod, vk=75)
    time.sleep(0.2)
    check('Ctrl/Cmd+K opens Insert Link', c.ev("!!Array.from(document.querySelectorAll('.dialog-title')).find(t=>t.textContent==='Insert Link')"))
    insert_text(c, 'example.com/docs')
    c.key('Enter', code='Enter', vk=13)
    time.sleep(0.2)
    check('link stored', c.ev("JSON.stringify(OX.app.sheet.hyperlinks.get(2*16384+2))") == '{"url":"https://example.com/docs"}')
    check('link styled blue + underline', c.ev("(function(){const s=OX.app.sheet.displayStyle(2,2); return s.color==='#0563C1' && !!s.u;})()"))
    cx, cy, left = cell_center(c, 2, 2)
    click(c, left + 8, cy)
    time.sleep(0.1)
    check('click on link text follows', c.ev("window.__opened.indexOf('https://example.com/docs')>=0"), c.ev("JSON.stringify(window.__opened)"))
    c.ev("OX.Links.set(OX.app, OX.app.sheet, 3, 2, {loc:'Sheet1!E20'}, 'Go'); true")
    cx, cy, left = cell_center(c, 3, 2)
    click(c, cx, cy, mod)
    time.sleep(0.1)
    check('Ctrl/Cmd+click internal link navigates', c.ev("OX.app.sel.active.r===19 && OX.app.sel.active.c===4"))
    c.ev("OX.app.wb.tx('x',()=>OX.app.wb.setInput(OX.app.sheet,5,2,'=HYPERLINK(\"https://h.example\",\"H\")')); true")
    check('HYPERLINK() result is a link', c.ev("JSON.stringify(OX.Links.linkAt(OX.app.sheet,5,2))") == '{"url":"https://h.example","formula":true}')
    c.ev("OX.app.grid.select(2,2); OX.app.cmd('removeLink'); true")
    check('remove link', c.ev("!OX.app.sheet.hyperlinks.has(2*16384+2)"))

    # ---------- shapes ----------
    c.ev("OX.app.grid.select(8,1); OX.app.cmd('insertShape','rect'); true")
    time.sleep(0.1)
    c.key('Enter', code='Enter', vk=13)
    time.sleep(0.2)
    check('shape inserted', c.ev("(OX.app.sheet.objects||[]).length") == 1)
    o = json.loads(c.ev("JSON.stringify(OX.app.sheet.objects[0])"))
    check('shape selected + Shape Format tab', c.ev("OX.app.objects.selected===OX.app.sheet.objects[0].id && !document.querySelector('.rtab[data-tab=shapeFormat]').hidden"))
    c.key('ArrowRight', code='ArrowRight', vk=39)
    time.sleep(0.1)
    check('arrow key nudges shape', c.ev("OX.app.sheet.objects[0].x") == o['x'] + 5)
    se = c.ev("(function(){const r=document.querySelector('.ox-obj.selected .h-se').getBoundingClientRect(); return [r.left+4, r.top+4];})()")
    drag(c, se[0], se[1], se[0] + 40, se[1] + 20)
    time.sleep(0.2)
    w1 = c.ev("OX.app.sheet.objects[0].w")
    check('drag handle resizes shape', abs(w1 - (o['w'] + 40)) <= 2, w1)
    body = c.ev("(function(){const r=document.querySelector('.ox-obj.selected').getBoundingClientRect(); return [r.left+r.width/2, r.top+r.height/2];})()")
    drag(c, body[0], body[1], body[0] + 30, body[1] + 30)
    time.sleep(0.2)
    check('drag moves shape', c.ev("OX.app.sheet.objects[0].x") == o['x'] + 5 + 30)
    c.ev("OX.app.undo(); OX.app.undo(); true")
    check('undo restores size', c.ev("OX.app.sheet.objects[0].w") == o['w'])
    c.ev("OX.app.objects.select(OX.app.sheet.objects[0].id); true")
    c.key('Delete', code='Delete', vk=46)
    time.sleep(0.1)
    check('delete shape', c.ev("OX.app.sheet.objects.length") == 0)
    c.ev("OX.app.undo(); true")
    check('undo restores shape', c.ev("OX.app.sheet.objects.length") == 1)
    c.ev("OX.app.objects.insertPicture('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='); true")
    time.sleep(0.3)
    check('picture inserted', c.ev("OX.app.sheet.objects.some(o=>o.type==='picture')"))

    # ---------- cell styles + rotation ----------
    c.ev("OX.app.grid.select(12,3); OX.app.cmd('cellStyle','Good'); true")
    check('cell style Good applied', c.ev("(function(){const s=OX.app.sheet.styleAt(12,3)||{}; return s.fill==='#C6EFCE' && s.color==='#006100' && s.cs==='Good';})()"))
    c.ev("OX.app.cmd('cellStyle'); true")
    time.sleep(0.2)
    check('gallery shows tiles', c.ev("document.querySelectorAll('.cs-tile').length") >= 40)
    c.key('Escape', code='Escape', vk=27)
    c.ev("OX.Menu.closeAll(); OX.app.wb.tx('x',()=>OX.app.wb.setInput(OX.app.sheet,12,4,'Angled')); OX.app.grid.select(12,4); OX.app.cmd('orientation',45); true")
    check('orientation sets rot', c.ev("OX.app.sheet.styleAt(12,4).rot") == 45)

    # ---------- plugins, custom functions, script ----------
    src = open(os.path.join(ROOT, 'examples', 'plugins', 'text-tools.js'), encoding='utf-8').read()
    c.ev("OX.Plugins.installFromSource(%s, 'text-tools.js'); true" % json.dumps(src))
    time.sleep(0.2)
    check('trust warning shown', c.ev("!!document.querySelector('.trust-warn')"))
    c.ev("document.querySelector('.dialog .btn.primary').click(); true")
    check('enable requires trust checkbox', c.ev("!!document.querySelector('.trust-warn')"))
    c.ev("document.querySelector('.dialog input[type=checkbox]').click(); document.querySelector('.dialog .btn.primary').click(); true")
    time.sleep(0.3)
    check('plugin active', c.ev("!!OX.Plugins.get('example.text-tools') && OX.Plugins.get('example.text-tools').active"))
    c.ev("OX.app.wb.tx('x',()=>OX.app.wb.setInput(OX.app.sheet,14,0,'=WORDCOUNT(\"one two three\")')); true")
    check('plugin function used in formula', c.ev("OX.app.sheet.getValue(14,0)") == 3)
    c.ev("OX.Plugins.setEnabled('example.text-tools', false); true")
    time.sleep(0.2)
    check('disabling plugin removes function', c.ev("OX.app.sheet.getValue(14,0) instanceof OX.FormulaError"))
    c.ev("OX.Plugins.setEnabled('example.text-tools', true); true")
    time.sleep(0.2)
    check('re-enabling restores function', c.ev("OX.app.sheet.getValue(14,0)") == 3)
    src2 = open(os.path.join(ROOT, 'examples', 'plugins', 'selection-stats.js'), encoding='utf-8').read()
    c.ev("OX.Plugins.install(%s, 'selection-stats.js', true); true" % json.dumps(src2))
    c.ev("OX.app.wb.tx('x',()=>{OX.app.wb.setInput(OX.app.sheet,20,0,'2');OX.app.wb.setInput(OX.app.sheet,21,0,'4');OX.app.wb.setInput(OX.app.sheet,22,0,'4');OX.app.wb.setInput(OX.app.sheet,20,1,'=STDDEVRANGE(A21:A23)');}); true")
    time.sleep(0.1)
    check('second plugin raw-range function', abs(c.ev("OX.app.sheet.getValue(20,1)") - 1.1547005) < 1e-6)
    c.ev("OX.CustomFunctions.define(OX.app, 'TAXED', ['amount','rate'], 'amount*(1+rate)', 'Adds tax'); OX.app.wb.tx('x',()=>OX.app.wb.setInput(OX.app.sheet,15,0,'=TAXED(100,0.2)')); true")
    check('LAMBDA custom function', abs(c.ev("OX.app.sheet.getValue(15,0)") - 120) < 1e-9)
    n0 = c.ev("OX.app.wb.undoStack.length")
    ok = c.ev("OX.Script.run(OX.app, 'api.workbook.setValue(\"H1\", 5); api.workbook.setValue(\"H2\", \"=H1*2\");', function(){})")
    check('script runs in one transaction', ok and c.ev("OX.app.sheet.getValue(1,7)") == 10 and c.ev("OX.app.wb.undoStack.length") == n0 + 1)
    c.ev("OX.app.undo(); true")
    check('script undone in one step', c.ev("OX.app.sheet.getValue(0,7)") is None and c.ev("OX.app.sheet.getValue(1,7)") is None)
    ok = c.ev("OX.Script.run(OX.app, 'api.workbook.setValue(\"H1\", 5); throw new Error(\"boom\");', function(){})")
    check('script error rolls back', ok is False and c.ev("OX.app.sheet.getValue(0,7)") is None)

    # ---------- xlsx round trip of everything ----------
    rt = c.ev("""(function(){OX.app.wb.tx('x',()=>{OX.Links; }); OX.Links.set(OX.app, OX.app.sheet, 2, 2, {url:'https://example.com/x'});
      const wb=OX.XLSX.read(OX.XLSX.write(OX.app.wb)); const s=wb.sheets[0];
      return JSON.stringify({c:s.comments&&s.comments.size, l:s.hyperlinks&&s.hyperlinks.size, o:(s.objects||[]).length, cs:(s.styleAt(12,3)||{}).fill, rot:(s.styleAt(12,4)||{}).rot});})()""")
    check('xlsx round trip keeps comments/links/objects/styles', rt == json.dumps({"c": 2, "l": 2, "o": 2, "cs": "#C6EFCE", "rot": 45}, separators=(',', ':')), rt)
    nat = c.ev("(function(){const wb=OX.Native.deserialize(OX.Native.serialize(OX.app.wb)); const s=wb.sheets[0]; return [s.comments.size, s.hyperlinks.size, s.objects.length].join(',');})()")
    check('.osheet round trip', nat == "2,2,2", nat)

    # New Window sync: a state message from the other window replaces the workbook but keeps this window's view
    sync = c.ev("""(function(){const a=OX.app; a.grid.select(7,3); const wb=OX.Native.deserialize(OX.Native.serialize(a.wb));
      wb.tx('x',()=>wb.setInput(wb.sheets[0],30,0,'from other window'));
      OX.NewWindow._apply(a, {kind:'opensheet-view', type:'state', bytes: OX.Native.serialize(wb)});
      return a.sheet.getValue(30,0)+'|'+a.sel.active.r+','+a.sel.active.c+'|'+!!OX.CommandRegistry.get('newWindow');})()""")
    check('new window state sync keeps selection', sync == 'from other window|7,3|true', sync)

    errs = c.ev("JSON.stringify(window.__errs)")
    check('no uncaught errors', errs == '[]', errs)

    if SHOTS:
        os.makedirs(SHOTS, exist_ok=True)
        for theme in ('light', 'dark'):
            c.ev("OX.app.cmd('theme','%s'); OX.Panels.close(); true" % theme)
            c.ev("OX.app.grid.select(1,1); OX.Review.openPanel(OX.app, 16385); document.querySelector('.rtab[data-tab=review]').click(); true")
            time.sleep(0.4)
            screenshot(c, os.path.join(SHOTS, 'review-%s.png' % theme))
            c.ev("OX.Panels.close(); OX.app.objects.select(OX.app.sheet.objects[0].id); true")
            time.sleep(0.3)
            screenshot(c, os.path.join(SHOTS, 'objects-%s.png' % theme))
            c.ev("OX.app.objects.deselect(); OX.app.grid.select(12,3); document.querySelector('.rtab[data-tab=home]').click(); OX.app.cmd('cellStyle'); true")
            time.sleep(0.3)
            screenshot(c, os.path.join(SHOTS, 'styles-%s.png' % theme))
            c.ev("OX.Menu.closeAll(); OX.Plugins.openManager(); true")
            time.sleep(0.3)
            screenshot(c, os.path.join(SHOTS, 'plugins-%s.png' % theme))
            c.ev("OX.Panels.close(); OX.app.grid.select(2,2); OX.Links.dialog(OX.app); true")
            time.sleep(0.3)
            screenshot(c, os.path.join(SHOTS, 'link-%s.png' % theme))
            c.key('Escape', code='Escape', vk=27)
            c.ev("OX.app.cmd('scriptPanel'); true")
            time.sleep(0.3)
            screenshot(c, os.path.join(SHOTS, 'script-%s.png' % theme))
            c.ev("OX.Panels.close(); OX.app.cmd('protectSheet'); true")
            time.sleep(0.3)
            screenshot(c, os.path.join(SHOTS, 'protect-%s.png' % theme))
            c.key('Escape', code='Escape', vk=27)
        c.ev("OX.app.cmd('theme','auto'); true")

passed = sum(1 for _, ok in results if ok)
print('%d/%d passed' % (passed, len(results)))
sys.exit(0 if passed == len(results) else 1)
