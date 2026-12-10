// Threads (reply_to / hop counting) and watchers (tell me when an agent goes
// idle or exits). Both are small files under ~/.crosstalk so any process can use them.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HOME, readJson, writeJsonAtomic, safeId, enqueue, newId, log } from './store.js';

const MSG_DIR = path.join(HOME, 'messages');
const WATCH_DIR = path.join(HOME, 'watchers');
export const MAX_HOPS = 20;

// ---------------------------------------------------------------- message index

/** Remember who sent what in which thread, so a reply can find its thread and hop count. */
export function recordMessage(msg) {
  fs.mkdirSync(MSG_DIR, { recursive: true, mode: 0o700 });
  writeJsonAtomic(path.join(MSG_DIR, `${safeId(msg.id)}.json`), {
    id: msg.id, thread: msg.thread, hop: msg.hop || 0, replyTo: msg.replyTo || null,
    from: msg.from, to: msg.to, channel: msg.channel || null, ts: msg.ts,
    kind: msg.kind || null, expectsReply: msg.expectsReply || null, priority: msg.priority || null,
    text: msg.text, files: msg.files || undefined, // for `crosstalk show <id>`; pruned after 7 days
  });
  if (Math.random() < 0.05) prune(MSG_DIR, 7);
}

export function getMessage(id) {
  return id ? readJson(path.join(MSG_DIR, `${safeId(id)}.json`)) : null;
}

/**
 * Thread placement for a new message. A reply joins its parent's thread one hop
 * deeper; anything else starts a thread named after itself.
 */
export function threadFor(msgId, replyTo) {
  if (!replyTo) return { thread: msgId, hop: 0 };
  const parent = getMessage(replyTo);
  if (!parent) return { thread: replyTo, hop: 1 }; // unknown parent (pruned, other machine): start counting again
  return { thread: parent.thread || parent.id, hop: (parent.hop || 0) + 1 };
}

function prune(dir, days) {
  try {
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      if (Date.now() - fs.statSync(p).mtimeMs > days * 24 * 3600e3) fs.unlinkSync(p);
    }
  } catch {}
}

// ---------------------------------------------------------------- watchers

function watchDir(targetId) { return path.join(WATCH_DIR, safeId(targetId)); }

/** One-shot subscription: notify `watcher` (an agent) when `targetId` goes idle or exits. */
export function addWatcher(targetId, watcher, on = 'idle') {
  const id = newId('watch');
  writeJsonAtomic(path.join(watchDir(targetId), `${id}.json`), {
    id, targetId, on, watcherId: watcher.id, watcherName: watcher.name, createdAt: Date.now(),
  });
  return id;
}

/** Move pending watchers from one agent id to another (provisional -> real session). */
export function moveWatchers(fromId, toId) {
  const from = watchDir(fromId);
  let files = [];
  try { files = fs.readdirSync(from).filter((f) => f.endsWith('.json')); } catch { return; }
  fs.mkdirSync(watchDir(toId), { recursive: true, mode: 0o700 });
  for (const f of files) { try { fs.renameSync(path.join(from, f), path.join(watchDir(toId), f)); } catch {} }
}

export function hasWatchers(targetId) {
  try { return fs.readdirSync(watchDir(targetId)).some((f) => f.endsWith('.json')); } catch { return false; }
}

/**
 * Fire the target's watchers for an event ('idle' or 'exit'). An exit also
 * fires idle watchers, since that agent will never go idle now. Each watcher is
 * claimed by renaming its file, so it fires exactly once.
 */
export function fireWatchers(target, type) {
  if (!target || !target.id) return 0;
  const dir = watchDir(target.id);
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return 0; }
  let fired = 0;
  for (const f of files) {
    const src = path.join(dir, f);
    const w = readJson(src);
    if (!w || (w.on !== type && type !== 'exit')) continue;
    const mine = `${src}.fired-${process.pid}-${crypto.randomBytes(2).toString('hex')}`;
    try { fs.renameSync(src, mine); } catch { continue; }
    try { fs.unlinkSync(mine); } catch {}
    const what = type === 'idle' ? 'finished its turn and is now idle' : 'has ended (its session is gone)';
    enqueue(w.watcherId, {
      id: newId('evt'), ts: Date.now(), kind: 'event', expectsReply: 'none',
      event: { type: `agent-${type}`, agent: target.name },
      from: { id: target.id, name: target.name, harness: target.harness },
      text: `${target.name} ${what}.`,
    });
    fired++;
  }
  if (fired) log('watchers fired', target.id, type, fired);
  return fired;
}
