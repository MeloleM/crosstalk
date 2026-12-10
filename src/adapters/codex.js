// Codex CLI adapter.
// Identity: hooks (session_id) and every MCP tools/call's _meta thread_id.
// Wake: `codex queue --thread <id>` (first-party) through the shared per-user
// app-server daemon, which starts a turn in an idle thread. A fresh window with
// no thread yet gets a doorbell line carrying a token its UserPromptSubmit hook
// matches. Quiet: UserPromptSubmit additionalContext.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NODE, cli, PATHS, say, editJson, hookCmd, backup, run, q } from '../config-edit.js';
import { DOORBELL, lastModelIn } from './common.js';

const TOOLS = ['list_agents', 'send_message', 'watch_agent', 'channel', 'read_messages', 'whoami'];

/** Locate the codex CLI without going through a shell. */
export function findCodex() {
  if (process.env.CROSSTALK_CODEX_BIN) return { file: process.env.CROSSTALK_CODEX_BIN, pre: [] };
  if (process.platform === 'win32') {
    const npmJs = path.join(process.env.APPDATA || '', 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (fs.existsSync(npmJs)) return { file: process.execPath, pre: [npmJs] };
    const standalone = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe');
    if (fs.existsSync(standalone)) return { file: standalone, pre: [] };
    // Anything else on PATH (nvm, pnpm, scoop, ...): prefer a real .exe, else the
    // npm shim's codex.js next to a .cmd, so we never need a shell.
    const where = spawnSync('where.exe', ['codex'], { encoding: 'utf8', windowsHide: true });
    for (const hit of (where.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      if (/\.exe$/i.test(hit)) return { file: hit, pre: [] };
      const js = path.join(path.dirname(hit), 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
      if (fs.existsSync(js)) return { file: process.execPath, pre: [js] };
    }
    return null;
  }
  const which = spawnSync('which', ['codex'], { encoding: 'utf8' });
  return which.status === 0 ? { file: which.stdout.trim(), pre: [] } : null;
}

export function sendToCodex(threadId, text) {
  return new Promise((resolve, reject) => {
    const codex = findCodex();
    if (!codex) return reject(new Error('codex CLI not found (set CROSSTALK_CODEX_BIN)'));
    const child = spawn(codex.file, [...codex.pre, 'queue', '--thread', threadId, '--message', text],
      { windowsHide: true, shell: false, env: process.env });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => { child.kill(); reject(new Error('codex queue timed out')); }, 30000);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      code === 0 ? resolve(out.trim()) : reject(new Error(out.trim() || `codex queue exited ${code}`));
    });
  });
}

const LOADED_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'codex-loaded.js');
let loadedCache = { at: 0, ids: null };

/**
 * Threads the daemon has loaded, as a Map of thread id -> details (recency in
 * seconds, parentThreadId for a subagent's thread, ...), or null when it can't
 * be asked (no codex CLI, no daemon, a timeout). Cached for a few seconds;
 * CROSSTALK_CODEX_LOADED=0 turns the query off (tests).
 */
export function loadedThreads({ maxAgeMs = 5000 } = {}) {
  if (process.env.CROSSTALK_CODEX_LOADED === '0') return null;
  if (Date.now() - loadedCache.at < maxAgeMs) return loadedCache.ids;
  let ids = null;
  const r = spawnSync(process.execPath, [LOADED_SCRIPT], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
  try {
    const j = JSON.parse(r.stdout || '');
    if (j.ok && Array.isArray(j.threads)) ids = new Map(j.threads.map((t) => [t, (j.details && j.details[t]) || {}]));
  } catch {}
  loadedCache = { at: Date.now(), ids };
  return ids;
}

// Codex subcommands that run without a session window of their own (the TUI is
// `codex` with no subcommand, or `resume` / `fork` / a prompt argument).
const NOT_A_WINDOW = /^(app-server|exec|e|queue|mcp|mcp-server|login|logout|review|doctor|debug|features|completion|update|archive|unarchive|delete|migrate-\S+|sandbox|exec-server|remote-control|plugin|app|help)\b/;
/** The arguments after the codex executable (or codex.js) in a command line. */
const codexArgs = (cmd) => (String(cmd || '').match(/codex(?:\.exe|\.js)?"?\s+(.*)$/i) || [])[1] || '';

export default {
  id: 'codex',
  label: 'Codex',
  short: 'codex',
  exe: /^codex(\.exe)?$/i,
  capabilities: { wake: 'any-process', quiet: 'turn-boundary' },
  quietHow: 'queued (quiet): it reads this with its next prompt',

  /** Not a session window: the shared app-server daemon, and one-shot subcommands (queue, exec, mcp, ...). */
  isDaemon: (proc) => NOT_A_WINDOW.test(codexArgs(proc.cmd).trim()),
  /** Threads register under the daemon's pid, which outlives the windows. */
  sharedHost: true,
  /** Which threads are live, straight from the daemon (thread/loaded/list); null if it can't say. */
  liveSessions: () => loadedThreads(),
  unmanagedNote: 'a Codex window that has not had a turn yet; send_message to pid:N rings its doorbell (types "crosstalk: read mail [token]"), then its hooks deliver',
  /** A message to a fresh window's pid registers this provisional identity, reached by doorbell. */
  windowProvisional: (proc) => ({ sessionId: `tui${proc.pid}`, pid: proc.pid, provisional: true, status: 'idle', name: `codex-window-${proc.pid}` }),

  reachability: () => ({ push: true, how: 'instant (codex queue via the app-server daemon)' }),

  /** Recorded from each tool call's _meta (model + reasoning effort), else the rollout file. */
  model: (a) => a.model || lastModelIn(a.transcriptPath),

  // A thread can be queued into from any process; a window with no thread yet cannot.
  canDeliver: (a) => !a.provisional,
  preDeliverWaitMs: 2500, // a thread sitting in read_messages takes it within a poll
  async deliver(a, msg, ctx) {
    await sendToCodex(a.sessionId, ctx.render(msg));
    return { via: 'codex-queue' };
  },
  onDeliverError: (a, err) => ({ ok: false, error: `Codex rejected the message: ${err.message} (will retry)` }),

  /** A fresh window: the token lets its UserPromptSubmit hook adopt this provisional id. */
  doorbellFor: (a, ctx) => (a.provisional && ctx.doorbellEnabled ? `${DOORBELL} [${a.id.split('-').pop()}]` : null),

  present: () => fs.existsSync(PATHS.codexHome) || run('codex', ['--version']).ok,
  install(dry) {
    if (!dry) {
      run('codex', ['mcp', 'remove', 'crosstalk']);
      const r = run('codex', ['mcp', 'add', 'crosstalk', '--', q(NODE), q(cli()), 'mcp']);
      if (!r.ok) throw new Error(`codex mcp add failed: ${r.out}`);
      // Codex asks approval for each MCP tool and fails the call when it cannot
      // prompt (e.g. inside a code-mode cell); pre-approve all of crosstalk's tools.
      const toml = path.join(PATHS.codexHome, 'config.toml');
      const text = fs.existsSync(toml) ? fs.readFileSync(toml, 'utf8') : '';
      const add = TOOLS.filter((t) => !text.includes(`[mcp_servers.crosstalk.tools.${t}]`))
        .map((t) => `\n[mcp_servers.crosstalk.tools.${t}]\napproval_mode = "approve"\n`).join('');
      if (add) { backup(toml); fs.writeFileSync(toml, text + add); }
    }
    say(dry, 'Codex: MCP server "crosstalk" added, its tools pre-approved in config.toml');
    fs.mkdirSync(PATHS.codexHome, { recursive: true });
    editJson(path.join(PATHS.codexHome, 'hooks.json'), (d) => {
      d.hooks = d.hooks || {};
      const entry = { hooks: [{ type: 'command', command: hookCmd('codex'), timeout: 15 }] };
      for (const ev of ['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd']) {
        d.hooks[ev] = (d.hooks[ev] || []).filter((g) => !JSON.stringify(g).includes(' hook codex'));
        d.hooks[ev].push(entry);
      }
    }, { dry });
    say(dry, 'Codex: hooks added to ~/.codex/hooks.json — approve them once with /hooks inside Codex');
  },
  uninstall() {
    run('codex', ['mcp', 'remove', 'crosstalk']);
    const toml = path.join(PATHS.codexHome, 'config.toml');
    if (fs.existsSync(toml)) {
      const text = fs.readFileSync(toml, 'utf8');
      const stripped = text.replace(/\n?\[mcp_servers\.crosstalk\.tools\.[a-z_]+\]\napproval_mode = "[a-z]+"\n/g, '');
      if (stripped !== text) { backup(toml); fs.writeFileSync(toml, stripped); }
    }
    const file = path.join(PATHS.codexHome, 'hooks.json');
    if (fs.existsSync(file)) {
      editJson(file, (d) => {
        for (const ev of Object.keys(d.hooks || {})) {
          d.hooks[ev] = d.hooks[ev].filter((g) => !JSON.stringify(g).includes(' hook codex'));
          if (!d.hooks[ev].length) delete d.hooks[ev];
        }
      });
    }
    say(false, 'Codex: MCP server and hooks removed');
  },
  installed() {
    const f = path.join(PATHS.codexHome, 'hooks.json');
    return { hooks: fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes('hook codex'), codex: findCodex() };
  },
};
