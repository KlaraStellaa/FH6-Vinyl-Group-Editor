'use strict';
const { app, BrowserWindow, protocol, net, ipcMain, dialog, shell, crashReporter } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const { pathToFileURL } = require('url');
const { resolveAutoSaveName } = require('./auto-name');
const { WorkcopyStore, atomicWrite } = require('./workcopy-store');
const workcopyStore = new WorkcopyStore();
const DLG = require('./dlg-i18n');    
const updateApply = require('./update-apply');    
const updateMirror = require('./update-mirror');  
const renderReport = require('./render-report');  
const crashGuard = require('./crash-guard');  
const gpuInfo = require('./gpu-info');  

function uiLang() {
  try {
    const s = readSettings();
    return DLG.dicts[s && s.lang] ? s.lang : 'zh-CN';
  } catch (e) { return 'zh-CN'; }
}
function dt(key, params) { return DLG.get(uiLang(), key, params); }
const NAME_I18N = require('./js/name-i18n');
function nt(key, params) { return NAME_I18N.get(uiLang(), key, params); }

function isPackagedBuild() {
  if (!app.isPackaged) return false;
  try {
    const exe = String(process.execPath || '').replace(/\\/g, '/').toLowerCase();
    if (exe.indexOf('/node_modules/electron/dist/') >= 0) return false;
  } catch (e) {   }
  return true;
}

const _dataDirs = {};
function appDataDir() {
  let base;
  if (!isPackagedBuild()) base = __dirname;
  else base = process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(app.getPath('exe'));
  if (!_dataDirs.__base) {
    if (!fs.existsSync(base)) { try { fs.mkdirSync(base, { recursive: true }); } catch (e) {   } }
    _dataDirs.__base = base;
  }
  return _dataDirs.__base;
}

let _dataRoot = null;
function dataRoot() {
  if (_dataRoot) return _dataRoot;
  const base = appDataDir();
  let root = path.join(base, 'FH6EditorData');
  let ok = false;
  try {
    if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true });
    const probe = path.join(root, '.write-test');
    fs.writeFileSync(probe, '1');
    fs.unlinkSync(probe);
    ok = true;
  } catch (e) { ok = false; }
  if (!ok) {
    try {
      root = path.join(app.getPath('appData'), 'FH6EditorData');
      fs.mkdirSync(root, { recursive: true });
      try { console.warn('[data] exe 目录不可写，数据根回退到', root); } catch (e3) {   }
    } catch (e2) {
      root = path.join(base, 'FH6EditorData');    
    }
  }
  _dataRoot = root;

  return root;
}
function adoptLegacyDir(oldPath, newPath, label) {
  if (!oldPath || oldPath === newPath) return false;
  if (fs.existsSync(newPath) || !fs.existsSync(oldPath)) return false;
  try {
    fs.mkdirSync(path.dirname(newPath), { recursive: true });
    fs.renameSync(oldPath, newPath);
    try { console.info('[data] 已迁入 FH6EditorData:', label, oldPath, '->', newPath); } catch (e4) {   }
    return true;
  } catch (e) {
    try { console.warn('[data] 迁移失败，继续使用旧位置:', label, String(e && e.message || e).slice(0, 120)); } catch (e5) {   }
    return false;
  }
}



function portableExePath() {
  return process.env.PORTABLE_EXECUTABLE_FILE || '';
}

function envDirPath() {
  if (!isPackagedBuild()) return '';
  try { return path.dirname(app.getPath('exe')); } catch (e) { return ''; }
}
function canApplyInPlace(dir) {
  try { return !!dir && fs.statSync(path.join(dir, 'resources')).isDirectory(); } catch (e) { return false; }
}

function updateStatePath() {
  try { return path.join(app.getPath('userData'), 'update-state.json'); } catch (e) { return ''; }
}
function updateResultPath() {
  try { return path.join(app.getPath('userData'), 'update-result.txt'); } catch (e) { return ''; }
}
let _pendingUpdate = null;
function pendingUpdateInfo() { return _pendingUpdate; }

function recoverUpdateState() {
  const sf = updateStatePath();
  if (!sf) return;
  const st = updateApply.readState(sf);
  if (!st || !st.at) return;

  try {
    const tgt = String(st.target || '');
    if (tgt && String(st.mode || '') !== 'apply') {
      const r = updateApply.recoverTarget(tgt, st.pkg, { check: checkExePackage });
      if (r.action === 'restored-backup') {
        appendLog('warn', '自动更新：上次替换中断，已用备份恢复 exe', { target: tgt });
      } else if (r.action === 'copied-pkg') {
        appendLog('warn', '自动更新：目标 exe 缺失，已用安装包补回', { target: tgt, size: r.size });
      } else if (r.action === 'missing') {
        appendLog('warn', '自动更新：目标 exe 缺失且无法恢复（请重新下载完整版）', { target: tgt, error: r.error });
      }
    }
  } catch (e) {
    appendLog('warn', '自动更新：exe 自愈检查失败（已忽略）', { message: String(e && e.message || e).slice(0, 160) });
  }
  const cur = app.getVersion();
  const to = String(st.to || '');
  const result = updateApply.readResult(updateResultPath());

  if (!to || to === 'unknown') {
    appendLog('info', '自动更新：上次安装结果未知，清理状态', { from: st.from, result: result || 'none' });
    updateApply.clearState(sf);
    try { fs.unlinkSync(updateResultPath()); } catch (e) {   }
    if (st.pkg) { try { fs.unlinkSync(st.pkg); } catch (e) {   } }
    return;
  }

  if (!updateApply.isNewer(to, cur)) {
    appendLog('info', '自动更新：上次替换已生效', { from: st.from, to: to, now: cur });
    updateApply.clearState(sf);
    try { fs.unlinkSync(updateResultPath()); } catch (e) {   }
    if (st.pkg) { try { fs.unlinkSync(st.pkg); } catch (e) {   } }
    return;
  }

  let pkgOk = false;
  try { pkgOk = !!(st.pkg && fs.existsSync(st.pkg) && checkExePackage(st.pkg).ok); } catch (e) { pkgOk = false; }
  _pendingUpdate = {
    from: String(st.from || ''),
    to: to,
    pkg: pkgOk ? String(st.pkg) : '',
    at: Number(st.at || 0),
    result: result || 'none'
  };
  appendLog('warn', '自动更新：上次替换没有生效（已保留安装包，可直接重试）', {
    from: st.from, to: to, now: cur, result: result || 'none', pkgKept: pkgOk
  });
  if (!pkgOk) {
    updateApply.clearState(sf);
    try { fs.unlinkSync(updateResultPath()); } catch (e) {   }
    _pendingUpdate = null;
  }
}

const EXE_MIN_BYTES = updateApply.EXE_MIN_BYTES;
function checkExePackage(file) { return updateApply.checkExePackage(file, { minBytes: EXE_MIN_BYTES }); }

function moveIntoPlace(src, dst) {
  try {
    fs.renameSync(src, dst);
    return 'rename';
  } catch (e) {
    if (!e || e.code !== 'EXDEV') throw e;
    fs.copyFileSync(src, dst);
    try { fs.unlinkSync(src); }
    catch (e2) { appendLog('warn', '手动安装：源文件删不掉（已复制，安装继续）', { file: path.basename(src), message: String(e2 && e2.message || e2).slice(0, 120) }); }
    return 'copy+unlink';
  }
}

function scheduleExeReplace(newExe, targetExe, meta) {
  const m = meta || {};
  let batDir = '';
  try { batDir = path.dirname(targetExe); } catch (e) { batDir = ''; }
  let script = null;
  if (batDir) {
    try { script = updateApply.scheduleExeReplace({ targetExe: targetExe, newExe: newExe, resultFile: updateResultPath(), batDir: batDir, delayPings: m.delayPings, retry: m.retry }); }
    catch (e) { script = null; }
  }
  if (!script) {
    script = updateApply.scheduleExeReplace({
      targetExe: targetExe,
      newExe: newExe,
      resultFile: updateResultPath(),
      batDir: os.tmpdir(),
      delayPings: m.delayPings,
      retry: m.retry
    });
  }
  return script;
}

function scheduleEnvApply(newExe, envDir, appName, version, meta) {
  const m = meta || {};
  const args = {
    newExe: newExe,
    envDir: envDir,
    appName: appName,
    version: version,
    resultFile: updateResultPath(),
    delayPings: m.delayPings,
    retry: m.retry
  };
  try {
    return updateApply.scheduleEnvApply(Object.assign({ batDir: envDir }, args));
  } catch (e) {
    return updateApply.scheduleEnvApply(Object.assign({ batDir: os.tmpdir() }, args));
  }
}

const STALE_TMP_MS = 10 * 60 * 1000;
function looksLikeOurExtraction(dir) {
  try {
    if (fs.existsSync(path.join(dir, 'app-64.7z'))) return true;
    if (!fs.existsSync(path.join(dir, 'FH6 Vinyl Group Editor.exe'))) return false;
    return fs.statSync(path.join(dir, 'resources')).isDirectory();
  } catch (e) { return false; }
}
function cleanStalePortableTemp() {
  let self = '', selfParent = '';
  try { self = path.dirname(process.execPath); selfParent = path.dirname(self); } catch (e) {   }
  const tmp = os.tmpdir();
  let names = [];
  try { names = fs.readdirSync(tmp); } catch (e) { return 0; }
  let killed = 0;
  for (const n of names) {
    const dir = path.join(tmp, n);
    if (dir === self || dir === selfParent) continue;
    let st;
    try { st = fs.statSync(dir); } catch (e) { continue; }
    if (!st.isDirectory()) continue;
    if (Date.now() - st.mtimeMs < STALE_TMP_MS) continue;
    if (!looksLikeOurExtraction(dir)) continue;
    try { fs.rmSync(dir, { recursive: true, force: true }); killed++; }
    catch (e) {   }
  }
  if (killed) appendLog('info', '已清理异常退出留下的临时解压目录', { dirs: killed, tmp: tmp });
  return killed;
}

const ISOLATE = process.env.SVGBIANJI_ISOLATE === '1';
if (ISOLATE) {
  const isoDir = process.env.SVGBIANJI_ISOLATE_DIR || path.join(os.tmpdir(), 'groupfh6-cdp-' + process.pid);
  app.setPath('userData', isoDir);
} else {
  try {
    const newUd = path.join(dataRoot(), 'chromium');
    adoptLegacyDir(path.join(appDataDir(), '_userdata'), newUd, 'userData');
    try { fs.mkdirSync(newUd, { recursive: true }); } catch (e2) {   }
    app.setPath('userData', newUd);
  } catch (e) {   }
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
  } else {
    app.on('second-instance', () => {
      const win = BrowserWindow.getAllWindows()[0];
      if (win) {
        if (win.isMinimized()) win.restore();
        win.focus();
      }
    });
  }
}

const GUARD_DIR = path.join(app.getPath('userData'), 'sve-guard');
let CRASH_STREAK = 0, GPU_SAFE = false;
try {
  CRASH_STREAK = crashGuard.readStreak(GUARD_DIR).count;
  GPU_SAFE = CRASH_STREAK >= crashGuard.DEGRADE_AFTER;
} catch (e) {   }
try {
  try {
    const dumpDir = path.join(dataRoot(), 'crashes');
    try { fs.mkdirSync(dumpDir, { recursive: true }); } catch (e2) {   }
    app.setPath('crashDumps', dumpDir);
  } catch (e2) {   }
  crashReporter.start({
    productName: 'FH6 Vinyl Group Editor',
    companyName: 'FH6',
    submitURL: '',
    uploadToServer: false,      
    compress: true,
    rateLimit: false
  });
} catch (e) {   }
const CRASH_DUMP_DIR = (function () {
  try { return app.getPath('crashDumps'); } catch (e) { return ''; }
})();
try { crashGuard.pruneDumps(CRASH_DUMP_DIR, 7 * 24 * 60 * 60 * 1000); } catch (e) {   }

let _gpuSkip = null;
function gpuSkip(name) {
  if (_gpuSkip) return !!_gpuSkip[name];
  _gpuSkip = {};
  try {
    const s = readSettings() || {};
    const arr = (s.gpu && Array.isArray(s.gpu.flags)) ? s.gpu.flags : [];
    arr.forEach(f => {
      const t = String(f || '').trim();
      if (t.charAt(0) !== '-') return;
      const k = t.slice(1).replace(/^--/, '').split('=')[0].trim();
      if (k) _gpuSkip[k] = 1;
    });
  } catch (e) {   }
  return !!_gpuSkip[name];
}

app.commandLine.appendSwitch('enable-gpu-rasterization');
if (!GPU_SAFE && !gpuSkip('ignore-gpu-blocklist')) app.commandLine.appendSwitch('ignore-gpu-blocklist');
if (!GPU_SAFE && !gpuSkip('enable-zero-copy')) app.commandLine.appendSwitch('enable-zero-copy');
app.commandLine.appendSwitch('disable-gpu-sandbox');
if (!gpuSkip('force-high-performance-gpu')) app.commandLine.appendSwitch('force-high-performance-gpu');

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }
]);

let forceClose = false;

let crashHandle = null;

let thumbRendererWin = null;
let thumbRendererReady = null;
let thumbRenderSeq = 0;
let thumbRenderTail = Promise.resolve();
const thumbRenderJobs = new Map();
const thumbFileInflight = new Map();
const thumbCachePublicUrl = key => 'app://thumb-cache/' + key + '.png';
let mainRendererPid = 0;
let thumbPriorityApplied = false;

function prioritizeThumbWork() {
  if (thumbPriorityApplied || !thumbRendererWin || thumbRendererWin.isDestroyed()) return;
  thumbPriorityApplied = true;
  try {
    if (mainRendererPid) os.setPriority(mainRendererPid, os.constants.priority.PRIORITY_ABOVE_NORMAL);
    os.setPriority(thumbRendererWin.webContents.getOSProcessId(), os.constants.priority.PRIORITY_LOW);
  } catch (err) {
    console.warn('[thumb-worker] 设置进程优先级失败', String(err && err.message || err).slice(0, 160));
  }
}

function rejectThumbRenderJobs(reason) {
  const err = reason instanceof Error ? reason : new Error(String(reason || '缩略图进程已关闭'));
  thumbRenderJobs.forEach(job => { clearTimeout(job.timer); job.reject(err); });
  thumbRenderJobs.clear();
}

function destroyThumbRenderer() {
  const win = thumbRendererWin;
  thumbRendererWin = null;
  thumbRendererReady = null;
  thumbPriorityApplied = false;
  rejectThumbRenderJobs(new Error('缩略图进程已关闭'));
  if (win && !win.isDestroyed()) win.destroy();
}

function ensureThumbRenderer() {
  if (thumbRendererWin && !thumbRendererWin.isDestroyed() && thumbRendererReady) return thumbRendererReady;
  const win = new BrowserWindow({
    width: 320, height: 320, show: false,
    paintWhenInitiallyHidden: true,
    webPreferences: {
      preload: path.join(__dirname, 'js', 'thumb-renderer-preload.js'),
      partition: 'sve-thumb-renderer',
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false
    }
  });
  win.__sveThumbRenderer = true;
  thumbRendererWin = win;
  thumbRendererReady = new Promise((resolve, reject) => {
    win.webContents.once('did-finish-load', () => {
      try { os.setPriority(win.webContents.getOSProcessId(), os.constants.priority.PRIORITY_LOW); }
      catch (err) { console.warn('[thumb-worker] 设置低优先级失败', String(err && err.message || err).slice(0, 160)); }
      resolve(win);
    });
    win.webContents.once('did-fail-load', (_event, code, desc) => reject(new Error('缩略图页面加载失败 ' + code + ': ' + desc)));
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    if (thumbRendererWin === win) {
      thumbRendererWin = null; thumbRendererReady = null;
      thumbPriorityApplied = false;
      rejectThumbRenderJobs(new Error('缩略图进程异常退出: ' + String(details && details.reason || 'unknown')));
    }
  });
  win.on('closed', () => {
    if (thumbRendererWin === win) {
      thumbRendererWin = null; thumbRendererReady = null;
      thumbPriorityApplied = false;
      rejectThumbRenderJobs(new Error('缩略图进程已关闭'));
    }
  });
  win.loadFile(path.join(__dirname, 'js', 'thumb-renderer.html'));
  return thumbRendererReady;
}

function runThumbRender(payload) {
  return ensureThumbRenderer().then(win => new Promise((resolve, reject) => {
    const id = ++thumbRenderSeq;
    const timer = setTimeout(() => {
      thumbRenderJobs.delete(id);
      reject(new Error('缩略图生成超时'));
      destroyThumbRenderer();
    }, 60000);
    thumbRenderJobs.set(id, { resolve, reject, timer, sender: win.webContents });
    win.webContents.send('sve-thumb-job', Object.assign({ id }, payload || {}));
  }));
}

function enqueueThumbRender(payload) {
  const task = thumbRenderTail.catch(() => {}).then(() => runThumbRender(payload));
  thumbRenderTail = task.catch(() => {});
  return task;
}

async function renderSvgThumbFile(name) {
  const safeName = String(name || '').replace(/[\\/:*?"<>|]/g, '_');
  if (!/\.svg$/i.test(safeName)) throw new Error('缩略图文件名无效');
  const sourcePath = path.join(ensureDataDir(DATA_DIRS.svg), safeName);
  const stat = await fs.promises.stat(sourcePath);
  if (!stat.isFile() || stat.size <= 0 || stat.size > 80 * 1024 * 1024) throw new Error('SVG 文件无效或过大');
  const cacheKey = crypto.createHash('sha1').update('thumb-v9-480\0' + sourcePath + '\0' + stat.size + '\0' + stat.mtimeMs).digest('hex');
  const cacheDir = path.join(app.getPath('userData'), 'svg-thumb-cache');
  const cachePath = path.join(cacheDir, cacheKey + '.png');
  try {
    const cached = await fs.promises.readFile(cachePath);
    if (cached.length > 8 && cached[0] === 0x89 && cached[1] === 0x50 && cached[2] === 0x4e && cached[3] === 0x47) {
      return { url: thumbCachePublicUrl(cacheKey), cached: true };
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') appendLog('warn', '缩略图磁盘缓存读取失败', { message: String(err.message || err).slice(0, 200) });
  }
  if (thumbFileInflight.has(cacheKey)) return thumbFileInflight.get(cacheKey);
  const task = (async () => {
    const rendered = await enqueueThumbRender({ sourcePath, cachePath });
    if (rendered && rendered.saved) return { url: thumbCachePublicUrl(cacheKey), cached: false };
    const url = String(rendered && rendered.url || '');
    const m = /^data:image\/png;base64,(.+)$/s.exec(url || '');
    let saved = false;
    if (m) {
      try {
        await fs.promises.mkdir(cacheDir, { recursive: true });
        await fs.promises.writeFile(cachePath, Buffer.from(m[1], 'base64'));
        saved = true;
      } catch (err) {
        appendLog('warn', '缩略图磁盘缓存写入失败', { message: String(err && err.message || err).slice(0, 200) });
      }
    }
    return { url: saved ? thumbCachePublicUrl(cacheKey) : url, cached: false };
  })().finally(() => thumbFileInflight.delete(cacheKey));
  thumbFileInflight.set(cacheKey, task);
  return task;
}

ipcMain.on('sve-thumb-result', (event, result) => {
  const job = thumbRenderJobs.get(result && result.id);
  if (!job || event.sender !== job.sender) return;
  thumbRenderJobs.delete(result.id);
  clearTimeout(job.timer);
  if (result.ok && (result.url || result.saved)) job.resolve(result);
  else job.reject(new Error(String(result.error || '缩略图生成失败')));
});

const GENERIC_THUMB_DIR = 'thumb-cache';        
function genericThumbDir(ns) {
  const safeNs = String(ns || '').replace(/[^a-z0-9_-]/gi, '').slice(0, 24);
  if (!safeNs) return null;
  return path.join(app.getPath('userData'), GENERIC_THUMB_DIR, safeNs);
}
function genericThumbPath(ns, key) {
  const dir = genericThumbDir(ns);
  const safeKey = String(key || '').toLowerCase();
  if (!dir || !/^[a-f0-9]{40}$/.test(safeKey)) return null;
  return path.join(dir, safeKey + '.png');
}
function genericThumbUrl(ns, key) {
  return 'app://thumb-cache/' + encodeURIComponent(String(ns)) + '/' + String(key) + '.png';
}
async function readGenericThumb(p) {
  if (!p) return false;
  try {
    const buf = await fs.promises.readFile(p);
    return buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  } catch (err) {
    if (err && err.code !== 'ENOENT') appendLog('warn', '缩略图缓存读取失败', { message: String(err.message || err).slice(0, 200) });
    return false;
  }
}
async function writeGenericThumb(p, dataUrlOrBuffer) {
  if (!p) return false;
  try {
    let buf;
    if (dataUrlOrBuffer instanceof Buffer) buf = dataUrlOrBuffer;
    else {
      const m = /^data:image\/png;base64,(.+)$/s.exec(String(dataUrlOrBuffer || ''));
      if (!m) return false;
      buf = Buffer.from(m[1], 'base64');
    }
    if (buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return false;
    await fs.promises.mkdir(path.dirname(p), { recursive: true });
    await fs.promises.writeFile(p, buf);
    return true;
  } catch (err) {
    appendLog('warn', '缩略图缓存写入失败', { message: String(err && err.message || err).slice(0, 200) });
    return false;
  }
}
async function dropGenericThumb(ns, key) {
  const p = genericThumbPath(ns, key);
  if (!p) return false;
  try { await fs.promises.unlink(p); return true; }
  catch (err) { return !!(err && err.code === 'ENOENT'); }
}
async function dropGenericThumbNamespace(ns) {
  const dir = genericThumbDir(ns);
  if (!dir) return false;
  try { await fs.promises.rm(dir, { recursive: true, force: true }); return true; }
  catch (err) { return false; }
}

const WORKCOPY_THUMB_NS = 'workcopy-thumb-v2';

function workcopyThumbIndexPath() {
  const dir = genericThumbDir(WORKCOPY_THUMB_NS);
  return dir ? path.join(dir, '_index.json') : null;
}
function readWorkcopyThumbIndex() {
  const p = workcopyThumbIndexPath();
  if (!p) return {};
  try { const o = JSON.parse(fs.readFileSync(p, 'utf8')); return (o && typeof o === 'object') ? o : {}; }
  catch (err) { return {}; }
}
function writeWorkcopyThumbIndex(idx) {
  const p = workcopyThumbIndexPath();
  if (!p) return;
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(idx), 'utf8');
  } catch (err) {   }
}
function rememberWorkcopyThumbKey(name, key) {
  const n = String(name || '');
  if (!n || !/^[a-f0-9]{40}$/.test(String(key || ''))) return;
  const idx = readWorkcopyThumbIndex();
  const list = Array.isArray(idx[n]) ? idx[n] : [];
  if (list.indexOf(key) < 0) list.push(key);
  idx[n] = list.slice(-8);             
  writeWorkcopyThumbIndex(idx);
}
function dropWorkcopyThumbs(names) {
  const idx = readWorkcopyThumbIndex();
  const touched = [];
  (names || []).forEach(raw => {
    const n = String(raw || '');
    if (!n) return;
    (idx[n] || []).forEach(k => {
      const p = genericThumbPath(WORKCOPY_THUMB_NS, k);
      if (p) { try { fs.unlinkSync(p); } catch (err) { if (!err || err.code !== 'ENOENT') touched.push(k); } }
    });
    delete idx[n];
  });
  writeWorkcopyThumbIndex(idx);
  return touched.length;
}

const LOG_MAX = 30000;
const logBuf = [];
let logSavedPath = null;
function settingsPath() { return path.join(appDataDir(), 'settings.json'); }

let _settingsWarned = false;
function readJsonQuiet(fp) {
  try {
    const o = JSON.parse(fs.readFileSync(fp, 'utf8'));
    return (o && typeof o === 'object' && !Array.isArray(o)) ? o : null;
  } catch (e) { return null; }
}
function readSettings() {
  const p = settingsPath();
  const cur = readJsonQuiet(p);
  if (cur) return cur;
  const bak = readJsonQuiet(p + '.bak');
  if (bak) {
    if (!_settingsWarned) {
      _settingsWarned = true;
      try { appendLog('warn', 'settings.json 已损坏，已回退到 .bak 备份并修复主文件', { path: p }); } catch (e) {   }
    }
    try { writeSettingsFile(bak, false); } catch (e) {   }
    return bak;
  }
  return {};
}
function writeSettingsFile(obj, keepBak) {
  const p = settingsPath();
  const text = JSON.stringify(obj || {}, null, 2);
  const tmp = p + '.tmp';
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { try { fs.closeSync(fd); } catch (e) {   } }
  try {
    fs.renameSync(tmp, p);           
  } catch (e) {
    fs.writeFileSync(p, text, 'utf8');
    try { fs.unlinkSync(tmp); } catch (e2) {   }
  }
  if (keepBak !== false) {
    try { fs.copyFileSync(p, p + '.bak'); } catch (e) {   }
  }
  return p;
}
function mergeSettings(incoming) {
  const prev = readSettings();
  const next = Object.assign({}, prev, (incoming && typeof incoming === 'object') ? incoming : {});
  if (incoming && incoming.gpu && typeof incoming.gpu === 'object') {
    next.gpu = Object.assign({}, (prev && prev.gpu) || {}, incoming.gpu);
  }
  return next;
}

const GPU_CONF = { compat: false, flags: [], from: '' };
function loadGpuConf() {
  let s = {};
  try { s = readSettings() || {}; } catch (e) { s = {}; }
  const g = (s && s.gpu && typeof s.gpu === 'object') ? s.gpu : {};
  GPU_CONF.compat = g.compat === true;
  const arr = Array.isArray(g.flags) ? g.flags : [];
  GPU_CONF.flags = arr.map(x => String(x || '').trim()).filter(Boolean);
  if (GPU_CONF.flags.length) GPU_CONF.from = 'settings.json';
  try {
    const fp = path.join(dataRoot(), 'gpu-flags.txt');
    if (fs.existsSync(fp)) {
      fs.readFileSync(fp, 'utf8').split(/\r?\n/).forEach(line => {
        const t = String(line || '').trim();
        if (t && t[0] !== '#') { GPU_CONF.flags.push(t); GPU_CONF.from = 'gpu-flags.txt'; }
      });
    }
  } catch (e) {   }
}
function applyGpuConf() {
  const seen = {};
  const add = f => {
    const t = String(f || '').trim().replace(/^--/, '');
    if (!t || seen[t]) return;
    seen[t] = 1;
    const eq = t.indexOf('=');
    if (eq > 0) app.commandLine.appendSwitch(t.slice(0, eq), t.slice(eq + 1));
    else app.commandLine.appendSwitch(t);
  };
  if (GPU_CONF.compat) add('disable-gpu-compositing');
  GPU_CONF.flags.forEach(add);
  if (GPU_CONF.compat) process.env.SVE_GPU_COMPAT = '1';
}
try {
  if (!ISOLATE || process.env.SVGBIANJI_GPU_CONF === '1') loadGpuConf();
  if (process.env.SVGBIANJI_GPU_COMPAT === '1') GPU_CONF.compat = true;
  applyGpuConf();
} catch (e) {   }
const DATA_DIRS = {
  svg: 'SVGImages',
  workcopy: 'WorkCopies',
  history: 'WorkCopiesHistory',
  logs: 'sve-logs',
  injectundo: 'InjectUndo'
};
const DATA_DIR_LEGACY = {
  SVGImages: 'SVG图像',
  WorkCopies: '工作副本',
  WorkCopiesHistory: '历史工作副本'
};
function ensureDataDir(name) {
  if (_dataDirs[name]) return _dataDirs[name];
  const root = dataRoot();
  let dir = path.join(root, name);
  const legacy = DATA_DIR_LEGACY[name];
  if (legacy) {
    const old = path.join(appDataDir(), legacy);
    const mid = path.join(appDataDir(), name);
    if (!fs.existsSync(mid) && fs.existsSync(old)) {
      try {
        fs.renameSync(old, mid);
        appendLog('info', '数据目录改用英文名', { from: legacy, to: name });
      } catch (e) {   }
    }
    if (!fs.existsSync(mid) && fs.existsSync(old)) {
      _dataDirs[name] = old;
      return old;
    }
  }
  adoptLegacyDir(path.join(appDataDir(), name), dir, name);
  if (!fs.existsSync(dir) && fs.existsSync(path.join(appDataDir(), name))) {
    dir = path.join(appDataDir(), name);
  }
  if (!fs.existsSync(dir)) { try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {   } }
  _dataDirs[name] = dir;
  return dir;
}
function logDirPath() {
  return ensureDataDir(DATA_DIRS.logs);
}
function fmtLogTime(d) {
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
    p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) + '.' + String(d.getMilliseconds()).padStart(3, '0');
}
const AUTOLOG_MAX_BYTES = 3 * 1024 * 1024;   
const AUTOLOG_KEEP = 2;                      
const AUTOLOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const AUTOLOG_FLUSH_MS = 400;
const AUTOLOG_FLUSH_LINES = 32;
let autoLogReady = false;
let autoLogPath = null;
let autoPending = [];
let autoFlushTimer = null;
function autoLogEnabled() {
  try {
    const s = readSettings();
    return !(s && s.diag && s.diag.autoWrite === false);
  } catch (e) { return true; }    
}
function autoLogDay() {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
const SESSION_STAMP = (function () {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + '-' +
    p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
})();
function autoLogFileFor(day, idx) {
  return path.join(logDirPath(), 'session-' + SESSION_STAMP + (idx ? '-' + idx : '') + '.log');
}
function cleanupSessionLogs() {
  try {
    const dir = logDirPath();
    const pre = 'session-' + SESSION_STAMP;
    fs.readdirSync(dir).forEach(n => {
      if (n.indexOf(pre) === 0 && /\.log$/.test(n)) {
        try { fs.unlinkSync(path.join(dir, n)); } catch (e) {   }
      }
    });
  } catch (e) {   }
}
function rotateAutoLog(fp) {
  try {
    if (!fs.existsSync(fp) || fs.statSync(fp).size < AUTOLOG_MAX_BYTES) return;
    const day = autoLogDay();
    for (let i = AUTOLOG_KEEP - 1; i >= 1; i--) {
      const src = autoLogFileFor(day, i), dst = autoLogFileFor(day, i + 1);
      try {
        if (fs.existsSync(src)) {
          if (fs.existsSync(dst)) fs.unlinkSync(dst);
          fs.renameSync(src, dst);
        }
      } catch (e) {   }
    }
    const f1 = autoLogFileFor(day, 1);
    if (fs.existsSync(f1)) fs.unlinkSync(f1);
    fs.renameSync(fp, f1);
  } catch (e) {   }
}
function cleanOldAutoLogs() {
  try {
    const dir = logDirPath();
    const re = /^session-(\d{4})-(\d{2})-(\d{2})(?:-\d+)?\.log$/;
    fs.readdirSync(dir).forEach(n => {
      const m = re.exec(n);
      if (!m) return;    
      const t = new Date(+m[1], +m[2] - 1, +m[3]).getTime();
      if (Date.now() - t > AUTOLOG_MAX_AGE_MS) {
        try { fs.unlinkSync(path.join(dir, n)); } catch (e) {   }
      }
    });
  } catch (e) {   }
}
function flushAutoLog() {
  if (!autoLogReady || !autoPending.length) {
    if (autoFlushTimer) { clearTimeout(autoFlushTimer); autoFlushTimer = null; }
    return;
  }
  const lines = autoPending;
  autoPending = [];
  if (autoFlushTimer) { clearTimeout(autoFlushTimer); autoFlushTimer = null; }
  if (!autoLogEnabled()) return;
  try {
    const fp = autoLogFileFor(autoLogDay(), 0);
    rotateAutoLog(fp);
    fs.appendFileSync(fp, lines.join('\n') + '\n', 'utf8');
    autoLogPath = fp;
  } catch (e) {   }
}
function queueAutoLog(line, urgent) {
  if (!autoLogReady) return;
  autoPending.push(line);
  if (urgent || autoPending.length >= AUTOLOG_FLUSH_LINES) flushAutoLog();
  else if (!autoFlushTimer) {
    autoFlushTimer = setTimeout(() => { autoFlushTimer = null; flushAutoLog(); }, AUTOLOG_FLUSH_MS);
  }
}
function appendLog(level, msg, data) {
  try {
    const line = '[' + fmtLogTime(new Date()) + '] [' + level + '] ' + msg + (data !== undefined ? ' | ' + JSON.stringify(data) : '');
    logBuf.push(line);
    if (logBuf.length > LOG_MAX) logBuf.splice(0, logBuf.length - LOG_MAX);
    queueAutoLog(line, level === 'error' || String(msg).indexOf('FLIP ') === 0);
  } catch (e) {   }
}
function saveLogFile() {
  try {
    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    const fp = path.join(logDirPath(),
      'sve-debug-' + d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + '-' +
      p(d.getHours()) + '-' + p(d.getMinutes()) + '-' + p(d.getSeconds()) + '.log');
    fs.writeFileSync(fp, logBuf.join('\n') + '\n', 'utf8');
    logSavedPath = fp;
    return { ok: true, path: fp, lines: logBuf.length };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}
process.on('uncaughtException', err => {
  try { appendLog('error', '主进程未捕获异常', { message: String(err && err.message), stack: String(err && err.stack).slice(0, 500) }); } catch (e) {   }
  try { if (crashHandle) crashHandle.noteFatal('uncaught-exception', String(err && err.message || err).slice(0, 200)); } catch (e) {   }
});
const RUNTIME_EVENTS = [];
function noteRuntimeEvent(what) {
  try {
    RUNTIME_EVENTS.push({ at: Date.now(), what: String(what || '').slice(0, 120) });
    if (RUNTIME_EVENTS.length > 20) RUNTIME_EVENTS.splice(0, RUNTIME_EVENTS.length - 20);
  } catch (e) {   }
}
app.on('child-process-gone', (_e, details) => {
  try {
    const d = details || {};
    if (!d.reason || d.reason === 'clean-exit') return;
    appendLog('error', '子进程异常退出', { type: d.type, reason: d.reason, exitCode: d.exitCode, name: d.name });
    noteRuntimeEvent('子进程退出 type=' + String(d.type || '?') + ' reason=' + String(d.reason || '?') +
      ' exit=' + String(d.exitCode != null ? d.exitCode : '?') + (d.name ? ' name=' + d.name : ''));
  } catch (e) {   }
});
const COLOR_JUDGE = function (st) {
  if (!st || !st.low) return '未知（没取到统计）';
  const names = ['R', 'G', 'B'];
  const dead = [];
  for (let i = 0; i < 3; i++) if (st.low[i] >= 0.95) dead.push(names[i]);
  if (dead.length === 1) return '单通道塌陷：缺 ' + dead[0] + '（缺 B = 整窗发黄；缺 G = 整窗发粉/淡紫）';
  if (dead.length === 2) return '两个通道塌陷：缺 ' + dead.join('+');
  if (dead.length === 3) return '整屏黑/白（另一类故障，不是单色化）';
  return '未命中（三通道都正常）';
};

async function buildRenderStateBlock(lines, shot) {
  const out = [];
  const d = new Date(), p = n => String(n).padStart(2, '0');
  out.push('');
  out.push('================ 渲染状态快照 ' + d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
    ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) + ' ================');
  let snap = null;
  try { snap = await gpuInfo.snapshot(app, null); } catch (e) { snap = { error: String(e && e.message || e) }; }
  const fs2 = (snap && snap.featureStatus) || {};
  out.push('[GPU 能力] 合成=' + (fs2.gpu_compositing || '?') + '  光栅=' + (fs2.rasterization || '?') +
    '  2Dcanvas=' + (fs2['2d_canvas'] || '?') + '  WebGL=' + (fs2.webgl || '?'));
  const gi = (snap && snap.gpuInfo) || {};
  const rawDevs = Array.isArray(gi.gpuDevice) ? gi.gpuDevice : [];
  const seen = {};
  const devs = [];
  rawDevs.forEach(function (dv) {
    const key = String(dv.vendorId || '') + ':' + String(dv.deviceId || '');
    const isSoft = /basic render/i.test(String(dv.deviceString || ''));
    if (isSoft || seen[key]) return;
    seen[key] = 1;
    devs.push(dv);
  });
  out.push('[适配器] ' + devs.length + ' 个' + (devs.length > 1 ? '（多适配器 ⇒ 存在跨适配器拷贝风险）' : '') +
    (rawDevs.length !== devs.length ? '  原始列表 ' + rawDevs.length + ' 条（已去重/剔除软件渲染器）' : ''));
  devs.forEach(function (dv, i) {
    out.push('   ' + (i + 1) + ') ' + String(dv.deviceString || '?').slice(0, 64) +
      ' | 驱动 ' + String(dv.driverVersion || '?') + ' | ' + String(dv.vendorId || '?') + ':' + String(dv.deviceId || '?'));
  });
  const wa = Array.isArray(gi.driverBugWorkarounds) ? gi.driverBugWorkarounds : [];
  out.push('[驱动 workaround] ' + (wa.length ? wa.join(', ') : '无') +
    (wa.length ? '   ← Chromium 认为这颗驱动需要绕开这些点' : ''));
  if (gi.problems !== undefined) out.push('[GPU problems] ' + String(gi.problems || '(none)').slice(0, 300));
  const disps = (snap && snap.displays) || [];
  disps.forEach(function (dp, i) {
    const pw = Math.round(dp.bounds.width * (dp.scaleFactor || 1));
    const ph = Math.round(dp.bounds.height * (dp.scaleFactor || 1));
    out.push('[显示器 ' + (i + 1) + '] ' + pw + 'x' + ph + '（DIP ' + dp.bounds.width + 'x' + dp.bounds.height +
      ' @缩放' + dp.scaleFactor + '）色深' + dp.colorDepth + ' 色彩空间=' + (dp.colorSpace || '—') +
      ' 旋转' + dp.rotation + (dp.primary ? ' 主屏' : '') + (dp.internal ? ' 内屏' : ''));
  });
  try {
    const win = BrowserWindow.getAllWindows().find(w => !w.isDestroyed());
    if (win) {
      const b = win.getBounds();
      out.push('[窗口] ' + b.width + 'x' + b.height + ' @' + b.x + ',' + b.y +
        '  visible=' + win.isVisible() + ' focused=' + win.isFocused() +
        ' minimized=' + win.isMinimized() + ' maximized=' + win.isMaximized());
    }
  } catch (e) {   }
  const gpulines = lines.filter(x => /子进程异常退出|GPU 进程|渲染进程异常退出/.test(x));
  out.push('[GPU 相关事件] ' + (gpulines.length ? gpulines.length + ' 条：' : '无'));
  gpulines.slice(-5).forEach(x => out.push('   ' + String(x).slice(0, 220)));
  if (shot && shot.ok) {
    const st = shot.stats || {};
    out.push('[颜色] 抓图通道=' + shot.mode + ' ' + shot.w + 'x' + shot.h +
      '  R mean=' + (st.mean ? st.mean[0] : '?') + ' low=' + (st.low ? st.low[0] : '?') +
      ' | G mean=' + (st.mean ? st.mean[1] : '?') + ' low=' + (st.low ? st.low[1] : '?') +
      ' | B mean=' + (st.mean ? st.mean[2] : '?') + ' low=' + (st.low ? st.low[2] : '?'));
    out.push('[判决] ' + COLOR_JUDGE(st) + '   （low = 该通道 ≤5 的像素占比；≥0.95 记塌陷）');
    out.push('[颜色快照图] ' + (shot.pngName || '(未保存)'));
  } else {
    out.push('[颜色] 抓图失败：' + ((shot && shot.error) || '未知'));
  }
  out.push('================ 快照结束 ================');
  out.push('');
  return out.join('\n');
}

async function exportLogWithState(payload) {
  const r = exportLogRange(payload);
  if (!r || !r.ok) return r;
  try {
    const win = BrowserWindow.getAllWindows().find(w => !w.isDestroyed());
    let shot = null;
    if (win) {
      try { shot = await gpuInfo.captureWindowPng(win); } catch (e) { shot = { ok: false, error: String(e && e.message || e) }; }
      if (shot && shot.ok && shot.png) {
        const pngPath = r.path.replace(/\.log$/i, '') + '.png';
        try {
          fs.writeFileSync(pngPath, shot.png);
          shot.pngName = path.basename(pngPath);
        } catch (e) { shot.pngName = '(写图失败：' + String(e && e.message || e).slice(0, 60) + ')'; }
      }
    }
    let exported = [];
    try { exported = fs.readFileSync(r.path, 'utf8').split(/\r?\n/); } catch (e) { exported = logBuf; }
    const block = await buildRenderStateBlock(exported, shot);
    fs.appendFileSync(r.path, block, 'utf8');
    r.state = shot && shot.ok ? shot.verdict : 'shot-failed';
    if (shot && shot.pngName) r.png = shot.pngName;
    try { appendLog('info', '导出日志（含渲染状态）', { path: path.basename(r.path), lines: r.lines, color: r.state, png: r.png || '' }); } catch (e) {   }
  } catch (e) {
    try { appendLog('warn', '导出日志时追加渲染状态失败（日志本体已导出）', { message: String(e && e.message || e).slice(0, 160) }); } catch (e2) {   }
  }
  return r;
}
function exportLogRange(payload) {
  try {
    const minutes = Math.max(0, Math.min(180, parseInt(payload && payload.minutes, 10) || 0));
    const filter = (payload && payload.filter) ? String(payload.filter) : null;
    flushAutoLog();
    let lines = logBuf;
    if (filter) lines = lines.filter(x => x.indexOf('"cat":"' + filter + '"') >= 0);
    if (minutes > 0) {
      const cut = Date.now() - minutes * 60000;
      const re = /^\[(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})\]/;
      lines = lines.filter(function (x) {
        const m = re.exec(x);
        if (!m) return false;
        return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]).getTime() >= cut;
      });
    }
    const d = new Date(), p = n => String(n).padStart(2, '0');
    const stamp = d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' +
      p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
    const name = 'sve-log-' + stamp + (filter ? '-' + filter : '') +
      (minutes > 0 ? '-last' + minutes + 'min' : '-all') + '.log';
    const fp = path.join(logDirPath(), name);
    fs.writeFileSync(fp, (lines.length ? lines.join('\n') : '（这段时间没有日志）') + '\n', 'utf8');
    logSavedPath = fp;
    try { require('electron').shell.showItemInFolder(fp); } catch (e) {   }
    return { ok: true, path: fp, lines: lines.length, minutes: minutes, filter: filter };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

function appName() {
  try {
    const pkg = require('./package.json');
    const n = (pkg && (pkg.productName || (pkg.build && pkg.build.productName))) || '';
    if (n) return n;
  } catch (e) {   }
  try { return app.getName() || 'FH6 Vinyl Group Editor'; } catch (e) { return 'FH6 Vinyl Group Editor'; }
}
function clipDocName(name, max) {
  const s = String(name == null || name === '' ? nt('name.untitled') : name);
  const m = max || 30;
  return s.length > m ? s.slice(0, m) + '…' : s;
}
async function askCloseDoc(win, docName) {
  const stub = process.env.SVGBIANJI_DIALOG_STUB;
  if (stub) {
    try {
      console.log('[dialog-stub] ' + JSON.stringify({
        title: appName(),
        message: dt('dlg.closeMsg', { app: appName(), name: clipDocName(docName) }),
        buttons: [dt('dlg.yes'), dt('dlg.no'), dt('dlg.cancel')],
        docName: clipDocName(docName)
      }));
    } catch (e) {   }
    return stub === 'save' ? 'save' : (stub === 'dont' ? 'dont' : 'cancel');
  }
  const r = await dialog.showMessageBox(win, {
    type: 'question',
    title: appName(),
    message: dt('dlg.closeMsg', { app: appName(), name: clipDocName(docName) }),
    buttons: [dt('dlg.yes'), dt('dlg.no'), dt('dlg.cancel')],
    defaultId: 0,
    cancelId: 2,
    noLink: true
  });
  return r.response === 0 ? 'save' : (r.response === 1 ? 'dont' : 'cancel');
}
async function askOverwrite(name) {
  const stub = process.env.SVGBIANJI_DIALOG_STUB;
  if (stub) {
    try {
      console.log('[dialog-stub] ' + JSON.stringify({
        title: dt('dlg.overwriteTitle'),
        message: dt('dlg.overwriteMsg', { name: clipDocName(name) }),
        buttons: [dt('dlg.yes'), dt('dlg.cancel')],
        docName: clipDocName(name)
      }));
    } catch (e) {   }
    return stub === 'save' || stub === 'yes';
  }
  if (process.env.SVGBIANJI_NO_CONFIRM === '1') return true;
  const opts = {
    type: 'warning',
    title: dt('dlg.overwriteTitle'),
    message: dt('dlg.overwriteMsg', { name: clipDocName(name) }),
    buttons: [dt('dlg.yes'), dt('dlg.cancel')],
    defaultId: 1,
    cancelId: 1,
    noLink: true
  };
  const win = BrowserWindow.getAllWindows()[0];
  const r = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
  return r.response === 0;
}
async function confirmClose(win) {
  if (process.env.SVGBIANJI_NO_CONFIRM === '1') { forceClose = true; win.close(); return; }
  let ok = true;
  try {
    ok = await win.webContents.executeJavaScript(
      '(async () => (typeof App !== "undefined" && App.Tabs && App.Tabs.closeAllTabsGuard) ? await App.Tabs.closeAllTabsGuard() : true)()'
    );
  } catch (err) {
    ok = true;  
  }
  if (ok === false) return;  
  await saveHistAnchorBeforeClose(win);
  forceClose = true;
  win.close();
}

async function saveHistAnchorBeforeClose(win) {
  try {
    await win.webContents.executeJavaScript(
      `(async () => {
        if (typeof App === 'undefined' || !App.state ||
            (!App.state.layers.length && !(App.state.bg && App.state.bg.image))) return false;
        if (!App.saveHistAnchor) return false;
        try { return !!(await App.saveHistAnchor()); }
        catch (e) { return false; }
      })()`
    );
  } catch (err) {   }
}

const WIN_CTL_ACTIONS = { 'minimize': 1, 'toggle-maximize': 1, 'close': 1 };

function windowCtlTarget(e) {
  const win = BrowserWindow.fromWebContents(e.sender);
  if (!win || win.isDestroyed()) return null;
  return win;
}

function sendWinState(win) {
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.send('window-state', { maximized: win.isMaximized(), focused: win.isFocused() });
  } catch (err) {   }
}

ipcMain.handle('window-control', (e, action) => {
  const win = windowCtlTarget(e);
  if (!win) return { ok: false, error: 'no-window' };
  const act = String(action || '');
  if (!WIN_CTL_ACTIONS[act]) return { ok: false, error: 'bad-action' };
  try {
    if (act === 'minimize') win.minimize();
    else if (act === 'toggle-maximize') { win.isMaximized() ? win.unmaximize() : win.maximize(); }
    else win.close();    
    return { ok: true, maximized: win.isMaximized() };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  }
});

ipcMain.handle('window-state-get', (e) => {
  const win = windowCtlTarget(e);
  if (!win) return { ok: false };
  return { ok: true, maximized: win.isMaximized(), focused: win.isFocused() };
});

function createWindow() {
  const testMode = !!process.env.SVGBIANJI_TEST;
  const win = new BrowserWindow({
    width: 1680,
    height: 1000,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: '#1e1f22',
    title: dt('app.title'),
    show: false,
    frame: false,
    icon: path.join(__dirname, 'icons', 'app-icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: !testMode
    }
  });
  win.setMenuBarVisibility(false);
  win.webContents.once('did-finish-load', () => {
    mainRendererPid = win.webContents.getOSProcessId();
    try { os.setPriority(mainRendererPid, os.constants.priority.PRIORITY_ABOVE_NORMAL); }
    catch (err) { console.warn('[main] 设置编辑器进程优先级失败', String(err && err.message || err).slice(0, 160)); }
  });
  win.once('ready-to-show', () => {
    win.show();
  });
  win.on('close', e => {
    if (forceClose) return; 
    e.preventDefault();
    confirmClose(win);
  });
  win.on('closed', () => { destroyThumbRenderer(); });
  win.webContents.on('render-process-gone', (_e, details) => {
    try {
      const why = 'reason=' + String((details && details.reason) || 'unknown') +
        ' exit=' + String(details && details.exitCode != null ? details.exitCode : '?');
      if (crashHandle) crashHandle.noteFatal('renderer-gone', why);
      noteRuntimeEvent('渲染进程退出 ' + why);
      appendLog('error', '渲染进程异常退出', { why: why });
    } catch (err) {   }
  });
  win.on('maximize', () => sendWinState(win));
  win.on('unmaximize', () => sendWinState(win));
  win.on('focus', () => sendWinState(win));
  win.on('blur', () => sendWinState(win));
  win.loadURL('app://local/index.html');
  win.webContents.on('console-message', (...args) => {
    try {
      const first = args[0] || {};
      const msg = (first && typeof first === 'object' && 'message' in first) ? first.message : (args[2] != null ? args[2] : JSON.stringify(first));
      console.log('[renderer]', msg);
    } catch (e) {   }
  });
}

function crashReasonText(info) {
  const c = info && info.crash;
  if (c && c.kind === 'renderer-gone') return dt('dlg.crashWhyRenderer', { why: c.detail || 'unknown' });
  if (c && c.kind === 'uncaught-exception') return dt('dlg.crashWhyUncaught', { why: c.detail || 'error' });
  return dt('dlg.crashWhyKilled');
}
function gpuSummary() {
  try {
    const s = app.getGPUFeatureStatus() || {};
    return {
      compositing: String(s.gpu_compositing || '').slice(0, 24),
      rasterization: String(s.rasterization || '').slice(0, 24),
      canvas: String(s['2d_canvas'] || '').slice(0, 24),
      webgl: String(s.webgl || '').slice(0, 24)
    };
  } catch (e) { return null; }
}
async function promptCrashExport(info) {
  if (!info || !info.crashed) return;
  const win = BrowserWindow.getAllWindows().find(w => !w.isDestroyed()) || null;
  const stub = String(process.env.SVGBIANJI_CRASH_STUB || '');
  const opt = {
    type: 'warning',
    title: appName(),
    message: dt('dlg.crashMsg'),
    detail: dt('dlg.crashDetail', {
      time: crashGuard.fmtTime(info.prev && info.prev.startedAt).slice(0, 16),
      version: (info.prev && info.prev.version) || app.getVersion(),
      why: crashReasonText(info)
    }) + (Number(info && info.streak) >= 2 ? '\n\n' + dt('dlg.crashStreak', { n: Number(info.streak) }) : ''),
    buttons: [dt('dlg.crashExport'), dt('dlg.crashSkip')],
    defaultId: 0,
    cancelId: 1,
    noLink: true
  };
  let choice = 0;
  if (stub === 'skip') choice = 1;
  else if (stub === 'export') choice = 0;
  else if (ISOLATE) choice = 1;             
  else {
    try {
      const r = win ? await dialog.showMessageBox(win, opt) : await dialog.showMessageBox(opt);
      choice = (r && r.response === 0) ? 0 : 1;
    } catch (e) { return; }
  }
  if (choice !== 0) { try { appendLog('info', '崩溃日志：用户选择不导出'); } catch (e) {   } return; }

  let r = null;
  try {
    r = crashGuard.writeCrashPackage({
      logDir: logDirPath(),
      excludePrefix: 'session-' + SESSION_STAMP,    
      privatePaths: [appDataDir(), dataRoot(), app.getPath('userData')],
      app: {
        product: appName(), version: app.getVersion(),
        packaged: isPackagedBuild(),
        portable: !!(process.env.PORTABLE_EXECUTABLE_DIR || process.env.SVE_PORTABLE_MODE),
        locale: uiLang()
      },
      env: {
        platform: process.platform, arch: process.arch, osRelease: os.release(),
        electron: process.versions.electron, chrome: process.versions.chrome,
        node: process.versions.node, totalMemMB: Math.round(os.totalmem() / 1048576)
      },
      gpu: gpuSummary(),
      prev: info.prev, crash: info.crash,
      dumpDir: CRASH_DUMP_DIR,
      events: RUNTIME_EVENTS.slice(),
      streak: Number(info.streak) || CRASH_STREAK,
      safeGpu: GPU_SAFE,
      autoLog: autoLogEnabled()
    });
  } catch (e) { r = { ok: false, error: String(e && e.message || e).slice(0, 200) }; }

  if (!r || !r.ok) {
    try { appendLog('warn', '崩溃日志导出失败', { error: r && (r.error || ''), detail: r && r.detail }); } catch (e) {   }
    if (stub) return;
    try {
      await dialog.showMessageBox({
        type: 'error', title: appName(), message: dt('dlg.crashFailTitle'),
        detail: dt('dlg.crashFail', { detail: String((r && (r.error || r.detail)) || '').slice(0, 200) }),
        buttons: [dt('dlg.crashClose')], noLink: true
      });
    } catch (e) {   }
    return;
  }
  try { appendLog('info', '崩溃日志已导出', { file: path.basename(r.path), bytes: r.bytes, logs: r.logs }); } catch (e) {   }
  if (stub) { console.log('[crash-stub] exported ' + r.path); return; }
  try {
    const done = await dialog.showMessageBox({
      type: 'info', title: appName(), message: dt('dlg.crashDoneTitle'),
      detail: dt('dlg.crashDone', { name: path.basename(r.path), size: crashGuard.fmtSize(r.bytes) }),
      buttons: [dt('dlg.crashOpen'), dt('dlg.crashClose')],
      defaultId: 1, cancelId: 1, noLink: true
    });
    if (done && done.response === 0) { try { shell.showItemInFolder(r.path); } catch (e) {   } }
  } catch (e) {   }
}

const THUMB_CACHE_MAX_FILES = 400;
const THUMB_CACHE_MAX_BYTES = 60 * 1024 * 1024;
const THUMB_CACHE_KEEP = 150;
async function sweepThumbCache() {
  const dir = path.join(app.getPath('userData'), 'svg-thumb-cache');
  let ents;
  try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (e) { return { removed: 0 }; }
  const files = [];
  let total = 0;
  for (const d of ents) {
    if (!d.isFile() || !/\.png$/i.test(d.name)) continue;
    try {
      const st = await fs.promises.stat(path.join(dir, d.name));
      files.push({ n: d.name, m: st.mtimeMs, s: st.size });
      total += st.size;
    } catch (e) {   }
  }
  if (files.length <= THUMB_CACHE_MAX_FILES && total <= THUMB_CACHE_MAX_BYTES) return { removed: 0, kept: files.length };
  files.sort((a, b) => a.m - b.m);
  let removed = 0, freed = 0, i2 = 0;
  while (i2 < files.length - THUMB_CACHE_KEEP &&
         (files.length - i2 > THUMB_CACHE_MAX_FILES || total - freed > THUMB_CACHE_MAX_BYTES)) {
    try { await fs.promises.unlink(path.join(dir, files[i2].n)); removed++; freed += files[i2].s; } catch (e) {   }
    i2++;
  }
  if (removed) {
    try { appendLog('info', '清理过期缩略图缓存', { removed, kept: files.length - removed, freedMB: Math.round(freed / 1048576) }); } catch (e) {   }
  }
  return { removed, freed };
}

app.whenReady().then(() => {
  try {
    [DATA_DIRS.svg, DATA_DIRS.workcopy, DATA_DIRS.history, DATA_DIRS.logs, DATA_DIRS.injectundo]
      .forEach(n => ensureDataDir(n));
  } catch (e) {   }
  let crashInfo = null;
  try {
    crashHandle = crashGuard.create({
      dir: path.join(app.getPath('userData'), 'sve-guard'),
      version: () => app.getVersion(),
      log: appendLog,
      privatePaths: [appDataDir(), dataRoot(), app.getPath('userData')]
    });
    crashInfo = crashHandle.begin();
    if (crashInfo && crashInfo.crashed) {
      appendLog('warn', '上次会话非正常退出', {
        at: crashGuard.fmtTime(crashInfo.prev.startedAt),
        stage: crashInfo.prev.stage || 'unknown',
        reason: crashInfo.crash ? crashInfo.crash.kind : 'no-record',
        streak: crashInfo.streak || 0,
        gpuSafe: GPU_SAFE
      });
    }
  } catch (e) {
    appendLog('warn', '崩溃守卫初始化失败（已忽略）', { message: String(e && e.message || e).slice(0, 160) });
  }
  setTimeout(() => { try { sweepThumbCache(); } catch (e) {   } }, 4000);
  try {
    cleanOldAutoLogs();
    autoLogReady = true;
    if (autoLogEnabled() && logBuf.length) {
      autoPending = logBuf.slice().concat(autoPending);
      flushAutoLog();
    }
    appendLog('info', '会话开始', {
      ver: app.getVersion(), platform: process.platform, pid: process.pid,
      packaged: isPackagedBuild(),
      exe: String(process.env.PORTABLE_EXECUTABLE_FILE || app.getPath('exe') || '').slice(-160),
      autoLog: autoLogEnabled(),
      gpuConf: { compat: GPU_CONF.compat, flags: GPU_CONF.flags, from: GPU_CONF.from },
      crashStreak: CRASH_STREAK, gpuSafe: GPU_SAFE,
      gpu: gpuSummary()
    });
    Promise.resolve().then(() => app.getGPUInfo('basic')).then(info => {
      const dev = (info && Array.isArray(info.gpuDevice)) ? info.gpuDevice[0] : null;
      if (!dev) return;
      appendLog('info', 'GPU 设备', {
        vendor: String(dev.vendorString || '').slice(0, 32),
        device: String(dev.deviceString || '').slice(0, 48),
        vendorId: dev.vendorId, deviceId: dev.deviceId,
        driverVendor: String(dev.driverVendor || '').slice(0, 32),
        driverVersion: String(dev.driverVersion || '').slice(0, 40),
        driverDate: String(dev.driverDate || '').slice(0, 24)
      });
    }).catch(e => {   });
  } catch (e) {   }
  try {
    if (process.env.SVE_PORTABLE_MODE === 'sibling') {
      const vf = path.join(app.getPath('userData'), 'sibling-app-version.txt');
      fs.mkdirSync(path.dirname(vf), { recursive: true });
      fs.writeFileSync(vf, app.getVersion(), 'utf8');
    }
  } catch (e) {   }
  try { recoverUpdateState(); } catch (e) { appendLog('warn', '更新状态恢复失败（已忽略）', { message: String(e && e.message || e).slice(0, 160) }); }

  try {
    require('./update-check').check({
      onLog: appendLog,
      t: dt,
      onAvailable: function (info) {
        try { if (info) info.isDev = !isPackagedBuild(); } catch (e) {   }
        try {
          const pend = pendingUpdateInfo();
          if (pend && String(pend.to) === String(info && info.remote)) info.pendingLocal = true;
        } catch (e) {   }
        const push = (tries) => {
          const w = BrowserWindow.getAllWindows().find(x => !x.isDestroyed());
          if (w && w.webContents && !w.webContents.isLoading()) {
            try { w.webContents.send('update-available', info); return; } catch (e) {   }
          }
          if (tries > 0) setTimeout(() => push(tries - 1), 1000);
        };
        push(20);
      }
    });
  }
  catch (e) { appendLog('warn', '更新检查模块加载失败（已忽略）', { message: String(e && e.message || e).slice(0, 160) }); }

  try {
    const exePath = process.env.PORTABLE_EXECUTABLE_FILE || (isPackagedBuild() ? app.getPath('exe') : '');
    if (exePath) {
      const dir = path.dirname(exePath);
      const pend = pendingUpdateInfo();
      const keep = (pend && pend.pkg) ? path.resolve(pend.pkg).toLowerCase() : '';
      const now = Date.now();
      const targetAlive = fs.existsSync(exePath);
      fs.readdirSync(dir).forEach(n => {
        const isBak = /\.old\.exe$/i.test(n);
        const isUpd = /^update-(manual-)?\d+\.exe$/i.test(n);
        const isScript = /^sve-(replace|apply|update-restart)-[\d-]+\.(bat|cmd)$/i.test(n);
        if (!isBak && !isUpd && !isScript) return;
        if (isBak && !targetAlive) return;
        const fp = path.join(dir, n);
        if (keep && path.resolve(fp).toLowerCase() === keep) return;
        if (isScript) {
          try { if (now - fs.statSync(fp).mtimeMs < 10 * 60 * 1000) return; } catch (e) { return; }
        }
        try { fs.unlinkSync(fp); } catch (e) {   }
      });
    }
  } catch (e) {   }
  try {
    const tmpDir = os.tmpdir();
    fs.readdirSync(tmpDir).forEach(n => {
      if (/^sve-(replace|apply|update-restart)-[\d-]+\.(bat|cmd)$/i.test(n)) {
        try { fs.unlinkSync(path.join(tmpDir, n)); } catch (e) {   }
      }
    });
  } catch (e) {   }
  if (isPackagedBuild()) setTimeout(() => cleanStalePortableTemp(), 5000);
  protocol.handle('app', (request) => {
    const u = new URL(request.url);
    if (u.hostname === 'thumb-cache') {
      const rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
      const single = /^[a-f0-9]{40}\.png$/i.test(rel);
      const namespaced = /^[a-z0-9_-]{1,24}\/[a-f0-9]{40}\.png$/i.test(rel);
      if (!single && !namespaced) return new Response('forbidden', { status: 403 });
      const fp = namespaced
        ? path.join(app.getPath('userData'), GENERIC_THUMB_DIR, rel)
        : path.join(app.getPath('userData'), 'svg-thumb-cache', rel);
      return net.fetch(pathToFileURL(fp).toString()).catch(err => {
        appendLog('warn', '缩略图缓存文件读取失败', { name: rel, message: String(err && err.message || err).slice(0, 200) });
        return new Response('not found', { status: 404 });
      });
    }
    if (u.hostname === 'fonts') {
      const rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
      if (!/^[a-z0-9_-]{1,40}\.(ttf|otf|ttc|woff2?)$/i.test(rel)) return new Response('forbidden', { status: 403 });
      const fp = path.join(appDataDir(), 'fonts', rel);
      const types = { '.ttf': 'font/ttf', '.otf': 'font/otf', '.ttc': 'font/collection', '.woff': 'font/woff', '.woff2': 'font/woff2' };
      try {
        const buf = fs.readFileSync(fp);
        return new Response(buf, {
          status: 200,
          headers: {
            'Content-Type': types[path.extname(rel).toLowerCase()] || 'application/octet-stream',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'no-cache'
          }
        });
      } catch (err) {
        return new Response('not found', { status: 404 });
      }
    }
    let p = decodeURIComponent(u.pathname);
    if (!p || p === '/') p = '/index.html';
    const root = path.normalize(__dirname + path.sep);
    const fp = path.normalize(path.join(__dirname, p.replace(/^\//, '')));
    if (!fp.startsWith(root)) {
      return new Response('forbidden', { status: 403 });
    }
    return net.fetch(pathToFileURL(fp).toString()).catch(err => {
      console.log('[protocol-miss]', request.url.slice(0, 120), '->', fp, '|', err && err.message);
      return new Response('not found: ' + p, { status: 404 });
    });
  });

  ipcMain.handle('open-svg-dialog', async () => {
    const r = await dialog.showOpenDialog({
      title: dt('dlg.openSvg'),
      filters: [{ name: dt('dlg.filterSvg'), extensions: ['svg'] }],
      properties: ['openFile']
    });
    if (r.canceled || !r.filePaths.length) return { canceled: true };
    const p = r.filePaths[0];
    try {
      const st = fs.statSync(p);
      if (st.size > 300 * 1024 * 1024) return { canceled: true, error: '文件过大' };
      const content = fs.readFileSync(p, 'utf8');
      return { canceled: false, path: p, name: path.basename(p), content };
    } catch (err) {
      return { canceled: true, error: String(err) };
    }
  });

  ipcMain.handle('save-svg-dialog', async (e, payload) => {
    const r = await dialog.showSaveDialog({
      title: dt('dlg.exportSvg'),
      defaultPath: payload.defaultName || (nt('name.untitled') + '.svg'),
      filters: [{ name: dt('dlg.filterSvg'), extensions: ['svg'] }]
    });
    if (r.canceled || !r.filePath) return { canceled: true };
    try {
      fs.writeFileSync(r.filePath, payload.content, 'utf8');
      return { canceled: false, path: r.filePath };
    } catch (err) {
      return { canceled: true, error: String(err) };
    }
  });

  ipcMain.handle('work-save', async (e, payload) => {
    const r = await dialog.showSaveDialog({
      title: dt('dlg.saveWork'),
      defaultPath: payload.defaultName || (nt('name.workcopy') + '.svework'),
      filters: [{ name: dt('dlg.filterWork'), extensions: ['svework'] }, { name: dt('dlg.filterAll'), extensions: ['*'] }]
    });
    if (r.canceled || !r.filePath) return { canceled: true };
    try {
      fs.writeFileSync(r.filePath, payload.content, 'utf8');
      return { canceled: false, path: r.filePath };
    } catch (err) {
      return { canceled: true, error: String(err) };
    }
  });
  ipcMain.handle('work-open', async () => {
    const r = await dialog.showOpenDialog({
      title: dt('dlg.openWork'),
      filters: [{ name: dt('dlg.filterWork'), extensions: ['svework', 'json'] }, { name: dt('dlg.filterAll'), extensions: ['*'] }],
      properties: ['openFile']
    });
    if (r.canceled || !r.filePaths.length) return { canceled: true };
    try {
      const p = r.filePaths[0];
      const st = fs.statSync(p);
      if (st.size > 200 * 1024 * 1024) return { canceled: true, error: '文件过大' };
      const content = fs.readFileSync(p, 'utf8');
      workcopyStore.validate(content);
      return { canceled: false, path: p, name: path.basename(p), content, source: workcopyStore.source(p, content) };
    } catch (err) {
      return { canceled: true, error: String(err) };
    }
  });


  function histAnchorDirPath() {
    return ensureDataDir(DATA_DIRS.history);
  }
  function histAnchorLimit() {
    try {
      const s = readSettings();
      const n = Number(s && s.autoSave && s.autoSave.limit);
      if (isFinite(n) && n >= 1 && n <= 1000) return Math.round(n);
    } catch (err) {   }
    return 15;
  }
  const pad2 = n => String(n).padStart(2, '0');
  function histAnchorName(d) {
    return '锚点-' + d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + '-' +
      pad2(d.getHours()) + '-' + pad2(d.getMinutes()) + '-' + pad2(d.getSeconds()) + '.svework';
  }
  function histAnchorTime(name) {
    const m = /^锚点-(\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2})(?:-\d+)?\.svework$/.exec(name || '');
    if (!m) return name || '';
    const p = m[1].split('-'); 
    return p[0] + '-' + p[1] + '-' + p[2] + ' ' + p[3] + ':' + p[4] + ':' + p[5];
  }
  ipcMain.handle('hist-anchor-save', async (e, payload) => {
    try {
      const dir = histAnchorDirPath();
      const d = new Date();
      let name = histAnchorName(d);
      let i = 1;
      while (fs.existsSync(path.join(dir, name))) name = histAnchorName(d) + '-' + (++i) + '.svework';
      fs.writeFileSync(path.join(dir, name), payload.content, 'utf8');
      const files = fs.readdirSync(dir).filter(f => /^锚点-.*\.svework$/.test(f)).sort();
      const limit = histAnchorLimit();
      while (files.length > limit) {
        const oldest = files.shift();
        try { fs.unlinkSync(path.join(dir, oldest)); } catch (e2) {   }
      }
      return { ok: true, name };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });
  ipcMain.handle('hist-anchor-list', async () => {
    try {
      const dir = histAnchorDirPath();
      const files = fs.readdirSync(dir).filter(f => /^锚点-.*\.svework$/.test(f)).sort();
      return { ok: true, files: files.map(f => ({ name: f, time: histAnchorTime(f) })) };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });
  ipcMain.handle('hist-anchor-read', async (e, payload) => {
    try {
      const name = String(payload.name || '').replace(/[\\/:*?"<>|]/g, '_');
      const p = path.join(histAnchorDirPath(), name);
      if (!fs.existsSync(p)) return { ok: false, error: '锚点不存在' };
      const content = fs.readFileSync(p, 'utf8');
      return { ok: true, content, name, mtimeMs: fs.statSync(p).mtimeMs };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  ipcMain.handle('confirm-close-doc', async (e, payload) => {
    try {
      const win = BrowserWindow.fromWebContents(e.sender);
      if (!win) return { action: 'dont' };
      if (process.env.SVGBIANJI_NO_CONFIRM === '1') return { action: 'dont' };
      const action = await askCloseDoc(win, payload && payload.name);
      return { action };
    } catch (err) {
      return { action: 'dont', error: String(err && err.message || err) };
    }
  });
  ipcMain.handle('app-flags', async () => ({
    testMode: !!process.env.SVGBIANJI_TEST,
    exeDir: appDataDir(),
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    platform: process.platform,
    osRelease: os.release()
  }));
  ipcMain.handle('settings-get', async () => {
    try {
      return { ok: true, settings: readSettings() };
    } catch (err) {
      return { ok: true, settings: {} };
    }
  });
  ipcMain.handle('settings-set', async (e, s) => {
    try {
      const next = mergeSettings(s);
      writeSettingsFile(next);
      return { ok: true, settings: next };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  });
  ipcMain.handle('update-install', async (e, payload) => {
    const url = payload && payload.exeUrl;
    if (!url) return { ok: false, error: 'no-asset' };
    if (!isPackagedBuild()) return { ok: false, error: 'dev' };
    const sender = e.sender;
    const sendPct = (pct, got, total) => {
      try { if (sender && !sender.isDestroyed()) sender.send('update-progress', { pct: pct, got: got || 0, total: total || 0 }); }
      catch (err) {   }
    };
    const launcherExe = portableExePath();
    const envDir = envDirPath();
    const applyMode = !launcherExe && canApplyInPlace(envDir);
    if (!launcherExe && !applyMode) return { ok: false, error: 'no-exe-path' };
    const mode = applyMode ? 'apply' : 'replace';
    const targetExe = launcherExe || app.getPath('exe');
    const version = String((payload && payload.version) || 'unknown');
    const tmp = path.join(applyMode ? envDir : path.dirname(launcherExe), 'update-' + Date.now() + '.exe');
    let pkg = '';
    try {
      const prev = updateApply.readState(updateStatePath());
      const prevChk = (prev && prev.pkg && String(prev.to || '') === version
        && String(prev.mode || 'replace') === mode) ? checkExePackage(prev.pkg) : { ok: false };
      if (prevChk.ok) {
        pkg = String(prev.pkg);
        appendLog('info', '自动更新：复用上次已下载的安装包', { file: path.basename(pkg), size: prevChk.size });
      } else {
        appendLog('info', '自动更新：开始下载', { url: String(url).slice(0, 120), to: tmp });
        const mirrorState = path.join(app.getPath('userData'), 'update-mirrors.json');
        const preferred = updateMirror.readPreferred(mirrorState);
        const r = await updateMirror.downloadAsset({
          url: url, dest: tmp, onPct: sendPct, net: net, preferred: preferred
        });
        if (!r.ok) {
          const tried = (r.tried || []).map(t => t.error).join(' | ').slice(0, 300);
          const err = new Error('all-mirrors-failed: ' + tried);
          err._tried = r.tried;
          throw err;
        }
        const prefix = updateMirror.PROXIES.find(p => r.via === p + url) || '';
        updateMirror.writePreferred(mirrorState, prefix);
        appendLog('info', '自动更新：下载完成', { via: String(r.via).slice(0, 160), switched: (r.tried || []).length });
        const chk = checkExePackage(tmp);
        if (!chk.ok) {
          try { fs.unlinkSync(tmp); } catch (e2) {   }
          appendLog('warn', '自动更新：安装包校验未通过', chk);
          return { ok: false, error: 'bad-package', detail: chk.error };
        }
        pkg = tmp;
      }
      const size = fs.statSync(pkg).size;
      try { fs.unlinkSync(updateResultPath()); } catch (e2) {   }
      updateApply.writeState(updateStatePath(), {
        from: app.getVersion(), to: version, target: targetExe,
        mode: mode, envDir: applyMode ? envDir : '',
        pkg: pkg, at: Date.now()
      });
      if (applyMode) scheduleEnvApply(pkg, envDir, path.basename(targetExe), version);
      else scheduleExeReplace(pkg, targetExe);
      appendLog('info', applyMode ? '自动更新：安装包就绪，退出后原地更新程序环境' : '自动更新：安装包就绪，退出后替换',
        { size: size, pkg: path.basename(pkg) });
      setTimeout(() => exitForUpdate('auto-update'), 800);
      return { ok: true, size: size, reused: pkg !== tmp };
    } catch (err) {
      try { if (pkg !== tmp) fs.unlinkSync(tmp); } catch (e2) {   }
      if (pkg) { try { fs.unlinkSync(pkg); } catch (e2) {   } }
      updateApply.clearState(updateStatePath());
      appendLog('warn', '自动更新失败', {
        message: String(err && err.message || err).slice(0, 300),
        tried: (err && err._tried) ? err._tried.map(t => ({ url: String(t.url).slice(0, 100), error: t.error })) : undefined
      });
      return { ok: false, error: String(err && err.message || err).slice(0, 300) };
    }
  });

  ipcMain.handle('update-pick-exe', async (e, payload) => {
    if (!isPackagedBuild()) return { ok: false, error: 'dev' };
    const launcherExe = portableExePath();
    const envDir = envDirPath();
    const applyMode = !launcherExe && canApplyInPlace(envDir);
    if (!launcherExe && !applyMode) return { ok: false, error: 'no-exe-path' };
    const mode = applyMode ? 'apply' : 'replace';
    const targetExe = launcherExe || app.getPath('exe');
    let src = '';
    const forced = (process.env.SVGBIANJI_TEST && payload && payload.file) ? String(payload.file) : '';
    if (forced) {
      src = forced;
    } else {
      const win = BrowserWindow.fromWebContents(e.sender);
      let r;
      try {
        r = await dialog.showOpenDialog(win, {
          title: dt('dlg.pickExe'),
          filters: [{ name: dt('dlg.filterExe'), extensions: ['exe'] }],
          properties: ['openFile']
        });
      } catch (err) {
        return { ok: false, error: String(err && err.message || err).slice(0, 160) };
      }
      if (!r || r.canceled || !r.filePaths || !r.filePaths.length) return { ok: false, canceled: true };
      src = r.filePaths[0];
    }
    if (path.resolve(src).toLowerCase() === path.resolve(targetExe).toLowerCase()) {
      return { ok: false, error: 'same-file' };
    }
    const chk = checkExePackage(src);
    if (!chk.ok) {
      appendLog('warn', '手动安装：所选文件校验未通过', { file: path.basename(src), error: chk.error });
      return { ok: false, error: chk.error };
    }
    const tmp = path.join(applyMode ? envDir : path.dirname(launcherExe), 'update-manual-' + Date.now() + '.exe');
    try {
      moveIntoPlace(src, tmp);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch (e2) {   }
      appendLog('warn', '手动安装：搬移安装包失败', { message: String(err && err.message || err).slice(0, 160) });
      return { ok: false, error: String(err && err.message || err).slice(0, 160) };
    }
    appendLog('info', applyMode ? '手动安装：已搬入本地安装包（源文件已移除），安排退出后原地更新环境'
      : '手动安装：已搬入本地安装包（源文件已移除），安排退出后替换',
    { file: path.basename(src), size: chk.size });
    try {
      try { fs.unlinkSync(updateResultPath()); } catch (e2) {   }
      updateApply.writeState(updateStatePath(), {
        from: app.getVersion(),
        to: String((payload && payload.version) || 'unknown'),
        target: targetExe,
        mode: mode, envDir: applyMode ? envDir : '',
        pkg: tmp, at: Date.now()
      });
      if (applyMode) scheduleEnvApply(tmp, envDir, path.basename(targetExe), String((payload && payload.version) || 'unknown'));
      else scheduleExeReplace(tmp, targetExe);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch (e2) {   }
      updateApply.clearState(updateStatePath());
      return { ok: false, error: String(err && err.message || err).slice(0, 160) };
    }
    setTimeout(() => exitForUpdate('manual-install'), 800);
    return { ok: true, size: chk.size };
  });

  ipcMain.handle('update-open-repo', async () => {
    let url = 'https://github.com';
    try {
      const t = require('./update-check').readRepo();
      if (t && t.owner && t.repo) url = 'https://github.com/' + t.owner + '/' + t.repo;
    } catch (e) {   }
    appendLog('info', '自动更新失败：打开仓库页', { url: url });
    try { await shell.openExternal(url); return { ok: true, url: url }; }
    catch (e) { return { ok: false, error: String(e && e.message || e), url: url }; }
  });

  const FONT_RE = /^[a-z0-9_-]{1,40}\.(ttf|otf|ttc|woff2?)$/i;
  ipcMain.handle('font-import', async (e) => {
    try {
      const win = BrowserWindow.fromWebContents(e.sender);
      const r = await dialog.showOpenDialog(win, {
        title: '导入字体包',
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'Fonts', extensions: ['ttf', 'otf', 'ttc', 'woff', 'woff2'] }]
      });
      if (!r || r.canceled || !r.filePaths || !r.filePaths.length) return { ok: false, canceled: true };
      const dir = path.join(appDataDir(), 'fonts');
      fs.mkdirSync(dir, { recursive: true });
      const items = [];
      for (const src of r.filePaths) {
        const ext = path.extname(src).toLowerCase();
        if (!/^\.(ttf|otf|ttc|woff2?)$/.test(ext)) continue;
        const id = 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        const file = id + ext;
        try { fs.copyFileSync(src, path.join(dir, file)); }
        catch (err) { appendLog('warn', '字体导入复制失败', { name: path.basename(src), message: String(err && err.message || err).slice(0, 160) }); continue; }
        let family = null;
        try { family = require('./font-name').readFamilyName(fs.readFileSync(src)); } catch (err) { family = null; }
        items.push({ id: id, file: file, family: family || path.basename(src, ext), srcName: path.basename(src) });
      }
      return { ok: items.length > 0, items: items };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  });
  ipcMain.handle('font-delete', async (e, payload) => {
    const file = payload && payload.file;
    if (!file || !FONT_RE.test(file)) return { ok: false, error: 'bad-name' };
    try {
      fs.unlinkSync(path.join(appDataDir(), 'fonts', file));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  });
  ipcMain.handle('font-open-download', async () => {
    try { await shell.openExternal('https://www.100font.com/'); return { ok: true }; }
    catch (err) { return { ok: false, error: String(err && err.message || err) }; }
  });
  ipcMain.handle('file-save-work', async (e, payload) => {
    try {
      const r = workcopyStore.save(payload && payload.content, payload && payload.source,
        ensureDataDir(DATA_DIRS.workcopy), uiLang());
      if (r && r.ok) {
        dropWorkcopyThumbs([r.name, (payload && payload.source && payload.source.name) || '']);
      }
      return r;
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  });
  ipcMain.handle('file-auto-save', async (e, payload) => {
    try {
      const kind = String(payload && payload.kind || '');
      const dirName = kind === 'svg' ? DATA_DIRS.svg : DATA_DIRS.workcopy;
      const dir = ensureDataDir(dirName);

      let uiLang = null;
      try { uiLang = readSettings().lang || null; } catch (err3) {   }
      const name = resolveAutoSaveName(kind, payload && payload.fileName, n => fs.existsSync(path.join(dir, n)), undefined, uiLang);
      const fp = path.join(dir, name);
      let prevStat = null;
      if (kind === 'svg') { try { prevStat = fs.statSync(fp); } catch (err4) { prevStat = null; } }
      fs.writeFileSync(fp, String(payload && payload.content || ''), 'utf8');
      if (kind === 'svg' && prevStat) {
        try {
          const k = crypto.createHash('sha1').update('thumb-v9-480\0' + fp + '\0' + prevStat.size + '\0' + prevStat.mtimeMs).digest('hex');
          await fs.promises.unlink(path.join(app.getPath('userData'), 'svg-thumb-cache', k + '.png'));
        } catch (err5) {   }
      } else if (kind !== 'svg') {
        dropWorkcopyThumbs([name]);
      }
      return { ok: true, name, path: fp };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  });
  ipcMain.handle('home-import-dialog', async () => {
    try {
      const r = await dialog.showOpenDialog({
        title: dt('dlg.importFile'),
        filters: [{ name: dt('dlg.filterSvg'), extensions: ['svg'] }],
        properties: ['openFile', 'multiSelections']
      });
      if (r.canceled || !r.filePaths.length) return { ok: true, canceled: true, imported: [] };
      const dir = ensureDataDir(DATA_DIRS.svg);
      const imported = [];
      for (const src of r.filePaths) {
        const base = path.basename(src);
        const ext = path.extname(base) || '.svg';
        const stem = base.slice(0, base.length - ext.length);
        let name = base;
        let i = 1;
        while (fs.existsSync(path.join(dir, name))) name = stem + '-' + (++i) + ext;
        fs.copyFileSync(src, path.join(dir, name));
        imported.push(name);
      }
      return { ok: true, canceled: false, imported: imported, dir: dir };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  });
  ipcMain.handle('home-open-folder', async () => {
    const dir = ensureDataDir(DATA_DIRS.svg);
    try {
      const err = await shell.openPath(dir);
      if (err) {
        try { shell.showItemInFolder(dir); } catch (e2) {   }
        appendLog('warn', '打开 SVGImages 目录失败', { dir: dir, error: String(err).slice(0, 160) });
        return { ok: false, error: String(err), dir: dir };
      }
      return { ok: true, dir: dir };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err), dir: dir };
    }
  });
  ipcMain.handle('file-recent', async () => {
    try {
      const out = [];
      for (const kind of [DATA_DIRS.workcopy, DATA_DIRS.svg]) {
        const dir = ensureDataDir(kind);
        let names;
        try { names = fs.readdirSync(dir); } catch (err2) { continue; }
        names.forEach(name => {
          const ext = kind === DATA_DIRS.svg ? '.svg' : '.svework';
          if (!name.toLowerCase().endsWith(ext)) return;
          try {
            const st = fs.statSync(path.join(dir, name));
            out.push({ type: kind === DATA_DIRS.svg ? 'svg' : 'workcopy', name, path: path.join(dir, name), mtime: st.mtimeMs, size: st.size });
          } catch (err3) {   }
        });
      }
      out.sort((a, b) => b.mtime - a.mtime);
      return { ok: true, items: out };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  });
  ipcMain.handle('file-read', async (e, payload) => {
    try {
      const kind = String(payload && payload.kind || '');
      const dir = ensureDataDir(kind === 'svg' ? DATA_DIRS.svg : DATA_DIRS.workcopy);
      const name = String(payload && payload.name || '').replace(/[\\/:*?"<>|]/g, '_');
      const fp = path.join(dir, name);
      if (!fs.existsSync(fp)) return { ok: false, error: '文件不存在' };
      if (kind === 'workcopy') return workcopyStore.read(fp);
      const content = fs.readFileSync(fp, 'utf8');
      return { ok: true, content, name };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  });
  ipcMain.handle('svg-thumb-render', async (e, payload) => {
    try {
      const text = String(payload && payload.text || '');
      if (!text || text.length > 80 * 1024 * 1024) return { ok: false, error: 'SVG 内容无效或过大' };
      const ns = String(payload && payload.cacheNs || '');
      const identity = payload && payload.cacheIdentity;
      const key = (ns && identity != null)
        ? crypto.createHash('sha1').update(String(identity)).digest('hex') : '';
      const cachePath = key ? genericThumbPath(ns, key) : null;
      if (key && ns === WORKCOPY_THUMB_NS && identity != null) {
        rememberWorkcopyThumbKey(String(identity).split('\u0000')[0], key);
      }
      if (cachePath && await readGenericThumb(cachePath)) {
        return { ok: true, url: genericThumbUrl(ns, key), cached: true };
      }
      const rendered = await enqueueThumbRender(cachePath ? { text, cachePath } : { text });
      if (cachePath && rendered && rendered.saved) return { ok: true, url: genericThumbUrl(ns, key), cached: false };
      const url = String(rendered && rendered.url || '');
      if (!url) throw new Error('缩略图生成结果为空');
      if (cachePath && await writeGenericThumb(cachePath, url)) {
        return { ok: true, url: genericThumbUrl(ns, key), cached: false };
      }
      return { ok: true, url };
    } catch (err) {
      appendLog('warn', '独立缩略图生成失败', { message: String(err && err.message || err).slice(0, 300) });
      return { ok: false, error: String(err && err.message || err) };
    }
  });
  ipcMain.handle('svg-thumb-cache-get', async (e, payload) => {
    try {
      const ns = String(payload && payload.ns || '');
      const rows = Array.isArray(payload && payload.keys) ? payload.keys : [payload && payload.key];
      const hits = [];
      for (const k of rows) {
        const key = String(k || '').toLowerCase();
        if (!/^[a-f0-9]{40}$/.test(key)) continue;
        const p = genericThumbPath(ns, key);
        if (p && await readGenericThumb(p)) hits.push(key);
      }
      return { ok: true, hits, urls: hits.map(k => genericThumbUrl(ns, k)) };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  });
  ipcMain.handle('svg-thumb-cache-put', async (e, payload) => {
    try {
      const ns = String(payload && payload.ns || '');
      const key = String(payload && payload.key || '').toLowerCase();
      if (!/^[a-f0-9]{40}$/.test(key)) return { ok: false, error: '缓存 key 无效' };
      const saved = await writeGenericThumb(genericThumbPath(ns, key), payload && payload.dataUrl);
      return { ok: saved, url: saved ? genericThumbUrl(ns, key) : '' };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  });
  ipcMain.handle('svg-thumb-cache-drop', async (e, payload) => {
    try {
      const ns = String(payload && payload.ns || '');
      const keys = Array.isArray(payload && payload.keys) ? payload.keys : [];
      if (!keys.length) return { ok: await dropGenericThumbNamespace(ns) };
      let n = 0;
      for (const k of keys) { if (await dropGenericThumb(ns, String(k || ''))) n++; }
      return { ok: true, dropped: n };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  });
  ipcMain.handle('lib-asset-ver', async () => {
    try {
      const parts = [];
      for (const rel of ['assets/FH6_Vinyl_Symbols.svg', 'assets/FH6_Vinyl_Patterns.svg']) {
        const st = await fs.promises.stat(path.join(__dirname, rel));
        parts.push(Math.round(st.mtimeMs) + ':' + st.size);
      }
      return { ok: true, ver: parts.join('|') };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  });
  ipcMain.handle('svg-thumb-warm', async () => {
    try {
      await ensureThumbRenderer();
      prioritizeThumbWork();
      return { ok: true };
    } catch (err) {
      appendLog('warn', '缩略图进程预热失败', { message: String(err && err.message || err).slice(0, 200) });
      return { ok: false, error: String(err && err.message || err) };
    }
  });
  ipcMain.handle('svg-thumb-file', async (e, payload) => {
    try {
      const result = await renderSvgThumbFile(payload && payload.name);
      return { ok: true, url: result.url, cached: result.cached };
    } catch (err) {
      appendLog('warn', '主页 SVG 缩略图生成失败', { name: String(payload && payload.name || '').slice(0, 160), message: String(err && err.message || err).slice(0, 300) });
      return { ok: false, error: String(err && err.message || err) };
    }
  });
  ipcMain.handle('file-save-svg', async (e, payload) => {
    try {
      const name = String(payload && payload.name || '');
      const content = String(payload && payload.content || '');
      if (!/\.svg$/i.test(name) || name.indexOf('/') >= 0 || name.indexOf('\\') >= 0 || name.indexOf('..') >= 0) {
        return { ok: false, error: 'invalid name' };
      }
      const dir = ensureDataDir(DATA_DIRS.svg);
      const p = path.join(dir, name);
      const exists = fs.existsSync(p);
      const previous = exists ? fs.readFileSync(p, 'utf8') : null;
      let prevStat = null;
      if (exists) { try { prevStat = fs.statSync(p); } catch (err2) { prevStat = null; } }
      if (exists && name !== String(payload && payload.sourceName || '')) {
        if (!(await askOverwrite(name))) return { ok: false, canceled: true };
      }
      if (exists && (!fs.existsSync(p) || fs.readFileSync(p, 'utf8') !== previous))
        return { ok: false, error: dt('dlg.fileChanged') };
      atomicWrite(p, content, exists);
      if (exists && prevStat) {
        try {
          const oldKey = crypto.createHash('sha1')
            .update('thumb-v9-480\0' + p + '\0' + prevStat.size + '\0' + prevStat.mtimeMs).digest('hex');
          await fs.promises.unlink(path.join(app.getPath('userData'), 'svg-thumb-cache', oldKey + '.png'));
        } catch (err) { if (!err || err.code !== 'ENOENT') appendLog('warn', '旧缩略图缓存清理失败', { message: String(err && err.message || err).slice(0, 160) }); }
      }
      return { ok: true, path: p, name, exists };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  });
  ipcMain.handle('file-rename', async (e, payload) => {
    try {
      const kind = String(payload && payload.kind || '');
      const oldName = String(payload && payload.oldName || '');
      const newName = String(payload && payload.newName || '');
      const svgOk = kind === 'svg' && /\.svg$/i.test(oldName) && /\.svg$/i.test(newName);
      const wkOk = kind === 'workcopy' && /\.svework$/i.test(oldName) && /\.svework$/i.test(newName);
      if (!svgOk && !wkOk) return { ok: false, error: 'invalid kind/name' };
      if (/[\/\\]/.test(oldName) || /[\/\\]/.test(newName) || oldName.indexOf('..') >= 0 || newName.indexOf('..') >= 0) {
        return { ok: false, error: 'invalid name' };
      }
      const dir = ensureDataDir(kind === 'svg' ? DATA_DIRS.svg : DATA_DIRS.workcopy);
      const oldP = path.join(dir, oldName), newP = path.join(dir, newName);
      if (!fs.existsSync(oldP)) return { ok: false, error: 'source missing' };
      if (fs.existsSync(newP)) return { ok: false, error: 'target exists' };
      fs.renameSync(oldP, newP);
      if (kind === 'workcopy') {
        workcopyStore.renamed(oldP, newP);
        dropWorkcopyThumbs([oldName]);
      }
      return { ok: true, path: newP, oldPath: oldP, name: newName };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  });
  ipcMain.handle('file-delete', async (e, payload) => {
    try {
      const kind = String(payload && payload.kind || '');
      const dir = ensureDataDir(kind === 'svg' ? DATA_DIRS.svg : DATA_DIRS.workcopy);
      const name = String(payload && payload.name || '').replace(/[\\/:*?"<>|]/g, '_');
      const extOk = kind === 'svg' ? /\.svg$/i.test(name) : /\.svework$/i.test(name);
      if (!extOk) return { ok: false, error: '不支持的文件类型' };
      const fp = path.join(dir, name);
      if (!fs.existsSync(fp)) return { ok: false, error: '文件不存在' };
      let st = null;
      if (kind === 'svg') { try { st = fs.statSync(fp); } catch (err2) { st = null; } }
      fs.unlinkSync(fp);
      try { fs.unlinkSync(fp + '.bak'); } catch (e) {   }
      if (kind === 'svg' && st) {
        try {
          const k = crypto.createHash('sha1').update('thumb-v9-480\0' + fp + '\0' + st.size + '\0' + st.mtimeMs).digest('hex');
          fs.unlinkSync(path.join(app.getPath('userData'), 'svg-thumb-cache', k + '.png'));
        } catch (e) {   }
      } else if (kind === 'workcopy') {
        dropWorkcopyThumbs([name]);
      }
      return { ok: true, name };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  });
  ipcMain.on('sve-log', (e, entry) => {
    const lv = String(entry && entry.level || 'info').slice(0, 12);
    const msg = String(entry && entry.msg || '').slice(0, 400);
    const data = (entry && entry.data !== undefined) ? entry.data : undefined;
    appendLog(lv, msg, data);
  });
  ipcMain.handle('sve-log-path', async () => ({
    path: logSavedPath, buffered: logBuf.length,
    auto: autoLogEnabled(), autoPath: autoLogPath || autoLogFileFor(autoLogDay(), 0)
  }));
  ipcMain.handle('sve-log-read', async (e, payload) => {
    try {
      const maxLen = Math.min(parseInt(payload && payload.maxLen, 10) || 200000, 500000);
      const filter = (payload && payload.filter) ? String(payload.filter) : null;
      const lines = filter
        ? logBuf.filter(x => x.indexOf('"cat":"' + filter + '"') >= 0)
        : logBuf;
      const content = lines.join('\n');
      return {
        ok: true,
        content: content.length > maxLen ? content.slice(-maxLen) : content,
        total: lines.length, filtered: !!filter
      };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });
  ipcMain.handle('sve-log-flush', async () => {
    flushAutoLog();
    return { ok: true, path: autoLogPath, buffered: logBuf.length };
  });
  ipcMain.handle('sve-log-save', async (e, payload) => {
    if (payload && (payload.minutes || payload.filter)) return exportLogRange(payload);
    return saveLogFile();
  });
  ipcMain.handle('sve-log-export', async (e, payload) => exportLogWithState(payload));
  ipcMain.handle('sve-mem-sample', async () => {
    try {
      const metrics = app.getAppMetrics().map(m => ({
        pid: m.pid,
        type: m.type,
        workingSetKB: m.memory ? m.memory.workingSetSize : 0,
        peakWorkingSetKB: m.memory ? m.memory.peakWorkingSetSize : 0,
        privateKB: m.memory ? m.memory.privateBytes : 0,
      }));
      const os = require('os');
      return {
        ok: true,
        at: Date.now(),
        procs: metrics,
        sumWorkingSetKB: metrics.reduce((n, m) => n + (m.workingSetKB || 0), 0),
        sumPrivateKB: metrics.reduce((n, m) => n + (m.privateKB || 0), 0),
        system: { totalMem: os.totalmem(), freeMem: os.freemem(), loadavg: os.loadavg() },
      };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err).slice(0, 160) };
    }
  });
  ipcMain.handle('sve-render-report', async (e, payload) => {
    try {
      const r = renderReport.writeRenderReport(logDirPath(), payload);
      if (r && r.id) appendLog('info', 'RENDER-REPORT', { id: r.id, events: r.events, bytes: r.bytes, dropped: r.dropped, ok: !!r.ok });
      if (r && r.ok) { try { shell.showItemInFolder(r.path); } catch (err) {   } }
      return r;
    } catch (err) {
      return { ok: false, error: '诊断包导出失败', detail: String(err && err.message || err).slice(0, 200) };
    }
  });
  ipcMain.handle('sve-log-open', async () => {
    try {
      const fp = logSavedPath;
      if (!fp || !fs.existsSync(fp)) return { ok: false, error: '日志还没保存到文件：请先点「保存日志」' };
      const { shell } = require('electron');
      shell.showItemInFolder(fp);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  ipcMain.handle('open-image-dialog', async () => {
    const r = await dialog.showOpenDialog({
      title: dt('dlg.openImage'),
      filters: [{ name: dt('dlg.filterImage'), extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif', 'jfif', 'ico', 'tif', 'tiff'] }],
      properties: ['openFile']
    });
    if (r.canceled || !r.filePaths.length) return { canceled: true };
    const p = r.filePaths[0];
    try {
      const st = fs.statSync(p);
      if (st.size > 100 * 1024 * 1024) return { canceled: true, error: '图片过大' };
      const buf = fs.readFileSync(p);
      const ext = (path.extname(p) || '.png').toLowerCase();
      const mimeMap = {
        '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
        '.gif': 'image/gif', '.bmp': 'image/bmp', '.avif': 'image/avif', '.jfif': 'image/jpeg',
        '.ico': 'image/x-icon', '.tif': 'image/tiff', '.tiff': 'image/tiff'
      };
      const mime = mimeMap[ext] || 'image/png';
      return { canceled: false, name: path.basename(p), dataUrl: 'data:' + mime + ';base64,' + buf.toString('base64') };
    } catch (err) {
      return { canceled: true, error: String(err) };
    }
  });

  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
  try { if (crashHandle) crashHandle.setStage('window-ready'); } catch (e) {   }
  if (crashInfo && crashInfo.crashed) setTimeout(() => { promptCrashExport(crashInfo).catch(() => { }); }, 1500);
});

function exitForUpdate(reason) {
  try { appendLog('info', '为应用更新而退出', { reason: reason }); } catch (e) {   }
  try { flushAutoLog(); } catch (e) {   }
  try { if (crashHandle) crashHandle.markClean('update'); } catch (e) {   }
  try { cleanupSessionLogs(); } catch (e) {   }
  try { app.exit(0); } catch (e) {   }
}

app.on('before-quit', () => {
  try {
    appendLog('info', '会话结束', { lines: logBuf.length });
    flushAutoLog();
  } catch (e) {   }
});
app.on('will-quit', () => {
  try { if (crashHandle) crashHandle.markClean('will-quit'); } catch (e) {   }
  cleanupSessionLogs();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
