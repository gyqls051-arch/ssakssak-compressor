'use strict';
// 저장 공간 검사: 받기 전과 설치 직전에 받는 폴더·설치 폴더·임시 폴더의 드라이브를 각각 본다(파이썬 test_publisher_space.py 와 같은 기대값).
// 모자라면 얼마가 더 필요한지 알리고 시작하지 않는다. 같은 드라이브끼리는 합치고 여유는 한 번만 얹는다.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const pu = require('../electron/publisher-update.js');

const MB = 1024 * 1024;
const MARGIN = pu.SPACE_MARGIN;
const SETUP = 8 * MB;
const INSTALLED = 400 * MB;
const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const publicHex = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
const product = { product: 'TestApp', repository: 'owner/repo', assetName: 'Test-Setup.exe', installMarker: 'install-complete.txt', setupArgs: ['/S'], publicKey: publicHex };
const bytes = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(SETUP - 2, 7)]);
const channel = 'https://raw.githubusercontent.com/owner/repo/main/updates/stable.json';
const asset = 'https://github.com/owner/repo/releases/download/v2.0.0/Test-Setup.exe';
const now = Math.floor(Date.now() / 1000);
const raw = pu.signManifest({ schema: 1, product: 'TestApp', version: '2.0.0', issued: now - 10, expires: now + 86400, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), source: 'e'.repeat(40) }, privateKey);

// 시험에서는 폴더 이름이 곧 드라이브다: 받는 폴더 'publisher', 설치 폴더 'app', 임시 폴더 'tmp'
function make(t, { free = {}, sameVolume = false, installed = INSTALLED } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'space-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const opened = [];
  const spawned = [];
  const deps = {
    get: async (url) => {
      opened.push(url);
      const body = url === channel ? raw : bytes;
      const stream = Readable.from([body]);
      stream.statusCode = 200;
      stream.headers = {};
      return stream;
    },
    spawn: (file, args) => {
      spawned.push(file);
      const child = new EventEmitter();
      child.unref = () => {};
      setImmediate(() => child.emit('spawn'));
      return child;
    },
    confirmMs: 20,
    installDir: path.join(dir, 'app'),
    tempDir: path.join(dir, 'tmp'),
    installedBytes: () => installed,
    volumeOf: (p) => (sameVolume ? 'same' : path.basename(p)),
    freeSpace: (p) => free[path.basename(p)] ?? 1e13,
  };
  const updater = new pu.PublisherUpdater(product, '1.0.0', path.join(dir, 'publisher'), deps);
  return { updater, deps, opened, spawned, dir };
}

// 설치 폴더 몫 = 새 앱을 푼 크기 ≈ 지금 설치된 크기 + 1/4 (설치 프로그램이 옛 앱을 먼저 지우므로 옛 앱 자리를 되쓴다고 치지 않는다)
const unpacked = (installed = INSTALLED) => installed + Math.ceil(installed / pu.INSTALL_GROWTH);

test('설치 폴더 드라이브가 모자라면 받기 전에 멈추고 얼마가 더 필요한지 알린다', async (t) => {
  const need = MARGIN + unpacked();
  const c = make(t, { free: { app: need - 7 * MB } });
  const release = await c.updater.check();
  await assert.rejects(c.updater.download(release), (e) => e.code === 'disk_full' && e.short.bytes === 7 * MB && /더 필요/.test(e.friendly));
  assert.deepEqual(c.opened, [channel]); // 설치 파일 주소는 열지도 않았다
});

// 설치 프로그램은 설치 파일을 임시 폴더에 풀어 놓고 새 앱도 거기에 한 벌 만든 뒤 옮긴다고 보고, 설치 폴더와 드라이브가 다르면 임시 쪽도 설치 파일 + 설치된 크기 x 1.25 를 남긴다
test('임시 폴더 드라이브가 모자라면 받기 전에 멈춘다', async (t) => {
  const c = make(t, { free: { tmp: MARGIN + SETUP + unpacked() - 5 } });
  const release = await c.updater.check();
  await assert.rejects(c.updater.download(release), (e) => e.code === 'disk_full' && e.short.bytes === 5);
  assert.deepEqual(c.opened, [channel]);
});

test('받는 폴더 드라이브는 설치 파일 크기 + 여유가 필요하다', async (t) => {
  const c = make(t, { free: { publisher: SETUP + MARGIN - 1 } });
  const release = await c.updater.check();
  await assert.rejects(c.updater.download(release), (e) => e.code === 'disk_full' && e.short.bytes === 1);
});

test('같은 드라이브면 합치고 여유는 한 번만 얹는다', async (t) => {
  const total = MARGIN + SETUP + unpacked() + SETUP;
  const short = make(t, { sameVolume: true, free: { publisher: total - 1, app: total - 1, tmp: total - 1 } });
  await assert.rejects(short.updater.download(await short.updater.check()), (e) => e.code === 'disk_full' && e.short.bytes === 1);
  const exact = make(t, { sameVolume: true, free: { publisher: total, app: total, tmp: total } });
  exact.updater.ensureSpace(await exact.updater.check()); // 딱 맞으면 통과
});

test('공간이 충분하면 그대로 받는다', async (t) => {
  const c = make(t);
  const file = await c.updater.download(await c.updater.check());
  assert.ok(fs.existsSync(file));
});

test('설치 프로그램을 띄우기 직전에 한 번 더 보고, 모자라면 띄우지 않는다', async (t) => {
  const c = make(t);
  const release = await c.updater.check();
  const file = await c.updater.download(release);
  c.deps.freeSpace = (p) => (path.basename(p) === 'tmp' ? 100 : 1e13); // 받은 뒤 다른 프로그램이 임시 폴더 드라이브를 채웠다
  await assert.rejects(c.updater.launchInstaller(file, release), (e) => e.code === 'disk_full' && e.short.bytes === MARGIN + SETUP + unpacked() - 100);
  assert.deepEqual(c.spawned, []);
  assert.equal(c.updater.state().installing, undefined); // '설치 중' 기록도 남기지 않았다
});

test('받은 뒤에는 받는 폴더 드라이브를 다시 세지 않는다', async (t) => {
  const c = make(t);
  const release = await c.updater.check();
  const file = await c.updater.download(release);
  c.deps.freeSpace = (p) => (path.basename(p) === 'publisher' ? 10 : 1e13);
  await c.updater.launchInstaller(file, release);
  assert.equal(c.spawned.length, 1);
});

test('installedSize 는 폴더 안 파일 크기를 더하고 없는 폴더는 0 이다', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'size-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'a'));
  fs.writeFileSync(path.join(dir, 'a', 'x.bin'), Buffer.alloc(300));
  fs.writeFileSync(path.join(dir, 'y.bin'), Buffer.alloc(200));
  assert.equal(pu.installedSize(dir), 500);
  assert.equal(pu.installedSize(path.join(dir, 'missing')), 0);
});

test('formatBytes 는 10MB 단위로 올려 쉬운 말로 적는다', () => {
  assert.equal(pu.formatBytes(1), '10MB');
  assert.equal(pu.formatBytes(10 * MB + 1), '20MB');
  assert.equal(pu.formatBytes(1500 * MB), '1.5GB');
});

test('크기 한도는 400MiB 라서 플레이어 설치 파일(약 215MB)도 받을 수 있다', () => {
  assert.equal(pu.MAX_SIZE, 400 * MB);
});
