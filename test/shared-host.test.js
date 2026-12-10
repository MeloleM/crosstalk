// Harnesses whose sessions register under a shared background host (Codex's
// app-server daemon) keep closed windows' threads looking alive. These tests
// pin down what happens to such leftovers, with and without the host's own
// answer about which sessions are live, and how names recover afterwards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CROSSTALK_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-shared-'));
process.env.CROSSTALK_DOORBELL = '0';
process.env.CROSSTALK_CODEX_LOADED = '0';
const { registerAdapter } = await import('../src/adapters/index.js');
const registry = await import('../src/registry.js');
const { visibleAgents, addressableAgents } = await import('../src/core.js');

// Fake shared-host harnesses whose one "window" is this test process. Each
// matches any executable not claimed by a built-in adapter (process names
// differ by OS) and calls every process except this one a background daemon,
// so exactly one window is open.
function fakeHarness(id, short, state) {
  registerAdapter({
    id, label: id, short, sharedHost: true,
    get exe() { return state.scanSees ? /.*/ : /^$/; },
    isDaemon: (p) => p.pid !== process.pid,
    ...(state.answers ? { liveSessions: () => state.live } : {}),
    capabilities: { wake: 'none', quiet: 'none' },
    reachability: () => ({ how: 'test' }),
  });
}
const MIN = 60e3;
const thread = (harness, sessionId, cwd, idleMin) => registry.register({
  harness, sessionId, pid: process.pid, cwd, status: 'idle', lastActiveAt: Date.now() - idleMin * MIN,
});
const ids = (list, harness) => list.filter((a) => a.harness === harness).map((a) => a.id).sort();

test('the host says which threads are live: leftovers are unaddressable, retired after 10 idle minutes, and the name comes back', () => {
  const host = { scanSees: true, answers: true, live: new Set(['t-live', 't-window-b']) };
  fakeHarness('exact', 'ex', host);
  const old = thread('exact', 't-old', '/w/exact', 120); // a closed window's thread, registered first
  assert.equal(old.name, 'exact@ex');
  const mid = thread('exact', 't-mid', '/w/exact', 5); // closed 5 minutes ago
  const windowB = thread('exact', 't-window-b', '/w/other', 35); // an open window, idle 35 minutes
  const fresh = thread('exact', 't-fresh', '/w/exact', 0); // started a moment ago (the host's cached answer predates it)
  const live = thread('exact', 't-live', '/w/exact', 0);
  assert.match(live.name, /^exact@ex-/, 'the plain name was taken when it registered');
  const suffixed = live.name;

  assert.deepEqual(ids(visibleAgents(), 'exact'), [fresh.id, live.id, windowB.id].sort(), 'the host decides, not recency');
  assert.ok(registry.getAgent(windowB.id), 'an open but long-idle window is never retired');
  assert.equal(registry.getAgent(old.id), null, 'not loaded, idle 2h: retired');
  assert.ok(registry.getAgent(mid.id), 'not loaded, idle 5m: hidden but kept for now');
  assert.ok(registry.resolve(mid.name, { agents: addressableAgents() }).error, 'a leftover is not addressable');

  // The live thread's next refresh (any hook) takes back the freed plain name...
  const refreshed = registry.register({ harness: 'exact', sessionId: 't-live', status: 'busy' });
  assert.equal(refreshed.name, 'exact@ex');
  assert.deepEqual(refreshed.aliases, [suffixed]);
  // ...and peers reach it by either name.
  assert.equal(registry.resolve('exact@ex', { agents: addressableAgents() }).agent?.id, live.id);
  assert.equal(registry.resolve(suffixed, { agents: addressableAgents() }).agent?.id, live.id);
  host.scanSees = false; // hand the processes to the next test's harness
});

test('the host cannot answer: pairing with open windows only hides, and a failed process scan hides nothing', () => {
  const host = { scanSees: true, answers: false };
  fakeHarness('guess', 'gs', host);
  const old = thread('guess', 'g-old', '/w/guess', 120);
  const now = thread('guess', 'g-now', '/w/guess', 0);
  assert.deepEqual(ids(visibleAgents(), 'guess'), [now.id], 'one window: the most recent thread');
  assert.ok(registry.getAgent(old.id), 'a guess never retires anything');

  host.scanSees = false; // the process scan came back without the host (a PowerShell hiccup, say)
  assert.deepEqual(ids(addressableAgents(), 'guess'), [now.id, old.id].sort(), 'no evidence: hide nothing');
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

test('an alias two sessions share is reported as ambiguous, not guessed', () => {
  const x = registry.register({ harness: 'opencode', sessionId: 'ses_alias_x', pid: process.pid, cwd: '/w/alias-x', aliases: ['shared-alias'] });
  const y = registry.register({ harness: 'opencode', sessionId: 'ses_alias_y', pid: process.pid, cwd: '/w/alias-y', aliases: ['shared-alias'] });
  const r = registry.resolve('shared-alias');
  assert.ok(r.error, 'ambiguous');
  assert.match(r.error, new RegExp(`${x.id}.*${y.id}|${y.id}.*${x.id}`));
});

test('a closed window\'s thread that is still loaded loses to the newer one (one window open)', () => {
  const now = Math.floor(Date.now() / 1000);
  const host = { scanSees: true, answers: true, live: null };
  fakeHarness('recent', 'rc', host);
  const old = thread('recent', 'r-old', '/w/recent', 60 * 24); // yesterday's window, still loaded for a few minutes
  const cur = thread('recent', 'r-cur', '/w/recent', 0);
  const sub = thread('recent', 'r-sub', '/w/recent', 0); // a subagent's thread, never a window's
  host.live = new Map([
    ['r-old', { createdAt: now - 86400, updatedAt: now - 86000, recencyAt: now - 86000 }],
    ['r-cur', { createdAt: now - 5, updatedAt: now - 5 }],
    ['r-sub', { createdAt: now, updatedAt: now, parentThreadId: 'r-cur' }],
  ]);
  const ids = addressableAgents().filter((a) => a.harness === 'recent').map((a) => a.id);
  assert.ok(ids.includes(cur.id), 'the open window\'s thread is reachable');
  assert.ok(!ids.includes(old.id), 'the stale loaded thread is not');
  assert.ok(ids.includes(sub.id), 'active in the last minute: kept until its host forgets it');
  host.scanSees = false;
});
