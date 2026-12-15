# Pinned FFmpeg LGPL build fetcher with mandatory SHA-256 verification (fail-closed).
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts/fetch-ffmpeg.ps1
#   powershell -ExecutionPolicy Bypass -File scripts/fetch-ffmpeg.ps1 -VerifyOnly
param(
  [switch]$VerifyOnly
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Get-Sha256Hex {
  param([Parameter(Mandatory = $true)][string]$FilePath)
  if (-not (Test-Path -LiteralPath $FilePath -PathType Leaf)) {
    throw "File not found for SHA-256 check: $FilePath"
  }
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $stream = [System.IO.File]::OpenRead($FilePath)
    try {
      $hashBytes = $sha.ComputeHash($stream)
      return ([System.BitConverter]::ToString($hashBytes) -replace '-', '').ToLowerInvariant()
    } finally {
      $stream.Dispose()
    }
  } finally {
    $sha.Dispose()
  }
}

function Assert-ValidSha256 {
  param(
    [Parameter(Mandatory = $true)][string]$Value,
    [Parameter(Mandatory = $true)][string]$Label
  )
  if ([string]::IsNullOrWhiteSpace($Value) -or $Value -notmatch '^[0-9a-fA-F]{64}$') {
    throw "Fail-closed: $Label must be a pinned 64-character hex SHA-256 digest (got '$Value')."
  }
}

function Assert-Sha256Match {
  param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [Parameter(Mandatory = $true)][string]$ExpectedSha256,
    [Parameter(Mandatory = $true)][string]$Label
  )
  Assert-ValidSha256 -Value $ExpectedSha256 -Label $Label
  $actual = Get-Sha256Hex -FilePath $FilePath
  if ($actual -ne $ExpectedSha256.ToLowerInvariant()) {
    throw "SHA-256 mismatch for $Label!`n  Expected: $($ExpectedSha256.ToLowerInvariant())`n  Actual:   $actual"
  }
  return $actual
}

$root = Split-Path -Parent $PSScriptRoot
$manifestPath = Join-Path $PSScriptRoot 'ffmpeg-manifest.json'
if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
  throw "Fail-closed: pinned FFmpeg manifest not found at $manifestPath"
}

$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$releaseTag = [string]$manifest.releaseTag
$assetName = [string]$manifest.assetName
$url = [string]$manifest.downloadUrl
$expectedZipSha256 = [string]$manifest.zipSha256

if ([string]::IsNullOrWhiteSpace($releaseTag) -or $releaseTag -match '(?i)^latest$') {
  throw "Fail-closed: unpinned releaseTag '$releaseTag' is forbidden."
}
if ([string]::IsNullOrWhiteSpace($url) -or $url -match '(?i)/latest/' -or $url -match '(?i)-latest-') {
  throw "Fail-closed: unpinned 'latest' download URL is forbidden: $url"
}
Assert-ValidSha256 -Value $expectedZipSha256 -Label 'manifest.zipSha256'

$bin = Join-Path $root 'resources\bin'
New-Item -ItemType Directory -Force -Path $bin | Out-Null

if ($VerifyOnly) {
  Write-Host "Verifying local FFmpeg binaries in $bin..." -ForegroundColor Cyan
  foreach ($name in @('ffmpeg.exe', 'ffprobe.exe', 'LICENSE.txt')) {
    $expectedBinHash = [string]$manifest.binaries.$name
    Assert-ValidSha256 -Value $expectedBinHash -Label "manifest.binaries.$name"
    $actualHash = Assert-Sha256Match -FilePath (Join-Path $bin $name) -ExpectedSha256 $expectedBinHash -Label $name
    Write-Host "  OK $name ($actualHash)" -ForegroundColor Green
  }
  exit 0
}

$guid = [guid]::NewGuid().ToString('N')
$zip = Join-Path $env:TEMP "ffmpeg-lgpl-$guid.zip"
$tmp = Join-Path $env:TEMP "ffmpeg-lgpl-$guid"

try {
  Write-Host "Downloading pinned FFmpeg LGPL build ($releaseTag / $assetName)..." -ForegroundColor Cyan
  [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12
  Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing

  Write-Host 'Verifying archive SHA-256...' -ForegroundColor Cyan
  $verifiedZipSha = Assert-Sha256Match -FilePath $zip -ExpectedSha256 $expectedZipSha256 -Label $assetName
  Write-Host "  Verified ZIP SHA-256: $verifiedZipSha" -ForegroundColor Green

  Write-Host 'Extracting archive...' -ForegroundColor Cyan
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [System.IO.Compression.ZipFile]::ExtractToDirectory($zip, $tmp)
  $inner = Get-ChildItem -LiteralPath $tmp -Directory | Select-Object -First 1
  if (-not $inner) {
    throw 'Extracted FFmpeg archive did not contain an inner directory.'
  }

  $srcFfmpeg = Join-Path $inner.FullName 'bin\ffmpeg.exe'
  $srcFfprobe = Join-Path $inner.FullName 'bin\ffprobe.exe'
  $srcLicense = Join-Path $inner.FullName 'LICENSE.txt'

  foreach ($src in @($srcFfmpeg, $srcFfprobe, $srcLicense)) {
    if (-not (Test-Path -LiteralPath $src -PathType Leaf)) {
      throw "Missing expected file in FFmpeg archive: $src"
    }
  }

  # Verify LGPL v3 build configuration (fail-closed on command error, missing --enable-version3, or GPL/nonfree flags)
  $versionOut = (& $srcFfmpeg -version 2>&1) -join "`n"
  if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($versionOut)) {
    throw "Fail-closed: downloaded ffmpeg.exe -version failed (exit code $LASTEXITCODE)."
  }
  if ($versionOut -match '--enable-gpl' -or $versionOut -match '--enable-nonfree' -or $versionOut -match '--enable-libx264' -or $versionOut -match '--enable-libx265') {
    throw 'Fail-closed: downloaded ffmpeg.exe appears to be a GPL/nonfree build (--enable-gpl/--enable-nonfree/--enable-libx264/--enable-libx265 detected).'
  }
  if ($versionOut -notmatch '--enable-version3') {
    throw 'Fail-closed: downloaded ffmpeg.exe is missing expected --enable-version3 LGPL-3.0 build flag.'
  }

  $extractedHashes = @{}
  foreach ($pair in @(
    @{ Name = 'ffmpeg.exe'; Src = $srcFfmpeg },
    @{ Name = 'ffprobe.exe'; Src = $srcFfprobe },
    @{ Name = 'LICENSE.txt'; Src = $srcLicense }
  )) {
    $expectedBinHash = [string]$manifest.binaries.($pair.Name)
    $extractedHashes[$pair.Name] = Assert-Sha256Match -FilePath $pair.Src -ExpectedSha256 $expectedBinHash -Label $pair.Name
  }

  Copy-Item -LiteralPath $srcFfmpeg  -Destination (Join-Path $bin 'ffmpeg.exe')  -Force
  Copy-Item -LiteralPath $srcFfprobe -Destination (Join-Path $bin 'ffprobe.exe') -Force
  Copy-Item -LiteralPath $srcLicense -Destination (Join-Path $bin 'LICENSE.txt') -Force

  $provenance = [ordered]@{
    repository = $manifest.repository
    releaseTag = $releaseTag
    assetName = $assetName
    downloadUrl = $url
    zipSha256 = $verifiedZipSha
    ffmpegVersion = $manifest.ffmpegVersion
    ffmpegSourceUrl = $manifest.ffmpegSourceUrl
    license = $manifest.license
    binaries = [ordered]@{
      'ffmpeg.exe' = $extractedHashes['ffmpeg.exe']
      'ffprobe.exe' = $extractedHashes['ffprobe.exe']
      'LICENSE.txt' = $extractedHashes['LICENSE.txt']
    }
    verifiedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
  }
  $provenancePath = Join-Path $bin 'ffmpeg-provenance.json'
  $provenance | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $provenancePath -Encoding UTF8

  Write-Host "Verified & installed pinned FFmpeg -> $bin" -ForegroundColor Green
  Write-Host "  ffmpeg.exe  SHA-256: $($extractedHashes['ffmpeg.exe'])"
  Write-Host "  ffprobe.exe SHA-256: $($extractedHashes['ffprobe.exe'])"
  Write-Host "  LICENSE.txt SHA-256: $($extractedHashes['LICENSE.txt'])"
} finally {
  if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
  if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue }
}
