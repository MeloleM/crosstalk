// `crosstalk install` / `crosstalk uninstall`: wire crosstalk into each harness
// through its own supported configuration (each adapter's install/uninstall).
// Every file touched is backed up first, to ~/.crosstalk/backups.
import fs from 'node:fs';
import path from 'node:path';
import { HOME, ensureDirs, readJson, writeJsonAtomic } from './store.js';
import { PKG_ROOT, APP_DIR, NODE, cli, setCli } from './config-edit.js';
import { ADAPTERS, adapterFor } from './adapters/index.js';

/**
 * Harness configs store an absolute path to crosstalk. When we run from a
 * throwaway location (an `npx` cache), copy ourselves to ~/.crosstalk/app
 * first so those paths keep working after the cache is cleaned.
 */
function stabilize() {
  const ephemeral = /[\\/](_npx|npm-cache|\.npm)[\\/]/i.test(PKG_ROOT) || process.env.CROSSTALK_COPY === '1';
  if (!ephemeral || PKG_ROOT === APP_DIR) return;
  fs.rmSync(APP_DIR, { recursive: true, force: true });
  for (const d of ['bin', 'src', 'protocol']) {
    if (fs.existsSync(path.join(PKG_ROOT, d))) fs.cpSync(path.join(PKG_ROOT, d), path.join(APP_DIR, d), { recursive: true });
  }
  for (const f of ['package.json', 'README.md', 'LICENSE']) {
    if (fs.existsSync(path.join(PKG_ROOT, f))) fs.copyFileSync(path.join(PKG_ROOT, f), path.join(APP_DIR, f));
  }
  setCli(path.join(APP_DIR, 'bin', 'crosstalk.js'));
  console.log(`  ✓ copied crosstalk to ${APP_DIR} (running from a temporary npx cache)`);
}

const pick = (only) => (only && only.length ? only : ADAPTERS.map((a) => a.id));

export function install({ only, dry = false } = {}) {
  ensureDirs();
  if (!dry) stabilize();
  const names = pick(only);
  console.log(`crosstalk install (${cli()})`);
  for (const n of names) {
    const a = adapterFor(n);
    if (!a) { console.log(`  ? unknown harness "${n}" (choose from ${ADAPTERS.map((x) => x.id).join(', ')})`); continue; }
    if (!a.present()) { console.log(`  - ${n}: not found on this machine, skipped`); continue; }
    try { a.install(dry); } catch (e) { console.log(`  ✗ ${n}: ${e.message}`); }
  }
  if (!dry) writeJsonAtomic(path.join(HOME, 'install.json'), { cli: cli(), node: NODE, at: new Date().toISOString(), harnesses: names });
  console.log('\nRestart running sessions (or start new ones) so they load crosstalk. Backups of edited files: ' + path.join(HOME, 'backups'));
}

export function uninstall({ only } = {}) {
  for (const n of pick(only)) { try { adapterFor(n)?.uninstall(); } catch (e) { console.log(`  ✗ ${n}: ${e.message}`); } }
  if (!only || !only.length) {
    fs.rmSync(APP_DIR, { recursive: true, force: true });
    fs.rmSync(path.join(HOME, 'install.json'), { force: true });
  }
}

export function installedState() {
  const out = { install: readJson(path.join(HOME, 'install.json')) };
  for (const a of ADAPTERS) { try { out[a.id] = a.installed ? a.installed() : {}; } catch (e) { out[a.id] = { error: e.message }; } }
  return out;
}
