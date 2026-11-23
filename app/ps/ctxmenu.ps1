param(
  [ValidateSet('scan', 'disable', 'enable', 'restore', 'backups')]
  [string]$Mode = 'scan',
  [string]$Root = '',
  [string]$Base = '',
  [string]$Name = '',
  [string]$Out = ''
)
$ErrorActionPreference = 'Stop'

function Emit($obj) {
  $json = $obj | ConvertTo-Json -Depth 6
  if ($Out) { $json | Out-File -FilePath $Out -Encoding utf8 } else { $json }
}
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$backupDir = Join-Path $env:APPDATA 'safe-center\ctxmenu'
$backupIndex = Join-Path $backupDir 'index.json'
if (-not (Test-Path $backupDir)) { New-Item -ItemType Directory -Path $backupDir -Force | Out-Null }

$bases = @(
  '*\shell',
  '*\shellex\ContextMenuHandlers',
  'AllFilesystemObjects\shellex\ContextMenuHandlers',
  'Directory\shell',
  'Directory\shellex\ContextMenuHandlers',
  'Directory\Background\shell',
  'Directory\Background\shellex\ContextMenuHandlers',
  'Drive\shell',
  'Drive\shellex\ContextMenuHandlers',
  'Folder\shell',
  'Folder\shellex\ContextMenuHandlers'
)

function Get-Display($key) {
  $v = ''
  foreach ($n in @('', 'MUIVerb')) {
    try {
      $item = Get-ItemProperty -LiteralPath $key -Name $n -ErrorAction Stop
      $v = [string]$item.$n
    } catch {}
    if ($v) { break }
  }
  if (-not $v) { $v = Split-Path $key -Leaf }
  return $v
}

function Get-Backups {
  if (Test-Path $backupIndex) {
    try { return @(Get-Content $backupIndex -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { return @() }
  }
  return @()
}

function Save-Backups($list) {
  $arr = @($list)
  ($arr | ConvertTo-Json -Depth 6) | Out-File -FilePath $backupIndex -Encoding utf8
}

switch ($Mode) {
  'scan' {
    $disabled = @{}
    foreach ($b in (Get-Backups)) { $disabled[[string]$b.path] = $true }
    $rows = New-Object System.Collections.ArrayList
    foreach ($root in @('HKCU', 'HKLM')) {
      foreach ($base in $bases) {
        $path = "Registry::$root\Software\Classes\$base"
        if (-not (Test-Path -LiteralPath $path)) { continue }
        Get-ChildItem -LiteralPath $path -ErrorAction SilentlyContinue | ForEach-Object {
          $keyPath = "$root\Software\Classes\$base\$($_.PSChildName)"
          $isHandler = $base -like '*shellex*'
          $clsid = ''
          if ($isHandler) {
            try { $clsid = [string](Get-ItemProperty -LiteralPath $_.PSPath -Name '' -ErrorAction Stop).'(default)' } catch {}
          }
          $cmd = ''
          if (-not $isHandler) {
            try { $cmd = [string](Get-ItemProperty -LiteralPath (Join-Path $_.PSPath 'command') -Name '' -ErrorAction Stop).'(default)' } catch {}
          }
          [void]$rows.Add([pscustomobject]@{
            root = $root
            base = $base
            name = $_.PSChildName
            path = $keyPath
            display = (Get-Display $_.PSPath)
            type = $(if ($isHandler) { 'shell扩展' } else { '命令' })
            clsid = $clsid
            command = $cmd
            disabled = [bool]$disabled[$keyPath]
          })
        }
      }
    }
    Emit @{ ok = $true; items = @($rows); total = $rows.Count }
  }

  'disable' {
    if (-not $Root -or -not $Base -or -not $Name) { throw '缺少 Root/Base/Name' }
    $keyPath = "$Root\Software\Classes\$Base\$Name"
    $safe = ($keyPath -replace '[\\/:*?"<>|]', '_')
    $regFile = Join-Path $backupDir ($safe + '.reg')
    & reg export $keyPath $regFile /y | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "导出注册表失败（exit $LASTEXITCODE）" }
    & reg delete $keyPath /f | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "删除注册表失败（可能权限不足）" }
    $list = @(Get-Backups)
    $list += [pscustomobject]@{ path = $keyPath; file = $regFile; at = (Get-Date).ToString('s') }
    Save-Backups $list
    Emit @{ ok = $true; path = $keyPath; backup = $regFile }
  }

  'enable' {
    $list = @(Get-Backups)
    $hit = $list | Where-Object { $_.path -eq $Root } | Select-Object -First 1
    if (-not $hit) { throw '找不到该条目的备份' }
    & reg import $hit.file | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "恢复失败（exit $LASTEXITCODE）" }
    $list = @($list | Where-Object { $_.path -ne $Root })
    Save-Backups $list
    Emit @{ ok = $true; path = $Root }
  }

  'restore' {
    $list = @(Get-Backups)
    $n = 0
    foreach ($b in $list) {
      if (Test-Path $b.file) {
        & reg import $b.file 2>$null | Out-Null
        if ($LASTEXITCODE -eq 0) { $n++ }
      }
    }
    Save-Backups @()
    Emit @{ ok = $true; restored = $n }
  }

  'backups' {
    Emit @{ ok = $true; items = @(Get-Backups) }
  }
}
