'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { runFfprobe, terminateChild } = require('../electron/ffprobe');

function makeSpawn(behavior) {
  return () => {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.pid = 88881;
    proc.killed = false;
    proc.kill = () => { proc.killed = true; };
    setImmediate(() => behavior(proc));
    return proc;
  };
}

test('runFfprobe parses valid JSON output', async () => {
  const res = await runFfprobe('ffprobe', 'video.mp4', {
    spawnImpl: makeSpawn((proc) => {
      proc.stdout.emit('data', Buffer.from(JSON.stringify({ format: { duration: '12.5', bit_rate: '1500000', size: '2345678' } })));
      proc.emit('close', 0);
    }),
  });
  assert.equal(res.format.duration, '12.5');
});

test('runFfprobe rejects and terminates process when stdout exceeds cap', async () => {
  let killed = false;
  await assert.rejects(
    () => runFfprobe('ffprobe', 'bomb.mp4', {
      maxStdoutBytes: 128,
      spawnImpl: makeSpawn((proc) => {
        proc.kill = () => { killed = true; };
        proc.stdout.emit('data', Buffer.alloc(200, 'a'));
      }),
    }),
    /stdout exceeded limit/,
  );
  assert.equal(killed, true);
});

test('runFfprobe rejects and terminates process when stderr exceeds cap', async () => {
  let killed = false;
  await assert.rejects(
    () => runFfprobe('ffprobe', 'noisy.mp4', {
      maxStderrBytes: 64,
      spawnImpl: makeSpawn((proc) => {
        proc.kill = () => { killed = true; };
        proc.stderr.emit('data', Buffer.alloc(100, 'e'));
      }),
    }),
    /stderr exceeded limit/,
  );
  assert.equal(killed, true);
});

test('runFfprobe rejects on timeout', async () => {
  let killed = false;
  await assert.rejects(
    () => runFfprobe('ffprobe', 'hang.mp4', {
      timeoutMs: 60,
      spawnImpl: makeSpawn((proc) => {
        proc.kill = () => { killed = true; };
      }),
    }),
    /timed out/,
  );
  assert.equal(killed, true);
});

test('M4: runFfprobe immediately aborts and kills child process when AbortSignal fires', async () => {
  const ac = new AbortController();
  let killed = false;
  await assert.rejects(
    () => runFfprobe('ffprobe', 'slow.mp4', {
      signal: ac.signal,
      timeoutMs: 5000,
      spawnImpl: makeSpawn((proc) => {
        proc.kill = () => { killed = true; };
        setTimeout(() => ac.abort(), 20);
      }),
    }),
    (err) => err && err.code === 'ABORTED' && err.cancelled === true,
  );
  assert.equal(killed, true);

  // Already-aborted signal rejects without spawning
  let spawned = false;
  await assert.rejects(
    () => runFfprobe('ffprobe', 'slow.mp4', {
      signal: ac.signal,
      spawnImpl: () => { spawned = true; },
    }),
    (err) => err && err.code === 'ABORTED' && err.cancelled === true,
  );
  assert.equal(spawned, false);
});

test('Minor 3: terminateChild skips already-exited processes to prevent PID reuse kills', () => {
  let killCalled = false;
  const exitedProc = new EventEmitter();
  exitedProc.pid = 12345;
  exitedProc.exitCode = 0;
  exitedProc.signalCode = null;
  exitedProc.kill = () => { killCalled = true; };
  terminateChild(exitedProc);
  assert.equal(killCalled, false);
});
