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
    'import-csv' {
      # 兼容 Excel 导出的 CSV：列名 序号/姓名/账号/密码/电脑名称/备注，或英文表头
      $reqCsv = if ($Json) { Get-Content -LiteralPath $Json -Raw -Encoding UTF8 | ConvertFrom-Json } else { $null }
      $dry = $false; $defPw = ''; $group = ''; $pwdNever = $true
      $bypass = $false
      if ($reqCsv) { $dry = [bool]$reqCsv.dryRun; $defPw = [string]$reqCsv.password; $group = [string]$reqCsv.group; if ($null -ne $reqCsv.pwdNeverExpire) { $pwdNever = [bool]$reqCsv.pwdNeverExpire }; $bypass = [bool]$reqCsv.bypassPolicy }
      $raw = [System.IO.File]::ReadAllBytes($In)
      $utf8 = [System.Text.Encoding]::UTF8.GetString($raw)
      if ($utf8.IndexOf([char]0xFFFD) -ge 0) { $text = [System.Text.Encoding]::GetEncoding(936).GetString($raw) } else { $text = $utf8.TrimStart([char]0xFEFF) }
      $rows = @($text | ConvertFrom-Csv)
      $res = [ordered]@{ ok = $true; dryRun = $dry; created = @(); skipped = @(); failed = @(); rows = $rows.Count }
      if (-not $rows.Count) { throw 'CSV 没有数据行' }
      $props = @($rows[0].PSObject.Properties.Name)
      $acctCol = ($props | Where-Object { $_ -match '账号|帐号|账户|Account|User' } | Select-Object -First 1)
      $nameCol = ($props | Where-Object { $_ -match '姓名|名字|Name' } | Select-Object -First 1)
      $pwCol = ($props | Where-Object { $_ -match '密码|Password|Pwd' } | Select-Object -First 1)
      $noteCol = ($props | Where-Object { $_ -match '备注|说明|Note|Remark' } | Select-Object -First 1)
      $pcCol = ($props | Where-Object { $_ -match '电脑|计算机|Computer|PC' } | Select-Object -First 1)
      if (-not $acctCol) {
        if ($props.Count -ge 3) { $nameCol = $props[1]; $acctCol = $props[2]; if ($props.Count -ge 4) { $pwCol = $props[3] } }
        else { throw 'CSV 至少需要 姓名、账号 两列' }
      }
      $policyOld = $null
      if ($bypass -and -not $dry) {
        # net accounts 的输出语言随提权上下文变化，这里用多标签正则兜底
        $accOut = ((net accounts 2>&1) -join "`n")
        foreach ($pat in @('Minimum password length[^0-9]*(\d+)', '密码最小长度[^0-9]*(\d+)', '最小密码长度[^0-9]*(\d+)', '密码长度[^0-9]*(\d+)')) {
          if ($accOut -match $pat) { $policyOld = [int]$Matches[1]; break }
        }
        if ($null -ne $policyOld) { net accounts /minpwlen:0 | Out-Null }
      }
      try {
      foreach ($r in $rows) {
        $acct = ([string]$r.$acctCol).Trim()
        if (-not $acct -or $acct -match '^\d+$') { continue }
        if (Get-LocalUser -Name $acct -ErrorAction SilentlyContinue) { $res.skipped += "$acct（已存在）"; continue }
        $full = if ($nameCol) { [string]$r.$nameCol } else { '' }
        $pw = if ($pwCol -and [string]$r.$pwCol) { [string]$r.$pwCol } else { $defPw }
        if (-not $pw) { $res.failed += "$acct（没有密码）"; continue }
        $desc = if ($noteCol) { [string]$r.$noteCol } else { '' }
        if ($pcCol -and [string]$r.$pcCol) { $desc = ($desc + ' 电脑:' + [string]$r.$pcCol).Trim() }
        if ($dry) { $res.created += "$acct（预演）"; continue }
        try {
          $sec = ConvertTo-SecureString $pw -AsPlainText -Force
          New-LocalUser -Name $acct -Password $sec -FullName $full -Description $desc -AccountNeverExpires | Out-Null
          if ($pwdNever) { Set-LocalUser -Name $acct -PasswordNeverExpires $true }
          Enable-LocalUser -Name $acct
          if ($group) { try { Add-LocalGroupMember -Group $group -Member $acct -ErrorAction Stop } catch { } }
          $res.created += $acct
        } catch { $res.failed += "$acct（$($_.Exception.Message)）" }
      }
      } finally {
        if ($null -ne $policyOld) { net accounts /minpwlen:$policyOld | Out-Null }
      }
      $res.policy = if ($null -ne $policyOld) { "已临时放开密码策略（原值 $policyOld，已恢复）" } else { '' }
      $res.ok = ($res.failed.Count -eq 0)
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
