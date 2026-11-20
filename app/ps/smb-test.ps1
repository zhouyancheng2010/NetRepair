param([string]$Json, [string]$Out)
$ErrorActionPreference = 'SilentlyContinue'

$req = Get-Content -LiteralPath $Json -Raw -Encoding UTF8 | ConvertFrom-Json
$target = ([string]$req.target).Trim()
$user = [string]$req.user
$pass = [string]$req.password

$steps = New-Object System.Collections.ArrayList
function Add-Step($name, $ok, $detail, $hint) {
  [void]$steps.Add([ordered]@{ name = $name; ok = [bool]$ok; detail = [string]$detail; hint = [string]$hint })
}

# 规范化：\\host\share 或 host\share
$t = $target -replace '^\\\\', ''
if (-not $t) { $t = '' }
$parts = @($t -split '\\')
$hostName = if ($parts.Count -ge 1) { $parts[0] } else { '' }
$shareName = if ($parts.Count -ge 2) { $parts[1] } else { '' }
$unc = if ($hostName -and $shareName) { "\\$hostName\$shareName" } elseif ($hostName) { "\\$hostName" } else { '' }

# 错误码翻译
function Explain([int]$code) {
  switch ($code) {
    5    { '拒绝访问：账号没权限，或共享/NTFS 权限未包含该账号' }
    53   { '找不到网络路径：445 被防火墙拦、共享服务未运行，或主机名解析错误' }
    67   { '找不到网络名：共享名写错（隐藏共享必须以 $ 结尾）' }
    86   { '密码不正确' }
    1219 { '同一服务器已有不同凭据的连接，先断开旧连接' }
    1326 { '用户名或密码不正确' }
    1331 { '账户已被禁用' }
    1385 { '该账号没有被授予“从网络访问此计算机”的权限' }
    1909 { '账户已锁定' }
    64   { '网络名不再可用：对端断开或网络中断' }
    default { "错误码 $code" }
  }
}

# 1) 主机名解析
$ips = @()
if ($hostName) {
  try { $ips = @([System.Net.Dns]::GetHostAddresses($hostName) | ForEach-Object { $_.IPAddressToString }) } catch { }
}
if ($ips.Count -gt 0) {
  Add-Step '主机名解析' $true ($hostName + ' -> ' + ($ips -join ', ')) ''
} elseif ($hostName -match '^\d+\.\d+\.\d+\.\d+$') {
  Add-Step '主机名解析' $true ($hostName + ' 是 IP，无需解析') ''
} else {
  Add-Step '主机名解析' $false ('无法解析 ' + $hostName) '改用 IP 试试，或检查 DNS/NetBIOS 名称'
}

# 2) TCP 445
$tcpOk = $false
if ($hostName) {
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $iar = $client.BeginConnect($hostName, 445, $null, $null)
    if ($iar.AsyncWaitHandle.WaitOne(2500)) { $client.EndConnect($iar); $tcpOk = $true }
  } catch { $tcpOk = $false }
  finally { $client.Close() }
}
Add-Step 'TCP 445 连通' $tcpOk ($(if ($tcpOk) { '可连接' } else { '连接失败或超时' })) $(if ($tcpOk) { '' } else { '检查对端防火墙/安全软件是否拦 445，以及共享服务是否运行' })

# 3) 当前凭据访问
$curOk = $false; $curErr = 0
if ($unc) {
  try {
    $curOk = Test-Path -LiteralPath $unc -ErrorAction Stop
  } catch {
    $curErr = $_.Exception.InnerException.NativeErrorCode
    if (-not $curErr) { $curErr = $_.Exception.HResult -band 0xFFFF }
  }
}
Add-Step '当前账号访问' $curOk ($(if ($curOk) { $unc + ' 可访问' } else { '不可访问（' + (Explain ([int]$curErr)) + '）' })) $(if ($curOk) { '' } else { '如果输入了账号密码，看下一项结果' })

# 4) 指定账号访问（临时映射，测完删除）
$authOk = $null; $authDetail = ''
if ($user -and $unc -and -not $curOk) {
  $netOut = (net use $unc /user:$user $pass 2>&1) -join ' '
  $code = $LASTEXITCODE
  if ($code -eq 0) {
    $authOk = Test-Path -LiteralPath $unc
    $authDetail = if ($authOk) { "使用 $user 可访问" } else { "连接成功但共享不可读（权限不足）" }
  } else {
    $authOk = $false
    $authDetail = ($netOut -replace '\s+', ' ').Trim()
  }
  net use $unc /delete /y 2>&1 | Out-Null
  Add-Step '指定账号访问' ([bool]$authOk) $authDetail $(if ($authOk) { '' } else { '确认账号在共享权限与 NTFS 权限里，且密码正确' })
}

# 5) 共享名检查
if ($shareName) {
  $hidden = $shareName.EndsWith('$')
  Add-Step '共享名格式' $true ($(if ($hidden) { '隐藏共享（$ 结尾），访问路径必须带 $' } else { '普通共享' })) $(if ($hidden) { '例：\\' + $hostName + '\' + $shareName } else { '' })
}

# 6) 当前 SMB 协商版本（若已连接）
$dialect = ''
$conn = Get-SmbConnection -ServerName $hostName -ErrorAction SilentlyContinue | Select-Object -First 1
if ($conn) { $dialect = [string]$conn.Dialect }
Add-Step 'SMB 协商' ([bool]$dialect) ($(if ($dialect) { '已连接，协议版本 ' + $dialect } else { '当前没有已建立的连接' })) ''

$okAll = (@($steps | Where-Object { -not $_.ok }).Count -eq 0)
[ordered]@{ ok = $okAll; target = $target; unc = $unc; host = $hostName; share = $shareName; steps = @($steps) } |
  ConvertTo-Json -Depth 5 -Compress | Out-File -FilePath $Out -Encoding utf8
