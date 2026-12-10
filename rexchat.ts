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
type Msg = { role: Role; text: string; parts?: string[]; at?: number };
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
// Consecutive agent text in one turn is one message; `text` is its latest segment.
// `at` is when the message was written (ms); an agent turn takes the time of its latest segment.
function pushMsg(msgs: Msg[], role: Role, text: string, at?: number) {
  text = text.trim(); if (!text) return;
  const last = msgs[msgs.length - 1];
  if (last && last.role === "agent" && role === "agent") { last.parts!.push(text); last.text = text; if (at) last.at = at; }
  else msgs.push({ role, text, parts: [text], at });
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
      const at = e.timestamp ? Date.parse(e.timestamp) : undefined;
      if (e.type === "user" && !e.isMeta) {
        if (typeof c === "string") {
          const cmd = c.match(/<command-name>([^<]+)<\/command-name>/);
          if (cmd) { pushMsg(this.msgs, "user", cmd[1], at); this.mark(e); }
          else if (!c.startsWith("<")) { pushMsg(this.msgs, "user", c, at); this.mark(e); }
        } else if (Array.isArray(c) && c.some((x: any) => x.type === "text")) {
          const t = c.filter((x: any) => x.type === "text").map((x: any) => x.text).join("\n");
          if (!t.startsWith("<")) { pushMsg(this.msgs, "user", t, at); this.mark(e); }
        }
      } else if (e.type === "assistant" && Array.isArray(c)) {
        for (const x of c) {
          if (x.type === "text") pushMsg(this.msgs, "agent", x.text, at);
          else if (x.type === "tool_use") this.steps++;
        }
      }
    }
    const st = String(meta.status || "");
    const working = st === "busy";
    // Other statuses (e.g. a background shell) aren't problems; only surface waiting-for-you states.
    const note = /wait|permission|input|approv/i.test(st) ? "Waiting for you · Esc to answer in the terminal" : "";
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
        if (p.role === "user" && !t.trimStart().startsWith("<") && !t.startsWith("# AGENTS.md")) pushMsg(this.msgs, "user", t, ts);
        else if (p.role === "assistant") pushMsg(this.msgs, "agent", t, ts);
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
        const secs = pbGet(b, 5, 1, 1);
        const at = typeof secs === "number" ? secs * 1000 : undefined;
        if (r.step_type === 14) {
          const t = pbGet(b, 19, 2);
          if (t instanceof Uint8Array) pushMsg(msgs, "user", dec.decode(t), at);
          const s = pbGet(b, 5, 1, 1);
          since = typeof s === "number" ? s * 1000 : Date.now();
          steps = 0;
        } else if (r.step_type === 15) {
          const t = pbGet(b, 20, 1);
          if (t instanceof Uint8Array) pushMsg(msgs, "agent", dec.decode(t), at);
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
const C = { youBg: E + "48;5;236m" + E + "38;5;255m", reset: E + "0m", dim: E + "2m", bold: E + "1m", you: E + "38;5;75m", agent: E + "38;5;214m", work: E + "38;5;114m", gray: E + "38;5;244m", inv: E + "7m" };
const ESC_RE = /\x1b\[[0-9;]*m/g;
const WIDE = /\p{Extended_Pictographic}/u;
const vis = (s: string) => { let n = 0; for (const ch of s.replace(ESC_RE, "")) n += WIDE.test(ch) ? 2 : ch === "\uFE0F" ? 0 : 1; return n; };

// ---------- attachments ----------
// Pasted file paths (backslash-escaped spaces allowed), file:// URLs and Claude's [Image #N] markers.
const PATH_RE = /(?:file:\/\/)?(?:~|\/(?:Users|private|tmp|var|Volumes|home))(?:\\ |[^\s\\])+?\.[A-Za-z0-9]{1,8}(?=$|[\s,;:)\]'"])/g;
const IMAGE_EXT = /\.(png|jpe?g|gif|heic|heif|webp|bmp|tiff?|svg)$/i;
const VIDEO_EXT = /\.(mov|mp4|m4v|webm|avi|mkv)$/i;
type Attach = { kind: "image" | "video" | "file"; name: string; bytes?: number; path?: string };
function splitAttachments(text: string): { text: string; files: Attach[] } {
  const files: Attach[] = [];
  let t = text.replace(/\[Image #\d+\]/g, () => { files.push({ kind: "image", name: "" }); return " "; });
  t = t.replace(PATH_RE, (m) => {
    const path = m.replace(/^file:\/\//, "").replace(/\\ /g, " ");
    const name = path.split("/").pop() || path;
    let bytes: number | undefined;
    try { bytes = statSync(path.replace(/^~/, HOME)).size; } catch {}
    files.push({ kind: IMAGE_EXT.test(name) ? "image" : VIDEO_EXT.test(name) ? "video" : "file", name, bytes, path: m });
    return " ";
  });
  return { text: t.replace(/[ \t]{2,}/g, " ").replace(/^\s+|\s+$/g, ""), files };
}
const ICONS = { image: "🖼", video: "🎬", file: "📄" } as const;
// Styled after Antigravity's CLI: "📎 1 image · 130 KB", "📎 2 images, 1 file · 1.4 MB".
function attachLabel(files: Attach[]): string {
  const parts: string[] = [];
  for (const k of ["image", "video", "file"] as const) {
    const n = files.filter((f) => f.kind === k).length;
    if (n) parts.push(`${n} ${k}${n === 1 ? "" : "s"}`);
  }
  const sized = files.filter((f) => f.bytes !== undefined);
  const total = sized.reduce((t, f) => t + (f.bytes || 0), 0);
  return `📎 ${parts.join(", ")}${sized.length ? ` · ${fmtBytes(total)}` : ""}`;
}
function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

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
// Wrap typed text at spaces, keeping each line's trailing space so the cursor lands right.
function wrapInput(text: string, width: number): string[] {
  const out: string[] = [];
  let cur = "";
  for (const tok of text.split(/(?<= )/)) {
    if ([...cur].length + [...tok.trimEnd()].length > width && cur) { out.push(cur); cur = ""; }
    cur += tok;
    while ([...cur].length > width) { const ch = [...cur]; out.push(ch.slice(0, width).join("")); cur = ch.slice(width).join(""); }
  }
  out.push(cur);
  return out;
}
// "21:50" today, "Dec 9 21:50" on other days.
function stamp(ms: number): string {
  const d = new Date(ms), now = new Date();
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return d.toDateString() === now.toDateString() ? hm : `${d.toLocaleString("en-US", { month: "short" })} ${d.getDate()} ${hm}`;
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
let pending: { text: string; at: number }[] = [];
// Files pasted into the input, held apart from the typed text so typing can't disturb them.
let attached: Attach[] & { path?: string }[] = [] as any;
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

// ---------- iOS-style rendering ----------
// Dark-mode iOS palette. The whole pane is painted, so it reads as an app rather than a terminal.
const rgb = (r: number, g: number, b: number) => `${r};${g};${b}`;
const T = {
  base: rgb(0, 0, 0),           // systemBackground (dark)
  text: rgb(255, 255, 255),
  prose: rgb(229, 229, 234),    // agent replies
  blue: rgb(10, 132, 255),      // systemBlue / iMessage
  chip: rgb(44, 44, 46),        // secondarySystemBackground
  sub: rgb(142, 142, 147),      // secondaryLabel
  hair: rgb(56, 56, 58),        // separator
  field: rgb(28, 28, 30),
  orange: rgb(255, 159, 10),
  red: rgb(255, 69, 58),
};
const fg = (c: string) => `${E}38;2;${c}m`;
const bg = (c: string) => `${E}48;2;${c}m`;
const BASE = bg(T.base) + fg(T.text);

// A rounded bubble: half-block caps for soft ends, an iMessage tail on the last bubble of a run.
function bubble(lines: string[], fill: string, ink: string, tail: boolean, right: number): string[] {
  const textW = Math.max(1, ...lines.map(vis));
  const bw = textW + 4;
  const sp = " ".repeat(Math.max(0, right - bw));
  const cap = fg(fill);
  const out = [sp + cap + "▗" + "▄".repeat(bw - 2) + "▖" + C.reset];
  for (const l of lines) {
    const body = l.split(C.reset).join(C.reset + bg(fill) + fg(ink));
    out.push(sp + bg(fill) + fg(ink) + "  " + body + " ".repeat(textW - vis(l)) + "  " + C.reset);
  }
  out.push(sp + cap + "▝" + "▀".repeat(tail ? bw - 1 : bw - 2) + (tail ? "▘" : "▘") + C.reset);
  return out;
}
const center = (text: string, w: number) => " ".repeat(Math.max(0, Math.floor((w - vis(text)) / 2))) + text;
const rightAlign = (text: string, w: number) => " ".repeat(Math.max(0, w - vis(text))) + text;
function dayStamp(ms: number): string {
  const d = new Date(ms), now = new Date();
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === now.toDateString()) return `Today ${hm}`;
  if (d.toDateString() === y.toDateString()) return `Yesterday ${hm}`;
  return `${d.toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric" })} ${hm}`;
}
// One attachment chip per message, like an iMessage attachment bubble.
function fileChip(files: Attach[], right: number): string[] {
  const label = attachLabel(files);
  return bubble([fg(T.text) + label + C.reset], T.chip, T.text, false, right);
}

function draw() {
  const W = process.stdout.columns || 80, H = process.stdout.rows || 24;
  // Use the whole width with small margins; bubbles stay narrower so lines remain easy to read.
  // Very wide windows cap at 160 columns, centred, so your bubbles and the replies stay within one glance.
  const margin = W > 166 ? Math.floor((W - 160) / 2) : W >= 100 ? 3 : 1;
  const inner = Math.max(24, W - margin * 2);
  const pad = " ".repeat(margin);
  const bubbleText = Math.max(12, Math.floor(inner * (W >= 100 ? 0.62 : 0.78)) - 4);
  const proseW = Math.min(inner - 2, 110);
  const msgs = state.msgs;
  const live = state.working && msgs.length && msgs[msgs.length - 1].role === "agent" ? msgs[msgs.length - 1] : null;
  // A send is confirmed once any user message at or after it reaches the transcript.
  pending = pending.filter((p) => !msgs.some((m) => m.role === "user" && (m.at ?? 0) >= p.at - 5000) && Date.now() - p.at < 120000);

  type Item = { role: Role; text: string; at?: number; pending?: boolean };
  const items: Item[] = msgs.filter((m) => m !== live).map((m) => ({ role: m.role, text: m.text, at: m.at }));
  for (const p of pending) items.push({ role: "user", text: p.text, at: p.at, pending: true });
  const lastUser = items.map((m) => m.role).lastIndexOf("user");

  const body: string[] = [];
  let prevAt = 0;
  items.forEach((m, i) => {
    const next = items[i + 1], prev = items[i - 1];
    if (m.at && (!prevAt || m.at - prevAt > 15 * 60 * 1000)) { body.push(""); body.push(fg(T.sub) + center(dayStamp(m.at), inner) + C.reset); }
    if (m.at) prevAt = m.at;
    if (prev && prev.role !== m.role) body.push("");
    if (m.role === "user") {
      const { text, files } = splitAttachments(m.text);
      if (files.length) body.push(...fileChip(files, inner));
      const lines: string[] = [];
      if (text) for (const l of text.split("\n")) lines.push(...wrap(l, bubbleText));
      if (lines.length) body.push(...bubble(lines, T.blue, T.text, !next || next.role !== "user", inner));
      if (i === lastUser) {
        const agentAfter = items.slice(i + 1).some((x) => x.role === "agent");
        const receipt = m.pending ? "Sending…" : state.working || agentAfter ? "Read" : "Delivered";
        body.push(fg(T.sub) + rightAlign(receipt + " ", inner) + C.reset);
      }
    } else {
      // Replies read like the Claude and ChatGPT iOS apps: plain text, no bubble.
      let first = true;
      for (const l of prose(m.text)) {
        if (!l.trim()) { body.push(""); continue; }
        for (const w of wrap(l, proseW)) body.push(" " + fg(T.prose) + w.split(C.reset).join(C.reset + fg(T.prose)) + C.reset);
        first = false;
      }
      if (first) body.push("");
    }
  });
  if (state.working) {
    body.push("");
    const k = tick % 3;
    const dots = [0, 1, 2].map((d) => (d === k ? fg(T.text) : fg(T.sub)) + "●").join(" ");
    body.push(...bubble([dots + C.reset], T.chip, T.text, true, 11));
    const el = state.since ? fmtElapsed(Date.now() - state.since) : "";
    const note = live ? (live.text.split("\n").find((l) => l.trim()) || "") : "";
    const meta = [el, state.steps ? `${state.steps} step${state.steps === 1 ? "" : "s"}` : "", note].filter(Boolean).join(" · ");
    if (meta) body.push(" " + fg(T.sub) + clip(meta, inner - 2) + C.reset);
  }

  // Navigation bar: "‹ Terminal" back button, centred title and status, hairline.
  const back = fg(T.blue) + "‹ Terminal" + C.reset;
  const title = C.bold + fg(T.text) + state.agent + C.reset;
  const subText = state.note || (state.working ? "typing…" : "Active");
  const sub = fg(state.note ? T.orange : T.sub) + subText + C.reset;
  const titleRow = back + " ".repeat(Math.max(1, Math.floor((inner - vis(state.agent)) / 2) - vis("‹ Terminal"))) + title;
  const nav = [titleRow, center(sub, inner), fg(T.hair) + "─".repeat(inner) + C.reset];

  // Input bar: attachment chips, a rounded field, placeholder, and a blue send button.
  const fw = inner;
  const iw = fw - 7;
  const inLines = input ? wrapInput(input, iw) : [""];
  const shown = inLines.slice(-5);
  const canSend = !!(input.trim() || attached.length);
  const arrow = (canSend ? fg(T.blue) : fg(T.hair)) + "⬆" + C.reset;
  const edge = fg(T.hair);
  const bar: string[] = [];
  if (attached.length) {
    const chips = attached.map((f) => `${bg(T.chip)}${fg(T.text)} ${ICONS[f.kind]} ${f.name}${f.bytes !== undefined ? ` · ${fmtBytes(f.bytes)}` : ""} ${C.reset}`).join(" ");
    bar.push(" " + clip(chips, fw - 2) + "  " + fg(T.sub) + "⌫ removes" + C.reset);
  }
  bar.push(edge + "╭" + "─".repeat(fw - 2) + "╮" + C.reset);
  shown.forEach((l, i) => {
    const content = input ? fg(T.text) + l + C.reset : fg(T.sub) + "Message" + C.reset;
    const last = i === shown.length - 1;
    bar.push(edge + "│" + C.reset + " " + content + " ".repeat(Math.max(0, fw - 4 - vis(content) - (last ? 2 : 0))) + (last ? arrow + " " : "") + edge + "│" + C.reset);
  });
  bar.push(edge + "╰" + "─".repeat(fw - 2) + "╯" + C.reset);

  const BOTTOM = W < 70 ? 3 : 1;
  const avail = Math.max(1, H - (nav.length + bar.length + BOTTOM));
  const maxScroll = Math.max(0, body.length - avail);
  scroll = Math.min(scroll, maxScroll);
  const end = body.length - scroll; const view = body.slice(Math.max(0, end - avail), end);
  while (view.length < avail) view.unshift("");
  if (scroll) view[view.length - 1] = fg(T.blue) + center(`↓ ${scroll} lines below · PgDn`, inner) + C.reset;
  if (flash && Date.now() < flashUntil) nav[1] = fg(T.red) + center(flash, inner) + C.reset;

  // Paint every row on the app background; resets fall back to it instead of the terminal's.
  const rows = [...nav, ...view, ...bar];
  const paint = (r: string) => BASE + pad + r.split(C.reset).join(C.reset + BASE);
  let out = `\x1b]0;${agentTitle || state.agent}\x07`;
  rows.forEach((r, i) => { out += `${E}${i + 1};1H${BASE}${E}2K${paint(r)}`; });
  for (let i = rows.length; i < H; i++) out += `${E}${i + 1};1H${BASE}${E}2K`;
  const inputRow = rows.length - 1;
  const inputCol = margin + 3 + (input ? vis(shown[shown.length - 1]) : 0);
  out += `${E}${inputRow};${inputCol}H`;
  process.stdout.write(out);
}

function send(text: string) {
  if (!text.trim() && !attached.length) return;
  if (!attached.length && /^\/(code|terminal|exit-chat)$/.test(text.trim())) return quit();
  // Attachments go first as escaped paths, the way a terminal drop would type them.
  const paths = attached.map((f) => (f.path || "").replace(/ /g, "\\ ")).filter(Boolean);
  const full = [...paths, text.trim()].filter(Boolean).join(" ");
  attached = [] as any;
  // Codex treats an Enter that lands right after pasted text as part of the paste; give it a beat.
  const ok = rexRun(["send", "-b", target, "--", full]) && (Bun.sleepSync(350), rexRun(["send-key", "-b", target, "enter"]));
  if (ok) pending.push({ text: full, at: Date.now() });
  else { flash = "Couldn't send to the agent pane"; flashUntil = Date.now() + 4000; }
  scroll = 0;
}

// Pasted text that names existing files becomes attachments; the rest stays as typed text.
function takePaste(raw: string) {
  const text = raw.replace(/\r?\n/g, " ").trim();
  const strip = (p: string) => p.replace(/^['"]|['"]$/g, "").replace(/^file:\/\//, "").replace(/\\ /g, " ");
  const isFile = (p: string) => { try { return statSync(strip(p).replace(/^~/, HOME)).isFile(); } catch { return false; } };
  const add = (p: string) => {
    const path = strip(p).replace(/^~/, HOME); const name = path.split("/").pop() || path;
    let bytes: number | undefined; try { bytes = statSync(path).size; } catch {}
    (attached as Attach[]).push({ kind: IMAGE_EXT.test(name) ? "image" : VIDEO_EXT.test(name) ? "video" : "file", name, bytes, path });
  };
  if (isFile(text)) { add(text); return; }               // one path, spaces unescaped
  let rest = "";
  for (const tok of text.split(/(?<!\\) +/)) {            // split on unescaped spaces
    if (tok && isFile(tok)) add(tok); else rest += (rest ? " " : "") + tok;
  }
  rest = rest.replace(PATH_RE, (m) => (isFile(m) ? (add(m), " ") : m)).replace(/ {2,}/g, " ").trim();
  if (rest) input += (input && !input.endsWith(" ") ? " " : "") + rest;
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
    if (paste) { takePaste(paste[1]); s = s.slice(paste[0].length); continue; }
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
    else if (ch === "\x7f" || ch === "\b") { if (input) input = [...input].slice(0, -1).join(""); else attached.pop(); }
    else if (ch === "\x15") input = "";
    else if (ch >= " ") input += ch;
  }
  draw();
});
process.stdout.on("resize", draw);
process.on("SIGTERM", bye);
process.on("SIGHUP", bye);

// Mirror the agent pane's title (the task name Claude sets) so the sidebar entry doesn't change.
let agentTitle = "", titleAt = 0;
function refreshTitle() {
  if (Date.now() - titleAt < 2000) return;
  titleAt = Date.now();
  try {
    const r = Bun.spawnSync([REX, "block", "call", "-b", target, "title"]);
    const t = JSON.parse(r.stdout.toString() || "{}").title;
    if (typeof t === "string") agentTitle = t;
  } catch {}
}

function loop() {
  tick++;
  refreshTitle();
  try {
    refreshSource();
    if (source) state = source.poll();
  } catch (e: any) { state.note = String(e?.message || e).slice(0, 80); }
  draw();
}
loop();
setInterval(loop, 400);
