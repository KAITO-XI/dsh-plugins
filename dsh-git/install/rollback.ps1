# Rolls the desktop profile back to a snapshot taken by install\install.ps1.
#
# The snapshots live next to this script, inside the plugin directory, so the
# rollback path survives deletion of the original development workspace.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File install\rollback.ps1                  # newest snapshot
#   powershell -ExecutionPolicy Bypass -File install\rollback.ps1 -BackupDir "<path>"
#   powershell -ExecutionPolicy Bypass -File install\rollback.ps1 -DryRun
param(
  [string]$BackupDir,
  [string]$Profile = 'desktop',
  [string]$BackupRoot,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($BackupRoot)) { $BackupRoot = Join-Path $PSScriptRoot 'backups' }

$dshCmd = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd'
$profileDir = Join-Path $env:USERPROFILE ".dsh\profiles\$Profile"

if ([string]::IsNullOrWhiteSpace($BackupDir)) {
  $BackupDir = Get-ChildItem $BackupRoot -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending | Select-Object -First 1 -ExpandProperty FullName
}
if ([string]::IsNullOrWhiteSpace($BackupDir) -or -not (Test-Path $BackupDir)) { throw "no snapshot found under $BackupRoot" }

Write-Host "== rollback from $BackupDir ==" -ForegroundColor Cyan
if ($DryRun) {
  Write-Host "  would restore package.json / cordis.patch.yml / pnpm-lock.yaml / pnpm-workspace.yaml into $profileDir"
  Write-Host "  would run: dsh.cmd plugin --profile $Profile install"
  return
}

foreach ($name in @('package.json', 'cordis.patch.yml', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'compatibility.json')) {
  $saved = Join-Path $BackupDir $name
  if (Test-Path $saved) {
    Copy-Item -LiteralPath $saved -Destination (Join-Path $profileDir $name) -Force
    Write-Host "  restored $name"
  } else {
    Write-Host "  skipped $name (absent in snapshot)"
  }
}

Write-Host '== resync profile node_modules ==' -ForegroundColor Cyan
$output = & $dshCmd plugin --profile $Profile install 2>&1
$code = $LASTEXITCODE
$output | ForEach-Object { Write-Host "  $_" }
if ($code -ne 0) { Write-Warning "pnpm install exit code $code; check $profileDir\.plugin-manager\logs" ; exit $code }

Write-Host ''
Write-Host 'Restart DeepSeek Harness to drop the git tools.' -ForegroundColor Yellow
