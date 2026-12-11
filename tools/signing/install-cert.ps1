param(
  [switch]$Remove,
  [ValidateSet('CurrentUser', 'LocalMachine')][string]$Scope = 'CurrentUser',
  [string]$CerPath = ''
)
# 安装/卸载「安全卫士」自签名代码签名证书。
#
# 作用：把证书放进「受信任的根证书颁发机构」+「受信任的发布者」后，
#       安全卫士的签名才会被 Windows 视为有效，UAC / 属性页显示"安全卫士 (SafeCenter)"
#       而不是"未知发布者"。
#
# 注意：
#   1) 这只对"你信任这个项目"的机器有意义——本质是自签名，全世界默认都不信任它。
#   2) CurrentUser 范围不需要管理员；LocalMachine 范围需要管理员（本机所有用户生效）。
#   3) 想撤销信任：-Remove（会把证书从两个存储里删掉）。
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)   # tools\signing -> 仓库根
if (-not $CerPath) { $CerPath = Join-Path $root 'tools\signing\SafeCenter-CodeSigning.cer' }
if (-not (Test-Path -LiteralPath $CerPath)) { throw "找不到证书文件：$CerPath" }

$cer = (Resolve-Path -LiteralPath $CerPath).Path
$stores = @('Root', 'TrustedPublisher')
$userFlag = if ($Scope -eq 'CurrentUser') { '-user' } else { '' }

if ($Remove) {
  foreach ($s in $stores) {
    & certutil @($userFlag, '-delstore', $s, $cer) 2>&1 | Out-Null
  }
  Write-Host "已从 $Scope 的 根 / 受信任的发布者 中移除证书。" -ForegroundColor Green
  return
}

foreach ($s in $stores) {
  & certutil @($userFlag, '-addstore', '-f', $s, $cer) 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "导入 $s 失败（$Scope）。LocalMachine 范围请用管理员运行。" }
}
Write-Host "证书已导入 $Scope 的：受信任的根证书颁发机构 + 受信任的发布者。" -ForegroundColor Green
Write-Host "验证签名：Get-AuthenticodeSignature 'D:\Program Files\安全卫士\安全卫士.exe' | Format-List"
Write-Host "撤销信任：.\install-cert.ps1 -Remove -Scope $Scope" -ForegroundColor DarkGray
