'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  TranscodeJob,
  targetBitrateKbps,
  assessTargetFit,
  computeRetryParams,
  computeTranscodeTimeoutMs,
  reserveOutputPath,
  PRESET_MAP,
} = require('../electron/transcode');

function createFakeSpawn(handlers) {
  let callIndex = 0;
  return (_bin, args) => {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.pid = 99900 + callIndex;
    proc.killed = false;
    proc.kill = () => {
      proc.killed = true;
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

test('reserveOutputPath atomically allocates unique filenames without overwriting existing files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-reserve-'));
  try {
    const p1 = reserveOutputPath({ dir, baseName: 'clip', ext: '.mp4' });
    const p2 = reserveOutputPath({ dir, baseName: 'clip', ext: '.mp4' });
    const p3 = reserveOutputPath({ dir, baseName: 'clip', ext: '.mp4' });
    assert.equal(path.basename(p1), 'clip_압축.mp4');
    assert.equal(path.basename(p2), 'clip_압축_2.mp4');
    assert.equal(path.basename(p3), 'clip_압축_3.mp4');
    assert.ok(fs.existsSync(p1));
    assert.ok(fs.existsSync(p2));
    assert.ok(fs.existsSync(p3));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
        proc.stderr.emit('data', Buffer.from('time=00:00:30.00 bitrate=1200kbits/s\n'));
        proc.emit('close', 0);
      },
      // Pass 2 (auto retry): produces 8.5 MB (<= 10 MB)
      (proc, args) => {
        const outFile = args[args.length - 1];
        fs.writeFileSync(outFile, Buffer.alloc(Math.floor(targetBytes * 0.85)));
        proc.stderr.emit('data', Buffer.from('time=00:00:30.00 bitrate=800kbits/s\n'));
        proc.emit('close', 0);
      },
    ]);

    const job = new TranscodeJob({
      ffmpegBin: 'fake-ffmpeg',
      input,
      output,
      reservedOutput: true,
      presetKey: 'discord-10mb',
      duration: 60,
      encoders: ['libopenh264'],
      spawnImpl,
      onProgress: (p) => stages.push(p.stage),
    });

    const result = await job.run();
    assert.equal(result.ok, true);
    assert.equal(result.retried, true);
    assert.equal(result.exceededTarget, false);
    assert.equal(result.warning, null);
    assert.ok(result.outSize <= targetBytes);
    assert.ok(stages.includes('retry'));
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
      reservedOutput: true,
      presetKey: 'discord-10mb',
      duration: 60,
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

test('TranscodeJob enforces timeout and cleans up temp and reserved output files', async () => {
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
      reservedOutput: true,
      presetKey: 'web-720p',
      duration: 30,
      encoders: ['libopenh264'],
      timeoutMs: 80,
      stallTimeoutMs: 5000,
      spawnImpl,
    });

    await assert.rejects(() => job.run(), /제한 시간을 초과/);
    assert.equal(fs.existsSync(output), false);
    assert.deepEqual(fs.readdirSync(dir), ['hang.mp4']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('computeTranscodeTimeoutMs clamps sensibly to [5m, 6h]', () => {
  assert.equal(computeTranscodeTimeoutMs(10), 5 * 60 * 1000);
  assert.equal(computeTranscodeTimeoutMs(600), 600 * 15 * 1000);
  assert.equal(computeTranscodeTimeoutMs(100000), 6 * 60 * 60 * 1000);
});
