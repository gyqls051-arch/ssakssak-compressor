'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const childProcess = require('node:child_process');

function probePayload() {
  return JSON.stringify({
    format: { duration: '2.000000', bit_rate: '1000000', size: '2048' },
    streams: [
      { codec_type: 'video', bit_rate: '900000' },
      { codec_type: 'audio', bit_rate: '100000' },
    ],
  });
}

test('main process cancels renderer analysis probes and trusts only proven user/app paths across restart', async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-main-test-userdata-'));
  // GitHub 의 임시 폴더는 짧은 이름(RUNNER~1)이라 실제 이름으로 바꿔 쓴다.
  const mediaDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-main-test-media-')));
  // CI 에는 FFmpeg 가 없어 앱이 설치본의 bin 폴더를 찾는다. Node 에는 없는 값이라 빈 파일로 흉내 낸다.
  const resourcesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-main-test-resources-'));
  fs.mkdirSync(path.join(resourcesDir, 'bin'));
  for (const name of ['ffmpeg.exe', 'ffprobe.exe']) fs.writeFileSync(path.join(resourcesDir, 'bin', name), '');
  const originalResourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
  const handlers = new Map();
  const shellCalls = [];
  const shellState = { menu: undefined, appId: '' };
  const probeProcesses = [];
  let holdNextProbes = 0;
  let winInstance = null;

  function makeProc(args) {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.pid = 43000 + probeProcesses.length + Math.floor(Math.random() * 1000);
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

    if (args.includes('-encoders')) {
      setImmediate(() => {
        proc.stdout.emit('data', Buffer.from('libopenh264\n'));
        proc.emit('close', 0);
      });
    } else if (args.includes('-print_format') && args.includes('json')) {
      probeProcesses.push(proc);
      if (holdNextProbes > 0) {
        holdNextProbes--;
      } else {
        setImmediate(() => {
          proc.stdout.emit('data', Buffer.from(probePayload()));
          proc.emit('close', 0);
        });
      }
    } else if (args.some((a) => String(a).includes('testsrc='))) {
      setImmediate(() => proc.emit('close', 1));
    } else if (args.includes('-i')) {
      setImmediate(() => {
        const target = args[args.length - 1];
        fs.writeFileSync(target, Buffer.alloc(1024));
        proc.stderr.emit('data', Buffer.from('time=00:00:02.00 bitrate=500kbits/s\n'));
        proc.emit('close', 0);
      });
    } else {
      setImmediate(() => proc.emit('close', 0));
    }
    return proc;
  }

  class FakeWebContents {
    constructor() {
      this.mainFrame = { parent: null, url: '' };
      this.sent = [];
    }
    isDestroyed() { return false; }
    send(channel, payload) { this.sent.push({ channel, payload }); }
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
    close() { this.destroyed = true; }
    setProgressBar(value) { (shellState.bars ||= []).push(value); }
    isFocused() { return shellState.focused === true; }
    loadURL(url) { this.webContents.loadURL(url); }
  }

  const fakeElectron = {
    app: {
      requestSingleInstanceLock: () => true,
      quit() {},
      on() {},
      whenReady: () => Promise.resolve(),
      getPath: (name) => name === 'userData' ? userData : mediaDir,
      getVersion: () => '1.0.3',
      setAppUserModelId(id) { shellState.appId = id; },
      setName() { throw new Error('앱 이름을 바꾸면 설정 폴더가 바뀐다'); },
    },
    Menu: { setApplicationMenu(menu) { shellState.menu = menu; } },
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
    shell: {
      showItemInFolder(p) { shellCalls.push(p); },
      openExternal(url) { shellCalls.push(url); },
    },
    session: {
      defaultSession: {
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
      },
    },
    screen: {
      getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }],
    },
    Notification: class {
      static isSupported() { return true; }
      constructor(options) { this.options = options; }
      on() {}
      show() { (shellState.notices ||= []).push(this.options.title); }
    },
    powerSaveBlocker: {
      start(type) { shellState.blockers = [...(shellState.blockers || []), type]; return shellState.blockers.length; },
      stop(id) { shellState.stopped = [...(shellState.stopped || []), id]; },
    },
  };

  function trustedEvent() {
    return {
      sender: winInstance.webContents,
      senderFrame: winInstance.webContents.mainFrame,
    };
  }

  function loadMain() {
    const mainPath = path.join(__dirname, '..', 'electron', 'main.js');
    delete require.cache[require.resolve(mainPath)];
    require(mainPath);
  }

  async function settleMain() {
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(winInstance, 'fake BrowserWindow was not created');
  }

  Object.defineProperty(process, 'resourcesPath', { value: resourcesDir, configurable: true });
  const originalLoad = Module._load;
  const originalSpawn = childProcess.spawn;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') return fakeElectron;
    return originalLoad.apply(this, arguments);
  };
  childProcess.spawn = function patchedSpawn(_bin, args) {
    return makeProc(args || []);
  };

  try {
    loadMain();
    await settleMain();

    assert.equal(shellState.menu, null, '기본 영문 메뉴가 남지 않는다');
    assert.equal(shellState.appId, require('../electron/app-info.json').appId);

    const analysisInput = path.join(mediaDir, 'analysis-target.mp4');
    fs.writeFileSync(analysisInput, Buffer.alloc(2048));
    // 화면이 무엇을 넘기든 문제 보내기 주소에는 앱 이름과 버전만 들어간다.
    assert.equal(await handlers.get('send-report')(trustedEvent(), 'C:\\Users\\someone\\a.mp4'), 'opened');
    assert.equal(shellCalls.pop(), 'https://www.ssakkimchi.com/report.html#v=1&app=compressor&av=1.0.3');
    await assert.rejects(async () => handlers.get('send-report')({ sender: {}, senderFrame: {} }));

    holdNextProbes = 1;
    const probePromise = handlers.get('probe')(trustedEvent(), analysisInput).then(
      () => ({ settled: 'resolved' }),
      (error) => ({ settled: 'rejected', error }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    const pendingProbe = probeProcesses[probeProcesses.length - 1];
    const cancelResult = await handlers.get('cancel')(trustedEvent());
    const probeResult = await probePromise;
    assert.equal(cancelResult.cancelledProbes, 1);
    assert.equal(pendingProbe.killed, true);
    assert.equal(probeResult.settled, 'rejected');
    assert.equal(probeResult.error.code, 'ABORTED');

    const input = path.join(mediaDir, 'movie.mp4');
    fs.writeFileSync(input, Buffer.alloc(4096));
    const registered = await handlers.get('register-inputs')(trustedEvent(), [input]);
    assert.equal(registered.length, 1);
    const transcodeResult = await handlers.get('transcode')(trustedEvent(), {
      input: registered[0],
      presetKey: 'web-720p',
    });
    assert.deepEqual(shellState.blockers, ['prevent-app-suspension']);
    assert.deepEqual(shellState.stopped, [1]);
    assert.ok(shellState.bars.some((value) => value > 0 && value <= 1));
    const setBatch = (active) => handlers.get('set-batch-running')(trustedEvent(), active);
    await setBatch(true);
    await setBatch(false);
    assert.equal(shellState.bars.at(-1), -1);
    assert.deepEqual(shellState.notices, ['압축을 마쳤어요']);
    // 보고 있거나 직접 중단했을 때는 알리지 않는다.
    shellState.focused = true;
    await setBatch(true);
    await setBatch(false);
    shellState.focused = false;
    await setBatch(true);
    await handlers.get('cancel')(trustedEvent());
    await setBatch(false);
    assert.equal(shellState.notices.length, 1);
    assert.equal(transcodeResult.ok, true);
    assert.equal(path.basename(transcodeResult.output), 'movie_압축.mp4');

    const saveResult = await handlers.get('save-jobs')(trustedEvent(), [{
      path: registered[0],
      state: '완료',
      info: { duration: 2, bitrate: 1000000, size: 4096, videoBitrate: 900000, audioBitrate: 100000 },
      pct: 100,
      output: transcodeResult.output,
      outMsg: '저장됨',
      warningMsg: '',
      errorInfo: null,
      presetKey: 'web-720p',
    }]);
    assert.equal(saveResult.ok, true);
    assert.equal(saveResult.droppedTotal, 0);

    // 창이 닫힐 때 쓰는 동기 저장: 돌아오기 전에 파일이 쓰여 있어야 하고, 다른 창의 요청은 거절한다.
    const jobsFile = path.join(userData, 'compressor-jobs.json');
    const beforeNow = fs.readFileSync(jobsFile, 'utf8');
    const foreign = { sender: {}, senderFrame: {} };
    handlers.get('save-jobs-now')(foreign, []);
    assert.equal(foreign.returnValue.ok, false);
    assert.equal(fs.readFileSync(jobsFile, 'utf8'), beforeNow);
    const closing = trustedEvent();
    handlers.get('save-jobs-now')(closing, [...JSON.parse(beforeNow).items, { path: analysisInput, state: '대기' }]);
    assert.equal(closing.returnValue.ok, true);
    assert.equal(JSON.parse(fs.readFileSync(jobsFile, 'utf8')).items.length, 2);
    fs.writeFileSync(jobsFile, beforeNow);

    // 분석 중에 목록에서 지우면 그 영상의 ffprobe 만 멈춘다.
    holdNextProbes = 1;
    const removed = handlers.get('probe')(trustedEvent(), analysisInput).catch((error) => error.code);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await handlers.get('cancel-probe')(trustedEvent(), 'G:\\other.mp4');
    assert.equal(probeProcesses.at(-1).killed, false);
    await handlers.get('cancel-probe')(trustedEvent(), analysisInput);
    assert.equal(await removed, 'ABORTED');

    const jobsRaw = JSON.parse(fs.readFileSync(path.join(userData, 'compressor-jobs.json'), 'utf8'));
    assert.equal(jobsRaw.items[0].inputOrigin, undefined);
    assert.equal(jobsRaw.items[0].outputOrigin, undefined);
    const provenanceRaw = JSON.parse(fs.readFileSync(path.join(userData, 'compressor-path-provenance.json'), 'utf8'));
    assert.equal(provenanceRaw.inputs.length, 1);
    assert.equal(provenanceRaw.outputs.length, 1);

    loadMain();
    await settleMain();
    const init = await handlers.get('presets')(trustedEvent());
    assert.equal(init.persistedJobs.length, 1);
    shellCalls.length = 0;
    assert.deepEqual(await handlers.get('reveal')(trustedEvent(), transcodeResult.output), { ok: true });
    assert.deepEqual(await handlers.get('reveal-input')(trustedEvent(), registered[0]), { ok: true });
    assert.equal(shellCalls.length, 2);

    // 이름이 길어 줄여서 저장한 결과도 앱을 다시 켠 뒤 폴더에서 열 수 있다.
    const longInput = path.join(mediaDir, `${'a'.repeat(249)}.mp4`);
    fs.writeFileSync(longInput, Buffer.alloc(4096));
    const longResult = await handlers.get('transcode')(trustedEvent(), { input: longInput, presetKey: 'web-720p' });
    assert.equal(longResult.ok, true, longResult.message);
    loadMain();
    await settleMain();
    assert.deepEqual(await handlers.get('reveal')(trustedEvent(), longResult.output), { ok: true });

    // 이름을 줄이지 않던 예전 버전이 남긴 기록과 결과도 그대로 알아본다.
    const provenanceFile = path.join(userData, 'compressor-path-provenance.json');
    const provenance = JSON.parse(fs.readFileSync(provenanceFile, 'utf8'));
    const oldResults = [];
    for (const [length, suffix] of [[241, '_압축_2'], [244, '_압축']]) {
      const input = path.join(mediaDir, `${'b'.repeat(length)}.mp4`);
      const output = path.join(mediaDir, `${'b'.repeat(length)}${suffix}.mp4`);
      for (const file of [input, output]) fs.writeFileSync(file, Buffer.alloc(1024));
      provenance.inputs.push(input);
      provenance.outputs.push({ input, output });
      oldResults.push(output);
    }
    fs.writeFileSync(provenanceFile, JSON.stringify(provenance));
    loadMain();
    await settleMain();
    for (const output of oldResults) {
      assert.deepEqual(await handlers.get('reveal')(trustedEvent(), output), { ok: true });
    }

    const craftedInput = path.join(mediaDir, 'crafted.mp4');
    const craftedOutput = path.join(mediaDir, 'crafted_압축.mp4');
    fs.writeFileSync(craftedInput, Buffer.alloc(128));
    fs.writeFileSync(craftedOutput, 'user-owned file, not app output');
    fs.writeFileSync(path.join(userData, 'compressor-jobs.json'), JSON.stringify({
      version: 1,
      items: [{
        path: craftedInput,
        state: '완료',
        info: null,
        pct: 100,
        output: craftedOutput,
        outMsg: '',
        warningMsg: '',
        errorInfo: null,
        presetKey: 'web-720p',
        inputOrigin: 'user',
        outputOrigin: 'app',
        updatedAt: 1,
      }],
    }));
    await handlers.get('presets')(trustedEvent());
    shellCalls.length = 0;
    const revealCraftedOutput = await handlers.get('reveal')(trustedEvent(), craftedOutput);
    const revealCraftedInput = await handlers.get('reveal-input')(trustedEvent(), craftedInput);
    assert.equal(revealCraftedOutput.ok, false);
    assert.equal(revealCraftedOutput.reason, 'not-produced');
    assert.equal(revealCraftedInput.ok, false);
    assert.equal(revealCraftedInput.reason, 'not-selected');
    assert.equal(shellCalls.length, 0);
  } finally {
    Module._load = originalLoad;
    childProcess.spawn = originalSpawn;
    if (originalResourcesPath) Object.defineProperty(process, 'resourcesPath', originalResourcesPath);
    else delete process.resourcesPath;
    for (const proc of probeProcesses) {
      if (!proc.killed) proc.kill();
    }
    fs.rmSync(userData, { recursive: true, force: true });
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(resourcesDir, { recursive: true, force: true });
  }
});
