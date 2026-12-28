'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

class ElementStub {
  constructor(tagName, ownerDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.attributes = new Map();
    this.listeners = new Map();
    this.className = '';
    this.textContent = '';
    this.innerHTML = '';
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.checked = false;
    this.tabIndex = 0;
    this.isConnected = true;
    this.onclick = null;
    const classes = new Set();
    this.classList = {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      contains: (name) => classes.has(name),
    };
    this._classes = classes;
  }

  appendChild(child) {
    this.children.push(child);
    return child;
  }

  append(...children) {
    for (const child of children) this.children.push(child);
  }

  remove() {
    this.isConnected = false;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }

  dispatch(type, event = {}) {
    const listeners = this.listeners.get(type) || [];
    for (const listener of listeners) {
      listener({ preventDefault() {}, target: this, ...event });
    }
  }

  click() {
    if (typeof this.onclick === 'function') this.onclick({ target: this });
    this.dispatch('click');
  }

  getBoundingClientRect() { return { top: 0, bottom: 100 }; }

  scrollIntoView() {}

  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
}

function createDocument() {
  const elementsBySelector = new Map();
  const documentListeners = new Map();
  const document = {
    activeElement: null,
    createElement(tagName) { return new ElementStub(tagName, document); },
    createElementNS(_ns, tagName) { return new ElementStub(tagName, document); },
    querySelector(selector) {
      if (!elementsBySelector.has(selector)) {
        elementsBySelector.set(selector, new ElementStub('div', document));
      }
      return elementsBySelector.get(selector);
    },
    addEventListener(type, listener) {
      if (!documentListeners.has(type)) documentListeners.set(type, []);
      documentListeners.get(type).push(listener);
    },
    dispatch(type, event = {}) {
      for (const listener of documentListeners.get(type) || []) listener({ preventDefault() {}, ...event });
    },
    _elementsBySelector: elementsBySelector,
  };
  document.body = new ElementStub('body', document);
  return document;
}

async function tick(times = 1) {
  for (let i = 0; i < times; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function boot(document, ssak, globals = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  const harnessed = `${source}\n;globalThis.__testApi = { runBatch, persistQueue, addFiles, getQueue: () => queue, isRunning: () => running };`;
  const context = vm.createContext({
    document,
    ssak,
    console,
    setTimeout,
    clearTimeout,
    setImmediate,
    Number,
    Math,
    Date,
    JSON,
    Promise,
    Array,
    Set,
    Map,
    String,
    Boolean,
    RegExp,
    Error,
    globalThis: globals,
  });

  vm.runInContext(harnessed, context, { filename: 'app.js' });
  await tick(5);
  const api = context.__testApi || vm.runInContext('globalThis.__testApi', context);
  assert.ok(api, 'test API was not exposed');
  return api;
}

test('renderer cancel during analysis stops before transcode and persistence truncation is surfaced', async () => {
  const document = createDocument();
  let probeReject = null;
  let probeStarted = false;
  let transcodeCalls = 0;
  let cancelCalls = 0;
  let saveJobsResult = { ok: true, droppedTotal: 0 };
  const savedPayloads = [];

  const ssak = {
    presets: async () => ({
      presets: [{ key: 'web-720p', label: 'Web', description: 'test' }],
      encoder: 'libopenh264',
      encoderDetecting: false,
      ready: true,
      appVersion: '1.0.3',
      settings: { presetKey: 'web-720p' },
      persistedJobs: [{
        path: 'G:\\media\\restored.mp4',
        state: '대기',
        info: null,
        pct: 0,
        output: null,
        outMsg: '',
        warningMsg: '',
        errorInfo: null,
        presetKey: 'web-720p',
        updatedAt: 1234567890,
      }],
      updatePrefs: { auto_check_enabled: true, snooze_until: null, skipped_version: null },
    }),
    probe: async () => {
      probeStarted = true;
      return await new Promise((_resolve, reject) => { probeReject = reject; });
    },
    assessFit: async () => ({ isTargetPreset: false, feasible: true, tight: false, alreadyUnderTarget: false, warning: null, infoNote: null }),
    transcode: async () => { transcodeCalls++; return { ok: true }; },
    cancel: async () => { cancelCalls++; return { ok: true }; },
    setBatchRunning: async () => {},
    saveJobs: async (items) => { savedPayloads.push(items); return saveJobsResult; },
    saveSettings: async () => ({ ok: true }),
    reveal: async () => ({ ok: true }),
    revealInput: async () => ({ ok: true }),
    openExternal: () => {},
    checkUpdate: async () => ({ status: 'skipped' }),
    getUpdatePrefs: async () => ({}),
    setUpdateAutoCheck: async () => ({}),
    snoozeUpdateAlerts: async () => ({}),
    skipUpdateVersion: async () => ({}),
    selectFiles: async () => [],
    registerInputs: async (paths) => paths,
    selectOutputDir: async () => null,
    pathForFile: (file) => file?.path || null,
    onProgress: () => {},
    onEncoderReady: () => {},
    onUpdateCheckResult: () => {},
  };

  const api = await boot(document, ssak);
  assert.equal(api.getQueue().length, 1);

  const runPromise = api.runBatch();
  await tick(5);
  assert.equal(api.isRunning(), true);
  assert.equal(probeStarted, true);

  const cancelBtn = document.querySelector('#cancelBtn');
  cancelBtn.click();
  await tick(3);
  const confirmModal = document.querySelector('#confirmModal');
  assert.equal(confirmModal.hidden, false);
  document.querySelector('#modalConfirmBtn').click();
  await tick(5);
  assert.equal(cancelCalls, 1);

  const err = new Error('aborted');
  err.code = 'ABORTED';
  err.cancelled = true;
  probeReject(err);
  await runPromise;

  const item = api.getQueue()[0];
  assert.equal(item.state, '대기');
  assert.equal(item.outMsg, '');
  assert.equal(transcodeCalls, 0);
  assert.equal(api.isRunning(), false);
  assert.match(document.querySelector('#summaryText').textContent, /압축 작업을 중단했어요/);
  assert.equal(document.querySelector('#actionHint').textContent.includes('남은 영상'), true);

  saveJobsResult = {
    ok: true,
    droppedTotal: 2,
    droppedCompleted: 2,
    droppedOther: 0,
    maxBytes: 1024 * 1024,
  };
  api.persistQueue();
  await new Promise((resolve) => setTimeout(resolve, 20)); // 안내는 setTimeout 0 뒤에 뜬다
  const summaryText = document.querySelector('#summaryText').textContent;
  assert.match(summaryText, /오래된 완료 기록 2건/);
  assert.match(summaryText, /작업 저장 한도/);
  assert.equal(document.querySelector('#summaryBanner').hidden, false);
  assert.ok(savedPayloads.length > 0);
  assert.equal(Number.isFinite(savedPayloads.at(-1)[0].updatedAt), true);
});

function finishedSetup({ transcode, info = { size: 1000, duration: 10, bitrate: 800 } }) {
  const document = createDocument();
  const saved = [];
  const ssak = {
    presets: async () => ({
      presets: [{ key: 'web-720p', label: '웹', place: '웹', value: '720p', description: '' }],
      encoder: 'libopenh264', ready: true, appVersion: '1.0.3', settings: { presetKey: 'web-720p' }, updatePrefs: {},
      persistedJobs: [{ path: 'G:\\media\\a.mp4', state: '대기' }, { path: 'G:\\media\\b.mp4', state: '대기' }],
    }),
    probe: async () => info,
    assessFit: async () => ({}),
    transcode,
    cancel: async () => ({ ok: true }),
    saveJobs: async (items) => { saved.push(JSON.parse(JSON.stringify(items))); return { ok: true, droppedTotal: 0 }; },
    onProgress: () => {},
  };
  return { document, ssak, saved };
}

test('finished card keeps the real result size and shows the check-playback note', async () => {
  const { document, ssak, saved } = finishedSetup({
    transcode: async () => ({ ok: true, output: 'G:\\media\\a_압축.mp4', outSize: 250, inputSize: 1000, integrityWarning: '결과를 재생해 확인해 주세요.' }),
  });
  const api = await boot(document, ssak);
  await api.runBatch();
  const [item] = api.getQueue();
  assert.equal(item.state, '완료');
  assert.equal(item.refs.noteSlot.hidden, false);
  assert.match(item.refs.noteSlot.textContent, /재생해 확인/);
  assert.equal(item.refs.sizes.hidden, false);
  assert.equal(item.refs.sizes.children.at(-1).textContent, '75% 줄었어요');
  assert.equal(item.refs.errSlot.hidden, true);
  assert.equal(saved.at(-1)[0].outSize, 250);
  assert.match(document.querySelector('#summaryText').textContent, /2개는 카드의 안내를 읽고/);
});

test('first screen selects the first preset and waits for files before enabling start', async () => {
  const { document, ssak } = finishedSetup({ transcode: async () => ({ ok: true }) });
  const base = await ssak.presets();
  ssak.presets = async () => ({ ...base, persistedJobs: [], settings: {} });
  await boot(document, ssak);
  assert.equal(document.querySelector('#go').disabled, true);
  const tiles = document.querySelector('#presetTiles').children;
  assert.equal(tiles.length, 1);
  assert.equal(tiles[0].children[0].checked, true);
  assert.equal(document.querySelector('#dropTitle').textContent, '동영상을 여기로\n끌어다 놓으세요');
  assert.match(document.querySelector('#actionHint').textContent, /_압축/);
});

test('dropping files adds the allowed ones and tells the user how many were refused', async () => {
  const { document, ssak } = finishedSetup({ transcode: async () => ({ ok: true }) });
  const base = await ssak.presets();
  ssak.presets = async () => ({ ...base, persistedJobs: [] });
  ssak.pathForFile = (file) => file?.path || null;
  ssak.registerInputs = async (paths) => paths.filter((p) => p.endsWith('.mp4'));
  const api = await boot(document, ssak);

  document.dispatch('drop', {
    dataTransfer: { files: [{ path: 'G:\\media\\a.mp4' }, { path: 'G:\\media\\note.txt' }] },
  });
  await tick(5);
  assert.equal(api.getQueue().length, 1);
  assert.equal(api.getQueue()[0].path, 'G:\\media\\a.mp4');
  assert.match(document.querySelector('#summaryText').textContent, /1개는 열 수 있는 동영상이 아니라서/);
});

test('long Korean file names stay whole in the card and in the result path', async () => {
  const { document, ssak } = finishedSetup({
    transcode: async (args) => ({ ok: true, output: args.input.replace(/\.mp4$/, '_압축.mp4'), outSize: 500, inputSize: 1000 }),
  });
  const base = await ssak.presets();
  ssak.presets = async () => ({ ...base, persistedJobs: [] });
  const api = await boot(document, ssak);

  const longName = '아주 긴 한글 파일 이름 ' + '가나다라마바사아자차카타파하'.repeat(4) + ' 최종본.mp4';
  const longPath = `G:\\media\\${longName}`;
  api.addFiles([longPath]);
  await tick(5);
  const [item] = api.getQueue();
  assert.equal(item.path, longPath);
  assert.equal(item.el.attributes.get('aria-label'), longName);

  await api.runBatch();
  assert.equal(item.state, '완료');
  assert.equal(item.output, longPath.replace(/\.mp4$/, '_압축.mp4'));
  assert.equal(item.refs.sizes.hidden, false);
});

test('truncated source shows the measured lengths and stays retryable', async () => {
  const { document, ssak } = finishedSetup({
    transcode: async () => ({ ok: false, code: 'INPUT_TRUNCATED', message: '원본 손상', expected: 10, actual: 4 }),
  });
  const api = await boot(document, ssak);
  await api.runBatch();
  const [item] = api.getQueue();
  assert.equal(item.state, '실패');
  assert.equal(item.refs.badge.textContent, '잘린 원본');
  assert.equal(item.refs.retryBtn.hidden, false);
  assert.equal(item.refs.sizes.hidden, true);
  const cut = item.refs.errSlot.children.find((el) => el.className === 'cut');
  assert.deepEqual(cut.children[1].children.map((el) => el.textContent), ['읽힌 부분 4.0초', '없는 부분 6.0초']);
});

test('a source removed after it was added is reported as missing', async () => {
  const { document, ssak } = finishedSetup({
    transcode: async () => ({ ok: false, message: "Error invoking remote method 'transcode': Error: 입력 파일을 찾을 수 없습니다" }),
  });
  const api = await boot(document, ssak);
  await api.runBatch();
  const [item] = api.getQueue();
  assert.equal(item.state, '실패');
  assert.equal(item.errorInfo.title, '원본 영상 파일을 찾을 수 없어요');
  assert.match(item.errorInfo.cause, /이동하거나 삭제/);
  assert.match(item.errorInfo.next, /다시 추가/);
});

test('probe failures explain missing files, unreadable files and corrupt videos instead of blaming the codec', async () => {
  const cases = [
    {
      probeError: '입력 파일을 찾을 수 없습니다',
      title: '원본 영상 파일을 찾을 수 없어요',
      next: /다시 추가/,
    },
    {
      probeError: "EACCES: permission denied, open 'G:\\\\media\\\\a.mp4'",
      title: '원본 영상 파일을 읽을 권한이 없어요',
      next: /복사/,
    },
    {
      probeError: 'G:\\media\\a.mp4: Invalid data found when processing input',
      title: '손상된 영상 파일이라 압축하지 못했어요',
      next: /정상 재생/,
    },
    {
      probeError: 'ffprobe.exe를 찾을 수 없습니다 (resources/bin)',
      title: '압축에 필요한 프로그램을 찾지 못했어요',
      next: /다시 설치/,
    },
  ];
  for (const { probeError, title, next } of cases) {
    const { document, ssak } = finishedSetup({ transcode: async () => ({ ok: true }) });
    ssak.probe = async () => { throw new Error(probeError); };
    const api = await boot(document, ssak);
    await api.runBatch();
    const [item] = api.getQueue();
    assert.equal(item.state, '실패');
    assert.equal(item.errorInfo.title, title, probeError);
    assert.match(item.errorInfo.next, next, probeError);
  }
});

test('disk full and missing encoder binaries are reported as such, not as a missing source', async () => {
  const full = finishedSetup({
    transcode: async () => ({ ok: false, message: "ENOSPC: no space left on device, write 'G:\\\\media\\\\.ssak_tmp_1.mp4'" }),
  });
  const fullApi = await boot(full.document, full.ssak);
  await fullApi.runBatch();
  assert.equal(fullApi.getQueue()[0].errorInfo.title, '저장 공간이 부족해 압축을 마치지 못했어요');

  const missingBin = finishedSetup({
    transcode: async () => ({ ok: false, code: 'ENOENT', message: 'spawn C:\\app\\ffmpeg.exe ENOENT' }),
  });
  const binApi = await boot(missingBin.document, missingBin.ssak);
  await binApi.runBatch();
  assert.equal(binApi.getQueue()[0].errorInfo.title, '압축에 필요한 프로그램을 찾지 못했어요');
});

test('saving only the sound of a silent video says there is no sound', async () => {
  const silent = finishedSetup({
    transcode: async () => ({
      ok: false,
      code: 'FFMPEG_FAILED',
      phase: 'output',
      message: 'ffmpeg exited 234\n[out#0/mp3 @ 0x1] Output file does not contain any stream\nError opening output files: Invalid argument',
    }),
  });
  const api = await boot(silent.document, silent.ssak);
  await api.runBatch();
  assert.equal(api.getQueue()[0].errorInfo.title, '이 영상에는 소리가 없어요');
});

test('failed card and settings offer to report without handing over anything', async () => {
  const { document, ssak } = finishedSetup({ transcode: async () => ({ ok: false, message: 'boom G:\\media\\a.mp4' }) });
  const calls = [];
  ssak.sendReport = async (...args) => { calls.push(args); return 'copied'; };
  const api = await boot(document, ssak);
  await api.runBatch();
  const [item] = api.getQueue();
  const button = item.refs.errSlot.children.at(-1);
  assert.equal(button.hidden, false);
  assert.equal(button.children[0].textContent, '문제 보내기');
  button.dispatch('click', { detail: 1 });
  button.dispatch('click', { detail: 2 });
  await tick(3);
  assert.equal(JSON.stringify(calls), '[[]]');
  assert.match(document.querySelector('#summaryText').textContent, /브라우저를 열지 못했어요/);
  document.querySelector('#reportBtn').dispatch('click', { detail: 1 });
  await tick(3);
  assert.equal(JSON.stringify(calls), '[[],[]]');
  assert.match(document.querySelector('#reportStatus').textContent, /붙여 넣어/);
});

test('clearing the list asks first and Escape keeps it', async () => {
  const { document, ssak } = finishedSetup({ transcode: async () => ({ ok: true }) });
  const api = await boot(document, ssak);
  const modal = document.querySelector('#confirmModal');
  modal.hidden = true;
  document.querySelector('#clearBtn').click();
  assert.equal(modal.hidden, false);
  assert.equal(document.activeElement, document.querySelector('#modalStayBtn'));
  modal.click();
  assert.equal(modal.hidden, false);
  document.dispatch('keydown', { key: 'Escape' });
  await tick(2);
  assert.equal(modal.hidden, true);
  assert.equal(api.getQueue().length, 2);
  document.querySelector('#clearBtn').click();
  document.querySelector('#modalConfirmBtn').click();
  await tick(2);
  assert.equal(api.getQueue().length, 0);
});

test('a fast second click does not remove the next file or open duplicate external pages', async () => {
  const { document, ssak } = finishedSetup({ transcode: async () => ({ ok: true }) });
  const opened = [];
  ssak.openExternal = (url) => { opened.push(url); };
  const api = await boot(document, ssak);
  const [first, second] = api.getQueue();

  first.refs.removeBtn.click();
  const afterFirstRemove = api.getQueue().length;
  second.refs.removeBtn.dispatch('click', { detail: 2 });
  assert.equal(api.getQueue().length, afterFirstRemove);
  second.refs.removeBtn.dispatch('click', { detail: 1 });
  assert.equal(api.getQueue().length, afterFirstRemove - 1);

  for (const selector of ['#downloadUpdateBtn', '#openReleaseBtn', '#adbar']) {
    const el = document.querySelector(selector);
    el.dispatch('click', { detail: 1 });
    el.dispatch('click', { detail: 2 });
  }
  assert.equal(opened.length, 3);
});

test('a fast double click on the drop area opens only one picker', async () => {
  const { document, ssak } = finishedSetup({ transcode: async () => ({ ok: true }) });
  let pickerCalls = 0;
  let releasePicker;
  ssak.selectFiles = () => {
    pickerCalls++;
    return new Promise((resolve) => { releasePicker = resolve; });
  };
  await boot(document, ssak);
  const drop = document.querySelector('#drop');
  drop.click();
  drop.click();
  await tick(2);
  assert.equal(pickerCalls, 1);
  releasePicker([]);
  await tick(2);
  drop.click();
  await tick(2);
  assert.equal(pickerCalls, 2);
});

test('the second click after a dialog closes is swallowed before it reaches the page', async () => {
  const { document, ssak } = finishedSetup({ transcode: async () => ({ ok: true }) });
  await boot(document, ssak);
  document.querySelector('#settingsBtn').click();
  document.querySelector('#closeSettingsBtn').click();

  let prevented = false;
  let stopped = false;
  document.dispatch('click', {
    detail: 2,
    preventDefault() { prevented = true; },
    stopImmediatePropagation() { stopped = true; },
  });
  assert.equal(prevented, true);
  assert.equal(stopped, true);

  prevented = false;
  stopped = false;
  document.dispatch('click', {
    detail: 1,
    preventDefault() { prevented = true; },
    stopImmediatePropagation() { stopped = true; },
  });
  assert.equal(prevented, false);
  assert.equal(stopped, false);
});

test('a fast second click on folder buttons does not open duplicate explorer windows', async () => {
  const { document, ssak } = finishedSetup({
    transcode: async () => ({ ok: true, output: 'G:\\media\\a_압축.mp4', outSize: 250, inputSize: 1000 }),
  });
  let revealCalls = 0;
  let revealInputCalls = 0;
  ssak.reveal = async () => { revealCalls++; return { ok: false, message: '결과 파일을 찾을 수 없어요.' }; };
  ssak.revealInput = async () => { revealInputCalls++; return { ok: true }; };
  const api = await boot(document, ssak);
  await api.runBatch();
  const [item] = api.getQueue();

  item.refs.revealBtn.dispatch('click', { detail: 1 });
  await tick(2);
  item.refs.revealBtn.dispatch('click', { detail: 2 });
  await tick(2);
  assert.equal(revealCalls, 1);

  const openInputBtn = item.refs.noteSlot.children.find((el) => el.tagName === 'BUTTON' && el.className === 'btn');
  assert.ok(openInputBtn);
  openInputBtn.dispatch('click', { detail: 1 });
  openInputBtn.dispatch('click', { detail: 2 });
  await tick(2);
  assert.equal(revealInputCalls, 1);
});

test('screen bundles its own font, icons and licence and asks nothing from outside', () => {
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /https?:|\/\/fonts|@import/);
  for (const [, file] of html.matchAll(/(?:src="|url\()(assets\/[^")]+)/g)) assert.ok(fs.existsSync(path.join(root, file)), file);
  assert.match(html, /PretendardVariable\.woff2/);
  assert.match(fs.readFileSync(path.join(root, 'LICENSES', 'Pretendard-OFL.txt'), 'utf8'), /SIL OPEN FONT LICENSE/i);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const buildConfig = require('../electron-builder.cjs');
  const appInfo = require('../electron/app-info.json');
  // 설치 ID 와 설정 폴더 이름이 바뀌면 기존 사용자의 설치와 설정이 끊긴다.
  assert.equal(buildConfig.appId, 'com.ssakkimchi.compressor');
  assert.equal(appInfo.appId, buildConfig.appId);
  assert.equal(pkg.name, 'ssakssak-video-compressor');
  assert.equal(buildConfig.nsis.shortcutName, '싹싹압축기');
  assert.equal(buildConfig.productName, '싹싹압축기');
  // 실행 파일 이름도 화면과 같은 이름을 쓴다. 옛 이름은 기본 제거기가 정리한다.
  assert.equal(buildConfig.win.executableName, '싹싹압축기');
  assert.match(html, /<title>싹싹압축기<\/title>/);
  for (const file of [buildConfig.win.icon, buildConfig.nsis.installerSidebar, buildConfig.nsis.installerHeader]) assert.ok(fs.existsSync(path.join(root, file)), file);
});

test('installer stays current-user only and cleans legacy shortcuts through build/installer.nsh', () => {
  const root = path.join(__dirname, '..');
  const buildConfig = require('../electron-builder.cjs');
  assert.equal(buildConfig.nsis.oneClick, false);
  assert.equal(buildConfig.nsis.perMachine, false);
  assert.equal(buildConfig.nsis.allowElevation, false);
  assert.equal(buildConfig.nsis.allowToChangeInstallationDirectory, false);
  assert.equal(buildConfig.nsis.include, undefined);
  assert.equal(buildConfig.afterPack, 'scripts/build-hooks.js');
  assert.equal(buildConfig.afterSign, 'scripts/build-hooks.js');
  const nsh = fs.readFileSync(path.join(root, 'build', 'installer.nsh'), 'utf8');
  const guard = fs.readFileSync(path.join(root, 'build', 'safe-install-guard.nsh'), 'utf8');
  const hooksText = fs.readFileSync(path.join(root, 'scripts', 'build-hooks.js'), 'utf8');
  assert.match(nsh, /!macro customInstallMode\s+StrCpy \$isForceCurrentInstall "1"\s+!macroend/);
  assert.match(nsh, /!macro customInit[\s\S]*ReadRegStr \$0 HKLM "\$\{UNINSTALL_REGISTRY_KEY\}" UninstallString[\s\S]*예전에 모든 사용자용으로 설치한 싹싹압축기가 있어요[\s\S]*SetErrorLevel \$\{SSAK_EXIT_PER_MACHINE\}[\s\S]*Quit[\s\S]*\$\{isForAllUsers\}[\s\S]*이 앱은 지금 사용자용으로만 설치할 수 있어요[\s\S]*SetErrorLevel \$\{SSAK_EXIT_PER_MACHINE\}[\s\S]*Quit[\s\S]*\$installMode == "all"[\s\S]*!insertmacro setInstallModePerUser\s+\$\{EndIf\}\s+!macroend/);
  assert.ok(nsh.includes('!include "${__FILEDIR__}\\safe-install-guard.nsh"'));
  const customInit = nsh.match(/!macro customInit[\s\S]*?!macroend/)[0];
  assert.equal(customInit.includes('SSAK_PREPARE_INSTALL'), false, '전환 준비는 설치 확정 전 .onInit 에서 하지 않는다');
  assert.match(guard, /!macro customCheckAppRunning\s+!insertmacro IS_POWERSHELL_AVAILABLE\s+!insertmacro _CHECK_APP_RUNNING\s+!ifndef BUILD_UNINSTALLER\s+!insertmacro SSAK_PREPARE_INSTALL/);
  assert.match(guard, /ReadRegStr \$0 HKCU "\$\{UNINSTALL_REGISTRY_KEY\}" UninstallString/);
  assert.match(guard, /SetErrorLevel 87\s+Quit/);
  assert.match(guard, /!macro customRemoveFiles\s+!insertmacro SSAK_RUN_FILE_GUARD RemoveOwned/);
  assert.match(guard, /!macro customRemoveFiles[\s\S]*!insertmacro SSAK_DELETE_OWN_UNINSTALLER/);
  assert.ok(guard.includes('-ExecutionPolicy Bypass'));
  assert.match(hooksText, /files\.push\(\{ path: 'install-complete\.txt', sha256: marker \}\)/);
  assert.match(hooksText, /files\.push\(\{ path: 'uninstallerIcon\.ico', sha256: await digestFile\(INSTALLER_ICON\) \}\)/);
  assert.match(hooksText, /process\.env\.SSAK_NSIS_OWNED_FILES = filename/);
  // UAC 로 올라간 실행만 옛 제거기를 부르기 전에 막는다: 토큰 TokenElevationType(18) 값 2. 못 읽으면 관리자일 때만. 토큰 핸들은 닫는다.
  const elev = nsh.match(/!macro SSAK_BLOCK_UAC_ELEVATED EXIT_CODE[\s\S]*?!macroend/)[0];
  assert.match(elev, /OpenProcessToken\(p r2, i 8, \*p \.r3\)/);
  assert.match(elev, /GetTokenInformation\(p r3, i 18, \*i \.r5, i 4,/);
  assert.match(elev, /CloseHandle\(p r3\)/);
  assert.match(elev, /\$5 == "0"\s+\$\{AndIf\} \$\{UAC_IsAdmin\}\s+StrCpy \$5 "2"/);
  assert.match(elev, /\$\{If\} \$5 == "2"[\s\S]*관리자 권한 없이 설치해 주세요\. 설치 파일을 그냥 두 번 누르면 돼요\.[\s\S]*SetErrorLevel \$\{EXIT_CODE\}[\s\S]*Quit/);
  assert.equal(nsh.replace(elev, '').includes('UAC_IsAdmin'), false);
  assert.match(nsh, /!macro customInit\s+!insertmacro SSAK_BLOCK_UAC_ELEVATED \$\{SSAK_EXIT_PER_MACHINE\}\s[\s\S]*ReadRegStr \$0 HKLM/);
  assert.doesNotMatch(nsh, /HKLM "\$\{INSTALL_REGISTRY_KEY\}" InstallLocation/);
  assert.match(nsh, /싹싹김치 비디오 압축기\.exe/);
  assert.match(nsh, /싹싹김치 비디오 압축기\.lnk|SSAK_LEGACY_SHORTCUT_NAME/);
  // 옛 실행 파일·제거 파일은 제품 이름이 우리 앱일 때만 지우고, 제거기는 포장 목록의 파일만 지운다.
  assert.match(nsh, /!macro SSAK_READ_PRODUCT_NAME FILE[\s\S]*ProductName[\s\S]*!macro SSAK_DELETE_OLD_EXE_IF_OURS_IMPL FILE STRICT[\s\S]*\$R9 == "\$\{SSAK_PRODUCT_NAME\}"[\s\S]*\$R9 == "\$\{SSAK_LEGACY_PRODUCT_NAME\}"/);
  assert.match(nsh, /!macro SSAK_DELETE_OLD_EXE_FOR_INSTALL FILE\s+!insertmacro SSAK_DELETE_OLD_EXE_IF_OURS_IMPL "\$\{FILE\}" "1"/);
  assert.doesNotMatch(nsh, /^\s*Delete "\$INSTDIR\\\$\{SSAK_LEGACY_EXE_NAME\}"\s*$/m);
  assert.doesNotMatch(nsh, /^\s*Delete "\$INSTDIR\\\$\{SSAK_LEGACY_UNINSTALL_NAME\}"\s*$/m);
  assert.doesNotMatch(nsh, /customCheckAppRunning|RMDir \/r/);
  assert.ok(hooksText.includes('afterSign') && hooksText.includes('afterPack'));
  const templatePath = path.join(root, 'node_modules/app-builder-lib/templates/nsis/uninstaller.nsh');
  if (fs.existsSync(templatePath)) {
    const template = fs.readFileSync(templatePath, 'utf8');
    assert.match(template, /!ifmacrodef customRemoveFiles\s+!insertmacro customRemoveFiles\s+!else[\s\S]*RMDir \/r \$INSTDIR\s+!endif/);
  }
});

test('installer packages only the FFmpeg binaries and licence it needs', () => {
  const root = path.join(__dirname, '..');
  const buildConfig = require('../electron-builder.cjs');
  const bin = buildConfig.extraResources.find((entry) => entry && entry.from === 'resources/bin');
  assert.ok(bin);
  assert.deepEqual(bin.filter, ['ffmpeg.exe', 'ffprobe.exe', 'LICENSE.txt']);
  assert.equal(bin.filter.includes('ffmpeg-provenance.json'), false);
});

test('permission failures are explained at the step where they happened', async () => {
  const probeCase = finishedSetup({ transcode: async () => ({ ok: true }) });
  probeCase.ssak.probe = async () => {
    throw new Error("Error invoking remote method 'probe': Error: 입력 파일을 읽을 권한이 없습니다 (EACCES)");
  };
  const probeApi = await boot(probeCase.document, probeCase.ssak);
  await probeApi.runBatch();
  assert.equal(probeApi.getQueue()[0].errorInfo.title, '원본 영상 파일을 읽을 권한이 없어요');

  const inputCase = finishedSetup({
    transcode: async () => ({ ok: false, code: 'EACCES', phase: 'input', message: '입력 파일을 읽을 권한이 없습니다 (EACCES)' }),
  });
  const inputApi = await boot(inputCase.document, inputCase.ssak);
  await inputApi.runBatch();
  assert.equal(inputApi.getQueue()[0].errorInfo.title, '원본 영상 파일을 읽을 권한이 없어요');

  const outputCase = finishedSetup({
    transcode: async () => ({ ok: false, code: 'FFMPEG_FAILED', phase: 'output', message: 'ffmpeg exited 1\nError opening output file G:\\media\\.ssak_tmp_1_x.mp4: Permission denied' }),
  });
  const outputApi = await boot(outputCase.document, outputCase.ssak);
  await outputApi.runBatch();
  assert.equal(outputApi.getQueue()[0].errorInfo.title, '출력 폴더에 저장할 권한이 없어요');

  const missingOut = finishedSetup({
    transcode: async () => ({ ok: false, code: 'ENOENT', phase: 'output', message: '출력 폴더를 찾을 수 없습니다' }),
  });
  const missingOutApi = await boot(missingOut.document, missingOut.ssak);
  await missingOutApi.runBatch();
  assert.equal(missingOutApi.getQueue()[0].errorInfo.title, '출력 폴더를 찾을 수 없어요');
});

test('unknown duration shows indeterminate progress and save/verify stages get their own state', async () => {
  let progress = null;
  let releaseTranscode = null;
  const document = createDocument();
  const ssak = {
    presets: async () => ({
      presets: [{ key: 'web-720p', label: '웹', place: '웹', value: '720p', description: '' }],
      encoder: 'libopenh264', ready: true, appVersion: '1.0.5', settings: { presetKey: 'web-720p' }, updatePrefs: {}, persistedJobs: [],
    }),
    probe: async () => ({ size: 1000, duration: 0, bitrate: 0 }),
    assessFit: async () => ({}),
    transcode: () => new Promise((resolve) => { releaseTranscode = resolve; }),
    cancel: async () => ({ ok: true }),
    saveJobs: async () => ({ ok: true, droppedTotal: 0 }),
    onProgress: (fn) => { progress = fn; },
  };
  const api = await boot(document, ssak);
  api.addFiles(['G:\\media\\slow.mp4']);
  await tick(4);
  const [item] = api.getQueue();
  assert.equal(item.info.duration, 0);
  const batch = api.runBatch();
  await tick(3);
  progress({ stage: 'measure', ratio: null });
  assert.equal(item.pct, null);
  assert.equal(item.refs.badge.textContent, '길이 재는 중');
  assert.equal(item.refs.bar.classList.contains('indeterminate'), true);
  progress({ stage: 'primary', ratio: null, seconds: 1 });
  assert.equal(item.refs.badge.textContent, '압축 중');
  assert.equal(item.refs.bar.classList.contains('indeterminate'), true);
  progress({ stage: 'verify', ratio: null });
  assert.equal(item.refs.badge.textContent, '확인 중');
  assert.match(item.refs.fmeta.children.at(-1).textContent, /확인하고 있어요/);
  progress({ stage: 'save', ratio: null });
  assert.equal(item.refs.badge.textContent, '저장 중');
  assert.match(item.refs.fmeta.children.at(-1).textContent, /저장하고 있어요/);
  releaseTranscode({ ok: true, output: 'G:\\media\\slow_압축.mp4', outSize: 500, inputSize: 1000 });
  await batch;
});

test('progress bar position and percentage text use the same value without a CSS lag', async () => {
  let progress = null;
  let releaseTranscode = null;
  const document = createDocument();
  const ssak = {
    presets: async () => ({
      presets: [{ key: 'web-720p', label: '웹', place: '웹', value: '720p', description: '' }],
      encoder: 'libopenh264', ready: true, appVersion: '1.0.5', settings: { presetKey: 'web-720p' }, updatePrefs: {}, persistedJobs: [],
    }),
    probe: async () => ({ size: 1000, duration: 10, bitrate: 800 }),
    assessFit: async () => ({}),
    transcode: () => new Promise((resolve) => { releaseTranscode = resolve; }),
    cancel: async () => ({ ok: true }),
    saveJobs: async () => ({ ok: true, droppedTotal: 0 }),
    onProgress: (fn) => { progress = fn; },
  };
  const api = await boot(document, ssak);
  api.addFiles(['G:\\media\\movie.mp4']);
  await tick(4);
  const [item] = api.getQueue();
  const batch = api.runBatch();
  await tick(3);
  progress({ stage: 'primary', ratio: 0.42 });
  assert.equal(item.refs.badge.textContent, '압축 중 42%');
  assert.equal(item.refs.barFill.style.transform, 'translateX(-58%)');
  assert.equal(item.refs.bar.getAttribute('aria-valuenow'), '42');
  releaseTranscode({ ok: true, output: 'G:\\media\\movie_압축.mp4', outSize: 500, inputSize: 1000 });
  await batch;

  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.doesNotMatch(html, /\.bar i \{[^}]*transition/);
  assert.match(html, /\.bar\.indeterminate i/);
});

test('a new file runs without the old failed ones, and the remaining count matches what runs', async () => {
  const ran = [];
  const { document, ssak } = finishedSetup({
    transcode: async ({ input }) => {
      ran.push(input);
      return { ok: true, output: `${input}_압축.mp4`, outSize: 500, inputSize: 1000 };
    },
  });
  const base = await ssak.presets();
  ssak.presets = async () => ({ ...base, persistedJobs: [
    { path: 'G:\\media\\old.mp4', state: '실패' },
    { path: 'G:\\media\\stopped.mp4', state: '취소' },
    { path: 'G:\\media\\new.mp4', state: '대기' },
  ] });
  const api = await boot(document, ssak);
  const hint = document.querySelector('#actionHint');
  assert.match(hint.textContent, /남은 영상 2개/);
  await api.runBatch();
  assert.deepEqual(ran, ['G:\\media\\stopped.mp4', 'G:\\media\\new.mp4']);
  assert.match(hint.textContent, /누르면 1개를 다시 압축해요/);
  await api.runBatch();
  assert.equal(ran[2], 'G:\\media\\old.mp4');
});

test('a finished update is announced on the first screen, not inside the closed settings', async () => {
  const { document, ssak } = finishedSetup({ transcode: async () => ({ ok: true }) });
  let notify = null;
  ssak.onUpdateOutcome = (fn) => { notify = fn; };
  await boot(document, ssak);
  document.querySelector('#summaryBanner').hidden = true;
  notify({ kind: 'done', version: '1.0.7' });
  assert.equal(document.querySelector('#summaryBanner').hidden, false);
  assert.match(document.querySelector('#summaryText').textContent, /업데이트했어요. 지금 v1\.0\.7/);
});

test('finished files can all be run again for another preset, but not for the same one', async () => {
  const ran = [];
  const { document, ssak } = finishedSetup({
    transcode: async ({ input }) => {
      ran.push(input);
      return { ok: true, output: `${input}_압축.mp4`, outSize: 500, inputSize: 1000 };
    },
  });
  const base = await ssak.presets();
  const now = base.settings?.presetKey || base.presets[0].key;
  const presets = [...base.presets, { key: 'other', label: 'Other', description: 'x' }];
  ssak.presets = async () => ({ ...base, presets, persistedJobs: [
    { path: 'G:\\media\\a.mp4', state: '완료', presetKey: 'other' },
    { path: 'G:\\media\\b.mp4', state: '완료', presetKey: now },
  ] });
  const api = await boot(document, ssak);
  const go = document.querySelector('#go');
  assert.equal(go.disabled, false);
  assert.equal(go.textContent, '모두 다시 압축');
  assert.match(document.querySelector('#actionHint').textContent, /끝난 영상 1개를 이 용도로/);
  await api.runBatch();
  assert.deepEqual(ran, ['G:\\media\\a.mp4']);
  assert.equal(go.disabled, true);
  assert.match(document.querySelector('#actionHint').textContent, /모두 끝났어요/);
  // 용도를 바꾸면 단추가 바로 켜진다.
  const other = document.querySelector('#presetTiles').children[1].children[0];
  other.checked = true;
  other.dispatch('change');
  assert.equal(go.disabled, false);
  assert.match(document.querySelector('#actionHint').textContent, /끝난 영상 2개를/);
});

test('after a cancel the hint points at the enabled start button for retrying', async () => {
  let calls = 0;
  const { document, ssak } = finishedSetup({
    transcode: async () => {
      calls++;
      return calls === 1
        ? { ok: false, cancelled: true, code: 'ABORTED', cleanupPending: false, cleanupRan: true }
        : { ok: true, output: 'G:\\media\\a_압축.mp4', outSize: 500, inputSize: 1000 };
    },
  });
  const base = await ssak.presets();
  ssak.presets = async () => ({ ...base, persistedJobs: [{ path: 'G:\\media\\a.mp4', state: '대기' }] });
  const api = await boot(document, ssak);
  await api.runBatch();
  const [item] = api.getQueue();
  assert.equal(item.state, '취소');
  const go = document.querySelector('#go');
  assert.equal(go.disabled, false);
  assert.equal(go.textContent, '압축 시작');
  const hint = document.querySelector('#actionHint').textContent;
  assert.match(hint, /압축 시작/);
  assert.doesNotMatch(hint, /카드에서 다시 시도할 영상을 골라/);
  go.click();
  await tick(8);
  assert.equal(calls, 2);
  assert.equal(item.state, '완료');
});

test('the automatic second pass is labelled as a second reduction', async () => {
  let progress = null;
  let releaseTranscode = null;
  const document = createDocument();
  const ssak = {
    presets: async () => ({
      presets: [{ key: 'kakao-300mb', label: '카톡', place: '카톡', value: '300MB', description: '' }],
      encoder: 'libopenh264', ready: true, appVersion: '1.0.5', settings: { presetKey: 'kakao-300mb' }, updatePrefs: {}, persistedJobs: [],
    }),
    probe: async () => ({ size: 1000, duration: 10, bitrate: 800 }),
    assessFit: async () => ({}),
    transcode: () => new Promise((resolve) => { releaseTranscode = resolve; }),
    cancel: async () => ({ ok: true }),
    saveJobs: async () => ({ ok: true, droppedTotal: 0 }),
    onProgress: (fn) => { progress = fn; },
  };
  const api = await boot(document, ssak);
  api.addFiles(['G:\\media\\movie.mp4']);
  await tick(4);
  const [item] = api.getQueue();
  const batch = api.runBatch();
  await tick(3);
  progress({ stage: 'retry', ratio: 0, message: '목표보다 커서 2번째로 더 줄이고 있어요' });
  assert.equal(item.refs.badge.textContent, '2번째로 더 줄이는 중 0%');
  assert.match(item.refs.fmeta.children.at(-1).textContent, /목표보다 커서 2번째로 더 줄이고 있어요/);
  assert.equal(item.refs.barFill.style.transform, 'translateX(-100%)');
  progress({ stage: 'retry', ratio: 0.4 });
  assert.equal(item.refs.badge.textContent, '2번째로 더 줄이는 중 40%');
  assert.equal(item.refs.barFill.style.transform, 'translateX(-60%)');
  progress({ stage: 'retry', ratio: 0.1, attempt: 3, message: '목표보다 커서 3번째로 더 줄이고 있어요' });
  assert.equal(item.refs.badge.textContent, '3번째로 더 줄이는 중 10%');
  assert.match(item.refs.fmeta.children.at(-1).textContent, /3번째로 더 줄이고 있어요/);
  releaseTranscode({ ok: true, output: 'G:\\media\\movie_압축.mp4', outSize: 500, inputSize: 1000, retried: true });
  await batch;
});

test('cancel banner reflects whether temp files were really cleaned up', async () => {
  const pending = finishedSetup({
    transcode: async () => ({ ok: false, cancelled: true, code: 'ABORTED', cleanupPending: true }),
  });
  const pendingApi = await boot(pending.document, pending.ssak);
  await pendingApi.runBatch();
  assert.equal(pendingApi.getQueue()[0].state, '취소');
  const pendingText = pending.document.querySelector('#summaryText').textContent;
  assert.match(pendingText, /다시 정리/);
  assert.doesNotMatch(pendingText, /임시 파일을 정리했어요/);

  const cleaned = finishedSetup({
    transcode: async () => ({ ok: false, cancelled: true, code: 'ABORTED', cleanupPending: false, cleanupRan: true }),
  });
  const cleanedApi = await boot(cleaned.document, cleaned.ssak);
  await cleanedApi.runBatch();
  assert.match(cleaned.document.querySelector('#summaryText').textContent, /임시 파일을 정리했어요/);

  const nothing = finishedSetup({
    transcode: async () => ({ ok: false, cancelled: true, code: 'ABORTED', cleanupPending: false, cleanupRan: false }),
  });
  const nothingApi = await boot(nothing.document, nothing.ssak);
  await nothingApi.runBatch();
  const nothingText = nothing.document.querySelector('#summaryText').textContent;
  assert.match(nothingText, /압축 작업을 중단했어요/);
  assert.doesNotMatch(nothingText, /임시 파일을 정리했어요/);
});

test('preset selection warns when settings cannot be saved', async () => {
  for (const saveSettings of [async () => ({ ok: false, reason: 'write_failed' }), async () => { throw new Error('denied'); }]) {
    const { document, ssak } = finishedSetup({ transcode: async () => ({ ok: true }) });
    ssak.presets = async () => ({
      presets: [
        { key: 'web-720p', label: '웹', place: '웹', value: '720p', description: '' },
        { key: 'kakao-300mb', label: '카톡', place: '카톡', value: '300MB', description: '' },
      ],
      encoder: 'libopenh264', ready: true, appVersion: '1.0.5', settings: { presetKey: 'web-720p' }, updatePrefs: {}, persistedJobs: [],
    });
    ssak.saveSettings = saveSettings;
    await boot(document, ssak);
    const input = document.querySelector('#presetTiles').children[1].children[0];
    input.checked = true;
    input.dispatch('change');
    await tick(3);
    assert.match(document.querySelector('#summaryText').textContent, /용도를 저장하지 못했어요/);
    assert.equal(document.querySelector('#summaryBanner').hidden, false);
  }
});

test('a missing source offers replacing the file instead of retrying the same failure', async () => {
  const { document, ssak } = finishedSetup({ transcode: async () => ({ ok: true }) });
  const base = await ssak.presets();
  ssak.presets = async () => ({ ...base, persistedJobs: [{ path: 'G:\\media\\gone.mp4', state: '대기' }] });
  ssak.probe = async (p) => {
    if (p.endsWith('gone.mp4')) throw new Error('입력 파일을 찾을 수 없습니다');
    return { size: 1000, duration: 10, bitrate: 800 };
  };
  let pickerCalls = 0;
  ssak.selectFiles = async () => { pickerCalls++; return ['G:\\media\\moved.mp4']; };
  const api = await boot(document, ssak);
  await api.runBatch();
  const [item] = api.getQueue();
  assert.equal(item.state, '실패');
  assert.equal(item.errorInfo.code, 'MISSING_INPUT');
  assert.equal(document.querySelector('#go').textContent, '파일 바꾸기');
  assert.doesNotMatch(document.querySelector('#actionHint').textContent, /남은 영상/);
  assert.equal(item.refs.retryLabel.textContent, '파일 바꾸기');

  document.querySelector('#go').click();
  await tick(5);
  assert.equal(pickerCalls, 1);
  assert.equal(item.path, 'G:\\media\\moved.mp4');
  assert.equal(item.state, '대기');
  assert.equal(item.info.duration, 10);
  assert.equal(document.querySelector('#go').textContent, '압축 시작');
});

// 120개를 넣고 분석을 손으로 하나씩 끝내 본다.
async function manyFiles() {
  const { document, ssak, saved } = finishedSetup({ transcode: async () => ({ ok: true, output: 'x', outSize: 1, inputSize: 2 }) });
  const running = new Map();
  const stats = { max: 0, started: [], saved, savedNow: [], stopped: [], events: {} };
  const initial = await ssak.presets();
  ssak.presets = async () => ({ ...initial, persistedJobs: [] });
  ssak.probe = (p) => new Promise((resolve, reject) => {
    running.set(p, { resolve: () => { running.delete(p); resolve({ size: 1000, duration: 10, bitrate: 800 }); }, reject: () => { running.delete(p); reject(new Error('aborted')); } });
    stats.started.push(p);
    stats.max = Math.max(stats.max, running.size);
  });
  ssak.cancelProbe = async (p) => { stats.stopped.push(p); running.get(p)?.reject(); };
  ssak.cancel = async () => { for (const job of [...running.values()]) job.reject(); };
  ssak.saveJobsNow = (items) => { stats.savedNow.push(JSON.parse(JSON.stringify(items))); return { ok: true }; };
  const api = await boot(document, ssak, { addEventListener: (type, fn) => { stats.events[type] = fn; } });
  const paths = Array.from({ length: 120 }, (_, i) => `G:\\media\\${i}.mp4`);
  api.addFiles(paths);
  return { document, api, running, stats, paths };
}

test('120 files are analysed four at a time and saved in batches', async () => {
  const { api, running, stats } = await manyFiles();
  assert.equal(running.size, 4);
  while (running.size) {
    running.values().next().value.resolve();
    await tick(3);
  }
  assert.equal(stats.max, 4);
  assert.equal(stats.started.length, 120);
  assert.ok(api.getQueue().every((q) => q.info?.duration === 10));
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.ok(stats.saved.length >= 1 && stats.saved.length <= 5, `저장 ${stats.saved.length}번`);
  assert.equal(stats.saved.at(-1).length, 120);
  assert.ok(stats.saved.at(-1).every((item) => item.info));
});

test('closing the window writes the changes that were still waiting to be saved', async () => {
  const { running, stats } = await manyFiles();
  running.get('G:\\media\\0.mp4').resolve();
  await tick(3);
  stats.events.pagehide();
  assert.equal(stats.savedNow.length, 1);
  assert.equal(stats.savedNow[0].length, 120);
  assert.equal(stats.savedNow[0][0].info.duration, 10);
  const before = stats.saved.length;
  stats.events.pagehide();
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(stats.savedNow.length, 1, '남은 것이 없으면 다시 쓰지 않는다');
  assert.equal(stats.saved.length, before);
});

test('files can be removed, cleared or cancelled while analysis is still running', async () => {
  const { document, api, running, stats, paths } = await manyFiles();
  const [first, , , , fifth] = api.getQueue();
  first.refs.removeBtn.click();
  fifth.refs.removeBtn.click();
  await tick(3);
  assert.deepEqual(stats.stopped, [paths[0]], '돌고 있던 분석만 멈춘다');
  assert.equal(stats.started.includes(paths[4]), false);
  assert.equal(running.size, 4);

  // 압축을 시작하면 첫 영상의 분석이 먼저 끝나야 한다. 그때 중단하면 기다리던 분석도 멈춘다.
  const batch = api.runBatch();
  document.querySelector('#cancelBtn').click();
  await tick(2);
  document.querySelector('#modalConfirmBtn').click();
  await batch;
  await tick(3);
  const started = stats.started.length;
  assert.equal(running.size, 0);
  assert.equal(api.isRunning(), false);
  assert.ok(api.getQueue().every((q) => q.state === '대기'));
  assert.ok(api.getQueue().every((q) => q.analysisStopped === true));
  assert.match(document.querySelector('#summaryText').textContent, /압축 작업을 중단했어요/);
  assert.doesNotMatch(document.querySelector('#summaryText').textContent, /임시 파일을 정리했어요/);
  await tick(5);
  assert.equal(stats.started.length, started);

  const again = await manyFiles();
  again.document.querySelector('#clearBtn').click();
  again.document.querySelector('#modalConfirmBtn').click();
  await tick(5);
  assert.equal(again.api.getQueue().length, 0);
  assert.equal(again.stats.started.length, 4);
  assert.equal(again.running.size, 0);
});

test('a file waiting in line is analysed first when its compression starts', async () => {
  const { api, running, stats, paths } = await manyFiles();
  const last = api.getQueue().at(-1);
  const batch = api.runBatch([last]);
  running.get(paths[0]).resolve();
  await tick(3);
  assert.equal(stats.started.at(-1), paths[119]);
  assert.ok(stats.max <= 4);
  running.get(paths[119]).resolve();
  await batch;
  assert.equal(last.state, '완료');
});
