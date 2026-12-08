; sdown 的 NSIS 安装 / 卸载钩子（tauri.release.windows.conf.json 的 bundle.windows.nsis.installerHooks）。
; 这个文件必须存成带 BOM 的 UTF-8（NSIS 3 靠 BOM 识别 UTF-8）。
;
; 1. 安装（含被动升级）、卸载之前：通过 Sysnative 64 位 PowerShell 结束安装目录里的外部附带进程
;    （sdown.exe 浏览器插件宿主、yt-dlp、ffmpeg、aria2c、deno、N_m3u8DL-RE、BBDown、gallery-dl、whisper-cli、llama-server）。
; 2. 安装时先把旧的 sdown.exe 改名为 .old/.old2（Windows 允许给运行中 exe 改名，不允许直接覆盖）；
;    装完后删除旧文件；若安装中途取消或失败，在 .onInstFailed 还原，避免留下残缺目录。
; 3. 卸载（非升级）时：清理 Chrome / Chromium / Edge 的 NativeMessagingHosts\app.captae.bridge 注册表键。
; 4. 卸载时若勾选「删除应用程序数据」（默认不勾选）：连同 %LOCALAPPDATA%\sdown\data 一并清理，
;    用户下载的视频文件夹永远不删。

!define SDOWN_HOOKS_DIR "${__FILEDIR__}"

!macro SDOWN_STOP_HELPERS
  Push $0
  InitPluginsDir
  File "/oname=$PLUGINSDIR\sdown-stop-helpers.ps1" "${SDOWN_HOOKS_DIR}\stop-helpers.ps1"
  StrCpy $0 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  ${If} ${RunningX64}
  ${AndIf} ${FileExists} "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
    StrCpy $0 "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
  ${EndIf}
  nsExec::ExecToLog '"$0" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\sdown-stop-helpers.ps1" "$INSTDIR"'
  Pop $0
  Pop $0
!macroend

!macro SDOWN_DELETE_OLD_HOST
  Delete "$INSTDIR\sdown.exe.old"
  Delete "$INSTDIR\sdown.exe.old2"
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro SDOWN_STOP_HELPERS
  !insertmacro SDOWN_DELETE_OLD_HOST
  ${If} ${FileExists} "$INSTDIR\sdown.exe"
    ClearErrors
    Rename "$INSTDIR\sdown.exe" "$INSTDIR\sdown.exe.old"
    ${If} ${Errors}
      Rename "$INSTDIR\sdown.exe" "$INSTDIR\sdown.exe.old2"
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !insertmacro SDOWN_DELETE_OLD_HOST
!macroend

Function .onInstFailed
  ${IfNot} ${FileExists} "$INSTDIR\sdown.exe"
    ${If} ${FileExists} "$INSTDIR\sdown.exe.old2"
      Rename "$INSTDIR\sdown.exe.old2" "$INSTDIR\sdown.exe"
    ${ElseIf} ${FileExists} "$INSTDIR\sdown.exe.old"
      Rename "$INSTDIR\sdown.exe.old" "$INSTDIR\sdown.exe"
    ${EndIf}
  ${EndIf}
FunctionEnd

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro SDOWN_STOP_HELPERS
  !insertmacro SDOWN_DELETE_OLD_HOST
  ${If} $UpdateMode <> 1
    DeleteRegKey HKCU "Software\Google\Chrome\NativeMessagingHosts\app.captae.bridge"
    DeleteRegKey HKCU "Software\Chromium\NativeMessagingHosts\app.captae.bridge"
    DeleteRegKey HKCU "Software\Microsoft\Edge\NativeMessagingHosts\app.captae.bridge"
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    SetShellVarContext current
    RmDir /r "$LOCALAPPDATA\sdown\data"
    RmDir "$LOCALAPPDATA\sdown"
  ${EndIf}
!macroend
