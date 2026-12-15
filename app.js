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
const closeUpdateBar = $('#closeUpdateBar');
const summaryBanner = $('#summaryBanner');
const summaryText = $('#summaryText');
const closeSummaryBtn = $('#closeSummaryBtn');
const preWarn = $('#preWarn');
const preWarnText = $('#preWarnText');
const adbar = $('#adbar');
const adTitle = $('#adTitle');
const adDesc = $('#adDesc');
const adCta = $('#adCta');
const confirmModal = $('#confirmModal');
const modalTitle = $('#modalTitle');
const modalDesc = $('#modalDesc');
const modalStayBtn = $('#modalStayBtn');
const modalConfirmBtn = $('#modalConfirmBtn');

const DEFAULT_AD_URL = 'https://www.offcut.dev/?utm_source=ssakssak_compressor&utm_medium=app_banner';
const RELEASES_URL = 'https://github.com/gyqls051-arch/ssakssak-compressor/releases';

let presetsData = [];
let queue = [];
let running = false;
let curQ = null;
let adUrl = DEFAULT_AD_URL;
let latestReleaseUrl = RELEASES_URL;
let modalResolve = null;
let lastFocusedBeforeModal = null;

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

function evaluateFitClient(preset, info) {
  if (!preset || !preset.targetBytes || !info || info.error || !info.duration || info.duration <= 0) {
    return { isTargetPreset: false, feasible: true, tight: false, warning: null };
  }
  const margin = preset.safetyMargin || 0.92;
  const minVideoKbps = preset.minVideoKbps || 150;
  const minAudioKbps = preset.minAudioKbps || 48;
  const defaultAudioKbps = preset.defaultAudioKbps || 96;

  const rawTotalKbps = (preset.targetBytes * 8) / info.duration / 1000;
  const budgetTotalKbps = (preset.targetBytes * margin * 8) / info.duration / 1000;
  let audioKbps = defaultAudioKbps;
  if (budgetTotalKbps - defaultAudioKbps < 300) {
    audioKbps = budgetTotalKbps - 64 >= minVideoKbps ? 64 : minAudioKbps;
  }
  const rawVideoKbps = Math.floor(budgetTotalKbps - audioKbps);
  const minTotalKbps = minVideoKbps + minAudioKbps;
  const feasible = rawTotalKbps >= minTotalKbps && rawVideoKbps >= minVideoKbps;
  const videoKbps = Math.max(minVideoKbps, rawVideoKbps);
  const minPossibleBytes = Math.ceil(((minTotalKbps * 1000 * info.duration) / 8) * 1.03);
  const tight = feasible && videoKbps < 350;

  let warning = null;
  if (!feasible) {
    warning = `최소 예상 용량(${fmtMB(minPossibleBytes)})이 목표(${fmtMB(preset.targetBytes)})를 넘을 수 있어요. 영상 길이를 줄이거나 더 큰 프리셋을 권장합니다.`;
  } else if (tight) {
    warning = `목표 용량(${fmtMB(preset.targetBytes)})에 맞추기 위해 비트레이트가 크게 낮아져(${videoKbps}\u00a0kbps) 화질 저하가 생길 수 있어요.`;
  }
  return { isTargetPreset: true, feasible, tight, warning, videoKbps, minPossibleBytes };
}

function formatErrorDetails(rawMessage, isProbe = false) {
  const raw = String(rawMessage || '').trim();
  const low = raw.toLowerCase();

  if (isProbe) {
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
    if (low.includes('timed out')) {
      return {
        title: '영상 정보를 읽는 데 시간이 너무 오래 걸렸어요',
        cause: '파일이 매우 크거나 디스크·네트워크 드라이브 응답이 느릴 수 있습니다.',
        next: '로컬 드라이브로 복사한 뒤 다시 시도해 주세요.',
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

  if (low.includes('제한 시간을 초과') || low.includes('무응답')) {
    return {
      title: '압축 시간이 초과되어 중단했어요',
      cause: '영상이 매우 길거나 하드웨어 인코더 응답이 멈췄을 수 있습니다.',
      next: '다시 시도하거나 더 짧은 구간·720p 프리셋으로 나눠 압축해 보세요.',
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
  if (low.includes('비트레이트 계산을 위한 영상 길이') || low.includes('비트레이트 정보가 없습니다')) {
    return {
      title: '영상 길이 또는 비트레이트를 확인하지 못했어요',
      cause: '원본 파일 메타데이터가 누락되었거나 손상된 영상일 수 있습니다.',
      next: '유튜브 1080p 또는 웹 미리보기 720p 프리셋으로 시도해 보세요.',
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
  if (lastFocusedBeforeModal && typeof lastFocusedBeforeModal.focus === 'function') {
    lastFocusedBeforeModal.focus();
  }
  lastFocusedBeforeModal = null;
  if (resolve) resolve(confirmed);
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
  const runnable = queue.some((q) => q.state !== '완료' && q.state !== '용량 초과');
  go.disabled = !queue.length || !runnable || running || !presetsData.length;
  go.textContent = running ? '압축 진행 중…' : '압축 시작';
  cancelBtn.disabled = !running;
  presetSel.disabled = running;
  clearBtn.hidden = !queue.length || running;

  if (queue.length) {
    drop.classList.add('compact');
    dropTitle.textContent = '동영상 파일 더 추가하기';
    dropHint.textContent = `현재 ${queue.length}개 파일이 목록에 있어요 — 끌어다 놓거나 클릭하세요`;
  } else {
    drop.classList.remove('compact');
    dropTitle.textContent = '동영상 파일을 여기에 놓거나 클릭해 선택하세요';
    dropHint.textContent = 'MP4 · MKV · MOV · AVI · WEBM — 여러 개를 한꺼번에 압축할 수 있어요';
  }
  updatePreWarnings();
}

function updatePreWarnings() {
  const preset = getSelectedPreset();
  const infeasibleNames = [];
  for (const q of queue) {
    if (q.state === '완료' || q.state === '용량 초과') continue;
    const fit = evaluateFitClient(preset, q.info);
    q.preFit = fit;
    if (!fit.feasible) {
      infeasibleNames.push(q.path.split(/[\\/]/).pop());
    }
    if (q.el) renderItem(q);
  }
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
    updateControls();
  });

  actions.append(badge, actionBtn, removeBtn);
  frow.append(grow, actions);

  const noteSlot = document.createElement('div');
  noteSlot.className = 'card-note warn';
  noteSlot.hidden = true;

  const errSlot = document.createElement('div');
  errSlot.className = 'err-box';
  errSlot.hidden = true;

  el.append(frow, noteSlot, errSlot);

  q.el = el;
  q.refs = { fname, fmeta, bar, barFill, badge, actionBtn, removeBtn, noteSlot, errSlot };
  return el;
}

function renderItem(q) {
  if (!q.el) {
    list.appendChild(makeCardElement(q));
  }
  const { fname, fmeta, bar, barFill, badge, actionBtn, removeBtn, noteSlot, errSlot } = q.refs;
  const fileName = q.path.split(/[\\/]/).pop() || q.path;
  fname.textContent = fileName;
  fname.title = q.path;

  q.el.className = 'card' + (q.state === '실패' ? ' state-err' : (q.state === '용량 초과' || (q.preFit && !q.preFit.feasible && q.state === '대기')) ? ' state-warn' : '');

  // Meta text
  fmeta.textContent = '';
  if (!q.info) {
    const sp = document.createElement('span');
    sp.className = 'spinner';
    sp.setAttribute('aria-hidden', 'true');
    const txt = document.createElement('span');
    txt.textContent = '파일 정보 분석 중…';
    fmeta.append(sp, txt);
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
  bar.className = 'bar' + (q.state === '완료' ? ' done' : q.state === '용량 초과' ? ' warn' : q.state === '실패' ? ' err' : '');

  // Badge
  badge.textContent = q.state === '진행' ? `${pct}%` : q.state;
  badge.className = 'badge' + (
    q.state === '완료' ? ' ok' :
    q.state === '용량 초과' ? ' warn' :
    q.state === '실패' || q.state === '취소' ? ' err' :
    q.state === '진행' || q.state === '재시도' ? ' active' : ''
  );

  // Action button
  actionBtn.onclick = null;
  if ((q.state === '완료' || q.state === '용량 초과') && q.output) {
    actionBtn.textContent = '폴더에서 보기';
    actionBtn.hidden = false;
    actionBtn.disabled = false;
    actionBtn.onclick = () => ssak.reveal(q.output);
  } else if ((q.state === '실패' || q.state === '취소') && !running) {
    actionBtn.textContent = '다시 시도';
    actionBtn.hidden = false;
    actionBtn.disabled = false;
    actionBtn.onclick = () => { void runBatch([q]); };
  } else {
    actionBtn.hidden = true;
  }

  removeBtn.hidden = running;

  // Target-fit warning / post-conversion exceed warning
  if (q.state === '용량 초과' && q.warningMsg) {
    noteSlot.textContent = q.warningMsg;
    noteSlot.hidden = false;
  } else if (q.state === '대기' && q.preFit && q.preFit.warning) {
    noteSlot.textContent = q.preFit.warning;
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

function addFiles(paths) {
  if (!Array.isArray(paths) || !paths.length) return;
  summaryBanner.hidden = true;
  for (const p of paths) {
    if (!p || queue.some((q) => q.path === p)) continue;
    const item = { path: p, state: '대기', info: null, pct: 0, output: null, outMsg: '', warningMsg: '', errorInfo: null, preFit: null };
    queue.push(item);
    renderItem(item);
  }
  updateControls();

  for (const q of queue) {
    if (!q.info && !q.probing) {
      q.probing = true;
      ssak.probe(q.path)
        .then((info) => {
          q.info = info;
          q.errorInfo = null;
          q.preFit = evaluateFitClient(getSelectedPreset(), info);
          renderItem(q);
          updatePreWarnings();
        })
        .catch((err) => {
          q.info = { error: true };
          q.state = '실패';
          q.errorInfo = formatErrorDetails(err?.message || err, true);
          renderItem(q);
          updateControls();
        });
    }
  }
}

async function runBatch(targets) {
  if (running) return;
  const listToRun = targets || queue.filter((q) => q.state !== '완료' && q.state !== '용량 초과');
  if (!listToRun.length) return;

  running = true;
  summaryBanner.hidden = true;
  if (ssak.setBatchRunning) void ssak.setBatchRunning(true);
  updateControls();

  let doneCount = 0;
  let exceededCount = 0;
  let failedCount = 0;
  let cancelled = false;
  let totalInBytes = 0;
  let totalOutBytes = 0;

  for (const q of listToRun) {
    curQ = q;
    q.state = '진행';
    q.pct = 0;
    q.stageMsg = '';
    q.outMsg = '';
    q.warningMsg = '';
    q.errorInfo = null;
    renderItem(q);

    try {
      const r = await ssak.transcode({ input: q.path, presetKey: presetSel.value });
      q.pct = 100;
      q.stageMsg = '';
      q.output = r.output;
      if (q.info?.size) totalInBytes += q.info.size;
      if (r.outSize) totalOutBytes += r.outSize;

      const savedPct = q.info?.size > 0 ? Math.round((1 - r.outSize / q.info.size) * 100) : null;
      const savedTxt = savedPct !== null && savedPct > 0 ? ` (${savedPct}% 절감)` : '';
      const retryTxt = r.retried ? ' · 자동 재시도 적용' : '';

      if (r.exceededTarget) {
        q.state = '용량 초과';
        q.outMsg = `${fmtMB(r.outSize)} 저장됨${retryTxt}`;
        q.warningMsg = r.warning || `목표 용량 초과 (실제 ${fmtMB(r.outSize)} / 목표 ${fmtMB(r.targetBytes)}) — 해상도나 영상 길이를 줄여 보세요.`;
        exceededCount++;
      } else {
        q.state = '완료';
        q.outMsg = `${fmtMB(r.outSize)} 저장됨${savedTxt}${retryTxt}`;
        doneCount++;
      }
    } catch (e) {
      const msg = String(e?.message || e);
      q.stageMsg = '';
      if (msg.includes('취소')) {
        q.state = '취소';
        q.outMsg = '압축이 중단되었어요';
        cancelled = true;
      } else {
        q.state = '실패';
        q.errorInfo = formatErrorDetails(msg, false);
        failedCount++;
      }
    }
    renderItem(q);
    if (cancelled) break;
  }

  curQ = null;
  running = false;
  if (ssak.setBatchRunning) void ssak.setBatchRunning(false);
  updateControls();

  if (cancelled) {
    showSummary('압축 작업을 중단하고 임시 파일을 정리했어요.', 'warn');
  } else if (doneCount > 0 && failedCount === 0 && exceededCount === 0) {
    const ratio = totalInBytes > 0 ? Math.max(0, Math.round((1 - totalOutBytes / totalInBytes) * 100)) : 0;
    const sizeSummary = totalInBytes > 0 ? ` — ${fmtMB(totalInBytes)} → ${fmtMB(totalOutBytes)} (${ratio}% 절감)` : '';
    showSummary(`${doneCount}개 파일 압축을 완료했어요${sizeSummary}`, 'ok');
  } else if (doneCount + exceededCount > 0) {
    const parts = [];
    if (doneCount) parts.push(`완료 ${doneCount}개`);
    if (exceededCount) parts.push(`목표 용량 초과 ${exceededCount}개`);
    if (failedCount) parts.push(`실패 ${failedCount}개`);
    showSummary(`배치 압축 종료: ${parts.join(' · ')}`, exceededCount || failedCount ? 'warn' : 'ok');
  } else if (failedCount > 0) {
    showSummary(`${failedCount}개 파일 압축에 실패했어요. 각 카드의 원인과 권장 조치를 확인해 주세요.`, 'err');
  }
}

async function handleCheckUpdate() {
  if (!ssak.checkUpdate) return;
  updateBtn.disabled = true;
  updateBar.className = 'notice-bar';
  updateText.textContent = '새 버전을 확인하는 중…';
  updateRetryBtn.hidden = true;
  openReleaseBtn.hidden = true;
  updateBar.hidden = false;

  try {
    const res = await ssak.checkUpdate();
    latestReleaseUrl = res.releaseUrl || RELEASES_URL;
    if (res.status === 'update-available') {
      updateBar.className = 'notice-bar warn';
      updateText.textContent = res.message;
      openReleaseBtn.hidden = false;
      updateRetryBtn.hidden = true;
    } else if (res.status === 'up-to-date') {
      updateBar.className = 'notice-bar ok';
      updateText.textContent = res.message;
      openReleaseBtn.hidden = true;
      updateRetryBtn.hidden = true;
    } else {
      updateBar.className = 'notice-bar warn';
      updateText.textContent = res.message || '업데이트를 확인하지 못했어요. 릴리스 페이지에서 직접 확인해 주세요.';
      updateRetryBtn.hidden = false;
      openReleaseBtn.hidden = false;
    }
  } catch {
    updateBar.className = 'notice-bar warn';
    updateText.textContent = '업데이트 확인 중 문제가 생겼어요. 인터넷 연결을 확인한 뒤 다시 시도해 주세요.';
    updateRetryBtn.hidden = false;
    openReleaseBtn.hidden = false;
  } finally {
    updateBtn.disabled = false;
  }
}

async function loadPromo() {
  if (!ssak.getPromo) return;
  try {
    const res = await ssak.getPromo();
    if (!res || !res.ok || !res.promo) return;
    if (res.promo.enabled === false) {
      adbar.hidden = true;
      return;
    }
    adTitle.textContent = res.promo.title;
    adDesc.textContent = res.promo.desc;
    adCta.textContent = res.promo.button || '보러가기';
    adUrl = res.promo.url || DEFAULT_AD_URL;
    adbar.setAttribute('aria-label', `${res.promo.title} — ${res.promo.desc} (외부 링크)`);
  } catch {
    // 오프라인/오류 시 기본 정적 OFFCUT 배너 유지
  }
}

async function init() {
  const { presets, encoder, ready, appVersion } = await ssak.presets();
  if (appVersion) verPill.textContent = 'v' + appVersion;

  if (!ready) {
    encInfo.textContent = 'ffmpeg/ffprobe 바이너리를 찾을 수 없어요 — 설치 파일을 다시 확인해 주세요';
    encInfo.className = 'enc-info err';
    updateControls();
    return;
  }

  presetsData = presets || [];
  presetSel.textContent = '';
  for (const p of presetsData) {
    const o = document.createElement('option');
    o.value = p.key;
    o.textContent = `${p.label} — ${p.description}`;
    presetSel.appendChild(o);
  }
  encInfo.textContent = '인코더: ' + (encoder || '자동');
  updateControls();
  void loadPromo();
}

// ---------- Events ----------

async function pickFiles() {
  if (running) return;
  const paths = await ssak.selectFiles();
  addFiles(paths);
}

drop.addEventListener('click', () => { void pickFiles(); });
drop.addEventListener('keydown', (e) => {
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
  addFiles(fs);
});

presetSel.addEventListener('change', () => {
  updatePreWarnings();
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
    ssak.cancel();
  }
});

clearBtn.addEventListener('click', () => {
  if (running) return;
  queue = [];
  list.textContent = '';
  summaryBanner.hidden = true;
  updateControls();
});

updateBtn.addEventListener('click', () => { void handleCheckUpdate(); });
updateRetryBtn.addEventListener('click', () => { void handleCheckUpdate(); });
openReleaseBtn.addEventListener('click', () => { ssak.openExternal(latestReleaseUrl); });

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
    curQ.state = '재시도';
    curQ.stageMsg = p.message || '목표 용량 초과로 비트레이트를 낮춰 재시도 중…';
    curQ.pct = Math.round((p.ratio || 0) * 100);
  } else {
    curQ.pct = Math.round((p.ratio || 0) * 100);
  }
  renderItem(curQ);
});

init();
