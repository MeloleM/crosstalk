import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validate } from '../src/schema.js';

// ---------------------------------------------------------------- message

test('message schema: accepts valid v1 message, event, legacy (no v), and unknown fields', () => {
  const full = {
    v: 1,
    id: 'msg-mxgcz8pf-995f14',
    kind: 'message',
    ts: 1765300000000,
    from: { id: 'claude-0a1b2c3d4e', name: 'api@claude', harness: 'claude' },
    to: 'agy-1f2e3d4c5b',
    channel: '#crosstalk-dev',
    thread: 'msg-mxgcz8pf-995f14',
    hop: 0,
    replyTo: null,
    expectsReply: 'once',
    priority: 'wake',
    ttlMs: 86400000,
    text: 'hello world',
    files: [{ path: 'F:/work/README.md', size: 1024 }],
    attempts: 0,
    notBefore: 0,
    lastError: null,
    redelivery: false,
    futureFieldFromV1_2: { ok: true }, // unknown fields must be ignored
  };
  assert.deepEqual(validate('message', full), { ok: true, errors: [] });

  // Event message without optional v (migration compatibility)
  const evt = {
    id: 'evt-mxgcgbi6-6e91b8',
    kind: 'event',
    ts: 1765300001000,
    from: { id: 'opencode-a1b2c3d4e5', name: 'repo@opencode', harness: 'opencode' },
    to: 'claude-0a1b2c3d4e',
    expectsReply: 'none',
    priority: 'quiet',
    event: { type: 'agent-idle', agent: 'repo@opencode' },
    text: 'repo@opencode finished its turn and is now idle.',
  };
  assert.deepEqual(validate('message', evt), { ok: true, errors: [] });

  // Minimal legacy message (no v, no kind, array to)
  const legacy = {
    id: 'msg-abcdef12-0123456789abcdef',
    ts: 1765300002000,
    from: { id: 'agy-0a1b2c3d4e', name: 'repo@agy', harness: 'antigravity' },
    to: ['api@claude'],
    text: 'legacy payload',
  };
  assert.deepEqual(validate('message', legacy), { ok: true, errors: [] });
});

test('message schema: rejects invalid fields', () => {
  const base = {
    v: 1,
    id: 'msg-mxgcz8pf-995f14',
    ts: 1765300000000,
    from: { id: 'claude-0a1b2c3d4e', name: 'api@claude', harness: 'claude' },
    text: 'ok',
  };

  assert.equal(validate('message', { ...base, v: 2 }).ok, false);
  assert.equal(validate('message', { ...base, id: 'bad-id' }).ok, false);
  assert.equal(validate('message', { ...base, kind: 'ping' }).ok, false);
  assert.equal(validate('message', { ...base, ts: 12.5 }).ok, false);
  assert.equal(validate('message', { ...base, hop: -1 }).ok, false);
  assert.equal(validate('message', { ...base, expectsReply: 'maybe' }).ok, false);
  assert.equal(validate('message', { ...base, priority: 'urgent' }).ok, false);
  assert.equal(validate('message', { ...base, channel: 'no-hash' }).ok, false);
  assert.equal(validate('message', { ...base, replyTo: 'not-a-msg-id' }).ok, false);
  assert.equal(validate('message', { ...base, text: 'x'.repeat(200_001) }).ok, false);
  assert.equal(validate('message', { ...base, files: [{ path: 'a.txt' }] }).ok, false);
  assert.equal(validate('message', { ...base, from: { id: 'x' } }).ok, false);

  const missingText = { ...base };
  delete missingText.text;
  const r = validate('message', missingText);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('$.text')));
});

// ---------------------------------------------------------------- receipt

test('receipt schema: accepts all valid states and null via/error', () => {
  for (const state of ['queued', 'leased', 'delivered', 'retry', 'dead', 'expired']) {
    const rec = {
      v: 1,
      msg: 'msg-mxgcz8pf-995f14',
      to: 'codex-k3f9q2m8xt',
      state,
      via: state === 'queued' ? null : 'codex-queue',
      attempt: state === 'queued' ? 0 : 1,
      at: 1765300000000,
      error: state === 'retry' || state === 'dead' ? 'timeout' : null,
      extraMeta: 'ignored',
    };
    assert.deepEqual(validate('receipt', rec), { ok: true, errors: [] });
  }
});

test('receipt schema: rejects missing v, bad state, bad ids, negative attempt', () => {
  const base = {
    v: 1,
    msg: 'msg-mxgcz8pf-995f14',
    to: 'agy-0a1b2c3d4e',
    state: 'delivered',
    via: 'agentapi',
    attempt: 1,
    at: 1765300000000,
    error: null,
  };

  const noV = { ...base };
  delete noV.v;
  assert.equal(validate('receipt', noV).ok, false);
  assert.equal(validate('receipt', { ...base, v: 2 }).ok, false);
  assert.equal(validate('receipt', { ...base, state: 'claimed' }).ok, false);
  assert.equal(validate('receipt', { ...base, msg: 'bad' }).ok, false);
  assert.equal(validate('receipt', { ...base, to: 'agy-short8ch' }).ok, false); // 8 chars, not 10
  assert.equal(validate('receipt', { ...base, to: 'agy-UPPERCASE0' }).ok, false);
  assert.equal(validate('receipt', { ...base, attempt: -1 }).ok, false);
  assert.equal(validate('receipt', { ...base, at: 'now' }).ok, false);
});

// ---------------------------------------------------------------- agent

test('agent schema: accepts v1 record, legacy record (no v, string status), and unknown fields', () => {
  const v1 = {
    v: 1,
    id: 'codex-k3f9q2m8xt',
    harness: 'codex',
    sessionId: '01a25b9f-ebb9-7d71-bcdc-da44f0750c7f',
    name: 'api@codex',
    customName: false,
    note: null,
    aliases: ['codex-01a25b9f'],
    cwd: 'F:/work/api',
    title: null,
    host: { pid: 25896, startedAt: 1765296000000, shared: true },
    status: { value: 'idle', at: 1765300000000, source: 'hook' },
    receiver: { kind: 'codex-queue', pid: 31200, heartbeatAt: 1765300000000 },
    capabilities: { wake: 'any-process', quiet: 'turn-boundary', midTurn: true },
    confidence: 'exact',
    startedAt: 1765296000000,
    lastSeenAt: 1765300000000,
    unknownExtra: 42,
  };
  assert.deepEqual(validate('agent', v1), { ok: true, errors: [] });

  const legacy = {
    id: 'agy-0a1b2c3d4e',
    harness: 'antigravity',
    sessionId: '8c327b3d-fd12-4931-a515-10623d021a20',
    name: 'repo@agy',
    pid: 58816,
    status: 'idle',
    receiver: { kind: 'agy-agentapi', pid: 58816, stale: false },
  };
  assert.deepEqual(validate('agent', legacy), { ok: true, errors: [] });
});

test('agent schema: rejects bad id, bad status object, bad capabilities, and oversized note', () => {
  const base = {
    id: 'claude-9f8e7d6c5b',
    harness: 'claude',
    sessionId: 'cf9bd7a1-1234-5678-9abc-def012345678',
  };

  assert.equal(validate('agent', { ...base, v: 99 }).ok, false);
  assert.equal(validate('agent', { ...base, id: 'claude-12345678' }).ok, false); // only 8 chars
  assert.equal(validate('agent', { ...base, id: '../evil-0123456789' }).ok, false);
  assert.equal(validate('agent', { ...base, status: { value: 'sleeping' } }).ok, false);
  assert.equal(validate('agent', { ...base, status: { at: 123 } }).ok, false); // missing value
  assert.equal(validate('agent', { ...base, capabilities: { wake: 'magic' } }).ok, false);
  assert.equal(validate('agent', { ...base, confidence: 'guessed' }).ok, false);
  assert.equal(validate('agent', { ...base, note: 'a'.repeat(201) }).ok, false);
  assert.equal(validate('agent', { ...base, host: { pid: 0 } }).ok, false);
  assert.equal(validate('agent', { ...base, aliases: [123] }).ok, false);

  assert.throws(() => validate('does-not-exist', {}), /unknown schema/);
});
