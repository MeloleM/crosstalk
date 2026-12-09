// File-backed broadcast channels (rooms) and append-only message history.
//
//   ~/.crosstalk/channels/<bare>.json   { name, members: [agentId], createdAt, updatedAt }
//   ~/.crosstalk/channels/<bare>.jsonl  append-only history, one JSON message per line
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HOME, ensureDirs, readJson, writeJsonAtomic, withLock, log } from './store.js';

export const CHANNELS_DIR = path.join(HOME, 'channels');
const BARE_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const MAX_HISTORY_BYTES = 1024 * 1024;       // ~1 MB cap
const TRIM_TARGET_BYTES = 768 * 1024;        // trim oldest lines down to ~75% so we don't rewrite on every append

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function ensureChannelsDir() {
  ensureDirs();
  fs.mkdirSync(CHANNELS_DIR, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') { try { fs.chmodSync(CHANNELS_DIR, 0o700); } catch {} }
}

function writeTextAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, file); return; } catch (e) {
      if (i >= 6 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) {
        try { fs.unlinkSync(tmp); } catch {}
        throw e;
      }
      sleepSync(10 + i * 15);
    }
  }
}

/** Normalize '#Team-A' or 'team-a' -> '#team-a'. Throws on invalid names. */
export function normalizeChannel(name) {
  if (typeof name !== 'string') throw new Error(`invalid channel name "${name}"`);
  const bare = name.trim().replace(/^#/, '').toLowerCase();
  if (!BARE_RE.test(bare)) {
    throw new Error(`invalid channel name "${name}" (use 1-40 chars: a-z, 0-9, ., _, -, starting with a letter or digit)`);
  }
  return `#${bare}`;
}

function channelFile(canonical) {
  return path.join(CHANNELS_DIR, `${canonical.slice(1)}.json`);
}

function historyFile(canonical) {
  return path.join(CHANNELS_DIR, `${canonical.slice(1)}.jsonl`);
}

function lastHistoryTs(canonical) {
  const file = historyFile(canonical);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj.ts === 'number') return obj.ts;
    } catch {}
  }
  return null;
}

/** Add agentId to a channel (idempotent, creates channel). Returns { name, members }. */
export function joinChannel(name, agentId) {
  const canonical = normalizeChannel(name);
  if (!agentId || typeof agentId !== 'string') throw new Error('joinChannel needs an agentId');
  ensureChannelsDir();
  const file = channelFile(canonical);
  return withLock(file, () => {
    const prev = readJson(file);
    const now = Date.now();
    const members = Array.isArray(prev?.members) ? [...prev.members] : [];
    if (prev && members.includes(agentId)) return { name: canonical, members };
    if (!members.includes(agentId)) members.push(agentId);
    writeJsonAtomic(file, {
      name: canonical,
      members,
      createdAt: prev?.createdAt || now,
      updatedAt: now,
    });
    log('channel join', canonical, agentId);
    return { name: canonical, members };
  });
}

/** Remove agentId from a channel. Deletes the .json (keeps .jsonl) when empty. */
export function leaveChannel(name, agentId) {
  const canonical = normalizeChannel(name);
  ensureChannelsDir();
  const file = channelFile(canonical);
  return withLock(file, () => {
    const prev = readJson(file);
    if (!prev) return { name: canonical, members: [] };
    const members = (Array.isArray(prev.members) ? prev.members : []).filter((m) => m !== agentId);
    if (!members.length) {
      try { fs.unlinkSync(file); } catch {}
      log('channel empty', canonical, agentId);
      return { name: canonical, members: [] };
    }
    writeJsonAtomic(file, {
      ...prev,
      name: canonical,
      members,
      updatedAt: Date.now(),
    });
    log('channel leave', canonical, agentId);
    return { name: canonical, members };
  });
}

/** Raw member agent ids for a channel; [] if channel does not exist. */
export function channelMembers(name) {
  const canonical = normalizeChannel(name);
  const data = readJson(channelFile(canonical));
  return Array.isArray(data?.members) ? data.members : [];
}

/** List channels sorted by lastActivity desc (null last). */
export function listChannels() {
  ensureChannelsDir();
  const out = [];
  let files = [];
  try { files = fs.readdirSync(CHANNELS_DIR).filter((f) => f.endsWith('.json')); } catch { return out; }
  for (const f of files) {
    const data = readJson(path.join(CHANNELS_DIR, f));
    if (!data || typeof data.name !== 'string') continue;
    let canonical;
    try { canonical = normalizeChannel(data.name); } catch { continue; }
    const histTs = lastHistoryTs(canonical);
    const lastActivity = histTs ?? (typeof data.updatedAt === 'number' ? data.updatedAt : null);
    out.push({
      name: canonical,
      members: Array.isArray(data.members) ? data.members : [],
      lastActivity,
    });
  }
  out.sort((a, b) => {
    if (a.lastActivity == null && b.lastActivity == null) return a.name.localeCompare(b.name);
    if (a.lastActivity == null) return 1;
    if (b.lastActivity == null) return -1;
    return b.lastActivity - a.lastActivity;
  });
  return out;
}

/** Append one message object as a JSON line; trim oldest lines if file exceeds ~1 MB. */
export function appendHistory(name, msg) {
  const canonical = normalizeChannel(name);
  ensureChannelsDir();
  const file = historyFile(canonical);
  const line = JSON.stringify(msg) + '\n';
  fs.appendFileSync(file, line, { mode: 0o600 });

  let size = 0;
  try { size = fs.statSync(file).size; } catch { return; }
  if (size <= MAX_HISTORY_BYTES) return;

  withLock(file, () => {
    let curSize = 0;
    try { curSize = fs.statSync(file).size; } catch { return; }
    if (curSize <= MAX_HISTORY_BYTES) return;
    const raw = fs.readFileSync(file, 'utf8');
    const lines = raw.split(/\r?\n/).filter((l) => l.length > 0);
    const kept = [];
    let bytes = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      const b = Buffer.byteLength(lines[i], 'utf8') + 1;
      if (kept.length > 0 && bytes + b > TRIM_TARGET_BYTES) break;
      kept.push(lines[i]);
      bytes += b;
    }
    kept.reverse();
    writeTextAtomic(file, kept.join('\n') + (kept.length ? '\n' : ''));
  });
}

/** Return the last `limit` messages (oldest -> newest); [] if none; skips corrupt lines. */
export function channelHistory(name, limit = 20) {
  const canonical = normalizeChannel(name);
  const n = Math.max(0, Math.floor(Number(limit) || 0));
  if (n === 0) return [];
  let text;
  try { text = fs.readFileSync(historyFile(canonical), 'utf8'); } catch { return []; }
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch {}
  }
  return out.slice(-n);
}
