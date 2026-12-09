// OpenCode plugin: registers this process's sessions and injects incoming
// messages with the in-process SDK client (session.promptAsync), which starts a
// turn in an idle session or queues behind a running one.
// Installed as ~/.config/opencode/plugins/crosstalk.js, which re-exports this.
import { register, liveAgents, forget, makeId, getAgent, adoptProvisional } from './registry.js';
import { fireWatchers } from './threads.js';
import { claim, requeue, enqueue, watchInboxes, log, markDelivered } from './store.js';
import { render } from './deliver.js';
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
  // provisional identity right away; messages to it go through the TUI's own
  // prompt box (tui.appendPrompt + submitPrompt), which creates the session.
  register({
    id: makeId('opencode', `pid${pid}`), harness: 'opencode', sessionId: `pid${pid}`, pid, cwd: directory,
    status: 'idle', provisional: true, receiver: { kind: 'opencode-plugin', pid }, runtimeVersion: VERSION,
  });

  // Deliver a batch as ONE prompt (one text part per message), so waiting quiet
  // mail rides along with the wake message instead of costing a turn of its own.
  async function deliver(a, msgs) {
    const texts = msgs.map(render);
    if (a.provisional) {
      const r1 = await client.tui.appendPrompt({ body: { text: texts.join('\n\n') } });
      if (r1 && r1.error) throw new Error(JSON.stringify(r1.error));
      const r2 = await client.tui.submitPrompt();
      if (r2 && r2.error) throw new Error(JSON.stringify(r2.error));
      return 'opencode tui prompt';
    }
    const res = await client.session.promptAsync({
      path: { id: a.sessionId },
      query: a.cwd ? { directory: a.cwd } : undefined,
      body: { parts: texts.map((text) => ({ type: 'text', text })) },
    });
    if (res && res.error) throw new Error(JSON.stringify(res.error));
    return 'opencode promptAsync';
  }

  let busy = false;
  const stop = watchInboxes(async () => {
    if (busy) return;
    busy = true;
    try {
      for (const a of liveAgents().filter((x) => x.harness === 'opencode' && x.pid === pid)) {
        // Before the first session exists, submit one wake message at a time:
        // that first submission creates the session, and the rest then go
        // through session.promptAsync once it is adopted (no racing TUI
        // submissions).
        const busyNow = (known.get(a.sessionId) || {}).status === 'busy';
        const msgs = claim(a.id, { limit: a.provisional ? 1 : 50, includeQuiet: busyNow });
        if (!msgs.length) continue;
        // Waking an idle session (the TUI submission that creates the first
        // session included): waiting quiet mail rides along in the same prompt.
        if (!busyNow) msgs.push(...claim(a.id, { includeQuiet: true }));
        try {
          const via = await deliver(a, msgs);
          for (const m of msgs) markDelivered(a.id, m, via);
          log('delivered', msgs.map((m) => m.id).join(','), '->', a.name, 'via', via);
        } catch (e) {
          log('opencode delivery failed', msgs.map((m) => m.id).join(','), e.message);
          requeue(a.id, msgs[0], e);
          for (const rest of msgs.slice(1)) enqueue(a.id, rest); // never drop the rest of a batch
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
