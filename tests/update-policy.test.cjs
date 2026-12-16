'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  parseSemver,
  compareSemver,
  decideUpdate,
  checkLatestRelease,
} = require(path.join(__dirname, '..', 'electron', 'update-policy.js'));

function jsonResponse(payload, extra = {}) {
  return { ok: true, status: 200, json: async () => payload, ...extra };
}

test('notification-only update policy exposes no automatic installer entry point', () => {
  const policy = require(path.join(__dirname, '..', 'electron', 'update-policy.js'));
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.equal(policy.startUpdates, undefined);
  assert.equal(policy.trustedConfig, undefined);
  assert.equal(pkg.dependencies?.['electron-updater'], undefined);
});

test('parseSemver and compareSemver handle stable versions and reject invalid tags', () => {
  assert.deepEqual(parseSemver('v1.2.3'), [1, 2, 3]);
  assert.deepEqual(parseSemver('1.0.3'), [1, 0, 3]);
  assert.equal(parseSemver('v1.2.3-beta.1'), null);
  assert.equal(compareSemver('1.0.4', '1.0.3'), 1);
  assert.equal(compareSemver('1.0.3', '1.0.3'), 0);
  assert.equal(compareSemver('1.0.2', '1.0.3'), -1);
});

test('checkLatestRelease reads the shared version.json contract without redirects or automatic install', async () => {
  const calls = [];
  const newer = await checkLatestRelease({
    currentVersion: '1.0.3',
    repo: 'ssakssak-compressor',
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return jsonResponse({
        latest_version: '1.1.0',
        release_notes: '업데이트 알림 개선\n목록 복원 수정',
        sha256: 'a'.repeat(64),
      });
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://raw.githubusercontent.com/gyqls051-arch/ssakssak-compressor/main/version.json');
  assert.equal(calls[0].options.redirect, 'manual');
  assert.equal(newer.status, 'update-available');
  assert.equal(newer.kind, 'new_version');
  assert.equal(newer.latestVersion, '1.1.0');
  assert.equal(newer.releaseTag, 'v1.1.0');
  assert.equal(newer.sha256, 'a'.repeat(64));
  assert.match(newer.releaseNotes, /업데이트 알림 개선/);
  assert.equal(newer.releaseUrl, 'https://github.com/gyqls051-arch/ssakssak-compressor/releases/latest');
  assert.equal(newer.autoUpdateEnabled, false);
  assert.doesNotMatch(newer.message, /자동으로 설치/);
});

test('version metadata decision handles up-to-date, force update, and killswitch', () => {
  const same = decideUpdate('1.0.3', { latest_version: '1.0.3' });
  assert.equal(same.kind, 'uptodate');
  assert.equal(same.releaseTag, 'v1.0.3');

  const forced = decideUpdate('1.0.3', { latest_version: '1.1.0', min_supported_version: '1.1.0' });
  assert.equal(forced.kind, 'force_update');
  assert.equal(forced.required, true);
  assert.match(forced.message, /지원이 종료/);

  const forcedShortMin = decideUpdate('1.0.3', { latest_version: '1.1.0', min_supported_version: '1.1' });
  assert.equal(forcedShortMin.kind, 'force_update');
  assert.equal(forcedShortMin.required, true);

  const kill = decideUpdate('1.0.3', {
    latest_version: '1.0.3',
    killswitch: true,
    killswitch_message: '치명적 문제로 사용을 중지해 주세요.',
  });
  assert.equal(kill.kind, 'killswitch');
  assert.match(kill.message, /치명적 문제/);
});

test('tag and hash mismatches become manual-update guidance rather than trusted metadata', () => {
  const badTag = decideUpdate('1.0.3', { latest_version: '1.1.0', release_tag: 'review-build' });
  assert.equal(badTag.kind, 'manual_update');
  assert.equal(badTag.reason, 'tag_mismatch');
  assert.equal(badTag.releaseTag, '');
  assert.match(badTag.message, /직접 받아/);

  const badHash = decideUpdate('1.0.3', { latest_version: '1.1.0', sha256: 'not-a-sha' });
  assert.equal(badHash.kind, 'manual_update');
  assert.equal(badHash.reason, 'hash_mismatch');
  assert.equal(badHash.sha256, '');
});

test('checkLatestRelease handles offline, invalid metadata, redirects, and oversized responses safely', async () => {
  const offline = await checkLatestRelease({
    currentVersion: '1.0.3',
    fetchImpl: async () => { throw new Error('ENOTFOUND'); },
  });
  assert.equal(offline.status, 'offline');
  assert.equal(offline.kind, 'error');
  assert.match(offline.message, /인터넷|업데이트 서버/);

  const httpFail = await checkLatestRelease({
    currentVersion: '1.0.3',
    fetchImpl: async () => ({ ok: false, status: 503 }),
  });
  assert.equal(httpFail.status, 'offline');
  assert.equal(httpFail.kind, 'error');

  const redirect = await checkLatestRelease({
    currentVersion: '1.0.3',
    fetchImpl: async () => ({ ok: false, status: 302 }),
  });
  assert.equal(redirect.status, 'offline');

  const invalid = decideUpdate('1.0.3', null);
  assert.equal(invalid.reason, 'invalid_metadata');

  for (const malformed of [123, null, {}, [], '', 'not-a-version', '1.0.3-beta']) {
    const result = decideUpdate('1.0.3', { latest_version: malformed });
    assert.equal(result.status, 'offline', `malformed latest_version ${String(malformed)} must not become up-to-date`);
    assert.equal(result.kind, 'error');
    assert.equal(result.reason, 'invalid_version_metadata');
  }

  const killWithMalformedVersion = decideUpdate('1.0.3', { latest_version: 123, killswitch: true });
  assert.equal(killWithMalformedVersion.kind, 'killswitch');

  const oversized = await checkLatestRelease({
    currentVersion: '1.0.3',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ latest_version: '1.2.0', pad: 'x'.repeat(11 * 1024) }),
    }),
  });
  assert.equal(oversized.status, 'offline');
});

test('repository carries shared version.json metadata matching the package version', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const meta = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'version.json'), 'utf8'));
  assert.equal(meta.latest_version, pkg.version);
  assert.equal(typeof meta.release_notes, 'string');
  if (Object.prototype.hasOwnProperty.call(meta, 'sha256')) {
    assert.match(meta.sha256, /^[0-9a-fA-F]{64}$/);
  }
  if (Object.prototype.hasOwnProperty.call(meta, 'release_tag')) {
    assert.equal(meta.release_tag, `v${pkg.version}`);
  }
});
