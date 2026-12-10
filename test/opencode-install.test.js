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

test('the plugin files: both entry points for 1.18.29+ and 2.x, CrosstalkPlugin only for older 1.x', () => {
  const modern = pluginFiles('file:///x/src/opencode-plugin.js', '2.5.1');
  assert.deepEqual(Object.keys(modern).sort(), [path.join('crosstalk-tui', 'tui.js'), 'crosstalk.js'].sort());
  assert.match(modern['crosstalk.js'], /export \{ CrosstalkPlugin, default \} from "file:\/\/\/x\/src\/opencode-plugin\.js"/);
  assert.match(modern[path.join('crosstalk-tui', 'tui.js')], /export \{ CrosstalkTui as default \}/);
  assert.deepEqual(Object.keys(pluginFiles('file:///x', '1.19.0')).length, 2);
  assert.deepEqual(Object.keys(pluginFiles('file:///x', null)).length, 2, 'unknown version: the modern files');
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

test('install writes files that load as a 1.x and a 2.x plugin; uninstall removes them', async () => {
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(cfgFile, '{\n  // mine\n  "$schema": "https://opencode.ai/config.json",\n}\n');
  quiet(() => opencode.install(false));

  const cfg = parseJsonc(fs.readFileSync(cfgFile, 'utf8'));
  assert.equal(cfg.mcp.crosstalk.type, 'local');
  assert.deepEqual(cfg.mcp.crosstalk.command.slice(-1), ['mcp']);
  assert.equal(cfg.plugin, undefined, 'auto-discovered: no plugin config key needed');
  assert.deepEqual(opencode.installed(), { plugin: true, tui: true });

  const server = await import(pathToFileURL(path.join(plugins, 'crosstalk.js')).href);
  // OpenCode 2 decodes the default export as { id: string, setup: function }.
  assert.equal(typeof server.default.id, 'string');
  assert.equal(typeof server.default.setup, 'function');
  // OpenCode 1.18.29+ (readV1Plugin): an object with an id and server(), and no tui().
  assert.equal(typeof server.default.server, 'function');
  assert.ok(!('tui' in server.default));
  // Older 1.x calls the named function.
  assert.equal(typeof server.CrosstalkPlugin, 'function');
  const tui = await import(pathToFileURL(path.join(plugins, 'crosstalk-tui', 'tui.js')).href);
  assert.equal(tui.default.id, 'crosstalk.tui');
  assert.equal(typeof tui.default.setup, 'function');

  quiet(() => opencode.uninstall());
  assert.deepEqual(opencode.installed(), { plugin: false, tui: false });
  assert.equal(parseJsonc(fs.readFileSync(cfgFile, 'utf8')).mcp.crosstalk, undefined);
});
