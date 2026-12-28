'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_STORE_BYTES = 1024 * 1024;
const MAX_QUEUE_ITEMS = 1000;
const JOB_STATES = new Set(['대기', '진행', '재시도', '완료', '실패', '취소', '용량 초과', '원본보다 큼', '중단됨']);
const ACTIVE_STATES = new Set(['진행', '재시도']);
const COMPLETED_JOB_STATES = new Set(['완료', '용량 초과', '원본보다 큼']);
const INACTIVE_TERMINAL_JOB_STATES = new Set(['실패', '취소', '중단됨']);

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
  for (const segment of rel.split(path.sep).filter(Boolean)) {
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

function writeJsonFileAtomic(file, data, { fsModule = fs, maxBytes = MAX_STORE_BYTES } = {}) {
  const target = assertPlainPath(file, fsModule);
  const dir = path.dirname(target);
  fsModule.mkdirSync(dir, { recursive: true });
  assertPlainPath(target, fsModule);

  const payload = JSON.stringify(data) + '\n';
  if (Buffer.byteLength(payload, 'utf8') > maxBytes) {
    throw Object.assign(new Error(`저장 파일이 허용 한도(${maxBytes} bytes)를 초과합니다`), { code: 'STORE_TOO_LARGE' });
  }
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

// 화면 배율이 크면 작업 영역이 창보다 작을 수 있다. 창이 가장 많이 걸친 화면(위치가 없으면 첫 화면)에 맞춰 줄인다.
function fitBoundsToWorkArea(bounds, areas) {
  const usable = (Array.isArray(areas) ? areas : []).filter((a) => a && a.width > 0 && a.height > 0);
  if (!bounds || !usable.length) return bounds;
  const placed = Number.isFinite(bounds.x) && Number.isFinite(bounds.y);
  const overlap = (a) => Math.max(0, Math.min(bounds.x + bounds.width, a.x + a.width) - Math.max(bounds.x, a.x))
    * Math.max(0, Math.min(bounds.y + bounds.height, a.y + a.height) - Math.max(bounds.y, a.y));
  const area = placed ? usable.reduce((best, a) => (overlap(a) > overlap(best) ? a : best)) : usable[0];
  const width = Math.min(bounds.width, area.width);
  const height = Math.min(bounds.height, area.height);
  const fitted = { ...bounds, width, height };
  if (placed && width < bounds.width) fitted.x = area.x;
  if (placed && height < bounds.height) fitted.y = area.y;
  return fitted;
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
  const code = cleanString(raw.code, 40);
  const expected = finiteNumber(raw.lengths?.expected, 0);
  const actual = finiteNumber(raw.lengths?.actual, 0);
  return {
    title,
    cause,
    next,
    raw: rawLog,
    ...(code ? { code } : {}),
    ...(expected && actual ? { lengths: { expected, actual } } : {}),
  };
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
    outSize: finiteNumber(raw.outSize, 0) ?? 0,
    warningMsg: cleanString(raw.warningMsg, 800),
    errorInfo: sanitizeErrorInfo(raw.errorInfo),
    presetKey: cleanString(raw.presetKey, 100) || null,
    updatedAt: finiteNumber(raw.updatedAt, 0) ?? Date.now(),
  };
}

function jobsPayloadBytes(items) {
  return Buffer.byteLength(JSON.stringify({ version: 1, items }) + '\n', 'utf8');
}

function jobSortTime(item) {
  return Number.isFinite(item?.updatedAt) ? item.updatedAt : 0;
}

function prepareJobsForSave(items, { maxBytes = MAX_STORE_BYTES, maxItems = MAX_QUEUE_ITEMS } = {}) {
  const sanitized = Array.isArray(items) ? items.map(sanitizeJobItem).filter(Boolean) : [];
  const entries = sanitized.map((item, index) => ({
    item,
    index,
    bytes: Buffer.byteLength(JSON.stringify(item), 'utf8'),
  }));
  let totalBytes = jobsPayloadBytes(sanitized);
  let droppedCompleted = 0;
  let droppedOther = 0;

  const fits = () => entries.length <= maxItems && totalBytes <= maxBytes;
  const dropAt = (position) => {
    const [entry] = entries.splice(position, 1);
    if (!entry) return;
    totalBytes -= entry.bytes + (entries.length >= 1 ? 1 : 0);
    if (COMPLETED_JOB_STATES.has(entry.item.state)) droppedCompleted++;
    else droppedOther++;
  };
  const oldestPosition = (predicate) => {
    let best = -1;
    let bestTime = Infinity;
    let bestIndex = Infinity;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!predicate(entry.item)) continue;
      const time = jobSortTime(entry.item);
      if (time < bestTime || (time === bestTime && entry.index < bestIndex)) {
        best = i;
        bestTime = time;
        bestIndex = entry.index;
      }
    }
    return best;
  };
  const dropWhileOverLimit = (predicate) => {
    while (!fits()) {
      const position = oldestPosition(predicate);
      if (position < 0) return false;
      dropAt(position);
    }
    return true;
  };

  if (!fits()) {
    dropWhileOverLimit((item) => COMPLETED_JOB_STATES.has(item.state));
  }
  if (!fits()) {
    dropWhileOverLimit((item) => INACTIVE_TERMINAL_JOB_STATES.has(item.state));
  }
  if (!fits()) {
    dropWhileOverLimit(() => true);
  }

  const finalItems = entries.map((entry) => entry.item);
  totalBytes = jobsPayloadBytes(finalItems);
  return {
    items: finalItems,
    bytes: totalBytes,
    maxBytes,
    maxItems,
    droppedCompleted,
    droppedOther,
    droppedTotal: droppedCompleted + droppedOther,
    truncated: droppedCompleted + droppedOther > 0,
  };
}

function sanitizeJobsForSave(items) {
  return prepareJobsForSave(items).items;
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
  COMPLETED_JOB_STATES,
  INACTIVE_TERMINAL_JOB_STATES,
  assertPlainPath,
  readJsonFile,
  writeJsonFileAtomic,
  cleanString,
  sanitizeWindowBounds,
  fitBoundsToWorkArea,
  isBoundsVisible,
  sanitizeSettings,
  sanitizeProbeInfo,
  sanitizeErrorInfo,
  sanitizeJobItem,
  prepareJobsForSave,
  sanitizeJobsForSave,
  normalizeJobsFile,
};
