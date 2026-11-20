param([string]$Out, [switch]$Ntfs, [int]$Depth = 3)
$ErrorActionPreference = 'SilentlyContinue'

function Get-ExplicitRules([string]$path, [switch]$IncludeInherited) {
  $acl = Get-Acl -LiteralPath $path
  $rules = @($acl.Access | Where-Object { $IncludeInherited -or (-not $_.IsInherited) } | ForEach-Object {
    [ordered]@{
      identity    = $_.IdentityReference.Value
      rights      = [string]$_.FileSystemRights
      type        = [string]$_.AccessControlType
      inheritance = [string]$_.InheritanceFlags
      propagation = [string]$_.PropagationFlags
    }
  })
  return $rules
}

$o = [ordered]@{}
$o.version = 1
$o.exportedAt = (Get-Date).ToString('o')
$o.computer = $env:COMPUTERNAME
$o.shares = @(Get-SmbShare | ForEach-Object {
  $a = @(Get-SmbShareAccess -Name $_.Name | ForEach-Object { [ordered]@{ account = $_.AccountName; right = [string]$_.AccessRight } })
  [ordered]@{ name = $_.Name; path = $_.Path; desc = [string]$_.Description; access = $a }
})

$o.groups = @(Get-LocalGroup | Where-Object { $_.SID.Value -notlike 'S-1-5-32-*' } | ForEach-Object {
  [ordered]@{
    name    = $_.Name
    members = @(Get-LocalGroupMember -Group $_.Name | ForEach-Object { $_.Name })
  }
})
$o.users = @(Get-LocalUser | Where-Object { $_.Enabled } | ForEach-Object { $_.Name })

$ntfs = New-Object System.Collections.ArrayList
$truncated = $false
$max = 20000
if ($Ntfs) {
  foreach ($s in $o.shares) {
    if (-not $s.path) { continue }
    if (-not (Test-Path -LiteralPath $s.path)) { continue }
    $rootRules = Get-ExplicitRules $s.path -IncludeInherited
    if ($rootRules.Count -gt 0) {
      [void]$ntfs.Add([ordered]@{ path = $s.path; rules = $rootRules })
    }
    if ($Depth -gt 0) {
      $dirs = @(Get-ChildItem -LiteralPath $s.path -Directory -Recurse -Depth $Depth -ErrorAction SilentlyContinue)
      foreach ($d in $dirs) {
        if ($ntfs.Count -ge $max) { $truncated = $true; break }
        $r = Get-ExplicitRules $d.FullName
        if ($r.Count -gt 0) { [void]$ntfs.Add([ordered]@{ path = $d.FullName; rules = $r }) }
      }
    }
  }
}
$o.ntfs = @($ntfs)
$o.ntfsTruncated = $truncated
$o.ntfsDepth = $Depth
$o | ConvertTo-Json -Depth 8 -Compress | Out-File -FilePath $Out -Encoding utf8
