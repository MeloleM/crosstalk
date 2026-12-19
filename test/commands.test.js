// run_command: the safety rules (what may be typed, when) and how each harness
// finds the window that shows a session. Typing itself needs a real console and
// is checked live, not here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-cmd-'));
process.env.CROSSTALK_HOME = path.join(home, '.crosstalk');
process.env.CROSSTALK_CODEX_LOADED = '0';
process.env.CROSSTALK_DOORBELL = '0';
delete process.env.CROSSTALK_ALLOW_COMMANDS;
const { checkCommand, commandsEnabled, writeConfig, runCommand } = await import('../src/commands.js');
const { keyName, approvalOnScreen, landedClean } = await import('../src/window.js');
const { default: codex } = await import('../src/adapters/codex.js');
const { default: agy } = await import('../src/adapters/antigravity.js');
const { opencodeWindow } = await import('../src/adapters/opencode.js');

test('only one-line slash commands, never ones that widen what a session may do', () => {
  for (const ok of ['/compact', '/usage', '/status', '/mcp', '/model gpt-5', '/compact keep the API notes', '/help', '/clear', '/new', '/review'])
    assert.equal(checkCommand(ok), null, ok);
  for (const bad of ['/permissions', '/approvals', '/logout', '/login', '/exit', '/quit', '/sandbox', '/config', '/hooks', '/add-dir ..', '/mcp add evil -- node x', '/plugin install x', '/plugins', '/connect', '/privacy-settings', '/remote-control', '/record', '/voice', '/keybindings', '/feedback', '/bug', '/share', '/extra-usage'])
    assert.match(checkCommand(bad), /not allowed/, bad);
  assert.match(checkCommand('!rm -rf /'), /Only slash commands/);
  assert.match(checkCommand('please compact'), /Only slash commands/);
  assert.match(checkCommand('/compact\n/exit'), /one line/);
  assert.match(checkCommand('/compact\x1b[A'), /control characters/);
  assert.match(checkCommand(''), /No command/);
});

test('no Shift+Tab or Ctrl keys: they cycle permission modes or quit', () => {
  assert.equal(keyName('esc'), 'esc');
  assert.equal(keyName('Escape'), 'esc');
  assert.equal(keyName('down'), 'down');
  assert.equal(keyName('shift+tab'), null);
  assert.equal(keyName('ctrl+c'), null);
  assert.equal(keyName('y'), null);
});

test('a permission prompt on screen is recognised (typing there would answer it)', () => {
  assert.ok(approvalOnScreen('some output\n\n Bash command\n   rm -rf build\n Do you want to proceed?\n ❯ 1. Yes\n   2. Yes, and don\'t ask again for rm commands\n   3. No'));
  assert.ok(approvalOnScreen('Would you like to run the following command?\n  $ npm publish\n› 1. Yes, proceed (y)\n  2. No (esc)'));
  assert.ok(approvalOnScreen('Permission required: bash wants to run `git push`'));
  assert.ok(!approvalOnScreen('╭──────╮\n│ › Ask Codex to do anything │\n╰──────╯\n  ? for shortcuts'));
  assert.ok(!approvalOnScreen('> \n  ? for shortcuts'));
});

test('a command is sent only if it landed alone in an empty input line', () => {
  const before = '╭────────────╮\n│ ›          │\n╰────────────╯';
  assert.ok(landedClean(before, '╭────────────╮\n│ › /compact │\n╰────────────╯\n  /compact  summarize the conversation', '/compact'));
  assert.ok(landedClean('> ', '> /usage', '/usage'));
  assert.ok(!landedClean(before, '╭────────────╮\n│ › fix the bug/compact │\n╰────────────╯', '/compact'), 'an unsent draft would be sent with it');
  assert.ok(!landedClean(before, before, '/compact'), 'nothing appeared (a menu ate the keys)');
  assert.ok(!landedClean('  /compact  summarize', '  /compact  summarize', '/compact'), 'a popup listing the command is not the input line');
});

test('off until the user turns it on', async () => {
  assert.equal(commandsEnabled(), false);
  const r = await runCommand({ from: { id: 'x', name: 'x' }, to: 'nobody', command: '/compact' });
  assert.equal(r.ok, false);
  assert.match(r.error, /crosstalk commands on/);
  writeConfig({ windowCommands: true });
  assert.equal(commandsEnabled(), true);
  process.env.CROSSTALK_ALLOW_COMMANDS = '0';
  assert.equal(commandsEnabled(), false, 'the environment can force it off');
  delete process.env.CROSSTALK_ALLOW_COMMANDS;
  const blocked = await runCommand({ from: { id: 'x', name: 'x' }, to: 'nobody', command: '/approvals' });
  assert.match(blocked.error, /not allowed/, 'checked before looking for the target');
  const unknown = await runCommand({ from: { id: 'x', name: 'x' }, to: 'nobody', command: '/compact' });
  assert.match(unknown.error, /No live session/);
  writeConfig({ windowCommands: false });
});

test('Codex: a thread\'s window is the one its doorbell rang, or the only one open', () => {
  const procs = (...pids) => ({ harnessProcesses: () => pids.map((pid) => ({ harness: 'codex', pid, role: 'tui' })) });
  const t = { name: 'codex', sessionId: 'th1' };
  assert.deepEqual(codex.window(t, procs(11)), { pid: 11 });
  assert.deepEqual(codex.window({ ...t, windowPid: 12 }, procs(11, 12)), { pid: 12 });
  assert.match(codex.window(t, procs(11, 12)).error, /2 Codex windows.*pid:11, pid:12/);
  assert.match(codex.window(t, procs()).error, /No Codex window/);
  assert.deepEqual(codex.window({ name: 'w', provisional: true, pid: 33 }, procs(33)), { pid: 33 });
});

test('Codex: /compact goes through the daemon; other commands are typed when the window is known', async () => {
  assert.equal(await codex.runCommand({ name: 'c', sessionId: 't' }, '/model gpt-5', { windowKnown: false }), null);
  assert.equal(await codex.runCommand({ name: 'c', sessionId: 't' }, '/status', { windowKnown: true }), null, 'its own /status output, in its window');
  const prov = await codex.runCommand({ name: 'c', provisional: true }, '/compact', { windowKnown: true });
  assert.match(prov.error, /nothing to compact/);
});

test('Antigravity: only the agy CLI has a window to type into', () => {
  const ctx = (name) => ({ isAlive: () => true, processName: () => name });
  assert.deepEqual(agy.window({ name: 'g', pid: 5 }, ctx('agy.exe')), { pid: 5 });
  assert.match(agy.window({ name: 'g', pid: 5 }, ctx('Antigravity.exe')).error, /Antigravity app/);
  assert.match(agy.window({ name: 'g', pid: 5 }, { isAlive: () => false, processName: () => '' }).error, /gone/);
});

test('OpenCode 2: the window showing the session, else the folder\'s only window', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-octui-'));
  const folder = path.join(home, 'proj');
  const mark = (pid, session) => fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify({ pid, directory: folder, session, at: Date.now() }));
  const ctx = { isAlive: () => true };
  const a = { name: 'oc', sessionId: 'ses_1', opencodeLocation: folder };
  assert.match(opencodeWindow(a, ctx, dir).error, /window part hasn't run/);
  fs.writeFileSync(path.join(dir, '.seen'), '1');
  assert.match(opencodeWindow(a, ctx, dir).error, /No OpenCode window/);
  mark(21, null);
  assert.deepEqual(opencodeWindow(a, ctx, dir), { pid: 21 });
  mark(22, 'ses_2');
  assert.match(opencodeWindow(a, ctx, dir).error, /2 OpenCode windows.*pid:21/);
  mark(23, 'ses_1');
  assert.deepEqual(opencodeWindow(a, ctx, dir), { pid: 23 });
  assert.deepEqual(opencodeWindow({ name: 'v1', pid: 9 }, ctx, dir), { pid: 9 }, 'OpenCode 1: the session host is the window');
});
