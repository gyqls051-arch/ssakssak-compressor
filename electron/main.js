'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, session, screen } = require('electron');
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
const { checkLatestRelease } = require('./update-policy');
const {
  assertTrustedSender,
  isSameAppUrl,
  validateMediaInputPath,
  isAllowedExternalUrl,
  normalizePathKey,
} = require('./security');
const {
  readJsonFile,
  writeJsonFileAtomic,
  sanitizeSettings,
  sanitizeWindowBounds,
  sanitizeJobsForSave,
  normalizeJobsFile,
} = require('./store');
const {
  loadAlertPrefs,
  setAutoCheckEnabled,
  snoozeUpdateAlerts,
  skipUpdateVersion,
  shouldAutoCheck,
  shouldShowUpdateAlert,
  formatUpdateNotice,
} = require('./update-alerts');

const APP_REPO = 'ssakssak-compressor';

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


function settingsFilePath() {
  return path.join(app.getPath('userData'), 'compressor-settings.json');
}

function jobsFilePath() {
  return path.join(app.getPath('userData'), 'compressor-jobs.json');
}

function updatePrefsFilePath() {
  return path.join(app.getPath('userData'), 'update-alert-prefs.json');
}

function readSettings() {
  return sanitizeSettings(readJsonFile(settingsFilePath(), { fallback: null }));
}

function writeSettings(settings) {
  const normalized = sanitizeSettings(settings);
  writeJsonFileAtomic(settingsFilePath(), normalized);
  return normalized;
}

function patchSettings(patch) {
  return writeSettings({ ...readSettings(), ...(patch || {}) });
}

function displayWorkAreas() {
  try {
    return screen.getAllDisplays().map((d) => d.workArea);
  } catch {
    return [];
  }
}

function restorableWindowBounds() {
  return sanitizeWindowBounds(readSettings().windowBounds, displayWorkAreas());
}

let windowBoundsTimer = null;
function saveWindowBoundsNow() {
  if (!win || win.isDestroyed()) return;
  try {
    const bounds = sanitizeWindowBounds(win.getNormalBounds());
    if (!bounds) return;
    patchSettings({ windowBounds: bounds });
  } catch (err) {
    console.warn('[settings] failed to save window bounds:', err?.message || err);
  }
}

function scheduleWindowBoundsSave() {
  if (windowBoundsTimer) clearTimeout(windowBoundsTimer);
  windowBoundsTimer = setTimeout(() => {
    windowBoundsTimer = null;
    saveWindowBoundsNow();
  }, 350);
  if (windowBoundsTimer.unref) windowBoundsTimer.unref();
}

function isPlausibleOutputForInput(inputPath, outputPath) {
  if (typeof inputPath !== 'string' || typeof outputPath !== 'string' || !inputPath.trim() || !outputPath.trim()) return false;
  const ext = path.extname(outputPath).toLowerCase();
  if (ext !== '.mp4' && ext !== '.mp3') return false;
  if (!path.basename(outputPath).includes('_압축')) return false;
  const inputDir = normalizePathKey(path.dirname(path.resolve(inputPath)));
  const outputDir = normalizePathKey(path.dirname(path.resolve(outputPath)));
  return inputDir === outputDir;
}

function rememberProducedOutput(outputPath, inputPath = null) {
  if (typeof outputPath !== 'string' || !outputPath.trim() || outputPath.includes('\0')) return false;
  if (inputPath && !isPlausibleOutputForInput(inputPath, outputPath)) return false;
  try {
    producedOutputs.add(normalizePathKey(path.resolve(outputPath)));
    return true;
  } catch {
    return false;
  }
}

function readPersistedJobs() {
  const raw = readJsonFile(jobsFilePath(), { fallback: null });
  const normalized = normalizeJobsFile(raw);
  for (const item of normalized.items) {
    if (item.output) rememberProducedOutput(item.output, item.path);
  }
  return normalized.items;
}

function persistJobs(items) {
  const payload = { version: 1, items: sanitizeJobsForSave(items) };
  writeJsonFileAtomic(jobsFilePath(), payload);
}

async function performUpdateCheck({ manual = false } = {}) {
  const prefs = loadAlertPrefs(updatePrefsFilePath());
  if (!manual && !shouldAutoCheck(prefs)) {
    return {
      status: 'skipped',
      kind: 'skipped',
      show: false,
      manual,
      prefs,
      message: '시작 시 자동 업데이트 확인이 꺼져 있습니다.',
    };
  }

  const result = await checkLatestRelease({
    currentVersion: app.getVersion(),
    repo: APP_REPO,
    autoUpdateEnabled: false,
  });
  const show = shouldShowUpdateAlert(result, prefs, { manual });
  const notice = formatUpdateNotice(app.getVersion(), result, { prefs: manual ? prefs : null });
  return { ...result, show, notice, prefs, manual };
}

async function runStartupUpdateCheck() {
  try {
    const result = await performUpdateCheck({ manual: false });
    if (result.show && win && !win.isDestroyed()) {
      win.webContents.send('update-check-result', result);
    }
  } catch (err) {
    console.warn('[update] startup check failed:', err?.message || err);
  }
}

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

  const restoredBounds = restorableWindowBounds();
  win = new BrowserWindow({
    icon: app.isPackaged
      ? path.join(process.resourcesPath, 'brand', 'app.ico')
      : path.join(__dirname, '..', 'resources', 'brand', 'app.ico'),
    width: restoredBounds?.width || 800,
    height: restoredBounds?.height || 700,
    ...(restoredBounds ? { x: restoredBounds.x, y: restoredBounds.y } : {}),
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

  win.webContents.once('did-finish-load', () => {
    void runStartupUpdateCheck();
  });

  win.on('resize', scheduleWindowBoundsSave);
  win.on('move', scheduleWindowBoundsSave);

  win.on('close', (event) => {
    saveWindowBoundsNow();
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
  autoUpdateEnabled: false,
  settings: readSettings(),
  persistedJobs: readPersistedJobs(),
  updatePrefs: loadAlertPrefs(updatePrefsFilePath()),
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

handleTrusted('save-jobs', (_e, items) => {
  if (!Array.isArray(items)) return { ok: false, reason: 'invalid' };
  try {
    persistJobs(items);
    return { ok: true };
  } catch (err) {
    console.warn('[jobs] failed to persist queue:', err?.message || err);
    return { ok: false, reason: 'write_failed' };
  }
});

handleTrusted('save-settings', (_e, payload) => {
  if (!payload || typeof payload !== 'object') return { ok: false, reason: 'invalid' };
  const patch = {};
  if (typeof payload.presetKey === 'string') {
    patch.presetKey = listPresets().some((preset) => preset.key === payload.presetKey) ? payload.presetKey : null;
  }
  try {
    return { ok: true, settings: patchSettings(patch) };
  } catch (err) {
    return { ok: false, reason: 'write_failed', message: err?.message || String(err) };
  }
});

handleTrusted('reveal', (_e, p) => {
  if (typeof p !== 'string' || !p.trim()) {
    return { ok: false, reason: 'invalid', message: '결과 파일 경로가 올바르지 않아요.' };
  }
  const resolved = path.resolve(p);
  const key = normalizePathKey(resolved);
  if (!producedOutputs.has(key)) {
    return { ok: false, reason: 'not-produced', message: '앱에서 만든 결과 파일만 폴더에서 열 수 있어요.' };
  }
  try {
    const st = fs.statSync(resolved);
    if (!st.isFile()) {
      return { ok: false, reason: 'missing', message: '결과 파일을 찾을 수 없어요. 이동하거나 삭제했는지 확인해 주세요.' };
    }
    shell.showItemInFolder(resolved);
    return { ok: true };
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return { ok: false, reason: 'missing', message: '결과 파일을 찾을 수 없어요. 이동하거나 삭제했는지 확인해 주세요.' };
    }
    return { ok: false, reason: 'access', message: '결과 파일에 접근하지 못했어요. 폴더 권한이나 외장 드라이브 연결을 확인해 주세요.' };
  }
});

handleTrusted('reveal-input', (_e, p) => {
  try {
    const canonical = validateMediaInputPath(p);
    shell.showItemInFolder(canonical);
    return { ok: true };
  } catch {
    return { ok: false, reason: 'missing-input', message: '원본 파일도 찾을 수 없어요. 파일 위치를 확인한 뒤 목록에서 정리해 주세요.' };
  }
});

handleTrusted('open-external', (_e, url) => {
  const safeUrl = isAllowedExternalUrl(url);
  if (safeUrl) shell.openExternal(safeUrl);
});

handleTrusted('check-update', async (_e, payload) => {
  return await performUpdateCheck({ manual: Boolean(payload?.manual) });
});

handleTrusted('get-update-prefs', () => {
  return loadAlertPrefs(updatePrefsFilePath());
});

handleTrusted('set-update-auto-check', (_e, enabled) => {
  return setAutoCheckEnabled(updatePrefsFilePath(), Boolean(enabled));
});

handleTrusted('snooze-update-alerts', () => {
  return snoozeUpdateAlerts(updatePrefsFilePath());
});

handleTrusted('skip-update-version', (_e, version) => {
  return skipUpdateVersion(updatePrefsFilePath(), version);
});
