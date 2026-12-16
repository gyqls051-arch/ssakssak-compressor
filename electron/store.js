'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_STORE_BYTES = 1024 * 1024;
const MAX_QUEUE_ITEMS = 100;
const JOB_STATES = new Set(['대기', '진행', '재시도', '완료', '실패', '취소', '용량 초과', '원본보다 큼', '중단됨']);
const ACTIVE_STATES = new Set(['진행', '재시도']);

function isLink(pathTarget, fsModule = fs) {
  try {
    return fsModule.lstatSync(pathTarget).isSymbolicLink();
  } catch {
    return false;
  }
}

function assertPlainPath(target, fsModule = fs) {
  const resolved = path.resolve(target);
  const parsed = path.parse(resolved);
  const rel = resolved.slice(parsed.root.length);
  let current = parsed.root;
  for (const segment of rel.split(/[\/]+/).filter(Boolean)) {
    current = path.join(current, segment);
    if (isLink(current, fsModule)) {
      throw new Error(`심볼릭 링크 경로에는 설정을 저장할 수 없습니다: ${current}`);
    }
  }
  return resolved;
}

function readJsonFile(file, { fallback = null, maxBytes = MAX_STORE_BYTES, fsModule = fs } = {}) {
  try {
    const target = assertPlainPath(file, fsModule);
    const st = fsModule.statSync(target);
    if (!st.isFile() || st.size > maxBytes) return fallback;
    const raw = fsModule.readFileSync(target, 'utf8');
    if (Buffer.byteLength(raw, 'utf8') > maxBytes) return fallback;
    return JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

function writeJsonFileAtomic(file, data, { fsModule = fs } = {}) {
  const target = assertPlainPath(file, fsModule);
  const dir = path.dirname(target);
  fsModule.mkdirSync(dir, { recursive: true });
  assertPlainPath(target, fsModule);

  const payload = JSON.stringify(data, null, 2) + '\n';
  const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(5).toString('hex')}.tmp`);
  let fd = null;
  try {
    fd = fsModule.openSync(tmp, 'w');
    fsModule.writeFileSync(fd, payload, 'utf8');
    fsModule.fsyncSync(fd);
    fsModule.closeSync(fd);
    fd = null;
    fsModule.renameSync(tmp, target);
  } catch (err) {
    if (fd !== null) {
      try { fsModule.closeSync(fd); } catch { /* ignore */ }
    }
    try { fsModule.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

function cleanString(value, maxLen = 500) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen);
}

function finiteNumber(value, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.min(max, Math.max(min, value));
}

function sanitizeWindowBounds(raw, displays = null) {
  if (!raw || typeof raw !== 'object') return null;
  const width = finiteNumber(raw.width, 320, 20000);
  const height = finiteNumber(raw.height, 240, 20000);
  const x = finiteNumber(raw.x, -100000, 100000);
  const y = finiteNumber(raw.y, -100000, 100000);
  if (width === null || height === null || x === null || y === null) return null;
  const bounds = { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
  if (Array.isArray(displays) && displays.length && !isBoundsVisible(bounds, displays)) return null;
  return bounds;
}

function isBoundsVisible(bounds, displays) {
  if (!bounds || !Array.isArray(displays) || !displays.length) return false;
  const left = bounds.x;
  const right = bounds.x + bounds.width;
  const top = bounds.y;
  const bottom = bounds.y + bounds.height;
  return displays.some((d) => {
    if (!d) return false;
    const dx = finiteNumber(d.x, -100000, 100000) ?? 0;
    const dy = finiteNumber(d.y, -100000, 100000) ?? 0;
    const dw = finiteNumber(d.width, 1, 20000) ?? 0;
    const dh = finiteNumber(d.height, 1, 20000) ?? 0;
    const overlapW = Math.min(right, dx + dw) - Math.max(left, dx);
    const overlapH = Math.min(bottom, dy + dh) - Math.max(top, dy);
    return overlapW >= Math.min(160, bounds.width * 0.3) && overlapH >= Math.min(80, bounds.height * 0.3);
  });
}

function sanitizeSettings(raw, displays = null) {
  const input = raw && typeof raw === 'object' ? raw : {};
  return {
    presetKey: cleanString(input.presetKey, 100) || null,
    windowBounds: sanitizeWindowBounds(input.windowBounds, displays),
  };
}

function sanitizeProbeInfo(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.error === true) return { error: true };
  return {
    duration: finiteNumber(raw.duration, 0, 60 * 60 * 24 * 30) ?? 0,
    bitrate: finiteNumber(raw.bitrate, 0) ?? 0,
    size: finiteNumber(raw.size, 0) ?? 0,
    videoBitrate: finiteNumber(raw.videoBitrate, 0) ?? 0,
    audioBitrate: finiteNumber(raw.audioBitrate, 0) ?? 0,
  };
}

function sanitizeErrorInfo(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = cleanString(raw.title, 160);
  const cause = cleanString(raw.cause, 400);
  const next = cleanString(raw.next, 400);
  const rawLog = cleanString(raw.raw, 8000);
  if (!title && !cause && !next && !rawLog) return null;
  return { title, cause, next, raw: rawLog };
}

function validPathString(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 32767 && !value.includes('\0');
}

function sanitizeJobItem(raw) {
  if (!raw || typeof raw !== 'object' || !validPathString(raw.path)) return null;
  const state = JOB_STATES.has(raw.state) ? raw.state : '대기';
  return {
    path: raw.path,
    state,
    info: sanitizeProbeInfo(raw.info),
    pct: finiteNumber(raw.pct, 0, 100) ?? 0,
    output: validPathString(raw.output) ? raw.output : null,
    outMsg: cleanString(raw.outMsg, 300),
    warningMsg: cleanString(raw.warningMsg, 800),
    errorInfo: sanitizeErrorInfo(raw.errorInfo),
    presetKey: cleanString(raw.presetKey, 100) || null,
    updatedAt: finiteNumber(raw.updatedAt, 0) ?? Date.now(),
  };
}

function sanitizeJobsForSave(items) {
  if (!Array.isArray(items)) return [];
  return items.slice(0, MAX_QUEUE_ITEMS).map(sanitizeJobItem).filter(Boolean);
}

function normalizeJobsFile(raw) {
  const list = Array.isArray(raw) ? raw : raw?.items;
  const items = sanitizeJobsForSave(list).map((item) => {
    if (ACTIVE_STATES.has(item.state)) {
      return {
        ...item,
        state: '중단됨',
        pct: 0,
        outMsg: '앱 종료로 압축이 중단되었어요',
        warningMsg: '',
      };
    }
    return item;
  });
  return { version: 1, items };
}

module.exports = {
  MAX_STORE_BYTES,
  MAX_QUEUE_ITEMS,
  JOB_STATES,
  ACTIVE_STATES,
  assertPlainPath,
  readJsonFile,
  writeJsonFileAtomic,
  cleanString,
  sanitizeWindowBounds,
  isBoundsVisible,
  sanitizeSettings,
  sanitizeProbeInfo,
  sanitizeErrorInfo,
  sanitizeJobItem,
  sanitizeJobsForSave,
  normalizeJobsFile,
};
