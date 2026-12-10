// The agent registry: who is out there, how to reach them.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { AGENTS_DIR, ensureDirs, readJson, writeJsonAtomic, safeId, inboxDir, log, withLock, deleteSecret, writeSecret, writeReceipt, clearNotices } from './store.js';
import { isAlive } from './pid.js';
import { harnessLabel, harnessShort } from './adapters/index.js';
import { fireWatchers, moveWatchers } from './threads.js';
import { listChannels, joinChannel, leaveChannel } from './channels.js';

/** Harness labels, looked up from the adapters ('cli' = a person at a terminal). */
export const HARNESS_LABEL = new Proxy({}, { get: (_, k) => harnessLabel(String(k)) });

export function shortHarness(h) { return harnessShort(h); }

/**
 * Agent id = harness prefix + 10 hex chars of sha256(harness:sessionId).
 * (Ids used to be the first 8 chars of the session id, which collides for
 * time-ordered UUIDv7s: two Codex threads started a minute apart shared one.)
 */
export function makeId(harness, sessionId) {
  const h = crypto.createHash('sha256').update(`${harness}:${sessionId}`).digest('hex').slice(0, 10);
  return `${shortHarness(harness)}-${h}`;
}

/** The pre-0.5 id scheme, only used to migrate old registry entries. */
function legacyId(harness, sessionId) {
  const core = String(sessionId).replace(/^ses_/, '').replace(/[^A-Za-z0-9]/g, '');
  return `${shortHarness(harness)}-${core.slice(0, 8) || 'x'}`;
}

/** Move queued mail, watchers and room memberships from one agent id to another. */
export function moveAgentState(fromId, toId) {
  const from = inboxDir(fromId);
  try {
    const files = fs.readdirSync(from).filter((f) => f.endsWith('.json'));
    if (files.length) fs.mkdirSync(inboxDir(toId), { recursive: true, mode: 0o700 });
    for (const f of files) {
      try {
        fs.renameSync(path.join(from, f), path.join(inboxDir(toId), f));
        // Leave a forwarding receipt so a sender waiting on the old id can follow it.
        const msgId = f.replace(/^\d+-(\d{6}-)?/, '').replace(/(\.quiet)?\.json$/, '');
        writeReceipt(msgId, fromId, { state: 'moved', movedTo: toId });
        writeReceipt(msgId, toId, { state: 'queued' });
      } catch {}
    }
    if (files.length) log('moved', files.length, 'queued message(s)', fromId, '->', toId);
  } catch {}
  moveWatchers(fromId, toId);
  try {
    for (const c of listChannels()) {
      if (c.members.includes(fromId)) { joinChannel(c.name, toId); leaveChannel(c.name, fromId); }
    }
  } catch {}
}

/** Last folder of a path written with either separator (a Windows cwd seen from WSL/POSIX, or vice versa). */
function folderName(p) {
  return String(p).split(/[\\/]+/).filter(Boolean).pop() || String(p);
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
  deleteSecret(id);
  clearNotices(id);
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
    moveAgentState(a.id, realId);
    try { fs.unlinkSync(agentFile(a.id)); } catch {}
    // The real session keeps the address peers already saw: the provisional
    // name (the real one got a "-xxxx" suffix only because the provisional
    // still held the name), plus any custom name or role note set meanwhile.
    const real = getAgent(realId);
    if (!real) continue;
    const keep = {};
    if (a.note && !real.note) keep.note = a.note;
    const nameFree = !liveAgents().some((x) => x.id !== realId && x.name === a.name);
    if (nameFree && real.name !== a.name && (a.customName || (!real.customName && real.name.startsWith(`${a.name}-`)))) {
      keep.name = a.name;
      if (a.customName) keep.customName = true;
    }
    if (Object.keys(keep).length) register({ harness: real.harness, sessionId: real.sessionId, ...keep });
  }
}

/**
 * Hand a provisional identity's mail and watchers to a real session by id, for
 * cases where the two don't share a host process (a Codex window's provisional
 * id vs. the thread its hooks report from the shared background server).
 */
export function adoptById(provId, realId) {
  const prov = getAgent(provId);
  if (!prov || !prov.provisional || provId === realId) return false;
  moveAgentState(provId, realId);
  try { fs.unlinkSync(agentFile(provId)); } catch {}
  log('adopted', provId, '->', realId);
  return true;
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
  // A field passed as undefined (e.g. a hook payload without cwd) must not wipe the stored value.
  fields = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
  const id = fields.id || makeId(fields.harness, fields.sessionId);
  // Upgrade an entry written under the pre-0.5 id scheme in place.
  if (!fields.id && !fs.existsSync(agentFile(id))) {
    const old = legacyId(fields.harness, fields.sessionId);
    const legacy = old !== id ? getAgent(old) : null;
    if (legacy && legacy.harness === fields.harness && legacy.sessionId === fields.sessionId) {
      moveAgentState(old, id);
      const rec = { ...legacy, id };
      if (rec.receiver && rec.receiver.csrf) {
        writeSecret(id, { ls: rec.receiver.ls, csrf: rec.receiver.csrf, exe: rec.receiver.exe || null, at: Date.now() });
        rec.receiver = { kind: rec.receiver.kind, pid: rec.receiver.pid };
      }
      writeJsonAtomic(agentFile(id), rec);
      try { fs.unlinkSync(agentFile(old)); } catch {}
      log('migrated id', old, '->', id);
    }
  }
  return withLock(agentFile(id), () => {
    const prev = getAgent(id) || {};
    const now = Date.now();
    const merged = { ...prev, ...fields, id, updatedAt: now };
    if (!prev.startedAt) merged.startedAt = fields.startedAt || now;
    if (fields.receiver) merged.receiver = { ...(prev.receiver || {}), ...fields.receiver, stale: false };
    const write = () => {
      writeJsonAtomic(agentFile(id), merged);
      if (!prev.id) log('registered', id, merged.name, merged.harness, `pid=${merged.pid}`);
      return merged;
    };
    if (merged.name && (fields.name || prev.customName)) return write(); // given or chosen by the session
    const base = `${slug(folderName(merged.cwd || os.homedir()))}@${shortHarness(merged.harness)}`;
    if (prev.name === base) return write();
    // Picking a name (a new entry, a moved folder) or taking back the plain one
    // happens one process at a time, so two sessions can't both take a name
    // that was free when each looked.
    return withLock(NAMES_LOCK, () => {
      if (prev.name && prev.name.startsWith(`${base}-`)) {
        // An automatic "-xxxx" suffix, given because another session held the
        // plain name when this one registered (often a session that was about
        // to go away). Take the plain name back once it is free, and keep
        // answering to the suffixed one for peers that learned it.
        if (uniqueName(base, id) === base) {
          merged.name = base;
          merged.aliases = [...new Set([...(prev.aliases || []), prev.name])].slice(-5);
        } else merged.name = prev.name;
      } else merged.name = uniqueName(base, id);
      return write();
    });
  });
}

const NAMES_LOCK = path.join(AGENTS_DIR, '.names');

export function rename(id, name) {
  const a = getAgent(id);
  if (!a) throw new Error(`unknown agent ${id}`);
  const clean = String(name).trim().replace(/\s+/g, '-').slice(0, 60);
  if (!/^[A-Za-z0-9][A-Za-z0-9._@-]{0,59}$/.test(clean)) throw new Error('names may use letters, digits and . _ @ - only');
  if (liveAgents().some((x) => x.id !== id && x.name === clean)) throw new Error(`name "${clean}" is taken`);
  return register({ ...a, name: clean, customName: true });
}

/**
 * Resolve a user-supplied address to one live agent. Accepts an exact name,
 * an id, "name [ref]", a unique name prefix, or a session-id prefix.
 */
export function resolve(target, { excludeId, agents: among } = {}) {
  const t = String(target || '').trim();
  const agents = (among || liveAgents()).filter((a) => a.id !== excludeId);
  const ref = t.match(/^(.*?)\s*\[([^\]]+)\]$/);
  if (ref) {
    const hit = agents.find((a) => a.id === ref[2] || a.id.endsWith(ref[2]));
    if (hit) return { agent: hit };
  }
  const exact = agents.filter((a) => a.name === t || a.id === t);
  if (exact.length === 1) return { agent: exact[0] };
  if (exact.length > 1) return { error: `"${t}" matches several sessions: ${exact.map((a) => `${a.name} [${a.id}]`).join(', ')}` };
  // A name the session answered to before it took back its plain name.
  const aliased = agents.filter((a) => (a.aliases || []).includes(t));
  if (aliased.length === 1) return { agent: aliased[0] };
  if (aliased.length > 1) return { error: `"${t}" was a name of several sessions: ${aliased.map((a) => `${a.name} [${a.id}]`).join(', ')}` };
  const lower = t.toLowerCase();
  const fuzzy = agents.filter((a) => a.name.toLowerCase().startsWith(lower) || String(a.sessionId).startsWith(t));
  if (fuzzy.length === 1) return { agent: fuzzy[0] };
  if (fuzzy.length > 1) return { error: `"${t}" is ambiguous: ${fuzzy.map((a) => `${a.name} [${a.id}]`).join(', ')}` };
  return { error: `No live session called "${t}". Use list_agents to see who is reachable.` };
}
