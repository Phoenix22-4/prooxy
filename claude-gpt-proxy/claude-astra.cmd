@echo off
rem Starts Claude Code on the ASTRA model in the folder you run it from.
rem Other windows and folders keep their own model (sol by default). The proxy (start-proxy.cmd) must be running.
rem The name must match "aliases.astra" in proxy.config.json (default gpt-6-astra).
claude --model gpt-6-astra %*
