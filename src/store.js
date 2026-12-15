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

/**
 * Queue a message for an agent. The file name starts with the time it becomes
 * deliverable (now, or msg.notBefore for a retry), so a sorted directory listing
 * is the delivery order and backed-off retries simply wait their turn.
 */
let enqueueSeq = 0;
export function enqueue(agentId, msg) {
  const dir = inboxDir(agentId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const at = Math.max(Date.now(), Number(msg.notBefore) || 0);
  // Quiet messages are marked in the file name so receivers can leave them for
  // the session's next natural turn without opening every file.
  // <deliverable-at ms>-<per-process sequence>-<id>: the sequence keeps FIFO order
  // for messages queued within the same millisecond (fast machines do that).
  const seq = String(enqueueSeq = (enqueueSeq + 1) % 1e6).padStart(6, '0');
  const file = path.join(dir, `${at}-${seq}-${safeId(msg.id)}${msg.priority === 'quiet' ? '.quiet' : ''}.json`);
  writeJsonAtomic(file, msg);
  writeReceipt(msg.id, agentId, { state: msg.attempts ? 'retry' : 'queued', attempt: msg.attempts || 0, error: msg.lastError || null });
  return file;
}

/** Waiting message files, oldest first. readyOnly skips retries still backing off. */
export function pending(agentId, { readyOnly = false, quiet } = {}) {
  let files;
  try { files = fs.readdirSync(inboxDir(agentId)).filter((f) => f.endsWith('.json')).sort(); } catch { return []; }
  if (quiet === false) files = files.filter((f) => !f.endsWith('.quiet.json'));
  if (!readyOnly) return files;
  const now = Date.now();
  return files.filter((f) => (parseInt(f, 10) || 0) <= now);
}

/**
 * Atomically take the ready messages for an agent. A message is claimed by
 * renaming its file, so when several receivers race for the same inbox (say a
 * hook and a resident receiver) each message goes to exactly one of them.
 * A message that already has a "delivered" receipt for this agent is a
 * duplicate (for example re-queued after a crash) and is dropped here.
 *
 * includeQuiet: true takes everything, false leaves quiet mail for a natural
 * turn, and 'ride' takes quiet mail only along with wake mail. 'ride' is what a
 * path that starts a turn uses: quiet mail never starts one, but a wake message
 * must not overtake quiet mail sent before it. Messages come back in the order
 * they were sent, retries included.
 */
export function claim(agentId, { limit = 50, minAgeMs = 0, includeQuiet = true } = {}) {
  const dir = inboxDir(agentId);
  const out = []; // { file, msg }
  const cutoff = Date.now() - minAgeMs;
  const isQuiet = (f) => f.endsWith('.quiet.json');
  const take = (files) => {
    for (const f of files) {
      if (out.length >= limit) break;
      if (minAgeMs && (parseInt(f, 10) || 0) > cutoff) continue; // too fresh: leave it to a faster path
      const src = path.join(dir, f);
      const mine = `${src}.claimed-${process.pid}-${crypto.randomBytes(2).toString('hex')}`;
      try { fs.renameSync(src, mine); } catch { continue; } // someone else got it
      const msg = readJson(mine);
      try { fs.unlinkSync(mine); } catch {}
      if (!msg) continue;
      if (receipt(msg.id, agentId)?.state === 'delivered') { log('dedupe', msg.id, agentId); continue; }
      writeReceipt(msg.id, agentId, { state: 'leased', attempt: msg.attempts || 0 });
      out.push({ file: f, msg });
    }
  };
  const ready = pending(agentId, { readyOnly: true });
  if (includeQuiet === true) take(ready);
  else {
    // Wake mail first: if another receiver got it, the quiet mail stays put.
    take(ready.filter((f) => !isQuiet(f)));
    if (includeQuiet === 'ride' && out.length) take(ready.filter(isQuiet));
  }
  const sentAt = (x) => Number(x.msg.ts) || parseInt(x.file, 10) || 0;
  return out.sort((a, b) => sentAt(a) - sentAt(b) || (a.file < b.file ? -1 : 1)).map((x) => x.msg);
}

/**
 * Put a message back after a failed delivery, with exponential backoff
 * (2s, 4s, 8s, 16s); the fifth failure goes to dead-letter.
 */
export function requeue(agentId, msg, error) {
  const attempts = (msg.attempts || 0) + 1;
  const lastError = String(error && error.message ? error.message : error);
  const next = { ...msg, attempts, lastError, notBefore: Date.now() + Math.min(60000, 1000 * 2 ** attempts) };
  if (attempts >= 5) {
    writeJsonAtomic(path.join(DEAD_DIR, `${Date.now()}-${safeId(msg.id)}.json`), { to: agentId, ...next });
    writeReceipt(msg.id, agentId, { state: 'dead', attempt: attempts, error: lastError });
    log('dead-letter', agentId, msg.id, lastError);
    return false;
  }
  enqueue(agentId, next);
  return true;
}

/**
 * A delivery of several claimed messages failed at `failed`: back that one off,
 * and put the rest back to wait as long (without counting an attempt against
 * them), so a receiver that is down is not retried in a tight loop.
 */
export function requeueBatch(agentId, failed, rest, error) {
  requeue(agentId, failed, error);
  const notBefore = Date.now() + Math.min(60000, 1000 * 2 ** ((failed.attempts || 0) + 1));
  for (const m of rest) enqueue(agentId, { ...m, notBefore: Math.max(notBefore, Number(m.notBefore) || 0) });
}

// ---------------------------------------------------------------- receipts
// receipts/<msgId>/<agentId>.json: what actually happened to one message for
// one recipient (queued -> leased -> delivered | retry | dead). Senders read
// these instead of guessing from the inbox; claim() uses them to drop duplicates.

const RECEIPTS_DIR = path.join(HOME, 'receipts');

export function writeReceipt(msgId, agentId, fields) {
  try {
    const file = path.join(RECEIPTS_DIR, safeId(msgId), `${safeId(agentId)}.json`);
    const prev = readJson(file) || {};
    writeJsonAtomic(file, { v: 1, msg: msgId, to: agentId, via: null, attempt: 0, error: null, ...prev, ...fields, at: Date.now() });
    if (Math.random() < 0.02) pruneDir(RECEIPTS_DIR, 7);
  } catch (e) { log('receipt write failed', msgId, agentId, e.message); }
}

export function receipt(msgId, agentId) {
  return readJson(path.join(RECEIPTS_DIR, safeId(msgId), `${safeId(agentId)}.json`));
}

/** Record a successful hand-over to the harness (it accepted the text). */
export function markDelivered(agentId, msg, via) {
  writeReceipt(msg.id || msg, agentId, { state: 'delivered', via, attempt: msg.attempts || 0, error: null });
}

function pruneDir(dir, days) {
  try {
    for (const d of fs.readdirSync(dir)) {
      const p = path.join(dir, d);
      if (Date.now() - fs.statSync(p).mtimeMs > days * 24 * 3600e3) fs.rmSync(p, { recursive: true, force: true });
    }
  } catch {}
}

// ---------------------------------------------------------------- secrets
// Credentials (the agy language-server address + CSRF token) live apart from the
// registry so listing agents never touches them; files are 0600 on POSIX.

const SECRETS_DIR = path.join(HOME, 'secrets');
export function writeSecret(agentId, data) {
  fs.mkdirSync(SECRETS_DIR, { recursive: true, mode: 0o700 });
  writeJsonAtomic(path.join(SECRETS_DIR, `${safeId(agentId)}.json`), data);
}
export function readSecret(agentId) { return readJson(path.join(SECRETS_DIR, `${safeId(agentId)}.json`)); }
export function deleteSecret(agentId) { try { fs.unlinkSync(path.join(SECRETS_DIR, `${safeId(agentId)}.json`)); } catch {} }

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
  // An unhandled 'error' on an FSWatcher would crash the host process (for the
  // OpenCode plugin that is OpenCode itself). Drop the watcher; the poll remains.
  watcher?.on?.('error', (e) => { log('inbox watcher error', e.message); try { watcher.close(); } catch {} watcher = null; });
  const poll = setInterval(kick, pollMs);
  poll.unref?.();
  kick();
  return () => { clearInterval(poll); try { watcher?.close(); } catch {} };
}

// ---------------------------------------------------------------- notices
// One-line "you've got mail" notices for harnesses whose UI shows nothing when a
// message is delivered straight into the session (Antigravity's agentapi). The
// session's own hook picks them up and shows them to the user.
const NOTICES_DIR = path.join(HOME, 'notices');
let noticeSeq = 0;

/** Leave a notice; returns its file (so a failed delivery can take it back) or null. */
export function addNotice(agentId, line) {
  try {
    const dir = path.join(NOTICES_DIR, safeId(agentId));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const seq = String(noticeSeq = (noticeSeq + 1) % 1e6).padStart(6, '0');
    const file = path.join(dir, `${Date.now()}-${process.pid}-${seq}.json`);
    writeJsonAtomic(file, { line: String(line), at: Date.now() });
    return file;
  } catch (e) { log('notice write failed', agentId, e.message); return null; }
}

export function dropNotice(file) { if (file) { try { fs.unlinkSync(file); } catch {} } }

/** Remove everything left for an agent (it ended). */
export function clearNotices(agentId) {
  try { fs.rmSync(path.join(NOTICES_DIR, safeId(agentId)), { recursive: true, force: true }); } catch {}
}

/** Take (and remove) an agent's pending notices, oldest first. Stale ones are dropped unseen. */
export function takeNotices(agentId, { maxAgeMs = 15 * 60e3 } = {}) {
  const dir = path.join(NOTICES_DIR, safeId(agentId));
  let files;
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort(); } catch { return []; }
  const lines = [];
  for (const f of files) {
    const src = path.join(dir, f);
    const mine = `${src}.taken-${process.pid}`;
    try { fs.renameSync(src, mine); } catch { continue; } // another hook took it
    const n = readJson(mine);
    try { fs.unlinkSync(mine); } catch {}
    if (n && n.line && Date.now() - (n.at || 0) <= maxAgeMs) lines.push(n.line);
  }
  return lines;
}
