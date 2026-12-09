@echo off
rem Starts Claude Code on your main (sol) model: the ANTHROPIC_MODEL Windows variable.
if defined ANTHROPIC_MODEL (claude --model %ANTHROPIC_MODEL% %*) else (claude %*)
