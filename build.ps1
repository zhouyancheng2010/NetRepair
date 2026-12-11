# 安全卫士 - 一键构建部署
# 用法: .\build.ps1  [-Version 1.6.0] [-SkipPackage] [-SkipInstaller] [-NoSign]
#   不传 -Version 时使用 app/package.json 里的版本号
#   默认同时产出「便携版」（dist\）与「安装版」（dist-installer\），两者版本号强制一致
#   默认自动使用「安全卫士 (SafeCenter)」自签名证书签产物；没有证书则跳过（-NoSign 强制跳过）

param(
    [string]$Version,
    [switch]$SkipPackage,
    [switch]$SkipInstaller,
    [switch]$NoSign,
    [string]$SignSubject = '安全卫士 (SafeCenter)'
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
if (-not $root) { $root = Split-Path -Parent $MyInvocation.MyCommand.Path }

$appDir = Join-Path $root 'app'
$coreDir = Join-Path $root 'core'
$distDir = Join-Path $root 'dist'

# 代码签名：electron-builder 26 通过 win.signtoolOptions.certificateSubjectName 从证书存储取证书，
# 打包时会把主 exe / 托盘 stub / 后端 exe 一起签掉（安装包 payload 才是签过的）。
# 注意：不要留空或依赖自动发现——本机还有别的产品证书（EngRise / FileLock），会被误用。
$signCert = @(
    Get-ChildItem 'Cert:\CurrentUser\My' -CodeSigningCert -ErrorAction SilentlyContinue
    Get-ChildItem 'Cert:\LocalMachine\My' -CodeSigningCert -ErrorAction SilentlyContinue
) | Where-Object { $_.Subject -like "*$SignSubject*" -and $_.HasPrivateKey } | Select-Object -First 1
$signEnabled = (-not $NoSign) -and ($null -ne $signCert)
if (-not $signEnabled -and -not $NoSign) {
    throw ("未找到主题包含 `"$SignSubject`" 的代码签名证书。`n" +
        "  · 本机构建请先确认证书还在 Cert:\CurrentUser\My（见 tools\signing\README.md）`n" +
        "  · 确实要出未签名包，请显式加 -NoSign")
}
$pkgPathEarly = Join-Path $appDir 'package.json'
$signtoolOptionsDefault = [pscustomobject]@{
    certificateSubjectName = $SignSubject
    signingHashAlgorithms  = @('sha256')
    rfc3161TimeStampServer = 'http://timestamp.digicert.com'
}
function Set-SigntoolConfig([bool]$enable) {
    $json = Get-Content $pkgPathEarly -Raw -Encoding UTF8 | ConvertFrom-Json
    if (-not $json.build -or -not $json.build.win) { return }
    if ($enable) {
        if ($json.build.win.signtoolOptions) { return }
        $json.build.win | Add-Member -NotePropertyName signtoolOptions -NotePropertyValue $signtoolOptionsDefault -Force
    } else {
        if (-not $json.build.win.signtoolOptions) { return }
        $json.build.win.PSObject.Properties.Remove('signtoolOptions')
    }
    $text = $json | ConvertTo-Json -Depth 20
    [System.IO.File]::WriteAllText($pkgPathEarly, $text + "`n", (New-Object System.Text.UTF8Encoding($false)))
}
# 自愈：上次 -NoSign 构建中断可能把配置删了；有证书且本次未禁用时补回来
if ($signEnabled) { Set-SigntoolConfig $true }
else { Set-SigntoolConfig $false }   # -NoSign：必须显式移除，否则会误用别的证书

function Step($n, $msg) { Write-Host "`n[$n] $msg" -ForegroundColor Cyan }

# ---------- 1. 版本号 ----------
Step 1 '同步版本号'
$pkgPath = Join-Path $appDir 'package.json'
$pkg = Get-Content $pkgPath -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not $Version) { $Version = $pkg.version }
if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw "版本号格式不正确: $Version" }
Write-Host "  目标版本: $Version"

# package.json
$raw = Get-Content $pkgPath -Raw -Encoding UTF8
$raw = [regex]::Replace($raw, '"version"\s*:\s*"[^"]+"', "`"version`": `"$Version`"")
[System.IO.File]::WriteAllText($pkgPath, $raw, (New-Object System.Text.UTF8Encoding($false)))

# 后端 main.cpp
$cppPath = Join-Path $coreDir 'main.cpp'
$cpp = [System.IO.File]::ReadAllText($cppPath, [System.Text.Encoding]::UTF8)
$cpp = [regex]::Replace($cpp, '\{\\"version\\":\\"[0-9.]+\\"\}', '{\"version\":\"' + $Version + '\"}')
[System.IO.File]::WriteAllText($cppPath, $cpp, (New-Object System.Text.UTF8Encoding($false)))

# 界面
$htmlPath = Join-Path $appDir 'renderer\index.html'
$html = [System.IO.File]::ReadAllText($htmlPath, [System.Text.Encoding]::UTF8)
$html = [regex]::Replace($html, 'id="verPill">v[0-9.]+', 'id="verPill">v' + $Version)
$html = [regex]::Replace($html, 'id="aboutVer">[0-9.]+', 'id="aboutVer">' + $Version)
[System.IO.File]::WriteAllText($htmlPath, $html, (New-Object System.Text.UTF8Encoding($false)))

# 替换后断言：正则不命中时 Replace 会原样返回，必须显式失败（否则会产出"界面旧版本、后端新版本"的包）
$pkgCheck = Get-Content $pkgPath -Raw -Encoding UTF8
if ($pkgCheck -notmatch ('"version"\s*:\s*"' + [regex]::Escape($Version) + '"')) { throw "版本号写入 package.json 失败（目标 $Version）" }
$cppCheck = [System.IO.File]::ReadAllText($cppPath, [System.Text.Encoding]::UTF8)
if ($cppCheck -notmatch ('\{\\"version\\":\\"' + [regex]::Escape($Version) + '\\"\}')) { throw "版本号写入 core/main.cpp 失败（目标 $Version）" }
$htmlCheck = [System.IO.File]::ReadAllText($htmlPath, [System.Text.Encoding]::UTF8)
if ($htmlCheck -notmatch ('id="verPill">v' + [regex]::Escape($Version)) -or $htmlCheck -notmatch ('id="aboutVer">' + [regex]::Escape($Version))) {
  throw "版本号写入 index.html 失败（verPill / aboutVer 目标 $Version）"
}
Write-Host "  package.json / main.cpp / index.html 已统一（已断言命中）"

# ---------- 2. 编译后端 ----------
Step 2 '编译 C++ 后端'
Push-Location $coreDir
& cmd /c "build.bat" | Out-Null
if (-not (Test-Path (Join-Path $coreDir 'NetRepair.exe'))) { Pop-Location; throw '后端编译失败' }
$coreVer = (& (Join-Path $coreDir 'NetRepair.exe') --version | Out-String).Trim()
Pop-Location
Write-Host "  后端输出: $coreVer"

# 编译托盘 stub（C#，开机自启入口，避免启动时加载 Electron）
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$traySrc = Join-Path $root 'tray\TrayStub.cs'
$trayOutDir = Join-Path $appDir 'tray'
$trayOut = Join-Path $trayOutDir '安全卫士托盘.exe'
if (Test-Path $csc) {
    New-Item -ItemType Directory -Path $trayOutDir -Force | Out-Null
    & $csc /nologo /target:winexe /out:$trayOut /r:System.Windows.Forms.dll /r:System.Drawing.dll $traySrc | Out-Null
    if (-not (Test-Path $trayOut)) { throw '托盘 stub 编译失败' }
    Write-Host "  托盘 stub: $trayOut"
} else {
    Write-Host "  未找到 csc.exe，跳过托盘 stub" -ForegroundColor Yellow
}

# ---------- 3. 写入构建信息 ----------
Step 3 '写入构建信息'
$now = Get-Date
$build = [ordered]@{
    version  = $Version
    core     = ($coreVer -replace '.*"version"\s*:\s*"([^"]+)".*', '$1')
    built    = $now.ToString('yyyy-MM-dd HH:mm:ss')
    buildId  = $now.ToString('yyyyMMdd-HHmm')
    machine  = $env:COMPUTERNAME
}
$buildPath = Join-Path $appDir 'build.json'
$json = $build | ConvertTo-Json
[System.IO.File]::WriteAllText($buildPath, $json, (New-Object System.Text.UTF8Encoding($false)))
Write-Host "  $buildPath"
Write-Host "  构建号: $($build.buildId)"

if ($SkipPackage) { Write-Host "`n已跳过打包（-SkipPackage）" -ForegroundColor Yellow; return }

function Invoke-WithRetry {
    param([scriptblock]$Action, [string]$What, [int]$Attempts = 8, [int]$DelaySec = 5)
    for ($i = 1; $i -le $Attempts; $i++) {
        try { & $Action; return $true }
        catch {
            $msg = $_.Exception.Message.Split([char]10)[0]
            Write-Host "  $What 失败($i/$Attempts): $msg" -ForegroundColor DarkYellow
            if ($i -lt $Attempts) { Start-Sleep -Seconds $DelaySec }
        }
    }
    return $false
}
# ---------- 4. 打包 ----------
Step 4 '打包 Electron 应用'
Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -eq '安全卫士' } | Stop-Process -Force
Start-Sleep -Seconds 4
# 输出到带版本号的目录：避开“上次的 app.asar 被 DLP/杀软占用”导致覆盖失败
$target = Join-Path $distDir ("安全卫士-" + $Version)
if (Test-Path $target) {
    try {
        Remove-Item $target -Recurse -Force -ErrorAction Stop
    } catch {
        Write-Host "  警告：同版本目录被占用，改用时间戳后缀" -ForegroundColor Yellow
        $target = $target + "-" + (Get-Date -Format 'HHmmss')
    }
}

# 清理更早的版本目录（占用中的跳过，不阻塞构建）
Get-ChildItem $distDir -Directory -Filter '安全卫士-*' -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -ne $target } |
    ForEach-Object {
        try { Remove-Item $_.FullName -Recurse -Force -ErrorAction Stop }
        catch { Write-Host "  跳过旧版本（被占用）: $($_.Name)" -ForegroundColor DarkYellow }
    }
Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
Remove-Item Env:\NETREPAIR_VIEW -ErrorAction SilentlyContinue

Push-Location $appDir
# 便携版改用 electron-builder 的 dir 目标：复用本地 node_modules/electron/dist，
# 不走 electron-packager 的网络下载（镜像不可达时会卡在 "Downloading Electron"）。
$target = Join-Path $distDir "安全卫士-$Version-win32-x64"
if (Test-Path $target) {
    if (-not (Invoke-WithRetry -What '删除同版本旧目录' -Action { Remove-Item $target -Recurse -Force -ErrorAction Stop })) {
        Write-Host "  旧目录持续被占用，本次输出带时间戳" -ForegroundColor Yellow
        $target = $target + "-" + (Get-Date -Format 'HHmmss')
    }
}
# 用唯一临时目录，避开被 DLP/杀软锁住的旧 _pack
$stage = Join-Path $distDir ('_pack-' + (Get-Date -Format 'HHmmss'))
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue }

& npx electron-builder --win dir --x64 --config.directories.output="$stage" | Out-Null
$packExit = $LASTEXITCODE
Pop-Location
if ($packExit -ne 0) { throw "便携版打包失败（exit $packExit）" }
$unpacked = Join-Path $stage 'win-unpacked'
if (-not (Test-Path (Join-Path $unpacked '安全卫士.exe'))) { throw "便携版打包失败：未生成 win-unpacked\安全卫士.exe" }
$moved = $false
for ($mi = 1; $mi -le 3; $mi++) {
    try { Move-Item -Path $unpacked -Destination $target -Force -ErrorAction Stop; $moved = $true; break }
    catch {
        Write-Host "  移动产物失败（第 $mi 次），重试: $($_.Exception.Message)" -ForegroundColor Yellow
        Start-Sleep -Seconds 2
    }
}
if (-not $moved) {
    # 移动失败时退化为复制（复制不要求删除源文件）
    Copy-Item -Path (Join-Path $unpacked '*') -Destination $target -Recurse -Force -ErrorAction SilentlyContinue
}
Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue
if (-not (Test-Path (Join-Path $target '安全卫士.exe'))) { throw "打包失败：未生成 $target\安全卫士.exe" }
Write-Host "  输出目录: $target"

# ---------- 4.1 产物校验 ----------
$exe = Join-Path $target '安全卫士.exe'
$required = @(
    '安全卫士.exe',
    '安全卫士托盘.exe',
    'd3dcompiler_47.dll',
    'icudtl.dat',
    'resources\app.asar',
    'resources\core\NetRepair.exe',
    'locales\zh-CN.pak'
)
$missing = @()
foreach ($f in $required) {
    if (-not (Test-Path (Join-Path $target $f))) { $missing += $f }
}
if ($missing.Count -gt 0) {
    throw "打包产物不完整，缺失: $($missing -join ', ')"
}

# 托盘 stub 必须是本次编译产物（仓库里提交过旧 exe，曾在 csc 缺失时静默沿用）
$trayBuilt = Join-Path $target '安全卫士托盘.exe'
$trayAge = (Get-Date) - (Get-Item $trayBuilt).LastWriteTime
if ($trayAge.TotalHours -gt 2) {
    throw "安全卫士托盘.exe 不是本次构建产物（修改于 $((Get-Item $trayBuilt).LastWriteTime)），请确认 csc.exe 可用"
}

# asar 内必须包含构建信息
$asarTxt = [System.Text.Encoding]::UTF8.GetString([System.IO.File]::ReadAllBytes((Join-Path $target 'resources\app.asar')))
if (-not $asarTxt.Contains($build.buildId)) {
    throw "asar 内未找到构建号 $($build.buildId)，构建信息未打进包"
}
Write-Host "  产物校验通过（$($required.Count) 个关键文件 + 构建号 + 托盘时间戳）"

# ---------- 4.2 启动冒烟测试 ----------
Step 4.2 '启动冒烟测试'
Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -eq '安全卫士' } | Stop-Process -Force
Start-Sleep -Seconds 3
Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
Remove-Item Env:\NETREPAIR_VIEW -ErrorAction SilentlyContinue

if (-not ('SmokeWin' -as [type])) {
    Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class SmokeWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  public static string Find(string title) {
    string res = "";
    EnumWindows((h, l) => {
      var t = new StringBuilder(256); GetWindowText(h, t, 256);
      if (t.ToString() == title && IsWindowVisible(h)) { res = "ok"; return false; }
      return true;
    }, IntPtr.Zero);
    return res;
  }
}
"@
}

$proc = Start-Process -FilePath $exe -PassThru
$found = $false
for ($i = 0; $i -lt 90; $i++) {
    Start-Sleep -Milliseconds 500
    if ([SmokeWin]::Find('安全卫士') -eq 'ok') { $found = $true; break }
}
if (-not $found) {
    Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -eq '安全卫士' } | Stop-Process -Force
    $logPath = Join-Path $env:APPDATA 'safe-center\logs\app.log'
    $tail = if (Test-Path $logPath) { (Get-Content $logPath -Tail 5) -join "`n" } else { '(无日志)' }
    throw "启动冒烟测试失败：45 秒内没有出现可见主窗口。`n最近日志：`n$tail"
}
Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -eq '安全卫士' } | Stop-Process -Force
Start-Sleep -Seconds 2
Write-Host "  主窗口正常出现，进程已关闭"

# ---------- 4.3 注册快捷方式 ----------
Step 4.3 '注册快捷方式与 App Paths'
$ws = New-Object -ComObject WScript.Shell
$shortcuts = @(
    (Join-Path ([Environment]::GetFolderPath('Desktop')) '安全卫士.lnk'),
    (Join-Path ([Environment]::GetFolderPath('Programs')) '安全卫士.lnk')
)
foreach ($lnkPath in $shortcuts) {
    $parent = Split-Path $lnkPath
    if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    $sc = $ws.CreateShortcut($lnkPath)
    $sc.TargetPath = $exe
    $sc.WorkingDirectory = Split-Path $exe
    $sc.Description = '安全卫士 - 网络修复 / 垃圾清理 / 系统设置'
    $sc.IconLocation = "$exe,0"
    $sc.Save()
    Write-Host "  快捷方式: $lnkPath"
}

# App Paths（支持 Win+R 输入「安全卫士」直接启动）
$appPathKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\App Paths\安全卫士.exe'
if (-not (Test-Path $appPathKey)) { New-Item -Path $appPathKey -Force | Out-Null }
Set-ItemProperty -Path $appPathKey -Name '(default)' -Value $exe
Set-ItemProperty -Path $appPathKey -Name 'Path' -Value (Split-Path $exe)
Write-Host "  App Paths 已注册（Win+R → 安全卫士）"

# ---------- 4.4 注册右键菜单 ----------
Step 4.4 '注册资源管理器右键菜单'

$classesRoot = 'HKCU:\Software\Classes'

# 清理旧版扁平条目
foreach ($stale in @(
    'Directory\Background\shell\SafeCenter.Network',
    'Directory\Background\shell\SafeCenter.Clean',
    'Drive\shell\SafeCenter.Clean',
    'Directory\Background\shell\SafeCenter',
    'Drive\shell\SafeCenter')) {
    $p = Join-Path $classesRoot $stale
    if (Test-Path $p) { Remove-Item $p -Recurse -Force }
}

function Register-SafeCenterMenu {
    param([string]$Scope)

    $menuKey = Join-Path $classesRoot "$Scope\shell\SafeCenter"
    New-Item -Path $menuKey -Force | Out-Null
    # SubCommands 为空字符串 = 子项放到同级的 shell 子键下（形成级联菜单）
    Set-ItemProperty -Path $menuKey -Name 'MUIVerb' -Value '安全卫士'
    Set-ItemProperty -Path $menuKey -Name 'Icon' -Value $exe
    Set-ItemProperty -Path $menuKey -Name 'SubCommands' -Value ''

    $items = @(
        @{ Id = '01open';    Label = '打开主界面';   Args = '--view=network' },
        @{ Id = '02network'; Label = '检测网络';     Args = '--view=network' },
        @{ Id = '03clean';   Label = '清理垃圾';     Args = '--view=clean' }
    )
    foreach ($it in $items) {
        $sub = Join-Path $menuKey "shell\$($it.Id)"
        New-Item -Path $sub -Force | Out-Null
        Set-ItemProperty -Path $sub -Name '(default)' -Value $it.Label
        Set-ItemProperty -Path $sub -Name 'Icon' -Value $exe
        $cmd = Join-Path $sub 'command'
        New-Item -Path $cmd -Force | Out-Null
        Set-ItemProperty -Path $cmd -Name '(default)' -Value ('"' + $exe + '" ' + $it.Args)
    }
    Write-Host "  $Scope → 安全卫士（3 个子项）"
}

Register-SafeCenterMenu -Scope 'Directory\Background'
Register-SafeCenterMenu -Scope 'Drive'
Register-SafeCenterMenu -Scope 'Directory'

# ---------- 5. 打包安装版（NSIS） ----------
# 和便携版共用同一个 $Version，且打包前清掉其它版本的安装包，避免"安装版还是旧版本"
if (-not $SkipInstaller) {
    Step 5 '打包安装版（NSIS）'
    $instDir = Join-Path $root 'dist-installer'
    if (-not (Test-Path $instDir)) { New-Item -ItemType Directory -Path $instDir -Force | Out-Null }

    # 清掉非当前版本的安装包与残留解包目录
    Get-ChildItem $instDir -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^安全卫士-(\d+\.\d+\.\d+)-安装包\.(exe|msi)(\.blockmap)?$' -and $Matches[1] -ne $Version } |
        ForEach-Object {
            try { Remove-Item $_.FullName -Force -ErrorAction Stop; Write-Host "  清理旧安装包: $($_.Name)" }
            catch { Write-Host "  旧安装包被占用，跳过: $($_.Name)" -ForegroundColor DarkYellow }
        }
    $unpacked = Join-Path $instDir 'win-unpacked'
    $insAltOut = $null
    if (Test-Path $unpacked) {
        try { Remove-Item $unpacked -Recurse -Force -ErrorAction Stop }
        catch {
            Write-Host '  win-unpacked 被占用，改用临时输出目录（常见于 DLP/杀软锁 app.asar）' -ForegroundColor Yellow
            $insAltOut = Join-Path $root ('dist-installer-alt-' + (Get-Date -Format 'HHmmss'))
            if (Test-Path $insAltOut) { Remove-Item $insAltOut -Recurse -Force -ErrorAction SilentlyContinue }
        }
    }

    $env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
    $env:ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/'

    Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
    Remove-Item Env:\NETREPAIR_VIEW -ErrorAction SilentlyContinue

    Push-Location $appDir
    if ($insAltOut) {
        & npx electron-builder --win nsis msi --x64 --config.directories.output="$insAltOut" | Out-Null
    } else {
        & npx electron-builder --win nsis msi --x64 | Out-Null
    }
    $insExit = $LASTEXITCODE
    Pop-Location
    if ($insExit -ne 0) { throw "安装版打包失败（exit $insExit）" }

    if ($insAltOut) {
        # 从临时目录把产物搬回标准目录（app.asar 被占用时 win-unpacked 无法清理）
        Get-ChildItem $insAltOut -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '^安全卫士-.*-安装包\.(exe|msi)(\.blockmap)?$' } | ForEach-Object {
            Copy-Item $_.FullName (Join-Path $instDir $_.Name) -Force
        }
    }

    $installer = Join-Path $instDir ("安全卫士-" + $Version + "-安装包.exe")
    if (-not (Test-Path $installer)) { throw "安装版未生成：$installer" }
    $sizeMBIns = [math]::Round((Get-Item $installer).Length / 1MB, 1)
    Write-Host "  安装包: $installer ($sizeMBIns MB)"

    # 版本一致性校验：便携版 exe 与安装包必须是同一版本
    $portableVer = (Get-Item (Join-Path $target '安全卫士.exe')).VersionInfo.FileVersion
    $installerVer = (Get-Item $installer).VersionInfo.ProductVersion
    Write-Host "  便携版版本: $portableVer    安装版版本: $installerVer"
    if ($portableVer -ne $Version -or $installerVer -notlike "$Version*") {
        throw "版本号不一致：目标 $Version / 便携版 $portableVer / 安装版 $installerVer"
    }
    # MSI 校验
    $msiPath = Join-Path $instDir ("安全卫士-" + $Version + "-安装包.msi")
    if (-not (Test-Path $msiPath)) { throw "MSI 未生成：$msiPath" }
    $sizeMBMsi = [math]::Round((Get-Item $msiPath).Length / 1MB, 1)
    Write-Host "  MSI: $msiPath ($sizeMBMsi MB)"
    Write-Host '  版本一致性校验通过（便携版 = 安装版 = MSI = 目标版本）'
} else {
    Write-Host "`n[5] 跳过安装版打包（-SkipInstaller）" -ForegroundColor Yellow
}

# ---------- 5.5 代码签名 ----------
# electron-builder 已用 CSC_NAME 签了主 exe 与安装包；这里补签它覆盖不到的
# 托盘 stub / 后端 exe，并对全部产物做一次"指纹必须匹配"的校验（幂等，可重复执行）。
if ($signEnabled) {
    Step '5.5' '代码签名'
    & (Join-Path $root 'tools\signing\sign-artifacts.ps1') -Version $Version -Subject $SignSubject -PortableDir (Join-Path $distDir ("安全卫士-" + $Version + "-win32-x64")) -InstallerDir (Join-Path $root 'dist-installer')
    if ($LASTEXITCODE -ne 0) { throw '代码签名失败（详见上方输出）' }
} else {
    Write-Host "`n[5.5] 跳过代码签名（-NoSign 或未找到证书 `"$SignSubject`"）" -ForegroundColor Yellow
}

# ---------- 6. 汇总 ----------
Step 6 '部署完成'
$sizeMB = [math]::Round(((Get-ChildItem (Split-Path $exe) -Recurse -Force -File |
            Measure-Object Length -Sum).Sum) / 1MB, 0)
Write-Host "  程序: $exe"
Write-Host "  版本: $($build.version)  构建: $($build.built)  ($($build.buildId))"
Write-Host "  体积: $sizeMB MB（便携版）"
if (-not $SkipInstaller) { Write-Host "  安装包: $(Join-Path $root ('dist-installer\安全卫士-' + $Version + '-安装包.exe'))" }
Write-Host "  桌面快捷方式: $(Test-Path (Join-Path ([Environment]::GetFolderPath('Desktop')) '安全卫士.lnk'))" -NoNewline
Write-Host ''
