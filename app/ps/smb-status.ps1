param([string]$Out)
# 共享状态采集：每个可选步骤单独 try/catch，失败时把字段设为 $null（前端显示"未知"），
# 不再用 0/false 冒充"查询失败"，避免安全页把查不到的情况报成"不安全"。
$ErrorActionPreference = 'Stop'
$o = [ordered]@{}
$warnings = New-Object System.Collections.ArrayList

function Try-Step([string]$name, [scriptblock]$body, $fallback = $null) {
  try { return (& $body) }
  catch {
    [void]$warnings.Add("$name 查询失败：$($_.Exception.Message)")
    return $fallback
  }
}

$o.ok = $true
$o.computer = $env:COMPUTERNAME
$o.user = "$env:USERDOMAIN\$env:USERNAME"
$o.isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

# 服务（RPC，较快）
$o.services = Try-Step 'services' {
  @(Get-Service LanmanServer, LanmanWorkstation, FDResPub -ErrorAction Stop | ForEach-Object {
      [ordered]@{ name = $_.Name; status = [string]$_.Status; start = [string]$_.StartType }
    })
} @()

# SMB 服务端参数：缺失/读取失败 → $null（不再默认 smb1=1）
$params = Try-Step 'server-params' { Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Services\LanmanServer\Parameters' -ErrorAction Stop } $null
$smb1Value = $null
if ($null -ne $params -and $null -ne $params.SMB1) { $smb1Value = [bool]([int]$params.SMB1) }
$o.server = [ordered]@{
  smb1              = $smb1Value
  smb2              = $true
  signing           = if ($params -and $null -ne $params.RequireSecuritySignature) { [bool]$params.RequireSecuritySignature } else { $null }
  encrypt           = if ($params -and $null -ne $params.EncryptData) { [bool]$params.EncryptData } else { $null }
  rejectUnencrypted = if ($params -and $null -ne $params.RejectUnencryptedAccess) { [bool]$params.RejectUnencryptedAccess } else { $null }
}

$o.shares = Try-Step 'shares' {
  @(Get-SmbShare -ErrorAction Stop | ForEach-Object {
      $a = @()
      try { $a = @(Get-SmbShareAccess -Name $_.Name -ErrorAction Stop | ForEach-Object { [ordered]@{ account = $_.AccountName; right = [string]$_.AccessRight } }) } catch { }
      [ordered]@{ name = $_.Name; path = $_.Path; desc = $_.Description; hidden = ($_.Name -like '*$'); users = $_.CurrentUsers; access = $a }
    })
} $null
$o.sessions = Try-Step 'sessions' {
  @(Get-SmbSession -ErrorAction Stop | ForEach-Object {
      [ordered]@{ client = $_.ClientComputerName; user = $_.ClientUserName; ip = $_.ClientIPAddress; opens = $_.NumOpens; secs = $_.SecondsExists }
    })
} $null
$o.openFiles = Try-Step 'openFiles' {
  @(Get-SmbOpenFile -ErrorAction Stop | ForEach-Object {
      [ordered]@{ id = $_.FileId; path = $_.Path; user = $_.ClientUserName; client = $_.ClientComputerName }
    })
} $null

# 防火墙：定向查询，避免枚举全部入站规则。
# 注意：规则不存在时 Get-NetFirewallRule 会抛"找不到对象"，那是"没有规则"= 空数组，不是查询失败；
# 只有 cmdlet 本身不可用（模块缺失）才算未知 → 用 -ErrorAction Ignore + $null 判断。
$o.blockRules = Try-Step 'blockRules' {
  @(Get-NetFirewallRule -DisplayName 'SafeCenter-Block-SMB445' -ErrorAction Ignore | ForEach-Object {
      [ordered]@{ name = $_.DisplayName; enabled = [bool]$_.Enabled; profile = [string]$_.Profile; action = [string]$_.Action }
    })
} $null
$o.allowRules = Try-Step 'allowRules' {
  $allow = @()
  foreach ($dn in @('文件和打印机共享(SMB-In)', 'File and Printer Sharing (SMB-In)')) {
    $allow += @(Get-NetFirewallRule -DisplayName $dn -ErrorAction Ignore | ForEach-Object {
        [ordered]@{ name = $_.DisplayName; enabled = [bool]$_.Enabled; profile = [string]$_.Profile }
      })
  }
  $allow
} $null

# Guest 状态（ADSI 失败 → $null，不能当成"已禁用"）
$o.guestEnabled = Try-Step 'guest' {
  $guest = [ADSI]"WinNT://$env:COMPUTERNAME/Guest"
  (([int]$guest.UserFlags.Value) -band 0x2) -eq 0
} $null

# SMB1 客户端驱动（服务不存在 → $null）
$o.smb1Driver = Try-Step 'smb1Driver' {
  (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Services\mrxsmb10' -Name Start -ErrorAction Stop).Start
} $null

# 445 监听：.NET 取监听表（毫秒级）
$o.port445 = Try-Step 'port445' {
  @([System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object { $_.Port -eq 445 }).Count
} $null

# 网络位置（唯一较慢的 CIM 查询，约 2-3s）
$o.networks = Try-Step 'networks' {
  @(Get-NetConnectionProfile -ErrorAction Stop | ForEach-Object { [ordered]@{ name = $_.Name; category = [string]$_.NetworkCategory } })
} $null

$o.warnings = @($warnings)
$o | ConvertTo-Json -Depth 7 -Compress | Out-File -FilePath $Out -Encoding utf8
