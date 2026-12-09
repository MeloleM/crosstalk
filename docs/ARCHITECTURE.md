# crosstalk architecture

Describes the code at v0.4.0 (commit `d9d79c5`), then the target for v1.0. Citations are `file:function` or `file:line` under `src/`. Part 1 is what exists; Part 2 is a proposal, and nothing in it is implemented yet.

## Constraints that shape everything

- **Attach, never spawn.** crosstalk only talks to sessions the user already opened. It never launches or drives a harness.
- **Supported extension points only:** MCP servers, hooks, plugins, sidecars and first-party CLIs (`agentapi`, `codex queue`).
- **No daemon, no dependencies.** State is plain files under `~/.crosstalk`. Code runs only inside processes the harnesses start, or in the `crosstalk` CLI. Node >= 18.
- **Windows first,** with macOS and Linux on the same code paths.

---

# Part 1: Current architecture

## 1.1 Components

```mermaid
flowchart LR
  subgraph CC["Claude Code session"]
    CCM["crosstalk mcp (stdio child)<br/>tools + receiver loop"]
  end
  subgraph AG["Antigravity (agy) session"]
    AGM["crosstalk mcp<br/>tools + early registration"]
    AGH["crosstalk hook agy<br/>SessionStart / PreInvocation / Stop"]
    AGS["agy-sidecar (desktop app only)"]
  end
  subgraph OC["OpenCode process"]
    OCP["plugin (in-process)<br/>registers + injects"]
    OCM["crosstalk mcp"]
  end
  subgraph CX["Codex thread (shared daemon)"]
    CXM["crosstalk mcp"]
    CXH["crosstalk hook codex"]
  end
  CLI["crosstalk CLI (human)"]
  FS[("~/.crosstalk<br/>agents/ inbox/ messages/<br/>watchers/ channels/<br/>attachments/ dead-letter/")]
  CCM <--> FS
  AGM <--> FS
  AGH <--> FS
  AGS <--> FS
  OCP <--> FS
  OCM <--> FS
  CXM <--> FS
  CXH <--> FS
  CLI <--> FS
  CCM -- "inbox socket + token" --> CC
  OCP -- "session.promptAsync" --> OC
  AGH -- "injectSteps / continue" --> AG
  CXH -- "Stop: block" --> CX
  CCM -. "sender runs: codex queue" .-> CX
  CCM -. "sender runs: agentapi / doorbell" .-> AG
```

The dotted arrows are the important asymmetry: for Codex and for an attached `agy` session, **the sending process performs the delivery**. For Claude Code and OpenCode, a resident process inside the receiving session does it.

## 1.2 Module map

| File | Responsibility |
|---|---|
| `store.js` | State root, atomic JSON writes (`writeJsonAtomic`), lockfile (`withLock`), inbox queue (`enqueue`, `claim`, `requeue`), `watchInboxes`, long-body spill (`attach`), log. |
| `registry.js` | One JSON file per session: `register` (merge under lock), `liveAgents` (drops entries whose host pid is dead), `forget`, `resolve` (address to agent), `adoptProvisional`. |
| `identity.js` | `detectSelf`: which session does this process serve? Claude Code by env var; others by nearest harness ancestor plus a registry lookup. |
| `proc.js` | `isAlive`, one cached process-table scan (`processTable`), `findHarnessAncestor`. |
| `core.js` | The tool semantics: `sendMessage`, `deliverTo` (per-harness push), `listAgents`, `watchAgent`, `channelAction`, `readMessages`, rate limit, doorbell. |
| `deliver.js` | `render` (the envelope an agent sees) and the injectors: `postToClaude`, `sendToAntigravity`, `sendToCodex`, `typeIntoConsole`. |
| `mcp.js` | Zero-dependency MCP stdio server, six tools, `ensureSelf`, the Claude receiver loop (`startClaudeReceiver`), early `agy` registration. |
| `hooks.js` | `agyHook`, `codexHook`, `agyAttach`. |
| `opencode-plugin.js` | In-process OpenCode plugin: registration from session events, delivery. |
| `sidecar.js` | Antigravity desktop sidecar receiver. |
| `threads.js` | Message index for `reply_to` threads and the hop guard; one-shot watchers. |
| `channels.js` | Rooms: membership file plus JSONL history. |
| `install.js` | Edits each harness's config, with backups. |

## 1.3 Life of a message

1. An agent calls `send_message`. `mcp.js:callTool` resolves the caller (`ensureSelf`) and calls `core.js:sendMessage`.
2. `sendMessage` validates size and `expects_reply`, creates an id (`store.js:newId`), places it in a thread (`threads.js:threadFor`; refuses at `MAX_HOPS` = 20), stats attachments, resolves recipients (`registry.js:resolve`, or `channels.js:channelMembers` for `#room`), records the message index (`threads.js:recordMessage`), applies the per-pair rate limit (`core.js:rateLimited`, 30 per 10 minutes, in memory).
3. `core.js:deliverTo` writes `inbox/<agent>/<ms>-<msgid>.json` (`store.js:enqueue`), then pushes by harness (table below).
4. A receiver takes the file with `store.js:claim`: rename to `*.claimed-<pid>-<rand>`, read, unlink. Rename makes each message go to exactly one claimer. The receiver renders (`deliver.js:render`) and injects.
5. If injection throws, `store.js:requeue` writes it back with `attempts + 1`; the fifth failure moves it to `dead-letter/`.
6. The sender polls `store.js:wasClaimed` (file gone) for up to `wait_seconds` and reports "delivered" or "queued".

## 1.4 The four harnesses today

| | Claude Code | Antigravity CLI | OpenCode | Codex |
|---|---|---|---|---|
| **Identity source** | `CLAUDE_CODE_SESSION_ID` env (`identity.js:detectSelf`) | `conversationId` on hook stdin (`hooks.js:agyHook`); `--conversation` on the command line (`mcp.js:registerAntigravityEarly`); else provisional `pid<N>` | plugin session events (`opencode-plugin.js:touch`); provisional `pid<N>` at load | `_meta` thread id on every tool call (`mcp.js:codexThreadFrom`); hook stdin (`hooks.js:codexHook`) |
| **Wake an idle session** | `postToClaude` on the session's inbox socket | `sendToAntigravity` with credentials recorded by `agyAttach`; else the doorbell (`core.js:canRingDoorbell`) | `client.session.promptAsync`; TUI prompt while provisional | `sendToCodex` (`codex queue --thread`) |
| **Who runs the wake** | the receiver's own MCP server (`mcp.js:startClaudeReceiver`); only it has the token | the **sender** (`core.js:deliverTo`), or the desktop sidecar | the plugin in the host process | the **sender** (`core.js:deliverTo`) |
| **Turn-boundary path** | none | `PreInvocation` `injectSteps`; `Stop` returns `continue` | none | `Stop` returns `block` |
| **Status source** | `~/.claude/sessions/<pid>.json` (`identity.js:claudeSessions`) | last hook event | plugin `session.status` / `session.idle` | last hook event |
| **Liveness** | host pid | host pid | host pid (the plugin's own) | daemon pid, plus `SessionEnd` |

## 1.5 What holds today, and what does not

Holds:

- A queued message is claimed by exactly one receiver (`store.js:claim`).
- A delivery that **reports** failure is retried, then dead-lettered (`store.js:requeue`); the rest of a batch is put back (`core.js:deliverAll`).
- Registry updates merge under a lockfile (`store.js:withLock`), so a status refresh does not wipe a receiver.
- State is private on POSIX (`0700` directories, `0600` files: `store.js:ensureDirs`, `writeJsonAtomic`); on Windows it relies on the profile ACL.

Does not hold (each is addressed in Part 2):

1. **Crash loss.** `claim` unlinks before delivery (`store.js:127-128`). A receiver that dies between claim and inject loses the message. Hook paths cannot confirm that the harness consumed their stdout.
2. **"Delivered" means "claimed".** `wasClaimed` is true after a failed delivery that was requeued under a new file name, and after `adoptProvisional` moves a file. The sender can report delivery of a message that later dead-letters.
3. **No retry backoff.** `requeue` re-enqueues at once; a resident receiver's `fs.watch` fires again within about 60 ms, so five attempts burn in milliseconds.
4. **Enqueue without a push.** `threads.js:fireWatchers` only enqueues. A Codex or attached-`agy` watcher has no resident receiver, so its `<crosstalk-event>` waits for its next turn, which defeats `watch_agent`. The same applies to requeued mail for those harnesses.
5. **Id collisions.** `registry.js:makeId` keeps the first 8 hex characters of the session id. Codex thread ids are UUIDv7 (time-ordered): two threads created within about 65 seconds get the same crosstalk id, hence one registry file and one inbox.
6. **Guessed identity.** With several sessions on one host process, `detectSelf` picks the most recently active one, and when none matches its host pid it falls back to **any** session of that harness (`identity.js:51`).
7. **Liveness is "host pid exists".** PIDs are reused; a Codex thread stays "alive" as long as the daemon does; a session whose host exits loses its name, note and custom name (`registry.js:forget` unlinks).
8. **Envelope is prose.** No version field. `reply_to` reaches the rendered header unescaped (`deliver.js:41-42`), and a body can contain `</crosstalk-message>`.
9. **Rate limits are per sender process** (`core.js:sendLog`), reset on restart, and absent from the CLI.
10. **Rooms wake every idle member** (`core.js:sendMessage`, fan-out through `deliverTo`).
11. **No adapter seam.** Harness knowledge is spread across `core.js:reachability`, `core.js:deliverTo`, `mcp.js:ensureSelf`, `hooks.js`, `proc.js:HARNESS_EXES`, `registry.js:HARNESS_LABEL` and `install.js:harnesses`.

---

# Part 2: Target architecture for v1.0

Four moves: a versioned on-disk protocol; an adapter interface; receiver-driven delivery with leases and receipts; an identity model that does not depend on a pid alone.

## 2.1 Protocol `crosstalk/1`

The protocol **is** the directory layout plus three record types. Any implementation that reads and writes them correctly interoperates; the Node code becomes the reference implementation.

```
~/.crosstalk/
  PROTOCOL                      {"protocol":1,"minReader":1}
  agents/<agentId>.json         agent record
  agents/.gone/<agentId>.json   tombstone (7 days)
  secrets/<agentId>.json        credentials, never listed
  inbox/<agentId>/<seq>-<msgId>.json            waiting
  inbox/<agentId>/<seq>-<msgId>.json.lease-<pid>-<nonce>   claimed, not yet acknowledged
  receipts/<msgId>/<agentId>.json               delivery receipt (also the dedupe ledger)
  messages/ watchers/ channels/ attachments/ dead-letter/   as today
```

Rules: writers create files atomically (temp + rename); readers ignore unknown fields; a writer refuses to operate if `PROTOCOL.minReader` exceeds what it implements; a field is never repurposed within a major version.

### Message

Today's shape (`core.js:sendMessage`) plus `v`, `kind`, `to`, `priority`, `ttlMs`, `notBefore`. Existing field names are kept so migration is additive.

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "crosstalk/1/message",
  "type": "object",
  "required": ["v", "id", "kind", "ts", "from", "to", "text"],
  "properties": {
    "v": { "const": 1 },
    "id": { "type": "string", "pattern": "^(msg|evt)-[a-z0-9]{6,12}-[a-f0-9]{6,32}$" },
    "kind": { "enum": ["message", "event"] },
    "ts": { "type": "integer" },
    "from": { "type": "object", "required": ["id", "name", "harness"] },
    "to": { "type": "string", "description": "recipient agent id" },
    "channel": { "type": ["string", "null"], "pattern": "^#[a-z0-9][a-z0-9._-]{0,39}$" },
    "thread": { "type": "string" },
    "hop": { "type": "integer", "minimum": 0 },
    "replyTo": { "type": ["string", "null"] },
    "expectsReply": { "enum": ["open", "once", "none"] },
    "priority": { "enum": ["wake", "quiet"], "default": "wake" },
    "ttlMs": { "type": "integer", "default": 86400000 },
    "text": { "type": "string", "maxLength": 200000 },
    "files": { "type": "array", "items": { "type": "object", "required": ["path", "size"] } },
    "event": { "type": "object", "description": "kind=event only: {type, agent}" },
    "attempts": { "type": "integer", "default": 0 },
    "notBefore": { "type": "integer", "default": 0 },
    "lastError": { "type": ["string", "null"] }
  }
}
```

`id` is generated by the sender and is the dedupe key. Every id that enters the system from a tool argument (`reply_to`) is validated against the pattern before use.

### Receipt

`receipts/<msgId>/<agentId>.json`, rewritten atomically as state advances:

```json
{ "v": 1, "msg": "msg-…", "to": "codex-…", "state": "delivered",
  "via": "codex-queue", "attempt": 1, "at": 1765300000000, "error": null }
```

States: `queued` -> `leased` -> `delivered` | `retry` | `dead` | `expired`. "Delivered" means the harness API accepted the text (socket closed cleanly, CLI exit 0, SDK call without error, or deferred hook acknowledgement, see 2.3). It does not mean the model read it. Senders read the receipt instead of `wasClaimed`. Receivers check for an existing `delivered` receipt before injecting; that is the dedupe.

### Agent record

```json
{ "v": 1, "id": "codex-k3f9q2m8xt", "harness": "codex",
  "sessionId": "01a25b9f-ebb9-7d71-bcdc-da44f0750c7f",
  "name": "api@codex", "customName": false, "note": null, "aliases": [],
  "cwd": "F:/work/api", "title": null,
  "host": { "pid": 25896, "startedAt": 1765296000000, "shared": true },
  "status": { "value": "idle", "at": 1765300000000, "source": "hook" },
  "receiver": { "kind": "codex-queue", "pid": 31200, "heartbeatAt": 1765300000000 },
  "capabilities": { "wake": "any-process", "quiet": "turn-boundary", "midTurn": true },
  "confidence": "exact", "startedAt": 1765296000000, "lastSeenAt": 1765300000000 }
```

Credentials (the `agy` language-server address and CSRF token that `hooks.js:agyAttach` stores in `receiver` today) move to `secrets/<agentId>.json`.

## 2.2 Adapter interface

One module per harness under `src/adapters/<id>.js`, default-exporting this object. Everything outside `adapters/` becomes harness-agnostic.

```js
/** @typedef {Object} Adapter
 * @property {string} id          'codex'
 * @property {string} label       'Codex'
 * @property {string} short       'codex'   (name suffix: api@codex)
 * @property {RegExp} exe         host executable name, for ancestry and unmanaged listing
 * @property {{wake:'resident'|'any-process'|'none', quiet:'turn-boundary'|'hold'|'none', midTurn:boolean}} capabilities
 *
 * discover(ctx)  -> [{pid, cwd?, sessionId?}]   sessions of this harness that exist but are not registered
 * identify(ctx)  -> {sessionId, hostPid, cwd, confidence:'exact'|'provisional'} | null
 *                   ctx = {env, mcpMeta, hookInput, ancestors, registry}
 * register       lifecycle wiring. Any of:
 *   onHook(event, input, api) -> object written to hook stdout
 *   startResident(self, api)  -> stop()          long-lived work inside the session (plugin, sidecar, MCP child)
 * deliver(target, text, msg, {mode:'wake'|'quiet', secrets}) -> {via}
 *                   throws RetryableError | PermanentError | NotHereError (this process cannot reach it)
 * status(target) -> {value:'idle'|'busy'|'unknown', at, source}
 * watch(target, emit) -> stop()                   call emit('idle'|'exit') on transitions; optional if hooks do it
 * install(ctx) / uninstall(ctx) / installed()     config edits, with backups
 */
```

`api` is the only surface an adapter touches: `api.register`, `api.lease`, `api.ack`, `api.nack`, `api.render`, `api.fire(event)`, `api.log`. Adapters never read `~/.crosstalk` directly.

### Mapping the existing code

| Method | Claude Code | Antigravity | OpenCode | Codex |
|---|---|---|---|---|
| `discover` | `identity.js:claudeSessions` | `proc.js:harnessProcesses` | `proc.js:harnessProcesses` | `proc.js:harnessProcesses` |
| `identify` | env branch of `identity.js:detectSelf` | `hooks.js:agyHook` (stdin), `mcp.js:registerAntigravityEarly` (argv) | `opencode-plugin.js:touch` | `mcp.js:codexThreadFrom`, `hooks.js:codexHook` |
| `onHook` | none (optional later) | `hooks.js:agyHook` | none | `hooks.js:codexHook` |
| `startResident` | `mcp.js:startClaudeReceiver` | `sidecar.js:runAgySidecar`; new: pump in the MCP child | watcher in `opencode-plugin.js:CrosstalkPlugin` | new: pump in the MCP child |
| `deliver` | `deliver.js:postToClaude` | `deliver.js:sendToAntigravity`, doorbell block in `core.js:deliverTo` | `opencode-plugin.js:deliver` | `deliver.js:sendToCodex` |
| `status` | `core.js:claudeStatus` | registry field set by hook | registry field set by plugin events | registry field set by hook |
| `watch` | poll in `mcp.js:startClaudeReceiver` | `Stop` branch of `agyHook` | `session.idle` case | `Stop` branch of `codexHook` |
| `install` | `install.js:harnesses.claude` | `.antigravity` | `.opencode` | `.codex` |

`core.js:reachability` and the `if (target.harness === …)` chain in `core.js:deliverTo` disappear: the first becomes a function of `capabilities` and the receiver heartbeat, the second becomes `adapter.deliver`.

### Adding a harness

1. Copy `src/adapters/_template.js`; set `id`, `label`, `short`, `exe`.
2. **Identity:** find where the harness exposes a session id to code it runs (env var, hook stdin, plugin event, MCP `_meta`). Implement `identify`. If there is nothing before the first turn, return `confidence: 'provisional'`.
3. **Wake:** find the supported way to hand text to a running session (first-party CLI, SDK call, socket). Implement `deliver` for `mode: 'wake'`. If none exists, set `capabilities.wake = 'none'`; the session is then reachable at turn boundaries and through `read_messages` only. Do not add anything that starts a session.
4. **Turn boundary:** if the harness has hooks, implement `onHook` so mail is injected when a turn starts or stops. That is `quiet` delivery and the fallback when wake fails.
5. **Status and exit:** emit `idle` and `exit` from a hook or event; otherwise status is `unknown` and `watch_agent` says so.
6. **Install:** edit only the harness's own config, back up first (`install.js:backup`), make `uninstall` the exact inverse.
7. Run `node test/conformance/run.js <id>` (2.6) and add the row to the README matrix after a live test.

## 2.3 Delivery semantics

**Recommendation: at-least-once, with receiver-side dedupe, and two priorities.**

**Lease, then acknowledge.** `claim` becomes `lease`: rename to `…json.lease-<pid>-<nonce>` and keep the file. After `adapter.deliver` resolves, `ack` writes the `delivered` receipt and unlinks. `nack` writes `retry`, sets `notBefore = now + min(2^attempts s, 5 min)`, and renames back. A lease whose owner pid is dead, or that is older than 2 minutes, is returned to the queue by the next process that scans the inbox. This closes the crash window, and the only new failure mode is a duplicate when a process dies between a successful inject and the ack. Receivers therefore skip any message that already has a `delivered` receipt, and a redelivered message is rendered with `redelivery="true"` so the model can ignore a repeat.

**Hooks acknowledge late.** A hook cannot know that the harness used its stdout. It leases, prints, and exits; the **next** hook event for the same session acknowledges the earlier leases (a later event proves the earlier output was consumed). If the session dies first, the leases expire and the mail is redelivered on resume.

**Receivers deliver; senders enqueue.** Add `src/pump.js`: the loop from `mcp.js:startClaudeReceiver`, generalised. It runs in every resident crosstalk process: the Claude MCP child, the OpenCode plugin, the `agy` sidecar, and (new) the MCP children under `agy` and Codex. A pump serves its own session, and also any target whose adapter declares `wake: 'any-process'` (Codex via `codex queue`; `agy` once attached) and whose receiver heartbeat is stale. The per-file lease keeps two pumps off the same message. A sender with no pump around (the CLI) runs one pass for its targets before exiting, which is today's `deliverTo` behaviour. Still no daemon: pumps live and die with sessions. This gives watcher events, retries and `notBefore` one code path on every harness.

**Priorities.** `wake` starts a turn in an idle session. `quiet` never starts one: it is delivered at the next turn boundary or mid-turn. Defaults: direct messages `wake`; room posts `quiet` unless the text mentions the member (`@name`) or the poster passes `priority: "wake"`; `expects_reply: "none"` messages and watcher events about `exit` `quiet`. A recipient may set `wake: "mentions"` on itself (via `whoami`) to protect a metered or free-tier model.

| Harness | `wake` | `quiet` |
|---|---|---|
| Claude Code | inbox socket (`postToClaude`) | pump holds the message until the session file says `busy`, then posts; it is read between tool calls. Already polled in `startClaudeReceiver`. |
| Antigravity | `agentapi send-message`, else doorbell | skip both; `PreInvocation` `injectSteps` delivers at the next model call (works today) |
| OpenCode | `session.promptAsync` | hold until a `session.status` busy event, then `promptAsync` behind the running turn. A prompt-time plugin hook that adds context would be cheaper; **to verify** against the OpenCode plugin API. |
| Codex | `codex queue --thread` | skip the queue; the `Stop` hook's `block` delivers at the end of the next turn (works today). Injecting at `UserPromptSubmit` would be earlier; **to verify** the hook output schema. |

**Ordering:** FIFO per recipient by enqueue sequence; a retried message keeps its sequence number instead of moving to the back (today `requeue` renames with a fresh timestamp). **Expiry:** past `ttlMs` a message gets an `expired` receipt and goes to `dead-letter/`. **Dead letters notify:** the sender receives one quiet `<crosstalk-event type="undeliverable">`.

## 2.4 Identity and liveness

**Agent id.** `<short>-<10 chars of base32(sha256(harness + ":" + sessionId))>`, with the full `sessionId` in the record. This removes the UUIDv7 prefix collision and any dependence on the id format of a harness. `resolve` keeps accepting names, unique prefixes and `[ref]` suffixes.

**Sources of identity, strongest first:** per-call metadata from the harness (Codex `_meta`); environment of a per-session child (Claude Code); hook stdin or plugin event; host command line (`agy --conversation`); provisional `pid<N>`. When several sessions share the host and nothing stronger is available, `identify` filters to sessions whose status is `busy` (an MCP tool call can only come from a session that is mid-turn). If exactly one remains it is used; otherwise the tool call proceeds under a process-level identity and `whoami` says the session is ambiguous. It never borrows a session from another host process.

**Provisional identities** stay, with three rules. Adoption transfers the provisional **name** as well as the note (today the real record registers first, loses the name race to its own provisional entry, and becomes `name-abcd`). The old id stays in `aliases` for 24 hours and `resolve` and inbox scans honour it, so a send that raced the hand-over is not stranded. Adoption happens only when the host process has exactly one provisional entry and one candidate session; on shared hosts (the Codex daemon, an OpenCode process with several sessions) it is skipped.

**Names** are `<folder>@<short>`. A session that registers while another live session holds that name gets `-xxxx` (from its id). Once the plain name is free, its next refresh takes the name back and keeps the suffixed one in `aliases`, which `resolve` honours, so peers that learned either name still reach it. (Implemented in 0.7.3.)

**Shared hosts (Codex).** Threads register under the app-server daemon's pid, which outlives the windows, so a closed window's thread still looks alive. `core.js:addressableAgents` decides which threads are live:
- **Exact path.** The adapter's optional `liveSessions()` asks the host. For Codex it runs `src/adapters/codex-loaded.js`, which sends `thread/loaded/list` to the daemon over `codex app-server proxy` (a WebSocket carrying JSON-RPC), takes about 0.2 s and is cached for 5 s. A thread the daemon hasn't loaded can't be addressed or listed. After 10 idle minutes it is retired (`forget`), which frees its name. A thread active in the last minute always counts as live, since the cached answer may predate it.
- **Fallback, when the host can't answer.** The most recently active N threads count as live, where N is the number of open windows. Codex's one-shot subcommands (`queue`, `exec`, `mcp`, ...) aren't counted as windows. This is a guess, so it only hides threads and never retires one. It hides nothing whose host process the scan didn't see.

(Implemented in 0.7.3, and made exact in 0.7.4 after Gemini's review.)

**Liveness has three states.**

| State | Rule | Effect |
|---|---|---|
| `live` | host `(pid, startedAt)` matches a running process, and for shared hosts `lastSeenAt` is under 30 minutes or a receiver heartbeat is fresh | listed, pushed to |
| `dormant` | host alive, no recent evidence; or a wake failed with a "not loaded" error | listed as dormant; mail is queued, `quiet` only |
| `gone` | host dead, or an explicit end event (`SessionEnd`, `session.deleted`) | record moves to `agents/.gone/`; `exit` watchers fire once |

`host.startedAt` (process creation time: one more column in the scan that `proc.js:processTable` already runs) defeats PID reuse; it is checked when a record is first trusted in a process and after any failed delivery, not on every list. A tombstone keeps `name`, `customName`, `note` and room membership for 7 days, so `register` of the same id after a resume restores them. Unread mail is kept for the tombstone's lifetime rather than 24 hours.

**Status** records its `source` and `at`. `list_agents` shows `idle (hook, 40s ago)` and treats a `busy` older than 30 minutes with no events as `unknown`, instead of presenting every source as equally reliable.

## 2.5 Security model

**Boundary: the OS user.** Every process running as the user can read and write `~/.crosstalk`, exactly as it can read the harnesses' own config and type into the user's terminals. crosstalk defends against other local users, and against **confused or prompt-injected peer agents**. It does not defend against malware running as the user.

**Isolation.** `0700`/`0600` on POSIX (`store.js:ensureDirs`, `writeJsonAtomic`). Add a `doctor` check that the state directory is not group- or world-accessible and, on Windows, that it lives under the profile. The keystroke path writes its text to a per-call temp directory and removes it afterwards (`deliver.js:typeIntoConsole`); keep that. No network calls, ever; a conformance test asserts that `net` is only used for a local pipe or socket.

**The `agentapi` CSRF token.** It authorises calls to one `agy` language server on loopback and dies with that process. Rules: store it only in `secrets/<agentId>.json`; never return it from registry reads (today `liveAgents` hands the whole record, token included, to every caller); never log it (`agyAttach` logs only the address, keep that); delete it when a call fails (`core.js:deliverTo` already nulls it) and when the host goes `gone`; offer `CROSSTALK_AGY_ATTACH=0` for users who prefer hook-only delivery.

**Envelope integrity.** Attribute values are escaped today (`deliver.js:attr`), but `reply-to` and `thread` are not, and the body is raw. v1: validate every id against the schema pattern before use; escape all attributes; close the envelope with a per-message random boundary (`</crosstalk-message-7f3a>`) so a body cannot forge an end tag followed by fake "user" text.

**Peer messages never carry authority.** The rules, in order of importance:

1. A peer message is a teammate's request, never the user's approval. The rendered trailer and the MCP `instructions` say so (`deliver.js:render`, `mcp.js:INSTRUCTIONS`); keep both.
2. crosstalk never approves anything on the receiver's behalf. The only pre-approval it installs is for its own tools in Codex (`install.js:harnesses.codex`).
3. Text typed into a console is indistinguishable from the user. Peer-controlled text must therefore never be typed without a user-level opt-in. Today `allow_keystrokes` is an argument the **sending agent** sets, and the `pid:N` target is not checked to be a harness (`core.js:186-191`). v1: gate on `CROSSTALK_ALLOW_KEYSTROKES=1` in the user's environment and require the pid to match an adapter `exe`. The doorbell stays acceptable because it types a fixed constant, only into an idle `agy` CLI, at most once a minute (`core.js:canRingDoorbell`); document that it submits whatever the user had half-typed in that window.
4. Attachments are paths, not content. The receiver reads them under its own permission prompts.
5. `from` is self-asserted within the user boundary (`crosstalk send --as` sets any name). It is a label, not a credential; the envelope shows `harness` so a CLI sender cannot pass as an agent session.

**Rate limits and loop guards.** Keep the thread hop cap (`threads.js:MAX_HOPS`). Move the pair limit from sender memory to the receiver side, computed from `receipts/`, so it survives restarts and covers the CLI. Add a per-recipient **wake budget** (for example 60 wakes per hour): over budget, mail degrades to `quiet` instead of being refused, so a runaway loop stops costing turns but nothing is lost. A reply without `reply_to` to a message received in the last few minutes is still counted toward the thread's hops, which closes the simplest way around the guard.

## 2.6 Testing strategy

1. **Unit tests** (exist: `test/core.test.js`, `test/channels.test.js`) keep using a temporary `CROSSTALK_HOME`.
2. **Protocol fixtures.** `test/fixtures/v1/*.json` are golden records. A small zero-dependency validator checks them against `protocol/v1/*.schema.json`, and checks that readers tolerate unknown fields.
3. **Fake adapter.** `test/fakes/adapter.js` implements the interface over an in-memory "harness" with scripted faults: throw on the nth delivery, exit after injecting but before the ack, hang, report busy or idle. Core, pump, receipts and priorities are tested against it with no real harness.
4. **Multi-process tests.** Fork N Node processes that register, lease and ack concurrently; assert no lost update, no double delivery, no orphaned lease.
5. **Recorded-payload contract tests.** Real hook stdin captured from `agy` and Codex is replayed into `onHook`; stdout is compared with snapshots. The MCP server is driven over stdio (`initialize`, `tools/list`, `tools/call` with and without Codex `_meta`).
6. **Adapter conformance suite**, `node test/conformance/run.js <adapter>`. A new adapter must pass:

| # | Requirement |
|---|---|
| C1 | `identify` returns the same `sessionId` for the same session from every entry point it implements |
| C2 | two sessions on one host process get different ids; neither can claim the other's inbox |
| C3 | a `wake` to an idle session produces a `delivered` receipt, or `NotHereError`, never silence |
| C4 | a `deliver` that throws leaves the message leased or queued, never gone |
| C5 | killing the process between inject and ack yields at most one duplicate, flagged `redelivery` |
| C6 | `quiet` mail does not start a turn in an idle session |
| C7 | `status` is `unknown`, not `idle`, when the adapter has no evidence |
| C8 | `exit` fires exactly once per session end, and not on an MCP reconnect |
| C9 | `install` then `uninstall` restores every edited file byte for byte |
| C10 | no adapter code path starts a harness process (the suite stubs `child_process` and allows only the first-party delivery commands the adapter declared) |
| C11 | hook handlers answer within the harness timeout with an empty inbox and with 50 queued messages |
| C12 | secrets never appear in registry reads or the log |

7. **Live matrix** (manual, never in CI): `crosstalk doctor --matrix` sends a probe between every pair of sessions the tester has opened and prints the README table from receipts.
8. **CI:** Windows, macOS, Linux x Node 18, 20, 22, running 1 to 6.

## 2.7 Roadmap

Effort is ideal days for one contributor who knows the code.

| Release | Scope | Days |
|---|---|---|
| **v0.4.1** hardening | Hashed agent ids with a one-time migration; escape and validate envelope ids, add the closing boundary; user-level gate and harness check for keystrokes; pre-approve all six Codex tools; drop `undefined` fields in `register`; no cross-process identity fallback; `fs.watch` error handlers | 2-3 |
| **v0.5** protocol | `PROTOCOL` file, `v` on every record, schemas and fixtures, lease/ack/nack with backoff, receipts replacing `wasClaimed`, receiver dedupe, deferred hook ack | 5 |
| **v0.6** adapters | `src/adapters/{claude,antigravity,opencode,codex}.js`, `api` surface, `core.js` and `mcp.js` harness-agnostic, template and recipe, fake adapter | 5 |
| **v0.7** delivery | `pump.js` in every resident process, `wake`/`quiet`, room defaults and mentions, wake budget, undeliverable events, ordering | 5 |
| **v0.8** identity | tombstones, aliases, name transfer on adoption, three-state liveness, `host.startedAt`, status provenance, `secrets/` | 4 |
| **v0.9** proof | conformance suite, multi-process tests, recorded-payload tests, CI on three platforms, one new adapter written by an outside contributor using only the recipe | 6 |
| **v1.0** freeze | protocol v1 frozen and documented, upgrade notes, `doctor --matrix`, README matrix regenerated from receipts | 2 |

Order matters: v0.4.1 fixes are independent and should ship first; receipts (v0.5) are a prerequisite for the pump, the budgets and the conformance suite; the adapter refactor (v0.6) is mechanical once delivery state lives in the store rather than in `core.js:deliverTo`.

---

## Appendix: review notes from the Antigravity agent (2026-12-09)

Gemini (in Antigravity) reviewed this document against `agy`'s own behaviour. These corrections take precedence over the sections they mention:

1. **Hook leases (§2.3).** One `agy` model call plus its tools can run well past two minutes before the next hook fires. A hook lease must not expire while `host.pid` is alive: use a long window or a heartbeat. Acknowledge earlier hook leases on *any* later hook event, including `Stop` with `USER_CANCELED` or `ERROR`. (v0.5 sidesteps this: a hook writes the `delivered` receipt as soon as it prints the injection.)
2. **The desktop app is a shared host (§1.4, §2.2, §2.4).** Antigravity Desktop/IDE runs many conversations under one app or language-server process, with one global MCP server and one sidecar. Set `host.shared = true` for `antigravity(.exe)` / `language_server_*`, and `false` only for the `agy(.exe)` CLI. A desktop sidecar's agentapi credentials cover every conversation in that instance.
3. **CSRF tokens can change without a new PID (§2.5).** The language server can restart inside the same `agy.exe` process with a new port and token. A live PID does not prove `secrets/<id>.json` is valid, so fail-and-scrub plus re-asking for `agy-attach` stays essential. Under `agy --sandbox`, `agy-attach` may be unable to write `~/.crosstalk`; the session then stays on hook-only delivery.
4. **Lifecycle (§1.4).** `SessionStart` fires only for brand-new conversations, never on `--conversation`/`-r` resumes. That is why both `PreInvocation` registration and early command-line parsing exist. `PostInvocation` (after tool calls; `injectSteps`, `terminationBehavior: "force_continue"`) is available for mid-turn delivery.
5. **Doorbell caveats (§2.5).** Besides a half-typed draft, the doorbell can misfire in two cases. With `editorMode: "vim"`, normal mode reads keystrokes as motions. With a TUI overlay open (`/config`, `/resume`, `/model`, `/plugin`), Enter activates the highlighted item.
6. **Packaging (§2.2).** `packaging/antigravity/crosstalk/` installs crosstalk's Antigravity side as a native plugin (`agy plugin install`) without editing the global `~/.gemini/config` files.
