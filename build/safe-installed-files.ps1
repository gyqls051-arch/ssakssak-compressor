param(
    [Parameter(Mandatory)][ValidateSet('CheckInstall', 'RemoveOwned')][string] $Mode,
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

try {
    $given = $env:SSAK_INSTALL_GUARD_ROOT
    if ($given -notmatch '^[A-Za-z]:\\[^\\]') { throw 'Expected an absolute local installation path.' }
    $root = [System.IO.Path]::GetFullPath($given).TrimEnd('\')
    if ($root.Length -le 3) { throw 'A drive root cannot be an installation path.' }
    $exists = Assert-OrdinaryDirectory $root
    if ($Mode -eq 'CheckInstall') {
        if ($exists -and (Get-ChildItem -LiteralPath $root -Force | Select-Object -First 1)) {
            throw 'The installation directory is not empty.'
        }
        exit 0
    }
    if (-not $exists) { exit 0 }
    $items = ConvertFrom-Json -InputObject (Get-Content -LiteralPath $Manifest -Raw -Encoding UTF8)
    $directories = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($item in $items) {
        $relative = $item.path
        if ($relative -isnot [string] -or $relative -match '[\\:\*?<>|"\x00-\x1f]' -or
            ($relative -split '/' | Where-Object { -not $_ -or $_ -match '^\.{1,2}$|[. ]$' }) -or
            $item.sha256 -notmatch '^[a-f0-9]{64}$') { throw 'Invalid packaged file record.' }
        $segments = $relative -split '/'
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
            # Unknown, inaccessible, linked and missing entries are left in place.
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
            # Directories with user files or links are left in place.
            continue
        }
    }
    exit 0
} catch {
    Write-Error $_ -ErrorAction Continue
    exit 1
}
