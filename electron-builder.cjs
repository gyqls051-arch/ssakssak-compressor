'use strict';

// 앱이 실행 중에 읽는 값(appId·이름·배포 저장소)과 빌드 설정이 같은 곳을 쓰도록 여기서 모은다.
// package.json 의 build 항목은 electron-builder 가 배포본 package.json 에서 지우므로 쓰지 않는다.
const appInfo = require('./electron/app-info.json');

module.exports = {
  appId: appInfo.appId,
  productName: appInfo.productName,
  copyright: 'Copyright (c) 2026 싹싹김치',
  directories: {
    output: 'release',
  },
  files: [
    'index.html',
    'app.js',
    'assets/**/*',
    'electron/**/*',
    'package.json',
  ],
  extraResources: [
    {
      from: 'resources/bin',
      to: 'bin',
      filter: [
        'ffmpeg.exe',
        'ffprobe.exe',
        'LICENSE.txt',
      ],
    },
    {
      from: 'resources/brand',
      to: 'brand',
      filter: [
        'app.ico',
        'app.png',
        'LUCIDE-LICENSE.txt',
      ],
    },
  ],
  extraFiles: [
    'LICENSE',
    'THIRD_PARTY_LICENSES.md',
    {
      from: 'LICENSES',
      to: 'LICENSES',
    },
  ],
  afterPack: 'scripts/build-hooks.js',
  afterSign: 'scripts/build-hooks.js',
  win: {
    target: 'nsis',
    icon: 'resources/brand/app.ico',
    executableName: appInfo.productName,
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowElevation: false,
    // 현재 사용자용 설치라 쓰지 않는다. 포장 목록 뒤에 들어가 제거할 때 resources\elevate.exe 로 남던 파일이다.
    packElevateHelper: false,
    allowToChangeInstallationDirectory: false,
    artifactName: 'SsakSsak-Compressor-Setup.${ext}',
    installerIcon: 'resources/brand/app.ico',
    uninstallerIcon: 'resources/brand/app.ico',
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    installerHeaderIcon: 'resources/brand/app.ico',
    installerSidebar: 'resources/installer/sidebar.bmp',
    uninstallerSidebar: 'resources/installer/sidebar.bmp',
    installerHeader: 'resources/installer/header.bmp',
    installerLanguages: [
      'ko_KR',
    ],
    language: '1042',
    shortcutName: appInfo.productName,
  },
  publish: appInfo.publish,
};
