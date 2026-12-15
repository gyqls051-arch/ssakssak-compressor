'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ALLOWED_MEDIA_EXTS = new Set([
  '.mp4', '.mkv', '.mov', '.avi', '.webm', '.m4v',
  '.wmv', '.flv', '.ts', '.mts', '.m2ts', '.mpg', '.mpeg',
]);

const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

const ALLOWED_EXTERNAL_HOSTS = new Set([
  'offcut.dev',
  'www.offcut.dev',
  'ssakkimchi.com',
  'www.ssakkimchi.com',
]);

const OFFICIAL_RELEASES_PATH_PREFIX = '/gyqls051-arch/ssakssak-compressor/releases';

function normalizePathKey(p, platform = process.platform) {
  const resolved = path.resolve(p);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function normalizeAppUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return '';
  const hashIdx = rawUrl.indexOf('#');
  return hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
}

function assertTrustedSender(event, mainWindow, allowedAppUrl) {
  if (!mainWindow || mainWindow.isDestroyed?.()) {
    throw new Error('신뢰할 수 없는 요청 출처입니다 (창이 닫힘)');
  }
  if (!event || !event.sender || event.sender !== mainWindow.webContents) {
    throw new Error('신뢰할 수 없는 요청 출처입니다 (sender 불일치)');
  }
  const frame = event.senderFrame;
  if (!frame) {
    throw new Error('신뢰할 수 없는 요청 출처입니다 (frame 누락)');
  }
  if (frame.parent) {
    throw new Error('신뢰할 수 없는 요청 출처입니다 (하위 프레임 차단)');
  }
  if (mainWindow.webContents.mainFrame && frame !== mainWindow.webContents.mainFrame) {
    throw new Error('신뢰할 수 없는 요청 출처입니다 (메인 프레임 불일치)');
  }
  if (allowedAppUrl) {
    const expected = normalizeAppUrl(allowedAppUrl);
    const actual = normalizeAppUrl(frame.url);
    if (!actual || actual !== expected) {
      throw new Error('신뢰할 수 없는 요청 출처입니다 (URL 불일치)');
    }
  }
  return true;
}

function hasInvalidPathCharsOrReservedName(filePath, platform = process.platform) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.length > 32767) return true;
  if (filePath.includes('\0')) return true;
  if (platform === 'win32') {
    const segments = filePath.split(/[\\/]+/).filter(Boolean);
    for (const seg of segments) {
      if (WINDOWS_RESERVED_RE.test(seg)) return true;
    }
  }
  return false;
}

function isSystemDirectory(dirPath, { platform = process.platform, env = process.env } = {}) {
  const norm = normalizePathKey(dirPath, platform);
  if (platform === 'win32') {
    const candidates = [
      env.SystemRoot || env.WINDIR || 'C:\\Windows',
      env.ProgramFiles || 'C:\\Program Files',
      env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
      env.ProgramData || 'C:\\ProgramData',
      'C:\\System Volume Information',
      'C:\\$Recycle.Bin',
    ].filter(Boolean).map((p) => normalizePathKey(p, platform));

    for (const sysDir of candidates) {
      if (norm === sysDir || norm.startsWith(sysDir + path.sep)) return true;
    }
    return false;
  }

  const posixBlocked = ['/etc', '/bin', '/sbin', '/usr', '/dev', '/proc', '/sys', '/System', '/Library'];
  for (const sysDir of posixBlocked) {
    if (norm === sysDir || norm.startsWith(sysDir + '/')) return true;
  }
  return false;
}

function validateMediaInputPath(filePath, { fsModule = fs, platform = process.platform } = {}) {
  if (hasInvalidPathCharsOrReservedName(filePath, platform)) {
    throw new Error('유효하지 않은 파일 경로입니다');
  }
  const resolved = path.resolve(filePath);

  let lstat;
  try {
    lstat = fsModule.lstatSync(resolved);
  } catch {
    throw new Error('입력 파일을 찾을 수 없습니다');
  }

  if (lstat.isSymbolicLink()) {
    throw new Error('심볼릭 링크 파일은 보안상 처리할 수 없습니다');
  }
  if (!lstat.isFile()) {
    throw new Error('정규 동영상 파일만 처리할 수 있습니다');
  }

  let canonical;
  try {
    canonical = fsModule.realpathSync(resolved);
  } catch {
    throw new Error('파일의 실제 경로를 확인할 수 없습니다');
  }

  if (normalizePathKey(canonical, platform) !== normalizePathKey(resolved, platform)) {
    throw new Error('심볼릭 링크가 포함된 경로는 보안상 처리할 수 없습니다');
  }

  const ext = path.extname(canonical).toLowerCase();
  if (!ALLOWED_MEDIA_EXTS.has(ext)) {
    throw new Error(`지원하지 않는 파일 형식입니다 (${ext || '확장자 없음'})`);
  }

  return canonical;
}

function validateOutputDir({
  outputDir,
  inputCanonical,
  approvedOutputDirs = new Set(),
  fsModule = fs,
  platform = process.platform,
  env = process.env,
}) {
  const inputDir = path.dirname(inputCanonical);
  const requested = (typeof outputDir === 'string' && outputDir.trim()) ? outputDir.trim() : inputDir;

  if (hasInvalidPathCharsOrReservedName(requested, platform)) {
    throw new Error('유효하지 않은 출력 폴더 경로입니다');
  }

  const resolved = path.resolve(requested);
  let lstat;
  try {
    lstat = fsModule.lstatSync(resolved);
  } catch {
    throw new Error('출력 폴더를 찾을 수 없습니다');
  }

  if (lstat.isSymbolicLink()) {
    throw new Error('심볼릭 링크 폴더에는 저장할 수 없습니다');
  }
  if (!lstat.isDirectory()) {
    throw new Error('출력 경로가 폴더가 아닙니다');
  }

  let canonical;
  try {
    canonical = fsModule.realpathSync(resolved);
  } catch {
    throw new Error('출력 폴더의 실제 경로를 확인할 수 없습니다');
  }

  if (normalizePathKey(canonical, platform) !== normalizePathKey(resolved, platform)) {
    throw new Error('심볼릭 링크가 포함된 출력 경로는 허용되지 않습니다');
  }

  if (isSystemDirectory(canonical, { platform, env })) {
    throw new Error('시스템 폴더에는 저장할 수 없습니다');
  }

  const canonicalKey = normalizePathKey(canonical, platform);
  const inputDirKey = normalizePathKey(inputDir, platform);

  if (canonicalKey !== inputDirKey) {
    const approved = new Set(Array.from(approvedOutputDirs, (d) => normalizePathKey(d, platform)));
    if (!approved.has(canonicalKey)) {
      throw new Error('승인되지 않은 출력 폴더입니다');
    }
  }

  return canonical;
}

function isAllowedExternalUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  if (/[\u0000-\u001f\u007f]/.test(rawUrl)) return null;
  let u;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;

  const host = u.hostname.toLowerCase();
  if (ALLOWED_EXTERNAL_HOSTS.has(host)) {
    return u.href;
  }
  if (host === 'github.com') {
    const p = u.pathname;
    if (p === OFFICIAL_RELEASES_PATH_PREFIX || p.startsWith(OFFICIAL_RELEASES_PATH_PREFIX + '/')) {
      return u.href;
    }
  }
  return null;
}

function sanitizePromoPayload(data) {
  if (!data || typeof data !== 'object' || !data.banner || typeof data.banner !== 'object') {
    return null;
  }
  const b = data.banner;
  if (b.enabled === false) {
    return { enabled: false };
  }
  if (b.enabled !== true) {
    return null;
  }
  const safeUrl = isAllowedExternalUrl(b.url);
  if (!safeUrl) return null;

  const cleanText = (v, maxLen) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen) : '');
  const title = cleanText(b.title, 80);
  const desc = cleanText(b.desc, 160);
  const button = cleanText(b.button, 30) || '보러가기';
  if (!title || !desc) return null;

  return {
    enabled: true,
    title,
    desc,
    button,
    url: safeUrl,
  };
}

module.exports = {
  ALLOWED_MEDIA_EXTS,
  ALLOWED_EXTERNAL_HOSTS,
  OFFICIAL_RELEASES_PATH_PREFIX,
  normalizePathKey,
  assertTrustedSender,
  isSystemDirectory,
  validateMediaInputPath,
  validateOutputDir,
  isAllowedExternalUrl,
  sanitizePromoPayload,
};
