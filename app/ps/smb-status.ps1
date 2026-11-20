param([string]$Out)
$ErrorActionPreference = 'SilentlyContinue'
$o = [ordered]@{}
$o.computer = $env:COMPUTERNAME
$o.user = "$env:USERDOMAIN\$env:USERNAME"
$o.isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

# 服务（RPC，较快）
$o.services = @(Get-Service LanmanServer, LanmanWorkstation, FDResPub | ForEach-Object {
  [ordered]@{ name = $_.Name; status = [string]$_.Status; start = [string]$_.StartType }
})

# SMB 服务端参数：读注册表，比 Get-SmbServerConfiguration 快得多
$p = Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Services\LanmanServer\Parameters'
$smb1 = if ($null -ne $p.SMB1) { [int]$p.SMB1 } else { 1 }
$o.server = [ordered]@{
  smb1              = [bool]$smb1
  smb2              = $true
  signing           = [bool]$p.RequireSecuritySignature
  encrypt           = [bool]$p.EncryptData
  rejectUnencrypted = [bool]$p.RejectUnencryptedAccess
}

$o.shares = @(Get-SmbShare | ForEach-Object {
  $a = @(Get-SmbShareAccess -Name $_.Name | ForEach-Object { [ordered]@{ account = $_.AccountName; right = [string]$_.AccessRight } })
  [ordered]@{ name = $_.Name; path = $_.Path; desc = $_.Description; hidden = ($_.Name -like '*$'); users = $_.CurrentUsers; access = $a }
})
$o.sessions = @(Get-SmbSession | ForEach-Object {
  [ordered]@{ client = $_.ClientComputerName; user = $_.ClientUserName; ip = $_.ClientIPAddress; opens = $_.NumOpens; secs = $_.SecondsExists }
})
$o.openFiles = @(Get-SmbOpenFile | ForEach-Object {
  [ordered]@{ id = $_.FileId; path = $_.Path; user = $_.ClientUserName; client = $_.ClientComputerName }
})

# 防火墙：定向查询，避免枚举全部入站规则
$o.blockRules = @(Get-NetFirewallRule -DisplayName 'SafeCenter-Block-SMB445' | ForEach-Object {
  [ordered]@{ name = $_.DisplayName; enabled = [bool]$_.Enabled; profile = [string]$_.Profile; action = [string]$_.Action }
})
$allow = @()
foreach ($dn in @('文件和打印机共享(SMB-In)', 'File and Printer Sharing (SMB-In)')) {
  $allow += @(Get-NetFirewallRule -DisplayName $dn | ForEach-Object {
    [ordered]@{ name = $_.DisplayName; enabled = [bool]$_.Enabled; profile = [string]$_.Profile }
  })
}
$o.allowRules = $allow

# Guest 状态用 ADSI（比 Get-LocalUser 快）
$guest = [ADSI]"WinNT://$env:COMPUTERNAME/Guest"
$o.guestEnabled = (([int]$guest.UserFlags.Value) -band 0x2) -eq 0
$o.smb1Driver = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Services\mrxsmb10' -Name Start).Start

# 445 监听：.NET 取监听表（毫秒级）
$o.port445 = @([System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object { $_.Port -eq 445 }).Count

# 网络位置（唯一较慢的 CIM 查询，约 2-3s）
$o.networks = @(Get-NetConnectionProfile | ForEach-Object { [ordered]@{ name = $_.Name; category = [string]$_.NetworkCategory } })

$o | ConvertTo-Json -Depth 7 -Compress | Out-File -FilePath $Out -Encoding utf8
