// Window control: type into another session's terminal window and read back
// what its screen shows, as if the user sat at it. Windows only: it attaches to
// the target's console (AttachConsole), writes key events into its input
// (WriteConsoleInput) and reads the visible part of its screen buffer
// (ReadConsoleOutputCharacter). Works for windows hosted by conhost, Windows
// Terminal and VS Code's terminal (both run a pseudo-console that keeps the
// screen). A harness whose UI is not a console (a VS Code chat tab, a desktop
// app) can't be reached this way.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

// Keys a caller may press by name: [virtual key, scan code, character, flags].
// No Ctrl combinations (Ctrl+C / Ctrl+D quit most harnesses), no Shift+Tab (it
// cycles permission modes in Claude Code and Antigravity) and no Space (it
// toggles settings in menus, e.g. disconnects an MCP server in OpenCode).
const ENHANCED = 0x0100;
export const KEYS = {
  enter: [0x0D, 0x1C, 13, 0], esc: [0x1B, 0x01, 27, 0], tab: [0x09, 0x0F, 9, 0],
  backspace: [0x08, 0x0E, 8, 0],
  up: [0x26, 0x48, 0, ENHANCED], down: [0x28, 0x50, 0, ENHANCED], left: [0x25, 0x4B, 0, ENHANCED], right: [0x27, 0x4D, 0, ENHANCED],
  home: [0x24, 0x47, 0, ENHANCED], end: [0x23, 0x4F, 0, ENHANCED], pageup: [0x21, 0x49, 0, ENHANCED], pagedown: [0x22, 0x51, 0, ENHANCED],
};
const KEY_ALIASES = { escape: 'esc', return: 'enter', 'page-up': 'pageup', 'page-down': 'pagedown', pgup: 'pageup', pgdn: 'pagedown' };
export const keyName = (k) => { const n = String(k || '').trim().toLowerCase(); return KEYS[n] ? n : (KEY_ALIASES[n] || null); };

const PS1 = String.raw`
param([int]$TargetPid, [string]$StepsFile)
$steps = [IO.File]::ReadAllLines($StepsFile, [Text.Encoding]::UTF8)
Add-Type -TypeDefinition @"
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Threading;
public static class CtWin {
  [StructLayout(LayoutKind.Explicit, CharSet=CharSet.Unicode)] public struct KEY { [FieldOffset(0)] public int down; [FieldOffset(4)] public ushort rep; [FieldOffset(6)] public ushort vk; [FieldOffset(8)] public ushort scan; [FieldOffset(10)] public char ch; [FieldOffset(12)] public uint ctrl; }
  [StructLayout(LayoutKind.Explicit)] public struct REC { [FieldOffset(0)] public ushort type; [FieldOffset(4)] public KEY key; }
  [StructLayout(LayoutKind.Sequential)] public struct COORD { public short X; public short Y; }
  [StructLayout(LayoutKind.Sequential)] public struct SRECT { public short Left; public short Top; public short Right; public short Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct CSBI { public COORD Size; public COORD Cursor; public ushort Attr; public SRECT Window; public COORD Max; }
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateFileW(string n, uint a, uint s, IntPtr sa, uint c, uint f, IntPtr t);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool WriteConsoleInputW(IntPtr h, REC[] r, uint n, out uint w);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetConsoleScreenBufferInfo(IntPtr h, out CSBI i);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool ReadConsoleOutputCharacterW(IntPtr h, [Out] char[] b, uint len, COORD c, out uint read);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  static REC Rec(bool down, ushort vk, ushort scan, char ch, uint ctrl) { var r = new REC(); r.type = 1; r.key.down = down ? 1 : 0; r.key.rep = 1; r.key.vk = vk; r.key.scan = scan; r.key.ch = ch; r.key.ctrl = ctrl; return r; }
  static void Send(IntPtr h, List<REC> recs) { uint w; var a = recs.ToArray(); WriteConsoleInputW(h, a, (uint)a.Length, out w); }
  static string Screen(IntPtr h) {
    CSBI i; if (!GetConsoleScreenBufferInfo(h, out i)) return "ERR screen info failed: " + Marshal.GetLastWin32Error();
    int width = i.Window.Right - i.Window.Left + 1; var sb = new StringBuilder(); var buf = new char[width];
    for (int y = i.Window.Top; y <= i.Window.Bottom; y++) {
      uint read; var c = new COORD(); c.X = i.Window.Left; c.Y = (short)y;
      if (!ReadConsoleOutputCharacterW(h, buf, (uint)width, c, out read)) read = 0;
      sb.Append(new string(buf, 0, (int)read).TrimEnd()); sb.Append('\n');
    }
    return "SCREEN " + Convert.ToBase64String(Encoding.UTF8.GetBytes(sb.ToString().TrimEnd()));
  }
  public static string Run(uint pid, string[] steps) {
    var out_ = new StringBuilder();
    FreeConsole();
    if (!AttachConsole(pid)) return "ERR AttachConsole failed: " + Marshal.GetLastWin32Error();
    try {
      IntPtr hin = CreateFileW("CONIN$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
      IntPtr hout = CreateFileW("CONOUT$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
      if (hin == new IntPtr(-1) || hout == new IntPtr(-1)) return "ERR console handles failed: " + Marshal.GetLastWin32Error();
      foreach (var step in steps) {
        if (step.Length == 0) continue;
        char op = step[0]; string arg = step.Substring(1);
        if (op == 'T') {
          string text = Encoding.UTF8.GetString(Convert.FromBase64String(arg));
          for (int i = 0; i < text.Length; i += 32) {
            var recs = new List<REC>();
            foreach (char ch in text.Substring(i, Math.Min(32, text.Length - i))) { recs.Add(Rec(true, 0, 0, ch, 0)); recs.Add(Rec(false, 0, 0, ch, 0)); }
            Send(hin, recs); Thread.Sleep(15);
          }
        } else if (op == 'K') {
          var p = arg.Split(','); ushort vk = ushort.Parse(p[0]), scan = ushort.Parse(p[1]); char ch = (char)int.Parse(p[2]); uint ctrl = uint.Parse(p[3]);
          var recs = new List<REC>(); recs.Add(Rec(true, vk, scan, ch, ctrl)); recs.Add(Rec(false, vk, scan, ch, ctrl)); Send(hin, recs);
        } else if (op == 'S') { Thread.Sleep(int.Parse(arg)); }
        else if (op == 'R') { out_.Append(Screen(hout)); out_.Append('\n'); }
      }
      CloseHandle(hin); CloseHandle(hout);
      out_.Append("OK"); return out_.ToString();
    } finally { FreeConsole(); }
  }
}
"@
[CtWin]::Run([uint32]$TargetPid, $steps)
`;

/**
 * Run steps against the console of process `pid`. Steps:
 *   { text: '...' }  type these characters (no Enter)
 *   { key: 'enter' } press one named key (see KEYS)
 *   { sleep: ms }    wait
 *   { read: true }   capture the visible screen
 * Resolves to the captured screens (strings, in order).
 */
export function consoleSteps(pid, steps, { timeoutMs = 60000 } = {}) {
  if (process.platform !== 'win32') return Promise.reject(new Error('window control is Windows-only for now'));
  if (!Number.isInteger(pid) || pid <= 0) return Promise.reject(new Error(`invalid pid: ${pid}`));
  const lines = [];
  for (const s of steps) {
    if (s.text != null) lines.push(`T${Buffer.from(String(s.text).replace(/\r?\n/g, ' ')).toString('base64')}`);
    else if (s.key) {
      const k = keyName(s.key);
      if (!k) return Promise.reject(new Error(`unknown key: ${s.key}`));
      lines.push(`K${KEYS[k].join(',')}`);
    } else if (s.sleep) lines.push(`S${Math.max(0, Math.min(60000, Math.round(s.sleep)))}`);
    else if (s.read) lines.push('R');
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-win-'));
  const ps1 = path.join(dir, 'win.ps1');
  const stepsFile = path.join(dir, 'steps.txt');
  fs.writeFileSync(ps1, PS1);
  fs.writeFileSync(stepsFile, lines.join('\n'));
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-TargetPid', String(pid), '-StepsFile', stepsFile],
      { windowsHide: true });
    let out = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', () => {
      clearTimeout(timer);
      fs.rmSync(dir, { recursive: true, force: true });
      const rows = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (rows[rows.length - 1] !== 'OK') {
        const err = rows.find((l) => l.startsWith('ERR ')) || rows.slice(-3).join(' ') || 'window control failed';
        const msg = err.replace(/^ERR /, '');
        // 87/6: the process has no console (a GUI app, or a chat tab's background process).
        return reject(new Error(/AttachConsole failed: (87|6|5)\b/.test(msg) ? `process ${pid} has no console window to type into (${msg})` : msg));
      }
      resolve(rows.filter((l) => l.startsWith('SCREEN ')).map((l) => Buffer.from(l.slice(7), 'base64').toString('utf8')));
    });
  });
}

// A permission/approval prompt on screen: never type into it or press keys at
// it (that would approve another session's action), except Esc, which declines.
const APPROVAL = [
  /Do you want to (proceed|make this edit|create|allow|run|overwrite|delete|fetch|use)/i,
  /don'?t ask again/i,
  /Would you like to (run|make|apply|allow|grant|execute)/i,
  /\bAllow (this|command|once|always|for this session|all)\b/i,
  /\b(approve|accept)\b.{0,60}\b(deny|reject|decline)\b/i,
  /\bpermission (required|request|needed)\b|\brequires? (your )?approval\b|\bwants to (run|edit|execute|access|write|read)\b/i,
  /\[y\/n\]|\(y\/n\)|\by\/n\b/i,
];
export function approvalOnScreen(screen) {
  const tail = String(screen || '').split('\n').slice(-25).join('\n');
  return APPROVAL.some((re) => re.test(tail));
}

// The line the typed command landed on, minus prompt glyphs and box borders.
const EDGE_L = /^[\s│┃|║>›❯»▌▎▍▏*•·]+/;
const EDGE_R = /[\s│┃|║▌▎▍▏]+$/;
/**
 * Did `text` land alone in an empty input line (no unsent draft before it)?
 * Counted against the screen before typing, so a line that was already there
 * doesn't pass for the new one.
 */
export function landedClean(before, after, text) {
  const count = (screen) => String(screen || '').split('\n').filter((l) => l.replace(EDGE_L, '').replace(EDGE_R, '') === text).length;
  return count(after) > count(before);
}

/**
 * Type one line into a window and check that it landed alone in an empty input
 * line BEFORE Enter could send it: if the user left a draft there, Enter would
 * send that too. All but the last character is typed for the check: the window's
 * history may show the same line from last time (and scroll while a menu opens),
 * but never the line cut short.
 * Resolves to { clean: true, finish } where the `finish` steps type the rest
 * and press Enter, or { clean: false, screen } with everything typed erased.
 */
export async function typeOnEmptyLine(pid, text, before) {
  const head = text.slice(0, -1);
  const [screen] = await consoleSteps(pid, [{ text: head }, { sleep: 350 }, { read: true }]);
  // (The full text also counts: some windows preview the completion in place.)
  if (landedClean(before, screen, head.trimEnd()) || landedClean(before, screen, text)) {
    return { clean: true, finish: [{ text: text.slice(-1) }, { sleep: 350 }, { key: 'enter' }] };
  }
  try { await consoleSteps(pid, [...head].map(() => ({ key: 'backspace' }))); } catch {}
  return { clean: false, screen };
}

/** May crosstalk type its doorbell line into idle windows? (Windows only; CROSSTALK_DOORBELL=0 turns it off.) */
export const doorbellEnabled = () => process.platform === 'win32' && process.env.CROSSTALK_DOORBELL !== '0';

/** Type the doorbell line and press Enter, unless that would touch a prompt or the user's draft. */
export async function ringWindow(pid, line) {
  const before = await readScreen(pid);
  if (approvalOnScreen(before)) return { ok: false, why: 'its window is showing a permission prompt' };
  const t = await typeOnEmptyLine(pid, line, before);
  if (!t.clean) return { ok: false, why: 'its input line has unsent text, or a menu is open' };
  await consoleSteps(pid, t.finish);
  return { ok: true };
}

/** The visible screen of process `pid`'s console window, as text. */
export async function readScreen(pid) {
  const [screen] = await consoleSteps(pid, [{ read: true }]);
  return screen ?? '';
}
