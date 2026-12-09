#!/bin/sh
# crosstalk installer for macOS / Linux.
#   curl -fsSL https://raw.githubusercontent.com/MeloleM/crosstalk/main/install.sh | sh
# Needs Node.js 18+. Wires crosstalk into every coding-agent harness it finds
# (Claude Code, Antigravity, OpenCode, Codex); `crosstalk uninstall` reverts it.
set -e
if ! command -v node >/dev/null 2>&1; then
  echo "crosstalk needs Node.js 18 or newer: https://nodejs.org" >&2; exit 1
fi
major=$(node -p 'process.versions.node.split(".")[0]')
if [ "$major" -lt 18 ]; then
  echo "crosstalk needs Node.js 18+, found $(node --version)" >&2; exit 1
fi
echo "Installing crosstalk (npm global package) ..."
npm install -g github:MeloleM/crosstalk --no-fund --no-audit
crosstalk install
printf '\nDone. Restart your agent sessions, then try:  crosstalk list --all\n'
