// Antigravity (agy CLI, and the desktop app's sidecars) adapter.
// Identity: hook stdin (conversationId), or agy's own command line at startup.
// Wake: `agentapi send-message` (first-party) once the agent has run
// `crosstalk agy-attach`; before that, a doorbell line in the agy window starts a
// turn and the PreInvocation hook injects the mail. Quiet: PreInvocation hook.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { NODE, cli, PATHS, say, editJson, hookCmd } from '../config-edit.js';
import { writeJsonAtomic } from '../store.js';
import { DOORBELL, lastModelIn } from './common.js';

// ------------------------------------------------------------ agentapi transport

/** True inside a process Antigravity launched with agentapi credentials (agent shell, sidecar). */
export function agentapiAvailable() {
  return Boolean(process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN);
}

/**
 * Run `agentapi`. `creds` ({ ls, csrf, exe }) points it at a specific agy
 * session's language server; without it the caller's own environment is used.
 */
export function agentapi(args, { timeoutMs = 20000, creds } = {}) {
  return new Promise((resolve, reject) => {
    const exe = creds?.exe || process.env.ANTIGRAVITY_AGENTAPI_EXE;
    const file = exe || 'agentapi';
    const full = exe ? ['agentapi', ...args] : args;
    const env = creds ? { ...process.env, ANTIGRAVITY_LS_ADDRESS: creds.ls, ANTIGRAVITY_CSRF_TOKEN: creds.csrf } : process.env;
    const child = spawn(file, full, { windowsHide: true, shell: false, env });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('agentapi timed out')); }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      let parsed = null;
      try { parsed = JSON.parse(out); } catch {}
      if (code !== 0 || (parsed && parsed.error)) {
        reject(new Error((parsed && parsed.error) || err.trim() || out.trim() || `agentapi exited ${code}`));
      } else resolve(parsed || out);
    });
  });
}

export function sendToAntigravity(conversationId, text, title, creds) {
  const args = ['send-message'];
  if (title) args.push(`--title=${title.replace(/[\r\n]+/g, ' ').slice(0, 80)}`);
  args.push(conversationId, text);
  return agentapi(args, { creds });
}

/** agentapi credentials for an attached session: secrets/, or legacy fields on the receiver. */
function creds(a, ctx) {
  if (!a.receiver || a.receiver.kind !== 'agy-agentapi' || !a.receiver.pid || !ctx.isAlive(a.receiver.pid)) return null;
  const s = ctx.readSecret(a.id) || (a.receiver.ls ? a.receiver : null);
  return s && s.ls && s.csrf ? { ls: s.ls, csrf: s.csrf, exe: s.exe || null } : null;
}

function sidecarLive(a, ctx) {
  return a.receiver && a.receiver.kind === 'agy-sidecar' && a.receiver.pid && ctx.isAlive(a.receiver.pid);
}

// ------------------------------------------------------------ adapter

export default {
  id: 'antigravity',
  label: 'Antigravity',
  short: 'agy',
  /** The agy CLI shows one conversation per window; older ones in the same process are leftovers. (Not the desktop app, which shows several.) */
  oneSessionPerProcess: (exeName) => /^agy(\.exe)?$/i.test(exeName || ''),
  exe: /^(agy|antigravity)(\.exe)?$/i, // CLI, and the desktop app
  capabilities: { wake: 'any-process', quiet: 'turn-boundary' },
  quietHow: 'queued (quiet): it reads this when its next turn starts',

  reachability(a, ctx) {
    if (creds(a, ctx)) return { push: true, how: 'instant (Antigravity agentapi)' };
    if (sidecarLive(a, ctx)) return { push: true, how: 'instant (Antigravity sidecar + agentapi)' };
    if (ctx.doorbellEnabled && a.status === 'idle') return { push: true, how: 'doorbell (types "crosstalk: read mail" into its window to start a turn), then hooks' };
    return { push: false, how: 'at its next turn (hooks); it attaches for instant delivery on that turn' };
  },

  /** Per conversation: its transcript records the model of every turn. */
  model(a) {
    const transcript = a.transcriptPath
      || (a.sessionId && !a.provisional ? path.join(PATHS.geminiDir, 'antigravity-cli', 'brain', a.sessionId, '.system_generated', 'logs', 'transcript.jsonl') : null);
    const m = lastModelIn(transcript) || (a.model && a.model !== 'auto' ? a.model : null);
    if (m) return m;
    try {
      const d = JSON.parse(fs.readFileSync(path.join(PATHS.geminiDir, 'antigravity-cli', 'settings.json'), 'utf8')).model;
      return d ? `${d} (default)` : null;
    } catch { return null; }
  },

  // Sender-side wake: only once the session has attached its agentapi endpoint.
  canDeliver: (a, ctx) => Boolean(creds(a, ctx)),
  async deliver(a, msgs, ctx) {
    // agy's UI shows nothing for an agentapi message; its PreInvocation hook
    // shows these notices. Written first: agy can start the turn before the
    // agentapi command returns. Taken back if the send fails.
    const notices = msgs.map((m) => ctx.notice?.(a.id, m));
    const title = msgs.length === 1 ? `crosstalk: message from ${msgs[0].from.name}` : `crosstalk: ${msgs.length} messages`;
    try {
      await sendToAntigravity(a.sessionId, msgs.map((m) => ctx.render(m)).join('\n\n'), title, creds(a, ctx));
    } catch (e) { for (const n of notices) ctx.dropNotice?.(n); throw e; }
    return { via: 'agentapi' };
  },
  /** `agy -p` ends with its turn: nothing can wake it afterwards. */
  oneShot: (a) => a.displayMode === 'print' && a.displayModePid === a.pid,
  /** Stale endpoint (agy or its language server restarted): forget the credentials, re-ask for agy-attach. */
  onDeliverError(a, err, api) {
    api.deleteSecret(a.id);
    api.register({ harness: a.harness, sessionId: a.sessionId, attachAskedPid: null, receiver: { kind: 'agy-hooks', pid: null } });
    return { ok: true, delivered: false, how: `agentapi failed (${err.message}); it will arrive at its next turn via hooks` };
  },

  /** Ring only an idle agy CLI window (the desktop app has no console) with no push path. */
  doorbellFor(a, ctx) {
    if (!ctx.doorbellEnabled || a.status !== 'idle' || !ctx.isAlive(a.pid)) return null;
    if (creds(a, ctx) || sidecarLive(a, ctx)) return null;
    return /^agy(\.exe)?$/i.test(ctx.processName(a.pid)) ? DOORBELL : null;
  },

  /** The console window run_command types into: the agy CLI's own (the desktop app has none). */
  window(a, ctx) {
    if (!a.pid || !ctx.isAlive(a.pid)) return { error: `${a.name}'s Antigravity process is gone.` };
    const name = ctx.processName(a.pid);
    if (!/^agy(\.exe)?$/i.test(name)) return { error: `${a.name} runs in the Antigravity app (${name || 'unknown process'}), which has no terminal window to type into.` };
    return { pid: a.pid };
  },

  present: () => fs.existsSync(PATHS.geminiDir),
  install(dry) {
    const cfg = PATHS.agyConfig;
    fs.mkdirSync(cfg, { recursive: true });
    editJson(path.join(cfg, 'mcp_config.json'), (d) => {
      d.mcpServers = d.mcpServers || {};
      d.mcpServers.crosstalk = { command: NODE, args: [cli(), 'mcp'] };
    }, { dry });
    say(dry, 'Antigravity: MCP server added to ~/.gemini/config/mcp_config.json');
    editJson(path.join(cfg, 'hooks.json'), (d) => {
      const h = { type: 'command', command: hookCmd('agy'), timeout: 15 };
      d.crosstalk = { SessionStart: [h], PreInvocation: [h], Stop: [h] };
    }, { dry });
    say(dry, 'Antigravity: hooks added to ~/.gemini/config/hooks.json (session registry + delivery at turn boundaries)');
    const sc = path.join(cfg, 'sidecars', 'crosstalk');
    if (!dry) {
      fs.mkdirSync(sc, { recursive: true });
      writeJsonAtomic(path.join(sc, 'sidecar.json'), {
        command: NODE, args: [cli(), 'agy-sidecar'], restart_policy: 'always', display_name: 'crosstalk',
        description: 'Delivers crosstalk messages from other agent harnesses into this Antigravity session (agentapi send-message).',
      });
    }
    editJson(path.join(cfg, 'config.json'), (d) => {
      d.sidecars = d.sidecars || {};
      d.sidecars.crosstalk = { enabled: true };
    }, { dry });
    say(dry, 'Antigravity: sidecar "crosstalk" created and enabled (used by the desktop app; CLI sessions use agy-attach)');
  },
  uninstall() {
    const cfg = PATHS.agyConfig;
    editJson(path.join(cfg, 'mcp_config.json'), (d) => { if (!d.mcpServers?.crosstalk) return false; delete d.mcpServers.crosstalk; });
    editJson(path.join(cfg, 'hooks.json'), (d) => { if (!d.crosstalk) return false; delete d.crosstalk; });
    editJson(path.join(cfg, 'config.json'), (d) => { if (!d.sidecars?.crosstalk) return false; delete d.sidecars.crosstalk; });
    fs.rmSync(path.join(cfg, 'sidecars', 'crosstalk'), { recursive: true, force: true });
    say(false, 'Antigravity: MCP server, hooks and sidecar removed');
  },
  installed() {
    const read = (f) => { try { return JSON.parse(fs.readFileSync(path.join(PATHS.agyConfig, f), 'utf8')); } catch { return null; } };
    return { mcp: !!read('mcp_config.json')?.mcpServers?.crosstalk, hooks: !!read('hooks.json')?.crosstalk, sidecar: !!read('config.json')?.sidecars?.crosstalk?.enabled };
  },
};
