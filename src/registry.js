// The agent registry: who is out there, how to reach them.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENTS_DIR, ensureDirs, readJson, writeJsonAtomic, safeId, inboxDir, log, withLock } from './store.js';
import { isAlive } from './proc.js';
import { fireWatchers, moveWatchers } from './threads.js';

export const HARNESS_LABEL = {
  claude: 'Claude Code',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
  codex: 'Codex',
  cli: 'human (CLI)',
};
const SHORT = { claude: 'claude', antigravity: 'agy', opencode: 'opencode', codex: 'codex', cli: 'cli' };

export function shortHarness(h) { return SHORT[h] || h; }

export function makeId(harness, sessionId) {
  const core = String(sessionId).replace(/^ses_/, '').replace(/[^A-Za-z0-9]/g, '');
  return `${shortHarness(harness)}-${core.slice(0, 8) || 'x'}`;
}

function slug(s) {
  return String(s || 'session').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'session';
}

function agentFile(id) { return path.join(AGENTS_DIR, `${safeId(id)}.json`); }

export function getAgent(id) { return readJson(agentFile(id)); }

/** All registry entries whose host process is alive. Dead ones are cleaned up. */
export function liveAgents() {
  ensureDirs();
  const out = [];
  for (const f of fs.readdirSync(AGENTS_DIR)) {
    if (!f.endsWith('.json')) continue;
    const a = readJson(path.join(AGENTS_DIR, f));
    if (!a) continue;
    if (!isAlive(a.pid)) { forget(a.id); continue; }
    if (a.receiver && a.receiver.pid && !isAlive(a.receiver.pid)) a.receiver = { ...a.receiver, stale: true };
    out.push(a);
  }
  return out.sort((x, y) => (y.updatedAt || 0) - (x.updatedAt || 0));
}

export function forget(id) {
  const a = getAgent(id);
  try { fs.unlinkSync(agentFile(id)); } catch {}
  if (a) { try { fireWatchers(a, 'exit'); } catch {} }
  // Leave unread mail around briefly in case the id comes back (resume); prune old.
  try {
    const dir = inboxDir(id);
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      if (Date.now() - fs.statSync(p).mtimeMs > 24 * 3600e3) fs.unlinkSync(p);
    }
  } catch {}
}

/**
 * A session registers a provisional identity while it starts up (before the
 * harness has told us its real session id). Once the real session registers,
 * hand over everything queued for the provisional one (messages and watchers)
 * and retire it, without firing exit notifications.
 */
export function adoptProvisional(harness, pid, realId) {
  for (const a of liveAgents()) {
    if (!a.provisional || a.harness !== harness || a.pid !== pid || a.id === realId) continue;
    const from = inboxDir(a.id);
    const to = inboxDir(realId);
    try {
      const files = fs.readdirSync(from).filter((f) => f.endsWith('.json'));
      if (files.length) fs.mkdirSync(to, { recursive: true, mode: 0o700 });
      for (const f of files) { try { fs.renameSync(path.join(from, f), path.join(to, f)); } catch {} }
      if (files.length) log('adopted', files.length, 'queued message(s)', a.id, '->', realId);
    } catch {}
    moveWatchers(a.id, realId);
    // Keep a name or role note the agent set while it was still provisional.
    const real = getAgent(realId);
    if (real && ((a.customName && !real.customName) || (a.note && !real.note))) {
      const keep = {};
      if (a.note && !real.note) keep.note = a.note;
      if (a.customName && !real.customName && !liveAgents().some((x) => x.id !== a.id && x.id !== realId && x.name === a.name)) {
        Object.assign(keep, { name: a.name, customName: true });
      }
      register({ harness: real.harness, sessionId: real.sessionId, ...keep });
    }
    try { fs.unlinkSync(agentFile(a.id)); } catch {}
  }
}

function uniqueName(base, id) {
  const taken = new Set(liveAgents().filter((a) => a.id !== id).map((a) => a.name));
  if (!taken.has(base)) return base;
  const alt = `${base}-${id.split('-').pop().slice(0, 4)}`;
  return taken.has(alt) ? `${base}-${id.split('-').pop()}` : alt;
}

/**
 * Create or refresh a registry entry. Fields not given are kept, so a hook that
 * refreshes status does not wipe the receiver a sidecar registered.
 */
export function register(fields) {
  ensureDirs();
  if (!fields.harness || !fields.sessionId) throw new Error('register needs harness and sessionId');
  const id = fields.id || makeId(fields.harness, fields.sessionId);
  return withLock(agentFile(id), () => {
    const prev = getAgent(id) || {};
    const now = Date.now();
    const merged = { ...prev, ...fields, id, updatedAt: now };
    if (!prev.startedAt) merged.startedAt = fields.startedAt || now;
    if (!merged.name || (!fields.name && !prev.customName)) {
      const base = `${slug(path.basename(merged.cwd || os.homedir()))}@${shortHarness(merged.harness)}`;
      merged.name = prev.name && prev.name.startsWith(base) ? prev.name : uniqueName(base, id);
    }
    if (fields.receiver) merged.receiver = { ...(prev.receiver || {}), ...fields.receiver, stale: false };
    writeJsonAtomic(agentFile(id), merged);
    if (!prev.id) log('registered', id, merged.name, merged.harness, `pid=${merged.pid}`);
    return merged;
  });
}

export function rename(id, name) {
  const a = getAgent(id);
  if (!a) throw new Error(`unknown agent ${id}`);
  const clean = String(name).trim().replace(/\s+/g, '-').slice(0, 60);
  if (!clean) throw new Error('empty name');
  if (liveAgents().some((x) => x.id !== id && x.name === clean)) throw new Error(`name "${clean}" is taken`);
  return register({ ...a, name: clean, customName: true });
}

/**
 * Resolve a user-supplied address to one live agent. Accepts an exact name,
 * an id, "name [ref]", a unique name prefix, or a session-id prefix.
 */
export function resolve(target, { excludeId } = {}) {
  const t = String(target || '').trim();
  const agents = liveAgents().filter((a) => a.id !== excludeId);
  const ref = t.match(/^(.*?)\s*\[([^\]]+)\]$/);
  if (ref) {
    const hit = agents.find((a) => a.id === ref[2] || a.id.endsWith(ref[2]));
    if (hit) return { agent: hit };
  }
  const exact = agents.filter((a) => a.name === t || a.id === t);
  if (exact.length === 1) return { agent: exact[0] };
  if (exact.length > 1) return { error: `"${t}" matches several sessions: ${exact.map((a) => `${a.name} [${a.id}]`).join(', ')}` };
  const lower = t.toLowerCase();
  const fuzzy = agents.filter((a) => a.name.toLowerCase().startsWith(lower) || String(a.sessionId).startsWith(t));
  if (fuzzy.length === 1) return { agent: fuzzy[0] };
  if (fuzzy.length > 1) return { error: `"${t}" is ambiguous: ${fuzzy.map((a) => `${a.name} [${a.id}]`).join(', ')}` };
  return { error: `No live session called "${t}". Use list_agents to see who is reachable.` };
}
