'use strict';
// electron-builder 훅.
//  afterPack : 포장 파일 목록(해시)을 만든다
//  afterSign : 실행 파일 리소스 편집 뒤 포장 파일 목록을 다시 만든다
// 이 목록은 설치기와 제거기가 설치 폴더의 파일을 지울 때 해시가 같은 포장 파일만 지우는 데 쓴다.
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const INSTALLER_ICON = path.join(ROOT, 'resources', 'brand', 'app.ico');

async function digestFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function packagedFiles(appOutDir, relative = '') {
  const names = await fs.promises.readdir(path.join(appOutDir, relative));
  const files = [];
  for (const name of names.sort()) {
    const rel = path.join(relative, name);
    const full = path.join(appOutDir, rel);
    const entry = await fs.promises.lstat(full);
    if (entry.isDirectory()) files.push(...await packagedFiles(appOutDir, rel));
    else if (entry.isFile() && entry.nlink === 1) files.push({ path: rel.replaceAll('\\', '/'), sha256: await digestFile(full) });
    else throw new Error(`Unsupported packaged file: ${rel}`);
  }
  return files;
}

async function writeOwnedManifest(context) {
  if (context.electronPlatformName !== 'win32') return;
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ssak-compressor-owned-files-'));
  const filename = path.join(dir, 'owned-files.json');
  const files = await packagedFiles(context.appOutDir);
  const marker = createHash('sha256').update(context.packager.appInfo.version, 'ascii').digest('hex');
  files.push({ path: 'install-complete.txt', sha256: marker });
  const iconEntry = await fs.promises.lstat(INSTALLER_ICON).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (iconEntry !== null) {
    if (!iconEntry.isFile() || iconEntry.nlink !== 1) throw new Error('Unsupported installer icon');
    files.push({ path: 'uninstallerIcon.ico', sha256: await digestFile(INSTALLER_ICON) });
  }
  await fs.promises.writeFile(filename, JSON.stringify(files), { flag: 'wx' });
  process.env.SSAK_NSIS_OWNED_FILES = filename;
}

async function afterPack(context) {
  await writeOwnedManifest(context);
}

async function afterSign(context) {
  await writeOwnedManifest(context);
}

module.exports = { afterPack, afterSign, writeOwnedManifest, packagedFiles };
