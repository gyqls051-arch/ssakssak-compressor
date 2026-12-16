'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { readJsonFile, writeJsonFileAtomic } = require('./store');
const { normalizePathKey } = require('./security');

// 임시 파일은 여기에서만 만들고 여기에서만 지운다.
// 지우는 조건: 우리가 만들 때 적어 둔 파일 고유 번호와 지금 그 자리의 파일이 같고, 경로에 링크가 없고,
// 살아 있는 다른 실행의 파일이 아닐 것. 하나라도 확인되지 않으면 남긴다.

const TEMP_NAME_RE = /^\.ssak_tmp_(\d+)_[0-9a-f]{12}\.(?:mp4|mp3)$/;
const MAX_ENTRIES = 200;
const UNLINK_RETRY_MS = [50, 100, 200, 300, 500];

function tempOwnerPid(filePath) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || path.normalize(filePath) !== filePath) return 0;
  return Number(TEMP_NAME_RE.exec(path.basename(filePath))?.[1]) || 0;
}

function fileId(stat) {
  return stat.ino ? `${stat.dev}:${stat.ino}` : '';
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH'; // 권한이 없어 모르는 경우도 살아 있는 것으로 본다
  }
}

function realDir(dir, fsModule) {
  return (fsModule.realpathSync.native || fsModule.realpathSync)(dir);
}

class TempRegistry {
  // file 이 없으면 장부 없이 이번 실행 동안만 기억한다.
  constructor({ file = null, fsModule = fs, warn = console.warn, isAlive = isProcessAlive } = {}) {
    this.file = file;
    this.fsModule = fsModule;
    this.warn = warn;
    this.isAlive = isAlive;
    this.active = new Set();
    this.created = new Set();
  }

  _read() {
    if (!this.file) return [];
    const raw = readJsonFile(this.file, { fallback: null, fsModule: this.fsModule });
    return (Array.isArray(raw?.items) ? raw.items : [])
      .filter((e) => e && tempOwnerPid(e.path) && typeof e.id === 'string' && e.id)
      .map((e) => ({ path: e.path, id: e.id }));
  }

  // 다른 실행이 그 사이 적은 항목을 잃지 않도록 매번 다시 읽고 고친다.
  _edit({ add = [], drop = [] }) {
    if (!this.file || (!add.length && !drop.length)) return;
    const gone = new Set(drop.map((e) => `${e.id}|${e.path}`));
    const items = [...this._read().filter((e) => !gone.has(`${e.id}|${e.path}`)), ...add].slice(-MAX_ENTRIES);
    try {
      writeJsonFileAtomic(this.file, { version: 1, items }, { fsModule: this.fsModule });
    } catch (err) {
      this.warn('[temp] failed to save temp registry:', err?.message || err);
    }
  }

  // 빈 파일을 먼저 만들어 고유 번호를 적는다. ffmpeg -y 는 같은 파일에 이어 쓰므로 번호가 유지된다.
  // 이미 있는 이름에는 쓰지 않고 다른 이름을 고른다.
  create(dir, ext) {
    const folder = realDir(dir, this.fsModule);
    for (let attempt = 0; attempt < 20; attempt++) {
      const filePath = path.join(folder, `.ssak_tmp_${process.pid}_${crypto.randomBytes(6).toString('hex')}${ext}`);
      let fd;
      try {
        fd = this.fsModule.openSync(filePath, 'wx');
      } catch (err) {
        if (err?.code === 'EEXIST') continue;
        throw err;
      }
      let id = '';
      try {
        id = fileId(this.fsModule.fstatSync(fd, { bigint: true }));
      } finally {
        this.fsModule.closeSync(fd);
      }
      const temp = Object.freeze({ path: filePath, id });
      this.active.add(filePath);
      this.created.add(filePath);
      // 고유 번호가 없는 드라이브에서는 나중에 확신할 수 없으므로 적지 않는다.
      if (id) this._edit({ add: [{ path: filePath, id }] });
      return temp;
    }
    throw Object.assign(new Error('임시 파일 이름을 고를 수 없습니다'), { code: 'TEMP_NAME_UNAVAILABLE' });
  }

  // 'own' | 'gone' | 'foreign' | 'unknown'
  inspect({ path: filePath, id }) {
    const dir = path.dirname(filePath);
    let stat;
    try {
      // 폴더가 링크나 정션으로 바뀌었으면 다른 곳의 파일이다.
      if (normalizePathKey(realDir(dir, this.fsModule)) !== normalizePathKey(dir)) return 'foreign';
      stat = this.fsModule.lstatSync(filePath, { bigint: true });
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') return 'unknown';
      // 외장 드라이브가 빠져 있으면 다음에 다시 본다.
      return this.fsModule.existsSync(dir) ? 'gone' : 'unknown';
    }
    if (!id) return 'unknown';
    return stat.isFile() && fileId(stat) === id ? 'own' : 'foreign';
  }

  // 앱이 만든 파일을 지우는 유일한 곳. 지우기 직전에 매번 다시 확인한다.
  _unlinkOwn(temp) {
    const state = this.inspect(temp);
    if (state !== 'own') return state;
    try {
      this.fsModule.unlinkSync(temp.path);
      return 'gone';
    } catch (err) {
      return err?.code === 'ENOENT' ? 'gone' : 'busy';
    }
  }

  // 못 지운 파일은 장부에 남아 다음 정리 때 다시 본다.
  _settle(temp, state) {
    this.active.delete(temp.path);
    if (state === 'gone' || state === 'foreign') this._edit({ drop: [temp] });
    else this.warn('[temp] temp file left in place:', state);
    return state;
  }

  async remove(temp) {
    let state = this._unlinkOwn(temp);
    for (const delay of UNLINK_RETRY_MS) {
      if (state !== 'busy') break;
      await new Promise((resolve) => setTimeout(resolve, delay));
      state = this._unlinkOwn(temp);
    }
    return this._settle(temp, state);
  }

  removeSync(temp) {
    return this._settle(temp, this._unlinkOwn(temp));
  }

  // 다른 실행(앱이 두 개이거나 장부가 다른 경우)이 쓰는 중일 수 있으면 참.
  _inUse(entry) {
    if (this.active.has(entry.path)) return true;
    if (this.created.has(entry.path)) return false;
    const pid = tempOwnerPid(entry.path);
    if (pid !== process.pid) return this.isAlive(pid);
    // 번호가 우리와 같으면 예전 실행의 번호가 다시 쓰인 것일 수 있다. 이번 실행 전에 만든 파일만 그렇게 본다.
    try {
      const startedAt = Date.now() - process.uptime() * 1000;
      return !(Number(this.fsModule.lstatSync(entry.path).birthtimeMs) < startedAt - 5000);
    } catch {
      return false; // 파일이 없으면 지울 것도 없다
    }
  }

  // 이전 실행이 남긴 파일을 지운다. pending 은 나중에 다시 봐야 하는 개수.
  sweep() {
    const drop = [];
    let removed = 0;
    let pending = 0;
    for (const entry of this._read()) {
      if (this._inUse(entry)) {
        if (!this.active.has(entry.path)) pending++;
        continue;
      }
      const before = this.inspect(entry);
      const state = before === 'own' ? this._unlinkOwn(entry) : before;
      if (state === 'gone' || state === 'foreign') {
        drop.push(entry);
        if (before === 'own' && state === 'gone') removed++;
      } else {
        pending++;
      }
    }
    this._edit({ drop });
    return { removed, pending };
  }
}

module.exports = { TempRegistry };
