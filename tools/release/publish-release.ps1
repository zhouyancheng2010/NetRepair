param(
  [string]$Version = '2.4.86',
  [switch]$SkipPortable
)
$ErrorActionPreference = 'Stop'
$repo = 'zhouyancheng2010/NetRepair'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$cred = "protocol=https`nhost=github.com`n`n" | git credential fill 2>$null
$token = (($cred | Select-String '^password=').Line -replace '^password=', '')
if (-not $token) { throw '未取到 GitHub token' }
$headers = @{ Authorization = "token $token"; Accept = 'application/vnd.github+json'; 'User-Agent' = 'NetRepair-Build' }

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
  git -c http.proxy= -c https.proxy= push -f origin $tag 2>$null | Out-Null
  Write-Host "tag 已推送: $tag"
} catch { Write-Host "tag 推送失败（可手动重试）" -ForegroundColor Yellow }

# 1) 创建或复用 release
$existing = $null
try {
  $existing = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases/tags/$tag" -Headers $headers -Method Get
} catch {}
if (-not $existing) {
  $payload = @{ tag_name = $tag; name = "安全卫士 $Version"; body = $body; draft = $false; prerelease = $false } | ConvertTo-Json
  $existing = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases" -Headers $headers -Method Post -Body $payload -ContentType 'application/json'
  Write-Host "已创建 Release: $($existing.html_url)"
} else {
  Write-Host "复用已有 Release: $($existing.html_url)"
}

# 2) 上传附件
$files = @(
  (Join-Path $root "dist-installer\安全卫士-$Version-安装包.exe"),
  (Join-Path $root "dist-installer\安全卫士-$Version-安装包.msi")
)
foreach ($f in $files) {
  if (-not (Test-Path $f)) { Write-Host "跳过（不存在）: $f"; continue }
  $name = if ($f -like '*.msi') { "SafeCenter-$Version-Setup.msi" } else { "SafeCenter-$Version-Setup.exe" }
  $bytes = [System.IO.File]::ReadAllBytes($f)
  $uri = "https://uploads.github.com/repos/$repo/releases/$($existing.id)/assets?name=" + [uri]::EscapeDataString($name)
  Write-Host ("上传 {0} ({1:N1} MB) ..." -f $name, ($bytes.Length / 1MB))
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $resp = Invoke-RestMethod -Uri $uri -Headers $headers -Method Post -Body $bytes -ContentType 'application/octet-stream' -TimeoutSec 1800
  $sw.Stop()
  Write-Host ("  完成 {0}s -> {1}" -f [int]$sw.Elapsed.TotalSeconds, $resp.browser_download_url)
}
# 3) 便携包：压缩后上传（大文件用 curl 更稳）
if (-not $SkipPortable) {
  $portableDir = Join-Path $root ("dist\安全卫士-" + $Version + "-win32-x64")
  $zip = Join-Path $root ("dist-installer\SafeCenter-" + $Version + "-Portable.zip")
  if (Test-Path $portableDir) {
    if (Test-Path $zip) { Remove-Item $zip -Force }
    Write-Host "压缩便携包（约 1-2 分钟）..."
    Compress-Archive -Path (Join-Path $portableDir '*') -DestinationPath $zip -CompressionLevel Optimal
    $zipName = "SafeCenter-$Version-Portable.zip"
    $zipUri = "https://uploads.github.com/repos/$repo/releases/$($existing.id)/assets?name=$zipName"
    Write-Host ("上传 {0} ({1:N1} MB) ..." -f $zipName, ((Get-Item $zip).Length / 1MB))
    $sw2 = [Diagnostics.Stopwatch]::StartNew()
    & curl.exe -sS -X POST -H ("Authorization: token " + $token) -H "Content-Type: application/octet-stream" -H "User-Agent: NetRepair-Build" --data-binary "@$zip" -m 2400 $zipUri -o "$env:TEMP\nr-asset.json"
    $sw2.Stop()
    $j2 = $null
    try { $j2 = Get-Content "$env:TEMP\nr-asset.json" -Raw | ConvertFrom-Json } catch {}
    if ($j2 -and $j2.browser_download_url) { Write-Host ("  完成 {0}s -> {1}" -f [int]$sw2.Elapsed.TotalSeconds, $j2.browser_download_url) }
    else { Write-Host "  便携包上传失败，请检查网络后重试" -ForegroundColor Yellow }
  } else {
    Write-Host "跳过便携包（不存在 $portableDir）"
  }
}

# 4) 生成并上传 SHA256 校验附件（失败仅警告，不中断发布）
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
    $shaUri = "https://uploads.github.com/repos/$repo/releases/$($existing.id)/assets?name=" + [uri]::EscapeDataString($shaName)
    $shaBytes = [System.IO.File]::ReadAllBytes($shaPath)
    Write-Host "上传 $shaName ..."
    $shaResp = Invoke-RestMethod -Uri $shaUri -Headers $headers -Method Post -Body $shaBytes -ContentType 'application/octet-stream' -TimeoutSec 120
    Write-Host "  完成 -> $($shaResp.browser_download_url)"
  } catch {
    Write-Host "警告：SHA256 生成/上传失败（不影响发布）: $($_.Exception.Message)" -ForegroundColor Yellow
  }
}

Write-Host "ALL DONE"
