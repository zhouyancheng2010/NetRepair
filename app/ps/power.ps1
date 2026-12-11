param(
  [ValidateSet('status', 'apply', 'kill')]
  [string]$Mode = 'status',
  [int]$ProcId = 0,
  [string]$Out = ''
)
# 电源与唤醒：powercfg / 注册表查询各自 try/catch，查询失败置 $null（未知），
# 不再用 -1/0 冒充"从不"或"没有阻止项"；apply 逐项记录成功/失败，失败不再谎报成功。
$ErrorActionPreference = 'Stop'
$warnings = New-Object System.Collections.ArrayList

function Emit($obj) {
  $obj.warnings = @($warnings)
  $json = $obj | ConvertTo-Json -Depth 6 -Compress
  if ($Out) { $json | Out-File -FilePath $Out -Encoding utf8 } else { $json }
}

function Get-Timeout([string]$sub, [string]$id) {
  # 返回秒数；查询/解析失败返回 $null（未知 ≠ 从不）
  try {
    $txt = @(powercfg /q SCHEME_CURRENT $sub $id 2>&1 | ForEach-Object { [string]$_ }) -join "`n"
    if ($LASTEXITCODE -ne 0) {
      [void]$warnings.Add("powercfg /q $sub $id 退出码 $LASTEXITCODE")
      return $null
    }
    $m = [regex]::Match($txt, '当前交流电源设置索引:\s*0x([0-9A-Fa-f]+)')
    if (-not $m.Success) { $m = [regex]::Match($txt, 'Current AC Power Setting Index:\s*0x([0-9A-Fa-f]+)') }
    if ($m.Success) { return [Convert]::ToInt32($m.Groups[1].Value, 16) }
    [void]$warnings.Add("powercfg /q $sub $id 未解析到交流电源设置索引（输出格式与预期不同）")
    return $null
  } catch {
    [void]$warnings.Add("powercfg /q $sub $id 执行失败：$($_.Exception.Message)")
    return $null
  }
}

function Get-SectionItems {
  # 解析 powercfg /requests；命令本身失败返回 $null（未知），成功但没有阻止项返回空集合
  $raw = @()
  try {
    $raw = @(powercfg /requests 2>&1 | ForEach-Object { [string]$_ })
    if ($LASTEXITCODE -ne 0) {
      [void]$warnings.Add("powercfg /requests 退出码 $LASTEXITCODE")
      return $null
    }
  } catch {
    [void]$warnings.Add("powercfg /requests 执行失败：$($_.Exception.Message)")
    return $null
  }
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
    if (-not $it.path) { continue }
    try { $it.name = Split-Path $it.path -Leaf } catch { $it.name = $it.path }
    # 进程已退出/PID 查不到时保持 0（这里 0 表示"没有可结束的进程"，不是查询失败）
    try {
      $pname = [System.IO.Path]::GetFileNameWithoutExtension($it.name)
      $proc = Get-Process -Name $pname -ErrorAction Stop | Select-Object -First 1
      if ($proc) { $it.pid = [int]$proc.Id }
    } catch { }
  }
  return ,$items
}

try {
  switch ($Mode) {
    'status' {
      $items = Get-SectionItems
      $monitor = Get-Timeout 'SUB_VIDEO' 'VIDEOIDLE'
      $sleep = Get-Timeout 'SUB_SLEEP' 'STANDBYIDLE'
      # 屏保设置：注册表读不到 → $null
      $ssActive = $null
      $ssTimeout = $null
      try {
        $ss = Get-ItemProperty -LiteralPath 'HKCU:\Control Panel\Desktop' -ErrorAction Stop
        if ($null -ne $ss.ScreenSaveActive) { $ssActive = [int]$ss.ScreenSaveActive }
        if ($null -ne $ss.ScreenSaveTimeOut) { $ssTimeout = [int]$ss.ScreenSaveTimeOut }
      } catch {
        [void]$warnings.Add("屏保设置读取失败：$($_.Exception.Message)")
        $ssActive = $null
        $ssTimeout = $null
      }
      # 唤醒定时器
      $wakeCount = $null
      try {
        $wake = @(powercfg /waketimers 2>&1 | ForEach-Object { [string]$_ }) -join "`n"
        if ($LASTEXITCODE -ne 0) {
          [void]$warnings.Add("powercfg /waketimers 退出码 $LASTEXITCODE")
          $wakeCount = $null
        } else {
          $wakeCount = 0
          if ($wake -and $wake -notmatch '不存在|None') { $wakeCount = ([regex]::Matches($wake, '\[PROCESS\]|定时器|Timer')).Count }
        }
      } catch {
        [void]$warnings.Add("powercfg /waketimers 执行失败：$($_.Exception.Message)")
        $wakeCount = $null
      }
      Emit @{
        ok = $true
        items = $items
        total = $(if ($null -ne $items) { $items.Count } else { $null })
        displayBlockers = $(if ($null -ne $items) { @($items | Where-Object { $_.kind -eq 'DISPLAY' }).Count } else { $null })
        systemBlockers = $(if ($null -ne $items) { @($items | Where-Object { $_.kind -eq 'SYSTEM' }).Count } else { $null })
        monitorTimeout = $monitor
        sleepTimeout = $sleep
        screenSaverActive = $ssActive
        screenSaverTimeout = $ssTimeout
        wakeTimers = $wakeCount
      }
    }
    'apply' {
      $failed = 0
      $changes = @(
        @{ label = 'monitor-timeout-ac'; value = '10' },
        @{ label = 'standby-timeout-ac'; value = '30' },
        @{ label = 'monitor-timeout-dc'; value = '5' },
        @{ label = 'standby-timeout-dc'; value = '15' }
      )
      foreach ($c in $changes) {
        try {
          $null = @(powercfg /change $c.label $c.value 2>&1 | ForEach-Object { [string]$_ })
          if ($LASTEXITCODE -ne 0) { throw "退出码 $LASTEXITCODE" }
        } catch {
          $failed++
          [void]$warnings.Add("powercfg /change $($c.label) 失败：$($_.Exception.Message)")
        }
      }
      $ssWrites = @(
        @{ name = 'ScreenSaveActive'; value = '1' },
        @{ name = 'ScreenSaveTimeOut'; value = '600' },
        @{ name = 'ScreenSaverIsSecure'; value = '1' },
        @{ name = 'SCRNSAVE.EXE'; value = 'C:\Windows\System32\scrnsave.scr' }
      )
      foreach ($w in $ssWrites) {
        try {
          Set-ItemProperty -LiteralPath 'HKCU:\Control Panel\Desktop' -Name $w.name -Value $w.value -ErrorAction Stop
        } catch {
          $failed++
          [void]$warnings.Add("屏保设置 $($w.name) 写入失败：$($_.Exception.Message)")
        }
      }
      try {
        Start-Process -FilePath 'rundll32.exe' -ArgumentList 'user32.dll,UpdatePerUserSystemParameters' -WindowStyle Hidden -ErrorAction Stop | Out-Null
      } catch {
        [void]$warnings.Add("刷新桌面参数失败（可能需注销后才生效）：$($_.Exception.Message)")
      }
      # 回读实际值：读不到就是 $null，不写死 600/1800 冒充设置成功
      $monitor = Get-Timeout 'SUB_VIDEO' 'VIDEOIDLE'
      $sleep = Get-Timeout 'SUB_SLEEP' 'STANDBYIDLE'
      $ssTimeout = $null
      try {
        $ss = Get-ItemProperty -LiteralPath 'HKCU:\Control Panel\Desktop' -ErrorAction Stop
        if ($null -ne $ss.ScreenSaveTimeOut) { $ssTimeout = [int]$ss.ScreenSaveTimeOut }
      } catch { $ssTimeout = $null }
      Emit @{
        ok = ($failed -eq 0)
        error = $(if ($failed -gt 0) { "有 $failed 项设置失败，详见 warnings" } else { '' })
        monitorTimeout = $monitor
        sleepTimeout = $sleep
        screenSaverTimeout = $ssTimeout
      }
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
    default { throw "未知模式 $Mode" }
  }
} catch {
  $errObj = [ordered]@{ ok = $false; error = $_.Exception.Message; warnings = @($warnings) }
  try {
    if ($Out) { $errObj | ConvertTo-Json -Depth 6 -Compress | Out-File -FilePath $Out -Encoding utf8 }
    else { $errObj | ConvertTo-Json -Depth 6 -Compress }
  } catch { }
  exit 0
}
