# Stops the processes started by start-all.ps1 (only those, by recorded process ID).
$file = Join-Path (Resolve-Path (Join-Path $PSScriptRoot '..\..')) '.local\logs\pids.txt'
if (-not (Test-Path $file)) { 'nothing recorded'; return }
foreach ($line in Get-Content $file) {
  $name, $id = $line -split '='
  $p = Get-Process -Id ([int]$id) -ErrorAction SilentlyContinue
  if ($null -ne $p -and $p.ProcessName -eq 'node') { Stop-Process -Id $p.Id; "stopped $name ($id)" }
}
Remove-Item $file
