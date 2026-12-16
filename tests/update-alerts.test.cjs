'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  loadAlertPrefs,
  saveAlertPrefs,
  setAutoCheckEnabled,
  snoozeUpdateAlerts,
  skipUpdateVersion,
  shouldAutoCheck,
  shouldShowUpdateAlert,
  formatUpdateNotice,
} = require(path.join(__dirname, '..', 'electron', 'update-alerts.js'));

function tempPrefsFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-update-prefs-'));
  return { dir, file: path.join(dir, 'update-alert-prefs.json') };
}

test('missing or corrupted update preference files fall back to safe defaults', () => {
  const { dir, file } = tempPrefsFile();
  try {
    assert.deepEqual(loadAlertPrefs(file), { auto_check_enabled: true, snooze_until: null, skipped_version: null });
    fs.writeFileSync(file, '{broken json', 'utf8');
    assert.deepEqual(loadAlertPrefs(file), { auto_check_enabled: true, snooze_until: null, skipped_version: null });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preference writes are atomic JSON and preserve auto-check/snooze/skip state', () => {
  const { dir, file } = tempPrefsFile();
  try {
    const saved = saveAlertPrefs(file, { auto_check_enabled: false, snooze_until: Date.now() / 1000 + 3600, skipped_version: '1.2.0' });
    assert.equal(saved.auto_check_enabled, false);
    assert.equal(saved.skipped_version, '1.2.0');
    assert.equal(shouldAutoCheck(loadAlertPrefs(file)), false);
    assert.equal(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')).length, 0);

    const enabled = setAutoCheckEnabled(file, true);
    assert.equal(enabled.auto_check_enabled, true);
    assert.equal(loadAlertPrefs(file).auto_check_enabled, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('snooze suppresses normal automatic alerts for seven days but never manual checks', () => {
  const { dir, file } = tempPrefsFile();
  try {
    const prefs = snoozeUpdateAlerts(file);
    const result = { kind: 'new_version', latest: '1.2.0' };
    assert.equal(shouldShowUpdateAlert(result, prefs, { manual: false }), false);
    assert.equal(shouldShowUpdateAlert(result, prefs, { manual: true }), true);
    assert.ok(prefs.snooze_until > Date.now() / 1000 + 6 * 86400);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skipped version suppresses only that version while newer versions alert again', () => {
  const { dir, file } = tempPrefsFile();
  try {
    const prefs = skipUpdateVersion(file, 'v1.2.0');
    assert.equal(prefs.skipped_version, '1.2.0');
    assert.equal(shouldShowUpdateAlert({ kind: 'new_version', latest: '1.2.0' }, prefs), false);
    assert.equal(shouldShowUpdateAlert({ kind: 'new_version', latest: '1.3.0' }, prefs), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('required manual updates, force updates, and killswitch alerts bypass snooze and skip suppression', () => {
  const { dir, file } = tempPrefsFile();
  try {
    let prefs = snoozeUpdateAlerts(file);
    prefs = skipUpdateVersion(file, '1.2.0');
    assert.equal(shouldShowUpdateAlert({ kind: 'manual_update', latest: '1.2.0', required: true }, prefs), true);
    assert.equal(shouldShowUpdateAlert({ kind: 'force_update', latest: '1.2.0' }, prefs), true);
    assert.equal(shouldShowUpdateAlert({ kind: 'killswitch', latest: '1.2.0' }, prefs), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('formatted notices include version transition, release tag, notes, and suppression hints', () => {
  const now = Date.now() / 1000;
  const notice = formatUpdateNotice('1.0.3', {
    kind: 'new_version',
    latest: '1.2.0',
    releaseTag: 'v1.2.0',
    releaseNotes: '## 변경 사항\n- 목록 복원\n- 업데이트 알림',
    message: '새 버전 v1.2.0이 출시되었어요.',
  }, {
    prefs: { auto_check_enabled: false, snooze_until: now + 3 * 86400, skipped_version: '1.2.0' },
    now,
  });
  assert.match(notice, /1\.0\.3 → 1\.2\.0/);
  assert.match(notice, /릴리스 태그: v1\.2\.0/);
  assert.match(notice, /릴리스 노트:/);
  assert.match(notice, /목록 복원/);
  assert.match(notice, /자동 업데이트 확인이 꺼져 있습니다/);
  assert.match(notice, /건너뛰기로 설정/);
  assert.match(notice, /알림 보류/);
});
