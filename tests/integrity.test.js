'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');

const { TranscodeManager } = require('../electron/job-manager');
const { TempRegistry } = require('../electron/temp-registry');
const { TranscodeJob, measureDuration } = require('../electron/transcode');
const { assessStreamIntegrity, sourceStreamSpan, PREMATURE_END_RE, STREAM_MAP_RE } = require('../electron/integrity');

const ROOT = path.resolve(__dirname, '..');
const FFMPEG = path.join(ROOT, 'resources', 'bin', 'ffmpeg.exe');
const FFPROBE = path.join(ROOT, 'resources', 'bin', 'ffprobe.exe');
const HAS_REAL = process.platform === 'win32' && fs.existsSync(FFMPEG) && fs.existsSync(FFPROBE);
const real = { skip: !HAS_REAL };

let dir;
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-integrity-')); });
after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const video = (sec) => ['-f', 'lavfi', '-i', `testsrc2=duration=${sec}:size=320x240:rate=25`];
const sound = (sec, offset = 0) => [...(offset ? ['-itsoffset', String(offset)] : []), '-f', 'lavfi', '-i', `sine=frequency=440:duration=${sec}`];
const H264 = ['-c:v', 'libopenh264', '-b:v', '500k', '-c:a', 'aac', '-b:a', '64k'];
const VP8 = ['-c:v', 'libvpx', '-b:v', '400k', '-c:a', 'libopus'];

function make(name, args, { pipe = null } = {}) {
  const file = path.join(dir, name);
  const r = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args, ...(pipe ? ['-f', pipe, '-'] : [file])],
    { windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(r.status, 0, `${name}: ${r.stderr}`);
  if (pipe) fs.writeFileSync(file, r.stdout); // 되감기 불가 출력 = 길이 정보 없음
  return file;
}

function cut(source, name, ratio) {
  const data = fs.readFileSync(source);
  const file = path.join(dir, name);
  fs.writeFileSync(file, data.subarray(0, Math.floor(data.length * ratio)));
  return file;
}

function probe(file) {
  return JSON.parse(spawnSync(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
    { windowsHide: true, encoding: 'utf8' }).stdout);
}

function compress(input, presetKey) {
  return new TranscodeManager({
    getBinaries: () => ({ ffmpegBin: FFMPEG, ffprobeBin: FFPROBE }),
    getEncoders: async () => ['libopenh264'],
  }).transcode({ input, presetKey });
}

const leftovers = () => fs.readdirSync(dir).filter((f) => f.startsWith('.ssak_tmp_'));

// 정상 파일: [이름, 만드는 인자, 기대 영상 길이, 기대 소리 길이]
const VALID = [
  ['시작시각2초.mkv', [...video(6), ...sound(6), ...H264, '-output_ts_offset', '2'], 6, 6],
  ['소리짧음.mp4', [...video(6), ...sound(4), ...H264], 6, 4],
  ['소리짧음.mkv', [...video(6), ...sound(4), ...H264], 6, 4],
  ['소리김.mp4', [...video(6), ...sound(9), ...H264], 6, 9],
  ['소리김.mkv', [...video(6), ...sound(9), ...H264], 6, 9],
  ['소리늦음.mp4', [...video(6), ...sound(4, 2), ...H264], 6, 4],
  ['소리늦음.mkv', [...video(6), ...sound(4, 2), ...H264], 6, 4],
  ['가변프레임.mp4', [...video(6), ...sound(6), '-vf', "select='lt(n,50)+eq(n,149)'", '-fps_mode', 'vfr', ...H264], 6, 6],
  ['음수시작.mkv', [...video(6), ...sound(6), ...H264, '-output_ts_offset', '-1', '-avoid_negative_ts', 'disabled'], 6, 6],
  ['음수시작.mp4', [...video(6), ...sound(6), ...H264, '-output_ts_offset', '-1', '-avoid_negative_ts', 'disabled'], 5, 5],
  ['조각.mp4', [...video(6), ...sound(6), ...H264, '-movflags', 'frag_keyframe+empty_moov'], 6, 6],
  ['방송.ts', [...video(6), ...sound(4), ...H264], 6, 4],
  ['소리짧음.webm', [...video(6), ...sound(4), ...VP8], 6, 4],
];

for (const [name, args, videoSec, audioSec] of VALID) {
  test(`정상 파일은 잘린 것으로 보지 않는다: ${name}`, real, async () => {
    const input = make(name, args);
    for (const [preset, kind, expected] of [['web-720p', 'video', videoSec], ['audio-mp3', 'audio', audioSec]]) {
      const res = await compress(input, preset);
      assert.equal(res.ok, true, `${preset}: ${res.code} ${res.message}`);
      assert.equal(res.integrityWarning, null, `${preset}: ${res.integrityWarning}`);
      const stream = probe(res.output).streams.find((s) => s.codec_type === kind);
      assert.ok(Math.abs(parseFloat(stream.duration) - expected) < 0.3, `${preset} ${kind} ${stream.duration}`);
    }
  });
}

test('길이 정보가 없는 WebM 은 결과를 남기고 확인을 권한다', real, async () => {
  const input = make('길이없음.webm', [...video(6), ...sound(6), ...VP8], { pipe: 'webm' });
  assert.equal(probe(input).format.duration, undefined);
  for (const preset of ['web-720p', 'audio-mp3']) {
    const res = await compress(input, preset);
    assert.equal(res.ok, true, res.message);
    assert.match(res.integrityWarning, /길이 정보가 없어/);
    assert.ok(fs.existsSync(res.output));
  }
});

test('실제로 잘린 원본은 계속 알린다', real, async () => {
  const source = [...video(10), ...sound(10), ...H264];
  const mp4 = cut(make('온전.mp4', [...source, '-movflags', '+faststart']), '잘림.mp4', 0.46);
  const mkv = cut(make('온전.mkv', source), '잘림.mkv', 0.46);
  const late = cut(make('온전늦게.mkv', [...source, '-output_ts_offset', '2']), '잘림늦게.mkv', 0.46);
  for (const input of [mp4, mkv, late]) {
    for (const preset of ['web-720p', 'audio-mp3']) {
      const res = await compress(input, preset);
      assert.equal(res.ok, false, `${path.basename(input)} ${preset}`);
      assert.equal(res.code, 'INPUT_TRUNCATED');
      assert.match(res.message, /손상된 것으로 보입니다/);
    }
  }
  // 길이 정보도 없고 끝도 잘린 파일은 확신할 수 없으니 남기고 알린다.
  const live = cut(make('실시간.webm', [...video(10), ...sound(10), ...VP8], { pipe: 'webm' }), '잘림실시간.webm', 0.46);
  const res = await compress(live, 'web-720p');
  assert.equal(res.ok, true, res.message);
  assert.ok(res.integrityWarning);
  // 끝만 조금 잘린 파일도 조용히 넘기지 않는다.
  const tail = await compress(cut(path.join(dir, '온전.mkv'), '끝만잘림.mkv', 0.98), 'web-720p');
  assert.equal(tail.ok, true, tail.message);
  assert.match(tail.integrityWarning, /끝부분이 잘려/);
  assert.deepEqual(leftovers(), []);
});

test('스트림 짝과 확신 정도에 따라 판정한다', () => {
  assert.deepEqual(STREAM_MAP_RE.exec('  Stream #0:2[0x101](kor) -> #0:1 (aac (native) -> aac (native))').slice(1), ['2', '1']);
  const mp4 = { format: { format_name: 'mov,mp4,m4a', duration: '10' } };
  const out = (duration, extra = {}) => ({ streams: [{ index: 0, codec_type: 'video', duration, ...extra }] });
  const src = (extra) => ({ ...mp4, streams: [{ index: 0, codec_type: 'video', duration: '10', ...extra }] });
  assert.equal(assessStreamIntegrity({ sourceInfo: src({}), outputInfo: out('4') }).verdict, 'truncated');
  // 프레임을 다 옮겼으면 마지막 장면의 표시 시간만 다른 것이다.
  assert.equal(assessStreamIntegrity({ sourceInfo: src({ nb_frames: '40' }), outputInfo: out('4', { nb_frames: '40' }) }).verdict, 'ok');
  // 길이표가 없는 형식은 끊긴 증거가 있을 때만 실패로 본다.
  const mkv = { format: { format_name: 'matroska,webm', duration: '10' }, streams: [{ index: 0, codec_type: 'video' }] };
  assert.equal(assessStreamIntegrity({ sourceInfo: mkv, outputInfo: out('4') }).verdict, 'review');
  assert.equal(assessStreamIntegrity({ sourceInfo: mkv, outputInfo: out('4'), prematureEnd: true }).verdict, 'truncated');
  // 소리 트랙이 둘이면 실제로 쓴 트랙과 비교한다.
  const two = { ...mp4, streams: [
    { index: 0, codec_type: 'audio', duration: '10' }, { index: 1, codec_type: 'audio', duration: '4' },
  ] };
  const mp3 = { streams: [{ index: 0, codec_type: 'audio', duration: '4' }] };
  assert.equal(assessStreamIntegrity({ sourceInfo: two, outputInfo: mp3, mapping: new Map([[0, 1]]) }).verdict, 'ok');
  assert.equal(assessStreamIntegrity({ sourceInfo: two, outputInfo: mp3, mapping: new Map([[0, 0]]) }).verdict, 'truncated');
  assert.equal(sourceStreamSpan(mkv, { start_time: '2', tags: { DURATION: '00:00:08.000000000' } }).seconds, 6);
});

test('검증 직전에 강제 종료돼도 다음 실행 때 임시 파일만 지운다', real, async () => {
  const work = path.join(dir, '강제종료');
  fs.mkdirSync(work);
  const input = path.join(work, '영상.mp4');
  fs.copyFileSync(make('강제종료.mp4', [...video(2), ...sound(2), ...H264]), input);
  const registryFile = path.join(dir, 'temp-files.json');
  const script = `
    const { TranscodeManager } = require(${JSON.stringify(path.join(ROOT, 'electron/job-manager.js'))});
    const { TempRegistry } = require(${JSON.stringify(path.join(ROOT, 'electron/temp-registry.js'))});
    const { runFfprobe } = require(${JSON.stringify(path.join(ROOT, 'electron/ffprobe.js'))});
    const input = ${JSON.stringify(input)};
    new TranscodeManager({
      getBinaries: () => ({ ffmpegBin: ${JSON.stringify(FFMPEG)}, ffprobeBin: ${JSON.stringify(FFPROBE)} }),
      getEncoders: async () => ['없는인코더', 'libopenh264'],
      tempRegistry: new TempRegistry({ file: ${JSON.stringify(registryFile)} }),
      runFfprobeImpl: (bin, file, o) => file.includes('.ssak_tmp_')
        ? new Promise(() => { console.log('VALIDATING'); setInterval(() => {}, 1000); })
        : runFfprobe(bin, file, o),
    }).transcode({ input, presetKey: 'web-720p' }).then((r) => console.log('END', JSON.stringify(r)));`;
  const child = spawn(process.execPath, ['-e', script], { windowsHide: true });
  await new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (c) => { out += c; if (out.includes('VALIDATING')) resolve(); });
    child.on('close', () => reject(new Error(`예상보다 일찍 끝남: ${out}`)));
  });
  const closed = new Promise((resolve) => child.on('close', resolve));
  child.removeAllListeners('close');
  const exited = new Promise((resolve) => child.on('exit', resolve));
  child.kill('SIGKILL');
  await Promise.race([closed, exited]);

  const temps = fs.readdirSync(work).filter((f) => f.startsWith('.ssak_tmp_'));
  assert.equal(temps.length, 1);
  assert.ok(fs.statSync(path.join(work, temps[0])).size > 1000);
  // 이름 형식이 똑같아도 장부에 없으면 사용자 파일이다.
  const lookalike = path.join(work, '.ssak_tmp_1234_0123456789ab.mp4');
  fs.writeFileSync(lookalike, '사용자 파일');

  assert.deepEqual(new TempRegistry({ file: registryFile }).sweep(), { removed: 1, pending: 0 });
  assert.deepEqual(fs.readdirSync(work).sort(), ['.ssak_tmp_1234_0123456789ab.mp4', '영상.mp4']);
  assert.deepEqual(JSON.parse(fs.readFileSync(registryFile, 'utf8')).items, []);
});

// 이미 끝난 다른 실행이 남긴 것처럼 장부와 임시 파일을 만든다.
function leaveTemps(registryFile, work, count) {
  const r = spawnSync(process.execPath, ['-e', `
    const { TempRegistry } = require(${JSON.stringify(path.join(ROOT, 'electron/temp-registry.js'))});
    const registry = new TempRegistry({ file: ${JSON.stringify(registryFile)} });
    const temps = [];
    for (let i = 0; i < ${count}; i++) temps.push(registry.create(${JSON.stringify(work)}, '.mp4').path);
    console.log(JSON.stringify(temps));`], { windowsHide: true, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

function swapFile(target, contents = '사용자 파일') {
  const other = path.join(path.dirname(target), `swap-${path.basename(target)}`);
  fs.writeFileSync(other, contents);
  fs.renameSync(other, target);
}

test('임시 파일 장부: 바꿔치기 된 파일과 조작된 경로는 지우지 않는다', () => {
  const work = path.join(dir, '장부');
  fs.mkdirSync(work);
  const file = path.join(work, 'registry.json');
  const [gone, swapped, left] = leaveTemps(file, work, 3);
  fs.unlinkSync(gone);
  swapFile(swapped);

  const user = path.join(work, '가족영상.mp4');
  fs.writeFileSync(user, '사용자 파일');
  const st = fs.statSync(user, { bigint: true });
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(raw.items.length, 3);
  raw.items.push({ path: user, id: `${st.dev}:${st.ino}` }, null, { path: 3 });
  fs.writeFileSync(file, JSON.stringify(raw));

  assert.deepEqual(new TempRegistry({ file }).sweep(), { removed: 1, pending: 0 });
  assert.equal(fs.existsSync(left), false);
  assert.equal(fs.readFileSync(swapped, 'utf8'), '사용자 파일');
  assert.equal(fs.readFileSync(user, 'utf8'), '사용자 파일');
  fs.writeFileSync(file, '{깨진 장부');
  assert.deepEqual(new TempRegistry({ file }).sweep(), { removed: 0, pending: 0 });
});

test('임시 파일 장부: 정션이나 .. 를 거친 경로로는 다른 폴더의 파일을 지우지 않는다', () => {
  const work = path.join(dir, '정션');
  const real = path.join(work, '진짜');
  fs.mkdirSync(real, { recursive: true });
  const file = path.join(work, 'registry.json');
  const [temp] = leaveTemps(file, real, 1);
  const [entry] = JSON.parse(fs.readFileSync(file, 'utf8')).items;
  const link = path.join(work, '연결');
  fs.symlinkSync(real, link, 'junction');
  const name = path.basename(temp);
  for (const forged of [path.join(link, name), `${real}${path.sep}..${path.sep}진짜${path.sep}${name}`]) {
    fs.writeFileSync(file, JSON.stringify({ version: 1, items: [{ path: forged, id: entry.id }] }));
    assert.equal(new TempRegistry({ file }).sweep().removed, 0, forged);
    assert.equal(fs.existsSync(temp), true, forged);
  }
  // 작업하던 폴더가 통째로 정션으로 바뀐 경우
  const moved = path.join(work, '옮김');
  fs.renameSync(real, moved);
  fs.symlinkSync(moved, real, 'junction');
  fs.writeFileSync(file, JSON.stringify({ version: 1, items: [entry] }));
  assert.equal(new TempRegistry({ file }).sweep().removed, 0);
  assert.equal(fs.existsSync(path.join(moved, name)), true);
});

test('임시 파일 장부: 살아 있는 다른 실행이 쓰는 파일은 남기고, 서로의 기록도 지우지 않는다', async (t) => {
  const work = path.join(dir, '두실행');
  fs.mkdirSync(work);
  const file = path.join(work, 'registry.json');
  const child = spawn(process.execPath, ['-e', `
    const { TempRegistry } = require(${JSON.stringify(path.join(ROOT, 'electron/temp-registry.js'))});
    console.log(new TempRegistry({ file: ${JSON.stringify(file)} }).create(${JSON.stringify(work)}, '.mp4').path);
    setInterval(() => {}, 1000);`], { windowsHide: true });
  t.after(() => child.kill('SIGKILL')); // 중간에 실패해도 남지 않게 한다
  const theirs = await new Promise((resolve) => child.stdout.once('data', (c) => resolve(String(c).trim())));

  const mine = new TempRegistry({ file });
  const temp = mine.create(work, '.mp4');
  assert.deepEqual(mine.sweep(), { removed: 0, pending: 1 });
  // 같은 프로세스의 다른 장부가 만든 파일도 쓰는 중으로 본다.
  assert.deepEqual(new TempRegistry({ file }).sweep(), { removed: 0, pending: 2 });
  assert.equal(fs.existsSync(theirs) && fs.existsSync(temp.path), true);
  assert.equal(await mine.remove(temp), 'gone');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).items.map((e) => e.path), [theirs]);

  const exited = new Promise((resolve) => child.on('exit', resolve));
  child.kill('SIGKILL');
  await exited;
  assert.deepEqual(mine.sweep(), { removed: 1, pending: 0 });
  assert.equal(fs.existsSync(theirs), false);
});

test('이미 있는 이름에는 쓰지 않고 다른 이름을 고른다', () => {
  const work = path.join(dir, '겹침');
  fs.mkdirSync(work);
  let taken = null;
  const fsModule = { ...fs, openSync(target, flags) {
    if (!taken) { taken = target; fs.writeFileSync(target, '사용자 파일'); }
    return fs.openSync(target, flags);
  } };
  const registry = new TempRegistry({ fsModule });
  const temp = registry.create(work, '.mp4');
  assert.notEqual(temp.path, taken);
  assert.equal(registry.removeSync(temp), 'gone');
  assert.equal(fs.readFileSync(taken, 'utf8'), '사용자 파일');
});

test('임시 파일 장부: 지우지 못한 파일은 그대로 두고 장부에도 남긴다', () => {
  const work = path.join(dir, '못지움');
  fs.mkdirSync(work);
  const file = path.join(work, 'registry.json');
  const registry = new TempRegistry({ file });
  const temp = registry.create(work, '.mp4');
  const busyFs = { ...fs, unlinkSync: () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); } };
  const busyRegistry = new TempRegistry({ file, fsModule: busyFs, warn: () => {} });
  assert.equal(busyRegistry.removeSync(temp), 'busy');
  assert.equal(fs.existsSync(temp.path), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).items.map((e) => e.path), [temp.path]);
  assert.equal(new TempRegistry({ file }).removeSync(temp), 'gone');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).items, []);
});

// 임시 파일이 남의 파일로 바뀌는 순간마다: 검증 중 취소, 검증 뒤 저장, 인코더 실패, 강제 정리
for (const when of ['검증 중 취소', '저장 직전', '인코더 실패', '강제 정리']) {
  test(`작업 중 바뀐 파일은 지우지도 결과로 내놓지도 않는다: ${when}`, async () => {
    const work = path.join(dir, `바뀜 ${when}`);
    fs.mkdirSync(work);
    const input = path.join(work, '영상.mp4');
    fs.writeFileSync(input, Buffer.alloc(4096));
    const used = [];
    const spawnImpl = (_bin, args) => {
      const proc = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), exitCode: 0 });
      const target = args.at(-1);
      used.push(target);
      setImmediate(() => {
        if (when === '인코더 실패' && used.length === 1) { swapFile(target); proc.emit('close', 1); return; }
        fs.writeFileSync(target, 'encoded');
        proc.emit('close', 0);
      });
      return proc;
    };
    const job = new TranscodeJob({
      ffmpegBin: 'fake', input, output: path.join(work, '영상_압축.mp4'), presetKey: 'web-720p', duration: 1,
      encoders: ['h264_mf', 'libopenh264'], spawnImpl,
      probeOutput: async (file) => {
        if (when !== '인코더 실패' && file === used[0]) {
          swapFile(file);
          if (when === '검증 중 취소') job.cancel();
          if (when === '강제 정리') job.cleanupSync();
        }
        return null;
      },
    });
    if (when === '인코더 실패') {
      assert.equal((await job.run()).ok, true);
      assert.notEqual(used[0], used[1]);
    } else {
      await assert.rejects(job.run(), { code: when === '검증 중 취소' ? 'ABORTED' : 'TEMP_REPLACED' });
      assert.equal(fs.existsSync(path.join(work, '영상_압축.mp4')), false);
    }
    assert.equal(fs.readFileSync(used[0], 'utf8'), '사용자 파일');
    assert.deepEqual(fs.readdirSync(work).filter((f) => f.startsWith('.ssak_tmp_')), [path.basename(used[0])]);
  });
}

test('이름이나 제목에 partial file 이 있어도 잘림으로 보지 않는다', real, async () => {
  const source = [...video(3), ...sound(3), ...H264, '-metadata', 'title=File ended prematurely: partial file'];
  for (const name of ['partial file demo.mp4', 'File ended prematurely.mkv']) {
    const res = await compress(make(name, source), 'web-720p');
    assert.equal(res.ok, true, res.message);
    assert.equal(res.integrityWarning, null);
  }
  for (const line of [
    '[in#0/mov,mp4,m4a,3gp,3g2,mj2 @ 000002769c26ca80] stream 1, offset 0x5c445: partial file',
    '[in#0/matroska,webm @ 000002825d34ca40] File ended prematurely',
    '[matroska,webm @ 0x55d0c8] File ended prematurely at pos. 1234 (0x4d2)',
  ]) assert.match(line, PREMATURE_END_RE);
});

test('길이 정보가 없는 WebM 도 길이를 재서 목표 크기에 맞춘다', real, async () => {
  const input = make('길이없음목표.webm', [...video(6), ...sound(6), ...VP8], { pipe: 'webm' });
  assert.ok(Math.abs(await measureDuration(FFMPEG, input) - 6) < 0.3);
  for (const preset of ['discord-10mb', 'bitrate-half']) {
    const res = await compress(input, preset);
    assert.equal(res.ok, true, `${preset}: ${res.code} ${res.message}`);
    assert.ok(Math.abs(parseFloat(probe(res.output).format.duration) - 6) < 0.3);
  }
  const garbage = path.join(dir, '못재는.webm');
  fs.writeFileSync(garbage, Buffer.alloc(2048));
  assert.equal(await measureDuration(FFMPEG, garbage), 0);
  const abort = new AbortController();
  const measuring = measureDuration(FFMPEG, input, { signal: abort.signal });
  abort.abort();
  await assert.rejects(measuring, { code: 'ABORTED' });
});

test('들어 있지 않은 구성 요소를 라이선스 목록에 적지 않는다', () => {
  const text = fs.readFileSync(path.join(ROOT, 'THIRD_PARTY_LICENSES.md'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies, undefined);
  assert.doesNotMatch(text, /electron-updater/);
});
