'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, session } = require('electron');
let autoUpdater = null;
try { ({ autoUpdater } = require('electron-updater')); } catch { /* dev env without dep */ }
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const {
  TranscodeJob,
  listPresets,
  detectEncoders,
  assessTargetFit,
  reserveOutputPath,
} = require('./transcode');
const { runFfprobe } = require('./ffprobe');
const { startUpdates, checkLatestRelease } = require('./update-policy');
const {
  assertTrustedSender,
  validateMediaInputPath,
  validateOutputDir,
  isAllowedExternalUrl,
  sanitizePromoPayload,
  normalizePathKey,
} = require('./security');

const APP_REPO = 'ssakssak-compressor';
const PROMO_URL = 'https://ssakkimchi.com/promo.json';

function resolveBinary(name) {
  const local = path.join(__dirname, '..', 'resources', 'bin', name);
  if (fs.existsSync(local)) return local;
  const packaged = path.join(process.resourcesPath, 'bin', name);
  if (fs.existsSync(packaged)) return packaged;
  return null;
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

let win = null;
let allowedAppUrl = '';
let job = null;
let batchRunning = false;
let forceClosing = false;
let ffmpegBin = null;
let ffprobeBin = null;
let encoder = null;
let autoUpdateEnabled = false;

const approvedOutputDirs = new Set();
const producedOutputs = new Set();

function handleTrusted(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    assertTrustedSender(event, win, allowedAppUrl);
    return await fn(event, ...args);
  });
}

function createWindow() {
  const indexPath = path.join(__dirname, '..', 'index.html');
  allowedAppUrl = pathToFileURL(indexPath).href;

  win = new BrowserWindow({
    icon: app.isPackaged
      ? path.join(process.resourcesPath, 'brand', 'app.ico')
      : path.join(__dirname, '..', 'resources', 'brand', 'app.ico'),
    width: 800,
    height: 700,
    minWidth: 640,
    minHeight: 540,
    autoHideMenuBar: true,
    backgroundColor: '#faf7f1',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    const safeUrl = isAllowedExternalUrl(url);
    if (safeUrl) shell.openExternal(safeUrl);
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    if (url !== allowedAppUrl && !url.startsWith(`${allowedAppUrl}#`)) {
      event.preventDefault();
    }
  });

  win.on('close', (event) => {
    if ((job || batchRunning) && !forceClosing) {
      event.preventDefault();
      dialog.showMessageBox(win, {
        type: 'warning',
        title: '압축 중단 확인',
        message: '영상 압축이 진행 중입니다.',
        detail: '지금 창을 닫으면 진행 중인 작업이 중단되고 임시 파일이 정리됩니다.',
        buttons: ['계속 압축하기', '중단하고 닫기'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      }).then(({ response }) => {
        if (response === 1) {
          forceClosing = true;
          batchRunning = false;
          job?.cancel();
          if (win && !win.isDestroyed()) win.close();
        }
      }).catch(() => {});
    }
  });

  win.on('closed', () => {
    win = null;
  });

  win.loadFile(indexPath);
}

if (gotSingleInstanceLock) {
  app.on('second-instance', () => {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });

  app.whenReady().then(async () => {
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);

    ffmpegBin = resolveBinary('ffmpeg.exe');
    ffprobeBin = resolveBinary('ffprobe.exe');
    if (ffmpegBin) encoder = await detectEncoders(ffmpegBin);
    createWindow();

    autoUpdateEnabled = await startUpdates({ app, updater: autoUpdater, repo: APP_REPO }).catch(() => false);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    job?.cancel();
    batchRunning = false;
    if (process.platform !== 'darwin') app.quit();
  });
}

// ---------- IPC ----------

handleTrusted('presets', () => ({
  presets: listPresets(),
  encoder: Array.isArray(encoder) ? encoder.join(' → ') : encoder,
  ready: !!(ffmpegBin && ffprobeBin),
  appVersion: app.getVersion(),
  autoUpdateEnabled,
}));

handleTrusted('select-files', async () => {
  const r = await dialog.showOpenDialog(win, {
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: '동영상', extensions: ['mp4', 'mkv', 'mov', 'avi', 'webm', 'm4v', 'wmv', 'flv', 'ts', 'mts', 'm2ts', 'mpg', 'mpeg'] }],
  });
  return r.canceled ? [] : r.filePaths;
});

handleTrusted('select-output-dir', async () => {
  const r = await dialog.showOpenDialog(win, {
    properties: ['openDirectory'],
  });
  if (r.canceled || !r.filePaths.length) return null;
  const chosen = r.filePaths[0];
  try {
    const canonical = fs.realpathSync(path.resolve(chosen));
    approvedOutputDirs.add(normalizePathKey(canonical));
    return canonical;
  } catch {
    return null;
  }
});

handleTrusted('probe', async (_e, filePath) => {
  if (!ffprobeBin) throw new Error('ffprobe.exe를 찾을 수 없습니다 (resources/bin)');
  const canonicalInput = validateMediaInputPath(filePath);
  const info = await runFfprobe(ffprobeBin, canonicalInput);
  return {
    duration: parseFloat(info.format?.duration) || 0,
    bitrate: parseInt(info.format?.bit_rate, 10) || 0,
    size: parseInt(info.format?.size, 10) || 0,
  };
});

handleTrusted('assess-fit', (_e, { presetKey, durationSec }) => {
  return assessTargetFit({ presetKey, durationSec });
});

handleTrusted('transcode', async (e, payload) => {
  if (!ffmpegBin || !ffprobeBin) throw new Error('ffmpeg.exe 또는 ffprobe.exe를 찾을 수 없습니다 (resources/bin)');
  if (!payload || typeof payload !== 'object') throw new Error('잘못된 변환 요청입니다');
  if (job) throw new Error('이미 변환이 진행 중입니다');

  const { input, presetKey, outputDir } = payload;
  const canonicalInput = validateMediaInputPath(input);

  const preset = listPresets().find((p) => p.key === presetKey);
  if (!preset) throw new Error('알 수 없는 프리셋입니다');

  const canonicalOutDir = validateOutputDir({
    outputDir,
    inputCanonical: canonicalInput,
    approvedOutputDirs,
  });

  const info = await runFfprobe(ffprobeBin, canonicalInput).catch(() => null);
  const duration = parseFloat(info?.format?.duration) || 0;
  const inputBitrate = parseInt(info?.format?.bit_rate, 10) || 0;

  const base = path.basename(canonicalInput).replace(/\.[^.]+$/, '');
  const output = reserveOutputPath({ dir: canonicalOutDir, baseName: base, ext: preset.ext });

  job = new TranscodeJob({
    ffmpegBin,
    input: canonicalInput,
    output,
    reservedOutput: true,
    presetKey,
    duration,
    inputBitrate,
    encoders: encoder,
    onProgress: (p) => {
      if (!e.sender.isDestroyed()) e.sender.send('progress', p);
    },
  });

  try {
    const result = await job.run();
    producedOutputs.add(normalizePathKey(result.output));
    return result;
  } finally {
    job = null;
  }
});

handleTrusted('cancel', () => {
  job?.cancel();
});

handleTrusted('set-batch-running', (_e, active) => {
  batchRunning = Boolean(active);
});

handleTrusted('reveal', (_e, p) => {
  if (typeof p !== 'string' || !p.trim()) return;
  const key = normalizePathKey(p);
  if (!producedOutputs.has(key)) return;
  if (fs.existsSync(p)) shell.showItemInFolder(p);
});

handleTrusted('open-external', (_e, url) => {
  const safeUrl = isAllowedExternalUrl(url);
  if (safeUrl) shell.openExternal(safeUrl);
});

handleTrusted('check-update', async () => {
  return await checkLatestRelease({
    currentVersion: app.getVersion(),
    repo: APP_REPO,
    autoUpdateEnabled,
  });
});

handleTrusted('get-promo', async () => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  if (timer.unref) timer.unref();
  try {
    const res = await fetch(PROMO_URL, {
      headers: { Accept: 'application/json', 'User-Agent': `ssakssak-compressor/${app.getVersion()}` },
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false };
    const data = await res.json();
    const promo = sanitizePromoPayload(data);
    if (!promo) return { ok: false };
    return { ok: true, promo };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
});
