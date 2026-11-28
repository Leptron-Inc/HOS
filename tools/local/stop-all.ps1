# Stops the local HOS stack: the processes recorded by start-all.ps1, and any leftover copy of a
# stack process (from an earlier run whose record was lost) that still holds one of the stack's
# ports. A leftover is stopped only if its command line is one of this stack's entry points.
$root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$file = Join-Path $root '.local\logs\pids.txt'
$entryPoints = 'dist/main\.js|dist/main-worker\.js|tools/dev-identity/server\.mjs|node_modules/vite/bin/vite\.js'

if (Test-Path $file) {
  foreach ($line in Get-Content $file) {
    $name, $id = $line -split '='
    $p = Get-Process -Id ([int]$id) -ErrorAction SilentlyContinue
    if ($null -ne $p -and $p.ProcessName -eq 'node') { Stop-Process -Id $p.Id -Force; "stopped $name ($id)" }
  }
  Remove-Item $file
}

# Leftovers: listeners on the stack's ports, plus workers (no port), started from this toolchain.
$ports = 4100, 3000, 4000, 5173, 5174
$candidates = @()
foreach ($port in $ports) {
  Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
    ForEach-Object { $candidates += $_.OwningProcess }
}
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object { $_.CommandLine -match 'dist/main-worker\.js' -and $null -ne $node -and $_.ExecutablePath -eq $node } |
  ForEach-Object { $candidates += $_.ProcessId }
foreach ($id in ($candidates | Sort-Object -Unique)) {
  $p = Get-CimInstance Win32_Process -Filter "ProcessId = $id"
  if ($null -ne $p -and $p.Name -eq 'node.exe' -and $p.CommandLine -match $entryPoints) {
    Stop-Process -Id $id -Force
    "stopped leftover $id ($($p.CommandLine -replace '^.*?node(\.exe)?"?\s*', ''))"
  }
}
