// Antigravity sidecar: a small process Antigravity itself starts next to every
// agy session (configured in ~/.gemini/config/sidecars/crosstalk). Antigravity
// gives sidecars the agentapi credentials, so this is what lets a message wake
// an idle Antigravity conversation instantly.
import { liveAgents, register } from './registry.js';
import { addNotice, dropNotice, claim, requeue, watchInboxes, log, markDelivered } from './store.js';
import { findHarnessAncestor, isAlive } from './proc.js';
import { render, noticeLine } from './deliver.js';
import { sendToAntigravity, agentapiAvailable } from './adapters/antigravity.js';

export async function runAgySidecar() {
  const host = findHarnessAncestor();
  // Under the desktop app the parent may not be a recognised exe; if Antigravity
  // gave us agentapi credentials we are its sidecar regardless, so use our parent.
  const agyPid = host && host.harness === 'antigravity' ? host.pid : (agentapiAvailable() ? process.ppid : null);
  log('agy sidecar start', `agy=${agyPid}`, `agentapi=${agentapiAvailable()}`);
  if (!agyPid) { log('agy sidecar: not running under agy; exiting'); return; }
  if (!agentapiAvailable()) log('agy sidecar: ANTIGRAVITY_LS_ADDRESS/CSRF not provided; cannot push (hooks still deliver at turn boundaries)');

  let busy = false;
  const tick = async () => {
    if (!isAlive(agyPid)) { log('agy sidecar: host exited'); process.exit(0); }
    if (busy || !agentapiAvailable()) return;
    busy = true;
    try {
      const mine = liveAgents().filter((a) => a.harness === 'antigravity' && a.pid === agyPid && !a.provisional);
      for (const a of mine) {
        if (!a.receiver || a.receiver.pid !== process.pid || a.receiver.stale) {
          register({ harness: 'antigravity', sessionId: a.sessionId, receiver: { kind: 'agy-sidecar', pid: process.pid } });
        }
        for (const m of claim(a.id)) {
          try {
            const notice = addNotice(a.id, noticeLine(m)); // before the send: agy may start the turn first
            try { await sendToAntigravity(a.sessionId, render(m), `crosstalk: message from ${m.from.name}`); }
            catch (e) { dropNotice(notice); throw e; }
            markDelivered(a.id, m, 'agy-sidecar');
            log('delivered', m.id, '->', a.name, 'via agentapi');
          } catch (e) {
            log('agentapi delivery failed', m.id, e.message);
            requeue(a.id, m, e);
          }
        }
      }
    } finally { busy = false; }
  };
  watchInboxes(tick, { pollMs: 2000 });
  setInterval(() => {}, 1 << 30);
}
