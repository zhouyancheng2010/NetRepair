param(
  [Parameter(Mandatory = $true)][string]$Version,
  [string]$Subject = '安全卫士 (SafeCenter)',
  [string]$PortableDir = '',
  [string]$InstallerDir = '',
  [switch]$Quiet
)
# 给已构建好的产物补签名（自签名证书，构建机本地可信）。
# 用法：.\tools\signing\sign-artifacts.ps1 -Version 2.4.109
# 说明：electron-builder 打包时若设置了 CSC_NAME 会自己签主 exe 与安装包；
#       本脚本负责它覆盖不到的托盘 stub / 后端 exe，并对全部产物做一次校验（幂等）。
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
if (-not $PortableDir) { $PortableDir = Join-Path $root ("dist\安全卫士-{0}-win32-x64" -f $Version) }
if (-not $InstallerDir) { $InstallerDir = Join-Path $root 'dist-installer' }

function Write-Log([string]$msg) { if (-not $Quiet) { Write-Host $msg } }

# ---- 找证书（当前用户优先，其次本机）----
$cert = @(
  Get-ChildItem 'Cert:\CurrentUser\My' -CodeSigningCert -ErrorAction SilentlyContinue
  Get-ChildItem 'Cert:\LocalMachine\My' -CodeSigningCert -ErrorAction SilentlyContinue
) | Where-Object { $_.Subject -like "*$Subject*" -and $_.HasPrivateKey } | Select-Object -First 1
if (-not $cert) {
  # 没有证书不算错误：未签名构建仍然可用（只是安装时提示未知发布者）
  Write-Log "  跳过代码签名：未找到主题包含 `"$Subject`" 的代码签名证书"
  return
}

# ---- 找 signtool ----
$signtool = $null
foreach ($p in @(
    'C:\Program Files (x86)\Windows Kits\10\bin\10.0.26100.0\x64\signtool.exe',
    'C:\Program Files (x86)\Windows Kits\10\bin\10.0.26100.0\signtool.exe',
    'C:\Program Files (x86)\Windows Kits\10\App Certification Kit\signtool.exe'
  )) {
  if (Test-Path -LiteralPath $p) { $signtool = $p; break }
}
if (-not $signtool) {
  $found = Get-ChildItem 'C:\Program Files (x86)\Windows Kits\10\bin' -Recurse -Filter 'signtool.exe' -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -match '\\x64\\' } | Select-Object -First 1
  if ($found) { $signtool = $found.FullName }
}
if (-not $signtool) { throw '未找到 signtool.exe（需要 Windows SDK / App Certification Kit）' }

function Get-SignedThumbprint([string]$file) {
  try {
    $sig = Get-AuthenticodeSignature -LiteralPath $file
    if ($sig -and $sig.SignerCertificate) { return $sig.SignerCertificate.Thumbprint }
  } catch { }
  return ''
}

function Sign-One([string]$file) {
  if (-not (Test-Path -LiteralPath $file)) { return }
  if ((Get-SignedThumbprint $file) -eq $cert.Thumbprint) {
    Write-Log ("  已签名，跳过：{0}" -f (Split-Path -Leaf $file))
    return
  }
  $name = Split-Path -Leaf $file
  Write-Log ("  签名 {0} ..." -f $name)
  & $signtool sign /sha1 $cert.Thumbprint /fd sha256 /tr http://timestamp.digicert.com /td sha256 $file 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0) {
    # 离线 / 时间戳服务不可达：退回不带时间戳的签名（仍是有效 Authenticode 签名）
    Write-Log ("    时间戳服务不可用，改签不带时间戳：{0}" -f $name)
    & $signtool sign /sha1 $cert.Thumbprint /fd sha256 $file 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "签名失败：$file" }
  }
}

function Assert-Signed([string]$file) {
  if (-not (Test-Path -LiteralPath $file)) { return }
  $tp = Get-SignedThumbprint $file
  if ($tp -ne $cert.Thumbprint) {
    throw ("签名校验失败（未签名或不是本证书）：{0}" -f $file)
  }
}

# ---- 便携版：主程序 / 托盘 stub / 后端 ----
$portableFiles = @(
  (Join-Path $PortableDir '安全卫士.exe'),
  (Join-Path $PortableDir '安全卫士托盘.exe'),
  (Join-Path $PortableDir 'resources\core\NetRepair.exe')
)
foreach ($f in $portableFiles) { Sign-One $f }

# ---- 安装包：exe / msi（若 electron-builder 已签则跳过）----
$installers = @(
  (Join-Path $InstallerDir ("安全卫士-{0}-安装包.exe" -f $Version)),
  (Join-Path $InstallerDir ("安全卫士-{0}-安装包.msi" -f $Version))
)
foreach ($f in $installers) { Sign-One $f }

# ---- 全量校验 ----
$bad = @()
foreach ($f in ($portableFiles + $installers)) {
  if (-not (Test-Path -LiteralPath $f)) { continue }
  try { Assert-Signed $f } catch { $bad += $f }
}
if ($bad.Count -gt 0) { throw ("以下产物签名校验失败：`n  " + ($bad -join "`n  ")) }

Write-Log ""
Write-Log ("  代码签名完成：证书 {0}" -f $cert.Subject)
Write-Log ("  指纹 {0}  有效期至 {1:yyyy-MM-dd}" -f $cert.Thumbprint, $cert.NotAfter)
Write-Log ("  已签名 {0} 个文件" -f (@($portableFiles + $installers | Where-Object { Test-Path -LiteralPath $_ })).Count)
