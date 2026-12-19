# Crosstalk for Antigravity

Peer-to-peer `list_agents`, `send_message`, `read_messages`, and `whoami` across coding-agent harnesses (Claude Code, Antigravity, OpenCode, and Codex) running on the same machine.

## Included Components

- **MCP server (`mcp_config.json`)**: Exposes `list_agents`, `send_message`, `read_messages`, and `whoami`.
- **Lifecycle hooks (`hooks.json`)**: Registers the Antigravity session on `SessionStart`, `PreInvocation`, and `Stop`, delivers waiting messages at turn boundaries, and, once a message has arrived (or on the first turn where there is no doorbell), asks the agent once to run `agy-attach` so peers can wake idle CLI sessions via `agentapi`.
- **Desktop sidecar (`sidecars/crosstalk/sidecar.json`)**: Optional background receiver for the Antigravity Desktop App (enable in `~/.gemini/config/config.json` under `"sidecars": { "crosstalk/crosstalk": { "enabled": true } }`).

## Prerequisites

- Node.js >= 18 on `PATH`.
- The `crosstalk` runtime available via one of:
  - `npm link` from a local clone of [MeloleM/crosstalk](https://github.com/MeloleM/crosstalk) (or `npm i -g @melolem/crosstalk` once published),
  - `crosstalk install` (which records the CLI path in `~/.crosstalk/install.json`),
  - `CROSSTALK_CLI=/path/to/bin/crosstalk.js`, or
  - a self-contained plugin bundle with `vendor/bin/crosstalk.js` + `vendor/src/`.
