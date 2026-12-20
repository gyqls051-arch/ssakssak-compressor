'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { TranscodeJob, listPresets, reserveOutputPath, measureDuration } = require('./transcode');
const { runFfprobe } = require('./ffprobe');
const { validateMediaInputPath, validateOutputDir, normalizePathKey } = require('./security');

function extractProbeMetrics(info, canonicalInput, fsModule = fs) {
  const duration = parseFloat(info?.format?.duration) || 0;
  const inputBitrate = parseInt(info?.format?.bit_rate, 10) || 0;
  let inputSize = parseInt(info?.format?.size, 10) || 0;
  if (!inputSize && canonicalInput) {
    try {
      const st = fsModule.statSync(canonicalInput);
      if (st && Number.isFinite(st.size) && st.size > 0) inputSize = st.size;
    } catch { /* ignore */ }
  }

  let inputVideoBitrate = 0;
  let inputAudioBitrate = 0;
  if (Array.isArray(info?.streams)) {
    const videoStream = info.streams.find((s) => s && s.codec_type === 'video');
    const audioStream = info.streams.find((s) => s && s.codec_type === 'audio');
    if (videoStream) inputVideoBitrate = parseInt(videoStream.bit_rate, 10) || 0;
    if (audioStream) inputAudioBitrate = parseInt(audioStream.bit_rate, 10) || 0;
  }

  return {
    duration,
    inputBitrate,
    inputSize,
    inputVideoBitrate,
    inputAudioBitrate,
  };
}

class TranscodeManager {
  constructor({
    getBinaries,
    getEncoders,
    approvedOutputDirs = new Set(),
    producedOutputs = new Set(),
    runFfprobeImpl = runFfprobe,
    TranscodeJobClass = TranscodeJob,
    reserveOutputPathImpl = reserveOutputPath,
    measureDurationImpl = measureDuration,
    tempRegistry = null,
    fsModule = fs,
    installDir = null,
  }) {
    this.getBinaries = getBinaries;
    this.getEncoders = getEncoders;
    this.approvedOutputDirs = approvedOutputDirs;
    this.producedOutputs = producedOutputs;
    this.runFfprobeImpl = runFfprobeImpl;
    this.TranscodeJobClass = TranscodeJobClass;
    this.reserveOutputPathImpl = reserveOutputPathImpl;
    this.measureDurationImpl = measureDurationImpl;
    this.tempRegistry = tempRegistry;
    this.fsModule = fsModule;
    this.installDir = installDir;

    this.activeTask = null;
  }

  isBusy() {
    return this.activeTask !== null;
  }

  async transcode(payload, { onProgress } = {}) {
    const { ffmpegBin, ffprobeBin } = this.getBinaries();
    if (!ffmpegBin || !ffprobeBin) {
      throw Object.assign(new Error('ffmpeg.exe 또는 ffprobe.exe를 찾을 수 없습니다 (resources/bin)'), {
        code: 'MISSING_BINARY',
      });
    }
    if (!payload || typeof payload !== 'object') {
      throw Object.assign(new Error('잘못된 변환 요청입니다'), { code: 'INVALID_PAYLOAD' });
    }

    // Synchronous single-active-job lock BEFORE any await (fixes M4 race & double-run)
    if (this.activeTask !== null) {
      throw Object.assign(new Error('이미 변환이 진행 중입니다'), { code: 'BUSY' });
    }

    const { input, presetKey, outputDir } = payload;
    let canonicalInput;
    try {
      canonicalInput = validateMediaInputPath(input, { fsModule: this.fsModule });
    } catch (err) {
      return {
        ok: false,
        cancelled: false,
        code: err?.code || 'INVALID_INPUT',
        phase: 'input',
        message: err?.message || String(err),
      };
    }

    const preset = listPresets().find((p) => p.key === presetKey);
    if (!preset) {
      throw Object.assign(new Error('알 수 없는 프리셋입니다'), { code: 'UNKNOWN_PRESET' });
    }

    let canonicalOutDir;
    try {
      canonicalOutDir = validateOutputDir({
        outputDir,
        inputCanonical: canonicalInput,
        approvedOutputDirs: this.approvedOutputDirs,
        fsModule: this.fsModule,
        installDir: this.installDir,
      });
    } catch (err) {
      return {
        ok: false,
        cancelled: false,
        code: err?.code || 'INVALID_OUTPUT_DIR',
        phase: 'output',
        message: err?.message || String(err),
      };
    }

    const abortController = new AbortController();
    let resolveDone;
    const donePromise = new Promise((resolve) => {
      resolveDone = resolve;
    });

    const task = {
      abortController,
      cancelled: false,
      job: null,
      donePromise,
    };
    this.activeTask = task;

    try {
      // Wait for background encoder detection if still running (Minor 9)
      let encoders = await this.getEncoders();
      if (task.cancelled || abortController.signal.aborted) {
        return { ok: false, cancelled: true, code: 'ABORTED', message: '사용자에 의해 취소됨' };
      }

      // Run ffprobe with AbortSignal so cancel() kills ffprobe immediately (M4)
      let info = null;
      try {
        info = await this.runFfprobeImpl(ffprobeBin, canonicalInput, {
          signal: abortController.signal,
        });
      } catch (probeErr) {
        if (task.cancelled || abortController.signal.aborted || probeErr?.code === 'ABORTED' || probeErr?.cancelled === true) {
          return { ok: false, cancelled: true, code: 'ABORTED', message: '사용자에 의해 취소됨' };
        }
        info = null;
      }

      if (task.cancelled || abortController.signal.aborted) {
        return { ok: false, cancelled: true, code: 'ABORTED', message: '사용자에 의해 취소됨' };
      }

      const metrics = extractProbeMetrics(info, canonicalInput, this.fsModule);
      // 길이를 모를 때(재분석 실패로 info 가 없거나 길이가 0 포함)와 비트레이트가 필요할 때 먼저 잰다.
      if (!metrics.duration || (preset.needsInputBitrate && !metrics.inputBitrate)) {
        onProgress?.({ seconds: 0, ratio: null, stage: 'measure', message: '영상 길이를 재고 있어요' });
        if (!metrics.duration) {
          metrics.duration = await this.measureDurationImpl(ffmpegBin, canonicalInput, { signal: abortController.signal });
        }
        if (!metrics.inputBitrate && metrics.duration > 0) {
          metrics.inputBitrate = Math.round((metrics.inputSize * 8) / metrics.duration);
        }
        if (task.cancelled || abortController.signal.aborted) {
          return { ok: false, cancelled: true, code: 'ABORTED', message: '사용자에 의해 취소됨' };
        }
        if (!metrics.duration) {
          onProgress?.({ seconds: 0, ratio: null, stage: 'unknown', message: '영상 길이를 알 수 없어 진행률 없이 압축해요' });
        }
      }
      const base = path.basename(canonicalInput).replace(/\.[^.]+$/, '');
      const output = this.reserveOutputPathImpl({
        dir: canonicalOutDir,
        baseName: base,
        ext: preset.ext,
        fsModule: this.fsModule,
      });
      if (task.cancelled || abortController.signal.aborted) {
        return { ok: false, cancelled: true, code: 'ABORTED', message: '사용자에 의해 취소됨' };
      }

      const job = new this.TranscodeJobClass({
        ffmpegBin,
        ffprobeBin,
        probeOutput: (filePath, options) => this.runFfprobeImpl(ffprobeBin, filePath, options),
        inputInfo: info,
        tempRegistry: this.tempRegistry,
        input: canonicalInput,
        output,
        presetKey,
        duration: metrics.duration,
        inputSize: metrics.inputSize,
        inputBitrate: metrics.inputBitrate,
        inputVideoBitrate: metrics.inputVideoBitrate,
        inputAudioBitrate: metrics.inputAudioBitrate,
        encoders,
        fsModule: this.fsModule,
        onProgress,
      });
      task.job = job;

      if (task.cancelled || abortController.signal.aborted) {
        job.cancel();
        await job._cleanupAll();
        return {
          ok: false,
          cancelled: true,
          code: 'ABORTED',
          message: '사용자에 의해 취소됨',
          cleanupPending: job.cleanupPending === true,
          cleanupRan: job.cleanupRan === true,
        };
      }

      const result = await job.run();
      this.producedOutputs.add(normalizePathKey(result.output));
      return result;
    } catch (err) {
      if (task.cancelled || abortController.signal.aborted || err?.code === 'ABORTED' || err?.cancelled === true) {
        return {
          ok: false,
          cancelled: true,
          code: 'ABORTED',
          message: '사용자에 의해 취소됨',
          cleanupPending: task.job?.cleanupPending === true,
          cleanupRan: task.job?.cleanupRan === true,
        };
      }
      const outputFsCodes = ['EACCES', 'EPERM', 'EROFS', 'ENOSPC'];
      return {
        ok: false,
        cancelled: false,
        code: err?.code || 'TRANSCODE_FAILED',
        phase: err?.phase || (outputFsCodes.includes(err?.code) ? 'output' : 'transcode'),
        message: err?.message || String(err),
        cleanupPending: task.job?.cleanupPending === true,
        cleanupRan: task.job?.cleanupRan === true,
        ...(err?.code === 'INPUT_TRUNCATED' ? { expected: err.expected, actual: err.actual } : {}),
      };
    } finally {
      if (this.activeTask === task) {
        this.activeTask = null;
      }
      resolveDone();
    }
  }

  cancel() {
    const task = this.activeTask;
    if (!task) return false;
    task.cancelled = true;
    try {
      task.abortController.abort();
    } catch { /* ignore */ }
    if (task.job) {
      task.job.cancel();
    }
    return true;
  }

  async cancelAndWait(timeoutMs = 5000) {
    const task = this.activeTask;
    if (!task) return;
    this.cancel();

    let timer = null;
    try {
      await Promise.race([
        task.donePromise,
        new Promise((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          if (timer.unref) timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }

    // Fallback sync cleanup if process did not settle within timeout
    if (task.job) {
      task.job.cleanupSync();
    }
  }
}

module.exports = {
  TranscodeManager,
  extractProbeMetrics,
};
