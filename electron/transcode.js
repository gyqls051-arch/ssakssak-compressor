'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { runFfprobe } = require('./ffprobe');
const { TempRegistry } = require('./temp-registry');
const { PREMATURE_END_RE, STREAM_MAP_RE, assessStreamIntegrity, reviewMessage } = require('./integrity');

// ---------- helpers ----------

const DEFAULT_SAFETY_MARGIN = 0.92;
const DEFAULT_MIN_VIDEO_KBPS = 150;
const DEFAULT_MIN_AUDIO_KBPS = 48;
const MIN_CAPPED_VIDEO_KBPS = 80;
const MAX_SAFE_VIDEO_KBPS = 50000;
const SOURCE_CAP_RATIO = 0.90;
const DEFAULT_STALL_TIMEOUT_MS = 3 * 60 * 1000;
// 압축이 끝난 뒤 색인을 파일 앞으로 옮기는 동안 ffmpeg 는 진행을 알리지 않는다. 느린 디스크(1MB/초)로 잡아 그만큼 더 기다린다.
const FINALIZE_START_RE = /^\[[^\]@]+ @ [0-9a-fx]+\] Starting second pass: moving the moov atom\b/i;
const FINALIZE_BYTES_PER_MS = 1000;
const MIN_TRANSCODE_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const MAX_TRANSCODE_TIMEOUT_MS = 72 * 60 * 60 * 1000;

function createTranscodeError(message, code, extra = {}) {
  return Object.assign(new Error(message), {
    code,
    cancelled: code === 'ABORTED',
    ...extra,
  });
}

function formatMB(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function targetBitrateKbps({
  targetBytes,
  durationSec,
  audioKbps = 96,
  minVideoKbps = DEFAULT_MIN_VIDEO_KBPS,
  maxVideoKbps = MAX_SAFE_VIDEO_KBPS,
}) {
  if (!durationSec || durationSec <= 0) {
    throw createTranscodeError('비트레이트 계산을 위한 영상 길이가 없습니다', 'NO_DURATION');
  }
  const totalKbps = (targetBytes * 8) / durationSec / 1000;
  const raw = Math.floor(totalKbps - audioKbps);
  return Math.min(maxVideoKbps, Math.max(minVideoKbps, raw));
}

function scaleFilter(maxDim) {
  return `scale='if(gte(iw,ih),max(2,trunc(min(${maxDim},iw)/2)*2),-2)':'if(gte(iw,ih),-2,max(2,trunc(min(${maxDim},ih)/2)*2))':flags=lanczos`;
}

// 화면 크기는 그대로 두되, H.264 인코더가 받지 않는 홀수 가로·세로만 1픽셀 줄인다.
const EVEN_SIZE_FILTER = "scale='max(2,trunc(iw/2)*2)':'max(2,trunc(ih/2)*2)':flags=lanczos";

// HDR(10비트)·4:4:4 원본도 휴대폰과 메신저에서 재생되는 8비트 4:2:0 으로 저장한다.
// 그대로 넘기면 그래픽 카드 인코더가 거절하거나 재생되지 않는 H.264 가 나온다.
const PIXEL_FILTER = 'format=yuv420p';

// 목표 용량 프리셋에서 길이에 맞춰 해상도·프레임 수를 낮추는 사다리 (긴 변 기준, 짝수)
const RESOLUTION_LADDER = [1920, 1280, 854, 640, 480, 426, 320, 240];
const FPS_LADDER = [30, 24, 15, 12, 10];
const MAX_TARGET_RETRIES = 3;

function pickResolutionForBitrate(maxWidth, videoKbps) {
  const cap = Math.max(240, Number.isFinite(maxWidth) && maxWidth > 0 ? maxWidth : 1280);
  let width;
  if (videoKbps >= 1500) width = 1920;
  else if (videoKbps >= 700) width = 1280;
  else if (videoKbps >= 200) width = 854;
  else if (videoKbps >= 130) width = 640;
  else if (videoKbps >= 90) width = 480;
  else if (videoKbps >= 60) width = 426;
  else width = 320;
  return Math.min(cap, width);
}

/** 긴 변(px)을 사용자가 아는 말(480p 같은 화면 크기)로 바꾼다. 16:9 기준 세로 길이다. */
function resolutionLabel(width) {
  const w = Number(width);
  if (!Number.isFinite(w) || w <= 0) return '작은';
  return `${Math.max(144, Math.round((w * 9) / 16 / 2) * 2)}p`;
}

function pickFpsForBitrate(videoKbps) {
  if (videoKbps >= 250) return 30;
  if (videoKbps >= 160) return 24;
  if (videoKbps >= 100) return 15;
  if (videoKbps >= 70) return 12;
  return 10;
}

function nextRung(ladder, current) {
  return ladder.find((value) => value < current) ?? ladder[ladder.length - 1];
}

const COMMON_OUT = (output) => ['-movflags', '+faststart', '-y', output];

function computeTranscodeTimeoutMs(durationSec) {
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    return MIN_TRANSCODE_TIMEOUT_MS;
  }
  const computed = Math.ceil(durationSec * 30 * 1000);
  return Math.min(MAX_TRANSCODE_TIMEOUT_MS, Math.max(MIN_TRANSCODE_TIMEOUT_MS, computed));
}

// 켜져 있던 시간만 세는 제한 시계. PC 가 절전에서 깨어나면 잠든 시간을 버리고 처음부터 다시 센다.
const SLEEP_GAP_MS = 5000;
function createAwakeTimer(limitMs, onExpire) {
  const tickMs = Math.min(15000, Math.max(5, Math.ceil(limitMs / 12)));
  let last = Date.now();
  let used = 0;
  const timer = setInterval(() => {
    const now = Date.now();
    const gap = now - last;
    last = now;
    if (gap < 0 || gap > tickMs + SLEEP_GAP_MS) { used = 0; return; }
    used += gap;
    if (used < limitMs) return;
    clearInterval(timer);
    onExpire();
  }, tickMs);
  return {
    reset() { last = Date.now(); used = 0; },
    clear() { clearInterval(timer); },
  };
}

function isProcessExited(proc) {
  return !proc || proc.exitCode != null || proc.signalCode != null;
}

function terminateProcess(proc, platform = process.platform) {
  if (isProcessExited(proc)) return;
  try { proc.kill('SIGTERM'); } catch { /* already dead */ }
  const pid = proc.pid;
  let cleared = false;
  const clearTimer = () => {
    if (cleared) return;
    cleared = true;
    clearTimeout(timer);
  };
  const timer = setTimeout(() => {
    if (cleared || isProcessExited(proc)) return;
    try { proc.kill('SIGKILL'); } catch { /* already dead */ }
    if (platform === 'win32' && pid && !isProcessExited(proc)) {
      try {
        const tk = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
        tk.on('error', () => {});
      } catch { /* ignore */ }
    }
  }, 2000);
  if (timer.unref) timer.unref();
  if (typeof proc.once === 'function') {
    proc.once('exit', clearTimer);
    proc.once('close', clearTimer);
  }
}

// 파일 이름은 255자까지다. '_압축_1000.mp4' 가 붙을 자리를 남기지 않으면 압축을 다 하고도 저장하지 못한다.
const MAX_OUTPUT_BASE_LENGTH = 240;
function outputBaseName(inputPath) {
  const base = path.basename(inputPath).replace(/\.[^.]+$/, '');
  if (base.length <= MAX_OUTPUT_BASE_LENGTH) return base;
  return base.slice(0, MAX_OUTPUT_BASE_LENGTH).replace(/[\ud800-\udbff]$/, '');
}

function outputCandidatePath({ dir, baseName, ext, index = 1 }) {
  const suffix = index === 1 ? '_압축' : `_압축_${index}`;
  return path.join(dir, `${baseName}${suffix}${ext}`);
}

function reserveOutputPath({ dir, baseName, ext, fsModule = fs, maxAttempts = 1000 }) {
  for (let i = 1; i <= maxAttempts; i++) {
    const candidate = outputCandidatePath({ dir, baseName, ext, index: i });
    if (!fsModule.existsSync(candidate)) return candidate;
  }
  throw new Error('출력 파일명을 고를 수 없습니다 (동일 이름 파일이 너무 많습니다)');
}

function splitPreferredOutputPath(preferredOutput) {
  const dir = path.dirname(preferredOutput);
  const ext = path.extname(preferredOutput);
  const stem = path.basename(preferredOutput, ext);
  const match = stem.match(/^(.*)_압축(?:_(\d+))?$/);
  if (!match) {
    return { dir, ext, baseName: stem, startIndex: 0 };
  }
  return {
    dir,
    ext,
    baseName: match[1],
    startIndex: match[2] ? Math.max(2, parseInt(match[2], 10)) : 1,
  };
}

function outputPathForAttempt(parts, attempt) {
  if (parts.startIndex === 0) {
    if (attempt === 1) return path.join(parts.dir, `${parts.baseName}${parts.ext}`);
    return outputCandidatePath({ dir: parts.dir, baseName: parts.baseName, ext: parts.ext, index: attempt - 1 });
  }
  return outputCandidatePath({ dir: parts.dir, baseName: parts.baseName, ext: parts.ext, index: parts.startIndex + attempt - 1 });
}

// 옮겼으면 참. 이름을 잡지 못했거나 옮기지 못했으면 잡아 둔 빈 파일만 치우고 거짓.
async function moveOntoReservedName(tempFile, candidate, fsModule) {
  try {
    await (await fsModule.promises.open(candidate, 'wx')).close();
  } catch {
    return false;
  }
  try {
    await fsModule.promises.rename(tempFile, candidate);
    return true;
  } catch {
    try {
      if ((await fsModule.promises.stat(candidate)).size === 0) await fsModule.promises.unlink(candidate);
    } catch { /* 못 치우면 아래 복사가 다음 번호로 저장한다 */ }
    return false;
  }
}

// 임시 파일은 복사했을 때 그대로 둔다. 지우는 일은 TempRegistry 만 한다.
async function createOutputWithoutOverwrite(tempFile, candidate, fsModule = fs) {
  try {
    await fsModule.promises.link(tempFile, candidate);
    return 'linked';
  } catch (err) {
    if (err && err.code === 'EEXIST') return 'exists';
    // USB 메모리(exFAT)에는 하드 링크가 없다. 복사하다 앱이 꺼지면 덜 복사된 파일이 결과 이름으로 남으므로,
    // 빈 파일로 이름부터 잡고(이미 있으면 실패) 그 자리로 한 번에 옮긴다.
    if (await moveOntoReservedName(tempFile, candidate, fsModule)) return 'moved';
    try {
      await fsModule.promises.copyFile(tempFile, candidate, fsModule.constants?.COPYFILE_EXCL ?? fs.constants.COPYFILE_EXCL);
      return 'copied';
    } catch (copyErr) {
      if (copyErr && copyErr.code === 'EEXIST') return 'exists';
      throw copyErr;
    }
  }
}

async function commitOutputWithoutOverwrite(tempFile, preferredOutput, { fsModule = fs, maxAttempts = 1000 } = {}) {
  const parts = splitPreferredOutputPath(preferredOutput);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const candidate = outputPathForAttempt(parts, attempt);
    const result = await createOutputWithoutOverwrite(tempFile, candidate, fsModule);
    if (result !== 'exists') return candidate;
  }
  throw createTranscodeError('다른 이름으로 결과를 저장할 수 없습니다 (동일 이름 파일이 너무 많습니다)', 'OUTPUT_NAME_UNAVAILABLE');
}

function positiveDuration(value) {
  const numeric = typeof value === 'number' ? value : parseFloat(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
}

function durationMismatchTolerance(expectedSec) {
  return Math.max(0.75, expectedSec * 0.05);
}

function assessOutputIntegrity({ declaredDuration, readDuration, outputDuration }) {
  const declared = positiveDuration(declaredDuration);
  const read = positiveDuration(readDuration);
  const output = positiveDuration(outputDuration);
  if (!declared || (!read && !output)) {
    return { ok: true, declaredDuration: declared, readDuration: read, outputDuration: output, verifiable: false };
  }
  const tolerance = durationMismatchTolerance(declared);
  const outputShort = output > 0 && output + tolerance < declared;
  const readShort = read > 0 && read + tolerance < declared;
  if (outputShort || readShort) {
    return {
      ok: false,
      verifiable: true,
      declaredDuration: declared,
      readDuration: read,
      outputDuration: output,
      tolerance,
      outputShort,
      readShort,
    };
  }
  return {
    ok: true,
    verifiable: true,
    declaredDuration: declared,
    readDuration: read,
    outputDuration: output,
    tolerance,
    outputShort,
    readShort,
  };
}

function formatIntegritySeconds(seconds) {
  return `${positiveDuration(seconds).toFixed(1)}초`;
}

function inferFfprobeBinary(ffmpegBin, fsModule = fs) {
  if (typeof ffmpegBin !== 'string' || !ffmpegBin.trim()) return null;
  const base = path.basename(ffmpegBin).toLowerCase();
  let probeName = null;
  if (base === 'ffmpeg.exe') probeName = 'ffprobe.exe';
  else if (base === 'ffmpeg') probeName = 'ffprobe';
  if (!probeName) return null;
  const candidate = path.join(path.dirname(ffmpegBin), probeName);
  try {
    return fsModule.existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

// 길이가 적혀 있지 않은 파일(녹화 중 저장한 WebM 등)을 끝까지 읽어 길이를 잰다. 다시 압축하지 않아 빠르다.
// 잴 수 없으면 0.
function measureDuration(ffmpegBin, input, { signal, spawnImpl = spawn, stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const aborted = () => createTranscodeError('사용자에 의해 취소됨', 'ABORTED');
    if (signal?.aborted) { reject(aborted()); return; }
    const proc = spawnImpl(ffmpegBin, ['-hide_banner', '-nostdin', '-protocol_whitelist', 'file,pipe', '-i', input,
      '-map', '0:v:0?', '-map', '0:a:0?', '-c', 'copy', '-f', 'null', '-'], { windowsHide: true });
    let seconds = 0;
    let pending = '';
    const timer = createAwakeTimer(stallTimeoutMs, () => { terminateProcess(proc); finish(resolve, 0); });
    const finish = (fn, value) => {
      timer.clear();
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => { terminateProcess(proc); finish(reject, aborted()); };
    const readLine = (line) => {
      const m = /^(?:frame|size)=.*\btime=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(line);
      if (m) seconds = Math.max(seconds, +m[1] * 3600 + +m[2] * 60 + parseFloat(m[3]));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    proc.stderr.on('data', (chunk) => {
      timer.reset();
      const lines = (pending + chunk.toString('utf8')).split(/\r\n|\r|\n/);
      pending = lines.pop().slice(-4096);
      lines.forEach(readLine);
    });
    proc.on('error', () => finish(resolve, 0));
    proc.on('close', (code) => { readLine(pending); finish(resolve, code === 0 ? seconds : 0); });
  });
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

// 요즘 NVIDIA 카드의 H.264 인코더는 가로 145픽셀보다 작은 화면을 거절한다. 시험 화면이 작으면 멀쩡한 카드를 못 쓰는 것으로 본다.
function tryEncoder(ffmpegBin, enc) {
  return new Promise((resolve) => {
    const args = ['-hide_banner', '-nostdin', '-f', 'lavfi', '-i', 'testsrc=duration=0.1:size=320x240:rate=1',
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
    const proc = spawn(ffmpegBin, ['-hide_banner', '-nostdin', '-encoders'], { windowsHide: true });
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

// 용량을 약속하는 프리셋(목표 용량·절반)은 비트레이트를 실제로 지키는 인코더를 먼저 쓴다. h264_mf 는 낮은 비트레이트에서 요청을 크게 넘긴다.
function preferBitrateEncoder(encoders) {
  if (!encoders.includes('libopenh264') || !encoders.includes('h264_mf')) return encoders;
  return [...encoders.filter((e) => e !== 'libopenh264' && e !== 'h264_mf'), 'libopenh264', 'h264_mf'];
}

// 품질 모드 인자 (CRF 계열 프리셋용) — 인코더별 문법이 다르다.
function mfQualityFromCrf(crf) {
  const numeric = Number.isFinite(crf) ? crf : 23;
  return Math.max(1, Math.min(100, Math.round(90 - (numeric - 18) * 4)));
}

function encQualityArgs(enc, crf) {
  switch (enc) {
    case 'libx264':      return ['-preset', 'medium', '-crf', String(crf)];
    case 'h264_nvenc':   return ['-preset', 'p5', '-rc', 'vbr', '-cq', String(crf)];
    case 'h264_qsv':     return ['-global_quality', String(crf)];
    case 'h264_amf':     return ['-quality', 'balanced', '-rc', 'qvbr', '-qvbr_quality_level', String(crf)];
    case 'h264_mf':      return ['-rate_control', 'quality', '-quality', String(mfQualityFromCrf(crf))];
    default:             return ['-q:v', String(crf)];
  }
}

// 비트레이트 모드 인자 — 모든 인코더가 -b:v 를 받는다.
function encRateArgs(enc, kbps) {
  const maxForEnc = enc === 'libopenh264' ? Math.min(MAX_SAFE_VIDEO_KBPS, 25000) : MAX_SAFE_VIDEO_KBPS;
  const numeric = Number.isFinite(kbps) ? kbps : 1000;
  const safeKbps = Math.min(maxForEnc, Math.max(MIN_CAPPED_VIDEO_KBPS, Math.floor(numeric)));
  const bufsizeKbps = Math.min(maxForEnc * 2, safeKbps * 2);
  const base = ['-b:v', `${safeKbps}k`, '-maxrate', `${safeKbps}k`, '-bufsize', `${bufsizeKbps}k`];
  if (enc === 'libopenh264') return [...base, '-profile:v', 'high', '-rc_mode', 'bitrate'];
  if (enc === 'h264_mf') return [...base, '-rate_control', 'cbr'];
  return base;
}

// ---------- presets ----------

// 원본보다 프레임을 늘리지 않는다. 프레임 간격이 들쭉날쭉한 영상은 둘 중 큰 값으로 봐서 움직임을 잃지 않게 한다.
function sourceFrameRate(info) {
  const video = info?.streams?.find((s) => s?.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  let best = null;
  for (const text of [video?.avg_frame_rate, video?.r_frame_rate]) {
    const m = /^(\d+)\/(\d+)$/.exec(String(text || ''));
    const value = m ? Number(m[1]) / Number(m[2]) : 0;
    if (!Number.isFinite(value) || value <= 0) return null;
    if (!best || value > best.value) best = { value, text };
  }
  return best;
}

function buildTargetSizeArgs({
  input,
  output,
  duration,
  inputSize,
  inputBitrate,
  inputVideoBitrate,
  inputAudioBitrate,
  enc,
  preset,
  override,
  inputFrameRate,
}) {
  const fit = assessTargetFit({
    presetKey: preset.key,
    durationSec: duration,
    inputSize,
    inputBitrate,
    inputVideoBitrate,
    inputAudioBitrate,
  });
  const videoKbps = override?.videoKbps ?? fit.videoKbps;
  const audioKbps = override?.audioKbps ?? fit.audioKbps;
  const maxWidth = override?.maxWidth ?? fit.maxWidth ?? preset.maxWidth;
  const wantedFps = override?.fps ?? fit.fps ?? 30;
  const keepSource = inputFrameRate?.value >= FPS_LADDER.at(-1) && inputFrameRate.value < wantedFps;
  const fps = keepSource ? inputFrameRate.text : wantedFps;
  return [
    '-i', input,
    '-c:v', enc, ...encRateArgs(enc, videoKbps),
    '-vf', `fps=${fps},${scaleFilter(maxWidth)},${PIXEL_FILTER}`,
    '-c:a', 'aac', '-b:a', `${audioKbps}k`,
    ...COMMON_OUT(output),
  ];
}

const PRESET_MAP = {
  'kakao-300mb': {
    key: 'kakao-300mb',
    place: '카카오톡',
    value: '300 MB',
    label: '카카오톡 300MB',
    description: 'PC 카카오톡에 붙일 수 있게 300MB 안으로 줄여요',
    ext: '.mp4',
    targetBytes: 300 * 1024 * 1024,
    safetyMargin: DEFAULT_SAFETY_MARGIN,
    defaultAudioKbps: 128,
    minAudioKbps: DEFAULT_MIN_AUDIO_KBPS,
    minVideoKbps: MIN_CAPPED_VIDEO_KBPS,
    maxWidth: 1920,
    retryMaxWidth: 1280,
    needs: { duration: true },
    buildArgs: (ctx) => buildTargetSizeArgs({ ...ctx, preset: PRESET_MAP['kakao-300mb'] }),
  },

  'discord-25mb': {
    key: 'discord-25mb',
    place: '디스코드',
    value: '25 MB',
    label: '디스코드 25MB',
    description: '첨부 한도 25MB 안으로 줄여요',
    ext: '.mp4',
    targetBytes: 25 * 1024 * 1024,
    safetyMargin: DEFAULT_SAFETY_MARGIN,
    defaultAudioKbps: 96,
    minAudioKbps: DEFAULT_MIN_AUDIO_KBPS,
    minVideoKbps: MIN_CAPPED_VIDEO_KBPS,
    maxWidth: 1920,
    retryMaxWidth: 1280,
    needs: { duration: true },
    buildArgs: (ctx) => buildTargetSizeArgs({ ...ctx, preset: PRESET_MAP['discord-25mb'] }),
  },

  'discord-10mb': {
    key: 'discord-10mb',
    place: '디스코드 무료',
    value: '10 MB',
    label: '디스코드 10MB (무료)',
    description: '무료 계정 첨부 한도 10MB 안으로 줄여요',
    ext: '.mp4',
    targetBytes: 10 * 1024 * 1024,
    safetyMargin: DEFAULT_SAFETY_MARGIN,
    defaultAudioKbps: 96,
    minAudioKbps: DEFAULT_MIN_AUDIO_KBPS,
    minVideoKbps: MIN_CAPPED_VIDEO_KBPS,
    maxWidth: 1280,
    retryMaxWidth: 854,
    needs: { duration: true },
    buildArgs: (ctx) => buildTargetSizeArgs({ ...ctx, preset: PRESET_MAP['discord-10mb'] }),
  },

  'youtube-1080p': {
    key: 'youtube-1080p',
    place: '유튜브',
    value: '1080p',
    label: '유튜브 1080p',
    description: '1080p보다 큰 영상은 1080p로 줄이고, 화질을 먼저 챙겨요',
    ext: '.mp4',
    needs: {},
    buildArgs: ({ input, output, enc }) => [
      '-i', input,
      '-c:v', enc, ...encQualityArgs(enc, 23),
      '-vf', `${scaleFilter(1920)},${PIXEL_FILTER}`,
      '-c:a', 'aac', '-b:a', '192k',
      ...COMMON_OUT(output),
    ],
  },

  'web-720p': {
    key: 'web-720p',
    place: '웹',
    value: '720p',
    label: '웹 미리보기 720p',
    description: '720p보다 큰 영상은 720p로 줄여 가볍게 만들어요',
    ext: '.mp4',
    needs: {},
    buildArgs: ({ input, output, enc }) => [
      '-i', input,
      '-c:v', enc, ...encQualityArgs(enc, 28),
      '-vf', `${scaleFilter(1280)},${PIXEL_FILTER}`,
      '-c:a', 'aac', '-b:a', '128k',
      ...COMMON_OUT(output),
    ],
  },

  'bitrate-half': {
    key: 'bitrate-half',
    place: '화면 크기 그대로',
    value: '용량 절반',
    label: '비트레이트 절반',
    description: '화면 크기와 프레임 수는 그대로 두고 용량만 절반으로 줄여요',
    ext: '.mp4',
    needs: { inputBitrate: true },
    buildArgs: ({ input, output, inputBitrate, enc }) => {
      if (!inputBitrate || inputBitrate <= 0) {
        throw createTranscodeError('원본 영상의 비트레이트 정보가 없습니다 (ffprobe 결과 누락)', 'NO_BITRATE');
      }
      // 하한을 원본과 상관없이 두면 화면 녹화처럼 가벼운 원본은 '절반'이 되지 않거나 오히려 커진다. 절반이 적으면 소리부터 낮춘다.
      const halfKbps = inputBitrate / 1000 * 0.5;
      const audioKbps = halfKbps < 300 ? DEFAULT_MIN_AUDIO_KBPS : 96;
      const targetKbps = Math.max(MIN_CAPPED_VIDEO_KBPS, Math.floor(halfKbps - audioKbps));
      return [
        '-i', input,
        '-c:v', enc, ...encRateArgs(enc, targetKbps),
        '-vf', `${EVEN_SIZE_FILTER},${PIXEL_FILTER}`,
        '-c:a', 'aac', '-b:a', `${audioKbps}k`,
        ...COMMON_OUT(output),
      ];
    },
  },

  'audio-mp3': {
    key: 'audio-mp3',
    place: '소리만',
    value: 'MP3',
    label: '오디오만 추출 (MP3)',
    description: '영상은 빼고 소리만 MP3 192kbps로 저장해요',
    ext: '.mp3',
    needs: {},
    buildArgs: ({ input, output }) => [
      '-i', input,
      '-vn', '-c:a', 'libmp3lame', '-b:a', '192k',
      '-y', output,
    ],
  },
};

function assessTargetFit({
  presetKey,
  durationSec,
  safetyMargin,
  inputSize,
  inputBitrate,
  inputVideoBitrate,
  inputAudioBitrate,
}) {
  const preset = PRESET_MAP[presetKey];
  if (!preset || !preset.targetBytes) {
    return {
      isTargetPreset: false,
      feasible: true,
      tight: false,
      alreadyUnderTarget: false,
      warning: null,
      infoNote: null,
    };
  }
  if (!durationSec || durationSec <= 0) {
    throw createTranscodeError('비트레이트 계산을 위한 영상 길이가 없습니다', 'NO_DURATION');
  }

  const margin = Number.isFinite(safetyMargin) && safetyMargin > 0 ? safetyMargin : (preset.safetyMargin || DEFAULT_SAFETY_MARGIN);
  const minVideoKbps = preset.minVideoKbps || DEFAULT_MIN_VIDEO_KBPS;
  const minAudioKbps = preset.minAudioKbps || DEFAULT_MIN_AUDIO_KBPS;
  const defaultAudioKbps = preset.defaultAudioKbps || 96;

  const rawTotalKbps = (preset.targetBytes * 8) / durationSec / 1000;
  const budgetTotalKbps = (preset.targetBytes * margin * 8) / durationSec / 1000;

  const validInputSize = Number.isFinite(inputSize) && inputSize > 0 ? inputSize : 0;
  const validInputBitrate = Number.isFinite(inputBitrate) && inputBitrate > 0 ? inputBitrate : 0;
  const validInputVideoBitrate = Number.isFinite(inputVideoBitrate) && inputVideoBitrate > 0 ? inputVideoBitrate : 0;
  const validInputAudioBitrate = Number.isFinite(inputAudioBitrate) && inputAudioBitrate > 0 ? inputAudioBitrate : 0;

  const alreadyUnderTarget = Boolean(validInputSize > 0 && validInputSize <= preset.targetBytes);

  const sizeDerivedTotalKbps = validInputSize > 0 ? (validInputSize * 8) / durationSec / 1000 : 0;
  const probeTotalKbps = validInputBitrate > 0 ? validInputBitrate / 1000 : 0;
  let sourceTotalKbps = 0;
  if (sizeDerivedTotalKbps > 0 && probeTotalKbps > 0) {
    sourceTotalKbps = Math.min(sizeDerivedTotalKbps, probeTotalKbps);
  } else {
    sourceTotalKbps = sizeDerivedTotalKbps || probeTotalKbps;
  }

  let audioKbps = defaultAudioKbps;
  if (validInputAudioBitrate > 0) {
    audioKbps = Math.min(audioKbps, Math.max(minAudioKbps, Math.floor(validInputAudioBitrate / 1000)));
  }

  const effectiveTotalKbps = sourceTotalKbps > 0
    ? Math.min(budgetTotalKbps, sourceTotalKbps * SOURCE_CAP_RATIO)
    : budgetTotalKbps;

  if (effectiveTotalKbps < 600) {
    if (effectiveTotalKbps >= 400) audioKbps = Math.min(audioKbps, 64);
    else audioKbps = Math.min(audioKbps, minAudioKbps);
  }

  const targetBudgetVideoKbps = Math.floor(budgetTotalKbps - audioKbps);
  const minTotalKbps = minVideoKbps + minAudioKbps;
  const feasible = rawTotalKbps >= minTotalKbps && targetBudgetVideoKbps >= minVideoKbps;

  // 원본 비트레이트/크기 기반 상한 캡 (이미 작은 파일이 목표 용량까지 팽창하지 않도록 제한)
  const sourceCapCandidates = [];
  if (validInputVideoBitrate > 0) {
    sourceCapCandidates.push(Math.floor((validInputVideoBitrate / 1000) * SOURCE_CAP_RATIO));
  }
  if (sourceTotalKbps > 0) {
    sourceCapCandidates.push(Math.floor(sourceTotalKbps * SOURCE_CAP_RATIO - audioKbps));
  }
  const hasSourceCap = sourceCapCandidates.length > 0;
  const sourceVideoCapKbps = hasSourceCap
    ? Math.max(MIN_CAPPED_VIDEO_KBPS, Math.min(...sourceCapCandidates))
    : Infinity;

  let videoKbps = Math.max(minVideoKbps, targetBudgetVideoKbps);
  if (hasSourceCap) {
    videoKbps = Math.min(videoKbps, sourceVideoCapKbps);
  }
  videoKbps = Math.min(MAX_SAFE_VIDEO_KBPS, Math.max(MIN_CAPPED_VIDEO_KBPS, videoKbps));

  // 최소 비트레이트 기준 예상 최소 용량 (컨테이너 오버헤드 약 3% 반영)
  const minPossibleBytes = Math.ceil(((minTotalKbps * 1000 * durationSec) / 8) * 1.03);
  const maxDurationSec = Math.floor((preset.targetBytes * margin * 8) / (minTotalKbps * 1000));
  // 원본이 작아 비트레이트가 원본 기준으로 제한되어도, 목표 예산이 넉넉하면 해상도는 낮추지 않는다.
  const maxWidth = pickResolutionForBitrate(preset.maxWidth || 1920, targetBudgetVideoKbps);
  const fps = pickFpsForBitrate(targetBudgetVideoKbps);
  const tight = feasible && !alreadyUnderTarget && videoKbps < 350;

  let warning = null;
  let infoNote = null;
  if (!feasible) {
    warning = `영상이 길어서 화질이 많이 낮아져요. 최소 예상 용량(${formatMB(minPossibleBytes)})이 목표(${formatMB(preset.targetBytes)})를 초과할 수 있어요. 영상 길이를 줄이거나 더 큰 프리셋을 권장합니다.`;
  } else if (alreadyUnderTarget) {
    infoNote = `원본(${formatMB(validInputSize)})이 이미 목표 용량(${formatMB(preset.targetBytes)}) 이하예요. 압축 시 원본보다 커지지 않도록 비트레이트를 제한합니다.`;
  } else if (tight) {
    warning = `영상이 길어서 화질이 많이 낮아져요. 목표 용량(${formatMB(preset.targetBytes)})에 맞추기 위해 낮은 비트레이트(${videoKbps} kbps, 화면 크기 ${resolutionLabel(maxWidth)} 정도, ${fps}fps)로 압축해요.`;
  }

  return {
    isTargetPreset: true,
    targetBytes: preset.targetBytes,
    durationSec,
    videoKbps,
    audioKbps,
    maxWidth,
    fps,
    minVideoKbps,
    minAudioKbps,
    minPossibleBytes,
    maxDurationSec,
    feasible,
    tight,
    alreadyUnderTarget,
    cappedBySource: hasSourceCap && sourceVideoCapKbps < targetBudgetVideoKbps,
    warning,
    infoNote,
  };
}

function computeRetryParams({
  preset,
  firstPassVideoKbps,
  firstPassAudioKbps,
  firstPassMaxWidth = null,
  firstPassFps = null,
  actualBytes,
  targetBytesOverride = null,
}) {
  const limitBytes = (Number.isFinite(targetBytesOverride) && targetBytesOverride > 0)
    ? targetBytesOverride
    : preset?.targetBytes;
  if (!preset || !limitBytes || !actualBytes || actualBytes <= limitBytes) {
    return { canRetry: false };
  }
  const minVideoKbps = targetBytesOverride
    ? Math.min(preset.minVideoKbps || DEFAULT_MIN_VIDEO_KBPS, MIN_CAPPED_VIDEO_KBPS)
    : (preset.minVideoKbps || DEFAULT_MIN_VIDEO_KBPS);
  const minAudioKbps = preset.minAudioKbps || DEFAULT_MIN_AUDIO_KBPS;

  // 실제 출력 대비 88% 목표 비율로 하향 조정 (0.25 ~ 0.85 범위 클램프)
  const rawScale = (limitBytes * 0.88) / actualBytes;
  const scale = Math.min(0.85, Math.max(0.25, rawScale));
  const nextVideoKbps = Math.max(minVideoKbps, Math.floor(firstPassVideoKbps * scale));
  const nextAudioKbps = Math.max(minAudioKbps, Math.min(firstPassAudioKbps, nextVideoKbps < 300 ? minAudioKbps : 64));
  const currentWidth = Math.max(240, Number(firstPassMaxWidth) || preset.maxWidth || 1280);
  const currentFps = Number(firstPassFps) || 30;
  let nextMaxWidth = Math.min(currentWidth, pickResolutionForBitrate(preset.maxWidth || 1920, nextVideoKbps));
  let nextFps = Math.min(currentFps, pickFpsForBitrate(nextVideoKbps));
  if (scale < 0.8) {
    nextMaxWidth = Math.min(nextMaxWidth, nextRung(RESOLUTION_LADDER, currentWidth));
    nextFps = Math.min(nextFps, nextRung(FPS_LADDER, currentFps));
  }

  const reducedSomething =
    nextVideoKbps < firstPassVideoKbps ||
    nextAudioKbps < firstPassAudioKbps ||
    nextMaxWidth < currentWidth ||
    nextFps < currentFps;

  if (!reducedSomething) {
    return { canRetry: false };
  }

  return {
    canRetry: true,
    videoKbps: nextVideoKbps,
    audioKbps: nextAudioKbps,
    maxWidth: nextMaxWidth,
    fps: nextFps,
  };
}

function listPresets() {
  return Object.entries(PRESET_MAP).map(([key, p]) => ({
    key,
    label: p.label,
    place: p.place,
    value: p.value,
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

// ffmpeg 실패가 입력 읽기 때문인지 출력 쓰기 때문인지 stderr 로 가른다.
function classifyFfmpegFailurePhase(stderrText) {
  const text = String(stderrText || '');
  if (/error opening output|output file|av_interleaved_write_frame|error writing|\.ssak_tmp_/i.test(text)) return 'output';
  if (/error opening input|input files?|no such file|permission denied|eacces|eperm/i.test(text)) return 'input';
  return 'transcode';
}

class TranscodeJob {
  constructor({
    ffmpegBin,
    ffprobeBin = null,
    probeOutput = null,
    inputInfo = null,
    tempRegistry = null,
    input,
    output,
    presetKey,
    duration,
    inputSize,
    inputBitrate,
    inputVideoBitrate,
    inputAudioBitrate,
    encoder,
    encoders,
    onProgress,
    timeoutMs,
    stallTimeoutMs,
    spawnImpl = spawn,
    fsModule = fs,
  }) {
    const preset = PRESET_MAP[presetKey];
    if (!preset) throw createTranscodeError(`Unknown preset: ${presetKey}`, 'UNKNOWN_PRESET');

    this.ffmpegBin = ffmpegBin;
    this.ffprobeBin = ffprobeBin;
    this.probeOutput = typeof probeOutput === 'function' ? probeOutput : null;
    this.inputInfo = inputInfo;
    this.temps = tempRegistry || new TempRegistry({ fsModule });
    this.preset = preset;
    this.presetKey = presetKey;
    this.input = input;
    this.output = output;
    this._duration = duration;

    let resolvedInputSize = Number.isFinite(inputSize) && inputSize > 0 ? inputSize : 0;
    if (!resolvedInputSize && input) {
      try {
        const st = fsModule.statSync(input);
        if (st && Number.isFinite(st.size) && st.size > 0) resolvedInputSize = st.size;
      } catch { /* ignore */ }
    }
    this._inputSize = resolvedInputSize;
    this._inputBitrate = inputBitrate;
    this._inputVideoBitrate = inputVideoBitrate;
    this._inputAudioBitrate = inputAudioBitrate;
    const requestedEncoders = Array.isArray(encoders) && encoders.length ? encoders.slice() : [encoder || 'libopenh264'];
    this.encoders = preset.targetBytes || preset.needs.inputBitrate ? preferBitrateEncoder(requestedEncoders) : requestedEncoders;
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
    this.cleanupPending = false;
    this.cleanupRan = false;
    this._openTemps = new Set();
    this._runStarted = false;
    this._probeAbortController = new AbortController();
  }

  _runOnce(enc, targetFile, override = null, stage = 'primary') {
    const args = [
      '-hide_banner',
      '-nostdin',
      '-protocol_whitelist', 'file,pipe',
      ...this.preset.buildArgs({
        input: this.input,
        output: targetFile,
        duration: this.duration,
        inputSize: this._inputSize,
        inputBitrate: this._inputBitrate,
        inputVideoBitrate: this._inputVideoBitrate,
        inputAudioBitrate: this._inputAudioBitrate,
        enc,
        override,
        inputFrameRate: sourceFrameRate(this.inputInfo),
      }),
    ];
    this.stderrTail = [];
    this.timedOut = false;
    this.stalled = false;

    return new Promise((resolve, reject) => {
      const started = Date.now();
      let settled = false;
      let lastProgressSeconds = -1;
      let lastProgressFrame = -1;
      let pendingLine = '';
      let prematureEnd = false;
      let diskFullLine = '';
      const mapping = new Map();
      const readLine = (line) => {
        if (!line.trim()) return;
        this.stderrTail.push(line);
        if (this.stderrTail.length > 30) this.stderrTail.shift();
        if (PREMATURE_END_RE.test(line)) prematureEnd = true;
        if (/: No space left on device\s*$/i.test(line)) diskFullLine = line;
        const link = STREAM_MAP_RE.exec(line);
        if (link) mapping.set(Number(link[2]), Number(link[1]));
        if (FINALIZE_START_RE.test(line)) waitForFinalize();
      };
      this.proc = this.spawnImpl(this.ffmpegBin, args, { windowsHide: true });

      let overallTimer = null;
      let stallTimer = null;

      const clearTimers = () => {
        if (overallTimer) { overallTimer.clear(); overallTimer = null; }
        if (stallTimer) { stallTimer.clear(); stallTimer = null; }
      };

      const startStallTimer = (limitMs) => {
        stallTimer?.clear();
        stallTimer = createAwakeTimer(limitMs, () => {
          if (settled) return;
          this.stalled = true;
          terminateProcess(this.proc);
        });
      };
      const waitForFinalize = () => {
        if (settled) return;
        let bytes = 0;
        try { bytes = this.fsModule.statSync(targetFile).size; } catch { /* 크기를 모르면 원래 시간만 기다린다 */ }
        startStallTimer(this.stallTimeoutMs + Math.ceil(bytes / FINALIZE_BYTES_PER_MS));
      };
      startStallTimer(this.stallTimeoutMs);

      if (Number.isFinite(this.timeoutMs) && this.timeoutMs > 0) {
        overallTimer = createAwakeTimer(this.timeoutMs, () => {
          if (settled) return;
          this.timedOut = true;
          terminateProcess(this.proc);
        });
      }

      const finish = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimers();
        this.proc = null;
        fn(val);
      };

      this.proc.stderr.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        const lines = (pendingLine + text).split(/\r\n|\r|\n/);
        pendingLine = lines.pop().slice(-4096);
        lines.forEach(readLine);
        let advanced = false;
        const tm = text.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
        if (tm) {
          const seconds = +tm[1] * 3600 + +tm[2] * 60 + parseFloat(tm[3]);
          if (seconds > lastProgressSeconds) {
            lastProgressSeconds = seconds;
            advanced = true;
          }
          const ratio = this.duration > 0 ? Math.min(1, seconds / this.duration) : null;
          this.onProgress?.({ seconds, ratio, stage });
        }
        const fm = text.match(/frame=\s*(\d+)/);
        if (fm) {
          const frame = parseInt(fm[1], 10);
          if (frame > lastProgressFrame) {
            lastProgressFrame = frame;
            advanced = true;
          }
        }
        // Only reset stall watchdog when encoding progress (time= or frame=) actually advances.
        if (advanced) {
          stallTimer?.reset();
        }
      });

      this.proc.on('error', (e) => {
        finish(reject, Object.assign(e, { earlyDeath: true, code: e?.code || 'SPAWN_ERROR' }));
      });

      this.proc.on('close', (code) => {
        readLine(pendingLine);
        pendingLine = '';
        const wasCancelled = this.cancelled;
        const wasTimedOut = this.timedOut;
        const wasStalled = this.stalled;

        if (wasCancelled) {
          finish(reject, createTranscodeError('사용자에 의해 취소됨', 'ABORTED'));
        } else if (wasTimedOut) {
          finish(reject, createTranscodeError('변환 제한 시간을 초과했습니다 (ffmpeg 응답 시간 초과)', 'TIMEOUT'));
        } else if (wasStalled) {
          finish(reject, createTranscodeError('인코더 진행이 멈춰 작업을 중단했습니다 (ffmpeg 무진행)', 'STALLED'));
        } else if (code === 0) {
          this.usedEncoder = enc;
          finish(resolve, { seconds: lastProgressSeconds > 0 ? lastProgressSeconds : 0, mapping, prematureEnd });
        } else {
          const lastLines = this.stderrTail.slice(-8);
          // 뒤따르는 통계 줄에 밀려 저장 공간 부족이라는 진짜 원인이 빠지지 않게 한다.
          if (diskFullLine && !lastLines.includes(diskFullLine)) lastLines.unshift(diskFullLine);
          const tail = lastLines.join('\n');
          const err = createTranscodeError(`ffmpeg exited ${code}\n${tail}`, 'FFMPEG_FAILED', {
            // 느린 디스크에서는 인코더가 시작도 못 하고 끝나는 데 3초가 넘을 수 있다. 한 장면도 못 만들었으면 다음 인코더로 넘어간다.
            earlyDeath: Date.now() - started < 3000 || (lastProgressFrame <= 0 && lastProgressSeconds <= 0),
          });
          err.phase = classifyFfmpegFailurePhase(tail);
          finish(reject, err);
        }
      });
    });
  }

  // 인코더를 바꿀 때마다 새 임시 파일을 쓴다. 앞 파일 자리에 다른 파일이 들어와 있어도 덮어쓰지 않는다.
  async _runWithEncoders(override = null, stage = 'primary') {
    const outDir = path.dirname(this.output);
    let lastErr = null;
    for (const enc of this.encoders) {
      if (this.cancelled) break;
      let temp;
      try {
        temp = this.temps.create(outDir, this.preset.ext);
      } catch (e) {
        if (e && typeof e === 'object' && !e.phase) e.phase = 'output';
        throw e;
      }
      this._openTemps.add(temp);
      try {
        const run = await this._runOnce(enc, temp.path, override, stage);
        return { ...run, temp, encoder: enc };
      } catch (e) {
        lastErr = e;
        await this._discard(temp);
        if (this.cancelled || this.timedOut || this.stalled || !e.earlyDeath) break;
      }
    }
    throw lastErr || createTranscodeError('사용자에 의해 취소됨', 'ABORTED');
  }

  async _probe(filePath) {
    try {
      const options = { signal: this._probeAbortController.signal };
      if (this.probeOutput) return await this.probeOutput(filePath, options);
      const probeBin = this.ffprobeBin || inferFfprobeBinary(this.ffmpegBin, this.fsModule);
      return probeBin ? await runFfprobe(probeBin, filePath, options) : null;
    } catch {
      return null;
    }
  }

  // 잘린 것이 확실하면 던지고, 확신할 수 없으면 결과를 남기며 보여 줄 안내문을 돌려준다.
  async _checkIntegrity(run) {
    if (!this.inputInfo) this.inputInfo = await this._probe(this.input);
    if (this.cancelled) throw createTranscodeError('사용자에 의해 취소됨', 'ABORTED');
    const outputInfo = await this._probe(run.temp.path);
    if (!this.inputInfo?.streams?.length || !outputInfo?.streams?.length) {
      const coarse = assessOutputIntegrity({
        declaredDuration: this.duration,
        readDuration: run?.seconds,
        outputDuration: outputInfo?.format?.duration,
      });
      if (run?.prematureEnd) return reviewMessage({ reason: 'ended-early' });
      if (coarse.ok) return null;
      return reviewMessage({
        reason: 'short',
        expected: coarse.declaredDuration,
        actual: coarse.outputDuration || coarse.readDuration,
      });
    }
    const result = assessStreamIntegrity({
      sourceInfo: this.inputInfo,
      outputInfo,
      mapping: run?.mapping,
      prematureEnd: run?.prematureEnd,
    });
    if (result.verdict === 'truncated') {
      throw createTranscodeError(
        `원본 파일이 손상된 것으로 보입니다. 표시된 길이는 ${formatIntegritySeconds(result.expected)}지만 실제로 읽힌 길이는 ${formatIntegritySeconds(result.actual)}입니다. 원본을 다시 저장하거나 정상 재생되는 파일로 시도해 주세요.`,
        'INPUT_TRUNCATED',
        result,
      );
    }
    return result.verdict === 'review' ? reviewMessage(result) : null;
  }

  async _discard(temp) {
    if (!this._openTemps.delete(temp)) return 'gone';
    this.cleanupRan = true;
    const state = await this.temps.remove(temp);
    if (state !== 'gone' && state !== 'foreign') this.cleanupPending = true;
    return state;
  }

  async _cleanupAll() {
    for (const temp of [...this._openTemps]) await this._discard(temp);
  }

  cleanupSync() {
    if (this._openTemps.size) this.cleanupRan = true;
    for (const temp of this._openTemps) {
      const state = this.temps.removeSync(temp);
      if (state !== 'gone' && state !== 'foreign') this.cleanupPending = true;
    }
    this._openTemps.clear();
  }

  async run() {
    this._runStarted = true;
    let integrityWarning = null;
    let retried = false;
    let preFit = null;

    if (this.preset.targetBytes && this.duration > 0) {
      preFit = assessTargetFit({
        presetKey: this.presetKey,
        durationSec: this.duration,
        inputSize: this._inputSize,
        inputBitrate: this._inputBitrate,
        inputVideoBitrate: this._inputVideoBitrate,
        inputAudioBitrate: this._inputAudioBitrate,
      });
    }

    try {
      if (this.cancelled) {
        throw createTranscodeError('사용자에 의해 취소됨', 'ABORTED');
      }

      // 목표 용량 초과 또는 이미 목표 이하 원본보다 커진 경우 비트레이트·해상도·프레임·소리를 낮춰 최대 3번 다시 한다.
      const effectiveLimitBytes = this.preset.targetBytes
        ? (this._inputSize > 0 && this._inputSize <= this.preset.targetBytes ? this._inputSize : this.preset.targetBytes)
        : 0;
      const maxAttempts = preFit && effectiveLimitBytes > 0 ? 1 + MAX_TARGET_RETRIES : 1;
      let attemptParams = preFit
        ? { videoKbps: preFit.videoKbps, audioKbps: preFit.audioKbps, maxWidth: preFit.maxWidth, fps: preFit.fps }
        : null;
      let bestRun = null;
      let bestSize = 0;
      let bestEncoder = null;
      let bestWarning = null;
      let attempts = 0;

      for (let attemptNo = 1; attemptNo <= maxAttempts; attemptNo++) {
        attempts = attemptNo;
        if (this.cancelled) throw createTranscodeError('사용자에 의해 취소됨', 'ABORTED');
        if (attemptNo > 1) {
          this.onProgress?.({
            seconds: 0,
            ratio: this.duration > 0 ? 0 : null,
            stage: 'retry',
            attempt: attemptNo,
            message: bestSize > (this.preset.targetBytes || 0)
              ? `목표보다 커서 ${attemptNo}번째로 더 줄이고 있어요`
              : `원본보다 커지지 않게 ${attemptNo}번째로 더 줄이고 있어요`,
          });
        }

        let run = null;
        try {
          run = await this._runWithEncoders(attemptNo === 1 ? null : attemptParams, attemptNo === 1 ? 'primary' : 'retry');
        } catch (err) {
          if (attemptNo === 1 || !bestRun || this.cancelled) throw err;
          break;
        }
        if (this.cancelled) {
          await this._discard(run.temp);
          throw createTranscodeError('사용자에 의해 취소됨', 'ABORTED');
        }
        this.onProgress?.({ seconds: this.duration, ratio: this.duration > 0 ? 1 : null, stage: 'verify' });
        let warning = null;
        try {
          warning = await this._checkIntegrity(run);
        } catch (err) {
          await this._discard(run.temp);
          if (attemptNo === 1 || !bestRun || this.cancelled) throw err;
          break;
        }
        const size = this.fsModule.statSync(run.temp.path).size;
        if (!bestRun || size < bestSize) {
          if (bestRun) await this._discard(bestRun.temp);
          bestRun = run;
          bestSize = size;
          bestEncoder = run.encoder || this.usedEncoder;
          bestWarning = warning;
          if (attemptNo > 1) retried = true;
        } else {
          await this._discard(run.temp);
          if (attemptNo > 1) break;
        }

        if (!effectiveLimitBytes || bestSize <= effectiveLimitBytes || !attemptParams || attemptNo >= maxAttempts) break;
        const nextPlan = computeRetryParams({
          preset: this.preset,
          firstPassVideoKbps: attemptParams.videoKbps,
          firstPassAudioKbps: attemptParams.audioKbps,
          firstPassMaxWidth: attemptParams.maxWidth,
          firstPassFps: attemptParams.fps,
          actualBytes: bestSize,
          targetBytesOverride: effectiveLimitBytes,
        });
        if (!nextPlan.canRetry) break;
        attemptParams = nextPlan;
      }

      if (this.cancelled) {
        throw createTranscodeError('사용자에 의해 취소됨', 'ABORTED');
      }
      if (!bestRun) {
        throw createTranscodeError('압축 결과를 만들지 못했습니다', 'TRANSCODE_FAILED');
      }
      integrityWarning = bestWarning;
      const chosen = bestRun.temp;
      this.usedEncoder = bestEncoder;

      // 그 사이 다른 파일로 바뀌었으면 남의 파일을 결과로 내놓지 않는다.
      if (['foreign', 'gone'].includes(this.temps.inspect(chosen))) {
        throw createTranscodeError('저장 중이던 임시 파일이 다른 프로그램에 의해 바뀌거나 지워졌습니다. 다시 시도해 주세요.', 'TEMP_REPLACED');
      }
      this.onProgress?.({ seconds: this.duration, ratio: this.duration > 0 ? 1 : null, stage: 'save' });
      const committedOutput = await commitOutputWithoutOverwrite(chosen.path, this.output, { fsModule: this.fsModule });
      this.output = committedOutput;
      await this._discard(chosen);
      const committedSize = this.fsModule.statSync(committedOutput).size;
      const targetBytes = this.preset.targetBytes || null;
      const exceededTarget = Boolean(targetBytes && committedSize > targetBytes);
      const largerThanInput = Boolean(
        this._inputSize > 0 &&
        committedSize > this._inputSize &&
        this.presetKey !== 'audio-mp3',
      );
      let warning = null;
      if (exceededTarget) {
        warning = `목표 용량 초과 (실제 ${formatMB(committedSize)} / 목표 ${formatMB(targetBytes)}) — 영상 길이나 해상도를 줄이거나 더 큰 프리셋을 선택해 보세요.`;
      } else if (largerThanInput) {
        warning = `결과 파일(${formatMB(committedSize)})이 원본(${formatMB(this._inputSize)})보다 커졌어요. 원본 파일을 그대로 사용하시는 것을 권장합니다.`;
      }

      return {
        ok: true,
        cancelled: false,
        output: this.output,
        outSize: committedSize,
        inputSize: this._inputSize || null,
        targetBytes,
        exceededTarget,
        largerThanInput,
        alreadyUnderTarget: Boolean(preFit?.alreadyUnderTarget),
        retried,
        attempts,
        usedEncoder: this.usedEncoder,
        warning,
        integrityWarning,
      };
    } catch (err) {
      await this._cleanupAll();
      throw err;
    }
  }

  cancel() {
    this.cancelled = true;
    try { this._probeAbortController.abort(); } catch { /* ignore */ }
    if (this.proc) {
      terminateProcess(this.proc);
    } else if (!this._runStarted) {
      void this._cleanupAll();
    }
  }
}

module.exports = {
  TranscodeJob,
  listPresets,
  detectEncoders,
  measureDuration,
  targetBitrateKbps,
  assessTargetFit,
  computeRetryParams,
  computeTranscodeTimeoutMs,
  sourceFrameRate,
  encRateArgs,
  encQualityArgs,
  mfQualityFromCrf,
  scaleFilter,
  outputBaseName,
  reserveOutputPath,
  commitOutputWithoutOverwrite,
  assessOutputIntegrity,
  terminateProcess,
  createTranscodeError,
  MAX_SAFE_VIDEO_KBPS,
  PRESET_MAP,
};
