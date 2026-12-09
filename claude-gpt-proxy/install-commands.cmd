@echo off
setlocal
rem Installs for the current Windows user. Use --no-pause from a terminal or script.
node "%~dp0cli.js" install
set "INSTALL_EXIT=%ERRORLEVEL%"
if /i not "%~1"=="--no-pause" pause
exit /b %INSTALL_EXIT%
