// run_command: run a slash command (or press keys) in another session's window,
// as if the user typed it there, and read back what the window shows. Messages
// can't do this on purpose: harnesses treat a "/compact" inside a message as
// plain text. So this is a power the USER switches on, and it refuses what would
// let one agent widen another's permissions (approval/permission/sandbox
// commands, answering a permission prompt, shell escapes).
import fs from 'node:fs';
import path from 'node:path';
import { HOME, log } from './store.js';
import { resolve } from './registry.js';
import { harnessProcesses, isAlive, processName } from './proc.js';
import { addressableAgents } from './core.js';
import { adapterFor } from './adapters/index.js';
import { consoleSteps, keyName } from './window.js';

const CONFIG = path.join(HOME, 'config.json');

export function readConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG, 'utf8')) || {}; } catch { return {}; }
}
export function writeConfig(patch) {
  const next = { ...readConfig(), ...patch };
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(CONFIG, JSON.stringify(next, null, 2) + '\n');
  return next;
}

/** On when the user turned it on (crosstalk commands on), or CROSSTALK_ALLOW_COMMANDS=1. */
export function commandsEnabled() {
  if (process.env.CROSSTALK_ALLOW_COMMANDS === '1') return true;
  if (process.env.CROSSTALK_ALLOW_COMMANDS === '0') return false;
  return readConfig().windowCommands === true;
}

const OFF = 'Running commands in other windows is off. Your user can turn it on with `crosstalk commands on` (or by setting CROSSTALK_ALLOW_COMMANDS=1).';

// Commands no agent may type into another window: they change what that session
// is allowed to do (permissions, approvals, sandbox, settings, hooks, key
// bindings, installs), sign it in or out, close it, open it to remote control,
// turn on the microphone, send data out (feedback, bug reports, share links) or
// spend money. The user can still type them there.
const BLOCKED = /^\/(exit|quit|q|logout|login|auth|connect|permissions?|approvals?|allowed-tools|sandbox\S*|config|settings|hooks|add-dir|privacy\S*|plugins?|marketplace|install\S*|upgrade|update|experimental|keybindings|terminal-setup|remote-control|record|voice|feedback|bug|share|extra-usage|usage-credits|buy\S*|mcp\s+(add|remove|enable|disable|login|logout|install))\b/i;

export function checkCommand(command) {
  const c = String(command || '').trim();
  if (!c) return 'No command given.';
  if (!c.startsWith('/')) return 'Only slash commands (starting with "/") can be run in another window. To ask a session to do something, use send_message.';
  if (/[\r\n]/.test(command)) return 'A command must be one line.';
  if (c.length > 200) return 'That command is too long (200 characters at most).';
  if (/[\x00-\x1f\x7f]/.test(c)) return 'A command can\'t contain control characters.';
  if (BLOCKED.test(c)) return `${c.split(/\s/)[0]} is not allowed from another session: it changes that session's permissions or settings, signs it in or out, quits it, or reaches outside it (remote control, microphone, sharing, feedback, purchases). Ask your user to run it in that window themselves.`;
  return null;
}

// A permission/approval prompt on screen: never type into it or press keys at
// it (that would approve another session's action), except Esc, which declines.
const APPROVAL = [
  /Do you want to (proceed|make this edit|create|allow|run|overwrite|delete|fetch|use)/i,
  /don'?t ask again/i,
  /Would you like to (run|make|apply|allow|grant|execute)/i,
  /\bAllow (this|command|once|always|for this session|all)\b/i,
  /\b(approve|accept)\b.{0,60}\b(deny|reject|decline)\b/i,
  /\bpermission (required|request|needed)\b|\brequires? (your )?approval\b|\bwants to (run|edit|execute|access|write|read)\b/i,
  /\[y\/n\]|\(y\/n\)|\by\/n\b/i,
];
export function approvalOnScreen(screen) {
  const tail = String(screen || '').split('\n').slice(-25).join('\n');
  return APPROVAL.some((re) => re.test(tail));
}

// The line the typed command landed on, minus prompt glyphs and box borders.
const EDGE_L = /^[\s│┃|║>›❯»▌▎▍▏*•·]+/;
const EDGE_R = /[\s│┃|║▌▎▍▏]+$/;
/** Did the command land alone in an empty input line (no unsent draft before it)? */
export function landedClean(before, after, command) {
  const seen = new Set(String(before || '').split('\n'));
  return String(after || '').split('\n').some((line) => !seen.has(line) && line.replace(EDGE_L, '').replace(EDGE_R, '') === command);
}

const recent = new Map(); // target id -> timestamps
function tooMany(id) {
  const now = Date.now();
  const ts = (recent.get(id) || []).filter((t) => now - t < 10 * 60e3);
  if (ts.length >= 30) return true;
  ts.push(now);
  recent.set(id, ts);
  return false;
}

function windowCtx() {
  return { isAlive, processName, harnessProcesses };
}

/** Find the session (or a bare harness window, "pid:N") and the console window that shows it. */
export function findWindow(to, fromId) {
  const t = String(to || '').trim();
  const pidRef = t.match(/^pid:(\d+)$/);
  if (pidRef) {
    const pid = Number(pidRef[1]);
    const proc = harnessProcesses().find((p) => p.pid === pid && p.role === 'tui');
    if (!proc) return { error: `pid ${pid} is not a running coding-agent window.` };
    // A session crosstalk knows in that process: its adapter can tell whether
    // the process has a window that takes typing (a VS Code tab's does not).
    const owner = addressableAgents().find((a) => a.harness === proc.harness && (a.pid === pid || a.windowPid === pid));
    const ad = owner && adapterFor(owner.harness);
    const w = ad && ad.window ? ad.window(owner, windowCtx()) : null;
    if (w && w.error && !/can't tell which/.test(w.error)) return { error: w.error };
    return { target: owner && w && w.pid === pid ? owner : { name: t, harness: proc.harness, status: 'unknown' }, pid };
  }
  const r = resolve(t, { excludeId: fromId, agents: addressableAgents() });
  if (r.error) return { error: r.error };
  const a = r.agent;
  const ad = adapterFor(a.harness);
  if (!ad || !ad.window) return { target: a, error: `crosstalk can't find ${a.name}'s window (${a.harness} has no window support yet).` };
  const w = ad.window(a, windowCtx());
  if (w.error) return { target: a, error: w.error };
  if (!isAlive(w.pid)) return { target: a, error: `${a.name}'s window (pid ${w.pid}) is gone.` };
  return { target: a, pid: w.pid };
}

function statusOf(a) {
  const ad = adapterFor(a.harness);
  try { return (ad && ad.status ? ad.status(a) : a.status) || 'unknown'; } catch { return a.status || 'unknown'; }
}

const MAX_SCREEN = 12000;
const clip = (s) => (s.length > MAX_SCREEN ? `…${s.slice(-MAX_SCREEN)}` : s);

/**
 * Run `command` (a slash command) and/or press `keys` in `to`'s window, then
 * return what the window shows. With neither, just read its screen.
 * Returns { ok, target, how, screen } or { ok: false, error }.
 */
export async function runCommand({ from, to, command, keys, waitSeconds }) {
  if (!commandsEnabled()) return { ok: false, error: OFF };
  if (command != null && String(command).trim() === '') command = null;
  if (command) { const bad = checkCommand(command); if (bad) return { ok: false, error: bad }; command = String(command).trim(); }
  const keyList = (Array.isArray(keys) ? keys : keys ? String(keys).split(/[\s,]+/) : []).filter(Boolean);
  for (const k of keyList) if (!keyName(k)) return { ok: false, error: `Unknown key "${k}". Keys: enter, esc, tab, up, down, left, right, home, end, pageup, pagedown, backspace.` };
  if (keyList.length > 20) return { ok: false, error: 'Too many keys at once (20 at most).' };
  const wait = Math.max(0, Math.min(30, Number.isFinite(Number(waitSeconds)) ? Number(waitSeconds) : (command ? 3 : 1))) * 1000;

  const w = findWindow(to, from?.id);
  const target = w.target;
  if (target && target.id && (command || keyList.length) && tooMany(target.id)) return { ok: false, error: `Too many commands for ${target.name} in the last 10 minutes.` };

  // A command the harness can run itself, without a window (Codex compacts a
  // thread through its daemon): needs no keystrokes, so it works when the window
  // is unknown too.
  const ad = target && target.id ? adapterFor(target.harness) : null;
  if (command && !keyList.length && ad && ad.runCommand) {
    const native = await ad.runCommand(target, command, { windowKnown: !w.error });
    if (native) {
      log('window-command', from?.name || '?', '->', target.name, command, native.how || 'native');
      if (!native.ok || !w.pid) return { target: target.name, ...native };
      await new Promise((r) => setTimeout(r, wait));
      let screen = null;
      try { [screen] = await consoleSteps(w.pid, [{ read: true }]); } catch {}
      return { target: target.name, ...native, ...(screen != null ? { screen: clip(screen) } : {}) };
    }
  }
  if (w.error) return { ok: false, error: w.error };

  const status = statusOf(target);
  const busy = Boolean(status) && !['idle', 'unknown'].includes(status); // busy, waiting on a prompt, ...
  if (command && busy) return { ok: false, error: `${target.name} is busy (mid-turn), and a command typed now would land in whatever it is doing. Wait until it is idle (watch_agent), or interrupt it first with keys=["esc"].` };
  if (busy && keyList.some((k) => keyName(k) !== 'esc')) return { ok: false, error: `${target.name} is busy; only "esc" (interrupt / decline) can be pressed while it works.` };

  let before;
  try { [before] = await consoleSteps(w.pid, [{ read: true }]); }
  catch (e) { return { ok: false, error: `Can't reach ${target.name}'s window (pid ${w.pid}): ${e.message}` }; }
  if (!command && !keyList.length) return { ok: true, target: target.name, how: `read its window (pid ${w.pid})`, screen: clip(before) };

  if ((command || keyList.some((k) => keyName(k) !== 'esc')) && approvalOnScreen(before)) {
    return { ok: false, error: `${target.name}'s window is showing a permission or approval prompt. Only its user can answer that (keys=["esc"] declines it). Nothing was typed.`, screen: clip(before) };
  }

  const steps = [];
  if (command) {
    // Type it, then check it landed alone in an empty input line before
    // pressing Enter: if the user left a draft there, Enter would send it.
    let typed;
    try { [typed] = await consoleSteps(w.pid, [{ text: command }, { sleep: 350 }, { read: true }]); }
    catch (e) { return { ok: false, error: `Typing into ${target.name}'s window failed: ${e.message}` }; }
    if (!landedClean(before, typed, command)) {
      try { await consoleSteps(w.pid, [...Array(command.length)].map(() => ({ key: 'backspace' }))); } catch {}
      return { ok: false, error: `The command didn't land in an empty input line in ${target.name}'s window (it may have unsent text in its input, or a menu open), so it was erased again and not sent.`, screen: clip(typed) };
    }
    steps.push({ key: 'enter' });
  }
  for (const k of keyList) steps.push({ key: k }, { sleep: 120 });
  steps.push({ sleep: wait }, { read: true });
  let screen;
  try { [screen] = await consoleSteps(w.pid, steps); }
  catch (e) { return { ok: false, error: `Window control failed for ${target.name}: ${e.message}` }; }
  const did = [command && `typed ${command}`, keyList.length && `pressed ${keyList.join(' ')}`].filter(Boolean).join(' and ');
  log('window-command', from?.name || '?', '->', target.name, `pid=${w.pid}`, did);
  return { ok: true, target: target.name, how: `${did} in its window (pid ${w.pid})`, screen: clip(screen ?? '') };
}

/** Text form of a runCommand result (MCP tool output, CLI). */
export function formatCommandResult(r) {
  const head = r.ok ? `${r.target}: ${r.how}${r.note ? `. ${r.note}` : ''}` : `Error: ${r.error}`;
  const parts = [head];
  if (r.result) parts.push(typeof r.result === 'string' ? r.result : JSON.stringify(r.result, null, 2));
  if (r.screen != null) parts.push(`--- ${r.ok ? 'its window now shows' : 'its window shows'} ---\n${r.screen || '(blank)'}`);
  return parts.join('\n\n');
}
