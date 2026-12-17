param(
  [ValidateSet('status', 'backup', 'restore', 'list', 'autotask', 'setmirror', 'restorefile')]
  [string]$Mode = 'status',
  [string]$Name = '',
  [string]$Out = '',
  [switch]$Enable,
  [string]$Mirror = '',
  [string]$File = '',
  [string]$AppPath = ''
)
# 快速访问固定项：备份目录、镜像目录、计划任务、事件日志各自 try/catch。
# 读不到的字段置 $null（未知），不再用 0/false 冒充"没有备份/未开启自动备份/无崩溃"。
$ErrorActionPreference = 'Stop'
$warnings = New-Object System.Collections.ArrayList

function Emit($obj) {
  $obj.warnings = @($warnings)
  $json = $obj | ConvertTo-Json -Depth 6 -Compress
  if ($Out) { $json | Out-File -FilePath $Out -Encoding utf8 } else { $json }
}

$srcDir = Join-Path $env:APPDATA 'Microsoft\Windows\Recent\AutomaticDestinations'
$srcFile = Join-Path $srcDir 'f01b4d95cf55d32a.automaticDestinations-ms'
$bakDir = Join-Path $env:APPDATA 'safe-center\quickaccess'
$cfgFile = Join-Path $env:APPDATA 'safe-center\quickaccess\config.json'

function Get-Mirror {
  # 配置读不到时退回默认目录，但同时记 warning（不静默改写用户配置）
  $def = 'D:\Backup\QuickAccess'
  if (-not (Test-Path -LiteralPath $cfgFile)) { return $def }
  try {
    $c = Get-Content -LiteralPath $cfgFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($c.mirror) { return [string]$c.mirror }
    return $def
  } catch {
    [void]$warnings.Add("镜像目录配置读取失败，本次暂用默认目录 $def：$($_.Exception.Message)")
    return $def
  }
}

$mirrorDir = Get-Mirror
$taskName = 'SafeCenter-QuickAccessBackup'
try {
  if (-not (Test-Path -LiteralPath $bakDir)) { New-Item -ItemType Directory -Path $bakDir -Force -ErrorAction Stop | Out-Null }
} catch {
  [void]$warnings.Add("备份目录创建失败（备份/还原会受影响）：$($_.Exception.Message)")
}

function Get-Backups {
  # 返回备份列表；目录本身读不到返回 $null（未知 ≠ 没有备份）
  if (-not (Test-Path -LiteralPath $bakDir)) { return ,@() }
  try {
    return ,@(Get-ChildItem -LiteralPath $bakDir -Filter '*.automaticDestinations-ms' -ErrorAction Stop |
      Sort-Object LastWriteTime -Descending |
      Select-Object @{n='name';e={$_.Name}}, @{n='size';e={$_.Length}}, @{n='time';e={$_.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss')}})
  } catch {
    [void]$warnings.Add("备份目录读取失败：$($_.Exception.Message)")
    return $null
  }
}

function Save-Backup([string]$tag) {
  if (-not (Test-Path -LiteralPath $srcFile)) { throw '找不到快速访问固定项文件' }
  $stamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
  $dest = Join-Path $bakDir ("{0}-{1}.automaticDestinations-ms" -f $tag, $stamp)
  Copy-Item -LiteralPath $srcFile -Destination $dest -Force -ErrorAction Stop
  # 镜像目录是可选功能：失败只记 warning，不能让本地备份整体算失败
  try {
    if (Test-Path -LiteralPath 'D:\') {
      if (-not (Test-Path -LiteralPath $mirrorDir)) { New-Item -ItemType Directory -Path $mirrorDir -Force -ErrorAction Stop | Out-Null }
      Copy-Item -LiteralPath $dest -Destination (Join-Path $mirrorDir (Split-Path $dest -Leaf)) -Force -ErrorAction Stop
      Get-ChildItem -LiteralPath $mirrorDir -Filter '*.automaticDestinations-ms' -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -Skip 20 | Remove-Item -Force -ErrorAction SilentlyContinue
      Get-ChildItem -LiteralPath $mirrorDir -Filter '*.automaticDestinations-ms' -ErrorAction SilentlyContinue |
        Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-30) } |
        Remove-Item -Force -ErrorAction SilentlyContinue
    }
  } catch {
    [void]$warnings.Add("镜像目录备份失败（本地备份已成功）：$($_.Exception.Message)")
  }
  # 本地保留最近 20 份 + 30 天；清理失败不影响本次备份结果
  try {
    Get-ChildItem -LiteralPath $bakDir -Filter '*.automaticDestinations-ms' -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime -Descending | Select-Object -Skip 20 | Remove-Item -Force -ErrorAction SilentlyContinue
    Get-ChildItem -LiteralPath $bakDir -Filter '*.automaticDestinations-ms' -ErrorAction SilentlyContinue |
      Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-30) } |
      Remove-Item -Force -ErrorAction SilentlyContinue
  } catch {
    [void]$warnings.Add("旧备份清理失败（不影响本次备份）：$($_.Exception.Message)")
  }
  return $dest
}

# Explorer 崩溃计数：Get-WinEvent 在"没有匹配事件"时也会报错，那种情况是 0 而不是查询失败
function Get-ExplorerCrashCount {
  $evErr = @()
  try {
    $ev = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; StartTime = (Get-Date).AddDays(-7) } -ErrorAction SilentlyContinue -ErrorVariable evErr |
      Where-Object { $_.ProviderName -match 'Application Error|Application Hang' -and $_.Message -match 'explorer' })
  } catch {
    [void]$warnings.Add("Explorer 崩溃事件查询失败：$($_.Exception.Message)")
    return $null
  }
  if (@($evErr).Count -eq 0) { return $ev.Count }
  $first = @($evErr)[0]
  $text = ([string]$first.FullyQualifiedErrorId) + ' ' + [string]$first.Exception.Message
  if ($text -match 'NoMatchingEventsFound|No events were found|没有找到|未找到') { return 0 }
  [void]$warnings.Add("Explorer 崩溃事件查询失败：$($first.Exception.Message)")
  return $null
}

# 计划任务是否已创建：任务不存在是正常情况（=未开启），查询本身失败才是未知
function Test-AutoTask {
  $taskErr = @()
  try {
    $hit = @(Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue -ErrorVariable taskErr)
  } catch {
    [void]$warnings.Add("自动备份计划任务查询失败：$($_.Exception.Message)")
    return $null
  }
  if ($hit.Count -gt 0) { return $true }
  if (@($taskErr).Count -eq 0) { return $false }
  $first = @($taskErr)[0]
  if (([string]$first.FullyQualifiedErrorId) -match 'NotFound') { return $false }
  [void]$warnings.Add("自动备份计划任务查询失败：$($first.Exception.Message)")
  return $null
}

try {
  switch ($Mode) {
    'status' {
      $exists = $null
      try { $exists = Test-Path -LiteralPath $srcFile -ErrorAction Stop } catch { $exists = $null }
      $fi = $null
      if ($exists) {
        try {
          $fi = Get-Item -LiteralPath $srcFile -ErrorAction Stop
        } catch {
          [void]$warnings.Add("快速访问固定项文件信息读取失败：$($_.Exception.Message)")
          $fi = $null
        }
      }
      $crashes = Get-ExplorerCrashCount
      $auto = Test-AutoTask
      $backups = Get-Backups
      Emit @{
        ok = $true
        autoTask = $auto
        exists = $exists
        path = $srcFile
        size = $(if ($fi) { $fi.Length } else { $null })
        mtime = $(if ($fi) { $fi.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss') } else { '' })
        backups = $backups
        backupCount = $(if ($null -ne $backups) { @($backups).Count } else { $null })
        explorerCrashes = $crashes
        mirrorDir = $mirrorDir
      }
    }

    'backup' {
      $dest = Save-Backup 'manual'
      Emit @{ ok = $true; file = $dest; backups = (Get-Backups) }
    }

    'restore' {
      if (-not $Name) { throw '缺少备份文件名' }
      $file = Join-Path $bakDir $Name
      if (-not (Test-Path -LiteralPath $file)) { throw '备份文件不存在' }
      $safety = Save-Backup 'pre-restore'
      try {
        Stop-Process -Name explorer -Force -ErrorAction Stop
      } catch {
        [void]$warnings.Add("结束 explorer 失败（文件可能仍被占用）：$($_.Exception.Message)")
      }
      Start-Sleep -Milliseconds 900
      Copy-Item -LiteralPath $file -Destination $srcFile -Force -ErrorAction Stop
      try { Start-Process explorer.exe -ErrorAction Stop | Out-Null } catch { [void]$warnings.Add("重启 explorer 失败，请手动启动：$($_.Exception.Message)") }
      Emit @{ ok = $true; restored = $Name; safety = $safety }
    }

    'autotask' {
      $wrapper = Join-Path $bakDir 'auto-backup.ps1'
      if ($Enable) {
        $content = @'
$src = Join-Path $env:APPDATA 'Microsoft\Windows\Recent\AutomaticDestinations\f01b4d95cf55d32a.automaticDestinations-ms'
$bak = Join-Path $env:APPDATA 'safe-center\quickaccess'
#__GUARD__
if (-not (Test-Path $bak)) { New-Item -ItemType Directory -Path $bak -Force | Out-Null }
if (Test-Path $src) {
  $dest = Join-Path $bak ('auto-' + (Get-Date).ToString('yyyyMMdd-HHmmss') + '.automaticDestinations-ms')
  Copy-Item $src $dest -Force
  $m = 'D:\Backup\QuickAccess'
  try {
    $cf = Join-Path $env:APPDATA 'safe-center\quickaccess\config.json'
    if (Test-Path $cf) { $c = Get-Content $cf -Raw -Encoding UTF8 | ConvertFrom-Json; if ($c.mirror) { $m = [string]$c.mirror } }
  } catch {}
  if ($m -and (Test-Path (Split-Path $m -Qualifier) + '\')) {
    if (-not (Test-Path $m)) { New-Item -ItemType Directory -Path $m -Force | Out-Null }
    Copy-Item $dest (Join-Path $m (Split-Path $dest -Leaf)) -Force
  }
  Get-ChildItem $bak -Filter '*.automaticDestinations-ms' | Sort-Object LastWriteTime -Descending | Select-Object -Skip 20 | Remove-Item -Force -ErrorAction SilentlyContinue
  Get-ChildItem $bak -Filter '*.automaticDestinations-ms' | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-30) } | Remove-Item -Force -ErrorAction SilentlyContinue
  {
    $m2 = $m
    if ($m2 -and (Test-Path $m2)) {
      Get-ChildItem $m2 -Filter '*.automaticDestinations-ms' | Sort-Object LastWriteTime -Descending | Select-Object -Skip 20 | Remove-Item -Force -ErrorAction SilentlyContinue
      Get-ChildItem $m2 -Filter '*.automaticDestinations-ms' | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-30) } | Remove-Item -Force -ErrorAction SilentlyContinue
    }
  }
}
'@
        if ($AppPath) {
          $apEsc = $AppPath.Replace("'", "''")
          $qguard = "if (-not (Test-Path -LiteralPath '" + $apEsc + "')) {`r`n" +
            "  Unregister-ScheduledTask -TaskName 'SafeCenter-QuickAccessBackup' -Confirm:`$false -ErrorAction SilentlyContinue`r`n" +
            "  Remove-Item -LiteralPath (Join-Path `$env:APPDATA 'safe-center\quickaccess\auto-backup.vbs') -Force -ErrorAction SilentlyContinue`r`n" +
            "  Remove-Item -LiteralPath (Join-Path `$env:APPDATA 'safe-center\quickaccess\auto-backup.ps1') -Force -ErrorAction SilentlyContinue`r`n" +
            "  exit 0`r`n}`r`n"
          $content = $content.Replace('#__GUARD__', $qguard)
        } else {
          $content = $content.Replace('#__GUARD__', '')
        }
        $content | Out-File -FilePath $wrapper -Encoding utf8
        # 用 wscript 启动，避免每天 10:00 弹出一个黑色控制台窗口
        $vbs = Join-Path $bakDir 'auto-backup.vbs'
        $vbsContent = 'CreateObject("WScript.Shell").Run "powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File ""' + $wrapper + '""", 0, False'
        $vbsContent | Out-File -FilePath $vbs -Encoding ascii
        $action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('//B //Nologo "' + $vbs + '"')
        $trigger = New-ScheduledTaskTrigger -Daily -At '10:00'
        Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Description '安全卫士：每天备份快速访问固定项' -Force | Out-Null
        Emit @{ ok = $true; enabled = $true; task = $taskName; wrapper = $wrapper }
      } else {
        $unErr = @()
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue -ErrorVariable unErr
        if (@($unErr).Count -gt 0) {
          $first = @($unErr)[0]
          # 任务本来就不存在 = 已经处于"未开启"状态，不算失败
          if (([string]$first.FullyQualifiedErrorId) -notmatch 'NotFound') {
            [void]$warnings.Add("删除计划任务失败：$($first.Exception.Message)")
          }
        }
        # 关掉定时备份时把脚本也删掉，别在用户目录留可执行的残留
        Remove-Item -LiteralPath (Join-Path $bakDir 'auto-backup.vbs') -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath (Join-Path $bakDir 'auto-backup.ps1') -Force -ErrorAction SilentlyContinue
        Emit @{ ok = $true; enabled = $false }
      }
    }

    'setmirror' {
      if (-not $Mirror) { throw '缺少路径' }
      $obj = @{ mirror = $Mirror }
      ($obj | ConvertTo-Json) | Out-File -FilePath $cfgFile -Encoding utf8
      Emit @{ ok = $true; mirror = $Mirror }
    }

    'restorefile' {
      if (-not $File -or -not (Test-Path -LiteralPath $File)) { throw '备份文件不存在' }
      $safety = Save-Backup 'pre-import'
      try {
        Stop-Process -Name explorer -Force -ErrorAction Stop
      } catch {
        [void]$warnings.Add("结束 explorer 失败（文件可能仍被占用）：$($_.Exception.Message)")
      }
      Start-Sleep -Milliseconds 900
      Copy-Item -LiteralPath $File -Destination $srcFile -Force -ErrorAction Stop
      try { Start-Process explorer.exe -ErrorAction Stop | Out-Null } catch { [void]$warnings.Add("重启 explorer 失败，请手动启动：$($_.Exception.Message)") }
      Emit @{ ok = $true; imported = $File; safety = $safety }
    }

    'list' {
      Emit @{ ok = $true; backups = (Get-Backups); dir = $bakDir }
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
