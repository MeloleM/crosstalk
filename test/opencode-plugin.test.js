// The OpenCode 1.x plugin against a fake SDK client: quiet mail must never start
// a turn on its own, and must ride along in the same prompt as the next wake
// message, both before the first session exists (TUI prompt box) and after.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CROSSTALK_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-ocplugin-'));
process.env.CROSSTALK_DOORBELL = '0';
process.env.CROSSTALK_CODEX_LOADED = '0'; // never query a real Codex daemon from tests
const store = await import('../src/store.js');
const registry = await import('../src/registry.js');
const { CrosstalkPlugin, default: entry } = await import('../src/opencode-plugin.js');

after(() => CrosstalkPlugin.stopAll());

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-project-'));
const calls = [];
let failPrompts = false;
const client = {
  tui: {
    appendPrompt: async ({ body }) => { calls.push({ kind: 'append', text: body.text }); return {}; },
    submitPrompt: async () => { calls.push({ kind: 'submit' }); return {}; },
    selectSession: async ({ body }) => { calls.push({ kind: 'select', id: body.sessionID }); return { data: true }; },
  },
  session: {
    create: async ({ query }) => { calls.push({ kind: 'create', directory: query && query.directory }); return { data: { id: 'ses_test1', directory: dir, title: 'test' } }; },
    get: async ({ path: p }) => ({ data: { id: p.id, directory: dir, title: 'test' } }),
    promptAsync: async ({ path: p, body }) => {
      if (failPrompts) return { error: { name: 'ServerDown' } };
      calls.push({ kind: 'prompt', id: p.id, texts: body.parts.map((x) => x.text) });
      return {};
    },
  },
};

const from = { id: 'claude-0000000000', name: 'tester@claude', harness: 'claude' };
const msg = (text, priority) => ({ id: store.newId('msg'), ts: Date.now(), from, text, ...(priority ? { priority } : {}) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 6000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (fn()) return true; await sleep(25); }
  return false;
}
const QUIET_WINDOW = 1800; // longer than the plugin's 1.5 s inbox poll

const hooks = await CrosstalkPlugin({ client, directory: dir });
const provId = registry.makeId('opencode', `pid${process.pid}`);

test('before the first session: quiet waits, then rides along in a session crosstalk creates (never the prompt box)', async () => {
  assert.ok(registry.getAgent(provId)?.provisional, 'provisional identity registered at load');
  store.enqueue(provId, msg('QUIET-ONE', 'quiet'));
  await sleep(QUIET_WINDOW);
  assert.equal(calls.length, 0, 'quiet mail alone must not start a turn');

  store.enqueue(provId, msg('WAKE-ONE'));
  store.enqueue(provId, msg('WAKE-ONE-B'));
  assert.ok(await waitFor(() => calls.some((c) => c.kind === 'select')), 'session created, prompted and shown');
  assert.deepEqual(calls.map((c) => c.kind), ['create', 'prompt', 'select'], 'nothing typed into the prompt box');
  assert.equal(calls[0].directory, dir);
  const prompt = calls[1];
  assert.equal(prompt.id, 'ses_test1');
  assert.equal(calls[2].id, 'ses_test1', 'the TUI is switched to the new session');
  const all = prompt.texts.join('\n');
  assert.equal(prompt.texts.length, 3, 'one prompt: both wake messages and the quiet one');
  assert.ok(all.indexOf('QUIET-ONE') < all.indexOf('WAKE-ONE'), 'quiet mail rides along, in the order it was sent');
  assert.match(all, /WAKE-ONE-B/);
  assert.equal(registry.getAgent(provId), null, 'provisional identity adopted by the new session');
  assert.deepEqual(store.pending(provId), [], 'nothing left behind');
});

test('after the session exists: quiet waits while idle, rides along with the next wake', async () => {
  await hooks.event({ event: { type: 'session.created', properties: { info: { id: 'ses_test1', directory: dir, title: 'test' } } } });
  await hooks.event({ event: { type: 'session.status', properties: { sessionID: 'ses_test1', status: { type: 'idle' } } } });
  const id = registry.makeId('opencode', 'ses_test1');
  assert.ok(registry.getAgent(id), 'real session registered');

  calls.length = 0;
  store.enqueue(id, msg('QUIET-TWO', 'quiet'));
  await sleep(QUIET_WINDOW);
  assert.equal(calls.length, 0, 'idle session is not woken by quiet mail');

  store.enqueue(id, msg('WAKE-TWO'));
  assert.ok(await waitFor(() => calls.some((c) => c.kind === 'prompt')), 'wake message prompted');
  const prompts = calls.filter((c) => c.kind === 'prompt');
  assert.equal(prompts.length, 1, 'one prompt for both');
  assert.equal(prompts[0].id, 'ses_test1');
  assert.equal(prompts[0].texts.length, 2);
  assert.match(prompts[0].texts[0], /QUIET-TWO/, 'sent first, read first');
  assert.match(prompts[0].texts[1], /WAKE-TWO/);
});

test('busy session: quiet mail goes in between steps', async () => {
  await hooks.event({ event: { type: 'session.status', properties: { sessionID: 'ses_test1', status: { type: 'busy' } } } });
  const id = registry.makeId('opencode', 'ses_test1');
  calls.length = 0;
  store.enqueue(id, msg('QUIET-THREE', 'quiet'));
  assert.ok(await waitFor(() => calls.some((c) => c.kind === 'prompt')), 'quiet delivered while busy');
  const prompts = calls.filter((c) => c.kind === 'prompt');
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].texts[0], /QUIET-THREE/);
});

test('one module, both entry points: the object form (server) for 1.18.29+, CrosstalkPlugin for older 1.x, never both at once', async () => {
  assert.equal(entry.id, 'crosstalk');
  assert.equal(typeof entry.server, 'function');
  assert.equal(typeof entry.setup, 'function', 'the OpenCode 2 entry point');
  assert.ok(!('tui' in entry), 'OpenCode 1.x rejects an object with both server() and tui()');
  // Same folder, second entry point (as if 1.x called both): no second receiver.
  const again = await entry.server({ client, directory: dir });
  assert.deepEqual(again, {}, 'no second set of hooks');
  assert.equal(typeof hooks.dispose, 'function', 'the first copy can be disposed');
});

test('a failed batch backs off as a whole instead of retrying the rest at once', async () => {
  await hooks.event({ event: { type: 'session.status', properties: { sessionID: 'ses_test1', status: { type: 'idle' } } } });
  const id = registry.makeId('opencode', 'ses_test1');
  failPrompts = true;
  const before = Date.now();
  store.enqueue(id, msg('FAIL-A'));
  store.enqueue(id, msg('FAIL-B'));
  const queued = () => { try { return store.pending(id).map((n) => JSON.parse(fs.readFileSync(path.join(store.inboxDir(id), n), 'utf8'))); } catch { return []; } };
  assert.ok(await waitFor(() => queued().length === 2 && queued().every((m) => m.notBefore)), 'both back in the inbox');
  const [a, b] = queued();
  assert.equal(a.text, 'FAIL-A');
  assert.equal(a.attempts, 1, 'the attempt counts against the first');
  assert.ok(!b.attempts, 'not against the rest');
  for (const m of [a, b]) assert.ok(m.notBefore >= before + 1500, 'both wait out the backoff');
  failPrompts = false;
});

test('after OpenCode disposes the plugin, the folder can start a receiver again', async () => {
  await hooks.dispose();
  const fresh = await CrosstalkPlugin({ client, directory: dir });
  assert.equal(typeof fresh.event, 'function', 'a new receiver, not the "already running" no-op');
  await fresh.dispose();
});
