'use strict';

// 빌드한 배포본을 창 없이 실제로 켜서 첫 화면(준비 완료)까지 가는지 확인한다.
// 앱은 SSAK_STARTUP_CHECK=1 일 때만 임시 설정 폴더를 쓰고, 결과 파일을 남긴 뒤 스스로 종료한다.
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const buildConfig = require('../electron-builder.cjs');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_TIMEOUT_MS = 30000;
const POLL_MS = 100;

function packagedExecutablePath() {
  const exeName = buildConfig.win?.executableName || buildConfig.productName;
  const outputDir = path.resolve(ROOT, buildConfig.directories?.output || 'release');
  return path.join(outputDir, 'win-unpacked', `${exeName}.exe`);
}

function terminateTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } catch { /* ignore */ }
    return;
  }
  try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForExit(exitPromise, ms) {
  let timer = null;
  try {
    return await Promise.race([
      exitPromise,
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function checkPackagedStartup({ timeoutMs = DEFAULT_TIMEOUT_MS, log = console.log } = {}) {
  if (process.platform !== 'win32') throw new Error('packaged startup check runs on Windows only');
  const exe = packagedExecutablePath();
  if (!fs.existsSync(exe)) throw new Error(`packaged executable not found: ${exe} (run electron-builder first)`);

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-startup-check-'));
  const resultFile = path.join(workDir, 'result.json');
  let child = null;
  let processExited = false;
  try {
    const childEnv = { ...process.env, SSAK_STARTUP_CHECK: '1', SSAK_STARTUP_CHECK_FILE: resultFile };
    delete childEnv.ELECTRON_RUN_AS_NODE;
    child = spawn(exe, [], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: childEnv,
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });
    let exitInfo = null;
    const exitPromise = new Promise((resolve) => {
      const settle = (info) => {
        if (exitInfo) return;
        processExited = true;
        exitInfo = info;
        resolve(info);
      };
      child.once('exit', (code, signal) => settle({ code, signal }));
      child.once('error', (error) => settle({ code: -1, signal: null, error }));
    });

    const deadline = Date.now() + timeoutMs;
    let report = null;
    while (Date.now() < deadline) {
      if (fs.existsSync(resultFile)) {
        try {
          report = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
          break;
        } catch { /* 쓰는 중일 수 있다 */ }
      }
      if (exitInfo) break;
      await Promise.race([exitPromise, delay(POLL_MS)]);
    }

    if (!report) {
      if (!processExited) terminateTree(child.pid);
      await waitForExit(exitPromise, 3000);
      const why = exitInfo
        ? `exit code ${exitInfo.code}${exitInfo.signal ? ` signal ${exitInfo.signal}` : ''}`
        : `timeout after ${timeoutMs} ms`;
      throw new Error(`packaged app did not reach ready (${why})${stderr.trim() ? `: ${stderr.trim()}` : ''}`);
    }

    const finished = await waitForExit(exitPromise, 5000);
    if (!finished) {
      terminateTree(child.pid);
      throw new Error('packaged app wrote the ready report but did not exit');
    }
    if (finished.code !== 0) throw new Error(`packaged app exited with code ${finished.code}`);
    if (report.ok !== true || report.packaged !== true || report.ready !== true) {
      throw new Error(`packaged app reported not ready: ${JSON.stringify(report)}`);
    }
    log(`packaged startup check passed: ${exe} (v${report.version})`);
    return report;
  } finally {
    if (child && !processExited) terminateTree(child.pid);
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

if (require.main === module) {
  checkPackagedStartup().catch((err) => {
    console.error(err?.message || err);
    process.exitCode = 1;
  });
}

module.exports = { checkPackagedStartup, packagedExecutablePath };
