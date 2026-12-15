# Third-Party Licenses

싹싹김치 비디오 압축기는 아래 오픈소스 소프트웨어를 사용합니다.

| 구성 요소 | 라이선스 | 비고 |
|---|---|---|
| [FFmpeg](https://ffmpeg.org) (`ffmpeg.exe`, `ffprobe.exe`) | **LGPL-3.0-only** (FFmpeg 원본 LGPL-2.1-or-later + `--enable-version3`) | FFmpeg-Builds `win64-lgpl` 고정 빌드 (`resources/bin/LICENSE.txt` LGPL v3.0 전문 동봉) |
| [Electron](https://www.electronjs.org) | MIT | © OpenJS Foundation |
| [electron-updater](https://www.electron.build) | MIT | © Electron Userland |
| [Lucide Icons](https://lucide.dev) | ISC | 일부 벡터 노드 참고 (`resources/brand/LUCIDE-LICENSE.txt` 동봉) |

## FFmpeg 고정 버전·출처 및 LGPL-3.0 준수 사항

- 본 앱에 번들된 `ffmpeg.exe` / `ffprobe.exe`는 **GPL(`libx264` 등)이 비활성화된 LGPL 빌드**입니다.
- FFmpeg 원본은 LGPL-2.1-or-later이지만, 배포 바이너리가 `--enable-version3` 옵션으로 빌드되었으므로 재배포 라이선스는 **GNU LGPL Version 3.0** (`resources/bin/LICENSE.txt`)이 적용됩니다.
- **고정 릴리스 정보 (`scripts/ffmpeg-manifest.json`과 동기화):**
  - 릴리스 태그: `autobuild-2026-11-30-12-45` (https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/tag/autobuild-2026-11-30-12-45)
  - 에셋 파일명: `ffmpeg-n9.1-7-gb19b76de55-win64-lgpl-9.1.zip`
  - 아카이브 SHA-256: `b6542fbb6d391bab3c52f77210e2403b3804b90241c3099f8497d8f4ca772536`
  - `ffmpeg.exe` SHA-256: `4924d3c588793824472614caa2f081bdf59c76bcec7fd9f2943b5a70858f6722`
  - `ffprobe.exe` SHA-256: `e37e57a0d53700409361302f3559ea75e410786eaaf5962020e90a04dda739d8`
  - 대응 FFmpeg 소스 커밋 (`n9.1-7-gb19b76de55`): https://github.com/FFmpeg/FFmpeg/commit/b19b76de55
  - 빌드 스크립트·구성 저장소: https://github.com/FFmpeg-Builds/FFmpeg-Builds
- LGPL 요건 상 사용자는 본 앱의 `resources/bin/ffmpeg.exe` 및 `resources/bin/ffprobe.exe`를 같은 이름의 자체 빌드로 교체할 수 있습니다.
- 인코더는 `libx264`(GPL) 대신 하드웨어 인코더(`h264_nvenc` / `h264_qsv` / `h264_amf` / `h264_mf`)와 `libopenh264`(BSD-2-Clause)를 사용합니다.

## OpenH264

`libopenh264`는 Cisco가 제공하는 H.264 코덱 구현체로, 바이너리에 대한 특허 로열티는 Cisco가 부담합니다 (BSD-2-Clause).
