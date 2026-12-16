'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readJsonFile, writeJsonFileAtomic } = require('./store');

// 강제 종료로 남은 임시 파일을 다음 실행 때 지우기 위한 장부.
// 폴더를 뒤져 이름으로 찾지 않는다. 장부에 적힌 경로이면서 이름 형식과 파일 고유 번호까지
// 맞는 것만 지운다. 하나라도 다르면 사용자 파일로 보고 건드리지 않는다.

const TEMP_NAME_RE = /^\.ssak_tmp_\d+_[0-9a-f]{12}\.(?:mp4|mp3)$/;
const MAX_ENTRIES = 200;

function isOwnTempName(filePath) {
  return typeof filePath === 'string' && path.isAbsolute(filePath) && TEMP_NAME_RE.test(path.basename(filePath));
}

function fileId(stat) {
  return stat.ino ? `${stat.dev}:${stat.ino}` : '';
}

class TempRegistry {
  constructor({ file, fsModule = fs, warn = console.warn }) {
    this.file = file;
    this.fsModule = fsModule;
    this.warn = warn;
    this.active = new Set();
    const raw = readJsonFile(file, { fallback: null, fsModule });
    this.entries = (Array.isArray(raw?.items) ? raw.items : [])
      .filter((e) => e && isOwnTempName(e.path) && typeof e.id === 'string' && e.id)
      .slice(-MAX_ENTRIES)
      .map((e) => ({ path: e.path, id: e.id }));
  }

  _save() {
    try {
      writeJsonFileAtomic(this.file, { version: 1, items: this.entries }, { fsModule: this.fsModule });
    } catch (err) {
      this.warn('[temp] failed to save temp registry:', err?.message || err);
    }
  }

  // 빈 파일을 먼저 만들어 고유 번호를 적는다. ffmpeg -y 는 같은 파일에 이어 쓰므로 번호가 유지된다.
  claim(filePath) {
    if (!isOwnTempName(filePath)) return;
    const fd = this.fsModule.openSync(filePath, 'wx');
    let id = '';
    try {
      id = fileId(this.fsModule.fstatSync(fd, { bigint: true }));
    } finally {
      this.fsModule.closeSync(fd);
    }
    this.active.add(filePath);
    if (!id) return; // 고유 번호가 없는 드라이브에서는 나중에 확신할 수 없으므로 적지 않는다.
    this.entries = [...this.entries.filter((e) => e.path !== filePath), { path: filePath, id }].slice(-MAX_ENTRIES);
    this._save();
  }

  // 작업이 끝났을 때 부른다. 파일이 아직 남아 있으면(삭제 실패) 다음 정리 대상으로 둔다.
  release(filePath) {
    this.active.delete(filePath);
    const entry = this.entries.find((e) => e.path === filePath);
    if (!entry || this._inspect(entry) === 'present') return;
    const next = this.entries.filter((e) => e.path !== filePath);
    this.entries = next;
    this._save();
  }

  _inspect(entry) {
    let stat;
    try {
      stat = this.fsModule.lstatSync(entry.path, { bigint: true });
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') return 'unreachable';
      // 외장 드라이브가 빠져 있으면 다음에 다시 본다.
      return this.fsModule.existsSync(path.dirname(entry.path)) ? 'gone' : 'unreachable';
    }
    if (!stat.isFile() || fileId(stat) !== entry.id) return 'foreign';
    return 'present';
  }

  // 남은 항목 수를 돌려준다. 아직 쓰는 중인 파일은 지워지지 않으므로 장부에 남는다.
  sweep() {
    const keep = [];
    let removed = 0;
    let pending = 0;
    for (const entry of this.entries) {
      if (this.active.has(entry.path)) {
        keep.push(entry);
        continue;
      }
      const state = this._inspect(entry);
      if (state === 'gone' || state === 'foreign') continue;
      if (state === 'present') {
        try {
          this.fsModule.unlinkSync(entry.path);
          removed++;
          continue;
        } catch { /* 이전 ffmpeg 가 아직 붙잡고 있음 */ }
      }
      pending++;
      keep.push(entry);
    }
    if (keep.length !== this.entries.length) {
      this.entries = keep;
      this._save();
    }
    return { removed, pending };
  }
}

module.exports = { TempRegistry, isOwnTempName };
