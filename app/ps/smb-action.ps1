param([string]$Json, [string]$Out)
$ErrorActionPreference = 'Stop'
$req = Get-Content -LiteralPath $Json -Raw -Encoding UTF8 | ConvertFrom-Json
$ok = $true
$msg = '已执行'
try {
  switch ($req.action) {
    'share-create' {
      $p = @{ Name = $req.name; Path = $req.path; Description = [string]$req.desc }
      if ($req.level -eq 'read') { $p.ReadAccess = @($req.group) } else { $p.ChangeAccess = @($req.group) }
      New-SmbShare @p | Out-Null
      $msg = "已创建共享 $($req.name)"
    }
    'share-delete' {
      Remove-SmbShare -Name $req.name -Force
      $msg = "已删除共享 $($req.name)"
    }
    'share-grant' {
      $right = if ($req.level -eq 'read') { 'Read' } elseif ($req.level -eq 'full') { 'Full' } else { 'Change' }
      Grant-SmbShareAccess -Name $req.name -AccountName $req.group -AccessRight $right -Force | Out-Null
      $msg = "已授权 $($req.group) = $right"
    }
    'share-revoke' {
      Revoke-SmbShareAccess -Name $req.name -AccountName $req.group -Force | Out-Null
      $msg = "已移除 $($req.group) 的共享权限"
    }
    'session-close' {
      Close-SmbSession -ClientComputerName $req.client -Force
      $msg = "已断开会话 $($req.client)"
    }
    'file-close' {
      Close-SmbOpenFile -FileId ([int64]$req.id) -Force
      $msg = '已关闭打开的文件'
    }
    'fix-common' {
      Remove-NetFirewallRule -DisplayName 'SafeCenter-Block-SMB445' -ErrorAction SilentlyContinue
      Enable-NetFirewallRule -DisplayName '文件和打印机共享(SMB-In)' -ErrorAction SilentlyContinue
      if ((Get-Service LanmanServer).Status -ne 'Running') { Start-Service LanmanServer }
      $msg = '已删除 445 阻断规则、放行专用网络 SMB，并确保共享服务运行'
    }
    'smb1-on' { Set-SmbServerConfiguration -EnableSMB1Protocol $true -Force; $msg = '已启用 SMBv1（重启后生效）' }
    'smb1-off' { Set-SmbServerConfiguration -EnableSMB1Protocol $false -Force; $msg = '已禁用 SMBv1（重启后生效）' }
    'service-start' { Start-Service LanmanServer; $msg = '已启动 LanmanServer' }
    'ntfs-list' {
      $acl = Get-Acl -LiteralPath $req.path
      $rules = @($acl.Access | Where-Object { -not $_.IsInherited } | ForEach-Object {
        [ordered]@{ identity = $_.IdentityReference.Value; rights = [string]$_.FileSystemRights; type = [string]$_.AccessControlType; inheritance = [string]$_.InheritanceFlags }
      })
      [ordered]@{ ok = $true; msg = "共 $($rules.Count) 条显式权限"; rules = $rules } | ConvertTo-Json -Depth 5 -Compress | Out-File -FilePath $Out -Encoding utf8
      exit 0
    }
    'ntfs-add' {
      $rights = switch ($req.level) {
        'read' { 'Read, Synchronize' }
        'full' { 'FullControl' }
        default { 'Modify, Synchronize' }
      }
      $acl = Get-Acl -LiteralPath $req.path
      $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
        $req.group, $rights, 'ContainerInherit,ObjectInherit', 'None', 'Allow')
      $acl.AddAccessRule($rule)
      Set-Acl -LiteralPath $req.path -AclObject $acl
      $msg = "已为 $($req.group) 添加 NTFS 权限"
    }
    'ntfs-remove' {
      $acl = Get-Acl -LiteralPath $req.path
      $hits = @($acl.Access | Where-Object { -not $_.IsInherited -and ($_.IdentityReference.Value -eq $req.group -or $_.IdentityReference.Value -like "*\$($req.group)") })
      foreach ($h in $hits) { $acl.RemoveAccessRule($h) | Out-Null }
      Set-Acl -LiteralPath $req.path -AclObject $acl
      $msg = "已移除 $($req.group) 的 $($hits.Count) 条 NTFS 权限"
    }
    default { $ok = $false; $msg = "未知操作 $($req.action)" }
  }
} catch {
  $ok = $false
  $msg = $_.Exception.Message
}
[ordered]@{ ok = $ok; msg = $msg } | ConvertTo-Json -Compress | Out-File -FilePath $Out -Encoding utf8
