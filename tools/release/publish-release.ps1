param(
  [string]$Version = '',
  [switch]$SkipPortable
)
$ErrorActionPreference = 'Stop'
# Windows PowerShell 5.1 在旧系统上可能仍协商 TLS 1.0，GitHub API 需要 TLS 1.2
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$repo = 'zhouyancheng2010/NetRepair'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
if (-not $Version) {
  # 默认跟随当前 package.json，避免忘了传参就发成三周前的旧版本号
  try { $Version = (Get-Content (Join-Path $root 'app\package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version } catch { }
  if (-not $Version) { throw '未指定 -Version，且无法从 app/package.json 读取版本号' }
}
Write-Host "发布版本: $Version"
$cred = "protocol=https`nhost=github.com`n`n" | git credential fill 2>$null
$token = (($cred | Select-String '^password=').Line -replace '^password=', '')
if (-not $token) { throw '未取到 GitHub token' }
$apiHeaders = @{
  Authorization = "token $token"
  Accept = 'application/vnd.github+json'
  'User-Agent' = 'NetRepair-Release'
}

# 上传统一走 curl.exe：Invoke-RestMethod 会把整个文件读进 byte[]，100MB+ 容易断连
$curlCmd = Get-Command curl.exe -ErrorAction SilentlyContinue
if (-not $curlCmd) { throw '未找到 curl.exe（Windows 10 1803+ 系统自带）' }
$curlExe = $curlCmd.Path

$script:uploadProblems = New-Object System.Collections.ArrayList

function Add-UploadProblem {
  param([string]$Message)
  [void]$script:uploadProblems.Add($Message)
}

function Get-ReleaseAssetList {
  param([Parameter(Mandatory = $true)][string]$ReleaseId)
  try {
    $assets = Invoke-RestMethod -Uri ("https://api.github.com/repos/{0}/releases/{1}/assets?per_page=100" -f $repo, $ReleaseId) -Headers $apiHeaders -Method Get -TimeoutSec 60
    return @($assets)
  } catch {
    Write-Host ("  警告：获取附件列表失败：{0}" -f $_.Exception.Message) -ForegroundColor Yellow
    return @()
  }
}

# 删除同名旧附件（新附件上传成功并改名后再调用；KeepId 用于排除"刚上传的这一个"）
function Remove-ExistingReleaseAsset {
  param(
    [Parameter(Mandatory = $true)][string]$ReleaseId,
    [Parameter(Mandatory = $true)][string]$AssetName,
    [string]$KeepId = ''
  )
  $assets = @(Get-ReleaseAssetList -ReleaseId $ReleaseId)
  foreach ($asset in $assets) {
    if ($null -eq $asset) { continue }
    if ($asset.name -ne $AssetName) { continue }
    if ($KeepId -and ([string]$asset.id -eq $KeepId)) { continue }
    Write-Host ("  发现同名旧附件，先删除：{0}（id={1}，{2} 字节）" -f $asset.name, $asset.id, $asset.size)
    try {
      Invoke-RestMethod -Uri ("https://api.github.com/repos/{0}/releases/assets/{1}" -f $repo, $asset.id) -Headers $apiHeaders -Method Delete -TimeoutSec 60 | Out-Null
      Write-Host "  旧附件已删除"
      Start-Sleep -Seconds 1
    } catch {
      Write-Host ("  警告：删除旧附件失败（上传可能因同名冲突失败）：{0}" -f $_.Exception.Message) -ForegroundColor Yellow
    }
  }
}

# 上传后 GET 远端附件，逐个核对 size 与本地文件大小
function Test-ReleaseAssetSize {
  param(
    [Parameter(Mandatory = $true)][string]$ReleaseId,
    [Parameter(Mandatory = $true)][string]$AssetName,
    [Parameter(Mandatory = $true)][long]$ExpectedSize,
    [object]$UploadResponse
  )
  $assetId = $null
  if ($null -ne $UploadResponse -and $null -ne $UploadResponse.id) { $assetId = [string]$UploadResponse.id }

  $remote = $null
  for ($attempt = 1; $attempt -le 3; $attempt++) {
    try {
      if ($assetId) {
        $remote = Invoke-RestMethod -Uri ("https://api.github.com/repos/{0}/releases/assets/{1}" -f $repo, $assetId) -Headers $apiHeaders -Method Get -TimeoutSec 60
      } else {
        $assets = @(Get-ReleaseAssetList -ReleaseId $ReleaseId)
        $remote = @($assets | Where-Object { $_.name -eq $AssetName }) | Select-Object -First 1
      }
    } catch {
      $remote = $null
    }
    if ($null -ne $remote -and [long]$remote.size -eq $ExpectedSize) { break }
    if ($attempt -lt 3) { Start-Sleep -Seconds 2 }
  }

  if ($null -eq $remote) {
    Write-Host ("  校验失败：远端找不到附件 {0}" -f $AssetName) -ForegroundColor Red
    Add-UploadProblem ("{0}：远端找不到附件" -f $AssetName)
    return $false
  }
  $remoteSize = [long]$remote.size
  if ($remoteSize -ne $ExpectedSize) {
    Write-Host ("  校验失败：{0} 远端 {1} 字节，本地 {2} 字节" -f $AssetName, $remoteSize, $ExpectedSize) -ForegroundColor Red
    Add-UploadProblem ("{0}：大小不一致（远端 {1} / 本地 {2}）" -f $AssetName, $remoteSize, $ExpectedSize)
    return $false
  }
  Write-Host ("  校验通过：{0} = {1} 字节" -f $AssetName, $ExpectedSize)
  return $true
}

function Publish-ReleaseAsset {
  param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [Parameter(Mandatory = $true)][string]$AssetName,
    [Parameter(Mandatory = $true)][string]$ReleaseId,
    [string]$ContentType = 'application/octet-stream'
  )

  if (-not (Test-Path -LiteralPath $FilePath)) {
    Write-Host ("跳过（不存在）：{0}" -f $FilePath) -ForegroundColor Yellow
    return $false
  }

  $localSize = [long](Get-Item -LiteralPath $FilePath).Length
  # 原子上传：先传临时名 → 校验大小 → 改名成正式名 → 再删同名旧附件。
  # 旧实现"先删后传"，上传失败会把线上附件直接弄丢。
  $tempName = '{0}.part-{1}' -f $AssetName, ([guid]::NewGuid().ToString('N').Substring(0, 8))

  $uploadUrl = "https://uploads.github.com/repos/$repo/releases/$ReleaseId/assets"
  $assetUrl = '{0}?name={1}' -f $uploadUrl, [uri]::EscapeDataString($tempName)
  $tmpJson = Join-Path $env:TEMP ('nr-upload-' + [guid]::NewGuid().ToString('N') + '.json')

  Write-Host ("上传 {0}（{1:N1} MB）..." -f $AssetName, ($localSize / 1MB))
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $curlArgs = @(
    '-sS',
    '-X', 'POST',
    '-H', "Authorization: token $token",
    '-H', "Content-Type: $ContentType",
    '-H', 'User-Agent: NetRepair-Release',
    '--data-binary', "@$FilePath",
    '-m', '2400',
    $assetUrl,
    '-o', $tmpJson
  )

  $curlExit = -1
  try {
    & $curlExe @curlArgs
    $curlExit = $LASTEXITCODE
  } catch {
    Write-Host ("  警告：调用 curl.exe 失败：{0}" -f $_.Exception.Message) -ForegroundColor Red
  } finally {
    $sw.Stop()
  }

  $raw = $null
  if (Test-Path -LiteralPath $tmpJson) {
    try { $raw = Get-Content -LiteralPath $tmpJson -Raw -Encoding UTF8 -ErrorAction Stop } catch { $raw = $null }
  }

  $resp = $null
  if ($raw) {
    try { $resp = $raw | ConvertFrom-Json } catch { $resp = $null }
  }

  $ok = $false
  if ($curlExit -eq 0 -and $null -ne $resp -and $resp.name -eq $tempName) { $ok = $true }

  if (-not $ok) {
    Write-Host ("  上传失败：{0}（curl 退出码 {1}）" -f $AssetName, $curlExit) -ForegroundColor Red
    if ($null -ne $resp -and $resp.message) {
      Write-Host ("  GitHub 返回：{0}" -f $resp.message) -ForegroundColor Red
    } elseif ($raw) {
      $preview = $raw
      if ($preview.Length -gt 300) { $preview = $preview.Substring(0, 300) }
      Write-Host ("  响应：{0}" -f $preview) -ForegroundColor Red
    }
    # 清掉可能残留的临时附件，避免线上出现 *.part-* 垃圾
    if ($null -ne $resp -and $resp.id) {
      try { Invoke-RestMethod -Uri ("https://api.github.com/repos/{0}/releases/assets/{1}" -f $repo, $resp.id) -Headers $apiHeaders -Method Delete -TimeoutSec 60 | Out-Null } catch {}
    }
    Add-UploadProblem ("{0}：上传失败" -f $AssetName)
    Remove-Item -LiteralPath $tmpJson -Force -ErrorAction SilentlyContinue
    return $false
  }

  Write-Host ("  上传完成 {0}s -> {1}" -f [int]$sw.Elapsed.TotalSeconds, $resp.browser_download_url)
  Remove-Item -LiteralPath $tmpJson -Force -ErrorAction SilentlyContinue

  # 大小校验通过后再改名；不通过则直接删掉临时附件，线上旧附件保持不动
  if (-not (Test-ReleaseAssetSize -ReleaseId $ReleaseId -AssetName $tempName -ExpectedSize $localSize -UploadResponse $resp)) {
    try { Invoke-RestMethod -Uri ("https://api.github.com/repos/{0}/releases/assets/{1}" -f $repo, $resp.id) -Headers $apiHeaders -Method Delete -TimeoutSec 60 | Out-Null } catch {}
    return $false
  }

  try {
    $body = @{ name = $AssetName } | ConvertTo-Json
    $bodyBytes = [System.Text.Encoding]::UTF8.GetBytes($body)
    Invoke-RestMethod -Uri ("https://api.github.com/repos/{0}/releases/assets/{1}" -f $repo, $resp.id) -Headers $apiHeaders -Method Patch -Body $bodyBytes -ContentType 'application/json; charset=utf-8' -TimeoutSec 60 | Out-Null
    Write-Host ("  已改名为正式附件：{0}" -f $AssetName)
  } catch {
    Write-Host ("  警告：改名失败（临时附件仍在）：{0}" -f $_.Exception.Message) -ForegroundColor Yellow
    Add-UploadProblem ("{0}：改名失败" -f $AssetName)
    return $false
  }

  # 新附件已就位，删除同名旧附件（排除刚改名的这一个，否则会把新上传的删掉）
  Remove-ExistingReleaseAsset -ReleaseId $ReleaseId -AssetName $AssetName -KeepId ([string]$resp.id)
  return $true
}

$tag = "v$Version"

# 发版正文优先取 docs/CHANGELOG.md 里对应版本的段落；取不到再退回一句话摘要。
# 这样"改了什么"只有一处来源，Release 页面与仓库不会各说各话。
function Get-ChangelogSection([string]$ver) {
  $file = Join-Path $root 'docs\CHANGELOG.md'
  if (-not (Test-Path -LiteralPath $file)) { return $null }
  $lines = Get-Content -LiteralPath $file -Encoding UTF8
  $pattern = '^##\s*\[' + [regex]::Escape($ver) + '\]'
  $start = -1
  for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match $pattern) { $start = $i; break }
  }
  if ($start -lt 0) { return $null }
  $out = New-Object System.Collections.Generic.List[string]
  for ($i = $start + 1; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match '^##\s') { break }
    $out.Add($lines[$i])
  }
  $text = ($out -join "`n").Trim()
  if ($text.Length -lt 20) { return $null }
  return $text
}

$assetBlock = @"

### 安装包（附件为英文名，内容即中文安装包）

- 普通用户：SafeCenter-$Version-Setup.exe
- 域/批量分发：SafeCenter-$Version-Setup.msi（msiexec /i ... /qn）
- 免安装：SafeCenter-$Version-Portable.zip

三个附件均附 .sha256 校验文件（格式：`<hash>  <文件名>`）。
自签名证书：首次安装会提示"未知发布者"，按 README 的"代码签名"一节导入证书后即显示发布者。
"@

$changeLog = Get-ChangelogSection $Version
if ($changeLog) {
  $body = "安全卫士 v$Version`n`n" + $changeLog + "`n" + $assetBlock
  Write-Host "  正文来源：docs/CHANGELOG.md [$Version]"
} else {
  $body = @"
安全卫士 v$Version

本次更新见仓库 docs/CHANGELOG.md。
"@ + $assetBlock
  Write-Host "  警告：CHANGELOG 里没有 [$Version] 段落，正文使用摘要" -ForegroundColor Yellow
}

# 0) 打 tag 并推送：tag 必须指向当前 HEAD，且不能强推（旧实现 git tag -f + push -f，失败还继续发 Release）
# 注意：Windows PowerShell 5.1 会把原生命令的 stderr 当成 ErrorRecord，配合 $ErrorActionPreference='Stop'
# 会导致 git push 的进度输出直接抛异常 → 这里临时放宽，只按退出码判断。
$prevEap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
try {
  $head = (git rev-parse HEAD 2>$null | Out-String).Trim()
  if (-not $head) { throw '无法读取当前 HEAD（不在 git 仓库里？）' }
  $existingTag = (git rev-parse -q --verify ("refs/tags/" + $tag) 2>$null | Out-String).Trim()
  if ($existingTag) {
    if ($existingTag -ne $head) {
      throw "tag $tag 已存在且指向 $existingTag（当前 HEAD $head）；请先处理旧 tag，或换个版本号"
    }
    Write-Host "tag $tag 已存在且指向当前 HEAD，跳过创建"
  } else {
    git tag $tag 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "git tag 失败（退出码 $LASTEXITCODE）" }
  }
  git -c http.proxy= -c https.proxy= push origin $tag 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "git push tag 失败（退出码 $LASTEXITCODE）" }
  Write-Host "tag 已推送: $tag -> $head"
} finally {
  $ErrorActionPreference = $prevEap
}

# 1) 创建或复用 release（仅元数据，仍用 REST；附件上传全部走 curl.exe）
$existing = $null
try {
  $existing = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases/tags/$tag" -Headers $apiHeaders -Method Get
} catch {}
if (-not $existing) {
  # 注意：PowerShell 5.1 的 Invoke-RestMethod 会把字符串按 ANSI 编码发送，中文会变成 "????"。
  # 必须自己转成 UTF-8 字节数组，并显式声明 charset。
  $payloadText = @{ tag_name = $tag; name = "安全卫士 $Version"; body = $body; draft = $false; prerelease = $false } | ConvertTo-Json -Depth 5
  $payloadBytes = [System.Text.Encoding]::UTF8.GetBytes($payloadText)
  $existing = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases" -Headers $apiHeaders -Method Post -Body $payloadBytes -ContentType 'application/json; charset=utf-8'
  Write-Host "已创建 Release: $($existing.html_url)"
} else {
  Write-Host "复用已有 Release: $($existing.html_url)"
  # 复用旧 Release 时正文可能还是上一版/乱码：按当前 CHANGELOG 重写一次
  try {
    $patchBytes = [System.Text.Encoding]::UTF8.GetBytes((@{ body = $body } | ConvertTo-Json -Depth 3))
    $existing = Invoke-RestMethod -Uri ("https://api.github.com/repos/{0}/releases/{1}" -f $repo, $existing.id) -Headers $apiHeaders -Method Patch -Body $patchBytes -ContentType 'application/json; charset=utf-8' -TimeoutSec 60
    Write-Host '  正文已按 CHANGELOG 刷新'
  } catch {
    Write-Host ("  警告：刷新正文失败：{0}" -f $_.Exception.Message) -ForegroundColor Yellow
  }
}
$releaseId = [string]$existing.id

# 2) 上传 exe / msi
$files = @(
  @{ Path = (Join-Path $root "dist-installer\安全卫士-$Version-安装包.exe"); Remote = "SafeCenter-$Version-Setup.exe" },
  @{ Path = (Join-Path $root "dist-installer\安全卫士-$Version-安装包.msi"); Remote = "SafeCenter-$Version-Setup.msi" }
)
foreach ($f in $files) {
  if (-not (Test-Path -LiteralPath $f.Path)) { Write-Host "跳过（不存在）: $($f.Path)"; continue }
  $null = Publish-ReleaseAsset -FilePath $f.Path -AssetName $f.Remote -ReleaseId $releaseId
}

# 3) 便携包：压缩后上传
if (-not $SkipPortable) {
  $portableDir = Join-Path $root ("dist\安全卫士-" + $Version + "-win32-x64")
  $zip = Join-Path $root ("dist-installer\SafeCenter-" + $Version + "-Portable.zip")
  if (Test-Path -LiteralPath $portableDir) {
    if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip -Force }
    Write-Host "压缩便携包（约 1-2 分钟）..."
    Compress-Archive -Path (Join-Path $portableDir '*') -DestinationPath $zip -CompressionLevel Optimal
    $null = Publish-ReleaseAsset -FilePath $zip -AssetName "SafeCenter-$Version-Portable.zip" -ReleaseId $releaseId
  } else {
    Write-Host "跳过便携包（不存在 $portableDir）"
  }
}

# 4) 生成并上传 SHA256 校验文件（text/plain；失败仅警告，不中断发布）
$shaTargets = @(
  @{ Path = (Join-Path $root "dist-installer\安全卫士-$Version-安装包.exe"); Remote = "SafeCenter-$Version-Setup.exe" },
  @{ Path = (Join-Path $root "dist-installer\安全卫士-$Version-安装包.msi"); Remote = "SafeCenter-$Version-Setup.msi" },
  @{ Path = (Join-Path $root "dist-installer\SafeCenter-$Version-Portable.zip"); Remote = "SafeCenter-$Version-Portable.zip" }
)
foreach ($item in $shaTargets) {
  try {
    if (-not (Test-Path -LiteralPath $item.Path)) {
      Write-Host "跳过 SHA256（不存在）: $($item.Path)" -ForegroundColor Yellow
      continue
    }

    $hash = (Get-FileHash -LiteralPath $item.Path -Algorithm SHA256).Hash.ToLower()
    $fileName = Split-Path -Leaf $item.Path
    $shaPath = "$($item.Path).sha256"
    $content = "$hash  $fileName"
    [System.IO.File]::WriteAllText($shaPath, $content, (New-Object System.Text.UTF8Encoding($false)))

    $shaName = "$($item.Remote).sha256"
    Write-Host "上传 $shaName ..."
    $null = Publish-ReleaseAsset -FilePath $shaPath -AssetName $shaName -ReleaseId $releaseId -ContentType 'text/plain'
  } catch {
    Write-Host "警告：SHA256 生成/上传失败（不影响发布）: $($_.Exception.Message)" -ForegroundColor Yellow
    Add-UploadProblem ("{0}.sha256：生成/上传异常" -f $item.Remote)
  }
}

if ($script:uploadProblems.Count -gt 0) {
  Write-Host ""
  Write-Host ("发布完成，但有 {0} 个附件未上传成功或未通过校验：" -f $script:uploadProblems.Count) -ForegroundColor Red
  foreach ($problem in $script:uploadProblems) {
    Write-Host ("  - {0}" -f $problem) -ForegroundColor Red
  }
  exit 1
}

Write-Host "ALL DONE"
