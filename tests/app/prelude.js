// Helpers for tests/app checks (prepended by run_app_check.sh; EXPECTED is the file the app was given).
const sleep = ms => new Promise(r => setTimeout(r, ms));
/** The data table opened from the test file; refuses any other table. */
async function table() {
  for (let i = 0; i < 3000; i++) {
    const x = OX.app.sheet;
    if (x && OX.BigUI.isNativeSheet && OX.BigUI.isNativeSheet(x) && x.info && x.info.rows) {
      // Windows keeps the table's source in its \\?\ (verbatim) form
      if (String(x.info.source).replace(/^\\\\\?\\/, '') !== EXPECTED) throw new Error('refusing: the open table is not the test file (' + x.info.source + ')');
      return x;
    }
    if (i % 50 === 49) {
      const d = document.querySelector('.dialog');
      log('waiting: sheet ' + (x ? x.name + ' big=' + !!(OX.BigUI.isBig && OX.BigUI.isBig(x)) : 'none') + (d ? '; dialog: ' + d.textContent.slice(0, 160) : ''));
    }
    await sleep(100);
  }
  throw new Error('the test file did not open as a data table');
}
