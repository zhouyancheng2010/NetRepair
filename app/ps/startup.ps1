param([string]$Mode = 'status', [string]$Out, [string]$Json)
# 启动项：注册表 Run/RunOnce、启动文件夹、计划任务三类来源各自 try/catch。
# 某一类读不到时跳过该类并写入 warnings；三类全失败才把 items 置 $null（不冒充"没有启动项"）。
$ErrorActionPreference = 'Stop'
$warnings = New-Object System.Collections.ArrayList

$backupFile = Join-Path $env:APPDATA 'safe-center\startup-disabled.json'
$backupDir = Split-Path $backupFile -Parent
$script:backupReadable = $true
try {
  if (-not (Test-Path -LiteralPath $backupDir)) { New-Item -ItemType Directory -Path $backupDir -Force -ErrorAction Stop | Out-Null }
} catch {
  [void]$warnings.Add("备份目录创建失败（禁用/恢复启动项会受影响）：$($_.Exception.Message)")
}

function Read-Backup {
  # 备份里没有该启动项 = 确实没备份；备份文件读不出来 = 未知（用 $script:backupReadable 区分）
  $script:backupReadable = $true
  if (-not (Test-Path -LiteralPath $backupFile)) { return @() }
  try {
    return @(Get-Content -LiteralPath $backupFile -Raw -Encoding UTF8 | ConvertFrom-Json)
  } catch {
    $script:backupReadable = $false
    [void]$warnings.Add("启动项备份读取失败：$($_.Exception.Message)")
    return @()
  }
}

function Write-Backup($items) {
  # 写备份失败必须返回 $false：禁用注册表项前先确认备份落地，否则恢复不回来
  try {
    if (-not (Test-Path -LiteralPath $backupDir)) { New-Item -ItemType Directory -Path $backupDir -Force -ErrorAction Stop | Out-Null }
    @($items) | ConvertTo-Json -Depth 6 -Compress | Out-File -FilePath $backupFile -Encoding utf8
    return $true
  } catch {
    [void]$warnings.Add("启动项备份写入失败：$($_.Exception.Message)")
    return $false
  }
}

function Get-StartupItems {
  $list = New-Object System.Collections.ArrayList
  $srcTotal = 0
  $srcFailed = 0

  # 1) 注册表 Run / RunOnce
  $srcTotal++
  $regFailed = $false
  foreach ($hive in @('HKCU', 'HKLM')) {
    foreach ($run in @('Run', 'RunOnce')) {
      $key = "${hive}:\Software\Microsoft\Windows\CurrentVersion\$run"
      # 键不存在是正常情况（RunOnce 常为空），不算失败
      if (-not (Test-Path -LiteralPath $key)) { continue }
      $props = $null
      try {
        $props = @((Get-ItemProperty -LiteralPath $key -ErrorAction Stop).PSObject.Properties | Where-Object { $_.Name -notlike 'PS*' })
      } catch {
        $regFailed = $true
        [void]$warnings.Add("注册表启动项 $key 读取失败：$($_.Exception.Message)")
        continue
      }
      foreach ($p in $props) {
        [void]$list.Add([ordered]@{
          id = "$hive|$run|$($p.Name)"; name = $p.Name; command = [string]$p.Value
          source = "$hive\...\$run"; kind = 'run'; enabled = $true
        })
      }
    }
  }
  if ($regFailed) { $srcFailed++ }

  # 2) 启动文件夹（含 Disabled 子目录）
  $srcTotal++
  $dirFailed = $false
  $dirs = @()
  try {
    $dirs = @([Environment]::GetFolderPath('Startup'), [Environment]::GetFolderPath('CommonStartup'))
  } catch {
    $dirFailed = $true
    [void]$warnings.Add("启动文件夹路径解析失败：$($_.Exception.Message)")
  }
  foreach ($d in $dirs) {
    if (-not $d) { continue }
    if (-not (Test-Path -LiteralPath $d)) { continue }
    $files = $null
    try {
      $files = @(Get-ChildItem -LiteralPath $d -File -ErrorAction Stop)
    } catch {
      $dirFailed = $true
      [void]$warnings.Add("启动文件夹 $d 读取失败：$($_.Exception.Message)")
      $files = @()
    }
    foreach ($f in $files) {
      [void]$list.Add([ordered]@{
        id = "file|$($f.FullName)"; name = $f.BaseName; command = $f.FullName
        source = $(if ($d -like '*Common*') { '公共启动文件夹' } else { '用户启动文件夹' }); kind = 'file'; enabled = $true
      })
    }
    $disabledDir = Join-Path $d 'Disabled'
    if (Test-Path -LiteralPath $disabledDir) {
      $dfiles = $null
      try {
        $dfiles = @(Get-ChildItem -LiteralPath $disabledDir -File -ErrorAction Stop)
      } catch {
        $dirFailed = $true
        [void]$warnings.Add("已禁用启动项目录 $disabledDir 读取失败：$($_.Exception.Message)")
        $dfiles = @()
      }
      foreach ($f in $dfiles) {
        [void]$list.Add([ordered]@{
          id = "file|$($f.FullName)"; name = $f.BaseName; command = $f.FullName
          source = '启动文件夹（已禁用）'; kind = 'file-disabled'; enabled = $false
        })
      }
    }
  }
  if ($dirFailed) { $srcFailed++ }

  # 3) 计划任务（登录/开机触发，排除 Microsoft）
  $srcTotal++
  $tasks = $null
  try {
    $tasks = @(Get-ScheduledTask -ErrorAction Stop)
  } catch {
    [void]$warnings.Add("计划任务查询失败（启动项列表不完整）：$($_.Exception.Message)")
    $srcFailed++
    $tasks = $null
  }
  foreach ($t in @($tasks)) {
    if (-not $t) { continue }
    if ($t.TaskPath -like '\Microsoft\*') { continue }
    $trig = @($t.Triggers | Where-Object { $_.CimClass.CimClassName -match 'LogonTrigger|BootTrigger' })
    if (-not $trig.Count) { continue }
    [void]$list.Add([ordered]@{
      id = "task|$($t.TaskPath)$($t.TaskName)"; name = $t.TaskName
      command = (@($t.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments)" }) -join ' ')
      source = '计划任务'; kind = 'task'; enabled = ($t.State -ne 'Disabled')
    })
  }

  # 三类来源全失败 = 未知，返回 $null；否则返回已采集到的部分
  if ($srcTotal -gt 0 -and $srcFailed -ge $srcTotal) { return $null }
  return ,$list
}

try {
  switch ($Mode) {
    'status' {
      $items = Get-StartupItems
      $o = [ordered]@{
        ok       = $true
        computer = $env:COMPUTERNAME
        items    = $items
        warnings = @($warnings)
      }
      $o | ConvertTo-Json -Depth 6 -Compress | Out-File -FilePath $Out -Encoding utf8
    }
    'action' {
      $req = Get-Content -LiteralPath $Json -Raw -Encoding UTF8 | ConvertFrom-Json
      $id = [string]$req.id
      $ok = $true; $msg = '已执行'
      $kind = ''; $hive = ''; $runName = ''; $valueName = ''; $filePath = ''; $taskId = ''
      if ($id -match '^(HKCU|HKLM)\|([^|]+)\|(.+)$') { $kind = 'run'; $hive = $Matches[1]; $runName = $Matches[2]; $valueName = $Matches[3] }
      elseif ($id -match '^file\|(.+)$') { $filePath = $Matches[1]; $kind = $(if ($filePath -match '\\Disabled\\') { 'file-disabled' } else { 'file' }) }
      elseif ($id -match '^task\|(.+)$') { $kind = 'task'; $taskId = $Matches[1] }
      else { $kind = '' }

      if ($req.action -eq 'disable') {
        switch ($kind) {
          'run' {
            $key = "${hive}:\Software\Microsoft\Windows\CurrentVersion\$runName"
            $v = (Get-ItemProperty -LiteralPath $key -Name $valueName -ErrorAction Stop).$valueName
            $bk = @(Read-Backup)
            $bk += [ordered]@{ id = $id; hive = $hive; run = $runName; name = $valueName; value = [string]$v }
            # 备份没落地就不动注册表，否则恢复不回来
            if (-not (Write-Backup $bk)) { throw '启动项备份写入失败，已中止禁用（避免无法恢复）' }
            Remove-ItemProperty -Path $key -Name $valueName -ErrorAction Stop
            $msg = "已禁用 $valueName"
          }
          'file' {
            $dir = Split-Path $filePath -Parent
            $disabled = Join-Path $dir 'Disabled'
            if (-not (Test-Path -LiteralPath $disabled)) { New-Item -ItemType Directory -Path $disabled -Force -ErrorAction Stop | Out-Null }
            Move-Item -LiteralPath $filePath -Destination $disabled -Force -ErrorAction Stop
            $msg = '已移到启动文件夹的 Disabled 子目录'
          }
          'task' {
            $taskName = [System.IO.Path]::GetFileNameWithoutExtension($taskId)
            $taskPath = $taskId.Substring(0, $taskId.Length - $taskName.Length)
            Disable-ScheduledTask -TaskName $taskName -TaskPath $taskPath -ErrorAction Stop | Out-Null
            $msg = "已禁用计划任务 $taskName"
          }
          default { $ok = $false; $msg = "不支持的启动项类型：$id" }
        }
      } elseif ($req.action -eq 'enable') {
        switch ($kind) {
          'run' {
            $bk = @(Read-Backup)
            if (-not $script:backupReadable) {
              $ok = $false
              $msg = '启动项备份文件读取失败，无法自动恢复（请手动到注册表补回）'
            } else {
              $hit = @($bk | Where-Object { $_.id -eq $id })[0]
              if (-not $hit) { $ok = $false; $msg = '备份里找不到该启动项，无法恢复' }
              else {
                $key = "$($hit.hive):\Software\Microsoft\Windows\CurrentVersion\$($hit.run)"
                if (-not (Test-Path -LiteralPath $key)) { New-Item -Path $key -Force -ErrorAction Stop | Out-Null }
                Set-ItemProperty -LiteralPath $key -Name $hit.name -Value $hit.value -ErrorAction Stop
                if (-not (Write-Backup @($bk | Where-Object { $_.id -ne $id }))) {
                  [void]$warnings.Add('启动项已恢复，但备份文件更新失败（下次可能重复恢复）')
                }
                $msg = "已恢复 $($hit.name)"
              }
            }
          }
          'file-disabled' {
            $dir = Split-Path (Split-Path $filePath -Parent) -Parent
            Move-Item -LiteralPath $filePath -Destination $dir -Force -ErrorAction Stop
            $msg = '已移回启动文件夹'
          }
          'task' {
            $taskName = [System.IO.Path]::GetFileNameWithoutExtension($taskId)
            $taskPath = $taskId.Substring(0, $taskId.Length - $taskName.Length)
            Enable-ScheduledTask -TaskName $taskName -TaskPath $taskPath -ErrorAction Stop | Out-Null
            $msg = "已启用计划任务 $taskName"
          }
          default { $ok = $false; $msg = '不支持的启动项类型' }
        }
      } else { $ok = $false; $msg = "未知动作 $($req.action)" }
      [ordered]@{ ok = $ok; msg = $msg; warnings = @($warnings) } | ConvertTo-Json -Depth 6 -Compress | Out-File -FilePath $Out -Encoding utf8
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
