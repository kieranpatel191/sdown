# sdown 安装、卸载之前：结束安装目录里正在运行的附带程序（installer-hooks.nsh 的 SDOWN_STOP_HELPERS 调用）。
# 这个文件必须存成带 BOM 的 UTF-8：Windows PowerShell 5.1 读不带 BOM 的脚本时按系统 ANSI 编码，中文注释会读乱。
# 要能在 Windows PowerShell 5.1 上运行（Windows 10/11 自带），不使用 PowerShell 7 专有语法。
#
# 要结束的：路径在安装目录下的 sdown.exe（浏览器拉起的插件宿主，不是桌面端子进程，桌面端关了它还在），
# 以及它们起的 yt-dlp、ffmpeg、ffprobe、aria2c、deno、N_m3u8DL-RE、BBDown、gallery-dl、whisper-cli、llama-server。
# 它们开着时文件覆盖不了，安装程序会报「Error opening file for writing」。
# 不结束的：
# - 桌面端 sdown-desktop.exe 本身：留给 Tauri 模板接下来的 CheckIfAppIsRunning（问用户，passive 模式下直接结束）。
# - 正在运行的桌面端起的附带程序（祖先里有安装目录下的 sdown-desktop.exe）：桌面端被结束时自己收拾。
# - 其他位置的程序（用户自己装的 ffmpeg、yt-dlp 等）。
# - 运行这个脚本的安装程序、卸载程序自己和上级进程（升级时原地跑 uninstall.exe 绝不能自杀）。
#
# 进程列表从 WMI（Win32_Process）取：32 位 NSIS 钩子通过 Sysnative 调 64 位 PowerShell，WMI 对 32/64 位进程路径都能读取。
param([Parameter(Mandatory = $true)][string]$InstDir)

$ErrorActionPreference = 'SilentlyContinue'
$dir = $InstDir.Replace('/', '\').TrimEnd('\') + '\'
$log = Join-Path $env:TEMP 'sdown-installer-hooks.log'
function Say([string]$s) {
  Write-Output $s
  Add-Content -LiteralPath $log -Value ((Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + ' ' + $s)
}

$all = @(Get-CimInstance -ClassName Win32_Process)
if ($all.Count -eq 0) { $all = @(Get-WmiObject -Class Win32_Process) }
$byId = @{}
foreach ($p in $all) { $byId[[int]$p.ProcessId] = $p }

function InDir($p) { [bool]($p.ExecutablePath -and $p.ExecutablePath.StartsWith($dir, [StringComparison]::OrdinalIgnoreCase)) }
function IsDesktop($p) { (InDir $p) -and ($p.Name -ieq 'sdown-desktop.exe') }
function UnderDesktop($p) {
  $seen = @{}
  $child = $p
  $q = $byId[[int]$p.ParentProcessId]
  while ($q -and -not $seen.ContainsKey([int]$q.ProcessId)) {
    if ($child.CreationDate -and $q.CreationDate -and $q.CreationDate -gt $child.CreationDate) { return $false }
    if (IsDesktop $q) { return $true }
    $seen[[int]$q.ProcessId] = $true
    $child = $q
    $q = $byId[[int]$q.ParentProcessId]
  }
  return $false
}

$mine = @{}
$child = $byId[[int]$PID]
$q = $child
while ($q -and -not $mine.ContainsKey([int]$q.ProcessId)) {
  if ($child -ne $q -and $child.CreationDate -and $q.CreationDate -and $q.CreationDate -gt $child.CreationDate) { break }
  $mine[[int]$q.ProcessId] = $true
  $child = $q
  $q = $byId[[int]$q.ParentProcessId]
}
function IsInstaller($name) { ($name -ieq 'uninstall.exe') -or ($name -ieq 'Au_.exe') }

Say ('stop helpers in ' + $dir + ' (' + $all.Count + ' processes, ' + ([IntPtr]::Size * 8) + '-bit PowerShell)')
$stopped = @()
if ($all.Count -gt 0) {
  foreach ($p in $all) {
    if ((InDir $p) -and -not (IsDesktop $p) -and -not (UnderDesktop $p) -and -not $mine.ContainsKey([int]$p.ProcessId) -and -not (IsInstaller $p.Name)) {
      Say ('stop ' + $p.Name + ' ' + $p.ProcessId)
      Stop-Process -Id ([int]$p.ProcessId) -Force
      $stopped += [int]$p.ProcessId
    }
  }
} else {
  foreach ($p in @(Get-Process)) {
    if ($p.Path -and $p.Path.StartsWith($dir, [StringComparison]::OrdinalIgnoreCase) -and $p.ProcessName -ne 'sdown-desktop' -and $p.ProcessName -ne 'uninstall' -and $p.ProcessName -ne 'Au_') {
      Say ('stop ' + $p.ProcessName + ' ' + $p.Id)
      Stop-Process -Id $p.Id -Force
      $stopped += $p.Id
    }
  }
}
if ($stopped.Count -gt 0) { Wait-Process -Id $stopped -Timeout 5 }
exit 0
