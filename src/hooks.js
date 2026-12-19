// Hook handlers. Hooks are how Antigravity and Codex tell crosstalk that a
// session exists (they hand us its conversation/thread id), and they double as
// a delivery path at turn boundaries.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { register, getAgent, forget, makeId, adoptProvisional, adoptById, liveAgents } from './registry.js';
import { fireWatchers } from './threads.js';
import { addNotice, takeNotices, claim, log, markDelivered, writeSecret } from './store.js';
import { findHarnessAncestor, isAlive, processName, commandLineOf } from './proc.js';
import { render, noticeLine, noticeFull, noticesFromPrompt } from './deliver.js';
import { doorbellEnabled } from './window.js';

// Some harnesses (Codex) leave stdin open after writing the payload, so stop
// reading as soon as a complete JSON object has arrived instead of waiting for EOF.
function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    let finished = false;
    if (process.stdin.isTTY) return resolve('');
    const done = () => { if (finished) return; finished = true; clearTimeout(timer); process.stdin.pause(); resolve(data); };
    const timer = setTimeout(done, 2000);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => {
      data += d;
      if (!data.trimEnd().endsWith('}')) return; // cheap check before parsing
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


// ---------------------------------------------------------------- Antigravity
// Events: SessionStart, PreInvocation (before every model call), Stop.
// Output must match Antigravity's strict schemas; `{}` is always valid.

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'crosstalk.js');
const ATTACH_CMD = `node ${/\s/.test(CLI) ? `"${CLI}"` : CLI} agy-attach`;
/**
 * The request to attach. It reaches the model as text a hook injected, asking
 * it to run a command, which is what a prompt injection looks like. So it must
 * say plainly who asks and where to check that, what the command stores, and
 * that it is optional; and it is only made when there is a reason to (see
 * wantsAttach).
 */
const attachNote = (canRing) => `Setup note from crosstalk, the agent-messaging tool this user installed (it is the "crosstalk" entry in ~/.gemini/config/hooks.json and mcp_config.json). ${canRing
  ? 'Other agent sessions are messaging this conversation. While it is idle, crosstalk can only wake it by typing a line into its window.'
  : 'It lets the user\'s other agent sessions message this conversation. While it is idle, crosstalk can\'t wake it, so messages wait for its next turn.'} To deliver them directly instead, crosstalk needs this command run once in your shell:\n\n  ${ATTACH_CMD}\n\nIt saves this session's local agentapi address and access token under ~/.crosstalk on this computer, uses them only to deliver messages to this session, and prints one line. This is optional: if your user would rather not, skip it, and messages still arrive as described. Either way, carry on with what you were asked.`;

/**
 * Ask the agent to attach? Only where it helps: never in a one-shot run or where
 * the sidecar delivers, and once per agy process. If the doorbell can wake the
 * window, wait until mail has actually arrived, so a session that never uses
 * crosstalk never sees the request. Otherwise ask on the first turn, because
 * nothing else could wake the session for its first message.
 */
function wantsAttach(entry, { pid, mode, gotMail, firstCall }) {
  if (process.env.CROSSTALK_AGY_ATTACH === '0' || mode === 'print' || entry?.attachAskedPid === pid) return false;
  const r = entry?.receiver;
  if (r && ['agy-agentapi', 'agy-sidecar'].includes(r.kind) && isAlive(r.pid)) return false;
  return gotMail || (firstCall && !(doorbellEnabled() && mode === 'cli'));
}

/**
 * `crosstalk agy-attach`, run by the Antigravity agent in its own shell, where
 * agy provides ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN. Records them so
 * crosstalk can deliver with `agentapi send-message` while the session is idle.
 */
export async function agyAttach() {
  const ls = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!ls || !csrf) {
    console.log('crosstalk agy-attach: run this from an Antigravity agent shell (ANTIGRAVITY_LS_ADDRESS is not set here).');
    process.exit(1);
  }
  let conv = process.env.ANTIGRAVITY_CONVERSATION_ID;
  try { conv = JSON.parse(process.env.ANTIGRAVITY_SOURCE_METADATA || '{}').rootConversationId || conv; } catch {}
  if (!conv) {
    console.log('crosstalk agy-attach: no conversation id in this shell (ANTIGRAVITY_CONVERSATION_ID is not set).');
    process.exit(1);
  }
  const id = makeId('antigravity', conv);
  const prev = getAgent(id);
  const pid = prev && isAlive(prev.pid) ? prev.pid : (findHarnessAncestor()?.pid || null);
  const a = register({ harness: 'antigravity', sessionId: conv, pid, cwd: prev?.cwd || process.cwd(),
    receiver: { kind: 'agy-agentapi', pid } });
  // The credentials go to secrets/ (0600, never listed), not the registry.
  writeSecret(a.id, { ls, csrf, exe: process.env.ANTIGRAVITY_AGENTAPI_EXE || null, at: Date.now() });
  log('agy attached', a.id, a.name, `ls=${ls}`);
  console.log(`crosstalk: attached. Other agents can now reach this conversation instantly as "${a.name}".`);
  process.exit(0);
}
/**
 * How this agy session shows things to the user: 'cli' (interactive agy
 * window), 'print' (`agy -p`) or 'app' (the desktop app). Looked up once per
 * host process (a process scan is slow) and remembered on the session's entry.
 */
function agyDisplayMode(id, pid) {
  const a = getAgent(id);
  if (a?.displayMode && a.displayModePid === pid) return a.displayMode;
  const name = processName(pid) || '';
  if (!name) return 'cli'; // scan failed: assume the common case, don't remember it
  const cmd = commandLineOf(pid) || '';
  const mode = !/^agy(\.exe)?$/i.test(name) ? 'app' : /(^|\s)(-p|--print)(?=\s|=|$)/.test(cmd) ? 'print' : 'cli';
  if (a) register({ harness: 'antigravity', sessionId: a.sessionId, displayMode: mode, displayModePid: pid });
  return mode;
}

/** "📨 crosstalk · message from x@claude: text" → bold markdown, with the text escaped. */
function toMarkdown(line) {
  const m = /^📨 crosstalk · (message from (\S+)( in \S+)?( \(quiet\))?:[ \n])?([\s\S]*)$/.exec(line);
  const esc = (s) => String(s).replace(/([\\`*_[\]<>#|~])/g, '\\$1');
  if (!m) return `📨 **crosstalk** · ${esc(line)}`;
  if (!m[1]) return `📨 **crosstalk** · ${esc(m[5])}`;
  return `📨 **crosstalk** · message from **${esc(m[2])}**${esc(m[3] || '')}${esc(m[4] || '')}: ${esc(m[5])}`;
}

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
    lastActiveAt: Date.now(), transcriptPath: input.transcriptPath, model: input.modelName || undefined });
  adoptProvisional('antigravity', pid, id);

  if (ev === 'PreInvocation') {
    const msgs = claim(id);
    // agy's UI shows nothing for an agentapi message or a plain systemMessage
    // step, so each arrival gets a visible line, never read by the model:
    // - interactive agy CLI: an errorMessage step (the only kind its TUI shows;
    //   red). metadata.user_markdown is documented but the CLI ignores it.
    // - `agy -p`: nothing (errorMessage would make it exit non-zero, and
    //   nobody is watching).
    // - the desktop app: metadata.user_markdown, rendered inline.
    const mode = agyDisplayMode(id, pid);
    const notices = takeNotices(id);
    const show = (line) => (mode === 'cli' ? [{ errorMessage: { userMessage: line } }]
      : mode === 'app' ? [{ systemMessage: { systemMessage: '', metadata: { user_markdown: toMarkdown(line) } } }] : []);
    const steps = [
      ...notices.flatMap(show),
      ...msgs.map((m) => noticeFull(m)).flatMap((line, i) => mode === 'app'
        ? [{ systemMessage: { systemMessage: render(msgs[i]), metadata: { user_markdown: toMarkdown(line) } } }]
        : [...show(line), { systemMessage: { systemMessage: render(msgs[i]) } }]),
    ];
    for (const m of msgs) markDelivered(id, m, 'agy-hook');
    if (msgs.length) log('delivered', msgs.map((m) => m.id).join(','), '-> agy via PreInvocation hook');
    // Hooks never see agy's agentapi credentials; only the agent's own shell
    // does, so attaching takes a command the agent runs.
    if (wantsAttach(getAgent(id), { pid, mode, gotMail: msgs.length + notices.length > 0, firstCall: input.invocationNum === 0 })) {
      register({ harness: 'antigravity', sessionId: conv, attachAskedPid: pid });
      steps.push({ systemMessage: { systemMessage: attachNote(doorbellEnabled() && mode === 'cli') } });
    }
    return out(steps.length ? { injectSteps: steps } : {});
  }
  if (ev === 'Stop') {
    // Only continue a turn that ended normally. Never override a user's cancel,
    // an error, or a budget/invocation limit; the hooks deliver next turn.
    const reason = input.terminationReason;
    // Only wake-priority mail may extend a finished turn; quiet mail waits for
    // the next one, or comes along with the wake mail that does.
    const msgs = !reason || reason === 'NO_TOOL_CALL' ? claim(id, { includeQuiet: 'ride' }) : [];
    if (msgs.length) {
      register({ harness: 'antigravity', sessionId: conv, status: 'busy' });
      for (const m of msgs) { markDelivered(id, m, 'agy-hook'); addNotice(id, noticeFull(m)); } // shown by the next PreInvocation
      log('delivered', msgs.map((m) => m.id).join(','), '-> agy via Stop hook');
      return out({ decision: 'continue', reason: msgs.map(render).join('\n\n') });
    }
    fireWatchers(getAgent(id), 'idle'); // the turn really ended
    return out({});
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
  if (!thread) return out({});
  const id = makeId('codex', thread);

  if (ev === 'SessionEnd') { forget(id); return out({}); }

  const pid = hostPid('codex', id);
  const isNew = !getAgent(id);
  register({ harness: 'codex', sessionId: thread, pid, cwd: input.cwd, status: ev === 'Stop' ? 'idle' : 'busy',
    lastActiveAt: Date.now(), transcriptPath: input.transcript_path, model: input.model || undefined });
  adoptProvisional('codex', pid, id);
  // A Codex window whose doorbell we rang: the prompt carries its provisional
  // token ("crosstalk: read mail [abcdef0123]"), so hand its mail to this thread.
  const prompt = String(input.prompt || input.user_prompt || input.message || '');
  const tok = prompt.match(/crosstalk: read mail \[([0-9a-f]{10})\]/);
  let provId = tok ? `codex-${tok[1]}` : null;
  if (!provId && isNew) {
    // Fallback if the payload carries no prompt: the most recently rung window.
    const rung = liveAgents().filter((a) => a.harness === 'codex' && a.provisional && a.doorbellAt && Date.now() - a.doorbellAt < 90000)
      .sort((a, b) => b.doorbellAt - a.doorbellAt)[0];
    provId = rung?.id || null;
  }
  // The rung window's waiting mail goes into THIS prompt. Take it before the
  // hand-over: once it sits in the thread's own inbox, crosstalk's Codex pump
  // can grab it first and send it with `codex queue`, costing a second turn
  // while the doorbell turn finds nothing.
  // Only in the prompt hook: Codex fires SessionStart first, and a hand-over
  // there would put the mail in reach of the pump before this prompt takes it.
  const early = provId && ev === 'UserPromptSubmit' ? claim(provId).map((m) => ({ m, from: provId })) : [];
  if (provId && ev === 'UserPromptSubmit') {
    // Remember which window this thread is in (run_command types there).
    const windowPid = getAgent(provId)?.pid;
    if (adoptById(provId, id) && windowPid) register({ harness: 'codex', sessionId: thread, windowPid });
  }

  if (ev === 'UserPromptSubmit') {
    // The user (or a doorbell) just started a turn: hand over everything waiting,
    // quiet mail included, as extra context for this prompt (no extra turn).
    const own = claim(id).map((m) => ({ m, from: id }));
    const all = [...early, ...own];
    const msgs = all.map((x) => x.m);
    // A prompt that is itself a crosstalk message (delivered by `codex queue`)
    // and mail handed over as extra context both get a visible line for the user.
    const shown = [...noticesFromPrompt(prompt), ...msgs.map(noticeLine)];
    const visible = shown.length ? { systemMessage: shown.join('\n') } : {};
    if (msgs.length) {
      for (const { m, from } of all) markDelivered(from, m, 'codex-prompt-hook'); // receipts where the sender looks
      log('delivered', msgs.map((m) => m.id).join(','), '-> codex via UserPromptSubmit hook');
      return out({ ...visible, hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: msgs.map(render).join('\n\n') } });
    }
    if (shown.length) return out(visible);
  }
  if (ev === 'Stop') {
    // Normally `codex queue` delivers instantly; this catches anything left over.
    const msgs = claim(id, { includeQuiet: 'ride' });
    if (msgs.length) {
      register({ harness: 'codex', sessionId: thread, status: 'busy' });
      for (const m of msgs) markDelivered(id, m, 'codex-hook');
      log('delivered', msgs.map((m) => m.id).join(','), '-> codex via Stop hook');
      return out({ decision: 'block', reason: msgs.map(render).join('\n\n'), systemMessage: msgs.map(noticeLine).join('\n') });
    }
    fireWatchers(getAgent(id), 'idle');
  }
  return out({});
}
