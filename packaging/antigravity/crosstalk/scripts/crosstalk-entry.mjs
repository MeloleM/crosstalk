#!/usr/bin/env node
// Cross-platform plugin entrypoint for Antigravity (MCP server, hooks, sidecar).
// Resolves the crosstalk CLI in order:
//   1. Bundled copy inside this plugin (./vendor/bin/crosstalk.js)
//   2. Explicit CROSSTALK_CLI environment variable
//   3. Monorepo checkout (../../../bin/crosstalk.js, when loaded in-place)
//   4. Recorded install path in ~/.crosstalk/install.json
//   5. `crosstalk` binary on PATH (e.g. `npm link` or `npm i -g @melolem/crosstalk`)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PLUGIN_ROOT = process.env.PLUGIN_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME = process.env.CROSSTALK_HOME || path.join(os.homedir(), '.crosstalk');

function resolveCliJs() {
  const candidates = [
    path.join(PLUGIN_ROOT, 'vendor', 'bin', 'crosstalk.js'),
    process.env.CROSSTALK_CLI,
    path.resolve(PLUGIN_ROOT, '..', '..', '..', 'bin', 'crosstalk.js'),
  ];
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(HOME, 'install.json'), 'utf8'));
    if (meta && typeof meta.cli === 'string') candidates.push(meta.cli);
  } catch {}
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return path.resolve(c);
  }
  return null;
}

async function main() {
  const cliJs = resolveCliJs();
  if (cliJs) {
    // Load in-process so stdin/stdout, exit codes, and ppid match direct invocation.
    await import(pathToFileURL(cliJs).href);
    return;
  }

  // Fallback to `crosstalk` on PATH (installed via `npm link` or `npm i -g @melolem/crosstalk`).
  const bin = process.platform === 'win32' ? 'crosstalk.cmd' : 'crosstalk';
  const child = spawn(bin, process.argv.slice(2), {
    stdio: 'inherit',
    windowsHide: true,
    shell: process.platform === 'win32',
  });
  child.on('error', () => {
    if (process.argv[2] === 'hook') {
      // Fail open cleanly so Antigravity hooks never break a session.
      process.stdout.write('{}', () => process.exit(0));
      return;
    }
    console.error(
      'crosstalk plugin: could not locate bin/crosstalk.js. ' +
      'Run `npm link` in the crosstalk repo, install `@melolem/crosstalk` globally, ' +
      'or set CROSSTALK_CLI to the path of bin/crosstalk.js.'
    );
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    process.exit(code ?? 1);
  });
}

main();
