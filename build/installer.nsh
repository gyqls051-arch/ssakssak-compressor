; 싹싹압축기 설치 범위 고정과 옛 이름 정리.
; 설치·제거 모두 현재 사용자로만 한다. 모든 사용자 선택 화면은 나오지 않는다(allowElevation: false).

!include LogicLib.nsh

!define SSAK_LEGACY_EXE_NAME "싹싹김치 비디오 압축기.exe"
!define SSAK_LEGACY_UNINSTALL_NAME "Uninstall 싹싹김치 비디오 압축기.exe"
!define SSAK_LEGACY_SHORTCUT_NAME "싹싹김치 비디오 압축기"
!define SSAK_EXIT_PER_MACHINE 5

!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
  !ifndef SSAK_CUSTOM_INSTALL_MODE_USED
    !define SSAK_CUSTOM_INSTALL_MODE_USED
  !endif
!macroend

; 싹싹압축기는 현재 사용자용으로만 설치한다. /allusers 요청, 관리자 권한 실행,
; 예전 모든 사용자용 설치(HKLM 제거 정보의 UninstallString)가 있으면 옛 제거기를 부르기 전에
; 안내하고 멈춘다. 설정·최근 파일은 사용자 데이터 폴더(%APPDATA%)에 있어 남는다.
; HKLM 에 InstallLocation 만 남고 앱 목록 항목(UninstallString)이 없으면 막지 않고 현재 사용자로 돌린다.
!macro customInit
  ; multiUserUi.nsh 가 customInstallMode 를 부르지 않으면(매크로 검사 이름이 바뀌는 등) 조용히 넘어가지 않고 빌드를 멈춘다.
  !ifndef SSAK_CUSTOM_INSTALL_MODE_USED
    !error "customInstallMode macro was not applied by multiUserUi.nsh; current-user-only install mode would not be enforced."
  !endif
  ReadRegStr $0 HKLM "${UNINSTALL_REGISTRY_KEY}" UninstallString
  ${If} $0 != ""
  ${OrIf} ${isForAllUsers}
  ${OrIf} ${UAC_IsAdmin}
    ${IfNot} ${Silent}
      MessageBox MB_OK|MB_ICONINFORMATION|MB_SETFOREGROUND "싹싹압축기는 현재 사용자용으로만 설치할 수 있어요. 관리자 권한으로 실행했거나 예전에 모든 사용자용으로 설치한 적이 있으면 설정 > 앱에서 제거한 뒤 관리자 권한 없이 다시 실행해 주세요. 설정과 최근 파일은 그대로 남아요." /SD IDOK
    ${EndIf}
    SetErrorLevel ${SSAK_EXIT_PER_MACHINE}
    Quit
  ${EndIf}
  ${If} $installMode == "all"
    StrCpy $hasPerMachineInstallation "0"
    StrCpy $hasPerUserInstallation "1"
    !insertmacro setInstallModePerUser
  ${EndIf}
!macroend

; 옛 이름 바로가기가 우리 실행 파일을 가리킬 때만 지운다. 읽지 못하거나 다른 프로그램이면 남긴다.
!macro SSAK_DELETE_LEGACY_SHORTCUT LNKPATH
  ${If} ${FileExists} `${LNKPATH}`
  ${AndIfNot} ${FileExists} `${LNKPATH}\*.*`
    Push $0
    Push $1
    Push $2
    Push $R0
    StrCpy $R0 ""
    System::Call 'ole32::CoCreateInstance(g "{00021401-0000-0000-C000-000000000046}", p 0, i 1, g "{000214F9-0000-0000-C000-000000000046}", *p .r1) i .r0'
    ${If} $0 == 0
    ${AndIf} $1 != 0
      System::Call '$1->0(g "{0000010B-0000-0000-C000-000000000046}", *p .r2) i .r0'
      ${If} $0 == 0
      ${AndIf} $2 != 0
        System::Call '$2->5(w `${LNKPATH}`, i 0) i .r0'
        ${If} $0 == 0
          System::Call '$1->3(w .R0, i ${NSIS_MAX_STRLEN}, p 0, i 0) i .r0'
          ${If} $0 != 0
            StrCpy $R0 ""
          ${EndIf}
        ${EndIf}
        System::Call '$2->2()'
      ${EndIf}
      System::Call '$1->2()'
    ${EndIf}
    ${If} $R0 == "$INSTDIR\${SSAK_LEGACY_EXE_NAME}"
    ${OrIf} $R0 == "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      WinShell::UninstShortcut `${LNKPATH}`
      Delete `${LNKPATH}`
    ${EndIf}
    Pop $R0
    Pop $2
    Pop $1
    Pop $0
  ${EndIf}
!macroend

!macro SSAK_CLEAN_LEGACY_SHORTCUTS
  !insertmacro SSAK_DELETE_LEGACY_SHORTCUT "$DESKTOP\${SSAK_LEGACY_SHORTCUT_NAME}.lnk"
  !insertmacro SSAK_DELETE_LEGACY_SHORTCUT "$SMPROGRAMS\${SSAK_LEGACY_SHORTCUT_NAME}.lnk"
!macroend

!macro customInstall
  !insertmacro SSAK_CLEAN_LEGACY_SHORTCUTS
  Delete "$INSTDIR\${SSAK_LEGACY_EXE_NAME}"
  Delete "$INSTDIR\${SSAK_LEGACY_UNINSTALL_NAME}"
  System::Call 'shell32::SHChangeNotify(i, i, i, i) v (0x08000000, 0x1000, 0, 0)'
!macroend

!macro customUnInstall
  !insertmacro SSAK_CLEAN_LEGACY_SHORTCUTS
  Delete "$INSTDIR\${SSAK_LEGACY_EXE_NAME}"
  Delete "$INSTDIR\${SSAK_LEGACY_UNINSTALL_NAME}"
!macroend
