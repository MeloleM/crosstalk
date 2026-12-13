#!/usr/bin/env node
// crosstalk: ListAgents + SendMessage across coding-agent harnesses.
import os from 'node:os';
import { runMcpServer } from '../src/mcp.js';
import { agyHook, codexHook, agyAttach } from '../src/hooks.js';
import { runAgySidecar } from '../src/sidecar.js';
import { install, uninstall, installedState } from '../src/install.js';
import { listAgents, formatList, sendMessage, channelAction } from '../src/core.js';
import { getMessage } from '../src/threads.js';
import { typeIntoConsole } from '../src/deliver.js';
import { HOME, log } from '../src/store.js';
import { VERSION } from '../src/version.js';
import { runCommand, formatCommandResult, commandsEnabled, writeConfig } from '../src/commands.js';

const [cmd, ...rest] = process.argv.slice(2);
const flag = (name) => rest.includes(`--${name}`);
const opt = (name) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined; };
const VALUE_FLAGS = ['--only', '--as', '--reply-to', '--file', '--limit', '--wait'];
const positional = () => rest.filter((a, i) => !a.startsWith('--') && !(i > 0 && VALUE_FLAGS.includes(rest[i - 1])));
const opts = (name) => rest.flatMap((a, i) => (a === `--${name}` && rest[i + 1] ? [rest[i + 1]] : []));

const HELP = `crosstalk — message AI coding-agent sessions across harnesses

  crosstalk install [--only claude,antigravity,opencode,codex] [--dry-run]
                                   wire crosstalk into each installed harness
  crosstalk uninstall [--only ...] remove it again
  crosstalk list [--all]           show reachable sessions (--all: also ones without crosstalk)
  crosstalk send <to> <message>    send from this terminal; <to> = name, "a,b" or "#room"
        [--reply-to <id>] [--no-reply] [--file <path>]...
  crosstalk channels               list rooms
  crosstalk history <#room> [--limit N]
  crosstalk show <message id>      print a message in full
  crosstalk poke <pid> <message>   type a message into a console window (Windows fallback)
  crosstalk commands on|off        let agents run slash commands in other windows (off by default)
  crosstalk run <to> </command> [--wait N]
                                   type a slash command into a session's window, print its screen
  crosstalk keys <to> <key>...     press keys there (esc, enter, up, down, tab, ...)
  crosstalk screen <to>            print what a session's window shows
  crosstalk doctor                 show install state and diagnostics

  crosstalk agy-attach             (run inside an Antigravity agent shell) enable instant delivery

  internal: mcp | hook agy|codex | agy-sidecar
State lives in ${HOME}.`;

async function main() {
  switch (cmd) {
    case 'mcp': return runMcpServer();
    case 'hook':
      if (rest[0] === 'agy' || rest[0] === 'antigravity') return agyHook();
      if (rest[0] === 'codex') return codexHook();
      throw new Error(`unknown hook target ${rest[0]}`);
    case 'agy-sidecar': return runAgySidecar();
    case 'agy-attach': return agyAttach();
    case 'install': return install({ only: opt('only')?.split(','), dry: flag('dry-run') });
    case 'uninstall': return uninstall({ only: opt('only')?.split(',') });
    case 'list': case 'ls':
      return console.log(formatList(listAgents({ includeUnmanaged: flag('all') })));
    case 'send': {
      const [to, ...words] = positional();
      if (!to || !words.length) throw new Error('usage: crosstalk send <to> <message>');
      const from = { id: `cli-${os.userInfo().username}`, name: opt('as') || `${os.userInfo().username}@terminal`, harness: 'cli', cwd: process.cwd() };
      const r = await sendMessage({ from, to, text: words.join(' '), waitSeconds: 15,
        replyTo: opt('reply-to') || null, expectsReply: flag('no-reply') ? 'none' : 'open', files: opts('file') });
      if (!r.ok) throw new Error(r.error);
      for (const x of r.results || []) console.log(!x.ok ? `✗ ${x.target}: ${x.error}` : x.delivered ? `delivered to ${x.target} (${x.how})` : `queued for ${x.target} — ${x.how}`);
      if (r.note) console.log(r.note);
      return console.log(`message id ${r.msgId}`);
    }
    case 'channels':
      return console.log(channelAction({ self: { id: `cli-${os.userInfo().username}` }, action: 'list' }));
    case 'history': {
      const [room] = positional();
      if (!room) throw new Error('usage: crosstalk history <#room> [--limit N]');
      return console.log(channelAction({ self: { id: 'cli' }, action: 'history', name: room, limit: Number(opt('limit')) || 20 }));
    }
    case 'show': {
      const [id] = positional();
      if (!id) throw new Error('usage: crosstalk show <message id>');
      const m = getMessage(id);
      if (!m) throw new Error(`no message ${id} (messages are kept for 7 days)`);
      const to = Array.isArray(m.to) ? m.to.join(', ') : m.to;
      console.log(`${m.id}  ${new Date(m.ts).toISOString()}\nfrom: ${m.from?.name || '?'}${m.from?.harness ? ` (${m.from.harness})` : ''}\nto:   ${to || '?'}${m.replyTo ? `\nreply to: ${m.replyTo}` : ''}${m.expectsReply ? `\nexpects reply: ${m.expectsReply}` : ''}\n`);
      return console.log(m.text ?? '(text not stored: sent by an older crosstalk)');
    }
    case 'poke': {
      const [pid, ...words] = positional();
      await typeIntoConsole(Number(pid), words.join(' '));
      return console.log(`typed into the console of pid ${pid}`);
    }
    case 'commands': {
      const [what] = positional();
      if (what === 'on' || what === 'off') writeConfig({ windowCommands: what === 'on' });
      else if (what && what !== 'status') throw new Error('usage: crosstalk commands on|off|status');
      return console.log(`running commands in other windows is ${commandsEnabled() ? 'ON' : 'OFF'}${process.env.CROSSTALK_ALLOW_COMMANDS ? ' (CROSSTALK_ALLOW_COMMANDS is set)' : ''}`);
    }
    case 'run': case 'keys': case 'screen': {
      const [to, ...more] = positional();
      if (!to) throw new Error(`usage: crosstalk ${cmd} <to>${cmd === 'run' ? ' </command>' : cmd === 'keys' ? ' <key>...' : ''}`);
      const from = { id: `cli-${os.userInfo().username}`, name: `${os.userInfo().username}@terminal`, harness: 'cli' };
      let command = null;
      if (cmd === 'run') {
        command = more.join(' ').trim();
        if (!command) throw new Error('usage: crosstalk run <to> </command>');
        // Git Bash turns "/compact" into "C:/Program Files/Git/compact"; "compact" works too.
        const mangled = command.match(/^[A-Za-z]:[\\/].*?[\\/]Git[\\/](.+)$/);
        if (mangled) command = `/${mangled[1]}`;
        if (!command.startsWith('/')) command = `/${command}`;
      }
      const r = await runCommand({ from, to, command, keys: cmd === 'keys' ? more : undefined, waitSeconds: opt('wait') });
      console.log(formatCommandResult(r));
      if (!r.ok) process.exitCode = 1;
      return;
    }
    case 'doctor': {
      console.log(JSON.stringify({ version: VERSION, home: HOME, node: process.version, ...installedState() }, null, 2));
      return console.log('\n' + formatList(listAgents({ includeUnmanaged: true })));
    }
    case undefined: case 'help': case '--help': case '-h': return console.log(HELP);
    case 'version': case '--version': return console.log(VERSION);
    default: throw new Error(`unknown command "${cmd}"\n\n${HELP}`);
  }
}

main().catch((e) => {
  log('cli error', cmd, e.stack || e.message);
  console.error(`crosstalk: ${e.message}`);
  process.exit(1);
});
