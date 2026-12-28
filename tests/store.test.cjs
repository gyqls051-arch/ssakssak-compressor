'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  sanitizeSettings,
  sanitizeJobsForSave,
  prepareJobsForSave,
  normalizeJobsFile,
  writeJsonFileAtomic,
  readJsonFile,
  MAX_STORE_BYTES,
} = require(path.join(__dirname, '..', 'electron', 'store.js'));

test('settings sanitization keeps valid preset and window bounds while dropping malformed values', () => {
  const displays = [{ x: 0, y: 0, width: 1920, height: 1040 }];
  const clean = sanitizeSettings({
    presetKey: 'discord-10mb',
    windowBounds: { x: 20, y: 30, width: 800, height: 700 },
    unexpected: 'dropped',
  }, displays);
  assert.deepEqual(clean, {
    presetKey: 'discord-10mb',
    windowBounds: { x: 20, y: 30, width: 800, height: 700 },
  });

  const offscreen = sanitizeSettings({
    presetKey: 123,
    windowBounds: { x: 5000, y: 5000, width: 800, height: 700 },
  }, displays);
  assert.equal(offscreen.presetKey, null);
  assert.equal(offscreen.windowBounds, null);
});

test('job persistence sanitizes renderer data and maps active states to interrupted on restart', () => {
  const input = [{
    path: 'G:\\media\\테스트 영상.mp4',
    state: '진행',
    pct: 44,
    info: { duration: 10, bitrate: 1000, size: 2000, videoBitrate: 900, audioBitrate: 100, extra: 'drop' },
    output: 'G:\\media\\테스트 영상_압축.mp4',
    outMsg: '압축 중',
    warningMsg: 'warn',
    errorInfo: { title: 't', cause: 'c', next: 'n', raw: 'r', extra: 'drop' },
    presetKey: 'kakao-300mb',
    inputOrigin: 'user',
    outputOrigin: 'app',
    updatedAt: 123,
    dom: 'must-not-survive',
  }];
  const saved = sanitizeJobsForSave(input);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].dom, undefined);
  assert.equal(saved[0].info.extra, undefined);
  assert.equal(saved[0].errorInfo.extra, undefined);
  assert.equal(saved[0].inputOrigin, undefined);
  assert.equal(saved[0].outputOrigin, undefined);

  const normalized = normalizeJobsFile({ version: 1, items: saved });
  assert.equal(normalized.items[0].state, '중단됨');
  assert.equal(normalized.items[0].pct, 0);
  assert.equal(normalized.items[0].outMsg, '앱 종료로 압축이 중단되었어요');

  const terminal = normalizeJobsFile({ version: 1, items: [{ ...saved[0], state: '완료' }] });
  assert.equal(terminal.items[0].state, '완료');

  const missing = normalizeJobsFile({ version: 1, items: [{
    path: 'G:\\media\\gone.mp4',
    state: '실패',
    info: { error: true },
    errorInfo: { title: '원본 영상 파일을 찾을 수 없어요', cause: 'c', next: 'n', raw: 'r', code: 'MISSING_INPUT' },
  }] });
  assert.equal(missing.items[0].errorInfo.code, 'MISSING_INPUT');
});

test('atomic JSON writes replace existing files and leave no temporary files behind', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-store-'));
  const file = path.join(dir, 'jobs.json');
  try {
    writeJsonFileAtomic(file, { version: 1, items: [] });
    writeJsonFileAtomic(file, { version: 1, items: [{ path: 'a.mp4' }] });
    assert.deepEqual(readJsonFile(file), { version: 1, items: [{ path: 'a.mp4' }] });
    assert.equal(fs.readdirSync(dir).filter((name) => name.includes('.tmp')).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeStoreItems(count, rawLen = 0, pathLen = 0) {
  const pad = pathLen ? `${'very-long-folder-'.repeat(Math.ceil(pathLen / 18)).slice(0, pathLen)}\\` : '';
  return Array.from({ length: count }, (_, i) => ({
    path: `G:\\media\\${pad}video-${String(i).padStart(3, '0')}.mp4`,
    state: '완료',
    info: { duration: 10, bitrate: 1000, size: 2000, videoBitrate: 900, audioBitrate: 100 },
    pct: 100,
    output: `G:\\media\\${pad}video-${String(i).padStart(3, '0')}_압축.mp4`,
    outMsg: '1.0 MB 저장됨',
    warningMsg: '',
    errorInfo: rawLen ? { title: 't', cause: 'c', next: 'n', raw: 'x'.repeat(rawLen) } : null,
    presetKey: 'kakao-300mb',
    updatedAt: i + 1,
  }));
}

test('queue persistence keeps the 101st simple item instead of applying the old 100-item slice', () => {
  const saved = sanitizeJobsForSave(makeStoreItems(101));
  assert.equal(saved.length, 101);
  assert.match(saved[100].path, /video-100\.mp4$/);
});

test('oversized queue persistence stays readable and evicts oldest completed items before active work', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-store-large-'));
  try {
    const waiting = [0, 1].map((i) => ({
      path: `G:\\media\\waiting-${i}.mp4`,
      state: '대기',
      pct: 0,
      output: null,
      outMsg: '',
      warningMsg: '',
      errorInfo: null,
      presetKey: 'kakao-300mb',
      updatedAt: i + 1,
    }));
    const rawItems = [...makeStoreItems(100, 9000, 3800), ...waiting];
    const plan = prepareJobsForSave(rawItems);
    assert.equal(plan.bytes <= MAX_STORE_BYTES, true);
    assert.ok(plan.droppedCompleted > 0);
    assert.equal(plan.droppedOther, 0);
    assert.ok(plan.items.length < rawItems.length);
    assert.equal(plan.items.some((item) => item.path.endsWith('waiting-0.mp4')), true);
    assert.equal(plan.items.some((item) => item.path.endsWith('waiting-1.mp4')), true);

    const completedIndexes = plan.items
      .map((item) => /video-(\d+)\.mp4$/.exec(item.path)?.[1])
      .filter((v) => v !== undefined)
      .map((v) => parseInt(v, 10));
    assert.equal(Math.max(...completedIndexes), 99);
    assert.ok(Math.min(...completedIndexes) > 0);

    const file = path.join(dir, 'jobs.json');
    writeJsonFileAtomic(file, { version: 1, items: plan.items });
    assert.ok(fs.statSync(file).size <= MAX_STORE_BYTES);
    const readBack = readJsonFile(file, { fallback: null });
    assert.equal(readBack.items.length, plan.items.length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('atomic JSON writer refuses payloads above the reader byte cap', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-store-cap-'));
  try {
    const file = path.join(dir, 'jobs.json');
    assert.throws(
      () => writeJsonFileAtomic(file, { version: 1, pad: 'x'.repeat(MAX_STORE_BYTES) }),
      /허용 한도/,
    );
    assert.equal(fs.existsSync(file), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('atomic JSON writer rejects a junctioned parent directory', { skip: process.platform !== 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-store-junction-'));
  try {
    const realDir = path.join(dir, 'real-profile');
    const junction = path.join(dir, 'profile-link');
    fs.mkdirSync(realDir);
    fs.symlinkSync(realDir, junction, 'junction');
    assert.equal(fs.lstatSync(junction).isSymbolicLink(), true);
    assert.throws(
      () => writeJsonFileAtomic(path.join(junction, 'compressor-jobs.json'), { version: 1, items: [] }),
      /심볼릭 링크 경로/,
    );
    assert.equal(fs.existsSync(path.join(realDir, 'compressor-jobs.json')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the window never opens larger than the work area of its screen', () => {
  const { fitBoundsToWorkArea } = require('../electron/store');
  const scaled = { x: 0, y: 0, width: 1280, height: 672 };
  const wide = { x: 1280, y: 0, width: 1920, height: 1040 };
  assert.deepEqual(fitBoundsToWorkArea({ width: 900, height: 760 }, [scaled, wide]), { width: 900, height: 672 });
  assert.deepEqual(fitBoundsToWorkArea({ x: 100, y: -20, width: 900, height: 760 }, [scaled, wide]), { x: 100, y: 0, width: 900, height: 672 });
  assert.deepEqual(fitBoundsToWorkArea({ x: 1500, y: 50, width: 900, height: 760 }, [scaled, wide]), { x: 1500, y: 50, width: 900, height: 760 });
  assert.deepEqual(fitBoundsToWorkArea({ width: 900, height: 760 }, []), { width: 900, height: 760 });
});
