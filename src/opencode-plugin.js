// OpenCode plugin: registers this process's sessions and injects incoming
// messages with the in-process SDK client (session.promptAsync), which starts a
// turn in an idle session or queues behind a running one.
// Installed as ~/.config/opencode/plugins/crosstalk.js, which re-exports this.
import { register, liveAgents, forget, makeId, getAgent, adoptProvisional } from './registry.js';
import { fireWatchers } from './threads.js';
import { claim, requeueBatch, watchInboxes, log, markDelivered } from './store.js';
import { render, noticeLine } from './deliver.js';
import { VERSION } from './version.js';

const stoppers = new Set();

export const CrosstalkPlugin = async ({ client, directory }) => {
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
    check(await client.session.promptAsync({ path: { id: sessionId }, query: { directory: cwd }, body: { parts } }), 'session.promptAsync');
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

  let busy = false;
  const stop = watchInboxes(async () => {
    if (busy) return;
    busy = true;
    try {
      for (const a of liveAgents().filter((x) => x.harness === 'opencode' && x.pid === pid)) {
        // Only wake mail starts a turn in an idle session. Whatever else is
        // waiting (more wake mail, quiet mail) goes into that same prompt, so a
        // batch costs one turn: one TUI submission before the first session
        // exists (it creates the session), one promptAsync after.
        const busyNow = (known.get(a.sessionId) || {}).status === 'busy';
        const msgs = claim(a.id, { includeQuiet: busyNow });
        if (!msgs.length) continue;
        if (!busyNow) msgs.push(...claim(a.id, { includeQuiet: true }));
        try {
          const via = await deliver(a, msgs);
          for (const m of msgs) markDelivered(a.id, m, via);
          await toast(msgs);
          log('delivered', msgs.map((m) => m.id).join(','), '->', a.name, 'via', via);
        } catch (e) {
          log('opencode delivery failed', msgs.map((m) => m.id).join(','), e.message);
          requeueBatch(a.id, msgs[0], msgs.slice(1), e); // never drop the rest, never retry it in a tight loop
        }
      }
    } finally { busy = false; }
  });
  stoppers.add(stop);
  log('opencode plugin loaded', `pid=${pid}`, directory);

  return {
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
CrosstalkPlugin.stopAll = () => { for (const s of stoppers) s(); stoppers.clear(); };
