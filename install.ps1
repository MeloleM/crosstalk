# crosstalk installer for Windows.
#   irm https://raw.githubusercontent.com/MeloleM/crosstalk/main/install.ps1 | iex
# Needs Node.js 18+. Wires crosstalk into every coding-agent harness it finds
# (Claude Code, Antigravity, OpenCode, Codex); `crosstalk uninstall` reverts it.
$ErrorActionPreference = 'Stop'
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { Write-Host 'crosstalk needs Node.js 18 or newer: https://nodejs.org' -ForegroundColor Red; return }
$major = [int]((& node -p 'process.versions.node.split(".")[0]'))
if ($major -lt 18) { Write-Host "crosstalk needs Node.js 18+, found $(node --version)" -ForegroundColor Red; return }
Write-Host 'Installing crosstalk (npm global package) ...'
& npm install -g github:MeloleM/crosstalk --no-fund --no-audit
if ($LASTEXITCODE -ne 0) { Write-Host 'npm install failed' -ForegroundColor Red; return }
& crosstalk install
Write-Host "`nDone. Restart your agent sessions, then try:  crosstalk list --all"
