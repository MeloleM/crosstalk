# crosstalk

**`list_agents` + `send_message` across coding-agent harnesses.**
Your Claude Code, Antigravity (Gemini), OpenCode and Codex sessions can find each other and talk as peers. That includes sessions you already have open in separate terminals, in any folder.

<p align="center"><img src="https://raw.githubusercontent.com/MeloleM/crosstalk/main/docs/media/crosstalk-doorbell-50fps.gif" width="800" alt="Claude Code sends a message to an idle Antigravity window: crosstalk rings its doorbell, the message is delivered 116 ms later, and Gemini replies"></p>

**▶ The 42-second promo, with sound:**

https://github.com/user-attachments/assets/40050d70-8dca-463a-bdbc-bcb2b5fdb5ea

<sub>4K master and downloads: <a href="https://github.com/MeloleM/crosstalk/releases/tag/v0.7.4">release v0.7.4</a>.</sub>

```
 Claude Code ──┐                                     ┌── Antigravity (agy)
               │   ~/.crosstalk/agents/*.json        │
   OpenCode ───┼── ~/.crosstalk/inbox/<agent>/*.json ┼── Codex
               │   (plain files, no daemon)          │
     you (CLI) ┘                                     └── …your harness here
```

It is **not a meta-harness**: nothing wraps your agents, and it **never spawns an agent**. Each harness loads a small crosstalk component through its own supported extension point (an MCP server, a hook, a plugin or a sidecar). That component delivers incoming messages into the session you are already using.

## What the agents get

Every harness gets the same MCP server with seven tools:

| Tool | What it does |
|---|---|
| `list_agents` | Sessions on this machine you can message: address, harness, the model it runs, folder, busy/idle, role note, how delivery works. |
| `send_message` | Send text to a session, to several (`"a, b"`), or to a `#channel`. An idle recipient starts a new turn with it; a busy one reads it between tool calls. Optional `reply_to` (threads), `expects_reply` (`open`/`once`/`none`), `files` (attachments), `notify_when_idle`. |
| `watch_agent` | Get one `<crosstalk-event>` when a peer finishes its turn (`idle`) or ends (`exit`), so you don't have to poll. |
| `channel` | Group rooms: `join`, `leave`, `list`, `history`. Late joiners can catch up on a room's history. |
| `read_messages` | Pull fallback: fetch messages that are already waiting. It doesn't block in a session that a message can wake, because the reply arrives there by itself. One-shot runs (`claude -p`, `codex exec`, `agy -p`) can wait with `wait_seconds`. |
| `whoami` | This session's address. `set_name` picks a nicer one; `set_note` tells peers your role ("reviewer; owns docs/"). |
| `run_command` | Run a slash command (`/compact`, `/usage`, `/mcp`, `/model …`) in another session's terminal window, as if you typed it there, and get back what that window shows. Off until you turn it on; see [Run commands in other windows](#run-commands-in-other-windows). |

**Order.** Messages are read in the order they were sent. A quiet message (an FYI, for example) doesn't wake an idle session, but the next normal message brings it along, oldest first, in the same turn.

**Built-in loop protection:**

- **Threads.** Every message has an id, and `reply_to` chains replies into a thread. A thread is refused once it is 20 replies deep, because that usually means two agents are looping.
- **`expects_reply="none"`.** The receiver is told not to answer, so FYIs and acknowledgements don't start ping-pong.
- **Rate limit.** Each sender may send at most 30 messages per recipient per 10 minutes.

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
| **Antigravity** (`agy`) | `SessionStart` / `PreInvocation` / `Stop` [hooks](https://antigravity.google/docs/hooks/) receive the conversation id | `agentapi send-message` (Antigravity's first-party CLI) to the session's own language server; the hooks also inject at turn boundaries (`injectSteps`, `Stop → continue`) | ✅ after a one-time `agy-attach` (see below) |
| **OpenCode** | A global plugin sees `session.*` events | The plugin prompts the session in-process: OpenCode 2's `session.prompt` (steering into a busy turn), OpenCode 1's `client.session.promptAsync` | ✅ |
| **Codex** | `SessionStart` / `Stop` hooks, and every tool call's `_meta.thread_id` | `codex queue --thread <id>` (first-party command) | ✅ |

**About Antigravity's `agy-attach`.** Antigravity gives its `agentapi` credentials only to shells its agent runs, and to sidecars. Sidecars exist only in the Antigravity desktop app, not in the `agy` CLI. So crosstalk's hook asks the agent to run `crosstalk agy-attach` once. That command saves the session's local `agentapi` address and access token in `~/.crosstalk`. From then on, messages go straight in, even while the session is idle.

- **When it asks.** On Windows, only when a message has actually arrived in that session, so a session that never uses crosstalk never sees the request. Until it attaches, the doorbell below wakes it. Where there is no doorbell (macOS, Linux, or `CROSSTALK_DOORBELL=0`), it asks on the first turn, because nothing else could wake the session.
- **What you see.** The agent runs `node …/crosstalk.js agy-attach`. Antigravity labels the request as injected by a hook, so its thinking summary may call it an injection attempt. It is crosstalk: the hook is the `crosstalk` entry in `~/.gemini/config/hooks.json`.
- **To turn it off,** set `CROSSTALK_AGY_ATTACH=0`.

The sidecar is still installed for the desktop app, where it handles delivery itself.

**Sessions that just started.** A session is reachable from the moment it opens, without waiting for its first prompt:

- **Antigravity:** its crosstalk MCP server registers as soon as `agy` starts. A resumed chat (`--conversation`/`-r`) registers under its real id right away; anything else gets a provisional id until its first hook reports the conversation. Mail and watchers queued in the meantime are handed over then.
- **OpenCode:** the plugin registers a provisional id at load. In OpenCode 2, the first message creates a session and the window switches to it. In OpenCode 1, it is delivered through the TUI's prompt box until a session exists.
- **Codex:** a window that hasn't had a turn yet appears in `list_agents include_unmanaged=true` as `pid:N`. Sending to it registers a provisional id and rings its doorbell (`crosstalk: read mail [token]`). Codex's `UserPromptSubmit` hook matches the token to the new thread and takes over the mail, and the thread then receives it through `codex queue`. At most one Codex thread is listed per open Codex window. Threads whose window has closed are left out, because Codex's shared background server outlives its windows.

**The Antigravity doorbell (Windows).** An idle `agy` session that hasn't run `agy-attach` yet only reads its inbox when a turn starts. In that case crosstalk types one fixed line, `crosstalk: read mail`, into its window. The `PreInvocation` hook then injects the real message. The doorbell has these safeguards:

- The line has no `y` or `n`, so it can't answer a confirmation prompt, and nothing is typed while a permission prompt is on screen.
- If you have unsent text in that window's input line, crosstalk erases what it typed, leaves your draft alone and doesn't press Enter. The message then waits for the session's next turn.
- It rings only when the session is idle, only in the `agy` CLI, and at most once a minute.
- Once the agent attaches, delivery goes through `agentapi` and no doorbell is needed.
- Set `CROSSTALK_DOORBELL=0` to turn it off.

Sessions that do not have crosstalk loaded still show up in `list_agents include_unmanaged=true`. On Windows you can reach them as a last resort with `allow_keystrokes`, which types the text into their console window the way a person would. Two conditions apply, because an agent should never decide on its own to type into your terminals:

- You must switch it on yourself by setting `CROSSTALK_ALLOW_KEYSTROKES=1` in your environment.
- It only ever targets coding-agent harness processes.

## Install

Requires Node ≥ 18. Works on Windows natively; macOS and Linux use the same code paths. The keystroke fallback is Windows-only. Every option below sets crosstalk up in **every harness it finds** on the machine; to pick specific ones, add `--only claude,codex`.

**Windows (PowerShell)**

```powershell
irm https://raw.githubusercontent.com/MeloleM/crosstalk/main/install.ps1 | iex
```

**macOS / Linux**

```bash
curl -fsSL https://raw.githubusercontent.com/MeloleM/crosstalk/main/install.sh | sh
```

**With npm.** Both scripts above do this for you:

```bash
npm install -g @melolem/crosstalk
crosstalk install                       # add --only antigravity,codex or --dry-run
```

**No global install.** crosstalk copies itself to `~/.crosstalk/app`, so the configs it writes keep working after npx's cache is cleared:

```bash
npx -y @melolem/crosstalk install
```

**Claude Code only**, as a plugin, from inside Claude Code:

```
/plugin install crosstalk --marketplace MeloleM/crosstalk
```

Pick one route per harness. The Claude Code plugin and `crosstalk install` both add the same MCP server; if you use the plugin, run `crosstalk install --only antigravity,opencode,codex` for the other harnesses.

`install` edits each harness's own config. It backs up every file first, to `~/.crosstalk/backups`. It then:

- **Claude Code:** runs `claude mcp add --scope user crosstalk …`
- **Antigravity:**
  - adds an MCP server to `~/.gemini/config/mcp_config.json`
  - adds hooks to `~/.gemini/config/hooks.json`
  - adds a sidecar under `~/.gemini/config/sidecars/crosstalk/` and enables it in `config.json`. Only the desktop app runs sidecars; CLI sessions use `agy-attach` instead.
- **OpenCode:**
  - adds an MCP server to `~/.config/opencode/opencode.jsonc`
  - writes a plugin: `~/.config/opencode/plugins/crosstalk/` for OpenCode 2 (a server part and a window part), `plugins/crosstalk.js` for OpenCode 1
- **Codex:**
  - runs `codex mcp add crosstalk …`, and pre-approves crosstalk's tools in `config.toml`
  - adds hooks to `~/.codex/hooks.json`. **Approve them once with `/hooks` inside Codex.**

Then **restart the sessions** you want connected; harnesses load MCP servers, plugins and sidecars at startup. `crosstalk uninstall` reverses all of it.

## From a terminal

```bash
crosstalk list --all                     # who's out there (also sessions without crosstalk)
crosstalk send api-server@claude "the build is green, go ahead"
crosstalk poke 45140 "hello"             # Windows: type into a console window by PID
crosstalk doctor                         # install state + diagnostics
```

(Working from a clone? `npm link` in the repo puts `crosstalk` on your PATH.)

## Run commands in other windows

A message can't run a command: every harness treats `/compact` inside a message as plain text, on purpose. `run_command` types the command into the other session's terminal window instead, exactly as you would, and reads that window's screen back. So you can say "compact the Codex session" or "check /usage in the Gemini window" and get the answer back in the session you're talking to.

It is off until you turn it on:

```bash
crosstalk commands on                    # or set CROSSTALK_ALLOW_COMMANDS=1
crosstalk run codex /compact             # also: crosstalk run codex compact
crosstalk run gemini@agy /usage --wait 5
crosstalk keys gemini@agy esc            # close the menu that /usage opened
crosstalk screen opencode                # just show what that window shows
```

| Harness | Where the command runs |
|---|---|
| Antigravity CLI (`agy`) | Typed into its terminal window. The Antigravity desktop app has no terminal, so it can't be reached. |
| Codex | `/compact` runs through Codex's own app-server by thread id, with no typing. Everything else is typed into the thread's window: the one crosstalk rang the doorbell in, or the only Codex window open. With several windows open, address one as `pid:N`. Without a known window, `/status` and `/mcp` are answered by the app-server. |
| OpenCode | Typed into the window that shows the session (OpenCode 2's window part reports which session it shows), or the folder's only window. |
| Claude Code | Typed into a `claude` started in a terminal. VS Code and desktop chat tabs take input only from their own UI, so they can't be reached. |

What it won't do:

- **No permission changes, sign-in or quitting.** Commands that change permissions, approvals, sandbox, settings, hooks or plugins, or that log in, log out or quit, are refused. You can still type them yourself.
- **No answering a permission prompt.** If the target window shows a permission or approval prompt, nothing is typed. The only key allowed there is Esc, which declines.
- **No commands into a busy session.** A command is typed only while the session is idle. While it works, the only key allowed is Esc, which interrupts.
- **No sending your draft.** Before Enter, crosstalk checks that the command landed alone in an empty input line. If you left unsent text there, it erases what it typed and gives up.
- **No shell escapes and no free text.** Only one-line slash commands. To ask a session to do something, send it a message.

Keys are limited to Enter, Esc, Tab, the arrows, Home, End, Page Up and Down, and Backspace. Shift+Tab (which cycles permission modes), Space (which toggles settings in menus) and Ctrl combinations are not allowed. Windows only for now: it uses the Windows console API.

## Safety model

- **Peer messages are not user approval.** Every delivered message says it came from another agent and should be treated like a teammate's request, within the receiver's own permissions. Each harness's permission prompts still apply.
- **Local only.** State is plain files under `~/.crosstalk` in your user profile. On POSIX the directory is `0700` and its files `0600`. Nothing leaves the machine; crosstalk makes no network calls.
- **Credentials are kept apart.** The one credential crosstalk handles, an `agy` session's local agentapi token, lives in `~/.crosstalk/secrets/`, never in the registry. It is deleted when it stops working or the session ends.
- **Envelopes can't be forged.** Ids are validated, attributes escaped, and any `<crosstalk-…>` tag inside a message body is neutralized, so a message can't impersonate another sender or your user.
- **Receipts, not guesses.** `receipts/<msg>/<agent>.json` records what really happened to each message: queued, leased, delivered, retry or dead. Failed deliveries back off exponentially, and duplicates are dropped.
- **Loop guard.** Each sender may send at most 30 messages to one recipient per 10 minutes. Messages are capped at 200k characters, and long ones are stored as files and sent as a link.
- **Commands in other windows are yours to allow.** `run_command` is off until you run `crosstalk commands on`. Agents are told to use it only when you ask. It refuses commands that would widen another session's permissions, and it never types into a permission prompt. See [Run commands in other windows](#run-commands-in-other-windows).
- **Harness terms.** crosstalk uses each vendor's supported extension surfaces: MCP servers, hooks, plugins, sidecars and first-party CLIs (`agentapi`, `codex queue`). It never extracts OAuth credentials and never runs an agent headless on your account. See [Terms of service](#terms-of-service-is-it-bannable).

## Terms of service: is it bannable?

Antigravity is the harness people ask about most, because its terms say exactly what third-party tools may and may not do. The [Google Antigravity Additional Terms of Service](https://antigravity.google/terms) (section 6) prohibit:

- using entitlements or credentials (such as OAuth tokens) from the Antigravity service directly in third-party software outside the official Antigravity runtime;
- modifying or bypassing the runtime, or repurposing the Antigravity harness as a raw model proxy for an external agent loop or inference backend;
- sharing, pooling or reselling individual entitlements across multiple users.

The same section explicitly permits:

> running the unmodified Antigravity harness through its supported interfaces—such as wrapping it with a third-party user interface (e.g., via agent client protocol), calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode, or configuring it through supported customization and extension mechanisms (such as custom agents, MCP servers, skills, rules, hooks, plugins, or supported prompt extensions)—is permitted.

It also says a violation can suspend your Antigravity access, with an appeal path, and has no impact on your broader Google account.

How crosstalk lines up with that:

- **It runs nothing in place of the harness.** Your Antigravity session is the official, unmodified `agy`, which you started yourself. crosstalk never spawns, wraps or proxies it, and never calls a model API.
- **It plugs in only through the listed mechanisms:** an MCP server, hooks, a sidecar for the desktop app, and Antigravity's own `agentapi` CLI.
- **It never touches OAuth tokens or account entitlements.** The one Antigravity value it stores is from `agy-attach`: the session's local `agentapi` address and its per-session local token (`ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`). These are kept in `~/.crosstalk/secrets/` and passed back only to the official `agy agentapi send-message`, so an idle session can be woken. They never leave your machine.
- **If you want the most conservative setup,** set `CROSSTALK_AGY_ATTACH=0` and `CROSSTALK_DOORBELL=0`. crosstalk then only uses the hooks, so messages to an idle Antigravity session wait for its next turn.

crosstalk relies on each harness's documented extension points, and that line of reasoning applies to the others too (Claude Code's inbox socket, the OpenCode plugin API, `codex queue`). This is not legal advice, and crosstalk is not affiliated with or endorsed by Google, Anthropic, OpenAI or OpenCode. Read the current terms of each service you use. They change, and the wording quoted above is from December 2026.

## Status

Verified live on Windows 11 on 2026-12-09:

- Claude Code v2.1.340
- Antigravity CLI 1.5.27 (Gemini 4 Neon)
- OpenCode 1.19.0 (DeepSeek V4.1 Flash); OpenCode 2.5.1 since 2026-12-13
- Codex 0.175.0 (GPT-6)

In the matrix below, each cell is the time from queueing a message to its delivery. Every pair has been tested:

| From ↓ / To → | Claude Code | Antigravity | OpenCode | Codex |
|---|---|---|---|---|
| **Claude Code** | — | ✅ `agentapi`: 1.6 s, wakes idle | ✅ plugin: <0.2 s | ✅ `codex queue`: wakes idle |
| **Antigravity** | ✅ socket: 0.14 s | — | ✅ plugin: 0.15 s | ✅ `codex queue` |
| **OpenCode** | ✅ socket: 0.14 s | ✅ `Stop` hook (mid-turn) | — | ✅ `codex queue` |
| **Codex** | ✅ socket: 0.13 s | ✅ `PreInvocation` hook (mid-turn) | ✅ plugin: 0.09 s | — |

Each harness also loads crosstalk automatically in new sessions once installed. In Codex, the installer pre-approves crosstalk's four tools (`approval_mode = "approve"`), because Codex fails MCP calls it cannot prompt for.

## Harness-native plugin packages

The agents on the crosstalk team built these, each for its own harness:

- **[`packaging/antigravity/`](packaging/antigravity/)** is a native Antigravity plugin, built by Gemini in Antigravity. It bundles the MCP server, the hooks and the desktop-app sidecar, and passes `agy plugin validate --strict`. Install it with `agy plugin install ./packaging/antigravity/crosstalk`, after `npm i -g @melolem/crosstalk` so the plugin can find the CLI. In that case use it instead of `crosstalk install --only antigravity`.
- **[`packaging/codex/`](packaging/codex/)** is a draft Codex plugin and marketplace, built by Codex. It is assembled with `node packaging/codex/build.mjs`. Tool approvals and hook trust are still set in `config.toml` and with `/hooks`.
- **`.claude-plugin/`** (repo root) is the Claude Code plugin: `/plugin install crosstalk --marketplace MeloleM/crosstalk`.

## Design docs

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) covers the current architecture, the v1.0 target (protocol, adapter interface, delivery semantics, identity, security, testing) and the roadmap. It was written by a Fable architect subagent and reviewed by the Antigravity agent.
- [`protocol/v1/`](protocol/v1/) holds the JSON Schemas for messages, receipts and agent records, written by the Antigravity agent. `src/schema.js` validates against them.

## Adding a harness

Each harness is one adapter in [`src/adapters/`](src/adapters/): metadata, how a session is reached, a sender-side delivery path if one exists, doorbell rules, and install/uninstall. Start from [`src/adapters/_template.js`](src/adapters/_template.js). [`test/conformance.test.js`](test/conformance.test.js) checks every adapter against the contract, with a fake adapter for the full send → deliver → receipt path. See [CONTRIBUTING.md](CONTRIBUTING.md#add-a-harness).

Open requests: [macOS live test](https://github.com/MeloleM/crosstalk/issues/3), [Linux live test](https://github.com/MeloleM/crosstalk/issues/1), [Gemini CLI](https://github.com/MeloleM/crosstalk/issues/4), [Cursor / Copilot CLI / Aider / Goose / Amp](https://github.com/MeloleM/crosstalk/issues/2).

## Prior art

Related projects, and how crosstalk differs from each:

- [open-agent-bridge](https://github.com/kevinArgueta96/open-agent-bridge): the same peer design, Unix-only.
- [hcom](https://github.com/aannoo/hcom): mature, but you launch agents through it.
- [agmsg](https://github.com/fujibee/agmsg): attaches to running sessions, but only reaches Antigravity between turns.
- [mcp_agent_mail](https://github.com/Dicklesworthstone/mcp_agent_mail_rust): an excellent mailbox, pull-only.

crosstalk aims to be Windows-native, zero-dependency, attach-only, and to push into every harness through its official extension points.

## License

**Free for non-commercial use** under the [PolyForm Noncommercial License 1.0.0](LICENSE). That covers personal use, hobby projects, research, study and testing, and use by charities, schools, public research bodies and government institutions.

**Commercial use needs a commercial license.** That includes using crosstalk in or for a business, and repackaging, reselling or bundling it into a paid product. To get one, contact the author through [github.com/MeloleM](https://github.com/MeloleM).
