'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  sanitizeSettings,
  sanitizeJobsForSave,
  normalizeJobsFile,
  writeJsonFileAtomic,
  readJsonFile,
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
    updatedAt: 123,
    dom: 'must-not-survive',
  }];
  const saved = sanitizeJobsForSave(input);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].dom, undefined);
  assert.equal(saved[0].info.extra, undefined);
  assert.equal(saved[0].errorInfo.extra, undefined);

  const normalized = normalizeJobsFile({ version: 1, items: saved });
  assert.equal(normalized.items[0].state, '중단됨');
  assert.equal(normalized.items[0].pct, 0);
  assert.equal(normalized.items[0].outMsg, '앱 종료로 압축이 중단되었어요');

  const terminal = normalizeJobsFile({ version: 1, items: [{ ...saved[0], state: '완료' }] });
  assert.equal(terminal.items[0].state, '완료');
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
