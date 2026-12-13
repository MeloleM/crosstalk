// A JSON-RPC client for Codex's shared app-server daemon. It goes through
// `codex app-server proxy`, which relays stdio to the daemon's control socket:
// a WebSocket carrying JSON-RPC. Used for thread liveness (codex-loaded.js) and
// for commands the daemon runs itself (thread/compact/start, rate limits, MCP
// server status), which need no window.
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { findCodex } from './codex.js';
import { VERSION } from '../version.js';

// Client frames must be masked (RFC 6455).
function frame(text) {
  const payload = Buffer.from(text);
  const n = payload.length;
  let head;
  if (n < 126) head = Buffer.from([0x81, 0x80 | n]);
  else if (n < 65536) head = Buffer.from([0x81, 0x80 | 126, n >> 8, n & 255]);
  else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(n), 2); }
  const mask = crypto.randomBytes(4);
  return Buffer.concat([head, mask, Buffer.from(payload.map((b, i) => b ^ mask[i % 4]))]);
}

/**
 * Connect to the daemon and initialize. Resolves to { call(method, params),
 * close() }; call() resolves to the result or rejects with the JSON-RPC error.
 */
export function connectCodex({ timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const codex = findCodex();
    if (!codex) return reject(new Error('codex CLI not found (set CROSSTALK_CODEX_BIN)'));
    const child = spawn(codex.file, [...codex.pre, 'app-server', 'proxy'], { windowsHide: true, shell: false });
    const pending = new Map(); // id -> { resolve, reject }
    let nextId = 1;
    let ready = false;
    let closed = false;
    const fail = (err) => {
      if (closed) return;
      closed = true;
      try { child.kill(); } catch {}
      for (const p of pending.values()) p.reject(err);
      pending.clear();
      if (!ready) reject(err);
    };
    const timer = setTimeout(() => fail(new Error('timed out connecting to the Codex app-server')), timeoutMs);
    child.on('error', (e) => fail(e));
    let errText = '';
    child.stderr.on('data', (d) => { if (errText.length < 2000) errText += d; });
    child.on('exit', (code) => fail(new Error(`codex app-server proxy exited ${code}${errText.trim() ? `: ${errText.trim().split(/\r?\n/).slice(-2).join(' ')}` : ' (is a Codex window open?)'}`)));
    const send = (o) => child.stdin.write(frame(JSON.stringify(o)));
    const call = (method, params) => new Promise((res, rej) => {
      if (closed) return rej(new Error('connection closed'));
      const id = nextId++;
      pending.set(id, { resolve: res, reject: rej });
      send({ id, method, params: params ?? {} });
    });
    const api = { call, close: () => { closed = true; clearTimeout(timer); try { child.kill(); } catch {} } };

    let buf = Buffer.alloc(0);
    let upgraded = false;
    child.stdout.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (!upgraded) {
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        if (!/^HTTP\/1\.1 101/.test(buf.subarray(0, end).toString())) return fail(new Error('no websocket upgrade from the Codex app-server'));
        upgraded = true;
        buf = buf.subarray(end + 4);
        call('initialize', { clientInfo: { name: 'crosstalk', version: VERSION } }).then(() => {
          send({ method: 'initialized' });
          ready = true;
          clearTimeout(timer);
          resolve(api);
        }, (e) => fail(new Error(`initialize failed: ${e.message}`)));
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
        if (op === 8) return fail(new Error('the Codex app-server closed the connection'));
        if (op !== 1) continue;
        let m;
        try { m = JSON.parse(text); } catch { continue; }
        if (m.id == null || !pending.has(m.id) || m.method) continue; // notifications and server requests are ignored
        const p = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) p.reject(new Error(m.error.message || JSON.stringify(m.error)));
        else p.resolve(m.result);
      }
    });
    child.stdin.write(`GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  });
}

/** One-shot: connect, run the calls in order, close. Each entry is { result } or { error }. */
export async function codexRpc(calls, opts = {}) {
  const c = await connectCodex(opts);
  const out = [];
  try {
    for (const { method, params } of calls) {
      try { out.push({ result: await withTimeout(c.call(method, params), opts.callTimeoutMs || 20000, method) }); }
      catch (e) { out.push({ error: e.message }); }
    }
  } finally { c.close(); }
  return out;
}

function withTimeout(p, ms, what) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what} timed out`)), ms); })]).finally(() => clearTimeout(t));
}
