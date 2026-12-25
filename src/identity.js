// Working out which session a crosstalk process belongs to.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { liveAgents } from './registry.js';
import { ancestors, findHarnessAncestor, isAlive, processTable } from './proc.js';
import { log } from './store.js';

export { claudeSessions, claudeSessionById } from './adapters/claude.js';
import { claudeSessionById } from './adapters/claude.js';

// What Claude Code puts in the environment of the processes it starts. Whatever
// those start inherits it too: an OpenCode server, Codex daemon or agy window
// first launched from a Claude session's shell hands it on to every MCP server
// it runs, for as long as it lives.
const CLAUDE_ENV = ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN'];

/** Did the Claude session named in the environment start this process directly? Cheap: no process scan. */
export function startedByClaude() {
  const id = process.env.CLAUDE_CODE_SESSION_ID;
  return Boolean(id) && claudeSessionById(id)?.pid === process.ppid;
}

let settled = false;
/**
 * Does this process really belong to the Claude session named in its
 * environment? If not, drop those variables, so that nothing here signs, reads
 * or posts as that session. May scan the process list (a second or two) the
 * first time.
 */
export function inClaudeSession() {
  const id = process.env.CLAUDE_CODE_SESSION_ID;
  if (!id) return false;
  if (settled || startedByClaude()) return true;
  // No process list, no verdict: a wrong name is worse than none. Asked again next time.
  if (!processTable().size) return false;
  const session = claudeSessionById(id);
  const nearest = findHarnessAncestor();
  // The harness we run in is the nearest one above us. If that is Claude Code,
  // it must be the named session, when its process is known.
  const ours = nearest
    ? nearest.harness === 'claude' && (!session || ancestors().some((p) => p.pid === session.pid))
    : !session || ancestors().some((p) => p.pid === session.pid);
  if (!ours) {
    log('ignoring an inherited Claude session', id, `this process runs under ${nearest ? `${nearest.harness} (pid ${nearest.pid})` : 'something else'}`);
    for (const k of CLAUDE_ENV) delete process.env[k];
    return false;
  }
  settled = true;
  return true;
}

/**
 * Identify the session this process serves.
 * Returns { harness, sessionId?, pid?, cwd, entry? } where entry is the registry
 * entry once one exists.
 */
export function detectSelf() {
  if (inClaudeSession()) {
    const sessionId = process.env.CLAUDE_CODE_SESSION_ID;
    const info = claudeSessionById(sessionId);
    const pid = info?.pid || findHarnessAncestor()?.pid || process.ppid;
    return {
      harness: 'claude',
      sessionId,
      pid,
      cwd: info?.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd(),
      claudeName: info?.name,
    };
  }
  const host = findHarnessAncestor();
  if (!host) return { harness: 'unknown', pid: process.ppid, cwd: process.cwd() };
  // Antigravity, OpenCode and Codex sessions are registered by their hook /
  // plugin, keyed by the harness process. Several sessions can share one host
  // process (subagents, or Codex threads on one daemon): take the busiest-recent.
  // Only sessions of OUR host process: borrowing another process's session would
  // let this server read someone else's inbox. No match means provisional.
  let mine = liveAgents().filter((a) => a.harness === host.harness && a.pid === host.pid);
  // OpenCode 2's shared server hosts every open folder in one process: only this
  // folder's sessions are ours (the MCP server runs in the folder it serves).
  if (mine.some((a) => a.opencodeLocation)) {
    const here = path.resolve(process.cwd());
    const same = (p) => (process.platform === 'win32' ? p.toLowerCase() === here.toLowerCase() : p === here);
    mine = mine.filter((a) => a.opencodeLocation && same(String(a.opencodeLocation).split('#')[0]));
  }
  const entry = mine.sort((a, b) => (b.lastActiveAt || b.updatedAt || 0) - (a.lastActiveAt || a.updatedAt || 0))[0];
  return { harness: host.harness, pid: host.pid, cwd: entry?.cwd || process.cwd(), sessionId: entry?.sessionId, entry };
}
