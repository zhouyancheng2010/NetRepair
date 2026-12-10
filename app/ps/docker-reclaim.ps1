param(
  [string]$Out,
  [switch]$Apply,
  [switch]$PruneAll,
  [string]$VhdPath
)

# ============================================================
# Docker / WSL 磁盘回收（安全优先）
#   - 默认只统计，不执行任何变更
#   - -Apply 才执行 docker system prune（默认不加 -a），可选压缩 vhdx
#   - 输出 JSON：{ ok, dockerFound, beforeGB, afterGB, freedGB, pruned, compacted, notes[] }
# 约束：PowerShell 5.1（不使用三元运算符、空合并运算符）；文件必须 UTF-8 BOM
# 说明：本脚本不删除 Docker 卷与任何用户数据目录，不使用 --volumes
# ============================================================

$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'

$Notes = New-Object System.Collections.Generic.List[string]
$GB = 1073741824.0
$DockerExe = ''
$Clock = [System.Diagnostics.Stopwatch]::StartNew()

# ---------------- 基础工具 ----------------

function Add-Note([string]$text) {
  if ($null -eq $text) { return }
  $t = $text.Trim()
  if ($t) { [void]$Notes.Add($t) }
}

function Format-GB([double]$gb) {
  $ci = [System.Globalization.CultureInfo]::InvariantCulture
  return ([math]::Round($gb, 2)).ToString('0.00', $ci) + 'GB'
}

function Short-Text([string]$text, [int]$max = 200) {
  if ([string]::IsNullOrWhiteSpace($text)) { return '（无输出）' }
  $t = ($text -replace '\s+', ' ').Trim()
  if ($t.Length -gt $max) { $t = $t.Substring(0, $max) + '…' }
  return $t
}

function Join-Safe([string]$base, [string]$child) {
  if (-not $base) { return '' }
  try { return (Join-Path $base $child) } catch { return '' }
}

function Test-IsAdmin {
  try {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $p = New-Object Security.Principal.WindowsPrincipal($id)
    return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  } catch {
    return $false
  }
}

function Get-FileSizeBytes([string]$path) {
  if (-not $path) { return $null }
  try {
    $i = Get-Item -LiteralPath $path -Force -ErrorAction Stop
    return [double]$i.Length
  } catch {
    return $null
  }
}

function ConvertTo-Bytes([string]$text) {
  if ([string]::IsNullOrWhiteSpace($text)) { return $null }
  $t = ($text -replace '\s', '').Trim()
  $m = [regex]::Match($t, '^([0-9]+(?:\.[0-9]+)?)([A-Za-z]*)$')
  if (-not $m.Success) { return $null }
  $n = [double]$m.Groups[1].Value
  $u = $m.Groups[2].Value.ToUpperInvariant()
  switch ($u) {
    '' { return $n }
    'B' { return $n }
    'KB' { return $n * 1000 }
    'KIB' { return $n * 1024 }
    'MB' { return $n * 1000000 }
    'MIB' { return $n * 1048576 }
    'GB' { return $n * 1000000000 }
    'GIB' { return $n * 1073741824 }
    'TB' { return $n * 1000000000000 }
    'TIB' { return $n * 1099511627776 }
    default { return $null }
  }
}

function ConvertTo-Arg([string]$a) {
  if ($null -eq $a) { return '""' }
  if ($a -match '[\s"]') { return '"' + ($a -replace '"', '\"') + '"' }
  return $a
}

# 运行外部程序并带回超时控制（避免 docker CLI 无响应时卡死界面）
function Invoke-Exe {
  param(
    [string]$FilePath,
    [string[]]$Arguments = @(),
    [int]$TimeoutMs = 20000
  )
  $r = @{ ok = $false; exitCode = -1; stdout = ''; stderr = ''; timeout = $false }
  if (-not $FilePath -or -not (Test-Path -LiteralPath $FilePath -PathType Leaf)) {
    $r.stderr = '可执行文件不存在'
    return $r
  }
  $p = $null
  try {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $FilePath
    $psi.Arguments = (@($Arguments) | ForEach-Object { ConvertTo-Arg $_ }) -join ' '
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = New-Object System.Text.UTF8Encoding($false)
    $psi.StandardErrorEncoding = New-Object System.Text.UTF8Encoding($false)
    $p = New-Object System.Diagnostics.Process
    $p.StartInfo = $psi
    if (-not $p.Start()) {
      $r.stderr = '进程启动失败'
      return $r
    }
    $outTask = $p.StandardOutput.ReadToEndAsync()
    $errTask = $p.StandardError.ReadToEndAsync()
    if (-not $p.WaitForExit($TimeoutMs)) {
      $r.timeout = $true
      try { $p.Kill() } catch { }
      try { [void]$p.WaitForExit(5000) } catch { }
    } else {
      $p.WaitForExit()
    }
    try { $r.stdout = [string]$outTask.Result } catch { }
    try { $r.stderr = [string]$errTask.Result } catch { }
    try { $r.exitCode = $p.ExitCode } catch { }
    $r.ok = ($r.exitCode -eq 0) -and (-not $r.timeout)
  } catch {
    $r.stderr = $_.Exception.Message
  } finally {
    if ($p) { try { $p.Dispose() } catch { } }
  }
  return $r
}

# ---------------- Docker 探测 ----------------

function Invoke-Docker {
  param(
    [string[]]$Arguments = @(),
    [int]$TimeoutMs = 20000
  )
  return (Invoke-Exe -FilePath $DockerExe -Arguments $Arguments -TimeoutMs $TimeoutMs)
}

function Find-DockerExe {
  # 本脚本恒定以管理员运行：只接受"普通用户不可写"的位置。
  # 否则标准用户往 %LOCALAPPDATA%\Docker 放一个 docker.exe 就能劫持管理员执行（路径劫持提权）。
  $userWritable = @(
    (Join-Safe $env:LOCALAPPDATA 'Docker'),
    (Join-Safe $env:LOCALAPPDATA 'Programs')
  ) | Where-Object { $_ }
  function Test-UserWritable([string]$p) {
    $full = [System.IO.Path]::GetFullPath($p)
    foreach ($u in $userWritable) {
      $uf = [System.IO.Path]::GetFullPath($u)
      if ($full.StartsWith($uf, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
    }
    return $false
  }
  $list = New-Object System.Collections.Generic.List[string]
  [void]$list.Add('D:\Program Files\Docker\resources\bin\docker.exe')
  [void]$list.Add((Join-Safe $env:ProgramFiles 'Docker\Docker\resources\bin\docker.exe'))
  [void]$list.Add((Join-Safe $env:ProgramFiles 'Docker\resources\bin\docker.exe'))
  foreach ($p in $list) {
    if (-not $p) { continue }
    if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { continue }
    if (Test-UserWritable $p) { continue }
    return [System.IO.Path]::GetFullPath($p)
  }
  foreach ($name in @('docker.exe', 'docker')) {
    $c = Get-Command $name -ErrorAction SilentlyContinue
    if (-not $c) { continue }
    $path = [string]$c.Source
    if (-not $path) { $path = [string]$c.Path }
    if (-not $path) { $path = [string]$c.Definition }
    if (-not $path) { continue }
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { continue }
    if (Test-UserWritable $path) { continue }
    return [System.IO.Path]::GetFullPath($path)
  }
  return ''
}

function Get-DockerProcesses {
  $names = @(
    'Docker Desktop',
    'com.docker.backend',
    'com.docker.build',
    'com.docker.cli',
    'com.docker.dev-envs',
    'com.docker.proxy',
    'com.docker.supervisor',
    'docker-agent',
    'docker-index',
    'vpnkit'
  )
  $found = @()
  foreach ($n in $names) {
    if (@(Get-Process -Name $n -ErrorAction SilentlyContinue).Count -gt 0) {
      if ($found -notcontains $n) { $found += $n }
    }
  }
  $more = @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
      $_.ProcessName -like 'com.docker*' -or $_.ProcessName -like 'Docker Desktop*'
    })
  foreach ($p in $more) {
    if ($found -notcontains $p.ProcessName) { $found += $p.ProcessName }
  }
  return @($found)
}

# ---------------- docker system df 解析 ----------------

function Get-DfRowBytes([string]$line) {
  $tokens = @($line -split '\s+' | Where-Object { $_ })
  # 1) 优先取带单位的字段（SIZE 列，如 4.567GB / 0B），避免误取 TOTAL 计数列
  for ($i = 1; $i -lt $tokens.Count; $i++) {
    if ($tokens[$i] -notmatch '[A-Za-z]') { continue }
    $b = ConvertTo-Bytes $tokens[$i]
    if ($null -ne $b) { return $b }
  }
  # 2) 退路：第 4 列通常是 SIZE
  if ($tokens.Count -gt 3) {
    $b = ConvertTo-Bytes $tokens[3]
    if ($null -ne $b) { return $b }
  }
  return $null
}

function Get-DockerDf {
  $res = [ordered]@{
    ok         = $false
    images     = $null
    containers = $null
    volumes    = $null
    buildCache = $null
    total      = $null
    raw        = ''
  }
  $r = Invoke-Docker -Arguments @('system', 'df') -TimeoutMs 30000
  $res.raw = [string]$r.stdout
  if (-not $r.ok) {
    if (-not $res.raw) { $res.raw = [string]$r.stderr }
    return $res
  }
  $lines = @(([string]$r.stdout) -split "`r?`n")
  foreach ($line in $lines) {
    if ($line -match '^\s*Images\b') { $res.images = Get-DfRowBytes $line; continue }
    if ($line -match '^\s*Containers\b') { $res.containers = Get-DfRowBytes $line; continue }
    if ($line -match '^\s*Local\s+Volumes\b') { $res.volumes = Get-DfRowBytes $line; continue }
    if ($line -match '^\s*Build\s+[Cc]ache\b') { $res.buildCache = Get-DfRowBytes $line; continue }
  }
  $sum = 0.0
  $hit = 0
  foreach ($k in @('images', 'containers', 'volumes', 'buildCache')) {
    if ($null -ne $res[$k]) {
      $sum += [double]$res[$k]
      $hit++
    }
  }
  if ($hit -gt 0) {
    $res.total = $sum
    $res.ok = $true
  }
  return $res
}

function Format-DfDetail($df) {
  $parts = @()
  if ($null -ne $df.images) { $parts += ('镜像 ' + (Format-GB ($df.images / $GB))) }
  if ($null -ne $df.containers) { $parts += ('容器 ' + (Format-GB ($df.containers / $GB))) }
  if ($null -ne $df.volumes) { $parts += ('卷 ' + (Format-GB ($df.volumes / $GB))) }
  if ($null -ne $df.buildCache) { $parts += ('构建缓存 ' + (Format-GB ($df.buildCache / $GB))) }
  if ($parts.Count -eq 0) { return '（未解析到明细）' }
  return ($parts -join '，')
}

# ---------------- vhdx 定位 ----------------

function Find-DockerVhdx {
  param([string]$Preferred)
  $cands = New-Object System.Collections.Generic.List[string]
  if ($Preferred -and $Preferred -like '*.vhdx') { [void]$cands.Add($Preferred) }
  [void]$cands.Add('D:\Program Files\Docker\DockerData\wsl\disk\docker_data.vhdx')
  [void]$cands.Add('D:\Program Files\Docker\DockerData\wsl\data\ext4.vhdx')
  [void]$cands.Add((Join-Safe $env:ProgramFiles 'Docker\DockerData\wsl\disk\docker_data.vhdx'))
  foreach ($sf in @((Join-Safe $env:APPDATA 'Docker\settings-store.json'), (Join-Safe $env:APPDATA 'Docker\settings.json'))) {
    if (-not $sf -or -not (Test-Path -LiteralPath $sf -PathType Leaf)) { continue }
    try {
      $j = Get-Content -LiteralPath $sf -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json
      foreach ($k in @('DataFolder', 'dataFolder', 'DataRoot', 'dataRoot')) {
        $df = [string]$j.$k
        if (-not $df) { continue }
        [void]$cands.Add((Join-Safe $df 'wsl\disk\docker_data.vhdx'))
        [void]$cands.Add((Join-Safe $df 'wsl\data\ext4.vhdx'))
      }
    } catch { }
  }
  [void]$cands.Add((Join-Safe $env:LOCALAPPDATA 'Docker\wsl\disk\docker_data.vhdx'))
  [void]$cands.Add((Join-Safe $env:LOCALAPPDATA 'Docker\wsl\data\ext4.vhdx'))
  [void]$cands.Add((Join-Safe $env:USERPROFILE 'AppData\Local\Docker\wsl\disk\docker_data.vhdx'))
  foreach ($p in $cands) {
    if ($p -and (Test-Path -LiteralPath $p -PathType Leaf)) { return $p }
  }
  foreach ($root in @('D:\Program Files\Docker', (Join-Safe $env:ProgramFiles 'Docker'), (Join-Safe $env:LOCALAPPDATA 'Docker'))) {
    if (-not $root -or -not (Test-Path -LiteralPath $root)) { continue }
    $hit = Get-ChildItem -LiteralPath $root -Filter 'docker_data.vhdx' -Recurse -Depth 5 -File -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $hit) {
      $hit = Get-ChildItem -LiteralPath $root -Filter 'ext4.vhdx' -Recurse -Depth 5 -File -ErrorAction SilentlyContinue | Select-Object -First 1
    }
    if ($hit) { return $hit.FullName }
  }
  return ''
}

function Wait-FileUnlocked {
  param([string]$Path, [int]$TimeoutSec = 40)
  if (-not $Path) { return $false }
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    $unlocked = $false
    try {
      $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
      $fs.Close()
      $unlocked = $true
    } catch {
      $unlocked = $false
    }
    if ($unlocked) { return $true }
    Start-Sleep -Milliseconds 500
  }
  return $false
}

# ---------------- 停止 Docker / WSL ----------------

function Stop-DockerForCompact {
  param([string]$VhdxPath)
  $d = Invoke-Docker -Arguments @('desktop', 'stop') -TimeoutMs 60000
  if ($d.ok) { Add-Note '已通过 docker desktop stop 请求优雅停止 Docker Desktop。' }

  $gui = @(Get-Process -Name 'Docker Desktop' -ErrorAction SilentlyContinue)
  if ($gui.Count -gt 0) {
    foreach ($g in $gui) { try { [void]$g.CloseMainWindow() } catch { } }
    $deadline = (Get-Date).AddSeconds(20)
    while ((Get-Date) -lt $deadline) {
      if (@(Get-Process -Name 'Docker Desktop' -ErrorAction SilentlyContinue).Count -eq 0) { break }
      Start-Sleep -Milliseconds 500
    }
  }

  $killNames = @(
    'Docker Desktop',
    'com.docker.backend',
    'com.docker.build',
    'com.docker.cli',
    'com.docker.dev-envs',
    'com.docker.proxy',
    'com.docker.supervisor',
    'docker-agent',
    'vpnkit'
  )
  foreach ($n in $killNames) {
    $ps = @(Get-Process -Name $n -ErrorAction SilentlyContinue)
    if ($ps.Count -eq 0) { continue }
    foreach ($p in $ps) {
      try { Stop-Process -Id $p.Id -Force -ErrorAction Stop } catch { }
    }
    Add-Note ('已结束进程：' + $n)
  }

  $wsl = Join-Safe $env:SystemRoot 'System32\wsl.exe'
  if ($wsl -and (Test-Path -LiteralPath $wsl -PathType Leaf)) {
    try {
      $wp = Start-Process -FilePath $wsl -ArgumentList '--shutdown' -WindowStyle Hidden -PassThru -ErrorAction Stop
      if (-not $wp.WaitForExit(60000)) {
        try { $wp.Kill() } catch { }
        Add-Note 'wsl --shutdown 超时（已终止等待）。'
      } else {
        Add-Note '已执行 wsl --shutdown。'
      }
    } catch {
      Add-Note ('wsl --shutdown 执行失败：' + (Short-Text $_.Exception.Message 120))
    }
  } else {
    Add-Note '未找到 wsl.exe，跳过 wsl --shutdown。'
  }

  $unlocked = Wait-FileUnlocked -Path $VhdxPath -TimeoutSec 45
  if ($unlocked) {
    Add-Note 'vhdx 已解除占用，可以安全压缩。'
  } else {
    Add-Note 'vhdx 仍被占用（压缩可能失败，继续按流程尝试）。'
  }
  return $unlocked
}

# ---------------- vhdx 压缩 ----------------

function Invoke-DiskpartCompact {
  param(
    [string]$Path,
    [bool]$AttachFirst = $false
  )
  $r = @{ code = -1; out = ''; ok = $false }
  $scriptFile = Join-Path $env:TEMP ('nr-diskpart-' + [guid]::NewGuid().ToString('N') + '.txt')
  $lines = New-Object System.Collections.Generic.List[string]
  [void]$lines.Add('select vdisk file="' + $Path + '"')
  if ($AttachFirst) { [void]$lines.Add('attach vdisk readonly') }
  [void]$lines.Add('compact vdisk')
  if ($AttachFirst) { [void]$lines.Add('detach vdisk') }
  [void]$lines.Add('exit')
  try {
    # diskpart /s 只认 ANSI 脚本，用系统默认编码写入，避免中文路径乱码
    [System.IO.File]::WriteAllLines($scriptFile, $lines, [System.Text.Encoding]::Default)
    $exe = Join-Path $env:SystemRoot 'System32\diskpart.exe'
    if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
      $r.out = 'diskpart.exe 不存在'
      return $r
    }
    $raw = & $exe /s $scriptFile 2>&1
    $r.code = $LASTEXITCODE
    $r.out = (@($raw) | ForEach-Object { [string]$_ }) -join "`n"
    $r.ok = ($r.code -eq 0)
  } catch {
    $r.out = $_.Exception.Message
  } finally {
    Remove-Item -LiteralPath $scriptFile -Force -ErrorAction SilentlyContinue
  }
  return $r
}

function Invoke-VhdCompact {
  param([string]$Path)
  $before = Get-FileSizeBytes $Path

  $opt = Get-Command Optimize-VHD -ErrorAction SilentlyContinue
  if ($opt) {
    try {
      Optimize-VHD -Path $Path -Mode Full -ErrorAction Stop
      $after = Get-FileSizeBytes $Path
      $bTxt = '未知'
      $aTxt = '未知'
      if ($null -ne $before) { $bTxt = Format-GB ($before / $GB) }
      if ($null -ne $after) { $aTxt = Format-GB ($after / $GB) }
      Add-Note ('Optimize-VHD（Hyper-V，Full）执行成功：vhdx ' + $bTxt + ' → ' + $aTxt)
      return 'optimize-vhd'
    } catch {
      Add-Note ('Optimize-VHD 失败：' + (Short-Text $_.Exception.Message 160))
    }
  } else {
    Add-Note '未检测到 Optimize-VHD（Hyper-V PowerShell 模块/功能未安装），跳过该方法。'
  }

  $try1 = Invoke-DiskpartCompact -Path $Path -AttachFirst $false
  if ($try1.ok) {
    Add-Note 'diskpart（select vdisk + compact vdisk）执行成功。'
    return 'diskpart'
  }
  Add-Note ('diskpart（select vdisk + compact vdisk）失败，退出码 ' + $try1.code + '：' + (Short-Text $try1.out 160))

  $try2 = Invoke-DiskpartCompact -Path $Path -AttachFirst $true
  if ($try2.ok) {
    Add-Note 'diskpart（attach vdisk readonly + compact vdisk + detach）执行成功。'
    return 'diskpart-attach'
  }
  Add-Note ('diskpart（attach 方式）失败，退出码 ' + $try2.code + '：' + (Short-Text $try2.out 160))
  return ''
}

# ---------------- 主流程 ----------------

$res = [ordered]@{
  ok          = $false
  dockerFound = $false
  beforeGB    = [double]0
  afterGB     = [double]0
  freedGB     = [double]0
  pruned      = $false
  compacted   = $false
  notes       = @()
}

if (-not $Out) {
  $Out = Join-Safe $env:TEMP ('docker-reclaim-' + (Get-Date).ToString('yyyyMMdd-HHmmss') + '.json')
}

$isAdmin = Test-IsAdmin
$vhdx = ''
$vhdxBytes = $null
$beforeBytes = 0.0
$afterBytes = 0.0
$sizeMode = 'none'
$engineOk = $false

try {
  # ---------- 0. 定位 WSL 虚拟磁盘（不依赖引擎） ----------
  $vhdx = Find-DockerVhdx -Preferred $VhdPath
  if ($VhdPath -and -not $vhdx) { Add-Note ('指定的 -VhdPath 未找到或不是 .vhdx：' + $VhdPath) }
  if ($vhdx) {
    $vhdxBytes = Get-FileSizeBytes $vhdx
    if ($null -ne $vhdxBytes) {
      Add-Note ('WSL 虚拟磁盘：' + $vhdx + '（' + (Format-GB ($vhdxBytes / $GB)) + '）')
    } else {
      Add-Note ('WSL 虚拟磁盘：' + $vhdx + '（大小读取失败）')
    }
  }

  # ---------- 1. 检测 Docker ----------
  $DockerExe = Find-DockerExe
  if (-not $DockerExe) {
    Add-Note '未检测到 docker.exe：Docker Desktop 可能未安装（优先检查 D:\Program Files\Docker\resources\bin\docker.exe）。脚本未做任何变更。'
    $res.dockerFound = $false
    $res.ok = $false
    if ($null -ne $vhdxBytes) {
      $sizeMode = 'vhdx'
      $beforeBytes = [double]$vhdxBytes
      $afterBytes = $beforeBytes
      Add-Note '以上 beforeGB/afterGB 取自 vhdx 文件当前大小（未做任何变更）。'
    }
  } else {
    $res.dockerFound = $true
    Add-Note ('docker.exe：' + $DockerExe)

    $procs = @(Get-DockerProcesses)
    if ($procs.Count -gt 0) {
      Add-Note ('检测到 Docker 相关进程：' + ($procs -join '、'))
    } else {
      Add-Note '未检测到 com.docker 相关进程（Docker Desktop 可能未启动）。'
    }

    $ver = Invoke-Docker -Arguments @('version', '--format', '{{.Server.Version}}') -TimeoutMs 20000
    $verText = ([string]$ver.stdout).Trim()
    if ($ver.ok -and $verText -ne '') { $engineOk = $true }

    if (-not $engineOk) {
      if ($ver.timeout) {
        Add-Note 'Docker 引擎无响应：docker version 超时。'
      } else {
        Add-Note ('Docker 引擎未运行或无法连接：' + (Short-Text ([string]$ver.stderr) 160))
      }
      Add-Note '脚本未做任何变更（未执行 prune、未压缩磁盘）。请先启动 Docker Desktop 后重试。'
      $res.ok = $false
      if ($null -ne $vhdxBytes) {
        $sizeMode = 'vhdx'
        $beforeBytes = [double]$vhdxBytes
        $afterBytes = $beforeBytes
        Add-Note '以上 beforeGB/afterGB 取自 vhdx 文件当前大小（无任何清理动作）。'
      }
    } else {
      Add-Note ('Docker 引擎可用（服务端版本 ' + $verText + '）。')
      if (-not $isAdmin) { Add-Note '当前进程非管理员权限：prune 可执行，但无法压缩 vhdx。' }

      # ---------- 2. 统计 ----------
      $dfBefore = Get-DockerDf
      if ($dfBefore.ok) {
        Add-Note ('docker system df（清理前）：' + (Format-DfDetail $dfBefore) + '；合计 ' + (Format-GB ($dfBefore.total / $GB)))
      } else {
        Add-Note 'docker system df 执行失败或超时，未能取得镜像/容器/卷/构建缓存明细。'
        if ($dfBefore.raw) { Add-Note ('df 输出片段：' + (Short-Text $dfBefore.raw 120)) }
      }

      if ($null -ne $vhdxBytes) {
        $sizeMode = 'vhdx'
        $beforeBytes = [double]$vhdxBytes
      } elseif ($dfBefore.ok) {
        $sizeMode = 'df'
        $beforeBytes = [double]$dfBefore.total
      } else {
        $sizeMode = 'none'
        $beforeBytes = 0.0
      }
      $afterBytes = $beforeBytes

      # ---------- 3. 执行 ----------
      if (-not $Apply) {
        Add-Note '只读统计模式：未执行任何清理或压缩（默认行为，加 -Apply 才会执行）。'
        if ($PruneAll) { Add-Note '-PruneAll 仅在配合 -Apply 时生效，本次已忽略。' }
        Add-Note '安全约定：默认不使用 -a、不使用 --volumes，不删除卷与任何用户数据目录。'
        if ($vhdx) { Add-Note 'prune 只降低 docker 逻辑占用，vhdx 需 -Apply 压缩才会真正收缩。' }
        $res.ok = $dfBefore.ok
        if (-not $dfBefore.ok) { Add-Note '未能读取 docker system df 明细，本次统计不完整（ok=false）。' }
      } else {
        # 3.1 prune
        $pruneArgs = @('system', 'prune', '-f')
        if ($PruneAll) { $pruneArgs += '-a' }
        Add-Note ('执行：docker ' + ($pruneArgs -join ' '))
        Add-Note '安全约定：未使用 --volumes，Docker 卷（含用户数据）不会被删除。'
        if ($PruneAll) {
          Add-Note '已使用 -a：将额外清理未被任何容器使用的镜像（不可逆）。'
        } else {
          Add-Note '未使用 -a：仅清理悬空镜像、已停止容器、未使用网络与悬空构建缓存。'
        }

        $pr = Invoke-Docker -Arguments $pruneArgs -TimeoutMs 600000
        if ($pr.ok) {
          $res.pruned = $true
          $reclaim = ''
          if (([string]$pr.stdout) -match '(?im)Total\s+reclaimed\s+space:\s*(.+)$') {
            $reclaim = $Matches[1].Trim()
          }
          if ($reclaim) {
            Add-Note ('prune 完成，docker 报告回收 ' + $reclaim)
          } else {
            Add-Note 'prune 完成。'
          }
        } else {
          if ($pr.timeout) {
            Add-Note 'prune 超时（已终止 docker CLI，引擎内部可能仍在继续）。'
          } else {
            Add-Note ('prune 失败（退出码 ' + $pr.exitCode + '）：' + (Short-Text $pr.stderr 160))
          }
        }

        # 3.2 prune 后重新统计
        $dfMid = Get-DockerDf
        if ($dfMid.ok) {
          Add-Note ('docker system df（prune 后）：' + (Format-DfDetail $dfMid) + '；合计 ' + (Format-GB ($dfMid.total / $GB)))
          if ($sizeMode -eq 'df') { $afterBytes = [double]$dfMid.total }
        } else {
          Add-Note 'docker system df（prune 后）读取失败，逻辑占用差无法计算。'
        }

        # 3.3 vhdx 压缩
        if (-not $vhdx) {
          Add-Note '未找到 docker_data.vhdx（可能使用其他后端或自定义路径），跳过虚拟磁盘压缩；freedGB 以 docker 逻辑占用差计算。'
          $res.ok = $res.pruned
        } else {
          if (-not $isAdmin) {
            Add-Note '压缩需要管理员权限（Optimize-VHD / diskpart），当前进程未提权，已跳过压缩。请以管理员身份重新运行。'
          } else {
            $midBytes = Get-FileSizeBytes $vhdx
            if ($null -eq $midBytes) { $midBytes = $beforeBytes }
            Add-Note ('压缩前 vhdx 大小：' + (Format-GB ($midBytes / $GB)))

            $stopped = Stop-DockerForCompact -VhdxPath $vhdx
            if (-not $stopped) { Add-Note '谨慎提示：Docker/WSL 未完全停止，仍会尝试压缩。' }

            $method = Invoke-VhdCompact -Path $vhdx
            if ($method) {
              $res.compacted = $true
            } else {
              Add-Note '两种 vhdx 压缩方式均失败：未修改虚拟磁盘内容，可稍后重试或按 docs\Docker磁盘回收说明.md 手动压缩。'
            }
            Add-Note 'Docker Desktop 已被关闭（压缩前置条件），脚本不会自动启动，请确认后手动启动 Docker Desktop。'
          }

          if ($sizeMode -eq 'vhdx') {
            $nowBytes = Get-FileSizeBytes $vhdx
            if ($null -ne $nowBytes) {
              $afterBytes = [double]$nowBytes
              Add-Note ('压缩后 vhdx 大小：' + (Format-GB ($afterBytes / $GB)))
            }
          }
          $res.ok = $res.pruned -and $res.compacted
        }
      }
    }
  }
} catch {
  Add-Note ('脚本异常终止：' + (Short-Text $_.Exception.Message 200))
  $res.ok = $false
}

# ---------- 4. 汇总 ----------
if ($beforeBytes -lt 0) { $beforeBytes = 0.0 }
if ($afterBytes -lt 0) { $afterBytes = 0.0 }
$res.beforeGB = [math]::Round($beforeBytes / $GB, 2)
$res.afterGB = [math]::Round($afterBytes / $GB, 2)
$delta = $beforeBytes - $afterBytes
if ($delta -lt 0) {
  $delta = 0.0
  Add-Note '注意：结束后占用高于开始占用（Docker 可能重新启动或写入），freedGB 按 0 计。'
}
$res.freedGB = [math]::Round($delta / $GB, 2)

if ($sizeMode -eq 'none') {
  Add-Note '占用口径：未取到 vhdx 文件大小，也未取到 docker system df 合计，beforeGB/afterGB 均为 0。'
} elseif ($sizeMode -eq 'vhdx') {
  Add-Note '占用口径：beforeGB/afterGB 取 vhdx 文件实际大小（1GB = 1024^3 字节）。'
} else {
  Add-Note '占用口径：未找到 vhdx，beforeGB/afterGB 取 docker system df 合计。'
}
if ($res.ok -and $Apply -and $res.freedGB -le 0) {
  Add-Note '本次未测量到实际释放：prune 只降低 docker 逻辑占用，vhdx 未压缩时磁盘不会变小。'
}

$res.notes = @($Notes)
$res.notes += ('耗时 ' + [math]::Round($Clock.Elapsed.TotalSeconds, 1) + ' 秒。')

$json = $res | ConvertTo-Json -Depth 4 -Compress
try {
  $fullOut = [System.IO.Path]::GetFullPath($Out)
  $outDir = Split-Path -Parent $fullOut
  if ($outDir -and -not (Test-Path -LiteralPath $outDir)) {
    New-Item -ItemType Directory -Path $outDir -Force | Out-Null
  }
  # 与仓库其它 ps 脚本一致：JSON 以 UTF-8（带 BOM）落盘，PS 5.1 的 Get-Content 可自动识别
  [System.IO.File]::WriteAllText($fullOut, $json, (New-Object System.Text.UTF8Encoding($true)))
} catch {
  try { $json | Out-File -FilePath $Out -Encoding utf8 } catch { }
}
