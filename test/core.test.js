import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CROSSTALK_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-test-'));
process.env.CROSSTALK_DOORBELL = '0'; // never type into a real console from tests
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

// ---------------------------------------------------------------- v0.3
const threads = await import('../src/threads.js');
const { watchAgent, channelAction } = await import('../src/core.js');
const me = { id: 'cli-tester', name: 'tester@terminal', harness: 'cli', cwd: process.cwd() };
const peerA = registry.register({ harness: 'opencode', sessionId: 'ses_aaaa1111', pid: alive, cwd: '/w/alpha', status: 'busy' });
const peerB = registry.register({ harness: 'opencode', sessionId: 'ses_bbbb2222', pid: alive, cwd: '/w/beta', status: 'idle' });

test('a reply joins its parent thread one hop deeper', async () => {
  const first = await sendMessage({ from: me, to: peerA.name, text: 'question', waitSeconds: 0 });
  assert.equal(first.threadId, first.msgId);
  assert.equal(first.hop, 0);
  const reply = await sendMessage({ from: me, to: peerA.name, text: 'follow-up', replyTo: first.msgId, waitSeconds: 0 });
  assert.equal(reply.threadId, first.msgId);
  assert.equal(reply.hop, 1);
  const [, second] = await readMessages(peerA.id);
  assert.equal(second.replyTo, first.msgId);
  assert.match(render(second), /reply-to="msg-/);
  assert.match(render(second), new RegExp(`thread="${first.msgId}"`));
});

test('the hop guard stops runaway reply loops', async () => {
  const deep = { id: 'msg-deep', thread: 'msg-root', hop: threads.MAX_HOPS - 1, from: me, ts: Date.now() };
  threads.recordMessage(deep);
  const r = await sendMessage({ from: me, to: peerA.name, text: 'again', replyTo: 'msg-deep', waitSeconds: 0 });
  assert.equal(r.ok, false);
  assert.match(r.error, /replies deep/);
});

test('expects_reply=none tells the receiver not to answer', () => {
  const out = render({ id: 'msg-x', ts: 0, from: { id: 'claude-1', name: 'api@claude', harness: 'claude' }, text: 'fyi', expectsReply: 'none' });
  assert.match(out, /expects-reply="none"/);
  assert.match(out, /No reply requested/);
  assert.doesNotMatch(out, /To answer/);
});

test('files are validated and rendered as attachments', async () => {
  const f = path.join(process.env.CROSSTALK_HOME, 'notes.txt');
  fs.writeFileSync(f, 'hello world');
  const ok = await sendMessage({ from: me, to: peerB.name, text: 'see file', files: [f], waitSeconds: 0 });
  assert.equal(ok.ok, true);
  const [m] = await readMessages(peerB.id);
  assert.match(render(m), /<attachments>\n- .*notes\.txt \(11 B\)\n<\/attachments>/);
  const bad = await sendMessage({ from: me, to: peerB.name, text: 'x', files: ['nope/missing.txt'], waitSeconds: 0 });
  assert.match(bad.error, /Attachment not found/);
});

test('comma-separated recipients each get a copy', async () => {
  const r = await sendMessage({ from: me, to: `${peerA.name}, ${peerB.name}`, text: 'both of you', waitSeconds: 0 });
  assert.equal(r.results.length, 2);
  assert.equal((await readMessages(peerA.id)).length, 1);
  assert.equal((await readMessages(peerB.id)).length, 1);
});

test('posting to a #channel fans out to live members and lands in history', async () => {
  channelAction({ self: peerA, action: 'join', name: '#team' });
  channelAction({ self: peerB, action: 'join', name: '#team' });
  const r = await sendMessage({ from: me, to: '#team', text: 'standup in 5', waitSeconds: 0 });
  assert.equal(r.results.length, 2);
  const [a] = await readMessages(peerA.id);
  assert.equal(a.channel, '#team');
  assert.match(render(a), /channel="#team"/);
  // replies from agents go back to the room, not to the individual sender
  assert.match(render({ ...a, from: { id: 'claude-1', name: 'api@claude', harness: 'claude' } }), /to="#team"/);
  await readMessages(peerB.id);
  assert.match(channelAction({ self: me, action: 'history', name: '#team' }), /standup in 5/);
  assert.match(channelAction({ self: me, action: 'list' }), /#team/);
});

test('watch_agent: idle peers answer at once; busy peers notify once', async () => {
  assert.equal(watchAgent({ self: me, target: peerB.name }).already, 'idle');
  const w = watchAgent({ self: me, target: peerA.name });
  assert.ok(w.watcherId);
  assert.equal(threads.fireWatchers(peerA, 'idle'), 1);
  assert.equal(threads.fireWatchers(peerA, 'idle'), 0, 'one-shot');
  const [evt] = await readMessages(me.id);
  assert.equal(evt.kind, 'event');
  assert.match(render(evt), /<crosstalk-event type="agent-idle"/);
});

test('a session that ends fires its exit watchers', async () => {
  watchAgent({ self: me, target: peerA.name, on: 'exit' });
  registry.forget(peerA.id);
  const [evt] = await readMessages(me.id);
  assert.equal(evt.event.type, 'agent-exit');
});

test('messages and watchers queued for a provisional session move to the real one', async () => {
  const prov = registry.register({ id: registry.makeId('antigravity', 'pid4242'), harness: 'antigravity', sessionId: 'pid4242', pid: alive, cwd: '/w/gamma', provisional: true });
  await sendMessage({ from: me, to: prov.name, text: 'early bird', waitSeconds: 0 });
  watchAgent({ self: me, target: prov.name, on: 'exit' });
  const real = registry.register({ harness: 'antigravity', sessionId: 'abcdef12-real', pid: alive, cwd: '/w/gamma' });
  registry.adoptProvisional('antigravity', alive, real.id);
  assert.equal(registry.getAgent(prov.id), null, 'provisional entry retired');
  assert.equal((await readMessages(me.id)).length, 0, 'retiring it did not fire exit watchers');
  const [m] = await readMessages(real.id);
  assert.equal(m.text, 'early bird');
  assert.equal(threads.hasWatchers(real.id), true, 'watchers moved too');
});
