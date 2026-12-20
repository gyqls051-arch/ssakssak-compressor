'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');
const { writeOwnedManifest } = require('../scripts/build-hooks.js');

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}
function put(dir, rel, content) {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

test('포장 목록과 설치 보호: 해시가 맞는 포장 파일만 지우고 사용자 파일·바뀐 파일·링크 대상은 남긴다', { skip: process.platform !== 'win32' && 'Windows 전용' }, async (t) => {
  const previous = process.env.SSAK_NSIS_OWNED_FILES;
  t.after(() => {
    if (previous === undefined) delete process.env.SSAK_NSIS_OWNED_FILES;
    else process.env.SSAK_NSIS_OWNED_FILES = previous;
  });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-comp-guard-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const appOutDir = path.join(work, 'app-out');
  const installed = path.join(work, 'installed');
  const outside = path.join(work, 'outside');
  const packaged = {
    '싹싹압축기.exe': 'fake exe',
    'resources/app.asar': 'asar bytes',
    'resources/bin/ffmpeg.exe': 'fake ffmpeg',
    'resources/bin/ffprobe.exe': 'fake ffprobe',
    'resources/bin/LICENSE.txt': 'ffmpeg license',
    'resources/brand/app.ico': 'brand icon',
    'LICENSE': 'app license',
    'THIRD_PARTY_LICENSES.md': 'notices',
    'LICENSES/Pretendard-OFL.txt': 'font license',
  };
  for (const [rel, content] of Object.entries(packaged)) {
    put(appOutDir, rel, content);
    put(installed, rel, content);
  }
  put(installed, 'resources/notes.txt', 'user notes');
  put(installed, 'my-video.mp4', 'user video');
  put(installed, 'resources/bin/ffmpeg.exe', 'user changed packaged file');
  put(outside, 'target.dat', 'outside data');
  fs.symlinkSync(outside, path.join(installed, 'linked'), 'junction');

  await writeOwnedManifest({ electronPlatformName: 'win32', appOutDir, packager: { appInfo: { version: '1.0.6' } } });
  const manifest = process.env.SSAK_NSIS_OWNED_FILES;
  assert.ok(manifest && fs.existsSync(manifest));
  const records = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  const paths = records.map((entry) => entry.path);
  for (const expected of ['싹싹압축기.exe', 'resources/bin/ffmpeg.exe', 'LICENSES/Pretendard-OFL.txt', 'install-complete.txt', 'uninstallerIcon.ico']) {
    assert.ok(paths.includes(expected), expected);
  }
  assert.equal(records.find((entry) => entry.path === 'install-complete.txt').sha256, sha256('1.0.6'));
  assert.equal(records.find((entry) => entry.path === 'uninstallerIcon.ico').sha256, sha256(fs.readFileSync(path.join(root, 'resources/brand/app.ico'))));

  put(installed, 'install-complete.txt', '1.0.6');
  fs.copyFileSync(path.join(root, 'resources/brand/app.ico'), path.join(installed, 'uninstallerIcon.ico'));
  const junctionManifest = path.join(work, 'junction-manifest.json');
  fs.writeFileSync(junctionManifest, JSON.stringify([...records, { path: 'linked/target.dat', sha256: sha256('outside data') }]));

  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const guardScript = path.join(root, 'build', 'safe-installed-files.ps1');
  const runGuard = (mode, guardRoot, manifestPath) => spawnSync(powershell, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', guardScript, '-Mode', mode, ...(manifestPath ? ['-Manifest', manifestPath] : []),
  ], { env: { ...process.env, SSAK_INSTALL_GUARD_ROOT: guardRoot }, encoding: 'utf8', windowsHide: true });

  const occupied = path.join(work, 'occupied');
  put(occupied, 'user.txt', 'user');
  assert.equal(runGuard('CheckInstall', occupied).status, 1);
  assert.equal(runGuard('CheckInstall', installed).status, 1);
  const empty = path.join(work, 'empty');
  fs.mkdirSync(empty);
  assert.equal(runGuard('CheckInstall', empty).status, 0);
  assert.equal(runGuard('CheckInstall', path.join(installed, 'linked')).status, 1);

  const badManifest = path.join(work, 'bad.json');
  fs.writeFileSync(badManifest, JSON.stringify([...records, { path: '../outside/target.dat', sha256: records[0].sha256 }]));
  assert.equal(runGuard('RemoveOwned', installed, badManifest).status, 1);
  assert.ok(fs.existsSync(path.join(installed, 'LICENSE')));

  assert.equal(runGuard('RemoveOwned', installed, junctionManifest).status, 0);
  for (const rel of ['싹싹압축기.exe', 'resources/app.asar', 'resources/bin/ffprobe.exe', 'resources/bin/LICENSE.txt', 'resources/brand/app.ico', 'LICENSE', 'THIRD_PARTY_LICENSES.md', 'LICENSES/Pretendard-OFL.txt', 'install-complete.txt', 'uninstallerIcon.ico']) {
    assert.equal(fs.existsSync(path.join(installed, rel)), false, rel);
  }
  assert.equal(fs.readFileSync(path.join(installed, 'resources/notes.txt'), 'utf8'), 'user notes');
  assert.equal(fs.readFileSync(path.join(installed, 'my-video.mp4'), 'utf8'), 'user video');
  assert.equal(fs.readFileSync(path.join(installed, 'resources/bin/ffmpeg.exe'), 'utf8'), 'user changed packaged file');
  assert.equal(fs.readFileSync(path.join(outside, 'target.dat'), 'utf8'), 'outside data');
  assert.ok(fs.existsSync(path.join(installed, 'resources')));
});

test('설치 스크립트: 포장 목록 제거와 해시 확인 자기 제거기 삭제를 쓴다', () => {
  const nsh = fs.readFileSync(path.join(root, 'build', 'installer.nsh'), 'utf8');
  const guard = fs.readFileSync(path.join(root, 'build', 'safe-install-guard.nsh'), 'utf8');
  const hooks = fs.readFileSync(path.join(root, 'scripts', 'build-hooks.js'), 'utf8');
  assert.ok(nsh.includes('!include "${__FILEDIR__}\\safe-install-guard.nsh"'));
  const customInit = nsh.match(/!macro customInit[\s\S]*?!macroend/)[0];
  assert.equal(customInit.includes('SSAK_PREPARE_INSTALL'), false, '전환 준비는 설치 확정 전 .onInit 에서 하지 않는다');
  assert.match(guard, /!macro customCheckAppRunning\s+!insertmacro IS_POWERSHELL_AVAILABLE\s+!insertmacro _CHECK_APP_RUNNING\s+!ifndef BUILD_UNINSTALLER\s+!insertmacro SSAK_PREPARE_INSTALL/);
  assert.match(nsh, /!macro customInstall[\s\S]*!insertmacro SSAK_FINISH_TRANSITION/);
  assert.match(guard, /!macro SSAK_PREPARE_INSTALL[\s\S]*PrepareTransition[\s\S]*SSAK_SUSPEND_OLD_UNINSTALLER/);
  assert.ok(!nsh.includes('RMDir /r'));
  assert.ok(guard.includes('-ExecutionPolicy Bypass'));
  assert.ok(guard.includes('${StdUtils.HashFile} $R8 "SHA2-256" "$EXEPATH"'));
  assert.match(guard, /!macro customRemoveFiles[\s\S]*!insertmacro SSAK_DELETE_OWN_UNINSTALLER/);
  assert.match(hooks, /files\.push\(\{ path: 'uninstallerIcon\.ico', sha256: await digestFile\(INSTALLER_ICON\) \}\)/);
  assert.match(hooks, /process\.env\.SSAK_NSIS_OWNED_FILES = filename/);
});
