$ErrorActionPreference = "Stop"
$DataDir = if ($env:MAGPIE_HUBD_DIR) { $env:MAGPIE_HUBD_DIR } else { Join-Path $env:USERPROFILE ".magpie-hubd" }
$LockPath = Join-Path $DataDir "hubd.lock"

if (-not (Test-Path $LockPath)) {
  Write-Host "[stop-hubd] No hubd.lock found; daemon is not running."
  exit 0
}

$lock = Get-Content $LockPath -Raw | ConvertFrom-Json
$targetPid = [int]$lock.pid
$proc = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
if ($null -eq $proc) {
  Remove-Item $LockPath -Force -ErrorAction SilentlyContinue
  Write-Host "[stop-hubd] Removed stale lock for PID $targetPid."
  exit 0
}

if ($proc.ProcessName -ne "node") {
  throw "[stop-hubd] Refusing to stop PID $targetPid because process name is '$($proc.ProcessName)', expected 'node'."
}

Stop-Process -Id $targetPid -Force
Remove-Item $LockPath -Force -ErrorAction SilentlyContinue
Write-Host "[stop-hubd] Stopped magpie-hubd PID $targetPid cleanly."
