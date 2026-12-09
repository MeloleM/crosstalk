// list_agents / send_message / read_messages, shared by the MCP server and the CLI.
import { enqueue, claim, requeue, pending, wasClaimed, newId, log } from './store.js';
import { liveAgents, resolve, register, HARNESS_LABEL } from './registry.js';
import { claudeSessions } from './identity.js';
import { harnessProcesses, isAlive } from './proc.js';
import { render, sendToCodex, sendToAntigravity, typeIntoConsole } from './deliver.js';

const MAX_MESSAGE = 200_000;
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
async function deliverAll(target, deliverOne, via) {
  const msgs = claim(target.id);
  for (let i = 0; i < msgs.length; i++) {
    try {
      await deliverOne(msgs[i]);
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
      return live ? { push: true, how: 'instant (Claude Code inbox socket)' }
        : { push: false, how: 'queued until crosstalk loads in that session' };
    case 'antigravity':
      if (live && a.receiver.kind === 'agy-agentapi') return { push: true, how: 'instant (Antigravity agentapi)' };
      if (live) return { push: true, how: 'instant (Antigravity sidecar + agentapi)' };
      return { push: false, how: 'at its next turn (hooks); it attaches for instant delivery on that turn' };
    case 'opencode':
      return live ? { push: true, how: 'instant (OpenCode plugin)' } : { push: false, how: 'queued (plugin not running)' };
    case 'codex':
      return { push: true, how: 'instant (codex queue via the app-server daemon)' };
    default:
      return { push: false, how: 'inbox only (read_messages)' };
  }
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
  const agents = all.filter((a) => !a.provisional || !all.some((b) => !b.provisional && b.harness === a.harness && b.pid === a.pid));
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
    for (const p of procs) {
      if (knownPids.has(p.pid) || p.harness === 'claude') continue;
      // skip helper processes whose parent is the same harness (workers, daemons)
      if (procs.some((q) => q.pid === p.ppid && q.harness === p.harness)) continue;
      unmanaged.push({ name: `pid:${p.pid}`, harness: p.harness, status: 'unknown', address: `pid:${p.pid}`,
        note: 'crosstalk not loaded; reachable only by typing into its console (send_message with allow_keystrokes)' });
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
 * Send text from one agent to another. Always lands in the target's inbox
 * first (durable), then either the sender delivers it directly (Codex) or the
 * receiver living inside the target session picks it up.
 */
export async function sendMessage({ from, to, text, waitSeconds = 10, allowKeystrokes = false }) {
  if (!text || !String(text).trim()) return { ok: false, error: 'Message is empty.' };
  if (String(text).length > MAX_MESSAGE) return { ok: false, error: `Message too long (${text.length} chars, max ${MAX_MESSAGE}). Put it in a file and send the path.` };
  const msg = { id: newId('msg'), ts: Date.now(), from: { id: from.id, name: from.name, harness: from.harness }, text: String(text) };

  const pidTarget = String(to).match(/^pid:(\d+)$/);
  if (pidTarget) {
    if (!allowKeystrokes) return { ok: false, error: `${to} has no crosstalk receiver. Re-send with allow_keystrokes=true to type the message into its console window (it appears as if your user typed it).` };
    await typeIntoConsole(Number(pidTarget[1]), render(msg));
    log('sent-keystrokes', from.name, to, msg.id);
    return { ok: true, delivered: true, how: 'typed into the console window', target: to };
  }

  const r = resolve(to, { excludeId: from.id });
  if (r.error) return { ok: false, error: r.error };
  const target = r.agent;
  if (rateLimited(from.id, target.id)) return { ok: false, error: `Too many messages to ${target.name} in the last 10 minutes. Batch them into one message or wait.` };

  const file = enqueue(target.id, msg);
  log('queued', msg.id, `${from.name} -> ${target.name}`);

  if (target.harness === 'codex') {
    // If the thread is sitting in read_messages it claims the file within a
    // poll; otherwise hand the message to Codex's own queue.
    const until = Date.now() + 2500;
    while (Date.now() < until && !wasClaimed(file)) await new Promise((res) => setTimeout(res, 250));
    if (wasClaimed(file)) return { ok: true, delivered: true, how: 'picked up by the Codex thread (read_messages)', target: target.name };
    const err = await deliverAll(target, (m) => sendToCodex(target.sessionId, render(m)), 'codex queue');
    if (err) return { ok: false, error: `Codex rejected the message: ${err.message}`, target: target.name };
    return { ok: true, delivered: true, how: 'queued into the Codex thread (codex queue)', target: target.name };
  }

  if (target.harness === 'antigravity' && target.receiver?.kind === 'agy-agentapi' && isAlive(target.receiver.pid)) {
    // The agy session attached its local agentapi endpoint: deliver now.
    const err = await deliverAll(target,
      (m) => sendToAntigravity(target.sessionId, render(m), `crosstalk: message from ${m.from.name}`, target.receiver), 'agentapi');
    if (err) {
      // Stale endpoint (agy restarted?): forget the credentials and let the
      // hooks deliver at the next turn, which also asks the agent to re-attach.
      register({ harness: target.harness, sessionId: target.sessionId, attachAskedPid: null,
        receiver: { kind: 'agy-hooks', pid: null, ls: null, csrf: null, exe: null } });
      return { ok: true, delivered: false, how: `agentapi failed (${err.message}); will arrive at its next turn via hooks`, target: target.name };
    }
    return { ok: true, delivered: true, how: 'instant (Antigravity agentapi)', target: target.name };
  }

  const reach = reachability(target);
  const deadline = Date.now() + Math.max(0, Math.min(60, waitSeconds)) * 1000;
  while (reach.push && Date.now() < deadline && !wasClaimed(file)) await new Promise((res) => setTimeout(res, 250));
  if (wasClaimed(file)) return { ok: true, delivered: true, how: reach.how, target: target.name };
  return { ok: true, delivered: false, how: reach.how, target: target.name, queuedFor: pending(target.id).length };
}

/** Drain this agent's inbox, optionally waiting for the first message. */
export async function readMessages(selfId, { waitSeconds = 0 } = {}) {
  const deadline = Date.now() + Math.max(0, Math.min(600, waitSeconds)) * 1000;
  for (;;) {
    const msgs = claim(selfId);
    if (msgs.length || Date.now() >= deadline) return msgs;
    await new Promise((res) => setTimeout(res, 500));
  }
}
