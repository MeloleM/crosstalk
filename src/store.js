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

// The registry can hold a session's local agentapi CSRF token, so on POSIX the
// whole tree is private to the user (on Windows the profile ACL already is).
let dirsReady = false;
export function ensureDirs() {
  if (dirsReady) return;
  for (const d of [HOME, AGENTS_DIR, INBOX_DIR, ATTACH_DIR, DEAD_DIR]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') { try { fs.chmodSync(d, 0o700); } catch {} }
  }
  dirsReady = true;
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** rename that retries the transient EPERM/EBUSY Windows raises while AV or another reader holds the file. */
function renameRetry(from, to) {
  for (let i = 0; ; i++) {
    try { return fs.renameSync(from, to); } catch (e) {
      if (i >= 6 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      sleepSync(10 + i * 15);
    }
  }
}

/**
 * Run fn while holding a lock file (O_EXCL create). Used around registry
 * read-modify-write so concurrent hooks/receivers don't drop each other's fields.
 */
export function withLock(name, fn, { staleMs = 3000, waitMs = 2000 } = {}) {
  const lock = `${name}.lock`;
  const start = Date.now();
  let fd = null;
  while (fd === null) {
    try { fd = fs.openSync(lock, 'wx'); } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > staleMs) { fs.unlinkSync(lock); continue; } } catch {}
      if (Date.now() - start > waitMs) break; // give up waiting; proceed unlocked rather than hang a hook
      sleepSync(15);
    }
  }
  try { return fn(); } finally {
    if (fd !== null) { try { fs.closeSync(fd); fs.unlinkSync(lock); } catch {} }
  }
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
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  try { renameRetry(tmp, file); } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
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
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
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
  // Prune week-old attachments so the folder doesn't grow forever.
  try {
    for (const f of fs.readdirSync(ATTACH_DIR)) {
      const p = path.join(ATTACH_DIR, f);
      if (Date.now() - fs.statSync(p).mtimeMs > 7 * 24 * 3600e3) fs.unlinkSync(p);
    }
  } catch {}
  const file = path.join(ATTACH_DIR, `${safeId(msgId)}.md`);
  fs.writeFileSync(file, text, { mode: 0o600 });
  return file;
}

/**
 * Call onReady whenever an inbox may have new mail. Uses fs.watch for speed and
 * a slow poll as a safety net (fs.watch is not reliable on every filesystem).
 * Returns a stop() function.
 */
export function watchInboxes(onReady, { pollMs = 1500, agentId } = {}) {
  ensureDirs();
  let timer = null;
  const kick = () => {
    if (timer) return;
    timer = setTimeout(() => { timer = null; Promise.resolve(onReady()).catch((e) => log('watch handler error', e.message)); }, 60);
  };
  let watcher = null;
  if (agentId) {
    // A single-agent receiver watches just its own inbox: works everywhere,
    // including platforms without recursive fs.watch.
    const dir = inboxDir(agentId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { watcher = fs.watch(dir, kick); } catch {}
  } else {
    try { watcher = fs.watch(INBOX_DIR, { recursive: true }, kick); } catch {
      try { watcher = fs.watch(INBOX_DIR, kick); } catch {}
    }
  }
  const poll = setInterval(kick, pollMs);
  poll.unref?.();
  kick();
  return () => { clearInterval(poll); try { watcher?.close(); } catch {} };
}
