// Claude Code adapter.
// Identity: the MCP server's env (CLAUDE_CODE_SESSION_ID). Receiver: the MCP
// server itself (a child of the session) posts to the session's documented inbox
// socket. https://code.claude.com/docs/en/cross-session-messaging
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { isAlive } from '../pid.js';
import { NODE, cli, PATHS, say, run, q } from '../config-edit.js';
import { lastModelIn } from './common.js';

/**
 * Post one message to a Claude Code session's inbox socket. The caller must be
 * a child of that session (it holds CLAUDE_CODE_MESSAGING_TOKEN). An idle
 * session starts a turn; a busy one reads it between tool calls.
 */
export function postToClaude(socketPath, token, text) {
  return new Promise((resolve, reject) => {
    const target = socketPath.replace(/^uds:/, '');
    const c = net.connect(target, () => {
      const lines = [];
      if (token) lines.push(JSON.stringify({ type: 'auth', token }));
      lines.push(JSON.stringify({ type: 'user', message: { role: 'user', content: text } }));
      c.end(lines.join('\n') + '\n');
    });
    c.setTimeout(10000, () => { c.destroy(new Error('timeout talking to Claude Code inbox socket')); });
    c.on('error', reject);
    c.on('close', (hadError) => { if (!hadError) resolve(); });
  });
}

export default {
  id: 'claude',
  label: 'Claude Code',
  short: 'claude',
  exe: /^claude(\.exe)?$/i,
  capabilities: { wake: 'resident', quiet: 'hold-until-busy' },
  quietHow: 'quiet: delivered when that session is next busy (between its tool calls)',

  reachability(a, ctx) {
    const live = a.receiver && a.receiver.pid && ctx.isAlive(a.receiver.pid);
    if (live && a.receiver.kind === 'claude-pipe') return { push: true, how: 'instant (Claude Code inbox socket)' };
    if (live) return { push: false, how: 'inbox only (that session has no messaging socket; it must call read_messages)' };
    return { push: false, how: 'queued until crosstalk loads in that session' };
  },

  /** The model this session last answered with, from its transcript. */
  model: (a) => claudeModel(a.sessionId),

  /** Claude Code records busy/idle in its own session file. */
  status: (a) => claudeSessionById(a.sessionId)?.status || a.status,

  /** Running Claude sessions that crosstalk isn't loaded in (they still have Claude's own SendMessage). */
  discover(registered) {
    const known = new Set(registered.filter((a) => a.harness === 'claude').map((a) => a.sessionId));
    return claudeSessions().filter((s) => !known.has(s.sessionId)).map((s) => ({
      name: s.name || s.sessionId.slice(0, 8), pid: s.pid, cwd: s.cwd, status: s.status, model: claudeModel(s.sessionId),
      note: 'crosstalk not loaded; Claude sessions can still reach it with their built-in SendMessage',
    }));
  },

  present: () => fs.existsSync(PATHS.claudeDir),
  install(dry) {
    if (/\bcrosstalk@/.test(run('claude', ['plugin', 'list']).out)) {
      return say(dry, 'Claude Code: the crosstalk plugin is installed, so no separate MCP server is added');
    }
    if (dry) return say(dry, `claude mcp add --scope user crosstalk -- ${NODE} ${cli()} mcp`);
    run('claude', ['mcp', 'remove', '--scope', 'user', 'crosstalk']);
    const r = run('claude', ['mcp', 'add', '--scope', 'user', 'crosstalk', '--', q(NODE), q(cli()), 'mcp']);
    if (!r.ok) throw new Error(`claude mcp add failed: ${r.out}`);
    say(dry, 'Claude Code: MCP server "crosstalk" added at user scope');
  },
  uninstall() { run('claude', ['mcp', 'remove', '--scope', 'user', 'crosstalk']); say(false, 'Claude Code: MCP server removed'); },
  installed: () => ({}),
};

// ------------------------------------------------------------ session files
const CLAUDE_SESSIONS = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'sessions');

/** Claude Code keeps one JSON file per running session, named by PID. */
export function claudeSessions() {
  const out = [];
  let files = [];
  try { files = fs.readdirSync(CLAUDE_SESSIONS).filter((f) => /^\d+\.json$/.test(f)); } catch { return out; }
  for (const f of files) {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(CLAUDE_SESSIONS, f), 'utf8'));
      if (s && s.sessionId && isAlive(s.pid)) out.push(s);
    } catch {}
  }
  return out;
}

export function claudeSessionById(sessionId) {
  return claudeSessions().find((s) => s.sessionId === sessionId) || null;
}

const transcriptPaths = new Map(); // sessionId -> transcript file
function claudeTranscript(sessionId) {
  if (transcriptPaths.has(sessionId)) return transcriptPaths.get(sessionId);
  const root = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  let found = null;
  try {
    for (const d of fs.readdirSync(root)) {
      const f = path.join(root, d, `${sessionId}.jsonl`);
      if (fs.existsSync(f)) { found = f; break; }
    }
  } catch {}
  if (found) transcriptPaths.set(sessionId, found);
  return found;
}

export function claudeModel(sessionId) {
  return lastModelIn(claudeTranscript(sessionId));
}
