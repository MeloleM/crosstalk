import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Set isolated state dir and disable keystroke doorbell BEFORE dynamic imports.
process.env.CROSSTALK_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-conformance-'));
process.env.CROSSTALK_DOORBELL = '0';
process.env.CROSSTALK_CODEX_LOADED = '0'; // never query a real Codex daemon from tests

const { ADAPTERS, registerAdapter } = await import('../src/adapters/index.js');
const { default: templateAdapter } = await import('../src/adapters/_template.js');
const store = await import('../src/store.js');
const registry = await import('../src/registry.js');
const { sendMessage } = await import('../src/core.js');
const { makeFakeAdapter } = await import('./fakes/fake-adapter.js');

const WAKE_MODES = new Set(['resident', 'any-process', 'doorbell', 'none']);
const QUIET_MODES = new Set(['turn-boundary', 'hold-until-busy', 'none']);

// Known binary names per built-in harness (for example Antigravity uses
// short='agy' but its exe regex matches both CLI `agy` and desktop `antigravity`).
const KNOWN_BINARIES = {
  claude: ['claude', 'claude.exe'],
  antigravity: ['agy', 'agy.exe', 'antigravity', 'antigravity.exe'],
  opencode: ['opencode', 'opencode.exe'],
  codex: ['codex', 'codex.exe'],
};

/**
 * Static contract check for any crosstalk harness adapter.
 * Contributors can import and call `conformance(myAdapter)` in their own tests.
 *
 * Pass `exeSamples` if the harness executable name differs from `adapter.short`.
 */
export function conformance(adapter, { exeSamples } = {}) {
  assert.ok(adapter && typeof adapter === 'object', 'adapter must be an object');
  assert.match(String(adapter.id || ''), /^[a-z][a-z0-9_-]*$/, 'id must be a lowercase identifier');
  assert.equal(typeof adapter.label, 'string', 'label must be a string');
  assert.ok(adapter.label.trim().length > 0, 'label must be non-empty');
  assert.match(String(adapter.short || ''), /^[a-z][a-z0-9_-]*$/, 'short must be a lowercase identifier');

  assert.ok(adapter.exe instanceof RegExp, `${adapter.id}: exe must be a RegExp`);
  const samples = exeSamples || KNOWN_BINARIES[adapter.id] || [adapter.short, `${adapter.short}.exe`];
  for (const bin of samples) {
    assert.ok(adapter.exe.test(bin), `${adapter.id}: exe ${adapter.exe} must match binary "${bin}"`);
  }
  assert.equal(adapter.exe.test('unrelated-process.exe'), false, `${adapter.id}: exe should not match unrelated binaries`);

  assert.ok(adapter.capabilities && typeof adapter.capabilities === 'object', `${adapter.id}: capabilities must be an object`);
  assert.ok(WAKE_MODES.has(adapter.capabilities.wake), `${adapter.id}: invalid capabilities.wake "${adapter.capabilities.wake}"`);
  assert.ok(QUIET_MODES.has(adapter.capabilities.quiet), `${adapter.id}: invalid capabilities.quiet "${adapter.capabilities.quiet}"`);

  assert.equal(typeof adapter.quietHow, 'string', `${adapter.id}: quietHow must be a string`);
  assert.ok(adapter.quietHow.trim().length > 0, `${adapter.id}: quietHow must be non-empty`);

  assert.equal(typeof adapter.reachability, 'function', `${adapter.id}: reachability must be a function`);
  const sampleAgents = [
    { id: `${adapter.short}-0123456789`, harness: adapter.id, sessionId: 's1', pid: 1000, status: 'idle', receiver: null },
    { id: `${adapter.short}-0123456789`, harness: adapter.id, sessionId: 's1', pid: 1000, status: 'idle', receiver: { kind: 'test', pid: 1001 } },
    { id: `${adapter.short}-0123456789`, harness: adapter.id, sessionId: 's1', pid: 1000, status: 'busy', receiver: { kind: 'test', pid: 9999 } },
  ];
  const ctxVariants = [
    { isAlive: () => false, agyCreds: () => null },
    { isAlive: () => true, agyCreds: () => ({ ls: '127.0.0.1:12345', csrf: 'test-token' }) },
  ];
  for (const agent of sampleAgents) {
    for (const ctx of ctxVariants) {
      const r = adapter.reachability(agent, ctx);
      assert.ok(r && typeof r === 'object', `${adapter.id}: reachability must return an object`);
      assert.equal(typeof r.push, 'boolean', `${adapter.id}: reachability().push must be a boolean`);
      assert.equal(typeof r.how, 'string', `${adapter.id}: reachability().how must be a string`);
      assert.ok(r.how.trim().length > 0, `${adapter.id}: reachability().how must be non-empty`);
    }
  }

  assert.ok(
    adapter.deliver === undefined || typeof adapter.deliver === 'function',
    `${adapter.id}: deliver must be undefined or a function`,
  );
  if (adapter.capabilities.wake === 'any-process') {
    assert.equal(typeof adapter.deliver, 'function', `${adapter.id}: wake="any-process" requires a deliver() function`);
  }

  assert.equal(typeof adapter.present, 'function', `${adapter.id}: present must be a function`);
  assert.equal(typeof adapter.install, 'function', `${adapter.id}: install must be a function`);
  assert.equal(typeof adapter.uninstall, 'function', `${adapter.id}: uninstall must be a function`);
}

// ---------------------------------------------------------------- (a) static conformance

test('every built-in adapter passes conformance()', () => {
  assert.ok(Array.isArray(ADAPTERS) && ADAPTERS.length >= 4, 'expected at least 4 built-in adapters');
  for (const adapter of ADAPTERS) {
    conformance(adapter);
  }
});

test('template adapter passes conformance() and is a safe no-op', () => {
  conformance(templateAdapter);
  assert.equal(templateAdapter.present(), false);
  assert.doesNotThrow(() => templateAdapter.install(true));
  assert.doesNotThrow(() => templateAdapter.uninstall());
});

// ---------------------------------------------------------------- (b) behavioural test with fake adapter

test('fake adapter: sendMessage delivers rendered text and writes delivered receipt', async () => {
  const fake = makeFakeAdapter({ id: 'fake', wake: 'any-process' });
  conformance(fake);
  registerAdapter(fake);

  const agent = registry.register({ harness: 'fake', sessionId: 's1', pid: process.pid, cwd: '/w/x' });
  const from = { id: 'cli-tester', name: 'tester@terminal', harness: 'cli', cwd: process.cwd() };

  const r = await sendMessage({ from, to: agent.name, text: 'hello via fake adapter', waitSeconds: 2 });
  assert.equal(r.ok, true);
  assert.equal(r.delivered, true);
  assert.equal(fake.delivered.length, 1);
  assert.equal(fake.delivered[0].agentId, agent.id);
  assert.match(fake.delivered[0].rendered, /^<crosstalk-message /);
  assert.match(fake.delivered[0].rendered, /hello via fake adapter/);

  const rec = store.receipt(r.msgId, agent.id);
  assert.ok(rec, 'expected a receipt file');
  assert.equal(rec.state, 'delivered');
  assert.equal(rec.via, 'fake-adapter');
});

test('fake adapter: failed deliver() marks receipt retry and leaves message backed off in inbox', async () => {
  const fake = makeFakeAdapter({ id: 'fake-retry', wake: 'any-process' });
  conformance(fake);
  registerAdapter(fake);

  const agent = registry.register({ harness: 'fake-retry', sessionId: 's2', pid: process.pid, cwd: '/w/y' });
  const from = { id: 'cli-tester', name: 'tester@terminal', harness: 'cli', cwd: process.cwd() };

  fake.failNext(1, 'simulated transient error');
  const r = await sendMessage({ from, to: agent.name, text: 'retry this message', waitSeconds: 0 });
  assert.equal(r.delivered, false);

  const rec = store.receipt(r.msgId, agent.id);
  assert.ok(rec, 'expected a receipt file');
  assert.equal(rec.state, 'retry');
  assert.match(String(rec.error || ''), /simulated transient error/);

  // Message should still be queued in the inbox with backoff (not ready immediately).
  const allPending = store.pending(agent.id);
  assert.equal(allPending.length, 1, 'failed message must remain queued for retry');
  const readyNow = store.pending(agent.id, { readyOnly: true });
  assert.equal(readyNow.length, 0, 'retried message should be backed off (notBefore > now)');
});
