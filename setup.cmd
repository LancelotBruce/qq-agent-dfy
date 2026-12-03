@echo off
rem QQ Agent dfy setup launcher (repo root). Double click = menu; args pass through:
rem   setup.cmd -Action status
chcp 65001 >nul
setlocal
set "PS=powershell"
where pwsh >nul 2>nul && set "PS=pwsh"
"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\install\setup.ps1" %*
if "%~1"=="" pause
endlocal
