@echo off
REM ????????????? VS Code cppvsdbg ????
setlocal
cd /d "%~dp0"
call "D:\Program Files\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat" >nul 2>&1
if errorlevel 1 (
  echo [ERROR] vcvars64.bat not found
  exit /b 1
)
echo [1/2] Compiling debug build ...
cl /nologo /std:c++17 /EHsc /Od /Zi /W3 /DUNICODE /D_UNICODE /utf-8 main.cpp ^
   /Fe:NetRepair-debug.exe /Fd:NetRepair-debug.pdb ^
   /link /DEBUG /SUBSYSTEM:CONSOLE iphlpapi.lib ws2_32.lib advapi32.lib shell32.lib
if errorlevel 1 (
  echo [ERROR] compile failed
  exit /b 1
)
echo [2/2] Cleaning ...
del /q *.obj 2>nul
echo.
echo BUILD OK  -^>  NetRepair-debug.exe + NetRepair-debug.pdb
