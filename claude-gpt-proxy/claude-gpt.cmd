@echo off
rem Use the same connection and compaction settings as claude-proxy claude.
node "%~dp0cli.js" claude %*
exit /b %ERRORLEVEL%
