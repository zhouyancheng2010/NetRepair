param([string]$Out = '')
$ErrorActionPreference = 'Continue'
$log = Join-Path $env:APPDATA 'safe-center\netguard.log'
$dir = Split-Path $log -Parent
if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }

$fixed = @()
try {
  $bad = @(Get-NetAdapter -Physical -ErrorAction SilentlyContinue | Where-Object { $_.AdminStatus -eq 'Down' })
  foreach ($a in $bad) {
    try {
      Enable-NetAdapter -Name $a.Name -Confirm:$false -ErrorAction Stop
      $fixed += $a.Name
      ("{0} enabled {1}" -f (Get-Date -Format 's'), $a.Name) | Add-Content -Path $log -Encoding UTF8
    } catch {
      ("{0} failed {1}: {2}" -f (Get-Date -Format 's'), $a.Name, $_.Exception.Message) | Add-Content -Path $log -Encoding UTF8
    }
  }
} catch {
  ("{0} guard error: {1}" -f (Get-Date -Format 's'), $_.Exception.Message) | Add-Content -Path $log -Encoding UTF8
}

$json = @{ ok = $true; fixed = $fixed; checked = (Get-Date -Format 's') } | ConvertTo-Json
if ($Out) { $json | Out-File -FilePath $Out -Encoding utf8 } else { $json }
