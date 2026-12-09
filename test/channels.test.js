import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-channels-test-'));
process.env.CROSSTALK_HOME = TMP_HOME;

const ch = await import('../src/channels.js');

test('normalizeChannel accepts valid names and rejects invalid ones', () => {
  assert.equal(ch.normalizeChannel('#Team-A'), '#team-a');
  assert.equal(ch.normalizeChannel('team-a'), '#team-a');
  assert.equal(ch.normalizeChannel('  #Dev_01.core  '), '#dev_01.core');
  assert.equal(ch.normalizeChannel('a'.repeat(40)), `#${'a'.repeat(40)}`);

  for (const bad of ['', '   ', '#', '##foo', '-lead', '.dot', '../escape', 'has space', 'a/b', 'a'.repeat(41), null, 123]) {
    assert.throws(() => ch.normalizeChannel(bad), /invalid channel name/);
  }
});

test('joinChannel is idempotent and channelMembers returns raw ids', () => {
  assert.deepEqual(ch.channelMembers('missing'), []);

  const r1 = ch.joinChannel('#Team-A', 'claude-1');
  assert.deepEqual(r1, { name: '#team-a', members: ['claude-1'] });

  const r2 = ch.joinChannel('team-a', 'claude-1');
  assert.deepEqual(r2, { name: '#team-a', members: ['claude-1'] });

  const r3 = ch.joinChannel('#team-a', 'agy-2');
  assert.deepEqual(r3, { name: '#team-a', members: ['claude-1', 'agy-2'] });
  assert.deepEqual(ch.channelMembers('#TEAM-A'), ['claude-1', 'agy-2']);
});

test('leaveChannel removes members and deletes .json (keeping .jsonl) when empty', () => {
  ch.joinChannel('ephemeral', 'a1');
  ch.joinChannel('ephemeral', 'a2');
  ch.appendHistory('ephemeral', { id: 'm1', ts: 1000, from: { id: 'a1', name: 'a1', harness: 'claude' }, text: 'hi' });

  const jsonPath = path.join(TMP_HOME, 'channels', 'ephemeral.json');
  const histPath = path.join(TMP_HOME, 'channels', 'ephemeral.jsonl');
  assert.equal(fs.existsSync(jsonPath), true);
  assert.equal(fs.existsSync(histPath), true);

  assert.deepEqual(ch.leaveChannel('#ephemeral', 'a1'), { name: '#ephemeral', members: ['a2'] });
  assert.equal(fs.existsSync(jsonPath), true);

  assert.deepEqual(ch.leaveChannel('ephemeral', 'a2'), { name: '#ephemeral', members: [] });
  assert.equal(fs.existsSync(jsonPath), false, 'empty channel .json should be deleted');
  assert.equal(fs.existsSync(histPath), true, '.jsonl history should be kept');
  assert.deepEqual(ch.channelMembers('ephemeral'), []);
  assert.equal(ch.channelHistory('ephemeral').length, 1);

  // Leaving a non-existent channel is a safe no-op.
  assert.deepEqual(ch.leaveChannel('never-existed', 'a1'), { name: '#never-existed', members: [] });
});

test('listChannels orders by lastActivity descending with null last', () => {
  // Clean slate for deterministic ordering check
  const dir = path.join(TMP_HOME, 'channels');
  for (const f of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, f));

  ch.joinChannel('old-chat', 'a1');
  ch.appendHistory('old-chat', { id: 'm1', ts: 1_000_000, from: { id: 'a1', name: 'a1', harness: 'claude' }, text: 'old' });

  ch.joinChannel('new-chat', 'a1');
  ch.appendHistory('new-chat', { id: 'm2', ts: 5_000_000, from: { id: 'a1', name: 'a1', harness: 'claude' }, text: 'new' });

  // Channel with no history and null updatedAt
  fs.writeFileSync(path.join(dir, 'no-ts.json'), JSON.stringify({ name: '#no-ts', members: ['a1'] }));

  // Channel with no history uses updatedAt
  fs.writeFileSync(path.join(dir, 'mid-chat.json'), JSON.stringify({ name: '#mid-chat', members: ['a1'], updatedAt: 3_000_000 }));

  const listed = ch.listChannels();
  assert.deepEqual(listed.map((c) => c.name), ['#new-chat', '#mid-chat', '#old-chat', '#no-ts']);
  assert.equal(listed[0].lastActivity, 5_000_000);
  assert.equal(listed[1].lastActivity, 3_000_000);
  assert.equal(listed[2].lastActivity, 1_000_000);
  assert.equal(listed[3].lastActivity, null);
});

test('channelHistory returns oldest->newest, respects limit, and skips corrupt lines', () => {
  assert.deepEqual(ch.channelHistory('no-history'), []);

  for (let i = 1; i <= 5; i++) {
    ch.appendHistory('hist-room', {
      id: `m${i}`,
      ts: i * 100,
      from: { id: 'u1', name: 'u1@agy', harness: 'antigravity' },
      text: `msg-${i}`,
    });
  }
  // Inject corrupt / blank lines directly into the jsonl file
  const histPath = path.join(TMP_HOME, 'channels', 'hist-room.jsonl');
  fs.appendFileSync(histPath, '{not valid json\n\n{"broken": \n');
  ch.appendHistory('hist-room', {
    id: 'm6',
    ts: 600,
    from: { id: 'u1', name: 'u1@agy', harness: 'antigravity' },
    text: 'msg-6',
  });

  const all = ch.channelHistory('hist-room', 20);
  assert.deepEqual(all.map((m) => m.id), ['m1', 'm2', 'm3', 'm4', 'm5', 'm6']);

  const last3 = ch.channelHistory('#HIST-ROOM', 3);
  assert.deepEqual(last3.map((m) => m.id), ['m4', 'm5', 'm6']);

  assert.deepEqual(ch.channelHistory('hist-room', 0), []);
});

test('appendHistory trims oldest lines once file exceeds ~1 MB', () => {
  const payload = 'x'.repeat(20_000); // ~20 KB per message -> ~55 msgs crosses 1 MB
  for (let i = 0; i < 65; i++) {
    ch.appendHistory('big-room', {
      id: `big-${i}`,
      ts: 1000 + i,
      from: { id: 'u1', name: 'u1@claude', harness: 'claude' },
      text: `${i}:${payload}`,
    });
  }

  const histPath = path.join(TMP_HOME, 'channels', 'big-room.jsonl');
  const size = fs.statSync(histPath).size;
  assert.ok(size <= 1024 * 1024, `expected <= 1 MB after trim, got ${size}`);

  const remaining = ch.channelHistory('big-room', 100);
  assert.ok(remaining.length > 0 && remaining.length < 65, `expected oldest lines trimmed, kept ${remaining.length}`);
  assert.equal(remaining[remaining.length - 1].id, 'big-64', 'newest message must be preserved');
  assert.ok(!remaining.some((m) => m.id === 'big-0'), 'oldest message should have been trimmed');
});
