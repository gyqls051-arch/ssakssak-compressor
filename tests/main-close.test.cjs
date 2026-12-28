'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const childProcess = require('node:child_process');

function clearAppModules() {
  const electronDir = path.join(__dirname, '..', 'electron') + path.sep;
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(electronDir)) delete require.cache[key];
  }
}

function makeFakeProcess() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.pid = 45000 + Math.floor(Math.random() * 1000);
  proc.exitCode = null;
  proc.signalCode = null;
  proc.killed = false;
  proc.kill = () => {
    if (proc.killed) return true;
    proc.killed = true;
    proc.signalCode = 'SIGTERM';
    setImmediate(() => proc.emit('close', null));
    return true;
  };
  return proc;
}

test('closing during compression asks first, then closes after the user confirms', async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-close-userdata-'));
  const resourcesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-close-resources-'));
  const originalResourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
  const handlers = new Map();
  const appHandlers = new Map();
  const dialogCalls = [];
  let winInstance = null;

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
      this.closeListeners = [];
      winInstance = this;
    }
    static getAllWindows() { return winInstance && !winInstance.destroyed ? [winInstance] : []; }
    isDestroyed() { return this.destroyed; }
    getNormalBounds() { return { x: 0, y: 0, width: 800, height: 700 }; }
    on(type, fn) { if (type === 'close') this.closeListeners.push(fn); }
    once() {}
    show() {}
    focus() {}
    close() {
      if (this.destroyed) return;
      let prevented = false;
      const event = { preventDefault() { prevented = true; } };
      for (const listener of this.closeListeners) listener(event);
      if (!prevented) this.destroyed = true;
    }
    loadURL(url) { this.webContents.loadURL(url); }
  }

  const fakeElectron = {
    app: {
      requestSingleInstanceLock: () => true,
      quit() {},
      on(type, fn) { appHandlers.set(type, fn); },
      whenReady: () => Promise.resolve(),
      getPath: (name) => name === 'userData' ? userData : os.tmpdir(),
      getVersion: () => '1.0.5',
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
      showMessageBox: async (_win, options) => {
        dialogCalls.push(options);
        return { response: 1 };
      },
    },
    shell: { showItemInFolder() {}, openExternal() {} },
    session: {
      defaultSession: {
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
      },
    },
    screen: { getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }] },
    clipboard: { writeText() {} },
    powerSaveBlocker: { start: () => 1, stop() {} },
  };

  Object.defineProperty(process, 'resourcesPath', { value: resourcesDir, configurable: true });
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request) {
    if (request === 'electron') return fakeElectron;
    return originalLoad.apply(this, arguments);
  };

  try {
    clearAppModules();
    require(path.join(__dirname, '..', 'electron', 'main.js'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(winInstance, 'fake window was not created');

    const trusted = () => ({ sender: winInstance.webContents, senderFrame: winInstance.webContents.mainFrame });

    await handlers.get('set-batch-running')(trusted(), true);
    winInstance.close();
    // 아직 닫지 않고 먼저 묻는다.
    assert.equal(winInstance.destroyed, false);
    assert.equal(dialogCalls.length, 1);
    assert.equal(dialogCalls[0].title, '압축 중단 확인');

    // '중단하고 닫기'를 고르면 취소를 기다린 뒤 창을 닫는다.
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(winInstance.destroyed, true);
    assert.equal(dialogCalls.length, 1);
  } finally {
    Module._load = originalLoad;
    if (originalResourcesPath) Object.defineProperty(process, 'resourcesPath', originalResourcesPath);
    else delete process.resourcesPath;
    fs.rmSync(userData, { recursive: true, force: true });
    fs.rmSync(resourcesDir, { recursive: true, force: true });
  }
});

test('quitting while analysing stops the running ffprobe instead of leaving it behind', async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-quit-userdata-'));
  const mediaDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-quit-media-')));
  const resourcesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-quit-resources-'));
  fs.mkdirSync(path.join(resourcesDir, 'bin'));
  for (const name of ['ffmpeg.exe', 'ffprobe.exe']) fs.writeFileSync(path.join(resourcesDir, 'bin', name), '');
  const originalResourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
  const handlers = new Map();
  const appHandlers = new Map();
  const probeProcesses = [];
  const appCalls = { quit: 0 };
  let winInstance = null;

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
    on() {}
    once() {}
    show() {}
    focus() {}
    close() { this.destroyed = true; }
    loadURL(url) { this.webContents.loadURL(url); }
  }

  const fakeElectron = {
    app: {
      requestSingleInstanceLock: () => true,
      quit() { appCalls.quit++; },
      on(type, fn) { appHandlers.set(type, fn); },
      whenReady: () => Promise.resolve(),
      getPath: (name) => name === 'userData' ? userData : mediaDir,
      getVersion: () => '1.0.5',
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
    session: {
      defaultSession: {
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
      },
    },
    screen: { getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }] },
    clipboard: { writeText() {} },
    powerSaveBlocker: { start: () => 1, stop() {} },
  };

  const originalLoad = Module._load;
  const originalSpawn = childProcess.spawn;
  Module._load = function patchedLoad(request) {
    if (request === 'electron') return fakeElectron;
    return originalLoad.apply(this, arguments);
  };
  childProcess.spawn = function patchedSpawn(_bin, args) {
    const proc = makeFakeProcess();
    if (args.includes('-print_format') && args.includes('json')) {
      probeProcesses.push(proc);
    } else {
      setImmediate(() => proc.emit('close', 0));
    }
    return proc;
  };
  Object.defineProperty(process, 'resourcesPath', { value: resourcesDir, configurable: true });

  try {
    clearAppModules();
    require(path.join(__dirname, '..', 'electron', 'main.js'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(winInstance, 'fake window was not created');

    const input = path.join(mediaDir, 'analysis.mp4');
    fs.writeFileSync(input, Buffer.alloc(1024));
    const trusted = () => ({ sender: winInstance.webContents, senderFrame: winInstance.webContents.mainFrame });
    const probePromise = handlers.get('probe')(trusted(), input).then(
      () => ({ settled: 'resolved' }),
      (error) => ({ settled: 'rejected', error }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(probeProcesses.length, 1);

    appHandlers.get('window-all-closed')();
    const probeResult = await probePromise;
    assert.equal(probeProcesses[0].killed, true);
    assert.equal(probeResult.settled, 'rejected');
    assert.equal(probeResult.error.code, 'ABORTED');
    assert.equal(appCalls.quit, 1);
  } finally {
    Module._load = originalLoad;
    childProcess.spawn = originalSpawn;
    if (originalResourcesPath) Object.defineProperty(process, 'resourcesPath', originalResourcesPath);
    else delete process.resourcesPath;
    fs.rmSync(userData, { recursive: true, force: true });
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(resourcesDir, { recursive: true, force: true });
  }
});
