param(
  [ValidateSet('scan', 'disable', 'enable', 'restore', 'backups', 'lock', 'unlock', 'lockkey', 'unlockkey', 'recheck', 'enablekey', 'batch')]
  [string]$Mode = 'scan',
  [string]$Root = '',
  [string]$Base = '',
  [string]$Name = '',
  [string]$Out = '',
  [string]$Clsid = '',
  [string]$Label = '',
  [string]$Action = '',
  [string]$Paths = ''
)
$ErrorActionPreference = 'Continue'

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

trap {
  try { Emit @{ ok = $false; error = $_.Exception.Message; line = $_.InvocationInfo.ScriptLineNumber } } catch {}
  exit 1
}

function Emit($obj) {
  $json = $obj | ConvertTo-Json -Depth 6
  if ($Out) { $json | Out-File -FilePath $Out -Encoding utf8 } else { $json }
}
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$backupDir = Join-Path $env:APPDATA 'safe-center\ctxmenu'
$backupIndex = Join-Path $backupDir 'index.json'
$lockFile = Join-Path $backupDir 'locks.json'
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

function Get-Locks {
  if (Test-Path $lockFile) { try { return @(Get-Content $lockFile -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { return @() } }
  return @()
}

function Save-Locks($list) { (@($list) | ConvertTo-Json -Depth 6) | Out-File -FilePath $lockFile -Encoding utf8 }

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
    $blockedSet = @{}
    try {
      $bk = 'Registry::HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows\CurrentVersion\Shell Extensions\Blocked'
      if (Test-Path $bk) {
        (Get-Item $bk).GetValueNames() | ForEach-Object { $blockedSet[$_.ToUpper()] = $true }
      }
    } catch {}
    $lockedMap = @{}
    foreach ($l in (Get-Locks)) { $lockedMap[[string]$l.path] = $true }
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
          $softOff = $false
          $hiddenBy = ''
          if (-not $isHandler) {
            foreach ($vn in @('LegacyDisable', 'ProgrammaticAccessOnly', 'HideBasedOnVelocityId', 'Extended')) {
              try { $null = Get-ItemProperty -LiteralPath $_.PSPath -Name $vn -ErrorAction Stop; $softOff = $true; $hiddenBy = $vn } catch {}
            }
            try {
              $null = Get-ItemProperty -LiteralPath $_.PSPath -Name 'HideBasedOnVelocityId' -ErrorAction Stop
              $softOff = $true
              if (-not $hiddenBy) { $hiddenBy = 'HideBasedOnVelocityId' }
            } catch {}
          }
          $isBlocked = $false
          if ($isHandler -and $clsid) { $isBlocked = [bool]$blockedSet[$clsid.ToUpper()] }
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
            disabled = ([bool]$disabled[$keyPath] -or $softOff -or $isBlocked)
            disabledBy = $(if ($isBlocked) { 'Blocked' } elseif ($softOff) { $hiddenBy } elseif ($disabled[$keyPath]) { '备份' } else { '' })
            blocked = $isBlocked
            locked = [bool]$lockedMap[$keyPath]
          })
          if (-not $isHandler) {
            $subShell = Join-Path $_.PSPath 'shell'
            if (Test-Path -LiteralPath $subShell) {
              $parentName = $_.PSChildName
              Get-ChildItem -LiteralPath $subShell -ErrorAction SilentlyContinue | ForEach-Object {
                $cName = $_.PSChildName
                $cPath = "$keyPath\shell\$cName"
                $cOff = $false
                $cBy = ''
                foreach ($vn in @('LegacyDisable', 'ProgrammaticAccessOnly', 'HideBasedOnVelocityId')) {
                  try { $null = Get-ItemProperty -LiteralPath $_.PSPath -Name $vn -ErrorAction Stop; $cOff = $true; if (-not $cBy) { $cBy = $vn } } catch {}
                }
                $cDisp = Resolve-Display $_.PSPath ''
                if (-not $cDisp) { $cDisp = Get-Display $_.PSPath }
                [void]$rows.Add([pscustomobject]@{
                  root = $root
                  base = "$base\$parentName\shell"
                  name = $cName
                  path = $cPath
                  display = $(if ($cBy) { '[已隐藏] ' + $cDisp } else { $cDisp })
                  type = '子菜单'
                  clsid = ''
                  command = ''
                  disabled = $cOff
                  disabledBy = $cBy
                  blocked = $false
                  locked = $false
                })
              }
            }
          }
        }
      }
    }
    foreach ($b in (Get-Backups)) {
      $bp = [string]$b.path
      if ($rows | Where-Object { $_.path -eq $bp }) { continue }
      $parts = $bp -split '\\'
      if ($parts.Count -lt 4) { continue }
      $root = $parts[0]
      $name = $parts[-1]
      $base = ($parts[3..($parts.Count - 2)] -join '\\')
      [void]$rows.Add([pscustomobject]@{
        root = $root; base = $base; name = $name; path = $bp
        display = ('[已禁用] ' + $name); type = '命令'; clsid = ''
        command = ''; disabled = $true; disabledBy = '备份'; locked = [bool]$lockedMap[$bp]
      })
    }
    # 已禁用/已锁定的排在最前，避免用户找不到“启用”入口
    $sorted = @($rows | Sort-Object @{ Expression = { if ($_.disabled) { 0 } elseif ($_.locked) { 1 } else { 2 } } }, @{ Expression = { [string]$_.display } })
    Emit @{ ok = $true; items = $sorted; total = $sorted.Count }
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

  'lockkey' {
    if (-not $Root -or -not $Base -or -not $Name) { throw '缺少 Root/Base/Name' }
    $keyPath = "$Root\Software\Classes\$Base\$Name"
    $safe = ($keyPath -replace '[\\/:*?"<>|]', '_')
    $regFile = Join-Path $backupDir ($safe + '.reg')
    if (-not (Test-Path $regFile)) {
      & reg export $keyPath $regFile /y | Out-Null
    }
    & reg delete $keyPath /f 2>$null | Out-Null
    $locks = @(Get-Locks)
    if (-not ($locks | Where-Object { $_.path -eq $keyPath })) {
      $locks += [pscustomobject]@{ path = $keyPath; root = $Root; base = $Base; name = $Name; label = $Label; clsid = $Clsid; at = (Get-Date).ToString('s') }
      Save-Locks $locks
    }
    if ($Clsid) {
      $bk = 'HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Shell Extensions\Blocked'
      $null = New-Item -Path "Registry::$bk" -Force -ErrorAction SilentlyContinue
      & reg add $bk /v $Clsid /t REG_SZ /d $Label /f | Out-Null
    }
    Emit @{ ok = $true; path = $keyPath; locked = $true }
  }

  'enablekey' {
    if (-not $Root -or -not $Base -or -not $Name) { throw '缺少 Root/Base/Name' }
    $keyPath = "$Root\Software\Classes\$Base\$Name"
    $reg = 'Registry::' + ($keyPath -replace '^(HKCU|HKLM)\\', '$1\')
    if (-not (Test-Path -LiteralPath $reg)) {
      Emit @{ ok = $false; path = $keyPath; error = '注册表项不存在（可能已被删除）' }
      break
    }
    $removed = @()
    foreach ($vn in @('LegacyDisable', 'ProgrammaticAccessOnly', 'HideBasedOnVelocityId', 'Extended')) {
      & reg delete $keyPath /v $vn /f 2>$null | Out-Null
      if ($LASTEXITCODE -eq 0) { $removed += $vn }
    }
    $still = @()
    foreach ($vn in @('LegacyDisable', 'ProgrammaticAccessOnly', 'HideBasedOnVelocityId', 'Extended')) {
      try { $null = Get-ItemProperty -LiteralPath $reg -Name $vn -ErrorAction Stop; $still += $vn } catch {}
    }
    Emit @{ ok = ($still.Count -eq 0); path = $keyPath; removed = $removed; remaining = $still }
  }

  'unlockkey' {
    if (-not $Root -or -not $Base -or -not $Name) { throw '缺少 Root/Base/Name' }
    $keyPath = "$Root\Software\Classes\$Base\$Name"
    $locks = @(Get-Locks | Where-Object { $_.path -ne $keyPath })
    Save-Locks $locks
    $safe = ($keyPath -replace '[\\/:*?"<>|]', '_')
    $regFile = Join-Path $backupDir ($safe + '.reg')
    if (Test-Path $regFile) {
      & reg import $regFile 2>$null | Out-Null
      $list = @(Get-Backups | Where-Object { $_.path -ne $keyPath })
      Save-Backups $list
    }
    if ($Clsid) {
      $bk = 'HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Shell Extensions\Blocked'
      & reg delete $bk /v $Clsid /f 2>$null | Out-Null
    }
    Emit @{ ok = $true; path = $keyPath; locked = $false }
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
    $reappeared = 0
    $relocked = 0
    foreach ($l in (Get-Locks)) {
      $p = [string]$l.path
      $reg = 'Registry::' + ($p -replace '^(HKCU|HKLM)\\', '$1\')
      if (Test-Path -LiteralPath $reg) {
        $reappeared++
        try { & reg delete $p /f | Out-Null } catch {}
        if ($LASTEXITCODE -eq 0) { $relocked++ }
        if ($l.clsid) {
          $bk = 'HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Shell Extensions\Blocked'
          & reg add $bk /v $l.clsid /t REG_SZ /d ([string]$l.label) /f 2>$null | Out-Null
        }
      }
    }
    Emit @{ ok = $true; back = $reappeared; relocked = $relocked; locks = @(Get-Locks).Count }
  }

  'batch' {
    $results = @()
    $okN = 0; $failN = 0
    foreach ($p in ($Paths -split '\|')) {
      if (-not $p) { continue }
      $rel = $p -replace '^(HKCU|HKLM)\\Software\\Classes\\', ''
      $root = ($p -split '\\')[0]
      $name = ($rel -split '\\')[-1]
      $base = ($rel -split '\\')[0..(($rel -split '\\').Count - 2)] -join '\'
      $keyPath = "$root\Software\Classes\$base\$name"
      $reg = 'Registry::' + ($keyPath -replace '^(HKCU|HKLM)\\', '$1\')
      $safe = ($keyPath -replace '[\\/:*?"<>|]', '_')
      $regFile = Join-Path $backupDir ($safe + '.reg')
      $done = $false
      if ($Action -eq 'disable') {
        if (Test-Path -LiteralPath $reg) {
          & reg export $keyPath $regFile /y 2>$null | Out-Null
          & reg delete $keyPath /f 2>$null | Out-Null
          if ($LASTEXITCODE -eq 0) {
            $list = @(Get-Backups)
            if (-not ($list | Where-Object { $_.path -eq $keyPath })) {
              $list += [pscustomobject]@{ path = $keyPath; file = $regFile; at = (Get-Date).ToString('s') }
              Save-Backups $list
            }
            $done = $true
          }
        } else { $done = $true }
      } else {
        if (Test-Path -LiteralPath $reg) {
          foreach ($vn in @('LegacyDisable', 'ProgrammaticAccessOnly', 'HideBasedOnVelocityId', 'Extended')) {
            & reg delete $keyPath /v $vn /f 2>$null | Out-Null
          }
          $done = $true
        } elseif (Test-Path $regFile) {
          & reg import $regFile 2>$null | Out-Null
          if ($LASTEXITCODE -eq 0) { $done = $true }
        }
      }
      if ($done) { $okN++ } else { $failN++ }
      $results += [pscustomobject]@{ path = $keyPath; ok = $done }
    }
    Emit @{ ok = ($failN -eq 0); okCount = $okN; failCount = $failN; results = @($results) }
  }

  'backups' {
    Emit @{ ok = $true; items = @(Get-Backups) }
  }
}
