// Who a message is from: the session whose process runs this crosstalk server,
// never one whose identity merely leaked into the environment.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../bin/crosstalk.js', import.meta.url));
const HOST = fileURLToPath(new URL('./fakes/fake-host.mjs', import.meta.url));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-identity-')));
process.env.CROSSTALK_HOME = path.join(tmp, 'home');
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
process.env.CROSSTALK_CODEX_LOADED = '0';
process.env.CROSSTALK_DOORBELL = '0';
process.env.PLAIN_NODE = process.execPath;
for (const k of ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN']) delete process.env[k];

const store = await import('../src/store.js');
const registry = await import('../src/registry.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (ok, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (ok()) return true; await sleep(50); } return ok(); };
const cleanup = [];
after(() => { for (const f of cleanup.reverse()) { try { f(); } catch {} } });

/** A copy of node named after a harness, so the process scan recognises it. */
function exeNamed(name) {
  const file = path.join(tmp, process.platform === 'win32' ? `${name}.exe` : name);
  if (!fs.existsSync(file)) { try { fs.linkSync(process.execPath, file); } catch { fs.copyFileSync(process.execPath, file); fs.chmodSync(file, 0o755); } }
  return file;
}
/** A Claude Code session's inbox socket and environment. */
async function claudeEnv(sessionId) {
  const addr = process.platform === 'win32' ? `\\\\.\\pipe\\crosstalk-id-${process.pid}-${sessionId}` : path.join(tmp, `${sessionId}.sock`);
  const got = [];
  const server = net.createServer((c) => { let b = ''; c.on('data', (d) => { b += d; }); c.on('end', () => got.push(b)); c.on('error', () => {}); });
  await new Promise((r) => server.listen(addr, r));
  cleanup.push(() => server.close());
  return { got, env: { CLAUDE_CODE_SESSION_ID: sessionId, CLAUDE_CODE_MESSAGING_SOCKET: addr, CLAUDE_CODE_MESSAGING_TOKEN: 't' } };
}
function claudeSessionFile(sessionId, pid) {
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify({ pid, sessionId, cwd: path.join(tmp, sessionId), entrypoint: 'cli', status: 'idle' }));
}
/** Start a harness that runs crosstalk's MCP server; returns its pid and a tool-call function. */
function host(harness, { env = {}, cwd = tmp, wrapped = false } = {}) {
  const child = spawn(exeNamed(harness), [HOST, CLI, ...(wrapped ? ['wrapped'] : [])], { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  cleanup.push(() => child.stdin.end());
  const replies = new Map();
  let buf = '';
  let n = 0;
  child.stdout.on('data', (d) => { buf += d; const lines = buf.split('\n'); buf = lines.pop(); for (const l of lines.filter(Boolean)) { const j = JSON.parse(l); replies.get(j.id)?.(j.result); } });
  const rpc = (method, params) => new Promise((res) => { replies.set(++n, res); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n'); });
  return { pid: child.pid, child, rpc,
    initialized: async () => { await rpc('initialize', { protocolVersion: '2025-06-18' }); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n'); },
    call: async (name, args = {}, meta) => (await rpc('tools/call', { name, arguments: args, ...(meta ? { _meta: meta } : {}) })).content[0].text };
}
const inbox = (id) => store.claim(id);
const peer = registry.register({ harness: 'opencode', sessionId: 'ses_peer', pid: process.pid, cwd: path.join(tmp, 'peer') });

test('OpenCode started from a Claude session\'s shell signs as itself, and never touches that session', async () => {
  const claude = await claudeEnv('some-other-claude');
  claudeSessionFile('some-other-claude', process.pid); // alive, and even an ancestor of the OpenCode process
  const theirs = registry.register({ harness: 'claude', sessionId: 'some-other-claude', pid: process.pid, cwd: path.join(tmp, 'ai-search-tool'), receiver: { kind: 'claude-pipe', pid: 4 } });
  const dir = path.join(tmp, 'stocky');
  fs.mkdirSync(dir);
  const oc = host('opencode', { env: claude.env, cwd: dir });
  const me = registry.register({ harness: 'opencode', sessionId: 'ses_stocky', pid: oc.pid, cwd: dir, opencodeLocation: dir, status: 'busy', lastActiveAt: Date.now() });
  await oc.initialized();
  store.enqueue(theirs.id, { id: store.newId('msg'), ts: Date.now(), from: { id: peer.id, name: peer.name, harness: 'opencode' }, text: 'private', priority: 'wake' });

  assert.match(await oc.call('whoami'), new RegExp(`^You are ${me.name} `));
  await oc.call('send_message', { to: peer.name, message: 'the report', expects_reply: 'none' });
  const [m] = inbox(peer.id);
  assert.deepEqual(m.from, { id: me.id, name: me.name, harness: 'opencode' });

  await sleep(2500); // longer than a receiver's poll
  assert.equal(store.pending(theirs.id).length, 1, 'the other session\'s mail was left alone');
  assert.equal(claude.got.length, 0, 'nothing was posted into it');
  assert.equal(registry.getAgent(theirs.id).receiver.pid, 4, 'its registration was not taken over');
});

test('two OpenCode sessions in one folder: the one that calls is the one that signs', async () => {
  const dir = path.join(tmp, 'shared');
  fs.mkdirSync(dir);
  const oc = host('opencode', { cwd: dir });
  const common = { harness: 'opencode', pid: oc.pid, cwd: dir, opencodeLocation: dir, status: 'busy' };
  const first = registry.register({ ...common, sessionId: 'ses_first', lastActiveAt: Date.now() - 60000 });
  const latest = registry.register({ ...common, sessionId: 'ses_latest', lastActiveAt: Date.now() });
  await oc.call('send_message', { to: peer.name, message: 'a', expects_reply: 'none' }, { 'ai.opencode/sessionID': 'ses_first' });
  await oc.call('send_message', { to: peer.name, message: 'b', expects_reply: 'none' }, { 'ai.opencode/sessionID': 'ses_latest' });
  await oc.call('send_message', { to: peer.name, message: 'c', expects_reply: 'none' }, { 'ai.opencode/sessionID': 'ses_a_subagent' });
  assert.deepEqual(inbox(peer.id).map((m) => [m.text, m.from.id]), [['a', first.id], ['b', latest.id], ['c', latest.id]]);
});

test('Claude Code that starts crosstalk through a wrapper is still recognised, and gets its mail', async () => {
  const claude = await claudeEnv('wrapped-claude');
  const cc = host('claude', { env: claude.env, wrapped: true });
  claudeSessionFile('wrapped-claude', cc.pid);
  await cc.initialized();
  const id = registry.makeId('claude', 'wrapped-claude');
  assert.ok(await waitFor(() => registry.getAgent(id)?.receiver?.kind === 'claude-pipe'), 'registered');
  store.enqueue(id, { id: store.newId('msg'), ts: Date.now(), from: { id: peer.id, name: peer.name, harness: 'opencode' }, text: 'HELLO', priority: 'wake' });
  assert.ok(await waitFor(() => claude.got.some((x) => x.includes('HELLO'))), 'delivered');
});
