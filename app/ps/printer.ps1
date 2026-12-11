param([string]$Mode = 'status', [string]$Out, [string]$Json)
# 打印机：默认打印机、打印机列表、每个打印队列、Spooler 状态各自 try/catch。
# 读不到的字段置 $null（前端显示"—"），不再用 false/0 冒充"未共享/没有任务"。
$ErrorActionPreference = 'Stop'
$warnings = New-Object System.Collections.ArrayList

function Get-DefaultPrinterName {
  # 返回：打印机名 / ''（确实没有默认打印机）/ $null（读取失败 = 未知）
  $key = 'HKCU:\Software\Microsoft\Windows NT\CurrentVersion\Windows'
  if (-not (Test-Path -LiteralPath $key)) { return $null }
  $item = $null
  try {
    $item = Get-ItemProperty -LiteralPath $key -ErrorAction Stop
  } catch {
    [void]$warnings.Add("默认打印机读取失败：$($_.Exception.Message)")
    return $null
  }
  if ($null -eq $item.PSObject.Properties['Device']) { return '' }
  $dev = [string]$item.Device
  if ($dev) { return ($dev -split ',')[0] }
  return ''
}

try {
  switch ($Mode) {
    'status' {
      $default = Get-DefaultPrinterName
      # 打印机列表整体失败 → items = $null（不是"没有打印机"）
      $items = $null
      try {
        $items = @(Get-Printer -ErrorAction Stop | ForEach-Object {
          $prnName = [string]$_.Name
          # 队列单独 try/catch：读不到就是 $null，不写成 0 个任务
          $jobs = $null
          $jobNames = $null
          try {
            $jobList = @(Get-PrintJob -PrinterName $prnName -ErrorAction Stop)
            $jobs = $jobList.Count
            $jobNames = @($jobList | Select-Object -First 5 | ForEach-Object { $_.DocumentName })
          } catch {
            [void]$warnings.Add("打印队列 $prnName 读取失败：$($_.Exception.Message)")
            $jobs = $null
            $jobNames = $null
          }
          [ordered]@{
            name    = $prnName
            driver  = [string]$_.DriverName
            port    = [string]$_.PortName
            shared  = [bool]$_.Shared
            shareName = [string]$_.ShareName
            status  = [string]$_.PrinterStatus
            jobs    = $jobs
            jobNames = $jobNames
            default = $(if ($null -ne $default) { $prnName -eq $default } else { $null })
            published = [bool]$_.Published
          }
        })
      } catch {
        [void]$warnings.Add("打印机列表查询失败：$($_.Exception.Message)")
        $items = $null
      }
      $spooler = $null
      try {
        $spooler = [string](Get-Service Spooler -ErrorAction Stop).Status
      } catch {
        [void]$warnings.Add("打印服务状态读取失败：$($_.Exception.Message)")
        $spooler = $null
      }
      $o = [ordered]@{
        ok       = $true
        computer = $env:COMPUTERNAME
        default  = $default
        spooler  = $spooler
        items    = $items
        warnings = @($warnings)
      }
      $o | ConvertTo-Json -Depth 6 -Compress | Out-File -FilePath $Out -Encoding utf8
    }
    'action' {
      $req = Get-Content -LiteralPath $Json -Raw -Encoding UTF8 | ConvertFrom-Json
      $ok = $true; $msg = '已执行'
      switch ($req.action) {
        'clear' {
          $jobs = @(Get-PrintJob -PrinterName $req.name -ErrorAction Stop)
          $removed = 0; $fail = 0
          foreach ($j in $jobs) {
            try {
              Remove-PrintJob -PrinterName $req.name -ID $j.Id -ErrorAction Stop | Out-Null
              $removed++
            } catch {
              $fail++
              [void]$warnings.Add("删除打印任务 $($j.Id) 失败：$($_.Exception.Message)")
            }
          }
          if ($fail -gt 0) { $ok = $false }
          $msg = if ($fail -gt 0) { "已清除 $removed 个任务，$fail 个失败" } else { "已清除 $($jobs.Count) 个打印任务" }
        }
        'clear-all' {
          $n = 0; $fail = 0; $unread = 0
          $printers = @()
          try {
            $printers = @(Get-Printer -ErrorAction Stop)
          } catch {
            $unread++
            [void]$warnings.Add("打印机列表查询失败：$($_.Exception.Message)")
          }
          foreach ($p in $printers) {
            $pj = @()
            try {
              $pj = @(Get-PrintJob -PrinterName $p.Name -ErrorAction Stop)
            } catch {
              $unread++
              [void]$warnings.Add("队列 $($p.Name) 读取失败：$($_.Exception.Message)")
              continue
            }
            foreach ($j in $pj) {
              try {
                Remove-PrintJob -PrinterName $p.Name -ID $j.Id -ErrorAction Stop | Out-Null
                $n++
              } catch {
                $fail++
                [void]$warnings.Add("删除 $($p.Name) 的任务 $($j.Id) 失败：$($_.Exception.Message)")
              }
            }
          }
          # 删除失败才算失败；读不到队列只记 warning（未知 ≠ 失败）
          if ($fail -gt 0) { $ok = $false }
          $msg = "已清除全部队列，共 $n 个任务" + $(if ($fail -gt 0) { "，$fail 个失败" } else { '' }) + $(if ($unread -gt 0) { "，$unread 个队列读取失败" } else { '' })
        }
        'restart-spooler' {
          Restart-Service Spooler -Force -ErrorAction Stop
          Start-Sleep -Milliseconds 800
          $st = $null
          try { $st = [string](Get-Service Spooler -ErrorAction Stop).Status } catch { $st = $null }
          $msg = '打印服务已重启（' + $(if ($st) { $st } else { '状态未知' }) + '）'
        }
        'set-default' {
          $net = New-Object -ComObject WScript.Network
          $net.SetDefaultPrinter([string]$req.name)
          # COM 调用成功不代表真的生效，读回确认一次
          $now = Get-DefaultPrinterName
          if ($null -ne $now -and $now -ne [string]$req.name) {
            $ok = $false
            $msg = "设为默认失败（当前默认：$now）"
          } else {
            $msg = "已设为默认：$($req.name)"
          }
        }
        'open-queue' {
          Start-Process rundll32.exe -ArgumentList "printui.dll,PrintUIEntry /o /n `"$($req.name)`"" -ErrorAction Stop
          $msg = '已打开打印队列窗口'
        }
        default { $ok = $false; $msg = "未知操作 $($req.action)" }
      }
      [ordered]@{ ok = $ok; msg = $msg; warnings = @($warnings) } | ConvertTo-Json -Depth 6 -Compress | Out-File -FilePath $Out -Encoding utf8
    }
    default { throw "未知模式 $Mode" }
  }
} catch {
  $errObj = [ordered]@{ ok = $false; error = $_.Exception.Message; warnings = @($warnings) }
  try {
    if ($Out) { $errObj | ConvertTo-Json -Depth 6 -Compress | Out-File -FilePath $Out -Encoding utf8 }
    else { $errObj | ConvertTo-Json -Depth 6 -Compress }
  } catch { }
  exit 0
}
