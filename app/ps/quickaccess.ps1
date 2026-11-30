param(
  [ValidateSet('status', 'backup', 'restore', 'list', 'autotask', 'setmirror', 'restorefile')]
  [string]$Mode = 'status',
  [string]$Name = '',
  [string]$Out = '',
  [switch]$Enable,
  [string]$Mirror = '',
  [string]$File = ''
)
$ErrorActionPreference = 'Continue'

function Emit($obj) {
  $json = $obj | ConvertTo-Json -Depth 6
  if ($Out) { $json | Out-File -FilePath $Out -Encoding utf8 } else { $json }
}

$srcDir = Join-Path $env:APPDATA 'Microsoft\Windows\Recent\AutomaticDestinations'
$srcFile = Join-Path $srcDir 'f01b4d95cf55d32a.automaticDestinations-ms'
$bakDir = Join-Path $env:APPDATA 'safe-center\quickaccess'
$cfgFile = Join-Path $env:APPDATA 'safe-center\quickaccess\config.json'
function Get-Mirror {
  $def = 'D:\Backup\QuickAccess'
  try {
    if (Test-Path $cfgFile) {
      $c = Get-Content $cfgFile -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($c.mirror) { return [string]$c.mirror }
    }
  } catch {}
  return $def
}
$mirrorDir = Get-Mirror
$taskName = 'SafeCenter-QuickAccessBackup'
if (-not (Test-Path $bakDir)) { New-Item -ItemType Directory -Path $bakDir -Force | Out-Null }

function Get-Backups {
  if (-not (Test-Path $bakDir)) { return @() }
  return @(Get-ChildItem $bakDir -Filter '*.automaticDestinations-ms' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending |
    Select-Object @{n='name';e={$_.Name}}, @{n='size';e={$_.Length}}, @{n='time';e={$_.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss')}})
}

function Save-Backup([string]$tag) {
  if (-not (Test-Path $srcFile)) { throw '找不到快速访问固定项文件' }
  $stamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
  $dest = Join-Path $bakDir ("{0}-{1}.automaticDestinations-ms" -f $tag, $stamp)
  Copy-Item $srcFile $dest -Force
  if (Test-Path 'D:\') {
    if (-not (Test-Path $mirrorDir)) { New-Item -ItemType Directory -Path $mirrorDir -Force | Out-Null }
    Copy-Item $dest (Join-Path $mirrorDir (Split-Path $dest -Leaf)) -Force
    Get-ChildItem $mirrorDir -Filter '*.automaticDestinations-ms' | Sort-Object LastWriteTime -Descending |
      Select-Object -Skip 20 | Remove-Item -Force -ErrorAction SilentlyContinue
    Get-ChildItem $mirrorDir -Filter '*.automaticDestinations-ms' |
      Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-30) } |
      Remove-Item -Force -ErrorAction SilentlyContinue
  }
  Get-ChildItem $bakDir -Filter '*.automaticDestinations-ms' | Sort-Object LastWriteTime -Descending |
    Select-Object -Skip 20 | Remove-Item -Force -ErrorAction SilentlyContinue
  Get-ChildItem $bakDir -Filter '*.automaticDestinations-ms' |
    Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-30) } |
    Remove-Item -Force -ErrorAction SilentlyContinue
  return $dest
}

switch ($Mode) {
  'status' {
    $exists = Test-Path $srcFile
    $fi = $null
    if ($exists) { $fi = Get-Item $srcFile }
    $crashes = 0
    try {
      $crashes = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; StartTime = (Get-Date).AddDays(-7) } -ErrorAction SilentlyContinue |
        Where-Object { $_.ProviderName -match 'Application Error|Application Hang' -and $_.Message -match 'explorer' }).Count
    } catch {}
    $auto = $false
    try { $auto = $null -ne (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) } catch {}
    Emit @{
      ok = $true
      autoTask = $auto
      exists = $exists
      path = $srcFile
      size = $(if ($fi) { $fi.Length } else { 0 })
      mtime = $(if ($fi) { $fi.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss') } else { '' })
      backups = @(Get-Backups)
      backupCount = @(Get-Backups).Count
      explorerCrashes = $crashes
      mirrorDir = $mirrorDir
    }
  }

  'backup' {
    $dest = Save-Backup 'manual'
    Emit @{ ok = $true; file = $dest; backups = @(Get-Backups) }
  }

  'restore' {
    if (-not $Name) { throw '缺少备份文件名' }
    $file = Join-Path $bakDir $Name
    if (-not (Test-Path $file)) { throw '备份文件不存在' }
    $safety = Save-Backup 'pre-restore'
    Stop-Process -Name explorer -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 900
    Copy-Item $file $srcFile -Force
    Start-Process explorer.exe
    Emit @{ ok = $true; restored = $Name; safety = $safety }
  }

  'autotask' {
    $wrapper = Join-Path $bakDir 'auto-backup.ps1'
    if ($Enable) {
      $content = @'
$src = Join-Path $env:APPDATA 'Microsoft\Windows\Recent\AutomaticDestinations\f01b4d95cf55d32a.automaticDestinations-ms'
$bak = Join-Path $env:APPDATA 'safe-center\quickaccess'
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
      $content | Out-File -FilePath $wrapper -Encoding utf8
      $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -ExecutionPolicy Bypass -File "' + $wrapper + '"')
      $trigger = New-ScheduledTaskTrigger -Daily -At '10:00'
      Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Description '安全卫士：每天备份快速访问固定项' -Force | Out-Null
      Emit @{ ok = $true; enabled = $true; task = $taskName; wrapper = $wrapper }
    } else {
      Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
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
    Stop-Process -Name explorer -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 900
    Copy-Item -LiteralPath $File $srcFile -Force
    Start-Process explorer.exe
    Emit @{ ok = $true; imported = $File; safety = $safety }
  }

  'list' {
    Emit @{ ok = $true; backups = @(Get-Backups); dir = $bakDir }
  }
}
