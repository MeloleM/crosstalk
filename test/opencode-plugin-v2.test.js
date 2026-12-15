// The OpenCode 2.x plugin against a fake v2 plugin context (ctx.location,
// ctx.session.*, ctx.event.subscribe as an async iterable), and its TUI part
// against a fake TUI context. Same rules as 1.x: quiet mail never starts a turn
// on its own and rides along with the next wake message; a busy session gets it
// between steps. New in 2.x: one server process serves several folders.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CROSSTALK_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-ocplugin2-'));
process.env.CROSSTALK_DOORBELL = '0';
process.env.CROSSTALK_CODEX_LOADED = '0'; // never query a real Codex daemon from tests
const store = await import('../src/store.js');
const registry = await import('../src/registry.js');
const threads = await import('../src/threads.js');
const { default: opencode } = await import('../src/adapters/opencode.js');
const { CrosstalkPlugin, CrosstalkTui, default: entry } = await import('../src/opencode-plugin.js');

after(() => CrosstalkPlugin.stopAll());

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 6000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (fn()) return true; await sleep(25); }
  return false;
}
const QUIET_WINDOW = 1800; // longer than the plugin's 1.5 s inbox poll
const from = { id: 'claude-0000000000', name: 'tester@claude', harness: 'claude' };
const msg = (text, priority) => ({ id: store.newId('msg'), ts: Date.now(), from, text, ...(priority ? { priority } : {}) });

/** ctx.event.subscribe: an async iterable that ends when its signal aborts. */
function eventStream() {
  const subs = new Set();
  return {
    emit(event) { for (const s of subs) { s.queue.push(event); s.wake?.(); } },
    get subscribers() { return subs.size; },
    async *subscribe({ types, signal } = {}) {
      const sub = { queue: [], wake: null };
      subs.add(sub);
      const onAbort = () => sub.wake?.();
      signal?.addEventListener('abort', onAbort);
      try {
        while (!signal?.aborted) {
          if (sub.queue.length) {
            const e = sub.queue.shift();
            if (!types || types.includes(e.type)) yield e;
            continue;
          }
          await new Promise((r) => { sub.wake = r; });
          sub.wake = null;
        }
      } finally { subs.delete(sub); signal?.removeEventListener('abort', onAbort); }
    },
  };
}

function fakeOpenCode(dir, firstSession) {
  const calls = [];
  const stream = eventStream();
  const state = { failPrompts: false, nextId: firstSession, sessions: new Map() };
  const ctx = {
    app: { version: '2.5.1' },
    location: { directory: dir, project: { id: 'prj_test', directory: dir, canonical: dir } },
    options: {},
    session: {
      create: async (input) => {
        calls.push({ kind: 'create', input });
        const s = { id: state.nextId, location: { directory: dir }, title: 'New session' };
        state.sessions.set(s.id, s);
        return s;
      },
      get: async ({ sessionID }) => state.sessions.get(sessionID) || { id: sessionID, location: { directory: dir }, title: 'test' },
      prompt: async (input) => {
        if (state.failPrompts) throw new Error('ServerDown');
        calls.push({ kind: 'prompt', ...input });
        return { id: 'inb_test' };
      },
    },
    event: { subscribe: (opts) => stream.subscribe(opts) },
  };
  const emit = (type, data, location) => stream.emit({ id: `evt_${store.newId('t')}`, created: Date.now(), type, data, ...(location ? { location } : {}) });
  return { ctx, calls, stream, state, emit };
}

const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'oc2-alpha-'));
const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'oc2-beta-'));
const A = fakeOpenCode(dirA, 'ses_v2alpha1');
const B = fakeOpenCode(dirB, 'ses_v2beta1');
const provOf = (dir) => registry.liveAgents().find((a) => a.provisional && a.cwd === dir);
const idA = registry.makeId('opencode', 'ses_v2alpha1');
const idB = registry.makeId('opencode', 'ses_v2beta1');

const cleanupA = await entry.setup(A.ctx);
const cleanupB = await entry.setup(B.ctx);

test('loads as an OpenCode 2 plugin: a plain { id, setup } that returns its cleanup', () => {
  assert.equal(entry.id, 'crosstalk');
  assert.equal(typeof cleanupA, 'function');
  assert.equal(A.stream.subscribers, 1, 'subscribed to the event stream');
});

test('before the first session: quiet waits, then rides along in a session crosstalk creates', async () => {
  const prov = provOf(dirA);
  assert.ok(prov, 'provisional identity registered at load');
  assert.equal(prov.pid, process.pid);
  assert.ok(prov.opencodeLocation, 'tagged with its folder');
  store.enqueue(prov.id, msg('QUIET-ONE', 'quiet'));
  await sleep(QUIET_WINDOW);
  assert.equal(A.calls.length, 0, 'quiet mail alone must not start a turn');

  store.enqueue(prov.id, msg('WAKE-ONE'));
  store.enqueue(prov.id, msg('WAKE-ONE-B'));
  assert.ok(await waitFor(() => A.calls.some((c) => c.kind === 'prompt')), 'session created and prompted');
  assert.deepEqual(A.calls.map((c) => c.kind), ['create', 'prompt'], 'nothing else: no prompt box');
  const p = A.calls[1];
  assert.equal(p.sessionID, 'ses_v2alpha1');
  assert.equal(p.delivery, 'steer');
  assert.ok(p.text.indexOf('QUIET-ONE') < p.text.indexOf('WAKE-ONE'), 'one prompt, in the order sent, quiet rides along');
  assert.match(p.text, /WAKE-ONE-B/);
  assert.equal(p.metadata.crosstalk.ids.length, 3);
  assert.equal(p.metadata.crosstalk.notice.split('\n').length, 3, 'one notice line per message');
  assert.equal(p.metadata.crosstalk.show, true, 'the TUI part switches to the new session');
  assert.equal(registry.getAgent(prov.id), null, 'provisional identity adopted by the new session');
  assert.deepEqual(store.pending(prov.id), [], 'nothing left behind');
  const real = registry.getAgent(idA);
  assert.equal(real.opencodeLocation, prov.opencodeLocation);
  assert.equal(real.receiver.pid, process.pid);
  assert.equal(real.name, prov.name, 'keeps the address peers already saw');
  assert.ok(provOf(dirB), 'the other folder\'s provisional identity is untouched');
});

test('after the session exists: quiet waits while idle, rides along with the next wake; subagents are not registered', async () => {
  A.emit('session.created', { sessionID: 'ses_v2child', parentID: 'ses_v2alpha1', title: 'subagent', location: { directory: dirA } });
  A.emit('session.status', { sessionID: 'ses_v2alpha1', status: { type: 'idle' } });
  assert.ok(await waitFor(() => registry.getAgent(idA)?.status === 'idle'));
  assert.equal(registry.getAgent(registry.makeId('opencode', 'ses_v2child')), null, 'child session not addressable');

  A.calls.length = 0;
  store.enqueue(idA, msg('QUIET-TWO', 'quiet'));
  await sleep(QUIET_WINDOW);
  assert.equal(A.calls.length, 0, 'idle session is not woken by quiet mail');
  store.enqueue(idA, msg('WAKE-TWO'));
  assert.ok(await waitFor(() => A.calls.some((c) => c.kind === 'prompt')));
  const prompts = A.calls.filter((c) => c.kind === 'prompt');
  assert.equal(prompts.length, 1, 'one prompt for both');
  assert.ok(prompts[0].text.indexOf('QUIET-TWO') < prompts[0].text.indexOf('WAKE-TWO'), 'sent first, read first');
  assert.ok(!prompts[0].metadata.crosstalk.show, 'an existing session is not switched to');
});

test('busy session: quiet mail goes in between steps (steer)', async () => {
  A.emit('session.execution.started', { sessionID: 'ses_v2alpha1' });
  assert.ok(await waitFor(() => registry.getAgent(idA)?.status === 'busy'));
  A.calls.length = 0;
  store.enqueue(idA, msg('QUIET-THREE', 'quiet'));
  assert.ok(await waitFor(() => A.calls.some((c) => c.kind === 'prompt')), 'quiet delivered while busy');
  const p = A.calls.find((c) => c.kind === 'prompt');
  assert.match(p.text, /QUIET-THREE/);
  assert.equal(p.delivery, 'steer');
});

test('the model comes from each step; going idle fires idle watchers', async () => {
  A.emit('session.step.started', { sessionID: 'ses_v2alpha1', assistantMessageID: 'msg_x', agent: 'build', model: { id: 'deepseek-v4.1-flash', providerID: 'openrouter' }, started: Date.now() });
  assert.ok(await waitFor(() => registry.getAgent(idA)?.model === 'openrouter/deepseek-v4.1-flash'));

  const watcher = registry.register({ harness: 'claude', sessionId: 'watcher-1', pid: process.pid, cwd: dirA });
  threads.addWatcher(idA, watcher, 'idle');
  A.emit('session.execution.succeeded', { sessionID: 'ses_v2alpha1' });
  assert.ok(await waitFor(() => registry.getAgent(idA)?.status === 'idle'));
  assert.ok(await waitFor(() => store.pending(watcher.id).length === 1), 'the watcher is told');
  registry.forget(watcher.id);
});

test('a failed batch backs off as a whole instead of retrying the rest at once', async () => {
  A.state.failPrompts = true;
  const before = Date.now();
  store.enqueue(idA, msg('FAIL-A'));
  store.enqueue(idA, msg('FAIL-B'));
  const queued = () => { try { return store.pending(idA).map((n) => JSON.parse(fs.readFileSync(path.join(store.inboxDir(idA), n), 'utf8'))); } catch { return []; } };
  assert.ok(await waitFor(() => queued().length === 2 && queued().every((m) => m.notBefore)), 'both back in the inbox');
  const [a, b] = queued();
  assert.equal(a.text, 'FAIL-A');
  assert.equal(a.attempts, 1, 'the attempt counts against the first');
  assert.ok(!b.attempts, 'not against the rest');
  for (const m of [a, b]) assert.ok(m.notBefore >= before + 1500, 'both wait out the backoff');
  A.state.failPrompts = false; // they go out after the backoff
});

test('two folders in one server: each copy delivers its own folder only; a failed first prompt leaves the mail with the new session', async () => {
  const prov = provOf(dirB);
  B.state.failPrompts = true;
  store.enqueue(prov.id, msg('FOR-BETA'));
  assert.ok(await waitFor(() => B.calls.some((c) => c.kind === 'create')), 'created in folder B');
  assert.ok(await waitFor(() => store.pending(idB).length === 1), 'the mail is back, in the new session\'s inbox');
  assert.deepEqual(store.pending(prov.id), [], 'not stranded in the adopted provisional inbox');
  assert.ok(!A.calls.some((c) => c.kind === 'create'), 'folder A did not touch it');
  B.state.failPrompts = false;
  assert.ok(await waitFor(() => B.calls.some((c) => c.kind === 'prompt' && /FOR-BETA/.test(c.text)), 9000), 'delivered after the backoff');
  assert.equal(registry.getAgent(idB).opencodeLocation === registry.getAgent(idA).opencodeLocation, false);
});

test('an event from another folder is not this copy\'s to register', async () => {
  A.emit('session.created', { sessionID: 'ses_v2stray', title: 'stray', location: { directory: dirB } }, { directory: dirB });
  A.emit('session.created', { sessionID: 'ses_v2here', title: 'here', location: { directory: dirA } }, { directory: dirA });
  assert.ok(await waitFor(() => registry.getAgent(registry.makeId('opencode', 'ses_v2here'))), 'its own folder\'s event');
  assert.equal(registry.getAgent(registry.makeId('opencode', 'ses_v2stray')), null);
  A.emit('session.deleted', { sessionID: 'ses_v2here' });
});

test('a second copy for the same folder does nothing', async () => {
  const dup = fakeOpenCode(dirA, 'ses_never');
  const cleanup = await entry.setup(dup.ctx);
  assert.equal(typeof cleanup, 'function');
  assert.equal(dup.stream.subscribers, 0, 'no second event subscription');
  await cleanup();
  assert.equal(A.stream.subscribers, 1, 'the first copy keeps running');
});

test('a session moved to another folder belongs to that folder; deleted and archived sessions are forgotten', async () => {
  A.emit('session.created', { sessionID: 'ses_v2mover', title: 'mover', location: { directory: dirA } });
  const moverId = registry.makeId('opencode', 'ses_v2mover');
  assert.ok(await waitFor(() => registry.getAgent(moverId)));
  A.emit('session.moved', { sessionID: 'ses_v2mover', location: { directory: dirB }, projectID: 'prj_test' });
  assert.ok(await waitFor(() => registry.getAgent(moverId)?.opencodeLocation === registry.getAgent(idB).opencodeLocation));
  assert.equal(registry.getAgent(moverId).cwd, dirB);

  A.emit('session.created', { sessionID: 'ses_v2gone', title: 'gone', location: { directory: dirA } });
  A.emit('session.created', { sessionID: 'ses_v2shelved', title: 'shelved', location: { directory: dirA } });
  const goneId = registry.makeId('opencode', 'ses_v2gone');
  const shelvedId = registry.makeId('opencode', 'ses_v2shelved');
  assert.ok(await waitFor(() => registry.getAgent(goneId) && registry.getAgent(shelvedId)));
  A.emit('session.deleted', { sessionID: 'ses_v2gone' });
  A.emit('session.archived', { sessionID: 'ses_v2shelved' });
  assert.ok(await waitFor(() => !registry.getAgent(goneId) && !registry.getAgent(shelvedId)));
});

test('unloading a folder: provisional gone, sessions listed but not reachable; loading it again reattaches them', async () => {
  await cleanupB();
  assert.equal(B.stream.subscribers, 0, 'event subscription ended');
  const b = registry.getAgent(idB);
  assert.equal(b.receiver.pid, null);
  assert.equal(opencode.reachability(b, { isAlive: () => true }).push, false, 'shown as not reachable');

  const B2 = fakeOpenCode(dirB, 'ses_unused');
  await entry.setup(B2.ctx);
  assert.equal(registry.getAgent(idB).receiver.pid, process.pid, 'reattached');
  assert.equal(provOf(dirB), undefined, 'no provisional identity while the folder has sessions');
  B2.emit('session.status', { sessionID: 'ses_v2beta1', status: { type: 'idle' } });
  assert.ok(await waitFor(() => registry.getAgent(idB)?.status === 'idle'));
  store.enqueue(idB, msg('AFTER-RELOAD'));
  assert.ok(await waitFor(() => B2.calls.some((c) => c.kind === 'prompt' && /AFTER-RELOAD/.test(c.text))), 'the new copy delivers');
});

// ---------------------------------------------------------------- TUI part

function fakeTui(dir, route = { type: 'home' }) {
  const handlers = new Map();
  const seen = { toasts: [], navigations: [] };
  const context = {
    location: { directory: dir },
    data: {
      on: (type, handler) => { handlers.set(type, handler); return () => handlers.delete(type); },
      session: { get: () => undefined },
      location: { default: () => ({ directory: dir }) },
    },
    ui: {
      toast: { show: (o) => seen.toasts.push(o) },
      router: { current: () => route, navigate: (d) => { seen.navigations.push(d); route = d; } },
    },
  };
  const fire = (event) => handlers.get('session.inbox.enqueued')?.(event);
  return { context, seen, fire, handlers };
}
const enqueued = (sessionID, dir, crosstalk) => ({
  type: 'session.inbox.enqueued', location: { directory: dir },
  data: { sessionID, inboxID: 'inb_1', item: { type: 'user', delivery: 'steer', payload: { text: 'x', ...(crosstalk ? { metadata: { crosstalk } } : {}) } } },
});

test('TUI part: a toast per delivery, and a window at home switches to the session crosstalk created', () => {
  assert.equal(CrosstalkTui.id, 'crosstalk.tui');
  const t = fakeTui(dirA);
  const stop = CrosstalkTui.setup(t.context);
  t.fire(enqueued('ses_new', dirA, { notice: '📨 crosstalk · message from tester@claude: hi', show: true }));
  assert.deepEqual(t.seen.navigations, [{ type: 'session', sessionID: 'ses_new' }]);
  assert.equal(t.seen.toasts.length, 1);
  assert.match(t.seen.toasts[0].message, /message from tester@claude/);
  assert.equal(t.seen.toasts[0].sessionID, 'ses_new', 'the toast can open the session');

  t.fire(enqueued('ses_other', dirA, { notice: 'second', show: true }));
  assert.equal(t.seen.navigations.length, 1, 'a window already in a session stays there');
  assert.equal(t.seen.toasts.length, 2);

  t.fire(enqueued('ses_far', dirB, { notice: 'elsewhere', show: true }));
  t.fire(enqueued('ses_plain', dirA, null));
  assert.equal(t.seen.toasts.length, 2, 'nothing for another folder\'s window, nothing for prompts crosstalk did not send');
  stop();
  assert.equal(t.handlers.size, 0, 'unsubscribed on cleanup');
});
