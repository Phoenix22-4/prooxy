@echo off
node "%~dp0tests\run-tests.js" && node "%~dp0tests\v6-tests.js" && node "%~dp0tests\cli-v6-tests.js"
pause
