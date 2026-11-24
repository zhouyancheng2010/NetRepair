param(
  [ValidateSet('status', 'apply', 'kill')]
  [string]$Mode = 'status',
  [int]$ProcId = 0,
  [string]$Out = ''
)
$ErrorActionPreference = 'Continue'

function Emit($obj) {
  $json = $obj | ConvertTo-Json -Depth 6
  if ($Out) { $json | Out-File -FilePath $Out -Encoding utf8 } else { $json }
}

function Get-Timeout([string]$sub, [string]$id) {
  try {
    $txt = (powercfg /q SCHEME_CURRENT $sub $id) -join "`n"
    $m = [regex]::Match($txt, '当前交流电源设置索引:\s*0x([0-9A-Fa-f]+)')
    if ($m.Success) { return [Convert]::ToInt32($m.Groups[1].Value, 16) }
  } catch {}
  return -1
}

function Get-SectionItems {
  $raw = powercfg /requests
  $items = New-Object System.Collections.ArrayList
  $section = ''
  $last = $null
  foreach ($line in $raw) {
    $t = $line.Trim()
    if ($t -match '^(DISPLAY|SYSTEM|AWAYMODE|执行|PERFBOOST|ACTIVELOCKSCREEN):$') {
      $section = $t.TrimEnd(':')
      $last = $null
      continue
    }
    if ($t -eq '' -or $t -eq '无。' -or $t -eq 'None.') { continue }
    if ($t -match '^\[PROCESS\]\s*(.+)$') {
      $last = [pscustomobject]@{ kind = $section; type = '进程'; name = ''; path = $Matches[1]; reason = ''; pid = 0 }
      [void]$items.Add($last)
      continue
    }
    if ($t -match '^\[DRIVER\]\s*(.+)$') {
      $last = [pscustomobject]@{ kind = $section; type = '驱动'; name = $Matches[1]; path = ''; reason = ''; pid = 0 }
      [void]$items.Add($last)
      continue
    }
    if ($last -ne $null -and -not $last.reason) { $last.reason = $t }
  }
  foreach ($it in $items) {
    if ($it.path) {
      $it.name = Split-Path $it.path -Leaf
      try {
        $pname = [System.IO.Path]::GetFileNameWithoutExtension($it.name)
        $proc = Get-Process -Name $pname -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($proc) { $it.pid = [int]$proc.Id }
      } catch {}
    }
  }
  return $items
}

switch ($Mode) {
  'status' {
    $items = Get-SectionItems
    $monitor = Get-Timeout 'SUB_VIDEO' 'VIDEOIDLE'
    $sleep = Get-Timeout 'SUB_SLEEP' 'STANDBYIDLE'
    $ss = Get-ItemProperty 'HKCU:\Control Panel\Desktop' -ErrorAction SilentlyContinue
    $wake = (powercfg /waketimers) -join "`n"
    $wakeCount = 0
    if ($wake -and $wake -notmatch '不存在|None') { $wakeCount = ([regex]::Matches($wake, '\[PROCESS\]|定时器|Timer')).Count }
    Emit @{
      ok = $true
      items = @($items)
      total = $items.Count
      displayBlockers = @($items | Where-Object { $_.kind -eq 'DISPLAY' }).Count
      systemBlockers = @($items | Where-Object { $_.kind -eq 'SYSTEM' }).Count
      monitorTimeout = $monitor
      sleepTimeout = $sleep
      screenSaverActive = [int]$ss.ScreenSaveActive
      screenSaverTimeout = [int]$ss.ScreenSaveTimeOut
      wakeTimers = $wakeCount
    }
  }
  'apply' {
    powercfg /change monitor-timeout-ac 10 | Out-Null
    powercfg /change standby-timeout-ac 30 | Out-Null
    powercfg /change monitor-timeout-dc 5 | Out-Null
    powercfg /change standby-timeout-dc 15 | Out-Null
    Set-ItemProperty 'HKCU:\Control Panel\Desktop' -Name ScreenSaveActive -Value '1' -ErrorAction SilentlyContinue
    Set-ItemProperty 'HKCU:\Control Panel\Desktop' -Name ScreenSaveTimeOut -Value '600' -ErrorAction SilentlyContinue
    Set-ItemProperty 'HKCU:\Control Panel\Desktop' -Name ScreenSaverIsSecure -Value '1' -ErrorAction SilentlyContinue
    Set-ItemProperty 'HKCU:\Control Panel\Desktop' -Name 'SCRNSAVE.EXE' -Value 'C:\Windows\System32\scrnsave.scr' -ErrorAction SilentlyContinue
    rundll32.exe user32.dll,UpdatePerUserSystemParameters 2>$null
    Emit @{ ok = $true; monitorTimeout = 600; sleepTimeout = 1800; screenSaverTimeout = 600 }
  }
  'kill' {
    if (-not $ProcId) { throw '缺少 PID' }
    try {
      Stop-Process -Id $ProcId -Force -ErrorAction Stop
      Emit @{ ok = $true; pid = $ProcId }
    } catch {
      Emit @{ ok = $false; pid = $ProcId; error = $_.Exception.Message }
    }
  }
}
