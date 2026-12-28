'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

test('startup check mode stays hidden, isolates settings, reports after first screen is ready and quits', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-startup-check-test-'));
  const reportFile = path.join(work, 'report.json');
  const resourcesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-startup-resources-'));
  fs.mkdirSync(path.join(resourcesDir, 'bin'));
  for (const name of ['ffmpeg.exe', 'ffprobe.exe']) fs.writeFileSync(path.join(resourcesDir, 'bin', name), '');

  const handlers = new Map();
  const appHandlers = new Map();
  const state = { showCalls: 0, quitCalls: 0, setPaths: {}, lockCalls: 0 };
  let winInstance = null;
  let readyToShow = null;

  class FakeWebContents {
    constructor() {
      this.mainFrame = { parent: null, url: '' };
    }
    isDestroyed() { return false; }
    send() {}
    setWindowOpenHandler() {}
    on() {}
    once() {}
    loadURL(url) { this.mainFrame.url = url; }
  }

  class FakeBrowserWindow {
    constructor() {
      this.webContents = new FakeWebContents();
      this.destroyed = false;
      winInstance = this;
    }
    static getAllWindows() { return winInstance ? [winInstance] : []; }
    isDestroyed() { return this.destroyed; }
    getNormalBounds() { return { x: 0, y: 0, width: 800, height: 700 }; }
    on(type, fn) { if (type === 'ready-to-show') readyToShow = fn; }
    once() {}
    show() { state.showCalls++; }
    focus() {}
    close() { this.destroyed = true; }
    loadURL(url) { this.webContents.loadURL(url); }
  }

  const fakeElectron = {
    app: {
      requestSingleInstanceLock: () => { state.lockCalls++; return true; },
      quit() { state.quitCalls++; },
      on(type, fn) { appHandlers.set(type, fn); },
      whenReady: () => Promise.resolve(),
      getPath: (name) => name === 'userData' ? state.setPaths.userData : work,
      getVersion: () => '1.0.5',
      isPackaged: true,
      setPath(name, value) { state.setPaths[name] = value; },
      setAppUserModelId() {},
    },
    Menu: { setApplicationMenu() {} },
    nativeTheme: { shouldUseDarkColors: false, on() {} },
    BrowserWindow: FakeBrowserWindow,
    ipcMain: {
      handle(channel, fn) { handlers.set(channel, fn); },
      on(channel, fn) { handlers.set(channel, fn); },
    },
    dialog: {
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      showMessageBox: async () => ({ response: 0 }),
    },
    shell: { showItemInFolder() {}, openExternal() {} },
    session: { defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } },
    screen: { getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }] },
    clipboard: { writeText() {} },
    powerSaveBlocker: { start: () => 1, stop() {} },
  };

  const originalResourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
  const originalLoad = Module._load;
  const originalEnv = { check: process.env.SSAK_STARTUP_CHECK, file: process.env.SSAK_STARTUP_CHECK_FILE };
  process.env.SSAK_STARTUP_CHECK = '1';
  process.env.SSAK_STARTUP_CHECK_FILE = reportFile;
  Object.defineProperty(process, 'resourcesPath', { value: resourcesDir, configurable: true });
  Module._load = function patchedLoad(request) {
    if (request === 'electron') return fakeElectron;
    return originalLoad.apply(this, arguments);
  };

  try {
    const electronDir = path.join(__dirname, '..', 'electron') + path.sep;
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(electronDir)) delete require.cache[key];
    }
    require(path.join(__dirname, '..', 'electron', 'main.js'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(winInstance, 'fake window was not created');
    assert.equal(state.lockCalls, 0, 'check mode must not collide with a running app instance');
    assert.ok(state.setPaths.userData && state.setPaths.userData !== work, 'check mode must use an isolated userData folder');
    assert.equal(fs.existsSync(reportFile), false, 'report waits for both the first screen and the ready payload');

    const trusted = () => ({ sender: winInstance.webContents, senderFrame: winInstance.webContents.mainFrame });
    const payload = await handlers.get('presets')(trusted());
    assert.equal(payload.ready, true);
    assert.equal(fs.existsSync(reportFile), false);
    assert.equal(state.showCalls, 0);

    assert.equal(typeof readyToShow, 'function');
    readyToShow();
    const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
    assert.deepEqual(report, { ok: true, packaged: true, version: '1.0.5', appId: require('../electron/app-info.json').appId, ready: true });
    assert.equal(state.showCalls, 0, 'check mode keeps the window hidden');

    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(state.quitCalls, 1);
  } finally {
    Module._load = originalLoad;
    if (originalEnv.check === undefined) delete process.env.SSAK_STARTUP_CHECK;
    else process.env.SSAK_STARTUP_CHECK = originalEnv.check;
    if (originalEnv.file === undefined) delete process.env.SSAK_STARTUP_CHECK_FILE;
    else process.env.SSAK_STARTUP_CHECK_FILE = originalEnv.file;
    if (originalResourcesPath) Object.defineProperty(process, 'resourcesPath', originalResourcesPath);
    else delete process.resourcesPath;
    const electronDir = path.join(__dirname, '..', 'electron') + path.sep;
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(electronDir)) delete require.cache[key];
    }
    if (appHandlers.get('will-quit')) appHandlers.get('will-quit')();
    if (state.setPaths.userData) fs.rmSync(state.setPaths.userData, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(resourcesDir, { recursive: true, force: true });
  }
});
