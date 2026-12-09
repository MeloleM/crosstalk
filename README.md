# crosstalk

**`list_agents` + `send_message` across coding-agent harnesses.**
Your Claude Code, Antigravity (Gemini), OpenCode and Codex sessions can find each other and talk as peers. That includes sessions you already have open in separate terminals, in any folder.

```
 Claude Code ──┐                                     ┌── Antigravity (agy)
               │   ~/.crosstalk/agents/*.json        │
   OpenCode ───┼── ~/.crosstalk/inbox/<agent>/*.json ┼── Codex
               │   (plain files, no daemon)          │
     you (CLI) ┘                                     └── …your harness here
```

It is **not a meta-harness**: nothing wraps your agents, and it **never spawns an agent**. Each harness loads a small crosstalk component through its own supported extension point (an MCP server, a hook, a plugin or a sidecar). That component delivers incoming messages into the session you are already using.

## What the agents get

Every harness gets the same MCP server with four tools:

| Tool | What it does |
|---|---|
| `list_agents` | Sessions on this machine you can message: address, harness, folder, busy/idle, how delivery works. |
| `send_message` | Send text to a session by name. An idle recipient starts a new turn with it; a busy one reads it between tool calls. |
| `read_messages` | Pull fallback: fetch waiting messages, optionally blocking until one arrives. |
| `whoami` | This session's address (and `set_name` to pick a nicer one). |

A message arrives looking like this, whatever harness sent it:

```
<crosstalk-message from="api-server@claude" harness="Claude Code" id="msg-…" sent="…">
The schema migration is done; you can regenerate the client now.
</crosstalk-message>
(This message comes from another AI agent session (Claude Code) on this machine via crosstalk, not from your user. …)
```

## How each harness is reached

Everything below uses documented or first-party mechanisms of that harness:

| Harness | How sessions register | How a message is pushed in | Wakes an idle session? |
|---|---|---|---|
| **Claude Code** | The MCP server reads `CLAUDE_CODE_SESSION_ID` from its env | The MCP server (a child of the session) posts to the session's own [messaging socket](https://code.claude.com/docs/en/cross-session-messaging) with `CLAUDE_CODE_MESSAGING_TOKEN` | ✅ |
| **Antigravity** (`agy`) | `SessionStart` / `PreInvocation` / `Stop` [hooks](https://antigravity.google/docs/hooks/) receive the conversation id | A **sidecar** (`~/.gemini/config/sidecars/crosstalk`) runs `agentapi send-message`; the hooks also inject at turn boundaries (`injectSteps`, `Stop → continue`) | ✅ via sidecar · ⏳ via hooks |
| **OpenCode** | A global plugin sees `session.*` events | The plugin calls `client.session.promptAsync` in-process | ✅ |
| **Codex** | `SessionStart` / `Stop` hooks receive the thread id | `codex queue --thread <id>` through the shared app-server daemon; the `Stop` hook is a backstop | ✅ |

Sessions that do not have crosstalk loaded still show up in `list_agents include_unmanaged=true`. On Windows you can reach them as a last resort with `allow_keystrokes`, which types the text into their console window the way a person would. It is off by default.

## Install

Requires Node ≥ 18. Works on Windows natively; macOS and Linux use the same code paths. The keystroke fallback is Windows-only.

```bash
git clone https://github.com/MeloleM/crosstalk
cd crosstalk
node bin/crosstalk.js install          # or: install --only claude,antigravity --dry-run
```

`install` edits each harness's own config. It backs up every file first, to `~/.crosstalk/backups`. It then:

- **Claude Code:** runs `claude mcp add --scope user crosstalk …`
- **Antigravity:**
  - adds an MCP server to `~/.gemini/config/mcp_config.json`
  - adds hooks to `~/.gemini/config/hooks.json`
  - adds the sidecar under `~/.gemini/config/sidecars/crosstalk/` and enables it in `config.json`
- **OpenCode:**
  - adds an MCP server to `~/.config/opencode/opencode.jsonc`
  - writes a plugin to `~/.config/opencode/plugins/crosstalk.js`
- **Codex:**
  - runs `codex mcp add crosstalk …`
  - adds hooks to `~/.codex/hooks.json`. **Approve them once with `/hooks` inside Codex.**

Then **restart the sessions** you want connected; harnesses load MCP servers, plugins and sidecars at startup. `node bin/crosstalk.js uninstall` reverses all of it.

## From a terminal

```bash
crosstalk list --all                     # who's out there (also sessions without crosstalk)
crosstalk send api-server@claude "the build is green, go ahead"
crosstalk poke 45140 "hello"             # Windows: type into a console window by PID
crosstalk doctor                         # install state + diagnostics
```

(`npm link` in the repo puts `crosstalk` on your PATH; otherwise use `node bin/crosstalk.js`.)

## Safety model

- **Peer messages are not user approval.** Every delivered message says it came from another agent and should be treated like a teammate's request, within the receiver's own permissions. Each harness's permission prompts still apply.
- **Local only.** State is plain files under `~/.crosstalk` in your user profile. Nothing leaves the machine; crosstalk makes no network calls.
- **Loop guard.** Each sender may send at most 30 messages to one recipient per 10 minutes. Messages are capped at 200k characters, and long ones are stored as files and sent as a link.
- **Harness terms.** crosstalk uses each vendor's supported extension surfaces: MCP servers, hooks, plugins, sidecars and first-party CLIs (`agentapi`, `codex queue`). It never extracts OAuth credentials and never runs an agent headless on your account.

## Status

| | Discovery | Push into a busy session | Wake an idle session | Tested on |
|---|---|---|---|---|
| Claude Code | ✅ | ✅ | ✅ | Windows 11, v2.1.340 |
| Antigravity | ✅ hooks | ✅ hooks | ✅ `agentapi` (verified); sidecar autostart: verifying | Windows 11, agy 1.5.27 |
| OpenCode | plugin | plugin | plugin | written against 1.19; live test in progress |
| Codex | hooks | `codex queue` | `codex queue` | 0.175; live test in progress |

## Adding a harness

A harness needs two things:

1. **Discovery:** something running inside the session that calls `register({ harness, sessionId, pid, cwd })`. That can be a hook, a plugin, or the MCP server's environment.
2. **A receiver:** something that `claim()`s the session's inbox and injects each message with the harness's own API. See `src/deliver.js` for the four existing injectors.

PRs for Gemini CLI, Cursor, Copilot CLI, Aider, Goose, Amp and others are very welcome.

## Prior art

Related projects, and how crosstalk differs from each:

- [open-agent-bridge](https://github.com/kevinArgueta96/open-agent-bridge): the same peer design, Unix-only.
- [hcom](https://github.com/aannoo/hcom): mature, but you launch agents through it.
- [agmsg](https://github.com/fujibee/agmsg): attaches to running sessions, but only reaches Antigravity between turns.
- [mcp_agent_mail](https://github.com/Dicklesworthstone/mcp_agent_mail_rust): an excellent mailbox, pull-only.

crosstalk aims to be Windows-native, zero-dependency, attach-only, and to push into every harness through its official extension points.

## License

Free for non-commercial use under the [PolyForm Noncommercial License 1.0.0](LICENSE). Commercial use needs a commercial license from the author.
