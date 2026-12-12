param(
  [Parameter(Mandatory = $true)][string]$Version,
  [int]$Port = 9529,
  # 被测程序：默认测刚构建出来的 dist（便携版），不再优先测机器上已安装的旧版本
  [string]$ExePath = ''
)
$ErrorActionPreference = 'Continue'
Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
if (-not $ExePath) {
  $built = Join-Path $root ("dist\安全卫士-{0}-win32-x64\安全卫士.exe" -f $Version)
  $ExePath = if (Test-Path $built) { $built } else { 'D:\Program Files\安全卫士\安全卫士.exe' }
}
$stamp = Get-Date -Format 'yyyyMMdd-HHmm'
$outDir = Join-Path $root "docs\test-reports\$stamp"
New-Item -ItemType Directory -Path $outDir -Force | Out-Null
Write-Host "被测程序: $ExePath"

$summary = [ordered]@{ version = $Version; exePath = $ExePath; time = (Get-Date).ToString('s'); env = @{ os = [Environment]::OSVersion.VersionString; ps = $PSVersionTable.PSVersion.ToString() } }

function Save($name, $obj) { ($obj | ConvertTo-Json -Depth 8) | Out-File -FilePath (Join-Path $outDir $name) -Encoding utf8 }

# ---------- L1 单元 ----------
$l1raw = & node --test 2>&1 | Out-String
$pass = 0; $fail = 0
if ($l1raw -match 'ℹ pass (\d+)') { $pass = [int]$Matches[1] }
if ($l1raw -match 'ℹ fail (\d+)') { $fail = [int]$Matches[1] }
$summary.L1 = @{ pass = $pass; fail = $fail; ok = ($fail -eq 0 -and $pass -gt 0) }
($l1raw -split "`n" | Select-Object -Last 40) -join "`n" | Out-File (Join-Path $outDir 'unit-report.txt') -Encoding utf8

# ---------- L2 脚本契约 ----------
$cases = @(
  @{ name = 'users';          args = @('-Mode', 'status') },
  @{ name = 'startup';        args = @('-Mode', 'status') },
  @{ name = 'printer';        args = @('-Mode', 'status') },
  @{ name = 'smb-status';     args = @() },
  @{ name = 'power';          args = @('-Mode', 'status') },
  @{ name = 'quickaccess';    args = @('-Mode', 'status') }
)
$l2 = @()
foreach ($c in $cases) {
  $file = Join-Path $root ("app\ps\{0}.ps1" -f $c.name)
  $out = Join-Path $env:TEMP ("acc-{0}.json" -f $c.name)
  $sw = [Diagnostics.Stopwatch]::StartNew()
  & powershell -NoProfile -ExecutionPolicy Bypass -File $file @($c.args) -Out $out 2>$null | Out-Null
  $sw.Stop()
  $ok = $false; $err = ''
  try {
    $j = Get-Content $out -Raw -Encoding UTF8 | ConvertFrom-Json
    # 判定：输出必须有内容、不能带 error 字段、不能显式 ok=false。
    # （旧写法 $j.ok -ne $false 会放过 {"error":"..."}；只认 ok=true 又会误杀没有 ok 字段的状态脚本）
    $hasError = ($null -ne $j) -and ($null -ne $j.error) -and ([string]$j.error -ne '')
    $ok = ($null -ne $j) -and (-not $hasError)
    if ($null -ne $j -and $j.ok -eq $false) { $ok = $false }
    if ($hasError) { $err = [string]$j.error }
  } catch { $err = 'JSON 解析失败' }
  $l2 += @{ script = $c.name; ok = $ok; ms = $sw.ElapsedMilliseconds; error = $err }
  Remove-Item $out -Force -ErrorAction SilentlyContinue
}
$summary.L2 = @{ cases = $l2; ok = (@($l2 | Where-Object { -not $_.ok }).Count -eq 0) }
Save 'api-report.json' $summary.L2

# ---------- L3 UI + L5 性能 ----------
Get-Process -Name 安全卫士 -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 2
$exe = $ExePath
if (-not (Test-Path $exe)) { $exe = Join-Path $root ("dist\安全卫士-{0}-win32-x64\安全卫士.exe" -f $Version) }
# 用临时 user-data-dir 启动：验收里的「快速访问镜像」等操作不会写进用户真实配置。
# 每次启动都用全新目录：强杀会留下 Chromium 单实例锁，复用目录会让新实例直接退出（L5 采不到内存/CPU）。
function New-AccUserData {
  $dir = Join-Path $env:TEMP ("nr-acc-ud-" + $Version + "-" + (Get-Date -Format 'HHmmssfff'))
  Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Path $dir -Force | Out-Null
  return $dir
}
# 就绪判定用 TCP 连接：Invoke-WebRequest 会走系统代理/名称解析，本机出现过"curl 能连、IWR 报错"，
# 把 4 秒的启动误测成 10 秒以上。端口能连上就说明浏览器进程已经起来了。
function Test-Port([int]$p) {
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $task = $client.ConnectAsync('127.0.0.1', $p)
    if (-not $task.Wait(400)) { return $false }
    return $client.Connected
  } catch { return $false }
  finally { try { $client.Close() } catch {} }
}
$accUserData = New-AccUserData
$startupLog = Join-Path $accUserData 'startup.log'
$swStart = [Diagnostics.Stopwatch]::StartNew()
$proc = Start-Process -FilePath $exe -ArgumentList "--remote-debugging-port=$Port","--user-data-dir=`"$accUserData`"" -PassThru
$ready = $false
for ($i = 0; $i -lt 24; $i++) {
  Start-Sleep -Milliseconds 250
  if (Test-Port $Port) { $ready = $true; break }
}
$swStart.Stop()
$startupMs = $swStart.ElapsedMilliseconds
$windowMs = -1
for ($k = 0; $k -lt 12; $k++) {
  Start-Sleep -Milliseconds 200
  if (Test-Path $startupLog) {
    $m = Select-String -Path $startupLog -Pattern '^(\d+)\twindow-shown' | Select-Object -First 1
    if ($m) { $windowMs = [int]$m.Matches[0].Groups[1].Value; break }
  }
}

$uiJson = Join-Path $outDir 'ui-report.json'
$uiOk = $false
if ($ready) {
  & node (Join-Path $root 'tools\acceptance\ui-smoke.mjs') $Port $uiJson 2>$null | Out-Null
  try { $ui = Get-Content $uiJson -Raw -Encoding UTF8 | ConvertFrom-Json; $uiOk = [bool]$ui.ok } catch { $uiOk = $false }
}

# 热启动测量（冷启动首次受杀软/asar 冷读影响，单独记录）
$coldWindowMs = $windowMs; $coldStartupMs = $startupMs
# 内存 / 空闲 CPU 先在"冷启动实例"上测：强杀进程偶尔会在内核里短暂挂住（单实例锁不释放），
# 那会导致热启动实例直接退出、内存/CPU 采不到；这里不再依赖热启动成功与否。
$mem = 0; $cpuPct = -1
if ($ready) {
  $p1 = @(Get-Process -Name 安全卫士 -ErrorAction SilentlyContinue)
  if ($p1.Count -gt 0) {
    $mem = [math]::Round((($p1 | Measure-Object WorkingSet64 -Sum).Sum) / 1MB, 1)
    $t1 = ($p1 | ForEach-Object { $_.TotalProcessorTime.TotalMilliseconds } | Measure-Object -Sum).Sum
    Start-Sleep -Seconds 10
    $p2 = @(Get-Process -Name 安全卫士 -ErrorAction SilentlyContinue)
    if ($p2.Count -gt 0) {
      $t2 = ($p2 | ForEach-Object { $_.TotalProcessorTime.TotalMilliseconds } | Measure-Object -Sum).Sum
      $cores = [Environment]::ProcessorCount
      $delta = [math]::Max(0, ($t2 - $t1))
      $cpuPct = [math]::Round(($delta / 10000) / $cores, 2)
    }
  }
}
Get-Process -Name 安全卫士 -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 3
# 热启动只用于测"第二次启动耗时"；失败（单实例锁未释放/进程挂住）不算 L5 失败
$accUserData = New-AccUserData
$startupLog = Join-Path $accUserData 'startup.log'
$swWarm = [Diagnostics.Stopwatch]::StartNew()
$null = Start-Process -FilePath $exe -ArgumentList "--remote-debugging-port=$Port","--user-data-dir=`"$accUserData`"" -PassThru
$warmReady = $false
for ($i = 0; $i -lt 24; $i++) { Start-Sleep -Milliseconds 250; if (Test-Port $Port) { $warmReady = $true; break } }
$swWarm.Stop()
$warmWindowMs = -1
for ($k = 0; $k -lt 12; $k++) {
  Start-Sleep -Milliseconds 200
  if (Test-Path $startupLog) {
    $m2 = Select-String -Path $startupLog -Pattern '^(\d+)\twindow-shown' | Select-Object -First 1
    if ($m2) { $warmWindowMs = [int]$m2.Matches[0].Groups[1].Value; break }
  }
}
Get-Process -Name 安全卫士 -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
if ($warmReady -and $warmWindowMs -ge 0) { $windowMs = $warmWindowMs; $startupMs = $swWarm.ElapsedMilliseconds }

$summary.L3 = @{ ok = $uiOk; startupReady = $ready; report = 'ui-report.json' }
$qaMs = 99999; $powerMs = 99999
try { $uiObj = Get-Content $uiJson -Raw -Encoding UTF8 | ConvertFrom-Json; $qaMs = [int]$uiObj.interact.qaStatusMs; $powerMs = [int]$uiObj.interact.powerStatusMs } catch {}
# L5 口径：windowMs（window-shown，用户真正感知的启动）是硬指标 ≤1000ms；
# startupMs 是"调试端口就绪"，受杀软/CPU 占用影响极大（本机实测 0.3~15s 波动），只作诊断不作判据。
$l5ok = ($ready -and ($windowMs -ge 0) -and $windowMs -le 1000 -and $mem -gt 0 -and $mem -le 1500 -and $cpuPct -ge 0 -and $cpuPct -le 3 -and $qaMs -le 1000 -and $powerMs -le 1000)
$summary.L5 = @{ windowVisibleMs = $windowMs; debugPortReadyMs = $startupMs; coldWindowMs = $coldWindowMs; coldDebugPortReadyMs = $coldStartupMs; memoryMB = $mem; idleCpuPct = $cpuPct; qaStatusMs = $qaMs; powerStatusMs = $powerMs; ok = $l5ok }

# ---------- L6 发布/回滚 ----------
$portable = Join-Path $root ("dist\安全卫士-{0}-win32-x64\安全卫士.exe" -f $Version)
$installer = Join-Path $root ("dist-installer\安全卫士-{0}-安装包.exe" -f $Version)
$installed = 'D:\Program Files\安全卫士\安全卫士.exe'
$vp = if (Test-Path $portable) { (Get-Item $portable).VersionInfo.ProductVersion } else { '' }
$vi = if (Test-Path $installer) { (Get-Item $installer).VersionInfo.ProductVersion } else { '' }
$vn = if (Test-Path $installed) { (Get-Item $installed).VersionInfo.ProductVersion } else { '' }$uninst = Test-Path 'D:\Program Files\安全卫士\Uninstall 安全卫士.exe'
$ws = New-Object -ComObject WScript.Shell
$lnk = $ws.CreateShortcut((Join-Path ([Environment]::GetFolderPath('Desktop')) '安全卫士.lnk'))
$summary.L6 = @{
  portable = $vp; installer = $vi; installed = $vn
  versionsMatch = ((($vp -replace '\.0+$','') -eq $Version) -and (($vi -replace '\.0+$','') -eq $Version) -and (($vn -replace '\.0+$','') -eq $Version))
  uninstaller = $uninst
  shortcut = $lnk.TargetPath
  shortcutOk = ($lnk.TargetPath -eq $installed)
}
$summary.L6.ok = ($summary.L6.versionsMatch -and $uninst -and $summary.L6.shortcutOk)

# ---------- 汇总结论 ----------
$blocking = @()
if (-not $summary.L1.ok) { $blocking += 'L1 单元测试存在失败' }
if (-not $summary.L2.ok) { $blocking += 'L2 脚本契约存在失败' }
if (-not $summary.L3.ok) { $blocking += 'L3 UI 冒烟失败' }
if (-not $summary.L5.ok) { $blocking += 'L5 非功能指标未达标' }
if (-not $summary.L6.ok) { $blocking += 'L6 版本/安装一致性失败' }
$summary.blocking = $blocking
$summary.verdict = if ($blocking.Count -eq 0) { 'PASS' } else { 'FAIL' }
Save 'summary.json' $summary

"==== 验收 $Version ===="
"L1 单元: pass=$pass fail=$fail"
"L2 契约: " + (($l2 | ForEach-Object { "$($_.script)=$($_.ok)" }) -join ', ')
"L3 UI  : ok=$uiOk startup=${startupMs}ms"
"L5 性能: window=${windowMs}ms startup=${startupMs}ms mem=${mem}MB idleCpu=${cpuPct}% qa=${qaMs}ms power=${powerMs}ms ok=$($summary.L5.ok)"
"L6 发布: portable=$vp installer=$vi installed=$vn 一致=$($summary.L6.versionsMatch)"
"报告目录: $outDir"
"结论: $($summary.verdict) $($blocking -join '; ')"
if ($blocking.Count -gt 0) { exit 1 } else { exit 0 }
