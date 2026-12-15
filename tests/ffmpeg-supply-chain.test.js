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

test('fetch-ffmpeg.ps1 forbids latest downloads and verifies SHA-256 fail-closed', () => {
  const script = fs.readFileSync(path.join(ROOT, 'scripts', 'fetch-ffmpeg.ps1'), 'utf8');
  assert.doesNotMatch(script, /ffmpeg-master-latest/i);
  assert.doesNotMatch(script, /releases\/download\/latest/i);
  assert.match(script, /Assert-Sha256Match/);
  assert.match(script, /--enable-gpl/);
  assert.match(script, /ffmpeg-manifest\.json/);
});

test('THIRD_PARTY_LICENSES.md aligns LGPL-3.0 and pinned FFmpeg metadata', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'ffmpeg-manifest.json'), 'utf8'));
  const doc = fs.readFileSync(path.join(ROOT, 'THIRD_PARTY_LICENSES.md'), 'utf8');
  assert.match(doc, /LGPL-3\.0/);
  assert.ok(doc.includes(manifest.releaseTag));
  assert.ok(doc.includes(manifest.assetName));
  assert.ok(doc.includes(manifest.zipSha256));
  assert.ok(doc.includes(manifest.binaries['ffmpeg.exe']));
  assert.ok(doc.includes(manifest.ffmpegSourceUrl));
});

test('release workflow runs tests, verifies pinned FFmpeg, and publishes versioned setup + SHA256SUMS.txt', () => {
  const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.match(wf, /npm test/);
  assert.match(wf, /fetch-ffmpeg\.ps1/);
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
