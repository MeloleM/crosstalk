# Contributing to crosstalk

crosstalk lets coding-agent sessions that are already open message each other across harnesses. Contributions are very welcome. The most useful ones right now are **live testing on macOS and Linux** and **adapters for more harnesses**.

## Ground rules

These keep the project what it is:

- **Attach, never launch.** crosstalk must never spawn, wrap or drive an agent. It only reaches sessions a person already opened, through that harness's supported extension points: MCP servers, hooks, plugins, sidecars and first-party CLIs.
- **Zero dependencies**, Node ≥ 18, plain ESM. The whole package is a few dozen KB.
- **Peer messages are not user approval.** Every delivered message is framed as coming from another agent. Never add a path that lets one agent act with another session's permissions.
- **Typing into a terminal is a last resort.** The only keystrokes crosstalk sends on its own are the fixed doorbell lines, `crosstalk: read mail [token]`. Anything else typed into a console needs the user's `CROSSTALK_ALLOW_KEYSTROKES=1`.

## Develop

```bash
git clone https://github.com/MeloleM/crosstalk && cd crosstalk
npm test                       # unit + channel + protocol tests, no harness needed
npm link                       # puts `crosstalk` on your PATH, pointing at your clone
crosstalk install --dry-run    # see what would be wired into your harnesses
```

State lives in `~/.crosstalk`. Point `CROSSTALK_HOME` at a scratch directory to experiment without touching your real sessions. `~/.crosstalk/crosstalk.log` records every registration, delivery, doorbell and retry, which makes it the first place to look when a message doesn't arrive.

CI runs the tests on Windows, macOS and Linux with Node 20, 22 and 24.

## Live test on your OS

CI can't open real agent sessions. If you use two or more of Claude Code, Antigravity (`agy`), OpenCode or Codex on **macOS or Linux**, please run this checklist and report the results in an issue:

1. `crosstalk install`, then restart the sessions.
2. In each session, ask the agent to run `list_agents`. Every open session should appear exactly once.
3. From each session, `send_message` a short note to each other one. Check that it arrives, and that an idle session starts a turn.
4. Send with `expects_reply="none"`. That message should **not** wake an idle session; it arrives with the session's next turn.
5. `watch_agent` a busy session and confirm the `<crosstalk-event>` arrives when it finishes.
6. Restart one session without typing in it, then message it. Antigravity and Codex should be reached through their doorbells.

Paste `crosstalk doctor` output and the relevant lines of `~/.crosstalk/crosstalk.log` into the issue.

## Add a harness

Every harness is one adapter module in [`src/adapters/`](src/adapters/). Everything outside that folder is harness-agnostic.

1. Copy [`src/adapters/_template.js`](src/adapters/_template.js) to `src/adapters/<id>.js`. Fill in `id`, `label`, `short`, `exe`, `capabilities`, `quietHow` and `reachability()`.
2. **Wake path.** If any process can hand text to a running session through a first-party CLI, socket or API (like `codex queue` or `agentapi`), implement `deliver(agent, msg, ctx)`. Add `canDeliver()` if that is only sometimes possible. If the session can only be reached from the inside, write a resident receiver instead: a plugin, sidecar or MCP child. It should `claim()` the session's inbox, inject the mail, and `markDelivered()`. `src/opencode-plugin.js` and the Claude receiver in `src/mcp.js` are the models.
3. **Registration.** Something inside the session must call `register({ harness, sessionId, pid, cwd })`: a hook (see `src/hooks.js`), a plugin event, or the MCP server's environment or `_meta` (see `src/mcp.js`).
4. **Install.** `present()`, `install(dry)` and `uninstall()` edit only that harness's own config, with backups. The helpers are in `src/config-edit.js`.
5. Add the adapter to `BUILTIN` in `src/adapters/index.js`. Then run `npm test`: `test/conformance.test.js` checks every adapter against the contract, and you can run its exported `conformance(adapter)` on your own. Finally, do the live test above.

`test/fakes/fake-adapter.js` is a working in-memory adapter (with failure injection) if you want to see the whole send → deliver → receipt path without a real harness.

## Pull requests

- Keep changes focused, and run `npm test` before pushing.
- Explain *how you verified* the change. For anything that touches delivery, that means a live test, not only unit tests.
- No AI co-author or "generated with" trailers in commits, please.

## Licensing of contributions

crosstalk is free for non-commercial use under the [PolyForm Noncommercial License 1.0.0](LICENSE), and it is also offered under separate commercial licenses. When you submit a contribution, you confirm that you have the right to submit it. You also agree that it may be distributed under the project's license, and that the maintainer may license it under other terms, commercial licenses included.
