[CmdletBinding(SupportsShouldProcess)]
param()
$ErrorActionPreference = 'Stop'
$source = $PSScriptRoot
$root = Join-Path $HOME '.dsh'
$dest = Join-Path $root 'local-plugins\dsh-papergrade'
$linked = Join-Path $root 'profiles\desktop\node_modules\dsh-papergrade'
function Get-PaperGradeManifest([string]$Directory) {
    $manifest = Get-Content -LiteralPath (Join-Path $Directory 'package.json') -Encoding UTF8 -Raw | ConvertFrom-Json
    if ($manifest.name -ne 'dsh-papergrade') { throw "Unexpected plugin at $Directory" }
    return $manifest
}
$package = Get-PaperGradeManifest $source
$current = Get-PaperGradeManifest $dest
if ($package.version -ne '0.5.0') { throw 'Expected PaperGrade 0.5.0' }
if ((Get-Item -LiteralPath $dest -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected redirected plugin folder' }
if (@(Get-ChildItem -LiteralPath $dest -Force -Recurse -Attributes ReparsePoint).Count -gt 0) { throw 'Unexpected redirects in installed plugin' }
$link = Get-Item -LiteralPath $linked -Force
if ($link.LinkType -notin @('Junction','SymbolicLink') -or ([string]$link.Target).TrimEnd('\') -ne $dest) {
    throw 'This installer requires a desktop profile linked to .dsh\local-plugins\dsh-papergrade. Use the tgz for other setups.'
}
$runtimePath = Join-Path $root 'dsh-runtimes\dsh-primary-runtime\runtime.json'
if (Test-Path -LiteralPath $runtimePath) {
    $version = (Get-Content -LiteralPath $runtimePath -Raw -Encoding UTF8 | ConvertFrom-Json).desktopVersion
    if ($version -ne $package.engines.dsh) { throw "Check Harness compatibility before updating ($version)" }
}
$python = if ($env:PAPERGRADE_PYTHON) { $env:PAPERGRADE_PYTHON } else { 'python' }
& $python -B -c "import sys,pymupdf, PIL, defusedxml, pywinauto, win32clipboard; assert sys.version_info >= (3,11)"
if ($LASTEXITCODE -ne 0) { throw 'Check Python and run python -m pip install -r source\engine\requirements.txt' }
$files = @('package.json') + @($package.files)
foreach ($name in $files) {
    if ($name -match '(^[\\/]|:|\.\.)' -or !(Test-Path -LiteralPath (Join-Path $source $name))) { throw "Invalid or missing file $name" }
}
Write-Host "PaperGrade $($current.version) -> $($package.version)"
if (!$PSCmdlet.ShouldProcess($dest, 'Back up current version and update PaperGrade')) { return }
if (Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue) { throw 'Exit DeepSeek Harness completely, including the tray icon, and run again.' }
$backup = Join-Path $root ('papergrade-backups\' + (Get-Date -Format 'yyyyMMdd-HHmmss-fff'))
New-Item -ItemType Directory -Path $backup | Out-Null
Get-ChildItem -LiteralPath $dest -Force | Copy-Item -Destination $backup -Recurse -Force
Write-Host "Backup: $backup"
try {
    foreach ($name in $files) {
        $item = Get-Item -LiteralPath (Join-Path $source $name)
        $target = Join-Path $dest $name
        if ($item.PSIsContainer) {
            New-Item -ItemType Directory -Path $target -Force | Out-Null
            Get-ChildItem -LiteralPath $item.FullName -Force | Copy-Item -Destination $target -Force -Recurse
        } else {
            New-Item -Path (Split-Path -Parent $target) -ItemType Directory -Force | Out-Null
            Copy-Item -LiteralPath $item.FullName -Destination $target -Force
        }
    }
    foreach ($file in Get-ChildItem -LiteralPath $source -File -Recurse) {
        $rel = $file.FullName.Substring($source.Length+1).Replace('\','/')
        if (-not ($files | Where-Object { $rel -eq $_ -or $rel.StartsWith("$_/") })) { continue }
        if ((Get-FileHash -LiteralPath (Join-Path $dest $rel)).Hash -ne (Get-FileHash -LiteralPath $file.FullName).Hash) {
            throw "Verification failed: $rel"
        }
    }
} catch {
    Get-ChildItem -LiteralPath $backup -Force | Copy-Item -Destination $dest -Force -Recurse
    throw
}
Write-Host 'Update verified. Reopen DeepSeek Harness and select PaperGrade.'
