param([string]$Mode = 'status', [string]$Out, [string]$In, [string]$Json)
$ErrorActionPreference = 'Stop'

function Build-Status {
  $map = @{}
  $groups = @(Get-LocalGroup | ForEach-Object {
    $g = $_.Name
    $members = @(Get-LocalGroupMember -Group $g -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
    foreach ($m in $members) {
      $short = ($m -split '\\')[-1]
      if (-not $map.ContainsKey($short)) { $map[$short] = @() }
      $map[$short] += $g
    }
    [ordered]@{ name = $g; sid = $_.SID.Value; desc = [string]$_.Description; members = $members }
  })
  $users = @(Get-LocalUser | ForEach-Object {
    [ordered]@{
      name        = $_.Name
      enabled     = [bool]$_.Enabled
      full        = [string]$_.FullName
      desc        = [string]$_.Description
      sid         = $_.SID.Value
      lastLogon   = if ($_.LastLogon) { $_.LastLogon.ToString('yyyy-MM-dd HH:mm') } else { '' }
      pwdRequired = [bool]$_.PasswordRequired
      pwdExpires  = if ($_.PasswordExpires) { $_.PasswordExpires.ToString('yyyy-MM-dd') } else { '从不' }
      groups      = @($map[$_.Name])
    }
  })
  [ordered]@{ computer = $env:COMPUTERNAME; users = $users; groups = $groups }
}

try {
  switch ($Mode) {
    'status' {
      (Build-Status) | ConvertTo-Json -Depth 6 -Compress | Out-File -FilePath $Out -Encoding utf8
    }
    'export' {
      $s = Build-Status
      $data = [ordered]@{
        version    = 1
        exportedAt = (Get-Date).ToString('o')
        computer   = $s.computer
        users      = @($s.users | ForEach-Object { [ordered]@{ name = $_.name; full = $_.full; desc = $_.desc; enabled = $_.enabled; groups = $_.groups } })
        groups     = @($s.groups | Where-Object { $_.sid -notlike 'S-1-5-32-*' } | ForEach-Object { [ordered]@{ name = $_.name; desc = $_.desc; members = $_.members } })
      }
      $data | ConvertTo-Json -Depth 6 -Compress | Out-File -FilePath $Out -Encoding utf8
    }
    'import' {
      $d = Get-Content -LiteralPath $In -Raw -Encoding UTF8 | ConvertFrom-Json
      $pw = if ($Json) { (Get-Content -LiteralPath $Json -Raw -Encoding UTF8 | ConvertFrom-Json).password } else { '' }
      $res = [ordered]@{ ok = $true; groupsCreated = @(); usersCreated = @(); usersSkipped = @(); membersAdded = @(); errors = @() }
      if (-not $pw) { throw '导入用户需要提供初始密码（Windows 不允许导出密码）' }
      foreach ($g in @($d.groups)) {
        if (-not $g.name) { continue }
        if (-not (Get-LocalGroup -Name $g.name -ErrorAction SilentlyContinue)) {
          New-LocalGroup -Name $g.name -Description ([string]$g.desc) | Out-Null
          $res.groupsCreated += $g.name
        }
      }
      foreach ($u in @($d.users)) {
        if (-not $u.name) { continue }
        if (Get-LocalUser -Name $u.name -ErrorAction SilentlyContinue) {
          $res.usersSkipped += "$($u.name)（已存在）"
        } else {
          $sec = ConvertTo-SecureString $pw -AsPlainText -Force
          $p = @{ Name = $u.name; Password = $sec; FullName = [string]$u.full; Description = [string]$u.desc; AccountNeverExpires = $true }
          New-LocalUser @p | Out-Null
          if (-not $u.enabled) { Disable-LocalUser -Name $u.name }
          Enable-LocalUser -Name $u.name
          $res.usersCreated += $u.name
        }
        foreach ($gn in @($u.groups)) {
          if (-not $gn) { continue }
          try { Add-LocalGroupMember -Group $gn -Member $u.name -ErrorAction Stop; $res.membersAdded += "$gn <- $($u.name)" } catch { }
        }
      }
      foreach ($g in @($d.groups)) {
        foreach ($m in @($g.members)) {
          if (-not $m) { continue }
          $short = ($m -split '\\')[-1]
          if (-not (Get-LocalUser -Name $short -ErrorAction SilentlyContinue)) { continue }
          try { Add-LocalGroupMember -Group $g.name -Member $short -ErrorAction Stop; $res.membersAdded += "$($g.name) <- $short" } catch { }
        }
      }
      $res | ConvertTo-Json -Depth 5 -Compress | Out-File -FilePath $Out -Encoding utf8
    }
    'action' {
      $req = Get-Content -LiteralPath $Json -Raw -Encoding UTF8 | ConvertFrom-Json
      $ok = $true; $msg = '已执行'
      switch ($req.action) {
        'create' {
          $sec = ConvertTo-SecureString ([string]$req.password) -AsPlainText -Force
          $p = @{ Name = $req.name; Password = $sec; FullName = [string]$req.full; Description = [string]$req.desc; AccountNeverExpires = $true }
          New-LocalUser @p | Out-Null
          $msg = "已创建用户 $($req.name)"
        }
        'delete' { Remove-LocalUser -Name $req.name; $msg = "已删除用户 $($req.name)" }
        'enable' { Enable-LocalUser -Name $req.name; $msg = '已启用' }
        'disable' { Disable-LocalUser -Name $req.name; $msg = '已禁用' }
        'set-password' {
          $sec = ConvertTo-SecureString ([string]$req.password) -AsPlainText -Force
          Set-LocalUser -Name $req.name -Password $sec
          $msg = '已重置密码'
        }
        'group-add' { Add-LocalGroupMember -Group $req.group -Member $req.name; $msg = "已加入 $($req.group)" }
        'group-remove' { Remove-LocalGroupMember -Group $req.group -Member $req.name; $msg = "已移出 $($req.group)" }
        default { $ok = $false; $msg = "未知操作 $($req.action)" }
      }
      [ordered]@{ ok = $ok; msg = $msg } | ConvertTo-Json -Compress | Out-File -FilePath $Out -Encoding utf8
    }
    default { throw "未知模式 $Mode" }
  }
} catch {
  [ordered]@{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress | Out-File -FilePath $Out -Encoding utf8
}
