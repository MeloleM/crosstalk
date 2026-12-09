// Harnesses whose sessions register under a shared background host (Codex's
// app-server daemon) keep closed windows' threads looking alive. These tests
// pin down what happens to such leftovers: hidden, never addressable, retired
// after 30 idle minutes (freeing the name), and the live thread takes back the
// plain folder@harness name while still answering to its old suffixed one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CROSSTALK_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-shared-'));
process.env.CROSSTALK_DOORBELL = '0';
const { registerAdapter } = await import('../src/adapters/index.js');
const registry = await import('../src/registry.js');
const { visibleAgents, addressableAgents } = await import('../src/core.js');

// A shared-host harness whose one "window" is this test process. It matches any
// executable not claimed by a built-in adapter (process names differ by OS), and
// calls every process except this one a background daemon, so exactly one
// window is open.
registerAdapter({
  id: 'sharedfake', label: 'Shared fake', short: 'sf', exe: /.*/, sharedHost: true,
  isDaemon: (p) => p.pid !== process.pid,
  capabilities: { wake: 'none', quiet: 'none' },
  reachability: () => ({ how: 'test' }),
});

const MIN = 60e3;
const thread = (sessionId, idleMin) => registry.register({
  harness: 'sharedfake', sessionId, pid: process.pid, cwd: '/w/shared', status: 'idle', lastActiveAt: Date.now() - idleMin * MIN,
});

test('leftover threads: hidden, unaddressable, retired after 30 idle minutes; the live one takes the plain name back', () => {
  const old = thread('thread-old', 120); // a closed window's thread, registered first
  assert.equal(old.name, 'shared@sf');
  const mid = thread('thread-mid', 5); // left over minutes ago
  const live = thread('thread-live', 0); // the open window's current thread
  assert.match(live.name, /^shared@sf-/, 'the plain name was taken when it registered');
  const suffixed = live.name;

  const visible = visibleAgents().filter((a) => a.harness === 'sharedfake');
  assert.deepEqual(visible.map((a) => a.id), [live.id], 'one window: only the most recent thread is visible');
  assert.equal(registry.getAgent(old.id), null, 'idle 2h: retired for good');
  assert.ok(registry.getAgent(mid.id), 'idle 5m: hidden but kept (its window may come back)');
  assert.ok(registry.resolve(mid.name, { agents: addressableAgents() }).error, 'a hidden leftover is not addressable');

  // The live thread's next refresh (any hook) takes back the freed plain name...
  const refreshed = registry.register({ harness: 'sharedfake', sessionId: 'thread-live', status: 'busy' });
  assert.equal(refreshed.name, 'shared@sf');
  assert.deepEqual(refreshed.aliases, [suffixed]);
  // ...and peers reach it by either name.
  assert.equal(registry.resolve('shared@sf', { agents: addressableAgents() }).agent?.id, live.id);
  assert.equal(registry.resolve(suffixed, { agents: addressableAgents() }).agent?.id, live.id);
});

test('a suffixed name stays while another live session holds the plain one', () => {
  const a = registry.register({ harness: 'opencode', sessionId: 'ses_namehold_a', pid: process.pid, cwd: '/w/hold' });
  const b = registry.register({ harness: 'opencode', sessionId: 'ses_namehold_b', pid: process.pid, cwd: '/w/hold' });
  assert.equal(a.name, 'hold@opencode');
  assert.match(b.name, /^hold@opencode-/);
  const again = registry.register({ harness: 'opencode', sessionId: 'ses_namehold_b', status: 'busy' });
  assert.equal(again.name, b.name, 'plain name still taken: keep the suffix');
  assert.equal(again.aliases, undefined);
  registry.forget(a.id);
  const after = registry.register({ harness: 'opencode', sessionId: 'ses_namehold_b', status: 'idle' });
  assert.equal(after.name, 'hold@opencode', 'freed: taken back');
  assert.deepEqual(after.aliases, [b.name]);
});
