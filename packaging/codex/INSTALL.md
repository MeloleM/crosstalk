# Codex plugin package

This local marketplace packages crosstalk's Codex MCP server and lifecycle hooks. Node.js 18 or newer must be available on `PATH`.

From the repository root, assemble the plugin runtime and register the local marketplace:

```powershell
node packaging/codex/build.mjs
codex plugin marketplace add ./packaging/codex
codex plugin add crosstalk@crosstalk-local
```

Restart Codex after installing. Review and trust the plugin hooks in `/hooks` before expecting them to run. Re-run the build command after updating the repository's `src/` or `bin/` files.

The plugin cannot bundle tool approval defaults. To pre-approve the crosstalk MCP tools, add this to the user's Codex `config.toml` (adjust `crosstalk-local` if the marketplace name changes):

```toml
[plugins."crosstalk@crosstalk-local".mcp_servers.crosstalk]
enabled = true
default_tools_approval_mode = "approve"
```

Without that setting, Codex applies its normal MCP approval behavior. Hooks also remain subject to Codex's trust review.
