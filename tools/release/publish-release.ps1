param(
  [string]$Version = '2.4.86',
  [switch]$SkipPortable
)
$ErrorActionPreference = 'Stop'
# Windows PowerShell 5.1 在旧系统上可能仍协商 TLS 1.0，GitHub API 需要 TLS 1.2
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$repo = 'zhouyancheng2010/NetRepair'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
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

# 同名附件先删后传：避免 GitHub 上传中断后留下 0 字节/悬挂附件
function Remove-ExistingReleaseAsset {
  param(
    [Parameter(Mandatory = $true)][string]$ReleaseId,
    [Parameter(Mandatory = $true)][string]$AssetName
  )
  $assets = @(Get-ReleaseAssetList -ReleaseId $ReleaseId)
  foreach ($asset in $assets) {
    if ($null -eq $asset) { continue }
    if ($asset.name -ne $AssetName) { continue }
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
  Remove-ExistingReleaseAsset -ReleaseId $ReleaseId -AssetName $AssetName

  $uploadUrl = "https://uploads.github.com/repos/$repo/releases/$ReleaseId/assets"
  $assetUrl = '{0}?name={1}' -f $uploadUrl, [uri]::EscapeDataString($AssetName)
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
  if ($curlExit -eq 0 -and $null -ne $resp -and $resp.name -eq $AssetName) { $ok = $true }

  if (-not $ok) {
    Write-Host ("  上传失败：{0}（curl 退出码 {1}）" -f $AssetName, $curlExit) -ForegroundColor Red
    if ($null -ne $resp -and $resp.message) {
      Write-Host ("  GitHub 返回：{0}" -f $resp.message) -ForegroundColor Red
    } elseif ($raw) {
      $preview = $raw
      if ($preview.Length -gt 300) { $preview = $preview.Substring(0, 300) }
      Write-Host ("  响应：{0}" -f $preview) -ForegroundColor Red
    }
    Add-UploadProblem ("{0}：上传失败" -f $AssetName)
    Remove-Item -LiteralPath $tmpJson -Force -ErrorAction SilentlyContinue
    return $false
  }

  Write-Host ("  上传完成 {0}s -> {1}" -f [int]$sw.Elapsed.TotalSeconds, $resp.browser_download_url)
  Remove-Item -LiteralPath $tmpJson -Force -ErrorAction SilentlyContinue
  return (Test-ReleaseAssetSize -ReleaseId $ReleaseId -AssetName $AssetName -ExpectedSize $localSize -UploadResponse $resp)
}

$tag = "v$Version"
$body = @"
安全卫士 v$Version

- 打包同时产出 NSIS exe、MSI、便携包
- 快速访问支持导入恢复、每天自动备份、自定义镜像目录
- 开机自启改由 6KB 原生托盘 stub 承担
- 状态接口 1-2ms、页面切换 4-13ms、窗口 100ms 级可见

安装（附件为英文名，内容即中文安装包）：
- 普通用户：SafeCenter-$Version-Setup.exe
- 域/批量分发：SafeCenter-$Version-Setup.msi（msiexec /i ... /qn）
"@

# 0) 自动打 tag 并推送
try {
  git tag -f $tag 2>$null | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "git tag 退出码 $LASTEXITCODE" }
  git -c http.proxy= -c https.proxy= push -f origin $tag 2>$null | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "git push 退出码 $LASTEXITCODE" }
  Write-Host "tag 已推送: $tag"
} catch { Write-Host "tag 推送失败（可手动重试）: $($_.Exception.Message)" -ForegroundColor Yellow }

# 1) 创建或复用 release（仅元数据，仍用 REST；附件上传全部走 curl.exe）
$existing = $null
try {
  $existing = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases/tags/$tag" -Headers $apiHeaders -Method Get
} catch {}
if (-not $existing) {
  $payload = @{ tag_name = $tag; name = "安全卫士 $Version"; body = $body; draft = $false; prerelease = $false } | ConvertTo-Json
  $existing = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases" -Headers $apiHeaders -Method Post -Body $payload -ContentType 'application/json'
  Write-Host "已创建 Release: $($existing.html_url)"
} else {
  Write-Host "复用已有 Release: $($existing.html_url)"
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
