'use strict';
// Only signed Windows NSIS distributions may automatically download/install updates.
const fs = require('node:fs');
const path = require('node:path');
const { readLimitedJson } = require('./security');

const OFFICIAL_OWNER = 'gyqls051-arch';
const MAX_RELEASE_RESPONSE_BYTES = 256 * 1024;

function scalar(text) {
  const value = text.trim();
  if (/^".*"$/.test(value)) { try { return JSON.parse(value); } catch { return ''; } }
  if (/^'.*'$/.test(value)) return value.slice(1, -1).replace(/''/g, "'");
  if (!value || /^(?:null|true|false|~|TODO|REPLACE|CONFIGURE|CHANGEME)$/i.test(value) || /[\[\]{}&*!<>#]/.test(value)) return '';
  return value;
}

function trustedConfig(text, repo) {
  if (typeof text !== 'string' || text.length > 32768) return false;
  const lines = text.split(/\r?\n/);
  const read = key => {
    const found = lines.filter(l => l.startsWith(key + ':'));
    return found.length === 1 ? scalar(found[0].slice(key.length + 1)) : '';
  };
  if (read('provider') !== 'github' || read('owner') !== OFFICIAL_OWNER || read('repo') !== repo) return false;
  const entries = lines.filter(l => l.startsWith('publisherName:'));
  if (entries.length !== 1) return false;
  let names = [scalar(entries[0].slice('publisherName:'.length))];
  if (!entries[0].slice('publisherName:'.length).trim()) {
    names = [];
    for (const line of lines.slice(lines.indexOf(entries[0]) + 1)) {
      if (!line.startsWith('  - ')) break;
      names.push(scalar(line.slice(4)));
    }
  }
  return names.length > 0 && names.every(n => typeof n === 'string' && n.trim().length > 1 && !/^(?:TODO|REPLACE|CONFIGURE|CHANGEME|__)/i.test(n));
}

function parseSemver(raw) {
  if (typeof raw !== 'string') return null;
  const m = raw.trim().match(/^v?(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return null;
  return [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)];
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

async function checkLatestRelease({
  currentVersion,
  repo = 'ssakssak-compressor',
  autoUpdateEnabled = false,
  fetchImpl = globalThis.fetch,
  timeoutMs = 8000,
}) {
  const releaseUrl = `https://github.com/${OFFICIAL_OWNER}/${repo}/releases`;
  const apiUrl = `https://api.github.com/repos/${OFFICIAL_OWNER}/${repo}/releases/latest`;

  if (typeof fetchImpl !== 'function') {
    return {
      status: 'offline',
      currentVersion,
      latestVersion: null,
      releaseUrl,
      autoUpdateEnabled,
      message: '네트워크 확인 기능을 사용할 수 없습니다. 릴리스 페이지에서 직접 새 버전을 확인해 주세요.',
    };
  }

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  if (timer && timer.unref) timer.unref();

  try {
    const res = await fetchImpl(apiUrl, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `ssakssak-compressor/${currentVersion || '0.0.0'}`,
      },
      signal: controller ? controller.signal : undefined,
    });
    if (!res || !res.ok) {
      return {
        status: 'offline',
        currentVersion,
        latestVersion: null,
        releaseUrl,
        autoUpdateEnabled,
        message: '지금은 업데이트 서버에 연결할 수 없어요. 오프라인 상태이거나 일시적 오류일 수 있으니 잠시 후 다시 확인하거나 릴리스 페이지를 열어 확인해 주세요.',
      };
    }

    const payload = await readLimitedJson(res, MAX_RELEASE_RESPONSE_BYTES);
    const tag = typeof payload?.tag_name === 'string' ? payload.tag_name.trim() : '';
    const parsedLatest = parseSemver(tag);
    if (!parsedLatest) {
      return {
        status: 'offline',
        currentVersion,
        latestVersion: null,
        releaseUrl,
        autoUpdateEnabled,
        message: '최신 버전 정보를 해석하지 못했어요. 릴리스 페이지에서 직접 확인해 주세요.',
      };
    }

    const latestVersion = parsedLatest.join('.');
    const cmp = compareSemver(latestVersion, currentVersion);
    if (cmp !== null && cmp > 0) {
      return {
        status: 'update-available',
        currentVersion,
        latestVersion,
        releaseUrl,
        autoUpdateEnabled,
        message: autoUpdateEnabled
          ? `새 버전 v${latestVersion}이 있습니다. 자동 업데이트가 백그라운드에서 준비됩니다.`
          : `새 버전 v${latestVersion}이 출시되었어요. 현재 설치본은 수동 업데이트 방식이므로 릴리스 페이지에서 새 설치파일을 받아 설치해 주세요.`,
      };
    }

    return {
      status: 'up-to-date',
      currentVersion,
      latestVersion,
      releaseUrl,
      autoUpdateEnabled,
      message: `최신 버전을 사용 중이에요 (v${currentVersion}).`,
    };
  } catch {
    return {
      status: 'offline',
      currentVersion,
      latestVersion: null,
      releaseUrl,
      autoUpdateEnabled,
      message: '인터넷에 연결되어 있지 않거나 GitHub에 닿지 않았어요. 온라인 상태에서 다시 시도하거나 릴리스 페이지를 확인해 주세요.',
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function startUpdates({
  app,
  updater,
  repo,
  platform = process.platform,
  readConfig = () => fs.readFileSync(path.join(process.resourcesPath, 'app-update.yml'), 'utf8'),
  log = message => console.warn('[updater]', message),
  schedule = setInterval,
}) {
  if (!app.isPackaged || !updater || platform !== 'win32') return false;
  try {
    if (!trustedConfig(readConfig(), repo)) {
      log('자동 업데이트 보류: 공식 피드와 서명 게시자가 포함된 설치본이 필요합니다.');
      return false;
    }
  } catch {
    log('자동 업데이트 설정을 확인하지 못했습니다.');
    return false;
  }
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;
  updater.autoRunAppAfterInstall = false;
  updater.allowPrerelease = false;
  updater.allowDowngrade = false;
  updater.disableWebInstaller = true;
  updater.on('error', () => log('업데이트 연결 또는 검증 실패. 앱은 계속 사용할 수 있습니다.'));
  const check = async () => {
    try { await updater.checkForUpdatesAndNotify(); }
    catch { log('업데이트 확인 실패. 다음 실행 또는 주기 확인에서 재시도합니다.'); }
  };
  await check();
  const timer = schedule(check, 6 * 60 * 60 * 1000);
  if (timer.unref) timer.unref();
  app.once('will-quit', () => clearInterval(timer));
  return true;
}

module.exports = { startUpdates, trustedConfig, parseSemver, compareSemver, checkLatestRelease };
