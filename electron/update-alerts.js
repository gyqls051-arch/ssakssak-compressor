'use strict';

const { readJsonFile, writeJsonFileAtomic } = require('./store');

const SNOOZE_DAYS = 7;
const MAX_SNOOZE_DAYS = 30;
const MAX_PREFS_BYTES = 65_536;
const MAX_SNOOZE_HORIZON_SECONDS = (MAX_SNOOZE_DAYS + 1) * 86400;

function nowSeconds(now = null) {
  if (typeof now === 'number' && Number.isFinite(now) && now >= 0) return now;
  return Date.now() / 1000;
}

function cleanVersion(value) {
  if (typeof value !== 'string') return null;
  let text = value.trim();
  if (!text || text.length > 64 || /[\u0000-\u001f\u007f]/.test(text)) return null;
  text = text.replace(/^[vV](?=\d)/, '');
  return text || null;
}

function cleanSnoozeUntil(value, now = null) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  const current = nowSeconds(now);
  if (!Number.isFinite(current) || value > current + MAX_SNOOZE_HORIZON_SECONDS) return null;
  return value;
}

function defaultPrefs() {
  return { auto_check_enabled: true, snooze_until: null, skipped_version: null };
}

function normalizePrefs(raw, now = null) {
  const input = raw && typeof raw === 'object' ? raw : {};
  return {
    auto_check_enabled: typeof input.auto_check_enabled === 'boolean' ? input.auto_check_enabled : true,
    snooze_until: cleanSnoozeUntil(input.snooze_until, now),
    skipped_version: cleanVersion(input.skipped_version),
  };
}

function loadAlertPrefs(file, now = null) {
  const data = readJsonFile(file, { fallback: null, maxBytes: MAX_PREFS_BYTES });
  return normalizePrefs(data, now);
}

function saveAlertPrefs(file, prefs) {
  const normalized = normalizePrefs(prefs);
  writeJsonFileAtomic(file, normalized);
  return normalized;
}

function setAutoCheckEnabled(file, enabled) {
  const prefs = loadAlertPrefs(file);
  prefs.auto_check_enabled = Boolean(enabled);
  return saveAlertPrefs(file, prefs);
}

function snoozeUpdateAlerts(file, days = SNOOZE_DAYS, now = null) {
  if (typeof days !== 'number' || !Number.isFinite(days) || days < 1 || days > MAX_SNOOZE_DAYS) {
    throw new Error(`days must be a finite number between 1 and ${MAX_SNOOZE_DAYS}`);
  }
  const base = nowSeconds(now);
  const prefs = loadAlertPrefs(file, base);
  prefs.snooze_until = base + days * 86400;
  return saveAlertPrefs(file, prefs);
}

function skipUpdateVersion(file, version) {
  const prefs = loadAlertPrefs(file);
  prefs.skipped_version = cleanVersion(version);
  return saveAlertPrefs(file, prefs);
}

function clearAlertSuppression(file) {
  const prefs = loadAlertPrefs(file);
  prefs.snooze_until = null;
  prefs.skipped_version = null;
  return saveAlertPrefs(file, prefs);
}

function shouldAutoCheck(prefs) {
  return normalizePrefs(prefs).auto_check_enabled;
}

function isSnoozed(prefs, now = null) {
  const p = normalizePrefs(prefs, now);
  if (p.snooze_until === null) return false;
  return nowSeconds(now) < p.snooze_until;
}

function resultField(result, key, fallback = '') {
  if (!result || typeof result !== 'object') return fallback;
  return result[key] ?? fallback;
}

function shouldShowUpdateAlert(result, prefs, { manual = false, now = null } = {}) {
  if (!result) return false;
  if (manual) return true;
  const kind = String(resultField(result, 'kind', '') || '');
  const required = Boolean(resultField(result, 'required', false));
  if (kind === 'killswitch' || kind === 'force_update' || (kind === 'manual_update' && required)) return true;
  if (kind !== 'new_version' && kind !== 'manual_update') return false;

  const p = normalizePrefs(prefs, now);
  const latest = cleanVersion(resultField(result, 'latest', '') || resultField(result, 'latestVersion', ''));
  if (p.skipped_version && latest && p.skipped_version === latest) return false;
  if (isSnoozed(p, now)) return false;
  return true;
}

function plainText(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim()
    .slice(0, 1000)
    .replace(/</g, '‹')
    .replace(/>/g, '›');
}

function formatUpdateNotice(current, result, { prefs = null, now = null } = {}) {
  const kind = String(resultField(result, 'kind', '') || '');
  const cur = cleanVersion(current) || plainText(String(current || ''));
  const rawLatest = resultField(result, 'latest', '') || resultField(result, 'latestVersion', '');
  const lat = cleanVersion(rawLatest) || plainText(String(rawLatest || ''));
  const tag = plainText(resultField(result, 'release_tag', '') || resultField(result, 'releaseTag', ''));
  const notes = plainText(resultField(result, 'release_notes', '') || resultField(result, 'releaseNotes', ''));
  const message = plainText(resultField(result, 'message', ''));
  const required = Boolean(resultField(result, 'required', false));

  const lines = [];
  if (kind === 'killswitch') {
    lines.push(message || '중요한 문제가 발견되어 이 버전은 사용이 중지되었습니다.');
  } else if (kind === 'force_update') {
    lines.push(message || '이 버전은 지원이 종료되었습니다. 새 버전을 설치해 주세요.');
  } else if (kind === 'new_version') {
    lines.push(message || (lat ? `새 버전 v${lat}이 있습니다.` : '새 버전이 있습니다.'));
  } else if (kind === 'manual_update') {
    if (required && !message.includes('지원')) lines.push('이 버전은 지원이 종료되었습니다. 새 버전을 설치해 주세요.');
    lines.push(message || '공식 릴리스 페이지에서 최신 버전을 직접 받아 주세요.');
  } else if (kind === 'uptodate') {
    lines.push(message || (cur ? `현재 최신 버전(${cur})을 사용 중입니다.` : '현재 최신 버전을 사용 중입니다.'));
  } else {
    lines.push(message || '업데이트 정보를 확인할 수 없습니다.');
  }

  if (cur && lat && kind !== 'uptodate') lines.push(`버전: ${cur} → ${lat}`);
  else if (lat && kind !== 'uptodate') lines.push(`새 버전: ${lat}`);
  else if (cur) lines.push(`현재 버전: ${cur}`);
  if (tag) lines.push(`릴리스 태그: ${tag}`);

  if (notes) {
    const summary = notes.length <= 500 ? notes : notes.slice(0, 499).trimEnd() + '…';
    lines.push('', '릴리스 노트:', summary);
  }

  if (prefs !== null && (kind === 'new_version' || kind === 'manual_update') && !required) {
    const p = normalizePrefs(prefs, now);
    const currentTime = nowSeconds(now);
    const hints = [];
    if (p.snooze_until !== null && currentTime < p.snooze_until) {
      const remDays = Math.max(1, Math.ceil((p.snooze_until - currentTime) / 86400));
      hints.push(`현재 7일 알림 보류 중입니다 (약 ${remDays}일 남음).`);
    }
    if (p.skipped_version && lat && p.skipped_version === lat) {
      hints.push(`이 버전(${lat})은 건너뛰기로 설정되어 있습니다.`);
    }
    if (!p.auto_check_enabled) hints.push('시작 시 자동 업데이트 확인이 꺼져 있습니다.');
    if (hints.length) {
      lines.push('');
      for (const hint of hints) lines.push(`※ ${hint}`);
    }
  }

  return lines.join('\n');
}

module.exports = {
  SNOOZE_DAYS,
  MAX_SNOOZE_DAYS,
  cleanVersion,
  defaultPrefs,
  normalizePrefs,
  loadAlertPrefs,
  saveAlertPrefs,
  setAutoCheckEnabled,
  snoozeUpdateAlerts,
  skipUpdateVersion,
  clearAlertSuppression,
  shouldAutoCheck,
  shouldShowUpdateAlert,
  isSnoozed,
  formatUpdateNotice,
  plainText,
};
