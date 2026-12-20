'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { checkPackagedStartup, packagedExecutablePath } = require('../scripts/check-packaged-startup.cjs');

const ROOT = path.join(__dirname, '..');
const EXE = packagedExecutablePath();

function newestSourceMtime() {
  let newest = 0;
  const visit = (target) => {
    let stat;
    try { stat = fs.statSync(target); } catch { return; }
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(target)) visit(path.join(target, entry));
    } else if (stat.mtimeMs > newest) {
      newest = stat.mtimeMs;
    }
  };
  for (const rel of ['app.js', 'index.html', 'package.json', 'electron', 'assets']) visit(path.join(ROOT, rel));
  return newest;
}

const HAS_FRESH_PACKAGED_EXE = process.platform === 'win32'
  && fs.existsSync(EXE)
  && fs.statSync(EXE).mtimeMs >= newestSourceMtime();

test('packaged executable starts hidden and reaches the ready screen', { skip: !HAS_FRESH_PACKAGED_EXE }, async () => {
  const report = await checkPackagedStartup({ timeoutMs: 30000 });
  assert.equal(report.ok, true);
  assert.equal(report.packaged, true);
  assert.equal(report.ready, true);
});

test('packaged runtime metadata comes from a file that survives electron-builder packaging', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.build, undefined, 'electron-builder removes package.json build, so runtime must not depend on it');
  const info = JSON.parse(fs.readFileSync(path.join(ROOT, 'electron', 'app-info.json'), 'utf8'));
  const buildConfig = require('../electron-builder.cjs');
  assert.equal(info.appId, buildConfig.appId);
  assert.equal(info.productName, buildConfig.productName);
  assert.deepEqual(info.publish, buildConfig.publish);
  for (const rel of ['electron/main.js', 'electron/security.js', 'electron/update-policy.js']) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(src, /require\(['"]\.\.\/package\.json['"]\)/, `${rel} must not read stripped package.json build`);
  }
  assert.ok(buildConfig.files.some((pattern) => pattern === 'electron/**/*'));
});
