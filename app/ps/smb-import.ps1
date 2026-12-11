param([string]$InFile, [string]$Out, [switch]$DryRun, [string]$Mode = 'merge')
# 共享与权限导入（预演/恢复）：新建组、建共享、授权、NTFS 各自 try/catch。
# 单项失败不再中断整份导入，也不静默丢弃——统一进 warnings，ntfs 的失败照旧进 ntfs.failed。
$ErrorActionPreference = 'Stop'
$warnings = New-Object System.Collections.ArrayList

try {
  $data = Get-Content -LiteralPath $InFile -Raw -Encoding UTF8 | ConvertFrom-Json
  $res = [ordered]@{
    ok = $true; dryRun = [bool]$DryRun; mode = $Mode
    groups = [ordered]@{ created = @(); membersAdded = @(); skipped = @() }
    shares = [ordered]@{ created = @(); granted = @(); skipped = @() }
    ntfs = [ordered]@{ applied = @(); skipped = @(); failed = @() }
    warnings = @()
  }

  function Resolve-Account([string]$name) {
    if (-not $name) { return $null }
    $cands = @($name)
    if ($name -match '\\') { $cands += ($name -split '\\')[-1] }
    $cands += "$env:COMPUTERNAME\$name"
    foreach ($c in $cands) {
      try {
        $null = (New-Object System.Security.Principal.NTAccount($c)).Translate([System.Security.Principal.SecurityIdentifier])
        return $c
      } catch { }
    }
    return $null
  }

  # 1) 本地组
  foreach ($g in @($data.groups)) {
    if (-not $g -or -not $g.name) { continue }
    $exists = $null
    try { $exists = Get-LocalGroup -Name $g.name -ErrorAction Stop } catch { $exists = $null }
    if (-not $exists) {
      if (-not $DryRun) {
        try {
          New-LocalGroup -Name $g.name -Description '由安全卫士权限备份恢复' -ErrorAction Stop | Out-Null
          $res.groups.created += $g.name
        } catch {
          [void]$warnings.Add("新建组 $($g.name) 失败：$($_.Exception.Message)")
          continue
        }
      } else {
        $res.groups.created += $g.name
      }
    }
    foreach ($m in @($g.members)) {
      if (-not $m) { continue }
      $acct = Resolve-Account $m
      if (-not $acct) { $res.groups.skipped += "$($g.name): $m (账号不存在)"; continue }
      $cur = @()
      try {
        $cur = @(Get-LocalGroupMember -Group $g.name -ErrorAction Stop | ForEach-Object { $_.Name })
      } catch {
        [void]$warnings.Add("组成员读取失败 $($g.name)：$($_.Exception.Message)")
        $cur = @()
      }
      if ($cur -contains $acct) { continue }
      if (-not $DryRun) {
        try { Add-LocalGroupMember -Group $g.name -Member $acct -ErrorAction Stop }
        catch { $res.groups.skipped += "$($g.name): $acct ($($_.Exception.Message))"; continue }
      }
      $res.groups.membersAdded += "$($g.name) <- $acct"
    }
  }

  # 2) 共享
  foreach ($s in @($data.shares)) {
    if (-not $s -or -not $s.name) { continue }
    $existing = $null
    try { $existing = Get-SmbShare -Name $s.name -ErrorAction Stop } catch { $existing = $null }
    if (-not $existing) {
      if (-not (Test-Path -LiteralPath $s.path)) { $res.shares.skipped += "$($s.name) (路径不存在: $($s.path))"; continue }
      if (-not $DryRun) {
        try {
          New-SmbShare -Name $s.name -Path $s.path -Description ([string]$s.desc) -ErrorAction Stop | Out-Null
          $res.shares.created += $s.name
        } catch {
          [void]$warnings.Add("新建共享 $($s.name) 失败：$($_.Exception.Message)")
          continue
        }
      } else {
        $res.shares.created += $s.name
      }
    }
    foreach ($a in @($s.access)) {
      if (-not $a -or -not $a.account) { continue }
      $acct = Resolve-Account $a.account
      if (-not $acct) { $res.shares.skipped += "$($s.name): $($a.account) (账号不存在)"; continue }
      $right = switch ($a.right) { 'Full' { 'Full' } 'Read' { 'Read' } default { 'Change' } }
      if (-not $DryRun) {
        try { Grant-SmbShareAccess -Name $s.name -AccountName $acct -AccessRight $right -Force -ErrorAction Stop | Out-Null }
        catch { $res.shares.skipped += "$($s.name): $acct ($($_.Exception.Message))"; continue }
      }
      $res.shares.granted += "$($s.name) <- $acct = $right"
    }
  }

  # 3) NTFS（只处理存在且带显式规则的目录）
  foreach ($n in @($data.ntfs)) {
    if (-not $n -or -not $n.path) { continue }
    if (-not (Test-Path -LiteralPath $n.path)) { $res.ntfs.skipped += "$($n.path) (路径不存在)"; continue }
    if (-not $DryRun) {
      try {
        $acl = Get-Acl -LiteralPath $n.path -ErrorAction Stop
        if ($Mode -eq 'replace') {
          @($acl.Access | Where-Object { -not $_.IsInherited }) | ForEach-Object { $acl.RemoveAccessRule($_) | Out-Null }
        }
        $added = 0
        foreach ($r in @($n.rules)) {
          $acct = Resolve-Account $r.identity
          if (-not $acct) { $res.ntfs.skipped += "$($n.path): $($r.identity) (账号不存在)"; continue }
          try {
            $rights = [System.Security.AccessControl.FileSystemRights]$r.rights
            $inh = [System.Security.AccessControl.InheritanceFlags]$r.inheritance
            $prop = [System.Security.AccessControl.PropagationFlags]$r.propagation
            $type = [System.Security.AccessControl.AccessControlType]$r.type
            $dup = @($acl.Access | Where-Object {
              $_.IdentityReference.Value -eq $acct -and [string]$_.FileSystemRights -eq [string]$rights -and [string]$_.AccessControlType -eq [string]$type
            })
            if ($dup.Count -eq 0) {
              $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($acct, $rights, $inh, $prop, $type)
              $acl.AddAccessRule($rule)
            }
            $added++
          } catch { $res.ntfs.failed += "$($n.path): $($r.identity) ($($_.Exception.Message))" }
        }
        Set-Acl -LiteralPath $n.path -AclObject $acl -ErrorAction Stop
        $res.ntfs.applied += "$($n.path) (+$added)"
      } catch { $res.ntfs.failed += "$($n.path) ($($_.Exception.Message))" }
    } else {
      $res.ntfs.applied += "$($n.path) (预演)"
    }
  }

  $res.ok = (@($res.ntfs.failed).Count -eq 0)
  $res.warnings = @($warnings)
  $res | ConvertTo-Json -Depth 6 -Compress | Out-File -FilePath $Out -Encoding utf8
} catch {
  $errObj = [ordered]@{ ok = $false; error = $_.Exception.Message; warnings = @($warnings) }
  try {
    if ($Out) { $errObj | ConvertTo-Json -Depth 6 -Compress | Out-File -FilePath $Out -Encoding utf8 }
    else { $errObj | ConvertTo-Json -Depth 6 -Compress }
  } catch { }
  exit 0
}
