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
    // One CIM query for everything, command lines included, so callers never
    // need a second (slow) PowerShell round trip.
    const ps = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.Name)`t$(($_.CommandLine -replace '[\\r\\n\\t]',' '))\" }"],
    { encoding: 'utf8', windowsHide: true, timeout: 20000, maxBuffer: 32 << 20 });
    for (const line of (ps.stdout || '').split(/\r?\n/)) {
      const [pid, ppid, name, ...cmd] = line.split('\t');
      if (pid && ppid) table.set(Number(pid), { pid: Number(pid), ppid: Number(ppid), name: (name || '').trim(), cmd: cmd.join('\t').trim() });
    }
  } else {
    // `comm` is truncated (15 chars on Linux) and is just "node"/"bun" for
    // JS-based CLIs, so also read the full command line and, for runtimes,
    // take the harness name from the script being run.
    const ps = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,args='], { encoding: 'utf8', timeout: 10000, maxBuffer: 32 << 20 });
    for (const line of (ps.stdout || '').split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)(.*)$/);
      if (!m) continue;
      let name = m[3].split('/').pop();
      if (/^(node|bun|deno)$/i.test(name)) {
        const script = (m[4].trim().split(/\s+/)[0] || '').split('/');
        const hit = script.find((part) => /^(claude|codex|opencode|agy)(\.js)?$/i.test(part)) || script.slice(-3).find((p) => /^(claude-code|codex|opencode-ai)$/.test(p));
        if (hit) name = hit.replace(/\.js$/, '').replace(/^claude-code$/, 'claude').replace(/^opencode-ai$/, 'opencode');
      }
      table.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), name, cmd: `${m[3]}${m[4]}`.trim() });
    }
  }
  if (table.size) cache = { at: Date.now(), table }; // never cache a failed/timed-out scan
  return table;
}

/** Full command line of one process ('' if unavailable); comes from the cached process scan. */
export function commandLineOf(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return '';
  return processTable().get(pid)?.cmd || '';
}

/** Executable name of a process ('' if unknown). */
export function processName(pid) {
  return processTable().get(pid)?.name || '';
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

let selfHost; // our own host process never changes, so scan for it once

/** Nearest ancestor that is a known harness binary: { harness, pid, name } or null. */
export function findHarnessAncestor(pid = process.pid) {
  if (pid === process.pid && selfHost !== undefined && (!selfHost || isAlive(selfHost.pid))) return selfHost;
  let found = null;
  for (const p of ancestors(pid)) {
    const hit = HARNESS_EXES.find((h) => h.re.test(p.name));
    if (hit) { found = { harness: hit.harness, pid: p.pid, name: p.name }; break; }
  }
  if (pid === process.pid) selfHost = found;
  return found;
}

/**
 * Running harness processes. role is 'daemon' for background servers that host
 * no window of their own (Codex's shared app-server), else 'tui'.
 */
export function harnessProcesses() {
  const out = [];
  for (const p of processTable().values()) {
    const hit = HARNESS_EXES.find((h) => h.re.test(p.name));
    if (!hit) continue;
    const role = hit.harness === 'codex' && /\bapp-server\b/.test(p.cmd || '') ? 'daemon' : 'tui';
    out.push({ harness: hit.harness, pid: p.pid, ppid: p.ppid, name: p.name, role });
  }
  return out;
}
