'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

test('FFmpeg supply-chain manifest pins exact release tag, asset, source commit, and SHA-256 digests', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'ffmpeg-manifest.json'), 'utf8'));
  assert.ok(manifest.releaseTag && !/latest/i.test(manifest.releaseTag));
  assert.ok(manifest.assetName && !/latest/i.test(manifest.assetName));
  assert.ok(manifest.downloadUrl.startsWith('https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/'));
  assert.ok(!/latest/i.test(manifest.downloadUrl));
  assert.match(manifest.zipSha256, /^[0-9a-f]{64}$/i);
  assert.match(manifest.binaries['ffmpeg.exe'], /^[0-9a-f]{64}$/i);
  assert.match(manifest.binaries['ffprobe.exe'], /^[0-9a-f]{64}$/i);
  assert.match(manifest.binaries['LICENSE.txt'], /^[0-9a-f]{64}$/i);
  assert.match(manifest.ffmpegSourceUrl, /^https:\/\/github\.com\/FFmpeg\/FFmpeg\/commit\/[0-9a-f]+$/i);
});

test('fetch-ffmpeg.ps1 forbids latest downloads and verifies SHA-256 and LGPL-3.0 flags fail-closed', () => {
  const script = fs.readFileSync(path.join(ROOT, 'scripts', 'fetch-ffmpeg.ps1'), 'utf8');
  assert.doesNotMatch(script, /ffmpeg-master-latest/i);
  assert.doesNotMatch(script, /releases\/download\/latest/i);
  assert.match(script, /Assert-Sha256Match/);
  assert.match(script, /--enable-gpl/);
  assert.match(script, /--enable-nonfree/);
  assert.match(script, /--enable-version3/);
  assert.match(script, /LASTEXITCODE/);
  assert.match(script, /ffmpeg-manifest\.json/);
});

test('M7: LICENSES/ bundles full GPL-3.0 and LGPL-3.0 texts, THIRD_PARTY_LICENSES.md fixes Cisco claim and lists bundled libs', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'ffmpeg-manifest.json'), 'utf8'));
  const doc = fs.readFileSync(path.join(ROOT, 'THIRD_PARTY_LICENSES.md'), 'utf8');
  const gpl = fs.readFileSync(path.join(ROOT, 'LICENSES', 'GPL-3.0.txt'), 'utf8');
  const lgpl = fs.readFileSync(path.join(ROOT, 'LICENSES', 'LGPL-3.0.txt'), 'utf8');
  const buildConfig = require('../electron-builder.cjs');
  const gitattrs = fs.readFileSync(path.join(ROOT, '.gitattributes'), 'utf8');

  assert.match(gpl, /GNU GENERAL PUBLIC LICENSE/);
  assert.match(gpl, /Version 3, 29 June 2007/);
  assert.match(lgpl, /GNU LESSER GENERAL PUBLIC LICENSE/);
  assert.match(lgpl, /Version 3, 29 June 2007/);

  assert.match(doc, /LGPL-3\.0/);
  assert.ok(doc.includes('LICENSES/GPL-3.0.txt'));
  assert.ok(doc.includes('LICENSES/LGPL-3.0.txt'));
  assert.ok(doc.includes(manifest.releaseTag));
  assert.ok(doc.includes(manifest.assetName));
  assert.ok(doc.includes(manifest.zipSha256));
  assert.ok(doc.includes(manifest.binaries['ffmpeg.exe']));
  assert.ok(doc.includes(manifest.ffmpegSourceUrl));
  assert.ok(doc.includes('c749f2e6531ef8ff4b83c5babe7af739d5243aa6'));
  assert.ok(doc.includes('/archive/b19b76de55.tar.gz'));
  // Must NOT inaccurately claim Cisco covers patent royalties for third-party static builds
  assert.doesNotMatch(doc, /특허 로열티는 Cisco가 부담합니다/);
  // Must include notice of major statically linked libraries
  for (const lib of ['libaom', 'libdav1d', 'libopus', 'libmp3lame', 'libvpx', 'libsvtav1']) {
    assert.ok(doc.includes(lib), `Missing static library notice for ${lib}`);
  }
  // Installer extraFiles must include LICENSES folder
  assert.ok(
    buildConfig.extraFiles.some((e) => e === 'LICENSES' || (e && typeof e === 'object' && e.from === 'LICENSES')),
    'electron-builder config extraFiles must bundle LICENSES directory',
  );
  // Minor 6: preserve LF for SHA-256 pinned LICENSE.txt
  assert.match(gitattrs, /resources\/bin\/LICENSE\.txt\s+-text/);
});

test('OFFCUT banner is bundled, always static, accessible, aspect-preserving, and free of ownership wording or remote replacement', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /자매\s*제품|형제\s*제품|우리\s*제품/);
  assert.match(html, /title="광고 · OFFCUT STUDIO"/);
  assert.match(html, /<img[^>]+src="assets\/banner\.png"/);
  assert.match(html, /alt="광고: OFFCUT STUDIO/);
  assert.match(html, /<span class="adtag adtag-overlay"[^>]*>AD<\/span>/);
  assert.match(html, /width="1680" height="200"/);
  assert.match(html, /aspect-ratio:\s*1680\s*\/\s*200/);

  const appSrc = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  assert.match(appSrc, /const DEFAULT_AD_URL = 'https:\/\/www\.offcut\.dev\/'/);
  assert.doesNotMatch(appSrc, /utm_source|getPromo|adbar\.hidden\s*=/);

  const mainSrc = fs.readFileSync(path.join(ROOT, 'electron', 'main.js'), 'utf8');
  assert.doesNotMatch(mainSrc, /promo\.json|get-promo|PROMO_URL/);

  const buildConfig = require('../electron-builder.cjs');
  assert.ok(buildConfig.files.includes('assets/**/*'));

  const banner = fs.readFileSync(path.join(ROOT, 'assets', 'banner.png'));
  assert.equal(banner.subarray(1, 4).toString('ascii'), 'PNG');
  assert.equal(banner.readUInt32BE(16), 1680);
  assert.equal(banner.readUInt32BE(20), 200);
});

test('release workflow runs tests, verifies pinned FFmpeg, and publishes versioned setup + SHA256SUMS.txt', () => {
  const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.match(wf, /npm test/);
  assert.match(wf, /fetch-ffmpeg\.ps1/);
  assert.match(wf, /check-packaged-startup\.cjs/);
  assert.ok(wf.indexOf('check-packaged-startup.cjs') < wf.indexOf('--publish always'), 'startup check must run before publishing');
  assert.match(wf, /SsakSsak-Compressor-Setup-\$ver\.exe/);
  assert.match(wf, /SHA256SUMS\.txt/);
});

test('index.html enforces hardened CSP directives', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.match(html, /object-src 'none'/);
  assert.match(html, /base-uri 'none'/);
  assert.match(html, /form-action 'none'/);
  assert.match(html, /frame-src 'none'/);
});

test('no personal account identifiers leak into tracked project files', () => {
  const checkFiles = [
    'package.json',
    'README.md',
    'THIRD_PARTY_LICENSES.md',
    'index.html',
    'app.js',
    'electron/main.js',
    'electron/job-manager.js',
    'electron/preload.js',
    'electron/update-policy.js',
    'electron/security.js',
    'electron/transcode.js',
    'electron/ffprobe.js',
    'scripts/fetch-ffmpeg.ps1',
    'scripts/ffmpeg-manifest.json',
    '.github/workflows/release.yml',
  ];
  for (const rel of checkFiles) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(content, /[a-z0-9._%+-]+@gmail\.com/i, `Found personal account leakage in ${rel}`);
  }
});
