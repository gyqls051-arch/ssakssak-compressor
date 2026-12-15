'use strict';

const { spawn } = require('node:child_process');

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_STDOUT_BYTES = 4 * 1024 * 1024; // 4 MB
const DEFAULT_MAX_STDERR_BYTES = 512 * 1024;      // 512 KB

function createAbortedError() {
  return Object.assign(new Error('사용자에 의해 취소됨'), {
    code: 'ABORTED',
    cancelled: true,
  });
}

function isProcessExited(proc) {
  return !proc || proc.exitCode != null || proc.signalCode != null;
}

function terminateChild(proc, platform = process.platform) {
  if (isProcessExited(proc)) return;
  try { proc.kill('SIGTERM'); } catch { /* ignore */ }
  const pid = proc.pid;
  let cleared = false;
  const clearKiller = () => {
    if (cleared) return;
    cleared = true;
    clearTimeout(killer);
  };
  const killer = setTimeout(() => {
    if (cleared || isProcessExited(proc)) return;
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    if (platform === 'win32' && pid && !isProcessExited(proc)) {
      try {
        const tk = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
        tk.on('error', () => {});
      } catch { /* ignore */ }
    }
  }, 1500);
  if (killer.unref) killer.unref();
  if (typeof proc.once === 'function') {
    proc.once('exit', clearKiller);
    proc.once('close', clearKiller);
  }
}

function runFfprobe(ffprobeBin, filePath, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const maxStdoutBytes = Number.isFinite(options.maxStdoutBytes) && options.maxStdoutBytes > 0 ? options.maxStdoutBytes : DEFAULT_MAX_STDOUT_BYTES;
  const maxStderrBytes = Number.isFinite(options.maxStderrBytes) && options.maxStderrBytes > 0 ? options.maxStderrBytes : DEFAULT_MAX_STDERR_BYTES;
  const spawnImpl = options.spawnImpl || spawn;
  const signal = options.signal || null;

  if (signal && signal.aborted) {
    return Promise.reject(createAbortedError());
  }

  return new Promise((resolve, reject) => {
    const args = [
      '-v', 'error',
      // Restrict to local file/pipe protocols so a crafted path can't be
      // interpreted as a network/concat/subfile protocol URL.
      '-protocol_whitelist', 'file,pipe',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      '--',
      filePath,
    ];
    const proc = spawnImpl(ffprobeBin, args, { windowsHide: true });
    const outChunks = [];
    const errChunks = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;

    const onAbort = () => {
      terminateChild(proc);
      settle(reject, createAbortedError());
    };

    const settle = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      fn(val);
    };

    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      terminateChild(proc);
      settle(reject, Object.assign(new Error('ffprobe timed out'), { code: 'FFPROBE_TIMEOUT' }));
    }, timeoutMs);

    proc.stdout.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      outBytes += buf.length;
      if (outBytes > maxStdoutBytes) {
        terminateChild(proc);
        settle(reject, new Error(`ffprobe stdout exceeded limit (${maxStdoutBytes} bytes)`));
        return;
      }
      outChunks.push(buf);
    });

    proc.stderr.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      errBytes += buf.length;
      if (errBytes > maxStderrBytes) {
        terminateChild(proc);
        settle(reject, new Error(`ffprobe stderr exceeded limit (${maxStderrBytes} bytes)`));
        return;
      }
      errChunks.push(buf);
    });

    proc.on('error', (e) => settle(reject, e));

    proc.on('close', (code) => {
      if (settled) return;
      const out = Buffer.concat(outChunks).toString('utf8');
      const err = Buffer.concat(errChunks).toString('utf8');
      if (code !== 0) {
        settle(reject, new Error(err.trim() || `ffprobe exited with code ${code}`));
        return;
      }
      try {
        settle(resolve, JSON.parse(out));
      } catch (e) {
        settle(reject, new Error(`Failed to parse ffprobe JSON: ${e.message}`));
      }
    });
  });
}

module.exports = {
  runFfprobe,
  terminateChild,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_STDOUT_BYTES,
  DEFAULT_MAX_STDERR_BYTES,
};
