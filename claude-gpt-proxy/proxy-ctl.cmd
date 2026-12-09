@echo off
rem Control the running proxy from any window:  proxy-ctl status | refresh | refresh hard | stream on|off|auto | help
if not defined PROXY_PORT set PROXY_PORT=8787
if "%~1"=="" (
  echo Usage: proxy-ctl status ^| refresh ^| "refresh hard" ^| stream on^|off^|auto ^| help
  exit /b 1
)
if "%~2"=="" (
  curl.exe -s -m 10 "http://127.0.0.1:%PROXY_PORT%/admin/%~1"
) else (
  curl.exe -s -m 10 "http://127.0.0.1:%PROXY_PORT%/admin/%~1?arg=%~2"
)
if errorlevel 1 echo Could not reach the proxy. Is start-proxy.cmd running?
