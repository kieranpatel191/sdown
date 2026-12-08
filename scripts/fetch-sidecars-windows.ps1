# 准备 Windows x64 安装包（NSIS）附带的 11 大全量外部引擎与 CLI（与 macOS 版 100% 功能齐平，零 Python / 零 Ollama 依赖）：
#
#   1. yt-dlp         官方 yt-dlp_win.zip 2026.10.26（PyInstaller 目录版，自带 Python，GPG 公钥验签）
#   2. deno           官方 deno-x86_64-pc-windows-msvc.zip 2.9.8（核对固定 SHA256 + 官方 .sha256sum）
#   3. ffmpeg         BtbN/FFmpeg-Builds win64-gpl 静态构建 n9.0.2（带 libass，支持 NVENC/AMF/QSV/libx264）
#   4. ffprobe        同上
#   5. aria2c         aria2 官方 1.37.0 win-64bit-build1（SChannel 原生 TLS）
#   6. N_m3u8DL-RE    v0.6.0-beta win-x64（DASH/HLS/直播高速引擎）
#   7. BBDown         1.6.3 win-x64（B 站 8K/杜比/弹幕高规格引擎）
#   8. gallery-dl     v1.31.10 官方独立 Win64 exe（零 Python 图集/插画引擎）
#   9. whisper-cli    whisper.cpp b5907 官方 win-x64（零 Python 本地语音转文字，目录版含 DLL）
#  10. llama-server   llama.cpp b13056 官方 win-vulkan-x64（动态后端支持 Vulkan GPU + CPU 自动回退，目录版含 DLL）
#  11. sdown          本仓库命令行（插件宿主、MCP 22 项工具、__ctrl-c 辅助进程），cargo build --release -p captae-cli
#
# 用法：powershell -ExecutionPolicy Bypass -File scripts\fetch-sidecars-windows.ps1 [-Force]
# 这个文件必须存成带 BOM 的 UTF-8（Windows PowerShell 5.1 不认没有 BOM 的 UTF-8）。
param([switch]$Force)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
Add-Type -AssemblyName System.IO.Compression.FileSystem

$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$Bin = Join-Path $Root 'apps\desktop\src-tauri\binaries'
$Win = Join-Path $Bin 'windows'
$Triple = 'x86_64-pc-windows-msvc'
$Cache = if ($env:CAPTAE_SIDECAR_CACHE) { $env:CAPTAE_SIDECAR_CACHE } else { Join-Path $Root 'target\sidecar-cache' }

$YtdlpVer = '2026.10.26'
$YtdlpBase = "https://github.com/yt-dlp/yt-dlp/releases/download/$YtdlpVer"
$YtdlpAsset = 'yt-dlp_win.zip'

$DenoVer = '2.9.8'
$DenoBase = "https://github.com/denoland/deno/releases/download/v$DenoVer"
$DenoAsset = 'deno-x86_64-pc-windows-msvc.zip'
$DenoSha256 = 'cba84b26e0df5ae7f74fc66b86a95b866872a86292ebd84fa1e959927edd93bf'

$FfmpegTag = 'autobuild-2026-10-31-12-59'
$FfmpegBuild = 'n9.0.2-39-g7adfbe40dc'
$FfmpegVer = '9.0.2'
$FfmpegBase = "https://github.com/BtbN/FFmpeg-Builds/releases/download/$FfmpegTag"
$FfmpegAsset = "ffmpeg-$FfmpegBuild-win64-gpl-9.0.zip"
$FfmpegSha256 = '693f3e224bc184b40524a62ca47526cfebaf2504414021b92fe75f677ad868b9'

$Aria2Ver = '1.37.0'
$Aria2Asset = "aria2-$Aria2Ver-win-64bit-build1.zip"
$Aria2Url = "https://github.com/aria2/aria2/releases/download/release-$Aria2Ver/$Aria2Asset"
$Aria2Sha256 = '67d015301eef0b612191212d564c5bb0a14b5b9c4796b76454276a4d28d9b288'

$ReVer = 'v0.6.0-beta'
$ReAsset = 'N_m3u8DL-RE_v0.6.0-beta_win-x64_20260629.zip'
$ReUrl = "https://github.com/nilaoda/N_m3u8DL-RE/releases/download/$ReVer/$ReAsset"
$ReSha256 = '3825fd42ee502f98a9378f6fdddb2f7822709f521806214f466db6935c950f1a'

$BbdownVer = '1.6.3'
$BbdownAsset = 'BBDown_1.6.3_20240814_win-x64.zip'
$BbdownUrl = "https://github.com/nilaoda/BBDown/releases/download/$BbdownVer/$BbdownAsset"
$BbdownSha256 = '40f1e2af0d4e74df765c6f93d2e931f9bea201d5168d0bc62dc35a54b7e0ec02'

$GalleryDlVer = '1.31.10'
$GalleryDlAsset = "gallery-dl-$GalleryDlVer-win64.exe"
$GalleryDlUrl = "https://github.com/mikf/gallery-dl/releases/download/v$GalleryDlVer/gallery-dl.exe"
$GalleryDlSha256 = 'aaeae0e65f056efe3ff8a6ea8ffe4d39ccfef712f14ac7ab8bbf04a61ed50202'

$WhisperVer = 'b5907'
$WhisperAsset = "whisper-$WhisperVer-bin-x64.zip"
$WhisperUrl = "https://github.com/ggml-org/whisper.cpp/releases/download/$WhisperVer/whisper-bin-x64.zip"
$WhisperSha256 = 'ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b'

$LlamaVer = 'b13056'
$LlamaAsset = "llama-$LlamaVer-bin-win-vulkan-x64.zip"
$LlamaUrl = "https://github.com/ggml-org/llama.cpp/releases/download/$LlamaVer/$LlamaAsset"
$LlamaSha256 = 'c969971b327c8d7b64f28a7d685fda22a94edaeb67e2710d5ff70937adcb20c5'

if (-not [Environment]::Is64BitOperatingSystem) { throw '只支持 64 位 Windows' }
New-Item -ItemType Directory -Force -Path $Bin, $Win, $Cache | Out-Null
$Tmp = Join-Path $Cache ('tmp-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $Tmp | Out-Null

function Exec([string]$Exe, [string[]]$Arguments) {
  $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { & $Exe @Arguments } finally { $ErrorActionPreference = $old }
}
function Capture([string]$Exe, [string[]]$Arguments) {
  $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { return @(& $Exe @Arguments 2>&1 | ForEach-Object { "$_" }) } finally { $ErrorActionPreference = $old }
}
function Sha256([string]$Path) { (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLowerInvariant() }

function Fetch([string]$Url, [string]$Name, [string]$Want) {
  $f = Join-Path $Cache $Name
  if ((Test-Path -LiteralPath $f) -and $Want -and ((Sha256 $f) -eq $Want) -and -not $Force) { return $f }
  Write-Host "  下载 $Name …"
  Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile "$f.part"
  Move-Item -Force -LiteralPath "$f.part" -Destination $f
  if ($Want -and ((Sha256 $f) -ne $Want)) {
    $got = Sha256 $f
    Remove-Item -Force -LiteralPath $f
    throw "$Name 校验失败（期望 $Want，实际 $got）"
  }
  return $f
}

function Get-Text([string]$Url) {
  $c = (Invoke-WebRequest -UseBasicParsing -Uri $Url).Content
  if ($c -is [byte[]]) { return [Text.Encoding]::UTF8.GetString($c) }
  return [string]$c
}

function Expand-Some([string]$Zip, [string[]]$Names, [string]$Dest) {
  $z = [IO.Compression.ZipFile]::OpenRead($Zip)
  try {
    foreach ($n in $Names) {
      $e = $z.Entries | Where-Object { $_.Name -ieq $n } | Select-Object -First 1
      if (-not $e) { throw "$Zip 里没有 $n" }
      [IO.Compression.ZipFileExtensions]::ExtractToFile($e, (Join-Path $Dest $n), $true)
    }
  } finally { $z.Dispose() }
}

# 提取目标可执行文件及 zip 里的全部同级/内层 DLL（扁平铺到目标目录，确保 Windows 无需 PATH 即可加载同目录 DLL）
function Expand-ExeAndDlls([string]$Zip, [string]$ExeName, [string]$Dest) {
  if (Test-Path -LiteralPath $Dest) { Remove-Item -Recurse -Force -LiteralPath $Dest }
  New-Item -ItemType Directory -Force -Path $Dest | Out-Null
  $z = [IO.Compression.ZipFile]::OpenRead($Zip)
  $foundExe = $false
  try {
    foreach ($e in $z.Entries) {
      if (-not $e.Name) { continue }
      if ($e.Name -ieq $ExeName -or $e.Name -like '*.dll') {
        $target = Join-Path $Dest $e.Name
        [IO.Compression.ZipFileExtensions]::ExtractToFile($e, $target, $true)
        if ($e.Name -ieq $ExeName) { $foundExe = $true }
      }
    }
  } finally { $z.Dispose() }
  if (-not $foundExe) { throw "$Zip 里没有 $ExeName" }
}

function Version-Is([string]$File, [string]$Want) {
  (-not $Force) -and (Test-Path -LiteralPath $File) -and ((Get-Content -LiteralPath $File -Raw).Trim() -eq $Want)
}

function Find-Gpg {
  $c = Get-Command gpg -ErrorAction SilentlyContinue
  if ($c) { return $c.Source }
  foreach ($p in @("$env:ProgramFiles\Git\usr\bin\gpg.exe", "${env:ProgramFiles(x86)}\Git\usr\bin\gpg.exe", "$env:ProgramFiles\GnuPG\bin\gpg.exe")) {
    if ($p -and (Test-Path -LiteralPath $p)) { return $p }
  }
  return $null
}

try {
  # ---------- 1. yt-dlp（目录版） ----------
  $ytExe = Join-Path $Win 'yt-dlp\yt-dlp.exe'
  if (-not (Version-Is (Join-Path $Win 'yt-dlp.version') $YtdlpVer) -or -not (Test-Path -LiteralPath $ytExe)) {
    Write-Host "准备 yt-dlp $YtdlpVer …"
    $sums = Join-Path $Tmp 'SHA2-256SUMS'
    Invoke-WebRequest -UseBasicParsing -Uri "$YtdlpBase/SHA2-256SUMS" -OutFile $sums
    Invoke-WebRequest -UseBasicParsing -Uri "$YtdlpBase/SHA2-256SUMS.sig" -OutFile "$sums.sig"
    $gpg = Find-Gpg
    if (-not $gpg) { throw '没有 gpg（装 Git for Windows 就有），验不了 yt-dlp 的签名' }
    New-Item -ItemType Directory -Force -Path (Join-Path $Tmp 'gnupg') | Out-Null
    Copy-Item -LiteralPath (Join-Path $Root 'crates\captae-core\assets\yt-dlp-public.key') -Destination (Join-Path $Tmp 'yt-dlp-public.key')
    Push-Location -LiteralPath $Tmp
    try {
      $null = Capture $gpg @('--homedir', 'gnupg', '--batch', '--quiet', '--import', 'yt-dlp-public.key')
      $v = Capture $gpg @('--homedir', 'gnupg', '--batch', '--verify', 'SHA2-256SUMS.sig', 'SHA2-256SUMS')
      $rc = $LASTEXITCODE
    } finally { Pop-Location }
    if ($rc -ne 0) { throw "SHA2-256SUMS 的签名验证没有通过：$($v -join ' ')" }
    Write-Host '  SHA2-256SUMS 签名验证通过（yt-dlp 官方公钥）'
    $want = (Get-Content -LiteralPath $sums | Where-Object { $_ -match "^([0-9a-f]{64})\s+\*?$([regex]::Escape($YtdlpAsset))$" } | ForEach-Object { $Matches[1] } | Select-Object -First 1)
    if (-not $want) { throw "SHA2-256SUMS 里没有 $YtdlpAsset" }
    $zip = Fetch "$YtdlpBase/$YtdlpAsset" "yt-dlp-$YtdlpVer-$YtdlpAsset" $want
    $dst = Join-Path $Win 'yt-dlp'
    if (Test-Path -LiteralPath $dst) { Remove-Item -Recurse -Force -LiteralPath $dst }
    [IO.Compression.ZipFile]::ExtractToDirectory($zip, $dst)
    Set-Content -LiteralPath (Join-Path $Win 'yt-dlp.version') -Value $YtdlpVer -Encoding ASCII
  }

  # ---------- 2. deno ----------
  $denoExe = Join-Path $Bin "deno-$Triple.exe"
  if (-not (Version-Is (Join-Path $Win 'deno.version') $DenoVer) -or -not (Test-Path -LiteralPath $denoExe)) {
    Write-Host "准备 deno $DenoVer …"
    $official = ([regex]::Match((Get-Text "$DenoBase/$DenoAsset.sha256sum"), '[0-9a-fA-F]{64}')).Value.ToLowerInvariant()
    if ($official -ne $DenoSha256) { throw "deno 官方 .sha256sum（$official）和脚本里写的（$DenoSha256）不一致" }
    $zip = Fetch "$DenoBase/$DenoAsset" "deno-$DenoVer-$DenoAsset" $DenoSha256
    Expand-Some $zip @('deno.exe') $Tmp
    Copy-Item -Force -LiteralPath (Join-Path $Tmp 'deno.exe') -Destination $denoExe
    Set-Content -LiteralPath (Join-Path $Win 'deno.version') -Value $DenoVer -Encoding ASCII
  }

  # ---------- 3 & 4. ffmpeg / ffprobe ----------
  $ffExe = Join-Path $Bin "ffmpeg-$Triple.exe"
  $fpExe = Join-Path $Bin "ffprobe-$Triple.exe"
  if (-not (Version-Is (Join-Path $Win 'ffmpeg.version') $FfmpegBuild) -or -not (Test-Path -LiteralPath $ffExe) -or -not (Test-Path -LiteralPath $fpExe)) {
    Write-Host "准备 ffmpeg $FfmpegBuild（BtbN $FfmpegTag）…"
    $sums = Get-Text "$FfmpegBase/checksums.sha256"
    $listed = ([regex]::Match($sums, "([0-9a-f]{64})\s+\*?$([regex]::Escape($FfmpegAsset))")).Groups[1].Value
    if ($listed -ne $FfmpegSha256) { throw "BtbN checksums.sha256 里 $FfmpegAsset 的值（$listed）和脚本里写的（$FfmpegSha256）不一致" }
    $zip = Fetch "$FfmpegBase/$FfmpegAsset" $FfmpegAsset $FfmpegSha256
    Expand-Some $zip @('ffmpeg.exe', 'ffprobe.exe') $Tmp
    Copy-Item -Force -LiteralPath (Join-Path $Tmp 'ffmpeg.exe') -Destination $ffExe
    Copy-Item -Force -LiteralPath (Join-Path $Tmp 'ffprobe.exe') -Destination $fpExe
    Set-Content -LiteralPath (Join-Path $Win 'ffmpeg.version') -Value $FfmpegBuild -Encoding ASCII
  }

  # ---------- 5. aria2c ----------
  $a2Exe = Join-Path $Bin "aria2c-$Triple.exe"
  if (-not (Version-Is (Join-Path $Win 'aria2c.version') $Aria2Ver) -or -not (Test-Path -LiteralPath $a2Exe)) {
    Write-Host "准备 aria2c $Aria2Ver …"
    $zip = Fetch $Aria2Url $Aria2Asset $Aria2Sha256
    Expand-Some $zip @('aria2c.exe') $Tmp
    Copy-Item -Force -LiteralPath (Join-Path $Tmp 'aria2c.exe') -Destination $a2Exe
    Set-Content -LiteralPath (Join-Path $Win 'aria2c.version') -Value $Aria2Ver -Encoding ASCII
  }

  # ---------- 6. N_m3u8DL-RE ----------
  $reExe = Join-Path $Bin "N_m3u8DL-RE-$Triple.exe"
  if (-not (Version-Is (Join-Path $Win 're.version') $ReVer) -or -not (Test-Path -LiteralPath $reExe)) {
    Write-Host "准备 N_m3u8DL-RE $ReVer …"
    $zip = Fetch $ReUrl $ReAsset $ReSha256
    Expand-Some $zip @('N_m3u8DL-RE.exe') $Tmp
    Copy-Item -Force -LiteralPath (Join-Path $Tmp 'N_m3u8DL-RE.exe') -Destination $reExe
    Set-Content -LiteralPath (Join-Path $Win 're.version') -Value $ReVer -Encoding ASCII
  }

  # ---------- 7. BBDown ----------
  $bbExe = Join-Path $Bin "BBDown-$Triple.exe"
  if (-not (Version-Is (Join-Path $Win 'bbdown.version') $BbdownVer) -or -not (Test-Path -LiteralPath $bbExe)) {
    Write-Host "准备 BBDown $BbdownVer …"
    $zip = Fetch $BbdownUrl $BbdownAsset $BbdownSha256
    Expand-Some $zip @('BBDown.exe') $Tmp
    Copy-Item -Force -LiteralPath (Join-Path $Tmp 'BBDown.exe') -Destination $bbExe
    Set-Content -LiteralPath (Join-Path $Win 'bbdown.version') -Value $BbdownVer -Encoding ASCII
  }

  # ---------- 8. gallery-dl（独立 Win64 exe，零 Python） ----------
  $gdlExe = Join-Path $Bin "gallery-dl-$Triple.exe"
  if (-not (Version-Is (Join-Path $Win 'gallery-dl.version') $GalleryDlVer) -or -not (Test-Path -LiteralPath $gdlExe)) {
    Write-Host "准备 gallery-dl $GalleryDlVer …"
    $binFile = Fetch $GalleryDlUrl $GalleryDlAsset $GalleryDlSha256
    Copy-Item -Force -LiteralPath $binFile -Destination $gdlExe
    Set-Content -LiteralPath (Join-Path $Win 'gallery-dl.version') -Value $GalleryDlVer -Encoding ASCII
  }

  # ---------- 9. whisper-cli（目录版，含 DLL） ----------
  $whDir = Join-Path $Win 'whisper-cli'
  $whExe = Join-Path $whDir 'whisper-cli.exe'
  if (-not (Version-Is (Join-Path $Win 'whisper-cli.version') $WhisperVer) -or -not (Test-Path -LiteralPath $whExe)) {
    Write-Host "准备 whisper-cli $WhisperVer …"
    $zip = Fetch $WhisperUrl $WhisperAsset $WhisperSha256
    Expand-ExeAndDlls $zip 'whisper-cli.exe' $whDir
    Set-Content -LiteralPath (Join-Path $Win 'whisper-cli.version') -Value $WhisperVer -Encoding ASCII
  }

  # ---------- 10. llama-server（目录版，含 DLL） ----------
  $llDir = Join-Path $Win 'llama-server'
  $llExe = Join-Path $llDir 'llama-server.exe'
  if (-not (Version-Is (Join-Path $Win 'llama-server.version') $LlamaVer) -or -not (Test-Path -LiteralPath $llExe)) {
    Write-Host "准备 llama-server $LlamaVer …"
    $zip = Fetch $LlamaUrl $LlamaAsset $LlamaSha256
    Expand-ExeAndDlls $zip 'llama-server.exe' $llDir
    Set-Content -LiteralPath (Join-Path $Win 'llama-server.version') -Value $LlamaVer -Encoding ASCII
  }

  # ---------- 11. sdown 命令行 ----------
  Write-Host '编译 sdown 命令行 …'
  Push-Location $Root
  try {
    Exec cargo @('build', '--release', '-p', 'captae-cli', '--quiet')
    if ($LASTEXITCODE -ne 0) { throw 'sdown 命令行编译失败' }
  } finally { Pop-Location }
  $target = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $Root 'target' }
  $sdownExe = Join-Path $Bin "sdown-$Triple.exe"
  Copy-Item -Force -LiteralPath (Join-Path $target 'release\sdown.exe') -Destination $sdownExe

  # ---------- 干净 PATH 检查（11 大工具全部可独立运行） ----------
  Write-Host '检查 11 大内置引擎与 CLI …'
  $saved = @{ PATH = $env:PATH; CAPTAE_HOME = $env:CAPTAE_HOME }
  $env:PATH = "$env:SystemRoot\System32;$env:SystemRoot"
  $env:CAPTAE_HOME = Join-Path $Tmp 'sdown-home'
  try {
    $tools = @(
      @{ n = 'yt-dlp'; p = $ytExe; a = '--version' },
      @{ n = 'deno'; p = $denoExe; a = '--version' },
      @{ n = 'ffmpeg'; p = $ffExe; a = '-version' },
      @{ n = 'ffprobe'; p = $fpExe; a = '-version' },
      @{ n = 'aria2c'; p = $a2Exe; a = '--version' },
      @{ n = 'N_m3u8DL-RE'; p = $reExe; a = '--version' },
      @{ n = 'BBDown'; p = $bbExe; a = '--version' },
      @{ n = 'gallery-dl'; p = $gdlExe; a = '--version' },
      @{ n = 'whisper-cli'; p = $whExe; a = '--help' },
      @{ n = 'llama-server'; p = $llExe; a = '--version' },
      @{ n = 'sdown'; p = $sdownExe; a = '--help' }
    )
    foreach ($t in $tools) {
      $lines = @(Capture $t.p @($t.a))
      $out = ($lines | Where-Object { $_.Trim() } | Select-Object -First 1 | Out-String).Trim()
      if ($LASTEXITCODE -ne 0 -or -not $out) { throw "  $($t.n) 运行失败（退出码 $LASTEXITCODE）：$($lines -join ' ')" }
      Write-Host ('  {0,-13} {1}' -f $t.n, $out)
    }
    $filters = (Capture $ffExe @('-hide_banner', '-filters')) -join "`n"
    if ($filters -notmatch ' subtitles ') { throw '  ffmpeg 不支持字幕烧录（缺 libass）' }
  } finally {
    $env:PATH = $saved.PATH
    $env:CAPTAE_HOME = $saved.CAPTAE_HOME
  }
  Write-Host "完成：$Bin"
} finally {
  Remove-Item -Recurse -Force -LiteralPath $Tmp -ErrorAction SilentlyContinue
}
