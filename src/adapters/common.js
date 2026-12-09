// Small pieces shared by adapters (kept here so adapters never import each other).

// The doorbell is typed into a session's window as if by the user, so it must be
// harmless whatever that window is showing: no "y" or "n" (approve/reject keys
// on confirmation prompts), short, and self-explanatory.
export const DOORBELL = 'crosstalk: read mail';

import fs from 'node:fs';

const modelCache = new Map(); // file -> { size, mtimeMs, model }

/**
 * The model a session last used, read from the tail of its transcript (the
 * harnesses record it on every model turn as "model":"<id>"). Cached per file
 * size/mtime, so listing many sessions stays cheap.
 */
export function lastModelIn(file, { bytes = 262144 } = {}) {
  if (!file) return null;
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  const hit = modelCache.get(file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.model;
  let model = null;
  try {
    const fd = fs.openSync(file, 'r');
    const len = Math.min(bytes, st.size);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    fs.closeSync(fd);
    // Placeholders such as Claude Code's "<synthetic>" (written for interrupts
    // and API errors, not by a model) don't name a model: skip them.
    const all = [...buf.toString('utf8').matchAll(/"model"\s*:\s*"([^"<][^"]{1,79})"/g)];
    if (all.length) model = all[all.length - 1][1];
  } catch {}
  modelCache.set(file, { size: st.size, mtimeMs: st.mtimeMs, model });
  return model;
}
