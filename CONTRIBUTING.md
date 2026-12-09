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

See [docs/ARCHITECTURE.md §2.2](docs/ARCHITECTURE.md) for the adapter interface. In short, a harness needs two things:

1. **Identity and registration.** Something inside the session (an MCP env var, a hook payload or a plugin event) that can call `register({ harness, sessionId, pid, cwd })`.
2. **A receiver.** Something that `claim()`s the session's inbox, injects each message through the harness's own API, then calls `markDelivered()`. Support `includeQuiet` so quiet mail rides the session's next natural turn instead of waking it.

Copy the closest existing harness (`src/hooks.js` and `src/opencode-plugin.js` are good templates), add an `install`/`uninstall` entry in `src/install.js`, and add tests. Wanted: Gemini CLI (API-key users), Cursor CLI, GitHub Copilot CLI, Aider, Goose, Amp.

## Pull requests

- Keep changes focused, and run `npm test` before pushing.
- Explain *how you verified* the change. For anything that touches delivery, that means a live test, not only unit tests.
- No AI co-author or "generated with" trailers in commits, please.
