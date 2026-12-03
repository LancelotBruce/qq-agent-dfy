@echo off
rem QQ Agent dfy setup launcher - double click to open the menu.
rem Pass args through: setup.cmd -Action status
setlocal
cd /d "%~dp0"
where pwsh >nul 2>nul
if errorlevel 1 goto use51
pwsh -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1" %*
goto done
:use51
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1" %*
:done
echo.
pause
