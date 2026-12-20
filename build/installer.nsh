# 덮어 설치할 때 옛 실행 파일과 옛 이름 바로가기가 남지 않게 정리한다.
# 바로가기는 대상이 우리 실행 파일일 때만 지운다. 다른 프로그램을 가리키는 바로가기는 건드리지 않는다.

!include LogicLib.nsh

!define SSAK_LEGACY_EXE_NAME "싹싹김치 비디오 압축기.exe"
!define SSAK_LEGACY_SHORTCUT_NAME "싹싹김치 비디오 압축기"
!define SSAK_LEGACY_PRODUCT_NAME "싹싹김치 비디오 압축기"
!define SSAK_CURRENT_PRODUCT_NAME "싹싹압축기"

# 바로가기(.lnk)가 실제로 EXPECTED_EXE 를 가리킬 때만 OUT_FLAG 에 "1" 을 넣는다.
# 읽을 수 없거나 다른 대상을 가리키면 "0" 으로 남겨 건드리지 않는다.
!macro ssakLinkPointsTo LINK EXPECTED_EXE OUT_FLAG
  StrCpy ${OUT_FLAG} "0"
  ${if} ${FileExists} "${LINK}"
  ${andIfNot} ${FileExists} "${LINK}\*.*"
    Push $0
    Push $1
    Push $2
    Push $3
    Push $4
    Push $5
    Push $6

    StrCpy $0 ""
    StrCpy $1 0
    StrCpy $2 0
    StrCpy $4 "${LINK}"
    System::Call 'ole32::CoInitialize(p 0)i.r6'
    System::Call 'ole32::CoCreateInstance(g "{00021401-0000-0000-C000-000000000046}", p 0, i 1, g "{000214F9-0000-0000-C000-000000000046}", *p.r1)i.r3'
    ${if} $3 == 0
    ${andIf} $1 != 0
      System::Call '$1->0(g "{0000010b-0000-0000-C000-000000000046}", *p.r2)i.r3'
      ${if} $3 == 0
      ${andIf} $2 != 0
        System::Call '$2->5(w r4, i 0)i.r3'
        ${if} $3 == 0
          System::Call '$1->3(w.r0, i ${NSIS_MAX_STRLEN}, p 0, i 0)i.r3'
          ${if} $3 != 0
            StrCpy $0 ""
          ${endif}
        ${endif}
        System::Call '$2->2()'
      ${endif}
      System::Call '$1->2()'
    ${endif}
    ${if} $6 == 0
    ${orIf} $6 == 1
      System::Call 'ole32::CoUninitialize()'
    ${endif}

    ${if} $0 != ""
      System::Call 'kernel32::GetFullPathNameW(w r0, i ${NSIS_MAX_STRLEN}, w.r4, p 0)i.r3'
      ${if} $3 > 0
      ${andIf} $3 < ${NSIS_MAX_STRLEN}
        System::Call 'kernel32::GetLongPathNameW(w r4, w.r1, i ${NSIS_MAX_STRLEN})i.r3'
        ${if} $3 > 0
        ${andIf} $3 < ${NSIS_MAX_STRLEN}
          StrCpy $4 $1
        ${endif}
      ${else}
        StrCpy $4 ""
      ${endif}

      StrCpy $1 "${EXPECTED_EXE}"
      System::Call 'kernel32::GetFullPathNameW(w r1, i ${NSIS_MAX_STRLEN}, w.r5, p 0)i.r3'
      ${if} $3 > 0
      ${andIf} $3 < ${NSIS_MAX_STRLEN}
        System::Call 'kernel32::GetLongPathNameW(w r5, w.r2, i ${NSIS_MAX_STRLEN})i.r3'
        ${if} $3 > 0
        ${andIf} $3 < ${NSIS_MAX_STRLEN}
          StrCpy $5 $2
        ${endif}
      ${else}
        StrCpy $5 ""
      ${endif}

      ${if} $4 != ""
      ${andIf} $5 != ""
      ${andIf} $4 == $5
        StrCpy ${OUT_FLAG} "1"
      ${endif}
    ${endif}

    Pop $6
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  ${endif}
!macroend

# 바로가기가 EXPECTED_EXE 를 가리킬 때만 지운다.
!macro ssakRemoveLinkIfPointsTo LINK EXPECTED_EXE
  Push $R9
  !insertmacro ssakLinkPointsTo "${LINK}" "${EXPECTED_EXE}" $R9
  ${if} $R9 == "1"
    WinShell::UninstShortcut "${LINK}"
    Delete "${LINK}"
  ${endif}
  Pop $R9
!macroend

# 바로가기가 OLD_EXE 를 가리키면 새 실행 파일을 가리키게 다시 만든다.
!macro ssakRepointLinkToApp LINK OLD_EXE
  Push $R9
  !insertmacro ssakLinkPointsTo "${LINK}" "${OLD_EXE}" $R9
  ${if} $R9 == "1"
    CreateShortCut "${LINK}" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "${LINK}" "${APP_ID}"
  ${endif}
  Pop $R9
!macroend

# 파일 속성의 제품 이름을 $R9 에 읽는다. 읽지 못하면 "none".
!macro ssakReadProductName FILE
  StrCpy $R9 "none"
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $7
  Push $8
  Push $9
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5
  Push $R6
  Push $R7
  Push $R8

  StrCpy $0 "${FILE}"
  System::Call 'version::GetFileVersionInfoSizeW(w "$0", *i .R1) i.R2'
  ${if} $R2 > 0
    System::Alloc $R2
    Pop $R4
    System::Call 'version::GetFileVersionInfoW(w "$0", i 0, i $R2, p R4) i.R5'
    ${if} $R5 != 0
      System::Call 'version::VerQueryValueW(p R4, w "\VarFileInfo\Translation", *p .R6, *i .R7) i.R8'
      ${if} $R8 != 0
        System::Call '*$R6(&i2 .R1, &i2 .R2)'
        IntFmt $R3 "%x" $R1
        StrLen $R5 $R3
        ${if} $R5 == 1
          StrCpy $R3 "000$R3"
        ${elseIf} $R5 == 2
          StrCpy $R3 "00$R3"
        ${elseIf} $R5 == 3
          StrCpy $R3 "0$R3"
        ${endif}
        IntFmt $R5 "%x" $R2
        StrLen $R6 $R5
        ${if} $R6 == 1
          StrCpy $R5 "000$R5"
        ${elseIf} $R6 == 2
          StrCpy $R5 "00$R5"
        ${elseIf} $R6 == 3
          StrCpy $R5 "0$R5"
        ${endif}
        StrCpy $0 "\StringFileInfo\$R3$R5\ProductName"
        System::Call 'version::VerQueryValueW(p R4, w "$0", *p .R6, *i .R7) i.R8'
        ${if} $R8 != 0
          System::Call 'kernel32::lstrcpynW(w .R9, p R6, i 260)'
        ${endif}
      ${endif}
    ${endif}
    ${if} $R4 != 0
      System::Free $R4
    ${endif}
  ${endif}

  Pop $R8
  Pop $R7
  Pop $R6
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $9
  Pop $8
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

# 옛 실행 파일이 우리 앱(제품 이름이 새 이름이거나 옛 이름)일 때만 지운다.
!macro ssakDeleteOldExeIfOurs FILE
  ${if} ${FileExists} "${FILE}"
  ${andIfNot} ${FileExists} "${FILE}\*.*"
    Push $R9
    !insertmacro ssakReadProductName "${FILE}"
    ${if} $R9 == "${SSAK_CURRENT_PRODUCT_NAME}"
    ${orIf} $R9 == "${SSAK_LEGACY_PRODUCT_NAME}"
      ClearErrors
      SetFileAttributes "${FILE}" NORMAL
      Delete "${FILE}"
      ${if} ${Errors}
        DetailPrint "Old executable is in use, leaving it: ${FILE}"
      ${endif}
    ${endif}
    Pop $R9
  ${endif}
!macroend

!macro customInstall
  # 1.0.5 까지의 바로가기 이름이 옛 실행 파일을 가리키고 있으면 새 실행 파일로 바꾼다.
  !insertmacro ssakRepointLinkToApp "$DESKTOP\${SHORTCUT_NAME}.lnk" "$INSTDIR\${SSAK_LEGACY_EXE_NAME}"
  !insertmacro ssakRepointLinkToApp "$SMPROGRAMS\${SHORTCUT_NAME}.lnk" "$INSTDIR\${SSAK_LEGACY_EXE_NAME}"

  # 1.0.4 까지 쓰던 바로가기 이름은 우리 실행 파일을 가리킬 때만 지운다.
  !insertmacro ssakRemoveLinkIfPointsTo "$DESKTOP\${SSAK_LEGACY_SHORTCUT_NAME}.lnk" "$INSTDIR\${SSAK_LEGACY_EXE_NAME}"
  !insertmacro ssakRemoveLinkIfPointsTo "$SMPROGRAMS\${SSAK_LEGACY_SHORTCUT_NAME}.lnk" "$INSTDIR\${SSAK_LEGACY_EXE_NAME}"
  !insertmacro ssakRemoveLinkIfPointsTo "$DESKTOP\${SSAK_LEGACY_SHORTCUT_NAME}.lnk" "$appExe"
  !insertmacro ssakRemoveLinkIfPointsTo "$SMPROGRAMS\${SSAK_LEGACY_SHORTCUT_NAME}.lnk" "$appExe"

  # 옛 실행 파일은 우리 앱일 때만 지운다.
  !insertmacro ssakDeleteOldExeIfOurs "$INSTDIR\${SSAK_LEGACY_EXE_NAME}"

  System::Call 'shell32::SHChangeNotify(i, i, i, i) v (0x08000000, 0x1000, 0, 0)'
!macroend
