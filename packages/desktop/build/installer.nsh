; Windows NSIS installer overrides for AI Chat Desktop.
; Fixes two upgrade bugs in electron-builder's default NSIS templates:
; 1. Cross-drive atomic rename during upgrades (un.atomicRMDir renaming $INSTDIR to $PLUGINSDIR\old-install)
;    fails when the app is installed on a different drive than TEMP (e.g. E:\Program Files\... vs C:\Users\...\Temp),
;    causing a misleading "cannot be closed" error and leftover files.
; 2. App stays resident in the system tray because its close handler intercepts WM_CLOSE, so upgrades need
;    to terminate the tray process and clear uninstallerIcon.ico attributes before writing.

!macro AICHAT_FIND_RUNNING _OUT
  !ifdef INSTALL_MODE_PER_ALL_USERS
    nsExec::Exec `"$CmdPath" /C tasklist /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${APP_EXECUTABLE_FILENAME}\""`
  !else
    ${if} $installMode == "all"
      nsExec::Exec `"$CmdPath" /C tasklist /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${APP_EXECUTABLE_FILENAME}\""`
    ${else}
      nsExec::Exec `"$CmdPath" /C tasklist /FI "USERNAME eq %USERNAME%" /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${APP_EXECUTABLE_FILENAME}\""`
    ${endIf}
  !endif
  Pop ${_OUT}
!macroend

!macro AICHAT_KILL_RUNNING _FORCE
  Push $0
  !if ${_FORCE} == 1
    StrCpy $0 "/F /T"
  !else
    StrCpy $0 ""
  !endif
  !ifdef INSTALL_MODE_PER_ALL_USERS
    nsExec::Exec `taskkill $0 /IM "${APP_EXECUTABLE_FILENAME}"`
  !else
    ${if} $installMode == "all"
      nsExec::Exec `taskkill $0 /IM "${APP_EXECUTABLE_FILENAME}"`
    ${else}
      nsExec::Exec `"$CmdPath" /C taskkill $0 /IM "${APP_EXECUTABLE_FILENAME}" /FI "USERNAME eq %USERNAME%"`
    ${endIf}
  !endif
  Pop $0
  Pop $0
!macroend

!ifndef BUILD_UNINSTALLER
  ; Pre-uninstall an older installation that lives on a different drive from $TEMP
  ; without passing --updated, so the old uninstaller skips its broken cross-drive
  ; un.atomicRMDir rename and removes files in place while keeping user data.
  !macro AICHAT_PREUNINSTALL_CROSS_DRIVE _ROOT_KEY
    Push $R0
    Push $R1
    Push $R2
    Push $R3
    Push $R4
    Push $R5
    Push $R7
    Push $R8
    ClearErrors

    StrCpy $R1 ""
    !insertmacro readReg $R1 "${_ROOT_KEY}" "${UNINSTALL_REGISTRY_KEY}" UninstallString
    !ifdef UNINSTALL_REGISTRY_KEY_2
      ${if} $R1 == ""
        !insertmacro readReg $R1 "${_ROOT_KEY}" "${UNINSTALL_REGISTRY_KEY_2}" UninstallString
      ${endIf}
    !endif

    ${if} $R1 != ""
      !insertmacro GetInQuotes $R2 "$R1"
      StrCpy $R3 ""
      !insertmacro readReg $R3 "${_ROOT_KEY}" "${INSTALL_REGISTRY_KEY}" InstallLocation
      ${if} $R3 == ""
      ${andIf} $R2 != ""
        Push $R2
        Call GetFileParent
        Pop $R3
      ${endIf}

      ${if} $R3 != ""
      ${andIf} $R2 != ""
      ${andIf} ${FileExists} "$R2"
        StrCpy $R4 "$R3" 2
        StrCpy $R5 "$TEMP" 2
        StrCpy $R7 "$R3"
        StrCpy $R8 "${_ROOT_KEY}"
        ${if} $R4 != $R5
          StrCpy $R0 "/allusers"
          ${if} $installMode == "CurrentUser"
          ${orIf} $R8 == "HKEY_CURRENT_USER"
            StrCpy $R0 "/currentuser"
          ${endIf}
          StrCpy $R1 "$PLUGINSDIR\legacy-uninstaller.exe"
          !insertmacro copyFile "$R2" "$R1"
          ${if} ${FileExists} "$R1"
            ; Deliberately omit upgrade/delete-data flags so the legacy uninstaller:
            ; - skips un.atomicRMDir cross-drive Rename failure;
            ; - preserves %APPDATA% user data;
            ; - keeps explicit data when supported via /KEEP_APP_DATA.
            ExecWait '"$R1" /S /KEEP_APP_DATA $R0 _?=$R7' $R0
            Sleep 300
            Delete "$R1"
          ${endIf}
        ${endIf}
      ${endIf}
    ${endIf}

    Pop $R8
    Pop $R7
    Pop $R5
    Pop $R4
    Pop $R3
    Pop $R2
    Pop $R1
    Pop $R0
  !macroend
!endif

!macro customCheckAppRunning
  !ifndef BUILD_UNINSTALLER
    !insertmacro AICHAT_FIND_RUNNING $R0
    ${if} $R0 == 0
      DetailPrint "$(appClosing)"
      !insertmacro AICHAT_KILL_RUNNING 0
      Sleep 400
      !insertmacro AICHAT_FIND_RUNNING $R0
      ${if} $R0 == 0
        ; Graceful close was intercepted (e.g. close-to-tray); force terminate the tray process.
        !insertmacro AICHAT_KILL_RUNNING 1
        Sleep 600
      ${endIf}

      StrCpy $R1 0
      !define _AICHAT_LOOP_LABEL "aichat_check_running_loop_${__LINE__}"
      ${_AICHAT_LOOP_LABEL}:
        IntOp $R1 $R1 + 1
        !insertmacro AICHAT_FIND_RUNNING $R0
        ${if} $R0 == 0
          Sleep 800
          !insertmacro AICHAT_KILL_RUNNING 1
          Sleep 600
          !insertmacro AICHAT_FIND_RUNNING $R0
          ${if} $R0 == 0
            ${if} $R1 > 2
              MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY ${_AICHAT_LOOP_LABEL}
              Quit
            ${else}
              Goto ${_AICHAT_LOOP_LABEL}
            ${endIf}
          ${endIf}
        ${endIf}
      !undef _AICHAT_LOOP_LABEL
    ${endIf}

    ; Prepare legacy cross-drive installation and clear locked/readonly uninstaller icon before file extraction.
    !insertmacro AICHAT_PREUNINSTALL_CROSS_DRIVE SHELL_CONTEXT
    ${if} $installMode == "all"
      !insertmacro AICHAT_PREUNINSTALL_CROSS_DRIVE HKEY_CURRENT_USER
    ${endIf}

    ${if} ${FileExists} "$INSTDIR\uninstallerIcon.ico"
      SetFileAttributes "$INSTDIR\uninstallerIcon.ico" NORMAL
      Delete "$INSTDIR\uninstallerIcon.ico"
    ${endIf}
  !else
    !insertmacro AICHAT_FIND_RUNNING $R0
    ${if} $R0 == 0
      !insertmacro AICHAT_KILL_RUNNING 1
      Sleep 500
    ${endIf}
  !endif
!macroend

!macro customRemoveFiles
  StrCpy $R4 "$INSTDIR" 2
  StrCpy $R5 "$PLUGINSDIR" 2
  ; Only use electron-builder's atomic rename on same-drive upgrades.
  ; On cross-drive upgrades (e.g. E:\Program Files\... vs C:\Users\...\Temp)
  ; rename fails across volumes, so remove files in place instead.
  ${if} ${isUpdated}
  ${andIf} $R4 == $R5
    CreateDirectory "$PLUGINSDIR\old-install"
    Push ""
    Call un.atomicRMDir
    Pop $R0
    ${if} $R0 != 0
      DetailPrint "File is busy, aborting: $R0"
      Push ""
      Call un.restoreFiles
      Pop $R0
      Abort `Can't rename "$INSTDIR" to "$PLUGINSDIR\old-install".`
    ${endIf}
  ${endIf}

  SetOutPath $TEMP
  ${if} ${FileExists} "$INSTDIR\uninstallerIcon.ico"
    SetFileAttributes "$INSTDIR\uninstallerIcon.ico" NORMAL
  ${endIf}
  RMDir /r $INSTDIR
!macroend
