'use strict';

// 인코더를 하나씩만 쓰게 하고 앱의 변환 관리자를 돌려 화질과 용량을 잰다.
// Windows 내장 인코더가 없는 PC(N 에디션)는 libopenh264 만 쓰게 된다.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMedia } = require('./media.cjs');

const ROOT = path.resolve(__dirname, '..', '..');
const code = path.resolve(process.argv[process.argv.indexOf('--code') + 1]);
const { TranscodeManager } = require(path.join(code, 'electron', 'job-manager.js'));
const bin = path.join(ROOT, 'resources', 'bin');
const media = createMedia(bin);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-enc-'));

(async () => {
  let bad = 0;
  const clips = {};
  for (const [key, ext] of [['fhd', 'mp4'], ['uhd', 'mp4'], ['hdr', 'mkv'], ['odd', 'webm'], ['light', 'mp4']]) {
    clips[key] = path.join(dir, `${key}.${ext}`);
    media.recipes[key](clips[key]);
  }
  for (const enc of ['h264_mf', 'libopenh264', 'h264_nvenc', 'h264_qsv', 'h264_amf']) {
    const hardware = !['h264_mf', 'libopenh264'].includes(enc);
    for (const [key, file] of Object.entries(clips)) {
      for (const presetKey of hardware ? ['youtube-1080p'] : ['youtube-1080p', 'web-720p', 'bitrate-half', 'discord-10mb', 'discord-25mb']) {
        if (hardware && key !== 'fhd') continue;
        const src = media.probe(file);
        const manager = new TranscodeManager({
          getBinaries: () => ({ ffmpegBin: path.join(bin, 'ffmpeg.exe'), ffprobeBin: path.join(bin, 'ffprobe.exe') }),
          getEncoders: async () => [enc],
        });
        const t = Date.now();
        const r = await manager.transcode({ input: file, presetKey });
        const name = `${enc} / ${key} / ${presetKey}`;
        if (!r.ok) {
          if (!hardware) bad++;
          console.log(`${hardware ? 'no card' : 'BAD '} ${name} | ${String(r.message).replace(/\s+/g, ' ').slice(-260)}`);
          continue;
        }
        const out = media.probe(r.output);
        const look = media.lookAlike(file, r.output, src.duration, src.video);
        const ok = media.decodeAll(r.output).ok && out.video.pix === 'yuv420p' && Math.abs(out.duration - src.duration) < 0.3 && look.like > 0.9
          && (!r.targetBytes || out.size <= r.targetBytes) && (presetKey !== 'bitrate-half' || out.size < src.size * 0.65);
        if (!ok) bad++;
        console.log(`${ok ? 'OK  ' : 'BAD '} ${name} | ${(src.size / 1048576).toFixed(2)} -> ${(out.size / 1048576).toFixed(2)}MB (${Math.round((out.size / src.size) * 100)}%), ${out.video.width}x${out.video.height} ${out.video.fps.toFixed(1)}fps ${out.video.kbps}kbps ${out.video.pix} ${src.video.transfer}>${out.video.transfer}, psnr ${look.psnr}${look.off ? ` (${look.off} frame)` : ''}, attempts ${r.attempts}, ${Date.now() - t}ms`);
      }
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`${bad} BAD`);
  process.exit(bad ? 1 : 0);
})();
