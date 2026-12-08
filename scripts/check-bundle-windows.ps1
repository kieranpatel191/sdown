# 检查打好的 sdown Windows x64 安装程序（NSIS）：
#   1. 安装程序大小、版本（和 tauri.conf.json 对照）；装好后的大小
#   2. 11 大内置引擎与 CLI 齐不齐且在干净 PATH 下全都能跑出版本（零外部依赖）：
#      sdown.exe、yt-dlp\yt-dlp.exe、deno.exe（含 JS 执行）、ffmpeg.exe（含 libass）、ffprobe.exe、
#      aria2c.exe（含 HTTPS 验证）、N_m3u8DL-RE.exe、BBDown.exe、gallery-dl.exe、
#      whisper-cli\whisper-cli.exe、llama-server\llama-server.exe
#   3. Authenticode 签名状态提示
#   4. 正式前端构建：无演示数据、无多余图片与 sourcemap
#   5. 无调试钩子、无打包机主目录路径、无 PDB 完整路径
#   6. extension\ 插件文件夹完整且一致
#   7. LICENSE、THIRD_PARTY_NOTICES.md、licenses\ 完整
#   8. -Install 模式：静默安装 → 体检 → 静默卸载干净（安装目录、开始菜单、卸载注册表键全清）
#
# 用法：powershell -ExecutionPolicy Bypass -File scripts\check-bundle-windows.ps1 [-Installer <setup.exe>] [-InstallDir <目录>] [-Install]
# 这个文件必须存成带 BOM 的 UTF-8（Windows PowerShell 5.1 不认没有 BOM 的 UTF-8）。
param([string]$Installer, [string]$InstallDir, [switch]$Install)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$TargetDir = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $Root 'target' }
$Script:Fails = 0
$Script:Warns = 0
function Pass([string]$m) { Write-Host "  ✓ $m" }
function Fail([string]$m) { Write-Host "  ✗ $m"; $Script:Fails++ }
function Warn([string]$m) { Write-Host "  ! $m"; $Script:Warns++ }
function Section([string]$m) { Write-Host ''; Write-Host $m }
function MB([long]$b) { '{0:N1} MB' -f ($b / 1MB) }
function Capture([string]$Exe, [string[]]$Arguments) {
  $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { return @(& $Exe @Arguments 2>&1 | ForEach-Object { "$_" }) } finally { $ErrorActionPreference = $old }
}

$conf = Get-Content -Raw -LiteralPath (Join-Path $Root 'apps\desktop\src-tauri\tauri.conf.json') | ConvertFrom-Json
$wantVer = $conf.version
$fetch = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'fetch-sidecars-windows.ps1')
function Want([string]$name) { ([regex]::Match($fetch, "(?m)^\`$$name = '([^']*)'")).Groups[1].Value }
$wantYtdlp = Want 'YtdlpVer'
$wantDeno = Want 'DenoVer'
$wantFfmpeg = Want 'FfmpegVer'
$wantAria2 = Want 'Aria2Ver'
$wantGalleryDl = Want 'GalleryDlVer'

if (-not $InstallDir -and -not $Installer) {
  $Installer = Get-ChildItem -ErrorAction SilentlyContinue (Join-Path $TargetDir 'release\bundle\nsis\sdown_*-setup.exe') | Sort-Object LastWriteTime -Descending | Select-Object -First 1 -ExpandProperty FullName
  if (-not $Installer) { Write-Host '找不到安装程序（target\release\bundle\nsis\ 里没有 sdown_*-setup.exe）'; exit 2 }
}

$tmpBase = if ($env:CHECK_BUNDLE_TMP) { $env:CHECK_BUNDLE_TMP } else { Join-Path $Root 'target\check-bundle' }
$Work = Join-Path $tmpBase ('win-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Force -Path $Work | Out-Null
$uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\sdown'
$dirKey = 'HKCU:\Software\Sky · SOPC\sdown'
$dirKeyBefore = if (Test-Path $dirKey) { (Get-ItemProperty -Path $dirKey -ErrorAction SilentlyContinue).'(default)' } else { $null }
$dirKeyExisted = Test-Path $dirKey
$installedHere = $false
$touchedDirKey = $false

try {
  # ---------- 1. 安装程序 ----------
  Section '1. 安装程序'
  if ($Installer) {
    $item = Get-Item -LiteralPath $Installer
    Write-Host "检查 $($item.Name)"
    Pass "安装程序 $(MB $item.Length)（$($item.Length) 字节）"
    $pv = $item.VersionInfo.ProductVersion
    if ($pv -and $pv.StartsWith($wantVer)) { Pass "版本 $pv" } else { Fail "版本 $pv（tauri.conf.json 是 $wantVer）" }
  }
  if ($InstallDir) {
    $D = (Resolve-Path -LiteralPath $InstallDir).Path
    Pass "检查已安装目录 $D"
  } elseif ($Install) {
    if (Test-Path $uninstallKey) { Write-Host '这台电脑上已经装着 sdown，静默安装会把它换掉；改用 -InstallDir 或先卸载'; exit 2 }
    $D = Join-Path $Work 'install'
    $touchedDirKey = $true
    $p = Start-Process -FilePath $Installer -ArgumentList @('/S', "/D=$D") -Wait -PassThru
    if ($p.ExitCode -ne 0) { Fail "静默安装失败（退出码 $($p.ExitCode)）"; exit 1 }
    $installedHere = $true
    Pass "静默安装到 $D"
  } else {
    $7z = (Get-Command 7z -ErrorAction SilentlyContinue).Source
    if (-not $7z -and (Test-Path "$env:ProgramFiles\7-Zip\7z.exe")) { $7z = "$env:ProgramFiles\7-Zip\7z.exe" }
    if (-not $7z) { Write-Host '没有 7-Zip，解不开安装程序；请用 -Install 或 -InstallDir'; exit 2 }
    $x = Join-Path $Work 'extract'
    $null = Capture $7z @('x', '-y', "-o$x", $Installer)
    if ($LASTEXITCODE -ne 0) { Fail '7-Zip 解不开安装程序'; exit 1 }
    $main = Get-ChildItem -LiteralPath $x -Recurse -Filter 'sdown-desktop.exe' | Select-Object -First 1
    if (-not $main) { Fail '解出来的文件里没有 sdown-desktop.exe'; exit 1 }
    $D = $main.DirectoryName
    Pass "用 7-Zip 解到临时目录（$($D.Substring($x.Length).TrimStart('\'))）"
  }
  $size = (Get-ChildItem -LiteralPath $D -Recurse -File | Measure-Object -Sum Length).Sum
  Pass "装好以后约 $(MB $size)"

  # ---------- 2. 11 大附带引擎与 CLI ----------
  Section '2. 11 大内置引擎与 CLI（干净 PATH + 隔离 CAPTAE_HOME）'
  $saved = @{ PATH = $env:PATH; CAPTAE_HOME = $env:CAPTAE_HOME; DENO_NO_UPDATE_CHECK = $env:DENO_NO_UPDATE_CHECK }
  $env:PATH = "$env:SystemRoot\System32;$env:SystemRoot;$env:SystemRoot\System32\WindowsPowerShell\v1.0"
  $env:CAPTAE_HOME = Join-Path $Work 'sdown-home'
  $env:DENO_NO_UPDATE_CHECK = '1'
  try {
    function Check-Tool([string]$name, [string]$path, [string]$arg, [string]$want) {
      if (-not (Test-Path -LiteralPath $path)) { Fail "${name}：没有（$($path.Substring($D.Length).TrimStart('\'))）"; return }
      $lines = @(Capture $path @($arg))
      $rc = $LASTEXITCODE
      $out = ($lines | Where-Object { $_.Trim() } | Select-Object -First 1)
      if ($rc -ne 0 -or -not $out) { Fail "${name}：运行失败（rc=$rc）：$($lines -join ' ')" }
      elseif ($want -and $out -notlike "*$want*") { Fail "${name}：$out（期望含 $want）" }
      else { Pass "${name}：$out" }
    }
    Check-Tool 'sdown' (Join-Path $D 'sdown.exe') '--help' "sdown $wantVer"
    Check-Tool 'yt-dlp' (Join-Path $D 'yt-dlp\yt-dlp.exe') '--version' $wantYtdlp
    Check-Tool 'deno' (Join-Path $D 'deno.exe') '--version' "deno $wantDeno"
    Check-Tool 'ffmpeg' (Join-Path $D 'ffmpeg.exe') '-version' "version n$wantFfmpeg"
    Check-Tool 'ffprobe' (Join-Path $D 'ffprobe.exe') '-version' "version n$wantFfmpeg"
    Check-Tool 'aria2c' (Join-Path $D 'aria2c.exe') '--version' "aria2 version $wantAria2"
    Check-Tool 'N_m3u8DL-RE' (Join-Path $D 'N_m3u8DL-RE.exe') '--version' ''
    Check-Tool 'BBDown' (Join-Path $D 'BBDown.exe') '--version' ''
    Check-Tool 'gallery-dl' (Join-Path $D 'gallery-dl.exe') '--version' $wantGalleryDl
    Check-Tool 'whisper-cli' (Join-Path $D 'whisper-cli\whisper-cli.exe') '--help' ''
    Check-Tool 'llama-server' (Join-Path $D 'llama-server\llama-server.exe') '--version' ''

    if (Test-Path -LiteralPath (Join-Path $D 'deno.exe')) {
      $js = (Capture (Join-Path $D 'deno.exe') @('eval', 'console.log(6 * 7)')) | Select-Object -Last 1
      if ($js -eq '42') { Pass 'deno 能跑 JS' } else { Fail "deno 跑不了 JS：$js" }
    }
    if (Test-Path -LiteralPath (Join-Path $D 'ffmpeg.exe')) {
      $f = (Capture (Join-Path $D 'ffmpeg.exe') @('-hide_banner', '-filters')) -join "`n"
      if ($f -match ' subtitles ') { Pass 'ffmpeg 带 libass（能烧录字幕）' } else { Fail 'ffmpeg 不支持字幕烧录（缺 libass）' }
    }
    if (Test-Path -LiteralPath (Join-Path $D 'aria2c.exe')) {
      $dl = Join-Path $Work 'aria2-test'
      $null = Capture (Join-Path $D 'aria2c.exe') @('-q', '--allow-overwrite=true', '-d', $dl, '-o', 'COPYING', 'https://raw.githubusercontent.com/aria2/aria2/master/COPYING')
      if ($LASTEXITCODE -eq 0 -and (Test-Path (Join-Path $dl 'COPYING'))) { Pass 'aria2c 能下载 HTTPS（Windows SChannel）' } else { Warn 'aria2c 下载 HTTPS 测试地址未成功（网络受限？）' }
    }
  } finally {
    $env:PATH = $saved.PATH; $env:CAPTAE_HOME = $saved.CAPTAE_HOME; $env:DENO_NO_UPDATE_CHECK = $saved.DENO_NO_UPDATE_CHECK
  }
  $mainExe = Join-Path $D 'sdown-desktop.exe'
  if (Test-Path -LiteralPath $mainExe) { Pass '桌面端主程序 sdown-desktop.exe 在（不运行它）' } else { Fail '桌面端主程序 sdown-desktop.exe 不在' }
  $extra = Get-ChildItem -LiteralPath $D -File -Filter '*.dll' | Select-Object -ExpandProperty Name
  if ($extra) { Warn "安装目录根上有 DLL：$($extra -join ' ')（应仅位于 whisper-cli/llama-server/yt-dlp 子目录）" } else { Pass '安装目录根上没有多出来的 DLL' }

  # ---------- 3. 签名 ----------
  Section '3. 签名'
  foreach ($f in @($Installer, $mainExe) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }) {
    $s = Get-AuthenticodeSignature -LiteralPath $f
    if ($s.Status -eq 'Valid') { Pass "$(Split-Path -Leaf $f) 已签名（$($s.SignerCertificate.Subject)）" }
    else { Warn "$(Split-Path -Leaf $f) 未带 Authenticode 证书（$($s.Status)）：首次安装如遇 SmartScreen 拦截，点「更多信息 › 仍要运行」；应用内更新由 minisign 验签保护" }
  }

  # ---------- 4. 正式构建 ----------
  Section '4. 正式构建，没有演示数据'
  $latin1 = [Text.Encoding]::GetEncoding(28591)
  function Bytes-Text([string]$p) { $latin1.GetString([IO.File]::ReadAllBytes($p)) }
  if (Test-Path -LiteralPath $mainExe) {
    $mainText = Bytes-Text $mainExe
    $embedded = @([regex]::Matches($mainText, '/assets/[A-Za-z0-9_.-]+\.(js|css|jpg|jpeg|png|webp|gif|svg|woff2|mp4|webm)') | ForEach-Object { $_.Value } | Sort-Object -Unique)
    if ($embedded.Count -eq 0) { Fail '在桌面端里找不到嵌进去的前端文件名（/assets/…）' }
    else {
      Pass "嵌进桌面端的前端文件 $($embedded.Count) 个"
      $allowed = Get-ChildItem -ErrorAction SilentlyContinue (Join-Path $Root 'apps\desktop\src\assets\img\onboarding') | ForEach-Object { $_.BaseName }
      $stray = @($embedded | Where-Object { $_ -match '\.(jpg|jpeg|png|webp|gif|mp4|webm)$' } | ForEach-Object { Split-Path -Leaf $_ } | Where-Object { $b = $_; -not ($allowed | Where-Object { $b -like "$_-*" }) })
      if ($stray.Count) { Fail "嵌进去的图片里有上手引导剧照以外的：$($stray -join ' ')" } else { Pass '图片只有上手引导的剧照' }
      if ($embedded | Where-Object { $_ -match '^/assets/index-[A-Za-z0-9_-]+\.js$' }) { Pass '是正式构建（index.html + 分开的 js/css）' } else { Fail '没找到正式构建的 index-*.js' }
    }
  }
  $odd = Get-ChildItem -LiteralPath $D -Recurse -File | Where-Object { $_.Name -like '*mock*' -or $_.Extension -eq '.map' -or $_.Name -eq '.DS_Store' -or $_.FullName -like '*\dev\img\*' } | Select-Object -First 5 -ExpandProperty Name
  if ($odd) { Fail "安装目录里有不该有的文件：$($odd -join ' ')" } else { Pass '安装目录里没有 .DS_Store、mock、dev\img、source map' }

  # ---------- 5. 调试钩子和本机路径 ----------
  Section '5. 调试钩子和本机路径'
  foreach ($b in @($mainExe, (Join-Path $D 'sdown.exe'))) {
    if (-not (Test-Path -LiteralPath $b)) { continue }
    $t = Bytes-Text $b
    $name = Split-Path -Leaf $b
    $hits = @([regex]::Matches($t, 'CAPTAE_TEST_[A-Z_]+|login-test\.json|clip-test\.json|eval\.js') | ForEach-Object { $_.Value } | Sort-Object -Unique)
    if ($hits.Count) { Fail "$name 里有调试钩子：$($hits -join ' ')" } else { Pass "$name 里没有调试钩子" }
    $n = [regex]::Matches($t, '(?i)[a-z]:[\\/]Users[\\/](?!Public[\\/]|Default[\\/])[^\\/\x00"]+[\\/]').Count
    $n += [regex]::Matches($t, '(?i)[a-z]\x00:\x00\\\x00U\x00s\x00e\x00r\x00s\x00\\\x00').Count
    if ($n -eq 0) { Pass "$name 里没有打包机器的主目录路径" } else { Fail "$name 里有 $n 处主目录路径（请用 build-release-windows.ps1 编译）" }
    $pdb = @([regex]::Matches($t, '(?i)[a-z]:\\[^\x00]{0,200}?\.pdb') | ForEach-Object { $_.Value })
    if ($pdb.Count) { Fail "$name 里写着 PDB 的完整路径（$($pdb.Count) 处）" } else { Pass "$name 里没有 PDB 完整路径" }
  }

  # ---------- 6. 浏览器插件文件夹 ----------
  Section '6. 浏览器插件文件夹（extension）'
  function Tree-Hash([string]$dir) {
    Get-ChildItem -LiteralPath $dir -Recurse -File | Sort-Object FullName | ForEach-Object { $_.FullName.Substring($dir.Length).Replace('\', '/') + ' ' + (Get-FileHash -Algorithm SHA256 -LiteralPath $_.FullName).Hash }
  }
  $ext = Join-Path $D 'extension'
  if (-not (Test-Path -LiteralPath (Join-Path $ext 'manifest.json'))) { Fail '没有插件文件夹或 manifest.json' }
  else {
    Pass "插件文件夹在，manifest 版本 $((Get-Content -Raw -LiteralPath (Join-Path $ext 'manifest.json') | ConvertFrom-Json).version)"
    if ((Test-Path (Join-Path $ext 'popup\index.html')) -and (Test-Path (Join-Path $ext 'popup\assets\popup.js'))) { Pass 'popup\ 有构建产物' } else { Fail 'popup\ 里没有构建产物' }
    $src = Get-ChildItem -LiteralPath $ext -Recurse | Where-Object { $_.Name -like '*.ts' -or $_.Name -like '*.tsx' -or $_.Name -eq 'node_modules' -or $_.Name -like '*.map' -or $_.Name -eq 'package.json' } | Select-Object -ExpandProperty Name
    if ($src) { Fail "插件文件夹里有源码或开发文件：$($src -join ' ')" } else { Pass '插件文件夹里没有源码、node_modules、source map' }
    if (Compare-Object @(Tree-Hash $ext) @(Tree-Hash (Join-Path $Root 'extension'))) { Warn '和仓库里的 extension\ 不一样（可能为行尾差异）' } else { Pass '和仓库里的 extension\ 一样' }
  }

  # ---------- 7. 许可证 ----------
  Section '7. 许可证和第三方声明'
  if (Test-Path -LiteralPath (Join-Path $D 'THIRD_PARTY_NOTICES.md')) { Pass 'THIRD_PARTY_NOTICES.md 在' } else { Fail '没有 THIRD_PARTY_NOTICES.md' }
  $lic = Join-Path $D 'LICENSE'
  if ((Test-Path -LiteralPath $lic) -and ((Get-Content -LiteralPath $lic -Raw) -replace "`r", '') -eq ((Get-Content -LiteralPath (Join-Path $Root 'LICENSE') -Raw) -replace "`r", '')) { Pass 'LICENSE（AGPL-3.0）在' } else { Fail '没有 LICENSE 或内容不一致' }
  $missing = @('yt-dlp', 'ffmpeg', 'aria2', 'deno') | Where-Object { -not (Test-Path -LiteralPath (Join-Path $D "licenses\$_")) }
  if (-not (Test-Path -LiteralPath (Join-Path $D 'licenses\README.md'))) { Fail '没有 licenses\README.md' } elseif ($missing) { Fail "licenses\ 里缺：$($missing -join ' ')" } else { Pass 'licenses\ 在，各组件目录齐全' }
  if (Test-Path -LiteralPath (Join-Path $D 'yt-dlp\_internal\THIRD_PARTY_LICENSES.txt')) { Pass 'yt-dlp 目录版自带的 THIRD_PARTY_LICENSES.txt 在' } else { Fail 'yt-dlp\_internal\THIRD_PARTY_LICENSES.txt 不在' }

  # ---------- 8. 卸载（仅 -Install 模式） ----------
  if ($installedHere) {
    Section '8. 卸载'
    $un = Join-Path $D 'uninstall.exe'
    if (-not (Test-Path -LiteralPath $un)) { Fail '安装目录里没有 uninstall.exe' }
    else {
      $p = Start-Process -FilePath $un -ArgumentList @('/S') -Wait -PassThru
      for ($i = 0; $i -lt 60 -and (Test-Path -LiteralPath $mainExe); $i++) { Start-Sleep -Seconds 1 }
      Start-Sleep -Seconds 2
      $left = @(Get-ChildItem -LiteralPath $D -Recurse -Force -ErrorAction SilentlyContinue | Select-Object -First 5 | ForEach-Object { $_.FullName.Substring($D.Length) })
      if (-not (Test-Path -LiteralPath $D) -or $left.Count -eq 0) { Pass '安装目录删干净了' } else { Fail "卸载后安装目录里还有：$($left -join ' ')" }
      if (Test-Path $uninstallKey) { Fail '卸载登记还在（HKCU\…\Uninstall\sdown）' } else { Pass '卸载登记删掉了' }
      $sm = Join-Path ([Environment]::GetFolderPath('Programs')) 'sdown'
      if (Test-Path -LiteralPath $sm) { Fail "开始菜单里的 sdown 还在（$sm）" } else { Pass '开始菜单里的 sdown 删掉了' }
      $installedHere = $false
    }
  }
} finally {
  if ($installedHere -and (Test-Path -LiteralPath (Join-Path $D 'uninstall.exe'))) {
    Start-Process -FilePath (Join-Path $D 'uninstall.exe') -ArgumentList @('/S') -Wait | Out-Null
    Start-Sleep -Seconds 5
  }
  if ($touchedDirKey) {
    if (-not $dirKeyExisted) { Remove-Item -Path $dirKey -Recurse -Force -ErrorAction SilentlyContinue }
    elseif ($null -ne $dirKeyBefore) { Set-ItemProperty -Path $dirKey -Name '(default)' -Value $dirKeyBefore -ErrorAction SilentlyContinue }
    else { Remove-ItemProperty -Path $dirKey -Name '(default)' -ErrorAction SilentlyContinue }
    $now = if (Test-Path $dirKey) { (Get-ItemProperty -Path $dirKey -ErrorAction SilentlyContinue).'(default)' } else { $null }
    if ($now -and $now.StartsWith($Work, [StringComparison]::OrdinalIgnoreCase)) { Fail "安装目录记录还指着临时目录（$dirKey = $now）" }
  }
  Remove-Item -Recurse -Force -LiteralPath $Work -ErrorAction SilentlyContinue
}

Write-Host ''
if ($Script:Fails -eq 0) { Write-Host "全部通过（提醒 $($Script:Warns) 条）"; exit 0 }
Write-Host "没过 $($Script:Fails) 项（提醒 $($Script:Warns) 条）"
exit 1
