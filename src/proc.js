// Process helpers: liveness and ancestry (which harness process am I running under?).
import { spawnSync } from 'node:child_process';

export function isAlive(pid) {
  if (!pid || !Number.isInteger(Number(pid))) return false;
  try { process.kill(Number(pid), 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

let cache = { at: 0, table: null };

/** Map pid -> { pid, ppid, name } for every process, cached for a few seconds. */
export function processTable({ maxAgeMs = 5000 } = {}) {
  if (cache.table && Date.now() - cache.at < maxAgeMs) return cache.table;
  const table = new Map();
  if (process.platform === 'win32') {
    const ps = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.Name)" }'],
    { encoding: 'utf8', windowsHide: true, timeout: 20000 });
    for (const line of (ps.stdout || '').split(/\r?\n/)) {
      const [pid, ppid, name] = line.split('\t');
      if (pid && ppid) table.set(Number(pid), { pid: Number(pid), ppid: Number(ppid), name: (name || '').trim() });
    }
  } else {
    const ps = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,comm='], { encoding: 'utf8', timeout: 10000 });
    for (const line of (ps.stdout || '').split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
      if (m) table.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), name: m[3].split('/').pop() });
    }
  }
  if (table.size) cache = { at: Date.now(), table }; // never cache a failed/timed-out scan
  return table;
}

/** Ancestors of a pid, nearest first (excluding the pid itself). */
export function ancestors(pid = process.pid) {
  const table = processTable();
  const out = [];
  const seen = new Set([pid]);
  let cur = table.get(pid);
  while (cur && cur.ppid && !seen.has(cur.ppid)) {
    seen.add(cur.ppid);
    const parent = table.get(cur.ppid);
    if (!parent) break;
    out.push(parent);
    cur = parent;
  }
  return out;
}

const HARNESS_EXES = [
  { harness: 'antigravity', re: /^(agy|antigravity)(\.exe)?$/i }, // CLI, and the desktop app
  { harness: 'opencode', re: /^opencode(\.exe)?$/i },
  { harness: 'codex', re: /^codex(\.exe)?$/i },
  { harness: 'claude', re: /^claude(\.exe)?$/i },
];

/** Nearest ancestor that is a known harness binary: { harness, pid, name } or null. */
export function findHarnessAncestor(pid = process.pid) {
  for (const p of ancestors(pid)) {
    const hit = HARNESS_EXES.find((h) => h.re.test(p.name));
    if (hit) return { harness: hit.harness, pid: p.pid, name: p.name };
  }
  return null;
}

/** Running harness processes (for listing sessions crosstalk is not loaded in). */
export function harnessProcesses() {
  const out = [];
  for (const p of processTable().values()) {
    const hit = HARNESS_EXES.find((h) => h.re.test(p.name));
    if (hit) out.push({ harness: hit.harness, pid: p.pid, ppid: p.ppid, name: p.name });
  }
  return out;
}
