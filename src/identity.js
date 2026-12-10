// Working out which session a crosstalk process belongs to.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { liveAgents } from './registry.js';
import { findHarnessAncestor, isAlive } from './proc.js';

export { claudeSessions, claudeSessionById } from './adapters/claude.js';
import { claudeSessionById } from './adapters/claude.js';

/**
 * Identify the session this process serves.
 * Returns { harness, sessionId?, pid?, cwd, entry? } where entry is the registry
 * entry once one exists.
 */
export function detectSelf() {
  if (process.env.CLAUDE_CODE_SESSION_ID) {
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
