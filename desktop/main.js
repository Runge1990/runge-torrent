/**
 * Runge Torrent 桌面端（Electron 主进程）
 *
 * 架构：Electron 只负责窗口与界面，下载/服务运行在独立的 Node 子进程中
 * （使用 runtime/node.exe 便携运行时），因此不依赖系统安装 Node，也避免
 * 与 Electron 内置 Node 版本的兼容性问题。
 */
import { app, BrowserWindow, ipcMain, shell, Menu, dialog, session, clipboard } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const LOG_FILE = path.join(ROOT, 'data', 'desktop.log');

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(' ')}\n`;
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, line);
  } catch {}
}

process.on('uncaughtException', (err) => log('UNCAUGHT', err?.stack || String(err)));
process.on('unhandledRejection', (err) => log('UNHANDLED', err?.stack || String(err)));

let win = null;
let child = null;
let baseUrl = '';
let quitting = false;

log('--- boot ---', app.getVersion(), process.versions.electron, process.versions.node);

if (!app.requestSingleInstanceLock()) {
  log('another instance running, quit');
  app.quit();
} else {
  start();
}

function nodeRuntime() {
  const local = path.join(ROOT, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
  if (fs.existsSync(local)) return local;
  return process.env.RUNGE_NODE || 'node';
}

function freePort(preferred = 7777) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(preferred));
    srv.once('listening', () => {
      const { port } = srv.address();
      srv.close(() => resolve(preferred || port));
    });
    srv.listen(preferred, '127.0.0.1');
  });
}

function waitForServer(url, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      const req = http.get(url + '/api/config', (res) => {
        res.resume();
        resolve();
      });
      req.on('error', () => {
        req.destroy();
        if (Date.now() > deadline) return reject(new Error('本地服务启动超时'));
        setTimeout(tick, 250);
      });
      req.setTimeout(2500, () => req.destroy());
    };
    tick();
  });
}

async function start() {
  await app.whenReady();
  log('app ready');
  Menu.setApplicationMenu(null);

  // 清掉上一次运行的界面缓存，避免升级后仍加载旧 app.js / styles.css
  try {
    await session.defaultSession.clearCache();
  } catch (err) {
    log('clearCache failed', err?.message || err);
  }

  const port = await freePort(7777);
  baseUrl = `http://127.0.0.1:${port}`;
  const nodeBin = nodeRuntime();
  const args = [path.join(ROOT, 'server.js')];
  log('spawn', nodeBin, args.join(' '), 'port', port);

  let restarts = 0;

  const spawnServer = () => {
    try {
      child = spawn(nodeBin, args, {
        cwd: ROOT,
        windowsHide: true,
        env: { ...process.env, RUNGE_PORT: String(port), RUNGE_DEV: process.env.RUNGE_DEV || '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      log('spawn failed', err.message);
      dialog.showErrorBox('Runge Torrent 启动失败', `无法启动本地服务：\n${err.message}`);
      app.quit();
      return null;
    }

    child.stdout.on('data', (d) => log('[server]', String(d).trim()));
    child.stderr.on('data', (d) => log('[server:err]', String(d).trim()));
    child.on('exit', (code) => {
      log('server exited', code);
      child = null;
      if (quitting) return;
      // 下载引擎偶发异常也不能让用户看到「全空」：自动拉起并刷新界面
      if (restarts < 5) {
        restarts += 1;
        log('restarting server', restarts);
        setTimeout(async () => {
          if (quitting) return;
          spawnServer();
          try {
            await waitForServer(baseUrl);
            const win = BrowserWindow.getAllWindows()[0];
            if (win) win.loadURL(baseUrl);
            log('service recovered', restarts);
          } catch (err) {
            log('recover failed', err.message);
          }
        }, 1500);
      } else {
        dialog.showErrorBox('Runge Torrent 服务已停止', '本地下载服务多次异常退出，请重新打开程序。');
        app.quit();
      }
    });
    return child;
  };

  if (!spawnServer()) return;

  try {
    await waitForServer(baseUrl);
    log('service ready at', baseUrl);
  } catch (err) {
    log('wait failed', err.message);
    dialog.showErrorBox('Runge Torrent 启动失败', err.message);
    app.quit();
    return;
  }

  createWindow(baseUrl);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && baseUrl) createWindow(baseUrl);
  });
}

function createWindow(url) {
  win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1080,
    minHeight: 700,
    show: false,
    frame: false,
    backgroundColor: '#06060F',
    title: 'Runge Torrent',
    icon: path.join(ROOT, 'public', 'assets', 'logo-icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  log('window created');

  win.loadURL(url).catch((err) => log('loadURL failed', err?.message || err));
  win.webContents.on('did-finish-load', () => log('page loaded'));
  win.webContents.on('did-fail-load', (_e, code, desc) => log('did-fail-load', code, desc));

  win.once('ready-to-show', () => {
    log('ready-to-show');
    win.show();
    win.focus();
    startClipboardWatch();
  });

  const emitMax = () => win && !win.isDestroyed() && win.webContents.send('win:maximized', win.isMaximized());
  win.on('maximize', emitMax);
  win.on('unmaximize', emitMax);
  win.on('close', () => { win = null; });

  // 站外链接交给系统浏览器，站内链接留在应用内
  win.webContents.setWindowOpenHandler(({ url: target }) => {
    try {
      const u = new URL(target);
      if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') {
        return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true } };
      }
    } catch {}
    shell.openExternal(target);
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (e, target) => {
    if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+\//.test(target)) {
      e.preventDefault();
      shell.openExternal(target);
    }
  });
}

ipcMain.on('win:minimize', () => win && win.minimize());
ipcMain.on('win:toggle-max', () => {
  if (!win) return;
  if (win.isMaximized()) win.unmaximize();
  else win.maximize();
});
ipcMain.on('win:close', () => win && win.close());
ipcMain.handle('win:is-maximized', () => !!(win && win.isMaximized()));

/** 选择下载存放目录 */
ipcMain.handle('dialog:pick-folder', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '选择下载存放目录',
    properties: ['openDirectory', 'createDirectory'],
  });
  return r.canceled ? '' : (r.filePaths || [])[0] || '';
});

/**
 * 剪贴板监听：在网页上复制磁力后，软件开着就自动抓过来预览。
 * 只在内容变化时推送一次，避免不停弹。
 */
let lastClipboardText = '';
const MAGNET_RE = /magnet:\?[^\s"'<>]+/i;
const HASH_RE = /(?:^|[^0-9a-zA-Z])([0-9a-fA-F]{40})(?![0-9a-zA-Z])/;

function startClipboardWatch() {
  lastClipboardText = '';
  setInterval(() => {
    if (!win || win.isDestroyed()) return;
    let text = '';
    try {
      text = clipboard.readText() || '';
    } catch {
      return;
    }
    text = text.trim();
    if (!text || text === lastClipboardText) return;
    lastClipboardText = text;
    const m = MAGNET_RE.exec(text);
    const h = HASH_RE.exec(text);
    if (!m && !h) return;
    const magnet = m ? m[0].replace(/[.,;。，；、)）》】]+$/, '') : `magnet:?xt=urn:btih:${h[1].toLowerCase()}`;
    log('clipboard magnet detected', magnet.slice(0, 80));
    win.webContents.send('clipboard:magnet', magnet);
  }, 800);
}

ipcMain.handle('dialog:pick-media', async () => {  const r = await dialog.showOpenDialog(win, {
    title: '选择本地视频 / 音频',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: '视频音频', extensions: ['mp4', 'mkv', 'webm', 'mov', 'avi', 'm4v', 'ts', 'flv', 'wmv', 'mpg', 'mpeg', 'mp3', 'flac', 'aac', 'm4a', 'ogg', 'opus', 'wav'] },
      { name: '全部文件', extensions: ['*'] },
    ],
  });
  return r.canceled ? [] : r.filePaths || [];
});

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
});

app.on('window-all-closed', () => app.quit());

app.on('before-quit', () => {
  quitting = true;
  log('before-quit');
  if (!child) return;
  // 通知子进程保存状态并退出
  try {
    const req = http.request(baseUrl + '/api/shutdown', { method: 'POST', timeout: 1500 }, (res) => res.resume());
    req.on('error', () => {});
    req.end();
  } catch {}
  try { child.kill(); } catch {}
});
