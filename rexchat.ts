#!/usr/bin/env bun
// rexchat: a chat-only view of a Claude Code, Codex or Antigravity CLI running in a Rex pane.
// It reads the agent's own transcript, so the agent keeps running untouched underneath.
import { Database } from "bun:sqlite";
import { existsSync, readFileSync, readdirSync, statSync, openSync, readSync, closeSync } from "fs";
import { homedir } from "os";
import { join } from "path";

const HOME = homedir();
const REX = process.env.REX_BIN || "rex";

type Role = "user" | "agent";
type Msg = { role: Role; text: string };
type State = { agent: string; msgs: Msg[]; working: boolean; since: number | null; steps: number; note: string };

// ---------- rex helpers ----------
function rexJson(args: string[]): any {
  const r = Bun.spawnSync([REX, ...args], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) return null;
  try { return JSON.parse(r.stdout.toString()); } catch { return null; }
}
function rexRun(args: string[]) {
  return Bun.spawnSync([REX, ...args], { stdout: "ignore", stderr: "pipe" }).exitCode === 0;
}

// ---------- process discovery ----------
type Proc = { pid: number; name: string; argv0: string; path: string; script: string; cwd: string };
function foreground(target: string): Proc | null {
  const p = rexJson(["block", "call", "-b", target, "process"]);
  const f = p?.foreground;
  if (!f?.pid) return null;
  return { pid: f.pid, name: f.name || "", argv0: f.argv0 || "", path: f.path || "", script: f.script || "", cwd: f.cwd || "" };
}
function kindOf(p: Proc): "claude" | "codex" | "agy" | null {
  // Node-launched CLIs (npm Codex) show up as `node`; the script names the real program.
  const s = `${p.argv0} ${p.path} ${p.name} ${p.script}`.toLowerCase();
  if (s.includes("claude")) return "claude";
  if (s.includes("codex")) return "codex";
  if (/\bagy\b|antigravity/.test(s)) return "agy";
  return null;
}
function descendants(pid: number): number[] {
  const r = Bun.spawnSync(["ps", "-axo", "pid=,ppid="], { stdout: "pipe" });
  const kids = new Map<number, number[]>();
  for (const line of r.stdout.toString().split("\n")) {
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
function procStart(pid: number): number {
  const r = Bun.spawnSync(["ps", "-o", "etime=", "-p", String(pid)], { stdout: "pipe" });
  const t = r.stdout.toString().trim();
  if (!t) return 0;
  const [d, rest] = t.includes("-") ? t.split("-") : ["0", t];
  const parts = rest.split(":").map(Number);
  while (parts.length < 3) parts.unshift(0);
  return Date.now() - ((Number(d) * 24 + parts[0]) * 3600 + parts[1] * 60 + parts[2]) * 1000;
}
function openFiles(pids: number[], pattern: RegExp): string[] {
  const r = Bun.spawnSync(["lsof", "-Fn", "-p", pids.join(",")], { stdout: "pipe", stderr: "ignore" });
  const hits = new Set<string>();
  for (const l of r.stdout.toString().split("\n")) if (l.startsWith("n") && pattern.test(l)) hits.add(l.slice(1));
  return [...hits];
}

// ---------- incremental JSONL reader ----------
class Jsonl {
  off = 0; buf = ""; constructor(public path: string) {}
  read(): any[] {
    let size = 0;
    try { size = statSync(this.path).size; } catch { return []; }
    if (size < this.off) { this.off = 0; this.buf = ""; }
    if (size === this.off) return [];
    const fd = openSync(this.path, "r");
    const b = Buffer.alloc(size - this.off);
    readSync(fd, b, 0, b.length, this.off); closeSync(fd);
    this.off = size;
    this.buf += b.toString("utf8");
    const lines = this.buf.split("\n"); this.buf = lines.pop() || "";
    const out: any[] = [];
    for (const l of lines) { if (!l.trim()) continue; try { out.push(JSON.parse(l)); } catch {} }
    return out;
  }
}
function pushMsg(msgs: Msg[], role: Role, text: string) {
  text = text.trim(); if (!text) return;
  const last = msgs[msgs.length - 1];
  if (last && last.role === role && role === "agent") last.text += "\n\n" + text;
  else msgs.push({ role, text });
}

// ---------- Claude Code ----------
class ClaudeSource {
  name = "Claude"; file: Jsonl | null = null; sid = ""; msgs: Msg[] = []; lastPrompt: number | null = null; steps = 0;
  constructor(public pid: number) {}
  poll(): State {
    let meta: any = {};
    try { meta = JSON.parse(readFileSync(join(HOME, ".claude/sessions", `${this.pid}.json`), "utf8")); } catch {}
    if (meta.sessionId && meta.sessionId !== this.sid) {
      this.sid = meta.sessionId; this.msgs = []; this.steps = 0; this.lastPrompt = null;
      const slug = String(meta.cwd || "").replace(/[^A-Za-z0-9]/g, "-");
      let p = join(HOME, ".claude/projects", slug, `${this.sid}.jsonl`);
      if (!existsSync(p)) {
        for (const d of readdirSync(join(HOME, ".claude/projects"))) {
          const c = join(HOME, ".claude/projects", d, `${this.sid}.jsonl`);
          if (existsSync(c)) { p = c; break; }
        }
      }
      this.file = new Jsonl(p);
    }
    for (const e of this.file?.read() || []) {
      if (e.isSidechain) continue;
      const c = e.message?.content;
      if (e.type === "user" && !e.isMeta) {
        if (typeof c === "string") {
          const cmd = c.match(/<command-name>([^<]+)<\/command-name>/);
          if (cmd) { pushMsg(this.msgs, "user", cmd[1]); this.mark(e); }
          else if (!c.startsWith("<")) { pushMsg(this.msgs, "user", c); this.mark(e); }
        } else if (Array.isArray(c) && c.some((x: any) => x.type === "text")) {
          const t = c.filter((x: any) => x.type === "text").map((x: any) => x.text).join("\n");
          if (!t.startsWith("<")) { pushMsg(this.msgs, "user", t); this.mark(e); }
        }
      } else if (e.type === "assistant" && Array.isArray(c)) {
        for (const x of c) {
          if (x.type === "text") pushMsg(this.msgs, "agent", x.text);
          else if (x.type === "tool_use") this.steps++;
        }
      }
    }
    const st = String(meta.status || "");
    const working = st === "busy";
    const note = st && st !== "busy" && st !== "idle" ? st : "";
    return { agent: this.name, msgs: this.msgs, working, since: this.lastPrompt, steps: this.steps, note };
  }
  mark(e: any) { this.lastPrompt = e.timestamp ? Date.parse(e.timestamp) : Date.now(); this.steps = 0; }
}

// ---------- Codex ----------
class CodexSource {
  name = "Codex"; file: Jsonl | null = null; msgs: Msg[] = []; working = false; since: number | null = null; steps = 0; lastFind = 0;
  constructor(public pid: number, public cwd: string) {}
  find(): string | null {
    const open = openFiles(descendants(this.pid), /\.codex\/sessions\/.*rollout-.*\.jsonl$/);
    if (open.length) return open[0];
    // Fallback: newest rollout from today/yesterday whose cwd matches.
    const files: { p: string; m: number }[] = [];
    const walk = (d: string, depth: number) => {
      let ents: string[] = []; try { ents = readdirSync(d); } catch { return; }
      for (const n of ents) {
        const p = join(d, n);
        if (depth < 3) walk(p, depth + 1);
        else if (n.endsWith(".jsonl")) try { files.push({ p, m: statSync(p).mtimeMs }); } catch {}
      }
    };
    walk(join(HOME, ".codex/sessions"), 0);
    files.sort((a, b) => b.m - a.m);
    // Only transcripts touched since this Codex started; a fresh session has none yet.
    const started = procStart(this.pid);
    for (const f of files.slice(0, 20)) {
      if (f.m < started - 2000) continue;
      try {
        const first = readFileSync(f.p, "utf8").split("\n", 1)[0];
        if (JSON.parse(first)?.payload?.cwd === this.cwd) return f.p;
      } catch {}
    }
    return null;
  }
  poll(): State {
    if ((!this.file || Date.now() - this.lastFind > 5000)) {
      this.lastFind = Date.now();
      const p = this.find();
      if (p && p !== this.file?.path) { this.file = new Jsonl(p); this.msgs = []; this.steps = 0; this.working = false; }
    }
    for (const e of this.file?.read() || []) {
      const p = e.payload || {};
      const ts = e.timestamp ? Date.parse(e.timestamp) : Date.now();
      if (e.type === "event_msg" && p.type === "task_started") { this.working = true; this.since = ts; this.steps = 0; }
      else if (e.type === "event_msg" && (p.type === "task_complete" || p.type === "turn_aborted")) this.working = false;
      else if (e.type === "response_item" && p.type === "message") {
        const t = (p.content || []).filter((x: any) => /text/.test(x.type)).map((x: any) => x.text).join("\n");
        if (p.role === "user" && !t.trimStart().startsWith("<") && !t.startsWith("# AGENTS.md")) pushMsg(this.msgs, "user", t);
        else if (p.role === "assistant") pushMsg(this.msgs, "agent", t);
      } else if (e.type === "response_item" && /call$/.test(p.type || "")) this.steps++;
    }
    return { agent: this.name, msgs: this.msgs, working: this.working, since: this.since, steps: this.steps, note: this.file ? "" : "looking for the Codex transcript…" };
  }
}

// ---------- Antigravity (SQLite of protobuf steps) ----------
function varint(b: Uint8Array, i: number): [number, number] {
  let r = 0, m = 1;
  for (;;) { const c = b[i++]; r += (c & 0x7f) * m; m *= 128; if (c < 0x80) return [r, i]; }
}
// Top-level fields of a protobuf message: field -> list of raw values.
function pb(b: Uint8Array): Map<number, (number | Uint8Array)[]> {
  const out = new Map<number, (number | Uint8Array)[]>();
  let i = 0;
  try {
    while (i < b.length) {
      let k: number; [k, i] = varint(b, i);
      const f = Math.floor(k / 8), w = k & 7;
      let v: number | Uint8Array;
      if (w === 0) [v, i] = varint(b, i);
      else if (w === 1) { v = b.subarray(i, i + 8); i += 8; }
      else if (w === 5) { v = b.subarray(i, i + 4); i += 4; }
      else if (w === 2) { let n: number; [n, i] = varint(b, i); v = b.subarray(i, i + n); i += n; }
      else break;
      if (!out.has(f)) out.set(f, []);
      out.get(f)!.push(v);
    }
  } catch {}
  return out;
}
function pbGet(b: Uint8Array, ...path: number[]): Uint8Array | number | undefined {
  let cur: any = b;
  for (const f of path) { if (!(cur instanceof Uint8Array)) return; cur = pb(cur).get(f)?.[0]; }
  return cur;
}
const dec = new TextDecoder();
class AgySource {
  name = "Antigravity"; db: Database | null = null; dbPath = ""; lastFind = 0; sig = ""; cached: State | null = null;
  constructor(public pid: number) {}
  find(): string | null {
    const open = openFiles(descendants(this.pid), /antigravity-cli\/conversations\/[^/]+\.db$/);
    if (open.length) return open[0];
    const dir = join(HOME, ".gemini/antigravity-cli/conversations");
    try {
      const fs = readdirSync(dir).filter((n) => n.endsWith(".db")).map((n) => ({ p: join(dir, n), m: statSync(join(dir, n)).mtimeMs }));
      fs.sort((a, b) => b.m - a.m);
      // A fresh session has no conversation yet: never fall back to an older one.
      const started = procStart(this.pid);
      return fs[0] && fs[0].m >= started - 2000 ? fs[0].p : null;
    } catch { return null; }
  }
  poll(): State {
    if (!this.db || Date.now() - this.lastFind > 5000) {
      this.lastFind = Date.now();
      const p = this.find();
      if (p && p !== this.dbPath) {
        try { this.db?.close(); } catch {}
        // Read-only opens fail on these WAL databases (no -shm to map), so open read-write and only SELECT.
        try { this.db = new Database(p, { readwrite: true }); this.dbPath = p; } catch { this.db = null; }
      }
    }
    if (this.db) {
      let sig = "";
      try { const r: any = this.db.query("select count(*) n, max(idx) m, (select status||':'||length(step_payload) from steps order by idx desc limit 1) l from steps").get(); sig = `${this.dbPath}|${r.n}|${r.m}|${r.l}`; } catch {}
      if (sig && sig === this.sig && this.cached) return this.cached;
      this.sig = sig;
    }
    const msgs: Msg[] = []; let working = false, since: number | null = null, steps = 0;
    if (this.db) {
      let rows: any[] = [];
      try { rows = this.db.query("select idx, step_type, status, step_payload from steps order by idx").all(); } catch {}
      for (const r of rows) {
        const b = new Uint8Array(r.step_payload || []);
        if (r.step_type === 14) {
          const t = pbGet(b, 19, 2);
          if (t instanceof Uint8Array) pushMsg(msgs, "user", dec.decode(t));
          const s = pbGet(b, 5, 1, 1);
          since = typeof s === "number" ? s * 1000 : Date.now();
          steps = 0;
        } else if (r.step_type === 15) {
          const t = pbGet(b, 20, 1);
          if (t instanceof Uint8Array) pushMsg(msgs, "agent", dec.decode(t));
          const calls = (pb((pbGet(b, 20) as Uint8Array) || new Uint8Array()).get(7) || []).length;
          steps += calls;
        }
      }
      const last = rows[rows.length - 1];
      if (last) {
        const lb = new Uint8Array(last.step_payload || []);
        const finalReply = last.step_type === 15 && !(pb((pbGet(lb, 20) as Uint8Array) || new Uint8Array()).get(7)?.length);
        working = !(finalReply && last.status === 3);
      }
    }
    this.cached = { agent: this.name, msgs, working, since, steps, note: this.db ? "" : "looking for the Antigravity conversation…" };
    return this.cached;
  }
}

// ---------- rendering ----------
const E = "\x1b[";
const C = { reset: E + "0m", dim: E + "2m", bold: E + "1m", you: E + "38;5;75m", agent: E + "38;5;214m", work: E + "38;5;114m", gray: E + "38;5;244m", inv: E + "7m" };
const ESC_RE = /\x1b\[[0-9;]*m/g;
const vis = (s: string) => [...s.replace(ESC_RE, "")].length;

// Hide code: fenced blocks become one dim line; keep prose and lists.
function prose(text: string): string[] {
  const out: string[] = [];
  const lines = text.replace(/\r/g, "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const fence = l.match(/^\s*(```|~~~)/);
    if (fence) {
      let n = 0; i++;
      while (i < lines.length && !lines[i].trimStart().startsWith(fence[1])) { n++; i++; }
      out.push(`${C.dim}  ⟨code hidden · ${n} line${n === 1 ? "" : "s"}⟩${C.reset}`);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(l)) { // collapse markdown tables
      let n = 0; while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) { n++; i++; } i--;
      out.push(`${C.dim}  ⟨table · ${n} rows⟩${C.reset}`);
      continue;
    }
    let s = l
      .replace(/^#{1,6}\s+(.*)$/, `${C.bold}$1${C.reset}`)
      .replace(/\*\*([^*]+)\*\*/g, `${C.bold}$1${C.reset}`)
      .replace(/\[([^\]]+)\]\((?:file:\/\/)?[^)]+\)/g, "$1")
      .replace(/`([^`]+)`/g, `${C.gray}$1${C.reset}`);
    out.push(s);
  }
  return out;
}
function wrap(line: string, width: number): string[] {
  if (vis(line) <= width) return [line];
  const words = line.split(/(\s+)/); const out: string[] = []; let cur = "";
  for (const w of words) {
    if (vis(cur + w) > width && vis(cur.trim())) { out.push(cur.trimEnd()); cur = w.trimStart(); }
    else cur += w;
    while (vis(cur) > width) { const ch = [...cur]; out.push(ch.slice(0, width).join("")); cur = ch.slice(width).join(""); }
  }
  if (cur.trim()) out.push(cur);
  return out;
}
// Cut a styled line to `width` visible columns so fixed rows never wrap.
function clip(s: string, width: number): string {
  if (vis(s) <= width) return s;
  let out = "", n = 0;
  for (const part of s.split(/(\x1b\[[0-9;]*m)/)) {
    if (part.startsWith("\x1b[")) { out += part; continue; }
    for (const ch of part) { if (n >= width - 1) return out + "…" + C.reset; out += ch; n++; }
  }
  return out;
}
function fmtElapsed(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000)), m = Math.floor(s / 60), h = Math.floor(m / 60);
  return h ? `${h}h ${m % 60}m` : m ? `${m}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

// ---------- app ----------
const args = process.argv.slice(2);
const target = args[args.indexOf("--target") + 1];
if (!["view", "dump"].includes(args[0]) || !target || args.indexOf("--target") < 0) {
  console.error("usage: rexchat view|dump --target BLOCK_ID");
  process.exit(2);
}

let source: ClaudeSource | CodexSource | AgySource | null = null;
let sourcePid = 0, lastProc = 0, scroll = 0, input = "", flash = "", flashUntil = 0;
let state: State = { agent: "agent", msgs: [], working: false, since: null, steps: 0, note: "" };
const spin = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"; let tick = 0;

function refreshSource() {
  if (Date.now() - lastProc < 3000 && source) return;
  lastProc = Date.now();
  const p = foreground(target);
  if (!p) { source = null; state.note = "can't read the agent pane"; return; }
  const k = kindOf(p);
  if (!k) { source = null; sourcePid = 0; state = { ...state, msgs: [], working: false, note: `no Claude, Codex or Antigravity running here (found ${p.argv0 || p.name})` }; return; }
  if (p.pid === sourcePid && source) return;
  sourcePid = p.pid;
  source = k === "claude" ? new ClaudeSource(p.pid) : k === "codex" ? new CodexSource(p.pid, p.cwd) : new AgySource(p.pid);
}

function draw() {
  const W = process.stdout.columns || 80, H = process.stdout.rows || 24;
  const inner = Math.max(20, Math.min(W - 4, 110));
  const pad = " ".repeat(Math.max(0, Math.floor((W - inner) / 2)));
  const body: string[] = [];
  for (const m of state.msgs) {
    body.push("");
    if (m.role === "user") body.push(`${C.you}${C.bold}You${C.reset}`);
    else body.push(`${C.agent}${C.bold}${state.agent}${C.reset}`);
    const ls = m.role === "user" ? m.text.split("\n") : prose(m.text);
    for (const l of ls) for (const w of wrap(l, inner - 2)) body.push("  " + w);
  }
  const head = `${C.dim}${state.agent} · chat view${C.reset}`;
  let status: string;
  if (state.working) {
    const el = state.since ? fmtElapsed(Date.now() - state.since) : "";
    status = `${C.work}${spin[tick % spin.length]} Working${el ? " · " + el : ""}${state.steps ? ` · ${state.steps} step${state.steps === 1 ? "" : "s"}` : ""}${C.reset}`;
  } else status = `${C.gray}● Ready${C.reset}`;
  if (state.note) status += `  ${C.agent}${state.note}${C.reset}`;
  if (flash && Date.now() < flashUntil) status += `  ${C.dim}${flash}${C.reset}`;
  const hintText = inner >= 60 ? "Enter send · Esc or /code show terminal · PgUp/PgDn scroll" : inner >= 34 ? "Enter send · Esc terminal · PgUp/PgDn" : "Esc terminal";
  const hint = `${C.dim}${hintText}${C.reset}`;
  const promptLine = `${C.you}›${C.reset} ${input}`;
  const fixed = 6; const avail = Math.max(1, H - fixed);
  const maxScroll = Math.max(0, body.length - avail);
  scroll = Math.min(scroll, maxScroll);
  const end = body.length - scroll; const view = body.slice(Math.max(0, end - avail), end);
  while (view.length < avail) view.unshift("");
  let out = `\x1b]0;${state.agent} · chat\x07` + E + "H";
  const line = (s: string) => { out += pad + s + E + "K\r\n"; };
  line(head + (scroll ? `   ${C.dim}↑ ${scroll} lines up${C.reset}` : ""));
  for (const v of view) line(v);
  line(`${C.dim}${"─".repeat(inner)}${C.reset}`);
  line(clip(status, inner));
  line(clip(promptLine, inner));
  out += pad + hint + E + "K" + E + "J";
  // Park the cursor at the end of the input.
  const inputCol = pad.length + 3 + vis(input);
  out += `${E}${H - 1};${inputCol}H`;
  process.stdout.write(out);
}

function send(text: string) {
  if (!text.trim()) return;
  if (/^\/(code|terminal|exit-chat)$/.test(text.trim())) return quit();
  // Codex treats an Enter that lands right after pasted text as part of the paste; give it a beat.
  const ok = rexRun(["send", "-b", target, "--", text]) && (Bun.sleepSync(350), rexRun(["send-key", "-b", target, "enter"]));
  flash = ok ? "sent" : "couldn't send to the agent pane"; flashUntil = Date.now() + 2500;
  scroll = 0;
}

// Swap the agent back into this pane's place; the action closes this pane.
function quit() {
  const me = process.env.REX_BLOCK;
  if (me) rexRun(["do", "chat_mode", "-s", me, "-b", me]);
  else rexRun(["focus", target]);
  bye();
}
function bye() {
  process.stdout.write(E + "?1049l" + E + "?25h");
  process.exit(0);
}

if (args[0] === "dump") {
  refreshSource();
  if (source) state = source.poll();
  console.log(JSON.stringify({ ...state, msgs: state.msgs.length, last: state.msgs.slice(-3).map((m) => ({ role: m.role, text: prose(m.text).join("\n").replace(ESC_RE, "").slice(0, 300) })) }, null, 1));
  process.exit(0);
}

process.stdout.write(E + "?1049h" + E + "2J");
process.stdin.setRawMode?.(true);
process.stdin.resume();
const PAGE = () => Math.max(1, (process.stdout.rows || 24) - 8);
// Input can arrive batched (typed text plus Enter in one read), so walk it key by key.
process.stdin.on("data", (d: Buffer) => {
  let s = d.toString("utf8");
  if (s === "\x1b" || s === "\x1b\x1b") return quit();
  while (s.length) {
    const paste = s.match(/^\x1b\[200~([\s\S]*?)(\x1b\[201~|$)/);
    if (paste) { input += paste[1].replace(/\r?\n/g, " "); s = s.slice(paste[0].length); continue; }
    const seq = s.match(/^\x1b\[[0-9;]*[~A-Za-z]/);
    if (seq) {
      const k = seq[0];
      if (k === "\x1b[5~") scroll += PAGE();
      else if (k === "\x1b[6~") scroll = Math.max(0, scroll - PAGE());
      else if (k === "\x1b[A") scroll += 1;
      else if (k === "\x1b[B") scroll = Math.max(0, scroll - 1);
      s = s.slice(k.length); continue;
    }
    const ch = [...s][0]; s = s.slice(ch.length);
    if (ch === "\x1b") return quit();
    if (ch === "\x03") { if (input) input = ""; else return quit(); }
    else if (ch === "\r" || ch === "\n") { const t = input; input = ""; send(t); }
    else if (ch === "\x7f" || ch === "\b") input = [...input].slice(0, -1).join("");
    else if (ch === "\x15") input = "";
    else if (ch >= " ") input += ch;
  }
  draw();
});
process.stdout.on("resize", draw);
process.on("SIGTERM", bye);
process.on("SIGHUP", bye);

function loop() {
  tick++;
  try {
    refreshSource();
    if (source) state = source.poll();
  } catch (e: any) { state.note = String(e?.message || e).slice(0, 80); }
  draw();
}
loop();
setInterval(loop, 400);
