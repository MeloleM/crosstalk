// Prints which Codex threads the app-server daemon has loaded right now, as
// {"ok":true,"threads":[...]} (or {"ok":false,"error":...}), then exits.
//
// Run as its own process (the adapter calls it with spawnSync, because listing
// and resolving are synchronous). It talks to the running daemon through
// `codex app-server proxy`, which relays stdio to the daemon's control socket:
// a WebSocket carrying JSON-RPC. Read-only: initialize, thread/loaded/list, and
// a metadata-only thread/read per loaded thread (recency, sub-thread or not).
// A thread stays loaded while a window has it open. A closed window's thread is
// unloaded too, but only after a few minutes, so recency (from thread/read)
// tells the current threads from the ones about to go.
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { findCodex } from './codex.js';
import { VERSION } from '../version.js';

let child = null;
let finished = false;
function done(result) {
  if (finished) return;
  finished = true;
  try { child?.kill(); } catch {}
  process.stdout.write(JSON.stringify(result), () => process.exit(0));
}
setTimeout(() => done({ ok: false, error: 'timed out' }), 6000).unref();

// Client frames must be masked (RFC 6455); messages here are far below 64 KiB.
function frame(text) {
  const payload = Buffer.from(text);
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x81, 0x80 | n]) : Buffer.from([0x81, 0x80 | 126, n >> 8, n & 255]);
  const mask = crypto.randomBytes(4);
  return Buffer.concat([head, mask, Buffer.from(payload.map((b, i) => b ^ mask[i % 4]))]);
}

function start(codex) {
  child = spawn(codex.file, [...codex.pre, 'app-server', 'proxy'], { windowsHide: true, shell: false });
  child.on('error', (e) => done({ ok: false, error: e.message }));
  child.on('exit', (code) => done({ ok: false, error: `proxy exited ${code}` }));
  child.stderr.on('data', () => {});
  const send = (o) => child.stdin.write(frame(JSON.stringify(o)));

  const threads = [];
  const details = {};
  const READ_BASE = 1000;
  let buf = Buffer.alloc(0);
  let upgraded = false;
  child.stdout.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    if (!upgraded) {
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      if (!/^HTTP\/1\.1 101/.test(buf.subarray(0, end).toString())) return done({ ok: false, error: 'no websocket upgrade' });
      upgraded = true;
      buf = buf.subarray(end + 4);
      send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'crosstalk', version: VERSION } } });
    }
    while (buf.length >= 2) {
      let len = buf[1] & 127;
      let off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (buf.length < off + len) return;
      const op = buf[0] & 15;
      const text = buf.subarray(off, off + len).toString();
      buf = buf.subarray(off + len);
      if (op === 8) return done({ ok: false, error: 'socket closed' });
      if (op !== 1) continue;
      let m;
      try { m = JSON.parse(text); } catch { continue; }
      if (m.id === 1) {
        if (m.error) return done({ ok: false, error: JSON.stringify(m.error) });
        send({ method: 'initialized' });
        send({ id: 2, method: 'thread/loaded/list', params: {} });
      } else if (typeof m.id === 'number' && m.id >= 2 && m.id < READ_BASE) {
        if (m.error || !m.result || !Array.isArray(m.result.data)) return done({ ok: false, error: JSON.stringify(m.error || m.result) });
        threads.push(...m.result.data);
        if (m.result.nextCursor && m.id < 50) { send({ id: m.id + 1, method: 'thread/loaded/list', params: { cursor: m.result.nextCursor } }); continue; }
        // A thread stays loaded for a while after its window closes, so read
        // each one's metadata: how recently it was active, and whether it is a
        // sub-thread (a subagent's) rather than a window's conversation.
        if (!threads.length) return done({ ok: true, threads, details: {} });
        threads.forEach((threadId, i) => send({ id: READ_BASE + i, method: 'thread/read', params: { threadId, includeTurns: false } }));
      } else if (typeof m.id === 'number' && m.id >= READ_BASE) {
        const t = m.result && m.result.thread;
        const id = threads[m.id - READ_BASE];
        if (id) details[id] = t ? {
          createdAt: t.createdAt ?? null, updatedAt: t.updatedAt ?? null, recencyAt: t.recencyAt ?? null,
          parentThreadId: t.parentThreadId ?? null, ephemeral: Boolean(t.ephemeral), cwd: t.cwd ?? null,
          status: t.status && t.status.type ? t.status.type : null,
        } : { error: true };
        if (Object.keys(details).length === threads.length) return done({ ok: true, threads, details });
      }
    }
  });

  child.stdin.write(`GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
}

const codex = findCodex();
if (codex) start(codex);
else done({ ok: false, error: 'codex CLI not found' });
