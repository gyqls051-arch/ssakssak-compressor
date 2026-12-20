'use strict';
const { readLimitedJson } = require('./security');
const { plainText } = require('./update-alerts');
const APP_PACKAGE = require('../package.json');

const OFFICIAL_OWNER = APP_PACKAGE.build.publish.owner;
const DEFAULT_REPO = APP_PACKAGE.build.publish.repo;
const MAX_VERSION_RESPONSE_BYTES = 10_000;
const UPDATE_CHECK_TIMEOUT_MS = 4_000;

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

function parseVersionLoose(raw) {
  if (typeof raw !== 'string') return null;
  const parts = raw.trim().replace(/^[vV]/, '').split('.');
  if (!parts.length || parts.length > 5 || parts.some((part) => !/^\d+$/.test(part))) return null;
  return parts.map((part) => parseInt(part, 10));
}

function compareVersionParts(a, b) {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const av = a[i] || 0;
    const bv = b[i] || 0;
    if (av !== bv) return av > bv ? 1 : -1;
  }
  return 0;
}

function releasePageUrl(repo) {
  return `https://github.com/${OFFICIAL_OWNER}/${repo}/releases/latest`;
}

function versionInfoUrl(repo) {
  return `https://raw.githubusercontent.com/${OFFICIAL_OWNER}/${repo}/main/version.json`;
}

function validSha256(value) {
  return typeof value === 'string' && /^[0-9a-fA-F]{64}$/.test(value);
}

function decideUpdate(currentVersion, data, { repo = DEFAULT_REPO } = {}) {
  const releaseUrl = releasePageUrl(repo);
  const notes = plainText(typeof data?.release_notes === 'string' ? data.release_notes : '')
    || plainText(typeof data?.notes === 'string' ? data.notes : '');
  const base = {
    currentVersion,
    latestVersion: null,
    latest: '',
    releaseUrl,
    manualUrl: releaseUrl,
    releaseTag: '',
    releaseNotes: notes,
    autoUpdateEnabled: false,
    required: false,
  };

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {
      ...base,
      status: 'offline',
      kind: 'error',
      reason: 'invalid_metadata',
      message: '업데이트 정보를 확인할 수 없습니다. 잠시 후 다시 시도해 주세요.',
    };
  }

  if (data.killswitch === true) {
    return {
      ...base,
      status: 'update-available',
      kind: 'killswitch',
      message: plainText(typeof data.killswitch_message === 'string' ? data.killswitch_message : '')
        || '중요한 문제가 발견되어 이 버전은 사용이 중지되었습니다.',
    };
  }

  const latestRaw = typeof data.latest_version === 'string' ? data.latest_version.trim() : '';
  const latestParts = parseSemver(latestRaw);
  const validVersion = latestParts !== null;
  if (!validVersion) {
    return {
      ...base,
      status: 'offline',
      kind: 'error',
      reason: 'invalid_version_metadata',
      message: '업데이트 정보를 확인할 수 없습니다. 잠시 후 다시 시도해 주세요.',
    };
  }
  const latest = latestParts.join('.');
  const minSupported = typeof data.min_supported_version === 'string' ? data.min_supported_version.trim() : '0.0.0';
  const currentParts = parseVersionLoose(currentVersion) || [0];
  const minParts = parseVersionLoose(minSupported) || [0];
  const required = compareVersionParts(currentParts, minParts) < 0;
  const expectedTag = validVersion ? `v${latest}` : '';
  const providedTag = data.release_tag === undefined ? expectedTag : data.release_tag;
  const validTag = validVersion && providedTag === expectedTag;
  const sha = data.sha256;
  const shaValid = validSha256(sha);
  const cmp = validVersion ? compareSemver(latest, currentVersion) : null;

  if (!required && (!latestRaw || (validVersion && cmp !== null && cmp <= 0))) {
    return {
      ...base,
      status: 'up-to-date',
      kind: 'uptodate',
      latest,
      latestVersion: latest || null,
      releaseTag: validTag ? expectedTag : '',
      sha256: shaValid ? sha.toLowerCase() : '',
      message: `최신 버전을 사용 중이에요 (v${currentVersion}).`,
    };
  }

  const decision = {
    ...base,
    status: 'update-available',
    kind: required ? 'force_update' : 'new_version',
    latest,
    latestVersion: latest || null,
    releaseTag: validTag ? expectedTag : '',
    sha256: shaValid ? sha.toLowerCase() : '',
    required,
    message: required
      ? '이 버전은 지원이 종료되었습니다. 새 버전을 설치해 주세요.'
      : `새 버전 ${expectedTag || 'v' + latestRaw}이 있습니다.`,
  };

  if (!validTag) {
    return {
      ...decision,
      kind: 'manual_update',
      reason: 'tag_mismatch',
      message: '배포 정보와 버전 번호가 맞지 않아 자동 설치할 수 없습니다. 공식 릴리스 페이지에서 최신 버전을 직접 받아 주세요.',
    };
  }
  if (Object.prototype.hasOwnProperty.call(data, 'sha256') && !shaValid) {
    return {
      ...decision,
      kind: 'manual_update',
      reason: 'hash_mismatch',
      message: '배포 파일의 확인 값이 올바르지 않아 자동 설치할 수 없습니다. 공식 릴리스 페이지에서 배포 정보를 확인해 주세요.',
    };
  }
  return decision;
}

async function checkLatestRelease({
  currentVersion,
  repo = DEFAULT_REPO,
  fetchImpl = globalThis.fetch,
  timeoutMs = UPDATE_CHECK_TIMEOUT_MS,
}) {
  const releaseUrl = releasePageUrl(repo);
  const infoUrl = versionInfoUrl(repo);
  const base = {
    currentVersion,
    latestVersion: null,
    latest: '',
    releaseUrl,
    manualUrl: releaseUrl,
    releaseTag: '',
    releaseNotes: '',
    autoUpdateEnabled: false,
    required: false,
  };

  if (typeof fetchImpl !== 'function') {
    return {
      ...base,
      status: 'offline',
      kind: 'error',
      reason: 'network_unavailable',
      message: '네트워크 확인 기능을 사용할 수 없습니다. 릴리스 페이지에서 직접 새 버전을 확인해 주세요.',
    };
  }

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  if (timer && timer.unref) timer.unref();

  try {
    const res = await fetchImpl(infoUrl, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'ssakssak-update-check',
      },
      redirect: 'manual',
      signal: controller ? controller.signal : undefined,
    });
    const redirected = res && ((typeof res.status === 'number' && res.status >= 300 && res.status < 400) || res.type === 'opaqueredirect');
    if (!res || !res.ok || redirected) {
      return {
        ...base,
        status: 'offline',
        kind: 'error',
        reason: 'network_error',
        message: '업데이트 서버에 연결하지 못했습니다. 인터넷 연결을 확인한 뒤 다시 시도해 주세요.',
      };
    }

    const payload = await readLimitedJson(res, MAX_VERSION_RESPONSE_BYTES);
    return decideUpdate(currentVersion, payload, { repo });
  } catch {
    return {
      ...base,
      status: 'offline',
      kind: 'error',
      reason: 'network_error',
      message: '업데이트 서버에 연결하지 못했습니다. 인터넷 연결을 확인한 뒤 다시 시도해 주세요.',
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

module.exports = { parseSemver, compareSemver, decideUpdate, checkLatestRelease };
