// Hook handlers. Hooks are how Antigravity and Codex tell crosstalk that a
// session exists (they hand us its conversation/thread id), and they double as
// a delivery path at turn boundaries.
import { register, getAgent, liveAgents, forget, makeId } from './registry.js';
import { claim, log } from './store.js';
import { findHarnessAncestor, isAlive } from './proc.js';
import { render } from './deliver.js';

// Some harnesses (Codex) leave stdin open after writing the payload, so stop
// reading as soon as a complete JSON object has arrived instead of waiting for EOF.
function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    if (process.stdin.isTTY) return resolve('');
    const done = () => { clearTimeout(timer); process.stdin.pause(); resolve(data); };
    const timer = setTimeout(done, 2000);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => {
      data += d;
      try { JSON.parse(data); done(); } catch {}
    });
    process.stdin.on('end', done);
  });
}

// Write the result and exit right away; nothing may keep a hook process alive.
function out(obj) {
  process.stdout.write(obj ? JSON.stringify(obj) : '', () => process.exit(0));
}

function hostPid(harness, id) {
  const prev = getAgent(id);
  if (prev && isAlive(prev.pid)) return prev.pid; // skip the (slow) process scan after the first hook
  const anc = findHarnessAncestor();
  return anc && anc.harness === harness ? anc.pid : process.ppid;
}

function dropProvisional(harness, pid) {
  for (const a of liveAgents()) if (a.provisional && a.harness === harness && a.pid === pid) forget(a.id);
}

// ---------------------------------------------------------------- Antigravity
// Events: SessionStart, PreInvocation (before every model call), Stop.
// Output must match Antigravity's strict schemas; `{}` is always valid.
export async function agyHook() {
  let input = {};
  try { input = JSON.parse((await readStdin()) || '{}'); } catch {}
  const ev = input.hookEventName;
  const conv = input.conversationId;
  if (!conv) return out({});
  // Subagent conversations belong to their root; only roots are addressable.
  if (input.rootConversationId && input.rootConversationId !== conv) return out({});

  const id = makeId('antigravity', conv);
  const pid = hostPid('antigravity', id);
  const cwd = input.cwd || (input.workspacePaths || [])[0];
  register({ harness: 'antigravity', sessionId: conv, pid, cwd, status: ev === 'Stop' ? 'idle' : 'busy',
    lastActiveAt: Date.now(), transcriptPath: input.transcriptPath });
  dropProvisional('antigravity', pid);

  if (ev === 'PreInvocation') {
    const msgs = claim(id);
    if (!msgs.length) return out({});
    log('delivered', msgs.map((m) => m.id).join(','), '-> agy via PreInvocation hook');
    return out({ injectSteps: msgs.map((m) => ({ systemMessage: { systemMessage: render(m) } })) });
  }
  if (ev === 'Stop') {
    const msgs = claim(id);
    if (!msgs.length) return out({});
    register({ harness: 'antigravity', sessionId: conv, status: 'busy' });
    log('delivered', msgs.map((m) => m.id).join(','), '-> agy via Stop hook');
    return out({ decision: 'continue', reason: msgs.map(render).join('\n\n') });
  }
  return out({});
}

// ---------------------------------------------------------------- Codex
// Events used: SessionStart, UserPromptSubmit, Stop, SessionEnd. Codex hooks run
// inside its shared app-server daemon, so the host pid is the daemon's.
export async function codexHook() {
  let input = {};
  try { input = JSON.parse((await readStdin()) || '{}'); } catch {}
  const ev = input.hook_event_name || input.hookEventName;
  const thread = input.session_id || input.thread_id;
  if (!thread) return out(null);
  const id = makeId('codex', thread);

  if (ev === 'SessionEnd') { forget(id); return out(null); }

  const pid = hostPid('codex', id);
  register({ harness: 'codex', sessionId: thread, pid, cwd: input.cwd, status: ev === 'Stop' ? 'idle' : 'busy',
    lastActiveAt: Date.now(), transcriptPath: input.transcript_path });
  dropProvisional('codex', pid);

  if (ev === 'Stop') {
    // Normally `codex queue` delivers instantly; this catches anything left over.
    const msgs = claim(id);
    if (msgs.length) {
      register({ harness: 'codex', sessionId: thread, status: 'busy' });
      log('delivered', msgs.map((m) => m.id).join(','), '-> codex via Stop hook');
      return out({ decision: 'block', reason: msgs.map(render).join('\n\n') });
    }
  }
  return out(null);
}
