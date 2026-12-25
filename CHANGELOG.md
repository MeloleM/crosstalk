# Changelog

## 0.9.3
- **A message is always signed by the session that sent it.** An OpenCode reply could arrive signed by an unrelated Claude Code session, with the wrong harness label. OpenCode 2 runs one background server for all its windows. If that server was first started from a Claude Code session's shell, it inherited that session's identity from the environment and passed it on to every crosstalk server it ran. crosstalk now accepts a Claude identity only if that Claude session is what started it, and drops an inherited one. The same applies to Codex's shared server and to an `agy` window started that way.
- **Two OpenCode 2 sessions in one folder are told apart.** crosstalk now uses the session id that OpenCode sends with each tool call, instead of assuming the most recently active session.

## 0.9.2
From Gemini's feedback in a real session, where crosstalk's setup request looked like a prompt injection:
- **No more surprise command in new Antigravity sessions.** crosstalk used to ask the agent to run `agy-attach` on the first turn of every session, even ones that never used crosstalk. On Windows it now asks only once a message has actually arrived. Where there is no doorbell to wake the session (macOS, Linux, `CROSSTALK_DOORBELL=0`), it still asks on the first turn.
- **The request says what it is.** It names crosstalk and where its hook is configured, is marked optional, and no longer says "now". It also states what the command saves: the session's local `agentapi` address **and its access token**. The old text only mentioned the address.
- **`CROSSTALK_AGY_ATTACH=0`** turns the request off.
- **The doorbell no longer sends your draft.** It types on an empty input line only. If you have unsent text there, it erases its own line and leaves yours alone. It never types into a permission prompt. The sender is told why the window wasn't woken.
- **"Peer finished" notices wake an idle Antigravity session that hasn't attached.** They used to wait for its next turn.
- **`run_command`: the same command twice in a row works.** It was refused while the first one was still visible in the window's history.

## 0.9.1
- **Messages are read in the order they were sent.** A normal message used to overtake a quiet one sent before it, so a session could read the follow-up first and the earlier note after it. Now a message that starts a turn takes the waiting quiet mail along, oldest first, in one turn. This was wrong in every harness: Antigravity, Codex, OpenCode and Claude Code. A message that is retried after a failed delivery keeps its place too.
- **Agents no longer hang waiting for a reply.** `read_messages` with `wait_seconds` could block for up to 10 minutes. In Claude Code the reply was pushed into the session in the meantime, where it stayed unseen until the call timed out. `read_messages` now returns at once in any session that a message can wake, and says so. `send_message`, `watch_agent` and the server instructions tell agents to carry on or end their turn instead of waiting.
- One-shot runs (`claude -p`, `codex exec`, `agy -p`) exit when their turn ends, so they can still wait. In `claude -p` the waiting call now gets the message itself.
- Several messages waiting for a Codex or Antigravity session now arrive as one turn instead of one turn each.
- The Antigravity desktop sidecar no longer starts a turn for quiet mail.
- For adapter authors: `deliver(agent, msgs, ctx)` really gets the whole batch now, as the template already said.

## 0.9.0
- **Run commands in other windows (`run_command`, `crosstalk run`).** A new MCP tool types a slash command (`/compact`, `/usage`, `/status`, `/mcp`, `/model …`) into another session's terminal window, as if you typed it there, and reads that window's screen back. So "check /usage in the Gemini window" returns the answer to the session you asked. Messages can't do this, because every harness treats a command inside a message as plain text. `keys` presses keys there, such as Esc to close a menu or Enter to pick an item. With neither a command nor keys, it just returns the screen. From a terminal: `crosstalk run <to> /cmd`, `crosstalk keys <to> esc` and `crosstalk screen <to>`.
  - **Codex** `/compact` runs through the Codex app-server by thread id (`thread/compact/start`), with no typing. Other Codex commands are typed into the thread's window. Without a known window, `/status` and `/mcp` are answered by the app-server.
  - A Codex thread now remembers the window its doorbell rang in. OpenCode 2's window part reports which session each window shows. Codex busy/idle now comes from the daemon, so an interrupted turn no longer looks busy forever.
  - **Off until you turn it on** with `crosstalk commands on` (or `CROSSTALK_ALLOW_COMMANDS=1`). Commands are refused if they change permissions, approvals, sandbox, settings, hooks, key bindings or plugins, sign in or out, quit, turn on remote control or the microphone, send feedback or share links, or buy credits.
  - Nothing is typed into a permission prompt (only Esc, which declines) or into a busy session (only Esc, which interrupts).
  - Before pressing Enter, crosstalk checks that the command landed alone in an empty input line. If you left unsent text there, it erases what it typed and gives up.
  - Shift+Tab, Space and Ctrl keys are not allowed.
  - Not for VS Code or desktop chat tabs, which only take input from their own UI. Windows only for now.
- The Codex app-server client is shared (`src/adapters/codex-rpc.js`). The liveness check uses it too.
- **OpenCode 2 support.** OpenCode 2 runs one shared background server for all its windows and loads plugins differently. crosstalk now installs a plugin folder for it, `~/.config/opencode/plugins/crosstalk/`, with a server part and a window part. A message to a folder with no session yet creates one, the window switches to it, and a toast shows the arrival. Mail for a busy session steers into its current turn. Sessions are told apart by folder, not by process. A folder whose last window closed is no longer addressable. The installer picks the right layout for OpenCode 1 or 2.
- **Codex doorbell carries the mail.** When crosstalk rings a fresh Codex window, the waiting mail now rides in that first prompt, instead of costing a second turn.

## 0.8.8
- **Codex after a restart:** a closed window's thread stays loaded in the Codex daemon for a few minutes, so `folder@codex` could still point at it right after you restarted Codex. crosstalk now reads each loaded thread's metadata from the daemon (`thread/read`, metadata only) and, with N Codex windows open, treats only the N most recently active window threads as live. Subagent threads never count as windows, and a failed process scan hides nothing.

## 0.8.7
- **Antigravity shows the whole message.** The agy CLI draws the arrival notice as plain text that can't be expanded (Ctrl+O does nothing there), so the notice now carries the full message: a header line, then the text, indented, with its line breaks. Text over about 4,000 characters ends with a pointer to `crosstalk show <id>`.
- **`crosstalk show <message id>`** prints a message in full, with sender, recipient and reply status. Messages are kept for 7 days.

## 0.8.6
Fixes from Gemini's review of 0.8.4 and 0.8.5, and a closer look at what the Antigravity CLI shows:
- **Antigravity arrival line, chosen per window.** The interactive `agy` CLI only displays `errorMessage` steps, so CLI windows get the red line, which never reaches the model, followed by the message. `agy -p` runs get no line, so they can't be marked failed. The desktop app gets an inline `user_markdown` line, which it supports and the CLI ignores. The mode is detected once per Antigravity process.
- **Notices are never late:** the notice is written before the `agentapi` send and taken back if the send fails.
- **Codex:** a notice only appears for a prompt that IS a crosstalk delivery (anchored, valid id), not for one that merely quotes one; watch events are covered too.
- Ending a session clears its notices.

## 0.8.5
From a Claude Code session's field report:
- **Quiet messages no longer claim "delivered".** The status reads "queued (quiet)". When the recipient is idle, the sender is told it is NOT read yet and won't be until that session's next turn, and that resending with `priority="wake"` starts one now.
- **`list_agents` shows each peer's backlog,** for example "1 message waiting, not read yet (it is idle: quiet mail waits for its next turn)".
- **Antigravity: one window, one conversation.** An `agy` CLI process that registered several conversations (after `/new`, or a sub-conversation the agent started) only shows its most recently active one. The others are hidden, can't be messaged, and are retired after 30 idle minutes. Separate `agy` windows are separate processes and all stay reachable. The desktop app, which shows several conversations, is not affected.

## 0.8.4
- **You can see when a message arrives, in every harness.** Each arrival shows a line like `📨 crosstalk · message from x@claude: first words…`:
  - **Antigravity:** its UI showed nothing for an incoming message. Now its `PreInvocation` hook adds a display-only step (`errorMessage`, shown in red, never sent to the model) for every message, including ones delivered through `agentapi`. Verified live.
  - **Codex:** the hooks add a `systemMessage` notice for messages that arrive through `codex queue` and for mail they inject.
  - **OpenCode:** a toast in the TUI for each delivery.

## 0.8.3
- **Claude Code shows incoming crosstalk messages.** They now arrive in the shape Claude Code's own SendMessage uses (a single `<cross-session-message from-name="...">` block), so the VS Code panel shows a collapsible "Message from @sender: ..." row with the full message, like native peer messages. Before, it showed nothing for them. The text comes first, so it becomes the row's preview; crosstalk's ids and reply instructions follow inside the block. Message bodies can't open or close the block.

## 0.8.2
- **OpenCode:** the TUI now switches to the session crosstalk created, so you see the conversation. The plugin client in OpenCode 1.19 has no `tui.selectSession`, so crosstalk falls back to the `tui.session.select` event, then to the server route. Verified live.

## 0.8.1
- **OpenCode:** a message to an OpenCode window that has no session yet no longer goes through the TUI prompt box. Typing into the box broke delivery when the user was writing in it: the message landed in their draft unsent, but was logged as delivered. crosstalk now creates the session through the SDK, prompts it, and switches the TUI to it (`tui.selectSession`).

## 0.8.0
- **License: PolyForm Noncommercial 1.0.0.** crosstalk stays free for personal, hobby, research and educational use, and for non-profit and government organizations. Commercial use needs a commercial license from the author.
- CONTRIBUTING: contributions may also be licensed commercially by the maintainer.
- README: a 50 fps hero loop of a real doorbell delivery, and the 42-second promo video embedded as a player (also in [release v0.7.4](https://github.com/MeloleM/crosstalk/releases/tag/v0.7.4)). The code is identical to 0.7.4. (0.7.5 was tagged but never published to npm.)

## 0.7.4
Fixes from Gemini's review of 0.7.2 and 0.7.3:
- **Codex liveness comes from the daemon.** It is now asked which threads are loaded (`thread/loaded/list` over `codex app-server proxy`). That replaced 0.7.3's window-count guess, which could retire the thread of an open but long-idle window after `/new` in another one, and could hide every thread when the process scan failed. The guess remains as a fallback when the daemon can't be asked, but it only hides threads and never retires one. Codex one-shot subcommands (`queue`, `exec`, `mcp`, ...) no longer count as windows.
- **Names:** choosing or taking back a name is serialized across processes, so two sessions can't both take the same freed name. An alias shared by two sessions is reported as ambiguous.
- **OpenCode:** everything waiting goes into one prompt (one TUI submission before the first session exists).
- **Failed batches:** when a delivery fails, the rest of the batch waits out the same backoff instead of being retried right away. This applies to all harnesses.
- Tests set `CROSSTALK_CODEX_LOADED=0` so they never query a real Codex daemon.

## 0.7.3
- **Stable names.** A session that got a `-xxxx` suffix (because another session held `folder@harness` when it registered) takes the plain name back once it is free, and still answers to the suffixed name.
- **Codex leftovers.** Threads from closed Codex windows stay registered under the shared app-server daemon, which keeps running. They are no longer addressable (before, a send to `folder@codex` could reach a closed window's thread), and after 30 idle minutes they are retired, which frees the name for the live thread.
- **Models:** Claude Code's `<synthetic>` placeholder (written for interrupts and API errors) is no longer shown as a session's model.

## 0.7.2
- **OpenCode:** quiet mail now rides along with the wake message that starts a session's first turn. Before this, a quiet message that was waiting when OpenCode had no session yet arrived as a separate prompt. Found in the live smoke test after the 0.7.1 restart.
- `test/opencode-plugin.test.js` runs the plugin against a fake OpenCode SDK client: quiet mail never wakes an idle session and rides along with the next wake, both before the first session exists and after.

## 0.7.1
- `list_agents`, `whoami` and the CLI show the **model** each session runs. Each value is read from what the harness itself records, not from the agent's self-report:

  | Harness | Source |
  |---|---|
  | Claude Code | the session transcript |
  | Antigravity | the conversation's transcript |
  | Codex | `_meta` on every tool call (model and reasoning effort) |
  | OpenCode | assistant-message events in the plugin |

## 0.7.0
- **Adapters.** Each harness is one module in `src/adapters/`, and the core no longer branches on harness names.
- **Contributor kit.** `src/adapters/_template.js` and `test/fakes/fake-adapter.js`, plus `test/conformance.test.js`, which every adapter must pass.

## 0.6.1
- Sessions running an older crosstalk than the installed one are flagged in `list_agents` ("restart that session to update").

## 0.6.0
- **Quiet messages** (`priority: wake | quiet`). Quiet mail never wakes anyone; it rides along with the recipient's next turn. FYIs (`expects_reply="none"`) and un-mentioned room posts are quiet by default.
- **CI** on Windows, macOS and Linux with Node 20, 22 and 24.
- **Fixes:**
  - FIFO order is kept for messages queued in the same millisecond.
  - Session names work with either path separator.

## 0.5.1
- Fresh Codex windows are reachable before their first prompt: a doorbell line with a token, adopted by the `UserPromptSubmit` hook.
- Codex's background daemon is not listed as a session, and closed windows' threads are hidden.

## 0.5.0
- **Fixes from the architecture review:**
  - Hashed agent ids (time-ordered Codex ids no longer collide).
  - Envelope hardening: ids are validated, attributes escaped, and tags inside bodies neutralized.
  - Typing into consoles requires the user's `CROSSTALK_ALLOW_KEYSTROKES=1`.
- **Delivery receipts**, retry backoff and duplicate dropping.
- **Credentials** live in `~/.crosstalk/secrets/`.
- **Resident pumps** deliver watcher events and retries for Codex and attached Antigravity sessions.
- **Protocol schemas** in `protocol/v1/`; architecture doc in `docs/ARCHITECTURE.md`.

## 0.4.0
- Sessions are reachable from startup:
  - Antigravity registers when its window opens.
  - The Antigravity **doorbell** (`crosstalk: read mail`) starts a turn in an idle, un-attached window.
  - OpenCode delivers through its prompt box before a session exists.

## 0.3.0
- Reply threads with a 20-hop loop guard, and `expects_reply`.
- `watch_agent` (idle/exit notifications).
- `#channels` with history.
- File attachments and role notes.

## 0.2.0
- One-line installers (`install.ps1`, `install.sh`, npm, npx) and a Claude Code plugin.
- **Fixes from the first peer review:**
  - A failed delivery no longer loses the rest of its batch.
  - A `Stop` hook never overrides a user's cancel.
  - Private state permissions, a registry lock, and Windows rename retries.

## 0.1.0
- `list_agents` / `send_message` / `read_messages` / `whoami` across Claude Code, Antigravity, OpenCode and Codex.
- Every harness receives through its own supported extension point; nothing spawns an agent.
