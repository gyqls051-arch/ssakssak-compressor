'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const APP_INFO = require('./app-info.json');

const ALLOWED_MEDIA_EXTS = new Set([
  '.mp4', '.mkv', '.mov', '.avi', '.webm', '.m4v',
  '.wmv', '.flv', '.ts', '.mts', '.m2ts', '.mpg', '.mpeg',
]);

const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

const ALLOWED_EXTERNAL_HOSTS = new Set([
  'offcut.dev',
  'www.offcut.dev',
]);

const OFFICIAL_RELEASES_PATH_PREFIX = `/${APP_INFO.publish.owner}/${APP_INFO.publish.repo}/releases`;

function normalizePathKey(p, platform = process.platform) {
  const resolved = path.resolve(p);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function normalizeAppUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return '';
  const hashIdx = rawUrl.indexOf('#');
  return hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
}

function tryRealpath(p, fsModule = fs) {
  try {
    if (fsModule && typeof fsModule.realpathSync?.native === 'function') {
      return fsModule.realpathSync.native(p);
    }
    if (fsModule && typeof fsModule.realpathSync === 'function') {
      return fsModule.realpathSync(p);
    }
  } catch {
    // Non-existent path (e.g. unit test fixture) falls back to resolved path
  }
  return path.resolve(p);
}

function fileUrlToComparablePath(rawUrl, { platform = process.platform, fsModule = fs } = {}) {
  const withoutHash = normalizeAppUrl(rawUrl);
  if (!withoutHash) return '';
  // Escape bare '%' not followed by two hex digits (Chromium can keep literal '%' in file URLs)
  const sanitized = withoutHash.replace(/%(?![0-9a-fA-F]{2})/g, '%25');
  let parsed;
  try {
    parsed = new URL(sanitized);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'file:') return '';
  if (parsed.search) return '';

  let filePath;
  try {
    filePath = fileURLToPath(parsed);
  } catch {
    return '';
  }
  const canonical = tryRealpath(filePath, fsModule);
  return normalizePathKey(canonical.normalize('NFC'), platform);
}

function isSameAppUrl(actualUrl, allowedAppUrl, options = {}) {
  if (!actualUrl || !allowedAppUrl) return false;
  const actualPath = fileUrlToComparablePath(actualUrl, options);
  const expectedPath = fileUrlToComparablePath(allowedAppUrl, options);
  if (actualPath && expectedPath) {
    return actualPath === expectedPath;
  }
  // Fallback for non-file URLs if ever tested directly
  return normalizeAppUrl(actualUrl) === normalizeAppUrl(allowedAppUrl);
}

function assertTrustedSender(event, mainWindow, allowedAppUrl, options = {}) {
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
    if (!frame.url || !isSameAppUrl(frame.url, allowedAppUrl, options)) {
      throw new Error('신뢰할 수 없는 요청 출처입니다 (URL 불일치)');
    }
  }
  return true;
}

async function readLimitedJson(res, maxBytes = 64 * 1024) {
  if (!res) throw new Error('응답 객체가 없습니다');
  const cl = typeof res.headers?.get === 'function' ? res.headers.get('content-length') : null;
  if (cl !== null && cl !== undefined) {
    const declared = parseInt(cl, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`응답 크기가 허용 한도(${maxBytes} bytes)를 초과했습니다`);
    }
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        total += buf.length;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* ignore */ }
          throw new Error(`응답 크기가 허용 한도(${maxBytes} bytes)를 초과했습니다`);
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
    const text = Buffer.concat(chunks, total).toString('utf8');
    return JSON.parse(text);
  }

  if (typeof res.text === 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`응답 크기가 허용 한도(${maxBytes} bytes)를 초과했습니다`);
    }
    return JSON.parse(text);
  }

  if (typeof res.json === 'function') {
    const data = await res.json();
    const approx = Buffer.byteLength(JSON.stringify(data) || '', 'utf8');
    if (approx > maxBytes) {
      throw new Error(`응답 크기가 허용 한도(${maxBytes} bytes)를 초과했습니다`);
    }
    return data;
  }

  throw new Error('JSON 응답을 읽을 수 없습니다');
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

function isWithinDirectory(dirPath, parentPath, platform = process.platform) {
  const sep = platform === 'win32' ? path.win32.sep : path.posix.sep;
  const dirKey = normalizePathKey(dirPath, platform);
  const parentKey = normalizePathKey(parentPath, platform);
  return dirKey === parentKey || dirKey.startsWith(parentKey + sep);
}

function protectedOutputRoots({ platform = process.platform, env = process.env, installDir } = {}) {
  if (platform !== 'win32') return [];
  const roots = [];
  if (typeof installDir === 'string' && installDir.trim()) roots.push(installDir.trim());
  if (env.LOCALAPPDATA) roots.push(path.win32.join(env.LOCALAPPDATA, 'Programs'));
  return roots;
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
  } catch (err) {
    const code = err?.code || '';
    if (code === 'EACCES' || code === 'EPERM') {
      throw Object.assign(new Error(`입력 파일을 읽을 권한이 없습니다 (${code})`), { code });
    }
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw Object.assign(new Error('입력 파일을 찾을 수 없습니다'), { code });
    }
    throw Object.assign(new Error(`입력 파일을 확인할 수 없습니다${code ? ` (${code})` : ''}`), code ? { code } : {});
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
  } catch (err) {
    const code = err?.code || '';
    if (code === 'EACCES' || code === 'EPERM') {
      throw Object.assign(new Error(`입력 파일을 읽을 권한이 없습니다 (${code})`), { code });
    }
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw Object.assign(new Error('입력 파일을 찾을 수 없습니다'), { code });
    }
    throw Object.assign(new Error(`파일의 실제 경로를 확인할 수 없습니다${code ? ` (${code})` : ''}`), code ? { code } : {});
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
  installDir,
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
  } catch (err) {
    const code = err?.code || '';
    if (code === 'EACCES' || code === 'EPERM') {
      throw Object.assign(new Error(`출력 폴더에 접근할 권한이 없습니다 (${code})`), { code });
    }
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw Object.assign(new Error('출력 폴더를 찾을 수 없습니다'), { code });
    }
    throw Object.assign(new Error(`출력 폴더를 확인할 수 없습니다${code ? ` (${code})` : ''}`), code ? { code } : {});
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
  } catch (err) {
    const code = err?.code || '';
    if (code === 'EACCES' || code === 'EPERM') {
      throw Object.assign(new Error(`출력 폴더에 접근할 권한이 없습니다 (${code})`), { code });
    }
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw Object.assign(new Error('출력 폴더를 찾을 수 없습니다'), { code });
    }
    throw Object.assign(new Error(`출력 폴더의 실제 경로를 확인할 수 없습니다${code ? ` (${code})` : ''}`), code ? { code } : {});
  }

  if (normalizePathKey(canonical, platform) !== normalizePathKey(resolved, platform)) {
    throw new Error('심볼릭 링크가 포함된 출력 경로는 허용되지 않습니다');
  }

  if (isSystemDirectory(canonical, { platform, env })) {
    throw new Error('시스템 폴더에는 저장할 수 없습니다');
  }

  for (const protectedRoot of protectedOutputRoots({ platform, env, installDir })) {
    if (isWithinDirectory(canonical, protectedRoot, platform)) {
      throw new Error('앱 설치 폴더나 프로그램 설치 폴더에는 저장할 수 없습니다');
    }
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
  if (u.port) return null;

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

module.exports = {
  ALLOWED_MEDIA_EXTS,
  ALLOWED_EXTERNAL_HOSTS,
  OFFICIAL_RELEASES_PATH_PREFIX,
  normalizePathKey,
  fileUrlToComparablePath,
  isSameAppUrl,
  assertTrustedSender,
  isSystemDirectory,
  isWithinDirectory,
  protectedOutputRoots,
  validateMediaInputPath,
  validateOutputDir,
  isAllowedExternalUrl,
  readLimitedJson,
};
