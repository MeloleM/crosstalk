// list_agents / send_message / read_messages / watch_agent / channels, shared by
// the MCP server and the CLI.
import fs from 'node:fs';
import path from 'node:path';
import { addNotice, dropNotice, enqueue, claim, requeueBatch, pending, newId, log, receipt, markDelivered, readSecret, deleteSecret } from './store.js';
import { liveAgents, resolve, register, getAgent, moveAgentState, makeId, forget } from './registry.js';
import { threadFor, recordMessage, addWatcher, MAX_HOPS } from './threads.js';
import { normalizeChannel, joinChannel, leaveChannel, channelMembers, listChannels, appendHistory, channelHistory } from './channels.js';
import { harnessProcesses, isAlive, processName, commandLineOf } from './proc.js';
import { render, noticeLine, noticeFull, typeIntoConsole } from './deliver.js';
import { doorbellEnabled, ringWindow } from './window.js';
import { ADAPTERS, adapterFor, harnessLabel } from './adapters/index.js';
import { installedVersion, compareVersions } from './version.js';

const MAX_MESSAGE = 200_000;
const MSG_ID = /^(msg|evt)-[a-z0-9]{6,12}-[a-f0-9]{6,32}$/;

/** Everything an adapter may consult about the world (adapters do no other I/O of their own). */
/**
 * Can this process hand the message to the session directly? Adapters with a
 * sender-side deliver() say so via canDeliver(); without it, 'any-process' wake
 * capability means yes.
 */
function directPath(ad, a, ctx) {
  if (!ad || !ad.deliver) return false;
  return ad.canDeliver ? ad.canDeliver(a, ctx) : ad.capabilities?.wake === 'any-process';
}

function adapterCtx() {
  return { isAlive, readSecret, processName, render, doorbellEnabled: doorbellEnabled(),
    /** Leave a one-line "message arrived" notice that the session's own hook shows the user. */
    notice: (agentId, msg) => addNotice(agentId, noticeFull(msg)),
    dropNotice };
}
/** What an adapter may change when a delivery fails (see onDeliverError). */
const adapterApi = { register, deleteSecret, log };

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

// Adapters pass a batch as one command-line argument, and Windows caps a whole
// command line at 32k characters (quotes count double once escaped).
const MAX_BATCH_CHARS = 16000;

/** How many of these messages fit in one push (always at least one). */
function batchSize(msgs, toText) {
  let total = 0;
  let n = 0;
  for (const m of msgs) {
    total += toText(m).length + 2;
    if (n && total > MAX_BATCH_CHARS) break;
    n++;
  }
  return n;
}

/**
 * Claim the wake mail waiting for target, plus any quiet mail (it rides along),
 * and hand it over in the order it was sent: one push, so one turn. If a push
 * fails, its first message is requeued (counting the attempt) and the rest go
 * back unchanged, so nothing claimed is ever dropped.
 */
async function deliverAll(target, ad, ctx, claimOpts = {}) {
  let rest = claim(target.id, { includeQuiet: 'ride', ...claimOpts });
  while (rest.length) {
    const batch = rest.slice(0, batchSize(rest, ctx.render));
    try {
      const done = await ad.deliver(target, batch, ctx);
      const how = (done && done.via) || target.harness;
      for (const m of batch) markDelivered(target.id, m, how);
      log('delivered', batch.map((m) => m.id).join(','), '->', target.name, `via ${how}`);
    } catch (e) {
      requeueBatch(target.id, batch[0], rest.slice(1), e);
      return e;
    }
    rest = rest.slice(batch.length);
  }
  return null;
}

/** How a message reaches an agent right now, in words (asks its harness's adapter). */
export function reachability(a) {
  const ad = adapterFor(a.harness);
  return ad ? ad.reachability(a, adapterCtx()) : { push: false, how: 'inbox only (read_messages)' };
}

/** Busy/idle, from the harness itself when its adapter can tell, else from hooks/plugin events. */
/** The model a session is running, as its harness records it (null if unknown). */
export function modelOf(a) {
  const ad = adapterFor(a.harness);
  try { return (ad && ad.model ? ad.model(a) : a.model) || null; } catch { return a.model || null; }
}

function statusOf(a) {
  const ad = adapterFor(a.harness);
  return (ad && ad.status ? ad.status(a) : a.status) || a.status;
}

/** A session whose long-running crosstalk code is older than what's installed. */
function outdatedNote(a) {
  const installed = installedVersion();
  if (!a.runtimeVersion) return `running a crosstalk older than 0.6.1 (installed ${installed}); restart that session to update`;
  return compareVersions(a.runtimeVersion, installed) < 0
    ? `running crosstalk ${a.runtimeVersion} (installed ${installed}); restart that session to update` : null;
}

function ago(ts) {
  if (!ts) return '?';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3600)}h ago`;
}

const JUST_ACTIVE_MS = 60e3; // younger than the host's answer may be (it is cached)
const RETIRE_AFTER_MS = 10 * 60e3;

/**
 * The live sessions that can be addressed. Harnesses whose sessions register
 * under a shared background host (Codex's app-server daemon) keep closed
 * windows' threads looking alive, because the host outlives the windows.
 * - If the adapter can ask the host which sessions are live (liveSessions(),
 *   Codex: thread/loaded/list), a thread it doesn't list is a leftover: not
 *   addressable, and retired for good (freeing its name) after 10 idle
 *   minutes. A thread active in the last minute always counts as live.
 * - If it can't, fall back to pairing threads with open windows (the most
 *   recently active N for N windows). That is a guess, so it only hides, never
 *   retires, and hides nothing whose host the process scan did not see.
 */
export function addressableAgents() {
  const all = liveAgents();
  const leftover = new Set();
  let procs = null;
  for (const ad of ADAPTERS.filter((x) => x.sharedHost)) {
    const threads = all.filter((a) => a.harness === ad.id && !a.provisional);
    if (!threads.length) continue;
    const idle = (a) => Date.now() - (a.lastActiveAt || a.updatedAt || 0);
    let live = ad.liveSessions ? ad.liveSessions() : null;
    if (live) {
      // A closed window's thread stays loaded for a few minutes. When the host
      // gives recency (a Map of id -> details), N open windows mean the N most
      // recently active window threads; subagent threads are never a window's.
      if (live instanceof Map) {
        const recency = (d) => Math.max(Number(d.recencyAt) || 0, Number(d.updatedAt) || 0, Number(d.createdAt) || 0);
        const own = [...live].filter(([, d]) => !d.parentThreadId && !d.ephemeral).sort((x, y) => recency(y[1]) - recency(x[1]));
        procs = procs || harnessProcesses();
        const windows = procs.filter((p) => p.harness === ad.id && p.role === 'tui').length;
        live = new Set((windows > 0 && own.length > windows ? own.slice(0, windows) : own).map(([id]) => id));
      }
      for (const a of threads) {
        if (live.has(a.sessionId) || idle(a) < JUST_ACTIVE_MS) continue;
        leftover.add(a.id);
        if (idle(a) > RETIRE_AFTER_MS) {
          log('retired leftover thread', a.id, a.name, `idle ${Math.round(idle(a) / 60e3)}m, not loaded by its host`);
          forget(a.id);
        }
      }
      continue;
    }
    procs = procs || harnessProcesses();
    const windows = procs.filter((p) => p.harness === ad.id && p.role === 'tui').length;
    const ranked = threads.sort((a, b) => idle(a) - idle(b));
    for (const a of ranked.slice(windows)) {
      if (procs.some((p) => p.pid === a.pid && p.harness === ad.id)) leftover.add(a.id);
    }
  }
  // Harnesses whose window shows one conversation at a time (Antigravity): a
  // process that registered several (after /new, or a sub-conversation the agent
  // started for research) has only one current conversation, the most recently
  // active. The others can't be reached in that window: hide them, and retire
  // them once idle for a while.
  for (const ad of ADAPTERS.filter((x) => x.oneSessionPerProcess)) {
    const byPid = new Map();
    for (const a of all) {
      if (a.harness !== ad.id || a.provisional) continue;
      byPid.set(a.pid, [...(byPid.get(a.pid) || []), a]);
    }
    for (const [pid, group] of byPid) {
      if (group.length < 2) continue;
      if (typeof ad.oneSessionPerProcess === 'function' && !ad.oneSessionPerProcess(processName(pid))) continue;
      const lastActive = (a) => a.lastActiveAt || a.updatedAt || 0;
      group.sort((x, y) => lastActive(y) - lastActive(x));
      for (const a of group.slice(1)) {
        leftover.add(a.id);
        const idleFor = Date.now() - lastActive(a);
        if (idleFor > STALE_CONVERSATION_MS) {
          log('retired old conversation', a.id, a.name, `idle ${Math.round(idleFor / 60e3)}m, its window shows ${group[0].name}`);
          forget(a.id);
        }
      }
    }
  }
  // A session the harness knows has no window open (OpenCode 2's shared server
  // keeps folders loaded after their last window closes): nobody would see a
  // message run there, so it isn't addressable. Unknown (null) counts as open.
  const ctx = adapterCtx();
  for (const ad of ADAPTERS.filter((x) => x.hasWindow)) {
    for (const a of all) if (a.harness === ad.id && ad.hasWindow(a, ctx) === false) leftover.add(a.id);
  }
  return all.filter((a) => !leftover.has(a.id));
}
const STALE_CONVERSATION_MS = 30 * 60e3;

/**
 * Same harness and same host. OpenCode 2's shared server hosts every open folder
 * in one process, so there the folder (opencodeLocation) is part of the host.
 */
function sameHost(a, b) {
  return a.harness === b.harness && a.pid === b.pid && (a.opencodeLocation ?? null) === (b.opencodeLocation ?? null);
}

/**
 * The sessions list_agents shows: the addressable ones, minus a provisional
 * identity (registered before a hook told us the real session id) once the real
 * one exists for the same host process. The provisional stays addressable in
 * that window; mail to it follows the adoption.
 */
export function visibleAgents() {
  const agents = addressableAgents();
  return agents.filter((a) => !a.provisional || !agents.some((b) => !b.provisional && sameHost(a, b)));
}

export function listAgents({ self, includeUnmanaged = false } = {}) {
  const agents = visibleAgents().filter((a) => a.harness !== 'cli');
  const rows = agents.map((a) => ({
    name: a.name,
    id: a.id,
    harness: a.harness,
    cwd: a.cwd,
    status: statusOf(a) || 'unknown',
    model: modelOf(a),
    started: a.startedAt,
    title: a.title,
    self: self && a.id === self.id,
    delivery: reachability(a).how,
    note: a.note,
    outdated: a.harness === 'cli' ? null : outdatedNote(a),
    waiting: pending(a.id).length,
  }));
  const unmanaged = [];
  if (includeUnmanaged) {
    const knownPids = new Set(agents.map((a) => a.pid));
    // Harnesses that can list their own running sessions (Claude Code) do so...
    for (const ad of ADAPTERS.filter((x) => x.discover)) {
      for (const u of ad.discover(agents)) {
        unmanaged.push({ address: null, ...u, harness: ad.id });
        if (u.pid) knownPids.add(u.pid);
      }
    }
    // ...the rest are found by process scan.
    const procs = harnessProcesses();
    const paired = Object.fromEntries(ADAPTERS.filter((x) => x.sharedHost)
      .map((x) => [x.id, agents.filter((a) => a.harness === x.id && !a.provisional).length]));
    for (const p of procs) {
      const ad = adapterFor(p.harness);
      if (ad && ad.discover) continue;
      if (p.role === 'tui' && paired[p.harness] > 0) { paired[p.harness]--; continue; } // its thread is listed
      if (knownPids.has(p.pid)) continue;
      if (procs.some((q) => q.pid === p.ppid && q.harness === p.harness)) continue; // helper of the same harness
      if (p.role === 'daemon') continue; // background server, not a session window
      unmanaged.push({ name: `pid:${p.pid}`, harness: p.harness, status: 'unknown', address: `pid:${p.pid}`,
        note: (ad && ad.unmanagedNote) || 'crosstalk not loaded; reachable only by typing into its console (send_message with allow_keystrokes, if your user set CROSSTALK_ALLOW_KEYSTROKES=1)' });
    }
  }
  return { rows, unmanaged };
}

export function formatList({ rows, unmanaged }, self) {
  const lines = [];
  if (self) lines.push(`You are ${self.name} [${self.id}] (${harnessLabel(self.harness)}${modelOf(self) ? `, ${modelOf(self)}` : ''}). Others address you by that name.`);
  const peers = rows.filter((r) => !r.self);
  if (!peers.length) lines.push('\nNo other crosstalk sessions are running right now.');
  else {
    lines.push(`\nPeer sessions (${peers.length}):`);
    for (const r of peers) {
      lines.push(`  ${r.name} [${r.id}]  ·  ${harnessLabel(r.harness)}${r.model ? ` (${r.model})` : ''}  ·  ${r.status}  ·  started ${ago(r.started)}`);
      lines.push(`      cwd: ${r.cwd || '?'}${r.title ? `  ·  "${r.title}"` : ''}`);
      if (r.note) lines.push(`      note: ${r.note}`);
      if (r.outdated) lines.push(`      ⚠ ${r.outdated}`);
      if (r.waiting) lines.push(`      ${r.waiting} message${r.waiting === 1 ? '' : 's'} waiting, not read yet${r.status === 'idle' ? ' (it is idle: quiet mail waits for its next turn)' : ''}`);
      lines.push(`      delivery: ${r.delivery}`);
    }
  }
  if (unmanaged && unmanaged.length) {
    lines.push(`\nSessions without crosstalk (${unmanaged.length}):`);
    for (const u of unmanaged) lines.push(`  ${u.name}  ·  ${harnessLabel(u.harness)}${u.model ? ` (${u.model})` : ''}  ·  ${u.status}${u.cwd ? `  ·  ${u.cwd}` : ''}\n      ${u.note}`);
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
    const ad = proc && adapterFor(proc.harness);
    if (proc && proc.role === 'tui' && ad && ad.windowProvisional && doorbellEnabled()) {
      // A window with no session yet (a fresh Codex window): give it a
      // provisional identity and let deliverTo ring its doorbell. Only a fixed
      // line plus a token is typed, never message content, so the user's
      // keystroke switch isn't needed.
      const fields = ad.windowProvisional(proc);
      const prov = register({ id: makeId(proc.harness, fields.sessionId), harness: proc.harness, ...fields });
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
    const live = new Map(addressableAgents().map((a) => [a.id, a]));
    targets = channelMembers(room).filter((mid) => mid !== from.id && live.has(mid)).map((mid) => live.get(mid));
    msg.channel = room;
    msg.to = room;
    appendHistory(room, msg);
    if (!targets.length) {
      recordMessage(msg);
      return { ok: true, msgId: id, threadId: thread, hop, results: [], note: `Posted to ${room}, which has no other live members yet; it is in the room's history.` };
    }
  } else {
    const addressable = addressableAgents(); // never a closed window's leftover thread
    for (const one of t.split(',').map((s) => s.trim()).filter(Boolean)) {
      const r = resolve(one, { excludeId: from.id, agents: addressable });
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

/** Queue one message for one target and push it through that harness's delivery path. */
async function deliverTo(target, msg, waitSeconds) {
  enqueue(target.id, msg);
  log('queued', msg.id, `${msg.from.name} -> ${target.name}`, msg.priority === 'quiet' ? '(quiet)' : '');
  if (msg.priority === 'quiet') {
    // Nothing is pushed: the receiver picks it up at a natural turn boundary.
    // Say so plainly when nothing will pick it up soon: a quiet message to an
    // idle session waits until that session's next turn, however long that is.
    const quietHow = adapterFor(target.harness)?.quietHow || 'queued (quiet): it reads this during its next turn';
    const how = statusOf(target) === 'idle'
      ? `queued (quiet), NOT read yet: ${target.name} is idle, so it sees this only when its next turn starts (your next normal message to it brings this along, in order). If it should act on it now, send it again with priority="wake".`
      : quietHow;
    return { ok: true, delivered: false, quiet: true, how, target: target.name };
  }
  // A provisional identity can be adopted by the real session between resolve
  // and enqueue; follow it so the message isn't stranded in the old inbox.
  if (target.provisional && !getAgent(target.id)) {
    const real = liveAgents().find((a) => !a.provisional && sameHost(a, target));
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

  const ad = adapterFor(target.harness);
  const ctx = adapterCtx();

  // 1. A direct path from this process (Codex: codex queue; Antigravity once
  //    attached: agentapi). A reader already waiting gets a moment first.
  if (directPath(ad, target, ctx)) {
    if (ad.preDeliverWaitMs && delivered(await waitFor(ad.preDeliverWaitMs, taken))) {
      return { ok: true, delivered: true, how: 'picked up by the session itself (read_messages)', target: target.name };
    }
    const how = ad.reachability(target, ctx).how;
    const err = await deliverAll(target, ad, ctx);
    if (err) return { target: target.name, delivered: false, ...((ad.onDeliverError && ad.onDeliverError(target, err, adapterApi)) || { ok: false, error: err.message }) };
    const s = await waitFor(1000, taken);
    return delivered(s)
      ? { ok: true, delivered: true, how, target: target.name }
      : { ok: true, delivered: false, how: `in flight (${s || 'queued'})`, target: target.name };
  }

  // 2. A doorbell: the session only reads its inbox when a turn starts, so type
  //    one fixed line into its window to start one; its hook delivers the mail.
  if (ad && ad.doorbellFor && ad.doorbellFor(target, ctx)) {
    let s = await waitFor(1500, taken); // a hook already running may take it first
    const ring = taken(s) ? null : await ringDoorbell(target.id);
    if (!ring?.ok && !taken(s)) return { ok: true, delivered: false, how: `queued; it arrives at its next turn (hooks)${ring?.why ? `. Its window was not woken: ${ring.why}` : ''}`, target: target.name };
    s = await waitFor(Math.max(10, Math.min(60, waitSeconds)) * 1000, delivered);
    return delivered(s)
      ? { ok: true, delivered: true, how: 'doorbell rang its window; delivered by its hooks', target: target.name }
      : { ok: true, delivered: false, how: 'doorbell rang its window; waiting for its turn', target: target.name };
  }

  // 3. A receiver inside the session (Claude's MCP server, the OpenCode plugin,
  //    a sidecar) or the next turn's hooks pick it up.
  const reach = reachability(target);
  const s = reach.push ? await waitFor(Math.max(0, Math.min(60, waitSeconds)) * 1000, delivered) : state();
  if (delivered(s)) return { ok: true, delivered: true, how: reach.how, target: target.name };
  return { ok: true, delivered: false, how: s === 'retry' ? `delivery failed once, retrying (${reach.how})` : reach.how, target: target.name, queuedFor: pending(target.id).length };
}

/**
 * Ring a window's doorbell so its next turn picks up the mail. Decides on fresh
 * state (the caller's may be stale, or a provisional identity may have been
 * adopted meanwhile), and records the ring BEFORE typing so two processes can't
 * both ring. onlyForNewMail: at most one ring per message, so a window that
 * can't be woken now (the user is typing there) isn't typed into again and again.
 * Returns null when there is nothing to ring, else { ok, why? }.
 */
async function ringDoorbell(agentId, { onlyForNewMail = false, minAgeMs = 0 } = {}) {
  const a = getAgent(agentId);
  const bell = a && adapterFor(a.harness)?.doorbellFor?.(a, adapterCtx());
  if (!bell || (a.doorbellAt && Date.now() - a.doorbellAt < 60000)) return null;
  const newest = pending(agentId, { readyOnly: true, quiet: false }).pop();
  if (onlyForNewMail) {
    if (!newest || newest === a.rungFor || Date.now() - (parseInt(newest, 10) || 0) < minAgeMs) return null;
    if (!addressableAgents().some((x) => x.id === agentId)) return null; // not the conversation its window shows
  }
  register({ id: a.id, harness: a.harness, sessionId: a.sessionId, doorbellAt: Date.now(), rungFor: newest || null });
  try {
    const r = await ringWindow(a.pid, bell);
    log(r.ok ? 'doorbell' : 'doorbell not rung', a.name, `pid=${a.pid}`, r.why || '');
    return r;
  } catch (e) {
    log('doorbell failed', a.name, e.message);
    return { ok: false, why: e.message };
  }
}

/**
 * Push whatever is waiting for a session that has a direct path (Codex, or an
 * attached Antigravity session), or ring the window of one that only has a
 * doorbell. Used by the resident pump in that harness's MCP server for watcher
 * events, retries and leftovers.
 */
export async function pushPending(a, { minAgeMs = 0 } = {}) {
  const ad = adapterFor(a.harness);
  const ctx = adapterCtx();
  if (!directPath(ad, a, ctx)) { await ringDoorbell(a.id, { onlyForNewMail: true, minAgeMs }); return null; }
  const err = await deliverAll(a, ad, ctx, { minAgeMs });
  if (err && ad.onDeliverError) ad.onDeliverError(a, err, adapterApi);
  return err;
}

/**
 * One-shot notification when another session goes idle (finishes its turn) or
 * exits. If it is already idle there is nothing to wait for, so say so.
 */
export function watchAgent({ self, target, on = 'idle' }) {
  if (!['idle', 'exit'].includes(on)) return { ok: false, error: 'on must be "idle" or "exit".' };
  const r = resolve(target, { excludeId: self.id, agents: addressableAgents() });
  if (r.error) return { ok: false, error: r.error };
  const a = r.agent;
  const status = statusOf(a);
  if (on === 'idle' && status === 'idle') return { ok: true, already: 'idle', target: a.name };
  return { ok: true, watcherId: addWatcher(a.id, self, on), target: a.name };
}

/** The `channel` tool: join / leave / list / history. */
export function channelAction({ self, action, name, limit = 20 }) {
  const live = new Map(visibleAgents().map((a) => [a.id, a]));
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

/**
 * Does mail reach this session by itself, even after its turn ends? Then there
 * is never a reason to sit waiting for a reply. Not so for a one-shot run
 * (`claude -p`, `codex exec`, `agy -p`), which exits with its turn, nor for a
 * session whose hooks or plugin never reported it.
 */
export function wakesOnMail(a) {
  if (!a || a.provisional) return false;
  const ad = adapterFor(a.harness);
  if (ad?.oneShot?.(a, { commandLineOf })) return false;
  return Boolean(reachability({ ...a, status: 'idle' }).push);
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
