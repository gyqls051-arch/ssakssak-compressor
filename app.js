'use strict';

const $ = (s) => document.querySelector(s);
const drop = $('#drop');
const dropTitle = $('#dropTitle');
const dropHint = $('#dropHint');
const presetSel = $('#preset');
const go = $('#go');
const cancelBtn = $('#cancelBtn');
const clearBtn = $('#clearBtn');
const list = $('#list');
const encInfo = $('#encInfo');
const verPill = $('#verPill');
const updateBtn = $('#updateBtn');
const updateBar = $('#updateBar');
const updateText = $('#updateText');
const updateRetryBtn = $('#updateRetryBtn');
const openReleaseBtn = $('#openReleaseBtn');
const snoozeUpdateBtn = $('#snoozeUpdateBtn');
const skipUpdateBtn = $('#skipUpdateBtn');
const closeUpdateBar = $('#closeUpdateBar');
const autoUpdateCheck = $('#autoUpdateCheck');
const summaryBanner = $('#summaryBanner');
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
let queue = [];
let running = false;
let curQ = null;
let adUrl = DEFAULT_AD_URL;
let latestReleaseUrl = RELEASES_URL;
let modalResolve = null;
let lastFocusedBeforeModal = null;
let fitReqSeq = 0;
let updatePrefsState = { auto_check_enabled: true, snooze_until: null, skipped_version: null };
let currentUpdateLatestVersion = '';
let cancelRequested = false;
const cancelledAnalysisPaths = new Set();
let lastPersistNotice = { key: '', at: 0 };
let pendingPersistNotice = '';

const TERMINAL_STATES = new Set(['완료', '용량 초과', '원본보다 큼']);

function serializeQueue() {
  const now = Date.now();
  return queue.map((q) => ({
    path: q.path,
    state: q.state,
    info: q.info,
    pct: q.pct || 0,
    output: q.output || null,
    outMsg: q.outMsg || '',
    warningMsg: q.warningMsg || '',
    errorInfo: q.errorInfo || null,
    presetKey: q.presetKey || presetSel.value || null,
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

function persistQueue() {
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
  return presetsData.find((p) => p.key === presetSel.value) || null;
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

function formatErrorDetails(rawMessage, isProbe = false, errorCode = '', filePath = '') {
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
      title: '영상 길이 또는 비트레이트를 확인하지 못했어요',
      cause: '원본 파일 메타데이터가 누락되었거나 손상된 영상일 수 있습니다.',
      next: '유튜브 1080p 또는 웹 미리보기 720p 프리셋으로 시도해 보세요.',
      raw,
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
  if (low.includes('permission denied') || low.includes('eacces') || low.includes('eperm') || low.includes('시스템 폴더')) {
    return {
      title: '출력 폴더에 저장할 권한이 없어요',
      cause: '읽기 전용 폴더이거나 보호된 시스템 경로입니다.',
      next: '문서·바탕화면 등 쓰기 가능한 폴더로 원본을 옮긴 뒤 다시 시도해 주세요.',
      raw,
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

function openConfirmModal({ title, desc, stayLabel, confirmLabel }) {
  return new Promise((resolve) => {
    lastFocusedBeforeModal = document.activeElement;
    modalTitle.textContent = title;
    modalDesc.textContent = desc;
    modalStayBtn.textContent = stayLabel;
    modalConfirmBtn.textContent = confirmLabel;
    modalResolve = resolve;
    confirmModal.hidden = false;
    modalStayBtn.focus();
  });
}

function closeConfirmModal(confirmed) {
  if (confirmModal.hidden) return;
  confirmModal.hidden = true;
  const resolve = modalResolve;
  modalResolve = null;
  const target = lastFocusedBeforeModal;
  lastFocusedBeforeModal = null;
  if (resolve) resolve(confirmed);

  // Restore focus to a live, enabled element (Minor 11)
  if (target && target.isConnected && !target.disabled && !target.hidden && target.getAttribute?.('aria-disabled') !== 'true') {
    target.focus();
  } else if (!go.disabled) {
    go.focus();
  } else if (!presetSel.disabled) {
    presetSel.focus();
  } else if (drop.getAttribute('aria-disabled') !== 'true') {
    drop.focus();
  }
}

modalStayBtn.addEventListener('click', () => closeConfirmModal(false));
modalConfirmBtn.addEventListener('click', () => closeConfirmModal(true));
confirmModal.addEventListener('click', (e) => {
  if (e.target === confirmModal) closeConfirmModal(false);
});
document.addEventListener('keydown', (e) => {
  if (confirmModal.hidden) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    closeConfirmModal(false);
  } else if (e.key === 'Tab') {
    const focusables = [modalStayBtn, modalConfirmBtn];
    const idx = focusables.indexOf(document.activeElement);
    e.preventDefault();
    const nextIdx = e.shiftKey ? (idx <= 0 ? focusables.length - 1 : idx - 1) : (idx + 1) % focusables.length;
    focusables[nextIdx].focus();
  }
});

function updateControls() {
  const runnable = queue.some((q) => !TERMINAL_STATES.has(q.state));
  go.disabled = !queue.length || !runnable || running || !presetsData.length;
  go.textContent = running ? '압축 진행 중…' : '압축 시작';
  cancelBtn.disabled = !running;
  presetSel.disabled = running;
  clearBtn.hidden = !queue.length || running;
  drop.setAttribute('aria-disabled', String(running));
  drop.tabIndex = running ? -1 : 0;

  if (queue.length) {
    drop.classList.add('compact');
    dropTitle.textContent = '동영상 파일 더 추가하기';
    dropHint.textContent = `현재 ${queue.length}개 파일이 목록에 있어요 — 끌어다 놓거나 클릭하세요`;
  } else {
    drop.classList.remove('compact');
    dropTitle.textContent = '동영상 파일을 여기에 놓거나 클릭해 선택하세요';
    dropHint.textContent = 'MP4 · MKV · MOV · AVI · WEBM — 여러 개를 한꺼번에 압축할 수 있어요';
  }
  void updatePreWarnings();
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

function showSummary(text, tone = 'ok') {
  summaryBanner.className = 'notice-bar ' + tone;
  summaryText.textContent = text;
  summaryBanner.hidden = false;
}

closeSummaryBtn.addEventListener('click', () => { summaryBanner.hidden = true; });
closeUpdateBar.addEventListener('click', () => { updateBar.hidden = true; });

function makeCardElement(q) {
  const el = document.createElement('article');
  el.className = 'card';
  el.dataset.path = q.path;

  const frow = document.createElement('div');
  frow.className = 'frow';

  const grow = document.createElement('div');
  grow.className = 'grow';

  const fname = document.createElement('div');
  fname.className = 'fname';

  const fmeta = document.createElement('div');
  fmeta.className = 'fmeta';

  const bar = document.createElement('div');
  bar.className = 'bar';
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', '100');
  bar.setAttribute('aria-valuenow', '0');
  const barFill = document.createElement('i');
  bar.appendChild(barFill);

  grow.append(fname, fmeta, bar);

  const actions = document.createElement('div');
  actions.className = 'card-actions';

  const badge = document.createElement('span');
  badge.className = 'badge';

  const actionBtn = document.createElement('button');
  actionBtn.type = 'button';
  actionBtn.className = 'btn-chip';
  actionBtn.hidden = true;

  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.className = 'btn-chip';
  retryBtn.hidden = true;

  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'icon-btn';
  removeBtn.setAttribute('aria-label', '목록에서 제거');
  removeBtn.title = '목록에서 제거';
  removeBtn.innerHTML = '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
  removeBtn.addEventListener('click', () => {
    if (running) return;
    queue = queue.filter((item) => item !== q);
    el.remove();
    persistQueue();
    updateControls();
  });

  actions.append(badge, actionBtn, retryBtn, removeBtn);
  frow.append(grow, actions);

  const noteSlot = document.createElement('div');
  noteSlot.className = 'card-note warn';
  noteSlot.hidden = true;

  const errSlot = document.createElement('div');
  errSlot.className = 'err-box';
  errSlot.hidden = true;

  el.append(frow, noteSlot, errSlot);

  q.el = el;
  q.refs = { fname, fmeta, bar, barFill, badge, actionBtn, retryBtn, removeBtn, noteSlot, errSlot };
  return el;
}

function renderItem(q) {
  if (!q.el) {
    list.appendChild(makeCardElement(q));
  }
  const { fname, fmeta, bar, barFill, badge, actionBtn, retryBtn, removeBtn, noteSlot, errSlot } = q.refs;
  const fileName = q.path.split(/[\\/]/).pop() || q.path;
  fname.textContent = fileName;
  fname.title = q.path;
  bar.setAttribute('aria-label', `${fileName} 압축 진행률`);

  const isWarnState = q.state === '용량 초과' || q.state === '원본보다 큼';
  q.el.className = 'card' + (q.state === '실패' || q.state === '중단됨' ? ' state-err' : (isWarnState || (q.preFit && !q.preFit.feasible && q.state === '대기')) ? ' state-warn' : '');

  // Meta text
  fmeta.textContent = '';
  if (!q.info) {
    const txt = document.createElement('span');
    if (q.restored) {
      txt.textContent = '재시작 전 파일 — 다시 압축하면 정보를 확인해요';
      fmeta.appendChild(txt);
    } else {
      const sp = document.createElement('span');
      sp.className = 'spinner';
      sp.setAttribute('aria-hidden', 'true');
      txt.textContent = '파일 정보 분석 중…';
      fmeta.append(sp, txt);
    }
  } else if (q.info.error) {
    fmeta.textContent = '영상 정보를 읽지 못했어요';
  } else {
    const baseMeta = `${fmtMB(q.info.size)} · ${fmtDur(q.info.duration)} · ${Math.round((q.info.bitrate || 0) / 1000).toLocaleString('ko-KR')}\u00a0kbps`;
    if (q.state === '진행' || q.state === '재시도') {
      const sp = document.createElement('span');
      sp.className = 'spinner';
      sp.setAttribute('aria-hidden', 'true');
      const txt = document.createElement('span');
      txt.textContent = q.stageMsg ? `${baseMeta} — ${q.stageMsg}` : `${baseMeta} — 압축 중 ${q.pct || 0}%`;
      fmeta.append(sp, txt);
    } else if (q.outMsg) {
      fmeta.textContent = `${baseMeta} → ${q.outMsg}`;
    } else {
      fmeta.textContent = baseMeta;
    }
  }

  // Progress bar
  const pct = Math.max(0, Math.min(100, q.pct || 0));
  barFill.style.width = pct + '%';
  bar.setAttribute('aria-valuenow', String(pct));
  bar.className = 'bar' + (q.state === '완료' ? ' done' : isWarnState ? ' warn' : q.state === '실패' || q.state === '중단됨' ? ' err' : '');

  // Badge
  badge.textContent = q.state === '진행' ? `${pct}%` : q.state;
  badge.className = 'badge' + (
    q.state === '완료' ? ' ok' :
    isWarnState ? ' warn' :
    q.state === '실패' || q.state === '취소' || q.state === '중단됨' ? ' err' :
    q.state === '진행' || q.state === '재시도' ? ' active' : ''
  );

  // Action button
  actionBtn.onclick = null;
  retryBtn.onclick = null;
  retryBtn.hidden = true;
  if (TERMINAL_STATES.has(q.state) && q.output) {
    actionBtn.textContent = '폴더에서 보기';
    actionBtn.hidden = false;
    actionBtn.disabled = false;
    actionBtn.onclick = () => { void handleRevealOutput(q); };
    if (!running) {
      retryBtn.textContent = '다시 압축';
      retryBtn.title = '현재 선택한 프리셋으로 이 파일을 다시 압축';
      retryBtn.hidden = false;
      retryBtn.disabled = false;
      retryBtn.onclick = () => { void retryTerminalItem(q); };
    }
  } else if ((q.state === '실패' || q.state === '취소' || q.state === '중단됨') && !running) {
    actionBtn.textContent = '다시 시도';
    actionBtn.hidden = false;
    actionBtn.disabled = false;
    actionBtn.onclick = () => { void retrySingleItem(q); };
  } else {
    actionBtn.hidden = true;
  }

  removeBtn.hidden = running;

  // Target-fit / post-conversion warning / already-under-target info note
  const stateNotes = [];
  if (TERMINAL_STATES.has(q.state) && q.warningMsg) stateNotes.push(q.warningMsg);
  if (TERMINAL_STATES.has(q.state) && q.outputAccessMsg) stateNotes.push(q.outputAccessMsg);
  if (stateNotes.length) {
    noteSlot.className = 'card-note warn';
    noteSlot.textContent = stateNotes.join('\n');
    if (TERMINAL_STATES.has(q.state) && q.outputAccessMsg) {
      const openInputBtn = document.createElement('button');
      openInputBtn.type = 'button';
      openInputBtn.className = 'btn-chip note-action';
      openInputBtn.textContent = '원본 폴더 열기';
      openInputBtn.addEventListener('click', () => { void handleRevealInput(q); });
      noteSlot.appendChild(document.createElement('br'));
      noteSlot.appendChild(openInputBtn);
    }
    noteSlot.hidden = false;
  } else if (q.state === '대기' && q.preFit && q.preFit.warning) {
    noteSlot.className = 'card-note warn';
    noteSlot.textContent = q.preFit.warning;
    noteSlot.hidden = false;
  } else if (q.state === '대기' && q.preFit && q.preFit.infoNote) {
    noteSlot.className = 'card-note info';
    noteSlot.textContent = q.preFit.infoNote;
    noteSlot.hidden = false;
  } else {
    noteSlot.hidden = true;
  }

  // Actionable error box
  if (q.errorInfo) {
    errSlot.textContent = '';
    const t = document.createElement('div');
    t.className = 'err-title';
    t.textContent = q.errorInfo.title;
    const c = document.createElement('div');
    c.className = 'err-cause';
    c.textContent = '예상 원인: ' + q.errorInfo.cause;
    const n = document.createElement('div');
    n.className = 'err-next';
    n.textContent = '권장 조치: ' + q.errorInfo.next;
    errSlot.append(t, c, n);

    if (q.errorInfo.raw) {
      const det = document.createElement('details');
      det.className = 'err-details';
      const sum = document.createElement('summary');
      sum.textContent = '기술 상세 로그 보기';
      const pre = document.createElement('pre');
      pre.textContent = q.errorInfo.raw;
      det.append(sum, pre);
      errSlot.appendChild(det);
    }
    errSlot.hidden = false;
  } else {
    errSlot.hidden = true;
  }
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
}

async function retryTerminalItem(q) {
  if (running || !TERMINAL_STATES.has(q.state)) return;
  q.state = '대기';
  q.pct = 0;
  q.stageMsg = '';
  q.outMsg = '';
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

async function probeItem(q) {
  q.probing = true;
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
    persistQueue();
    void updatePreWarnings();
    return true;
  } catch (err) {
    if (cancelRequested || cancelledAnalysisPaths.has(q.path)) {
      q.state = '취소';
      q.outMsg = '압축이 중단되었어요';
      q.errorInfo = null;
    } else {
      q.info = { error: true };
      q.state = '실패';
      q.errorInfo = formatErrorDetails(err?.message || err, true, err?.code || '', q.path);
    }
    q.updatedAt = Date.now();
    renderItem(q);
    persistQueue();
    updateControls();
    return false;
  } finally {
    q.probing = false;
    cancelledAnalysisPaths.delete(q.path);
  }
}

async function retrySingleItem(q) {
  if (running) return;
  // Re-probe first if previous failure happened during probe (Minor 8)
  if (!q.info || q.info.error) {
    const ok = await probeItem(q);
    if (!ok) return;
  }
  await runBatch([q]);
}

function addFiles(paths) {
  if (!Array.isArray(paths) || !paths.length) return;
  summaryBanner.hidden = true;
  const added = [];
  for (const p of paths) {
    if (!p || queue.some((q) => q.path === p)) continue;
    const item = { path: p, state: '대기', info: null, pct: 0, output: null, outMsg: '', warningMsg: '', errorInfo: null, preFit: null, outputAccessMsg: '', restored: false, presetKey: presetSel.value || null, updatedAt: Date.now() };
    queue.push(item);
    added.push(item);
    renderItem(item);
  }
  updateControls();
  if (added.length) persistQueue();

  for (const q of added) {
    if (!q.probing) {
      void probeItem(q);
    }
  }
}

function markBatchItemCancelled(q) {
  q.state = '취소';
  q.outMsg = '압축이 중단되었어요';
  q.stageMsg = '';
  q.errorInfo = null;
  q.updatedAt = Date.now();
}

async function runBatch(targets) {
  if (running) return;
  const listToRun = targets || queue.filter((q) => !TERMINAL_STATES.has(q.state));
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
  let totalInBytes = 0;
  let totalOutBytes = 0;

  for (const q of listToRun) {
    curQ = q;
    if (cancelRequested) {
      markBatchItemCancelled(q);
      cancelled = true;
      renderItem(q);
      persistQueue();
      break;
    }
    if (!q.info || q.info.error) {
      const probed = await probeItem(q);
      if (cancelRequested) {
        markBatchItemCancelled(q);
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
    q.presetKey = presetSel.value;
    q.updatedAt = Date.now();
    q.pct = 0;
    q.stageMsg = '';
    q.outMsg = '';
    q.warningMsg = '';
    q.errorInfo = null;
    q.output = null;
    q.outputAccessMsg = '';
    renderItem(q);
    persistQueue();

    try {
      const r = await ssak.transcode({ input: q.path, presetKey: presetSel.value });
      q.stageMsg = '';

      // M5: Judge cancellation strictly by structured flags (never string matching)
      if (!r || r.ok === false) {
        if (r && (r.cancelled === true || r.code === 'ABORTED')) {
          q.state = '취소';
          q.outMsg = '압축이 중단되었어요';
          cancelled = true;
        } else {
          q.state = '실패';
          q.errorInfo = formatErrorDetails(r?.message || '압축에 실패했어요', false, r?.code || '', q.path);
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

        const savedPct = inSize > 0 ? Math.round((1 - r.outSize / inSize) * 100) : null;
        const retryTxt = r.retried ? ' · 자동 재시도 적용' : '';

        if (r.exceededTarget) {
          q.state = '용량 초과';
          q.outMsg = `${fmtMB(r.outSize)} 저장됨${retryTxt}`;
          q.warningMsg = r.warning || `목표 용량 초과 (실제 ${fmtMB(r.outSize)} / 목표 ${fmtMB(r.targetBytes)}) — 해상도나 영상 길이를 줄여 보세요.`;
          exceededCount++;
        } else if (r.largerThanInput) {
          const growPct = inSize > 0 ? Math.max(1, Math.round((r.outSize / inSize - 1) * 100)) : null;
          const growTxt = growPct !== null ? ` (+${growPct}% 증가)` : '';
          q.state = '원본보다 큼';
          q.outMsg = `${fmtMB(r.outSize)} 저장됨${growTxt}${retryTxt}`;
          q.warningMsg = r.warning || '결과 파일이 원본보다 커졌어요. 원본 파일을 그대로 사용하시는 것을 권장합니다.';
          largerCount++;
        } else {
          const savedTxt = savedPct !== null && savedPct > 0 ? ` (${savedPct}% 절감)` : '';
          q.state = '완료';
          q.outMsg = `${fmtMB(r.outSize)} 저장됨${savedTxt}${retryTxt}`;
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
      if (e && (e.cancelled === true || e.code === 'ABORTED')) {
        q.state = '취소';
        q.outMsg = '압축이 중단되었어요';
        cancelled = true;
      } else {
        q.state = '실패';
        q.errorInfo = formatErrorDetails(e?.message || e, false, e?.code || '', q.path);
        failedCount++;
      }
    }
    q.updatedAt = Date.now();
    renderItem(q);
    persistQueue();
    if (cancelled) break;
  }

  curQ = null;
  cancelRequested = false;
  running = false;
  if (ssak.setBatchRunning) void ssak.setBatchRunning(false);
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
    showBatchSummary('압축 작업을 중단하고 임시 파일을 정리했어요.', 'warn');
  } else if (doneCount > 0 && failedCount === 0 && exceededCount === 0 && largerCount === 0) {
    const ratio = totalInBytes > 0 ? Math.max(0, Math.round((1 - totalOutBytes / totalInBytes) * 100)) : 0;
    const sizeSummary = totalInBytes > 0 ? ` — ${fmtMB(totalInBytes)} → ${fmtMB(totalOutBytes)} (${ratio}% 절감)` : '';
    const reviewTxt = reviewCount ? `\n${reviewCount}개는 카드의 안내를 읽고 결과를 한 번 재생해 확인해 주세요.` : '';
    showBatchSummary(`${doneCount}개 파일 압축을 완료했어요${sizeSummary}${reviewTxt}`, reviewCount ? 'warn' : 'ok');
  } else if (doneCount + exceededCount + largerCount > 0) {
    const parts = [];
    if (doneCount) parts.push(`완료 ${doneCount}개`);
    if (exceededCount) parts.push(`목표 용량 초과 ${exceededCount}개`);
    if (largerCount) parts.push(`원본보다 큼 ${largerCount}개`);
    if (failedCount) parts.push(`실패 ${failedCount}개`);
    if (reviewCount) parts.push(`재생 확인 필요 ${reviewCount}개`);
    showBatchSummary(`배치 압축 종료: ${parts.join(' · ')}`, exceededCount || largerCount || failedCount || reviewCount ? 'warn' : 'ok');
  } else if (failedCount > 0) {
    showBatchSummary(`${failedCount}개 파일 압축에 실패했어요. 각 카드의 원인과 권장 조치를 확인해 주세요.`, 'err');
  } else if (persistNotice) {
    showSummary(persistNotice, 'warn');
  }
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

function hideUpdateDecisionButtons() {
  snoozeUpdateBtn.hidden = true;
  skipUpdateBtn.hidden = true;
}

function displayUpdateResult(res) {
  if (!res) return;
  if (res.prefs) applyUpdatePrefs(res.prefs);
  latestReleaseUrl = res.releaseUrl || RELEASES_URL;
  currentUpdateLatestVersion = res.latestVersion || res.latest || '';
  const kind = res.kind || (res.status === 'update-available' ? 'new_version' : res.status === 'up-to-date' ? 'uptodate' : 'error');
  const isUrgent = kind === 'force_update' || kind === 'killswitch' || (kind === 'manual_update' && Boolean(res.required));
  const isNewVersion = kind === 'new_version' || kind === 'manual_update' || isUrgent;
  const isError = kind === 'error' || res.status === 'offline';

  updateBar.className = 'notice-bar ' + (isNewVersion || isError ? 'warn' : kind === 'uptodate' ? 'ok' : '');
  updateText.textContent = res.notice || res.message || '업데이트 정보를 확인할 수 없습니다.';
  updateRetryBtn.hidden = !isError;
  openReleaseBtn.hidden = !latestReleaseUrl;
  hideUpdateDecisionButtons();
  if ((kind === 'new_version' || kind === 'manual_update') && currentUpdateLatestVersion && !res.required) {
    snoozeUpdateBtn.hidden = false;
    skipUpdateBtn.hidden = false;
  }
  updateBar.hidden = false;
}

async function handleCheckUpdate() {
  if (!ssak.checkUpdate) return;
  updateBtn.disabled = true;
  updateRetryBtn.disabled = true;
  updateBar.className = 'notice-bar';
  updateText.textContent = '새 버전을 확인하는 중…';
  updateRetryBtn.hidden = true;
  openReleaseBtn.hidden = true;
  hideUpdateDecisionButtons();
  updateBar.hidden = false;

  try {
    const res = await ssak.checkUpdate({ manual: true });
    displayUpdateResult(res);
  } catch {
    updateBar.className = 'notice-bar warn';
    updateText.textContent = '업데이트 확인 중 문제가 생겼어요. 인터넷 연결을 확인한 뒤 다시 시도해 주세요.';
    updateRetryBtn.hidden = false;
    openReleaseBtn.hidden = false;
    hideUpdateDecisionButtons();
  } finally {
    updateBtn.disabled = false;
    updateRetryBtn.disabled = false;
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
      warningMsg: raw.warningMsg || '',
      errorInfo: raw.errorInfo || null,
      preFit: null,
      outputAccessMsg: '',
      restored: true,
      presetKey: raw.presetKey || null,
      updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
      probing: false,
    };
    queue.push(item);
    renderItem(item);
  }
}

async function init() {
  try {
    const { presets, encoder, encoderDetecting, ready, appVersion, settings, persistedJobs, updatePrefs } = await ssak.presets();
    if (appVersion) verPill.textContent = 'v' + appVersion;
    applyUpdatePrefs(updatePrefs);

    presetsData = ready ? (presets || []) : [];
    presetSel.textContent = '';
    for (const p of presetsData) {
      const o = document.createElement('option');
      o.value = p.key;
      o.textContent = `${p.label} — ${p.description}`;
      presetSel.appendChild(o);
    }
    if (settings?.presetKey && presetsData.some((preset) => preset.key === settings.presetKey)) {
      presetSel.value = settings.presetKey;
    }

    restorePersistedJobs(persistedJobs);

    if (!ready) {
      encInfo.textContent = 'ffmpeg/ffprobe 바이너리를 찾을 수 없어요 — 설치 파일을 다시 확인해 주세요';
      encInfo.className = 'enc-info err';
      updateControls();
      return;
    }

    encInfo.textContent = encoder
      ? '인코더: ' + encoder
      : (encoderDetecting ? '인코더: 탐지 중…' : '인코더: 자동');
    updateControls();
  } catch (err) {
    encInfo.textContent = '앱 초기화에 실패했어요 — 설치 경로 또는 실행 권한을 확인해 주세요';
    encInfo.className = 'enc-info err';
    showSummary(`초기화 오류: ${err?.message || err}`, 'err');
    updateControls();
  }
}

// ---------- Events ----------

async function pickFiles() {
  if (running) return;
  const paths = await ssak.selectFiles();
  addFiles(paths);
}

drop.addEventListener('click', () => { void pickFiles(); });
drop.addEventListener('keydown', (e) => {
  if (running) return;
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    void pickFiles();
  }
});

['dragover', 'dragenter'].forEach((ev) => {
  drop.addEventListener(ev, (e) => {
    e.preventDefault();
    if (!running) drop.classList.add('over');
  });
});
['dragleave', 'drop'].forEach((ev) => {
  drop.addEventListener(ev, (e) => {
    e.preventDefault();
    drop.classList.remove('over');
  });
});
drop.addEventListener('drop', (e) => {
  if (running) return;
  const fs = [...(e.dataTransfer?.files || [])]
    .map((f) => { try { return ssak.pathForFile(f); } catch { return null; } })
    .filter(Boolean);
  if (!fs.length) return;
  if (typeof ssak.registerInputs === 'function') {
    void ssak.registerInputs(fs).then((registered) => addFiles(registered)).catch(() => {});
  } else {
    addFiles(fs);
  }
});

function saveSelectedPreset() {
  if (typeof ssak.saveSettings !== 'function') return;
  try {
    void ssak.saveSettings({ presetKey: presetSel.value }).catch(() => {});
  } catch {}
}

presetSel.addEventListener('change', () => {
  saveSelectedPreset();
  void updatePreWarnings();
});

go.addEventListener('click', () => {
  void runBatch();
});

cancelBtn.addEventListener('click', async () => {
  if (!running) return;
  const ok = await openConfirmModal({
    title: '진행 중인 압축을 중단할까요?',
    desc: '현재 압축 중인 파일과 남은 대기 목록의 작업이 중단되며, 미완성 임시 파일은 자동으로 정리됩니다.',
    stayLabel: '계속 압축하기',
    confirmLabel: '압축 중단하기',
  });
  if (ok && running) {
    cancelRequested = true;
    for (const q of queue) {
      if (q.probing) cancelledAnalysisPaths.add(q.path);
    }
    void ssak.cancel();
  }
});

clearBtn.addEventListener('click', () => {
  if (running) return;
  queue = [];
  list.textContent = '';
  summaryBanner.hidden = true;
  persistQueue();
  updateControls();
});

updateBtn.addEventListener('click', () => { void handleCheckUpdate(); });
updateRetryBtn.addEventListener('click', () => { void handleCheckUpdate(); });
openReleaseBtn.addEventListener('click', () => { ssak.openExternal(latestReleaseUrl); });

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
    updateBar.hidden = true;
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
    updateBar.hidden = true;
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

function openAd() {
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
  if (p.stage === 'retry') {
    const stateChanged = curQ.state !== '재시도';
    curQ.state = '재시도';
    curQ.stageMsg = p.message || '목표 용량 초과로 비트레이트를 낮춰 재시도 중…';
    curQ.pct = Math.round((p.ratio || 0) * 100);
    if (stateChanged) persistQueue();
  } else {
    curQ.pct = Math.round((p.ratio || 0) * 100);
  }
  renderItem(curQ);
});

if (typeof ssak.onEncoderReady === 'function') {
  ssak.onEncoderReady((enc) => {
    if (enc) encInfo.textContent = '인코더: ' + enc;
  });
}

init();
