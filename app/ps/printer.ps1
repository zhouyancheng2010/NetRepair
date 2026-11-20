param([string]$Mode = 'status', [string]$Out, [string]$Json)
$ErrorActionPreference = 'SilentlyContinue'

function Get-DefaultPrinterName {
  $dev = (Get-ItemProperty 'HKCU:\Software\Microsoft\Windows NT\CurrentVersion\Windows' -Name Device -ErrorAction SilentlyContinue).Device
  if ($dev) { return ($dev -split ',')[0] }
  return ''
}

try {
  switch ($Mode) {
    'status' {
      $default = Get-DefaultPrinterName
      $list = @(Get-Printer -ErrorAction SilentlyContinue | ForEach-Object {
        $jobs = @(Get-PrintJob -PrinterName $_.Name -ErrorAction SilentlyContinue)
        [ordered]@{
          name    = $_.Name
          driver  = [string]$_.DriverName
          port    = [string]$_.PortName
          shared  = [bool]$_.Shared
          shareName = [string]$_.ShareName
          status  = [string]$_.PrinterStatus
          jobs    = $jobs.Count
          jobNames = @($jobs | Select-Object -First 5 | ForEach-Object { $_.DocumentName })
          default = ($_.Name -eq $default)
          published = [bool]$_.Published
        }
      })
      $spooler = Get-Service Spooler -ErrorAction SilentlyContinue
      [ordered]@{
        computer = $env:COMPUTERNAME
        default  = $default
        spooler  = [string]$spooler.Status
        items    = $list
      } | ConvertTo-Json -Depth 6 -Compress | Out-File -FilePath $Out -Encoding utf8
    }
    'action' {
      $req = Get-Content -LiteralPath $Json -Raw -Encoding UTF8 | ConvertFrom-Json
      $ok = $true; $msg = '已执行'
      switch ($req.action) {
        'clear' {
          $jobs = @(Get-PrintJob -PrinterName $req.name -ErrorAction Stop)
          foreach ($j in $jobs) { Remove-PrintJob -PrinterName $req.name -ID $j.Id -ErrorAction SilentlyContinue | Out-Null }
          $msg = "已清除 $($jobs.Count) 个打印任务"
        }
        'clear-all' {
          $n = 0
          foreach ($p in Get-Printer -ErrorAction SilentlyContinue) {
            foreach ($j in @(Get-PrintJob -PrinterName $p.Name -ErrorAction SilentlyContinue)) {
              Remove-PrintJob -PrinterName $p.Name -ID $j.Id -ErrorAction SilentlyContinue | Out-Null
              $n++
            }
          }
          $msg = "已清除全部队列，共 $n 个任务"
        }
        'restart-spooler' {
          Restart-Service Spooler -Force -ErrorAction Stop
          Start-Sleep -Milliseconds 800
          $msg = '打印服务已重启（' + (Get-Service Spooler).Status + '）'
        }
        'set-default' {
          $net = New-Object -ComObject WScript.Network
          $net.SetDefaultPrinter([string]$req.name)
          $msg = "已设为默认：$($req.name)"
        }
        'open-queue' {
          Start-Process rundll32.exe -ArgumentList "printui.dll,PrintUIEntry /o /n `"$($req.name)`"" -ErrorAction Stop
          $msg = '已打开打印队列窗口'
        }
        default { $ok = $false; $msg = "未知操作 $($req.action)" }
      }
      [ordered]@{ ok = $ok; msg = $msg } | ConvertTo-Json -Compress | Out-File -FilePath $Out -Encoding utf8
    }
    default { throw "未知模式 $Mode" }
  }
} catch {
  [ordered]@{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress | Out-File -FilePath $Out -Encoding utf8
}
