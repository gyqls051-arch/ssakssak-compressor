# 설치 파일을 조용히 설치하고, 설치된 앱의 경로를 알려 준다. -Cycle 이면 켜기·닫기·덮어 설치·제거까지 해 본다.
param([Parameter(Mandatory)][string]$Setup, [switch]$Cycle)
$ErrorActionPreference = 'Stop'
$script:bad = 0
function Note([bool]$ok, [string]$text) { if (-not $ok) { $script:bad++ }; Write-Host "$(if ($ok) { 'OK  ' } else { 'BAD ' }) $text" }

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing
Add-Type @'
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class Win {
  delegate bool P(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(P p, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public static List<string> Dialogs() {
    var r = new List<string>();
    EnumWindows((h, l) => {
      var c = new StringBuilder(64); GetClassName(h, c, 64);
      if (IsWindowVisible(h) && c.ToString() == "#32770") { var t = new StringBuilder(256); GetWindowText(h, t, 256); uint p; GetWindowThreadProcessId(h, out p); r.Add(p + ":" + t); }
      return true; }, IntPtr.Zero);
    return r;
  }
}
'@

function Find-App {
  foreach ($k in Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall' -ErrorAction SilentlyContinue) {
    $v = Get-ItemProperty -LiteralPath $k.PSPath
    if ($v.DisplayName -like '싹싹압축기*') { return $v }
  }
}
function Get-Exe { $v = Find-App; if ($v) { Join-Path (Split-Path -Parent ($v.UninstallString -replace '^"([^"]+)".*$', '$1')) '싹싹압축기.exe' } }

function Install([string]$what) {
  $p = Start-Process -FilePath $Setup -ArgumentList '/S' -PassThru
  if (-not $p.WaitForExit(240000)) { Note $false "$what did not end in 4 minutes; dialogs: $([Win]::Dialogs() -join ' ; ')"; $p.Kill(); return }
  $exe = Get-Exe
  Note ($p.ExitCode -eq 0 -and $exe -and (Test-Path -LiteralPath $exe)) "$what | exit $($p.ExitCode), $((Find-App).DisplayVersion), $exe"
}

function Test-Start([string]$what) {
  $exe = Get-Exe
  $p = Start-Process -FilePath $exe -PassThru
  $clock = [Diagnostics.Stopwatch]::StartNew()
  while ($clock.Elapsed.TotalSeconds -lt 30) { $p.Refresh(); if ($p.HasExited -or $p.MainWindowHandle -ne 0) { break }; Start-Sleep -Milliseconds 200 }
  $shown = $clock.Elapsed.TotalSeconds
  $dialogs = @()
  $until = (Get-Date).AddSeconds(20)
  while ((Get-Date) -lt $until -and -not $p.HasExited) { $dialogs += [Win]::Dialogs() | Where-Object { (Get-Process -Id ($_ -split ':')[0] -ErrorAction SilentlyContinue).ProcessName -match '싹싹|WerFault|Setup' }; Start-Sleep 1 }
  $p.Refresh()
  $title = if ($p.HasExited) { "exited $($p.ExitCode)" } else { $p.MainWindowTitle }
  $dialogs = $dialogs | Select-Object -Unique
  Note (-not $p.HasExited -and $title -like '*싹싹압축기*' -and $p.Responding -and -not $dialogs) "$what | window '$title' after $([math]::Round($shown, 1))s, up 20s, dialogs: $($dialogs -join ' ; ')"
  if (-not $p.HasExited) {
    [void]$p.CloseMainWindow()
    Note ($p.WaitForExit(15000)) "$what | closes normally, exit $($p.ExitCode)"
    if (-not $p.HasExited) { $p.Kill($true) }
  }
  Start-Sleep 2
}

Install 'silent install'
if ($Cycle) {
  Test-Start 'first start'
  Test-Start 'second start'
  Install 'install over the installed app'
  Test-Start 'start after installing over'
  $v = Find-App
  $folder = Split-Path -Parent (Get-Exe)
  $un = $v.UninstallString -replace '^"([^"]+)".*$', '$1'
  $mine = Join-Path $folder '내 메모.txt'
  Set-Content -LiteralPath $mine -Value 'keep'
  Start-Process -FilePath $un -ArgumentList '/currentuser', '/S' -Wait
  $clock = [Diagnostics.Stopwatch]::StartNew()
  while ($clock.Elapsed.TotalSeconds -lt 60 -and (Find-App)) { Start-Sleep 1 }
  Start-Sleep 3
  $left = @(Get-ChildItem -LiteralPath $folder -Recurse -File -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName.Substring($folder.Length + 1) })
  Note (-not (Find-App)) 'uninstall removes the entry in the app list'
  Note ($left.Count -eq 1 -and $left[0] -eq '내 메모.txt') "uninstall removes the app and keeps a file the user put there | left: $($left -join ', ')"
  Remove-Item -LiteralPath $mine -ErrorAction SilentlyContinue
  $links = @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs')) | ForEach-Object { Get-ChildItem -LiteralPath $_ -Filter '*싹싹압축기*.lnk' -Recurse -ErrorAction SilentlyContinue }
  Note (-not $links) "uninstall removes the shortcuts | $($links.FullName -join ', ')"
  Install 'install after uninstalling'
  Test-Start 'start after reinstalling'
}
$exe = Get-Exe
if ($env:GITHUB_ENV -and $exe) { "APP_EXE=$exe" | Out-File -FilePath $env:GITHUB_ENV -Encoding utf8 -Append }
Write-Host "$script:bad BAD"
exit [int]($script:bad -gt 0)
