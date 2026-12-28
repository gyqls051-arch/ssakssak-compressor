'use strict';

// 설치된 앱을 켜서 간판 기능을 끝까지 해 보고, 나온 파일을 직접 재서 약속과 맞는지 본다.
// node tests/windows/features.cjs --exe <설치된 exe> --group presets|limits|flow|drives
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMedia } = require('./media.cjs');
const { startApp, sleep, waitFor, powershell } = require('./app.cjs');

const arg = (name) => process.argv[process.argv.indexOf(`--${name}`) + 1];
const EXE = arg('exe');
const GROUP = arg('group');
const media = createMedia(path.join(path.dirname(EXE), 'resources', 'bin'));
const MB = 1024 * 1024;
const mb = (n) => `${(n / MB).toFixed(2)}MB`;

const work = fs.mkdtempSync(path.join(os.tmpdir(), '압축 시험 '));
const dir = path.join(work, '한글 폴더 (영상)');
fs.mkdirSync(dir);

const results = [];
function note(ok, name, detail = '') {
  results.push({ ok, name });
  console.log(`${ok ? 'OK  ' : 'BAD '} ${name}${detail ? ` | ${detail}` : ''}`);
}
const info = (text) => console.log(`     ${text}`);
async function step(name, fn) {
  try { await fn(); } catch (err) { note(false, name, `stopped: ${String(err?.stack || err).slice(0, 900)}`); }
}

const CLIPS = {
  fhd: ['가로 1080p 소리 있음.mp4', '1080p with sound'],
  portrait: ['세로 영상 1080x1920.mp4', 'portrait'],
  rotated: ['돌려 찍은 영상.mp4', 'rotated flag'],
  phone: ['휴대폰 HDR 세로.mov', 'HEVC 10-bit HLG, rotated'],
  odd: ['홀수 크기 641x361.webm', 'odd size'],
  hdr: ['HDR 10비트.mkv', '10-bit PQ'],
  silent: ['소리 없는 영상.mp4', 'silent'],
  vfr: ['프레임 들쭉날쭉.mp4', 'variable frame rate'],
  uhd: ['4K 영상.mp4', '4K'],
  lecture: ['긴 강의 25분.mp4', '25 min low bitrate'],
  huge: ['큰 영상 1080p.mp4', 'over 300 MB'],
};

function makeClips(keys) {
  const clips = {};
  for (const key of keys) {
    const file = path.join(dir, CLIPS[key][0]);
    const t = Date.now();
    media.recipes[key](file);
    clips[key] = { key, file, label: CLIPS[key][1], src: media.probe(file), digest: media.digest(file) };
    const { src } = clips[key];
    info(`made ${key}: ${src.video.width}x${src.video.height} rot ${src.video.rotation} ${src.video.codec} ${src.video.pix} ${src.video.transfer} ${src.video.fps.toFixed(2)}fps ${src.duration.toFixed(2)}s ${mb(src.size)} audio ${src.audio ? src.audio.codec : 'none'} (${Date.now() - t}ms)`);
  }
  return clips;
}

const TARGET = { 'kakao-300mb': 300 * MB, 'discord-25mb': 25 * MB, 'discord-10mb': 10 * MB };
const even = (n) => Math.max(2, Math.floor(n / 2) * 2);

function checkResult(preset, clip, item, { allowOver = false } = {}) {
  const name = `${preset} / ${clip.label}`;
  const { src } = clip;
  if (preset === 'audio-mp3' && !src.audio) {
    note(item.state === '실패' && /소리가 없어요/.test(item.error || ''), name, `state ${item.state}, message "${item.error}"`);
    return;
  }
  if (!item.output || !fs.existsSync(item.output)) {
    note(false, name, `no file. state ${item.state}, "${item.error}" ${String(item.raw || '').replace(/\s+/g, ' ')}`);
    return;
  }
  const out = media.probe(item.output);
  const bad = [];
  const want = (cond, text) => { if (!cond) bad.push(text); };
  const facts = [`${mb(src.size)} -> ${mb(out.size)}`, `${src.duration.toFixed(2)}s -> ${out.duration.toFixed(2)}s`];
  const decoded = media.decodeAll(item.output);
  want(decoded.ok, `decode: ${decoded.detail}`);
  want(path.dirname(item.output).toLowerCase() === dir.toLowerCase(), 'saved elsewhere');
  want(/_압축(_\d+)?\.(mp4|mp3)$/.test(item.output), 'name');
  want(out.size === item.outSize, `app shows ${item.outSize}, file ${out.size}`);
  want(Math.abs(out.duration - src.duration) <= Math.max(0.25, src.duration * 0.01), 'length');
  if (preset === 'audio-mp3') {
    want(!out.video && out.audio?.codec === 'mp3', 'not a plain mp3');
    want(Math.abs((out.size * 8) / out.duration / 1000 - 192) < 12, 'not 192 kbps');
  } else {
    const v = out.video;
    want(v.codec === 'h264' && v.pix === 'yuv420p', `format ${v.codec} ${v.pix}`);
    want(v.rotation === 0, `rotation ${v.rotation}`);
    const long = Math.max(src.video.width, src.video.height);
    const cap = preset === 'youtube-1080p' ? 1920 : preset === 'web-720p' ? 1280 : Infinity;
    if (!TARGET[preset]) {
      const scale = Math.min(1, cap / long);
      want(Math.abs(v.width - even(src.video.width * scale)) <= 2 && Math.abs(v.height - even(src.video.height * scale)) <= 2, `size ${v.width}x${v.height}`);
      want(Math.abs(v.fps - src.video.fps) < 0.6 || clip.key === 'vfr', `fps ${v.fps}`);
    }
    want(Math.abs(v.width / v.height - src.video.width / src.video.height) < 0.03, `shape ${v.width}x${v.height}`);
    want(v.fps <= src.video.topFps + 0.6, `more frames than source: ${v.fps}`);
    want(!v.duration || Math.abs(v.duration - src.duration) <= Math.max(0.3, src.duration * 0.01), `picture track ${v.duration}s`);
    const look = media.lookAlike(clip.file, item.output, Math.min(out.duration, src.duration), src.video);
    want(look.like >= 0.9, 'picture differs');
    facts.push(`${v.width}x${v.height} ${v.fps.toFixed(1)}fps ${v.kbps}kbps${src.video.transfer !== '-' || v.transfer !== '-' ? ` ${src.video.transfer}>${v.transfer}` : ''}`, `alike ${look.like} psnr ${look.psnr}${look.off ? ` (${look.off} frame)` : ''}`);
    if (TARGET[preset]) {
      if (allowOver) want(out.size <= TARGET[preset] || (item.state === '용량 초과' && /목표 용량 초과/.test(item.warning)), 'over the limit without saying so');
      else want(out.size <= TARGET[preset], `over the limit ${mb(TARGET[preset])}`);
    }
    if (preset === 'bitrate-half') {
      facts.push(`${Math.round((out.size / src.size) * 100)}% of source`);
      want(out.size <= src.size * 0.65, 'not half');
    } else want(out.size <= src.size * 1.02 || item.state === '원본보다 큼', 'larger than source without saying so');
  }
  want(Boolean(out.audio) === Boolean(src.audio), 'sound track');
  if (src.audio && out.audio) {
    const t = media.tone(item.output);
    want(t.share > 0.6 && Math.abs(t.seconds - src.duration) <= Math.max(0.3, src.duration * 0.01), 'sound content');
    facts.push(`sound ${out.audio.codec} ${t.seconds.toFixed(2)}s tone ${t.share}`);
  }
  facts.push(item.state);
  if (item.warning) facts.push(`"${item.warning}"`);
  note(!bad.length, name, `${bad.length ? `[${bad.join('; ')}] ` : ''}${facts.join(', ')}`);
}

function checkFolder(name, clips, expectedOutputs) {
  const left = fs.readdirSync(dir).filter((f) => /ssak_tmp/i.test(f));
  note(!left.length, `${name}: no temporary files left`, left.join(', '));
  const changed = Object.values(clips).filter((c) => media.digest(c.file) !== c.digest).map((c) => c.key);
  note(!changed.length, `${name}: originals untouched (SHA-256, date)`, changed.join(', '));
  if (expectedOutputs !== undefined) {
    const made = fs.readdirSync(dir).filter((f) => /_압축/.test(f)).length;
    note(made === expectedOutputs, `${name}: number of results`, `${made}, expected ${expectedOutputs}`);
  }
}

async function runList(app, clips, preset, timeoutMs = 15 * 60000) {
  await app.clear();
  await app.dropFiles(clips.map((c) => c.file));
  await waitFor('files analysed', async () => {
    const q = await app.items();
    return q.length === clips.length && q.every((i) => i.probed || i.state === '실패');
  }, 60000);
  await app.pick(preset);
  const started = Date.now();
  await app.click('#go');
  await waitFor('start', () => app.isRunning(), 10000, 50);
  let widest = 0;
  await waitFor(`${preset} finished`, async () => {
    widest = Math.max(widest, (await app.items()).filter((i) => i.state === '진행' || i.state === '재시도').length);
    return !(await app.isRunning());
  }, timeoutMs, 300);
  info(`${preset}: ${((Date.now() - started) / 1000).toFixed(1)}s, at most ${widest} at a time, banner: ${(await app.summary()).replace(/\n/g, ' / ')}`);
  const q = await app.items();
  return clips.map((c) => q.find((i) => path.resolve(i.path).toLowerCase() === path.resolve(c.file).toLowerCase()) || { state: 'not in list' });
}

async function encoders(app) {
  const text = await waitFor('encoder found', async () => {
    const t = await app.evaluate(`document.querySelector('#encInfo').textContent`);
    return /h264/.test(t) ? t : null;
  }, 60000);
  info(`encoders shown in settings: ${text}`);
  return text;
}

async function presetsGroup() {
  const clips = makeClips(['fhd', 'portrait', 'rotated', 'phone', 'odd', 'hdr', 'silent', 'vfr', 'uhd']);
  const list = Object.values(clips);
  const app = await startApp(EXE);
  try {
    await encoders(app);
    let made = 0;
    for (const preset of ['discord-10mb', 'discord-25mb', 'kakao-300mb', 'youtube-1080p', 'web-720p', 'bitrate-half', 'audio-mp3']) {
      await step(preset, async () => {
        const got = await runList(app, list, preset);
        list.forEach((clip, i) => {
          if (got[i].output) made++;
          try { checkResult(preset, clip, got[i]); } catch (err) { note(false, `${preset} / ${clip.label}`, String(err?.message || err).slice(0, 500)); }
        });
      });
    }
    checkFolder('all presets', clips, made);
    await app.close();
    note(true, 'app closed normally after all presets');
  } finally { app.kill(); }
}

async function limitsGroup() {
  const clips = makeClips(['huge', 'lecture']);
  const app = await startApp(EXE);
  try {
    await encoders(app);
    await step('kakao 300MB', async () => {
      note(clips.huge.src.size > 300 * MB, 'source is really over 300 MB', mb(clips.huge.src.size));
      const [r] = await runList(app, [clips.huge], 'kakao-300mb');
      checkResult('kakao-300mb', clips.huge, r);
    });
    await step('25 min to 25MB', async () => {
      const [r] = await runList(app, [clips.lecture], 'discord-25mb');
      checkResult('discord-25mb', clips.lecture, r);
    });
    await step('25 min to 10MB', async () => {
      const [r] = await runList(app, [clips.lecture], 'discord-10mb');
      checkResult('discord-10mb', clips.lecture, r, { allowOver: true });
    });
    await step('25 min half', async () => {
      const [r] = await runList(app, [clips.lecture], 'bitrate-half');
      checkResult('bitrate-half', clips.lecture, r);
    });
    checkFolder('limits', clips, 4);
    await app.close();
  } finally { app.kill(); }
}

// USB 메모리(exFAT)와 꽉 찬 드라이브를 가상 디스크로 만들어 그 위에서 압축한다.
function mountDisk(letter, megabytes, format) {
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'disk-')); // diskpart 는 한글 경로를 읽지 못한다
  const image = path.join(plain, `${letter}.vhdx`);
  const script = path.join(plain, `${letter}.txt`);
  fs.writeFileSync(script, `create vdisk file="${image}" maximum=${megabytes} type=expandable\r\nattach vdisk\r\ncreate partition primary\r\nformat fs=${format} quick label=${letter}\r\nassign letter=${letter}\r\n`);
  const r = spawnSync('diskpart', ['/s', script], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`diskpart ${r.status}: ${r.stdout.slice(0, 900)}`);
  return `${letter}:\\`;
}

async function drivesGroup() {
  const clips = makeClips(['silent', 'fhd']);
  const app = await startApp(EXE);
  const runOn = async (files, preset) => {
    await app.clear();
    await app.dropFiles(files);
    await waitFor('analysed', async () => { const q = await app.items(); return q.length === files.length && q.every((i) => i.probed || i.state === '실패'); }, 60000);
    await app.pick(preset);
    await app.click('#go');
    await waitFor('start', () => app.isRunning(), 10000, 50);
    await waitFor('finished', async () => !(await app.isRunning()), 5 * 60000);
    return app.items();
  };
  const show = (i) => `${i.state} ${i.output || ''} "${i.error || i.warning || i.outMsg}"`;
  try {
    await encoders(app);
    const usb = await mountDisk('U', 400, 'exfat');
    await step('USB drive (exFAT)', async () => {
      const file = path.join(usb, '유에스비 영상.mp4');
      fs.copyFileSync(clips.silent.file, file);
      for (const expected of ['유에스비 영상_압축.mp4', '유에스비 영상_압축_2.mp4']) {
        const [r] = await runOn([file], 'bitrate-half');
        const ok = r.state === '완료' && path.basename(r.output) === expected;
        const whole = ok && media.decodeAll(r.output).ok ? media.probe(r.output) : null;
        note(ok && Math.abs(whole?.duration - 10) < 0.2, `USB drive (exFAT): saves ${expected}`, `${show(r)} ${whole ? `${mb(whole.size)} ${whole.duration}s` : ''}`);
      }
      const names = fs.readdirSync(usb).filter((f) => /영상|ssak/i.test(f));
      note(names.length === 3, 'USB drive (exFAT): only the original and two results', names.join(', '));
    });
    await step('very long name', async () => {
      const file = path.join(usb, `${'긴'.repeat(250)}.mp4`);
      fs.copyFileSync(clips.silent.file, file);
      const [r] = await runOn([file], 'bitrate-half');
      note(r.state === '완료' && fs.existsSync(r.output) && media.decodeAll(r.output).ok, 'a 254-letter file name can be saved', `${r.state} name ${r.output ? path.basename(r.output).length : 0} letters "${r.error || r.outMsg}" ${String(r.raw || '').slice(-200)}`);
    });
    await step('full drive', async () => {
      const small = await mountDisk('V', 64, 'ntfs');
      const file = path.join(small, '큰 영상.mp4');
      fs.copyFileSync(clips.fhd.file, file);
      const [r] = await runOn([file], 'kakao-300mb');
      const names = fs.readdirSync(small).filter((f) => /영상|ssak/i.test(f));
      note(r.state === '실패' && /공간이 부족/.test(r.error || ''), 'a full drive is named as the reason', `${show(r)} ${String(r.raw || '').replace(/\s+/g, ' ').slice(-400)}`);
      note(names.length === 1, 'a full drive: nothing left behind', names.join(', '));
    });
    await app.close();
  } finally { app.kill(); }
}

const ffmpegCount = () => (spawnSync('tasklist', ['/FI', 'IMAGENAME eq ffmpeg.exe', '/NH'], { encoding: 'utf8' }).stdout.match(/ffmpeg\.exe/gi) || []).length;

async function flowGroup() {
  const clips = makeClips(['huge', 'silent', 'rotated', 'vfr']);
  const small = [clips.silent, clips.rotated, clips.vfr];
  let app = await startApp(EXE);
  try {
    await encoders(app);
    await step('file that is not a video', async () => {
      const text = path.join(dir, '메모.txt');
      fs.writeFileSync(text, '영상이 아니에요');
      await app.dropFiles([text]);
      await sleep(800);
      note((await app.items()).length === 0 && /동영상이 아니라서/.test(await app.summary()), 'a text file is refused with a message', await app.summary());
      fs.unlinkSync(text);
    });
    await step('cancel', async () => {
      await app.dropFiles([clips.huge.file, clips.silent.file]);
      await waitFor('analysed', async () => (await app.items()).filter((i) => i.probed).length === 2);
      await app.pick('discord-25mb');
      await app.click('#go');
      await waitFor('some progress', async () => (await app.items())[0].pct >= 3, 90000);
      const during = ffmpegCount();
      // 켤 때 하는 새 버전 확인(GitHub)만 남아 있을 수 있다. 그 밖의 주소는 없어야 한다.
      const net = powershell(`$p = (Get-Process | Where-Object { $_.ProcessName -in '싹싹압축기','ffmpeg' }).Id
        $github = 'github.com','api.github.com','raw.githubusercontent.com' | ForEach-Object { (Resolve-DnsName $_ -Type A).IPAddress }
        Get-NetTCPConnection -State Established -ErrorAction SilentlyContinue | Where-Object { $_.OwningProcess -in $p -and $_.RemoteAddress -notin '127.0.0.1','::1' } |
          ForEach-Object { "$($_.RemoteAddress):$($_.RemotePort) $(if ($_.RemoteAddress -in $github -or $_.RemoteAddress -like '185.199.1*') { 'github' } else { 'other' })" }`);
      note(!/other/.test(net.out), 'while compressing the app talks to nobody but GitHub (update check)', net.out.replace(/\s+/g, ' ') || 'no connection');
      await app.click('#cancelBtn');
      await sleep(700);
      const t = Date.now();
      await app.click('#modalConfirmBtn');
      await waitFor('stopped', async () => !(await app.isRunning()), 20000, 50);
      const ms = Date.now() - t;
      await sleep(500);
      const q = await app.items();
      note(during === 1 && ffmpegCount() === 0 && q[0].state === '취소' && q[1].state === '대기', 'cancel stops the work',
        `${ms}ms, ffmpeg ${during} -> ${ffmpegCount()}, states ${q.map((i) => i.state).join('/')}, "${await app.summary()}"`);
      checkFolder('after cancel', clips, 0);
    });
    await step('several files at once', async () => {
      const got = await runList(app, small, 'discord-10mb');
      small.forEach((clip, i) => checkResult('discord-10mb', clip, got[i]));
      note(got.every((g) => g.state === '완료') && /3개 파일 압축을 완료/.test(await app.summary()), 'batch of three finished in order', await app.summary());
    });
    await step('open the folder', async () => {
      info(`reveal: ${JSON.stringify(await app.evaluate('ssak.reveal(queue[0].output)'))}`);
      const seen = await waitFor('folder window', () => {
        const r = powershell('(New-Object -ComObject Shell.Application).Windows() | ForEach-Object { $_.Document.Folder.Self.Path + "|" + (($_.Document.SelectedItems() | ForEach-Object Name) -join ",") }');
        if (r.out.includes('한글 폴더')) return r.out;
        throw new Error(`${r.out} ${r.err.slice(0, 200)} explorer: ${powershell('(Get-Process explorer -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id) $($_.MainWindowTitle)" }) -join ";"').out}`);
      }, 40000, 1000);
      note(true, 'the result folder opens', seen);
    });
    await step('list is kept', async () => {
      await app.close();
      app = await startApp(EXE);
      const q = await waitFor('restored list', async () => { const i = await app.items(); return i.length ? i : null; }, 10000);
      note(q.length === 3 && q.every((i) => i.state === '완료' && fs.existsSync(i.output)), 'list and results are kept after a restart', q.map((i) => i.state).join('/'));
      note(await app.evaluate(`presetKey === 'discord-10mb'`), 'chosen preset is kept after a restart');
    });
    await step('windows file dialog', async () => {
      await app.clear();
      await app.click('#drop');
      const names = `"${path.basename(clips.silent.file)}" "${path.basename(clips.vfr.file)}"`;
      const r = powershell(`
        Add-Type -AssemblyName System.Windows.Forms
        $shell = New-Object -ComObject WScript.Shell
        Start-Sleep 3
        function Put($t) { [System.Windows.Forms.Clipboard]::SetText($t); [System.Windows.Forms.SendKeys]::SendWait('^a'); [System.Windows.Forms.SendKeys]::SendWait('^v'); Start-Sleep -Milliseconds 700; [System.Windows.Forms.SendKeys]::SendWait('{ENTER}'); Start-Sleep 2 }
        Put '${dir}'
        Put '${names}'`);
      if (r.err) info(r.err.slice(0, 300));
      const q = await waitFor('two files chosen', async () => { const i = await app.items(); return i.length === 2 ? i : null; }, 15000);
      note(true, 'files chosen in the Windows dialog are added', q.map((i) => path.basename(i.path)).join(', '));
    });
    await step('close while compressing', async () => {
      await app.evaluate('0').catch(() => {});
      await app.clear();
      await app.dropFiles([clips.huge.file]);
      await waitFor('analysed', async () => (await app.items())[0]?.probed);
      await app.pick('discord-25mb');
      await app.click('#go');
      await waitFor('some progress', async () => (await app.items())[0].pct >= 2, 90000);
      powershell(`(Get-Process -Id ${app.child.pid}).CloseMainWindow()`);
      await sleep(1500);
      note(!app.hasExited(), 'closing during work asks first');
      const pressed = powershell(`
        Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
        Add-Type 'using System; using System.Runtime.InteropServices; public static class Mouse {
          [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
          [DllImport("user32.dll")] static extern void mouse_event(uint f, uint x, uint y, uint d, UIntPtr e);
          public static void Click(int x, int y) { SetCursorPos(x, y); System.Threading.Thread.Sleep(200); mouse_event(2, 0, 0, 0, UIntPtr.Zero); mouse_event(4, 0, 0, 0, UIntPtr.Zero); } }'
        $A = [System.Windows.Automation.AutomationElement]; $S = [System.Windows.Automation.TreeScope]
        $byPid = New-Object System.Windows.Automation.PropertyCondition($A::ProcessIdProperty, ${app.child.pid})
        foreach ($w in $A::RootElement.FindAll($S::Subtree, $byPid)) {
          if ($w.Current.Name -eq '중단하고 닫기') {
            $r = $w.Current.BoundingRectangle
            [Mouse]::Click([int]($r.X + $r.Width / 2), [int]($r.Y + $r.Height / 2)); 'pressed'; break
          }
          if ($w.Current.Name) { "$($w.Current.ControlType.ProgrammaticName):$($w.Current.Name)" }
        }`);
      info(`dialog: ${pressed.out.replace(/\s+/g, ' ').slice(0, 900)} ${pressed.err.slice(0, 300)}`);
      await waitFor('app exit', () => app.hasExited(), 20000);
      await sleep(1000);
      note(ffmpegCount() === 0, 'closing during work ends ffmpeg too', `ffmpeg ${ffmpegCount()}`);
      checkFolder('after closing during work', clips);
    });
  } finally { app.kill(); }
}

(async () => {
  console.log(`app ${EXE}, group ${GROUP}`);
  await step(GROUP, { presets: presetsGroup, limits: limitsGroup, flow: flowGroup, drives: drivesGroup }[GROUP]);
  const bad = results.filter((r) => !r.ok);
  console.log(`\n${results.length - bad.length} OK, ${bad.length} BAD`);
  for (const r of bad) console.log(`  BAD ${r.name}`);
  try { process.chdir(os.tmpdir()); fs.rmSync(work, { recursive: true, force: true }); } catch { /* 폴더 창이 열려 있을 수 있다 */ }
  process.exit(bad.length ? 1 : 0);
})();
