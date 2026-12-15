'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { runFfprobe } = require('../electron/ffprobe');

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
