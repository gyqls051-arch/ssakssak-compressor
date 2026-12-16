# Third-Party Licenses

싹싹김치 비디오 압축기는 아래 오픈소스 소프트웨어를 사용합니다.

| 구성 요소 | 라이선스 | 비고 |
|---|---|---|
| [FFmpeg](https://ffmpeg.org) (`ffmpeg.exe`, `ffprobe.exe`) | **LGPL-3.0-only** (FFmpeg 원본 LGPL-2.1-or-later + `--enable-version3`) | FFmpeg-Builds `win64-lgpl` 고정 빌드 (`LICENSES/LGPL-3.0.txt`, `LICENSES/GPL-3.0.txt`, `resources/bin/LICENSE.txt` 전문 동봉) |
| [Electron](https://www.electronjs.org) | MIT | © OpenJS Foundation |
| [electron-updater](https://www.electron.build) | MIT | © Electron Userland |
| [Pretendard](https://github.com/orioncactus/pretendard) 1.3.9 | SIL Open Font License 1.1 | © Kil Hyung-jin. 화면 글꼴 (`LICENSES/Pretendard-OFL.txt` 전문 동봉) |
| [Lucide Icons](https://lucide.dev) | ISC | 일부 벡터 노드 참고 (`resources/brand/LUCIDE-LICENSE.txt` 동봉) |

## FFmpeg 고정 버전·출처 및 LGPL-3.0 준수 사항

- 본 앱에 번들된 `ffmpeg.exe` / `ffprobe.exe`는 **GPL(`--enable-gpl`, `libx264`, `libx265`) 및 nonfree(`--enable-nonfree`)가 비활성화된 LGPL 빌드**입니다.
- FFmpeg 원본은 LGPL-2.1-or-later이지만, 배포 바이너리가 `--enable-version3` 옵션으로 빌드되었으므로 재배포 라이선스는 **GNU LGPL Version 3.0**이 적용됩니다.
- GNU LGPL v3.0은 GNU GPL v3.0 조항에 추가 허가를 덧붙이는 형식이므로, 본 앱은 **두 라이선스 전문을 모두 동봉**합니다:
  - GNU LGPL Version 3.0 전문: `LICENSES/LGPL-3.0.txt` (및 `resources/bin/LICENSE.txt`)
  - GNU GPL Version 3.0 전문: `LICENSES/GPL-3.0.txt`
- **고정 릴리스·대응 소스 정보 (`scripts/ffmpeg-manifest.json`과 동기화):**
  - 릴리스 태그: `autobuild-2026-11-30-12-45` (https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/tag/autobuild-2026-11-30-12-45)
  - 에셋 파일명: `ffmpeg-n9.1-7-gb19b76de55-win64-lgpl-9.1.zip`
  - 아카이브 SHA-256: `b6542fbb6d391bab3c52f77210e2403b3804b90241c3099f8497d8f4ca772536`
  - `ffmpeg.exe` SHA-256: `4924d3c588793824472614caa2f081bdf59c76bcec7fd9f2943b5a70858f6722`
  - `ffprobe.exe` SHA-256: `e37e57a0d53700409361302f3559ea75e410786eaaf5962020e90a04dda739d8`
  - 대응 FFmpeg 소스 커밋 (`n9.1-7-gb19b76de55`): https://github.com/FFmpeg/FFmpeg/commit/b19b76de55
  - 대응 FFmpeg 소스 아카이브: https://github.com/FFmpeg/FFmpeg/archive/b19b76de55.tar.gz
  - 고정 빌드 스크립트 커밋 (`FFmpeg-Builds/FFmpeg-Builds`): https://github.com/FFmpeg-Builds/FFmpeg-Builds/tree/c749f2e6531ef8ff4b83c5babe7af739d5243aa6
  - 고정 빌드 스크립트 아카이브: https://github.com/FFmpeg-Builds/FFmpeg-Builds/archive/c749f2e6531ef8ff4b83c5babe7af739d5243aa6.tar.gz
- LGPL 요건 상 사용자는 본 앱의 `resources/bin/ffmpeg.exe` 및 `resources/bin/ffprobe.exe`를 같은 이름의 자체 호환 빌드로 교체하여 실행할 수 있습니다.
- 인코더는 `libx264`(GPL) 대신 하드웨어 인코더(`h264_nvenc` / `h264_qsv` / `h264_amf` / `h264_mf`)와 `libopenh264`(BSD-2-Clause)를 사용합니다.

## OpenH264 (`libopenh264`)

- `libopenh264`는 Cisco가 공개한 오픈소스 H.264 코덱 구현체로, 소스 코드는 **BSD-2-Clause** 라이선스로 배포됩니다 (https://github.com/cisco/openh264).
- 주의: Cisco가 H.264 특허 로열티를 부담하는 조건은 **Cisco가 직접 빌드·배포하는 공식 프리빌드 바이너리를 직접 다운로드해 사용하는 경우**에만 적용됩니다. 본 앱의 `ffmpeg.exe`는 제3자(`FFmpeg-Builds`)가 `libopenh264`를 정적 링크해 빌드한 바이너리이므로, Cisco의 특허 로열티 부담 정책이 자동 적용된다고 보장하지 않습니다.

## FFmpeg 정적 링크 포함 주요 서드파티 라이브러리 고지

본 앱에 번들된 `ffmpeg-n9.1-7-gb19b76de55-win64-lgpl-9.1.zip`의 `ffmpeg.exe` / `ffprobe.exe`에는 빌드 구성(`ffmpeg -version`) 기준 아래 주요 오픈소스 라이브러리가 정적으로 포함되어 있으며, 각 라이브러리의 저작권은 원저작자에게 있습니다.

| 라이브러리 | 주요 용도 | 라이선스 |
|---|---|---|
| **aom (`libaom`)** | AV1 인코더/디코더 | BSD-2-Clause (AOMedia) |
| **dav1d (`libdav1d`)** | AV1 디코더 | BSD-2-Clause (VideoLAN) |
| **rav1e (`librav1e`)** | AV1 인코더 | BSD-2-Clause |
| **SVT-AV1 (`libsvtav1`)** | AV1 인코더 | BSD-3-Clause Clear |
| **libvpx** | VP8/VP9 코덱 | BSD-3-Clause (WebM Project) |
| **libwebp** | WebP 이미지 코덱 | BSD-3-Clause |
| **libjxl** | JPEG XL 코덱 | BSD-3-Clause |
| **libopenjpeg** | JPEG 2000 코덱 | BSD-2-Clause |
| **libtheora / libvorbis** | Theora/Vorbis 코덱 | BSD-3-Clause (Xiph.Org) |
| **libopus** | Opus 오디오 코덱 | BSD-3-Clause (Xiph.Org) |
| **LAME (`libmp3lame`)** | MP3 오디오 인코더 | LGPL-2.0-or-later |
| **TwoLAME (`libtwolame`)** | MP2 오디오 인코더 | LGPL-2.1-or-later |
| **OpenH264 (`libopenh264`)** | H.264 코덱 | BSD-2-Clause (Cisco Systems) |
| **opencore-amr (`amrnb`/`amrwb`)** | AMR 오디오 코덱 | Apache-2.0 |
| **libsoxr** | 오디오 리샘플러 | LGPL-2.1-or-later |
| **libopenmpt / libgme** | 트래커/게임 오디오 | BSD-3-Clause / LGPL-2.1-or-later |
| **libvmaf** | 화질 평가 필터 | BSD-2-Clause-Patent (Netflix) |
| **libzimg** | 고품질 스케일링/색공간 변환 | WTFPL |
| **libplacebo / Vulkan / OpenCL** | GPU 비디오 처리 | LGPL-2.1-or-later / Apache-2.0 |
| **libass / FreeType / HarfBuzz / FriBidi / Fontconfig** | 자막·텍스트 렌더링 | ISC / FTL / MIT / LGPL-2.1 |
| **librsvg / libxml2 / lcms2** | SVG·XML·색상 관리 | LGPL-2.1-or-later / MIT |
| **zlib / xz (lzma) / snappy / iconv / gmp** | 압축·문자셋·연산 기반 | Zlib / BSD / LGPL-3.0-or-later |
| **libbluray / libaribb24 / libaribcaption / libzvbi** | 블루레이·자막 디코더 | LGPL-2.1 / LGPL-3.0 / MIT |
| **libcurl / libssh / libsrt / librist / libzmq** | 전송·프로토콜 라이브러리 (앱에서는 `file,pipe`만 허용) | curl(MIT-like) / LGPL-2.1 / MPL-2.0 / BSD-2-Clause |
| **libvvenc / libuavs3d / liblcevc-dec / liboapv** | 차세대 비디오 코덱 | BSD-3-Clause-Clear / BSD-3-Clause |
| **libvpl / AMF / ffnvcodec / SDL2 / OpenAL / Chromaprint** | 하드웨어 가속·미디어 I/O | MIT / Zlib / LGPL-2.1 |

전체 빌드 구성 플래그 및 각 의존 라이브러리의 정확한 버전·패치 스크립트는 위 고정된 `FFmpeg-Builds/FFmpeg-Builds` 커밋(`c749f2e6531ef8ff4b83c5babe7af739d5243aa6`)에서 확인할 수 있습니다.
