'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { pathToFileURL } = require('node:url');

const {
  assertTrustedSender,
  isSameAppUrl,
  validateMediaInputPath,
  validateOutputDir,
  isAllowedExternalUrl,
  readLimitedJson,
} = require('../electron/security');

test('assertTrustedSender accepts only live mainWindow top frame with matching URL', () => {
  const mainFrame = { url: 'file:///C:/app/index.html', parent: null };
  const webContents = { mainFrame };
  const win = { isDestroyed: () => false, webContents };

  assert.equal(
    assertTrustedSender({ sender: webContents, senderFrame: mainFrame }, win, 'file:///C:/app/index.html'),
    true,
  );
  // Hash fragment allowed
  const hashFrame = { url: 'file:///C:/app/index.html#top', parent: null };
  const hashWc = { mainFrame: hashFrame };
  assert.equal(
    assertTrustedSender(
      { sender: hashWc, senderFrame: hashFrame },
      { isDestroyed: () => false, webContents: hashWc },
      'file:///C:/app/index.html',
    ),
    true,
  );

  // Wrong sender
  assert.throws(
    () => assertTrustedSender({ sender: {}, senderFrame: mainFrame }, win, 'file:///C:/app/index.html'),
    /sender/,
  );
  // Subframe rejected
  assert.throws(
    () => assertTrustedSender(
      { sender: webContents, senderFrame: { url: 'file:///C:/app/index.html', parent: mainFrame } },
      win,
      'file:///C:/app/index.html',
    ),
    /하위 프레임/,
  );
  // Different URL rejected
  const badFrame = { url: 'https://evil.example/index.html', parent: null };
  const badWc = { mainFrame: badFrame };
  assert.throws(
    () => assertTrustedSender(
      { sender: badWc, senderFrame: badFrame },
      { isDestroyed: () => false, webContents: badWc },
      'file:///C:/app/index.html',
    ),
    /URL/,
  );
  // Destroyed window rejected
  assert.throws(
    () => assertTrustedSender(
      { sender: webContents, senderFrame: mainFrame },
      { isDestroyed: () => true, webContents },
      'file:///C:/app/index.html',
    ),
    /창이 닫힘/,
  );
});

test('validateMediaInputPath enforces regular media files and rejects symlinks/disallowed extensions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-sec-in-'));
  try {
    const mp4 = path.join(dir, 'video.mp4');
    const txt = path.join(dir, 'readme.txt');
    fs.writeFileSync(mp4, 'fake');
    fs.writeFileSync(txt, 'text');

    const canonical = validateMediaInputPath(mp4);
    assert.equal(canonical.toLowerCase(), fs.realpathSync(mp4).toLowerCase());

    assert.throws(() => validateMediaInputPath(txt), /지원하지 않는 파일 형식/);
    assert.throws(() => validateMediaInputPath(dir), /정규 동영상 파일/);
    assert.throws(() => validateMediaInputPath(path.join(dir, 'missing.mp4')), /찾을 수 없습니다/);
    assert.throws(() => validateMediaInputPath(mp4 + '\0.mp4'), /유효하지 않은/);

    // Symlink rejection verified via mock fsModule (works regardless of Windows symlink privileges)
    const mockFs = {
      lstatSync: () => ({ isSymbolicLink: () => true, isFile: () => false }),
      realpathSync: () => mp4,
    };
    assert.throws(() => validateMediaInputPath(mp4, { fsModule: mockFs }), /심볼릭 링크/);

    // Symlinked ancestor dir (realpath differs from resolved)
    const mockAncestorFs = {
      lstatSync: () => ({ isSymbolicLink: () => false, isFile: () => true }),
      realpathSync: () => path.join(dir, 'elsewhere', 'video.mp4'),
    };
    assert.throws(() => validateMediaInputPath(mp4, { fsModule: mockAncestorFs }), /심볼릭 링크/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('permission failures keep their error code and say which side could not be read or written', () => {
  const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
  const mockFs = { lstatSync: () => { throw denied; }, realpathSync: () => '' };
  assert.throws(
    () => validateMediaInputPath('G:\\media\\a.mp4', { fsModule: mockFs, platform: 'win32' }),
    (err) => err.code === 'EACCES' && /입력 파일을 읽을 권한이 없습니다/.test(err.message),
  );
  assert.throws(
    () => validateOutputDir({ outputDir: 'G:\\media', inputCanonical: 'G:\\media\\a.mp4', fsModule: mockFs, platform: 'win32' }),
    (err) => err.code === 'EACCES' && /출력 폴더에 접근할 권한이 없습니다/.test(err.message),
  );

  const missing = Object.assign(new Error('missing'), { code: 'ENOENT' });
  const missingFs = { lstatSync: () => { throw missing; }, realpathSync: () => '' };
  assert.throws(
    () => validateMediaInputPath('G:\\media\\a.mp4', { fsModule: missingFs, platform: 'win32' }),
    (err) => err.code === 'ENOENT' && /찾을 수 없습니다/.test(err.message),
  );
});

test('validateOutputDir allows original folder or dialog-approved folder and rejects system/unapproved dirs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-sec-out-'));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-sec-other-'));
  try {
    const input = fs.realpathSync(path.join(dir, 'clip.mp4').replace('clip.mp4', '')) + path.sep + 'clip.mp4';
    const realDir = fs.realpathSync(dir);
    const realOther = fs.realpathSync(other);

    // Default (omitted outputDir) uses input dir
    assert.equal(validateOutputDir({ outputDir: '', inputCanonical: input }), realDir);

    // Unapproved other dir rejected
    assert.throws(
      () => validateOutputDir({ outputDir: realOther, inputCanonical: input, approvedOutputDirs: new Set() }),
      /승인되지 않은 출력 폴더/,
    );

    // Dialog-approved other dir accepted
    assert.equal(
      validateOutputDir({ outputDir: realOther, inputCanonical: input, approvedOutputDirs: new Set([realOther]) }),
      realOther,
    );

    // Windows system folder rejected even if someone tried to approve it
    const mockSysFs = {
      lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => true }),
      realpathSync: (p) => p,
    };
    assert.throws(
      () => validateOutputDir({
        outputDir: 'C:\\Windows\\System32',
        inputCanonical: 'C:\\Users\\test\\a.mp4',
        approvedOutputDirs: new Set(['C:\\Windows\\System32']),
        fsModule: mockSysFs,
        platform: 'win32',
        env: { SystemRoot: 'C:\\Windows' },
      }),
      /시스템 폴더/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test('validateOutputDir rejects the install folder and the per-user Programs folder even when selected', () => {
  const mockFs = {
    lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => true }),
    realpathSync: (p) => p,
  };
  const env = { LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local' };
  for (const outputDir of [
    'C:\\Users\\tester\\AppData\\Local\\Programs',
    'C:\\Users\\tester\\AppData\\Local\\Programs\\ssakssak-video-compressor',
    'C:\\Users\\tester\\AppData\\Local\\Programs\\ssakssak-video-compressor\\out',
    'C:\\Custom\\Apps\\Compressor',
    'C:\\Custom\\Apps\\Compressor\\output',
  ]) {
    assert.throws(
      () => validateOutputDir({
        outputDir,
        inputCanonical: 'C:\\Users\\tester\\Videos\\clip.mp4',
        approvedOutputDirs: new Set([outputDir]),
        fsModule: mockFs,
        platform: 'win32',
        env,
        installDir: 'C:\\Custom\\Apps\\Compressor',
      }),
      /앱 설치 폴더나 프로그램 설치 폴더에는 저장할 수 없습니다/,
      outputDir,
    );
  }
  assert.equal(
    validateOutputDir({
      outputDir: 'C:\\Users\\tester\\Videos',
      inputCanonical: 'C:\\Users\\tester\\Videos\\clip.mp4',
      fsModule: mockFs,
      platform: 'win32',
      env,
      installDir: 'C:\\Custom\\Apps\\Compressor',
    }),
    'C:\\Users\\tester\\Videos',
  );
  // A folder whose name only starts with the same prefix is not inside it.
  assert.equal(
    validateOutputDir({
      outputDir: 'C:\\Custom\\Apps\\Compressor-output',
      inputCanonical: 'C:\\Users\\tester\\Videos\\clip.mp4',
      approvedOutputDirs: new Set(['C:\\Custom\\Apps\\Compressor-output']),
      fsModule: mockFs,
      platform: 'win32',
      env,
      installDir: 'C:\\Custom\\Apps\\Compressor',
    }),
    'C:\\Custom\\Apps\\Compressor-output',
  );
});

test('isAllowedExternalUrl enforces strict HTTPS allowlist', () => {
  assert.ok(isAllowedExternalUrl('https://www.offcut.dev/?utm_source=ssakssak_compressor'));
  assert.ok(isAllowedExternalUrl('https://github.com/gyqls051-arch/ssakssak-compressor/releases'));
  assert.ok(isAllowedExternalUrl('https://github.com/gyqls051-arch/ssakssak-compressor/releases/tag/v1.0.3'));

  assert.equal(isAllowedExternalUrl('http://www.offcut.dev/'), null);
  assert.equal(isAllowedExternalUrl('javascript:alert(1)'), null);
  assert.equal(isAllowedExternalUrl('https://github.com/other/repo/releases'), null);
  assert.equal(isAllowedExternalUrl('https://user:pass@www.offcut.dev/'), null);
  assert.equal(isAllowedExternalUrl('https://www.offcut.dev:444/'), null);
  assert.equal(isAllowedExternalUrl('https://github.com:444/gyqls051-arch/ssakssak-compressor/releases'), null);
  assert.equal(isAllowedExternalUrl('https://127.0.0.1/'), null);
  assert.equal(isAllowedExternalUrl('https://ssakkimchi.com/promo.json'), null);
});

test('M2: assertTrustedSender accepts install paths containing [], ~, %, Korean, spaces, and Chromium-style URLs', () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssak-m2-'));
  try {
    const trickyFolders = [
      '한글 폴더\\싹싹김치 [앱]',
      'a~b',
      'a%b',
      'a%20b',
      'space (1) & #1 + @test',
    ];
    for (const rel of trickyFolders) {
      const dir = path.join(baseDir, rel);
      fs.mkdirSync(dir, { recursive: true });
      const idx = path.join(dir, 'index.html');
      fs.writeFileSync(idx, '<!doctype html>');

      const nodeUrl = pathToFileURL(fs.realpathSync(idx)).href;
      // Simulate Chromium leaving [, ], ~, % unencoded in file:// URLs
      const chromiumStyleUrl = nodeUrl
        .replace(/%5B/gi, '[')
        .replace(/%5D/gi, ']')
        .replace(/%7E/gi, '~');

      const mainFrame = { url: chromiumStyleUrl, parent: null };
      const webContents = { mainFrame };
      const win = { isDestroyed: () => false, webContents };

      assert.equal(
        assertTrustedSender({ sender: webContents, senderFrame: mainFrame }, win, nodeUrl),
        true,
        `failed for folder: ${rel} (chromium=${chromiumStyleUrl}, node=${nodeUrl})`,
      );
      assert.equal(isSameAppUrl(chromiumStyleUrl + '#section', nodeUrl), true);

      // Bare unescaped '%' in Chromium URL (e.g. a%b without %25)
      if (rel === 'a%b') {
        const barePctUrl = nodeUrl.replace(/a%25b/i, 'a%b');
        const bareFrame = { url: barePctUrl, parent: null };
        const bareWc = { mainFrame: bareFrame };
        assert.equal(
          assertTrustedSender({ sender: bareWc, senderFrame: bareFrame }, { isDestroyed: () => false, webContents: bareWc }, nodeUrl),
          true,
          `failed for bare % URL: ${barePctUrl}`,
        );
      }

      // Sibling file in same folder must still be rejected
      const otherUrl = pathToFileURL(path.join(dir, 'evil.html')).href;
      assert.equal(isSameAppUrl(otherUrl, nodeUrl), false);
    }
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('Electron window keeps renderer isolated and routes every IPC request through the sender check', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.js'), 'utf8');
  for (const pattern of [
    /contextIsolation:\s*true/,
    /nodeIntegration:\s*false/,
    /sandbox:\s*true/,
    /webSecurity:\s*true/,
    /allowRunningInsecureContent:\s*false/,
    /setWindowOpenHandler\(/,
    /isSameAppUrl\(url, allowedAppUrl\)/,
    /setPermissionRequestHandler\(/,
    /setPermissionCheckHandler\(/,
  ]) {
    assert.match(src, pattern);
  }
  assert.equal((src.match(/ipcMain\.handle\(/g) || []).length, 1, 'IPC handlers must all go through handleTrusted');
  assert.match(src, /function handleTrusted[\s\S]{0,200}assertTrustedSender\(event, win, allowedAppUrl\)/);
  assert.match(src, /ipcMain\.on\('save-jobs-now'[\s\S]{0,200}assertTrustedSender\(event, win, allowedAppUrl\)/);
  assert.match(src, /shell\.openExternal\(safeUrl\)/);

  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.match(html, /script-src 'self'/);
  assert.match(html, /connect-src 'none'/);
});

test('Minor 1: readLimitedJson enforces strict byte cap across Content-Length, text, and stream responses', async () => {
  const ok = await readLimitedJson({ text: async () => '{"ok":true}' }, 64);
  assert.deepEqual(ok, { ok: true });

  await assert.rejects(
    () => readLimitedJson({ headers: new Map([['content-length', '99999']]), text: async () => '{}' }, 1024),
    /허용 한도/,
  );

  await assert.rejects(
    () => readLimitedJson({ text: async () => JSON.stringify({ pad: 'x'.repeat(200) }) }, 64),
    /허용 한도/,
  );

  // Stream response exceeding cap
  let cancelled = false;
  const fakeStreamRes = {
    body: {
      getReader() {
        let step = 0;
        return {
          async read() {
            if (step++ < 3) return { done: false, value: new Uint8Array(40) };
            return { done: true, value: undefined };
          },
          async cancel() { cancelled = true; },
          releaseLock() {},
        };
      },
    },
  };
  await assert.rejects(() => readLimitedJson(fakeStreamRes, 64), /허용 한도/);
  assert.equal(cancelled, true);
});
