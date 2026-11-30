param(
  [Parameter(Mandatory = $true)][string]$Version,
  [string]$Target = 'D:\Program Files\安全卫士',
  [ValidateSet('nsis', 'msi')][string]$Format = 'nsis'
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$installer = if ($Format -eq 'msi') { Join-Path $root ("dist-installer\安全卫士-" + $Version + "-安装包.msi") } else { Join-Path $root ("dist-installer\安全卫士-" + $Version + "-安装包.exe") }
$portable = Join-Path $root ("dist\安全卫士-" + $Version + "-win32-x64")

Write-Host "== 部署安装版 $Version -> $Target =="

# 关掉正在运行的实例，避免安装/覆盖失败
Get-Process -Name 安全卫士 -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Get-Process -Name electron -ErrorAction SilentlyContinue |
  Where-Object { $_.Path -like '*安全卫士*' } | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 2

$installed = $false
if (Test-Path $installer) {
  Write-Host "  静默安装：$installer"
  try {
    if ($Format -eq 'msi') {
      $p = Start-Process -FilePath 'msiexec.exe' -ArgumentList ('/i "' + $installer + '" /qn INSTALLDIR="' + $Target + '"') -Wait -PassThru -ErrorAction Stop
    } else {
      $p = Start-Process -FilePath $installer -ArgumentList "/S /D=$Target" -Wait -PassThru -ErrorAction Stop
    }
    Start-Sleep -Seconds 2
    if (Test-Path (Join-Path $Target '安全卫士.exe')) { $installed = $true }
  } catch {
    Write-Host "  安装器执行失败：$($_.Exception.Message)" -ForegroundColor Yellow
  }
}

if (-not $installed) {
  Write-Host "  回退：直接铺开便携版到目标目录" -ForegroundColor Yellow
  if (-not (Test-Path $portable)) { throw "找不到便携版目录：$portable" }
  New-Item -ItemType Directory -Path $Target -Force | Out-Null
  robocopy $portable $Target /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "复制失败（robocopy exit $LASTEXITCODE）" }
}

$exe = Join-Path $Target '安全卫士.exe'
if (-not (Test-Path $exe)) { throw "部署后找不到 $exe" }
$ver = (Get-Item $exe).VersionInfo.ProductVersion

# 快捷方式指向安装目录
$ws = New-Object -ComObject WScript.Shell
$desktop = [Environment]::GetFolderPath('Desktop')
$startMenu = Join-Path ([Environment]::GetFolderPath('Programs')) '安全卫士.lnk'
foreach ($lnk in @((Join-Path $desktop '安全卫士.lnk'), $startMenu)) {
  $s = $ws.CreateShortcut($lnk)
  $s.TargetPath = $exe
  $s.WorkingDirectory = $Target
  $s.IconLocation = $exe
  $s.Description = '安全卫士'
  $s.Save()
}

Write-Host "  已安装：$exe（版本 $ver）"
Write-Host "  快捷方式：桌面 / 开始菜单"

Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
Start-Process -FilePath $exe | Out-Null
Start-Sleep -Seconds 5
$proc = @(Get-Process -Name 安全卫士 -ErrorAction SilentlyContinue)
Write-Host ("  运行进程：{0}" -f $proc.Count)
if ($proc.Count -eq 0) { throw '启动失败，没有进程' }
