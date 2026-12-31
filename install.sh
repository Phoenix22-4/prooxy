#!/usr/bin/env sh
# Installs Claude GPT Proxy for the current user on Linux or macOS (Node.js 18+ needed).
#   curl -fsSL https://raw.githubusercontent.com/Phoenix22-4/prooxy/main/install.sh | sh
# Update later with:  claude-proxy update
set -eu
REPO="${CCP_REPO:-Phoenix22-4/prooxy}"; BRANCH="${CCP_BRANCH:-main}"
DEST="${CCP_INSTALL_DIR:-$HOME/.local/share/claude-gpt-proxy}"; BIN="${CCP_BIN_DIR:-$HOME/.local/bin}"
command -v node >/dev/null 2>&1 || { echo "Install Node.js 18 or newer first (https://nodejs.org)."; exit 1; }
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 18 ] || { echo "Node.js 18 or newer is needed."; exit 1; }
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
echo "Downloading github.com/$REPO ($BRANCH)..."
if command -v curl >/dev/null 2>&1; then curl -fsSL "https://github.com/$REPO/archive/refs/heads/$BRANCH.zip" -o "$TMP/r.zip"; else wget -q "https://github.com/$REPO/archive/refs/heads/$BRANCH.zip" -O "$TMP/r.zip"; fi
command -v unzip >/dev/null 2>&1 || { echo "Install unzip first."; exit 1; }
unzip -q "$TMP/r.zip" -d "$TMP"
SRC="$(ls -d "$TMP"/*/claude-gpt-proxy | head -1)"; [ -f "$SRC/cli.js" ] || { echo "The download does not contain claude-gpt-proxy/cli.js"; exit 1; }
mkdir -p "$DEST" "$BIN"
# keep the user's settings, keys and logs
for keep in proxy.config.json keys logs; do [ -e "$DEST/$keep" ] && mv "$DEST/$keep" "$TMP/keep-$keep" || true; done
rm -rf "$DEST/lib" && cp -R "$SRC/." "$DEST/"
for keep in proxy.config.json keys logs; do [ -e "$TMP/keep-$keep" ] && { rm -rf "$DEST/$keep"; mv "$TMP/keep-$keep" "$DEST/$keep"; } || true; done
chmod +x "$DEST/cli.js" 2>/dev/null || true
ln -sf "$DEST/cli.js" "$BIN/claude-proxy"; ln -sf "$DEST/cli.js" "$BIN/cproxy"
echo "Installed in $DEST"
case ":$PATH:" in *":$BIN:"*) ;; *) echo "Add this to your shell profile, then open a new terminal:  export PATH=\"\$PATH:$BIN\"" ;; esac
echo "Next:  claude-proxy provider add   then   claude-proxy start"
