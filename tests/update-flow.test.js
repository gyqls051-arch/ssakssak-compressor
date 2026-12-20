'use strict';
// UpdateFlow(앱 안 업데이트의 main 쪽 진행): 확인 → 받기 → 설치 프로그램 실행, 작업 중 거부, 다음 시작의 결과 판정.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const pu = require('../electron/publisher-update.js');
const { UpdateFlow } = require('../electron/update-flow.js');

const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const publicHex = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
const product = { product: 'TestApp', repository: 'owner/repo', assetName: 'Test-Setup.exe', installMarker: 'install-complete.txt', setupArgs: ['/S', '--updated', '--force-run'], publicKey: publicHex };
const setupBytes = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(5 * 1024 * 1024 + 100, 7)]);
const sha = crypto.createHash('sha256').update(setupBytes).digest('hex');
const channel = 'https://raw.githubusercontent.com/owner/repo/main/updates/stable.json';
const asset = (v) => `https://github.com/owner/repo/releases/download/v${v}/Test-Setup.exe`;

function manifest(version = '2.0.0', over = {}) {
  const now = Math.floor(Date.now() / 1000);
  return pu.signManifest({ schema: 1, product: 'TestApp', version, issued: now - 10, expires: now + 86400, size: setupBytes.length, sha256: sha, source: 'e'.repeat(40), ...over }, privateKey);
}

function setup(t, { busy = null, exits = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const installDir = path.join(dir, 'app');
  fs.mkdirSync(installDir);
  const served = { [channel]: manifest(), [asset('2.0.0')]: setupBytes };
  const spawned = [];
  const sent = [];
  let quits = 0;
  const ctx = { served, spawned, sent, busy, exits, installDir, dir, get quits() { return quits; } };
  ctx.flow = new UpdateFlow({
    product, current: '1.0.0', root: path.join(dir, 'updates'), execPath: path.join(installDir, 'app.exe'), installed: true,
    busyReason: () => ctx.busy,
    quit: () => { quits += 1; },
    send: (channelName, payload) => sent.push([channelName, payload]),
    deps: {
      get: async (url) => {
        const body = ctx.served[url];
        const stream = Readable.from(body ? [body] : []);
        stream.statusCode = body ? 200 : 404;
        stream.headers = {};
        return stream;
      },
      spawn: (file, args) => {
        spawned.push({ file, args });
        const child = new EventEmitter();
        child.unref = () => {};
        setImmediate(() => { child.emit('spawn'); if (ctx.exits) setImmediate(() => child.emit('exit', 1)); });
        return child;
      },
      confirmMs: 30,
      freeSpace: () => 1e12,
    },
  });
  return ctx;
}

test('받아서 확인한 설치 파일을 /S --updated --force-run 으로 실행하고 앱을 끝낸다', async (t) => {
  const c = setup(t);
  assert.equal(c.flow.enabled(), true);
  const result = await c.flow.updateNow('2.0.0');
  assert.deepEqual(result, { ok: true, version: '2.0.0' });
  assert.equal(c.spawned.length, 1);
  assert.deepEqual(c.spawned[0].args, ['/S', '--updated', '--force-run']);
  assert.equal(path.basename(c.spawned[0].file), 'Test-Setup.exe');
  assert.equal(c.quits, 1);
  assert.ok(c.sent.some(([name, p]) => name === 'update-progress' && p.percent === 100));
  assert.equal(pu.readState(path.join(c.dir, 'updates')).installing, '2.0.0');
});

test('공개키가 비어 있으면 아무것도 하지 않고 다운로드 페이지로 돌린다', async (t) => {
  const c = setup(t);
  c.flow.updater.config = { ...product, publicKey: '' };
  c.flow.product = c.flow.updater.config;
  const result = await c.flow.updateNow('2.0.0');
  assert.equal(result.ok, false);
  assert.equal(result.fallback, true);
  assert.equal(c.spawned.length, 0);
});

test('작업 중에는 시작하지 않고 이유를 알린다', async (t) => {
  const c = setup(t, { busy: '압축하는 중에는 업데이트할 수 없어요.' });
  const result = await c.flow.updateNow('2.0.0');
  assert.deepEqual([result.ok, result.code, result.message], [false, 'busy', '압축하는 중에는 업데이트할 수 없어요.']);
  assert.equal(c.spawned.length, 0);
  assert.equal(c.quits, 0);
});

test('안내한 버전과 서명된 버전이 다르면 받지 않는다', async (t) => {
  const c = setup(t);
  const result = await c.flow.updateNow('2.5.0');
  assert.equal(result.code, 'changed');
  assert.equal(result.fallback, true);
  assert.equal(c.spawned.length, 0);
});

test('받은 파일이 서명된 SHA256 과 다르면 쓰지 않는다', async (t) => {
  const c = setup(t);
  c.served[asset('2.0.0')] = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(5 * 1024 * 1024 + 100, 8)]);
  const result = await c.flow.updateNow('2.0.0');
  assert.equal(result.code, 'bad_digest');
  assert.equal(c.spawned.length, 0);
  assert.deepEqual(fs.readdirSync(path.join(c.dir, 'updates')).filter((n) => n.startsWith('verified-')), []);
});

test('다른 앱의 목록·서명 없는 목록은 쓰지 않는다', async (t) => {
  const c = setup(t);
  c.served[channel] = manifest('2.0.0', { product: 'OtherApp' });
  assert.equal((await c.flow.updateNow('2.0.0')).code, 'bad_manifest');
  delete c.served[channel];
  const missing = await c.flow.updateNow('2.0.0');
  assert.equal(missing.code, 'no_channel');
  assert.equal(missing.fallback, true);
});

test('조용한 설치가 바로 끝나 버리면 알리고, 받아 둔 파일로 다시 설치하기가 된다', async (t) => {
  const c = setup(t, { exits: true });
  const failed = await c.flow.updateNow('2.0.0');
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'launch');
  assert.equal(failed.canReinstall, true);
  assert.equal(c.quits, 0);
  c.exits = false;
  const again = await c.flow.reinstall();
  assert.deepEqual(again, { ok: true, version: '2.0.0' });
  assert.equal(c.spawned.length, 2);
  assert.equal(c.quits, 1);
});

test('다음 시작: 완료 표시가 지금 버전과 같으면 done, 아니면 unfinished', async (t) => {
  const state = (c, v) => {
    fs.mkdirSync(path.join(c.dir, 'updates'), { recursive: true });
    fs.writeFileSync(path.join(c.dir, 'updates', 'state.json'), JSON.stringify({ installing: v }));
  };
  const done = setup(t);
  done.flow.current = '2.0.0';
  done.flow.updater.current = '2.0.0';
  state(done, '2.0.0');
  fs.writeFileSync(path.join(done.installDir, 'install-complete.txt'), '2.0.0');
  assert.deepEqual(done.flow.reconcile(), { kind: 'done', version: '2.0.0' });
  assert.equal(pu.readState(path.join(done.dir, 'updates')).installing, undefined);

  const half = setup(t);
  state(half, '2.0.0');
  fs.writeFileSync(path.join(half.installDir, 'install-complete.txt'), '0.9.0');
  assert.equal(half.flow.reconcile().kind, 'unfinished');

  const none = setup(t);
  assert.equal(none.flow.reconcile().kind, 'none');
});
