; 싹싹압축기 설치 범위 고정과 옛 이름 정리.
; 설치·제거 모두 현재 사용자로만 한다. 모든 사용자 선택 화면은 나오지 않는다(allowElevation: false).

!include LogicLib.nsh

!define SSAK_LEGACY_EXE_NAME "싹싹김치 비디오 압축기.exe"
!define SSAK_LEGACY_UNINSTALL_NAME "Uninstall 싹싹김치 비디오 압축기.exe"
!define SSAK_LEGACY_SHORTCUT_NAME "싹싹김치 비디오 압축기"
!define SSAK_EXIT_PER_MACHINE 5

!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

; 싹싹압축기는 현재 사용자용으로만 설치한다. 옛 제거기를 부르기 전에 두 가지만 막는다.
; 1) 예전 모든 사용자용 설치(HKLM 제거 정보의 UninstallString)가 남은 경우
; 2) /allusers 요청. 관리자 권한으로 실행했더라도 막지 않고 현재 사용자용으로 설치한다.
; 설정·최근 파일은 사용자 데이터 폴더(%APPDATA%)에 있어 남는다.
; HKLM 에 InstallLocation 만 남고 앱 목록 항목(UninstallString)이 없으면 막지 않고 현재 사용자로 돌린다.
; UAC 로 권한을 올려 실행한 설치 파일은 막는다(일반 권한에서 쓸 수 있는 HKCU 의 옛 제거기를 올라간 권한으로 돌리게 되므로).
; 현재 토큰의 TokenElevationType(정보 종류 18): 1=UAC 꺼짐·기본 Administrator, 2=UAC 로 올라감, 3=일반 실행.
; 2 일 때만 안내하고 EXIT_CODE 로 끝낸다. 값을 못 읽으면 관리자일 때만 막는다. 옛 제거기를 부르기 전(customInit)에 쓴다.
!macro SSAK_BLOCK_UAC_ELEVATED EXIT_CODE
  Push $2
  Push $3
  Push $4
  Push $5
  StrCpy $5 "0"
  System::Call 'kernel32::GetCurrentProcess() p .r2'
  System::Call 'advapi32::OpenProcessToken(p r2, i 8, *p .r3) i .r4'
  ${If} $4 <> 0
    System::Call 'advapi32::GetTokenInformation(p r3, i 18, *i .r5, i 4, *i .r4) i .r2'
    ${If} $2 == 0
      StrCpy $5 "0"
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p r3)'
  ${EndIf}
  ${If} $5 == "0"
  ${AndIf} ${UAC_IsAdmin}
    StrCpy $5 "2"
  ${EndIf}
  !ifdef SSAK_ELEV_DEBUG_LOG
    FileOpen $2 "$TEMP\ssak-elev-log.txt" a
    FileWrite $2 "elevationType=$5$\r$\n"
    FileClose $2
  !endif
  ${If} $5 == "2"
    ${IfNot} ${Silent}
      MessageBox MB_OK|MB_ICONINFORMATION|MB_SETFOREGROUND "관리자 권한 없이 설치해 주세요. 설치 파일을 그냥 두 번 누르면 돼요." /SD IDOK
    ${EndIf}
    SetErrorLevel ${EXIT_CODE}
    Quit
  ${EndIf}
  Pop $5
  Pop $4
  Pop $3
  Pop $2
!macroend
!macro customInit
  !insertmacro SSAK_BLOCK_UAC_ELEVATED ${SSAK_EXIT_PER_MACHINE}
  ReadRegStr $0 HKLM "${UNINSTALL_REGISTRY_KEY}" UninstallString
  ${If} $0 != ""
    ${IfNot} ${Silent}
      MessageBox MB_OK|MB_ICONINFORMATION|MB_SETFOREGROUND "예전에 모든 사용자용으로 설치한 싹싹압축기가 있어요. 설정 > 앱에서 먼저 제거한 뒤 다시 실행해 주세요. 설정은 그대로 남아요." /SD IDOK
    ${EndIf}
    SetErrorLevel ${SSAK_EXIT_PER_MACHINE}
    Quit
  ${EndIf}
  ${If} ${isForAllUsers}
    ${IfNot} ${Silent}
      MessageBox MB_OK|MB_ICONINFORMATION|MB_SETFOREGROUND "이 앱은 지금 사용자용으로만 설치할 수 있어요." /SD IDOK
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

  ; 파일 교체가 모두 끝난 뒤, 앱을 다시 켜기(--force-run) 전에 완료 표시를 남긴다. 앱은 이 표시의 버전이 자기 버전과 같을 때만
  ; "업데이트했어요"로 보고, 아니면 "다시 설치하기"를 보여 준다. 설치가 중간에 멈추면 이 줄까지 오지 못해 표시가 없거나 옛 버전이다.
  Delete "$INSTDIR\install-complete.txt"
  ClearErrors
  FileOpen $R9 "$INSTDIR\install-complete.txt" w
  ${IfNot} ${Errors}
    FileWrite $R9 "${VERSION}"
    FileClose $R9
  ${EndIf}
!macroend

!macro customUnInstall
  Delete "$INSTDIR\install-complete.txt"
  !insertmacro SSAK_CLEAN_LEGACY_SHORTCUTS
  Delete "$INSTDIR\${SSAK_LEGACY_EXE_NAME}"
  Delete "$INSTDIR\${SSAK_LEGACY_UNINSTALL_NAME}"
!macroend
