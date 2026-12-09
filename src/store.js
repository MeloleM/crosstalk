// Shared on-disk state: the agent registry and per-agent inboxes.
//
//   ~/.crosstalk/agents/<id>.json        one file per live session
//   ~/.crosstalk/inbox/<id>/<msg>.json   messages waiting for that session
//
// Everything is plain files written atomically (write tmp, rename), so any
// process on the machine can take part without a daemon.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const HOME = process.env.CROSSTALK_HOME || path.join(os.homedir(), '.crosstalk');
export const AGENTS_DIR = path.join(HOME, 'agents');
export const INBOX_DIR = path.join(HOME, 'inbox');
export const ATTACH_DIR = path.join(HOME, 'attachments');
export const DEAD_DIR = path.join(HOME, 'dead-letter');
const LOG_FILE = path.join(HOME, 'crosstalk.log');

export function ensureDirs() {
  for (const d of [HOME, AGENTS_DIR, INBOX_DIR, ATTACH_DIR, DEAD_DIR]) fs.mkdirSync(d, { recursive: true });
}

export function log(...parts) {
  try {
    ensureDirs();
    try { if (fs.statSync(LOG_FILE).size > 2_000_000) fs.renameSync(LOG_FILE, LOG_FILE + '.old'); } catch {}
    const line = parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ');
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} [${process.pid}] ${line}\n`);
  } catch {}
}

export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

export function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

export function newId(prefix = 'm') {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

/** Safe file-name component for an agent id. */
export function safeId(id) {
  return String(id).replace(/[^A-Za-z0-9._-]/g, '_');
}

// ---------------------------------------------------------------- inbox

export function inboxDir(agentId) {
  return path.join(INBOX_DIR, safeId(agentId));
}

/** Queue a message for an agent. Returns the path of the queued file. */
export function enqueue(agentId, msg) {
  const dir = inboxDir(agentId);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${Date.now()}-${safeId(msg.id)}.json`);
  writeJsonAtomic(file, msg);
  return file;
}

export function pending(agentId) {
  try {
    return fs.readdirSync(inboxDir(agentId)).filter((f) => f.endsWith('.json')).sort();
  } catch { return []; }
}

/**
 * Atomically take every waiting message for an agent. A message is claimed by
 * renaming its file, so when several receivers race for the same inbox (say a
 * hook and a sidecar) each message goes to exactly one of them.
 */
export function claim(agentId, { limit = 50 } = {}) {
  const dir = inboxDir(agentId);
  const out = [];
  for (const f of pending(agentId).slice(0, limit)) {
    const src = path.join(dir, f);
    const mine = `${src}.claimed-${process.pid}-${crypto.randomBytes(2).toString('hex')}`;
    try { fs.renameSync(src, mine); } catch { continue; } // someone else got it
    const msg = readJson(mine);
    try { fs.unlinkSync(mine); } catch {}
    if (msg) out.push(msg);
  }
  return out;
}

/** Put a message back after a failed delivery; gives up after 5 attempts. */
export function requeue(agentId, msg, error) {
  const attempts = (msg.attempts || 0) + 1;
  const next = { ...msg, attempts, lastError: String(error && error.message ? error.message : error) };
  if (attempts >= 5) {
    writeJsonAtomic(path.join(DEAD_DIR, `${Date.now()}-${safeId(msg.id)}.json`), { to: agentId, ...next });
    log('dead-letter', agentId, msg.id, next.lastError);
    return false;
  }
  enqueue(agentId, next);
  return true;
}

/** True once the given queued file has been claimed by a receiver. */
export function wasClaimed(file) {
  return !fs.existsSync(file);
}

/** Store long message bodies as files so they survive command-line limits. */
export function attach(msgId, text) {
  ensureDirs();
  const file = path.join(ATTACH_DIR, `${safeId(msgId)}.md`);
  fs.writeFileSync(file, text);
  return file;
}

/**
 * Call onReady whenever an inbox may have new mail. Uses fs.watch for speed and
 * a slow poll as a safety net (fs.watch is not reliable on every filesystem).
 * Returns a stop() function.
 */
export function watchInboxes(onReady, { pollMs = 1500 } = {}) {
  ensureDirs();
  let timer = null;
  const kick = () => {
    if (timer) return;
    timer = setTimeout(() => { timer = null; Promise.resolve(onReady()).catch((e) => log('watch handler error', e.message)); }, 60);
  };
  let watcher = null;
  try { watcher = fs.watch(INBOX_DIR, { recursive: true }, kick); } catch {
    try { watcher = fs.watch(INBOX_DIR, kick); } catch {}
  }
  const poll = setInterval(kick, pollMs);
  poll.unref?.();
  kick();
  return () => { clearInterval(poll); try { watcher?.close(); } catch {} };
}
