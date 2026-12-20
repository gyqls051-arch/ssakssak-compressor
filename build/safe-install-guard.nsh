; electron-builder 는 사용자 include 보다 먼저 addLangs 매크로를 넣는다. 실제 설치 본체에서만
; 템플릿 CHECK_APP_RUNNING 이 쓰는 getProcessInfo/pid 를 선언해, 설치 스크립트 조각만 따로
; 컴파일하는 시험(-WX)에서 쓰지 않는 함수·변수 경고가 나지 않게 한다.
!ifmacrodef addLangs
  !include "getProcessInfo.nsh"
  Var pid
!endif

!macro customCheckAppRunning
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
  !ifndef BUILD_UNINSTALLER
    !insertmacro SSAK_PREPARE_INSTALL
  !endif
!macroend

!define SSAK_SAFE_FILE_SCRIPT "${__FILEDIR__}\safe-installed-files.ps1"

!macro SSAK_SET_GUARD_ENV NAME VALUE
  Push $9
  StrCpy $9 "${VALUE}"
  System::Call 'kernel32::SetEnvironmentVariableW(w "${NAME}", w r9) i.r8'
  Pop $9
!macroend

!macro SSAK_CLEAR_GUARD_ENV NAME
  System::Call 'kernel32::SetEnvironmentVariableW(w "${NAME}", p 0) i'
!macroend

!macro SSAK_RUN_FILE_GUARD MODE
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File /oname=ssak-safe-installed-files.ps1 "${SSAK_SAFE_FILE_SCRIPT}"
  File /oname=ssak-owned-files.json "$%SSAK_NSIS_OWNED_FILES%"
  StrCpy $9 "$INSTDIR"
  System::Call 'kernel32::SetEnvironmentVariableW(w "SSAK_INSTALL_GUARD_ROOT", w r9) i.r8'
  !ifndef BUILD_UNINSTALLER
    !ifdef INSTALL_REGISTRY_KEY
      !insertmacro SSAK_SET_GUARD_ENV "SSAK_INSTALL_GUARD_INSTALL_KEY" "${INSTALL_REGISTRY_KEY}"
    !endif
    !ifdef UNINSTALL_FILENAME
      !insertmacro SSAK_SET_GUARD_ENV "SSAK_INSTALL_GUARD_UNINSTALLER_NAME" "${UNINSTALL_FILENAME}"
    !endif
    !ifdef UNINSTALL_REGISTRY_KEY
      !insertmacro SSAK_SET_GUARD_ENV "SSAK_INSTALL_GUARD_UNINSTALL_KEY" "${UNINSTALL_REGISTRY_KEY}"
    !endif
    !ifdef UNINSTALL_REGISTRY_KEY_2
      !insertmacro SSAK_SET_GUARD_ENV "SSAK_INSTALL_GUARD_UNINSTALL_KEY_2" "${UNINSTALL_REGISTRY_KEY_2}"
    !endif
  !endif
  ${If} $8 != 0
    nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\ssak-safe-installed-files.ps1" -Mode ${MODE} -Manifest "$PLUGINSDIR\ssak-owned-files.json"'
    Pop $8
    Pop $9
    !insertmacro SSAK_CLEAR_GUARD_ENV "SSAK_INSTALL_GUARD_ROOT"
    !ifndef BUILD_UNINSTALLER
      !ifdef INSTALL_REGISTRY_KEY
        !insertmacro SSAK_CLEAR_GUARD_ENV "SSAK_INSTALL_GUARD_INSTALL_KEY"
      !endif
      !ifdef UNINSTALL_REGISTRY_KEY
        !insertmacro SSAK_CLEAR_GUARD_ENV "SSAK_INSTALL_GUARD_UNINSTALL_KEY"
      !endif
      !ifdef UNINSTALL_REGISTRY_KEY_2
        !insertmacro SSAK_CLEAR_GUARD_ENV "SSAK_INSTALL_GUARD_UNINSTALL_KEY_2"
      !endif
    !endif
  ${Else}
    StrCpy $8 1
  ${EndIf}
!macroend

!macro SSAK_CHECK_INSTALL_DESTINATION
  !insertmacro SSAK_RUN_FILE_GUARD CheckInstall
  ${If} $8 == 2
    ${IfNot} ${Silent}
      MessageBox MB_OK|MB_ICONSTOP|MB_SETFOREGROUND "이전 설치 전환이 끝나지 않았습니다. 원본은 백업 폴더에 보관되어 있습니다. %LOCALAPPDATA%\SsakKimchi\InstallBackup 의 해당 폴더에서 restore.cmd 를 실행해 복구한 뒤 다시 설치해 주세요. 기존 제거 프로그램을 직접 실행하지 마세요." /SD IDOK
    ${EndIf}
    SetErrorLevel 87
    Quit
  ${ElseIf} $8 != 0
    ${IfNot} ${Silent}
      MessageBox MB_OK|MB_ICONSTOP "설치 폴더에 다른 파일이 있어 기존 파일을 그대로 두었습니다. 설치 폴더의 파일을 먼저 다른 위치에 복사하고 지원 안내를 확인해 주세요. 기존 제거 프로그램을 직접 실행하지 마세요." /SD IDOK
    ${EndIf}
    SetErrorLevel 87
    Quit
  ${EndIf}
!macroend

!macro SSAK_SUSPEND_VALUE KEY VALUE PENDING
  Push $0
  ReadRegStr $0 HKCU "${KEY}" "${VALUE}"
  ${If} $0 != ""
    WriteRegStr HKCU "${KEY}" "${PENDING}" "$0"
    DeleteRegValue HKCU "${KEY}" "${VALUE}"
  ${EndIf}
  Pop $0
!macroend

!macro SSAK_SUSPEND_OLD_UNINSTALLER
  !insertmacro SSAK_SUSPEND_VALUE "${UNINSTALL_REGISTRY_KEY}" "UninstallString" "SSAK_PendingUninstallString"
  !insertmacro SSAK_SUSPEND_VALUE "${UNINSTALL_REGISTRY_KEY}" "QuietUninstallString" "SSAK_PendingQuietUninstallString"
  !ifdef UNINSTALL_REGISTRY_KEY_2
    !insertmacro SSAK_SUSPEND_VALUE "${UNINSTALL_REGISTRY_KEY_2}" "UninstallString" "SSAK_PendingUninstallString"
    !insertmacro SSAK_SUSPEND_VALUE "${UNINSTALL_REGISTRY_KEY_2}" "QuietUninstallString" "SSAK_PendingQuietUninstallString"
  !endif
  DeleteRegValue HKCU "${INSTALL_REGISTRY_KEY}" "KeepShortcuts"
!macroend

!macro SSAK_PREPARE_INSTALL
  !ifmacrodef SSAK_PRE_INSTALL_EXTRA_CHECK
    !insertmacro SSAK_PRE_INSTALL_EXTRA_CHECK
  !endif
  Push $R6
  StrCpy $R6 "0"
  ReadRegStr $0 HKCU "${UNINSTALL_REGISTRY_KEY}" UninstallString
  ${If} $0 == ""
    ReadRegStr $0 HKCU "${UNINSTALL_REGISTRY_KEY}" QuietUninstallString
  ${EndIf}
  !ifdef UNINSTALL_REGISTRY_KEY_2
    ${If} $0 == ""
      ReadRegStr $0 HKCU "${UNINSTALL_REGISTRY_KEY_2}" UninstallString
    ${EndIf}
    ${If} $0 == ""
      ReadRegStr $0 HKCU "${UNINSTALL_REGISTRY_KEY_2}" QuietUninstallString
    ${EndIf}
  !endif
  ${If} $0 != ""
    StrCpy $R6 "1"
  ${EndIf}
  ${If} $R6 == "1"
    !insertmacro SSAK_RUN_FILE_GUARD PrepareTransition
    ${If} $8 == 2
      ${IfNot} ${Silent}
        MessageBox MB_OK|MB_ICONSTOP|MB_SETFOREGROUND "이전 설치 전환이 끝나지 않았습니다. 원본은 백업 폴더에 보관되어 있습니다. %LOCALAPPDATA%\SsakKimchi\InstallBackup 의 해당 폴더에서 restore.cmd 를 실행해 복구한 뒤 다시 설치해 주세요. 기존 제거 프로그램을 직접 실행하지 마세요." /SD IDOK
      ${EndIf}
      SetErrorLevel 87
      Quit
    ${ElseIf} $8 != 0
      ${IfNot} ${Silent}
        MessageBox MB_OK|MB_ICONSTOP|MB_SETFOREGROUND "설치 폴더에 링크(정션)나 알 수 없는 충돌 파일이 있어 아무것도 바꾸지 않았습니다. 설치 폴더의 파일을 먼저 다른 위치에 복사하고 지원 안내를 확인해 주세요. 기존 제거 프로그램을 직접 실행하지 마세요." /SD IDOK
      ${EndIf}
      SetErrorLevel 87
      Quit
    ${EndIf}
    !insertmacro SSAK_SUSPEND_OLD_UNINSTALLER
  ${Else}
    !insertmacro SSAK_CHECK_INSTALL_DESTINATION
  ${EndIf}
  Pop $R6
!macroend

!macro SSAK_FINISH_TRANSITION
  !insertmacro SSAK_RUN_FILE_GUARD FinishTransition
  ${If} $8 != 0
    SetErrorLevel 87
    Abort "설치 전환 백업 상태를 마무리하지 못했습니다. 원본은 백업 폴더에 있습니다."
  ${EndIf}
!macroend

!macro SSAK_DELETE_OWN_UNINSTALLER
  Push $R7
  Push $R8
  Push $R9
  StrCpy $R9 "$INSTDIR\${UNINSTALL_FILENAME}"
  ${If} ${FileExists} "$R9"
  ${AndIfNot} ${FileExists} "$R9\*.*"
    ClearErrors
    ${StdUtils.HashFile} $R8 "SHA2-256" "$EXEPATH"
    ${StdUtils.HashFile} $R7 "SHA2-256" "$R9"
    ${If} $R8 != ""
    ${AndIf} $R8 == $R7
      ClearErrors
      Delete "$R9"
    ${EndIf}
  ${EndIf}
  Pop $R9
  Pop $R8
  Pop $R7
!macroend

!macro customRemoveFiles
  !insertmacro SSAK_RUN_FILE_GUARD RemoveOwned
  ${If} $8 != 0
    SetErrorLevel 87
    Abort "설치 파일의 소유 관계를 확인할 수 없습니다. 파일은 그대로 두었습니다."
  ${EndIf}
  !insertmacro SSAK_DELETE_OWN_UNINSTALLER
!macroend
