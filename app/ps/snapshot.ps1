param([string]$Mode = 'export', [string]$Out, [string]$In, [string]$Json, [string]$Sections = '', [switch]$DryRun, [switch]$Replace)

$ErrorActionPreference = 'SilentlyContinue'
$secs = @($Sections -split ',' | Where-Object { $_ } | ForEach-Object { $_.Trim() })
if (-not $secs.Count) { $secs = @('tasks', 'drives', 'printers', 'firewall', 'hosts', 'power', 'shell', 'software', 'network') }
function Has($n) { $secs -contains $n }

# ---------------- 采集 ----------------
function Get-Tasks {
  @(Get-ScheduledTask | Where-Object { $_.TaskPath -notlike '\Microsoft\*' } | ForEach-Object {
    [ordered]@{
      path  = $_.TaskPath
      name  = $_.TaskName
      state = [string]$_.State
      xml   = (Export-ScheduledTask -TaskName $_.TaskName -TaskPath $_.TaskPath -ErrorAction SilentlyContinue)
    }
  })
}

function Get-Drives {
  @(Get-ChildItem 'HKCU:\Network' -ErrorAction SilentlyContinue | ForEach-Object {
    $p = Get-ItemProperty $_.PSPath
    [ordered]@{ letter = $_.PSChildName; remote = [string]$p.RemotePath; user = [string]$p.UserName }
  })
}

function Get-Printers {
  @(Get-Printer | ForEach-Object {
    [ordered]@{ name = $_.Name; driver = $_.DriverName; port = $_.PortName; shared = [bool]$_.Shared; shareName = [string]$_.ShareName }
  })
}

function Get-Firewall {
  # 直接读 FirewallRules 注册表值，避免 168 次 CIM 查询（原实现约 40s）
  $list = New-Object System.Collections.ArrayList
  $key = 'HKLM:\SYSTEM\CurrentControlSet\Services\SharedAccess\Parameters\FirewallPolicy\FirewallRules'
  $props = (Get-ItemProperty $key -ErrorAction SilentlyContinue).PSObject.Properties | Where-Object { $_.Name -notlike 'PS*' }
  foreach ($it in $props) {
    $v = [string]$it.Value
    $d = @{}
    foreach ($x in [regex]::Matches($v, '(Action|Active|Dir|LPort|Protocol|Profile|Name)=([^|]*)')) { $d[$x.Groups[1].Value] = $x.Groups[2].Value }
    if ($d['Dir'] -ne 'In') { continue }
    if (-not $d['Name'] -or $d['Name'] -like '@*') { continue }
    $proto = switch ($d['Protocol']) { '6' { 'TCP' } '17' { 'UDP' } default { 'Any' } }
    [void]$list.Add([ordered]@{
      name    = $d['Name']
      action  = $(if ($d['Action'] -eq 'Block') { 'Block' } else { 'Allow' })
      profile = $(if ($d['Profile']) { $d['Profile'] } else { 'Any' })
      enabled = ($d['Active'] -ne 'FALSE')
      proto   = $proto
      port    = $(if ($d['LPort']) { $d['LPort'] } else { 'Any' })
    })
  }
  @($list)
}

function Get-Hosts {
  $f = Join-Path $env:SystemRoot 'System32\drivers\etc\hosts'
  if (Test-Path $f) { [System.IO.File]::ReadAllText($f) } else { '' }
}

function Get-Power {
  $line = (powercfg /getactivescheme) -join ' '
  if ($line -match '([0-9a-fA-F-]{36})') { $Matches[1] } else { '' }
}

function Get-Shell {
  $appPaths = @()
  foreach ($k in @('HKCU:\Software\Microsoft\Windows\CurrentVersion\App Paths', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\App Paths')) {
    Get-ChildItem $k -ErrorAction SilentlyContinue | ForEach-Object {
      $v = (Get-ItemProperty $_.PSPath).'(default)'
      if ($v) { $appPaths += [ordered]@{ hive = $(if ($k -like 'HKCU*') { 'HKCU' } else { 'HKLM' }); key = $_.PSChildName; value = [string]$v } }
    }
  }
  $run = @()
  foreach ($k in @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Run', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Run')) {
    $p = Get-ItemProperty $k -ErrorAction SilentlyContinue
    if ($p) {
      $p.PSObject.Properties | Where-Object { $_.Name -notlike 'PS*' } | ForEach-Object {
        $run += [ordered]@{ hive = $(if ($k -like 'HKCU*') { 'HKCU' } else { 'HKLM' }); name = $_.Name; value = [string]$_.Value }
      }
    }
  }
  $menus = @()
  foreach ($scope in @('Directory\Background', 'Drive', 'Directory')) {
    $base = "HKCU:\Software\Classes\$scope\shell"
    Get-ChildItem $base -ErrorAction SilentlyContinue | ForEach-Object {
      $first = (Get-ItemProperty $_.PSPath).MUIVerb
      $children = @(Get-ChildItem $_.PSPath -ErrorAction SilentlyContinue | ForEach-Object { $_.PSChildName })
      $menus += [ordered]@{ scope = $scope; key = $_.PSChildName; verb = [string]$first; children = $children }
    }
  }
  [ordered]@{ appPaths = $appPaths; run = $run; menus = $menus }
}

function Get-Software {
  $list = New-Object System.Collections.ArrayList
  foreach ($base in @('HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall', 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall', 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall')) {
    Get-ChildItem $base -ErrorAction SilentlyContinue | ForEach-Object {
      $v = Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue
      if ($v -and $v.DisplayName) {
        [void]$list.Add([ordered]@{ name = [string]$v.DisplayName; version = [string]$v.DisplayVersion; publisher = [string]$v.Publisher; date = [string]$v.InstallDate })
      }
    }
  }
  @($list | Sort-Object { $_.name } -Unique)
}

function Get-NetworkCfg {
  @(Get-NetIPConfiguration | ForEach-Object {
    [ordered]@{
      alias = [string]$_.InterfaceAlias
      ip    = @($_.IPv4Address | ForEach-Object { $_.IPAddress + '/' + $_.PrefixLength })
      gw    = @($_.IPv4DefaultGateway | ForEach-Object { $_.NextHop })
      dns   = @($_.DNSServer | Where-Object { $_.AddressFamily -eq 2 } | ForEach-Object { $_.ServerAddresses })
      dhcp  = [bool]$_.NetIPv4Interface.Dhcp
    }
  })
}

# ---------------- 恢复 ----------------
function Do-Import {
  $d = Get-Content -LiteralPath $In -Raw -Encoding UTF8 | ConvertFrom-Json
  $res = [ordered]@{ ok = $true; dryRun = [bool]$DryRun; sections = [ordered]@{} }

  if (Has 'tasks' -and $d.sections.tasks) {
    $created = @(); $skipped = @(); $failed = @()
    $existingTasks = @{}
    Get-ScheduledTask -ErrorAction SilentlyContinue | ForEach-Object { $existingTasks[($_.TaskPath + '|' + $_.TaskName)] = $true }
    foreach ($t in @($d.sections.tasks)) {
      if (-not $t.xml) { $failed += "$($t.name)（缺少 XML）"; continue }
      $exists = $existingTasks.ContainsKey(($t.path + '|' + $t.name))
      if ($exists -and -not $Replace) { $skipped += $t.name; continue }
      if ($DryRun) { $created += "$($t.name)（预演）"; continue }
      try {
        if ($exists) { Unregister-ScheduledTask -TaskName $t.name -TaskPath $t.path -Confirm:$false }
        Register-ScheduledTask -Xml $t.xml -TaskName $t.name -TaskPath $t.path -User $env:USERNAME -Force | Out-Null
        $created += $t.name
      } catch { $failed += "$($t.name)（$($_.Exception.Message)）" }
    }
    $res.sections.tasks = [ordered]@{ created = $created; skipped = $skipped; failed = $failed }
  }

  if (Has 'drives' -and $d.sections.drives) {
    $okD = @(); $failD = @()
    foreach ($m in @($d.sections.drives)) {
      if (-not $m.letter -or -not $m.remote) { continue }
      if ($DryRun) { $okD += "$($m.letter): -> $($m.remote)（预演）"; continue }
      $args = @($m.remote, "/persistent:yes")
      if ($m.user) { $args += "/user:$($m.user)" }
      $o = (net use "$($m.letter):" @args 2>&1) -join ' '
      if ($LASTEXITCODE -eq 0) { $okD += "$($m.letter): -> $($m.remote)" } else { $failD += "$($m.letter):（$((($o -replace '\s+', ' ').Trim()))）" }
    }
    $res.sections.drives = [ordered]@{ created = $okD; failed = $failD }
  }

  if (Has 'printers' -and $d.sections.printers) {
    $okP = @(); $skipP = @(); $failP = @()
    $existingPrinters = @{}
    Get-Printer -ErrorAction SilentlyContinue | ForEach-Object { $existingPrinters[$_.Name] = $true }
    foreach ($p in @($d.sections.printers)) {
      if (-not $p.name) { continue }
      if ($existingPrinters.ContainsKey($p.name)) { $skipP += $p.name; continue }
      if ($DryRun) { $okP += "$($p.name)（预演）"; continue }
      try {
        Add-Printer -Name $p.name -DriverName $p.driver -PortName $p.port -ErrorAction Stop
        $okP += $p.name
      } catch { $failP += "$($p.name)（$($_.Exception.Message)）" }
    }
    $res.sections.printers = [ordered]@{ created = $okP; skipped = $skipP; failed = $failP }
  }

  if (Has 'firewall' -and $d.sections.firewall) {
    $okF = @(); $skipF = @(); $failF = @()
    $existingRules = @{}
    Get-NetFirewallRule -ErrorAction SilentlyContinue | ForEach-Object { $existingRules[$_.DisplayName] = $true }
    foreach ($r in @($d.sections.firewall)) {
      if (-not $r.name) { continue }
      if ($existingRules.ContainsKey($r.name)) { $skipF += $r.name; continue }
      if ($DryRun) { $okF += "$($r.name)（预演）"; continue }
      try {
        $p = @{ DisplayName = $r.name; Direction = 'Inbound'; Action = $r.action; Profile = $r.profile; Enabled = $r.enabled }
        if ($r.port -and $r.port -ne 'Any') { $p.LocalPort = $r.port; $p.Protocol = $r.proto }
        New-NetFirewallRule @p | Out-Null
        $okF += $r.name
      } catch { $failF += "$($r.name)（$($_.Exception.Message)）" }
    }
    $res.sections.firewall = [ordered]@{ created = $okF; skipped = $skipF; failed = $failF }
  }

  if (Has 'hosts' -and $null -ne $d.sections.hosts) {
    if ($DryRun) { $res.sections.hosts = [ordered]@{ note = '预演：将覆盖 hosts' } }
    else {
      $f = Join-Path $env:SystemRoot 'System32\drivers\etc\hosts'
      Copy-Item $f "$f.bak-safe-center" -Force
      [System.IO.File]::WriteAllText($f, [string]$d.sections.hosts, (New-Object System.Text.UTF8Encoding($false)))
      $res.sections.hosts = [ordered]@{ note = '已写入（备份 hosts.bak-safe-center）' }
    }
  }

  if (Has 'power' -and $d.sections.power) {
    if ($DryRun) { $res.sections.power = [ordered]@{ note = "预演：$($d.sections.power)" } }
    else { powercfg /setactive $d.sections.power | Out-Null; $res.sections.power = [ordered]@{ note = "已切换 $($d.sections.power)" } }
  }

  if (Has 'shell' -and $d.sections.shell) {
    $okS = @(); $failS = @()
    foreach ($a in @($d.sections.shell.appPaths)) {
      if (-not $a.key) { continue }
      try {
        $k = if ($a.hive -eq 'HKLM') { "HKLM:\Software\Microsoft\Windows\CurrentVersion\App Paths\$($a.key)" } else { "HKCU:\Software\Microsoft\Windows\CurrentVersion\App Paths\$($a.key)" }
        if (-not (Test-Path $k)) { if (-not $DryRun) { New-Item -Path $k -Force | Out-Null } }
        if (-not $DryRun) { Set-ItemProperty -Path $k -Name '(default)' -Value $a.value }
        $okS += "App Paths: $($a.key)"
      } catch { $failS += "App Paths: $($a.key)" }
    }
    foreach ($r in @($d.sections.shell.run)) {
      if (-not $r.name) { continue }
      try {
        $k = if ($r.hive -eq 'HKLM') { 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Run' } else { 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' }
        if (-not $DryRun) { Set-ItemProperty -Path $k -Name $r.name -Value $r.value }
        $okS += "Run: $($r.name)"
      } catch { $failS += "Run: $($r.name)" }
    }
    $res.sections.shell = [ordered]@{ created = $okS; failed = $failS }
  }

  $res.ok = (@($res.sections.Values | ForEach-Object { $_.failed } | Where-Object { $_ }).Count -eq 0)
  $res | ConvertTo-Json -Depth 6 -Compress | Out-File -FilePath $Out -Encoding utf8
}

try {
  switch ($Mode) {
    'export' {
      $data = [ordered]@{ version = 1; exportedAt = (Get-Date).ToString('o'); computer = $env:COMPUTERNAME; os = [string](Get-CimInstance Win32_OperatingSystem).Caption; sections = [ordered]@{} }
      if (Has 'tasks') { $data.sections.tasks = Get-Tasks }
      if (Has 'drives') { $data.sections.drives = Get-Drives }
      if (Has 'printers') { $data.sections.printers = Get-Printers }
      if (Has 'firewall') { $data.sections.firewall = Get-Firewall }
      if (Has 'hosts') { $data.sections.hosts = Get-Hosts }
      if (Has 'power') { $data.sections.power = Get-Power }
      if (Has 'shell') { $data.sections.shell = Get-Shell }
      if (Has 'software') { $data.sections.software = Get-Software }
      if (Has 'network') { $data.sections.network = Get-NetworkCfg }
      $data | ConvertTo-Json -Depth 8 -Compress | Out-File -FilePath $Out -Encoding utf8
    }
    'import' { Do-Import }
    default { throw "未知模式 $Mode" }
  }
} catch {
  [ordered]@{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress | Out-File -FilePath $Out -Encoding utf8
}
