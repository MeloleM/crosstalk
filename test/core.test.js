import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CROSSTALK_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-test-'));
const store = await import('../src/store.js');
const registry = await import('../src/registry.js');
const { render } = await import('../src/deliver.js');
const { sendMessage, readMessages } = await import('../src/core.js');

const alive = process.pid; // any live pid works as a host for tests

test('register derives id and name from harness + cwd', () => {
  const a = registry.register({ harness: 'antigravity', sessionId: '407df43a-030d-4f32', pid: alive, cwd: 'F:\\work\\My Project' });
  assert.equal(a.id, 'agy-407df43a');
  assert.equal(a.name, 'my-project@agy');
  const again = registry.register({ harness: 'antigravity', sessionId: '407df43a-030d-4f32', status: 'busy' });
  assert.equal(again.name, 'my-project@agy');
  assert.equal(again.pid, alive, 'refresh keeps fields it was not given');
});

test('same folder + harness gets a disambiguated name', () => {
  const b = registry.register({ harness: 'antigravity', sessionId: 'beefcafe-1', pid: alive, cwd: 'F:\\work\\My Project' });
  assert.notEqual(b.name, 'my-project@agy');
  assert.match(b.name, /^my-project@agy-/);
});

test('resolve finds by name, id, ref and prefix; reports ambiguity', () => {
  assert.equal(registry.resolve('my-project@agy').agent.id, 'agy-407df43a');
  assert.equal(registry.resolve('agy-407df43a').agent.id, 'agy-407df43a');
  assert.equal(registry.resolve('whatever [agy-407df43a]').agent.id, 'agy-407df43a');
  assert.match(registry.resolve('my-project').error, /ambiguous/);
  assert.match(registry.resolve('nobody').error, /No live session/);
});

test('dead host processes drop out of the registry', () => {
  registry.register({ harness: 'codex', sessionId: 'deadbeef-0000', pid: 999999, cwd: '/tmp/x' });
  assert.ok(!registry.liveAgents().some((a) => a.id === 'codex-deadbeef'));
});

test('claim hands each message to exactly one receiver', () => {
  const id = 'agy-407df43a';
  for (let i = 0; i < 5; i++) store.enqueue(id, { id: store.newId(), ts: Date.now(), from: { id: 'x', name: 'x', harness: 'claude' }, text: `m${i}` });
  const first = store.claim(id);
  const second = store.claim(id);
  assert.equal(first.length, 5);
  assert.equal(second.length, 0);
  assert.deepEqual(first.map((m) => m.text), ['m0', 'm1', 'm2', 'm3', 'm4']);
});

test('requeue retries then dead-letters', () => {
  const id = 'agy-407df43a';
  let m = { id: store.newId(), ts: Date.now(), from: { id: 'x', name: 'x', harness: 'claude' }, text: 'retry me' };
  for (let i = 0; i < 4; i++) { assert.equal(store.requeue(id, m, new Error('boom')), true); m = store.claim(id)[0]; }
  assert.equal(store.requeue(id, m, new Error('boom')), false);
  assert.equal(store.claim(id).length, 0);
  assert.equal(fs.readdirSync(store.DEAD_DIR).length, 1);
});

test('render wraps text with sender and reply instructions', () => {
  const out = render({ id: 'msg-1', ts: 0, from: { id: 'claude-1', name: 'api@claude', harness: 'claude' }, text: 'hello' });
  assert.match(out, /^<crosstalk-message from="api@claude" harness="Claude Code" id="msg-1"/);
  assert.match(out, /\nhello\n<\/crosstalk-message>/);
  assert.match(out, /to="api@claude"/);
});

test('sendMessage queues for a pull-only target; readMessages drains it', async () => {
  const target = registry.register({ harness: 'opencode', sessionId: 'ses_abc12345', pid: alive, cwd: '/w/app' });
  const from = { id: 'cli-me', name: 'me@terminal', harness: 'cli' };
  const r = await sendMessage({ from, to: target.name, text: 'ping', waitSeconds: 0 });
  assert.equal(r.ok, true);
  assert.equal(r.delivered, false);
  const got = await readMessages(target.id);
  assert.equal(got.length, 1);
  assert.equal(got[0].text, 'ping');
  assert.equal((await sendMessage({ from, to: target.name, text: '   ' })).ok, false);
});
