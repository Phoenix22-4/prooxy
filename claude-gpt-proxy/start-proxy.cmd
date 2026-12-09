@echo off
title Claude Code Proxy v5.1 (leave this window open)
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo Node.js is not installed. Install Node 18 or newer from https://nodejs.org
  pause
  exit /b 2
)
rem Run claude-proxy start from any folder to enter or reuse your provider settings.
rem This launcher reads your saved proxy config before checking environment variables.
if not defined UPSTREAM_MODEL if not defined ANTHROPIC_MODEL set UPSTREAM_MODEL=gpt-6.2-sol
rem Optional: models you can pick with /model inside Claude Code
rem set PROXY_MODELS=gpt-6.2-sol
rem Optional: faster / cheaper replies and fewer rate-limit hits (low | medium | high)
rem set UPSTREAM_REASONING_EFFORT=low
rem Optional: stream mode to the provider: auto (default) | on | off   (can also be changed live: type "stream off")
rem set UPSTREAM_STREAM=auto
:run
node claude-gpt-proxy.js
set CODE=%ERRORLEVEL%
if "%CODE%"=="0" goto :end
if "%CODE%"=="2" goto :end
echo.
echo Proxy stopped unexpectedly (code %CODE%). Restarting in 3 seconds... close this window to stop.
timeout /t 3 >nul
goto :run
:end
echo.
echo Proxy stopped.
if defined CCP_LAUNCHED exit /b 0
pause
