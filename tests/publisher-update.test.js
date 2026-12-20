'use strict';
// 파이썬 구현(publisher_update.py)과 같은 시험 자료(정상·변조·다른 앱·낮은 버전 …)에서 같은 답을 내는지 본다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const pu = require('../electron/publisher-update.js');

const vectors = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'publisher-vectors.json'), 'utf8'));
const config = { product: vectors.product, repository: 'owner/repo', assetName: 'Setup.exe', installMarker: 'install-complete.txt', setupArgs: ['/S'], publicKey: '' };

for (const item of vectors.cases) {
  test(`같은 답: ${item.name}`, () => {
    const raw = Buffer.from(item.manifest, 'base64');
    const run = () => pu.verifyManifest(raw, config, { current: item.current, minimum: item.minimum || undefined, publicKey: item.publicKey, now: item.now });
    if (item.expect === 'ok') {
      const release = run();
      assert.equal(release.version, item.version);
      assert.equal(release.size, item.size);
      assert.equal(release.sha256, item.sha256);
      assert.equal(release.url, `https://github.com/owner/repo/releases/download/v${item.version}/Setup.exe`);
    } else {
      assert.throws(run, (error) => error instanceof pu.UpdateError && error.code === item.expect);
    }
  });
}

test('새로 만든 시험 열쇠로 서명한 목록은 통과하고 한 글자라도 바뀌면 거부한다', () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const hex = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const body = { schema: 1, product: 'P', version: '2.0.0', issued: 1000, expires: 1000 + 86400, size: 6_000_000, sha256: 'c'.repeat(64), source: 'd'.repeat(40) };
  const raw = pu.signManifest(body, privateKey);
  const cfg = { ...config, product: 'P' };
  assert.equal(pu.verifyManifest(raw, cfg, { current: '1.0.0', publicKey: hex, now: 2000 }).version, '2.0.0');
  const tampered = Buffer.from(raw.toString().replace('6000000', '6000001'));
  assert.throws(() => pu.verifyManifest(tampered, cfg, { current: '1.0.0', publicKey: hex, now: 2000 }), (e) => e.code === 'bad_signature');
});

test('공식 주소만 연다', () => {
  for (const [url, ok] of [
    ['https://github.com/o/r/releases/download/v1.0.0/a.exe', true],
    ['https://raw.githubusercontent.com/o/r/main/updates/stable.json', true],
    ['http://github.com/o/r', false],
    ['https://github.com.evil.example/o/r', false],
    ['https://user@github.com/o/r', false],
    ['https://github.com:8443/o/r', false],
    ['https://evil.example/github.com', false],
  ]) assert.equal(pu.isOfficialUrl(url), ok, url);
});
