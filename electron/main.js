'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, session } = require('electron');
let autoUpdater = null;
try { ({ autoUpdater } = require('electron-updater')); } catch { /* dev env without dep */ }
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const {
  listPresets,
  detectEncoders,
  assessTargetFit,
} = require('./transcode');
const { runFfprobe } = require('./ffprobe');
const { TranscodeManager, extractProbeMetrics } = require('./job-manager');
const { startUpdates, checkLatestRelease } = require('./update-policy');
const {
  assertTrustedSender,
  isSameAppUrl,
  validateMediaInputPath,
  isAllowedExternalUrl,
  sanitizePromoPayload,
  normalizePathKey,
  readLimitedJson,
} = require('./security');

const APP_REPO = 'ssakssak-compressor';
const PROMO_URL = 'https://www.ssakkimchi.com/promo.json';
const MAX_PROMO_RESPONSE_BYTES = 64 * 1024;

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
let batchRunning = false;
let forceClosing = false;
let closeDialogOpen = false;
let quitCleanupDone = false;
let quitCleanupPromise = null;
let ffmpegBin = null;
let ffprobeBin = null;
let encoder = null;
let encoderPromise = null;
let autoUpdateEnabled = false;

const approvedOutputDirs = new Set();
const producedOutputs = new Set();

const jobManager = new TranscodeManager({
  getBinaries: () => ({ ffmpegBin, ffprobeBin }),
  getEncoders: async () => {
    if (encoder) return encoder;
    if (encoderPromise) return await encoderPromise;
    return ['libopenh264'];
  },
  approvedOutputDirs,
  producedOutputs,
});

function handleTrusted(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    assertTrustedSender(event, win, allowedAppUrl);
    return await fn(event, ...args);
  });
}

function createWindow() {
  const indexPath = path.join(__dirname, '..', 'index.html');
  let canonicalIndex = path.resolve(indexPath);
  try {
    canonicalIndex = typeof fs.realpathSync.native === 'function'
      ? fs.realpathSync.native(canonicalIndex)
      : fs.realpathSync(canonicalIndex);
  } catch { /* fallback to resolved */ }
  allowedAppUrl = pathToFileURL(canonicalIndex).href;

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
    if (!isSameAppUrl(url, allowedAppUrl)) {
      event.preventDefault();
    }
  });

  win.on('close', (event) => {
    const active = jobManager.isBusy() || batchRunning;
    if (!active) return;

    if (forceClosing) {
      if (jobManager.isBusy()) {
        event.preventDefault();
      }
      return;
    }

    event.preventDefault();
    if (closeDialogOpen) return;
    closeDialogOpen = true;

    dialog.showMessageBox(win, {
      type: 'warning',
      title: '압축 중단 확인',
      message: '영상 압축이 진행 중입니다.',
      detail: '지금 창을 닫으면 진행 중인 작업이 중단되고 임시 파일이 정리됩니다.',
      buttons: ['계속 압축하기', '중단하고 닫기'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    }).then(async ({ response }) => {
      if (response === 1) {
        forceClosing = true;
        batchRunning = false;
        await jobManager.cancelAndWait(5000);
        if (win && !win.isDestroyed()) {
          win.close();
        }
      }
    }).catch(() => {}).finally(() => {
      closeDialogOpen = false;
    });
  });

  win.on('closed', () => {
    win = null;
  });

  win.loadURL(allowedAppUrl);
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

    // Open window immediately without blocking on hardware encoder probing (Minor 9)
    createWindow();

    if (ffmpegBin) {
      encoderPromise = detectEncoders(ffmpegBin)
        .then((encs) => {
          encoder = encs;
          if (win && !win.isDestroyed()) {
            win.webContents.send('encoder-ready', Array.isArray(encs) ? encs.join(' → ') : encs);
          }
          return encs;
        })
        .catch(() => {
          encoder = ['libopenh264'];
          if (win && !win.isDestroyed()) {
            win.webContents.send('encoder-ready', 'libopenh264');
          }
          return encoder;
        });
    }

    autoUpdateEnabled = await startUpdates({ app, updater: autoUpdater, repo: APP_REPO }).catch(() => false);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('before-quit', (event) => {
    if (jobManager.isBusy() && !quitCleanupDone) {
      event.preventDefault();
      forceClosing = true;
      batchRunning = false;
      if (!quitCleanupPromise) {
        quitCleanupPromise = jobManager.cancelAndWait(5000).finally(() => {
          quitCleanupDone = true;
          app.quit();
        });
      }
    }
  });

  app.on('window-all-closed', () => {
    batchRunning = false;
    if (jobManager.isBusy()) {
      jobManager.cancelAndWait(5000).finally(() => {
        if (process.platform !== 'darwin') app.quit();
      });
      return;
    }
    if (process.platform !== 'darwin') app.quit();
  });
}

// ---------- IPC ----------

handleTrusted('presets', () => ({
  presets: listPresets(),
  encoder: Array.isArray(encoder) ? encoder.join(' → ') : encoder,
  encoderDetecting: Boolean(ffmpegBin && !encoder),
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
  const metrics = extractProbeMetrics(info, canonicalInput);
  return {
    duration: metrics.duration,
    bitrate: metrics.inputBitrate,
    size: metrics.inputSize,
    videoBitrate: metrics.inputVideoBitrate,
    audioBitrate: metrics.inputAudioBitrate,
  };
});

handleTrusted('assess-fit', (_e, args) => {
  if (!args || typeof args !== 'object') {
    return { isTargetPreset: false, feasible: true, tight: false, alreadyUnderTarget: false, warning: null, infoNote: null };
  }
  return assessTargetFit({
    presetKey: args.presetKey,
    durationSec: args.durationSec,
    inputSize: args.inputSize,
    inputBitrate: args.inputBitrate,
    inputVideoBitrate: args.inputVideoBitrate,
    inputAudioBitrate: args.inputAudioBitrate,
  });
});

handleTrusted('transcode', async (e, payload) => {
  return await jobManager.transcode(payload, {
    onProgress: (p) => {
      if (!e.sender.isDestroyed()) e.sender.send('progress', p);
    },
  });
});

handleTrusted('cancel', () => {
  jobManager.cancel();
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
      redirect: 'error',
      headers: { Accept: 'application/json', 'User-Agent': `ssakssak-compressor/${app.getVersion()}` },
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false };
    if (res.url && !isAllowedExternalUrl(res.url)) return { ok: false };
    const data = await readLimitedJson(res, MAX_PROMO_RESPONSE_BYTES);
    const promo = sanitizePromoPayload(data);
    if (!promo) return { ok: false };
    return { ok: true, promo };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
});
