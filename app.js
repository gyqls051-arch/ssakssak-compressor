'use strict';

const $ = (s) => document.querySelector(s);
const appRoot = $('#app');
const mainArea = $('#main');
const drop = $('#drop');
const dropTitle = $('#dropTitle');
const dropHint = $('#dropHint');
const dropCta = $('#dropCta');
const dropCtaCompact = $('#dropCtaCompact');
const presetBox = $('#preset');
const presetTiles = $('#presetTiles');
const presetHint = $('#presetHint');
const go = $('#go');
const cancelBtn = $('#cancelBtn');
const clearBtn = $('#clearBtn');
const actionHint = $('#actionHint');
const list = $('#list');
const listHead = $('#listHead');
const listCount = $('#listCount');
const listStats = $('#listStats');
const encInfo = $('#encInfo');
const verPill = $('#verPill');
const settingsBtn = $('#settingsBtn');
const settingsModal = $('#settingsModal');
const closeSettingsBtn = $('#closeSettingsBtn');
const updateBtn = $('#updateBtn');
const updateBtnLabel = $('#updateBtnLabel');
const updateStatus = $('#updateStatus');
const updateStatusIcon = $('#updateStatusIcon');
const updateStatusText = $('#updateStatusText');
const openReleaseBtn = $('#openReleaseBtn');
const updateBar = $('#updateBar');
const updateTitle = $('#updateTitle');
const updateText = $('#updateText');
const downloadUpdateBtn = $('#downloadUpdateBtn');
const downloadUpdateLabel = $('#downloadUpdateLabel');
const snoozeUpdateBtn = $('#snoozeUpdateBtn');
const skipUpdateBtn = $('#skipUpdateBtn');
const closeUpdateBar = $('#closeUpdateBar');
const autoUpdateCheck = $('#autoUpdateCheck');
const summaryBanner = $('#summaryBanner');
const summaryIcon = $('#summaryIcon');
const summaryText = $('#summaryText');
const closeSummaryBtn = $('#closeSummaryBtn');
const preWarn = $('#preWarn');
const preWarnText = $('#preWarnText');
const adbar = $('#adbar');
const confirmModal = $('#confirmModal');
const modalTitle = $('#modalTitle');
const modalDesc = $('#modalDesc');
const modalStayBtn = $('#modalStayBtn');
const modalConfirmBtn = $('#modalConfirmBtn');

const DEFAULT_AD_URL = 'https://www.offcut.dev/';
const RELEASES_URL = 'https://github.com/gyqls051-arch/ssakssak-compressor/releases/latest';

let presetsData = [];
let presetKey = '';
let batchPosition = null; // { index, total }: 압축 중일 때만
let pendingUpdate = null; // 압축 중에 온 새 버전 안내는 끝난 뒤에 보여 준다
let queue = [];
let running = false;
let curQ = null;
let adUrl = DEFAULT_AD_URL;
let latestReleaseUrl = RELEASES_URL;
let modalResolve = null;
const openLayers = []; // { el, returnTo, onEscape }: 마지막이 맨 위
let fitReqSeq = 0;
let updatePrefsState = { auto_check_enabled: true, snooze_until: null, skipped_version: null };
let currentUpdateLatestVersion = '';
// 업데이트 창의 주 단추가 하는 일: page(다운로드 페이지 열기) · inapp(지금 업데이트) · reinstall(다시 설치하기). 주소·파일 경로는 화면이 다루지 않는다.
let updateMode = 'page';
let updateBusy = false;

function setUpdateMode(mode) {
  updateMode = mode;
  downloadUpdateLabel.textContent = mode === 'inapp' ? '지금 업데이트' : mode === 'reinstall' ? '다시 설치하기' : '새 버전 받기';
}
let cancelRequested = false;
let primaryAction = 'run';
let lastPersistNotice = { key: '', at: 0 };
let pendingPersistNotice = '';

const TERMINAL_STATES = new Set(['완료', '용량 초과', '원본보다 큼']);
const WAITING_STATES = new Set(['대기', '진행', '재시도']);

function serializeQueue() {
  const now = Date.now();
  return queue.map((q) => ({
    path: q.path,
    state: q.state,
    info: q.info,
    pct: q.pct || 0,
    output: q.output || null,
    outMsg: q.outMsg || '',
    outSize: q.outSize || 0,
    warningMsg: q.warningMsg || '',
    errorInfo: q.errorInfo || null,
    presetKey: q.presetKey || presetKey || null,
    updatedAt: Number.isFinite(q.updatedAt) ? q.updatedAt : now,
  }));
}

function showPersistenceNotice(message) {
  const current = summaryBanner.hidden ? '' : String(summaryText.textContent || '').trim();
  if (current && current !== message && !current.includes(message)) {
    showSummary(`${current}\n${message}`, 'warn');
  } else {
    showSummary(message, 'warn');
  }
}

function notifyPersistenceIssue(message) {
  const now = Date.now();
  if (lastPersistNotice.key === message && now - lastPersistNotice.at < 30000) return;
  lastPersistNotice = { key: message, at: now };
  if (running) {
    pendingPersistNotice = message;
    return;
  }
  setTimeout(() => {
    if (running) {
      pendingPersistNotice = message;
    } else {
      showPersistenceNotice(message);
    }
  }, 0);
}

function persistenceDropMessage(result) {
  const parts = [];
  if (result.droppedCompleted) parts.push(`오래된 완료 기록 ${result.droppedCompleted}건`);
  if (result.droppedOther) parts.push(`그 외 이전 기록 ${result.droppedOther}건`);
  const limit = Number.isFinite(result.maxBytes) ? fmtMB(result.maxBytes) : '1.0\u00a0MB';
  return `작업 저장 한도(${limit}) 때문에 ${parts.join('와 ')}를 저장 목록에서 제외했어요. 현재 화면의 작업 상태는 그대로입니다.`;
}

// 분석처럼 잦은 변화는 모아서 저장한다. 창이 닫힐 때 남은 것은 pagehide 에서 저장한다.
const PERSIST_DELAY_MS = 500;
let persistTimer = null;
function schedulePersist() {
  persistTimer ??= setTimeout(persistQueue, PERSIST_DELAY_MS);
}

function flushPersist() {
  if (persistTimer === null) return;
  clearTimeout(persistTimer);
  persistTimer = null;
  ssak.saveJobsNow?.(serializeQueue());
}
globalThis.addEventListener?.('pagehide', flushPersist);

function persistQueue() {
  clearTimeout(persistTimer);
  persistTimer = null;
  if (typeof ssak.saveJobs !== 'function') return;
  try {
    void ssak.saveJobs(serializeQueue()).then((result) => {
      if (!result) return;
      if (result.ok === false) {
        notifyPersistenceIssue('작업 목록을 저장하지 못했어요. 앱 데이터 폴더가 바로가기/정션으로 연결되어 있지 않은지, 쓰기 권한이 있는지 확인해 주세요.');
      } else if (result.droppedTotal > 0) {
        notifyPersistenceIssue(persistenceDropMessage(result));
      }
    }).catch(() => {
      notifyPersistenceIssue('작업 목록을 저장하지 못했어요. 잠시 후 다시 시도하거나 앱 데이터 폴더 상태를 확인해 주세요.');
    });
  } catch {
    notifyPersistenceIssue('작업 목록을 저장하지 못했어요. 잠시 후 다시 시도하거나 앱 데이터 폴더 상태를 확인해 주세요.');
  }
}

function refreshAllCards() {
  for (const item of queue) renderItem(item);
}

const fmtMB = (n) => {
  if (!Number.isFinite(n) || n <= 0) return '0 KB';
  return n >= 1048576 ? (n / 1048576).toFixed(1) + '\u00a0MB' : Math.max(1, Math.round(n / 1024)) + '\u00a0KB';
};

const fmtDur = (s) => {
  const sec = Math.max(0, Math.round(s || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const r = sec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  return `${m}:${String(r).padStart(2, '0')}`;
};

function getSelectedPreset() {
  return presetsData.find((p) => p.key === presetKey) || null;
}

async function computeFitForItem(preset, info) {
  if (!preset || !preset.targetBytes || !info || info.error || !info.duration || info.duration <= 0) {
    return { isTargetPreset: false, feasible: true, tight: false, alreadyUnderTarget: false, warning: null, infoNote: null };
  }
  if (typeof ssak.assessFit === 'function') {
    try {
      return await ssak.assessFit({
        presetKey: preset.key,
        durationSec: info.duration,
        inputSize: info.size || 0,
        inputBitrate: info.bitrate || 0,
        inputVideoBitrate: info.videoBitrate || 0,
        inputAudioBitrate: info.audioBitrate || 0,
      });
    } catch {
      return { isTargetPreset: false, feasible: true, tight: false, alreadyUnderTarget: false, warning: null, infoNote: null };
    }
  }
  return { isTargetPreset: false, feasible: true, tight: false, alreadyUnderTarget: false, warning: null, infoNote: null };
}

function stripPathForMatching(raw, filePath) {
  let cleaned = String(raw || '');
  if (filePath) {
    cleaned = cleaned.split(filePath).join('<file>');
    const base = filePath.split(/[\\/]/).pop();
    if (base && base.length >= 2) {
      cleaned = cleaned.split(base).join('<file>');
    }
  }
  return cleaned.toLowerCase();
}

function formatErrorDetails(rawMessage, isProbe = false, errorCode = '', filePath = '', phase = '') {
  const raw = String(rawMessage || '').trim();
  const low = stripPathForMatching(raw, filePath);

  if (isProbe) {
    if (errorCode === 'FFPROBE_TIMEOUT' || low.includes('timed out')) {
      return {
        title: '영상 정보를 읽는 데 시간이 너무 오래 걸렸어요',
        cause: '파일이 매우 크거나 디스크·네트워크 드라이브 응답이 느릴 수 있습니다.',
        next: '로컬 드라이브로 복사한 뒤 다시 시도해 주세요.',
        raw,
      };
    }
    if (low.includes('ffprobe.exe를 찾을 수 없습니다') || low.includes('ffmpeg.exe를 찾을 수 없습니다') || errorCode === 'MISSING_BINARY') {
      return {
        title: '압축에 필요한 프로그램을 찾지 못했어요',
        cause: '설치 폴더의 ffmpeg · ffprobe 파일이 없거나 지워졌습니다.',
        next: '프로그램을 다시 설치해 주세요.',
        raw,
      };
    }
    if (errorCode === 'EACCES' || errorCode === 'EPERM' || low.includes('permission denied') || low.includes('eacces') || low.includes('eperm') || low.includes('권한이 없습니다')) {
      return {
        title: '원본 영상 파일을 읽을 권한이 없어요',
        cause: '다른 프로그램이 파일을 잠그고 있거나 읽기 권한이 없습니다.',
        next: '파일을 쓰는 프로그램을 닫거나, 읽을 수 있는 폴더로 복사한 뒤 다시 시도해 주세요.',
        raw,
        code: 'INPUT_PERMISSION',
      };
    }
    if (errorCode === 'ENOENT' || errorCode === 'ENOTDIR' || low.includes('입력 파일을 찾을 수 없습니다') || low.includes('enoent') || low.includes('enotdir')) {
      return {
        title: '원본 영상 파일을 찾을 수 없어요',
        cause: '파일이 이동되거나 삭제되었거나, 외장 드라이브 연결이 끊겼을 수 있습니다.',
        next: '파일을 원래 위치로 되돌리거나, 파일 바꾸기로 다른 파일을 고르거나 목록에서 지우고 다시 추가해 주세요.',
        raw,
        code: 'MISSING_INPUT',
      };
    }
    if (low.includes('정규 동영상 파일만')) {
      return {
        title: '동영상 파일이 아니라서 열 수 없어요',
        cause: '폴더이거나 일반 파일이 아닙니다.',
        next: '동영상 파일을 선택해 주세요.',
        raw,
      };
    }
    if (low.includes('지원하지 않는 파일 형식')) {
      return {
        title: '지원하지 않는 파일 형식이에요',
        cause: '동영상 확장자가 아니거나 허용 목록에 없는 파일입니다.',
        next: 'MP4, MKV, MOV, AVI, WEBM 같은 동영상 파일을 선택해 주세요.',
        raw,
      };
    }
    if (low.includes('심볼릭 링크')) {
      return {
        title: '보안상 바로가기/링크 파일은 열 수 없어요',
        cause: '심볼릭 링크로 연결된 파일이나 폴더 경로입니다.',
        next: '원본 동영상 파일이 있는 실제 폴더에서 직접 파일을 선택해 주세요.',
        raw,
      };
    }
    if (low.includes('invalid data found') || low.includes('moov atom not found') || low.includes('could not find codec parameters')) {
      return {
        title: '손상된 영상 파일이라 압축하지 못했어요',
        cause: '파일 헤더가 손상되었거나 녹화가 비정상 종료되었습니다.',
        next: '다른 플레이어에서 정상 재생되는지 확인하고, 정상 재생되는 파일로 다시 저장한 뒤 시도해 주세요.',
        raw,
      };
    }
    return {
      title: '영상 정보를 분석하지 못했어요',
      cause: '파일이 손상되었거나 지원하지 않는 컨테이너/코덱일 수 있습니다.',
      next: '다른 플레이어에서 정상 재생되는지 확인한 뒤 다시 시도해 주세요.',
      raw,
    };
  }

  if (errorCode === 'STALLED' || errorCode === 'TIMEOUT' || low.includes('제한 시간을 초과') || low.includes('무진행') || low.includes('무응답')) {
    return {
      title: '압축 진행이 멈춰 중단했어요',
      cause: '하드웨어 인코더 응답이 멈췄거나 작업 제한 시간을 초과했습니다.',
      next: '다시 시도하거나 더 짧은 구간·720p 프리셋으로 나눠 압축해 보세요.',
      raw,
    };
  }
  if (errorCode === 'NO_DURATION' || errorCode === 'NO_BITRATE' || low.includes('비트레이트 계산을 위한 영상 길이') || low.includes('비트레이트 정보가 없습니다')) {
    return {
      title: '영상 길이를 알 수 없어 크기를 맞추지 못했어요',
      cause: '파일에 길이가 적혀 있지 않고, 직접 재는 것도 되지 않았어요. 녹화가 덜 끝났거나 손상된 파일일 수 있습니다.',
      next: '길이를 몰라도 되는 ‘유튜브 1080p’나 ‘웹 720p’를 골라 다시 시도해 주세요.',
      raw,
    };
  }
  if (errorCode === 'MISSING_BINARY' || (low.includes('spawn') && low.includes('ffmpeg')) || low.includes('ffmpeg.exe 또는 ffprobe.exe를 찾을 수 없습니다')) {
    return {
      title: '압축에 필요한 프로그램을 찾지 못했어요',
      cause: '설치 폴더의 ffmpeg · ffprobe 파일이 없거나 지워졌습니다.',
      next: '프로그램을 다시 설치해 주세요.',
      raw,
    };
  }
  if (low.includes('output file does not contain any stream')) {
    return {
      title: '이 영상에는 소리가 없어요',
      cause: '소리만 저장하려 했지만 파일에 소리가 들어 있지 않습니다.',
      next: '소리가 있는 영상을 고르거나 다른 프리셋을 선택해 주세요.',
      raw,
    };
  }
  if (phase === 'output' && (errorCode === 'ENOENT' || errorCode === 'ENOTDIR' || low.includes('출력 폴더를 찾을 수 없습니다'))) {
    return {
      title: '출력 폴더를 찾을 수 없어요',
      cause: '저장할 폴더가 이동되거나 삭제되었거나, 외장 드라이브 연결이 끊겼을 수 있습니다.',
      next: '원본이 있는 폴더에 저장하거나 폴더를 다시 만든 뒤 시도해 주세요.',
      raw,
      code: 'MISSING_OUTPUT_DIR',
    };
  }
  if (phase !== 'output' && (errorCode === 'ENOENT' || errorCode === 'ENOTDIR' || low.includes('입력 파일을 찾을 수 없습니다') || low.includes('enoent') || low.includes('enotdir') || low.includes('no such file'))) {
    return {
      title: '원본 영상 파일을 찾을 수 없어요',
      cause: '압축하는 사이에 파일이 이동하거나 삭제되었거나, 외장 드라이브 연결이 끊겼을 수 있습니다.',
      next: '파일을 원래 위치로 되돌리거나, 파일 바꾸기로 다른 파일을 고르거나 목록에서 지우고 다시 추가해 주세요.',
      raw,
      code: 'MISSING_INPUT',
    };
  }
  if (low.includes('no space left') || low.includes('enospc') || low.includes('disk full')) {
    return {
      title: '저장 공간이 부족해 압축을 마치지 못했어요',
      cause: '출력 폴더가 있는 드라이브의 여유 공간이 부족합니다.',
      next: '디스크 공간을 확보한 뒤 다시 시도해 주세요.',
      raw,
    };
  }
  if (errorCode === 'EACCES' || errorCode === 'EPERM' || low.includes('permission denied') || low.includes('eacces') || low.includes('eperm') || low.includes('권한이 없습니다')) {
    if (phase === 'input') {
      return {
        title: '원본 영상 파일을 읽을 권한이 없어요',
        cause: '압축하는 동안 원본 파일을 읽지 못했습니다. 다른 프로그램이 파일을 잠그고 있거나 읽기 권한이 없습니다.',
        next: '파일을 쓰는 프로그램을 닫거나, 읽을 수 있는 폴더로 복사한 뒤 다시 시도해 주세요.',
        raw,
        code: 'INPUT_PERMISSION',
      };
    }
    return {
      title: '출력 폴더에 저장할 권한이 없어요',
      cause: '읽기 전용 폴더이거나 보호된 시스템 경로, 또는 다른 프로그램이 쓰는 파일입니다.',
      next: '문서·바탕화면 등 쓰기 가능한 폴더로 원본을 옮긴 뒤 다시 시도해 주세요.',
      raw,
      code: 'OUTPUT_PERMISSION',
    };
  }
  if (low.includes('erofs') || low.includes('read-only') || low.includes('시스템 폴더')) {
    return {
      title: '출력 폴더에 저장할 권한이 없어요',
      cause: '읽기 전용 폴더이거나 보호된 시스템 경로입니다.',
      next: '문서·바탕화면 등 쓰기 가능한 폴더로 원본을 옮긴 뒤 다시 시도해 주세요.',
      raw,
      code: 'OUTPUT_PERMISSION',
    };
  }
  if (errorCode === 'INPUT_TRUNCATED') {
    return {
      title: '원본 영상이 중간에 잘려 있어요',
      cause: '파일에 적힌 길이보다 실제 영상 데이터가 짧습니다. 다운로드나 녹화가 중간에 끊겼을 수 있습니다.',
      next: '원본을 다시 받거나 정상 재생되는 파일로 저장한 뒤 다시 압축해 주세요.',
      raw,
    };
  }
  if (low.includes('invalid data found') || low.includes('moov atom not found')) {
    return {
      title: '손상된 영상 파일이라 압축하지 못했어요',
      cause: '녹화가 비정상 종료되었거나 파일 헤더가 손상되었습니다.',
      next: '원본 파일을 다시 저장하거나 정상 재생되는 파일로 시도해 주세요.',
      raw,
    };
  }
  return {
    title: '영상을 압축하지 못했어요',
    cause: '영상 코덱 호환성이나 파일 접근 권한 문제일 수 있습니다.',
    next: '다시 시도하거나 다른 프리셋을 선택해 보세요. 아래 상세 로그에서 원인을 확인할 수 있어요.',
    raw,
  };
}

// 대화상자가 열려 있는 동안 뒤쪽 화면은 누르거나 Tab 으로 갈 수 없다.
const BACKDROP_CLICK_GRACE_MS = 500;
let suppressSecondClickUntil = 0;

function armSecondClickGuard() {
  suppressSecondClickUntil = Date.now() + BACKDROP_CLICK_GRACE_MS;
}

function openLayer(el, focusTarget, onEscape) {
  for (const layer of openLayers) layer.el.inert = true;
  openLayers.push({ el, returnTo: document.activeElement, onEscape, openedAt: Date.now() });
  appRoot.inert = true;
  el.hidden = false;
  focusTarget.focus();
}

function closeLayer(el) {
  const index = openLayers.findIndex((layer) => layer.el === el);
  if (index < 0) return;
  const [{ returnTo }] = openLayers.splice(index, 1);
  armSecondClickGuard();
  el.hidden = true;
  const top = openLayers[openLayers.length - 1];
  if (top) top.el.inert = false;
  else appRoot.inert = false;
  if (canFocus(returnTo)) returnTo.focus();
  else if (!top) focusFallback();
}

function backdropClickSettled(el, event) {
  if (event?.detail > 1) return false;
  const layer = openLayers.find((item) => item.el === el);
  return !layer || Date.now() - layer.openedAt >= BACKDROP_CLICK_GRACE_MS;
}

for (const type of ['mousedown', 'mouseup', 'click', 'dblclick']) {
  document.addEventListener(type, (event) => {
    if (event.detail > 1 && Date.now() < suppressSecondClickUntil) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);
}

function canFocus(target) {
  return Boolean(target && target !== document.body && target.isConnected && !target.disabled && !target.hidden
    && target.getAttribute?.('aria-disabled') !== 'true');
}

function focusFallback() {
  if (running) cancelBtn.focus();
  else if (!go.disabled) go.focus();
  else drop.focus();
}

document.addEventListener('keydown', (e) => {
  const top = openLayers[openLayers.length - 1];
  if (!top || e.key !== 'Escape') return;
  e.preventDefault();
  top.onEscape();
});

function openConfirmModal({ title, desc, stayLabel, confirmLabel }) {
  return new Promise((resolve) => {
    modalTitle.textContent = title;
    modalDesc.textContent = desc;
    modalStayBtn.textContent = stayLabel;
    modalConfirmBtn.textContent = confirmLabel;
    modalResolve = resolve;
    openLayer(confirmModal, modalStayBtn, () => closeConfirmModal(false));
  });
}

function closeConfirmModal(confirmed) {
  if (confirmModal.hidden) return;
  closeLayer(confirmModal);
  const resolve = modalResolve;
  modalResolve = null;
  if (resolve) resolve(confirmed);
}

modalStayBtn.addEventListener('click', () => closeConfirmModal(false));
modalConfirmBtn.addEventListener('click', () => closeConfirmModal(true));
confirmModal.addEventListener('click', (e) => {
  if (e.target === confirmModal && backdropClickSettled(confirmModal, e)) closeConfirmModal(false);
});

const closeSettings = () => closeLayer(settingsModal);
settingsBtn.addEventListener('click', () => {
  updateStatus.hidden = true;
  openLayer(settingsModal, closeSettingsBtn, closeSettings);
});
closeSettingsBtn.addEventListener('click', closeSettings);

// 브라우저를 못 열었을 때만 안내한다. 열렸으면 브라우저가 앞으로 나온다.
const REPORT_MESSAGES = {
  copied: '브라우저를 열지 못했어요. 내용을 복사했으니 브라우저를 열고 붙여 넣어 주세요.',
  failed: '브라우저를 열지 못했어요. www.ssakkimchi.com/report.html 에서 직접 적어 주세요.',
};
async function sendReport(show) {
  let result = 'failed';
  try { result = await ssak.sendReport(); } catch { /* 아래 안내를 보인다 */ }
  if (REPORT_MESSAGES[result]) show(REPORT_MESSAGES[result]);
}
const reportStatus = $('#reportStatus');
$('#reportBtn').addEventListener('click', (event) => {
  if (event.detail > 1) return;
  void sendReport((message) => { reportStatus.textContent = message; });
});
settingsModal.addEventListener('click', (e) => {
  if (e.target === settingsModal && backdropClickSettled(settingsModal, e)) closeSettings();
});

function presetName(preset) {
  return preset ? `${preset.place || preset.label} ${preset.value || ''}`.trim() : '';
}

// 값이 같으면 건드리지 않아 화면 낭독이 반복되지 않는다.
function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

function isMissingSource(q) {
  return q.state === '실패' && q.errorInfo?.code === 'MISSING_INPUT';
}

// ‘압축 시작’이 실제로 돌릴 영상. 새로 넣은 영상이 남아 있으면 전에 실패한 영상은 빼고, 없을 때만 다시 돌린다.
// 모두 끝났으면 다른 용도로 끝낸 영상을 지금 고른 용도로 다시 돌릴 수 있다.
function batchTargets() {
  if (queue.every((q) => TERMINAL_STATES.has(q.state))) return queue.filter((q) => q.presetKey && q.presetKey !== presetKey);
  const pending = queue.filter((q) => !TERMINAL_STATES.has(q.state) && !isMissingSource(q));
  const hasWaiting = pending.some((q) => WAITING_STATES.has(q.state));
  return hasWaiting ? pending.filter((q) => q.state !== '실패') : pending;
}

function renderStatus() {
  const total = queue.length;
  listHead.hidden = !total;
  if (!total) {
    setText(actionHint, presetsData.length ? '결과는 원본 옆에 ‘_압축’ 이름으로 저장돼요' : '');
    return;
  }
  const count = { done: 0, failed: 0, stopped: 0, missing: 0 };
  for (const q of queue) {
    if (TERMINAL_STATES.has(q.state)) count.done++;
    else if (q.state === '실패') {
      count.failed++;
      if (isMissingSource(q)) count.missing++;
    } else if (q.state === '취소' || q.state === '중단됨') count.stopped++;
  }
  setText(listCount, total.toLocaleString('ko-KR'));
  setText(listStats, [
    count.done && `끝남 ${count.done}`,
    count.failed && `실패 ${count.failed}`,
    count.stopped && `중단 ${count.stopped}`,
  ].filter(Boolean).join(' · '));

  const name = presetName(getSelectedPreset());
  if (running) {
    const position = batchPosition ? `${batchPosition.total}개 중 ${batchPosition.index}번째 · ` : '';
    setText(actionHint, `${position}${name}`);
  } else if (count.done === total && batchTargets().length) {
    setText(actionHint, `${name} · 끝난 영상 ${batchTargets().length}개를 이 용도로 다시 압축할 수 있어요`);
  } else if (count.done === total) {
    setText(actionHint, '모두 끝났어요. 영상을 더 넣거나 카드에서 다시 압축할 수 있어요');
  } else {
    const targets = batchTargets();
    const retryable = targets.length;
    if (targets.some((q) => WAITING_STATES.has(q.state))) setText(actionHint, `${name} · 남은 영상 ${targets.length}개`);
    else if (retryable > 0 && count.missing > 0) setText(actionHint, `${name} · ‘압축 시작’으로 ${retryable}개 다시 압축하거나, 원본을 찾을 수 없는 영상은 파일을 바꿔 주세요`);
    else if (retryable > 0) setText(actionHint, `${name} · ‘압축 시작’을 누르면 ${retryable}개를 다시 압축해요`);
    else if (count.missing > 0) setText(actionHint, '원본을 찾을 수 없는 영상은 파일을 바꾸거나 목록에서 지워 주세요');
    else setText(actionHint, `${name} · 카드에서 다시 시도할 영상을 골라 주세요`);
  }
}

function updateControls() {
  const missingItems = queue.filter(isMissingSource);
  const pendingItems = queue.filter((q) => !TERMINAL_STATES.has(q.state) && !isMissingSource(q));
  const again = !pendingItems.length && !missingItems.length && batchTargets().length > 0;
  const runnable = pendingItems.length > 0 || missingItems.length > 0 || again;
  const onlyMissing = pendingItems.length === 0 && missingItems.length > 0;
  const hadFocus = document.activeElement === go;
  go.disabled = !queue.length || !runnable || running || !presetsData.length;
  go.textContent = running ? '압축 중' : (onlyMissing ? '파일 바꾸기' : again ? '모두 다시 압축' : '압축 시작');
  primaryAction = !running && onlyMissing ? 'replace' : 'run';
  cancelBtn.disabled = !running;
  cancelBtn.hidden = !running;
  if (running && hadFocus) cancelBtn.focus();
  clearBtn.hidden = !queue.length || running;

  // 압축 중에는 넣기와 고르기를 접어 목록이 자리를 다 쓴다.
  document.body.className = running ? 'running' : '';
  drop.hidden = running;
  presetBox.hidden = running || !presetsData.length;
  drop.setAttribute('aria-disabled', String(running));
  drop.tabIndex = running ? -1 : 0;

  const compact = queue.length > 0;
  dropCta.hidden = compact;
  dropCtaCompact.hidden = !compact;
  if (compact) {
    drop.classList.add('compact');
    dropTitle.textContent = '영상 더 넣기';
    dropHint.textContent = '끌어다 놓거나 눌러서 고르세요';
  } else {
    drop.classList.remove('compact');
    dropTitle.textContent = '동영상을 여기로\n끌어다 놓으세요';
    dropHint.textContent = 'MP4, MKV, MOV, AVI, WEBM. 여러 개를 한꺼번에 넣어도 돼요';
  }
  renderStatus();
  schedulePreWarnings();
}

async function updatePreWarnings() {
  const seq = ++fitReqSeq;
  const preset = getSelectedPreset();
  const infeasibleNames = [];
  for (const q of queue) {
    if (TERMINAL_STATES.has(q.state)) continue;
    const fit = await computeFitForItem(preset, q.info);
    if (seq !== fitReqSeq) return;
    q.preFit = fit;
    if (!fit.feasible) {
      infeasibleNames.push(q.path.split(/[\\/]/).pop());
    }
    if (q.el) renderItem(q);
  }
  if (seq !== fitReqSeq) return;
  if (infeasibleNames.length > 0 && preset?.targetBytes) {
    const first = infeasibleNames[0];
    const extra = infeasibleNames.length > 1 ? ` 외 ${infeasibleNames.length - 1}개` : '';
    preWarnText.textContent = `사전 용량 확인: "${first}"${extra} 파일은 영상 길이가 길어 ${fmtMB(preset.targetBytes)} 목표를 물리적으로 초과할 수 있어요. 압축 후에도 초과하면 안내해 드리며, 영상 길이를 줄이거나 더 큰 프리셋을 권장합니다.`;
    preWarn.hidden = false;
  } else {
    preWarn.hidden = true;
  }
}

const toneIcon = (tone) => (tone === 'ok' ? '#i-check' : '#i-alert');

function showSummary(text, tone = 'ok') {
  summaryBanner.className = `notice ${tone}`;
  summaryIcon.setAttribute('href', toneIcon(tone));
  summaryText.textContent = text;
  summaryBanner.hidden = false;
}

closeSummaryBtn.addEventListener('click', () => { armSecondClickGuard(); summaryBanner.hidden = true; });

const SVG_NS = 'http://www.w3.org/2000/svg';

function icon(name) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'ico');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.appendChild(use);
  return svg;
}

function make(tag, className = '', text = '') {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

function makeButton(className, iconName, label) {
  const btn = make('button', className);
  btn.type = 'button';
  if (iconName) btn.appendChild(icon(iconName));
  if (label) btn.appendChild(make('span', '', label));
  btn.hidden = true;
  return btn;
}

// 좁아지면 가운데를 줄이고 끝 글자와 확장자는 남긴다.
function splitFileName(name) {
  const dot = name.lastIndexOf('.');
  const stemEnd = dot > 0 ? dot : name.length;
  const chars = Array.from(name.slice(0, stemEnd));
  const keep = Math.min(5, Math.floor(chars.length / 2));
  return [chars.slice(0, chars.length - keep).join(''), chars.slice(chars.length - keep).join('') + name.slice(stemEnd)];
}

function fileNameOf(q) {
  return q.path.split(/[\\/]/).pop() || q.path;
}

function makeCardElement(q) {
  const el = make('article', 'card');
  el.dataset.path = q.path;
  const fileName = fileNameOf(q);
  el.setAttribute('aria-label', fileName);

  const kind = make('div', 'kind', (fileName.match(/\.([^.]{1,5})$/)?.[1] || '영상').toUpperCase());
  kind.setAttribute('aria-hidden', 'true');

  const body = make('div');
  const fname = make('div', 'fname');
  const [stemText, tailText] = splitFileName(fileName);
  const stem = make('span', 'stem', stemText);
  const tail = make('span', 'tail', tailText);
  fname.append(stem, tail);
  fname.title = q.path;
  const sizes = make('div', 'sizes num');
  const fmeta = make('div', 'fmeta num');
  const bar = make('div', 'bar');
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-label', `${fileName} 압축 진행률`);
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', '100');
  const barFill = make('i');
  bar.appendChild(barFill);
  body.append(fname, sizes, fmeta, bar);

  const actions = make('div', 'card-actions');
  const badge = make('span', 'badge num');
  const revealBtn = makeButton('btn', 'folder', '폴더에서 보기');
  revealBtn.addEventListener('click', (event) => { if (event.detail > 1) return; void handleRevealOutput(q); });
  const retryBtn = makeButton('btn', 'retry', '');
  const retryLabel = make('span', '', '다시 시도');
  retryBtn.appendChild(retryLabel);
  retryBtn.addEventListener('click', (event) => {
    if (event.detail > 1) return;
    armSecondClickGuard();
    if (isMissingSource(q)) void replaceMissingFiles([q]);
    else void retrySingleItem(q);
  });
  const againBtn = makeButton('btn btn-bare', '', '다시 압축');
  againBtn.title = '지금 고른 용도로 이 영상을 다시 압축';
  againBtn.addEventListener('click', (event) => { if (event.detail > 1) return; armSecondClickGuard(); void retryTerminalItem(q); });
  const removeBtn = makeButton('icon-btn', 'x', '');
  removeBtn.setAttribute('aria-label', `${fileName} 목록에서 지우기`);
  removeBtn.title = '목록에서 지우기 (파일은 그대로 남아요)';
  removeBtn.addEventListener('click', (event) => {
    if (running || event.detail > 1) return;
    armSecondClickGuard();
    const next = el.nextElementSibling || el.previousElementSibling;
    queue = queue.filter((item) => item !== q);
    dropAnalysis([q]);
    el.remove();
    persistQueue();
    updateControls();
    const nextRemove = next?.querySelector?.('.icon-btn');
    if (nextRemove) nextRemove.focus();
    else focusFallback();
  });
  actions.append(badge, revealBtn, retryBtn, againBtn, removeBtn);

  const noteSlot = make('div', 'card-note');
  noteSlot.hidden = true;
  const errSlot = make('div', 'err-box');
  errSlot.hidden = true;
  el.append(kind, body, actions, noteSlot, errSlot);

  q.el = el;
  q.refs = { kind, kindText: kind.textContent, fname, stem, tail, sizes, fmeta, bar, barFill, badge, revealBtn, retryBtn, retryLabel, againBtn, removeBtn, noteSlot, errSlot };
  return el;
}

function changeLabel(before, after) {
  if (after === before) return '크기가 같아요';
  const pct = Math.round(Math.abs(1 - after / before) * 100);
  return `${pct ? `${pct}%` : '1% 미만'} ${after < before ? '줄었어요' : '커졌어요'}`;
}

// 앞뒤 크기는 원본과 결과 파일에서 읽은 값만 쓴다.
function renderSizes(slot, before, after) {
  slot.textContent = '';
  const sized = (className, bytes) => {
    const [value, unit] = fmtMB(bytes).split(/\s/);
    const el = make('span', className, value);
    el.append(' ', make('small', '', unit));
    return el;
  };
  slot.append(
    sized('before', before),
    icon('arrow'),
    sized('after', after),
    make('span', after > before ? 'pill grew' : 'pill', changeLabel(before, after)),
  );
}

function renderTruncated(slot, { expected, actual }) {
  const box = make('div', 'cut');
  const cutBar = make('div', 'cut-bar');
  cutBar.setAttribute('aria-hidden', 'true');
  const read = make('i');
  const lost = make('i');
  read.style.flex = String(actual);
  lost.style.flex = String(Math.max(0, expected - actual));
  cutBar.append(read, lost);
  const text = make('div', 'cut-text num');
  text.append(
    make('span', '', `읽힌 부분 ${actual.toFixed(1)}초`),
    make('span', '', `없는 부분 ${Math.max(0, expected - actual).toFixed(1)}초`),
  );
  box.append(cutBar, text);
  slot.appendChild(box);
}

const BADGES = {
  대기: ['대기 중', 'idle'],
  완료: ['완료', 'ok'],
  '용량 초과': ['목표보다 커요', ''],
  '원본보다 큼': ['원본보다 커요', ''],
  실패: ['실패', 'err'],
  취소: ['중단함', 'idle'],
  중단됨: ['중단됨', 'idle'],
};

function badgeFor(q, active, pct) {
  if (active) {
    if (q.stage === 'verify') return ['확인 중', ''];
    if (q.stage === 'save') return ['저장 중', ''];
    if (q.stage === 'measure') return ['길이 재는 중', ''];
    if (q.stage === 'retry') {
      const attempt = q.retryAttempt || 2;
      return [pct === null ? `${attempt}번째로 더 줄이는 중` : `${attempt}번째로 더 줄이는 중 ${pct}%`, ''];
    }
    const prefix = q.state === '재시도' ? '다시 압축 중' : '압축 중';
    return [pct === null ? prefix : `${prefix} ${pct}%`, ''];
  }
  if (q.state === '대기' && !q.info && !q.restored && !q.analysisStopped) return ['분석 중', 'idle'];
  if (q.errorInfo?.lengths) return ['잘린 원본', 'err'];
  return BADGES[q.state] || [q.state, 'idle'];
}

function renderItem(q) {
  if (!q.el) list.appendChild(makeCardElement(q));
  const { kind, kindText, sizes, fmeta, bar, barFill, badge, revealBtn, retryBtn, retryLabel, againBtn, removeBtn, noteSlot, errSlot } = q.refs;
  const active = q.state === '진행' || q.state === '재시도';
  const finished = TERMINAL_STATES.has(q.state);
  const hasPct = Number.isFinite(q.pct);
  const pct = hasPct ? Math.max(0, Math.min(100, q.pct)) : null;

  // 왼쪽 칸: 평소에는 파일 종류, 압축 중에는 캐릭터
  if (q.kindActive !== active) {
    q.kindActive = active;
    kind.textContent = active ? '' : kindText;
    if (active) {
      const img = make('img');
      img.src = 'assets/icon.svg';
      img.alt = '';
      kind.appendChild(img);
    }
  }

  const before = q.info?.size || 0;
  const showSizes = finished && before > 0 && q.outSize > 0;
  sizes.hidden = !showSizes;
  if (showSizes) renderSizes(sizes, before, q.outSize);

  fmeta.textContent = '';
  const analyzing = !q.info && !q.restored && q.state === '대기' && !q.analysisStopped;
  if (analyzing) {
    const spinner = make('span', 'spinner');
    spinner.setAttribute('aria-hidden', 'true');
    fmeta.append(spinner, make('span', '', '영상 정보를 읽고 있어요'));
  } else {
    const parts = [];
    if (q.info?.error) {
      parts.push('영상 정보를 읽지 못했어요');
    } else if (q.info) {
      if (!showSizes && before) parts.push(fmtMB(before));
      if (q.info.duration > 0) parts.push(fmtDur(q.info.duration));
      if (!showSizes && q.info.bitrate > 0) parts.push(`${Math.round(q.info.bitrate / 1000).toLocaleString('ko-KR')} kbps`);
    } else if (q.restored) {
      parts.push('지난번에 넣은 영상이에요. 압축할 때 정보를 다시 읽어요');
    } else if (q.state === '대기' && q.analysisStopped) {
      parts.push('압축을 시작하면 영상 정보를 다시 읽어요');
    }
    if (active && q.stageMsg) parts.push(q.stageMsg);
    else if (!active && q.outMsg) parts.push(q.outMsg);
    for (const part of parts) fmeta.appendChild(make('span', '', part));
  }

  bar.hidden = !active;
  if (active && pct === null) {
    bar.classList.add('indeterminate');
    barFill.style.transform = '';
    bar.setAttribute('aria-valuetext', '진행률을 알 수 없음');
    if (typeof bar.removeAttribute === 'function') bar.removeAttribute('aria-valuenow');
  } else {
    bar.classList.remove('indeterminate');
    const shown = pct === null ? 0 : pct;
    barFill.style.transform = `translateX(${shown - 100}%)`;
    bar.setAttribute('aria-valuenow', String(shown));
    if (typeof bar.removeAttribute === 'function') bar.removeAttribute('aria-valuetext');
  }

  const [label, tone] = badgeFor(q, active, pct);
  setText(badge, label);
  badge.className = `badge num ${tone}`;

  revealBtn.hidden = !(finished && q.output);
  againBtn.hidden = !finished || running;
  retryBtn.hidden = running || !(q.state === '실패' || q.state === '취소' || q.state === '중단됨');
  setText(retryLabel, isMissingSource(q) ? '파일 바꾸기' : '다시 시도');
  removeBtn.hidden = running;
  q.el.className = revealBtn.hidden && againBtn.hidden && retryBtn.hidden ? 'card' : 'card has-buttons';

  // 안내: 결과 주의 · 결과 파일 접근 실패 · 압축 전 용량 예상
  const stateNotes = [];
  if (finished && q.warningMsg) stateNotes.push(q.warningMsg);
  if (finished && q.outputAccessMsg) stateNotes.push(q.outputAccessMsg);
  noteSlot.className = 'card-note';
  if (stateNotes.length) {
    noteSlot.textContent = stateNotes.join('\n');
    if (q.outputAccessMsg) {
      const openInputBtn = makeButton('btn', 'folder', '원본 폴더 열기');
      openInputBtn.hidden = false;
      openInputBtn.addEventListener('click', (event) => { if (event.detail > 1) return; void handleRevealInput(q); });
      noteSlot.append('\n', openInputBtn);
    }
    noteSlot.hidden = false;
  } else if (q.state === '대기' && (q.preFit?.warning || q.preFit?.infoNote)) {
    noteSlot.textContent = q.preFit.warning || q.preFit.infoNote;
    if (!q.preFit.warning) noteSlot.className = 'card-note info';
    noteSlot.hidden = false;
  } else {
    noteSlot.hidden = true;
  }

  // 실패: 무슨 일인지, 왜, 다음에 할 일. 내용이 그대로면 펼쳐 둔 상세 기록을 접지 않는다.
  errSlot.hidden = !q.errorInfo;
  if (q.shownError === q.errorInfo) return;
  q.shownError = q.errorInfo;
  errSlot.textContent = '';
  if (!q.errorInfo) return;
  errSlot.appendChild(make('div', 'err-title', q.errorInfo.title));
  if (q.errorInfo.lengths) renderTruncated(errSlot, q.errorInfo.lengths);
  for (const [head, text] of [['예상 원인', q.errorInfo.cause], ['할 일', q.errorInfo.next]]) {
    const p = make('p');
    p.append(make('b', '', head), text);
    errSlot.appendChild(p);
  }
  if (q.errorInfo.raw) {
    const details = make('details', 'err-details');
    details.append(make('summary', '', '상세 기록'), make('pre', '', q.errorInfo.raw));
    errSlot.appendChild(details);
  }
  const reportBtn = makeButton('btn', '', '문제 보내기');
  reportBtn.hidden = false;
  reportBtn.addEventListener('click', (event) => {
    if (event.detail > 1) return;
    void sendReport((message) => showSummary(message, 'warn'));
  });
  errSlot.appendChild(reportBtn);
}

async function handleRevealInput(q) {
  if (typeof ssak.revealInput !== 'function') return;
  const res = await ssak.revealInput(q.path);
  if (!res?.ok) {
    showSummary(res?.message || '원본 파일도 찾을 수 없어요. 파일 위치를 확인한 뒤 목록에서 정리해 주세요.', 'warn');
  }
}

async function handleRevealOutput(q) {
  if (!q.output) return;
  q.outputAccessMsg = '';
  renderItem(q);
  try {
    const res = await ssak.reveal(q.output);
    if (res?.ok) return;
    q.outputAccessMsg = res?.message || '결과 파일을 찾을 수 없어요. 이동하거나 삭제했는지 확인해 주세요.';
  } catch {
    q.outputAccessMsg = '결과 파일에 접근하지 못했어요. 폴더 권한이나 외장 드라이브 연결을 확인해 주세요.';
  }
  renderItem(q);
  q.el.scrollIntoView({ block: 'nearest' });
}

async function retryTerminalItem(q) {
  if (running || !TERMINAL_STATES.has(q.state)) return;
  q.state = '대기';
  q.pct = 0;
  q.stage = '';
  q.stageMsg = '';
  q.analysisStopped = false;
  q.outMsg = '';
  q.outSize = 0;
  q.warningMsg = '';
  q.errorInfo = null;
  q.output = null;
  q.outputAccessMsg = '';
  q.updatedAt = Date.now();
  if (q.info && !q.info.error) {
    q.preFit = await computeFitForItem(getSelectedPreset(), q.info);
  }
  renderItem(q);
  persistQueue();
  await runBatch([q]);
}

// 영상 분석은 몇 개씩만 돌린다. 압축이 기다리는 영상은 줄 맨 앞으로 온다.
const ANALYSIS_LIMIT = 4;
const analysisWaiting = []; // { q, resolve }
let analysisActive = 0;

function analyze(q, { first = false } = {}) {
  if (!q.analysis) {
    q.analysis = new Promise((resolve) => { analysisWaiting.push({ q, resolve }); });
  }
  if (first) {
    const at = analysisWaiting.findIndex((job) => job.q === q);
    if (at > 0) analysisWaiting.unshift(...analysisWaiting.splice(at, 1));
  }
  const result = q.analysis;
  pumpAnalysis();
  return result;
}

function pumpAnalysis() {
  while (analysisActive < ANALYSIS_LIMIT && analysisWaiting.length) {
    const { q, resolve } = analysisWaiting.shift();
    analysisActive++;
    void probeItem(q).catch(() => false).then((ok) => {
      analysisActive--;
      q.analysis = null;
      resolve(ok);
      pumpAnalysis();
    });
  }
}

// 기다리던 분석은 빼고, 이미 도는 분석은 멈춘다. 중단한 영상은 '대기'로 남긴다.
function dropAnalysis(items) {
  const dropped = new Set(items);
  for (let i = analysisWaiting.length - 1; i >= 0; i--) {
    if (!dropped.has(analysisWaiting[i].q)) continue;
    const [{ q, resolve }] = analysisWaiting.splice(i, 1);
    q.analysis = null;
    q.analysisStopped = true;
    resolve(false);
    renderItem(q);
  }
  for (const q of dropped) {
    if (!q.probing) continue;
    q.analysisStopped = true;
    void ssak.cancelProbe?.(q.path);
  }
}

// 분석이 하나 끝날 때마다 목록 전체를 다시 계산하지 않도록 모은다.
let preWarnTimer = null;
function schedulePreWarnings() {
  preWarnTimer ??= setTimeout(() => {
    preWarnTimer = null;
    void updatePreWarnings();
  }, 200);
}

async function probeItem(q) {
  q.probing = true;
  q.analysisStopped = false;
  q.info = null;
  q.errorInfo = null;
  if (q.state === '실패') q.state = '대기';
  renderItem(q);

  try {
    const info = await ssak.probe(q.path);
    q.info = info;
    q.errorInfo = null;
    q.preFit = await computeFitForItem(getSelectedPreset(), info);
    q.restored = false;
    renderItem(q);
    schedulePersist();
    schedulePreWarnings();
    return true;
  } catch (err) {
    if (cancelRequested || q.analysisStopped) {
      q.outMsg = '';
      q.errorInfo = null;
      if (q.state === '진행' || q.state === '재시도') q.state = '대기';
    } else {
      q.info = { error: true };
      q.state = '실패';
      q.errorInfo = formatErrorDetails(err?.message || err, true, err?.code || '', q.path);
    }
    q.updatedAt = Date.now();
    renderItem(q);
    schedulePersist();
    updateControls();
    return false;
  } finally {
    q.probing = false;
  }
}

async function retrySingleItem(q) {
  if (running) return;
  // Re-probe first if previous failure happened during probe (Minor 8)
  if (!q.info || q.info.error) {
    const ok = await analyze(q, { first: true });
    if (!ok || !queue.includes(q)) return;
  }
  await runBatch([q]);
}

function addFiles(paths) {
  if (!Array.isArray(paths) || !paths.length) return;
  summaryBanner.hidden = true;
  const added = [];
  for (const p of paths) {
    if (!p || queue.some((q) => q.path === p)) continue;
    const item = { path: p, state: '대기', info: null, pct: 0, stage: '', output: null, outMsg: '', outSize: 0, warningMsg: '', errorInfo: null, preFit: null, outputAccessMsg: '', restored: false, analysisStopped: false, presetKey: presetKey || null, updatedAt: Date.now() };
    queue.push(item);
    added.push(item);
    renderItem(item);
  }
  updateControls();
  if (added.length) schedulePersist();
  for (const q of added) void analyze(q);
}

function resetItemForNewPath(q, newPath) {
  q.path = newPath;
  q.state = '대기';
  q.info = null;
  q.pct = 0;
  q.stage = '';
  q.stageMsg = '';
  q.outMsg = '';
  q.outSize = 0;
  q.warningMsg = '';
  q.errorInfo = null;
  q.preFit = null;
  q.output = null;
  q.outputAccessMsg = '';
  q.restored = false;
  q.analysisStopped = false;
  q.shownError = undefined;
  q.updatedAt = Date.now();
  const fileName = fileNameOf(q);
  if (q.el) {
    q.el.dataset.path = newPath;
    q.el.setAttribute('aria-label', fileName);
  }
  if (q.refs) {
    if (q.refs.fname) q.refs.fname.title = newPath;
    const [stem, tail] = splitFileName(fileName);
    if (q.refs.stem) setText(q.refs.stem, stem);
    if (q.refs.tail) setText(q.refs.tail, tail);
    q.refs.kindText = (fileName.match(/\.([^.]{1,5})$/)?.[1] || '영상').toUpperCase();
    if (q.refs.bar) q.refs.bar.setAttribute('aria-label', `${fileName} 압축 진행률`);
    if (q.refs.removeBtn) q.refs.removeBtn.setAttribute('aria-label', `${fileName} 목록에서 지우기`);
  }
  renderItem(q);
}

async function replaceMissingFiles(items) {
  if (running || pickFilesInFlight) return;
  const missing = (Array.isArray(items) ? items : queue.filter(isMissingSource))
    .filter((q) => queue.includes(q) && isMissingSource(q));
  if (!missing.length) return;
  pickFilesInFlight = true;
  let paths = [];
  try {
    paths = await ssak.selectFiles();
  } catch {
    paths = [];
  } finally {
    pickFilesInFlight = false;
  }
  if (!Array.isArray(paths) || !paths.length) return;
  summaryBanner.hidden = true;
  const extras = [];
  let cursor = 0;
  for (const q of missing) {
    if (cursor >= paths.length) break;
    const nextPath = paths[cursor++];
    if (!nextPath || queue.some((other) => other !== q && other.path === nextPath)) continue;
    resetItemForNewPath(q, nextPath);
    void analyze(q);
  }
  if (cursor < paths.length) extras.push(...paths.slice(cursor));
  if (extras.length) addFiles(extras);
  updateControls();
  persistQueue();
}

// 목록이 길어도 지금 압축하는 영상이 보이게 한다. 사용자가 다른 곳을 보고 있으면 끌고 가지 않는다.
let lastFollowed = null;
function isFollowing() {
  if (!lastFollowed?.isConnected) return true;
  const view = mainArea.getBoundingClientRect();
  const box = lastFollowed.getBoundingClientRect();
  return box.bottom >= view.top && box.top <= view.bottom;
}
function followCard(q, block) {
  if (!isFollowing()) return;
  q.el.scrollIntoView({ block });
  lastFollowed = q.el;
}

async function runBatch(targets) {
  if (running) return;
  const listToRun = targets || batchTargets();
  if (!listToRun.length) return;

  running = true;
  cancelRequested = false;
  summaryBanner.hidden = true;
  if (ssak.setBatchRunning) void ssak.setBatchRunning(true);
  updateControls();

  let doneCount = 0;
  let exceededCount = 0;
  let largerCount = 0;
  let failedCount = 0;
  let reviewCount = 0;
  let cancelled = false;
  let cleanupPending = false;
  let cleanupRan = false;
  lastFollowed = null;
  let totalInBytes = 0;
  let totalOutBytes = 0;

  for (const [index, q] of listToRun.entries()) {
    curQ = q;
    batchPosition = { index: index + 1, total: listToRun.length };
    renderStatus();
    if (cancelRequested) {
      cancelled = true;
      break;
    }
    if (!q.info || q.info.error) {
      const probed = await analyze(q, { first: true });
      if (cancelRequested) {
        cancelled = true;
        renderItem(q);
        persistQueue();
        break;
      }
      if (!probed) {
        failedCount++;
        continue;
      }
    }

    q.state = '진행';
    q.presetKey = presetKey;
    q.updatedAt = Date.now();
    q.pct = 0;
    q.stage = '';
    q.stageMsg = '';
    q.retryAttempt = 0;
    q.outMsg = '';
    q.outSize = 0;
    q.warningMsg = '';
    q.errorInfo = null;
    q.output = null;
    q.outputAccessMsg = '';
    renderItem(q);
    persistQueue();
    followCard(q, 'center');

    try {
      const r = await ssak.transcode({ input: q.path, presetKey });
      q.stageMsg = '';
      q.stage = '';

      // M5: Judge cancellation strictly by structured flags (never string matching)
      if (!r || r.ok === false) {
        if (r && (r.cancelled === true || r.code === 'ABORTED')) {
          q.state = '취소';
          q.outMsg = '압축이 중단되었어요';
          if (r.cleanupPending === true) cleanupPending = true;
          if (r.cleanupRan === true) cleanupRan = true;
          cancelled = true;
        } else {
          q.state = '실패';
          q.errorInfo = formatErrorDetails(r?.message || '압축에 실패했어요', false, r?.code || '', q.path, r?.phase || '');
          if (r?.expected > 0 && r?.actual > 0) q.errorInfo.lengths = { expected: r.expected, actual: r.actual };
          failedCount++;
        }
      } else {
        q.pct = 100;
        q.output = r.output;
        if (!q.info || q.info.error) {
          q.info = { size: r.inputSize || 0, duration: 0, bitrate: 0 };
        }
        const inSize = q.info?.size || r.inputSize || 0;
        if (inSize > 0) totalInBytes += inSize;
        if (r.outSize) totalOutBytes += r.outSize;

        q.outSize = r.outSize || 0;
        q.outMsg = r.retried ? '목표에 맞춰 더 줄였어요' : '원본 옆에 저장했어요';

        if (r.exceededTarget) {
          q.state = '용량 초과';
          q.warningMsg = r.warning || `목표 용량 초과 (실제 ${fmtMB(r.outSize)} / 목표 ${fmtMB(r.targetBytes)}) — 해상도나 영상 길이를 줄여 보세요.`;
          exceededCount++;
        } else if (r.largerThanInput) {
          q.state = '원본보다 큼';
          q.warningMsg = r.warning || '결과 파일이 원본보다 커졌어요. 원본 파일을 그대로 사용하시는 것을 권장합니다.';
          largerCount++;
        } else {
          q.state = '완료';
          doneCount++;
        }
        // 길이를 확신할 수 없을 때는 결과를 남기고 확인만 권한다.
        if (r.integrityWarning) {
          q.warningMsg = [q.warningMsg, r.integrityWarning].filter(Boolean).join(' ');
          reviewCount++;
        }
      }
    } catch (e) {
      q.stageMsg = '';
      q.stage = '';
      if (e && (e.cancelled === true || e.code === 'ABORTED')) {
        q.state = '취소';
        q.outMsg = '압축이 중단되었어요';
        if (e.cleanupPending === true) cleanupPending = true;
        if (e.cleanupRan === true) cleanupRan = true;
        cancelled = true;
      } else {
        q.state = '실패';
        q.errorInfo = formatErrorDetails(e?.message || e, false, e?.code || '', q.path, e?.phase || '');
        failedCount++;
      }
    }
    q.updatedAt = Date.now();
    renderItem(q);
    renderStatus();
    persistQueue();
    if (cancelled) break;
  }

  curQ = null;
  cancelRequested = false;
  running = false;
  batchPosition = null;
  if (ssak.setBatchRunning) void ssak.setBatchRunning(false);
  const watching = isFollowing();
  refreshAllCards();
  updateControls();
  persistQueue();

  const persistNotice = pendingPersistNotice;
  pendingPersistNotice = '';
  const showBatchSummary = (text, tone) => {
    if (persistNotice) {
      showSummary(`${text}\n${persistNotice}`, tone === 'err' ? 'err' : 'warn');
    } else {
      showSummary(text, tone);
    }
  };

  if (cancelled) {
    let text = '압축 작업을 중단했어요.';
    if (cleanupPending) text = '압축 작업을 중단했어요. 임시 파일 일부를 바로 정리하지 못해 앱을 다시 켤 때 다시 정리합니다.';
    else if (cleanupRan) text = '압축 작업을 중단하고 임시 파일을 정리했어요.';
    showBatchSummary(text, 'warn');
  } else if (doneCount > 0 && failedCount === 0 && exceededCount === 0 && largerCount === 0) {
    const ratio = totalInBytes > 0 ? Math.max(0, Math.round((1 - totalOutBytes / totalInBytes) * 100)) : 0;
    const sizeSummary = totalInBytes > 0 ? `. 모두 합쳐 ${fmtMB(totalInBytes)} → ${fmtMB(totalOutBytes)}, ${ratio}% 줄었어요` : '';
    const reviewTxt = reviewCount ? `\n${reviewCount}개는 카드의 안내를 읽고 결과를 한 번 재생해 확인해 주세요.` : '';
    showBatchSummary(`${doneCount}개 파일 압축을 완료했어요${sizeSummary}${reviewTxt}`, reviewCount ? 'warn' : 'ok');
  } else if (doneCount + exceededCount + largerCount > 0) {
    const parts = [];
    if (doneCount) parts.push(`완료 ${doneCount}개`);
    if (exceededCount) parts.push(`목표 용량 초과 ${exceededCount}개`);
    if (largerCount) parts.push(`원본보다 큼 ${largerCount}개`);
    if (failedCount) parts.push(`실패 ${failedCount}개`);
    if (reviewCount) parts.push(`재생 확인 필요 ${reviewCount}개`);
    showBatchSummary(`압축을 마쳤어요. ${parts.join(' · ')}`, exceededCount || largerCount || failedCount || reviewCount ? 'warn' : 'ok');
  } else if (failedCount > 0) {
    showBatchSummary(`${failedCount}개 파일 압축에 실패했어요. 각 카드의 원인과 권장 조치를 확인해 주세요.`, 'err');
  } else if (persistNotice) {
    showSummary(persistNotice, 'warn');
  }
  // 넣기와 고르기가 다시 펼쳐지고 알림이 떠도 방금 끝난 결과부터 보이게 한다.
  if (watching) listToRun[0].el?.scrollIntoView({ block: 'start' });
  // 끝나면 중단 확인창은 뜻이 없어진다.
  closeConfirmModal(false);
  if (!openLayers.length && !canFocus(document.activeElement)) {
    const firstResult = listToRun[0].refs?.revealBtn;
    if (canFocus(firstResult)) firstResult.focus();
    else focusFallback();
  }
  if (pendingUpdate) displayUpdateResult(pendingUpdate);
}

function applyUpdatePrefs(prefs) {
  if (!prefs || typeof prefs !== 'object') return;
  updatePrefsState = {
    auto_check_enabled: prefs.auto_check_enabled !== false,
    snooze_until: typeof prefs.snooze_until === 'number' ? prefs.snooze_until : null,
    skipped_version: typeof prefs.skipped_version === 'string' ? prefs.skipped_version : null,
  };
  if (autoUpdateCheck) autoUpdateCheck.checked = updatePrefsState.auto_check_enabled;
}

function showUpdateStatus(text, tone = 'ok') {
  updateStatus.className = `notice ${tone}`;
  updateStatusIcon.setAttribute('href', toneIcon(tone));
  updateStatusText.textContent = text;
  updateStatus.hidden = false;
}

// 새 버전은 대화상자로, 그 밖의 결과는 설정 안에 한 줄로 보여 준다.
function displayUpdateResult(res) {
  if (!res) return;
  if (running) {
    pendingUpdate = res;
    return;
  }
  pendingUpdate = null;
  if (res.prefs) applyUpdatePrefs(res.prefs);
  latestReleaseUrl = res.releaseUrl || RELEASES_URL;
  currentUpdateLatestVersion = res.latestVersion || res.latest || '';
  const kind = res.kind || (res.status === 'update-available' ? 'new_version' : res.status === 'up-to-date' ? 'uptodate' : 'error');
  const isUrgent = kind === 'force_update' || kind === 'killswitch' || (kind === 'manual_update' && Boolean(res.required));
  const text = res.notice || res.message || '업데이트 정보를 확인할 수 없습니다.';
  if (!isUrgent && kind !== 'new_version' && kind !== 'manual_update') {
    showUpdateStatus(text, kind === 'uptodate' ? 'ok' : 'warn');
    return;
  }
  updateStatus.hidden = true;
  updateTitle.textContent = isUrgent ? '새 버전으로 바꿔 주세요' : '새 버전이 나왔어요';
  updateText.textContent = text;
  if (!updateBusy) setUpdateMode(res.inAppUpdate && kind === 'new_version' ? 'inapp' : 'page');
  const canPostpone = !isUrgent && Boolean(currentUpdateLatestVersion);
  snoozeUpdateBtn.hidden = !canPostpone;
  skipUpdateBtn.hidden = !canPostpone;
  if (updateBar.hidden) openLayer(updateBar, downloadUpdateBtn, closeUpdate);
}

function closeUpdate() {
  closeLayer(updateBar);
}
closeUpdateBar.addEventListener('click', closeUpdate);

async function handleCheckUpdate() {
  if (!ssak.checkUpdate) return;
  updateBtn.setAttribute('aria-disabled', 'true');
  updateBtnLabel.textContent = '확인 중';
  updateStatus.hidden = true;
  try {
    displayUpdateResult(await ssak.checkUpdate({ manual: true }));
  } catch {
    showUpdateStatus('업데이트 확인 중 문제가 생겼어요. 인터넷 연결을 확인한 뒤 다시 시도해 주세요.', 'warn');
  } finally {
    updateBtn.setAttribute('aria-disabled', 'false');
    updateBtnLabel.textContent = '지금 확인';
  }
}

function restorePersistedJobs(items) {
  if (!Array.isArray(items) || !items.length) return;
  for (const raw of items) {
    if (!raw || typeof raw.path !== 'string' || !raw.path) continue;
    if (queue.some((q) => q.path === raw.path)) continue;
    const item = {
      path: raw.path,
      state: raw.state || '대기',
      info: raw.info || null,
      pct: raw.pct || 0,
      output: raw.output || null,
      outMsg: raw.outMsg || '',
      outSize: raw.outSize || 0,
      warningMsg: raw.warningMsg || '',
      errorInfo: raw.errorInfo || null,
      preFit: null,
      outputAccessMsg: '',
      restored: true,
      presetKey: raw.presetKey || null,
      updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
      probing: false,
      stage: '',
      analysisStopped: false,
    };
    queue.push(item);
    renderItem(item);
  }
}

function renderPresetTiles() {
  presetTiles.textContent = '';
  for (const p of presetsData) {
    const tile = make('label', 'tile');
    const input = make('input');
    input.type = 'radio';
    input.name = 'preset';
    input.value = p.key;
    input.checked = p.key === presetKey;
    input.addEventListener('change', () => {
      if (running || !input.checked) return;
      presetKey = p.key;
      saveSelectedPreset();
      setText(presetHint, p.description || '');
      updateControls();
      void updatePreWarnings();
    });
    tile.append(input, make('small', '', p.place || p.label), make('b', '', p.value || ''));
    presetTiles.appendChild(tile);
  }
  setText(presetHint, getSelectedPreset()?.description || '');
}

async function init() {
  try {
    const { presets, encoder, encoderDetecting, ready, appVersion, settings, persistedJobs, updatePrefs } = await ssak.presets();
    if (appVersion) verPill.textContent = 'v' + appVersion;
    applyUpdatePrefs(updatePrefs);

    presetsData = ready ? (presets || []) : [];
    const savedKey = settings?.presetKey;
    presetKey = presetsData.some((preset) => preset.key === savedKey) ? savedKey : presetsData[0]?.key || '';
    renderPresetTiles();

    restorePersistedJobs(persistedJobs);

    if (!ready) {
      encInfo.textContent = '압축에 필요한 파일이 없어요';
      showSummary('압축에 필요한 파일(ffmpeg, ffprobe)을 찾지 못했어요. 프로그램을 다시 설치해 주세요.', 'err');
      updateControls();
      return;
    }

    encInfo.textContent = encoder
      ? encoder
      : (encoderDetecting ? '이 컴퓨터에 맞는 장치를 찾고 있어요' : '자동');
    updateControls();
  } catch (err) {
    encInfo.textContent = '확인하지 못했어요';
    showSummary(`프로그램을 준비하지 못했어요. 설치 경로와 실행 권한을 확인해 주세요. (${err?.message || err})`, 'err');
    updateControls();
  }
}

// ---------- Events ----------

let pickFilesInFlight = false;
async function pickFiles() {
  if (running || pickFilesInFlight) return;
  pickFilesInFlight = true;
  try {
    const paths = await ssak.selectFiles();
    addFiles(paths);
  } finally {
    pickFilesInFlight = false;
  }
}

drop.addEventListener('click', () => { void pickFiles(); });
drop.addEventListener('keydown', (e) => {
  if (running) return;
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    void pickFiles();
  }
});

// 창 어디에 놓아도 받는다. 놓을 수 있다는 것은 넣기 칸의 색으로 알린다.
const canDrop = () => !running && !openLayers.length;
document.addEventListener('dragover', (e) => {
  e.preventDefault();
  const accept = canDrop() && [...(e.dataTransfer?.types || [])].includes('Files');
  if (accept) drop.classList.add('over');
  else if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
});
document.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) drop.classList.remove('over');
});
document.addEventListener('drop', (e) => {
  e.preventDefault();
  drop.classList.remove('over');
  if (!canDrop()) return;
  const files = [...(e.dataTransfer?.files || [])]
    .map((f) => { try { return ssak.pathForFile(f); } catch { return null; } })
    .filter(Boolean);
  if (!files.length) return;
  if (typeof ssak.registerInputs === 'function') {
    void ssak.registerInputs(files).then((registered) => {
      addFiles(registered);
      const refused = files.length - registered.length;
      if (refused > 0) showSummary(`${refused}개는 열 수 있는 동영상이 아니라서 넣지 않았어요.`, 'warn');
    }).catch(() => {});
  } else {
    addFiles(files);
  }
});

function notifySettingsSaveFailure() {
  showPersistenceNotice('선택한 용도를 저장하지 못했어요. 앱 데이터 폴더에 쓸 수 있는지 확인해 주세요. 앱을 다시 켜면 이전 용도로 돌아갈 수 있어요.');
}

async function saveSelectedPreset() {
  if (typeof ssak.saveSettings !== 'function') return;
  try {
    const result = await ssak.saveSettings({ presetKey });
    if (result && result.ok === false) notifySettingsSaveFailure();
  } catch {
    notifySettingsSaveFailure();
  }
}

go.addEventListener('click', () => {
  if (primaryAction === 'replace') void replaceMissingFiles();
  else void runBatch();
});

cancelBtn.addEventListener('click', async () => {
  if (!running) return;
  const ok = await openConfirmModal({
    title: '진행 중인 압축을 중단할까요?',
    desc: '현재 압축 중인 파일을 중단하며, 미완성 임시 파일은 자동으로 정리됩니다. 아직 시작하지 않은 영상은 대기 상태로 남아 나중에 다시 시작할 수 있어요.',
    stayLabel: '계속 압축하기',
    confirmLabel: '압축 중단하기',
  });
  if (ok && running) {
    cancelRequested = true;
    dropAnalysis(queue);
    void ssak.cancel();
  }
});

clearBtn.addEventListener('click', async () => {
  if (running || !queue.length) return;
  const ok = await openConfirmModal({
    title: '목록을 비울까요?',
    desc: `영상 ${queue.length}개를 목록에서 지웁니다.\n원본과 저장한 파일은 그대로 남습니다.`,
    stayLabel: '취소',
    confirmLabel: '목록에서 지우기',
  });
  if (!ok || running) return;
  dropAnalysis(queue);
  queue = [];
  list.textContent = '';
  summaryBanner.hidden = true;
  persistQueue();
  updateControls();
  drop.focus();
});

updateBtn.addEventListener('click', () => {
  if (updateBtn.getAttribute('aria-disabled') !== 'true') void handleCheckUpdate();
});
async function runInAppUpdate() {
  updateBusy = true;
  downloadUpdateBtn.disabled = true;
  updateText.textContent = '새 버전을 받는 중이에요… 0%';
  let res;
  try {
    res = updateMode === 'reinstall' ? await ssak.updateReinstall() : await ssak.updateNow(currentUpdateLatestVersion);
  } catch {
    res = { ok: false, message: '업데이트를 마치지 못했어요. 다운로드 페이지에서 받아 주세요.', fallback: true };
  }
  updateBusy = false;
  downloadUpdateBtn.disabled = false;
  if (res && res.ok) {
    updateText.textContent = '설치 프로그램을 시작했어요. 앱이 잠시 꺼졌다가 새 버전으로 다시 켜져요.';
    return;
  }
  updateText.textContent = (res && res.message) || '업데이트를 마치지 못했어요.';
  if (res && res.fallback) {
    updateText.textContent += '\n아래 단추로 다운로드 페이지에서 받을 수 있어요.';
    setUpdateMode('page');
  } else if (res && res.canReinstall) {
    setUpdateMode('reinstall');
  }
}
if (typeof ssak.onUpdateProgress === 'function') {
  ssak.onUpdateProgress((p) => {
    if (updateBusy && p && Number.isFinite(p.percent)) updateText.textContent = `새 버전을 받는 중이에요… ${p.percent}%`;
  });
}
if (typeof ssak.onUpdateOutcome === 'function') {
  ssak.onUpdateOutcome((outcome) => {
    if (!outcome) return;
    if (outcome.kind === 'done') {
      // 설정 창은 닫혀 있으므로 첫 화면 알림으로 보여 준다.
      showSummary(`업데이트했어요. 지금 v${outcome.version} 이에요.`, 'ok');
    } else if (outcome.kind === 'unfinished') {
      setUpdateMode(outcome.canReinstall ? 'reinstall' : 'page');
      updateTitle.textContent = '지난 업데이트를 마치지 못했어요';
      updateText.textContent = outcome.canReinstall
        ? '받아 둔 설치 파일로 다시 설치할 수 있어요. 다시 설치하기를 눌러 주세요.'
        : '다운로드 페이지에서 새 버전을 받아 설치해 주세요.';
      snoozeUpdateBtn.hidden = true;
      skipUpdateBtn.hidden = true;
      if (updateBar.hidden) openLayer(updateBar, downloadUpdateBtn, closeUpdate);
    }
  });
}
downloadUpdateBtn.addEventListener('click', (event) => {
  if (event.detail > 1 || updateBusy) return;
  if (updateMode === 'page') ssak.openExternal(latestReleaseUrl);
  else void runInAppUpdate();
});
openReleaseBtn.addEventListener('click', (event) => { if (event.detail > 1) return; ssak.openExternal(latestReleaseUrl); });

if (autoUpdateCheck) {
  autoUpdateCheck.addEventListener('change', async () => {
    const wanted = autoUpdateCheck.checked;
    autoUpdateCheck.disabled = true;
    try {
      const prefs = await ssak.setUpdateAutoCheck(wanted);
      applyUpdatePrefs(prefs);
    } catch {
      autoUpdateCheck.checked = !wanted;
      showSummary('업데이트 확인 설정을 저장하지 못했어요. 잠시 후 다시 시도해 주세요.', 'warn');
    } finally {
      autoUpdateCheck.disabled = false;
    }
  });
}

snoozeUpdateBtn.addEventListener('click', async () => {
  try {
    const prefs = await ssak.snoozeUpdateAlerts();
    applyUpdatePrefs(prefs);
    closeUpdate();
    showSummary('일반 업데이트 알림을 7일 동안 보지 않습니다. 수동 확인은 언제든 가능해요.', 'ok');
  } catch {
    showSummary('알림 보류 설정을 저장하지 못했어요.', 'warn');
  }
});

skipUpdateBtn.addEventListener('click', async () => {
  if (!currentUpdateLatestVersion) return;
  try {
    const prefs = await ssak.skipUpdateVersion(currentUpdateLatestVersion);
    applyUpdatePrefs(prefs);
    closeUpdate();
    showSummary(`이 버전(v${currentUpdateLatestVersion})의 일반 업데이트 알림을 건너뜁니다. 더 새 버전이 나오면 다시 알려드려요.`, 'ok');
  } catch {
    showSummary('버전 건너뛰기 설정을 저장하지 못했어요.', 'warn');
  }
});

if (typeof ssak.onUpdateCheckResult === 'function') {
  ssak.onUpdateCheckResult((res) => {
    if (res?.show) displayUpdateResult(res);
  });
}

function openAd(event) {
  if (event?.detail > 1) return;
  ssak.openExternal(adUrl);
}
adbar.addEventListener('click', openAd);
adbar.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    openAd();
  }
});

ssak.onProgress((p) => {
  if (!curQ) return;
  const stage = p?.stage || 'primary';
  const ratioPct = Number.isFinite(p?.ratio) ? Math.round(Math.max(0, Math.min(1, p.ratio)) * 100) : null;
  if (stage === 'retry') {
    const stateChanged = curQ.state !== '재시도';
    curQ.state = '재시도';
    curQ.stage = 'retry';
    curQ.retryAttempt = Number.isInteger(p?.attempt) && p.attempt >= 2 ? p.attempt : (curQ.retryAttempt || 2);
    curQ.stageMsg = p.message || curQ.stageMsg || '목표에 맞춰 더 줄이고 있어요';
    curQ.pct = ratioPct;
    if (stateChanged) persistQueue();
  } else if (stage === 'measure' || stage === 'unknown') {
    curQ.state = '진행';
    curQ.stage = stage;
    curQ.stageMsg = p.message || (stage === 'measure' ? '영상 길이를 재고 있어요' : '영상 길이를 알 수 없어 진행률 없이 압축해요');
    curQ.pct = null;
  } else if (stage === 'verify' || stage === 'save') {
    curQ.state = '진행';
    curQ.stage = stage;
    curQ.stageMsg = p.message || (stage === 'verify' ? '결과를 확인하고 있어요' : '결과를 저장하고 있어요');
    curQ.pct = ratioPct;
  } else {
    curQ.stage = 'primary';
    curQ.stageMsg = '';
    curQ.pct = ratioPct;
  }
  renderItem(curQ);
});

if (typeof ssak.onEncoderReady === 'function') {
  ssak.onEncoderReady((enc) => {
    if (enc) encInfo.textContent = enc;
  });
}

init();
