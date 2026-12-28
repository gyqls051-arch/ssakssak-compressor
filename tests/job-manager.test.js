'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { TranscodeManager } = require('../electron/job-manager');
const { TranscodeJob, outputBaseName } = require('../electron/transcode');

const ROOT = path.resolve(__dirname, '..');
const REAL_FFMPEG = path.join(ROOT, 'resources', 'bin', 'ffmpeg.exe');
const REAL_FFPROBE = path.join(ROOT, 'resources', 'bin', 'ffprobe.exe');
const HAS_REAL_FFMPEG = process.platform === 'win32' && fs.existsSync(REAL_FFMPEG) && fs.existsSync(REAL_FFPROBE);

test('M4: cancel during ffprobe stops immediately without starting TranscodeJob or creating files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-m4-probe-'));
  try {
    const input = path.join(dir, 'clip.mp4');
    fs.writeFileSync(input, Buffer.alloc(1024));

    let jobConstructed = false;
    let probeAborted = false;

    const manager = new TranscodeManager({
      getBinaries: () => ({ ffmpegBin: 'fake-ffmpeg', ffprobeBin: 'fake-ffprobe' }),
      getEncoders: async () => ['libopenh264'],
      runFfprobeImpl: (_bin, _file, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          probeAborted = true;
          reject(Object.assign(new Error('사용자에 의해 취소됨'), { code: 'ABORTED', cancelled: true }));
        }, { once: true });
      }),
      TranscodeJobClass: class FakeJob {
        constructor() { jobConstructed = true; }
      },
    });

    const p = manager.transcode({ input, presetKey: 'kakao-300mb' });
    // Yield once so ffprobe starts, then cancel
    await new Promise((r) => setTimeout(r, 15));
    manager.cancel();

    const res = await p;
    assert.equal(probeAborted, true);
    assert.equal(jobConstructed, false);
    assert.equal(res.ok, false);
    assert.equal(res.cancelled, true);
    assert.equal(res.code, 'ABORTED');
    assert.equal(manager.isBusy(), false);
    assert.deepEqual(fs.readdirSync(dir), ['clip.mp4']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M4: concurrent transcode calls during ffprobe reject the second call immediately (single-job lock)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-m4-lock-'));
  try {
    const input = path.join(dir, 'clip.mp4');
    fs.writeFileSync(input, Buffer.alloc(4096));

    let resolveProbe;
    const manager = new TranscodeManager({
      getBinaries: () => ({ ffmpegBin: 'fake-ffmpeg', ffprobeBin: 'fake-ffprobe' }),
      getEncoders: async () => ['libopenh264'],
      runFfprobeImpl: () => new Promise((resolve) => {
        resolveProbe = resolve;
      }),
      TranscodeJobClass: class FakeJob {
        constructor({ output }) { this.output = output; }
        async run() {
          fs.writeFileSync(this.output, Buffer.alloc(2048));
          return { ok: true, cancelled: false, output: this.output, outSize: 2048 };
        }
        cancel() {}
        cleanupSync() {}
      },
    });

    const first = manager.transcode({ input, presetKey: 'web-720p' });
    // Second call BEFORE ffprobe resolves must be rejected synchronously via lock
    await assert.rejects(
      () => manager.transcode({ input, presetKey: 'web-720p' }),
      (err) => err && err.code === 'BUSY',
    );

    resolveProbe({ format: { duration: '5', bit_rate: '1000000', size: '4096' }, streams: [] });
    const res = await first;
    assert.equal(res.ok, true);
    assert.equal(manager.isBusy(), false);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['clip.mp4', 'clip_압축.mp4']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M3: cancelAndWait waits for ffmpeg close and cleans up temp files without touching the final name', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-m3-close-'));
  try {
    const input = path.join(dir, 'movie.mp4');
    fs.writeFileSync(input, Buffer.alloc(4096));

    let startedResolve;
    const startedPromise = new Promise((r) => { startedResolve = r; });

    const spawnImpl = (_bin, args) => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.pid = 77701;
      proc.exitCode = null;
      proc.signalCode = null;
      const outTmp = args[args.length - 1];
      setImmediate(() => {
        fs.writeFileSync(outTmp, Buffer.alloc(16384));
        startedResolve();
      });
      proc.kill = () => {
        proc.signalCode = 'SIGTERM';
        // Simulate ffmpeg taking 80ms to flush/exit on Windows
        setTimeout(() => proc.emit('close', null), 80);
      };
      return proc;
    };

    const manager = new TranscodeManager({
      getBinaries: () => ({ ffmpegBin: 'fake-ffmpeg', ffprobeBin: 'fake-ffprobe' }),
      getEncoders: async () => ['libopenh264'],
      runFfprobeImpl: async () => ({ format: { duration: '30', bit_rate: '2000000', size: '4096' }, streams: [] }),
      TranscodeJobClass: class SlowCloseJob extends TranscodeJob {
        constructor(opts) {
          super({ ...opts, spawnImpl });
        }
      },
    });

    const runPromise = manager.transcode({ input, presetKey: 'web-720p' });
    await startedPromise;

    // Verify only hidden temp output exists while running; the final name is never pre-created.
    const duringFiles = fs.readdirSync(dir);
    assert.equal(duringFiles.some((f) => f === 'movie_압축.mp4'), false);
    assert.ok(duringFiles.some((f) => f.startsWith('.ssak_tmp_')));

    // Simulate window close -> cancelAndWait
    await manager.cancelAndWait(3000);
    const res = await runPromise;
    assert.equal(res.ok, false);
    assert.equal(res.cancelled, true);
    assert.equal(res.code, 'ABORTED');

    // Original folder MUST have 0 leftover files (neither .ssak_tmp_* nor 0-byte _압축.mp4)
    assert.deepEqual(fs.readdirSync(dir), ['movie.mp4']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M3 real FFmpeg E2E: closing/cancelling mid-transcode leaves 0 new files in source folder', { skip: !HAS_REAL_FFMPEG }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-m3-real-'));
  try {
    const input = path.join(dir, 'QQ.mp4');
    const gen = spawnSync(REAL_FFMPEG, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=duration=15:size=1280x720:rate=30',
      '-c:v', 'libopenh264', '-b:v', '2000k',
      input,
    ], { windowsHide: true });
    assert.equal(gen.status, 0);

    const manager = new TranscodeManager({
      getBinaries: () => ({ ffmpegBin: REAL_FFMPEG, ffprobeBin: REAL_FFPROBE }),
      getEncoders: async () => ['libopenh264'],
    });

    let gotProgressResolve;
    const gotProgress = new Promise((r) => { gotProgressResolve = r; });

    const runPromise = manager.transcode(
      { input, presetKey: 'youtube-1080p' },
      { onProgress: () => gotProgressResolve?.() },
    );

    await Promise.race([gotProgress, new Promise((r) => setTimeout(r, 800))]);
    await manager.cancelAndWait(5000);
    const res = await runPromise;
    assert.equal(res.ok, false);
    assert.equal(res.cancelled, true);
    assert.equal(res.code, 'ABORTED');

    // Zero leftover .ssak_tmp_* or 0-byte QQ_압축.mp4
    assert.deepEqual(fs.readdirSync(dir), ['QQ.mp4']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('missing duration is measured before encoding so progress works for every preset', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-measure-progress-'));
  try {
    const input = path.join(dir, 'recording.webm');
    fs.writeFileSync(input, Buffer.alloc(4096));
    const progress = [];
    let seenDuration = null;
    let measureCalls = 0;

    const manager = new TranscodeManager({
      getBinaries: () => ({ ffmpegBin: 'fake-ffmpeg', ffprobeBin: 'fake-ffprobe' }),
      getEncoders: async () => ['libopenh264'],
      runFfprobeImpl: async () => ({ format: { duration: '0', bit_rate: '0', size: '4096' }, streams: [] }),
      measureDurationImpl: async () => { measureCalls++; return 12; },
      TranscodeJobClass: class FakeJob {
        constructor({ output, duration }) {
          this.output = output;
          seenDuration = duration;
        }
        async run() {
          fs.writeFileSync(this.output, Buffer.alloc(1024));
          return { ok: true, cancelled: false, output: this.output, outSize: 1024 };
        }
        cancel() {}
        cleanupSync() {}
      },
    });

    const res = await manager.transcode(
      { input, presetKey: 'web-720p' },
      { onProgress: (p) => progress.push(p) },
    );
    assert.equal(res.ok, true);
    assert.equal(measureCalls, 1);
    assert.equal(seenDuration, 12);
    assert.ok(progress.some((p) => p.stage === 'measure'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('missing probe info or a zero measured duration still measures and reports indeterminate progress', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-measure-unknown-'));
  try {
    const input = path.join(dir, 'recording.webm');
    fs.writeFileSync(input, Buffer.alloc(2048));
    const scenarios = [
      { label: 'probe failed', probe: async () => { throw new Error('probe failed'); }, measure: 12, expected: 12 },
      { label: 'measure returned zero', probe: async () => ({ format: { duration: '0', bit_rate: '0', size: '2048' }, streams: [] }), measure: 0, expected: 0 },
    ];
    for (const scenario of scenarios) {
      const progress = [];
      let measureCalls = 0;
      let seenDuration = null;
      const manager = new TranscodeManager({
        getBinaries: () => ({ ffmpegBin: 'fake-ffmpeg', ffprobeBin: 'fake-ffprobe' }),
        getEncoders: async () => ['libopenh264'],
        runFfprobeImpl: scenario.probe,
        measureDurationImpl: async () => { measureCalls++; return scenario.measure; },
        TranscodeJobClass: class FakeJob {
          constructor({ output, duration }) {
            this.output = output;
            seenDuration = duration;
          }
          async run() {
            fs.writeFileSync(this.output, Buffer.alloc(1024));
            return { ok: true, cancelled: false, output: this.output, outSize: 1024 };
          }
          cancel() {}
          cleanupSync() {}
        },
      });
      const res = await manager.transcode({ input, presetKey: 'web-720p' }, { onProgress: (p) => progress.push(p) });
      assert.equal(res.ok, true, scenario.label);
      assert.equal(measureCalls, 1, scenario.label);
      assert.equal(seenDuration, scenario.expected, scenario.label);
      assert.ok(progress.some((p) => p.stage === 'measure' && p.ratio === null), scenario.label);
      if (scenario.expected === 0) {
        assert.ok(progress.some((p) => p.stage === 'unknown' && p.ratio === null), scenario.label);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cancel reports temp cleanup that could not finish and keeps the file for the next sweep', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-cleanup-pending-'));
  try {
    const input = path.join(dir, 'movie.mp4');
    fs.writeFileSync(input, Buffer.alloc(4096));
    let tempPath = '';
    const registry = {
      create: (outDir, ext) => {
        tempPath = path.join(outDir, `.ssak_tmp_77702_aaaaaaaaaaaa${ext}`);
        fs.writeFileSync(tempPath, 'partial');
        return { path: tempPath, id: '1:1' };
      },
      inspect: () => 'own',
      remove: async () => 'busy',
      removeSync: () => 'busy',
    };
    const spawnImpl = () => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.pid = 77702;
      proc.exitCode = null;
      proc.signalCode = null;
      proc.kill = () => setImmediate(() => proc.emit('close', null));
      return proc;
    };
    const manager = new TranscodeManager({
      getBinaries: () => ({ ffmpegBin: 'fake-ffmpeg', ffprobeBin: 'fake-ffprobe' }),
      getEncoders: async () => ['libopenh264'],
      runFfprobeImpl: async () => ({ format: { duration: '30', bit_rate: '2000000', size: '4096' }, streams: [] }),
      tempRegistry: registry,
      TranscodeJobClass: class PendingCleanupJob extends TranscodeJob {
        constructor(opts) { super({ ...opts, spawnImpl }); }
      },
    });
    const runPromise = manager.transcode({ input, presetKey: 'web-720p' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await manager.cancelAndWait(3000);
    const res = await runPromise;
    assert.equal(res.ok, false);
    assert.equal(res.cancelled, true);
    assert.equal(res.cleanupPending, true);
    assert.equal(res.cleanupRan, true);
    assert.equal(fs.existsSync(tempPath), true, 'cleanup failure must not delete or hide the leftover file');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M5: failing file named "출장취소.mp4" returns structured failure (cancelled=false), NOT user cancellation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-m5-name-'));
  try {
    const badFile = path.join(dir, '출장취소.mp4');
    fs.writeFileSync(badFile, 'not a real mp4 file');

    const spawnImpl = () => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.pid = 77702;
      proc.exitCode = null;
      proc.signalCode = null;
      proc.kill = () => {};
      setImmediate(() => {
        proc.stderr.emit('data', Buffer.from(`${badFile}: Invalid data found when processing input\n`));
        proc.emit('close', 1);
      });
      return proc;
    };

    const manager = new TranscodeManager({
      getBinaries: () => ({ ffmpegBin: 'fake-ffmpeg', ffprobeBin: 'fake-ffprobe' }),
      getEncoders: async () => ['libopenh264'],
      runFfprobeImpl: async () => { throw new Error(`${badFile}: Invalid data found`); },
      TranscodeJobClass: class FailingJob extends TranscodeJob {
        constructor(opts) { super({ ...opts, spawnImpl }); }
      },
    });

    const res = await manager.transcode({ input: badFile, presetKey: 'web-720p' });
    assert.equal(res.ok, false);
    assert.equal(res.cancelled, false);
    assert.notEqual(res.code, 'ABORTED');
    assert.match(res.message, /출장취소\.mp4/);
    assert.deepEqual(fs.readdirSync(dir), ['출장취소.mp4']);

    // Also verify app.js never uses includes('취소') to detect cancellation
    const appSrc = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
    assert.doesNotMatch(appSrc, /includes\(['"]취소['"]\)/);
    assert.match(appSrc, /r\.cancelled === true \|\| r\.code === 'ABORTED'/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a very long file name still leaves room for the result name', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-long-'));
  try {
    const input = path.join(dir, `${'a'.repeat(249)}.mp4`);
    fs.writeFileSync(input, Buffer.alloc(1024));
    const manager = new TranscodeManager({
      getBinaries: () => ({ ffmpegBin: 'fake-ffmpeg', ffprobeBin: 'fake-ffprobe' }),
      getEncoders: async () => ['libopenh264'],
      runFfprobeImpl: async () => ({ format: { duration: '1.0' }, streams: [] }),
      TranscodeJobClass: class FakeJob {
        constructor({ output }) { this.output = output; }
        async run() {
          fs.writeFileSync(this.output, 'result', { flag: 'wx' });
          return { ok: true, output: this.output };
        }
      },
    });
    const names = [];
    for (let i = 0; i < 2; i++) {
      const result = await manager.transcode({ input, presetKey: 'web-720p' });
      assert.equal(result.ok, true, result.message);
      names.push(path.basename(result.output));
    }
    assert.deepEqual(names, [`${'a'.repeat(240)}_압축.mp4`, `${'a'.repeat(240)}_압축_2.mp4`]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('result names keep ordinary names whole and never cut an emoji in half', () => {
  assert.equal(outputBaseName(path.join('videos', '여행 1.2 최종.mov')), '여행 1.2 최종');
  assert.equal(outputBaseName(`${'가'.repeat(240)}.mp4`), '가'.repeat(240));
  assert.equal(outputBaseName(`${'가'.repeat(239)}😀😀.mp4`), '가'.repeat(239));
});
