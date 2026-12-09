// OpenCode plugin: registers this process's sessions and injects incoming
// messages with the in-process SDK client (session.promptAsync), which starts a
// turn in an idle session or queues behind a running one.
// Installed as ~/.config/opencode/plugins/crosstalk.js, which re-exports this.
import { register, liveAgents, forget, makeId, getAgent } from './registry.js';
import { fireWatchers } from './threads.js';
import { claim, requeue, watchInboxes, log } from './store.js';
import { render } from './deliver.js';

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
    register({
      harness: 'opencode', sessionId: id, pid, cwd: info.directory || directory, title: info.title,
      status: info.status, lastActiveAt: Date.now(), receiver: { kind: 'opencode-plugin', pid },
    });
  }

  let busy = false;
  watchInboxes(async () => {
    if (busy) return;
    busy = true;
    try {
      for (const a of liveAgents().filter((x) => x.harness === 'opencode' && x.pid === pid)) {
        for (const m of claim(a.id)) {
          try {
            const res = await client.session.promptAsync({
              path: { id: a.sessionId },
              query: a.cwd ? { directory: a.cwd } : undefined,
              body: { parts: [{ type: 'text', text: render(m) }] },
            });
            if (res && res.error) throw new Error(JSON.stringify(res.error));
            log('delivered', m.id, '->', a.name, 'via opencode promptAsync');
          } catch (e) {
            log('opencode delivery failed', m.id, e.message);
            requeue(a.id, m, e);
          }
        }
      }
    } finally { busy = false; }
  });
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
