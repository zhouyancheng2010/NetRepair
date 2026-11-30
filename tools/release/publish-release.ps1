param(
  [string]$Version = '2.4.86'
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
Write-Host "ALL DONE"
