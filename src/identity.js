// Working out which session a crosstalk process belongs to.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJson } from './store.js';
import { liveAgents } from './registry.js';
import { findHarnessAncestor, isAlive } from './proc.js';

const CLAUDE_SESSIONS = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'sessions');

/** Claude Code keeps one JSON file per running session, named by PID. */
export function claudeSessions() {
  const out = [];
  let files = [];
  try { files = fs.readdirSync(CLAUDE_SESSIONS).filter((f) => /^\d+\.json$/.test(f)); } catch { return out; }
  for (const f of files) {
    const s = readJson(path.join(CLAUDE_SESSIONS, f));
    if (s && s.sessionId && isAlive(s.pid)) out.push(s);
  }
  return out;
}

export function claudeSessionById(sessionId) {
  return claudeSessions().find((s) => s.sessionId === sessionId) || null;
}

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
  const mine = liveAgents().filter((a) => a.harness === host.harness && a.pid === host.pid);
  const entry = mine.sort((a, b) => (b.lastActiveAt || b.updatedAt || 0) - (a.lastActiveAt || a.updatedAt || 0))[0];
  return { harness: host.harness, pid: host.pid, cwd: entry?.cwd || process.cwd(), sessionId: entry?.sessionId, entry };
}
