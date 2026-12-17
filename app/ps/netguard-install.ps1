param([string]$Out = '', [string]$AppPath = '')
$ErrorActionPreference = 'Continue'
$taskName = 'SafeCenter-NetGuard'
# 计划任务以 Highest 运行，脚本必须放在"只有管理员能写"的目录里。
# 旧实现放 %APPDATA%（当前用户可写）→ 用户态进程改脚本即可拿到管理员权限（UAC 绕过）。
$base = Join-Path $env:ProgramData 'safe-center'
if (-not (Test-Path $base)) { New-Item -ItemType Directory -Path $base -Force | Out-Null }
$script = Join-Path $base 'netguard.ps1'

# 内联写入看护脚本（runPS 会把脚本文本内联执行，不能用 PSScriptRoot 复制）
$content = @'
param([string]$Out = "")
#__GUARD__
$ErrorActionPreference = "Continue"
$log = Join-Path $env:APPDATA "safe-center\netguard.log"
$dir = Split-Path $log -Parent
if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
$fixed = @()
try {
  $bad = @(Get-NetAdapter -Physical -ErrorAction SilentlyContinue | Where-Object { $_.AdminStatus -eq "Down" })
  foreach ($a in $bad) {
    try {
      Enable-NetAdapter -Name $a.Name -Confirm:$false -ErrorAction Stop
      $fixed += $a.Name
      ("{0} enabled {1}" -f (Get-Date -Format s), $a.Name) | Add-Content -Path $log -Encoding UTF8
    } catch {
      ("{0} failed {1}: {2}" -f (Get-Date -Format s), $a.Name, $_.Exception.Message) | Add-Content -Path $log -Encoding UTF8
    }
  }
} catch {
  ("{0} guard error: {1}" -f (Get-Date -Format s), $_.Exception.Message) | Add-Content -Path $log -Encoding UTF8
}
@{ ok = $true; fixed = $fixed; checked = (Get-Date -Format s) } | ConvertTo-Json
'@
# 宿主程序被卸载时自清理（MSI 卸载不会执行 NSIS 的 customUnInstall，任务会留下来）。
$guard = @'

$ap = Join-Path $env:ProgramData 'safe-center\app.path'
$appOk = $false
if (Test-Path -LiteralPath $ap) {
  $p = (Get-Content -LiteralPath $ap -Raw -Encoding UTF8 -ErrorAction SilentlyContinue)
  if ($p) { $p = $p.Trim() }
  if ($p -and (Test-Path -LiteralPath $p)) { $appOk = $true }
}
if (-not $appOk) {
  Unregister-ScheduledTask -TaskName 'SafeCenter-NetGuard' -Confirm:$false -ErrorAction SilentlyContinue
  Remove-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name '安全卫士' -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath (Join-Path $env:ProgramData 'safe-center') -Recurse -Force -ErrorAction SilentlyContinue
  exit 0
}
'@
$content = $content.Replace('#__GUARD__', $guard)
$content | Out-File -FilePath $script -Encoding utf8
if ($AppPath) { $AppPath | Out-File -FilePath (Join-Path $base 'app.path') -Encoding utf8 }

# 用 wscript.exe 启动：wscript 是 GUI 子系统程序，调度 5 分钟一次的 powershell.exe 时
# 不会闪一个黑色控制台窗口（powershell -WindowStyle Hidden 仍会先创建窗口再隐藏）。
$vbs = Join-Path $base 'netguard.vbs'
$vbsContent = 'CreateObject("WScript.Shell").Run "powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File ""' + $script + '""", 0, False'
$vbsContent | Out-File -FilePath $vbs -Encoding ascii

# 收紧 ACL：SYSTEM + Administrators 完全控制，去掉继承（其它账户无访问）
try {
  icacls $base /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
} catch { }

$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('//B //Nologo "' + $vbs + '"')
$t1 = New-ScheduledTaskTrigger -AtLogOn
$t2 = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
try {
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger @($t1, $t2) -RunLevel Highest -Description '安全卫士：网卡被禁用时自动恢复' -Force | Out-Null
  $ok = $true
  $err = ''
} catch {
  $ok = $false
  $err = $_.Exception.Message
}
$json = @{ ok = $ok; task = $taskName; script = $script; error = $err } | ConvertTo-Json
if ($Out) { $json | Out-File -FilePath $Out -Encoding utf8 } else { $json }
