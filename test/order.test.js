// Mail is read in the order it was sent, on every path: a wake message takes
// earlier quiet mail along instead of overtaking it. And a session that mail
// reaches by itself never blocks in read_messages.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../bin/crosstalk.js', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-order-'));
process.env.CROSSTALK_HOME = path.join(tmp, 'home');
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
process.env.CROSSTALK_DOORBELL = '0';
process.env.CROSSTALK_CODEX_LOADED = '0';
// Stand-ins for the harness CLIs: `node agentapi ...` and `node queue ...` run
// these scripts from the working directory and record what they were given.
const sent = path.join(tmp, 'sent.jsonl');
const recorder = `require('fs').appendFileSync(${JSON.stringify(sent)}, JSON.stringify(process.argv.slice(2)) + '\\n'); console.log('{}');`;
for (const name of ['agentapi', 'queue']) fs.writeFileSync(path.join(tmp, name), recorder);
process.env.CROSSTALK_CODEX_BIN = process.execPath;
process.chdir(tmp);

const store = await import('../src/store.js');
const registry = await import('../src/registry.js');
const { sendMessage, wakesOnMail } = await import('../src/core.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (ok, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (ok()) return true; await sleep(50); } return ok(); };
const sentNow = () => { try { return fs.readFileSync(sent, 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
const from = { id: 'claude-sender0001', name: 'sender@claude', harness: 'claude', cwd: tmp };
const inOrder = (text, ...words) => { const at = words.map((w) => text.indexOf(w)); assert.ok(at.every((x) => x >= 0), `all of ${words} in: ${text.slice(0, 200)}`); assert.deepEqual(at, [...at].sort((a, b) => a - b), `order of ${words}`); };
const mail = (text, priority = 'wake', ts = Date.now()) => ({ id: store.newId('msg'), ts, from, text, expectsReply: 'open', priority });

test('claim: quiet mail rides along in sent order, never alone; a retry keeps its place', async () => {
  const id = 'opencode-ride000001';
  store.enqueue(id, mail('QUIET', 'quiet'));
  assert.deepEqual(store.claim(id, { includeQuiet: 'ride' }), [], 'quiet mail alone is left for a natural turn');
  store.enqueue(id, mail('WAKE'));
  assert.deepEqual(store.claim(id, { includeQuiet: 'ride' }).map((m) => m.text), ['QUIET', 'WAKE']);
  store.enqueue(id, mail('SENT-SECOND', 'wake', 2000));
  store.enqueue(id, mail('SENT-FIRST-BUT-RETRIED', 'wake', 1000));
  assert.deepEqual(store.claim(id).map((m) => m.text), ['SENT-FIRST-BUT-RETRIED', 'SENT-SECOND']);
});

for (const [label, fields, push] of [
  ['Antigravity (agentapi)', { harness: 'antigravity', sessionId: 'feed-order-0001', receiver: { kind: 'agy-agentapi', pid: process.pid } }, (argv) => argv[3]],
  ['Codex (codex queue)', { harness: 'codex', sessionId: '01a2feed-0000-7000-8000-0000000order' }, (argv) => argv[3]],
]) {
  test(`${label}: an earlier quiet message goes in with the next one, first, as one push`, async () => {
    fs.rmSync(sent, { force: true });
    const a = registry.register({ ...fields, pid: process.pid, cwd: path.join(tmp, 'proj'), status: 'idle' });
    if (a.harness === 'antigravity') store.writeSecret(a.id, { ls: 'localhost:1', csrf: 'x', exe: process.execPath });
    const q = await sendMessage({ from, to: a.name, text: 'QUIET-PLAN', expectsReply: 'none' });
    assert.equal(q.quiet, true);
    assert.equal(sentNow().length, 0, 'quiet mail alone starts nothing');
    const w = await sendMessage({ from, to: a.name, text: 'WAKE-NUMBERS' });
    assert.equal(w.delivered, true, JSON.stringify(w));
    const pushes = sentNow();
    assert.equal(pushes.length, 1, 'one push, so one turn');
    inOrder(push(pushes[0]), 'QUIET-PLAN', 'WAKE-NUMBERS');
    assert.deepEqual(store.pending(a.id), [], 'nothing left to arrive late');
    assert.equal(store.receipt(q.msgId, a.id).state, 'delivered');
    if (a.harness === 'antigravity') inOrder(store.takeNotices(a.id).join('\n'), 'QUIET-PLAN', 'WAKE-NUMBERS');
  });
}

test('a batch too long for one command line is split, still in order', async () => {
  fs.rmSync(sent, { force: true });
  const a = registry.getAgent(registry.makeId('codex', '01a2feed-0000-7000-8000-0000000order'));
  for (const n of ['ONE', 'TWO', 'THREE']) store.enqueue(a.id, mail(`${n} ${'x'.repeat(9000)}`));
  await sendMessage({ from, to: a.name, text: 'FOUR' });
  const pushes = sentNow().map((argv) => argv[3]);
  assert.ok(pushes.length > 1 && pushes.every((t) => t.length < 24000), `lengths ${pushes.map((t) => t.length)}`);
  inOrder(pushes.join('\n'), 'ONE', 'TWO', 'THREE', 'FOUR');
});

test('turn-end hooks (agy, Codex): wake mail brings earlier quiet mail, first; quiet alone does not extend the turn', () => {
  const hook = (which, input) => JSON.parse(spawnSync(process.execPath, [CLI, 'hook', which], { input: JSON.stringify(input), encoding: 'utf8', env: process.env }).stdout || '{}');
  for (const [which, harness, sid, stop] of [
    ['agy', 'antigravity', 'feed-order-0002', { hookEventName: 'Stop', conversationId: 'feed-order-0002', cwd: '/w/stop' }],
    ['codex', 'codex', '01a2feed-0000-7000-8000-000000stop01', { hook_event_name: 'Stop', session_id: '01a2feed-0000-7000-8000-000000stop01', cwd: '/w/stop' }],
  ]) {
    const id = registry.makeId(harness, sid);
    store.enqueue(id, mail('QUIET-A', 'quiet'));
    assert.equal(hook(which, stop).decision, undefined, `${which}: quiet mail waits`);
    store.enqueue(id, mail('WAKE-B'));
    inOrder(hook(which, stop).reason || '', 'QUIET-A', 'WAKE-B');
  }
});

// ---- Claude Code, end to end: a real crosstalk MCP server serving a fake session
const servers = [];
after(() => { for (const s of servers) { s.child.kill(); s.pipe.close(); } });
async function claudeSession(sessionId, entrypoint) {
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId, cwd: path.join(tmp, sessionId), entrypoint, status: 'idle' }));
  const addr = process.platform === 'win32' ? `\\\\.\\pipe\\crosstalk-test-${process.pid}-${sessionId}` : path.join(tmp, `${sessionId}.sock`);
  const got = []; // messages the session was sent
  const pipe = net.createServer((c) => { let b = ''; c.on('data', (d) => { b += d; }); c.on('end', () => { for (const l of b.split('\n').filter(Boolean)) { const j = JSON.parse(l); if (j.type === 'user') got.push(j.message.content); } }); c.on('error', () => {}); });
  await new Promise((r) => pipe.listen(addr, r));
  const child = spawn(process.execPath, [CLI, 'mcp'], { env: { ...process.env, CLAUDE_CODE_SESSION_ID: sessionId, CLAUDE_CODE_MESSAGING_SOCKET: addr, CLAUDE_CODE_MESSAGING_TOKEN: 't' }, stdio: ['pipe', 'pipe', 'inherit'] });
  const replies = new Map();
  let buf = '';
  child.stdout.on('data', (d) => { buf += d; const lines = buf.split('\n'); buf = lines.pop(); for (const l of lines.filter(Boolean)) { const j = JSON.parse(l); replies.get(j.id)?.(j.result); } });
  let n = 0;
  const call = (name, args) => new Promise((res) => { replies.set(++n, (r) => res(r.content[0].text)); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method: 'tools/call', params: { name, arguments: args } }) + '\n'); });
  servers.push({ child, pipe });
  const id = registry.makeId('claude', sessionId);
  assert.ok(await waitFor(() => registry.getAgent(id)?.receiver?.kind === 'claude-pipe'), 'server registered its session');
  return { id, got, call };
}

test('Claude Code: sent order on arrival, and read_messages never blocks', async () => {
  const s = await claudeSession('order-tab', 'claude-vscode');
  store.enqueue(s.id, mail('QUIET-FIRST', 'quiet'));
  await sleep(2500);
  assert.equal(s.got.length, 0, 'an idle session is not woken by quiet mail');
  store.enqueue(s.id, mail('WAKE-SECOND'));
  assert.ok(await waitFor(() => s.got.length === 2), `got ${s.got.length}`);
  inOrder(s.got.join('\n'), 'QUIET-FIRST', 'WAKE-SECOND');

  const t = Date.now();
  const r = await s.call('read_messages', { wait_seconds: 30 });
  assert.ok(Date.now() - t < 5000, `returned after ${Date.now() - t} ms`);
  assert.match(r, /arrive in this session by themselves[\s\S]*end your turn/);
  assert.equal(wakesOnMail(registry.getAgent(s.id)), true);
});

test('Claude Code one-shot run (claude -p): read_messages may wait, and gets the message itself', async () => {
  const s = await claudeSession('order-oneshot', 'sdk-cli');
  setTimeout(() => store.enqueue(s.id, mail('THE-ANSWER')), 1500);
  const t = Date.now();
  const r = await s.call('read_messages', { wait_seconds: 20 });
  assert.match(r, /THE-ANSWER/);
  assert.ok(Date.now() - t < 10000, 'returned as soon as it arrived');
  assert.equal(s.got.length, 0, 'not also pushed behind the blocked call');
});
