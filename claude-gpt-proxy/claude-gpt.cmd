@echo off
rem Optional launcher. settings.json already points Claude Code at the proxy, so plain "claude" works as well.
curl.exe -s -m 3 http://127.0.0.1:8787/health >nul 2>&1
if errorlevel 1 (
  echo Proxy is not running. Double-click start-proxy.cmd first.
  exit /b 1
)
set ANTHROPIC_BASE_URL=http://127.0.0.1:8787
claude %*
