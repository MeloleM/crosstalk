// OpenCode plugin: registers OpenCode's sessions and injects incoming messages.
// One module for both plugin APIs:
//   - OpenCode 1.x: `CrosstalkPlugin` (what older 1.x calls) or the default
//     export's server() (the object entry point 1.18.29+ calls instead). It runs
//     inside the OpenCode process and prompts with the in-process SDK client
//     (session.promptAsync), which starts a turn in an idle session or queues
//     behind a running one.
//   - OpenCode 2.x: the default export's setup(ctx). It runs in the OpenCode
//     server (by default the background service every window shares), once per
//     folder the server has open, and prompts with ctx.session.prompt, which
//     puts the prompt between two steps of a running turn ("steer").
//   - OpenCode 2.x TUI: `CrosstalkTui`, a toast per delivery and a switch to the
//     session crosstalk created (a 2.x server plugin can't reach the TUI).
// Installed as ~/.config/opencode/plugins/crosstalk.js (and for 2.x the TUI
// part as plugins/crosstalk-tui/tui.js), which re-export this.
import crypto from 'node:crypto';
import path from 'node:path';
import { register, liveAgents, forget, makeId, getAgent, adoptProvisional, adoptById } from './registry.js';
import { fireWatchers } from './threads.js';
import fs from 'node:fs';
import { HOME, claim, requeueBatch, watchInboxes, log, markDelivered } from './store.js';
import { render, noticeLine } from './deliver.js';
import { VERSION } from './version.js';

const stoppers = new Set();
// One receiver per folder per process, whichever entry point started it: OpenCode
// 1.x may call both CrosstalkPlugin and the default export's server(), and a
// second copy would handle every event twice and race the first for the mail.
const running = new Map(); // folder key -> stop()
// A folder's identity: resolved, no trailing slash, and case-insensitive on Windows
// (OpenCode may report f:\x and F:\x for the same folder).
const normPath = (p) => { const r = path.resolve(p || '.').replace(/[\\/]+$/, ''); return process.platform === 'win32' ? r.toLowerCase() : r; };
const folderKey = (directory, workspaceID) => `${normPath(directory)}${workspaceID ? `#${workspaceID}` : ''}`;

// Open OpenCode 2 windows: the TUI part writes opencode-tui/<pid>.json with its
// folder and removes it when the window closes. The 2.x server keeps a folder
// loaded for about an hour after its last window closes; without a window,
// nobody would see a message run. (.seen: the TUI part works on this machine.)
export const TUI_DIR = path.join(HOME, 'opencode-tui');

/**
 * Deliver the mail of this receiver's sessions as it arrives. Only wake mail
 * starts a turn in an idle session; whatever else is waiting (more wake mail,
 * quiet mail) goes into that same prompt, so a batch costs one turn. A busy
 * session gets its quiet mail too.
 */
function deliverMail({ agents, isBusy, deliver, notice }) {
  let busy = false;
  return watchInboxes(async () => {
    if (busy) return;
    busy = true;
    try {
      for (const a of agents()) {
        const busyNow = isBusy(a);
        const msgs = claim(a.id, { includeQuiet: busyNow });
        if (!msgs.length) continue;
        if (!busyNow) msgs.push(...claim(a.id, { includeQuiet: true }));
        try {
          const via = await deliver(a, msgs);
          for (const m of msgs) markDelivered(a.id, m, via);
          await notice(msgs);
          log('delivered', msgs.map((m) => m.id).join(','), '->', a.name, 'via', via);
        } catch (e) {
          log('opencode delivery failed', msgs.map((m) => m.id).join(','), e.message);
          // Never drop the rest, never retry it in a tight loop. A provisional
          // identity adopted by the session created for this batch is gone: its
          // mail goes back to that session (e.agentId).
          requeueBatch(e.agentId || a.id, msgs[0], msgs.slice(1), e);
        }
      }
    } finally { busy = false; }
  });
}

export const CrosstalkPlugin = async ({ client, directory }) => {
  const key = folderKey(directory);
  if (running.has(key)) {
    log('opencode plugin already running for', directory, '(second entry point ignored)');
    return {};
  }
  const pid = process.pid;
  const known = new Map(); // sessionID -> { parentID, title, directory, status }

  async function lookup(id) {
    if (known.has(id)) return known.get(id);
    const info = { status: 'idle' };
    try {
      const res = await client.session.get({ path: { id } });
      const s = res && (res.data || res);
      if (s) Object.assign(info, { parentID: s.parentID, title: s.title, directory: s.directory });
    } catch {}
    known.set(id, info);
    return info;
  }

  async function touch(id, fields = {}) {
    const info = await lookup(id);
    Object.assign(info, fields);
    if (info.parentID) return; // subagent sessions are not separately addressable
    const entry = register({
      harness: 'opencode', sessionId: id, pid, cwd: info.directory || directory, title: info.title,
      status: info.status, lastActiveAt: Date.now(), receiver: { kind: 'opencode-plugin', pid }, runtimeVersion: VERSION,
      ...(info.model ? { model: info.model } : {}),
    });
    adoptProvisional('opencode', pid, entry.id); // hand over anything queued before the first session
  }

  // Until the TUI has a session there is no session id to prompt, so register a
  // provisional identity right away. A message to it creates a session through
  // the SDK and shows it in the TUI (see deliver).
  register({
    id: makeId('opencode', `pid${pid}`), harness: 'opencode', sessionId: `pid${pid}`, pid, cwd: directory,
    status: 'idle', provisional: true, receiver: { kind: 'opencode-plugin', pid }, runtimeVersion: VERSION,
  });

  const check = (r, what) => { if (r && r.error) throw new Error(`${what}: ${JSON.stringify(r.error)}`); return r && (r.data ?? r); };

  // Deliver a batch as ONE prompt (one text part per message), so waiting quiet
  // mail rides along with the wake message instead of costing a turn of its own.
  async function deliver(a, msgs) {
    const parts = msgs.map(render).map((text) => ({ type: 'text', text }));
    const cwd = a.cwd || directory;
    let sessionId = a.sessionId;
    if (a.provisional) {
      // No session yet. Never type into the TUI's prompt box: the user may be
      // writing in it, and the message would land in their draft unsent.
      // Create the session ourselves, register it (which hands over anything
      // else queued), prompt it, then show it in the TUI.
      const s = check(await client.session.create({ body: {}, query: { directory: cwd } }), 'session.create');
      if (!s || !s.id) throw new Error('session.create returned no session id');
      sessionId = s.id;
      known.set(sessionId, { ...(known.get(sessionId) || {}), directory: s.directory || cwd, title: s.title });
      await touch(sessionId);
    }
    try {
      check(await client.session.promptAsync({ path: { id: sessionId }, query: { directory: cwd }, body: { parts } }), 'session.promptAsync');
    } catch (e) {
      if (a.provisional) e.agentId = makeId('opencode', sessionId);
      throw e;
    }
    if (a.provisional) {
      await showSession(sessionId, cwd);
      return 'opencode new session';
    }
    return 'opencode promptAsync';
  }

  // A toast in the TUI for each delivery, so the user sees that mail arrived
  // (the message itself is in the conversation). Best effort, like showSession.
  async function toast(msgs) {
    const message = msgs.map(noticeLine).join('\n');
    const tries = [
      () => client.tui?.showToast?.({ body: { title: 'crosstalk', message, variant: 'info' } }),
      () => client.tui?.publish?.({ body: { type: 'tui.toast.show', properties: { title: 'crosstalk', message, variant: 'info', duration: 8000 } } }),
    ];
    for (const call of tries) {
      try { const r = await call(); if (r === undefined) continue; check(r, 'toast'); return true; } catch {}
    }
    log('opencode: could not show a toast');
    return false;
  }

  // Switch the TUI to a session. The SDK client handed to plugins differs by
  // OpenCode version, so try what exists: tui.selectSession (newer clients), the
  // tui.session.select event the TUI listens for, then the server route itself
  // through the client's own transport.
  async function showSession(sessionID, cwd) {
    const tries = [
      ['tui.selectSession', () => client.tui?.selectSession?.({ body: { sessionID }, query: { directory: cwd } })],
      ['tui.publish', () => client.tui?.publish?.({ body: { type: 'tui.session.select', properties: { sessionID } }, query: { directory: cwd } })],
      ['POST /tui/select-session', () => (client.tui?._client || client._client)?.post?.({ url: '/tui/select-session', body: { sessionID }, query: { directory: cwd }, headers: { 'Content-Type': 'application/json' } })],
    ];
    const errors = [];
    for (const [how, call] of tries) {
      try {
        const r = await call();
        if (r === undefined) { errors.push(`${how}: not available`); continue; }
        check(r, how);
        log('opencode: showed the new session via', how);
        return true;
      } catch (e) { errors.push(`${how}: ${e.message}`); }
    }
    log('opencode: could not show the new session', errors.join(' | '));
    return false;
  }

  const stop = deliverMail({
    agents: () => liveAgents().filter((x) => x.harness === 'opencode' && x.pid === pid),
    isBusy: (a) => (known.get(a.sessionId) || {}).status === 'busy',
    deliver,
    notice: toast,
  });
  stoppers.add(stop);
  running.set(key, stop);
  log('opencode plugin loaded', `pid=${pid}`, directory);

  return {
    // OpenCode 1.x disposes its plugins when it reloads the folder: stop, so the
    // reload starts a fresh receiver instead of finding this one running.
    dispose: async () => {
      stop();
      stoppers.delete(stop);
      if (running.get(key) === stop) running.delete(key);
    },
    event: async ({ event }) => {
      try {
        const p = event.properties || {};
        switch (event.type) {
          case 'session.created':
          case 'session.updated':
            if (p.info && p.info.id) {
              known.set(p.info.id, { ...(known.get(p.info.id) || {}), parentID: p.info.parentID, title: p.info.title, directory: p.info.directory });
              await touch(p.info.id);
            }
            break;
          case 'session.status':
            if (p.sessionID) await touch(p.sessionID, { status: p.status && p.status.type === 'idle' ? 'idle' : 'busy' });
            break;
          case 'message.updated': {
            // Assistant messages say which model answered: that's this session's model.
            const m = p.info;
            if (m && m.role === 'assistant' && m.modelID && m.sessionID) {
              const model = m.providerID ? `${m.providerID}/${m.modelID}` : m.modelID;
              if ((known.get(m.sessionID) || {}).model !== model) await touch(m.sessionID, { model });
            }
            break;
          }
          case 'session.idle':
            if (p.sessionID) {
              await touch(p.sessionID, { status: 'idle' });
              const a = getAgent(makeId('opencode', p.sessionID));
              if (a) fireWatchers(a, 'idle');
            }
            break;
          case 'session.deleted':
            if (p.info && p.info.id) { known.delete(p.info.id); forget(makeId('opencode', p.info.id)); }
            break;
          default:
        }
      } catch (e) { log('opencode plugin event error', e.message); }
    },
  };
};

// For tests: stop every inbox watcher this module started, so the process can
// exit. A property rather than a second export, because OpenCode calls every
// function a plugin module exports as a plugin.
CrosstalkPlugin.stopAll = () => { for (const s of stoppers) s(); stoppers.clear(); running.clear(); };

// ---------------------------------------------------------------- OpenCode 2.x

// Event names from https://opencode.ai/docs/build/api (V2Event). 2.x announces a
// turn with session.execution.*; session.status and session.idle are kept too.
const V2_EVENTS = [
  'session.created', 'session.renamed', 'session.moved', 'session.archived', 'session.deleted',
  'session.status', 'session.idle', 'session.step.started',
  'session.execution.started', 'session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted',
];
const modelOf = (m) => (m && m.id ? (m.providerID ? `${m.providerID}/${m.id}` : m.id) : null);
// ctx methods resolve to the response's data; accept a { data } envelope too.
const one = (r) => (r && typeof r === 'object' && !('id' in r) && 'data' in r ? r.data : r);
const samePath = (a, b) => {
  const norm = (p) => { const r = path.resolve(p).replace(/[\\/]+$/, ''); return process.platform === 'win32' ? r.toLowerCase() : r; };
  return norm(a) === norm(b);
};
const pause = (ms, signal) => new Promise((resolve) => {
  const t = setTimeout(resolve, ms);
  t.unref?.();
  signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});

/**
 * OpenCode 2.x server part (https://opencode.ai/docs/build/plugins/server/).
 * Runs once per location (folder) in the OpenCode server process, which by
 * default is the background service all windows share, so the process id says
 * nothing about a folder: every entry carries `opencodeLocation`, and each copy
 * registers and delivers only its own folder's sessions.
 */
async function setupV2(ctx) {
  const pid = process.pid;
  const loc = ctx.location || {};
  const directory = loc.directory || process.cwd();
  const key = folderKey(directory, loc.workspaceID);
  if (running.has(key)) {
    log('opencode plugin already running for', key, '(second copy ignored)');
    return () => {};
  }
  const receiver = { kind: 'opencode-plugin', pid };
  const provSessionId = `pid${pid}-${crypto.createHash('sha256').update(key).digest('hex').slice(0, 8)}`;
  const provId = makeId('opencode', provSessionId);
  const mine = (a) => a.harness === 'opencode' && a.pid === pid && a.opencodeLocation === key;
  const known = new Map(); // sessionID -> { parentID, title, directory, status, model }

  async function lookup(id) {
    if (known.has(id)) return known.get(id);
    const info = { status: 'idle' };
    try {
      const s = one(await ctx.session.get({ sessionID: id }));
      if (s) Object.assign(info, { parentID: s.parentID, title: s.title, directory: s.location?.directory, ...(s.model ? { model: modelOf(s.model) } : {}) });
    } catch {}
    known.set(id, info);
    return info;
  }

  async function touch(id, fields = {}) {
    const info = await lookup(id);
    Object.assign(info, fields);
    if (info.parentID) return; // subagent sessions are not separately addressable
    const entry = register({
      harness: 'opencode', sessionId: id, pid, cwd: info.directory || directory, title: info.title,
      status: info.status, lastActiveAt: Date.now(), receiver, runtimeVersion: VERSION, opencodeLocation: key,
      ...(info.model ? { model: info.model } : {}),
    });
    adopt(entry.id);
  }

  // adoptProvisional hands over every provisional identity of this process, and
  // here those belong to other folders too: adopt this folder's only.
  function adopt(realId) {
    const prov = getAgent(provId);
    if (!prov || !prov.provisional || !adoptById(provId, realId)) return;
    const real = getAgent(realId);
    if (!real) return;
    // Keep the address peers already saw, as adoptProvisional does: the plain
    // name (the session got a "-xxxx" suffix only because the provisional held
    // it, and register takes it back now), and a name or note set meanwhile.
    register({
      harness: 'opencode', sessionId: real.sessionId,
      ...(prov.customName ? { name: prov.name, customName: true } : {}),
      ...(prov.note && !real.note ? { note: prov.note } : {}),
    });
  }

  // This folder's sessions that an earlier copy registered (the plugin reloaded)
  // are reachable again. Until a session exists there is no session id to
  // prompt, so register a provisional identity for the folder: a message to it
  // creates a session (see deliver).
  const existing = liveAgents().filter((a) => mine(a) && !a.provisional);
  for (const a of existing) register({ harness: 'opencode', sessionId: a.sessionId, receiver });
  if (!existing.length) {
    register({
      id: provId, harness: 'opencode', sessionId: provSessionId, pid, cwd: directory, status: 'idle',
      provisional: true, receiver, runtimeVersion: VERSION, opencodeLocation: key,
    });
  }

  async function deliver(a, msgs) {
    const text = msgs.map(render).join('\n\n');
    let sessionID = a.sessionId;
    if (a.provisional) {
      // No session yet. Never type into a prompt box: the user may be writing
      // there. Create the session, register it (which hands over anything else
      // queued), then prompt it.
      const s = one(await ctx.session.create({ metadata: { crosstalk: { createdFor: a.name } } }));
      if (!s || !s.id) throw new Error('session.create returned no session id');
      sessionID = s.id;
      known.set(sessionID, { status: 'idle', ...(known.get(sessionID) || {}), directory: s.location?.directory || directory, title: s.title });
      await touch(sessionID);
    }
    try {
      // The model never sees the metadata. The TUI part reads it to show a toast
      // and to switch a window that is at home in this folder to a new session.
      await ctx.session.prompt({
        sessionID, text, delivery: 'steer',
        metadata: { crosstalk: { ids: msgs.map((m) => m.id), notice: msgs.map(noticeLine).join('\n'), ...(a.provisional ? { show: true } : {}) } },
      });
    } catch (e) {
      if (a.provisional) e.agentId = makeId('opencode', sessionID);
      throw e;
    }
    if (!a.provisional) return 'opencode prompt';
    log('opencode: created session', sessionID, 'for', a.name, 'in', directory, '(the crosstalk TUI plugin switches a window at home there to it)');
    return 'opencode new session';
  }

  const stopMail = deliverMail({
    agents: () => liveAgents().filter(mine),
    // After a reload this copy hasn't seen a status event yet: the registry has the last one.
    isBusy: (a) => (known.get(a.sessionId)?.status ?? a.status) === 'busy',
    deliver,
    notice: async () => {}, // the TUI part shows it (see CrosstalkTui)
  });

  async function setStatus(id, status) {
    await touch(id, { status });
    if (status !== 'idle') return;
    const a = getAgent(makeId('opencode', id));
    if (a) fireWatchers(a, 'idle');
  }

  async function onEvent(event) {
    const d = event.data || {};
    const id = d.sessionID;
    if (!id) return;
    // OpenCode scopes a plugin's events to its folder; never adopt another
    // folder's session if one gets through (a move reaches both folders).
    const at = event.location;
    if (at?.directory && event.type !== 'session.moved' && (!samePath(at.directory, directory) || (at.workspaceID || undefined) !== (loc.workspaceID || undefined))) return;
    switch (event.type) {
      case 'session.created':
        known.set(id, { status: 'idle', ...(known.get(id) || {}), parentID: d.parentID, title: d.title, directory: d.location?.directory, ...(d.model ? { model: modelOf(d.model) } : {}) });
        return touch(id);
      case 'session.renamed':
        return touch(id, { title: d.title });
      case 'session.moved': {
        const there = folderKey(d.location?.directory || directory, d.location?.workspaceID);
        if (there === key) return touch(id, { directory: d.location?.directory });
        // Moved to another folder: that folder's copy takes it over.
        known.delete(id);
        if (getAgent(makeId('opencode', id))) register({ harness: 'opencode', sessionId: id, cwd: d.location?.directory, opencodeLocation: there });
        return;
      }
      case 'session.status':
        return setStatus(id, d.status && d.status.type === 'idle' ? 'idle' : 'busy');
      case 'session.execution.started':
        return setStatus(id, 'busy');
      case 'session.idle':
      case 'session.execution.succeeded':
      case 'session.execution.failed':
      case 'session.execution.interrupted':
        return setStatus(id, 'idle');
      case 'session.step.started': {
        // Each step says which model answers: that's this session's model.
        const model = modelOf(d.model);
        if (model && (known.get(id) || {}).model !== model) await touch(id, { model });
        return;
      }
      case 'session.archived':
      case 'session.deleted':
        known.delete(id);
        forget(makeId('opencode', id));
        return;
      default:
    }
  }

  // ctx.event.subscribe is an async iterable of this folder's events. If the
  // stream ends without being asked to, subscribe again (backing off).
  const controller = new AbortController();
  (async () => {
    let wait = 1000;
    while (!controller.signal.aborted) {
      try {
        for await (const event of ctx.event.subscribe({ types: V2_EVENTS, signal: controller.signal })) {
          if (controller.signal.aborted) break;
          wait = 1000;
          try { await onEvent(event); } catch (e) { log('opencode plugin event error', e.message); }
        }
      } catch (e) {
        if (!controller.signal.aborted) log('opencode event stream failed', e.message);
      }
      if (controller.signal.aborted) break;
      await pause(wait, controller.signal);
      wait = Math.min(wait * 2, 30000);
    }
  })();

  const stop = () => { controller.abort(); stopMail(); };
  stoppers.add(stop);
  running.set(key, stop);
  log('opencode plugin loaded (OpenCode 2)', `pid=${pid}`, key);

  return () => {
    stop();
    stoppers.delete(stop);
    if (running.get(key) === stop) running.delete(key);
    // The folder is unloading (OpenCode unloads a folder some time after its
    // last window closed, or the plugin is reloading): the provisional identity
    // goes, and the folder's sessions stay listed but not reachable until the
    // folder is open again.
    try {
      if (getAgent(provId)) forget(provId);
      for (const a of liveAgents().filter((x) => mine(x) && !x.provisional)) {
        register({ harness: 'opencode', sessionId: a.sessionId, receiver: { kind: 'opencode-plugin', pid: null } });
      }
    } catch (e) { log('opencode plugin cleanup error', e.message); }
    log('opencode plugin unloaded (OpenCode 2)', key);
  };
}

// ---------------------------------------------------------------- OpenCode 2.x TUI

/**
 * OpenCode 2.x TUI part (https://opencode.ai/docs/build/plugins/cli/), loaded in
 * every terminal window from ~/.config/opencode/plugins/crosstalk-tui/tui.js. The
 * server part puts `metadata.crosstalk` on each prompt it delivers; this shows
 * a toast for it (with the session, so the toast can open it) and, for a session
 * crosstalk just created, switches a window that is at home in that folder to it.
 */
export const CrosstalkTui = {
  id: 'crosstalk.tui',
  setup(context) {
    const here = () => { try { return (context.location || context.data.location.default())?.directory; } catch { return undefined; } };
    const folderOf = (event, sessionID) => {
      if (event.location?.directory) return event.location.directory;
      try { return context.data.session.get(sessionID)?.location?.directory; } catch { return undefined; }
    };
    if (typeof context.data?.on !== 'function') {
      log('opencode tui plugin: this OpenCode has no data.on, no toasts');
      return undefined;
    }
    const stop = context.data.on('session.inbox.enqueued', (event) => {
      const d = (event && event.data) || {};
      const meta = d.item?.payload?.metadata?.crosstalk;
      if (!meta || !d.sessionID) return;
      const dir = folderOf(event, d.sessionID);
      const home = here();
      if (dir && home && !samePath(dir, home)) return; // a window in another folder
      if (meta.show) {
        try {
          if (context.ui.router.current()?.type === 'home') {
            context.ui.router.navigate({ type: 'session', sessionID: d.sessionID });
            log('opencode tui: switched to the new session', d.sessionID, `pid=${process.pid}`);
          } else log('opencode tui: new session', d.sessionID, 'not shown: this window is in another session');
        } catch (e) { log('opencode tui: could not show the new session', e.message); }
      }
      if (meta.notice) {
        try {
          context.ui.toast.show({ title: 'crosstalk', message: meta.notice, variant: 'info', duration: 8000, sessionID: d.sessionID });
        } catch (e) { log('opencode tui: could not show a toast', e.message); }
      }
    });
    // Mark this window open for its folder (see TUI_DIR), with the session it
    // shows (run_command types into the window showing a session); unmark it
    // when the window closes.
    const marker = path.join(TUI_DIR, `${process.pid}.json`);
    const showing = () => { try { const r = context.ui.router.current(); return r?.type === 'session' ? r.sessionID : null; } catch { return null; } };
    let shown;
    const mark = () => {
      const session = showing();
      if (session === shown) return;
      shown = session;
      try { fs.writeFileSync(marker, JSON.stringify({ pid: process.pid, directory: here() || null, session, at: Date.now() })); }
      catch (e) { log('opencode tui: could not write the window marker', e.message); }
    };
    try {
      fs.mkdirSync(TUI_DIR, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(TUI_DIR, '.seen'), String(Date.now()));
    } catch (e) { log('opencode tui: could not write the window marker', e.message); }
    mark();
    const timer = setInterval(mark, 1500);
    timer.unref?.();
    log('opencode tui plugin loaded', `pid=${process.pid}`, here() || '');
    return () => { stop(); clearInterval(timer); try { fs.unlinkSync(marker); } catch {} };
  },
};

// The plugin's entry point for OpenCode 2.x (setup) and 1.18.29+ (server); see
// https://opencode.ai/docs/build/plugins/migrate-v1/#support-v1-and-v2-from-one-package.
// A plain object: Plugin.define from @opencode/plugin only returns its argument.
// No `tui` key: OpenCode 1.x rejects an object with both server() and tui().
export default {
  id: 'crosstalk',
  setup: setupV2,
  server: (input) => CrosstalkPlugin(input),
};
