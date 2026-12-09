# Antigravity Native Plugin Packaging

`packaging/antigravity/crosstalk/` packages crosstalk's Antigravity integration as a native Antigravity plugin (`plugin.json`, `mcp_config.json`, `hooks.json`, `sidecars/crosstalk/sidecar.json`, and `scripts/crosstalk-entry.mjs`).

## Installing

### From a local clone
```bash
# 1. Make the crosstalk CLI discoverable (either npm link or crosstalk install)
npm link

# 2. Validate and install the Antigravity plugin
agy plugin validate --strict ./packaging/antigravity/crosstalk
agy plugin install ./packaging/antigravity/crosstalk
```

### From GitHub
```bash
agy plugin install https://github.com/MeloleM/crosstalk/tree/main/packaging/antigravity/crosstalk
```
*(Requires either `npm i -g @melolem/crosstalk` / `npm link` on the machine, `CROSSTALK_CLI`, `~/.crosstalk/install.json`, or a release build that bundles `bin/` + `src/` into `packaging/antigravity/crosstalk/vendor/`.)*

### In-repo / dev loading without copying
Add `packaging/antigravity` to `.agents/plugins.json` or `~/.gemini/config/plugins.json`:
```json
{
  "entries": [
    { "path": "/abs/path/to/crosstalk/packaging/antigravity" }
  ]
}
```
When loaded in-place from the repo, `scripts/crosstalk-entry.mjs` finds `../../../bin/crosstalk.js` directly.

## Notes on `PLUGIN_ROOT` and Limits

- **`agy plugin install` copies only the plugin directory** into `~/.gemini/config/plugins/crosstalk/` (read-only). Relative paths escaping the plugin (`../../bin/crosstalk.js`) break after install, which is why `scripts/crosstalk-entry.mjs` resolves `vendor/bin/crosstalk.js` -> `CROSSTALK_CLI` -> `../../../bin/crosstalk.js` -> `~/.crosstalk/install.json` -> `crosstalk` on `PATH`.
- **MCP vs Hooks path expansion**:
  - In `mcp_config.json`, `${PLUGIN_ROOT}` is expanded in `args`/`cwd`/`env` and exported as `PLUGIN_ROOT`.
  - In `hooks.json`, `${PLUGIN_ROOT}` is **not** string-substituted into `command`, because hooks already run with `<plugin_root>` as their working directory (so `node ./scripts/crosstalk-entry.mjs hook agy` works cross-platform). `PLUGIN_ROOT` is still present in the hook's env.
- **MCP server namespacing**: Antigravity namespaces plugin MCP servers as `<plugin>_<server>` (`crosstalk_crosstalk`).
- **Desktop sidecars**: Sidecars bundled in a plugin are disabled by default; users on the Antigravity Desktop App must enable `"sidecars": { "crosstalk/crosstalk": { "enabled": true } }` in `~/.gemini/config/config.json`.
- **No duplicate global config**: If installed via `agy plugin install`, do not also run `crosstalk install --only antigravity` (otherwise both the global config and plugin will register duplicate MCP servers and hooks).
