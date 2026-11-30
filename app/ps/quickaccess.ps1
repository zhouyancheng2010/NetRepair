param(
  [ValidateSet('status', 'backup', 'restore', 'list')]
  [string]$Mode = 'status',
  [string]$Name = '',
  [string]$Out = ''
)
$ErrorActionPreference = 'Continue'

function Emit($obj) {
  $json = $obj | ConvertTo-Json -Depth 6
  if ($Out) { $json | Out-File -FilePath $Out -Encoding utf8 } else { $json }
}

$srcDir = Join-Path $env:APPDATA 'Microsoft\Windows\Recent\AutomaticDestinations'
$srcFile = Join-Path $srcDir 'f01b4d95cf55d32a.automaticDestinations-ms'
$bakDir = Join-Path $env:APPDATA 'safe-center\quickaccess'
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
  Get-ChildItem $bakDir -Filter '*.automaticDestinations-ms' | Sort-Object LastWriteTime -Descending |
    Select-Object -Skip 20 | Remove-Item -Force -ErrorAction SilentlyContinue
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
    Emit @{
      ok = $true
      exists = $exists
      path = $srcFile
      size = $(if ($fi) { $fi.Length } else { 0 })
      mtime = $(if ($fi) { $fi.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss') } else { '' })
      backups = @(Get-Backups)
      backupCount = @(Get-Backups).Count
      explorerCrashes = $crashes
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

  'list' {
    Emit @{ ok = $true; backups = @(Get-Backups); dir = $bakDir }
  }
}
