'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  TranscodeJob,
  targetBitrateKbps,
  assessTargetFit,
  computeRetryParams,
  computeTranscodeTimeoutMs,
  encRateArgs,
  encQualityArgs,
  mfQualityFromCrf,
  scaleFilter,
  reserveOutputPath,
  commitOutputWithoutOverwrite,
  assessOutputIntegrity,
  MAX_SAFE_VIDEO_KBPS,
  PRESET_MAP,
} = require('../electron/transcode');

const ROOT = path.resolve(__dirname, '..');
const REAL_FFMPEG = path.join(ROOT, 'resources', 'bin', 'ffmpeg.exe');
const REAL_FFPROBE = path.join(ROOT, 'resources', 'bin', 'ffprobe.exe');
const HAS_REAL_FFMPEG = process.platform === 'win32' && fs.existsSync(REAL_FFMPEG) && fs.existsSync(REAL_FFPROBE);

function probeFormatDuration(filePath) {
  const r = spawnSync(REAL_FFPROBE, [
    '-v', 'error',
    '-print_format', 'json',
    '-show_format',
    filePath,
  ], { windowsHide: true, encoding: 'utf8' });
  if (r.status !== 0) return 0;
  try {
    return parseFloat(JSON.parse(r.stdout)?.format?.duration) || 0;
  } catch {
    return 0;
  }
}

function runRealFfmpeg(args, label) {
  const r = spawnSync(REAL_FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { windowsHide: true, encoding: 'utf8' });
  assert.equal(r.status, 0, `failed to synthesize ${label}: ${r.stderr}`);
}

function createFakeSpawn(handlers) {
  let callIndex = 0;
  return (_bin, args) => {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.pid = 99900 + callIndex;
    proc.exitCode = null;
    proc.signalCode = null;
    proc.killed = false;
    proc.kill = () => {
      proc.killed = true;
      proc.signalCode = 'SIGTERM';
      setImmediate(() => proc.emit('close', null));
    };
    const handler = handlers[Math.min(callIndex, handlers.length - 1)];
    callIndex++;
    setImmediate(() => handler(proc, args));
    return proc;
  };
}

test('targetBitrateKbps and assessTargetFit warn when video cannot physically fit target size', () => {
  assert.throws(() => targetBitrateKbps({ targetBytes: 10e6, durationSec: 0 }), /영상 길이/);

  // 60s into Discord 10MB -> easily feasible (~1180 kbps video)
  const okFit = assessTargetFit({ presetKey: 'discord-10mb', durationSec: 60 });
  assert.equal(okFit.isTargetPreset, true);
  assert.equal(okFit.feasible, true);
  assert.equal(okFit.warning, null);
  assert.ok(okFit.videoKbps > 800);

  // 1800s (30 minutes) into Discord 10MB -> physically impossible
  const impossible = assessTargetFit({ presetKey: 'discord-10mb', durationSec: 1800 });
  assert.equal(impossible.feasible, false);
  assert.ok(impossible.minPossibleBytes > PRESET_MAP['discord-10mb'].targetBytes);
  assert.match(impossible.warning, /초과할 수 있어요/);

  // Non-target preset returns feasible=true without warning
  const yt = assessTargetFit({ presetKey: 'youtube-1080p', durationSec: 3600 });
  assert.equal(yt.isTargetPreset, false);
  assert.equal(yt.feasible, true);
});

test('M1: assessTargetFit caps bitrate by source size/bitrate and safely clamps ultra-short videos', () => {
  // 30s 54.49MB -> Kakao 300MB must NOT inflate to ~73Mbps
  const fit30s = assessTargetFit({
    presetKey: 'kakao-300mb',
    durationSec: 30,
    inputSize: Math.round(54.49 * 1024 * 1024),
    inputBitrate: 15236000,
    inputVideoBitrate: 15000000,
  });
  assert.equal(fit30s.alreadyUnderTarget, true);
  assert.equal(fit30s.cappedBySource, true);
  assert.ok(fit30s.videoKbps <= 13600, `expected <= 13600 kbps, got ${fit30s.videoKbps}`);
  assert.match(fit30s.infoNote, /이미 목표 용량/);

  // 5s 1.40MB -> Discord 10MB must stay under source bitrate (~2.3Mbps)
  const fit5s = assessTargetFit({
    presetKey: 'discord-10mb',
    durationSec: 5,
    inputSize: Math.round(1.40 * 1024 * 1024),
  });
  assert.equal(fit5s.alreadyUnderTarget, true);
  assert.ok(fit5s.videoKbps < 2200, `expected < 2200 kbps, got ${fit5s.videoKbps}`);

  // Ultra-short videos (0.1s, 0.5s, 1s, 1.8s, 2s) without inputSize must stay safely under int32 limit
  for (const dur of [0.1, 0.5, 1.0, 1.8, 2.0]) {
    const fitShort = assessTargetFit({ presetKey: 'kakao-300mb', durationSec: dur });
    assert.ok(fitShort.videoKbps <= MAX_SAFE_VIDEO_KBPS, `duration ${dur}s exceeded cap: ${fitShort.videoKbps}`);
    const rateArgs = encRateArgs('h264_mf', fitShort.videoKbps);
    const bufIdx = rateArgs.indexOf('-bufsize');
    const bufKbps = parseInt(rateArgs[bufIdx + 1], 10);
    assert.ok(bufKbps * 1000 < 2147483647, `bufsize ${bufKbps}k overflows int32`);
  }
});

test('computeRetryParams lowers bitrate on overshoot and skips when already within target', () => {
  const preset = PRESET_MAP['discord-10mb'];
  const noRetry = computeRetryParams({
    preset,
    firstPassVideoKbps: 900,
    firstPassAudioKbps: 96,
    actualBytes: 9 * 1024 * 1024,
  });
  assert.equal(noRetry.canRetry, false);

  const retry = computeRetryParams({
    preset,
    firstPassVideoKbps: 900,
    firstPassAudioKbps: 96,
    actualBytes: 12 * 1024 * 1024,
  });
  assert.equal(retry.canRetry, true);
  assert.ok(retry.videoKbps < 900);
  assert.ok(retry.audioKbps <= 64);
  assert.equal(retry.maxWidth, 854);
});

test('target size plan lowers resolution, fps, and audio bitrate for long durations', () => {
  const source = { inputSize: 200 * 1024 * 1024, inputBitrate: 8_000_000, inputVideoBitrate: 7_800_000, inputAudioBitrate: 128_000 };
  const fit4min = assessTargetFit({ presetKey: 'discord-10mb', durationSec: 240, ...source });
  assert.equal(fit4min.feasible, true);
  assert.ok(fit4min.videoKbps >= 150 && fit4min.videoKbps <= 300, `unexpected 4min videoKbps ${fit4min.videoKbps}`);
  assert.ok(fit4min.audioKbps <= 64, `unexpected 4min audioKbps ${fit4min.audioKbps}`);
  assert.ok(fit4min.maxWidth <= 854, `unexpected 4min maxWidth ${fit4min.maxWidth}`);
  assert.ok(fit4min.fps <= 30, `unexpected 4min fps ${fit4min.fps}`);
  assert.match(fit4min.warning || '', /영상이 길어서 화질이 많이 낮아져요/);
  assert.match(fit4min.warning || '', /화면 크기 \d+p 정도/, 'px 숫자 대신 480p 같은 말로 알려야 한다');
  assert.doesNotMatch(fit4min.warning || '', /px/);

  const fit10min = assessTargetFit({ presetKey: 'discord-10mb', durationSec: 600, ...source });
  assert.equal(fit10min.feasible, true);
  assert.ok(fit10min.videoKbps >= 60 && fit10min.videoKbps <= 120, `unexpected 10min videoKbps ${fit10min.videoKbps}`);
  assert.ok(fit10min.audioKbps <= 48, `unexpected 10min audioKbps ${fit10min.audioKbps}`);
  assert.ok(fit10min.maxWidth <= 480, `unexpected 10min maxWidth ${fit10min.maxWidth}`);
  assert.ok(fit10min.fps <= 12, `unexpected 10min fps ${fit10min.fps}`);
  assert.match(fit10min.warning || '', /영상이 길어서 화질이 많이 낮아져요/);

  const fit1min25 = assessTargetFit({ presetKey: 'discord-25mb', durationSec: 60, ...source });
  assert.equal(fit1min25.feasible, true);
  assert.ok(fit1min25.maxWidth >= 1280, `unexpected 1min25 maxWidth ${fit1min25.maxWidth}`);
  assert.equal(fit1min25.warning, null);
});

test('computeRetryParams lowers resolution and fps together with bitrate on repeated overshoot', () => {
  const preset = PRESET_MAP['discord-10mb'];
  const first = computeRetryParams({
    preset,
    firstPassVideoKbps: 273,
    firstPassAudioKbps: 48,
    firstPassMaxWidth: 854,
    firstPassFps: 30,
    actualBytes: Math.floor(preset.targetBytes * 1.7),
  });
  assert.equal(first.canRetry, true);
  assert.ok(first.videoKbps < 273, `videoKbps ${first.videoKbps}`);
  assert.ok(first.maxWidth < 854, `maxWidth ${first.maxWidth}`);
  assert.ok(first.fps < 30, `fps ${first.fps}`);
  assert.ok(first.audioKbps <= 48);

  const second = computeRetryParams({
    preset,
    firstPassVideoKbps: first.videoKbps,
    firstPassAudioKbps: first.audioKbps,
    firstPassMaxWidth: first.maxWidth,
    firstPassFps: first.fps,
    actualBytes: Math.floor(preset.targetBytes * 1.5),
  });
  assert.equal(second.canRetry, true);
  assert.ok(second.videoKbps <= first.videoKbps);
  assert.ok(second.maxWidth <= first.maxWidth && second.fps <= first.fps);
  assert.ok(second.maxWidth < first.maxWidth || second.fps < first.fps || second.videoKbps < first.videoKbps);
});

test('encRateArgs enables encoder rate control so libopenh264 and h264_mf follow the bitrate', () => {
  const openh264 = encRateArgs('libopenh264', 225);
  assert.ok(openh264.includes('-b:v') && openh264.includes('225k'));
  assert.deepEqual(openh264.slice(openh264.indexOf('-rc_mode'), openh264.indexOf('-rc_mode') + 2), ['-rc_mode', 'bitrate']);
  const mf = encRateArgs('h264_mf', 225);
  assert.deepEqual(mf.slice(mf.indexOf('-rate_control'), mf.indexOf('-rate_control') + 2), ['-rate_control', 'cbr']);
});

test('reserveOutputPath chooses unique filenames without creating placeholder files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-reserve-'));
  try {
    const p1 = reserveOutputPath({ dir, baseName: 'clip', ext: '.mp4' });
    assert.equal(path.basename(p1), 'clip_압축.mp4');
    assert.equal(fs.existsSync(p1), false);
    fs.writeFileSync(p1, 'already used by someone else');
    const p2 = reserveOutputPath({ dir, baseName: 'clip', ext: '.mp4' });
    assert.equal(path.basename(p2), 'clip_압축_2.mp4');
    assert.equal(fs.existsSync(p2), false);
    assert.equal(fs.readFileSync(p1, 'utf8'), 'already used by someone else');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TranscodeJob chooses a new output name instead of overwriting a foreign file at the default path', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-no-overwrite-'));
  try {
    const input = path.join(dir, 'movie.mp4');
    fs.writeFileSync(input, Buffer.alloc(4096));
    const output = reserveOutputPath({ dir, baseName: 'movie', ext: '.mp4' });
    const foreignContents = 'USER FILE THAT MUST SURVIVE';

    const spawnImpl = createFakeSpawn([
      (proc, args) => {
        const tmpOut = args[args.length - 1];
        fs.writeFileSync(output, foreignContents);
        fs.writeFileSync(tmpOut, 'compressed-result');
        proc.stderr.emit('data', Buffer.from('time=00:00:01.00 bitrate=100kbits/s\n'));
        proc.emit('close', 0);
      },
    ]);

    const job = new TranscodeJob({
      ffmpegBin: 'fake-ffmpeg',
      input,
      output,
      presetKey: 'web-720p',
      duration: 1,
      encoders: ['libopenh264'],
      spawnImpl,
    });

    const result = await job.run();
    assert.equal(result.ok, true);
    assert.equal(path.basename(result.output), 'movie_압축_2.mp4');
    assert.equal(fs.readFileSync(output, 'utf8'), foreignContents);
    assert.equal(fs.readFileSync(result.output, 'utf8'), 'compressed-result');
    assert.equal(fs.readdirSync(dir).some((f) => f.startsWith('.ssak_tmp_')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ffmpeg receives tricky file names as one literal argument and is never run through a shell', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-args-'));
  try {
    const trickyName = `a & b 'c' ; $(echo hi) %PATH% ^ ! @ # [x] {y} ~ + = , 한글.mp4`;
    const input = path.join(dir, trickyName);
    fs.writeFileSync(input, Buffer.alloc(1024));
    const output = reserveOutputPath({ dir, baseName: 'out', ext: '.mp4' });
    const calls = [];

    const spawnImpl = (_bin, args, options) => {
      calls.push({ args, options });
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.pid = 99123;
      proc.exitCode = null;
      proc.signalCode = null;
      proc.kill = () => { proc.signalCode = 'SIGTERM'; setImmediate(() => proc.emit('close', null)); };
      setImmediate(() => {
        fs.writeFileSync(args[args.length - 1], 'encoded');
        proc.stderr.emit('data', Buffer.from('time=00:00:01.00 bitrate=100kbits/s\n'));
        proc.emit('close', 0);
      });
      return proc;
    };

    const job = new TranscodeJob({
      ffmpegBin: 'fake-ffmpeg',
      input,
      output,
      presetKey: 'web-720p',
      duration: 1,
      encoders: ['libopenh264'],
      spawnImpl,
    });
    const result = await job.run();

    assert.equal(result.ok, true);
    assert.equal(calls.length, 1);
    const { args, options } = calls[0];
    assert.equal(options.shell, undefined);
    assert.equal(options.windowsHide, true);
    assert.equal(args.includes('-nostdin'), true);
    const inputIndex = args.indexOf('-i');
    assert.ok(inputIndex >= 0);
    assert.equal(args[inputIndex + 1], input);
    assert.equal(args.filter((arg) => arg.includes(trickyName)).length, 1);
    assert.match(args[args.length - 1], /^.*\.ssak_tmp_\d+_[0-9a-f]{12}\.mp4$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TranscodeJob cancellation does not delete a foreign file at the default output path', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-cancel-foreign-'));
  try {
    const input = path.join(dir, 'movie.mp4');
    fs.writeFileSync(input, Buffer.alloc(4096));
    const output = reserveOutputPath({ dir, baseName: 'movie', ext: '.mp4' });
    const foreignContents = 'USER FILE THAT MUST SURVIVE';
    let job = null;

    const spawnImpl = createFakeSpawn([
      (proc, args) => {
        const tmpOut = args[args.length - 1];
        fs.writeFileSync(output, foreignContents);
        fs.writeFileSync(tmpOut, 'partial');
        setImmediate(() => job.cancel());
      },
    ]);

    job = new TranscodeJob({
      ffmpegBin: 'fake-ffmpeg',
      input,
      output,
      presetKey: 'web-720p',
      duration: 1,
      encoders: ['libopenh264'],
      spawnImpl,
    });

    await assert.rejects(() => job.run(), (err) => err && err.code === 'ABORTED' && err.cancelled === true);
    assert.equal(fs.existsSync(output), true);
    assert.equal(fs.readFileSync(output, 'utf8'), foreignContents);
    assert.equal(fs.readdirSync(dir).some((f) => f.startsWith('.ssak_tmp_')), false);
    assert.equal(fs.existsSync(path.join(dir, 'movie_압축_2.mp4')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('assessOutputIntegrity flags truncated inputs but accepts normal, unknown, or slightly variable durations', () => {
  const truncated = assessOutputIntegrity({ declaredDuration: 10, readDuration: 4.4, outputDuration: 4.3 });
  assert.equal(truncated.ok, false);
  assert.equal(truncated.declaredDuration, 10);

  assert.equal(assessOutputIntegrity({ declaredDuration: 10, readDuration: 4.4, outputDuration: 10 }).ok, false);
  assert.equal(assessOutputIntegrity({ declaredDuration: 10, readDuration: 9.8, outputDuration: 4.3 }).ok, false);
  assert.equal(assessOutputIntegrity({ declaredDuration: 10, readDuration: 9.7, outputDuration: 9.6 }).ok, true);
  assert.equal(assessOutputIntegrity({ declaredDuration: 0.5, readDuration: 0.48, outputDuration: 0.48 }).ok, true);
  assert.equal(assessOutputIntegrity({ declaredDuration: 0, readDuration: 0, outputDuration: 2 }).ok, true);
  assert.equal(assessOutputIntegrity({ declaredDuration: 10, readDuration: 0, outputDuration: 9.8 }).ok, true);
});

test('TranscodeJob retries once on target overshoot and succeeds when retry fits', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-retry-ok-'));
  try {
    const input = path.join(dir, 'sample.mp4');
    fs.writeFileSync(input, Buffer.alloc(1024));
    const output = reserveOutputPath({ dir, baseName: 'sample', ext: '.mp4' });
    const targetBytes = PRESET_MAP['discord-10mb'].targetBytes;

    const stages = [];
    const spawnImpl = createFakeSpawn([
      // Pass 1: produces 11.5 MB (> 10 MB)
      (proc, args) => {
        const outFile = args[args.length - 1];
        fs.writeFileSync(outFile, Buffer.alloc(Math.floor(targetBytes * 1.15)));
        proc.stderr.emit('data', Buffer.from('time=00:01:00.00 bitrate=1200kbits/s\n'));
        proc.emit('close', 0);
      },
      // Pass 2 (auto retry): produces 8.5 MB (<= 10 MB)
      (proc, args) => {
        const outFile = args[args.length - 1];
        fs.writeFileSync(outFile, Buffer.alloc(Math.floor(targetBytes * 0.85)));
        proc.stderr.emit('data', Buffer.from('time=00:01:00.00 bitrate=800kbits/s\n'));
        proc.emit('close', 0);
      },
    ]);

    const job = new TranscodeJob({
      ffmpegBin: 'fake-ffmpeg',
      input,
      output,
      presetKey: 'discord-10mb',
      duration: 60,
      inputSize: 20 * 1024 * 1024,
      encoders: ['libopenh264'],
      spawnImpl,
      onProgress: (p) => stages.push(p.stage),
    });

    const result = await job.run();
    assert.equal(result.ok, true);
    assert.equal(result.retried, true);
    assert.equal(result.exceededTarget, false);
    assert.equal(result.largerThanInput, false);
    assert.equal(result.warning, null);
    assert.ok(result.outSize <= targetBytes);
    assert.ok(stages.includes('retry'));
    assert.ok(stages.includes('verify'));
    assert.ok(stages.includes('save'));
    // Temp files should be cleaned up; only sample.mp4 + sample_압축.mp4 remain
    const remaining = fs.readdirSync(dir).sort();
    assert.deepEqual(remaining, ['sample.mp4', 'sample_압축.mp4']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TranscodeJob reports honest exceededTarget warning when retry still exceeds target', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-retry-over-'));
  try {
    const input = path.join(dir, 'long.mp4');
    fs.writeFileSync(input, Buffer.alloc(1024));
    const output = reserveOutputPath({ dir, baseName: 'long', ext: '.mp4' });
    const targetBytes = PRESET_MAP['discord-10mb'].targetBytes;

    const spawnImpl = createFakeSpawn([
      (proc, args) => {
        fs.writeFileSync(args[args.length - 1], Buffer.alloc(Math.floor(targetBytes * 1.3)));
        proc.emit('close', 0);
      },
      (proc, args) => {
        fs.writeFileSync(args[args.length - 1], Buffer.alloc(Math.floor(targetBytes * 1.1)));
        proc.emit('close', 0);
      },
    ]);

    const job = new TranscodeJob({
      ffmpegBin: 'fake-ffmpeg',
      input,
      output,
      presetKey: 'discord-10mb',
      duration: 60,
      inputSize: 30 * 1024 * 1024,
      encoders: ['libopenh264'],
      spawnImpl,
    });

    const result = await job.run();
    assert.equal(result.ok, true);
    assert.equal(result.retried, true);
    assert.equal(result.exceededTarget, true);
    assert.match(result.warning, /목표 용량 초과/);
    assert.equal(result.outSize, Math.floor(targetBytes * 1.1));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TranscodeJob retries up to 3 times, lowers the plan each time, and keeps the fitting result', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-retry-3-'));
  try {
    const input = path.join(dir, 'sample.mp4');
    fs.writeFileSync(input, Buffer.alloc(1024));
    const output = reserveOutputPath({ dir, baseName: 'sample', ext: '.mp4' });
    const targetBytes = PRESET_MAP['discord-10mb'].targetBytes;
    const sizes = [1.7, 1.4, 1.1, 0.95].map((factor) => Math.floor(targetBytes * factor));
    const calls = [];
    const retryEvents = [];
    const spawnImpl = createFakeSpawn(sizes.map((size) => (proc, args) => {
      calls.push(args);
      fs.writeFileSync(args[args.length - 1], Buffer.alloc(size));
      proc.stderr.emit('data', Buffer.from('time=00:00:30.00\n'));
      proc.emit('close', 0);
    }));

    const job = new TranscodeJob({
      ffmpegBin: 'fake-ffmpeg',
      input,
      output,
      presetKey: 'discord-10mb',
      duration: 60,
      inputSize: 20 * 1024 * 1024,
      inputVideoBitrate: 2_500_000,
      encoders: ['libopenh264'],
      spawnImpl,
      onProgress: (p) => { if (p.stage === 'retry') retryEvents.push(p); },
    });

    const result = await job.run();
    assert.equal(result.ok, true);
    assert.equal(calls.length, 4, `expected 1 primary + 3 retries, got ${calls.length}`);
    assert.deepEqual(retryEvents.filter((p) => p.attempt != null).map((p) => p.attempt), [2, 3, 4]);
    assert.equal(result.retried, true);
    assert.equal(result.exceededTarget, false);
    assert.equal(result.outSize, sizes[3]);
    const bitrates = calls.map((args) => parseInt(args[args.indexOf('-b:v') + 1], 10));
    assert.ok(bitrates[1] < bitrates[0] && bitrates[2] <= bitrates[1] && bitrates[3] <= bitrates[2], `bitrates ${bitrates}`);
    assert.ok(calls[3].join(' ').includes('fps=') || calls[3].includes('-vf'), 'retry filter present');
    const vf = (args) => args[args.indexOf('-vf') + 1];
    assert.match(vf(calls[0]), /min\(1280,/);
    assert.doesNotMatch(vf(calls[3]), /min\(1280,/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TranscodeJob stops after 3 retries and keeps the smallest result when still over target', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-retry-max-'));
  try {
    const input = path.join(dir, 'long.mp4');
    fs.writeFileSync(input, Buffer.alloc(1024));
    const output = reserveOutputPath({ dir, baseName: 'long', ext: '.mp4' });
    const targetBytes = PRESET_MAP['discord-10mb'].targetBytes;
    const sizes = [1.6, 1.4, 1.2, 1.1, 0.8].map((factor) => Math.floor(targetBytes * factor));
    const calls = [];
    const spawnImpl = createFakeSpawn(sizes.map((size) => (proc, args) => {
      calls.push(args);
      fs.writeFileSync(args[args.length - 1], Buffer.alloc(size));
      proc.emit('close', 0);
    }));

    const job = new TranscodeJob({
      ffmpegBin: 'fake-ffmpeg',
      input,
      output,
      presetKey: 'discord-10mb',
      duration: 240,
      inputSize: 100 * 1024 * 1024,
      inputVideoBitrate: 3_500_000,
      encoders: ['libopenh264'],
      spawnImpl,
    });

    const result = await job.run();
    assert.equal(result.ok, true);
    assert.equal(calls.length, 4, `expected 1 primary + 3 retries, got ${calls.length}`);
    assert.equal(result.retried, true);
    assert.equal(result.exceededTarget, true);
    assert.equal(result.outSize, sizes[3]);
    assert.match(result.warning, /목표 용량 초과/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('presets that promise a size prefer libopenh264 over h264_mf when both are available', async () => {
  for (const presetKey of ['discord-10mb', 'bitrate-half']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-encoder-pref-'));
    try {
      const input = path.join(dir, 'sample.mp4');
      fs.writeFileSync(input, Buffer.alloc(1024));
      const output = reserveOutputPath({ dir, baseName: 'sample', ext: '.mp4' });
      const used = [];
      const spawnImpl = createFakeSpawn([
        (proc, args) => {
          used.push(args[args.indexOf('-c:v') + 1]);
          fs.writeFileSync(args[args.length - 1], Buffer.alloc(1024));
          proc.emit('close', 0);
        },
      ]);
      const job = new TranscodeJob({
        ffmpegBin: 'fake-ffmpeg',
        input,
        output,
        presetKey,
        duration: 60,
        inputBitrate: 1000000,
        encoders: ['h264_mf', 'libopenh264'],
        spawnImpl,
      });
      await job.run();
      assert.deepEqual(used, ['libopenh264']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('M1: TranscodeJob flags largerThanInput with honest warning when output grows beyond input', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-larger-'));
  try {
    const input = path.join(dir, 'tiny.mp4');
    fs.writeFileSync(input, Buffer.alloc(500 * 1024));
    const output = reserveOutputPath({ dir, baseName: 'tiny', ext: '.mp4' });

    const spawnImpl = createFakeSpawn([
      (proc, args) => {
        fs.writeFileSync(args[args.length - 1], Buffer.alloc(700 * 1024));
        proc.emit('close', 0);
      },
      (proc, args) => {
        fs.writeFileSync(args[args.length - 1], Buffer.alloc(650 * 1024));
        proc.emit('close', 0);
      },
    ]);

    const job = new TranscodeJob({
      ffmpegBin: 'fake-ffmpeg',
      input,
      output,
      presetKey: 'kakao-300mb',
      duration: 5,
      encoders: ['libopenh264'],
      spawnImpl,
    });

    const result = await job.run();
    assert.equal(result.ok, true);
    assert.equal(result.exceededTarget, false);
    assert.equal(result.largerThanInput, true);
    assert.match(result.warning, /원본.*보다 커졌어요/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('retry is not reported as kept when the second pass fails to shrink the file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-retry-not-kept-'));
  try {
    const input = path.join(dir, 'tiny.mp4');
    fs.writeFileSync(input, Buffer.alloc(500 * 1024));
    const output = reserveOutputPath({ dir, baseName: 'tiny', ext: '.mp4' });

    const spawnImpl = createFakeSpawn([
      (proc, args) => {
        fs.writeFileSync(args[args.length - 1], Buffer.alloc(700 * 1024));
        proc.emit('close', 0);
      },
      (proc, args) => {
        fs.writeFileSync(args[args.length - 1], Buffer.alloc(750 * 1024));
        proc.emit('close', 0);
      },
    ]);

    const job = new TranscodeJob({
      ffmpegBin: 'fake-ffmpeg',
      input,
      output,
      presetKey: 'kakao-300mb',
      duration: 5,
      encoders: ['libopenh264'],
      spawnImpl,
    });

    const result = await job.run();
    assert.equal(result.ok, true);
    assert.equal(result.retried, false);
    assert.equal(result.outSize, 700 * 1024);
    assert.equal(result.largerThanInput, true);
    assert.match(result.warning, /700 KB/);
    assert.match(result.warning, /500 KB/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M5: TranscodeJob.cancel rejects with structured ABORTED code and cleans up files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-cancel-code-'));
  try {
    const input = path.join(dir, 'clip.mp4');
    fs.writeFileSync(input, Buffer.alloc(512));
    const output = reserveOutputPath({ dir, baseName: 'clip', ext: '.mp4' });

    let jobRef = null;
    const spawnImpl = createFakeSpawn([
      (proc, args) => {
        fs.writeFileSync(args[args.length - 1], Buffer.alloc(256));
        setTimeout(() => jobRef.cancel(), 20);
      },
    ]);

    jobRef = new TranscodeJob({
      ffmpegBin: 'fake-ffmpeg',
      input,
      output,
      presetKey: 'web-720p',
      duration: 30,
      encoders: ['libopenh264'],
      spawnImpl,
    });

    await assert.rejects(
      () => jobRef.run(),
      (err) => err && err.code === 'ABORTED' && err.cancelled === true,
    );
    assert.deepEqual(fs.readdirSync(dir), ['clip.mp4']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TranscodeJob enforces timeout and cleans up temporary output files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-timeout-'));
  try {
    const input = path.join(dir, 'hang.mp4');
    fs.writeFileSync(input, Buffer.alloc(512));
    const output = reserveOutputPath({ dir, baseName: 'hang', ext: '.mp4' });

    const spawnImpl = createFakeSpawn([
      (proc, args) => {
        fs.writeFileSync(args[args.length - 1], Buffer.alloc(256));
        // Never emit close unless killed
      },
    ]);

    const job = new TranscodeJob({
      ffmpegBin: 'fake-ffmpeg',
      input,
      output,
      presetKey: 'web-720p',
      duration: 30,
      encoders: ['libopenh264'],
      timeoutMs: 80,
      stallTimeoutMs: 5000,
      spawnImpl,
    });

    await assert.rejects(() => job.run(), (err) => err && err.code === 'TIMEOUT');
    assert.equal(fs.existsSync(output), false);
    assert.deepEqual(fs.readdirSync(dir), ['hang.mp4']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M6: stall watchdog fires when stderr emits noise without advancing time= or frame=', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-stall-'));
  try {
    const input = path.join(dir, 'stuck.mp4');
    fs.writeFileSync(input, Buffer.alloc(512));
    const output = reserveOutputPath({ dir, baseName: 'stuck', ext: '.mp4' });

    let spamTimer = null;
    const spawnImpl = createFakeSpawn([
      (proc, args) => {
        fs.writeFileSync(args[args.length - 1], Buffer.alloc(256));
        // Repeated stderr output with frozen time=00:00:01.00 must NOT reset stall timer
        spamTimer = setInterval(() => {
          proc.stderr.emit('data', Buffer.from('frame=   10 fps=0.0 time=00:00:01.00 warning: stuck\n'));
        }, 25);
        proc.on('close', () => clearInterval(spamTimer));
      },
    ]);

    const job = new TranscodeJob({
      ffmpegBin: 'fake-ffmpeg',
      input,
      output,
      presetKey: 'web-720p',
      duration: 0,
      encoders: ['libopenh264'],
      stallTimeoutMs: 120,
      spawnImpl,
    });

    await assert.rejects(() => job.run(), (err) => err && err.code === 'STALLED');
    clearInterval(spamTimer);
    assert.deepEqual(fs.readdirSync(dir), ['stuck.mp4']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('time spent asleep does not count as a stalled encoder', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-sleep-'));
  const realNow = Date.now;
  let slept = 0;
  Date.now = () => realNow() + slept;
  try {
    const input = path.join(dir, 'nap.mp4');
    fs.writeFileSync(input, Buffer.alloc(4096));
    const output = reserveOutputPath({ dir, baseName: 'nap', ext: '.mp4' });
    const spawnImpl = createFakeSpawn([
      (proc, args) => {
        fs.writeFileSync(args[args.length - 1], Buffer.alloc(256));
        setTimeout(() => { slept = 8 * 60 * 60 * 1000; }, 300);
        setTimeout(() => { proc.exitCode = 0; proc.emit('close', 0); }, 700);
      },
    ]);
    const job = new TranscodeJob({
      ffmpegBin: 'fake-ffmpeg',
      input,
      output,
      presetKey: 'web-720p',
      duration: 0,
      encoders: ['libopenh264'],
      timeoutMs: 60 * 60 * 1000,
      stallTimeoutMs: 600,
      spawnImpl,
    });
    const result = await job.run();
    assert.equal(result.output, output);
  } finally {
    Date.now = realNow;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M6: advancing time= resets stall watchdog and unknown/long duration is not cut off at 15m or 6h', async () => {
  // Unknown duration (0 / NaN) must be >= 24h (NOT 15 minutes)
  assert.ok(computeTranscodeTimeoutMs(0) >= 24 * 60 * 60 * 1000);
  assert.ok(computeTranscodeTimeoutMs(NaN) >= 24 * 60 * 60 * 1000);
  // 8-hour video (28800s) must NOT be cut off at 6 hours
  assert.ok(computeTranscodeTimeoutMs(28800) >= 24 * 60 * 60 * 1000);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-progress-'));
  try {
    const input = path.join(dir, 'slow.mp4');
    fs.writeFileSync(input, Buffer.alloc(1024));
    const output = reserveOutputPath({ dir, baseName: 'slow', ext: '.mp4' });

    const spawnImpl = createFakeSpawn([
      (proc, args) => {
        const outFile = args[args.length - 1];
        let sec = 1;
        const tick = setInterval(() => {
          proc.stderr.emit('data', Buffer.from(`frame=${sec * 10} time=00:00:0${sec}.00\n`));
          sec++;
          if (sec > 4) {
            clearInterval(tick);
            fs.writeFileSync(outFile, Buffer.alloc(512));
            proc.emit('close', 0);
          }
        }, 45);
      },
    ]);

    const job = new TranscodeJob({
      ffmpegBin: 'fake-ffmpeg',
      input,
      output,
      presetKey: 'web-720p',
      duration: 0,
      encoders: ['libopenh264'],
      stallTimeoutMs: 110,
      spawnImpl,
    });

    const res = await job.run();
    assert.equal(res.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TranscodeJob cancellation during post-encode output validation still stops before commit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-cancel-validation-'));
  try {
    const input = path.join(dir, 'movie.mp4');
    fs.writeFileSync(input, Buffer.alloc(4096));
    const output = reserveOutputPath({ dir, baseName: 'movie', ext: '.mp4' });
    let probeStarted = false;

    const spawnImpl = createFakeSpawn([
      (proc, args) => {
        fs.writeFileSync(args[args.length - 1], 'encoded');
        proc.stderr.emit('data', Buffer.from('time=00:00:01.00 bitrate=100kbits/s\n'));
        proc.emit('close', 0);
      },
    ]);
    const probeOutput = (_filePath, { signal } = {}) => new Promise((_resolve, reject) => {
      probeStarted = true;
      signal?.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.code = 'ABORTED';
        err.cancelled = true;
        reject(err);
      }, { once: true });
    });

    const job = new TranscodeJob({
      ffmpegBin: 'fake-ffmpeg',
      probeOutput,
      input,
      output,
      presetKey: 'web-720p',
      duration: 1,
      encoders: ['libopenh264'],
      spawnImpl,
    });

    const runPromise = job.run();
    for (let i = 0; i < 20 && !probeStarted; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(probeStarted, true);
    job.cancel();
    await assert.rejects(runPromise, (err) => err && err.code === 'ABORTED' && err.cancelled === true);
    assert.equal(fs.existsSync(output), false);
    assert.equal(fs.readdirSync(dir).some((f) => f.startsWith('.ssak_tmp_')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('h264_mf quality presets enable quality rate control and keep YouTube above web quality', () => {
  assert.deepEqual(encQualityArgs('h264_mf', 23), ['-rate_control', 'quality', '-quality', '70']);
  assert.deepEqual(encQualityArgs('h264_mf', 28), ['-rate_control', 'quality', '-quality', '50']);
  assert.ok(mfQualityFromCrf(23) > mfQualityFromCrf(28));

  const ytArgs = PRESET_MAP['youtube-1080p'].buildArgs({ input: 'in.mp4', output: 'out.mp4', enc: 'h264_mf' });
  const webArgs = PRESET_MAP['web-720p'].buildArgs({ input: 'in.mp4', output: 'out.mp4', enc: 'h264_mf' });
  assert.ok(ytArgs.includes('-rate_control'));
  assert.ok(webArgs.includes('-rate_control'));
  assert.notDeepEqual(
    ytArgs.slice(ytArgs.indexOf('-rate_control'), ytArgs.indexOf('-rate_control') + 4),
    webArgs.slice(webArgs.indexOf('-rate_control'), webArgs.indexOf('-rate_control') + 4),
  );
});

test('Minor 10: scaleFilter scales portrait videos along long edge with even dimensions', () => {
  const f = scaleFilter(1280);
  assert.match(f, /gte\(iw,ih\)/);
  assert.match(f, /trunc\(min\(1280,ih\)\/2\)\*2/);
});

test('M1 real FFmpeg E2E: ultra-short (0.5s, 1s, 1.8s, 2s) and under-target videos succeed without inflation', { skip: !HAS_REAL_FFMPEG }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-real-m1-'));
  try {
    // 1. Ultra-short videos on default kakao-300mb preset
    for (const dur of [0.5, 1, 1.8, 2]) {
      const input = path.join(dir, `short_${dur}s.mp4`);
      const gen = spawnSync(REAL_FFMPEG, [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', `testsrc2=duration=${dur}:size=640x360:rate=30`,
        '-f', 'lavfi', '-i', `sine=frequency=440:duration=${dur}`,
        '-c:v', 'libopenh264', '-b:v', '1200k',
        '-c:a', 'aac', '-b:a', '96k',
        '-shortest', input,
      ], { windowsHide: true });
      assert.equal(gen.status, 0, `failed to synthesize ${dur}s clip: ${gen.stderr?.toString()}`);

      const out = reserveOutputPath({ dir, baseName: `short_${dur}s`, ext: '.mp4' });
      const job = new TranscodeJob({
        ffmpegBin: REAL_FFMPEG,
        input,
        output: out,
          presetKey: 'kakao-300mb',
        duration: dur,
        encoders: ['libopenh264'],
      });
      const res = await job.run();
      assert.equal(res.ok, true, `${dur}s clip failed`);
      assert.ok(fs.existsSync(out) && res.outSize > 0, `${dur}s output missing`);
    }

    // 2. Under-target video (5s 480p ~1.4MB) on kakao-300mb and discord-10mb must NOT inflate
    const clip5s = path.join(dir, 'clip5s.mp4');
    const gen5s = spawnSync(REAL_FFMPEG, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=duration=5:size=854x480:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5',
      '-c:v', 'libopenh264', '-b:v', '2200k',
      '-c:a', 'aac', '-b:a', '96k',
      '-shortest', clip5s,
    ], { windowsHide: true });
    assert.equal(gen5s.status, 0, `failed to synthesize 5s clip: ${gen5s.stderr?.toString()}`);
    const inSize = fs.statSync(clip5s).size;

    for (const presetKey of ['kakao-300mb', 'discord-10mb']) {
      const out = reserveOutputPath({ dir, baseName: `clip5s_${presetKey}`, ext: '.mp4' });
      const job = new TranscodeJob({
        ffmpegBin: REAL_FFMPEG,
        input: clip5s,
        output: out,
          presetKey,
        duration: 5,
        encoders: ['libopenh264'],
      });
      const res = await job.run();
      assert.equal(res.ok, true);
      assert.ok(res.outSize <= inSize, `${presetKey} inflated file: ${res.outSize} > ${inSize}`);
      assert.equal(res.largerThanInput, false);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('real FFmpeg E2E: input truncated mid-stream fails as INPUT_TRUNCATED and leaves no output', { skip: !HAS_REAL_FFMPEG }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-real-truncated-'));
  try {
    const full = path.join(dir, 'full.mp4');
    runRealFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=duration=10:size=640x360:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=10',
      '-c:v', 'libopenh264', '-b:v', '1200k',
      '-c:a', 'aac', '-b:a', '96k',
      '-movflags', '+faststart',
      '-shortest', full,
    ], '10s clip');

    const truncated = path.join(dir, 'truncated.mp4');
    const data = fs.readFileSync(full);
    fs.writeFileSync(truncated, data.subarray(0, Math.floor(data.length * 0.45)));
    const declaredDuration = probeFormatDuration(truncated);
    assert.ok(declaredDuration > 8, `truncated fixture should keep the original container duration, got ${declaredDuration}`);

    const output = reserveOutputPath({ dir, baseName: 'truncated', ext: '.mp4' });
    const job = new TranscodeJob({
      ffmpegBin: REAL_FFMPEG,
      ffprobeBin: REAL_FFPROBE,
      input: truncated,
      output,
      presetKey: 'web-720p',
      duration: declaredDuration,
      encoders: ['libopenh264'],
    });

    await assert.rejects(() => job.run(), (err) => {
      assert.equal(err.code, 'INPUT_TRUNCATED');
      assert.match(err.message, /손상된 것으로 보입니다/);
      return true;
    });
    assert.equal(fs.existsSync(output), false);
    assert.equal(fs.readdirSync(dir).some((f) => f.startsWith('.ssak_tmp_')), false);
    assert.equal(fs.readdirSync(dir).some((f) => f.startsWith('truncated_압축')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('real FFmpeg E2E: integrity validation accepts VFR, no-audio, very short, and audio-extraction outputs', { skip: !HAS_REAL_FFMPEG }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-real-valid-'));
  try {
    const cases = [];

    const vfr = path.join(dir, 'vfr.mp4');
    runRealFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=duration=3:size=320x240:rate=30',
      '-vf', "select='not(eq(mod(n\\,3)\\,0))'",
      '-fps_mode', 'vfr',
      '-c:v', 'libopenh264', '-b:v', '500k',
      vfr,
    ], 'VFR clip');
    cases.push({ input: vfr, presetKey: 'web-720p', ext: '.mp4', duration: probeFormatDuration(vfr), label: 'VFR' });

    const noAudio = path.join(dir, 'noaudio.mp4');
    runRealFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=duration=2:size=320x240:rate=30',
      '-c:v', 'libopenh264', '-b:v', '500k',
      noAudio,
    ], 'no-audio clip');
    cases.push({ input: noAudio, presetKey: 'web-720p', ext: '.mp4', duration: probeFormatDuration(noAudio), label: 'no-audio' });

    const tiny = path.join(dir, 'tiny.mp4');
    runRealFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=duration=0.6:size=320x240:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.6',
      '-c:v', 'libopenh264', '-b:v', '500k',
      '-c:a', 'aac', '-b:a', '64k',
      '-shortest', tiny,
    ], '0.6s clip');
    cases.push({ input: tiny, presetKey: 'web-720p', ext: '.mp4', duration: probeFormatDuration(tiny), label: 'very short' });

    const audioSource = path.join(dir, 'audio-source.mp4');
    runRealFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=duration=1.5:size=320x240:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.5',
      '-c:v', 'libopenh264', '-b:v', '500k',
      '-c:a', 'aac', '-b:a', '64k',
      '-shortest', audioSource,
    ], 'audio extraction source');
    cases.push({ input: audioSource, presetKey: 'audio-mp3', ext: '.mp3', duration: probeFormatDuration(audioSource), label: 'audio extraction' });

    for (const item of cases) {
      const baseName = path.basename(item.input).replace(/\.[^.]+$/, '');
      const output = reserveOutputPath({ dir, baseName, ext: item.ext });
      const job = new TranscodeJob({
        ffmpegBin: REAL_FFMPEG,
        ffprobeBin: REAL_FFPROBE,
        input: item.input,
        output,
        presetKey: item.presetKey,
        duration: item.duration,
        encoders: ['libopenh264'],
      });
      const res = await job.run();
      assert.equal(res.ok, true, `${item.label} case was misclassified as truncated or failed`);
      assert.ok(fs.existsSync(res.output), `${item.label} output missing`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unknown duration progress events use ratio null and encode stages are reported', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-unknown-progress-'));
  try {
    const input = path.join(dir, 'unknown.mp4');
    fs.writeFileSync(input, Buffer.alloc(1024));
    const output = reserveOutputPath({ dir, baseName: 'unknown', ext: '.mp4' });
    const events = [];
    const spawnImpl = createFakeSpawn([
      (proc, args) => {
        fs.writeFileSync(args[args.length - 1], 'encoded');
        proc.stderr.emit('data', Buffer.from('time=00:00:02.00 bitrate=100kbits/s\n'));
        proc.emit('close', 0);
      },
    ]);
    const job = new TranscodeJob({
      ffmpegBin: 'fake-ffmpeg',
      input,
      output,
      presetKey: 'web-720p',
      duration: 0,
      encoders: ['libopenh264'],
      spawnImpl,
      onProgress: (p) => events.push(p),
    });
    const res = await job.run();
    assert.equal(res.ok, true);
    assert.ok(events.length > 0);
    assert.ok(events.every((p) => p.ratio === null), JSON.stringify(events));
    assert.ok(events.some((p) => p.stage === 'primary'));
    assert.ok(events.some((p) => p.stage === 'verify'));
    assert.ok(events.some((p) => p.stage === 'save'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ffmpeg permission failures are tagged with the failing side (input vs output)', async () => {
  const cases = [
    ['[in#0 @ 0x1] Error opening input: Permission denied', 'input'],
    ['[out#0/mp4 @ 0x1] Error opening output file G:\media\.ssak_tmp_1_aaaaaaaaaaaa.mp4: Permission denied', 'output'],
  ];
  for (const [line, expected] of cases) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-phase-'));
    try {
      const input = path.join(dir, 'movie.mp4');
      fs.writeFileSync(input, Buffer.alloc(4096));
      const output = reserveOutputPath({ dir, baseName: 'movie', ext: '.mp4' });
      const spawnImpl = createFakeSpawn([
        (proc) => {
          proc.stderr.emit('data', Buffer.from(line + '\n'));
          proc.emit('close', 1);
        },
      ]);
      const job = new TranscodeJob({
        ffmpegBin: 'fake-ffmpeg',
        input,
        output,
        presetKey: 'web-720p',
        duration: 1,
        encoders: ['libopenh264'],
        spawnImpl,
      });
      await assert.rejects(() => job.run(), (err) => err.code === 'FFMPEG_FAILED' && err.phase === expected);
      assert.equal(fs.existsSync(output), false);
      assert.deepEqual(fs.readdirSync(dir), ['movie.mp4']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('a source slower than the target keeps its own frame rate instead of being raised', () => {
  const { sourceFrameRate } = require('../electron/transcode');
  const info = (avg, r) => ({ streams: [{ codec_type: 'video', avg_frame_rate: avg, r_frame_rate: r }] });
  const filterFor = (source, override) => {
    const args = PRESET_MAP['discord-25mb'].buildArgs({
      input: 'a.mp4', output: 'b.mp4', duration: 30, enc: 'libopenh264', override, inputFrameRate: sourceFrameRate(source),
    });
    return args[args.indexOf('-vf') + 1].split(',')[0];
  };
  assert.equal(filterFor(info('24000/1001', '24000/1001')), 'fps=24000/1001');
  assert.equal(filterFor(info('24/1', '24/1'), { fps: 15 }), 'fps=15');
  assert.equal(filterFor(info('60/1', '60/1')), 'fps=30');
  // 가변 프레임, 값이 없는 영상, 아주 느린 영상은 전처럼 30
  assert.equal(filterFor(info('12/1', '90000/1')), 'fps=30');
  assert.equal(filterFor(info('0/0', '0/0')), 'fps=30');
  assert.equal(filterFor(info('1/1', '1/1')), 'fps=30');
  assert.equal(filterFor(null), 'fps=30');
});

test('half bitrate preset rounds odd picture sizes down to even ones the H.264 encoders accept', () => {
  const args = PRESET_MAP['bitrate-half'].buildArgs({ input: 'a.webm', output: 'b.mp4', inputBitrate: 1000000, enc: 'libopenh264' });
  assert.ok(args.includes('-vf'), 'picture size must be adjusted');
  const [, width, height] = /^scale='([^']+)':'([^']+)'/.exec(args[args.indexOf('-vf') + 1]);
  const evaluate = (expr, iw, ih) => Function('iw', 'ih', 'max', 'trunc', `return ${expr}`)(iw, ih, Math.max, Math.trunc);
  for (const [iw, ih, w, h] of [[321, 241, 320, 240], [1920, 1080, 1920, 1080], [1, 7, 2, 6]]) {
    assert.equal(evaluate(width, iw, ih), w);
    assert.equal(evaluate(height, iw, ih), h);
  }
});

test('every video preset saves 8-bit 4:2:0 so HDR and 4:4:4 sources stay playable', () => {
  for (const preset of Object.values(PRESET_MAP)) {
    if (preset.ext !== '.mp4') continue;
    const args = preset.buildArgs({ input: 'a.mov', output: 'b.mp4', duration: 30, inputBitrate: 1000000, enc: 'h264_nvenc' });
    assert.match(args[args.indexOf('-vf') + 1], /,format=yuv420p$/, preset.key);
  }
});

test('real FFmpeg E2E: a 10-bit source becomes 8-bit 4:2:0', { skip: !HAS_REAL_FFMPEG }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-hdr-'));
  try {
    const input = path.join(dir, 'ten-bit.mkv');
    runRealFfmpeg(['-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=30:d=1', '-pix_fmt', 'yuv420p10le', '-c:v', 'ffv1', input], '10-bit source');
    const job = new TranscodeJob({
      ffmpegBin: REAL_FFMPEG,
      input,
      output: reserveOutputPath({ dir, baseName: 'ten-bit', ext: '.mp4' }),
      presetKey: 'web-720p',
      duration: 1,
      encoders: ['libopenh264'],
    });
    const result = await job.run();
    const probe = spawnSync(REAL_FFPROBE, ['-v', 'error', '-show_entries', 'stream=pix_fmt', '-of', 'csv=p=0', result.output], { windowsHide: true, encoding: 'utf8' });
    assert.equal(probe.stdout.trim(), 'yuv420p');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the silent pass that finishes a large file is not mistaken for a stalled encoder', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-finalize-'));
  try {
    const input = path.join(dir, 'big.mp4');
    fs.writeFileSync(input, Buffer.alloc(4096));
    const run = (outputBytes) => new TranscodeJob({
      ffmpegBin: 'fake-ffmpeg',
      input,
      output: reserveOutputPath({ dir, baseName: 'big', ext: '.mp4' }),
      presetKey: 'web-720p',
      duration: 1,
      encoders: ['libopenh264'],
      stallTimeoutMs: 100,
      spawnImpl: createFakeSpawn([
        (proc, args) => {
          fs.writeFileSync(args[args.length - 1], Buffer.alloc(outputBytes));
          proc.stderr.emit('data', Buffer.from('frame=   30 time=00:00:01.00 bitrate=1kbits/s\r'));
          proc.stderr.emit('data', Buffer.from('[mp4 @ 0x55d] Starting second pass: moving the moov atom to the beginning of the file\n'));
          const done = setTimeout(() => proc.emit('close', 0), 700);
          proc.on('close', () => clearTimeout(done));
        },
      ]),
    }).run();
    const result = await run(5000 * 1000);
    assert.equal(result.ok, true);
    // 옮길 것이 거의 없는데도 조용하면 여전히 멈춘 것이다.
    await assert.rejects(() => run(16), (err) => err.code === 'STALLED');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a full disk stays in the error message even when many closing lines follow it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-full-'));
  try {
    const input = path.join(dir, 'movie.mp4');
    fs.writeFileSync(input, Buffer.alloc(4096));
    const job = new TranscodeJob({
      ffmpegBin: 'fake-ffmpeg',
      input,
      output: reserveOutputPath({ dir, baseName: 'movie', ext: '.mp4' }),
      presetKey: 'web-720p',
      duration: 1,
      encoders: ['libopenh264'],
      spawnImpl: createFakeSpawn([
        (proc) => {
          const closing = Array.from({ length: 40 }, (_, i) => `[enc @ 0x1] statistics ${i}`).join('\n');
          proc.stderr.emit('data', Buffer.from(`[out#0/mp4 @ 0x1] Error writing trailer: No space left on device\n${closing}\nConversion failed!\n`));
          proc.emit('close', 1);
        },
      ]),
    });
    await assert.rejects(() => job.run(), /No space left on device[\s\S]*Conversion failed!/);
    assert.deepEqual(fs.readdirSync(dir), ['movie.mp4']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an encoder that fails late without producing a frame still hands over to the next one', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-late-fail-'));
  const realNow = Date.now;
  let skipped = 0;
  Date.now = () => realNow() + skipped;
  try {
    const input = path.join(dir, 'movie.mp4');
    fs.writeFileSync(input, Buffer.alloc(4096));
    const used = [];
    const run = (firstLine) => new TranscodeJob({
      ffmpegBin: 'fake-ffmpeg',
      input,
      output: reserveOutputPath({ dir, baseName: 'movie', ext: '.mp4' }),
      presetKey: 'web-720p',
      duration: 1,
      encoders: ['h264_nvenc', 'libopenh264'],
      spawnImpl: createFakeSpawn([
        (proc, args) => {
          used.push(args[args.indexOf('-c:v') + 1]);
          skipped += 4000;
          proc.stderr.emit('data', Buffer.from(`${firstLine}\nConversion failed!\n`));
          proc.emit('close', 1);
        },
        (proc, args) => {
          used.push(args[args.indexOf('-c:v') + 1]);
          fs.writeFileSync(args[args.length - 1], 'compressed-result');
          proc.stderr.emit('data', Buffer.from('frame=   30 time=00:00:01.00 bitrate=1kbits/s\n'));
          proc.emit('close', 0);
        },
      ]),
    }).run();
    const result = await run('frame=    0 fps=0.0 q=0.0 Lsize=       0kB time=N/A bitrate=N/A speed=N/A');
    assert.equal(result.usedEncoder, 'libopenh264');
    assert.deepEqual(used, ['h264_nvenc', 'libopenh264']);
    // 이미 압축이 진행된 뒤의 실패는 전처럼 바로 알린다.
    await assert.rejects(() => run('frame=  900 fps=30 time=00:00:30.00 bitrate=1kbits/s'), (err) => err.code === 'FFMPEG_FAILED');
  } finally {
    Date.now = realNow;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('drives without hard links get the finished file in one move, never a half-copied one', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-exfat-'));
  try {
    const copies = [];
    const driveWithoutLinks = (overrides = {}) => ({
      ...fs,
      promises: {
        ...fs.promises,
        link: async () => { throw Object.assign(new Error('links are not supported'), { code: 'EPERM' }); },
        copyFile: async (...args) => { copies.push(args[1]); return fs.promises.copyFile(...args); },
        ...overrides,
      },
    });
    const temp = path.join(dir, 'temp.mp4');
    const preferred = path.join(dir, 'clip_압축.mp4');
    fs.writeFileSync(preferred, 'user file');
    fs.writeFileSync(temp, 'result');
    const moved = await commitOutputWithoutOverwrite(temp, preferred, { fsModule: driveWithoutLinks() });
    assert.equal(path.basename(moved), 'clip_압축_2.mp4');
    assert.equal(fs.readFileSync(moved, 'utf8'), 'result');
    assert.equal(fs.readFileSync(preferred, 'utf8'), 'user file');
    assert.deepEqual(copies.filter((target) => target !== preferred), []);

    // 옮길 수 없으면 잡아 둔 이름을 비우고 전처럼 복사한다.
    fs.writeFileSync(temp, 'second');
    const locked = driveWithoutLinks({ rename: async () => { throw Object.assign(new Error('locked'), { code: 'EBUSY' }); } });
    const copied = await commitOutputWithoutOverwrite(temp, preferred, { fsModule: locked });
    assert.equal(path.basename(copied), 'clip_압축_3.mp4');
    assert.equal(fs.readFileSync(copied, 'utf8'), 'second');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['clip_압축.mp4', 'clip_압축_2.mp4', 'clip_압축_3.mp4', 'temp.mp4']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('half bitrate preset asks for half of the source, light sources included', () => {
  const planned = (sourceKbps) => {
    const args = PRESET_MAP['bitrate-half'].buildArgs({ input: 'a.mp4', output: 'b.mp4', inputBitrate: sourceKbps * 1000, enc: 'libopenh264' });
    return { video: parseInt(args[args.indexOf('-b:v') + 1], 10), audio: parseInt(args[args.indexOf('-b:a') + 1], 10) };
  };
  for (const sourceKbps of [260, 325, 400, 599, 600, 1000]) {
    const { video, audio } = planned(sourceKbps);
    assert.ok(Math.abs(video + audio - sourceKbps / 2) <= 1, `${sourceKbps} kbps source got ${video} + ${audio}`);
  }
  for (const sourceKbps of [150, 200]) {
    const { video, audio } = planned(sourceKbps);
    assert.ok(video + audio < sourceKbps, `${sourceKbps} kbps source got ${video} + ${audio}`);
  }
  // 보통 영상은 전과 같다.
  assert.deepEqual(planned(4000), { video: 1904, audio: 96 });
});

test('encoder check uses a picture large enough for NVIDIA cards', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'electron', 'transcode.js'), 'utf8');
  const [, width, height] = /testsrc=duration=0\.1:size=(\d+)x(\d+)/.exec(source);
  assert.ok(Number(width) >= 256 && Number(height) >= 144, `${width}x${height}`);
});
