; AI Chat's hooks for the pinned electron-builder NSIS templates.
!include FileFunc.nsh

!macro AICHAT_CLOSE_APP _DIR
  ${if} ${FileExists} "${_DIR}\${APP_EXECUTABLE_FILENAME}"
    Push $R0
    ; Pass the path as data, and leave other installations with the same executable name alone.
    System::Call 'kernel32::SetEnvironmentVariable(w "AICHAT_NSIS_APP_EXE", w "${_DIR}\${APP_EXECUTABLE_FILENAME}")'
    ${Do}
      nsExec::Exec /TIMEOUT=15000 `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command " \
        $$ErrorActionPreference = 'Stop'; $$app = [IO.Path]::GetFullPath($$env:AICHAT_NSIS_APP_EXE); \
        function Find-App { Get-CimInstance Win32_Process | Where-Object ExecutablePath -EQ $$app }; \
        $$running = @(Find-App); if (!$$running.Count) { exit 0 }; \
        $$running | ForEach-Object { Get-Process -Id $$_.ProcessId -ErrorAction SilentlyContinue | ForEach-Object { [void]$$_.CloseMainWindow() } }; \
        Start-Sleep -Milliseconds 400; \
        Find-App | ForEach-Object { Get-Process -Id $$_.ProcessId -ErrorAction SilentlyContinue | Stop-Process -Force }; \
        $$deadline = [DateTime]::UtcNow.AddSeconds(4); \
        while (@(Find-App).Count) { if ([DateTime]::UtcNow -ge $$deadline) { exit 1 }; Start-Sleep -Milliseconds 200 }"`
      Pop $R0
      ${If} $R0 == 0
        ${ExitDo}
      ${EndIf}
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY +3
      SetErrorLevel 2
      Quit
    ${Loop}
    Pop $R0
  ${endIf}
!macroend

!macro AICHAT_REMOVE_ICON
  ${if} ${FileExists} "$INSTDIR\uninstallerIcon.ico"
    SetFileAttributes "$INSTDIR\uninstallerIcon.ico" NORMAL
    Delete "$INSTDIR\uninstallerIcon.ico"
    ${if} ${FileExists} "$INSTDIR\uninstallerIcon.ico"
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $INSTDIR\uninstallerIcon.ico" /SD IDOK
      SetErrorLevel 2
      Quit
    ${endIf}
  ${endIf}
!macroend

!macro customCheckAppRunning
  !insertmacro AICHAT_CLOSE_APP $INSTDIR
!macroend

!macro customLegacyUpgradeArgs _OLD_DIR _ARGS
  ; The parent installer must not hold its working directory open during uninstall.
  SetOutPath $TEMP
  ; A reinstall can choose a new destination. Close the actual old installation, too.
  ${if} "${_OLD_DIR}" != "$INSTDIR"
    !insertmacro AICHAT_CLOSE_APP ${_OLD_DIR}
  ${endIf}
  ${if} ${FileExists} "${_OLD_DIR}\uninstallerIcon.ico"
    SetFileAttributes "${_OLD_DIR}\uninstallerIcon.ico" NORMAL
  ${endIf}
  Push $R4
  Push $R5
  ${GetRoot} "${_OLD_DIR}" $R4
  ${GetRoot} "$PLUGINSDIR" $R5
  ${if} $R4 == $R5
    StrCpy ${_ARGS} "${_ARGS} --updated"
  ${endIf}
  ; Older uninstallers interpret --updated as an atomic rename. Omit it across
  ; drives; our released installers don't enable DELETE_APP_DATA_ON_UNINSTALL.
  Pop $R5
  Pop $R4
!macroend

!macro customBeforeInstallFiles
  !insertmacro AICHAT_REMOVE_ICON
!macroend

!macro customRemoveFiles
  ${GetRoot} "$INSTDIR" $R4
  ${GetRoot} "$PLUGINSDIR" $R5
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
  ${else}
    ; If the icon is still locked, leave the uninstaller and its registry entries for a retry.
    !insertmacro AICHAT_REMOVE_ICON
  ${endIf}

  SetOutPath $TEMP
  ClearErrors
  RMDir /r "$INSTDIR"
  ${if} ${Errors}
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $INSTDIR" /SD IDOK
    SetErrorLevel 2
    Quit
  ${endIf}
!macroend
