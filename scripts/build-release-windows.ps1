# 打 sdown Windows x64 安装包（NSIS）：
# 准备 11 大附带程序（scripts\fetch-sidecars-windows.ps1）→ tauri build --bundles nsis（MSVC）→ 整包体检（scripts\check-bundle-windows.ps1）。
#
# 产物：$env:CARGO_TARGET_DIR（默认 target）\release\bundle\nsis\sdown_<版本>_x64-setup.exe
# 优先使用已安装的 cargo tauri；未安装时自动使用 npx @tauri-apps/cli@2（预编译原生二进制，3 秒就绪，无需耗时编译 tauri-cli）。
# 这个文件必须存成带 BOM 的 UTF-8（Windows PowerShell 5.1 不认没有 BOM 的 UTF-8）。
param([switch]$InstallTauriCli)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$TargetDir = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $Root 'target' }

function Exec([string]$Exe, [string[]]$Arguments) {
  $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { & $Exe @Arguments } finally { $ErrorActionPreference = $old }
}
function Capture([string]$Exe, [string[]]$Arguments) {
  $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { return @(& $Exe @Arguments 2>&1 | ForEach-Object { "$_" }) } finally { $ErrorActionPreference = $old }
}

foreach ($c in 'cargo', 'rustc', 'node', 'npm', 'npx') {
  if (-not (Get-Command $c -ErrorAction SilentlyContinue)) { throw "缺少 $c" }
}
$host_ = (Capture rustc @('-vV')) | Where-Object { $_ -like 'host:*' }
if ($host_ -notmatch 'x86_64-pc-windows-msvc') { throw "Rust 默认工具链不是 x86_64-pc-windows-msvc（当前 $host_）" }

$useCargoTauri = $false
$tv = (Capture cargo @('tauri', '--version')) -join ' '
if ($LASTEXITCODE -eq 0 -and $tv) {
  $useCargoTauri = $true
} elseif ($InstallTauriCli) {
  Exec cargo @('install', 'tauri-cli', '--version', '2.11.5', '--locked')
  if ($LASTEXITCODE -ne 0) { throw 'tauri-cli 安装失败' }
  $useCargoTauri = $true
  $tv = (Capture cargo @('tauri', '--version')) -join ' '
} else {
  $tv = (Capture npx @('--yes', '@tauri-apps/cli@2', '--version')) -join ' '
  if ($LASTEXITCODE -ne 0) { throw '缺少 cargo-tauri 且 npx @tauri-apps/cli@2 不可用' }
}
Write-Host "$tv；$((Capture rustc @('--version')) -join ' ')；node $((Capture node @('--version')) -join ' ')"

# ---------- 去掉打包机本机路径与 PDB 绝对路径 ----------
$cargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $env:USERPROFILE '.cargo' }
$remaps = @("$env:USERPROFILE=~")
Get-ChildItem -Directory -ErrorAction SilentlyContinue (Join-Path $cargoHome 'registry\src') | ForEach-Object { $remaps += "$($_.FullName)=/cargo/registry" }
$git = Join-Path $cargoHome 'git\checkouts'
if (Test-Path -LiteralPath $git) { $remaps += "$git=/cargo/git" }
$remaps += "$Root=/sdown"
if ($TargetDir -ne (Join-Path $Root 'target')) { $remaps += "$TargetDir=/sdown/target" }
$rustFlags = @($remaps | ForEach-Object { "--remap-path-prefix=$_" })
$rustFlags += '-Clink-arg=/PDBALTPATH:%_PDB%'
$env:CARGO_ENCODED_RUSTFLAGS = $rustFlags -join [char]0x1f
if ($env:USERPROFILE -notmatch ' ') {
  $env:CFLAGS = ("$env:CFLAGS /d1trimfile:$env:USERPROFILE\").Trim()
  $env:CXXFLAGS = ("$env:CXXFLAGS /d1trimfile:$env:USERPROFILE\").Trim()
} else {
  Write-Host "提醒：主目录路径含空格（$env:USERPROFILE），跳过 /d1trimfile"
}
Write-Host "编译时去掉本机路径：$($remaps.Count) 条规则"

# ---------- 前端依赖 ----------
$desktop = Join-Path $Root 'apps\desktop'
if (-not (Test-Path -LiteralPath (Join-Path $desktop 'node_modules\.package-lock.json'))) {
  Push-Location $desktop
  try {
    Exec npm @('ci', '--no-audit', '--no-fund')
    if ($LASTEXITCODE -ne 0) { throw 'npm ci 失败' }
  } finally { Pop-Location }
}

# ---------- 11 大附带程序 ----------
& (Join-Path $PSScriptRoot 'fetch-sidecars-windows.ps1')

# ---------- 编译与 NSIS 打包 ----------
Push-Location (Join-Path $desktop 'src-tauri')
try {
  if ($useCargoTauri) {
    Exec cargo @('tauri', 'build', '--config', 'tauri.release.windows.conf.json', '--bundles', 'nsis')
  } else {
    Exec npx @('--yes', '@tauri-apps/cli@2', 'build', '--config', 'tauri.release.windows.conf.json', '--bundles', 'nsis')
  }
  if ($LASTEXITCODE -ne 0) { throw 'tauri build 失败' }
} finally { Pop-Location }

$ver = (Get-Content -Raw -LiteralPath (Join-Path $desktop 'src-tauri\tauri.conf.json') | ConvertFrom-Json).version
$setup = Join-Path $TargetDir "release\bundle\nsis\sdown_${ver}_x64-setup.exe"
if (-not (Test-Path -LiteralPath $setup)) { throw "没找到打出来的 $setup" }
Write-Host ''
Write-Host "打好了：$setup（$([math]::Round((Get-Item -LiteralPath $setup).Length / 1MB, 1)) MB）"
& (Join-Path $PSScriptRoot 'check-bundle-windows.ps1') -Installer $setup
exit $LASTEXITCODE
