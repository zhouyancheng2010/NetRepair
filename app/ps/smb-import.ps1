param([string]$InFile, [string]$Out, [switch]$DryRun, [string]$Mode = 'merge')
$ErrorActionPreference = 'Stop'

$data = Get-Content -LiteralPath $InFile -Raw -Encoding UTF8 | ConvertFrom-Json
$res = [ordered]@{
  ok = $true; dryRun = [bool]$DryRun; mode = $Mode
  groups = [ordered]@{ created = @(); membersAdded = @(); skipped = @() }
  shares = [ordered]@{ created = @(); granted = @(); skipped = @() }
  ntfs = [ordered]@{ applied = @(); skipped = @(); failed = @() }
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
  $exists = Get-LocalGroup -Name $g.name -ErrorAction SilentlyContinue
  if (-not $exists) {
    if (-not $DryRun) { New-LocalGroup -Name $g.name -Description '由安全卫士权限备份恢复' | Out-Null }
    $res.groups.created += $g.name
  }
  foreach ($m in @($g.members)) {
    if (-not $m) { continue }
    $acct = Resolve-Account $m
    if (-not $acct) { $res.groups.skipped += "$($g.name): $m (账号不存在)"; continue }
    $cur = @(Get-LocalGroupMember -Group $g.name -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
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
  $existing = Get-SmbShare -Name $s.name -ErrorAction SilentlyContinue
  if (-not $existing) {
    if (-not (Test-Path -LiteralPath $s.path)) { $res.shares.skipped += "$($s.name) (路径不存在: $($s.path))"; continue }
    if (-not $DryRun) {
      New-SmbShare -Name $s.name -Path $s.path -Description ([string]$s.desc) | Out-Null
    }
    $res.shares.created += $s.name
  }
  foreach ($a in @($s.access)) {
    if (-not $a -or -not $a.account) { continue }
    $acct = Resolve-Account $a.account
    if (-not $acct) { $res.shares.skipped += "$($s.name): $($a.account) (账号不存在)"; continue }
    $right = switch ($a.right) { 'Full' { 'Full' } 'Read' { 'Read' } default { 'Change' } }
    if (-not $DryRun) {
      try { Grant-SmbShareAccess -Name $s.name -AccountName $acct -AccessRight $right -Force | Out-Null }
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
      $acl = Get-Acl -LiteralPath $n.path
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
      Set-Acl -LiteralPath $n.path -AclObject $acl
      $res.ntfs.applied += "$($n.path) (+$added)"
    } catch { $res.ntfs.failed += "$($n.path) ($($_.Exception.Message))" }
  } else {
    $res.ntfs.applied += "$($n.path) (预演)"
  }
}

$res.ok = ($res.ntfs.failed.Count -eq 0)
$res | ConvertTo-Json -Depth 6 -Compress | Out-File -FilePath $Out -Encoding utf8
