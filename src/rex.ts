// Calls to the rex CLI, and finding the agent's process.
import { REX, TEST, rs } from "./state.ts";

// ---------- rex helpers ----------
export let rexErr = "";
export function rexJson(args: string[]): any {
  const r = Bun.spawnSync([REX, ...rs(), ...args], { stdout: "pipe", stderr: "pipe" });
  rexErr = r.exitCode === 0 ? "" : r.stderr.toString();
  if (r.exitCode !== 0) return null;
  try { return JSON.parse(r.stdout.toString()); } catch { return null; }
}
export function rexRun(args: string[]) {
  if (TEST) return true;
  return Bun.spawnSync([REX, ...rs(), ...args], { stdout: "ignore", stderr: "pipe" }).exitCode === 0;
}
// Rex calls that type into the agent pane run in order, off the drawing path, so the screen never
// waits on them. A step is a Rex command or a pause in ms; the run stops at the first failure.
export let rexQ: Promise<unknown> = Promise.resolve();
export function rexSeq(steps: (string[] | number)[]): Promise<boolean> {
  const p = rexQ.then(async () => {
    if (TEST) return true;
    for (const st of steps) {
      if (typeof st === "number") { await Bun.sleep(st); continue; }
      const pr = Bun.spawn([REX, ...rs(), ...st], { stdout: "ignore", stderr: "ignore" });
      if ((await pr.exited) !== 0) return false;
    }
    return true;
  });
  rexQ = p.catch(() => false);
  return p;
}
export async function outOf(cmd: string[]): Promise<string> {
  try {
    const pr = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore" });
    const text = await new Response(pr.stdout).text();
    await pr.exited;
    return text;
  } catch { return ""; }
}

// ---------- process discovery ----------
export type Proc = { pid: number; name: string; argv0: string; path: string; script: string; cwd: string };
export function foreground(target: string): Proc | null {
  const p = rexJson(["block", "call", "-b", target, "process"]);
  const f = p?.foreground;
  if (!f?.pid) return null;
  return { pid: f.pid, name: f.name || "", argv0: f.argv0 || "", path: f.path || "", script: f.script || "", cwd: f.cwd || "" };
}
export function kindOf(p: Proc): "claude" | "codex" | "agy" | null {
  // Node-launched CLIs (npm Codex) show up as `node`; the script names the real program.
  const s = `${p.argv0} ${p.path} ${p.name} ${p.script}`.toLowerCase();
  if (s.includes("claude")) return "claude";
  if (s.includes("codex")) return "codex";
  if (/\bagy\b|antigravity/.test(s)) return "agy";
  return null;
}
export async function descendants(pid: number): Promise<number[]> {
  const kids = new Map<number, number[]>();
  for (const line of (await outOf(["ps", "-axo", "pid=,ppid="])).split("\n")) {
    const [a, b] = line.trim().split(/\s+/).map(Number);
    if (!a) continue;
    if (!kids.has(b)) kids.set(b, []);
    kids.get(b)!.push(a);
  }
  const out = [pid], q = [pid];
  while (q.length) for (const k of kids.get(q.shift()!) || []) { out.push(k); q.push(k); }
  return out;
}
// Process start time in ms (from ps etime: [[dd-]hh:]mm:ss).
export async function procStart(pid: number): Promise<number> {
  const t = (await outOf(["ps", "-o", "etime=", "-p", String(pid)])).trim();
  if (!t) return 0;
  const [d, rest] = t.includes("-") ? t.split("-") : ["0", t];
  const parts = rest.split(":").map(Number);
  while (parts.length < 3) parts.unshift(0);
  return Date.now() - ((Number(d) * 24 + parts[0]) * 3600 + parts[1] * 60 + parts[2]) * 1000;
}
export async function openFiles(pids: number[], pattern: RegExp): Promise<string[]> {
  const hits = new Set<string>();
  for (const l of (await outOf(["lsof", "-Fn", "-p", pids.join(",")])).split("\n")) if (l.startsWith("n") && pattern.test(l)) hits.add(l.slice(1));
  return [...hits];
}
