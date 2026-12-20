# 싹싹압축기

동영상을 **카카오톡·디스코드 첨부 한도에 맞춰** 줄여주는 무료 데스크톱 앱.
파일이 컴퓨터 밖으로 나가지 않습니다 — 번들 LGPL FFmpeg로 로컬에서 변환합니다.

## 프리셋

| 프리셋 | 용도 |
|---|---|
| 카카오톡 300MB | PC 첨부 한도에 맞춤 (안전 마진·초과 시 자동 1회 재시도) |
| 디스코드 25MB | Nitro Basic 한도 맞춤 |
| 디스코드 10MB (무료) | 무료 계정 한도 맞춤 |
| 유튜브 1080p | 품질 우선 업로드용 |
| 웹 미리보기 720p | 작은 공유용 |
| 비트레이트 절반 | 해상도 유지, 용량만 절반 |
| 오디오만 추출 | MP3 192k |

- 여러 파일을 한꺼번에 넣으면 **순서대로 배치 변환**
- 목표 용량 초과 가능성이 있으면 **사전 경고**, 변환 후 초과 시 **1회 자동 비트레이트 하향 재시도** 및 정직한 결과 안내
- 진행률 표시 · 중단/종료 확인창 · 완료 후 폴더에서 열기 · 수동 업데이트 확인
- 출력 파일은 원본 옆에 `*_압축.mp4`로 저장 (원본 덮어쓰기 없음, 임시 파일 후 원자적 저장)
- 설치·업데이트는 예전 제거 프로그램을 실행하지 않고 기존 파일·레지스트리 값을 `%LOCALAPPDATA%\SsakKimchi\InstallBackup`에 백업한 뒤 전환합니다. 링크·충돌 시 87로 멈추며 실패하면 백업 폴더의 `restore.cmd`로 복구합니다. 자세한 내용은 [안전한 업데이트와 복구](docs/안전한-업데이트.md)를 확인하세요.

## 인코더

LGPL 빌드라 `libx264`(GPL)는 포함되지 않으며, 아래 순서로 자동 선택합니다:

`h264_nvenc`(NVIDIA) → `h264_qsv`(Intel) → `h264_amf`(AMD) → `h264_mf`(Windows 내장) → `libopenh264`(SW)

하드웨어 가속이 가능하면 자동으로 사용하고, 없으면 소프트웨어 인코더로 폴백합니다.

## 개발 / 테스트 / 빌드

```powershell
npm install
npm test         # 단위 테스트 실행
npm start        # 개발 실행
npm run build    # release/SsakSsak-Compressor-Setup.exe 생성
```

`resources/bin/`에 고정된 LGPL `ffmpeg.exe` + `ffprobe.exe`가 필요합니다.
아래 스크립트로 공식 고정 릴리스(`scripts/ffmpeg-manifest.json`)를 다운로드하고 SHA-256을 검증할 수 있습니다:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/fetch-ffmpeg.ps1
# 로컬 바이너리 해시만 검증:
powershell -ExecutionPolicy Bypass -File scripts/fetch-ffmpeg.ps1 -VerifyOnly
```

## 라이선스

- 소스 코드: 싹싹김치 프리웨어 라이선스(무료 사용 가능, 유료 재판매·변조 배포·사칭 금지) — [LICENSE](LICENSE)
- 번들 서드파티 (FFmpeg LGPL-3.0 등): [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)
