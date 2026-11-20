param([string]$Mode = 'status', [string]$Out, [string]$Json)
$ErrorActionPreference = 'SilentlyContinue'

$backupFile = Join-Path $env:APPDATA 'safe-center\startup-disabled.json'
$backupDir = Split-Path $backupFile -Parent
if (-not (Test-Path $backupDir)) { New-Item -ItemType Directory -Path $backupDir -Force | Out-Null }

function Read-Backup {
  if (Test-Path $backupFile) {
    try { return @(Get-Content $backupFile -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { return @() }
  }
  return @()
}
function Write-Backup($items) {
  @($items) | ConvertTo-Json -Depth 5 -Compress | Out-File -FilePath $backupFile -Encoding utf8
}

function Get-StartupItems {
  $list = New-Object System.Collections.ArrayList
  # 1) 注册表 Run / RunOnce
  foreach ($hive in @('HKCU', 'HKLM')) {
    foreach ($run in @('Run', 'RunOnce')) {
      $key = "${hive}:\Software\Microsoft\Windows\CurrentVersion\$run"
      $props = (Get-ItemProperty $key -ErrorAction SilentlyContinue).PSObject.Properties | Where-Object { $_.Name -notlike 'PS*' }
      foreach ($p in $props) {
        [void]$list.Add([ordered]@{
          id = "$hive|$run|$($p.Name)"; name = $p.Name; command = [string]$p.Value
          source = "$hive\...\$run"; kind = 'run'; enabled = $true
        })
      }
    }
  }
  # 2) 启动文件夹
  foreach ($d in @([Environment]::GetFolderPath('Startup'), [Environment]::GetFolderPath('CommonStartup'))) {
    if (-not $d -or -not (Test-Path $d)) { continue }
    foreach ($f in Get-ChildItem $d -File -ErrorAction SilentlyContinue) {
      [void]$list.Add([ordered]@{
        id = "file|$($f.FullName)"; name = $f.BaseName; command = $f.FullName
        source = $(if ($d -like '*Common*') { '公共启动文件夹' } else { '用户启动文件夹' }); kind = 'file'; enabled = $true
      })
    }
    $disabledDir = Join-Path $d 'Disabled'
    if (Test-Path $disabledDir) {
      foreach ($f in Get-ChildItem $disabledDir -File -ErrorAction SilentlyContinue) {
        [void]$list.Add([ordered]@{
          id = "file|$($f.FullName)"; name = $f.BaseName; command = $f.FullName
          source = '启动文件夹（已禁用）'; kind = 'file-disabled'; enabled = $false
        })
      }
    }
  }
  # 3) 计划任务（登录/开机触发，排除 Microsoft）
  foreach ($t in Get-ScheduledTask -ErrorAction SilentlyContinue) {
    if ($t.TaskPath -like '\Microsoft\*') { continue }
    $trig = @($t.Triggers | Where-Object { $_.CimClass.CimClassName -match 'LogonTrigger|BootTrigger' })
    if (-not $trig.Count) { continue }
    [void]$list.Add([ordered]@{
      id = "task|$($t.TaskPath)$($t.TaskName)"; name = $t.TaskName
      command = (@($t.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments)" }) -join ' ')
      source = '计划任务'; kind = 'task'; enabled = ($t.State -ne 'Disabled')
    })
  }
  @($list)
}

try {
  switch ($Mode) {
    'status' {
      $items = Get-StartupItems
      [ordered]@{ computer = $env:COMPUTERNAME; items = $items } | ConvertTo-Json -Depth 6 -Compress | Out-File -FilePath $Out -Encoding utf8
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
            $v = (Get-ItemProperty $key -Name $valueName -ErrorAction Stop).$valueName
            $bk = @(Read-Backup)
            $bk += [ordered]@{ id = $id; hive = $hive; run = $runName; name = $valueName; value = [string]$v }
            Write-Backup $bk
            Remove-ItemProperty -Path $key -Name $valueName -ErrorAction Stop
            $msg = "已禁用 $valueName"
          }
          'file' {
            $dir = Split-Path $filePath -Parent
            $disabled = Join-Path $dir 'Disabled'
            if (-not (Test-Path $disabled)) { New-Item -ItemType Directory -Path $disabled -Force | Out-Null }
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
            $hit = @($bk | Where-Object { $_.id -eq $id })[0]
            if (-not $hit) { $ok = $false; $msg = '备份里找不到该启动项，无法恢复' }
            else {
              $key = "$($hit.hive):\Software\Microsoft\Windows\CurrentVersion\$($hit.run)"
              if (-not (Test-Path $key)) { New-Item -Path $key -Force | Out-Null }
              Set-ItemProperty -Path $key -Name $hit.name -Value $hit.value
              Write-Backup @($bk | Where-Object { $_.id -ne $id })
              $msg = "已恢复 $($hit.name)"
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
      [ordered]@{ ok = $ok; msg = $msg } | ConvertTo-Json -Compress | Out-File -FilePath $Out -Encoding utf8
    }
    default { throw "未知模式 $Mode" }
  }
} catch {
  [ordered]@{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress | Out-File -FilePath $Out -Encoding utf8
}
