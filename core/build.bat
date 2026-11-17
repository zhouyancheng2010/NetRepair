@echo off
setlocal
cd /d "%~dp0"
call "D:\Program Files\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat" >nul 2>&1
if errorlevel 1 (
  echo [ERROR] vcvars64.bat not found
  exit /b 1
)
echo [1/2] Compiling main.cpp ...
cl /nologo /std:c++17 /EHsc /O2 /W3 /DUNICODE /D_UNICODE /utf-8 main.cpp /Fe:NetRepair.exe /link iphlpapi.lib ws2_32.lib advapi32.lib shell32.lib netapi32.lib /SUBSYSTEM:CONSOLE
if errorlevel 1 (
  echo [ERROR] compile failed
  exit /b 1
)
echo [2/2] Cleaning ...
del /q *.obj 2>nul
echo.
echo BUILD OK
dir /b NetRepair.exe
