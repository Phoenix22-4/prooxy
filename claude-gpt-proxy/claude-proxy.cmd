@echo off
rem claude-proxy works from PowerShell and Command Prompt after installation.
if /i "%~1"=="uninstall" goto uninstall
node "%~dp0cli.js" %*
exit /b %ERRORLEVEL%

:uninstall
setlocal
set "CCP_UNINSTALL_LAUNCHER=%~f0"
node "%~dp0cli.js" %*
if errorlevel 1 exit /b %ERRORLEVEL%
if exist "%~dp0cli.js" exit /b 0
rem End this batch context before deleting its file so cmd does not reopen it.
(goto) 2>nul & del "%~f0"
