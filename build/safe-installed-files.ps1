param(
    [Parameter(Mandatory)][ValidateSet('CheckInstall', 'RemoveOwned', 'PrepareTransition', 'FinishTransition', 'RestoreTransition')][string] $Mode,
    [string] $Manifest
)

$ErrorActionPreference = 'Stop'

function Get-Sha256Hex([string] $Path) {
    $stream = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
    try {
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try {
            return ([System.BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-', '').ToLowerInvariant()
        } finally {
            $sha.Dispose()
        }
    } finally {
        $stream.Dispose()
    }
}

function Get-LocalRoot([string] $Given) {
    if ($Given -notmatch '^[A-Za-z]:\\[^\\]') { throw 'Expected an absolute local installation path.' }
    $root = [System.IO.Path]::GetFullPath($Given).TrimEnd('\')
    if ($root.Length -le 3) { throw 'A drive root cannot be an installation path.' }
    return $root
}

function Assert-OrdinaryDirectory([string] $Path) {
    $pending = [System.IO.DirectoryInfo]::new($Path)
    $chain = [System.Collections.Generic.Stack[string]]::new()
    while ($null -ne $pending) {
        $chain.Push($pending.FullName)
        $pending = $pending.Parent
    }
    foreach ($entry in $chain) {
        try { $attrs = [System.IO.File]::GetAttributes($entry) }
        catch [System.IO.FileNotFoundException] { return $false }
        catch [System.IO.DirectoryNotFoundException] { return $false }
        if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -or
            -not ($attrs -band [System.IO.FileAttributes]::Directory)) {
            throw 'The installation path contains a link or a non-directory.'
        }
    }
    return $true
}

function Ensure-SafeDirectory([string] $Path) {
    $full = [System.IO.Path]::GetFullPath($Path).TrimEnd('\')
    $missing = [System.Collections.Generic.Stack[string]]::new()
    $cursor = $full
    while ($true) {
        $attrs = $null
        try { $attrs = [System.IO.File]::GetAttributes($cursor) }
        catch [System.IO.FileNotFoundException] { $attrs = $null }
        catch [System.IO.DirectoryNotFoundException] { $attrs = $null }
        if ($null -ne $attrs) {
            if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -or
                -not ($attrs -band [System.IO.FileAttributes]::Directory)) {
                throw 'A backup or restore path contains a link or a non-directory.'
            }
            break
        }
        $missing.Push($cursor)
        $parent = [System.IO.Path]::GetDirectoryName($cursor)
        if ([string]::IsNullOrEmpty($parent) -or $parent -eq $cursor) { throw 'Cannot resolve a safe directory path.' }
        $cursor = $parent
    }
    while ($missing.Count -gt 0) {
        $dir = $missing.Pop()
        [void][System.IO.Directory]::CreateDirectory($dir)
    }
    return $full
}

function Assert-NoReparseInTree([string] $Root) {
    $pending = [System.Collections.Generic.Stack[string]]::new()
    $pending.Push($Root)
    while ($pending.Count -gt 0) {
        $dir = $pending.Pop()
        foreach ($entry in [System.IO.Directory]::EnumerateFileSystemEntries($dir)) {
            $attrs = [System.IO.File]::GetAttributes($entry)
            if ($attrs -band [System.IO.FileAttributes]::ReparsePoint) {
                throw 'The installation folder contains a junction or link; it was not followed and nothing was changed.'
            }
            if ($attrs -band [System.IO.FileAttributes]::Directory) { $pending.Push($entry) }
        }
    }
}

function Test-EmptyOrKnownLeftover([string] $Root) {
    # 옛 버전의 제거기는 포장 목록에 없던 resources\elevate.exe 를 지우지 못하고 남긴다. 폴더 전체에 이것뿐일 때만
    # 빈 폴더로 본다. 출처를 확인할 수 없으므로 지우지 않는다. 다른 항목·링크가 하나라도 있으면 설치를 멈춘다.
    $ordinal = [System.StringComparison]::OrdinalIgnoreCase
    $entries = @([System.IO.Directory]::GetFileSystemEntries($Root))
    if ($entries.Count -eq 0) { return $true }
    if ($entries.Count -ne 1 -or -not [string]::Equals([System.IO.Path]::GetFileName($entries[0]), 'resources', $ordinal)) { return $false }
    $attrs = [System.IO.File]::GetAttributes($entries[0])
    if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -or
        -not ($attrs -band [System.IO.FileAttributes]::Directory)) { return $false }
    $entries = @([System.IO.Directory]::GetFileSystemEntries($entries[0]))
    if ($entries.Count -eq 0) { return $true }
    if ($entries.Count -ne 1 -or -not [string]::Equals([System.IO.Path]::GetFileName($entries[0]), 'elevate.exe', $ordinal)) { return $false }
    $attrs = [System.IO.File]::GetAttributes($entries[0])
    if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -or
        ($attrs -band [System.IO.FileAttributes]::Directory)) { return $false }
    return $true
}

function Get-ValidatedRelative([string] $Relative) {
    if ($Relative -isnot [string] -or $Relative -match '[\\:\*\?<>|"\x00-\x1f]' -or
        ($Relative -split '/' | Where-Object { -not $_ -or $_ -match '^\.{1,2}$|[. ]$' })) {
        throw 'Invalid packaged file record.'
    }
    return $Relative
}

function Read-ManifestRecords([string] $Path) {
    if ([string]::IsNullOrWhiteSpace($Path) -or -not [System.IO.File]::Exists($Path)) { throw 'The packaged file list is missing.' }
    $items = ConvertFrom-Json -InputObject (Get-Content -LiteralPath $Path -Raw -Encoding UTF8)
    $records = @()
    foreach ($item in $items) {
        $relative = Get-ValidatedRelative ([string]$item.path)
        if ([string]$item.sha256 -notmatch '^[a-f0-9]{64}$') { throw 'Invalid packaged file record.' }
        $records += [pscustomobject]@{ path = $relative; sha256 = [string]$item.sha256 }
    }
    return $records
}

function Get-BackupBase {
    $given = $env:SSAK_INSTALL_GUARD_BACKUP_ROOT
    if ([string]::IsNullOrWhiteSpace($given)) {
        $local = [Environment]::GetFolderPath('LocalApplicationData')
        if ([string]::IsNullOrWhiteSpace($local)) { throw 'Cannot resolve the local backup folder.' }
        $given = Join-Path $local 'SsakKimchi\InstallBackup'
    }
    if ($given -notmatch '^[A-Za-z]:\\' -and $given -notmatch '^[A-Za-z]:/') { throw 'Expected an absolute local backup path.' }
    return [System.IO.Path]::GetFullPath($given).TrimEnd('\')
}

function Test-Overlap([string] $A, [string] $B) {
    if ($A.Equals($B, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
    if ($A.StartsWith($B + '\', [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
    if ($B.StartsWith($A + '\', [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
    return $false
}

function Read-RegistrySnapshot([string[]] $KeyPaths) {
    $result = @()
    foreach ($keyPath in ($KeyPaths | Where-Object { $_ } | Select-Object -Unique)) {
        if ($keyPath -notmatch '^Software\\') { throw 'Unexpected registry key path.' }
        $values = @()
        $sub = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($keyPath, $false)
        $exists = $null -ne $sub
        if ($exists) {
            try {
                foreach ($name in $sub.GetValueNames()) {
                    $kind = $sub.GetValueKind($name).ToString()
                    $raw = $sub.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
                    $data = $null
                    if ($kind -eq 'Binary') { $data = [Convert]::ToBase64String([byte[]]$raw) }
                    elseif ($kind -eq 'MultiString') { $data = @($raw) }
                    else { $data = $raw }
                    $values += [pscustomobject]@{ name = $name; kind = $kind; data = $data }
                }
            } finally { $sub.Dispose() }
        }
        $result += [pscustomobject]@{ path = $keyPath; exists = $exists; values = $values }
    }
    return $result
}

function Restore-RegistrySnapshot($Snapshot) {
    if ($null -eq $Snapshot) { return }
    foreach ($entry in $Snapshot) {
        $keyPath = [string]$entry.path
        if ($keyPath -notmatch '^Software\\') { throw 'Unexpected registry key path.' }
        if (-not [bool]$entry.exists) {
            [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($keyPath, $false)
            continue
        }
        $sub = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($keyPath)
        try {
            foreach ($name in @($sub.GetValueNames())) { $sub.DeleteValue($name, $false) }
            if ($null -eq $entry.values) { continue }
            foreach ($value in $entry.values) {
                $name = [string]$value.name
                $kind = [string]$value.kind
                $data = $value.data
                if ($kind -eq 'Binary') { $data = [Convert]::FromBase64String([string]$data) }
                elseif ($kind -eq 'MultiString') { $data = [string[]]@($data) }
                elseif ($kind -eq 'DWord') { $data = [int]$data }
                elseif ($kind -eq 'QWord') { $data = [long]$data }
                else { $data = [string]$data }
                $sub.SetValue($name, $data, [Microsoft.Win32.RegistryValueKind]$kind)
            }
        } finally { $sub.Dispose() }
    }
}

function Disable-UninstallRegistration($Snapshot) {
    if ($null -eq $Snapshot) { return }
    $keys = @()
    foreach ($entry in $Snapshot) {
        $keyPath = [string]$entry.path
        if ($keyPath -match '^Software\\') { $keys += $keyPath }
    }
    foreach ($envName in @('SSAK_INSTALL_GUARD_UNINSTALL_KEY', 'SSAK_INSTALL_GUARD_UNINSTALL_KEY_2')) {
        $kp = [string][Environment]::GetEnvironmentVariable($envName)
        if ($kp -match '^Software\\' -and ($keys -notcontains $kp)) { $keys += $kp }
    }
    foreach ($keyPath in ($keys | Select-Object -Unique)) {
        $sub = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($keyPath, $true)
        if ($null -eq $sub) { continue }
        try {
            foreach ($name in @('UninstallString', 'QuietUninstallString')) {
                if (@($sub.GetValueNames()) -contains $name) { $sub.DeleteValue($name, $false) }
            }
        } finally { $sub.Dispose() }
    }
}

function Find-PendingJournals([string] $Base, [string] $Root) {
    $found = @()
    if (-not [System.IO.Directory]::Exists($Base)) { return $found }
    foreach ($dir in [System.IO.Directory]::GetDirectories($Base)) {
        $journal = Join-Path $dir 'journal.json'
        if (-not [System.IO.File]::Exists($journal)) { continue }
        try { $j = ConvertFrom-Json -InputObject (Get-Content -LiteralPath $journal -Raw -Encoding UTF8) }
        catch { continue }
        if ($j.status -eq 'pending' -and ([string]$j.installRoot).Equals($Root, [System.StringComparison]::OrdinalIgnoreCase)) {
            $found += $journal
        }
    }
    return $found
}

function Write-JsonFile([string] $Path, $Object) {
    $tmp = "$Path.tmp-$PID"
    $json = ConvertTo-Json -InputObject $Object -Depth 8
    [System.IO.File]::WriteAllText($tmp, $json + "`n", [System.Text.UTF8Encoding]::new($false))
    if ([System.IO.File]::Exists($Path)) {
        [System.IO.File]::Copy($tmp, $Path, $true)
        [System.IO.File]::Delete($tmp)
    } else { [System.IO.File]::Move($tmp, $Path) }
}

$activePendingJournal = $null
try {
    $givenRoot = $env:SSAK_INSTALL_GUARD_ROOT
    if ($Mode -eq 'PrepareTransition') {
        $root = Get-LocalRoot $givenRoot
        $backupBase = Get-BackupBase
        if (Test-Overlap $root $backupBase) { throw 'The backup folder must be outside the installation folder.' }
        $rootExists = Assert-OrdinaryDirectory $root
        if ($rootExists) { Assert-NoReparseInTree $root }
        $pending = @()
        if ([System.IO.Directory]::Exists($backupBase)) {
            $pending = @(Find-PendingJournals $backupBase $root)
        }
        if ($pending.Count -gt 0) {
            Write-Output ("PENDING_RESTORE=" + (Split-Path $pending[0] -Parent))
            exit 2
        }

        $records = Read-ManifestRecords $Manifest
        $candidatePaths = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
        if ($rootExists) {
            foreach ($record in $records) {
                $segments = $record.path -split '/'
                for ($index = 1; $index -lt $segments.Count; $index += 1) {
                    $parentRel = $segments[0..($index - 1)] -join '\'
                    $parentPath = Join-Path $root $parentRel
                    if ([System.IO.File]::Exists($parentPath)) { throw "A packaged folder path is occupied by a file: $parentRel" }
                    if ([System.IO.Directory]::Exists($parentPath)) {
                        $attrs = [System.IO.File]::GetAttributes($parentPath)
                        if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -or -not ($attrs -band [System.IO.FileAttributes]::Directory)) {
                            throw "A packaged folder path is unsafe: $parentRel"
                        }
                    }
                }
                $target = Join-Path $root ($record.path.Replace('/', '\'))
                if ([System.IO.Directory]::Exists($target)) { throw "A packaged file path is occupied by a directory: $($record.path)" }
                if ([System.IO.File]::Exists($target)) {
                    $attrs = [System.IO.File]::GetAttributes($target)
                    if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -or ($attrs -band [System.IO.FileAttributes]::Directory)) {
                        throw "A packaged file path is a link or directory: $($record.path)"
                    }
                    [void]$candidatePaths.Add($record.path)
                }
            }
            foreach ($entry in [System.IO.Directory]::GetFiles($root)) {
                if ([System.IO.Path]::GetExtension($entry).Equals('.exe', [System.StringComparison]::OrdinalIgnoreCase)) {
                    [void]$candidatePaths.Add([System.IO.Path]::GetFileName($entry))
                }
            }
        }

        $backupBase = Ensure-SafeDirectory $backupBase
        $leaf = [System.IO.Path]::GetFileName($root)
        if ([string]::IsNullOrWhiteSpace($leaf)) { $leaf = 'app' }
        $leaf = ($leaf -replace '[^0-9A-Za-z가-힣._-]', '_')
        if ($leaf.Length -gt 40) { $leaf = $leaf.Substring(0, 40) }
        $stamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
        $backupDir = Join-Path $backupBase "$leaf-transition-$stamp-$PID"
        $suffix = 1
        while ([System.IO.Directory]::Exists($backupDir)) { $backupDir = Join-Path $backupBase "$leaf-transition-$stamp-$PID-$suffix"; $suffix += 1 }
        [void][System.IO.Directory]::CreateDirectory($backupDir)
        try {
            $filesBackup = @()
            foreach ($rel in @($candidatePaths | Sort-Object)) {
                $source = Join-Path $root ($rel.Replace('/', '\'))
                if (-not [System.IO.File]::Exists($source)) { continue }
                $attrs = [System.IO.File]::GetAttributes($source)
                if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -or ($attrs -band [System.IO.FileAttributes]::Directory)) {
                    throw "Unclear file at packaged path: $rel"
                }
                $target = Join-Path (Join-Path $backupDir 'files') ($rel.Replace('/', '\'))
                [void](Ensure-SafeDirectory ([System.IO.Path]::GetDirectoryName($target)))
                $before = Get-Sha256Hex $source
                [System.IO.File]::Copy($source, $target, $false)
                $after = Get-Sha256Hex $target
                if ($before -ne $after) { throw "Backup verification failed: $rel" }
                $filesBackup += [pscustomobject]@{
                    path = $rel
                    sha256 = $before
                    bytes = [long]([System.IO.FileInfo]::new($source)).Length
                }
            }
            $newFiles = @()
            foreach ($record in $records) {
                $rel = Get-ValidatedRelative ([string]$record.path)
                $preTarget = Join-Path $root ($rel.Replace('/', '\'))
                if (-not [System.IO.File]::Exists($preTarget) -and -not [System.IO.Directory]::Exists($preTarget)) {
                    $newFiles += [pscustomobject]@{ path = $rel; sha256 = ([string]$record.sha256).ToLowerInvariant() }
                }
            }
            $newUninstaller = ''
            $unName = [string]$env:SSAK_INSTALL_GUARD_UNINSTALLER_NAME
            if (-not [string]::IsNullOrWhiteSpace($unName) -and $unName -notmatch '[\\/:]') {
                $preUn = Join-Path $root $unName
                if (-not [System.IO.File]::Exists($preUn) -and -not [System.IO.Directory]::Exists($preUn)) { $newUninstaller = $unName }
            }
            $regKeys = @(
                $env:SSAK_INSTALL_GUARD_INSTALL_KEY,
                $env:SSAK_INSTALL_GUARD_UNINSTALL_KEY,
                $env:SSAK_INSTALL_GUARD_UNINSTALL_KEY_2
            )
            $registry = @(Read-RegistrySnapshot $regKeys)
            $packageRecords = @()
            foreach ($record in $records) {
                $packageRecords += [pscustomobject]@{ path = (Get-ValidatedRelative ([string]$record.path)); sha256 = ([string]$record.sha256).ToLowerInvariant() }
            }
            $journal = [pscustomobject]@{
                version = 1
                status = 'pending'
                installRoot = $root
                backupDir = $backupDir
                createdAt = (Get-Date).ToString('o')
                files = $filesBackup
                package = $packageRecords
                newFiles = $newFiles
                newUninstaller = $newUninstaller
                uninstallerName = $(if ($unName -match '[\\/:]') { '' } else { $unName })
                registry = $registry
            }
            [System.IO.File]::Copy($PSCommandPath, (Join-Path $backupDir 'safe-installed-files.ps1'), $true)
            $cmd = @(
                '@echo off',
                '"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0safe-installed-files.ps1" -Mode RestoreTransition -Manifest "%~dp0journal.json"',
                'set "RC=%errorlevel%"',
                'if not "%RC%"=="0" if exist "%~dp0restore-error.txt" type "%~dp0restore-error.txt"',
                'if exist "%~dp0restore-conflicts.txt" type "%~dp0restore-conflicts.txt"',
                'exit /b %RC%'
            ) -join "`r`n"
            [System.IO.File]::WriteAllText((Join-Path $backupDir 'restore.cmd'), $cmd + "`r`n", [System.Text.Encoding]::ASCII)
            $readme = @(
                '싹싹김치 설치 전환 백업',
                '',
                '이 폴더는 새 설치 파일이 덮어쓰기 전에 기존 설치 폴더의 파일과 앱 레지스트리 값을 보관한 곳입니다.',
                '설치가 정상적으로 끝나면 이 백업은 지워지지 않고 그대로 남습니다. 필요하면 직접 지워도 됩니다.',
                '설치가 중간에 실패했다면 restore.cmd 를 실행해 백업한 파일과 레지스트리 값을 원래 설치 폴더로 복구하세요.',
                '기존 버전의 제거 프로그램을 직접 실행하지 마세요. 설치 폴더 안의 정션·링크는 따라가지 않으며, 링크가 있으면 설치가 먼저 안전하게 멈춥니다.',
                '',
                '원래 설치 폴더: ' + $root
            ) -join "`r`n"
            [System.IO.File]::WriteAllText((Join-Path $backupDir 'README.txt'), $readme + "`r`n", [System.Text.UTF8Encoding]::new($false))
            Write-JsonFile (Join-Path $backupDir 'journal.json') $journal
            Write-Output "BACKUP_DIR=$backupDir"
        } catch {
            try { Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue } catch { }
            throw
        }
        exit 0
    }

    if ($Mode -eq 'FinishTransition') {
        $root = Get-LocalRoot $givenRoot
        $backupBase = Get-BackupBase
        $pending = @(Find-PendingJournals $backupBase $root)
        foreach ($journalPath in $pending) {
            $j = ConvertFrom-Json -InputObject (Get-Content -LiteralPath $journalPath -Raw -Encoding UTF8)
            if ($null -ne $j.registry) {
                foreach ($entry in $j.registry) {
                    $keyPath = [string]$entry.path
                    if ($keyPath -notmatch '^Software\\') { continue }
                    $sub = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($keyPath, $true)
                    if ($null -ne $sub) {
                        try {
                            foreach ($name in @('SSAK_PendingUninstallString', 'SSAK_PendingQuietUninstallString')) {
                                $sub.DeleteValue($name, $false)
                            }
                        } finally { $sub.Dispose() }
                    }
                }
            }
            $j.status = 'completed'
            $j | Add-Member -NotePropertyName completedAt -NotePropertyValue ((Get-Date).ToString('o')) -Force
            Write-JsonFile $journalPath $j
        }
        exit 0
    }

    if ($Mode -eq 'RestoreTransition') {
        if ([string]::IsNullOrWhiteSpace($Manifest) -or -not [System.IO.File]::Exists($Manifest)) { throw 'The transition journal is missing.' }
        $journalPath = [System.IO.Path]::GetFullPath($Manifest)
        $backupDir = [System.IO.Path]::GetDirectoryName($journalPath)
        $j = ConvertFrom-Json -InputObject (Get-Content -LiteralPath $journalPath -Raw -Encoding UTF8)
        if ([string]$j.status -ne 'pending') {
            $msg = "복구를 거부했습니다: 이 백업은 status=$($j.status) 상태입니다. 복구는 pending 상태의 미완료 전환에만 허용됩니다."
            try { [System.IO.File]::WriteAllText((Join-Path $backupDir 'restore-error.txt'), $msg + "`n", [System.Text.UTF8Encoding]::new($false)) } catch { }
            Write-Output $msg
            Write-Error $msg -ErrorAction Continue
            exit 3
        }
        $activePendingJournal = $j
        if ([string]::IsNullOrWhiteSpace([string]$j.backupDir) -or
            ([System.IO.Path]::GetFullPath([string]$j.backupDir).TrimEnd('\') -ine [System.IO.Path]::GetFullPath($backupDir).TrimEnd('\'))) {
            throw 'The transition journal backup path does not match its folder.'
        }
        $root = Get-LocalRoot ([string]$j.installRoot)
        if (Test-Overlap $root $backupDir) { throw 'The backup folder must be outside the installation folder.' }
        if (Assert-OrdinaryDirectory $root) { Assert-NoReparseInTree $root }
        $conflictList = [System.Collections.Generic.List[string]]::new()
        $packageMap = @{}
        if ($null -ne $j.package) {
            foreach ($pr in $j.package) {
                try { $pRel = Get-ValidatedRelative ([string]$pr.path); $packageMap[$pRel.ToLowerInvariant()] = ([string]$pr.sha256).ToLowerInvariant() } catch { }
            }
        }
        $uninstallerName = [string]$j.uninstallerName
        if ([string]::IsNullOrWhiteSpace($uninstallerName)) { $uninstallerName = [string]$j.newUninstaller }
        $backedPaths = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
        if ($null -ne $j.files) {
            foreach ($b in $j.files) {
                $bRel = Get-ValidatedRelative ([string]$b.path)
                [void]$backedPaths.Add($bRel)
                $bSrc = Join-Path (Join-Path $backupDir 'files') ($bRel.Replace('/', '\'))
                if (-not [System.IO.File]::Exists($bSrc)) { throw "Backup file is missing: $bRel" }
                $bAttrs = [System.IO.File]::GetAttributes($bSrc)
                if (($bAttrs -band [System.IO.FileAttributes]::ReparsePoint) -or ($bAttrs -band [System.IO.FileAttributes]::Directory)) { throw "Backup entry is unsafe: $bRel" }
                if ((Get-Sha256Hex $bSrc) -ne ([string]$b.sha256).ToLowerInvariant()) { throw "Backup file hash mismatch: $bRel" }
            }
        }

        if ($null -ne $j.files) {
        foreach ($record in $j.files) {
            $rel = Get-ValidatedRelative ([string]$record.path)
            $oldHash = ([string]$record.sha256).ToLowerInvariant()
            $src = Join-Path (Join-Path $backupDir 'files') ($rel.Replace('/', '\'))
            if (-not [System.IO.File]::Exists($src)) { throw "Backup file is missing: $rel" }
            $srcAttrs = [System.IO.File]::GetAttributes($src)
            if (($srcAttrs -band [System.IO.FileAttributes]::ReparsePoint) -or ($srcAttrs -band [System.IO.FileAttributes]::Directory)) { throw "Backup entry is unsafe: $rel" }
            if ((Get-Sha256Hex $src) -ne $oldHash) { throw "Backup file hash mismatch: $rel" }
            $dest = Join-Path $root ($rel.Replace('/', '\'))
            [void](Ensure-SafeDirectory ([System.IO.Path]::GetDirectoryName($dest)))
            $leafName = [System.IO.Path]::GetFileName($rel.Replace('/', '\'))
            $isUninstallerPath = (-not [string]::IsNullOrWhiteSpace($uninstallerName)) -and [string]::Equals($leafName, $uninstallerName, [System.StringComparison]::OrdinalIgnoreCase)
            if ([System.IO.Directory]::Exists($dest)) {
                $conflictList.Add("KEPT existing directory instead of overwriting with backup: $rel")
                continue
            }
            if ([System.IO.File]::Exists($dest)) {
                $destAttrs = [System.IO.File]::GetAttributes($dest)
                if ($destAttrs -band [System.IO.FileAttributes]::ReparsePoint) {
                    $conflictList.Add("KEPT linked path instead of restoring: $rel")
                    continue
                }
                $currentHash = ''
                try { $currentHash = Get-Sha256Hex $dest }
                catch {
                    $conflictList.Add("KEPT unreadable/locked current file (read failed: $($_.Exception.Message)): $rel")
                    continue
                }
                if ($currentHash -eq $oldHash) { continue }
                if ($isUninstallerPath) {
                    $conflictList.Add("KEPT current file at uninstaller path (user edit or unknown origin): $rel")
                    continue
                }
                $newHash = ''
                if ($packageMap.ContainsKey($rel.ToLowerInvariant())) { $newHash = [string]$packageMap[$rel.ToLowerInvariant()] }
                if ([string]::IsNullOrWhiteSpace($newHash) -or ($currentHash -ne $newHash)) {
                    $conflictList.Add("KEPT user-edited/unknown current file; old copy remains in backup: $rel")
                    continue
                }
            }
            $tmp = "$dest.restore-$PID.tmp"
            try {
                [System.IO.File]::Copy($src, $tmp, $true)
                if ([System.IO.File]::Exists($dest)) {
                    [System.IO.File]::Copy($tmp, $dest, $true)
                    [System.IO.File]::Delete($tmp)
                } else { [System.IO.File]::Move($tmp, $dest) }
            } catch {
                if ([System.IO.File]::Exists($tmp)) { try { [System.IO.File]::Delete($tmp) } catch { } }
                $conflictList.Add("KEPT current file because restore write failed ($($_.Exception.Message)); old copy remains in backup: $rel")
            }
        }
        }
        if ($null -ne $j.newFiles) {
            foreach ($record in $j.newFiles) {
                $rel = Get-ValidatedRelative ([string]$record.path)
                if ($backedPaths.Contains($rel)) { continue }
                $dest = Join-Path $root ($rel.Replace('/', '\'))
                if ([System.IO.Directory]::Exists($dest)) { continue }
                if (-not [System.IO.File]::Exists($dest)) { continue }
                $attrs = [System.IO.File]::GetAttributes($dest)
                if ($attrs -band [System.IO.FileAttributes]::ReparsePoint) { continue }
                $newHashNow = ''
                try { $newHashNow = Get-Sha256Hex $dest }
                catch {
                    $conflictList.Add("KEPT unreadable/locked new package file (read failed: $($_.Exception.Message)): $rel")
                    continue
                }
                if ($newHashNow -ne ([string]$record.sha256).ToLowerInvariant()) { continue }
                try { [System.IO.File]::Delete($dest) } catch { $conflictList.Add("KEPT new package file because delete failed ($($_.Exception.Message)): $rel") }
            }
        }
        $newUnName = [string]$j.newUninstaller
        if (-not [string]::IsNullOrWhiteSpace($newUnName) -and $newUnName -notmatch '[\\/:]' -and -not $backedPaths.Contains($newUnName)) {
            $newUnPath = Join-Path $root $newUnName
            if ([System.IO.File]::Exists($newUnPath)) {
                $conflictList.Add("KEPT file at newly appeared uninstaller path (never deleted or overwritten): $newUnName")
            }
        }
        if ($conflictList.Count -gt 0) {
            $conflictLines = @('복구 중 충돌을 감지해 양쪽을 보존했습니다. 현재 파일은 그대로 두었고, 설치 전 원본은 이 백업 폴더의 files 안에 있습니다.',
                '충돌을 해결하려면 아래 현재 파일을 다른 곳으로 옮기거나 이름을 바꾼 뒤 restore.cmd 를 다시 실행하세요.',
                '충돌이 남아 있는 동안에는 옛 제거 등록을 되돌리지 않고, 다음 설치도 막힙니다.', '') + @($conflictList)
            [System.IO.File]::WriteAllText((Join-Path $backupDir 'restore-conflicts.txt'), ($conflictLines -join "`r`n") + "`r`n", [System.Text.UTF8Encoding]::new($false))
            Disable-UninstallRegistration $j.registry
            $j | Add-Member -NotePropertyName conflicts -NotePropertyValue @($conflictList) -Force
            $j | Add-Member -NotePropertyName conflictAt -NotePropertyValue ((Get-Date).ToString('o')) -Force
            Write-JsonFile $journalPath $j
            Write-Output ('RESTORE_CONFLICTS=' + $conflictList.Count)
            exit 4
        }
        $cf = Join-Path $backupDir 'restore-conflicts.txt'
        if ([System.IO.File]::Exists($cf)) { [System.IO.File]::Delete($cf) }
        Restore-RegistrySnapshot $j.registry
        $j.status = 'restored'
        $j | Add-Member -NotePropertyName conflicts -NotePropertyValue @() -Force
        $j | Add-Member -NotePropertyName restoredAt -NotePropertyValue ((Get-Date).ToString('o')) -Force
        Write-JsonFile $journalPath $j
        exit 0
    }

    $given = $givenRoot
    $root = Get-LocalRoot $given
    $exists = Assert-OrdinaryDirectory $root
    if ($Mode -eq 'CheckInstall') {
        $backupBase = Get-BackupBase
        if ([System.IO.Directory]::Exists($backupBase)) {
            $pending = @(Find-PendingJournals $backupBase $root)
            if ($pending.Count -gt 0) {
                Write-Output ("PENDING_RESTORE=" + (Split-Path $pending[0] -Parent))
                exit 2
            }
        }
        if ($exists -and -not (Test-EmptyOrKnownLeftover $root)) {
            throw 'The installation directory is not empty.'
        }
        exit 0
    }
    if (-not $exists) { exit 0 }
    $items = Read-ManifestRecords $Manifest
    $directories = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($item in $items) {
        $segments = $item.path -split '/'
        for ($index = 1; $index -lt $segments.Count; $index += 1) {
            [void]$directories.Add(($segments[0..($index - 1)] -join '/'))
        }
    }
    foreach ($item in $items) {
        $file = Join-Path $root ($item.path.Replace('/', '\'))
        try {
            if (-not (Assert-OrdinaryDirectory ([System.IO.Path]::GetDirectoryName($file)))) { continue }
            $attrs = [System.IO.File]::GetAttributes($file)
            if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -or
                ($attrs -band [System.IO.FileAttributes]::Directory)) { continue }
            if ((Get-Sha256Hex $file) -ieq $item.sha256) {
                [System.IO.File]::Delete($file)
            }
        } catch {
            continue
        }
    }
    foreach ($relativeDir in (@($directories) | Sort-Object { ($_ -split '/').Count } -Descending)) {
        $directory = Join-Path $root ($relativeDir.Replace('/', '\'))
        try {
            if (-not (Assert-OrdinaryDirectory ([System.IO.Path]::GetDirectoryName($directory)))) { continue }
            $attrs = [System.IO.File]::GetAttributes($directory)
            if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -or
                -not ($attrs -band [System.IO.FileAttributes]::Directory)) { continue }
            if ($null -ne (Get-ChildItem -LiteralPath $directory -Force | Select-Object -First 1)) { continue }
            [System.IO.Directory]::Delete($directory, $false)
        } catch {
            continue
        }
    }
    exit 0
} catch {
    $errText = $_.Exception.Message
    if ($Mode -eq 'RestoreTransition' -and $activePendingJournal -and ([string]$activePendingJournal.status -eq 'pending')) {
        try { Disable-UninstallRegistration $activePendingJournal.registry } catch { }
        if ($backupDir -and [System.IO.Directory]::Exists($backupDir)) {
            $conflictText = @(
                '복구를 완료하지 못해 기존 파일과 백업을 보존했습니다. 충돌·읽기 실패를 해결한 뒤 restore.cmd 를 다시 실행하세요.',
                '해결 전에는 옛 제거 등록을 되돌리지 않고 다음 설치도 막힙니다.',
                '',
                ('사유: ' + $errText)
            ) -join "`r`n"
            try { [System.IO.File]::WriteAllText((Join-Path $backupDir 'restore-conflicts.txt'), $conflictText + "`r`n", [System.Text.UTF8Encoding]::new($false)) } catch { }
            try { [System.IO.File]::WriteAllText((Join-Path $backupDir 'restore-error.txt'), $errText + "`n", [System.Text.UTF8Encoding]::new($false)) } catch { }
        }
        Write-Output ('RESTORE_CONFLICTS=1')
        Write-Error $_ -ErrorAction Continue
        exit 4
    }
    if ($Mode -eq 'RestoreTransition' -and $backupDir -and [System.IO.Directory]::Exists($backupDir)) {
        try { [System.IO.File]::WriteAllText((Join-Path $backupDir 'restore-error.txt'), $errText + "`n", [System.Text.UTF8Encoding]::new($false)) } catch { }
    }
    Write-Error $_ -ErrorAction Continue
    exit 1
}
