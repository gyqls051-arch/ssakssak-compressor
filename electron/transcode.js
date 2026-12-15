'use strict';

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// ---------- helpers ----------

const DEFAULT_SAFETY_MARGIN = 0.92;
const DEFAULT_MIN_VIDEO_KBPS = 150;
const DEFAULT_MIN_AUDIO_KBPS = 48;
const DEFAULT_STALL_TIMEOUT_MS = 3 * 60 * 1000;
const MIN_TRANSCODE_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_TRANSCODE_TIMEOUT_MS = 6 * 60 * 60 * 1000;

function formatMB(bytes) {
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function targetBitrateKbps({
  targetBytes,
  durationSec,
  audioKbps = 96,
  minVideoKbps = DEFAULT_MIN_VIDEO_KBPS,
}) {
  if (!durationSec || durationSec <= 0) {
    throw new Error('비트레이트 계산을 위한 영상 길이가 없습니다');
  }
  const totalKbps = (targetBytes * 8) / durationSec / 1000;
  return Math.max(minVideoKbps, Math.floor(totalKbps - audioKbps));
}

function scaleFilter(maxWidth) {
  return `scale='min(${maxWidth},iw)':'-2':flags=lanczos`;
}

const COMMON_OUT = (output) => ['-movflags', '+faststart', '-y', output];

function computeTranscodeTimeoutMs(durationSec) {
  const sec = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 60;
  const computed = Math.ceil(sec * 15 * 1000);
  return Math.min(MAX_TRANSCODE_TIMEOUT_MS, Math.max(MIN_TRANSCODE_TIMEOUT_MS, computed));
}

function terminateProcess(proc, platform = process.platform) {
  if (!proc) return;
  try { proc.kill('SIGTERM'); } catch { /* already dead */ }
  const pid = proc.pid;
  const timer = setTimeout(() => {
    try { proc.kill('SIGKILL'); } catch { /* already dead */ }
    if (platform === 'win32' && pid) {
      try {
        const tk = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
        tk.on('error', () => {});
      } catch { /* ignore */ }
    }
  }, 2000);
  if (timer.unref) timer.unref();
}

function reserveOutputPath({ dir, baseName, ext, fsModule = fs, maxAttempts = 1000 }) {
  for (let i = 1; i <= maxAttempts; i++) {
    const suffix = i === 1 ? '_압축' : `_압축_${i}`;
    const candidate = path.join(dir, `${baseName}${suffix}${ext}`);
    try {
      const fd = fsModule.openSync(candidate, 'wx');
      fsModule.closeSync(fd);
      return candidate;
    } catch (err) {
      if (err && err.code === 'EEXIST') continue;
      throw err;
    }
  }
  throw new Error('출력 파일명을 예약할 수 없습니다 (동일 이름 파일이 너무 많습니다)');
}

function createTempOutputPath({ dir, ext }) {
  const token = crypto.randomBytes(6).toString('hex');
  return path.join(dir, `.ssak_tmp_${process.pid}_${token}${ext}`);
}

// ---------- encoder detection ----------
// LGPL ffmpeg 빌드에는 libx264(GPL)가 없다. 사용 가능한 첫 인코더를 고른다.

const ENCODER_PRIORITY = [
  'h264_nvenc',      // NVIDIA
  'h264_qsv',        // Intel Quick Sync
  'h264_amf',        // AMD
  'h264_mf',         // Windows MediaFoundation (항상 있음)
  'libopenh264',     // Cisco SW (LGPL 빌드 기본 탑재)
  'libx264',         // GPL 빌드일 때만 존재
];

let _encoderCache = null;

function tryEncoder(ffmpegBin, enc) {
  return new Promise((resolve) => {
    const args = ['-hide_banner', '-f', 'lavfi', '-i', 'testsrc=duration=0.1:size=128x128:rate=1',
      '-c:v', enc, '-f', 'null', '-'];
    const proc = spawn(ffmpegBin, args, { windowsHide: true });
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { proc.kill(); } catch { /* ignore */ }
      resolve(ok);
    };
    const timer = setTimeout(() => { terminateProcess(proc); done(false); }, 8000);
    proc.on('error', () => done(false));
    proc.on('close', (code) => done(code === 0));
  });
}

async function detectEncoders(ffmpegBin) {
  if (_encoderCache) return _encoderCache;
  const list = await new Promise((resolve) => {
    const proc = spawn(ffmpegBin, ['-hide_banner', '-encoders'], { windowsHide: true });
    let out = '';
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ENCODER_PRIORITY.filter((e) => new RegExp(`\\b${e}\\b`).test(out)));
    };
    const timer = setTimeout(() => { terminateProcess(proc); finish(); }, 8000);
    proc.stdout.on('data', (c) => { if (out.length < 1024 * 1024) out += c.toString(); });
    proc.stderr.on('data', () => {});
    proc.on('error', finish);
    proc.on('close', finish);
  });
  const working = [];
  for (const enc of list.length ? list : ['libopenh264']) {
    if (await tryEncoder(ffmpegBin, enc)) working.push(enc);
    if (working.length >= 2) break;
  }
  if (!working.length) working.push('libopenh264');
  _encoderCache = working;
  return working;
}

// 품질 모드 인자 (CRF 계열 프리셋용) — 인코더별 문법이 다르다.
function encQualityArgs(enc, crf) {
  switch (enc) {
    case 'libx264':      return ['-preset', 'medium', '-crf', String(crf)];
    case 'h264_nvenc':   return ['-preset', 'p5', '-rc', 'vbr', '-cq', String(crf)];
    case 'h264_qsv':     return ['-global_quality', String(crf)];
    case 'h264_amf':     return ['-quality', 'balanced', '-rc', 'qvbr', '-qvbr_quality_level', String(crf)];
    case 'h264_mf':      return ['-quality', '70'];
    default:             return ['-q:v', String(crf)];
  }
}

// 비트레이트 모드 인자 — 모든 인코더가 -b:v 를 받는다.
function encRateArgs(enc, kbps) {
  const safeKbps = Math.max(100, Math.floor(kbps));
  const base = ['-b:v', `${safeKbps}k`, '-maxrate', `${safeKbps}k`, '-bufsize', `${safeKbps * 2}k`];
  if (enc === 'libopenh264') return [...base, '-profile:v', 'high'];
  return base;
}

// ---------- presets ----------

function buildTargetSizeArgs({ input, output, duration, enc, preset, override }) {
  const fit = assessTargetFit({ presetKey: preset.key, durationSec: duration });
  const videoKbps = override?.videoKbps ?? fit.videoKbps;
  const audioKbps = override?.audioKbps ?? fit.audioKbps;
  const maxWidth = override?.maxWidth ?? preset.maxWidth;
  return [
    '-i', input,
    '-c:v', enc, ...encRateArgs(enc, videoKbps),
    '-vf', scaleFilter(maxWidth),
    '-c:a', 'aac', '-b:a', `${audioKbps}k`,
    ...COMMON_OUT(output),
  ];
}

const PRESET_MAP = {
  'kakao-300mb': {
    key: 'kakao-300mb',
    label: '카카오톡 300MB',
    description: 'PC 첨부 한도에 맞춤 (안전 마진 적용)',
    ext: '.mp4',
    targetBytes: 300 * 1024 * 1024,
    safetyMargin: DEFAULT_SAFETY_MARGIN,
    defaultAudioKbps: 128,
    minAudioKbps: DEFAULT_MIN_AUDIO_KBPS,
    minVideoKbps: DEFAULT_MIN_VIDEO_KBPS,
    maxWidth: 1920,
    retryMaxWidth: 1280,
    needs: { duration: true },
    buildArgs: (ctx) => buildTargetSizeArgs({ ...ctx, preset: PRESET_MAP['kakao-300mb'] }),
  },

  'discord-25mb': {
    key: 'discord-25mb',
    label: '디스코드 25MB',
    description: 'Nitro Basic 한도에 맞춤 (안전 마진 적용)',
    ext: '.mp4',
    targetBytes: 25 * 1024 * 1024,
    safetyMargin: DEFAULT_SAFETY_MARGIN,
    defaultAudioKbps: 96,
    minAudioKbps: DEFAULT_MIN_AUDIO_KBPS,
    minVideoKbps: DEFAULT_MIN_VIDEO_KBPS,
    maxWidth: 1920,
    retryMaxWidth: 1280,
    needs: { duration: true },
    buildArgs: (ctx) => buildTargetSizeArgs({ ...ctx, preset: PRESET_MAP['discord-25mb'] }),
  },

  'discord-10mb': {
    key: 'discord-10mb',
    label: '디스코드 10MB (무료)',
    description: '무료 계정 10MB 한도에 맞춤',
    ext: '.mp4',
    targetBytes: 10 * 1024 * 1024,
    safetyMargin: DEFAULT_SAFETY_MARGIN,
    defaultAudioKbps: 96,
    minAudioKbps: DEFAULT_MIN_AUDIO_KBPS,
    minVideoKbps: DEFAULT_MIN_VIDEO_KBPS,
    maxWidth: 1280,
    retryMaxWidth: 854,
    needs: { duration: true },
    buildArgs: (ctx) => buildTargetSizeArgs({ ...ctx, preset: PRESET_MAP['discord-10mb'] }),
  },

  'youtube-1080p': {
    key: 'youtube-1080p',
    label: '유튜브 1080p',
    description: '1080p 다운스케일, 품질 우선',
    ext: '.mp4',
    needs: {},
    buildArgs: ({ input, output, enc }) => [
      '-i', input,
      '-c:v', enc, ...encQualityArgs(enc, 23),
      '-vf', scaleFilter(1920),
      '-c:a', 'aac', '-b:a', '192k',
      ...COMMON_OUT(output),
    ],
  },

  'web-720p': {
    key: 'web-720p',
    label: '웹 미리보기 720p',
    description: '720p 다운스케일, 작은 사이즈',
    ext: '.mp4',
    needs: {},
    buildArgs: ({ input, output, enc }) => [
      '-i', input,
      '-c:v', enc, ...encQualityArgs(enc, 28),
      '-vf', scaleFilter(1280),
      '-c:a', 'aac', '-b:a', '128k',
      ...COMMON_OUT(output),
    ],
  },

  'bitrate-half': {
    key: 'bitrate-half',
    label: '비트레이트 절반',
    description: '해상도/FPS 유지, 용량만 절반',
    ext: '.mp4',
    needs: { inputBitrate: true },
    buildArgs: ({ input, output, inputBitrate, enc }) => {
      if (!inputBitrate || inputBitrate <= 0) {
        throw new Error('원본 영상의 비트레이트 정보가 없습니다 (ffprobe 결과 누락)');
      }
      const targetKbps = Math.max(200, Math.floor(inputBitrate / 1000 * 0.5 - 96));
      return [
        '-i', input,
        '-c:v', enc, ...encRateArgs(enc, targetKbps),
        '-c:a', 'aac', '-b:a', '96k',
        ...COMMON_OUT(output),
      ];
    },
  },

  'audio-mp3': {
    key: 'audio-mp3',
    label: '오디오만 추출 (MP3)',
    description: '비디오 제거, MP3 192k',
    ext: '.mp3',
    needs: {},
    buildArgs: ({ input, output }) => [
      '-i', input,
      '-vn', '-c:a', 'libmp3lame', '-b:a', '192k',
      '-y', output,
    ],
  },
};

function assessTargetFit({ presetKey, durationSec, safetyMargin }) {
  const preset = PRESET_MAP[presetKey];
  if (!preset || !preset.targetBytes) {
    return { isTargetPreset: false, feasible: true, tight: false, warning: null };
  }
  if (!durationSec || durationSec <= 0) {
    throw new Error('비트레이트 계산을 위한 영상 길이가 없습니다');
  }

  const margin = Number.isFinite(safetyMargin) && safetyMargin > 0 ? safetyMargin : (preset.safetyMargin || DEFAULT_SAFETY_MARGIN);
  const minVideoKbps = preset.minVideoKbps || DEFAULT_MIN_VIDEO_KBPS;
  const minAudioKbps = preset.minAudioKbps || DEFAULT_MIN_AUDIO_KBPS;
  const defaultAudioKbps = preset.defaultAudioKbps || 96;

  const rawTotalKbps = (preset.targetBytes * 8) / durationSec / 1000;
  const budgetTotalKbps = (preset.targetBytes * margin * 8) / durationSec / 1000;

  let audioKbps = defaultAudioKbps;
  if (budgetTotalKbps - defaultAudioKbps < 300) {
    if (budgetTotalKbps - 64 >= minVideoKbps) audioKbps = 64;
    else audioKbps = minAudioKbps;
  }

  const rawVideoKbps = Math.floor(budgetTotalKbps - audioKbps);
  const minTotalKbps = minVideoKbps + minAudioKbps;
  const feasible = rawTotalKbps >= minTotalKbps && rawVideoKbps >= minVideoKbps;
  const videoKbps = Math.max(minVideoKbps, rawVideoKbps);

  // 최소 비트레이트 기준 예상 최소 용량 (컨테이너 오버헤드 약 3% 반영)
  const minPossibleBytes = Math.ceil(((minTotalKbps * 1000 * durationSec) / 8) * 1.03);
  const maxDurationSec = Math.floor((preset.targetBytes * margin * 8) / (minTotalKbps * 1000));
  const tight = feasible && videoKbps < 350;

  let warning = null;
  if (!feasible) {
    warning = `영상이 길어 최소 예상 용량(${formatMB(minPossibleBytes)})이 목표(${formatMB(preset.targetBytes)})를 초과할 수 있어요. 영상 길이를 줄이거나 더 큰 프리셋을 권장합니다.`;
  } else if (tight) {
    warning = `목표 용량(${formatMB(preset.targetBytes)})에 맞추기 위해 낮은 비트레이트(${videoKbps} kbps)로 압축되어 화질 저하가 클 수 있어요.`;
  }

  return {
    isTargetPreset: true,
    targetBytes: preset.targetBytes,
    durationSec,
    videoKbps,
    audioKbps,
    minVideoKbps,
    minAudioKbps,
    minPossibleBytes,
    maxDurationSec,
    feasible,
    tight,
    warning,
  };
}

function computeRetryParams({ preset, firstPassVideoKbps, firstPassAudioKbps, actualBytes }) {
  if (!preset || !preset.targetBytes || !actualBytes || actualBytes <= preset.targetBytes) {
    return { canRetry: false };
  }
  const minVideoKbps = preset.minVideoKbps || DEFAULT_MIN_VIDEO_KBPS;
  const minAudioKbps = preset.minAudioKbps || DEFAULT_MIN_AUDIO_KBPS;

  // 실제 출력 대비 90% 목표 비율로 하향 조정 (0.35 ~ 0.85 범위 클램프)
  const rawScale = (preset.targetBytes * 0.90) / actualBytes;
  const scale = Math.min(0.85, Math.max(0.35, rawScale));
  const nextVideoKbps = Math.max(minVideoKbps, Math.floor(firstPassVideoKbps * scale));
  const nextAudioKbps = Math.max(minAudioKbps, Math.min(firstPassAudioKbps, nextVideoKbps < 300 ? minAudioKbps : 64));
  const nextMaxWidth = preset.retryMaxWidth || Math.min(preset.maxWidth || 1280, 1280);

  const reducedSomething =
    nextVideoKbps < firstPassVideoKbps ||
    nextAudioKbps < firstPassAudioKbps ||
    nextMaxWidth < (preset.maxWidth || 1920);

  if (!reducedSomething) {
    return { canRetry: false };
  }

  return {
    canRetry: true,
    videoKbps: nextVideoKbps,
    audioKbps: nextAudioKbps,
    maxWidth: nextMaxWidth,
  };
}

function listPresets() {
  return Object.entries(PRESET_MAP).map(([key, p]) => ({
    key,
    label: p.label,
    description: p.description,
    ext: p.ext,
    targetBytes: p.targetBytes || null,
    safetyMargin: p.safetyMargin || null,
    defaultAudioKbps: p.defaultAudioKbps || null,
    minAudioKbps: p.minAudioKbps || null,
    minVideoKbps: p.minVideoKbps || null,
    needsDuration: !!p.needs.duration,
    needsInputBitrate: !!p.needs.inputBitrate,
  }));
}

// ---------- job ----------

async function safeUnlink(filePath, fsModule = fs) {
  if (!filePath) return;
  try {
    await fsModule.promises.unlink(filePath);
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      await new Promise((r) => setTimeout(r, 150));
      try {
        await fsModule.promises.unlink(filePath);
      } catch (retryErr) {
        if (retryErr && retryErr.code !== 'ENOENT') {
          console.warn('[transcode] unlink failed:', retryErr.message);
        }
      }
    }
  }
}

class TranscodeJob {
  constructor({
    ffmpegBin,
    input,
    output,
    reservedOutput = false,
    presetKey,
    duration,
    inputBitrate,
    encoder,
    encoders,
    onProgress,
    timeoutMs,
    stallTimeoutMs,
    spawnImpl = spawn,
    fsModule = fs,
  }) {
    const preset = PRESET_MAP[presetKey];
    if (!preset) throw new Error(`Unknown preset: ${presetKey}`);

    this.ffmpegBin = ffmpegBin;
    this.preset = preset;
    this.presetKey = presetKey;
    this.input = input;
    this.output = output;
    this.reservedOutput = reservedOutput;
    this._outputExistedBefore = !reservedOutput && Boolean(output && fsModule.existsSync(output));
    this._duration = duration;
    this._inputBitrate = inputBitrate;
    this.encoders = Array.isArray(encoders) && encoders.length ? encoders : [encoder || 'libopenh264'];
    this.duration = duration;
    this.onProgress = onProgress;
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : computeTranscodeTimeoutMs(duration);
    this.stallTimeoutMs = Number.isFinite(stallTimeoutMs) && stallTimeoutMs > 0 ? stallTimeoutMs : DEFAULT_STALL_TIMEOUT_MS;
    this.spawnImpl = spawnImpl;
    this.fsModule = fsModule;

    this.proc = null;
    this.cancelled = false;
    this.timedOut = false;
    this.stalled = false;
    this.stderrTail = [];
    this.usedEncoder = null;
    this._tempFiles = new Set();
  }

  _runOnce(enc, targetFile, override = null, stage = 'primary') {
    const args = [
      '-hide_banner',
      '-protocol_whitelist', 'file,pipe',
      ...this.preset.buildArgs({
        input: this.input,
        output: targetFile,
        duration: this.duration,
        inputBitrate: this._inputBitrate,
        enc,
        override,
      }),
    ];
    this.stderrTail = [];
    this.timedOut = false;
    this.stalled = false;

    return new Promise((resolve, reject) => {
      const started = Date.now();
      let settled = false;
      this.proc = this.spawnImpl(this.ffmpegBin, args, { windowsHide: true });

      let overallTimer = null;
      let stallTimer = null;

      const clearTimers = () => {
        if (overallTimer) { clearTimeout(overallTimer); overallTimer = null; }
        if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
      };

      const resetStallTimer = () => {
        if (stallTimer) clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          if (settled) return;
          this.stalled = true;
          terminateProcess(this.proc);
        }, this.stallTimeoutMs);
      };

      overallTimer = setTimeout(() => {
        if (settled) return;
        this.timedOut = true;
        terminateProcess(this.proc);
      }, this.timeoutMs);
      resetStallTimer();

      const finish = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimers();
        this.proc = null;
        fn(val);
      };

      this.proc.stderr.on('data', (chunk) => {
        resetStallTimer();
        const text = chunk.toString('utf8');
        for (const line of text.split(/\r?\n/)) {
          if (!line.trim()) continue;
          this.stderrTail.push(line);
          if (this.stderrTail.length > 30) this.stderrTail.shift();
        }
        const tm = text.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
        if (tm) {
          const seconds = +tm[1] * 3600 + +tm[2] * 60 + parseFloat(tm[3]);
          const ratio = this.duration > 0 ? Math.min(1, seconds / this.duration) : 0;
          this.onProgress?.({ seconds, ratio, stage });
        }
      });

      this.proc.on('error', async (e) => {
        await safeUnlink(targetFile, this.fsModule);
        finish(reject, Object.assign(e, { earlyDeath: true }));
      });

      this.proc.on('close', async (code) => {
        const wasCancelled = this.cancelled;
        const wasTimedOut = this.timedOut;
        const wasStalled = this.stalled;

        if (wasCancelled) {
          await safeUnlink(targetFile, this.fsModule);
          finish(reject, new Error('사용자에 의해 취소됨'));
        } else if (wasTimedOut) {
          await safeUnlink(targetFile, this.fsModule);
          finish(reject, new Error('변환 제한 시간을 초과했습니다 (ffmpeg 응답 시간 초과)'));
        } else if (wasStalled) {
          await safeUnlink(targetFile, this.fsModule);
          finish(reject, new Error('인코더 응답이 멈춰 작업을 중단했습니다 (ffmpeg 무응답)'));
        } else if (code === 0) {
          this.usedEncoder = enc;
          finish(resolve);
        } else {
          await safeUnlink(targetFile, this.fsModule);
          const tail = this.stderrTail.slice(-8).join('\n');
          const err = new Error(`ffmpeg exited ${code}\n${tail}`);
          err.earlyDeath = Date.now() - started < 3000;
          finish(reject, err);
        }
      });
    });
  }

  async _runWithEncoders(targetFile, override = null, stage = 'primary') {
    let lastErr = null;
    for (const enc of this.encoders) {
      if (this.cancelled) break;
      try {
        await this._runOnce(enc, targetFile, override, stage);
        return;
      } catch (e) {
        lastErr = e;
        if (this.cancelled || this.timedOut || this.stalled || !e.earlyDeath) break;
      }
    }
    throw lastErr || new Error('사용자에 의해 취소됨');
  }

  async _cleanupAll() {
    for (const tmp of this._tempFiles) {
      await safeUnlink(tmp, this.fsModule);
    }
    this._tempFiles.clear();
    if (this.output && !this._outputExistedBefore) {
      await safeUnlink(this.output, this.fsModule);
    }
  }

  async run() {
    const outDir = path.dirname(this.output);
    const primaryTmp = createTempOutputPath({ dir: outDir, ext: this.preset.ext });
    this._tempFiles.add(primaryTmp);

    let chosenTmp = primaryTmp;
    let retried = false;
    let preFit = null;

    if (this.preset.targetBytes && this.duration > 0) {
      preFit = assessTargetFit({ presetKey: this.presetKey, durationSec: this.duration });
    }

    try {
      await this._runWithEncoders(primaryTmp, null, 'primary');
      let finalSize = this.fsModule.statSync(primaryTmp).size;

      // 목표 용량 프리셋이고 실제 크기가 초과한 경우 1회 자동 비트레이트 하향 재시도
      if (this.preset.targetBytes && finalSize > this.preset.targetBytes && !this.cancelled && preFit) {
        const retryPlan = computeRetryParams({
          preset: this.preset,
          firstPassVideoKbps: preFit.videoKbps,
          firstPassAudioKbps: preFit.audioKbps,
          actualBytes: finalSize,
        });

        if (retryPlan.canRetry) {
          this.onProgress?.({
            seconds: 0,
            ratio: 0,
            stage: 'retry',
            message: '목표 용량 초과로 비트레이트를 낮춰 1회 재시도 중…',
          });

          const retryTmp = createTempOutputPath({ dir: outDir, ext: this.preset.ext });
          this._tempFiles.add(retryTmp);
          try {
            await this._runWithEncoders(retryTmp, retryPlan, 'retry');
            const retrySize = this.fsModule.statSync(retryTmp).size;
            retried = true;
            if (retrySize < finalSize) {
              await safeUnlink(primaryTmp, this.fsModule);
              this._tempFiles.delete(primaryTmp);
              chosenTmp = retryTmp;
              finalSize = retrySize;
            } else {
              await safeUnlink(retryTmp, this.fsModule);
              this._tempFiles.delete(retryTmp);
            }
          } catch (retryErr) {
            await safeUnlink(retryTmp, this.fsModule);
            this._tempFiles.delete(retryTmp);
            if (this.cancelled) throw retryErr;
            // 재시도 실패 시 1차 결과가 남아있으므로 정직한 초과 경고와 함께 반환
          }
        }
      }

      if (this.cancelled) {
        throw new Error('사용자에 의해 취소됨');
      }

      // Atomic rename: 임시 파일을 예약된 최종 경로로 교체
      await this.fsModule.promises.rename(chosenTmp, this.output);
      this._tempFiles.delete(chosenTmp);
      const committedSize = this.fsModule.statSync(this.output).size;
      const targetBytes = this.preset.targetBytes || null;
      const exceededTarget = Boolean(targetBytes && committedSize > targetBytes);
      const warning = exceededTarget
        ? `목표 용량 초과 (실제 ${formatMB(committedSize)} / 목표 ${formatMB(targetBytes)}) — 영상 길이나 해상도를 줄이거나 더 큰 프리셋을 선택해 보세요.`
        : null;

      return {
        ok: true,
        output: this.output,
        outSize: committedSize,
        targetBytes,
        exceededTarget,
        retried,
        usedEncoder: this.usedEncoder,
        warning,
      };
    } catch (err) {
      await this._cleanupAll();
      throw err;
    }
  }

  cancel() {
    this.cancelled = true;
    if (this.proc) {
      terminateProcess(this.proc);
    } else {
      void this._cleanupAll();
    }
  }
}

module.exports = {
  TranscodeJob,
  listPresets,
  detectEncoders,
  targetBitrateKbps,
  assessTargetFit,
  computeRetryParams,
  computeTranscodeTimeoutMs,
  reserveOutputPath,
  createTempOutputPath,
  terminateProcess,
  PRESET_MAP,
};
