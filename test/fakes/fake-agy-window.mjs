// A stand-in for an interactive agy window: history, an input line between two
// rules, and a menu that opens while a "/" command is typed (pushing history
// off the top). On Enter it records the line and, like agy, runs crosstalk's
// hooks around the "turn". Usage: <node> fake-agy-window.mjs <cli> <conversation> <log>
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const [cli, conversationId, logFile] = process.argv.slice(2);
const record = (o) => fs.appendFileSync(logFile, JSON.stringify(o) + '\n');
const rule = '─'.repeat(60);
const history = ['Antigravity CLI (fake)'];
let input = '';
function draw() {
  const menu = input.startsWith('/') ? ['', `> ${input}  a matching command`, '  /other  another command', '  enter Select · esc Cancel'] : [];
  const below = [rule, `> ${input}`, rule, ...menu, '? for shortcuts'];
  const room = Math.max(1, Math.min(14, process.stdout.rows || 14) - below.length);
  process.stdout.write(`\x1b[2J\x1b[H${[...history.slice(-room), ...below].join('\r\n')}`);
}
const hook = (payload) => JSON.parse(spawnSync(process.execPath, [cli, 'hook', 'agy'], { input: JSON.stringify({ conversationId, cwd: process.cwd(), ...payload }), encoding: 'utf8', env: process.env, windowsHide: true }).stdout || '{}');
function submit() {
  const line = input;
  input = '';
  history.push(`> ${line}`, '  ⎿  done');
  draw();
  const pre = line.startsWith('/') ? null : hook({ hookEventName: 'PreInvocation', invocationNum: 0 });
  record({ line, steps: pre?.injectSteps || [] });
  if (pre) hook({ hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL' });
}
process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  for (const ch of d) {
    if (ch === '\r') submit();
    else if (ch === '\b' || ch === '\x7f') input = input.slice(0, -1);
    else if (ch >= ' ') input += ch;
  }
  draw();
});
draw();
record({ ready: process.pid });
