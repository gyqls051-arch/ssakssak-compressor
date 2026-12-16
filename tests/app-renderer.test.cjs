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
    _elementsBySelector: elementsBySelector,
  };
  return document;
}

async function tick(times = 1) {
  for (let i = 0; i < times; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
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

  const source = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  const harnessed = `${source}\n;globalThis.__testApi = { runBatch, persistQueue, getQueue: () => queue, isRunning: () => running };`;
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
    globalThis: {},
  });

  vm.runInContext(harnessed, context, { filename: 'app.js' });
  await tick(5);
  const api = context.__testApi || vm.runInContext('globalThis.__testApi', context);
  assert.ok(api, 'test API was not exposed');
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
  assert.equal(item.state, '취소');
  assert.equal(item.outMsg, '압축이 중단되었어요');
  assert.equal(transcodeCalls, 0);
  assert.equal(api.isRunning(), false);

  saveJobsResult = {
    ok: true,
    droppedTotal: 2,
    droppedCompleted: 2,
    droppedOther: 0,
    maxBytes: 1024 * 1024,
  };
  api.persistQueue();
  await tick(5);
  const summaryText = document.querySelector('#summaryText').textContent;
  assert.match(summaryText, /오래된 완료 기록 2건/);
  assert.match(summaryText, /작업 저장 한도/);
  assert.equal(document.querySelector('#summaryBanner').hidden, false);
  assert.ok(savedPayloads.length > 0);
  assert.equal(Number.isFinite(savedPayloads.at(-1)[0].updatedAt), true);
});
