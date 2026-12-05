// Optional native desktop shell (macOS .dmg / Windows installer) using Electron.
// The app is served from a privileged, secure custom origin (app://opensheet/) rather than file:// —
// browsers only grant disk storage (OPFS, used by 100M-row data tables) to secure origins, never to file://.
const { app, BrowserWindow, shell, protocol, net } = require('electron');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }
]);

function serveAppFiles() {
  protocol.handle('app', function (request) {
    const url = new URL(request.url);
    const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html';
    const file = path.resolve(ROOT, rel);
    // never serve anything outside the application folder
    if (file !== ROOT && !file.startsWith(ROOT + path.sep)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    title: 'OpenSheet',
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  win.loadURL('app://opensheet/index.html');
  win.webContents.setWindowOpenHandler(function (details) {
    if (details.url.startsWith('app://opensheet/')) return { action: 'allow' };   // View › New Window
    shell.openExternal(details.url);
    return { action: 'deny' };
  });
}

app.whenReady().then(function () {
  serveAppFiles();
  createWindow();
  app.on('activate', function () { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('window-all-closed', function () { if (process.platform !== 'darwin') app.quit(); });
