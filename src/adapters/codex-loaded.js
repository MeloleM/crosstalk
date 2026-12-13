// Prints which Codex threads the app-server daemon has loaded right now, as
// {"ok":true,"threads":[...],"details":{...}} (or {"ok":false,"error":...}), then exits.
//
// Run as its own process (the adapter calls it with spawnSync, because listing
// and resolving are synchronous). Read-only: initialize, thread/loaded/list, and
// a metadata-only thread/read per loaded thread (recency, sub-thread or not).
// A thread stays loaded while a window has it open. A closed window's thread is
// unloaded too, but only after a few minutes, so recency (from thread/read)
// tells the current threads from the ones about to go.
import { connectCodex } from './codex-rpc.js';

let finished = false;
let conn = null;
function done(result) {
  if (finished) return;
  finished = true;
  try { conn?.close(); } catch {}
  process.stdout.write(JSON.stringify(result), () => process.exit(0));
}
setTimeout(() => done({ ok: false, error: 'timed out' }), 6000).unref();

try {
  conn = await connectCodex({ timeoutMs: 5000 });
  const threads = [];
  let cursor;
  for (let page = 0; page < 50; page++) {
    const r = await conn.call('thread/loaded/list', cursor ? { cursor } : {});
    if (!r || !Array.isArray(r.data)) throw new Error(JSON.stringify(r));
    threads.push(...r.data);
    if (!r.nextCursor) break;
    cursor = r.nextCursor;
  }
  // A thread stays loaded for a while after its window closes, so read each
  // one's metadata: how recently it was active, and whether it is a sub-thread
  // (a subagent's) rather than a window's conversation.
  const details = {};
  await Promise.all(threads.map(async (threadId) => {
    try {
      const t = (await conn.call('thread/read', { threadId, includeTurns: false }))?.thread;
      details[threadId] = t ? {
        createdAt: t.createdAt ?? null, updatedAt: t.updatedAt ?? null, recencyAt: t.recencyAt ?? null,
        parentThreadId: t.parentThreadId ?? null, ephemeral: Boolean(t.ephemeral), cwd: t.cwd ?? null,
        status: t.status && t.status.type ? t.status.type : null,
      } : { error: true };
    } catch { details[threadId] = { error: true }; }
  }));
  done({ ok: true, threads, details });
} catch (e) {
  done({ ok: false, error: e.message });
}
