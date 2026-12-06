/* Electron 主进程 - Windows 桌面应用 */
const { app, BrowserWindow, Menu, shell, ipcMain, protocol, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const https = require('https');

// 用自定义 app:// 协议加载页面，而不是 loadFile()。
// 原因：file:// 属于不透明源，Chromium 直接禁掉 IndexedDB，本地存储全部失效，
// 表现就是导入照片后点转换立刻报 "Cannot read properties of null (reading 'transaction')"。
// 注册成 standard + secure 之后，IndexedDB、Service Worker、Worker 才都能正常用。
protocol.registerSchemesAsPrivileged([{
  scheme: 'app',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
}]);

const ROOT = __dirname;
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm', '.gz': 'application/gzip', '.map': 'application/json',
  '.traineddata': 'application/octet-stream'
};

function registerAppProtocol() {
  protocol.handle('app', async request => {
    try {
      const u = new URL(request.url);
      let rel = decodeURIComponent(u.pathname || '/');
      if (!rel || rel === '/') rel = '/index.html';
      const full = path.normalize(path.join(ROOT, rel));
      // 只允许读应用目录内的文件，避免 ../ 越界
      if (!full.startsWith(path.normalize(ROOT))) {
        return new Response('forbidden', { status: 403 });
      }
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
        return new Response('not found', { status: 404 });
      }
      const data = await fs.promises.readFile(full);
      const type = MIME[path.extname(full).toLowerCase()] || 'application/octet-stream';
      return new Response(data, { status: 200, headers: { 'content-type': type } });
    } catch (e) {
      return new Response('load error: ' + e.message, { status: 500 });
    }
  });
}

// 云端 OCR 请求代理（渲染进程 CORS 受限，由主进程用 Node 发起）
ipcMain.handle('cloud-fetch', async (event, url, opts) => {
  opts = opts || {};
  try {
    const u = new URL(url);
    const headers = Object.assign({}, opts.headers || {});
    const body = opts.body || null;
    const result = await new Promise((resolve, reject) => {
      const req = https.request({
        hostname: u.hostname, path: u.pathname + u.search, method: opts.method || 'GET', headers
      }, res => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => resolve({ status: res.statusCode, text: data }));
      });
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
    return result.text;
  } catch (e) { throw e; }
});

let mainWindow;

// 导出落盘：让用户选一个目录，把所有文件放进同一个新建文件夹里。
// 浏览器版没有这个能力（只能一个个下载），所以渲染进程里保留了退路。
ipcMain.handle('save-files', async (event, files, label) => {
  try {
    const list = Array.isArray(files) ? files : [];
    if (!list.length) return { canceled: true };
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: '选择保存位置（会在里面新建一个文件夹）',
      buttonLabel: '保存到这里',
      properties: ['openDirectory', 'createDirectory']
    });
    if (canceled || !filePaths || !filePaths[0]) return { canceled: true };
    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
    const dir = path.join(filePaths[0], String(label || '简记导出').replace(/[\\/:*?"<>|]/g, '_') + '-' + stamp);
    fs.mkdirSync(dir, { recursive: true });
    let n = 0;
    for (const f of list) {
      const name = String(f.name || 'note').replace(/[\\/:*?"<>|]/g, '_');
      const buf = f.enc === 'base64'
        ? Buffer.from(String(f.data || ''), 'base64')
        : Buffer.from(String(f.data == null ? '' : f.data), 'utf8');
      fs.writeFileSync(path.join(dir, name), buf);
      n++;
    }
    return { ok: true, dir, count: n };
  } catch (e) {
    console.error('[save-files]', e);
    return { ok: false, error: e.message };
  }
});

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: '简记 SnapNote',
    icon: path.join(__dirname, 'assets', 'icons', 'icon-192.png'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: true,
      preload: path.join(__dirname, 'electron-preload.js')
    }
  });

  // 兜底：万一 app:// 协议没起来，退回 file:// 至少能打开界面（只是本地存储不可用）
  mainWindow.webContents.on('did-fail-load', (e, code, desc, url) => {
    console.error('load failed', code, desc, url);
    if (url && url.startsWith('app://')) mainWindow.loadFile('index.html');
  });
  mainWindow.loadURL('app://local/index.html');

  // 启动自检：把加载协议、IndexedDB 可用性、页面版本写进临时日志。
  // 桌面版曾经因为 file:// 拿不到 IndexedDB，表现为"转换失败"却查不出原因。
  mainWindow.webContents.on('did-finish-load', async () => {
    try {
      const info = await mainWindow.webContents.executeJavaScript(`(async () => {
        let idb = 'unknown';
        try {
          idb = await new Promise(res => {
            const r = indexedDB.open('snapnote_probe', 1);
            r.onsuccess = () => { try { r.result.close(); } catch (e) {} res('ok'); };
            r.onerror = () => res('error:' + (r.error && r.error.name));
            setTimeout(() => res('timeout'), 3000);
          });
        } catch (e) { idb = 'throw:' + (e && e.name); }
        return JSON.stringify({
          href: location.href,
          protocol: location.protocol,
          version: (window.SnapNote && window.SnapNote.version) || 'n/a',
          indexedDB: idb
        });
      })()`);
      require('fs').writeFileSync(require('path').join(require('os').tmpdir(), 'snapnote-boot.log'), info);
    } catch (e) { /* 自检失败不影响使用 */ }
  });

  // 外链用系统浏览器打开
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  // 精简菜单
  const menu = Menu.buildFromTemplate([
    { label: '文件', submenu: [
      { label: '导入照片', accelerator: 'Ctrl+O', click: () => mainWindow.webContents.executeJavaScript('document.getElementById("fileInput").click()') },
      { type: 'separator' },
      { label: '退出', accelerator: 'Ctrl+Q', click: () => app.quit() }
    ]},
    { label: '编辑', submenu: [
      { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }
    ]},
    { label: '视图', submenu: [
      { role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'zoomIn' }, { role: 'zoomOut' }
    ]},
    { label: '帮助', submenu: [
      { label: '关于简记', click: () => mainWindow.webContents.executeJavaScript('alert("简记 SnapNote v' + app.getVersion() + '\\n课堂板书批量转笔记 · 离线可用")') }
    ]}
  ]);
  Menu.setApplicationMenu(menu);
}

app.whenReady().then(() => {
  try { registerAppProtocol(); } catch (e) { console.error('register app:// failed', e); }
  createWindow();
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
