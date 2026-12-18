param(
  [int]$Port = 4310,
  [string]$RelayUrl = "",
  [string]$TunnelUrl = "",
  [switch]$TailscaleServe,
  [switch]$Foreground
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$CliPath = Join-Path $RepoRoot "services\magpie-hubd\src\cli.mjs"
$DataDir = if ($env:MAGPIE_HUBD_DIR) { $env:MAGPIE_HUBD_DIR } else { Join-Path $env:USERPROFILE ".magpie-hubd" }
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null

$env:MAGPIE_HUBD_PORT = "$Port"
if ($RelayUrl) { $env:MAGPIE_HUBD_RELAY = $RelayUrl }
if ($TunnelUrl) { $env:MAGPIE_HUBD_TUNNEL_URL = $TunnelUrl }
if ($TailscaleServe) { $env:MAGPIE_HUBD_TAILSCALE_SERVE = "1" }

if ($Foreground) {
  & node $CliPath start
  exit $LASTEXITCODE
}

$LogOut = Join-Path $DataDir "hubd.out.log"
$LogErr = Join-Path $DataDir "hubd.err.log"
$LockPath = Join-Path $DataDir "hubd.lock"

$proc = Start-Process -FilePath "node" -ArgumentList @($CliPath, "start") -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $LogOut -RedirectStandardError $LogErr -PassThru

for ($i = 0; $i -lt 25; $i++) {
  Start-Sleep -Milliseconds 200
  if (Test-Path $LockPath) {
    $lock = Get-Content $LockPath -Raw | ConvertFrom-Json
    if ($lock.pid -eq $proc.Id) {
      Write-Host "[start-hubd] Started PID=$($proc.Id) hostId=$($lock.hostId) port=$($lock.port)"
      exit 0
    }
  }
}

Write-Warning "[start-hubd] Process PID=$($proc.Id) launched, check logs at $LogOut"
