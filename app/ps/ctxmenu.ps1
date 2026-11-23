param(
  [ValidateSet('scan', 'disable', 'enable', 'restore', 'backups', 'lock', 'unlock', 'recheck')]
  [string]$Mode = 'scan',
  [string]$Root = '',
  [string]$Base = '',
  [string]$Name = '',
  [string]$Out = '',
  [string]$Clsid = '',
  [string]$Label = ''
)
$ErrorActionPreference = 'Stop'

Add-Type -Namespace Win32 -Name Shlwapi -MemberDefinition `
  '[DllImport("shlwapi.dll", CharSet = CharSet.Unicode)] public static extern int SHLoadIndirectString(string pszSource, System.Text.StringBuilder pszOutBuf, int cchOutBuf, System.IntPtr ppvReserved);' -ErrorAction SilentlyContinue

function Resolve-Indirect([string]$raw) {
  if (-not $raw) { return '' }
  if ($raw.StartsWith('@')) {
    try {
      $sb = New-Object System.Text.StringBuilder 1024
      $hr = [Win32.Shlwapi]::SHLoadIndirectString($raw, $sb, 1024, [IntPtr]::Zero)
      if ($hr -eq 0 -and $sb.Length -gt 0) { return $sb.ToString() }
    } catch {}
    return $raw
  }
  return $raw
}

function Resolve-Display([string]$keyPath, [string]$clsid) {
  $candidates = @()
  try { $v = [string](Get-ItemProperty -LiteralPath $keyPath -ErrorAction Stop).'(default)'; if ($v) { $candidates += $v } } catch {}
  foreach ($n in @('MUIVerb', 'DisplayName')) {
    try {
      $v = [string](Get-ItemProperty -LiteralPath $keyPath -Name $n -ErrorAction Stop).$n
      if ($v) { $candidates += $v }
    } catch {}
  }
  if ($clsid) {
    $ck = "Registry::HKEY_CLASSES_ROOT\CLSID\$clsid"
    try { $v = [string](Get-ItemProperty -LiteralPath $ck -ErrorAction Stop).'(default)'; if ($v) { $candidates += $v } } catch {}
    try {
      $v = [string](Get-ItemProperty -LiteralPath $ck -Name 'LocalizedString' -ErrorAction Stop).LocalizedString
      if ($v) { $candidates += $v }
    } catch {}
  }
  foreach ($c in $candidates) {
    $r = Resolve-Indirect $c
    if ($r -and -not $r.StartsWith('@') -and $r -ne $clsid) { return $r }
  }
  if ($candidates.Count) { return (Resolve-Indirect $candidates[0]) }
  return ''
}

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
          $disp = Resolve-Display $_.PSPath $clsid
          if (-not $disp) { $disp = Get-Display $_.PSPath }
          if ($_.PSChildName -eq 'EPP' -or $clsid -eq '{09A47860-11B0-4DA5-AFA5-26D86198A780}') { $disp = '使用 Microsoft Defender 扫描…（EPP）' }
          [void]$rows.Add([pscustomobject]@{
            root = $root
            base = $base
            name = $_.PSChildName
            path = $keyPath
            display = $disp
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

  'lock' {
    if (-not $Clsid) { throw '缺少 Clsid' }
    $key = 'HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Shell Extensions\Blocked'
    $null = New-Item -Path "Registry::$key" -Force -ErrorAction SilentlyContinue
    & reg add $key /v $Clsid /t REG_SZ /d $Label /f | Out-Null
    if ($LASTEXITCODE -ne 0) { throw '写入 Blocked 失败（需要管理员权限）' }
    Emit @{ ok = $true; clsid = $Clsid }
  }

  'unlock' {
    if (-not $Clsid) { throw '缺少 Clsid' }
    $key = 'HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Shell Extensions\Blocked'
    & reg delete $key /v $Clsid /f | Out-Null
    Emit @{ ok = $true; clsid = $Clsid }
  }

  'recheck' {
    $list = @(Get-Backups)
    $back = 0
    foreach ($b in $list) {
      $p = [string]$b.path
      $reg = 'Registry::' + ($p -replace '^(HKCU|HKLM)\\', '$1\')
      if (Test-Path -LiteralPath $reg) { $back++ }
    }
    Emit @{ ok = $true; back = $back; tracked = $list.Count }
  }

  'backups' {
    Emit @{ ok = $true; items = @(Get-Backups) }
  }
}
