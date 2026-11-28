# Starts the local HOS stack (development only) in the background, with logs in .local/logs:
#   cell API :3000, cell worker, cell web :5173, Control Plane API :4000, Control Plane web :5174,
#   development identity issuer :4100.
# Prerequisites: PostgreSQL reachable as configured in apps/api/.env and apps/control-plane/.env
# (see tools/local/README.md), `pnpm install`, and built API/Control Plane (`pnpm build`).
$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$logs = Join-Path $root '.local\logs'
New-Item -ItemType Directory -Force $logs | Out-Null
$node = (Get-Command node).Source

# Refuse to start a second copy: a busy port means a previous stack (or something else) is running.
$busy = @(4100, 3000, 4000, 5173, 5174) | Where-Object {
  Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $_ -State Listen -ErrorAction SilentlyContinue
}
if ($busy.Count -gt 0) {
  Write-Error "Ports already in use: $($busy -join ', '). Run tools/local/stop-all.ps1 first, or stop whatever holds them."
}

function Start-Service-Process([string]$name, [string]$dir, [string[]]$arguments) {
  $p = Start-Process $node -ArgumentList $arguments -WorkingDirectory (Join-Path $root $dir) `
    -RedirectStandardOutput (Join-Path $logs "$name.out.log") -RedirectStandardError (Join-Path $logs "$name.err.log") `
    -WindowStyle Hidden -PassThru
  "$name=$($p.Id)"
}

$pids = @(
  Start-Service-Process 'idp' '.' @('tools/dev-identity/server.mjs')
  Start-Service-Process 'api' 'apps/api' @('--env-file-if-exists=.env', 'dist/main.js')
  Start-Service-Process 'worker' 'apps/api' @('--env-file-if-exists=.env', 'dist/main-worker.js')
  Start-Service-Process 'cp' 'apps/control-plane' @('--env-file-if-exists=.env', 'dist/main.js')
  Start-Service-Process 'web' 'apps/web' @('node_modules/vite/bin/vite.js', '--host', '127.0.0.1')
  Start-Service-Process 'cpweb' 'apps/control-plane-web' @('node_modules/vite/bin/vite.js', '--host', '127.0.0.1')
)
Set-Content (Join-Path $logs 'pids.txt') $pids
$pids
