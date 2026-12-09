// list_agents / send_message / read_messages / watch_agent / channels, shared by
// the MCP server and the CLI.
import fs from 'node:fs';
import path from 'node:path';
import { enqueue, claim, requeue, pending, newId, log, receipt, markDelivered, readSecret, deleteSecret } from './store.js';
import { liveAgents, resolve, register, getAgent, moveAgentState, makeId, HARNESS_LABEL } from './registry.js';
import { threadFor, recordMessage, addWatcher, MAX_HOPS } from './threads.js';
import { normalizeChannel, joinChannel, leaveChannel, channelMembers, listChannels, appendHistory, channelHistory } from './channels.js';
import { claudeSessions } from './identity.js';
import { harnessProcesses, isAlive, processName } from './proc.js';
import { render, sendToCodex, sendToAntigravity, typeIntoConsole } from './deliver.js';
import { installedVersion, compareVersions } from './version.js';

const MAX_MESSAGE = 200_000;
const MSG_ID = /^(msg|evt)-[a-z0-9]{6,12}-[a-f0-9]{6,32}$/;
// The doorbell is typed into an agy window as if by the user, so it must be
// harmless whatever that window is showing: no "y" or "n" (agy's approve/reject
// keys on confirmation prompts), short, and self-explanatory.
const DOORBELL = 'crosstalk: read mail';
const doorbellEnabled = () => process.platform === 'win32' && process.env.CROSSTALK_DOORBELL !== '0';

/** Only ring an agy CLI window (the desktop app has no console) that is known to be idle and has no push path. */
function canRingDoorbell(a) {
  if (!doorbellEnabled() || a.status !== 'idle' || !isAlive(a.pid)) return false;
  if (a.receiver && a.receiver.pid && isAlive(a.receiver.pid) && ['agy-agentapi', 'agy-sidecar'].includes(a.receiver.kind)) return false;
  return /^agy(\.exe)?$/i.test(processName(a.pid));
}
const sendLog = new Map(); // "from->to" -> timestamps, to stop runaway loops

function rateLimited(fromId, toId) {
  const key = `${fromId}->${toId}`;
  const now = Date.now();
  for (const [k, ts] of sendLog) if (!ts.some((t) => now - t < 10 * 60e3)) sendLog.delete(k);
  const recent = (sendLog.get(key) || []).filter((t) => now - t < 10 * 60e3);
  if (recent.length >= 30) return true;
  recent.push(now);
  sendLog.set(key, recent);
  return false;
}

/**
 * Claim everything waiting for target and hand it over one by one. If one
 * delivery fails, that message is requeued (counting the attempt) and the ones
 * after it go back unchanged, so nothing claimed is ever dropped.
 */
async function deliverAll(target, deliverOne, via, claimOpts = {}) {
  const msgs = claim(target.id, { includeQuiet: false, ...claimOpts });
  for (let i = 0; i < msgs.length; i++) {
    try {
      await deliverOne(msgs[i]);
      markDelivered(target.id, msgs[i], via);
      log('delivered', msgs[i].id, '->', target.name, `via ${via}`);
    } catch (e) {
      requeue(target.id, msgs[i], e);
      for (const rest of msgs.slice(i + 1)) enqueue(target.id, rest);
      return e;
    }
  }
  return null;
}

/** How a message reaches an agent right now, in words. */
export function reachability(a) {
  const live = a.receiver && a.receiver.pid ? isAlive(a.receiver.pid) : false;
  switch (a.harness) {
    case 'claude':
      if (live && a.receiver.kind === 'claude-pipe') return { push: true, how: 'instant (Claude Code inbox socket)' };
      if (live) return { push: false, how: 'inbox only (that session has no messaging socket; it must call read_messages)' };
      return { push: false, how: 'queued until crosstalk loads in that session' };
    case 'antigravity':
      if (live && a.receiver.kind === 'agy-agentapi') return { push: true, how: 'instant (Antigravity agentapi)' };
      if (live) return { push: true, how: 'instant (Antigravity sidecar + agentapi)' };
      if (doorbellEnabled() && a.status === 'idle') return { push: true, how: 'doorbell (types "crosstalk: read mail" into its window to start a turn), then hooks' };
      return { push: false, how: 'at its next turn (hooks); it attaches for instant delivery on that turn' };
    case 'opencode':
      return live ? { push: true, how: 'instant (OpenCode plugin)' } : { push: false, how: 'queued (plugin not running)' };
    case 'codex':
      return { push: true, how: 'instant (codex queue via the app-server daemon)' };
    default:
      return { push: false, how: 'inbox only (read_messages)' };
  }
}

/** A session whose long-running crosstalk code is older than what's installed. */
function outdatedNote(a) {
  const installed = installedVersion();
  if (!a.runtimeVersion) return `running a crosstalk older than 0.6.1 (installed ${installed}); restart that session to update`;
  return compareVersions(a.runtimeVersion, installed) < 0
    ? `running crosstalk ${a.runtimeVersion} (installed ${installed}); restart that session to update` : null;
}

function claudeStatus(a) {
  const s = claudeSessions().find((x) => x.sessionId === a.sessionId);
  return s ? s.status : a.status;
}

function ago(ts) {
  if (!ts) return '?';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3600)}h ago`;
}

export function listAgents({ self, includeUnmanaged = false } = {}) {
  const all = liveAgents().filter((a) => a.harness !== 'cli');
  // A provisional identity (registered before a hook told us the real session
  // id) is hidden once the real one exists for the same host process.
  let agents = all.filter((a) => !a.provisional || !all.some((b) => !b.provisional && b.harness === a.harness && b.pid === a.pid));
  // Codex threads live in a shared background server that outlives the windows,
  // so a closed window's thread still looks alive. With no Codex window running
  // at all, none of them can be reached: leave them out.
  const codexThreads = agents.filter((a) => a.harness === 'codex' && !a.provisional);
  if (codexThreads.length) {
    // At most one thread per open Codex window can be live: keep the most
    // recently active ones and leave out the rest (and all of them when no
    // window is open).
    const windows = harnessProcesses().filter((p) => p.harness === 'codex' && p.role === 'tui').length;
    const keep = new Set(codexThreads.sort((a, b) => (b.lastActiveAt || b.updatedAt || 0) - (a.lastActiveAt || a.updatedAt || 0))
      .slice(0, windows).map((a) => a.id));
    agents = agents.filter((a) => a.harness !== 'codex' || a.provisional || keep.has(a.id));
  }
  const rows = agents.map((a) => ({
    name: a.name,
    id: a.id,
    harness: a.harness,
    cwd: a.cwd,
    status: (a.harness === 'claude' ? claudeStatus(a) : a.status) || 'unknown',
    started: a.startedAt,
    title: a.title,
    self: self && a.id === self.id,
    delivery: reachability(a).how,
    note: a.note,
    outdated: a.harness === 'cli' ? null : outdatedNote(a),
  }));
  const unmanaged = [];
  if (includeUnmanaged) {
    const knownPids = new Set(agents.map((a) => a.pid));
    const knownClaude = new Set(agents.filter((a) => a.harness === 'claude').map((a) => a.sessionId));
    for (const s of claudeSessions()) {
      if (!knownClaude.has(s.sessionId)) {
        unmanaged.push({ name: `${s.name || s.sessionId.slice(0, 8)}`, harness: 'claude', cwd: s.cwd, status: s.status,
          note: 'crosstalk not loaded; Claude sessions can still reach it with their built-in SendMessage', address: null });
        knownPids.add(s.pid);
      }
    }
    const procs = harnessProcesses();
    // Codex threads register under the shared daemon's pid, so pair listed
    // threads with open Codex windows instead of matching pids.
    let codexPaired = agents.filter((a) => a.harness === 'codex' && !a.provisional).length;
    for (const p of procs) {
      if (p.harness === 'codex' && p.role === 'tui' && codexPaired > 0) { codexPaired--; continue; }
      if (knownPids.has(p.pid) || p.harness === 'claude') continue;
      // skip helper processes whose parent is the same harness (workers, daemons)
      if (procs.some((q) => q.pid === p.ppid && q.harness === p.harness)) continue;
      if (p.role === 'daemon') continue; // background server, not a session window
      const note = p.harness === 'codex'
        ? 'a Codex window that has not had a turn yet; send_message to pid:N rings its doorbell (types "crosstalk: read mail [token]"), then its hooks deliver'
        : 'crosstalk not loaded; reachable only by typing into its console (send_message with allow_keystrokes, if your user set CROSSTALK_ALLOW_KEYSTROKES=1)';
      unmanaged.push({ name: `pid:${p.pid}`, harness: p.harness, status: 'unknown', address: `pid:${p.pid}`, note });
    }
  }
  return { rows, unmanaged };
}

export function formatList({ rows, unmanaged }, self) {
  const lines = [];
  if (self) lines.push(`You are ${self.name} [${self.id}] (${HARNESS_LABEL[self.harness] || self.harness}). Others address you by that name.`);
  const peers = rows.filter((r) => !r.self);
  if (!peers.length) lines.push('\nNo other crosstalk sessions are running right now.');
  else {
    lines.push(`\nPeer sessions (${peers.length}):`);
    for (const r of peers) {
      lines.push(`  ${r.name} [${r.id}]  ·  ${HARNESS_LABEL[r.harness] || r.harness}  ·  ${r.status}  ·  started ${ago(r.started)}`);
      lines.push(`      cwd: ${r.cwd || '?'}${r.title ? `  ·  "${r.title}"` : ''}`);
      if (r.note) lines.push(`      note: ${r.note}`);
      if (r.outdated) lines.push(`      ⚠ ${r.outdated}`);
      lines.push(`      delivery: ${r.delivery}`);
    }
  }
  if (unmanaged && unmanaged.length) {
    lines.push(`\nSessions without crosstalk (${unmanaged.length}):`);
    for (const u of unmanaged) lines.push(`  ${u.name}  ·  ${HARNESS_LABEL[u.harness] || u.harness}  ·  ${u.status}${u.cwd ? `  ·  ${u.cwd}` : ''}\n      ${u.note}`);
  }
  return lines.join('\n');
}

/**
 * Send text from one agent to one or more others.
 *   to: a name, "name [id]", "#channel", or several names separated by commas.
 *   replyTo: id of the message being answered (joins its thread, one hop deeper).
 *   expectsReply: 'open' (default) | 'once' | 'none' (receiver is told not to answer).
 *   files: local paths the receiver should read (rendered as an <attachments> block).
 *   notifyWhenIdle: also get one <crosstalk-event> when each recipient next goes idle.
 * Returns { ok, msgId, threadId, hop, results: [{ target, ok, delivered, how, error }] }
 * plus, for a single recipient, that recipient's fields at the top level.
 */
export async function sendMessage({ from, to, text, waitSeconds = 10, allowKeystrokes = false,
  replyTo = null, expectsReply = 'open', files = [], notifyWhenIdle = false, priority = null }) {
  if (priority && !['wake', 'quiet'].includes(priority)) return { ok: false, error: 'priority must be "wake" or "quiet".' };
  if (!text || !String(text).trim()) return { ok: false, error: 'Message is empty.' };
  if (String(text).length > MAX_MESSAGE) return { ok: false, error: `Message too long (${text.length} chars, max ${MAX_MESSAGE}). Attach it as a file instead.` };
  if (!['open', 'once', 'none'].includes(expectsReply)) return { ok: false, error: 'expects_reply must be "open", "once" or "none".' };

  if (replyTo && !MSG_ID.test(String(replyTo))) return { ok: false, error: `reply_to must be a message id like "msg-…" (got "${String(replyTo).slice(0, 40)}").` };
  const id = newId('msg');
  const { thread, hop } = threadFor(id, replyTo);
  if (hop >= MAX_HOPS) {
    return { ok: false, error: `This thread is ${hop} replies deep (limit ${MAX_HOPS}), which usually means two agents are looping. Start a new message without reply_to if the conversation really needs to continue, or check with your user.` };
  }
  const attached = [];
  for (const f of files || []) {
    const p = path.resolve(from.cwd || process.cwd(), String(f));
    let st;
    try { st = fs.statSync(p); } catch { return { ok: false, error: `Attachment not found: ${p}` }; }
    if (!st.isFile()) return { ok: false, error: `Attachment is not a file: ${p}` };
    attached.push({ path: p, size: st.size });
  }
  const msg = { id, ts: Date.now(), from: { id: from.id, name: from.name, harness: from.harness }, text: String(text),
    thread, hop, replyTo: replyTo || null, expectsReply, files: attached };

  let pidTarget = String(to).match(/^pid:(\d+)$/);
  if (pidTarget) {
    const proc = harnessProcesses().find((p) => p.pid === Number(pidTarget[1]));
    if (proc && proc.harness === 'codex' && proc.role === 'tui' && doorbellEnabled()) {
      // A Codex window with no thread yet: give it a provisional identity and
      // let deliverTo ring its doorbell. Only a constant line plus a token is
      // typed, never message content, so the keystroke switch isn't needed.
      const prov = register({ id: makeId('codex', `tui${proc.pid}`), harness: 'codex', sessionId: `tui${proc.pid}`,
        pid: proc.pid, provisional: true, status: 'idle', name: `codex-window-${proc.pid}` });
      to = prov.id;
      pidTarget = null;
    }
  }
  if (pidTarget) {
    // Typing into a console is a power the USER grants, not the agent: it must
    // be switched on in the environment, and only ever aims at a coding-agent
    // harness window (never an arbitrary shell).
    if (process.env.CROSSTALK_ALLOW_KEYSTROKES !== '1') {
      return { ok: false, error: `${to} has no crosstalk receiver. Typing into console windows is off; your user can enable it by setting CROSSTALK_ALLOW_KEYSTROKES=1.` };
    }
    if (!allowKeystrokes) return { ok: false, error: `${to} has no crosstalk receiver. Re-send with allow_keystrokes=true to type the message into its console window (it appears as if your user typed it).` };
    if (!harnessProcesses().some((p) => p.pid === Number(pidTarget[1]))) return { ok: false, error: `pid ${pidTarget[1]} is not a running coding-agent harness.` };
    await typeIntoConsole(Number(pidTarget[1]), render(msg));
    log('sent-keystrokes', from.name, to, msg.id);
    return { ok: true, delivered: true, how: 'typed into the console window', target: to, msgId: id, threadId: thread };
  }

  // Work out the recipients.
  let targets = [];
  const t = String(to || '').trim();
  if (t.startsWith('#')) {
    let room;
    try { room = normalizeChannel(t); } catch (e) { return { ok: false, error: e.message }; }
    joinChannel(room, from.id); // posting to a room makes you a member
    const live = new Map(liveAgents().map((a) => [a.id, a]));
    targets = channelMembers(room).filter((mid) => mid !== from.id && live.has(mid)).map((mid) => live.get(mid));
    msg.channel = room;
    msg.to = room;
    appendHistory(room, msg);
    if (!targets.length) {
      recordMessage(msg);
      return { ok: true, msgId: id, threadId: thread, hop, results: [], note: `Posted to ${room}, which has no other live members yet; it is in the room's history.` };
    }
  } else {
    for (const one of t.split(',').map((s) => s.trim()).filter(Boolean)) {
      const r = resolve(one, { excludeId: from.id });
      if (r.error) return { ok: false, error: r.error };
      if (!targets.some((x) => x.id === r.agent.id)) targets.push(r.agent);
    }
    if (!targets.length) return { ok: false, error: 'No recipient given.' };
    msg.to = targets.map((x) => x.name);
  }
  recordMessage(msg);

  const results = await Promise.all(targets.map(async (target) => {
    if (rateLimited(from.id, target.id)) return { ok: false, target: target.name, error: `Too many messages to ${target.name} in the last 10 minutes. Batch them into one message or wait.` };
    if (notifyWhenIdle) addWatcher(target.id, from, 'idle');
    const copy = { ...msg, priority: priorityFor(target, msg, priority) };
    try { return await deliverTo(target, copy, waitSeconds); } catch (e) { return { ok: false, target: target.name, error: e.message }; }
  }));
  const out = { ok: results.some((r) => r.ok), msgId: id, threadId: thread, hop, results };
  if (results.length === 1 && !msg.channel) Object.assign(out, results[0]);
  if (!out.ok && !out.error) out.error = results.map((r) => r.error).filter(Boolean).join('; ');
  return out;
}

/**
 * wake: start a turn in an idle session (the default for direct messages).
 * quiet: never wake anyone; ride along with the session's next natural turn.
 * Defaults: FYIs (expects_reply="none") and room posts are quiet, unless a room
 * post @mentions the recipient. An explicit priority always wins.
 */
export function priorityFor(target, msg, explicit) {
  if (explicit) return explicit;
  if (msg.channel) {
    const names = [target.name, target.name.split('@')[0]].map((n) => n.toLowerCase());
    const text = msg.text.toLowerCase();
    return names.some((n) => text.includes(`@${n}`)) ? 'wake' : 'quiet';
  }
  return msg.expectsReply === 'none' ? 'quiet' : 'wake';
}

const QUIET_HOW = {
  claude: 'quiet: delivered when that session is next busy (between its tool calls)',
  antigravity: 'quiet: delivered at its next turn (PreInvocation hook)',
  opencode: 'quiet: delivered when that session is next busy',
  codex: 'quiet: added to its next prompt (UserPromptSubmit hook)',
};

/** Queue one message for one target and push it through that harness's delivery path. */
async function deliverTo(target, msg, waitSeconds) {
  enqueue(target.id, msg);
  log('queued', msg.id, `${msg.from.name} -> ${target.name}`, msg.priority === 'quiet' ? '(quiet)' : '');
  if (msg.priority === 'quiet') {
    // Nothing is pushed: the receiver picks it up at a natural turn boundary.
    return { ok: true, delivered: false, quiet: true, how: QUIET_HOW[target.harness] || 'quiet: waits in its inbox', target: target.name };
  }
  // A provisional identity can be adopted by the real session between resolve
  // and enqueue; follow it so the message isn't stranded in the old inbox.
  if (target.provisional && !getAgent(target.id)) {
    const real = liveAgents().find((a) => !a.provisional && a.harness === target.harness && a.pid === target.pid);
    if (real) { moveAgentState(target.id, real.id); target = real; }
  }
  const state = () => {
    const r = receipt(msg.id, target.id);
    return r && r.state === 'moved' && r.movedTo ? receipt(msg.id, r.movedTo)?.state : r?.state;
  };
  const waitFor = async (ms, done) => {
    const until = Date.now() + ms;
    while (Date.now() < until && !done(state())) await new Promise((res) => setTimeout(res, 250));
    return state();
  };
  const delivered = (s) => s === 'delivered';
  const taken = (s) => s === 'delivered' || s === 'leased' || s === 'dead';

  if (target.harness === 'codex' && target.provisional) {
    // A Codex window with no thread yet: ring its doorbell. Its UserPromptSubmit
    // hook sees the token, adopts this mail for the new thread, and the Stop hook
    // or the pump in Codex's crosstalk server hands it over.
    let s = await waitFor(1500, taken);
    const fresh = getAgent(target.id);
    if (!taken(s) && fresh && !(fresh.doorbellAt && Date.now() - fresh.doorbellAt < 60000) && doorbellEnabled()) {
      register({ id: fresh.id, harness: fresh.harness, sessionId: fresh.sessionId, doorbellAt: Date.now() });
      try {
        await typeIntoConsole(fresh.pid, `${DOORBELL} [${fresh.id.split('-').pop()}]`);
        log('doorbell', fresh.name, `pid=${fresh.pid}`, msg.id);
      } catch (e) { log('doorbell failed', fresh.name, e.message); }
    }
    s = await waitFor(Math.max(10, Math.min(60, waitSeconds)) * 1000, delivered);
    return delivered(s)
      ? { ok: true, delivered: true, how: 'doorbell rang the Codex window; delivered by its hooks', target: target.name }
      : { ok: true, delivered: false, how: 'doorbell rang the Codex window; waiting for its turn to finish', target: target.name };
  }

  if (target.harness === 'codex') {
    // A thread sitting in read_messages takes it within a poll; otherwise hand
    // it to Codex's own queue (or let the resident pump do it).
    if (delivered(await waitFor(2500, taken))) return { ok: true, delivered: true, how: 'picked up by the Codex thread (read_messages)', target: target.name };
    const err = await deliverAll(target, (m) => sendToCodex(target.sessionId, render(m)), 'codex-queue');
    if (err) return { ok: false, error: `Codex rejected the message: ${err.message} (will retry)`, target: target.name };
    const s = await waitFor(1000, taken);
    return delivered(s)
      ? { ok: true, delivered: true, how: 'queued into the Codex thread (codex queue)', target: target.name }
      : { ok: true, delivered: false, how: `in flight (${s || 'queued'})`, target: target.name };
  }

  const creds = target.harness === 'antigravity' ? agyCreds(target) : null;
  if (creds) {
    // The agy session attached its local agentapi endpoint: deliver now.
    const err = await deliverAll(target,
      (m) => sendToAntigravity(target.sessionId, render(m), `crosstalk: message from ${m.from.name}`, creds), 'agentapi');
    if (err) {
      // Stale endpoint (agy restarted?): forget the credentials and let the
      // hooks deliver at the next turn, which also asks the agent to re-attach.
      deleteSecret(target.id);
      register({ harness: target.harness, sessionId: target.sessionId, attachAskedPid: null, receiver: { kind: 'agy-hooks', pid: null } });
      return { ok: true, delivered: false, how: `agentapi failed (${err.message}); it will arrive at its next turn via hooks`, target: target.name };
    }
    return { ok: true, delivered: true, how: 'instant (Antigravity agentapi)', target: target.name };
  }

  if (target.harness === 'antigravity' && canRingDoorbell(target)) {
    // An idle agy session with no push path only reads its inbox when a turn
    // starts. Ring its doorbell: type one fixed line into its window so a turn
    // starts; the PreInvocation hook then injects the real message (and asks
    // the agent to attach for instant delivery next time).
    let s = await waitFor(1500, taken); // a hook already running may take it first
    // Decide on fresh state (the snapshot may be stale, or the provisional
    // identity may have been adopted meanwhile), and record the ring BEFORE
    // typing so two concurrent senders can't both ring.
    const fresh = getAgent(target.id);
    let rang = false;
    if (!taken(s) && fresh && canRingDoorbell(fresh) && !(fresh.doorbellAt && Date.now() - fresh.doorbellAt < 60000)) {
      register({ harness: fresh.harness, sessionId: fresh.sessionId, doorbellAt: Date.now() });
      rang = true;
      try {
        await typeIntoConsole(fresh.pid, DOORBELL);
        log('doorbell', fresh.name, `pid=${fresh.pid}`, msg.id);
      } catch (e) { log('doorbell failed', fresh.name, e.message); }
    }
    if (!rang && !taken(s)) return { ok: true, delivered: false, how: 'queued; it arrives at its next turn (hooks)', target: target.name };
    s = await waitFor(Math.max(5, Math.min(60, waitSeconds)) * 1000, delivered);
    return delivered(s)
      ? { ok: true, delivered: true, how: 'doorbell rang its window; delivered by the PreInvocation hook', target: target.name }
      : { ok: true, delivered: false, how: 'doorbell rang its window; waiting for its turn to start', target: target.name };
  }

  const reach = reachability(target);
  const s = reach.push ? await waitFor(Math.max(0, Math.min(60, waitSeconds)) * 1000, delivered) : state();
  if (delivered(s)) return { ok: true, delivered: true, how: reach.how, target: target.name };
  return { ok: true, delivered: false, how: s === 'retry' ? `delivery failed once, retrying (${reach.how})` : reach.how, target: target.name, queuedFor: pending(target.id).length };
}

/**
 * Push whatever is waiting for a Codex or attached-Antigravity session through
 * its direct path. Used by the resident pump in that harness's MCP server.
 */
export async function pushPending(a, { minAgeMs = 0 } = {}) {
  if (a.harness === 'codex') {
    return deliverAll(a, (m) => sendToCodex(a.sessionId, render(m)), 'codex-queue', { minAgeMs });
  }
  if (a.harness === 'antigravity') {
    const creds = agyCreds(a);
    if (!creds) return null;
    const err = await deliverAll(a, (m) => sendToAntigravity(a.sessionId, render(m), `crosstalk: message from ${m.from.name}`, creds), 'agentapi', { minAgeMs });
    if (err) {
      deleteSecret(a.id);
      register({ harness: a.harness, sessionId: a.sessionId, attachAskedPid: null, receiver: { kind: 'agy-hooks', pid: null } });
    }
    return err;
  }
  return null;
}

/** agentapi credentials for an attached agy session (secrets/, or legacy receiver fields). */
export function agyCreds(a) {
  if (!a.receiver || a.receiver.kind !== 'agy-agentapi' || !isAlive(a.receiver.pid)) return null;
  const s = readSecret(a.id) || (a.receiver.ls ? a.receiver : null);
  return s && s.ls && s.csrf ? { ls: s.ls, csrf: s.csrf, exe: s.exe || null } : null;
}

/**
 * One-shot notification when another session goes idle (finishes its turn) or
 * exits. If it is already idle there is nothing to wait for, so say so.
 */
export function watchAgent({ self, target, on = 'idle' }) {
  if (!['idle', 'exit'].includes(on)) return { ok: false, error: 'on must be "idle" or "exit".' };
  const r = resolve(target, { excludeId: self.id });
  if (r.error) return { ok: false, error: r.error };
  const a = r.agent;
  const status = a.harness === 'claude' ? claudeStatus(a) : a.status;
  if (on === 'idle' && status === 'idle') return { ok: true, already: 'idle', target: a.name };
  return { ok: true, watcherId: addWatcher(a.id, self, on), target: a.name };
}

/** The `channel` tool: join / leave / list / history. */
export function channelAction({ self, action, name, limit = 20 }) {
  const live = new Map(liveAgents().map((a) => [a.id, a]));
  const who = (ids) => ids.map((id) => live.get(id)?.name).filter(Boolean);
  if (action === 'list') {
    const rooms = listChannels();
    if (!rooms.length) return 'No channels yet. Create one by joining it or by sending to "#name".';
    return rooms.map((c) => {
      const members = who(c.members);
      return `${c.name}  ·  ${members.length} live member(s)${members.length ? `: ${members.join(', ')}` : ''}${c.members.includes(self.id) ? '  ·  you are a member' : ''}`;
    }).join('\n');
  }
  if (!name) throw new Error(`channel ${action} needs a name`);
  const room = normalizeChannel(name);
  if (action === 'join') {
    const c = joinChannel(room, self.id);
    return `Joined ${room}. Live members: ${who(c.members).join(', ') || 'just you'}. Send to "${room}" to reach all of them.`;
  }
  if (action === 'leave') { leaveChannel(room, self.id); return `Left ${room}.`; }
  if (action === 'history') {
    const msgs = channelHistory(room, Math.max(1, Math.min(200, Number(limit) || 20)));
    if (!msgs.length) return `${room} has no history yet.`;
    return msgs.map((m) => `[${new Date(m.ts).toISOString()}] ${m.from.name} (id ${m.id}): ${m.text.length > 600 ? `${m.text.slice(0, 600)}…` : m.text}`).join('\n\n');
  }
  throw new Error('action must be join, leave, list or history');
}

/** Drain this agent's inbox, optionally waiting for the first message. */
export async function readMessages(selfId, { waitSeconds = 0 } = {}) {
  const deadline = Date.now() + Math.max(0, Math.min(600, waitSeconds)) * 1000;
  for (;;) {
    const msgs = claim(selfId);
    for (const m of msgs) markDelivered(selfId, m, 'read_messages');
    if (msgs.length || Date.now() >= deadline) return msgs;
    await new Promise((res) => setTimeout(res, 500));
  }
}
