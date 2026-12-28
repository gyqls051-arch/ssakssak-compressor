'use strict';
/**
 * 앱 안 업데이트의 main 쪽 진행 관리 (Electron 앱 공용: 압축기·플레이어가 같은 바이트로 쓴다).
 * 확인 → 받기 → 크기·SHA256·버전·앱 이름 확인 → 설치 프로그램 실행 → 앱 종료. 파일 교체와 다시 켜기는 설치 프로그램이 한다.
 * 화면(renderer)에는 주소도 파일 경로도 주지 않는다. 화면이 부를 수 있는 것은 updateNow · reinstall 두 동작과 그 결과 글자뿐이다.
 */
const fs = require('node:fs');
const path = require('node:path');
const pu = require('./publisher-update');

/** 새 버전 안내는 있는데 서명된 목록이 아직 없거나 달라서, 다운로드 페이지로 안내해야 하는 경우 */
const PAGE_FALLBACK_CODES = new Set(['no_channel', 'expired', 'not_ready', 'changed', 'not_newer', 'no_key', 'install_blocked']);

/** 설치 프로그램이 있는 설치본인지(압축 푼 폴더·개발 실행이 아닌지). NSIS 설치 폴더에는 "Uninstall *.exe" 가 같이 있다. */
function isInstalledLayout(execPath) {
  try {
    return fs.readdirSync(path.dirname(execPath)).some((name) => /^Uninstall .+\.exe$/i.test(name));
  } catch {
    return false;
  }
}

class UpdateFlow {
  /**
   * product: update-product.json 값. current: 지금 버전. root: 업데이트 폴더(userData 아래).
   * busyReason(): 작업 중이면 사용자에게 보일 이유 글, 아니면 null. send(channel, payload): 화면으로 보내기.
   * deps(시험용): updaterDeps(전송·spawn …), execPath, installed(true/false 로 설치본 판정을 덮어씀)
   */
  constructor({ product, current, root, packaged, busyReason, quit, send, deps = {}, execPath = process.execPath, installed }) {
    this.product = product;
    this.current = current;
    this.root = root;
    this.execPath = execPath;
    this.busyReason = busyReason || (() => null);
    this.quit = quit;
    this.send = send || (() => {});
    this.running = false;
    /** 설치 파일을 마지막으로 확인하고 띄울 때부터 앱이 닫히기까지의 틈. 이 사이에는 새 일을 시작하지 않는다. 띄우지 못하면 다시 거짓. */
    this.handedOff = false;
    this.lastVersion = null;
    this.updater = new pu.PublisherUpdater(product, current, root, { installDir: path.dirname(execPath), ...deps });
    this.installed = installed === undefined ? Boolean(packaged) && process.platform === 'win32' && isInstalledLayout(execPath) : installed;
  }

  /** 앱 안 업데이트를 쓸 수 있나(공개키가 있고 설치본일 때만). 아니면 지금처럼 다운로드 페이지를 연다. */
  enabled() {
    return this.updater.enabled() && this.installed;
  }

  canReinstall() {
    const target = this.lastVersion || this.updater.state().installing;
    return Boolean(target && this.updater.pendingSetup(target));
  }

  /** 시작할 때 지난 업데이트의 결과를 설치 프로그램이 남긴 완료 표시로 판정한다. { kind: 'none'|'done'|'unfinished', version, canReinstall } */
  reconcile() {
    if (!this.enabled()) return { kind: 'none' };
    try {
      const state = this.updater.state();
      const marker = pu.installedVersion(path.dirname(this.execPath), this.product);
      const outcome = pu.updateOutcome(state, this.current, marker);
      if (outcome === 'unfinished') {
        this.lastVersion = state.installing;
        return { kind: 'unfinished', version: state.installing, canReinstall: this.canReinstall() };
      }
      if (outcome !== 'none') {
        const rest = { ...state };
        delete rest.installing;
        pu.atomicJson(path.join(this.root, 'state.json'), rest);
        pu.dropOldDownloads(this.root);
      }
      return outcome === 'done' ? { kind: 'done', version: this.current } : { kind: 'none' };
    } catch {
      return { kind: 'none' };
    }
  }

  fail(error) {
    const code = error instanceof pu.UpdateError ? error.code : error && (error.code === 'ENOSPC' ? 'disk_full' : 'unknown');
    return {
      ok: false,
      code: code || 'unknown',
      message: error instanceof pu.UpdateError ? error.friendly : pu.FRIENDLY[code] || pu.FRIENDLY.unknown,
      fallback: PAGE_FALLBACK_CODES.has(code),
      canReinstall: code === 'install_blocked' ? false : this.canReinstall(),
    };
  }

  /** "지금 업데이트": 서명된 목록을 새로 받아 확인하고, 받고, 설치 프로그램을 실행한 뒤 앱을 끝낸다. expected: 화면에 안내한 새 버전(있으면 같아야 한다). */
  async updateNow(expected) {
    if (!this.enabled()) return { ok: false, code: 'no_key', message: pu.FRIENDLY.no_key, fallback: true };
    if (this.running) return { ok: false, code: 'busy', message: '이미 업데이트하는 중이에요.' };
    const busy = this.busyReason();
    if (busy) return { ok: false, code: 'busy', message: busy };
    this.running = true;
    try {
      const release = await this.updater.check(typeof expected === 'string' ? expected : undefined);
      this.lastVersion = release.version;
      let lastSent = -1;
      const setup = await this.updater.download(release, {
        onProgress: (done, total) => {
          const percent = Math.floor((done / total) * 100);
          if (percent !== lastSent) {
            lastSent = percent;
            this.send('update-progress', { percent, version: release.version });
          }
        },
      });
      const busyNow = this.busyReason();
      if (busyNow) return { ok: false, code: 'busy', message: busyNow, canReinstall: true };
      this.handedOff = true;
      await this.updater.launchInstaller(setup, release);
      this.quit();
      return { ok: true, version: release.version };
    } catch (error) {
      this.handedOff = false;
      return this.fail(error);
    } finally {
      this.running = false;
    }
  }

  /** "다시 설치하기": 받아 둔 설치 파일(서명 확인을 다시 한다)로 끝나지 않은 설치를 다시 한다. */
  async reinstall() {
    if (!this.enabled()) return { ok: false, code: 'no_key', message: pu.FRIENDLY.no_key, fallback: true };
    if (this.running) return { ok: false, code: 'busy', message: '이미 업데이트하는 중이에요.' };
    const busy = this.busyReason();
    if (busy) return { ok: false, code: 'busy', message: busy };
    const target = this.lastVersion || this.updater.state().installing;
    const pending = target ? this.updater.pendingSetup(target) : null;
    if (!pending) return { ok: false, code: 'bad_file', message: pu.FRIENDLY.bad_file, fallback: true, canReinstall: false };
    this.running = true;
    try {
      this.handedOff = true;
      await this.updater.launchInstaller(pending.setup, pending.release, { resume: true });
      this.quit();
      return { ok: true, version: pending.release.version };
    } catch (error) {
      this.handedOff = false;
      return this.fail(error);
    } finally {
      this.running = false;
    }
  }
}

module.exports = { UpdateFlow, isInstalledLayout, PAGE_FALLBACK_CODES };
