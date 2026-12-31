#!/usr/bin/env sh
# macOS / Linux installer for Claude GPT Proxy (and Claude Code if it is missing).
set -e
command -v node >/dev/null 2>&1 || { echo "Install Node.js 18 or newer first: https://nodejs.org"; exit 1; }
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 18 ] || { echo "Node.js 18 or newer is required."; exit 1; }
command -v claude >/dev/null 2>&1 || npm install -g @anthropic-ai/claude-code
npm install -g github:Phoenix22-4/prooxy
echo "Installed. Now run:  claude-proxy start"
