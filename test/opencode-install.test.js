// `crosstalk install` for OpenCode, in a temporary home: the plugin files it
// writes load as both a 1.x and a 2.x plugin, and the MCP entry suits both.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-ochome-'));
process.env.USERPROFILE = home; // os.homedir() on Windows
process.env.HOME = home; // and elsewhere
process.env.CROSSTALK_HOME = path.join(home, '.crosstalk');
process.env.CROSSTALK_OPENCODE_VERSION = '2.5.1'; // never run a real `opencode --version` from tests
const { PATHS, parseJsonc } = await import('../src/config-edit.js');
const { default: opencode, pluginFiles, addMcp } = await import('../src/adapters/opencode.js');

const cfgDir = PATHS.opencodeConfig;
const cfgFile = path.join(cfgDir, 'opencode.jsonc');
const plugins = path.join(cfgDir, 'plugins');
const quiet = (fn) => { const log = console.log; console.log = () => {}; try { return fn(); } finally { console.log = log; } };

test('the plugin files: a plugin folder for 2.x, one combined file for 1.18.29+, CrosstalkPlugin only for older 1.x', () => {
  const v2 = pluginFiles('file:///x/src/opencode-plugin.js', '2.5.1');
  assert.deepEqual(Object.keys(v2).sort(), [path.join('crosstalk', 'index.js'), path.join('crosstalk', 'tui.js')].sort(), 'server and TUI parts in ONE folder: 2.x only loads a TUI part beside its server part');
  assert.match(v2[path.join('crosstalk', 'index.js')], /export \{ default \} from "file:\/\/\/x\/src\/opencode-plugin\.js"/);
  assert.match(v2[path.join('crosstalk', 'tui.js')], /export \{ CrosstalkTui as default \}/);
  const v1 = pluginFiles('file:///x/src/opencode-plugin.js', '1.19.0');
  assert.deepEqual(Object.keys(v1), ['crosstalk.js']);
  assert.match(v1['crosstalk.js'], /export \{ CrosstalkPlugin, default \} from "file:\/\/\/x\/src\/opencode-plugin\.js"/);
  assert.deepEqual(Object.keys(pluginFiles('file:///x', null)), ['crosstalk.js'], 'unknown version: the combined file (loads on both)');
  const old = pluginFiles('file:///x', '1.18.28');
  assert.deepEqual(Object.keys(old), ['crosstalk.js']);
  assert.doesNotMatch(old['crosstalk.js'], /default/, 'older 1.x calls every export, and an object is not a function');
});

test('the MCP entry: 1.x flat form (2.x reads it), or inside 2.x mcp.servers when the config uses that', () => {
  const flat = { mcp: { other: { type: 'local', command: ['x'] } } };
  addMcp(flat, ['node', 'cli.js', 'mcp']);
  assert.deepEqual(flat.mcp.crosstalk, { type: 'local', command: ['node', 'cli.js', 'mcp'], enabled: true });
  const v2 = { mcp: { servers: { other: { type: 'local', command: ['x'] } } }, };
  v2.mcp.crosstalk = { type: 'local', command: ['old'], enabled: true };
  addMcp(v2, ['node', 'cli.js', 'mcp']);
  assert.deepEqual(v2.mcp.servers.crosstalk, { type: 'local', command: ['node', 'cli.js', 'mcp'] });
  assert.equal(v2.mcp.crosstalk, undefined, 'one entry, not two');
});

test('install (2.x) writes one plugin folder whose parts load; leftovers from older layouts go; uninstall removes it', async () => {
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(path.join(plugins, 'crosstalk-tui'), { recursive: true });
  fs.writeFileSync(path.join(plugins, 'crosstalk-tui', 'tui.js'), '// old layout');
  fs.writeFileSync(path.join(plugins, 'crosstalk.js'), '// old layout');
  fs.writeFileSync(cfgFile, '{\n  // mine\n  "$schema": "https://opencode.ai/config.json",\n}\n');
  quiet(() => opencode.install(false));

  const cfg = parseJsonc(fs.readFileSync(cfgFile, 'utf8'));
  assert.equal(cfg.mcp.crosstalk.type, 'local');
  assert.deepEqual(cfg.mcp.crosstalk.command.slice(-1), ['mcp']);
  assert.equal(cfg.plugin, undefined, 'auto-discovered: no plugin config key needed');
  assert.deepEqual(opencode.installed(), { plugin: true, tui: true });

  assert.equal(fs.existsSync(path.join(plugins, 'crosstalk.js')), false, 'no second copy for 2.x to load');
  assert.equal(fs.existsSync(path.join(plugins, 'crosstalk-tui')), false, 'the old TUI-only folder is gone');
  const server = await import(pathToFileURL(path.join(plugins, 'crosstalk', 'index.js')).href);
  // OpenCode 2 decodes the default export as { id: string, setup: function }.
  assert.equal(typeof server.default.id, 'string');
  assert.equal(typeof server.default.setup, 'function');
  // OpenCode 1.18.29+ (readV1Plugin): an object with an id and server(), and no tui().
  assert.equal(typeof server.default.server, 'function');
  assert.ok(!('tui' in server.default));
  const tui = await import(pathToFileURL(path.join(plugins, 'crosstalk', 'tui.js')).href);
  assert.equal(tui.default.id, 'crosstalk.tui');
  assert.equal(typeof tui.default.setup, 'function');

  quiet(() => opencode.uninstall());
  assert.deepEqual(opencode.installed(), { plugin: false, tui: false });
  assert.equal(parseJsonc(fs.readFileSync(cfgFile, 'utf8')).mcp.crosstalk, undefined);
});

test('windowOpen: a 2.x folder counts as open only while a window marker for it is alive', async () => {
  const { windowOpen } = await import('../src/adapters/opencode.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-tui-'));
  const a = { opencodeLocation: path.join(home, 'proj') };
  const alive = (pid) => pid === process.pid;
  assert.equal(windowOpen({}, alive, dir), null, 'a 1.x session: unknown');
  assert.equal(windowOpen(a, alive, dir), null, 'the TUI part never ran here: unknown, so nothing is hidden');
  fs.writeFileSync(path.join(dir, '.seen'), '1');
  assert.equal(windowOpen(a, alive, dir), false, 'no window on that folder');
  fs.writeFileSync(path.join(dir, '999999.json'), JSON.stringify({ pid: 999999, directory: a.opencodeLocation }));
  assert.equal(windowOpen(a, alive, dir), false, 'a crashed window does not count');
  assert.equal(fs.existsSync(path.join(dir, '999999.json')), false, 'and its marker is cleaned up');
  fs.writeFileSync(path.join(dir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, directory: a.opencodeLocation.toUpperCase() }));
  assert.equal(windowOpen(a, alive, dir), process.platform === 'win32' ? true : false, 'case-insensitive on Windows');
  fs.writeFileSync(path.join(dir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, directory: a.opencodeLocation + path.sep }));
  assert.equal(windowOpen(a, alive, dir), true, 'trailing separator ignored');
});
