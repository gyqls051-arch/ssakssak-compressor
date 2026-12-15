'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  startUpdates,
  trustedConfig,
  parseSemver,
  compareSemver,
  checkLatestRelease,
} = require(path.join(__dirname, '..', 'electron', 'update-policy.js'));

test('refuses unsigned config and handles rejected network checks', async () => {
  let checks = 0;
  const updater = {
    on() {},
    checkForUpdatesAndNotify() {
      checks++;
      return Promise.reject(new Error('offline'));
    },
  };
  const base = {
    app: { isPackaged: true, once() {} },
    updater,
    platform: 'win32',
    repo: 'test',
    log() {},
    schedule: () => ({ unref() {} }),
  };

  for (const text of ['', 'publisherName: null', 'publisherName: ""', 'publisherName: []', 'publisherName: TODO', 'publisherName: ["any"]']) {
    assert.equal(await startUpdates({ ...base, readConfig: () => text }), false);
  }
  assert.equal(checks, 0);

  const config = 'provider: github\nowner: gyqls051-arch\nrepo: test\npublisherName:\n  - Trusted Company\n';
  assert.equal(trustedConfig(config, 'test'), true);
  assert.equal(await startUpdates({ ...base, readConfig: () => config }), true);
  assert.equal(checks, 1);
  assert.equal(updater.autoDownload, true);
  assert.equal(updater.allowDowngrade, false);
  assert.equal(await startUpdates({ ...base, readConfig: () => config.replace('gyqls051-arch', 'other') }), false);
});

test('parseSemver and compareSemver handle stable versions and reject invalid tags', () => {
  assert.deepEqual(parseSemver('v1.2.3'), [1, 2, 3]);
  assert.deepEqual(parseSemver('1.0.3'), [1, 0, 3]);
  assert.equal(parseSemver('v1.2.3-beta.1'), null);
  assert.equal(compareSemver('1.0.4', '1.0.3'), 1);
  assert.equal(compareSemver('1.0.3', '1.0.3'), 0);
  assert.equal(compareSemver('1.0.2', '1.0.3'), -1);
});

test('checkLatestRelease detects newer release, up-to-date, and offline fallback', async () => {
  const newer = await checkLatestRelease({
    currentVersion: '1.0.3',
    repo: 'ssakssak-compressor',
    autoUpdateEnabled: false,
    fetchImpl: async () => ({ ok: true, json: async () => ({ tag_name: 'v1.1.0' }) }),
  });
  assert.equal(newer.status, 'update-available');
  assert.equal(newer.latestVersion, '1.1.0');
  assert.equal(newer.releaseUrl, 'https://github.com/gyqls051-arch/ssakssak-compressor/releases');

  const same = await checkLatestRelease({
    currentVersion: '1.0.3',
    repo: 'ssakssak-compressor',
    autoUpdateEnabled: false,
    fetchImpl: async () => ({ ok: true, json: async () => ({ tag_name: 'v1.0.3' }) }),
  });
  assert.equal(same.status, 'up-to-date');

  const offline = await checkLatestRelease({
    currentVersion: '1.0.3',
    repo: 'ssakssak-compressor',
    autoUpdateEnabled: false,
    fetchImpl: async () => { throw new Error('ENOTFOUND'); },
  });
  assert.equal(offline.status, 'offline');
  assert.match(offline.message, /인터넷|릴리스/);

  const httpFail = await checkLatestRelease({
    currentVersion: '1.0.3',
    repo: 'ssakssak-compressor',
    autoUpdateEnabled: false,
    fetchImpl: async () => ({ ok: false, status: 503 }),
  });
  assert.equal(httpFail.status, 'offline');

  const oversized = await checkLatestRelease({
    currentVersion: '1.0.3',
    repo: 'ssakssak-compressor',
    autoUpdateEnabled: false,
    fetchImpl: async () => ({
      ok: true,
      text: async () => JSON.stringify({ tag_name: 'v1.2.0', pad: 'x'.repeat(300 * 1024) }),
    }),
  });
  assert.equal(oversized.status, 'offline');
});
