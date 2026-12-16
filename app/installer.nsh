; 安全卫士 - NSIS 自定义安装脚本
; 安装时写入右键菜单与 App Paths，卸载时清理

!macro customInit
  ; 安装前先结束正在运行的实例（便携版 / 旧版本）。
  ; 不结束的话：文件可能被占用，而且安装完成后自动启动会被单实例锁转发到旧进程，
  ; 用户看到的是"装完没反应"，会被当成安装失败。
  nsExec::Exec 'taskkill /f /im "安全卫士.exe"'
  Sleep 600
!macroend

!macro customUnInit
  ; 卸载前同样先结束进程，否则 exe 被占用删不掉
  nsExec::Exec 'taskkill /f /im "安全卫士.exe"'
  Sleep 600
!macroend

!macro customInstall
  ; ---------- App Paths（Win+R 直接输入「安全卫士」）----------
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\App Paths\安全卫士.exe" "" "$INSTDIR\安全卫士.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\App Paths\安全卫士.exe" "Path" "$INSTDIR"

  ; ---------- 右键菜单：文件夹空白处 ----------
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\SafeCenter" "MUIVerb" "安全卫士"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\SafeCenter" "Icon" "$INSTDIR\安全卫士.exe"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\SafeCenter" "SubCommands" ""
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\SafeCenter\shell\01open" "" "打开主界面"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\SafeCenter\shell\01open" "Icon" "$INSTDIR\安全卫士.exe"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\SafeCenter\shell\01open\command" "" '"$INSTDIR\安全卫士.exe" --view=network'
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\SafeCenter\shell\02network" "" "检测网络"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\SafeCenter\shell\02network" "Icon" "$INSTDIR\安全卫士.exe"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\SafeCenter\shell\02network\command" "" '"$INSTDIR\安全卫士.exe" --view=network'
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\SafeCenter\shell\03clean" "" "清理垃圾"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\SafeCenter\shell\03clean" "Icon" "$INSTDIR\安全卫士.exe"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\SafeCenter\shell\03clean\command" "" '"$INSTDIR\安全卫士.exe" --view=clean'

  ; ---------- 右键菜单：文件夹 ----------
  WriteRegStr HKCU "Software\Classes\Directory\shell\SafeCenter" "MUIVerb" "安全卫士"
  WriteRegStr HKCU "Software\Classes\Directory\shell\SafeCenter" "Icon" "$INSTDIR\安全卫士.exe"
  WriteRegStr HKCU "Software\Classes\Directory\shell\SafeCenter" "SubCommands" ""
  WriteRegStr HKCU "Software\Classes\Directory\shell\SafeCenter\shell\01open" "" "打开主界面"
  WriteRegStr HKCU "Software\Classes\Directory\shell\SafeCenter\shell\01open\command" "" '"$INSTDIR\安全卫士.exe" --view=network'
  WriteRegStr HKCU "Software\Classes\Directory\shell\SafeCenter\shell\02network" "" "检测网络"
  WriteRegStr HKCU "Software\Classes\Directory\shell\SafeCenter\shell\02network\command" "" '"$INSTDIR\安全卫士.exe" --view=network'
  WriteRegStr HKCU "Software\Classes\Directory\shell\SafeCenter\shell\03clean" "" "清理垃圾"
  WriteRegStr HKCU "Software\Classes\Directory\shell\SafeCenter\shell\03clean\command" "" '"$INSTDIR\安全卫士.exe" --view=clean'

  ; ---------- 右键菜单：驱动器 ----------
  WriteRegStr HKCU "Software\Classes\Drive\shell\SafeCenter" "MUIVerb" "安全卫士"
  WriteRegStr HKCU "Software\Classes\Drive\shell\SafeCenter" "Icon" "$INSTDIR\安全卫士.exe"
  WriteRegStr HKCU "Software\Classes\Drive\shell\SafeCenter" "SubCommands" ""
  WriteRegStr HKCU "Software\Classes\Drive\shell\SafeCenter\shell\01open" "" "打开主界面"
  WriteRegStr HKCU "Software\Classes\Drive\shell\SafeCenter\shell\01open\command" "" '"$INSTDIR\安全卫士.exe" --view=network'
  WriteRegStr HKCU "Software\Classes\Drive\shell\SafeCenter\shell\03clean" "" "清理垃圾"
  WriteRegStr HKCU "Software\Classes\Drive\shell\SafeCenter\shell\03clean\command" "" '"$INSTDIR\安全卫士.exe" --view=clean'
!macroend

!macro customUnInstall
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\SafeCenter"
  DeleteRegKey HKCU "Software\Classes\Directory\shell\SafeCenter"
  DeleteRegKey HKCU "Software\Classes\Drive\shell\SafeCenter"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\App Paths\安全卫士.exe"

  ; ---- 卸载清理：以前只删了右键菜单，计划任务/自启/脚本目录会留下来 ----
  ; 留下的 SafeCenter-NetGuard 每 5 分钟用 powershell 跑一次，卸载后仍会周期性弹出黑色窗口。
  nsExec::Exec 'schtasks /Delete /TN "SafeCenter-NetGuard" /F'
  nsExec::Exec 'schtasks /Delete /TN "SafeCenter-QuickAccessBackup" /F'
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "安全卫士"
  ; NSIS 没有 $PROGRAMDATA 变量，用 cmd 展开环境变量删除
  nsExec::Exec 'cmd /c rmdir /s /q "%ProgramData%\safe-center"'
  Delete "$APPDATA\safe-center\quickaccess\auto-backup.vbs"
  Delete "$APPDATA\safe-center\quickaccess\auto-backup.ps1"
!macroend
