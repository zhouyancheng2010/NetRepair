param([string]$Mode = 'status', [string]$Out, [string]$In, [string]$Json)
# 用户/本地组：每个可选查询与写操作单独 try/catch，读不到的字段置 $null（前端显示"未知"），
# 不再用空数组/0 冒充"没有用户/没有组"，避免把查询失败报成"无数据/未启用"。
# 写操作（import / import-csv）保持原有确认与预演逻辑，失败只进 errors/warnings。
$ErrorActionPreference = 'Stop'
$warnings = New-Object System.Collections.ArrayList

function Try-Step([string]$name, [scriptblock]$body, $fallback = $null) {
  try { return (& $body) }
  catch {
    [void]$warnings.Add("$name 查询失败：$($_.Exception.Message)")
    return $fallback
  }
}

function Get-ShortName([string]$name) {
  if (-not $name) { return '' }
  return ($name -split '\\')[-1]
}

function Build-Status {
  $map = @{}
  # 本地组：整体查询失败 → groups = $null；单个组成员读不到 → 该组 members = $null
  $groups = $null
  try {
    $groups = @(Get-LocalGroup -ErrorAction Stop | ForEach-Object {
      $gName = [string]$_.Name
      $gSid = $null
      try { $gSid = $_.SID.Value } catch { $gSid = $null }
      $members = $null
      try {
        $members = @(Get-LocalGroupMember -Group $gName -ErrorAction Stop | ForEach-Object { [string]$_.Name })
      } catch {
        [void]$warnings.Add("本地组成员 $gName 读取失败：$($_.Exception.Message)")
        $members = $null
      }
      foreach ($m in @($members)) {
        $short = Get-ShortName $m
        if (-not $short) { continue }
        if (-not $map.ContainsKey($short)) { $map[$short] = @() }
        $map[$short] += $gName
      }
      [ordered]@{ name = $gName; sid = $gSid; desc = [string]$_.Description; members = $members }
    })
  } catch {
    [void]$warnings.Add("本地组查询失败：$($_.Exception.Message)")
    $groups = $null
  }

  # 本地用户：整体查询失败 → users = $null
  $users = $null
  try {
    $users = @(Get-LocalUser -ErrorAction Stop | ForEach-Object {
      [ordered]@{
        name        = [string]$_.Name
        enabled     = [bool]$_.Enabled
        full        = [string]$_.FullName
        desc        = [string]$_.Description
        sid         = $_.SID.Value
        lastLogon   = if ($_.LastLogon) { $_.LastLogon.ToString('yyyy-MM-dd HH:mm') } else { '' }
        pwdRequired = [bool]$_.PasswordRequired
        pwdExpires  = if ($_.PasswordExpires) { $_.PasswordExpires.ToString('yyyy-MM-dd') } else { '从不' }
        groups      = @($map[[string]$_.Name])
      }
    })
  } catch {
    [void]$warnings.Add("本地用户查询失败：$($_.Exception.Message)")
    $users = $null
  }

  [ordered]@{ computer = $env:COMPUTERNAME; users = $users; groups = $groups }
}

# 组成员是否已在组里：先查一次，避免"已经是指定组成员"被当成失败（也避免误报 ok=false）
function Test-InGroup([string]$group, [string]$name) {
  try {
    $cur = @(Get-LocalGroupMember -Group $group -ErrorAction Stop | ForEach-Object { Get-ShortName ([string]$_.Name) })
    return ($cur -contains (Get-ShortName $name))
  } catch {
    return $false
  }
}

try {
  switch ($Mode) {
    'status' {
      $s = Build-Status
      $o = [ordered]@{
        ok       = $true
        computer = $s.computer
        users    = $s.users
        groups   = $s.groups
        warnings = @($warnings)
      }
      $o | ConvertTo-Json -Depth 6 -Compress | Out-File -FilePath $Out -Encoding utf8
    }
    'export' {
      $s = Build-Status
      # 查询失败的整类数据保持 $null，不写出"空备份"（空备份恢复出来等于什么都没做）
      $users = $null
      if ($null -ne $s.users) {
        $users = @($s.users | ForEach-Object { [ordered]@{ name = $_.name; full = $_.full; desc = $_.desc; enabled = $_.enabled; groups = $_.groups } })
      }
      $groups = $null
      if ($null -ne $s.groups) {
        $groups = @($s.groups | Where-Object { $_.sid -notlike 'S-1-5-32-*' } | ForEach-Object { [ordered]@{ name = $_.name; desc = $_.desc; members = $_.members } })
      }
      $data = [ordered]@{
        ok         = $true
        version    = 1
        exportedAt = (Get-Date).ToString('o')
        computer   = $s.computer
        users      = $users
        groups     = $groups
        warnings   = @($warnings)
      }
      $data | ConvertTo-Json -Depth 6 -Compress | Out-File -FilePath $Out -Encoding utf8
    }
    'import' {
      $d = Get-Content -LiteralPath $In -Raw -Encoding UTF8 | ConvertFrom-Json
      $pw = if ($Json) { (Get-Content -LiteralPath $Json -Raw -Encoding UTF8 | ConvertFrom-Json).password } else { '' }
      $res = [ordered]@{ ok = $true; groupsCreated = @(); usersCreated = @(); usersSkipped = @(); membersAdded = @(); errors = @(); warnings = @() }
      if (-not $pw) { throw '导入用户需要提供初始密码（Windows 不允许导出密码）' }
      foreach ($g in @($d.groups)) {
        if (-not $g -or -not $g.name) { continue }
        $exists = $null
        try { $exists = Get-LocalGroup -Name $g.name -ErrorAction Stop } catch { $exists = $null }
        if (-not $exists) {
          try {
            New-LocalGroup -Name $g.name -Description ([string]$g.desc) -ErrorAction Stop | Out-Null
            $res.groupsCreated += $g.name
          } catch {
            $res.errors += "新建组 $($g.name) 失败：$($_.Exception.Message)"
          }
        }
      }
      foreach ($u in @($d.users)) {
        if (-not $u -or -not $u.name) { continue }
        $existsUser = $false
        try { $existsUser = $null -ne (Get-LocalUser -Name $u.name -ErrorAction Stop) } catch { $existsUser = $false }
        if ($existsUser) {
          $res.usersSkipped += "$($u.name)（已存在）"
        } else {
          try {
            $sec = ConvertTo-SecureString $pw -AsPlainText -Force
            $p = @{ Name = $u.name; Password = $sec; FullName = [string]$u.full; Description = [string]$u.desc; AccountNeverExpires = $true }
            New-LocalUser @p -ErrorAction Stop | Out-Null
            if (-not $u.enabled) { Disable-LocalUser -Name $u.name -ErrorAction Stop }
            Enable-LocalUser -Name $u.name -ErrorAction Stop
            # 需要用户下次登录自己改密：net user 的 /logonpasswordchg:yes（Set-LocalUser 没有对应参数）
            if ($u.changePw) {
              try {
                & net.exe user $u.name /logonpasswordchg:yes 2>&1 | Out-Null
                if ($LASTEXITCODE -ne 0) { $res.warnings += "设置 $($u.name) 下次登录改密失败（net 退出码 $LASTEXITCODE）" }
              } catch {
                $res.warnings += "设置 $($u.name) 下次登录改密失败：$($_.Exception.Message)"
              }
            }
            $res.usersCreated += $u.name
          } catch {
            $res.errors += "新建用户 $($u.name) 失败：$($_.Exception.Message)"
            continue
          }
        }
        foreach ($gn in @($u.groups)) {
          if (-not $gn) { continue }
          try {
            if (Test-InGroup $gn $u.name) { continue }
            Add-LocalGroupMember -Group $gn -Member $u.name -ErrorAction Stop
            $res.membersAdded += "$gn <- $($u.name)"
          } catch {
            $res.errors += "入组 $gn <- $($u.name) 失败：$($_.Exception.Message)"
          }
        }
      }
      foreach ($g in @($d.groups)) {
        if (-not $g -or -not $g.name) { continue }
        foreach ($m in @($g.members)) {
          if (-not $m) { continue }
          $short = Get-ShortName $m
          if (-not $short) { continue }
          $isUser = $false
          try { $isUser = $null -ne (Get-LocalUser -Name $short -ErrorAction Stop) } catch { $isUser = $false }
          if (-not $isUser) { continue }
          try {
            if (Test-InGroup $g.name $short) { continue }
            Add-LocalGroupMember -Group $g.name -Member $short -ErrorAction Stop
            $res.membersAdded += "$($g.name) <- $short"
          } catch {
            $res.errors += "入组 $($g.name) <- $short 失败：$($_.Exception.Message)"
          }
        }
      }
      $res.ok = (@($res.errors).Count -eq 0)
      $res | ConvertTo-Json -Depth 6 -Compress | Out-File -FilePath $Out -Encoding utf8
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
      $res = [ordered]@{ ok = $true; dryRun = $dry; created = @(); skipped = @(); failed = @(); rows = $rows.Count; warnings = @() }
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
        # net accounts 的输出语言随提权上下文变化，这里用多标签正则兜底；
        # 读不到原策略就不改策略（不能因为读失败就盲目放开密码长度）
        $accOut = ''
        try {
          $accOut = @(net accounts 2>&1 | ForEach-Object { [string]$_ }) -join "`n"
        } catch {
          [void]$warnings.Add("读取密码策略失败：$($_.Exception.Message)")
          $accOut = ''
        }
        foreach ($pat in @('Minimum password length[^0-9]*(\d+)', '密码最小长度[^0-9]*(\d+)', '最小密码长度[^0-9]*(\d+)', '密码长度[^0-9]*(\d+)')) {
          if ($accOut -match $pat) { $policyOld = [int]$Matches[1]; break }
        }
        if ($null -ne $policyOld) {
          try {
            net accounts /minpwlen:0 | Out-Null
          } catch {
            [void]$warnings.Add("临时放开密码策略失败：$($_.Exception.Message)")
          }
        } else {
          [void]$warnings.Add('未能识别当前密码最小长度，已跳过临时放开密码策略')
        }
      }
      try {
      foreach ($r in $rows) {
        $acct = ([string]$r.$acctCol).Trim()
        if (-not $acct -or $acct -match '^\d+$') { continue }
        $existsAcct = $false
        try { $existsAcct = $null -ne (Get-LocalUser -Name $acct -ErrorAction Stop) } catch { $existsAcct = $false }
        if ($existsAcct) { $res.skipped += "$acct（已存在）"; continue }
        $full = if ($nameCol) { [string]$r.$nameCol } else { '' }
        $pw = if ($pwCol -and [string]$r.$pwCol) { [string]$r.$pwCol } else { $defPw }
        if (-not $pw) { $res.failed += "$acct（没有密码）"; continue }
        $desc = if ($noteCol) { [string]$r.$noteCol } else { '' }
        if ($pcCol -and [string]$r.$pcCol) { $desc = ($desc + ' 电脑:' + [string]$r.$pcCol).Trim() }
        if ($dry) { $res.created += "$acct（预演）"; continue }
        try {
          $sec = ConvertTo-SecureString $pw -AsPlainText -Force
          New-LocalUser -Name $acct -Password $sec -FullName $full -Description $desc -AccountNeverExpires -ErrorAction Stop | Out-Null
          if ($pwdNever) { Set-LocalUser -Name $acct -PasswordNeverExpires $true -ErrorAction Stop }
          Enable-LocalUser -Name $acct -ErrorAction Stop
          if ($group) {
            try {
              if (-not (Test-InGroup $group $acct)) { Add-LocalGroupMember -Group $group -Member $acct -ErrorAction Stop }
            } catch {
              [void]$warnings.Add("入组 $group <- $acct 失败：$($_.Exception.Message)")
            }
          }
          $res.created += $acct
        } catch { $res.failed += "$acct（$($_.Exception.Message)）" }
      }
      } finally {
        if ($null -ne $policyOld) {
          try {
            net accounts /minpwlen:$policyOld | Out-Null
          } catch {
            [void]$warnings.Add("恢复密码策略失败（原值 $policyOld），请手动检查：$($_.Exception.Message)")
          }
        }
      }
      $res.policy = if ($null -ne $policyOld) { "已临时放开密码策略（原值 $policyOld，已恢复）" } else { '' }
      $res.ok = (@($res.failed).Count -eq 0)
      $res.warnings = @($warnings)
      $res | ConvertTo-Json -Depth 6 -Compress | Out-File -FilePath $Out -Encoding utf8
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
      [ordered]@{ ok = $ok; msg = $msg; warnings = @($warnings) } | ConvertTo-Json -Depth 6 -Compress | Out-File -FilePath $Out -Encoding utf8
    }
    default { throw "未知模式 $Mode" }
  }
} catch {
  $errObj = [ordered]@{ ok = $false; error = $_.Exception.Message; warnings = @($warnings) }
  try {
    if ($Out) { $errObj | ConvertTo-Json -Depth 6 -Compress | Out-File -FilePath $Out -Encoding utf8 }
    else { $errObj | ConvertTo-Json -Depth 6 -Compress }
  } catch { }
  exit 0
}
