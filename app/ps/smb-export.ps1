param([string]$Out, [switch]$Ntfs, [int]$Depth = 3)
# 共享与权限导出：共享列表、每个共享的访问权限、本地组、成员、NTFS ACL 各自 try/catch。
# 取不到的分节写 $null（不是空数组）——空数组合让导入方以为"本来就没有共享/权限"。
$ErrorActionPreference = 'Stop'
$warnings = New-Object System.Collections.ArrayList

function Get-ExplicitRules([string]$path, [switch]$IncludeInherited) {
  $acl = Get-Acl -LiteralPath $path -ErrorAction Stop
  return @($acl.Access | Where-Object { $IncludeInherited -or (-not $_.IsInherited) } | ForEach-Object {
    [ordered]@{
      identity    = $_.IdentityReference.Value
      rights      = [string]$_.FileSystemRights
      type        = [string]$_.AccessControlType
      inheritance = [string]$_.InheritanceFlags
      propagation = [string]$_.PropagationFlags
    }
  })
}

try {
  $o = [ordered]@{}
  $o.ok = $true
  $o.version = 1
  $o.exportedAt = (Get-Date).ToString('o')
  $o.computer = $env:COMPUTERNAME

  # 1) 共享 + 共享级权限；单个共享权限读不到 → 该共享 access = $null
  $shares = $null
  try {
    $shares = @(Get-SmbShare -ErrorAction Stop | ForEach-Object {
      $sName = [string]$_.Name
      $a = $null
      try {
        $a = @(Get-SmbShareAccess -Name $sName -ErrorAction Stop | ForEach-Object { [ordered]@{ account = $_.AccountName; right = [string]$_.AccessRight } })
      } catch {
        [void]$warnings.Add("共享 $sName 的权限读取失败：$($_.Exception.Message)")
        $a = $null
      }
      [ordered]@{ name = $sName; path = $_.Path; desc = [string]$_.Description; access = $a }
    })
  } catch {
    [void]$warnings.Add("共享列表查询失败：$($_.Exception.Message)")
    $shares = $null
  }
  $o.shares = $shares

  # 2) 非内置本地组 + 成员；组成员读不到 → members = $null
  $groups = $null
  try {
    $groups = @(Get-LocalGroup -ErrorAction Stop | Where-Object { $_.SID.Value -notlike 'S-1-5-32-*' } | ForEach-Object {
      $gName = [string]$_.Name
      $members = $null
      try {
        $members = @(Get-LocalGroupMember -Group $gName -ErrorAction Stop | ForEach-Object { [string]$_.Name })
      } catch {
        [void]$warnings.Add("组成员 $gName 读取失败：$($_.Exception.Message)")
        $members = $null
      }
      [ordered]@{ name = $gName; members = $members }
    })
  } catch {
    [void]$warnings.Add("本地组查询失败：$($_.Exception.Message)")
    $groups = $null
  }
  $o.groups = $groups

  # 3) 已启用的本地用户
  $users = $null
  try {
    $users = @(Get-LocalUser -ErrorAction Stop | Where-Object { $_.Enabled } | ForEach-Object { [string]$_.Name })
  } catch {
    [void]$warnings.Add("本地用户查询失败：$($_.Exception.Message)")
    $users = $null
  }
  $o.users = $users

  # 4) NTFS 显式/继承权限（-Ntfs 才做；未请求时保持空数组）
  $ntfs = $null
  $truncated = $false
  $max = 20000
  if ($Ntfs) {
    $ntfs = New-Object System.Collections.ArrayList
    foreach ($s in @($shares)) {
      if (-not $s -or -not $s.path) { continue }
      if (-not (Test-Path -LiteralPath $s.path)) { continue }
      try {
        $rootRules = Get-ExplicitRules $s.path -IncludeInherited
        if ($rootRules.Count -gt 0) {
          [void]$ntfs.Add([ordered]@{ path = $s.path; rules = $rootRules })
        }
      } catch {
        [void]$warnings.Add("NTFS 权限读取失败 $($s.path)：$($_.Exception.Message)")
      }
      if ($Depth -le 0) { continue }
      $dirs = @()
      try {
        $dirs = @(Get-ChildItem -LiteralPath $s.path -Directory -Recurse -Depth $Depth -ErrorAction Stop)
      } catch {
        # 子目录枚举失败只影响该共享的深度部分，不放弃已经拿到的权限
        [void]$warnings.Add("子目录枚举失败 $($s.path)（权限明细可能不完整）：$($_.Exception.Message)")
        $dirs = @()
      }
      foreach ($d in $dirs) {
        if ($ntfs.Count -ge $max) { $truncated = $true; break }
        try {
          $r = Get-ExplicitRules $d.FullName
          if ($r.Count -gt 0) { [void]$ntfs.Add([ordered]@{ path = $d.FullName; rules = $r }) }
        } catch {
          [void]$warnings.Add("NTFS 权限读取失败 $($d.FullName)：$($_.Exception.Message)")
        }
      }
    }
  } else {
    $ntfs = @()
  }
  $o.ntfs = $ntfs
  $o.ntfsTruncated = $truncated
  $o.ntfsDepth = $Depth
  $o.warnings = @($warnings)

  $o | ConvertTo-Json -Depth 6 -Compress | Out-File -FilePath $Out -Encoding utf8
} catch {
  $errObj = [ordered]@{ ok = $false; error = $_.Exception.Message; warnings = @($warnings) }
  try {
    if ($Out) { $errObj | ConvertTo-Json -Depth 6 -Compress | Out-File -FilePath $Out -Encoding utf8 }
    else { $errObj | ConvertTo-Json -Depth 6 -Compress }
  } catch { }
  exit 0
}
