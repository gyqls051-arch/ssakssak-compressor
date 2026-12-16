'use strict';

// 결과가 원본을 끝까지 담았는지 판정한다.
// 컨테이너 전체 길이는 "가장 늦게 끝나는 트랙의 끝 시각"이라, 시작 시각이 0이 아니거나
// 소리·영상 길이가 다르면 정상 파일도 짧아 보인다. 그래서 ffmpeg 가 실제로 연결한
// 원본 스트림 ↔ 결과 스트림끼리만 비교한다.

const MP4_FAMILY = new Set(['mov', 'mp4', 'm4a', '3gp', '3g2', 'mj2']);
// 원본 파일이 물리적으로 중간에 끝났을 때 디먹서가 직접 남기는 줄. "[in#0/matroska,webm @ 주소] File ended ..." 처럼
// 줄 맨 앞부터 맞춘다. 파일 이름이나 제목에 같은 낱말이 들어 있는 줄은 세지 않는다.
const PREMATURE_END_RE = /^\[[^\]@]+ @ [0-9a-fx]+\] (?:File ended prematurely\b|stream \d+, offset 0x[0-9a-f]+: partial file\s*$)/i;
const STREAM_MAP_RE = /^\s*Stream #0:(\d+)(?:\[[^\]]*\])?(?:\([^)]*\))? -> #0:(\d+)/;

function finite(value) {
  const numeric = typeof value === 'number' ? value : parseFloat(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function positive(value) {
  const numeric = finite(value);
  return numeric !== null && numeric > 0 ? numeric : 0;
}

function tolerance(expectedSec) {
  return Math.max(0.75, expectedSec * 0.05);
}

function parseClock(value) {
  const m = /^(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec(String(value || '').trim());
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
}

// { seconds, certain, known } — certain 은 "트랙 자신의 길이표"에서 나온 값일 때만 참.
function sourceStreamSpan(info, stream) {
  if (!stream) return { seconds: 0, certain: false, known: false };
  const formats = String(info?.format?.format_name || '').split(',');
  const own = positive(stream.duration);
  if (own) {
    return { seconds: own, certain: formats.some((f) => MP4_FAMILY.has(f)), known: true };
  }
  const start = finite(stream.start_time) || 0;
  // Matroska/WebM 의 DURATION 태그는 트랙이 끝나는 시각이다.
  const tagEnd = parseClock(stream.tags?.DURATION);
  if (tagEnd && tagEnd > start) return { seconds: tagEnd - start, certain: false, known: true };
  const formatEnd = positive(info?.format?.duration);
  if (formatEnd && formatEnd > start) {
    return { seconds: formatEnd - start, certain: false, known: true, shared: true };
  }
  return { seconds: 0, certain: false, known: false };
}

function pairStreams(sourceInfo, outputInfo, mapping) {
  const src = Array.isArray(sourceInfo?.streams) ? sourceInfo.streams : [];
  const out = Array.isArray(outputInfo?.streams) ? outputInfo.streams : [];
  return out.map((stream, position) => {
    const index = Number.isInteger(stream?.index) ? stream.index : position;
    const mapped = mapping?.get?.(index);
    const source = mapped === undefined
      ? src.find((s) => s && s.codec_type === stream.codec_type)
      : src.find((s, i) => (Number.isInteger(s?.index) ? s.index : i) === mapped);
    return { source: source || null, output: stream };
  }).filter((pair) => pair.output?.codec_type === 'video' || pair.output?.codec_type === 'audio');
}

function comparePair(sourceInfo, pair, prematureEnd) {
  const span = sourceStreamSpan(sourceInfo, pair.source);
  const actual = positive(pair.output.duration);
  const base = { kind: pair.output.codec_type, expected: span.seconds, actual };
  if (!span.known || !actual) return { ...base, status: 'unknown' };
  if (actual + tolerance(span.seconds) >= span.seconds) return { ...base, status: 'ok' };
  // 프레임을 모두 옮겼다면 마지막 장면의 표시 시간만 달라진 것이다(가변 프레임).
  const sourceFrames = positive(pair.source?.nb_frames);
  const outputFrames = positive(pair.output.nb_frames);
  if (base.kind === 'video' && span.certain && sourceFrames && outputFrames >= sourceFrames) {
    return { ...base, status: 'ok' };
  }
  // 이 트랙의 길이가 아니라 파일 전체 길이만 아는 경우: 소리가 원래 짧은 파일일 수 있다.
  return { ...base, status: span.certain || prematureEnd ? 'short' : 'suspect', shared: Boolean(span.shared) };
}

/**
 * verdict: 'ok' | 'review'(결과를 남기고 확인 권유) | 'truncated'(원본이 잘린 것이 확실)
 * reason : review 일 때 'short' | 'audio-short' | 'ended-early' | 'unknown-length'
 */
function assessStreamIntegrity({ sourceInfo, outputInfo, mapping = null, prematureEnd = false }) {
  const results = pairStreams(sourceInfo, outputInfo, mapping)
    .map((pair) => comparePair(sourceInfo, pair, prematureEnd));
  const main = results.find((r) => r.kind === 'video') || results[0] || null;
  if (!main) return { verdict: 'review', reason: 'unknown-length', expected: 0, actual: 0 };
  const report = (verdict, reason, from = main) => ({ verdict, reason, expected: from.expected, actual: from.actual });

  if (main.status === 'short') return report('truncated', 'short');
  if (main.status === 'suspect') return report('review', 'short');
  const sideAudio = results.find((r) => r !== main && r.kind === 'audio'
    && (r.status === 'short' || (r.status === 'suspect' && !r.shared)));
  if (sideAudio) return report('review', 'audio-short', sideAudio);
  if (prematureEnd) return report('review', 'ended-early');
  if (main.status === 'unknown') return report('review', 'unknown-length');
  return report('ok', null);
}

function seconds(value) {
  return `${positive(value).toFixed(1)}초`;
}

function reviewMessage({ reason, expected, actual }) {
  const ask = '원본은 그대로 있으니 결과를 끝까지 재생해 확인해 주세요.';
  switch (reason) {
    case 'short':
      return `결과가 원본에 적힌 길이보다 짧을 수 있어요(원본 ${seconds(expected)}, 결과 ${seconds(actual)}). ${ask}`;
    case 'audio-short':
      return `소리가 원본보다 짧게 저장됐을 수 있어요(원본 ${seconds(expected)}, 결과 ${seconds(actual)}). ${ask}`;
    case 'ended-early':
      return `원본 파일의 끝부분이 잘려 있는 것 같아요. 읽을 수 있는 데까지 저장했어요. ${ask}`;
    default:
      return `원본에 길이 정보가 없어 끝까지 저장됐는지 자동으로 확인하지 못했어요. ${ask}`;
  }
}

module.exports = {
  PREMATURE_END_RE,
  STREAM_MAP_RE,
  sourceStreamSpan,
  assessStreamIntegrity,
  reviewMessage,
};
