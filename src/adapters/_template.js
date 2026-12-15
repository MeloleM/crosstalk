// Template harness adapter for crosstalk.
//
// Copy this file to src/adapters/<id>.js, implement each field below, register
// it in src/adapters/index.js, and verify it with:
//   node --test test/conformance.test.js
//
// Core rule — ATTACH, NEVER LAUNCH:
//   crosstalk only talks to sessions the user already opened. An adapter must
//   never spawn or drive a new agent session. Use only the harness's supported
//   extension points (MCP servers, lifecycle hooks, plugins, sidecars, or
//   first-party CLIs such as `agentapi` / `codex queue`).
//
// Where registration and resident receivers live:
//   - Lifecycle hooks (turn-boundary injection + registration): src/hooks.js
//   - In-process plugin (registration + SDK push):              src/opencode-plugin.js
//   - MCP stdio server (env/_meta identity + resident loop):    src/mcp.js
//   - Background sidecar (desktop app push receiver):           src/sidecar.js
//   - Adapter registry (wire your new adapter here):            src/adapters/index.js

export default {
  // Stable harness identifier stored in registry entries (`agent.harness`).
  // Lowercase letters, digits, '-' or '_'.
  id: 'example',

  // Human-readable name displayed in `list_agents` and `<crosstalk-message harness="...">`.
  label: 'Example Harness',

  // Short suffix used in default agent addresses ("<folder>@example") and
  // hashed agent ids ("example-<10-char-hash>").
  short: 'example',

  // RegExp matching the host executable name (used for process ancestry and
  // unmanaged session discovery in src/proc.js). Match both POSIX and Windows
  // `.exe` names, case-insensitively.
  exe: /^example(\.exe)?$/i,

  // Declare how this harness receives `wake` (starts a turn in an idle session)
  // and `quiet` (never wakes an idle session; waits for a turn) messages:
  //   wake:  'resident' | 'any-process' | 'doorbell' | 'none'
  //   quiet: 'turn-boundary' | 'hold-until-busy' | 'none'
  capabilities: {
    wake: 'none',
    quiet: 'none',
  },

  // Human-readable description shown to senders when a quiet message is queued.
  quietHow: 'quiet: queued until the session calls read_messages',

  /**
   * Describe how a wake message reaches `agent` right now.
   * Must be PURE: do not touch the filesystem or spawn processes; use only
   * `agent` and the helpers on `ctx` (`ctx.isAlive(pid)`, `ctx.agyCreds?.(agent)`).
   *
   * @param {object} agent  Registry entry for the target session.
   * @param {{ isAlive: (pid: number) => boolean, agyCreds?: (agent: object) => object | null }} ctx
   * @returns {{ push: boolean, how: string }}
   */
  reachability(agent, ctx) {
    const live = agent?.receiver?.pid ? ctx.isAlive(agent.receiver.pid) : false;
    return live
      ? { push: true, how: 'instant (example receiver)' }
      : { push: false, how: 'inbox only (read_messages)' };
  },

  /**
   * OPTIONAL sender-side wake delivery.
   * Implement ONLY when `capabilities.wake === 'any-process'` (a first-party
   * CLI or local API that the sending process can invoke directly, like
   * `codex queue` or `agentapi send-message`). Omit this method for harnesses
   * that deliver from a resident receiver inside the session.
   *
   * `msgs` is in the order the messages were sent, and may include quiet mail
   * riding along with a wake message. Send them as ONE prompt, in that order, so
   * a batch costs one turn.
   *
   * On success, return `{ via: '<transport-name>' }` (core marks each message
   * delivered). On failure, throw an Error (core requeues with backoff).
   *
   * @param {object} agent
   * @param {object[]} msgs
   * @param {{ render: (msg: object) => string, creds?: object }} ctx
   * @returns {Promise<{ via: string }>}
   */
  // async deliver(agent, msgs, ctx) {
  //   const text = msgs.map((m) => ctx.render(m)).join('\n\n');
  //   await sendViaHarnessCli(agent.sessionId, text);
  //   return { via: 'example-cli' };
  // },

  /**
   * Return true if this harness is installed on the current machine.
   * Used by `crosstalk install` to skip harnesses that are not present.
   */
  present() {
    return false;
  },

  /**
   * Wire crosstalk into this harness's own config (MCP server, hooks, plugin).
   * Always back up any file before editing (see `backup()` in src/install.js).
   * When `dry` is true, log what would change without writing to disk.
   *
   * @param {boolean} dry
   */
  install(dry) {
    void dry;
  },

  /**
   * Reverse everything `install()` wrote, restoring the harness config cleanly.
   */
  uninstall() {},
};
