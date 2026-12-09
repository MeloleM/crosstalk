// The OpenCode plugin against a fake SDK client: quiet mail must never start a
// turn on its own, and must ride along in the same prompt as the next wake
// message, both before the first session exists (TUI prompt box) and after.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CROSSTALK_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-ocplugin-'));
process.env.CROSSTALK_DOORBELL = '0';
const store = await import('../src/store.js');
const registry = await import('../src/registry.js');
const { CrosstalkPlugin } = await import('../src/opencode-plugin.js');

after(() => CrosstalkPlugin.stopAll());

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-project-'));
const calls = [];
const client = {
  tui: {
    appendPrompt: async ({ body }) => { calls.push({ kind: 'append', text: body.text }); return {}; },
    submitPrompt: async () => { calls.push({ kind: 'submit' }); return {}; },
  },
  session: {
    get: async ({ path: p }) => ({ data: { id: p.id, directory: dir, title: 'test' } }),
    promptAsync: async ({ path: p, body }) => { calls.push({ kind: 'prompt', id: p.id, texts: body.parts.map((x) => x.text) }); return {}; },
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

test('before the first session: quiet waits, then rides along in the TUI prompt', async () => {
  assert.ok(registry.getAgent(provId)?.provisional, 'provisional identity registered at load');
  store.enqueue(provId, msg('QUIET-ONE', 'quiet'));
  await sleep(QUIET_WINDOW);
  assert.equal(calls.length, 0, 'quiet mail alone must not start a turn');

  store.enqueue(provId, msg('WAKE-ONE'));
  assert.ok(await waitFor(() => calls.some((c) => c.kind === 'submit')), 'wake message submitted');
  const appends = calls.filter((c) => c.kind === 'append');
  assert.equal(appends.length, 1, 'one TUI submission');
  assert.match(appends[0].text, /WAKE-ONE/);
  assert.match(appends[0].text, /QUIET-ONE/, 'quiet mail rode along');
  assert.ok(appends[0].text.indexOf('WAKE-ONE') < appends[0].text.indexOf('QUIET-ONE'), 'wake message first');
  assert.deepEqual(store.pending(provId), [], 'nothing left behind');
});

test('after the session exists: quiet waits while idle, rides along with the next wake', async () => {
  await hooks.event({ event: { type: 'session.created', properties: { info: { id: 'ses_test1', directory: dir, title: 'test' } } } });
  await hooks.event({ event: { type: 'session.status', properties: { sessionID: 'ses_test1', status: { type: 'idle' } } } });
  const id = registry.makeId('opencode', 'ses_test1');
  assert.ok(registry.getAgent(id), 'real session registered');
  assert.equal(registry.getAgent(provId), null, 'provisional identity adopted');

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
  assert.match(prompts[0].texts[0], /WAKE-TWO/);
  assert.match(prompts[0].texts[1], /QUIET-TWO/);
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
