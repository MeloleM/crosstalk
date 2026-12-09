// The harnesses crosstalk knows. One module per harness; everything outside
// src/adapters is harness-agnostic and looks adapters up here.
// To add a harness: copy src/adapters/_template.js, then add it to BUILTIN
// (or call registerAdapter() from your own code) and pass test/conformance.test.js.
import claude from './claude.js';
import antigravity from './antigravity.js';
import opencode from './opencode.js';
import codex from './codex.js';

const BUILTIN = [claude, antigravity, opencode, codex];

/** Live list of adapters (built-ins plus any registered at runtime). */
export const ADAPTERS = [...BUILTIN];

export function adapterFor(id) {
  return ADAPTERS.find((a) => a.id === id) || null;
}

/** Add an adapter, or replace the one with the same id (tests, third-party harnesses). */
export function registerAdapter(adapter) {
  if (!adapter || !adapter.id) throw new Error('registerAdapter needs an adapter with an id');
  const i = ADAPTERS.findIndex((a) => a.id === adapter.id);
  if (i >= 0) ADAPTERS[i] = adapter; else ADAPTERS.push(adapter);
  return adapter;
}

/** Human label for a harness id ('cli' = a person at a terminal). */
export function harnessLabel(id) {
  if (id === 'cli') return 'human (CLI)';
  return adapterFor(id)?.label || id;
}

/** Address suffix for a harness id ("<folder>@agy"). */
export function harnessShort(id) {
  if (id === 'cli') return 'cli';
  return adapterFor(id)?.short || id;
}
