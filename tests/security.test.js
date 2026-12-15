'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  assertTrustedSender,
  validateMediaInputPath,
  validateOutputDir,
  isAllowedExternalUrl,
  sanitizePromoPayload,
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

test('isAllowedExternalUrl and sanitizePromoPayload enforce strict HTTPS allowlist', () => {
  assert.ok(isAllowedExternalUrl('https://www.offcut.dev/?utm_source=ssakssak_compressor'));
  assert.ok(isAllowedExternalUrl('https://ssakkimchi.com/promo.json'));
  assert.ok(isAllowedExternalUrl('https://github.com/gyqls051-arch/ssakssak-compressor/releases'));
  assert.ok(isAllowedExternalUrl('https://github.com/gyqls051-arch/ssakssak-compressor/releases/tag/v1.0.3'));

  assert.equal(isAllowedExternalUrl('http://www.offcut.dev/'), null);
  assert.equal(isAllowedExternalUrl('javascript:alert(1)'), null);
  assert.equal(isAllowedExternalUrl('https://github.com/other/repo/releases'), null);
  assert.equal(isAllowedExternalUrl('https://user:pass@www.offcut.dev/'), null);
  assert.equal(isAllowedExternalUrl('https://127.0.0.1/'), null);

  const validPromo = sanitizePromoPayload({
    banner: {
      enabled: true,
      title: 'OFFCUT STUDIO',
      desc: '프리미어 프로 컷편집 가속기',
      button: '보러가기',
      url: 'https://www.offcut.dev/',
    },
  });
  assert.equal(validPromo.enabled, true);
  assert.equal(validPromo.title, 'OFFCUT STUDIO');

  assert.deepEqual(sanitizePromoPayload({ banner: { enabled: false } }), { enabled: false });
  assert.equal(
    sanitizePromoPayload({ banner: { enabled: true, title: 'X', desc: 'Y', url: 'https://evil.example/' } }),
    null,
  );
});
