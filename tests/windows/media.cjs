'use strict';

// 시험 영상을 만들고, 압축 결과 파일을 직접 열어 재는 도구 모음. 배포본에 든 ffmpeg 만 쓴다.
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function createMedia(binDir) {
  const FFMPEG = path.join(binDir, 'ffmpeg.exe');
  const FFPROBE = path.join(binDir, 'ffprobe.exe');

  function run(bin, args, { encoding = 'utf8', allowFail = false } = {}) {
    const r = spawnSync(bin, args, { windowsHide: true, encoding, maxBuffer: 512 * 1024 * 1024 });
    if (r.error) throw r.error;
    if (r.status !== 0 && !allowFail) throw new Error(`${path.basename(bin)} exit ${r.status}: ${String(r.stderr).slice(-1500)}`);
    return r;
  }
  const make = (...args) => run(FFMPEG, ['-v', 'error', '-nostdin', '-y', ...args]);

  const fraction = (text) => {
    const [a, b] = String(text || '0/1').split('/').map(Number);
    return b ? a / b : 0;
  };

  function probe(file) {
    const info = JSON.parse(run(FFPROBE, ['-v', 'error', '-of', 'json', '-show_format', '-show_streams', file]).stdout);
    const v = info.streams.find((s) => s.codec_type === 'video');
    const a = info.streams.find((s) => s.codec_type === 'audio');
    const rotation = Number(v?.side_data_list?.find((d) => d.rotation !== undefined)?.rotation || 0);
    const turned = Math.abs(rotation) % 180 === 90;
    return {
      size: fs.statSync(file).size,
      duration: Number(info.format.duration || 0),
      video: v ? {
        codec: v.codec_name, profile: v.profile, pix: v.pix_fmt, transfer: v.color_transfer || '-',
        width: turned ? v.height : v.width, height: turned ? v.width : v.height, rotation,
        fps: fraction(v.avg_frame_rate), topFps: Math.max(fraction(v.avg_frame_rate), fraction(v.r_frame_rate)), duration: Number(v.duration || 0), kbps: Math.round(Number(v.bit_rate || 0) / 1000),
      } : null,
      audio: a ? { codec: a.codec_name, rate: Number(a.sample_rate), channels: a.channels, kbps: Math.round(Number(a.bit_rate || 0) / 1000) } : null,
    };
  }

  // 처음부터 끝까지 풀어 본다. 오류 줄이 하나라도 있으면 재생에 문제가 있는 파일로 본다.
  function decodeAll(file) {
    const r = run(FFMPEG, ['-v', 'error', '-nostdin', '-xerror', '-i', file, '-f', 'null', '-'], { allowFail: true });
    return { ok: r.status === 0 && !r.stderr.trim(), detail: r.stderr.trim().slice(0, 300) };
  }

  // 한 장면의 밝기만 작은 그림으로 꺼낸다(저장된 회전은 ffmpeg 가 적용한다). 색 표시(HDR)에 따른 변환은 끼지 않는다.
  function picture(file, atSec, w, h) {
    const r = run(FFMPEG, ['-v', 'error', '-nostdin', '-ss', String(atSec), '-i', file, '-frames:v', '1',
      '-vf', `scale=${w}:${h}:flags=area,format=yuv420p,extractplanes=y`, '-f', 'rawvideo', '-'], { encoding: 'buffer' });
    if (r.stdout.length !== w * h) throw new Error(`no picture at ${atSec}s in ${path.basename(file)} (${r.stdout.length} bytes)`);
    return r.stdout;
  }

  function comparePictures(a, b) {
    let ma = 0; let mb = 0;
    for (let i = 0; i < a.length; i++) { ma += a[i]; mb += b[i]; }
    ma /= a.length; mb /= b.length;
    let sab = 0; let saa = 0; let sbb = 0; let se = 0;
    for (let i = 0; i < a.length; i++) {
      const da = a[i] - ma; const db = b[i] - mb;
      sab += da * db; saa += da * da; sbb += db * db; se += (a[i] - b[i]) ** 2;
    }
    const mse = se / a.length;
    return { like: sab / Math.sqrt((saa || 1) * (sbb || 1)), psnr: mse ? 10 * Math.log10(65025 / mse) : 99 };
  }

  // 원본과 결과의 같은 시각 장면을 비교한다. like 1 이면 같은 그림.
  function lookAlike(src, out, duration, display) {
    const w = display.width >= display.height ? 320 : 180;
    const h = Math.max(2, Math.round((w * display.height) / display.width));
    const frame = 1 / (probe(out).video.fps || 30);
    let worst = { like: 1, psnr: 99, off: 0 };
    for (const part of [0.1, 0.5, 0.9]) {
      const at = Math.max(0, duration * part);
      const shown = picture(src, at, w, h);
      // 같은 시각의 장면이 한 칸 어긋날 수 있어 앞뒤 한 칸도 본다. 어긋난 칸 수는 off 로 남긴다.
      const got = [0, -1, 1].map((off) => ({ off, ...comparePictures(shown, picture(out, Math.max(0, at + off * frame), w, h)) }))
        .reduce((a, b) => (b.psnr > a.psnr + 0.5 ? b : a));
      if (got.psnr < worst.psnr) worst = got;
    }
    return { like: Number(worst.like.toFixed(3)), psnr: Number(worst.psnr.toFixed(1)), off: worst.off };
  }

  // 440Hz 시험음이 얼마나 남았는지(0~1)와 소리 길이.
  function tone(file) {
    const r = run(FFMPEG, ['-v', 'error', '-nostdin', '-i', file, '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', '-'], { encoding: 'buffer' });
    const n = Math.floor(r.stdout.length / 2);
    const from = Math.floor(n / 4);
    const len = Math.min(8000, n - from);
    let re = 0; let im = 0; let total = 0;
    for (let i = 0; i < len; i++) {
      const s = r.stdout.readInt16LE((from + i) * 2);
      re += s * Math.cos((2 * Math.PI * 440 * i) / 8000);
      im += s * Math.sin((2 * Math.PI * 440 * i) / 8000);
      total += s * s;
    }
    return { seconds: n / 8000, share: total ? Number(((2 * (re * re + im * im)) / (len * total)).toFixed(3)) : 0 };
  }

  const digest = (file) => {
    const hash = createHash('sha256');
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(8 * 1024 * 1024);
    try {
      for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) hash.update(buf.subarray(0, n));
    } finally { fs.closeSync(fd); }
    return `${hash.digest('hex')}:${fs.statSync(file).mtimeMs}`;
  };

  const picSrc = (size, rate, sec) => ['-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=${rate}:duration=${sec}`];
  const snd = (sec) => ['-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${sec}`];
  const h264 = (rate) => ['-pix_fmt', 'yuv420p', '-c:v', 'libopenh264', '-b:v', rate, '-maxrate', rate, '-allow_skip_frames', '0'];
  const aac = (rate) => ['-ac', '2', '-c:a', 'aac', '-b:a', rate];
  const grain = 'noise=alls=14:allf=t';

  const recipes = {
    fhd: (f) => make(...picSrc('1920x1080', 30, 24), ...snd(24), '-vf', grain, ...h264('14M'), ...aac('192k'), f),
    portrait: (f) => make(...picSrc('1080x1920', 30, 12), ...snd(12), '-vf', grain, ...h264('9M'), ...aac('128k'), f),
    rotated: (f) => {
      const flat = `${f}.flat.mp4`;
      make(...picSrc('1280x720', 30, 10), ...snd(10), '-vf', grain, ...h264('5M'), ...aac('128k'), flat);
      make('-display_rotation', '90', '-i', flat, '-c', 'copy', f);
      fs.unlinkSync(flat);
    },
    phone: (f) => fs.copyFileSync(path.join(__dirname, 'phone-hdr-rotated.mov'), f),
    odd: (f) => make(...picSrc('640x360', 25, 8), ...snd(8), '-vf', `${grain},scale=641:361`, '-pix_fmt', 'yuv420p', '-c:v', 'libvpx-vp9',
      '-b:v', '1500k', '-deadline', 'realtime', '-cpu-used', '8', '-c:a', 'libopus', '-b:a', '96k', f),
    hdr: (f) => make(...picSrc('1920x1080', 24, 6), ...snd(6), '-vf', grain, '-pix_fmt', 'yuv420p10le', '-c:v', 'libvpx-vp9', '-profile:v', '2',
      '-b:v', '8M', '-deadline', 'realtime', '-cpu-used', '8', '-row-mt', '1', '-color_primaries', 'bt2020', '-color_trc', 'smpte2084',
      '-colorspace', 'bt2020nc', ...aac('128k'), f),
    silent: (f) => make(...picSrc('1280x720', 30, 10), '-vf', grain, ...h264('5M'), f),
    vfr: (f) => make(...picSrc('1280x720', 30, 15), ...snd(15),
      '-vf', `${grain},select='if(lt(t,5),1,if(lt(t,10),not(mod(n,3)),not(mod(n,7))))'`, '-fps_mode', 'vfr', ...h264('4M'), ...aac('128k'), f),
    uhd: (f) => make(...picSrc('3840x2160', 30, 4), ...snd(4), '-vf', grain, ...h264('30M'), ...aac('192k'), f),
    light: (f) => make(...picSrc('854x480', 10, 60), ...snd(60), ...h264('220k'), ...aac('64k'), f),
    // 25분, 화면 녹화처럼 가벼운 영상. 1분을 만들어 이어 붙인다.
    lecture: (f) => {
      const part = `${f}.part.mp4`;
      make(...picSrc('854x480', 10, 60), ...snd(60), ...h264('220k'), ...aac('64k'), part);
      make('-stream_loop', '24', '-i', part, '-c', 'copy', f);
      fs.unlinkSync(part);
    },
    // 300MB 를 넘는 1080p 영상
    huge: (f) => {
      const part = `${f}.part.mp4`;
      make(...picSrc('1920x1080', 30, 10), ...snd(10), '-vf', 'noise=alls=30:allf=t', '-pix_fmt', 'yuv420p', '-c:v', 'mpeg4', '-b:v', '36M', '-minrate', '36M',
        '-maxrate', '36M', '-bufsize', '36M', ...aac('192k'), part);
      make('-stream_loop', '9', '-i', part, '-c', 'copy', f);
      fs.unlinkSync(part);
    },
  };

  return { FFMPEG, FFPROBE, run, probe, decodeAll, lookAlike, tone, digest, recipes };
}

module.exports = { createMedia };
