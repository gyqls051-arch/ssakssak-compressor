'use strict';
// '문제 보내기'. 앱은 아무것도 보내지 않고 홈페이지의 문제 보내기 페이지를 기본 브라우저로 열 뿐이다.
// 주소에는 앱 이름과 버전만 '#' 뒤에 넣는다. 파일 이름 · 경로 · 오류 원문은 받지도 않는다.
// 규칙 원본: 홈페이지 저장소 docs/report-link.md

const BASE = 'https://www.ssakkimchi.com/report.html';
const APP_ID = 'compressor';

function buildReportUrl(version) {
  return `${BASE}#${new URLSearchParams({ v: '1', app: APP_ID, av: String(version) })}`;
}

/** 브라우저로 연다. 못 열면 나중에 붙여 넣을 내용을 복사한다. 'opened' | 'copied' | 'failed' */
async function openReport({ version, open, copy }) {
  const url = buildReportUrl(version);
  try {
    await open(url);
    return 'opened';
  } catch {
    try {
      copy(`싹싹김치 문제 신고\n앱: 싹싹압축기\n버전: ${version}\n\n나중에 열 주소:\n${url}`);
      return 'copied';
    } catch {
      return 'failed';
    }
  }
}

module.exports = { BASE, buildReportUrl, openReport };
