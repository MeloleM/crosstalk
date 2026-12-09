// Shared helpers for adapters' install/uninstall: where things live, how to edit
// a harness's config safely (backup first, JSONC tolerant), how to run its CLI.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HOME, writeJsonAtomic } from './store.js';

export const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const NODE = process.execPath;
export const APP_DIR = path.join(HOME, 'app');

let cliPath = path.join(PKG_ROOT, 'bin', 'crosstalk.js');
/** Absolute path of the crosstalk CLI that harness configs should point at. */
export const cli = () => cliPath;
export const setCli = (p) => { cliPath = p; };

const H = os.homedir();
export const PATHS = {
  home: H,
  claudeDir: path.join(H, '.claude'),
  geminiDir: path.join(H, '.gemini'),
  agyConfig: path.join(H, '.gemini', 'config'),
  opencodeConfig: path.join(H, '.config', 'opencode'),
  codexHome: process.env.CODEX_HOME || path.join(H, '.codex'),
};

export const say = (dry, ...a) => console.log(dry ? '[dry-run]' : '  ✓', ...a);

/** A path that survives `cmd /c` (Windows: 8.3 short form) or `sh -c` (POSIX: single-quoted). */
export function shellSafe(p) {
  if (process.platform !== 'win32') return /[^A-Za-z0-9_./:@%+=,-]/.test(p) ? `'${p.replace(/'/g, "'\\''")}'` : p;
  if (!/\s/.test(p)) return p;
  const r = spawnSync('cmd.exe', ['/d', '/c', `for %I in ("${p}") do @echo %~sI`], { encoding: 'utf8', windowsHide: true });
  const short = (r.stdout || '').trim().split(/\r?\n/).pop();
  return short && !/\s/.test(short) ? short : `"${p}"`;
}

/** The command line a harness hook runs: `node <cli> hook <target>`. */
export const hookCmd = (target) => `node ${shellSafe(cli())} hook ${target}`;

export function backup(file) {
  if (!fs.existsSync(file)) return;
  const dir = path.join(HOME, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, `${path.basename(path.dirname(file))}-${path.basename(file)}.${new Date().toISOString().replace(/[:.]/g, '-')}`);
  fs.copyFileSync(file, dest);
}

/** Parse JSON with comments / trailing commas (OpenCode's .jsonc). */
export function parseJsonc(text) {
  let out = '';
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (inStr) { out += c; if (c === '\\') { out += n; i++; } else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === '/' && n === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n'; continue; }
    if (c === '/' && n === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++; i++; continue; }
    out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

/** Read-modify-write a JSON(C) config file; the mutator returns false for "no change". */
export function editJson(file, mutate, { dry, jsonc = false } = {}) {
  const exists = fs.existsSync(file);
  const data = exists ? (jsonc ? parseJsonc(fs.readFileSync(file, 'utf8')) : JSON.parse(fs.readFileSync(file, 'utf8'))) : {};
  const changed = mutate(data);
  if (changed === false || dry) return;
  backup(file);
  writeJsonAtomic(file, data);
}

// The harness CLIs are .cmd/.ps1 shims on Windows, so they need a shell there.
// Arguments are fixed strings from adapter code (paths quoted by q), never user input.
export function run(cmd, args) {
  const r = process.platform === 'win32'
    ? spawnSync([cmd, ...args].join(' '), { encoding: 'utf8', shell: true, windowsHide: true })
    : spawnSync(cmd, args, { encoding: 'utf8' });
  return { ok: r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}`.trim() };
}
export const q = (s) => (process.platform === 'win32' && /\s/.test(s) ? `"${s}"` : s);
