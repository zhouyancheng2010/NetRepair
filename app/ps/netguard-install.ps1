param([string]$Out = '')
$ErrorActionPreference = 'Continue'
$taskName = 'SafeCenter-NetGuard'
$appData = Join-Path $env:APPDATA 'safe-center'
if (-not (Test-Path $appData)) { New-Item -ItemType Directory -Path $appData -Force | Out-Null }
$script = Join-Path $appData 'netguard.ps1'

# 内联写入看护脚本（runPS 会把脚本文本内联执行，不能用 PSScriptRoot 复制）
$content = @'
param([string]$Out = "")
$ErrorActionPreference = "Continue"
$log = Join-Path $env:APPDATA "safe-center\netguard.log"
$dir = Split-Path $log -Parent
if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
$fixed = @()
try {
  $bad = @(Get-NetAdapter -Physical -ErrorAction SilentlyContinue | Where-Object { $_.AdminStatus -eq "Down" })
  foreach ($a in $bad) {
    try {
      Enable-NetAdapter -Name $a.Name -Confirm:$false -ErrorAction Stop
      $fixed += $a.Name
      ("{0} enabled {1}" -f (Get-Date -Format s), $a.Name) | Add-Content -Path $log -Encoding UTF8
    } catch {
      ("{0} failed {1}: {2}" -f (Get-Date -Format s), $a.Name, $_.Exception.Message) | Add-Content -Path $log -Encoding UTF8
    }
  }
} catch {
  ("{0} guard error: {1}" -f (Get-Date -Format s), $_.Exception.Message) | Add-Content -Path $log -Encoding UTF8
}
@{ ok = $true; fixed = $fixed; checked = (Get-Date -Format s) } | ConvertTo-Json
'@
$content | Out-File -FilePath $script -Encoding utf8

$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $script + '"')
$t1 = New-ScheduledTaskTrigger -AtLogOn
$t2 = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
try {
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger @($t1, $t2) -RunLevel Highest -Description '安全卫士：网卡被禁用时自动恢复' -Force | Out-Null
  $ok = $true
  $err = ''
} catch {
  $ok = $false
  $err = $_.Exception.Message
}
$json = @{ ok = $ok; task = $taskName; script = $script; error = $err } | ConvertTo-Json
if ($Out) { $json | Out-File -FilePath $Out -Encoding utf8 } else { $json }
