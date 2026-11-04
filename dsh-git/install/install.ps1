# Registers this installed plugin with the desktop profile.
#
# The script lives inside the plugin itself (%USERPROFILE%\dsh-plugins\dsh-git),
# so it keeps working after the workspace it was developed in is gone.
# It takes a profile snapshot, tells DSH to add the plugin directory as a profile
# dependency, and verifies the manifest afterwards.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File install\install.ps1
#   powershell -ExecutionPolicy Bypass -File install\install.ps1 -DryRun
param(
  [switch]$DryRun,
  [string]$Profile = 'desktop',
  [string]$PluginDir,
  [string]$BackupRoot
)

$ErrorActionPreference = 'Stop'

$pluginRoot = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($PluginDir)) { $PluginDir = $pluginRoot }
if ([string]::IsNullOrWhiteSpace($BackupRoot)) { $BackupRoot = Join-Path $PSScriptRoot 'backups' }

$dshCmd = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd'
$profileDir = Join-Path $env:USERPROFILE ".dsh\profiles\$Profile"

if (-not (Test-Path $PluginDir)) { throw "plugin directory not found: $PluginDir" }
foreach ($required in @('package.json', 'index.js', 'cordis.patch.yml', 'lib\git.mjs', 'lib\tools-read.mjs', 'lib\tools-write.mjs')) {
  if (-not (Test-Path (Join-Path $PluginDir $required))) { throw "plugin directory is incomplete, missing: $required" }
}
if (-not (Test-Path $dshCmd)) { throw "dsh CLI not found: $dshCmd" }
if (-not (Test-Path $profileDir)) { throw "profile not found: $profileDir" }

Write-Host "== plan ==" -ForegroundColor Cyan
Write-Host "  plugin:  $PluginDir"
Write-Host "  profile: $profileDir"
if ($DryRun) {
  Write-Host "  would snapshot profile config files into $BackupRoot\<timestamp>"
  Write-Host "  would run: dsh.cmd plugin --profile $Profile add `"$PluginDir`""
  return
}

Write-Host "== backup profile ==" -ForegroundColor Cyan
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backupDir = Join-Path $BackupRoot $stamp
New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
foreach ($name in @('package.json', 'cordis.patch.yml', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'compatibility.json')) {
  $path = Join-Path $profileDir $name
  if (Test-Path $path) { Copy-Item -LiteralPath $path -Destination (Join-Path $backupDir $name) -Force }
}
Set-Content -LiteralPath (Join-Path $backupDir 'profile-dir.txt') -Value $profileDir -Encoding UTF8
Write-Host "  snapshot: $backupDir" -ForegroundColor Green

Write-Host "== install ==" -ForegroundColor Cyan
$output = & $dshCmd plugin --profile $Profile add $PluginDir 2>&1
$code = $LASTEXITCODE
$output | ForEach-Object { Write-Host "  $_" }
if ($code -ne 0) {
  Write-Warning "install exit code $code; profile snapshot kept at $backupDir"
  exit $code
}

Write-Host "== verify profile manifest ==" -ForegroundColor Cyan
$manifest = Get-Content -LiteralPath (Join-Path $profileDir 'package.json') -Raw | ConvertFrom-Json
$dep = $manifest.dependencies.'@local/dsh-git'
$bundles = @($manifest.dsh.profile.bundles)
Write-Host "  dependency: $dep"
Write-Host "  bundles: $($bundles -join ', ')"
if ($null -eq $dep) { Write-Warning 'dependency missing from profile package.json' }
elseif ($bundles -notcontains '@local/dsh-git') { Write-Warning 'bundle missing from dsh.profile.bundles' }
else { Write-Host '  OK: bundle registered' -ForegroundColor Green }

Write-Host ''
Write-Host 'Restart DeepSeek Harness to activate the 21 native git tools.' -ForegroundColor Yellow
Write-Host "Rollback: powershell -ExecutionPolicy Bypass -File install\rollback.ps1 -BackupDir `"$backupDir`""
