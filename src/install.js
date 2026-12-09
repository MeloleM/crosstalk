// `crosstalk install` / `crosstalk uninstall`: wire crosstalk into each harness
// through its own supported configuration. Every file touched is backed up first.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HOME, ensureDirs, readJson, writeJsonAtomic } from './store.js';

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let CLI = path.join(PKG_ROOT, 'bin', 'crosstalk.js');
const NODE = process.execPath;
const APP_DIR = path.join(HOME, 'app');

/**
 * Harness configs store an absolute path to crosstalk. When we run from a
 * throwaway location (an `npx` cache), copy ourselves to ~/.crosstalk/app
 * first so those paths keep working after the cache is cleaned.
 */
function stabilize() {
  const ephemeral = /[\\/](_npx|npm-cache|\.npm)[\\/]/i.test(PKG_ROOT) || process.env.CROSSTALK_COPY === '1';
  if (!ephemeral || PKG_ROOT === APP_DIR) return;
  fs.rmSync(APP_DIR, { recursive: true, force: true });
  for (const d of ['bin', 'src']) fs.cpSync(path.join(PKG_ROOT, d), path.join(APP_DIR, d), { recursive: true });
  for (const f of ['package.json', 'README.md', 'LICENSE']) {
    if (fs.existsSync(path.join(PKG_ROOT, f))) fs.copyFileSync(path.join(PKG_ROOT, f), path.join(APP_DIR, f));
  }
  CLI = path.join(APP_DIR, 'bin', 'crosstalk.js');
  console.log(`  ✓ copied crosstalk to ${APP_DIR} (running from a temporary npx cache)`);
}
const H = os.homedir();
const P = {
  claudeDir: path.join(H, '.claude'),
  agyConfig: path.join(H, '.gemini', 'config'),
  opencodeConfig: path.join(H, '.config', 'opencode'),
  codexHome: process.env.CODEX_HOME || path.join(H, '.codex'),
};

const say = (dry, ...a) => console.log(dry ? '[dry-run]' : '  ✓', ...a);

/** A path that survives `cmd /c` (Windows: 8.3 short form) or `sh -c` (POSIX: single-quoted). */
function shellSafe(p) {
  if (process.platform !== 'win32') return /[^A-Za-z0-9_./:@%+=,-]/.test(p) ? `'${p.replace(/'/g, "'\\''")}'` : p;
  if (!/\s/.test(p)) return p;
  const r = spawnSync('cmd.exe', ['/d', '/c', `for %I in ("${p}") do @echo %~sI`], { encoding: 'utf8', windowsHide: true });
  const short = (r.stdout || '').trim().split(/\r?\n/).pop();
  return short && !/\s/.test(short) ? short : `"${p}"`;
}
const hookCmd = (harness) => `node ${shellSafe(CLI)} hook ${harness}`;

function backup(file) {
  if (!fs.existsSync(file)) return;
  const dir = path.join(HOME, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, `${path.basename(path.dirname(file))}-${path.basename(file)}.${new Date().toISOString().replace(/[:.]/g, '-')}`);
  fs.copyFileSync(file, dest);
}

/** Parse JSON with comments / trailing commas (OpenCode's .jsonc). */
function parseJsonc(text) {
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

function editJson(file, mutate, { dry, jsonc = false } = {}) {
  const exists = fs.existsSync(file);
  const data = exists ? (jsonc ? parseJsonc(fs.readFileSync(file, 'utf8')) : JSON.parse(fs.readFileSync(file, 'utf8'))) : {};
  const changed = mutate(data);
  if (changed === false || dry) return;
  backup(file);
  writeJsonAtomic(file, data);
}

// The harness CLIs are .cmd/.ps1 shims on Windows, so they need a shell there.
// Arguments are fixed strings from this file (paths quoted by q), never user input.
function run(cmd, args) {
  const r = process.platform === 'win32'
    ? spawnSync([cmd, ...args].join(' '), { encoding: 'utf8', shell: true, windowsHide: true })
    : spawnSync(cmd, args, { encoding: 'utf8' });
  return { ok: r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}`.trim() };
}
const q = (s) => (process.platform === 'win32' && /\s/.test(s) ? `"${s}"` : s);

// ---------------------------------------------------------------- per harness
const harnesses = {
  claude: {
    present: () => fs.existsSync(P.claudeDir),
    install(dry) {
      if (/\bcrosstalk@/.test(run('claude', ['plugin', 'list']).out)) {
        return say(dry, 'Claude Code: the crosstalk plugin is installed, so no separate MCP server is added');
      }
      if (dry) return say(dry, `claude mcp add --scope user crosstalk -- ${NODE} ${CLI} mcp`);
      run('claude', ['mcp', 'remove', '--scope', 'user', 'crosstalk']);
      const r = run('claude', ['mcp', 'add', '--scope', 'user', 'crosstalk', '--', q(NODE), q(CLI), 'mcp']);
      if (!r.ok) throw new Error(`claude mcp add failed: ${r.out}`);
      say(dry, 'Claude Code: MCP server "crosstalk" added at user scope');
    },
    uninstall() { run('claude', ['mcp', 'remove', '--scope', 'user', 'crosstalk']); say(false, 'Claude Code: MCP server removed'); },
  },

  antigravity: {
    present: () => fs.existsSync(path.join(H, '.gemini')),
    install(dry) {
      fs.mkdirSync(P.agyConfig, { recursive: true });
      editJson(path.join(P.agyConfig, 'mcp_config.json'), (d) => {
        d.mcpServers = d.mcpServers || {};
        d.mcpServers.crosstalk = { command: NODE, args: [CLI, 'mcp'] };
      }, { dry });
      say(dry, 'Antigravity: MCP server added to ~/.gemini/config/mcp_config.json');
      editJson(path.join(P.agyConfig, 'hooks.json'), (d) => {
        const h = { type: 'command', command: hookCmd('agy'), timeout: 15 };
        d.crosstalk = { SessionStart: [h], PreInvocation: [h], Stop: [h] };
      }, { dry });
      say(dry, 'Antigravity: hooks added to ~/.gemini/config/hooks.json (session registry + delivery at turn boundaries)');
      const sc = path.join(P.agyConfig, 'sidecars', 'crosstalk');
      if (!dry) {
        fs.mkdirSync(sc, { recursive: true });
        writeJsonAtomic(path.join(sc, 'sidecar.json'), {
          command: NODE, args: [CLI, 'agy-sidecar'], restart_policy: 'always', display_name: 'crosstalk',
          description: 'Delivers crosstalk messages from other agent harnesses into this Antigravity session (agentapi send-message).',
        });
      }
      editJson(path.join(P.agyConfig, 'config.json'), (d) => {
        d.sidecars = d.sidecars || {};
        d.sidecars.crosstalk = { enabled: true };
      }, { dry });
      say(dry, 'Antigravity: sidecar "crosstalk" created and enabled (instant delivery; applies to agy sessions started from now on)');
    },
    uninstall() {
      editJson(path.join(P.agyConfig, 'mcp_config.json'), (d) => { if (!d.mcpServers?.crosstalk) return false; delete d.mcpServers.crosstalk; });
      editJson(path.join(P.agyConfig, 'hooks.json'), (d) => { if (!d.crosstalk) return false; delete d.crosstalk; });
      editJson(path.join(P.agyConfig, 'config.json'), (d) => { if (!d.sidecars?.crosstalk) return false; delete d.sidecars.crosstalk; });
      fs.rmSync(path.join(P.agyConfig, 'sidecars', 'crosstalk'), { recursive: true, force: true });
      say(false, 'Antigravity: MCP server, hooks and sidecar removed');
    },
  },

  opencode: {
    present: () => fs.existsSync(P.opencodeConfig),
    install(dry) {
      fs.mkdirSync(P.opencodeConfig, { recursive: true });
      const cfg = ['opencode.jsonc', 'opencode.json'].map((f) => path.join(P.opencodeConfig, f)).find(fs.existsSync)
        || path.join(P.opencodeConfig, 'opencode.json');
      editJson(cfg, (d) => {
        d.mcp = d.mcp || {};
        d.mcp.crosstalk = { type: 'local', command: [NODE, CLI, 'mcp'], enabled: true };
      }, { dry, jsonc: true });
      say(dry, `OpenCode: MCP server added to ${cfg}`);
      const pluginFile = path.join(P.opencodeConfig, 'plugins', 'crosstalk.js');
      const target = pathToFileURL(path.resolve(path.dirname(CLI), '..', 'src', 'opencode-plugin.js')).href;
      if (!dry) {
        fs.mkdirSync(path.dirname(pluginFile), { recursive: true });
        fs.writeFileSync(pluginFile, `// crosstalk: cross-harness agent messaging (generated by \`crosstalk install\`)\nexport { CrosstalkPlugin } from ${JSON.stringify(target)};\n`);
      }
      say(dry, `OpenCode: plugin written to ${pluginFile}`);
    },
    uninstall() {
      for (const f of ['opencode.jsonc', 'opencode.json']) {
        const file = path.join(P.opencodeConfig, f);
        if (fs.existsSync(file)) editJson(file, (d) => { if (!d.mcp?.crosstalk) return false; delete d.mcp.crosstalk; }, { jsonc: true });
      }
      fs.rmSync(path.join(P.opencodeConfig, 'plugins', 'crosstalk.js'), { force: true });
      say(false, 'OpenCode: MCP server and plugin removed');
    },
  },

  codex: {
    present: () => fs.existsSync(P.codexHome) || run('codex', ['--version']).ok,
    install(dry) {
      if (!dry) {
        run('codex', ['mcp', 'remove', 'crosstalk']);
        const r = run('codex', ['mcp', 'add', 'crosstalk', '--', q(NODE), q(CLI), 'mcp']);
        if (!r.ok) throw new Error(`codex mcp add failed: ${r.out}`);
        // Codex asks approval for each MCP tool and fails the call when it cannot
        // prompt (e.g. inside a code-mode cell); pre-approve all of crosstalk's tools.
        const toml = path.join(P.codexHome, 'config.toml');
        let text = fs.existsSync(toml) ? fs.readFileSync(toml, 'utf8') : '';
        const add = ['list_agents', 'send_message', 'watch_agent', 'channel', 'read_messages', 'whoami']
          .filter((t) => !text.includes(`[mcp_servers.crosstalk.tools.${t}]`))
          .map((t) => `\n[mcp_servers.crosstalk.tools.${t}]\napproval_mode = "approve"\n`).join('');
        if (add) { backup(toml); fs.writeFileSync(toml, text + add); }
      }
      say(dry, 'Codex: MCP server "crosstalk" added, its tools pre-approved in config.toml');
      fs.mkdirSync(P.codexHome, { recursive: true });
      editJson(path.join(P.codexHome, 'hooks.json'), (d) => {
        d.hooks = d.hooks || {};
        const entry = { hooks: [{ type: 'command', command: hookCmd('codex'), timeout: 15 }] };
        for (const ev of ['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd']) {
          d.hooks[ev] = (d.hooks[ev] || []).filter((g) => !JSON.stringify(g).includes(' hook codex'));
          d.hooks[ev].push(entry);
        }
      }, { dry });
      say(dry, 'Codex: hooks added to ~/.codex/hooks.json — approve them once with /hooks inside Codex');
    },
    uninstall() {
      run('codex', ['mcp', 'remove', 'crosstalk']);
      const toml = path.join(P.codexHome, 'config.toml');
      if (fs.existsSync(toml)) {
        const text = fs.readFileSync(toml, 'utf8');
        const stripped = text.replace(/\n?\[mcp_servers\.crosstalk\.tools\.[a-z_]+\]\napproval_mode = "[a-z]+"\n/g, '');
        if (stripped !== text) { backup(toml); fs.writeFileSync(toml, stripped); }
      }
      const file = path.join(P.codexHome, 'hooks.json');
      if (fs.existsSync(file)) {
        editJson(file, (d) => {
          for (const ev of Object.keys(d.hooks || {})) {
            d.hooks[ev] = d.hooks[ev].filter((g) => !JSON.stringify(g).includes(' hook codex'));
            if (!d.hooks[ev].length) delete d.hooks[ev];
          }
        });
      }
      say(false, 'Codex: MCP server and hooks removed');
    },
  },
};

export function install({ only, dry = false } = {}) {
  ensureDirs();
  if (!dry) stabilize();
  const names = only && only.length ? only : Object.keys(harnesses);
  console.log(`crosstalk install (${CLI})`);
  for (const n of names) {
    const h = harnesses[n];
    if (!h) { console.log(`  ? unknown harness "${n}" (choose from ${Object.keys(harnesses).join(', ')})`); continue; }
    if (!h.present()) { console.log(`  - ${n}: not found on this machine, skipped`); continue; }
    try { h.install(dry); } catch (e) { console.log(`  ✗ ${n}: ${e.message}`); }
  }
  if (!dry) writeJsonAtomic(path.join(HOME, 'install.json'), { cli: CLI, node: NODE, at: new Date().toISOString(), harnesses: names });
  console.log('\nRestart running sessions (or start new ones) so they load crosstalk. Backups of edited files: ' + path.join(HOME, 'backups'));
}

export function uninstall({ only } = {}) {
  const names = only && only.length ? only : Object.keys(harnesses);
  for (const n of names) { try { harnesses[n]?.uninstall(); } catch (e) { console.log(`  ✗ ${n}: ${e.message}`); } }
  if (!only || !only.length) {
    fs.rmSync(APP_DIR, { recursive: true, force: true });
    fs.rmSync(path.join(HOME, 'install.json'), { force: true });
  }
}

export function installedState() {
  return {
    install: readJson(path.join(HOME, 'install.json')),
    antigravity: {
      mcp: !!readJson(path.join(P.agyConfig, 'mcp_config.json'))?.mcpServers?.crosstalk,
      hooks: !!readJson(path.join(P.agyConfig, 'hooks.json'))?.crosstalk,
      sidecar: !!readJson(path.join(P.agyConfig, 'config.json'))?.sidecars?.crosstalk?.enabled,
    },
    opencode: { plugin: fs.existsSync(path.join(P.opencodeConfig, 'plugins', 'crosstalk.js')) },
    codex: { hooks: fs.existsSync(path.join(P.codexHome, 'hooks.json')) && fs.readFileSync(path.join(P.codexHome, 'hooks.json'), 'utf8').includes('hook codex') },
  };
}
