// Antigravity: when crosstalk asks an agent to attach, what it says, and the
// doorbell that wakes a window until then.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../bin/crosstalk.js', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-attach-'));
process.env.CROSSTALK_HOME = path.join(tmp, 'home');
process.env.CROSSTALK_CODEX_LOADED = '0';
process.env.CROSSTALK_ALLOW_COMMANDS = '1';
delete process.env.CROSSTALK_DOORBELL; // only ever rings the fake window below
delete process.env.CROSSTALK_AGY_ATTACH;

const store = await import('../src/store.js');
const registry = await import('../src/registry.js');
const { sendMessage, pushPending } = await import('../src/core.js');
const { runCommand } = await import('../src/commands.js');
const { consoleSteps, readScreen } = await import('../src/window.js');

const from = { id: 'claude-sender0001', name: 'sender@claude', harness: 'claude', cwd: tmp };
const mail = (text) => ({ id: store.newId('msg'), ts: Date.now(), from, text, expectsReply: 'open', priority: 'wake' });
const attachSteps = (steps) => (steps || []).map((s) => s.systemMessage?.systemMessage || '').filter((t) => /agy-attach/.test(t));
let n = 0;
/** One model call in a fresh agy session; returns the attach requests it was given. */
function firstCall({ mode = 'cli', withMail = false, env = {}, receiver } = {}) {
  const conversationId = `attach-conv-${++n}`;
  const a = registry.register({ harness: 'antigravity', sessionId: conversationId, pid: process.pid, cwd: '/w/attach', displayMode: mode, displayModePid: process.pid, ...(receiver ? { receiver } : {}) });
  if (withMail) store.enqueue(a.id, mail('hello'));
  const run = () => JSON.parse(spawnSync(process.execPath, [CLI, 'hook', 'agy'], { input: JSON.stringify({ hookEventName: 'PreInvocation', conversationId, cwd: '/w/attach', invocationNum: 0 }), encoding: 'utf8', env: { ...process.env, ...env } }).stdout || '{}').injectSteps;
  return { first: run(), again: run() };
}
const windows = { skip: process.platform !== 'win32' && 'the doorbell is Windows-only' };

test('a session that gets no mail is never asked to attach when the doorbell can wake it', windows, () => {
  assert.equal(firstCall().first, undefined, 'nothing at all is injected');
});

test('with mail, the request comes after the message, once, and says what it does', () => {
  const { first, again } = firstCall({ withMail: true });
  const asks = attachSteps(first);
  assert.equal(asks.length, 1);
  assert.match(first.at(-1).systemMessage.systemMessage, /agy-attach/, 'after the message');
  assert.match(asks[0], /address and access token/, 'names the credential it stores');
  assert.match(asks[0], /optional/);
  assert.match(asks[0], /hooks\.json/, 'says where to check who is asking');
  assert.doesNotMatch(asks[0], /\bnow\b|only records/, 'no urgency, no understatement');
  assert.deepEqual(attachSteps(again), [], 'asked once');
});

test('asked on the first turn only where nothing else could wake the session', () => {
  assert.equal(attachSteps(firstCall({ env: { CROSSTALK_DOORBELL: '0' } }).first).length, 1, 'no doorbell');
  assert.equal(attachSteps(firstCall({ mode: 'app' }).first).length, 1, 'the desktop app has no window to ring');
  assert.equal(attachSteps(firstCall({ mode: 'app', receiver: { kind: 'agy-sidecar', pid: process.pid } }).first).length, 0, 'its sidecar delivers');
});

test('never asked: one-shot runs, already attached, or CROSSTALK_AGY_ATTACH=0', () => {
  for (const o of [{ mode: 'print' }, { receiver: { kind: 'agy-agentapi', pid: process.pid } }, { env: { CROSSTALK_AGY_ATTACH: '0' } }]) {
    const { first } = firstCall({ withMail: true, ...o });
    assert.ok(first?.length, 'the message itself still arrives');
    assert.deepEqual(attachSteps(first), [], JSON.stringify(o));
  }
});

// ---- a real (hidden) console window with a fake agy in it
let winPid = null;
after(() => { if (winPid) { try { process.kill(winPid); } catch {} } });

test('doorbell and commands against a live window: drafts are safe, repeats work', windows, async () => {
  const conv = 'attach-window-1';
  const logFile = path.join(tmp, 'window.jsonl');
  const exe = path.join(tmp, 'agy.exe'); // the doorbell only rings a process of this name
  try { fs.linkSync(process.execPath, exe); } catch { fs.copyFileSync(process.execPath, exe); }
  const script = fileURLToPath(new URL('./fakes/fake-agy-window.mjs', import.meta.url));
  const args = [script, CLI, conv, logFile].map((x) => `'"${x}"'`).join(',');
  const ps = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Start-Process -FilePath '${exe}' -ArgumentList ${args} -WindowStyle Hidden -PassThru).Id`], { encoding: 'utf8', windowsHide: true });
  winPid = Number(ps.stdout.trim());
  const seen = () => { try { return fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
  const lines = () => seen().filter((x) => x.line !== undefined);
  const until = async (ok, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end && !ok()) await new Promise((r) => setTimeout(r, 50)); return ok(); };
  assert.ok(await until(() => seen().some((x) => x.ready)), `the window started (${ps.stderr})`);

  const a = registry.register({ harness: 'antigravity', sessionId: conv, pid: winPid, cwd: process.cwd(), status: 'idle', displayMode: 'cli', displayModePid: winPid });
  const idle = () => until(() => registry.getAgent(a.id).status === 'idle');
  const letItRingAgain = () => registry.register({ id: a.id, harness: a.harness, sessionId: a.sessionId, doorbellAt: 0 });
  const send = (text) => sendMessage({ from, to: a.name, text, waitSeconds: 20 });

  // First message: the doorbell starts a turn; message and attach request arrive together.
  const one = await send('FIRST');
  assert.equal(one.delivered, true, JSON.stringify(one));
  assert.ok(await until(() => lines().length === 1), 'the window logs the turn just after its hook takes the mail');
  assert.equal(lines()[0].line, 'crosstalk: read mail');
  assert.equal(attachSteps(lines()[0].steps).length, 1);

  // An unsent draft is neither sent nor changed.
  assert.ok(await idle());
  letItRingAgain();
  await consoleSteps(winPid, [{ text: 'my draft' }, { sleep: 200 }]);
  const two = await send('SECOND');
  assert.equal(two.delivered, false, JSON.stringify(two));
  assert.match(two.how, /unsent text/);
  assert.match(await readScreen(winPid), /^> my draft$/m, 'the draft is intact');
  assert.equal(lines().length, 1, 'nothing was submitted');
  const busyLine = await runCommand({ from, to: a.name, command: '/usage', waitSeconds: 0 });
  assert.match(busyLine.error, /unsent text/);
  assert.match(await readScreen(winPid), /^> my draft$/m);
  await consoleSteps(winPid, [...'my draft'].map(() => ({ key: 'backspace' })));

  // crosstalk's own server in that window rings for left-over mail (a retry, or
  // "peer finished"), but types at most once per message.
  letItRingAgain();
  await pushPending(registry.getAgent(a.id), { minAgeMs: 0 });
  assert.equal(lines().length, 1, 'already tried for this message: not typed again');
  store.enqueue(a.id, { ...mail('peer finished'), kind: 'event', event: { type: 'agent-idle', agent: 'x' } });
  await pushPending(registry.getAgent(a.id), { minAgeMs: 0 });
  assert.ok(await until(() => lines().length === 2), 'rang for the new one, with the same line still visible in the history');
  const got = JSON.stringify(lines()[1].steps);
  assert.ok(got.indexOf('SECOND') > 0 && got.indexOf('SECOND') < got.indexOf('peer finished'), 'both delivered, in order');
  assert.ok(await idle());

  // The same command twice in a row, while the first is still on screen.
  for (const nth of ['first', 'second', 'third']) {
    const r = await runCommand({ from, to: a.name, command: '/usage', waitSeconds: 0 });
    assert.equal(r.ok, true, `${nth} /usage: ${r.error}\n${r.screen}`);
  }
  assert.ok(await until(() => lines().filter((x) => x.line === '/usage').length === 3), JSON.stringify(lines().map((x) => x.line)));
});
