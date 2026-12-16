'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const { TranscodeManager } = require('../electron/job-manager');
const { TempRegistry } = require('../electron/temp-registry');
const { assessStreamIntegrity, sourceStreamSpan, STREAM_MAP_RE } = require('../electron/integrity');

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

test('임시 파일 장부: 바꿔치기 된 파일, 조작된 경로, 쓰는 중인 파일은 지우지 않는다', () => {
  const work = path.join(dir, '장부');
  fs.mkdirSync(work);
  const file = path.join(work, 'registry.json');
  const temp = (hex) => path.join(work, `.ssak_tmp_10_${hex.repeat(12)}.mp4`);

  const first = new TempRegistry({ file });
  for (const hex of ['a', 'b', 'c']) first.claim(temp(hex));
  assert.deepEqual(first.sweep(), { removed: 0, pending: 0 }, '이번 실행이 쓰는 파일은 남긴다');
  fs.unlinkSync(temp('a'));
  first.release(temp('a'));
  // 같은 경로에 다른 파일이 들어온 경우
  fs.writeFileSync(path.join(work, 'new'), '사용자 파일');
  fs.renameSync(path.join(work, 'new'), temp('b'));

  const user = path.join(work, '가족영상.mp4');
  fs.writeFileSync(user, '사용자 파일');
  const st = fs.statSync(user, { bigint: true });
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(raw.items.length, 2);
  raw.items.push({ path: user, id: `${st.dev}:${st.ino}` }, null, { path: 3 });
  fs.writeFileSync(file, JSON.stringify(raw));

  assert.deepEqual(new TempRegistry({ file }).sweep(), { removed: 1, pending: 0 });
  assert.equal(fs.existsSync(temp('c')), false);
  assert.equal(fs.readFileSync(temp('b'), 'utf8'), '사용자 파일');
  assert.equal(fs.readFileSync(user, 'utf8'), '사용자 파일');
  fs.writeFileSync(file, '{깨진 장부');
  assert.deepEqual(new TempRegistry({ file }).sweep(), { removed: 0, pending: 0 });
});
