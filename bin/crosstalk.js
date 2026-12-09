#!/usr/bin/env node
// crosstalk: ListAgents + SendMessage across coding-agent harnesses.
import os from 'node:os';
import { runMcpServer } from '../src/mcp.js';
import { agyHook, codexHook, agyAttach } from '../src/hooks.js';
import { runAgySidecar } from '../src/sidecar.js';
import { install, uninstall, installedState } from '../src/install.js';
import { listAgents, formatList, sendMessage } from '../src/core.js';
import { typeIntoConsole, findCodex } from '../src/deliver.js';
import { HOME, log } from '../src/store.js';

const [cmd, ...rest] = process.argv.slice(2);
const flag = (name) => rest.includes(`--${name}`);
const opt = (name) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined; };
const positional = () => rest.filter((a, i) => !a.startsWith('--') && !(i > 0 && ['--only', '--as'].includes(rest[i - 1])));

const HELP = `crosstalk — message AI coding-agent sessions across harnesses

  crosstalk install [--only claude,antigravity,opencode,codex] [--dry-run]
                                   wire crosstalk into each installed harness
  crosstalk uninstall [--only ...] remove it again
  crosstalk list [--all]           show reachable sessions (--all: also ones without crosstalk)
  crosstalk send <to> <message>    send a message from this terminal
  crosstalk poke <pid> <message>   type a message into a console window (Windows fallback)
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
      const from = { id: `cli-${os.userInfo().username}`, name: opt('as') || `${os.userInfo().username}@terminal`, harness: 'cli' };
      const r = await sendMessage({ from, to, text: words.join(' '), waitSeconds: 15 });
      if (!r.ok) throw new Error(r.error);
      return console.log(r.delivered ? `delivered to ${r.target} (${r.how})` : `queued for ${r.target} — ${r.how}`);
    }
    case 'poke': {
      const [pid, ...words] = positional();
      await typeIntoConsole(Number(pid), words.join(' '));
      return console.log(`typed into the console of pid ${pid}`);
    }
    case 'doctor': {
      console.log(JSON.stringify({ home: HOME, node: process.version, codex: findCodex(), ...installedState() }, null, 2));
      return console.log('\n' + formatList(listAgents({ includeUnmanaged: true })));
    }
    case undefined: case 'help': case '--help': case '-h': return console.log(HELP);
    case 'version': case '--version': return console.log('0.2.0');
    default: throw new Error(`unknown command "${cmd}"\n\n${HELP}`);
  }
}

main().catch((e) => {
  log('cli error', cmd, e.stack || e.message);
  console.error(`crosstalk: ${e.message}`);
  process.exit(1);
});
