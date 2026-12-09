// The crosstalk version this process was started with, and the one installed on
// disk now. A long-running receiver keeps the code it loaded at startup, so the
// two differ after an upgrade until that session restarts.
import fs from 'node:fs';

const PKG = new URL('../package.json', import.meta.url);

export const VERSION = JSON.parse(fs.readFileSync(PKG, 'utf8')).version;

export function installedVersion() {
  try { return JSON.parse(fs.readFileSync(PKG, 'utf8')).version; } catch { return VERSION; }
}

/** -1 / 0 / 1 for dotted numeric versions ("0.5.1" vs "0.6.0"). */
export function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}
