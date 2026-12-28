'use strict';

const { app, BrowserWindow, Menu, ipcMain, dialog, shell, session, screen, nativeTheme, clipboard, powerSaveBlocker, Notification } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const {
  listPresets,
  detectEncoders,
  assessTargetFit,
  outputBaseName,
} = require('./transcode');
const { runFfprobe } = require('./ffprobe');
const { TranscodeManager, extractProbeMetrics } = require('./job-manager');
const { TempRegistry } = require('./temp-registry');
const { checkLatestRelease } = require('./update-policy');
const { UpdateFlow } = require('./update-flow');
const UPDATE_PRODUCT = require('./update-product.json');
const { openReport } = require('./report-link');
const {
  assertTrustedSender,
  isSameAppUrl,
  validateMediaInputPath,
  validateOutputDir,
  isAllowedExternalUrl,
  normalizePathKey,
  ALLOWED_MEDIA_EXTS,
} = require('./security');
const {
  readJsonFile,
  writeJsonFileAtomic,
  sanitizeSettings,
  sanitizeWindowBounds,
  fitBoundsToWorkArea,
  prepareJobsForSave,
  normalizeJobsFile,
  MAX_STORE_BYTES,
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

const APP_INFO = require('./app-info.json');
const APP_REPO = APP_INFO.publish.repo;
const APP_ID = APP_INFO.appId; // electron-builder.cjs 가 쓰는 app-info.json 의 appId 와 같다
// app.setName 은 부르지 않는다. 설정 폴더 이름이 바뀌어 기존 사용자의 목록과 설정이 끊긴다.
const TITLEBAR_HEIGHT = 52;

// 배포본이 실제로 켜지는지 검사할 때만 쓴다. 창은 숨기고, 실제 설정 폴더는 건드리지 않는다.
const STARTUP_CHECK_FILE_RAW = process.env.SSAK_STARTUP_CHECK === '1'
  ? String(process.env.SSAK_STARTUP_CHECK_FILE || '')
  : '';
const STARTUP_CHECK_FILE = STARTUP_CHECK_FILE_RAW && path.isAbsolute(STARTUP_CHECK_FILE_RAW) && !STARTUP_CHECK_FILE_RAW.includes('\0')
  ? STARTUP_CHECK_FILE_RAW
  : '';
const STARTUP_CHECK = Boolean(STARTUP_CHECK_FILE);

function windowColors() {
  return nativeTheme.shouldUseDarkColors
    ? { color: '#242426', symbolColor: '#f4f3f1', background: '#1b1b1d' }
    : { color: '#f4f3ef', symbolColor: '#19181e', background: '#ffffff' };
}

function titleBarOverlay() {
  const { color, symbolColor } = windowColors();
  return { color, symbolColor, height: TITLEBAR_HEIGHT };
}

// 기본 영문 메뉴를 없애면서 함께 사라지는 화면 크기 조절(Ctrl + / - / 0)만 남긴다.
function handleZoomKeys(event, input) {
  if (input.type !== 'keyDown' || !input.control || input.alt || input.meta) return;
  const contents = win?.webContents;
  if (!contents) return;
  const step = { '+': 0.5, '=': 0.5, '-': -0.5, '0': 0 }[input.key];
  if (step === undefined) return;
  event.preventDefault();
  contents.setZoomLevel(step === 0 ? 0 : Math.max(-1, Math.min(2, contents.getZoomLevel() + step)));
}

function resolveBinary(name) {
  const local = path.join(__dirname, '..', 'resources', 'bin', name);
  if (fs.existsSync(local)) return local;
  const packaged = path.join(process.resourcesPath, 'bin', name);
  if (fs.existsSync(packaged)) return packaged;
  return null;
}

let startupCheckUserData = '';
if (STARTUP_CHECK) {
  startupCheckUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-startup-userdata-'));
  app.setPath('userData', startupCheckUserData);
}
const gotSingleInstanceLock = STARTUP_CHECK || app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}
app.on('will-quit', () => {
  if (!startupCheckUserData) return;
  try { fs.rmSync(startupCheckUserData, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* ignore */ }
});
app.setAppUserModelId(APP_ID);
Menu.setApplicationMenu(null);

let win = null;
let allowedAppUrl = '';
let batchRunning = false;
let batchCancelled = false;
let doneNotice = null; // 알림을 누를 때까지 지워지지 않게 붙잡아 둔다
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
const producedOutputInputs = new Map();
const userSelectedInputs = new Set();
const activeProbeControllers = new Set();
let provenanceLoaded = false;

const jobManager = new TranscodeManager({
  installDir: path.dirname(process.execPath),
  getBinaries: () => ({ ffmpegBin, ffprobeBin }),
  getEncoders: async () => {
    if (encoder) return encoder;
    if (encoderPromise) return await encoderPromise;
    return ['libopenh264'];
  },
  approvedOutputDirs,
  producedOutputs,
});

// 앱 안 업데이트(서명된 목록 방식). 공개키가 비어 있거나 설치본이 아니면 꺼져 있고, 지금처럼 다운로드 페이지를 연다.
const updateFlow = new UpdateFlow({
  product: UPDATE_PRODUCT,
  current: app.getVersion(),
  root: path.join(app.getPath('userData'), 'updates'),
  packaged: app.isPackaged,
  busyReason: () => {
    if (jobManager.isBusy() || batchRunning) return '압축하는 중에는 업데이트할 수 없어요. 압축이 끝난 뒤에 다시 눌러 주세요.';
    if (activeProbeControllers.size > 0) return '영상을 살펴보는 중에는 업데이트할 수 없어요. 잠시 뒤에 다시 눌러 주세요.';
    return null;
  },
  quit: () => app.quit(),
  send: (channel, payload) => {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, payload);
  },
});


// 강제 종료로 남은 임시 파일 정리. 이전 ffmpeg 가 아직 파일을 붙잡고 있을 수 있어 몇 번 더 본다.
function startTempCleanup() {
  const registry = new TempRegistry({ file: path.join(app.getPath('userData'), 'compressor-temp-files.json') });
  jobManager.tempRegistry = registry;
  const delays = [5000, 30000, 120000, 600000];
  const sweep = () => {
    if (registry.sweep().pending === 0 || !delays.length) return;
    const timer = setTimeout(sweep, delays.shift());
    if (timer.unref) timer.unref();
  };
  sweep();
}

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
    const primaryId = screen.getPrimaryDisplay?.()?.id;
    return screen.getAllDisplays()
      .sort((a, b) => Number(b.id === primaryId) - Number(a.id === primaryId))
      .map((d) => d.workArea);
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
  if (inputPath.includes('\0') || outputPath.includes('\0')) return false;
  const ext = path.extname(outputPath).toLowerCase();
  if (ext !== '.mp4' && ext !== '.mp3') return false;
  const outputBase = path.basename(outputPath, ext);
  // 예전 버전은 긴 이름도 줄이지 않고 저장했다. 그때 만든 결과도 앱이 만든 파일로 알아본다.
  const fullBase = path.basename(inputPath).replace(/\.[^.]+$/, '');
  const nameMatches = [outputBaseName(inputPath), fullBase].some((inputBase) => {
    if (!inputBase) return false;
    const expected = `${inputBase}_압축`;
    if (outputBase === expected) return true;
    return outputBase.startsWith(`${expected}_`) && /^\d+$/.test(outputBase.slice(expected.length + 1));
  });
  if (!nameMatches) return false;
  const inputDir = normalizePathKey(path.dirname(path.resolve(inputPath)));
  const outputDir = normalizePathKey(path.dirname(path.resolve(outputPath)));
  return inputDir === outputDir;
}

function pathKeyOrNull(filePath) {
  try {
    if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return null;
    return normalizePathKey(path.resolve(filePath));
  } catch {
    return null;
  }
}

function storedInputKey(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.length > 32767 || filePath.includes('\0')) return null;
  const ext = path.extname(filePath).toLowerCase();
  if (!ALLOWED_MEDIA_EXTS.has(ext)) return null;
  return pathKeyOrNull(filePath);
}

function provenanceFilePath() {
  return path.join(app.getPath('userData'), 'compressor-path-provenance.json');
}

function persistPathProvenance() {
  try {
    const byteBudget = MAX_STORE_BYTES - 2048;
    let bytes = Buffer.byteLength(JSON.stringify({ version: 1, inputs: [], outputs: [] }), 'utf8');
    const inputs = [];
    for (const input of [...userSelectedInputs].slice(-1000).reverse()) {
      const cost = Buffer.byteLength(JSON.stringify(input), 'utf8') + 1;
      if (bytes + cost > byteBudget) break;
      inputs.unshift(input);
      bytes += cost;
    }
    const outputs = [];
    const outputEntries = [...producedOutputInputs.entries()]
      .filter(([outputKey]) => producedOutputs.has(outputKey))
      .slice(-1000)
      .reverse();
    for (const [output, input] of outputEntries) {
      const entry = { input, output };
      const cost = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1;
      if (bytes + cost > byteBudget) break;
      outputs.unshift(entry);
      bytes += cost;
    }
    writeJsonFileAtomic(provenanceFilePath(), { version: 1, inputs, outputs });
  } catch (err) {
    console.warn('[jobs] failed to persist path provenance:', err?.message || err);
  }
}

function loadPathProvenance() {
  if (provenanceLoaded) return;
  provenanceLoaded = true;
  const raw = readJsonFile(provenanceFilePath(), { fallback: null });
  if (!raw || typeof raw !== 'object') return;

  if (Array.isArray(raw.inputs)) {
    for (const value of raw.inputs.slice(-1000)) {
      const filePath = typeof value === 'string' ? value : value?.path;
      const key = storedInputKey(filePath);
      if (key) userSelectedInputs.add(key);
    }
  }

  if (Array.isArray(raw.outputs)) {
    for (const value of raw.outputs.slice(-1000)) {
      if (!value || typeof value !== 'object') continue;
      const inputPath = typeof value.input === 'string' ? value.input : '';
      const outputPath = typeof value.output === 'string' ? value.output : '';
      const inputKey = storedInputKey(inputPath);
      const outputKey = pathKeyOrNull(outputPath);
      if (!inputKey || !outputKey || !isPlausibleOutputForInput(inputPath, outputPath)) continue;
      producedOutputs.add(outputKey);
      producedOutputInputs.set(outputKey, inputKey);
    }
  }
}

function rememberUserSelectedInput(filePath, { validateExisting = true, persist = true } = {}) {
  try {
    let canonical = null;
    if (validateExisting) {
      canonical = validateMediaInputPath(filePath);
    } else if (storedInputKey(filePath)) {
      canonical = path.resolve(filePath);
    }
    if (!canonical) return null;
    const key = normalizePathKey(canonical);
    const isNew = !userSelectedInputs.has(key);
    userSelectedInputs.add(key);
    if (isNew && persist) persistPathProvenance();
    return canonical;
  } catch {
    return null;
  }
}

function rememberProducedOutput(outputPath, inputPath = null, { persist = true } = {}) {
  if (typeof outputPath !== 'string' || !outputPath.trim() || outputPath.includes('\0')) return false;
  if (inputPath && !isPlausibleOutputForInput(inputPath, outputPath)) return false;
  try {
    const outputKey = normalizePathKey(path.resolve(outputPath));
    producedOutputs.add(outputKey);
    if (inputPath) {
      const inputKey = pathKeyOrNull(inputPath);
      if (inputKey) producedOutputInputs.set(outputKey, inputKey);
    }
    if (persist) persistPathProvenance();
    return true;
  } catch {
    return false;
  }
}

function readPersistedJobs() {
  const raw = readJsonFile(jobsFilePath(), { fallback: null });
  const normalized = normalizeJobsFile(raw);
  return normalized.items;
}

function persistJobs(items) {
  const plan = prepareJobsForSave(items, { maxBytes: MAX_STORE_BYTES });
  const payload = { version: 1, items: plan.items };
  writeJsonFileAtomic(jobsFilePath(), payload, { maxBytes: MAX_STORE_BYTES });
  return {
    kept: plan.items.length,
    bytes: plan.bytes,
    maxBytes: plan.maxBytes,
    maxItems: plan.maxItems,
    droppedCompleted: plan.droppedCompleted,
    droppedOther: plan.droppedOther,
    droppedTotal: plan.droppedTotal,
    truncated: plan.truncated,
  };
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
  return { ...result, show, notice, prefs, manual, inAppUpdate: updateFlow.enabled() };
}

/** 지난 업데이트가 끝났는지(설치 프로그램이 남긴 완료 표시) 화면에 알린다. 시도한 적이 없으면 아무것도 보내지 않는다. */
function runStartupUpdateOutcome() {
  const outcome = updateFlow.reconcile();
  if (outcome.kind !== 'none' && win && !win.isDestroyed()) win.webContents.send('update-outcome', outcome);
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

function abortActiveProbes() {
  for (const controller of activeProbeControllers) {
    try { controller.abort(); } catch { /* ignore */ }
  }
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

  const areas = displayWorkAreas();
  const bounds = fitBoundsToWorkArea(restorableWindowBounds() || { width: 900, height: 760 }, areas);
  const minimum = fitBoundsToWorkArea({ ...bounds, width: 640, height: 540 }, areas);
  win = new BrowserWindow({
    icon: app.isPackaged
      ? path.join(process.resourcesPath, 'brand', 'app.ico')
      : path.join(__dirname, '..', 'resources', 'brand', 'app.ico'),
    ...bounds,
    minWidth: minimum.width,
    minHeight: minimum.height,
    title: '싹싹압축기',
    show: false,
    titleBarStyle: 'hidden',
    titleBarOverlay: titleBarOverlay(),
    backgroundColor: windowColors().background,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  // 첫 화면이 다 그려진 뒤에 보여 흰 창이 번쩍이지 않게 한다.
  win.on('ready-to-show', () => {
    if (STARTUP_CHECK) markStartupCheckWindowReady();
    else win?.show();
  });
  win.webContents.on('before-input-event', handleZoomKeys);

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
    if (!STARTUP_CHECK) {
      runStartupUpdateOutcome();
      void runStartupUpdateCheck();
    }
  });

  win.on('resize', scheduleWindowBoundsSave);
  win.on('move', scheduleWindowBoundsSave);

  win.on('close', (event) => {
    saveWindowBoundsNow();
    const active = jobManager.isBusy() || batchRunning;
    if (!active) return;

    // 사용자가 이미 '중단하고 닫기'를 골랐거나 앱이 종료 중이면 창을 닫는다.
    // 남은 정리는 window-all-closed 와 before-quit 가 맡는다.
    if (forceClosing) return;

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
    loadPathProvenance();
    startTempCleanup();

    // Open window immediately without blocking on hardware encoder probing (Minor 9)
    createWindow();
    nativeTheme.on('updated', () => {
      if (!win || win.isDestroyed()) return;
      win.setTitleBarOverlay(titleBarOverlay());
      win.setBackgroundColor(windowColors().background);
    });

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
    abortActiveProbes();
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
    abortActiveProbes();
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

let startupCheckReported = false;
let startupCheckPayload = null;
let startupCheckWindowReady = false;

function markStartupCheckWindowReady() {
  startupCheckWindowReady = true;
  writeStartupCheckIfReady();
}

function reportStartupCheck(payload) {
  if (!STARTUP_CHECK) return;
  startupCheckPayload = payload;
  writeStartupCheckIfReady();
}

function writeStartupCheckIfReady() {
  if (startupCheckReported || !startupCheckPayload || !startupCheckWindowReady) return;
  startupCheckReported = true;
  const report = {
    ok: true,
    packaged: app.isPackaged === true,
    version: app.getVersion(),
    appId: APP_ID,
    ready: Boolean(startupCheckPayload.ready),
  };
  try {
    fs.writeFileSync(STARTUP_CHECK_FILE, JSON.stringify(report), 'utf8');
  } catch (err) {
    console.warn('[startup-check] failed to write report:', err?.message || err);
  }
  setTimeout(() => { app.quit(); }, 25);
}

handleTrusted('presets', () => {
  const payload = {
    presets: listPresets(),
    encoder: Array.isArray(encoder) ? encoder.join(' → ') : encoder,
    encoderDetecting: Boolean(ffmpegBin && !encoder),
    ready: !!(ffmpegBin && ffprobeBin),
    appVersion: app.getVersion(),
    autoUpdateEnabled: false,
    settings: readSettings(),
    persistedJobs: readPersistedJobs(),
    updatePrefs: loadAlertPrefs(updatePrefsFilePath()),
  };
  reportStartupCheck(payload);
  return payload;
});

handleTrusted('select-files', async () => {
  const r = await dialog.showOpenDialog(win, {
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: '동영상', extensions: [...ALLOWED_MEDIA_EXTS].map((ext) => ext.slice(1)) }],
  });
  if (r.canceled) return [];
  const selected = r.filePaths.map((filePath) => rememberUserSelectedInput(filePath, { persist: false })).filter(Boolean);
  if (selected.length) persistPathProvenance();
  return selected;
});

handleTrusted('register-inputs', (_e, paths) => {
  if (!Array.isArray(paths)) return [];
  const registered = paths.slice(0, 1000).map((filePath) => rememberUserSelectedInput(filePath, { persist: false })).filter(Boolean);
  if (registered.length) persistPathProvenance();
  return registered;
});

handleTrusted('select-output-dir', async () => {
  const r = await dialog.showOpenDialog(win, {
    properties: ['openDirectory'],
  });
  if (r.canceled || !r.filePaths.length) return null;
  const chosen = r.filePaths[0];
  try {
    const canonical = validateOutputDir({
      outputDir: chosen,
      inputCanonical: path.join(chosen, 'input.mp4'),
      installDir: path.dirname(process.execPath),
    });
    approvedOutputDirs.add(normalizePathKey(canonical));
    return canonical;
  } catch {
    return null;
  }
});

handleTrusted('probe', async (_e, filePath) => {
  if (!ffprobeBin) throw new Error('ffprobe.exe를 찾을 수 없습니다 (resources/bin)');
  const canonicalInput = validateMediaInputPath(filePath);
  const controller = new AbortController();
  controller.inputPath = filePath;
  activeProbeControllers.add(controller);
  try {
    const info = await runFfprobe(ffprobeBin, canonicalInput, { signal: controller.signal });
    const metrics = extractProbeMetrics(info, canonicalInput);
    return {
      duration: metrics.duration,
      bitrate: metrics.inputBitrate,
      size: metrics.inputSize,
      videoBitrate: metrics.inputVideoBitrate,
      audioBitrate: metrics.inputAudioBitrate,
    };
  } finally {
    activeProbeControllers.delete(controller);
  }
});

// 목록에서 지운 영상의 분석만 멈춘다.
handleTrusted('cancel-probe', (_e, filePath) => {
  for (const controller of activeProbeControllers) {
    if (controller.inputPath === filePath) controller.abort();
  }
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

// 진행률을 모르면 작업표시줄에 움직이는 막대만 보여 준다. null 이 아닌 0~1 만 비율로 쓴다.
function showTaskbarProgress(ratio) {
  if (!win || win.isDestroyed()) return;
  win.setProgressBar(Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 2);
}

// 다른 일을 하는 동안 끝났을 때만 알린다. 창을 보고 있으면 화면의 안내로 충분하다.
function notifyBatchDone() {
  if (!win || win.isDestroyed() || win.isFocused() || !Notification.isSupported()) return;
  doneNotice = new Notification({ title: '압축을 마쳤어요', body: '싹싹압축기에서 결과를 확인해 주세요.' });
  doneNotice.on('click', () => {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
  doneNotice.show();
}

handleTrusted('transcode', async (e, payload) => {
  // 설치 프로그램을 띄운 뒤 앱이 닫히기까지의 짧은 틈에 압축을 시작하면 끊기므로 시작하지 않는다
  if (updateFlow.handedOff) {
    return { ok: false, cancelled: false, code: 'UPDATING', phase: 'input', message: '업데이트를 마치는 중이라 지금은 압축을 시작할 수 없어요. 앱이 다시 켜지면 눌러 주세요.' };
  }
  // 압축하는 동안 PC 가 저절로 절전에 들어가지 않게 한다. 화면은 꺼져도 된다.
  const blockerId = powerSaveBlocker.start('prevent-app-suspension');
  let result;
  try {
    result = await jobManager.transcode(payload, {
      onProgress: (p) => {
        if (!e.sender.isDestroyed()) e.sender.send('progress', p);
        showTaskbarProgress(p?.ratio);
      },
    });
  } finally {
    powerSaveBlocker.stop(blockerId);
  }
  if (result?.ok && result.output) {
    rememberProducedOutput(result.output, payload?.input);
  }
  return result;
});

handleTrusted('cancel', () => {
  batchCancelled = true;
  const cancelledJob = jobManager.cancel();
  let cancelledProbes = 0;
  for (const controller of activeProbeControllers) {
    try {
      controller.abort();
      cancelledProbes++;
    } catch { /* ignore */ }
  }
  return { ok: true, cancelledJob, cancelledProbes };
});

handleTrusted('set-batch-running', (_e, active) => {
  const finished = batchRunning && !active;
  batchRunning = Boolean(active);
  if (batchRunning) {
    batchCancelled = false;
    return;
  }
  if (win && !win.isDestroyed()) win.setProgressBar(-1);
  if (finished && !batchCancelled && !forceClosing) notifyBatchDone();
});

function saveJobs(items) {
  if (!Array.isArray(items)) return { ok: false, reason: 'invalid' };
  try {
    const persisted = persistJobs(items);
    return { ok: true, ...persisted };
  } catch (err) {
    console.warn('[jobs] failed to persist queue:', err?.message || err);
    return { ok: false, reason: 'write_failed' };
  }
}

handleTrusted('save-jobs', (_e, items) => saveJobs(items));

ipcMain.on('save-jobs-now', (event, items) => {
  try {
    assertTrustedSender(event, win, allowedAppUrl);
    event.returnValue = saveJobs(items);
  } catch (err) {
    console.warn('[jobs] final save refused:', err?.message || err);
    event.returnValue = { ok: false, reason: 'refused' };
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
  const key = pathKeyOrNull(p);
  if (!key || !userSelectedInputs.has(key)) {
    return { ok: false, reason: 'not-selected', message: '사용자가 직접 선택한 원본 파일만 폴더에서 열 수 있어요.' };
  }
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

// 화면에서 받는 값은 없다. 주소는 여기서만 만든다.
handleTrusted('send-report', () => openReport({
  version: app.getVersion(),
  open: (url) => shell.openExternal(url),
  copy: (text) => clipboard.writeText(text),
}));

handleTrusted('check-update', async (_e, payload) => {
  return await performUpdateCheck({ manual: Boolean(payload?.manual) });
});

handleTrusted('update-now', (_e, expected) => updateFlow.updateNow(expected));

handleTrusted('update-reinstall', () => updateFlow.reinstall());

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
