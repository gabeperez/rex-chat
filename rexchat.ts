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
type Attach = { kind: "image" | "video" | "file"; name: string; bytes?: number };
function splitAttachments(text: string): { text: string; files: Attach[] } {
  const files: Attach[] = [];
  let t = text.replace(/\[Image #\d+\]/g, () => { files.push({ kind: "image", name: "" }); return " "; });
  t = t.replace(PATH_RE, (m) => {
    const path = m.replace(/^file:\/\//, "").replace(/\\ /g, " ");
    const name = path.split("/").pop() || path;
    let bytes: number | undefined;
    try { bytes = statSync(path.replace(/^~/, HOME)).size; } catch {}
    files.push({ kind: IMAGE_EXT.test(name) ? "image" : VIDEO_EXT.test(name) ? "video" : "file", name, bytes });
    return " ";
  });
  return { text: t.replace(/[ \t]{2,}/g, " ").replace(/^\s+|\s+$/g, ""), files };
}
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

// ---------- iMessage-style rendering ----------
const rgb = (r: number, g: number, b: number) => `${r};${g};${b}`;
const T = {
  blue: rgb(10, 132, 255),     // iMessage blue
  gray: rgb(58, 58, 60),       // iOS dark gray bubble
  onBlue: rgb(255, 255, 255),
  onGray: rgb(242, 242, 247),
  sub: rgb(142, 142, 147),     // iOS secondary label
  field: rgb(72, 72, 74),
};
const fg = (c: string) => `${E}38;2;${c}m`;
const bg = (c: string) => `${E}48;2;${c}m`;

// A bubble: half-block caps for rounded ends, body rows on the bubble colour, and an
// iMessage tail on the last bubble of a run (bottom-right for you, bottom-left for the agent).
function bubble(lines: string[], side: "left" | "right", fill: string, ink: string, tail: boolean, inner: number): string[] {
  const textW = Math.max(1, ...lines.map(vis));
  const bw = textW + 4;
  const indent = side === "right" ? Math.max(0, inner - bw - 1) : 1;
  const sp = " ".repeat(indent);
  const cap = fg(fill);
  const out: string[] = [];
  out.push(sp + cap + "▗" + "▄".repeat(bw - 2) + "▖" + C.reset);
  for (const l of lines) {
    const body = l.split(C.reset).join(C.reset + bg(fill) + fg(ink));
    out.push(sp + bg(fill) + fg(ink) + "  " + body + " ".repeat(textW - vis(l)) + "  " + C.reset);
  }
  if (tail && side === "right") out.push(sp + cap + "▝" + "▀".repeat(bw - 1) + "▘" + C.reset);
  else if (tail && side === "left") out.push(sp.slice(1) + cap + "▝" + "▀".repeat(bw - 1) + "▘" + C.reset);
  else out.push(sp + cap + "▝" + "▀".repeat(bw - 2) + "▘" + C.reset);
  return out;
}
function centered(text: string, inner: number): string {
  return " ".repeat(Math.max(0, Math.floor((inner - vis(text)) / 2))) + text;
}
function dayStamp(ms: number): string {
  const d = new Date(ms), now = new Date();
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === now.toDateString()) return `Today ${hm}`;
  if (d.toDateString() === y.toDateString()) return `Yesterday ${hm}`;
  return `${d.toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric" })} ${hm}`;
}

function draw() {
  const W = process.stdout.columns || 80, H = process.stdout.rows || 24;
  const inner = Math.max(24, Math.min(W - 2, 100));
  const pad = " ".repeat(Math.max(0, Math.floor((W - inner) / 2)));
  const maxText = Math.max(10, Math.floor(inner * 0.72) - 4);
  const msgs = state.msgs;
  // While the agent works, its in-progress turn is the typing bubble, not a message.
  const live = state.working && msgs.length && msgs[msgs.length - 1].role === "agent" ? msgs[msgs.length - 1] : null;
  const recentUser = msgs.filter((m) => m.role === "user").slice(-5).map((m) => m.text.trim());
  pending = pending.filter((p) => !recentUser.includes(p.text.trim()) && Date.now() - p.at < 120000);

  type Item = { role: Role; text: string; at?: number; pending?: boolean };
  const items: Item[] = msgs.filter((m) => m !== live).map((m) => ({ role: m.role, text: m.text, at: m.at }));
  for (const p of pending) items.push({ role: "user", text: p.text, at: p.at, pending: true });
  const lastUser = items.map((m) => m.role).lastIndexOf("user");

  const body: string[] = [];
  let prevAt = 0;
  items.forEach((m, i) => {
    const next = items[i + 1];
    // Centred time divider when a conversation resumes after 15 minutes, as in Messages.
    if (m.at && (!prevAt || m.at - prevAt > 15 * 60 * 1000)) { body.push(""); body.push(C.dim + centered(dayStamp(m.at), inner) + C.reset); }
    if (m.at) prevAt = m.at;
    const runEnds = !next || next.role !== m.role;
    const prev = items[i - 1];
    if (prev && prev.role !== m.role) body.push("");
    if (m.role === "user") {
      const { text, files } = splitAttachments(m.text);
      const lines: string[] = [];
      for (const l of (text || "").split("\n")) if (l || text) lines.push(...wrap(l, maxText));
      if (files.length) {
        const note = `${fg(T.sub)}▸ ${attachLabel(files)}${C.reset}`;
        if (lines.length && text) body.push(...bubble(lines, "right", T.blue, T.onBlue, runEnds, inner));
        body.push(" ".repeat(Math.max(0, inner - vis(note) - 2)) + note);
      } else body.push(...bubble(lines.length ? lines : [""], "right", T.blue, T.onBlue, runEnds, inner));
      if (i === lastUser) {
        const agentAfter = items.slice(i + 1).some((x) => x.role === "agent");
        const receipt = m.pending ? "Sending…" : state.working || agentAfter ? "Read" : "Delivered";
        body.push(fg(T.sub) + " ".repeat(Math.max(0, inner - vis(receipt) - 2)) + receipt + C.reset);
      }
    } else {
      const lines: string[] = [];
      for (const l of prose(m.text)) lines.push(...wrap(l, maxText));
      body.push(...bubble(lines, "left", T.gray, T.onGray, runEnds, inner));
    }
  });
  // Typing indicator: a gray bubble with three pulsing dots, plus elapsed time and the agent's latest note.
  if (state.working) {
    if (items.length && items[items.length - 1].role !== "agent") body.push("");
    const k = tick % 3;
    const dots = [0, 1, 2].map((d) => (d === k ? fg(T.onGray) : fg(T.sub)) + "●").join(" ");
    body.push(...bubble([dots + C.reset], "left", T.gray, T.onGray, true, inner));
    const el = state.since ? fmtElapsed(Date.now() - state.since) : "";
    const note = live ? (live.text.split("\n").find((l) => l.trim()) || "") : "";
    const meta = [el, state.steps ? `${state.steps} step${state.steps === 1 ? "" : "s"}` : "", note].filter(Boolean).join(" · ");
    if (meta) body.push(" " + fg(T.sub) + clip(meta, inner - 2) + C.reset);
  }

  // Header: avatar dot, name, and "typing…" / "Active", centred like a Messages thread.
  const name = `${fg(rgb(255, 159, 10))}●${C.reset} ${C.bold}${state.agent}${C.reset}`;
  const subText = state.note ? state.note : state.working ? "typing…" : "Active";
  const sub = (state.note ? fg(rgb(255, 159, 10)) : fg(T.sub)) + subText + C.reset;

  // Input field: rounded, grows to 5 lines, placeholder, send arrow turns blue when there's text.
  const fw = Math.max(12, inner - 2);
  const iw = fw - 6;
  const typed = splitAttachments(input);
  const shownInput = typed.files.length ? `${attachLabel(typed.files)}  ${typed.text}${/\s$/.test(input) ? " " : ""}` : input;
  const inLines = shownInput ? wrapInput(shownInput, iw) : [""];
  const shown = inLines.slice(-5);
  const placeholder = fg(T.sub) + (W < 50 ? "Message" : "Message  ·  Esc for terminal") + C.reset;
  const arrow = (input.trim() ? fg(T.blue) : fg(T.field)) + "⬆" + C.reset;
  const border = fg(T.field);
  const field: string[] = [" " + border + "╭" + "─".repeat(fw - 2) + "╮" + C.reset];
  shown.forEach((l, i) => {
    const content = input ? l : placeholder;
    const last = i === shown.length - 1;
    const tailW = last ? 2 : 0;
    field.push(" " + border + "│" + C.reset + " " + content + " ".repeat(Math.max(0, fw - 4 - vis(content) - tailW)) + (last ? " " + arrow : "") + " " + border + "│" + C.reset);
  });
  field.push(" " + border + "╰" + "─".repeat(fw - 2) + "╯" + C.reset);

  const BOTTOM = W < 70 ? 3 : 1;
  const top = [centered(name, inner), centered(sub, inner), fg(T.field) + "─".repeat(inner) + C.reset];
  const avail = Math.max(1, H - (top.length + field.length + BOTTOM));
  const maxScroll = Math.max(0, body.length - avail);
  scroll = Math.min(scroll, maxScroll);
  const end = body.length - scroll; const view = body.slice(Math.max(0, end - avail), end);
  while (view.length < avail) view.unshift("");
  if (scroll) view[view.length - 1] = C.dim + centered(`↓ ${scroll} lines below · PgDn`, inner) + C.reset;
  // Every row is placed explicitly, so nothing scrolls the screen.
  const rows = [...top, ...view, ...field];
  let out = `\x1b]0;${state.agent}\x07`;
  rows.forEach((r, i) => { out += `${E}${i + 1};1H${E}2K${pad}${r}`; });
  for (let i = rows.length; i < H; i++) out += `${E}${i + 1};1H${E}2K`;
  const inputRow = rows.length - 1;
  const inputCol = pad.length + 4 + (input ? vis(shown[shown.length - 1]) : 0);
  out += `${E}${inputRow};${inputCol}H`;
  if (flash && Date.now() < flashUntil) out += `${E}${top.length};1H${pad}${fg(rgb(255, 69, 58))}${centered(flash, inner)}${C.reset}${E}${inputRow};${inputCol}H`;
  process.stdout.write(out);
}

function send(text: string) {
  if (!text.trim()) return;
  if (/^\/(code|terminal|exit-chat)$/.test(text.trim())) return quit();
  // Codex treats an Enter that lands right after pasted text as part of the paste; give it a beat.
  const ok = rexRun(["send", "-b", target, "--", text]) && (Bun.sleepSync(350), rexRun(["send-key", "-b", target, "enter"]));
  if (ok) pending.push({ text, at: Date.now() });
  else { flash = "couldn't send to the agent pane"; flashUntil = Date.now() + 4000; }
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
