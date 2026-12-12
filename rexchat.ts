#!/usr/bin/env bun
// rexchat: a chat-only view of a Claude Code, Codex or Antigravity CLI running in a Rex pane.
// It reads the agent's own transcript, so the agent keeps running untouched underneath.
import { Database } from "bun:sqlite";
import { existsSync, readFileSync, readdirSync, statSync, openSync, readSync, closeSync, mkdirSync, watch, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";

const HOME = homedir();
const REX = process.env.REX_BIN || "rex";

type Role = "user" | "agent" | "event"; // event: a line across the thread, like "Conversation compacted"
// What the agent did in a turn, in order: what it said between steps, the steps, and its thinking.
type Trail = { k: "note" | "step" | "think"; s: string }[];
type Msg = { role: Role; text: string; parts?: string[]; at?: number; steps?: string[]; trail?: Trail };
// Claude's task list (TodoWrite, or TaskCreate/TaskUpdate in newer versions).
type Todo = { id: string; text: string; active?: string; status: string };
type State = { agent: string; msgs: Msg[]; working: boolean; since: number | null; steps: number; note: string; trail?: Trail; todos?: Todo[]; model?: string; effort?: string };

// ---------- rex helpers ----------
let rexErr = "";
function rexJson(args: string[]): any {
  const r = Bun.spawnSync([REX, ...args], { stdout: "pipe", stderr: "pipe" });
  rexErr = r.exitCode === 0 ? "" : r.stderr.toString();
  if (r.exitCode !== 0) return null;
  try { return JSON.parse(r.stdout.toString()); } catch { return null; }
}
// REXCHAT_TEST=1: a look-only view for testing. It never types into the agent pane or toggles chat mode.
const TEST = !!process.env.REXCHAT_TEST;
if (TEST && process.env.REXCHAT_EXIT_AFTER) setTimeout(() => process.exit(0), +process.env.REXCHAT_EXIT_AFTER);
function rexRun(args: string[]) {
  if (TEST) return true;
  return Bun.spawnSync([REX, ...args], { stdout: "ignore", stderr: "pipe" }).exitCode === 0;
}
// Rex calls that type into the agent pane run in order, off the drawing path, so the screen never
// waits on them. A step is a Rex command or a pause in ms; the run stops at the first failure.
let rexQ: Promise<unknown> = Promise.resolve();
function rexSeq(steps: (string[] | number)[]): Promise<boolean> {
  const p = rexQ.then(async () => {
    if (TEST) return true;
    for (const st of steps) {
      if (typeof st === "number") { await Bun.sleep(st); continue; }
      const pr = Bun.spawn([REX, ...st], { stdout: "ignore", stderr: "ignore" });
      if ((await pr.exited) !== 0) return false;
    }
    return true;
  });
  rexQ = p.catch(() => false);
  return p;
}
async function outOf(cmd: string[]): Promise<string> {
  try { const pr = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore" }); return await new Response(pr.stdout).text(); } catch { return ""; }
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
async function descendants(pid: number): Promise<number[]> {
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
async function procStart(pid: number): Promise<number> {
  const t = (await outOf(["ps", "-o", "etime=", "-p", String(pid)])).trim();
  if (!t) return 0;
  const [d, rest] = t.includes("-") ? t.split("-") : ["0", t];
  const parts = rest.split(":").map(Number);
  while (parts.length < 3) parts.unshift(0);
  return Date.now() - ((Number(d) * 24 + parts[0]) * 3600 + parts[1] * 60 + parts[2]) * 1000;
}
async function openFiles(pids: number[], pattern: RegExp): Promise<string[]> {
  const hits = new Set<string>();
  for (const l of (await outOf(["lsof", "-Fn", "-p", pids.join(",")])).split("\n")) if (l.startsWith("n") && pattern.test(l)) hits.add(l.slice(1));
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
// Each piece of agent text is its own message, so several replies in one turn show as several bubbles.
// `at` is when the message was written (ms).
// Every message of yours ever read, rewound ones included: Claude's rewind picker still lists those.
const everMine = new Set<string>();
function pushMsg(msgs: Msg[], role: Role, text: string, at?: number): Msg | null {
  text = text.trim(); if (!text) return null;
  if (role === "user") everMine.add(text.replace(/\s+/g, " "));
  const m: Msg = { role, text, parts: [text], at };
  msgs.push(m);
  return m;
}
// A reply's own work: the turn's trail since the reply before it, ending with this reply's text.
function ownTrail(trail: Trail): Trail {
  const k = trail.slice(0, -1).map((e) => e.k).lastIndexOf("note");
  return trail.slice(k + 1);
}
// The turn's work after its latest reply, still in progress or left without a reply.
function tailTrail(trail: Trail | undefined): Trail {
  if (!trail) return [];
  return trail.slice(trail.map((e) => e.k).lastIndexOf("note") + 1);
}

// ---------- what the agent did ----------
const base = (p: string) => String(p || "").split("/").filter(Boolean).pop() || String(p || "");
const short = (t: string, n = 60) => { t = String(t || "").replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };
// One plain-English line per tool call, starting with a verb the summary can count.
const lineCount = (t: any) => (typeof t === "string" && t ? t.split("\n").length : 0);
function stepLine(name: string, a: any = {}): string {
  const n = name.replace(/^mcp__[^_]+(?:_[^_]+)*?__/, "");
  switch (name) {
    // Sizes as Claude Code gives them: lines added and removed.
    case "Edit": return `Edited ${base(a.file_path)}` + (a.new_string !== undefined ? ` (+${lineCount(a.new_string)} −${lineCount(a.old_string)})` : "");
    case "MultiEdit": { const e = Array.isArray(a.edits) ? a.edits : []; return `Edited ${base(a.file_path)}` + (e.length ? ` (+${e.reduce((n: number, x: any) => n + lineCount(x.new_string), 0)} −${e.reduce((n: number, x: any) => n + lineCount(x.old_string), 0)})` : ""); }
    case "NotebookEdit": return `Edited ${base(a.notebook_path)}`;
    case "Write": return `Created ${base(a.file_path)}` + (typeof a.content === "string" ? ` (+${lineCount(a.content)})` : "");
    case "Read": return `Read ${base(a.file_path)}`;
    case "Bash": case "shell": case "exec_command": case "local_shell":
      // Claude Code gives each command a plain-English description; it reads better than the command.
      if (a.description) return `Ran: ${short(a.description, 70)}`;
      return `Ran ${short(Array.isArray(a.command) ? a.command.slice(-1)[0] : a.command || a.cmd || "")}`;
    case "Grep": case "Glob": return `Searched ${short(a.pattern || a.query || "", 40)}`;
    case "WebSearch": return `Searched the web for ${short(a.query || "", 40)}`;
    case "WebFetch": try { return `Opened ${new URL(a.url).host}`; } catch { return "Opened a web page"; }
    case "Task": case "Agent": return `Started a ${a.run_in_background ? "background " : ""}helper: ${short(a.description || a.prompt || "", 40)}`;
    case "TodoWrite": case "TaskCreate": case "TaskUpdate": return "Updated the to-do list";
    case "ExitPlanMode": return "Proposed a plan";
    case "AskUserQuestion": return "Asked you a question";
    // Antigravity's tools.
    case "run_command": return a.toolSummary ? `Ran: ${short(a.toolSummary, 70)}` : `Ran ${short(a.CommandLine || "")}`;
    case "read_file": case "view_file": return `Read ${base(a.Path || a.AbsolutePath || "")}`;
    case "write_file": return `Created ${base(a.Path || "")}` + (typeof a.Content === "string" ? ` (+${lineCount(a.Content)})` : "");
    case "edit_file": return `Edited ${base(a.Path || "")}` + (typeof a.Replacement === "string" ? ` (+${lineCount(a.Replacement)} −${lineCount(a.Target)})` : "");
    case "search_web": return `Searched the web for ${short(a.query || "", 40)}`;
    case "grep_search": case "find_by_name": return `Searched ${short(a.Query || a.Pattern || "", 40)}`;
    case "call_mcp_tool": return `Used ${String(a.ToolName || "a tool").replace(/_/g, " ")}`;
    case "apply_patch": {
      const files = [...String(a.input || a.patch || a || "").matchAll(/\*\*\* (?:Update|Add) File: (.+)/g)].map((m) => base(m[1]));
      return files.length ? `Edited ${files.join(", ")}` : "Edited files";
    }
  }
  return name.startsWith("mcp__") ? `Used ${n.replace(/_/g, " ")}` : `Used ${name}`;
}
// Cached per list and length: a turn's step list only ever grows.
const summaries = new WeakMap<string[], [number, string]>();
function stepSummary(steps: string[]): string {
  const c = summaries.get(steps);
  if (c && c[0] === steps.length) return c[1];
  const v = stepSummaryOf(steps); summaries.set(steps, [steps.length, v]); return v;
}
function stepSummaryOf(steps: string[]): string {
  const uniq = (v: string) => new Set(steps.filter((x) => x.startsWith(v)).map((x) => x.slice(v.length + 1).replace(/ \(\+\d+(?: −\d+)?\)$/, ""))).size;
  const count = (v: string) => steps.filter((x) => x.startsWith(v)).length;
  const parts: string[] = [];
  const edited = uniq("Edited") + uniq("Created");
  if (edited) parts.push(`edited ${edited} file${edited === 1 ? "" : "s"}`);
  const ran = count("Ran"); if (ran) parts.push(`ran ${ran} command${ran === 1 ? "" : "s"}`);
  const read = uniq("Read"); if (read) parts.push(`read ${read} file${read === 1 ? "" : "s"}`);
  const searched = count("Searched") + count("Opened"); if (searched) parts.push(`searched ${searched}×`);
  const other = steps.length - count("Edited") - count("Created") - ran - count("Read") - searched;
  if (other) parts.push(`${other} other step${other === 1 ? "" : "s"}`);
  const t = parts.join(" · ");
  return t.charAt(0).toUpperCase() + t.slice(1);
}

// ---------- Claude Code ----------
// ---------- media that outlives its upload ----------
// Rex deletes a pane's uploads when the pane closes, so photos are kept in our own cache.
const MEDIA = join(HOME, ".cache", "rex-chat", "media");
// Original path -> cached copy, for photos recovered from a transcript.
const recovered = new Map<string, string>();
function keepCopy(path: string): string {
  try {
    const st = statSync(path);
    const ext = (path.match(/\.[A-Za-z0-9]{1,8}$/)?.[0] || "").toLowerCase();
    mkdirSync(MEDIA, { recursive: true });
    const out = join(MEDIA, `${Bun.hash(path + st.size + st.mtimeMs).toString(16)}-${path.split("/").pop()!.replace(/[^\w.-]/g, "_")}`);
    if (!existsSync(out)) require("fs").copyFileSync(path, out);
    return ext ? out : path;
  } catch { return path; }
}
function saveB64(data: string, mediaType: string): string {
  const ext = mediaType.includes("png") ? ".png" : mediaType.includes("gif") ? ".gif" : mediaType.includes("webp") ? ".webp" : ".jpg";
  mkdirSync(MEDIA, { recursive: true });
  const out = join(MEDIA, `${Bun.hash(data).toString(16)}${ext}`);
  if (!existsSync(out)) require("fs").writeFileSync(out, Buffer.from(data, "base64"));
  return out;
}

class ClaudeSource {
  name = "Claude"; file: Jsonl | null = null; sid = ""; msgs: Msg[] = []; lastPrompt: number | null = null; steps = 0;
  reads = new Map<string, string>(); // tool_use id -> file Claude opened with Read
  turn: string[] = []; // steps since your last message, shared by that turn's replies
  trail: Trail = []; // this turn's narration, steps and thinking, in order
  todos: Todo[] = []; taskIds = new Map<string, number>(); model = ""; effort = "";
  // Thread size after each transcript entry, so a message sent after a rewind can drop what was rewound.
  snaps = new Map<string, [number, number]>(); lastUuid = "";
  constructor(public pid: number) {}
  snap(): [number, number] { const l = this.msgs[this.msgs.length - 1]; return [this.msgs.length, l?.parts?.length || 0]; }
  cut([n, parts]: [number, number]) {
    this.msgs.length = n;
    const l = this.msgs[n - 1];
    if (l?.role === "agent" && l.parts && l.parts.length > parts) { l.parts.length = parts; l.text = l.parts[parts - 1] || ""; }
    this.turn = []; this.trail = [];
  }
  rewindTo(i: number) { if (i >= 0 && i < this.msgs.length) { this.msgs.length = i; this.turn = []; this.trail = []; } }
  poll(): State {
    let meta: any = {};
    try { meta = JSON.parse(readFileSync(join(HOME, ".claude/sessions", `${this.pid}.json`), "utf8")); } catch {}
    if (meta.sessionId && meta.sessionId !== this.sid) {
      this.sid = meta.sessionId; this.msgs = []; this.steps = 0; this.lastPrompt = null; this.todos = []; this.snaps.clear(); this.lastUuid = "";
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
      if (this.lastUuid) this.snaps.set(this.lastUuid, this.snap());
      // After a rewind, your next message hangs off an earlier point; what came after that point is gone.
      if (e.type === "user" && !e.isMeta && e.parentUuid && e.parentUuid !== this.lastUuid && (typeof c === "string" || (Array.isArray(c) && !c.some((x: any) => x.type === "tool_result")))) {
        const sn = this.snaps.get(e.parentUuid);
        if (sn && sn[0] < this.msgs.length) {
          if (process.env.REXCHAT_DEBUG) require("fs").appendFileSync(join(HOME, ".local/state/rex-chat/render.log"), `cut ${this.msgs.length}->${sn[0]} parent=${e.parentUuid} last=${this.lastUuid} text=${String(typeof c === "string" ? c : JSON.stringify(c)).slice(0, 80)}\n`);
          this.cut(sn);
        }
      }
      if (e.uuid) this.lastUuid = e.uuid;
      if (e.type === "system" && e.subtype === "compact_boundary") { pushMsg(this.msgs, "event", e.compactMetadata?.trigger === "manual" ? "Conversation compacted" : "Conversation compacted automatically", at); continue; }
      if (e.type === "assistant") { if (e.message?.model && !/synthetic/.test(e.message.model)) this.model = e.message.model; if (e.effort) this.effort = e.effort; }
      if (e.isCompactSummary || e.isVisibleInTranscriptOnly) continue; // Claude's own summary after compacting, not something you typed
      // A message you sent while Claude was working joins the running turn as a queued_command.
      if (e.type === "attachment" && e.attachment?.type === "queued_command" && e.attachment.origin?.kind === "human" && typeof e.attachment.prompt === "string") {
        const qt = e.attachment.prompt.trim();
        if (qt && !qt.startsWith("<")) { pushMsg(this.msgs, "user", qt, e.attachment.timestamp ? Date.parse(e.attachment.timestamp) : at); this.turn = []; this.trail = []; }
        continue;
      }
      if (e.type === "user" && !e.isMeta) {
        if (typeof c === "string") {
          const cmd = c.match(/<command-name>([^<]+)<\/command-name>/);
          if (cmd) { pushMsg(this.msgs, "user", cmd[1], at); this.mark(e); }
          else if (!c.startsWith("<")) { pushMsg(this.msgs, "user", c, at); this.mark(e); }
        } else if (Array.isArray(c)) {
          // Photos Claude opened: their data is in the tool result, so a deleted upload can be rebuilt.
          // A new task's number comes back in its tool result ("Task #3 created").
          for (const x of c) if (x.type === "tool_result" && this.taskIds.has(x.tool_use_id)) {
            const txt = typeof x.content === "string" ? x.content : Array.isArray(x.content) ? x.content.map((y: any) => y.text || "").join(" ") : "";
            const t = this.todos[this.taskIds.get(x.tool_use_id)!], m = txt.match(/#(\d+)/);
            if (t && m) t.id = m[1];
          }
          for (const x of c) if (x.type === "tool_result" && Array.isArray(x.content)) {
            const path = this.reads.get(x.tool_use_id);
            const img = x.content.find((y: any) => y.type === "image" && y.source?.data);
            if (path && img && !recovered.has(path)) recovered.set(path, saveB64(img.source.data, img.source.media_type || ""));
          }
          if (c.some((x: any) => x.type === "text")) {
            let t = c.filter((x: any) => x.type === "text").map((x: any) => x.text).join("\n");
            // Images pasted straight into Claude arrive as data; save them and point the
            // "[Image #N]" markers at the saved files so they render as photos.
            const pasted = c.filter((x: any) => x.type === "image" && x.source?.data).map((x: any) => saveB64(x.source.data, x.source.media_type || ""));
            if (pasted.length) {
              let k = 0;
              t = t.replace(/\[Image #\d+\]/g, (m) => (k < pasted.length ? pasted[k++] + " " : m));
              if (k < pasted.length) t = pasted.slice(k).join(" ") + " " + t;
            }
            if (!t.startsWith("<")) { pushMsg(this.msgs, "user", t, at); this.mark(e); }
          }
        }
      } else if (e.type === "assistant" && Array.isArray(c)) {
        for (const x of c) {
          if (x.type === "text") { if (x.text?.trim()) this.trail.push({ k: "note", s: x.text.trim() }); const l = pushMsg(this.msgs, "agent", x.text, at); if (l) { l.steps = this.turn; l.trail = ownTrail(this.trail); } }
          else if (x.type === "thinking") { if (x.thinking?.trim()) this.trail.push({ k: "think", s: x.thinking.trim() }); }
          else if (x.type === "tool_use") { this.steps++; this.turn.push(stepLine(x.name, x.input)); this.trail.push({ k: "step", s: this.turn[this.turn.length - 1] }); const l = this.msgs[this.msgs.length - 1]; if (l?.role === "agent" && !l.steps) l.steps = this.turn; if (x.name === "Read" && x.input?.file_path) this.reads.set(x.id, x.input.file_path); this.tool(x, at); }
        }
      }
    }
    const st = String(meta.status || "");
    const working = st === "busy";
    // Other statuses (e.g. a background shell) aren't problems; only surface waiting-for-you states.
    const note = /wait|permission|input|approv/i.test(st) ? "Waiting for you · Esc to answer in the terminal" : "";
    return { agent: this.name, msgs: this.msgs, working, since: this.lastPrompt, steps: this.steps, note, trail: this.trail, todos: this.todos, model: prettyModel(this.model), effort: this.effort };
  }
  tool(x: any, at?: number) {
    const a = x.input || {};
    if (x.name === "TodoWrite" && Array.isArray(a.todos)) this.todos = a.todos.map((t: any, k: number) => ({ id: String(t.id ?? k + 1), text: t.content || t.subject || "", active: t.activeForm, status: t.status || "pending" }));
    else if (x.name === "TaskCreate") { this.todos = [...this.todos, { id: String(this.todos.length + 1), text: a.subject || a.description || "", active: a.activeForm, status: "pending" }]; this.taskIds.set(x.id, this.todos.length - 1); }
    else if (x.name === "TaskUpdate") {
      const t = this.todos.find((t) => t.id === String(a.taskId));
      if (t && a.status === "deleted") this.todos = this.todos.filter((y) => y !== t);
      else if (t) { this.todos = [...this.todos]; Object.assign(t, a.status ? { status: a.status } : {}, a.subject ? { text: a.subject } : {}, a.activeForm ? { active: a.activeForm } : {}); }
    } else if (x.name === "ExitPlanMode") {
      // The plan you're asked to approve: it lives in the tool call, not in Claude's text.
      let plan = typeof a.plan === "string" ? a.plan : "";
      if (!plan && a.planFilePath) try { plan = readFileSync(a.planFilePath, "utf8"); } catch {}
      if (plan.trim()) { const l = pushMsg(this.msgs, "agent", plan, at); if (l) { l.steps = this.turn; l.trail = tailTrail(this.trail); } }
    }
  }
  mark(e: any) { this.lastPrompt = e.timestamp ? Date.parse(e.timestamp) : Date.now(); this.steps = 0; this.turn = []; this.trail = []; }
}

// "claude-opus-5-5" -> "Opus 5.5"; dated ids ("…-20250514") keep only the family and major version.
function prettyModel(id: string): string {
  const m = id.match(/claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-|$)/);
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? "." + m[3] : ""}` : id;
}

// ---------- Codex ----------
class CodexSource {
  name = "Codex"; file: Jsonl | null = null; msgs: Msg[] = []; working = false; since: number | null = null; steps = 0; lastFind = 0; turn: string[] = []; trail: Trail = [];
  constructor(public pid: number, public cwd: string) {}
  finding = false; found: string | null = null;
  async find(): Promise<string | null> {
    const open = await openFiles(await descendants(this.pid), /\.codex\/sessions\/.*rollout-.*\.jsonl$/);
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
    const started = await procStart(this.pid);
    for (const f of files.slice(0, 20)) {
      if (f.m < started - 2000) continue;
      try {
        const fd = openSync(f.p, "r"), b = Buffer.alloc(65536), n = readSync(fd, b, 0, b.length, 0); closeSync(fd);
        const first = b.subarray(0, n).toString("utf8").split("\n", 1)[0];
        if (JSON.parse(first)?.payload?.cwd === this.cwd) return f.p;
      } catch {}
    }
    return null;
  }
  poll(): State {
    // Finding the session file (lsof) takes ~0.6 s, so it runs in the background.
    if (!this.finding && (!this.file || Date.now() - this.lastFind > 5000)) {
      this.lastFind = Date.now(); this.finding = true;
      this.find().then((f) => { this.found = f; }).catch(() => {}).finally(() => { this.finding = false; });
    }
    {
      const p = this.found;
      if (p && p !== this.file?.path) { this.file = new Jsonl(p); this.msgs = []; this.steps = 0; this.working = false; }
    }
    for (const e of this.file?.read() || []) {
      const p = e.payload || {};
      const ts = e.timestamp ? Date.parse(e.timestamp) : Date.now();
      if (e.type === "event_msg" && p.type === "task_started") { this.working = true; this.since = ts; this.steps = 0; }
      else if (e.type === "event_msg" && (p.type === "task_complete" || p.type === "turn_aborted")) this.working = false;
      else if (e.type === "response_item" && p.type === "message") {
        const t = (p.content || []).filter((x: any) => /text/.test(x.type)).map((x: any) => x.text).join("\n");
        if (p.role === "user" && !t.trimStart().startsWith("<") && !t.startsWith("# AGENTS.md")) { pushMsg(this.msgs, "user", t, ts); this.turn = []; this.trail = []; }
        else if (p.role === "assistant") { if (t.trim()) this.trail.push({ k: "note", s: t.trim() }); const l = pushMsg(this.msgs, "agent", t, ts); if (l) { l.steps = this.turn; l.trail = ownTrail(this.trail); } }
      } else if (e.type === "response_item" && p.type === "reasoning") {
        // Codex logs a short summary of its reasoning.
        const t = (p.summary || []).map((x: any) => x.text || "").join("\n").trim();
        if (t) this.trail.push({ k: "think", s: t });
      } else if (e.type === "response_item" && /call$/.test(p.type || "")) {
        this.steps++;
        let a: any = p.arguments ?? p.input ?? {};
        if (typeof a === "string") { try { a = JSON.parse(a); } catch { a = { input: a }; } }
        this.turn.push(stepLine(p.name || "tool", a));
        this.trail.push({ k: "step", s: this.turn[this.turn.length - 1] });
      }
    }
    return { agent: this.name, msgs: this.msgs, working: this.working, since: this.since, steps: this.steps, note: this.file ? "" : "looking for the Codex transcript…", trail: this.trail };
  }
}

// ---------- Antigravity (SQLite of protobuf steps) ----------
function varint(b: Uint8Array, i: number): [number, number] {
  let r = 0, m = 1;
  // A record cut off mid-number must end the read, not spin forever.
  for (;;) { if (i >= b.length || m > 2 ** 63) throw new Error("bad varint"); const c = b[i++]; r += (c & 0x7f) * m; m *= 128; if (c < 0x80) return [r, i]; }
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
  finding = false; found: string | null = null;
  async find(): Promise<string | null> {
    const open = await openFiles(await descendants(this.pid), /antigravity-cli\/conversations\/[^/]+\.db$/);
    if (open.length) return open[0];
    const dir = join(HOME, ".gemini/antigravity-cli/conversations");
    try {
      const fs = readdirSync(dir).filter((n) => n.endsWith(".db")).map((n) => ({ p: join(dir, n), m: statSync(join(dir, n)).mtimeMs }));
      fs.sort((a, b) => b.m - a.m);
      // A fresh session has no conversation yet: never fall back to an older one.
      const started = await procStart(this.pid);
      return fs[0] && fs[0].m >= started - 2000 ? fs[0].p : null;
    } catch { return null; }
  }
  poll(): State {
    if (!this.finding && (!this.db || Date.now() - this.lastFind > 5000)) {
      this.lastFind = Date.now(); this.finding = true;
      this.find().then((f) => { this.found = f; }).catch(() => {}).finally(() => { this.finding = false; });
    }
    {
      const p = this.found;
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
    let turn: string[] = [], trail: Trail = [];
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
          steps = 0; turn = []; trail = [];
        } else if (r.step_type === 15) {
          // A reply: its thinking (3), what it says (1) and its tool calls (7: name 2, JSON args 3).
          const body = (pbGet(b, 20) as Uint8Array) || new Uint8Array();
          const f = pb(body);
          const think = f.get(3)?.[0];
          if (think instanceof Uint8Array && think.length) trail.push({ k: "think", s: dec.decode(think).trim() });
          const t = f.get(1)?.[0];
          const ni = trail.length;
          if (t instanceof Uint8Array && t.length) trail.push({ k: "note", s: dec.decode(t).trim() });
          for (const c of f.get(7) || []) {
            if (!(c instanceof Uint8Array)) continue;
            const cf = pb(c), n = cf.get(2)?.[0], a = cf.get(3)?.[0];
            let args: any = {};
            try { if (a instanceof Uint8Array) args = JSON.parse(dec.decode(a)); } catch {}
            const line = stepLine(n instanceof Uint8Array ? dec.decode(n) : "tool", args);
            turn.push(line); trail.push({ k: "step", s: line });
            steps++;
          }
          const l = t instanceof Uint8Array ? pushMsg(msgs, "agent", dec.decode(t), at) : null;
          if (l) { l.steps = turn; l.trail = ownTrail(trail.slice(0, ni + 1)); }
        }
      }
      const last = rows[rows.length - 1];
      if (last) {
        const lb = new Uint8Array(last.step_payload || []);
        const finalReply = last.step_type === 15 && !(pb((pbGet(lb, 20) as Uint8Array) || new Uint8Array()).get(7)?.length);
        working = !(finalReply && last.status === 3);
      }
    }
    this.cached = { agent: this.name, msgs, working, since, steps, note: this.db ? "" : "looking for the Antigravity conversation…", trail };
    return this.cached;
  }
}

// ---------- rendering ----------
const E = "\x1b[";
const C = { youBg: E + "48;5;236m" + E + "38;5;255m", reset: E + "0m", dim: E + "2m", bold: E + "1m", you: E + "38;5;75m", agent: E + "38;5;214m", work: E + "38;5;114m", gray: E + "38;5;244m", inv: E + "7m" };
const ESC_RE = /\x1b\[[0-9;]*m/g;
// Cells a character takes on screen: Japanese, Chinese and Korean text and emoji take two.
const WIDE = /\p{Extended_Pictographic}/u;
const charW = (ch: string) => ch === "\uFE0F" ? 0 : WIDE.test(ch) ? 2 : Math.min(2, Bun.stringWidth(ch));
const vis = (s: string) => { let n = 0; for (const ch of s.replace(ESC_RE, "")) n += charW(ch); return n; };

// ---------- attachments ----------
// Pasted file paths (backslash-escaped spaces allowed), file:// URLs and Claude's [Image #N] markers.
const PATH_RE = /(?:file:\/\/)?(?:~|\/(?:Users|private|tmp|var|Volumes|home))(?:\\ |[^\s\\])+?\.[A-Za-z0-9]{1,8}(?=$|[\s,;:)\]'"`*>])/g;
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
    files.push({ kind: IMAGE_EXT.test(name) ? "image" : VIDEO_EXT.test(name) ? "video" : "file", name, bytes, path: path.replace(/^~/, HOME) });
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
// Code blocks and tables show as one-line cards; clicking the card copies what it stands for.
const chips = new Map<string, string>();
function chip(label: string, content: string): string {
  let l = label, k = 2;
  while (chips.has(l) && chips.get(l) !== content) l = `${label} (${k++})`;
  chips.set(l, content);
  return l;
}
// Markdown link text -> URL, so a click on the text opens it.
const links = new Map<string, string>();
// Markdown to styled terminal lines. Two private markers tell wrap() a line must not wrap:
// \u0002 = a code line (drawn on a darker panel, cut to width), \u0004 = a row cut to width, and
// \u0005 = a whole table, laid out by wrap() once it knows the width.
const CODE_MARK = "\u0002", ROW_MARK = "\u0004", TABLE_MARK = "\u0005";
const panelBg = () => (T === DARK ? "\x1b[48;2;24;24;26m" : "\x1b[48;2;250;250;252m");
const chipBg = () => (T === DARK ? "\x1b[48;2;58;58;62m" : "\x1b[48;2;214;214;219m");
// Inline markdown: code spans, bold, italic, strikethrough, links.
function inline(t: string): string {
  const spans: string[] = [];
  t = t.replace(/`([^`]+)`/g, (_m, c) => { spans.push(c); return `\u0003${spans.length - 1}\u0003`; });
  t = t
    .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, (_m, a, b) => `\x1b[1m${a ?? b}\x1b[22m`)
    .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\*)/g, (_m, p, a) => `${p}\x1b[3m${a}\x1b[23m`)
    .replace(/(^|\W)_([^_\s][^_]*?)_(?=\W|$)/g, (_m, p, a) => `${p}\x1b[3m${a}\x1b[23m`)
    .replace(/~~([^~]+)~~/g, "\x1b[9m$1\x1b[29m")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_m, x, u) => { links.set(x, u); return linkText(x, u); })
    .replace(/\[([^\]]+)\]\((?:file:\/\/)?[^)]+\)/g, "$1")
    .replace(/(^|[\s(])(https?:\/\/[^\s)\]>"'\x1b]+[^\s)\]>"'.,;:\x1b])/g, (_m, p, u) => p + linkText(u, u));
  return t.replace(/\u0003(\d+)\u0003/g, (_m, k) => `${chipBg()}${spans[+k]}\x1b[49m`);
}
// A light touch of colour in code: comments dimmed, strings tinted.
function codeColor(l: string): string {
  const str = T === DARK ? "\x1b[38;2;152;195;121m" : "\x1b[38;2;60;120;40m";
  const com = fg(T.sub);
  const m = l.match(/^(.*?)(\s(?:#|\/\/)\s.*|^\s*(?:#|\/\/).*)$/);
  let code = m ? m[1] : l, comment = m ? m[2] : "";
  code = code.replace(/("[^"]*"|'[^']*'|`[^`]*`)/g, `${str}$1${fg(T.text)}`);
  return fg(T.text) + code + (comment ? com + comment + fg(T.text) : "");
}
function prose(text: string): string[] {
  const out: string[] = [];
  const lines = text.replace(/\r/g, "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const fence = l.match(/^\s*(```|~~~)/);
    if (fence) {
      const lang = l.trim().slice(3).trim().split(/\s/)[0];
      const code: string[] = []; i++;
      while (i < lines.length && !lines[i].trimStart().startsWith(fence[1])) { code.push(lines[i]); i++; }
      const n = code.length, MAX = 14;
      out.push(`${fg(T.sub)}${chip(`▤ ${lang || "code"} · ${n} line${n === 1 ? "" : "s"} · click to copy`, code.join("\n"))}${C.reset}`);
      for (const c of code.slice(0, MAX)) out.push(CODE_MARK + panelBg() + " " + codeColor(c.replace(/\t/g, "  ")));
      if (n > MAX) out.push(CODE_MARK + panelBg() + " " + fg(T.sub) + `… ${n - MAX} more lines`);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(l)) {
      const raw: string[] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) { raw.push(lines[i]); i++; } i--;
      const isSep = (r: string) => /^\s*\|?\s*:?-{2,}/.test(r);
      const split = (r: string) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      const sep = raw.find(isSep);
      const aligns = sep ? split(sep).map((c) => (c.endsWith(":") ? (c.startsWith(":") ? "c" : "r") : c.startsWith(":") ? "l" : "")) : [];
      const rows = raw.filter((r) => !isSep(r)).map((r) => split(r).map(inline));
      out.push(TABLE_MARK + JSON.stringify({ a: aligns, r: rows }));
      out.push(`${fg(T.sub)}${chip(`▦ table · ${rows.length - 1} rows · click to copy`, raw.join("\n"))}${C.reset}`);
      continue;
    }
    let m: RegExpMatchArray | null;
    if ((m = l.match(/^(#{1,6})\s+(.*)$/))) { out.push(`\x1b[1m${inline(m[2])}\x1b[22m`); continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { out.push(fg(T.hair) + "─".repeat(24) + C.reset); continue; }
    if ((m = l.match(/^\s*>\s?(.*)$/))) { out.push(`${fg(T.sub)}▎ \x1b[3m${inline(m[1])}\x1b[23m${C.reset}`); continue; }
    if ((m = l.match(/^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/))) { out.push(`${m[1]}${m[2] === " " ? "☐" : "☑"} ${inline(m[3])}`); continue; }
    if ((m = l.match(/^(\s*)[-*+]\s+(.*)$/))) { out.push(`${m[1]}${fg(T.sub)}${m[1].length >= 2 ? "◦" : "•"}${C.reset} ${inline(m[2])}`); continue; }
    if ((m = l.match(/^(\s*)(\d+)[.)]\s+(.*)$/))) { out.push(`${m[1]}${fg(T.sub)}${m[2]}.${C.reset} ${inline(m[3])}`); continue; }
    out.push(inline(l));
  }
  return out;
}
// Styles still open at the end of a line, so a wrapped line keeps its bold/italic/colour.
function sgrOpen(s: string): string {
  let open = "";
  for (const m of s.matchAll(/\x1b\[([0-9;]*)m/g)) open = m[1] === "0" || m[1] === "" ? "" : open + m[0];
  return open;
}
function wrap(line: string, width: number): string[] {
  if (line.startsWith(CODE_MARK)) {
    const body = clip(line.slice(1), width);
    return [body + " ".repeat(Math.max(0, width - vis(body))) + "\x1b[49m" + C.reset];
  }
  if (line.startsWith(ROW_MARK)) return [clip(line.slice(1), width)];
  if (line.startsWith(TABLE_MARK)) return layTable(JSON.parse(line.slice(1)), width);
  if (vis(line) <= width) return [line];
  // List items and quotes wrap under their text, not under the bullet.
  const lead = line.replace(ESC_RE, "").match(/^(\s*(?:[•◦☐☑▎] |\d+\. ))/);
  const hang = lead ? " ".repeat(vis(lead[1])) : "";
  // Breaks only at ordinary spaces: a link's icon slot is non-breaking and stays with the link.
  const words = line.split(/([ \t]+)/); const out: string[] = []; let cur = "";
  const next = (done: string) => { out.push(done.replace(/[ \t]+$/, "")); return hang + sgrOpen(done); };
  for (const w of words) {
    if (vis(cur + w) > width && vis(cur.trim())) { cur = next(cur) + w.replace(/^[ \t]+/, ""); }
    else cur += w;
    // A word longer than the line (a path, a URL) breaks at the width, counting only visible characters.
    for (let g = 0; vis(cur) > width && g < 200; g++) { const [head, rest] = cutVis(cur, width); cur = next(head) + rest; }
  }
  if (cur.replace(ESC_RE, "").trim()) out.push(cur);
  return out;
}
// ---------- tables ----------
// A table fills the bubble: columns share the width by how much each holds, long cells wrap
// inside their column, numbers line up on the right, and rows that wrap get a faint rule
// between them. Too narrow for columns, each row becomes a small card instead.
type Table = { a: string[]; r: string[][] };
const TGAP = 3;
// Close a cell's styles before the padding, so bold or a link colour can't run into the next column.
const closeCell = (s: string) => s + (/\x1b\[38/.test(s) ? fg(T.text) : "") + (/\x1b\[(?:1|2|3|9)m/.test(s) ? "\x1b[22;23;29m" : "");
const NUMERIC = /^[(+\-−~≈<>]*[¥$€£]?\s?\d[\d.,]*\s?(?:%|[kKmMbB]|ms|s|h|MB|GB|KB|TB|x|×|pt|px)?\)?$/;
function layTable(t: Table, width: number): string[] {
  const rows = t.r, n = Math.max(...rows.map((r) => r.length));
  if (!rows.length || !n) return [];
  const cell = (r: string[], k: number) => r[k] || "";
  const longestWord = (c: string) => Math.max(0, ...c.replace(ESC_RE, "").split(/\s+/).map(vis));
  const nat = Array.from({ length: n }, (_, k) => Math.max(1, ...rows.map((r) => vis(cell(r, k)))));
  // Narrower than this, a column reads as a stack of single words: better as cards.
  const minW = nat.map((v, k) => Math.min(v, Math.max(12, Math.min(18, Math.max(...rows.map((r) => longestWord(cell(r, k))))))));
  const room = width - TGAP * (n - 1);
  if (n > 1 && minW.reduce((a, b) => a + b, 0) > room) return tableCards(t, width);
  const w = shortest(rows, fitColumns(nat, minW, Math.max(1, room)), minW);
  const body = rows.slice(1);
  const align = Array.from({ length: n }, (_, k) => {
    if (t.a[k]) return t.a[k];
    const vals = body.map((r) => cell(r, k).replace(ESC_RE, "").trim()).filter(Boolean);
    return vals.length && vals.every((v) => NUMERIC.test(v)) ? "r" : "l";
  });
  const place = (s: string, k: number) => {
    const pad = w[k] - vis(s);
    if (pad <= 0) return s;
    if (align[k] === "r") return " ".repeat(pad) + s;
    if (align[k] === "c") return " ".repeat(pad >> 1) + s + " ".repeat(pad - (pad >> 1));
    return s + " ".repeat(pad);
  };
  const total = w.reduce((a, b) => a + b, 0) + TGAP * (n - 1);
  const wraps = body.some((r) => r.some((c, k) => vis(c) > w[k]));
  const out: string[] = [];
  rows.forEach((r, i) => {
    const cols = Array.from({ length: n }, (_, k) => wrap((i === 0 ? "\x1b[1m" : "") + cell(r, k), w[k]).map(closeCell));
    const h = Math.max(...cols.map((c) => c.length));
    for (let j = 0; j < h; j++) out.push(cols.map((c, k) => place(c[j] ?? "", k)).join(" ".repeat(TGAP)).replace(/ +$/, ""));
    if (i === 0) out.push(fg(T.hair) + "─".repeat(total) + C.reset);
    else if (wraps && i < rows.length - 1) out.push(fg(T.hair) + "┈".repeat(total) + C.reset);
  });
  return out;
}
// Share the room between columns: those that fit in an even share keep their width, the rest
// split what's left by how much they hold, never below the width of their longest word.
function fitColumns(nat: number[], minW: number[], room: number): number[] {
  const w = nat.slice();
  const sum = (ks: number[]) => ks.reduce((a, k) => a + w[k], 0);
  if (nat.reduce((a, b) => a + b, 0) <= room) return w;
  let left = nat.map((_, k) => k), rem = room;
  for (;;) {
    const share = Math.floor(rem / left.length);
    const fits = left.filter((k) => nat[k] <= share);
    if (!fits.length) break;
    for (const k of fits) rem -= nat[k];
    left = left.filter((k) => nat[k] > share);
    if (!left.length) return w;
  }
  const want = left.reduce((a, k) => a + nat[k], 0);
  for (const k of left) w[k] = Math.max(minW[k], Math.floor((rem * nat[k]) / want));
  for (let over = sum(left) - rem; over > 0; over--) {
    const k = left.reduce((b, k) => (w[k] - minW[k] > w[b] - minW[b] ? k : b), left[0]);
    if (w[k] <= minW[k]) break;
    w[k]--;
  }
  for (let under = rem - sum(left); under > 0; under--) w[left.slice().sort((a, b) => nat[b] - w[b] - (nat[a] - w[a]))[0]]++;
  return w;
}
// Move width between columns while that makes the table shorter: a column with room to spare
// gives it to one whose cells wrap.
function shortest(rows: string[][], w: number[], minW: number[]): number[] {
  const lines = (c: string, k: number, x: number) => memoize(`tl|${x}|${c}`, () => (vis(c) <= x ? 1 : wrap(c, x).length));
  const height = (ws: number[]) => rows.reduce((h, r) => h + Math.max(1, ...ws.map((x, k) => lines(r[k] || "", k, x))), 0);
  let best = height(w);
  for (let round = 0; round < 40; round++) {
    let moved = false;
    for (const d of [8, 4, 2, 1]) for (let a = 0; a < w.length; a++) for (let b = 0; b < w.length; b++) {
      if (a === b || w[a] - d < minW[a]) continue;
      const tryW = w.slice(); tryW[a] -= d; tryW[b] += d;
      const h = height(tryW);
      if (h < best) { best = h; w = tryW; moved = true; }
    }
    if (!moved) break;
  }
  return w;
}
// Narrow bubbles: each row as a card, its first cell as the title and the others under their headers.
function tableCards(t: Table, width: number): string[] {
  const [head, ...body] = t.r;
  const labels = head.map((h) => h.replace(ESC_RE, ""));
  // Labels sit beside their values; one too long for that column goes on its own line.
  const lw = Math.min(14, Math.max(0, ...labels.slice(1).map(vis)));
  const side = width - 4 - lw >= 20;
  const out: string[] = [];
  body.forEach((r, i) => {
    if (i) out.push(fg(T.hair) + "┈".repeat(Math.max(1, width)) + C.reset);
    out.push(...wrap("\x1b[1m" + (r[0] || ""), width).map(closeCell));
    for (let k = 1; k < head.length; k++) {
      const v = r[k] || "";
      if (!v.replace(ESC_RE, "").trim()) continue;
      const label = "\x1b[2m" + labels[k] + "\x1b[22m";
      if (side && vis(labels[k]) <= lw) {
        const tag = label + " ".repeat(Math.max(0, lw - vis(labels[k])));
        wrap(v, width - 4 - lw).map(closeCell).forEach((l, j) => out.push("  " + (j ? " ".repeat(lw) : tag) + "  " + l));
      } else {
        out.push("  " + label);
        out.push(...wrap(v, width - 4).map((l) => "    " + closeCell(l)));
      }
    }
  });
  return out;
}
const tablePlain = (line: string) => (JSON.parse(line.slice(1)) as Table).r.map((r) => r.map((c) => c.replace(ESC_RE, "")).join("  ")).join("\n");

// The first n visible characters of a styled string (its escape codes kept), and the rest.
const ESC_AT = new RegExp("^(?:" + ESC_RE.source + ")");
function cutVis(s: string, n: number): [string, string] {
  let i = 0, k = 0;
  while (i < s.length && k < n) {
    const m = s.charCodeAt(i) === 27 ? s.slice(i).match(ESC_AT) : null;
    if (m) { i += m[0].length; continue; }
    const ch = String.fromCodePoint(s.codePointAt(i)!), w = charW(ch);
    if (k + w > n && k) break;  // a two-cell character never fits one cell; take it rather than stall
    i += ch.length; k += w;
  }
  while (i < s.length && s.charCodeAt(i) === 27) { const m = s.slice(i).match(ESC_AT); if (!m) break; i += m[0].length; }
  return [s.slice(0, i), s.slice(i)];
}
// Cut a styled line to `width` visible columns so fixed rows never wrap.
function clip(s: string, width: number): string {
  if (vis(s) <= width) return s;
  let out = "", n = 0;
  for (const part of s.split(/(\x1b\[[0-9;]*m)/)) {
    if (part.startsWith("\x1b[")) { out += part; continue; }
    for (const ch of part) { const w = charW(ch); if (n + w > width - 1) return out + "…" + C.reset; out += ch; n += w; }
  }
  return out;
}
// Wrap typed text at spaces, keeping each line's trailing space so the cursor lands right.
function wrapInput(text: string, width: number): string[] {
  return text.split("\n").flatMap((p) => wrapLine(p, width));
}
function wrapLine(text: string, width: number): string[] {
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
// ---------- editing the field ----------
// The field edits like a Mac text field and a shell prompt: a cursor, a selection, word and line
// moves, deletes, undo, copy and paste. Positions count UTF-16 units and step over surrogate pairs.
// Code that sets `input` wholesale (history, drafts, sending) leaves the cursor at the end.
let cur = 0, anchor: number | null = null, curFor = "", killed = "", lastEdit = "";
const undos: { t: string; c: number }[] = [], redos: { t: string; c: number }[] = [];
function syncCur() {
  if (input !== curFor) { cur = input.length; anchor = null; curFor = input; lastEdit = ""; if (!input) { undos.length = 0; redos.length = 0; } }
  cur = Math.max(0, Math.min(cur, input.length));
  if (anchor !== null) anchor = Math.max(0, Math.min(anchor, input.length));
}
// Typing runs undo as one step; any other kind of change is a step of its own.
function setText(t: string, c: number, kind = "") {
  if (t !== input && (!kind || kind !== lastEdit)) { undos.push({ t: input, c: cur }); if (undos.length > 300) undos.shift(); redos.length = 0; }
  input = t; cur = c; anchor = null; curFor = t; lastEdit = kind;
}
function fieldSel(): [number, number] | null { return anchor === null || anchor === cur ? null : [Math.min(anchor, cur), Math.max(anchor, cur)]; }
function insertText(t: string, kind = "") {
  syncCur();
  const [a, b] = fieldSel() || [cur, cur];
  setText(input.slice(0, a) + t + input.slice(b), a + t.length, kind);
}
function cutRange(a: number, b: number, keep = true) {
  if (a > b) [a, b] = [b, a];
  if (a === b) return;
  if (keep) killed = input.slice(a, b);
  setText(input.slice(0, a) + input.slice(b), a);
}
const lowSur = (i: number) => { const c = input.charCodeAt(i); return c >= 0xdc00 && c <= 0xdfff; };
const stepL = (i: number) => { if (i <= 0) return 0; i--; if (i > 0 && lowSur(i)) i--; return i; };
const stepR = (i: number) => { if (i >= input.length) return input.length; i++; if (i < input.length && lowSur(i)) i++; return i; };
const wordCh = (ch: string | undefined) => !!ch && /[\p{L}\p{N}_]/u.test(ch);
const wordL = (i: number) => { while (i > 0 && !wordCh(input[i - 1])) i = stepL(i); while (i > 0 && wordCh(input[i - 1])) i = stepL(i); return i; };
const wordR = (i: number) => { while (i < input.length && !wordCh(input[i])) i = stepR(i); while (i < input.length && wordCh(input[i])) i = stepR(i); return i; };
const lineStart = (i: number) => input.lastIndexOf("\n", i - 1) + 1;
const lineEnd = (i: number) => { const k = input.indexOf("\n", i); return k < 0 ? input.length : k; };
// Up and Down inside a message of several lines: same column on the line above or below.
function lineMove(dir: -1 | 1, extend: boolean): boolean {
  syncCur();
  const s0 = lineStart(cur), col = cur - s0;
  if (dir < 0 && s0 === 0) return false;
  const e0 = lineEnd(cur);
  if (dir > 0 && e0 === input.length) return false;
  const t0 = dir < 0 ? lineStart(s0 - 1) : e0 + 1;
  moveTo(Math.min(t0 + col, lineEnd(t0)), extend);
  return true;
}
function moveTo(to: number, extend: boolean) {
  if (extend) { if (anchor === null) anchor = cur; cur = to; if (anchor === cur) anchor = null; }
  else { cur = to; anchor = null; }
  lastEdit = "";
}
// Markdown formatting from the keyboard. With a selection, `m` goes around it (or comes off if
// it's already there); without one, a pair goes in with the cursor between.
function wrapSel(m: string) {
  syncCur();
  const sel = fieldSel();
  if (!sel) { setText(input.slice(0, cur) + m + m + input.slice(cur), cur + m.length); return; }
  // Markers go around the words, not the spaces at the selection's edges ("* this*" isn't Markdown).
  let [a, b] = sel;
  while (a < b && /\s/.test(input[a])) a++;
  while (b > a && /\s/.test(input[b - 1])) b--;
  if (a === b) return;
  if (input.slice(a - m.length, a) === m && input.slice(b, b + m.length) === m) {
    setText(input.slice(0, a - m.length) + input.slice(a, b) + input.slice(b + m.length), b - m.length);
    anchor = a - m.length; return;
  }
  setText(input.slice(0, a) + m + input.slice(a, b) + m + input.slice(b), b + m.length);
  anchor = a + m.length;
}
// Cmd+K: the selection becomes a link's text (or its address, if it is one).
function makeLink() {
  syncCur();
  const [a, b] = fieldSel() || [cur, cur], t = input.slice(a, b);
  if (/^https?:\/\/\S+$/.test(t)) setText(input.slice(0, a) + "[](" + t + ")" + input.slice(b), a + 1);
  else setText(input.slice(0, a) + "[" + t + "]()" + input.slice(b), a + t.length + 3 - (t ? 0 : 2));
}
// Cmd+Shift+8 and Cmd+Shift+7: the lines under the cursor or selection become a list, or stop being one.
function makeList(numbered: boolean) {
  syncCur();
  const [a, b] = fieldSel() || [cur, cur];
  const s0 = lineStart(a), e0 = lineEnd(b);
  const lines = input.slice(s0, e0).split("\n");
  const mark = (k: number) => (numbered ? `${k + 1}. ` : "- ");
  const re = numbered ? /^\d+\. / : /^[-*•] /;
  const off = lines.every((l) => re.test(l));
  const out = lines.map((l, k) => (off ? l.replace(re, "") : mark(k) + l.replace(/^([-*•] |\d+\. )/, ""))).join("\n");
  setText(input.slice(0, s0) + out + input.slice(e0), s0 + out.length);
}
// One editing key, by name ("alt+left", "super+backspace", "ctrl+w"). False: not an editing key,
// so it goes on to the agent as before.
function editKey(name: string): boolean {
  if (!name || searchMode || preview) return false;
  syncCur();
  const parts = name.split("+"), key = parts.pop()!, m = new Set(parts);
  const sh = m.has("shift"), sup = m.has("super"), alt = m.has("alt"), ctl = m.has("ctrl");
  const sel = fieldSel();
  const del = (to: number, cut = false) => { if (sel) cutRange(sel[0], sel[1], false); else cutRange(cur, to, cut); };
  switch (key) {
    case "left": case "right": {
      const L = key === "left";
      if (sel && !sh && !sup && !alt && !ctl) { moveTo(L ? sel[0] : sel[1], false); return true; }
      moveTo(sup ? (L ? lineStart(cur) : lineEnd(cur)) : alt || ctl ? (L ? wordL(cur) : wordR(cur)) : L ? stepL(cur) : stepR(cur), sh);
      return true;
    }
    case "home": case "end": moveTo(ctl || sup ? (key === "home" ? 0 : input.length) : key === "home" ? lineStart(cur) : lineEnd(cur), sh); return true;
    case "up": case "down":
      if (sup || (ctl && !sh)) { moveTo(key === "up" ? 0 : input.length, sh); return true; }
      if (alt) { moveTo(key === "up" ? lineStart(cur) : lineEnd(cur), sh); return true; }
      return sh ? (lineMove(key === "up" ? -1 : 1, true) || (moveTo(key === "up" ? 0 : input.length, true), true)) : false;
    case "backspace":
      if (!input) return true;
      del(sup ? lineStart(cur) === cur ? stepL(cur) : lineStart(cur) : alt || ctl ? wordL(cur) : stepL(cur), sup || alt || ctl);
      return true;
    case "delete":
      del(sup ? lineEnd(cur) === cur ? stepR(cur) : lineEnd(cur) : alt || ctl ? wordR(cur) : stepR(cur), sup || alt || ctl);
      return true;
  }
  if (sup && !alt && !ctl) {
    if (key === "a" && !sh) { anchor = 0; cur = input.length; if (!input) anchor = null; return true; }
    if (key === "z" && !sh) { const u = undos.pop(); if (u) { redos.push({ t: input, c: cur }); input = u.t; cur = u.c; anchor = null; curFor = input; lastEdit = ""; } return true; }
    if ((key === "z" && sh) || key === "y") { const r = redos.pop(); if (r) { undos.push({ t: input, c: cur }); input = r.t; cur = r.c; anchor = null; curFor = input; lastEdit = ""; } return true; }
    if (key === "c" && !sh) { if (sel) copyText(input.slice(sel[0], sel[1])); return true; }
    if (key === "x" && !sh) { if (sel) { copyText(input.slice(sel[0], sel[1])); cutRange(sel[0], sel[1], false); } return true; }
    if (key === "v" && !sh) { try { const t = Bun.spawnSync(["pbpaste"]).stdout.toString(); if (t) takePaste(t); } catch {} return true; }
    if (!sh && key === "b") { wrapSel("**"); return true; }
    if (!sh && key === "i") { wrapSel("*"); return true; }
    if (!sh && key === "e") { wrapSel("`"); return true; }
    if (!sh && key === "k") { makeLink(); return true; }
    if (sh && key === "x") { wrapSel("~~"); return true; }
    if (sh && (key === "8" || key === "*")) { makeList(false); return true; }
    if (sh && (key === "7" || key === "&")) { makeList(true); return true; }
    return false;
  }
  if (ctl && !alt && !sup && !sh) switch (key) {
    case "a": moveTo(lineStart(cur), false); return true;
    case "e": moveTo(lineEnd(cur), false); return true;
    case "b": moveTo(stepL(cur), false); return true;
    case "h": if (input) del(stepL(cur)); return true;
    case "k": if (!input) return false; if (sel) del(cur); else cutRange(cur, lineEnd(cur) === cur ? stepR(cur) : lineEnd(cur)); return true;
    case "u": if (sel) del(cur); else cutRange(lineStart(cur) === cur ? stepL(cur) : lineStart(cur), cur); return true;
    case "w": if (input) del(wordL(cur), true); return true;
    case "y": if (killed) insertText(killed); return true;
    case "d": if (!input) return false; del(stepR(cur)); return true;
  }
  if (alt && !ctl && !sup && !sh) switch (key) {
    case "b": moveTo(wordL(cur), false); return true;
    case "f": moveTo(wordR(cur), false); return true;
    case "d": del(wordR(cur), true); return true;
  }
  return false;
}
// The field's lines for drawing: the window of up to `max` wrapped lines around the cursor, the
// selection in reverse video, and the cursor's line (within that window) and column.
function inputView(width: number, max = 5): { shown: string[]; row: number; col: number; lines: { s: string; at: number }[] } {
  syncCur();
  const lines: { s: string; at: number }[] = [];
  let off = 0;
  for (const p of input.split("\n")) { let o = off; for (const l of wrapLine(p, width)) { lines.push({ s: l, at: o }); o += l.length; } off += p.length + 1; }
  let li = 0;
  for (let k = 0; k < lines.length; k++) if (lines[k].at <= cur) li = k;
  const start = Math.max(0, Math.min(li, lines.length - max));
  const sel = fieldSel(), st = fieldStyles();
  const shown = lines.slice(start, start + max).map(({ s, at }) => {
    // One style per character: Markdown you type shows as it will look, its markers dimmed.
    let out = "", prev = "";
    for (let i = 0; i < s.length; i++) {
      const g = at + i, f = st[g] || 0, inSel = !!sel && g >= sel[0] && g < sel[1];
      const code = (f & 1 ? "\x1b[1m" : "") + (f & 2 ? "\x1b[3m" : "") + (f & 4 ? "\x1b[9m" : "") + (f & 8 ? chipBg() : "") + (f & 16 ? fg(T.sub) : "") + (inSel ? "\x1b[7m" : "");
      if (code !== prev) { out += "\x1b[22;23;29;27;49m" + fg(T.text) + code; prev = code; }
      out += s[i];
    }
    return prev ? out + "\x1b[22;23;29;27;49m" + fg(T.text) : out;
  });
  return { shown, row: li - start, col: vis(input.slice(lines[li].at, cur)), lines: lines.slice(start, start + max) };
}
// Markdown styles for each character of the field: 1 bold, 2 italic, 4 struck, 8 code, 16 marker.
function fieldStyles(): number[] {
  return memoize(`fs|${input}`, () => {
    const st: number[] = new Array(input.length).fill(0);
    const mark = (m: RegExpMatchArray, open: number, close: number, f: number) => {
      const a = m.index!, b = a + m[0].length;
      for (let i = a; i < b; i++) st[i] |= i < a + open || i >= b - close ? 16 : f;
    };
    for (const m of input.matchAll(/`[^`\n]+`/g)) mark(m, 1, 1, 8);
    const free = (m: RegExpMatchArray) => !st.slice(m.index!, m.index! + m[0].length).some((x) => x & 8);
    for (const m of input.matchAll(/\*\*[^*\n]+\*\*|__[^_\n]+__/g)) if (free(m)) mark(m, 2, 2, 1);
    for (const m of input.matchAll(/(?<![*\w])\*[^*\s][^*\n]*?\*(?!\*)|(?<!\w)_[^_\s][^_\n]*?_(?!\w)/g)) if (free(m)) mark(m, 1, 1, 2);
    for (const m of input.matchAll(/~~[^~\n]+~~/g)) if (free(m)) mark(m, 2, 2, 4);
    for (const m of input.matchAll(/^(?:[-*•] |\d+\. |> )/gm)) for (let i = m.index!; i < m.index! + m[0].length; i++) st[i] |= 16;
    return st;
  });
}
// Where the field's text sits on screen, so a click can put the cursor there.
let fieldMap: { top: number; col: number; lines: { s: string; at: number }[] } | null = null;
function clickField(x: number, y: number, extend: boolean): boolean {
  const f = fieldMap;
  if (!f || !input || y < f.top || y >= f.top + f.lines.length || x < f.col - 1) return false;
  syncCur();
  const { s, at } = f.lines[y - f.top];
  let i = 0;
  while (i < s.length && vis(s.slice(0, i + 1)) <= x - f.col) i++;
  if (i < s.length && lowSur(at + i)) i++;
  moveTo(Math.min(input.length, at + i), extend);
  return true;
}
// "21:50" today, "Dec 9 21:50" on other days.
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function stamp(ms: number): string {
  const d = new Date(ms), now = new Date();
  const same = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return same ? hm : `${MONTHS[d.getMonth()]} ${d.getDate()} ${hm}`;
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
// A message sent while the agent works waits in its queue until the turn ends, so it stays here,
// marked queued, until a message of yours with its text reaches the transcript. It's dropped if the
// agent has sat idle for 15 s without it arriving, or after 10 minutes.
let idleSince = 0;
const snip = (t: string) => t.replace(PATH_RE, "").replace(/\s+/g, " ").trim().slice(0, 30);
function prunePending(msgs: Msg[]) {
  if (state.working) idleSince = 0; else if (!idleSince) idleSince = Date.now();
  pending = pending.filter((p) => {
    const sn = snip(p.text);
    const landed = msgs.some((m) => m.role === "user" && (m.at ?? 0) >= p.at - 5000 && (!sn || m.text.replace(/\s+/g, " ").includes(sn)));
    const gone = idleSince && Date.now() - idleSince > 15000 && Date.now() - p.at > 15000;
    return !landed && !gone && Date.now() - p.at < 600000;
  });
}
// Files pasted into the input, held apart from the typed text so typing can't disturb them.
let attached: Attach[] & { path?: string }[] = [] as any;
let sourcePid = 0, lastProc = 0, scroll = 0, input = "", flash = "", flashUntil = 0;
let state: State = { agent: "agent", msgs: [], working: false, since: null, steps: 0, note: "" };
const spin = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"; let tick = 0;

// Which agent runs in the pane. The first look waits for the answer; re-checks every 3 s run in the
// background so the screen never stalls on them.
let procBusy = false;
let targetMissing = 0;
// Rex is asked about the agent pane quickly only while something is going on: the agent working,
// a question on screen, or you typing. A quiet chat checks a few times less often.
let lastInputAt = Date.now();
const busy = () => state.working || !!prompt || cycling || Date.now() - lastInputAt < 10000;
function refreshSource() {
  if (!source) {
    if (Date.now() - lastProc < 1000) return;
    lastProc = Date.now();
    const p = foreground(target);
    // The agent pane was closed: a view with nothing to show would poll Rex forever, so it ends
    // (and Rex closes its pane).
    if (!p && /not found/i.test(rexErr)) { if (++targetMissing >= 5 && !TEST) bye(); } else targetMissing = 0;
    applyProc(p); return;
  }
  if (procBusy || Date.now() - lastProc < (busy() ? 3000 : 8000)) return;
  lastProc = Date.now(); procBusy = true;
  outOf([REX, "block", "call", "-b", target, "process"]).then((t) => {
    let f: any = null; try { f = JSON.parse(t).foreground; } catch {}
    applyProc(f?.pid ? { pid: f.pid, name: f.name || "", argv0: f.argv0 || "", path: f.path || "", script: f.script || "", cwd: f.cwd || "" } : null);
  }).finally(() => { procBusy = false; });
}
function applyProc(p: Proc | null) {
  if (!p) { source = null; state.note = "can't read the agent pane"; return; }
  const k = kindOf(p);
  if (!k) { source = null; sourcePid = 0; state = { ...state, msgs: [], working: false, note: `no Claude, Codex or Antigravity running here (found ${p.argv0 || p.name})` }; return; }
  if (p.pid === sourcePid && source) return;
  sourcePid = p.pid;
  source = k === "claude" ? new ClaudeSource(p.pid) : k === "codex" ? new CodexSource(p.pid, p.cwd) : new AgySource(p.pid);
}

// ---------- images (kitty graphics protocol) ----------
// Rex draws kitty-protocol images. Each picture is converted once to a PNG thumbnail with sips,
// sent to the terminal once under an id, then placed wherever its card lands on screen.
const THUMBS = join(HOME, ".cache", "rex-chat", "thumbs");
type Img = { id: number; src: string; png: string; w: number; h: number; name: string };
const imgCache = new Map<string, Img | null>();
let nextImgId = 4100;
const transmitted = new Set<number>();
const converting = new Set<string>();
function loadImg(src: string): Img | null {
  if (imgCache.has(src)) return imgCache.get(src)!;
  if (!existsSync(src) && recovered.has(src)) { const im = loadImg(recovered.get(src)!); if (im) imgCache.set(src, im); return im; }
  let img: Img | null = null;
  try {
    const st = statSync(src);
    mkdirSync(THUMBS, { recursive: true });
    const png = join(THUMBS, `${Bun.hash(src + st.mtimeMs).toString(16)}.png`);
    if (!existsSync(png)) {
      // Converting takes a moment; do it in the background and redraw when the photo is ready.
      if (!converting.has(png)) {
        converting.add(png);
        Bun.spawn(["sips", "-s", "format", "png", "-Z", "1400", src, "--out", png], { stdout: "ignore", stderr: "ignore" }).exited
          .then(() => {
            converting.delete(png);
            if (existsSync(png)) imgCache.delete(src); else imgCache.set(src, null); // a failed conversion isn't retried
            memo.clear(); lastFrame = ""; draw();
          });
      }
      return null;
    }
    // Width and height sit in the PNG header (IHDR), bytes 16 to 23.
    const fd = openSync(png, "r"), hd = Buffer.alloc(24); readSync(fd, hd, 0, 24, 0); closeSync(fd);
    const w = hd.readUInt32BE(16), h = hd.readUInt32BE(20);
    if (w && h) img = { id: nextImgId++, src, png, w, h, name: src.split("/").pop() || src };
  } catch {}
  if (img) imgCache.set(src, img);
  return img;
}
function transmit(img: Img): string {
  if (transmitted.has(img.id)) return "";
  transmitted.add(img.id);
  const data = readFileSync(img.png).toString("base64");
  let out = "";
  for (let i = 0; i < data.length; i += 4096) {
    const more = i + 4096 < data.length ? 1 : 0;
    out += i === 0 ? `\x1b_Gf=100,a=t,i=${img.id},q=2,m=${more};${data.slice(i, i + 4096)}\x1b\\` : `\x1b_Gm=${more};${data.slice(i, i + 4096)}\x1b\\`;
  }
  return out;
}
const place = (img: Img, row: number, col: number, cols: number, rows: number, z = 0, pid = 1) =>
  `${E}${row};${col}H\x1b_Ga=p,i=${img.id},p=${pid},c=${cols},r=${rows},C=1,z=${z},q=2\x1b\\`;
const CLEAR_IMAGES = "\x1b_Ga=d,d=a,q=2\x1b\\";
// Fit an image into a box of terminal cells; cells are about twice as tall as they are wide.
function fit(img: Img, maxCols: number, maxRows: number) {
  let cols = maxCols, rows = Math.max(1, Math.round((cols * img.h) / img.w / 2));
  if (rows > maxRows) { rows = maxRows; cols = Math.max(1, Math.round((rows * 2 * img.w) / img.h)); }
  return { cols, rows };
}

// Full-screen preview of a message's photos; ← → or a tap on either side pages through them.
let preview: { imgs: Img[]; idx: number } | null = null;
type Hit = { r0: number; r1: number; c0: number; c1: number; imgs: Img[] };
let hits: Hit[] = [];
let lastPhotos: Img[] = [];
let lastFrame = "";

// ---------- iOS-style rendering ----------
const rgb = (r: number, g: number, b: number) => `${r};${g};${b}`;
// iOS system colours for dark and light appearance.
const DARK = {
  base: rgb(0, 0, 0), text: rgb(255, 255, 255), onBlue: rgb(255, 255, 255),
  blue: rgb(10, 132, 255), fill: rgb(0, 98, 220), gray: rgb(38, 38, 41), chip: rgb(44, 44, 46),
  sub: rgb(142, 142, 147), hair: rgb(56, 56, 58), orange: rgb(255, 159, 10), red: rgb(255, 69, 58),
};
const LIGHT = {
  base: rgb(255, 255, 255), text: rgb(0, 0, 0), onBlue: rgb(255, 255, 255),
  blue: rgb(0, 122, 255), fill: rgb(0, 98, 220), gray: rgb(233, 233, 235), chip: rgb(242, 242, 247),
  sub: rgb(142, 142, 147), hair: rgb(198, 198, 200), orange: rgb(255, 149, 0), red: rgb(255, 59, 48),
};
// Appearance: "auto" follows the terminal's background colour; /light and /dark pin it.
const THEME_FILE = join(HOME, ".config", "rex-chat", "theme");
// Look: "plain" (names, times and text, the default) or BlueBubbles (bubbles drawn as pictures),
// saved as "imessage", its old name, so earlier choices still load.
// Thinking: show the agent's narration, steps and thinking above each reply. Off by default.
const THINK_FILE = join(HOME, ".config", "rex-chat", "thinking");
let showThinking = (() => { try { return readFileSync(THINK_FILE, "utf8").trim() === "on"; } catch { return false; } })();
function setThinking(v: boolean, save = true) {
  showThinking = v; lastFrame = "";
  if (!save) return;
  flash = v ? "Thinking shown · /thinking or Ctrl+T hides it" : "Thinking hidden"; flashUntil = Date.now() + 2500;
  try { mkdirSync(join(HOME, ".config", "rex-chat"), { recursive: true }); Bun.write(THINK_FILE, (v ? "on" : "off") + "\n"); } catch {}
}
// A turn's work, laid out once per length, width and theme: dim narration (●), italic thinking (✻),
// and steps, one per line when there are one or two in a row, else a summary.
const workCache = new WeakMap<Trail, { key: string; lines: string[] }>();
// `skip` is the entry shown as the reply itself (-1 for none).
function workLines(tr: Trail, skip: number, width: number): string[] {
  const key = `${tr.length}|${skip}|${width}|${themeKey()}`;
  const c = workCache.get(tr);
  if (c && c.key === key) return c.lines;
  const out: string[] = [];
  let steps: string[] = [];
  const flush = () => {
    if (steps.length <= 2) for (const st of steps) wrap(st, width - 2).slice(0, 2).forEach((l, i) => out.push(fg(T.sub) + (i ? "  " : "⎿ ") + l + C.reset));
    else out.push(fg(T.sub) + "⎿ " + clip(stepSummaryOf(steps), width - 2) + C.reset);
    steps = [];
  };
  for (let i = 0; i < tr.length; i++) {
    const e = tr[i];
    if (i === skip) continue;
    if (e.k === "step") { steps.push(e.s); continue; }
    flush();
    const ls = prose(e.s).flatMap((l) => wrap(l, width - 2)).map((l) => l.replace(ESC_RE, ""));
    while (ls.length && !ls[ls.length - 1].trim()) ls.pop();
    const sty = e.k === "think" ? fg(T.sub) + E + "3m" : fg(T.sub);
    const mark = e.k === "think" ? "✻ " : "● ";
    ls.forEach((l, i) => out.push(sty + (i ? "  " : mark) + l + C.reset));
  }
  flush();
  workCache.set(tr, { key, lines: out });
  return out;
}
const STYLE_FILE = join(HOME, ".config", "rex-chat", "style");
// Tests can pick the look without touching the saved setting: REXCHAT_STYLE=imessage.
let chatStyle: "plain" | "imessage" = (() => { if (TEST && process.env.REXCHAT_STYLE) return /^(imessage|bluebubbles)$/.test(process.env.REXCHAT_STYLE) ? "imessage" : "plain"; try { return readFileSync(STYLE_FILE, "utf8").trim() === "imessage" ? "imessage" : "plain"; } catch { return "plain"; } })();
function setStyle(v: "plain" | "imessage", save = true) {
  chatStyle = v;
  if (save) try { mkdirSync(join(HOME, ".config", "rex-chat"), { recursive: true }); Bun.write(STYLE_FILE, v + "\n"); } catch {}
  // The two looks lay the screen out differently, so start from a blank screen: no old cells,
  // no old image placements, no cached layout, and the newest messages in view.
  memo.clear(); scroll = 0;
  process.stdout.write(`${E}0m${E}2J\x1b_Ga=d,d=a,q=2\x1b\\`);
  lastFrame = "";
}
let themePref: "auto" | "light" | "dark" = (() => { try { const t = readFileSync(THEME_FILE, "utf8").trim(); return t === "light" || t === "dark" ? t : "auto"; } catch { return "auto"; } })();
let termIsLight = false;
let T = DARK;
let BASE = "";
function applyTheme() {
  T = themePref === "light" || (themePref === "auto" && termIsLight) ? LIGHT : DARK;
  BASE = bg(T.base) + fg(T.text);
  lastFrame = "";
}
function setTheme(t: "auto" | "light" | "dark", save = true) {
  themePref = t;
  if (save) try { mkdirSync(join(HOME, ".config", "rex-chat"), { recursive: true }); Bun.write(THEME_FILE, t + "\n"); } catch {}
  applyTheme();
}
const fg = (c: string) => `${E}38;2;${c}m`;
const bg = (c: string) => `${E}48;2;${c}m`;
applyTheme();

// A rounded bubble with an iMessage tail on the last bubble of a run. `edge` is the right edge
// for your bubbles and the left edge for the agent's.
function bubble(lines: string[], fill: string, ink: string, tail: boolean, side: "left" | "right", edge: number): string[] {
  const textW = Math.max(1, ...lines.map(vis));
  const bw = textW + 4;
  const sp = " ".repeat(Math.max(0, side === "right" ? edge - bw : edge));
  const cap = fg(fill);
  const out = [sp + cap + "▗" + "▄".repeat(bw - 2) + "▖" + C.reset];
  for (const l of lines) {
    // The end of a code span or a reset returns to the bubble's colours, not the view's.
    const body = l.split(C.reset).join(C.reset + bg(fill) + fg(ink)).split("\x1b[49m").join(bg(fill));
    out.push(sp + bg(fill) + fg(ink) + "  " + body + " ".repeat(textW - vis(l)) + "  " + C.reset);
  }
  if (!tail) out.push(sp + cap + "▝" + "▀".repeat(bw - 2) + "▘" + C.reset);
  else if (side === "right") out.push(sp + cap + "▝" + "▀".repeat(bw - 1) + "▘" + C.reset);
  else out.push(sp.slice(1) + cap + "▝" + "▀".repeat(bw - 1) + "▘" + C.reset);
  return out;
}
const center = (text: string, w: number) => " ".repeat(Math.max(0, Math.floor((w - vis(text)) / 2))) + text;
// First run: a short card at the bottom of the thread with the basics. It goes after your first
// message and comes back with /welcome.
const WELCOME_FILE = join(HOME, ".config", "rex-chat", "welcomed");
let welcomed = existsSync(WELCOME_FILE);
function setWelcomed(v: boolean) {
  welcomed = v;
  if (TEST) return;
  try { mkdirSync(join(HOME, ".config", "rex-chat"), { recursive: true }); if (v) Bun.write(WELCOME_FILE, "1\n"); } catch {}
}
const WELCOME_TIPS = [
  "Type and press Enter to message the agent. Shift+Enter adds a line.",
  "Esc or /code goes back to the terminal. Ctrl+A then C switches again.",
  "Type / for commands. Ctrl+F searches. Ctrl+T shows the agent's steps.",
  "Up in an empty field edits a queued message or your last one.",
  "/bluebubbles or /plain picks the look. /light, /dark or /auto the colours.",
  "The agent's own shortcuts still work here. /welcome shows this again.",
];
function welcomeCard(inner: number): string[] {
  const w = Math.max(24, Math.min(inner - 2, 76));
  const pad = " ".repeat(Math.max(0, Math.floor((inner - w) / 2)));
  const row = (t: string, c: string) => pad + fg(T.sub) + "│ " + fg(c) + t + " ".repeat(Math.max(0, w - 4 - vis(t))) + fg(T.sub) + " │" + C.reset;
  const out = ["", pad + fg(T.sub) + "╭" + "─".repeat(w - 2) + "╮" + C.reset, row("Welcome to chat mode", T.text), row("", T.text)];
  for (const tip of WELCOME_TIPS) for (const [k, l] of wrap(tip, w - 6).entries()) out.push(row((k ? "  " : "• ") + l, T.text));
  out.push(row("", T.text), row("This card goes away after your first message.", T.sub));
  out.push(pad + fg(T.sub) + "╰" + "─".repeat(w - 2) + "╯" + C.reset);
  return out;
}
const rightAlign = (text: string, w: number) => " ".repeat(Math.max(0, w - vis(text))) + text;
const dayStamps = new Map<string, string>();
function dayStamp(ms: number): string {
  const now = new Date(), k = `${Math.floor(ms / 60000)}|${now.toDateString()}`;
  let v = dayStamps.get(k);
  if (v === undefined) { if (dayStamps.size > 5000) dayStamps.clear(); v = dayStampOf(ms, now); dayStamps.set(k, v); }
  return v;
}
// When a message was read, as iMessage words it: the time today, otherwise the day.
function readWhen(ms: number): string {
  const st = dayStamp(ms);
  return st.startsWith("Today ") ? st.slice(6) : st.slice(0, st.lastIndexOf(" "));
}
function dayStampOf(ms: number, now: Date): string {
  const d = new Date(ms);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === now.toDateString()) return `Today ${hm}`;
  if (d.toDateString() === y.toDateString()) return `Yesterday ${hm}`;
  return `${d.toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric" })} ${hm}`;
}

// Plain text of each screen row, as cells (wide characters take two), for mouse selection.
let screenCells: string[][] = [];
function toCells(s: string): string[] {
  const out: string[] = [];
  for (const ch of s.replace(ESC_RE, "")) { const w = charW(ch); if (!w) continue; out.push(ch); if (w === 2) out.push(""); }
  return out;
}
// What each screen row holds now, so a frame only rewrites the rows that changed.
let painted: string[] = [], paintedTitle = "", lastImg = "";
function paintFrame(rows: string[], margin: number, title: string, H: number) {
  const pad = " ".repeat(margin);
  screenCells = rows.map((r) => toCells(pad + r));
  // A background reset (the end of inline code) returns to this view's background, not the terminal's.
  const paint = (r: string) => BASE + pad + r.split(C.reset).join(C.reset + BASE).replace(/\x1b\[49m/g, bg(T.base));
  let out = title !== paintedTitle ? ((paintedTitle = title), `\x1b]0;${title}\x07`) : "";
  for (let i = 0; i < H; i++) {
    const seg = i < rows.length ? `${E}${i + 1};1H${BASE}${E}2K${paint(rows[i])}` : `${E}${i + 1};1H${BASE}${E}2K`;
    if (painted[i] !== seg) { out += seg; painted[i] = seg; }
  }
  painted.length = H;
  return out;
}

function drawPreview(W: number, H: number) {
  const pv = preview!;
  const img = pv.imgs[pv.idx];
  const head = `${fg(T.blue)}‹ Back${C.reset}` + " ".repeat(Math.max(1, Math.floor((W - 2) / 2) - 6 - Math.floor(vis(`${pv.idx + 1} of ${pv.imgs.length}`) / 2))) + `${C.bold}${pv.idx + 1} of ${pv.imgs.length}${C.reset}`;
  const box = fit(img, W - 6, H - 8);
  const row = 3 + Math.floor((H - 8 - box.rows) / 2), col = 1 + Math.floor((W - box.cols) / 2);
  const rows = [head, ""];
  while (rows.length < H - 1) rows.push("");
  // Taps on a phone also open the keyboard, so everything here works by swiping too.
  const hint = pv.imgs.length > 1 ? (pv.idx === 0 ? "Swipe up for the next photo · swipe down to close" : "Swipe up: next · swipe down: back") : "Swipe down to close";
  rows[H - 4] = fg(T.sub) + center(clip(hint, W - 4), W - 2) + C.reset;
  // A big Done bar (the whole bottom rows close it).
  const doneW = Math.min(W - 4, 40), done = " ".repeat(Math.floor((doneW - 4) / 2)) + "Done" + " ".repeat(Math.ceil((doneW - 4) / 2));
  rows[H - 2] = center(bg(T.gray) + fg(T.blue) + C.bold + done + C.reset, W - 2);
  let out = paintFrame(rows, 1, agentTitle || state.agent, H);
  out += CLEAR_IMAGES + transmit(img) + place(img, row, col, box.cols, box.rows, 0, 9);
  hits = [];
  placedLast.clear();
  return out + `${E}?25l`;
}


// ---------- graphics layer ----------
// Rex draws kitty-protocol images, including images placed *behind* text (z < 0). So bubbles,
// the navigation bar, the compose field and photo stacks are drawn as smooth images underneath,
// while every word stays real terminal text that you can select and copy. Without the canvas
// library or a reported cell size, the plain text renderer is used instead.
let canvasMod: any = null;
try { canvasMod = await import("@napi-rs/canvas"); } catch {}
let cellW = 0, cellH = 0;
// Tests run in windows nobody looks at, which never report a cell size: REXCHAT_CELL=8x16 stands in.
if (TEST && process.env.REXCHAT_CELL) [cellW, cellH] = process.env.REXCHAT_CELL.split("x").map(Number);
const graphics = () => !!canvasMod && cellW > 0 && process.env.REXCHAT_TEXT !== "1";
const PX = 3; // images are drawn at 3x the cell size so they stay sharp on Retina screens

type Pic = { id: number; b64: string; sc: number };
const pics = new Map<string, Pic>();
let picId = 6000;
const picSent = new Set<number>();
// Each placement is keyed "image id:placement id" so one image can be shown in several places.
let placedLast = new Set<string>(), placedNow = new Set<string>();
const pidCount = new Map<number, number>();
function makePic(key: string, w: number, h: number, paint: (g: any, W: number, H: number) => void): Pic {
  let pc = pics.get(key);
  if (pc) return pc;
  // Huge images (a full-width top bar, a very long message) fail to show; cap each side and the area.
  const sc = Math.min(PX, 4096 / Math.max(1, w), 4096 / Math.max(1, h), Math.sqrt(6e6 / Math.max(1, w * h)));
  const c = canvasMod.createCanvas(Math.max(1, Math.round(w * sc)), Math.max(1, Math.round(h * sc)));
  const g = c.getContext("2d");
  g.scale(sc, sc);
  try { paint(g, w, h); } catch (e: any) { try { require("fs").appendFileSync(join(HOME, ".local/state/rex-chat/render.log"), `${new Date().toISOString()} ${key}: ${e?.stack || e}\n`); } catch {} }
  pc = { id: picId++, b64: Buffer.from(c.toBuffer("image/png")).toString("base64"), sc };
  if (process.env.REXCHAT_DEBUG || existsSync(join(HOME, ".local/state/rex-chat/debug"))) { try { require("fs").appendFileSync(join(HOME, ".local/state/rex-chat/render.log"), `${key} id=${pc.id} ${Math.round(w * PX)}x${Math.round(h * PX)} ${pc.b64.length}b\n`); require("fs").writeFileSync(join(HOME, ".local/state/rex-chat", `pic-${pc.id}.png`), Buffer.from(pc.b64, "base64")); } catch {} }
  pics.set(key, pc);
  return pc;
}
// Rex keeps a limited amount of picture memory per pane and quietly drops pictures that aren't on
// screen when it fills. So pictures not placed for a while are freed here (and drawn again when they
// come back), and a placement Rex answers with "image not found" sends its picture again.
const picUsed = new Map<number, number>();
const resent = new Map<number, number>();
function freeIdlePics(): string {
  const now = Date.now(), shown = new Set([...placedLast].map((k) => +k.split(":")[0]));
  const gone = new Set<number>();
  for (const [id, at] of picUsed) if (now - at > 45000 && !shown.has(id)) gone.add(id);
  if (!gone.size) return "";
  let out = "";
  for (const id of gone) { picUsed.delete(id); picSent.delete(id); resent.delete(id); out += `\x1b_Ga=d,d=I,i=${id},q=2\x1b\\`; }
  for (const [k, pc] of pics) if (gone.has(pc.id)) pics.delete(k);
  return out;
}
function picMissing(id: number) {
  const n = (resent.get(id) ?? 0) + 1;
  resent.set(id, n);
  if (n > 3 || !picSent.has(id)) return; // one Rex can't keep isn't sent forever
  picSent.delete(id); lastFrame = "";
}
function sendPic(pc: Pic): string {
  picUsed.set(pc.id, Date.now());
  if (picSent.has(pc.id)) return "";
  picSent.add(pc.id);
  let out = "";
  for (let i = 0; i < pc.b64.length; i += 4096) {
    const more = i + 4096 < pc.b64.length ? 1 : 0;
    out += i === 0 ? `\x1b_Gf=100,a=t,i=${pc.id},q=2,m=${more};${pc.b64.slice(i, i + 4096)}\x1b\\` : `\x1b_Gm=${more};${pc.b64.slice(i, i + 4096)}\x1b\\`;
  }
  return out;
}
// Place a picture that spans `rows` x `cols` cells starting at body row `row`, showing only the
// rows between `from` and `to` (screen-clipped), behind text.
// ---------- smart links: the site's icon in front, its brand colour on the text ----------
// Icons come from the linked site itself (never a third-party icon service) and are cached
// for 30 days, so a site is contacted once when one of its links first shows up.
type Fav = { img: any; rgb: string | null; dark: boolean };
const favs = new Map<string, Fav | null | "loading">();
const FAV_DIR = join(HOME, ".cache", "rex-chat", "favicons");
const hostOf = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };
function fav(url: string): Fav | null {
  const h = hostOf(url);
  if (!h || !canvasMod) return null;
  const f = favs.get(h);
  if (f === undefined) { favs.set(h, "loading"); loadFav(h); return null; }
  return f === "loading" ? null : f;
}
async function fetchIcon(h: string): Promise<Buffer | null> {
  const get = async (u: string) => {
    const r = await fetch(u, { signal: AbortSignal.timeout(4000), headers: { "User-Agent": "Mozilla/5.0 (Macintosh) rex-chat" }, redirect: "follow" });
    return r.ok ? r : null;
  };
  const tries: string[] = [];
  try {
    const page = await get(`https://${h}/`);
    if (page) {
      const html = (await page.text()).slice(0, 200000);
      const found: { href: string; score: number }[] = [];
      for (const tag of html.match(/<link\b[^>]*>/gi) || []) {
        const rel = tag.match(/\brel=["']?([^"'>]+)/i)?.[1]?.toLowerCase() || "";
        const href = tag.match(/\bhref=["']?([^"'\s>]+)/i)?.[1];
        if (!href || !/icon/.test(rel) || /mask-icon/.test(rel)) continue;
        const score = (/apple-touch/.test(rel) ? 3 : 0) + (/\.svg/i.test(href) ? 2 : /\.png/i.test(href) ? 1 : 0);
        found.push({ href: new URL(href.replace(/&amp;/g, "&"), page.url).href, score });
      }
      found.sort((a, b) => b.score - a.score);
      tries.push(...found.map((f) => f.href));
    }
  } catch {}
  tries.push(`https://${h}/favicon.ico`);
  for (const u of tries.slice(0, 4)) {
    try { const r = await get(u); if (r) { const b = Buffer.from(await r.arrayBuffer()); if (b.length > 50) return b; } } catch {}
  }
  return null;
}
async function loadFav(h: string) {
  const file = join(FAV_DIR, h.replace(/[^a-z0-9.-]/gi, "_") + ".img");
  let bytes: Buffer | null = null;
  try { if (existsSync(file) && Date.now() - statSync(file).mtimeMs < 30 * 864e5) bytes = readFileSync(file); } catch {}
  if (!bytes) {
    bytes = await fetchIcon(h);
    try { mkdirSync(FAV_DIR, { recursive: true }); await Bun.write(file, bytes || ""); } catch {}
  }
  let out: Fav | null = null;
  if (bytes && bytes.length) {
    try {
      const img = await canvasMod.loadImage(bytes);
      // Brand colour: the average of the icon's clearly coloured pixels, if it has enough of them.
      const c = canvasMod.createCanvas(24, 24), g = c.getContext("2d");
      g.drawImage(img, 0, 0, 24, 24);
      const d = g.getImageData(0, 0, 24, 24).data;
      let r = 0, gg = 0, b = 0, n = 0, lumSum = 0, opaque = 0;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3] > 160) { opaque++; lumSum += (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255; }
        const mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]);
        if (d[i + 3] > 160 && mx > 40 && (mx - mn) / mx > 0.35) { r += d[i]; gg += d[i + 1]; b += d[i + 2]; n++; }
      }
      out = { img, rgb: n >= 12 ? rgb(Math.round(r / n), Math.round(gg / n), Math.round(b / n)) : null, dark: opaque > 0 && lumSum / opaque < 0.3 };
    } catch {}
  }
  favs.set(h, out);
  // Only messages that mention this site need laying out again.
  for (const k of memo.keys()) if (k.includes(h)) memo.delete(k);
  lastFrame = "";
}
// The brand colour nudged until it reads on this background; grey icons get the usual link blue.
function linkColour(c: string | null): string {
  if (!c) return T.blue;
  let [r, g, b] = c.split(";").map(Number);
  const lum = () => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  const dark = T === DARK, to = dark ? 255 : 0;
  for (let k = 0; k < 14 && (dark ? lum() < 0.5 : lum() > 0.42); k++) { r += (to - r) * 0.15; g += (to - g) * 0.15; b += (to - b) * 0.15; }
  return rgb(Math.round(r), Math.round(g), Math.round(b));
}
// A link as text: two spaces for the icon when there is one, then the text in its colour.
// The spaces are non-breaking so wrapping never leaves the slot on the line above and the
// link at the start of the next, where the icon would land in the bubble's edge.
function linkText(text: string, url: string): string {
  const f = fav(url);
  const slot = f?.img && graphics() ? "\u00a0\u00a0" : "";
  return `${slot}\x1b[4m${fg(linkColour(f?.rgb ?? null))}${text}\x1b[24m${fg(T.text)}`;
}
function favPic(h: string, f: Fav): Pic {
  // A dark logo (GitHub's, say) on a dark background sits on a small white tile so it shows.
  const tile = f.dark && T === DARK;
  return makePic(`fav|${h}|${cellW}x${cellH}|${tile}`, cellW * 2, cellH, (g, w, hh) => {
    const s = Math.min(hh * 0.82, w * 0.62), x = (w - s) / 2 - w * 0.12, y = (hh - s) / 2;
    g.save(); g.beginPath(); g.roundRect(x, y, s, s, s * 0.22); g.clip();
    if (tile) { g.fillStyle = "#fff"; g.fillRect(x, y, s, s); const p = s * 0.14; g.drawImage(f.img, x + p, y + p, s - 2 * p, s - 2 * p); }
    else g.drawImage(f.img, x, y, s, s);
    g.restore();
  });
}
// Place each visible link's icon in the two blank cells in front of it.
function linkIcons(): string {
  let out = "";
  screenCells.forEach((cells, ri) => {
    const row = cells.map((c) => (c === "" ? "\u0001" : c)).join("");
    const place = (i: number, url: string) => {
      const f = fav(url);
      if (!f?.img || i < 2 || row[i - 1] !== "\u00a0" || row[i - 2] !== "\u00a0") return;
      out += putPic(favPic(hostOf(url), f), ri + 1, i - 1, 2, 1, 0, 1, 0);
    };
    for (const [text, url] of links) { let i = row.indexOf(text); while (i >= 0) { place(i, url); i = row.indexOf(text, i + 1); } }
    for (const m of row.matchAll(/https?:\/\/[^\s\u0001)\]>"']+/g)) place(m.index!, m[0].replace(/[.,;:]+$/, ""));
  });
  return out;
}
// Bubble images sit above cell backgrounds, so anything that needs a background inside a bubble
// (code panels, inline code, selection, search hits) is drawn as a stretched colour swatch at
// z=-1, between the bubble (z=-2) and the text.
function swatch(rgb: string): Pic {
  return makePic(`sw|${rgb}`, 4, 4, (g, w, h) => { g.fillStyle = hex(rgb); g.fillRect(0, 0, w, h); });
}
function fillRect(rgb: string, row: number, col: number, cols: number, rows = 1, z = -1): string {
  if (cols <= 0 || rows <= 0) return "";
  const pc = swatch(rgb);
  const pid = (pidCount.get(pc.id) ?? 0) + 1; pidCount.set(pc.id, pid);
  return sendPic(pc) + `${E}${row};${col}H\x1b_Ga=p,i=${pc.id},p=${pid},c=${cols},r=${rows},C=1,z=${z},q=2\x1b\\`;
}
const PANEL = () => (T === DARK ? rgb(24, 24, 26) : rgb(250, 250, 252));
const INLINE = () => (T === DARK ? rgb(58, 58, 62) : rgb(214, 214, 219));
const SELECT = () => (T === DARK ? rgb(38, 79, 140) : rgb(179, 215, 255));
const FOUND = () => rgb(255, 214, 10);
function putPic(pc: Pic, screenRow: number, col: number, cols: number, rows: number, from: number, to: number, z = -1, c0 = 0, cw = cols): string {
  if (to <= from) return "";
  const pid = (pidCount.get(pc.id) ?? 0) + 1;
  pidCount.set(pc.id, pid);
  placedNow.add(`${pc.id}:${pid}`);
  // Source crop in image pixels.
  const ih = rows * cellH * pc.sc, y = Math.round((from / rows) * ih), h = Math.round(((to - from) / rows) * ih);
  return sendPic(pc) + `${E}${screenRow + from};${col + c0}H\x1b_Ga=p,i=${pc.id},p=${pid},x=${Math.round(c0 * cellW * pc.sc)},y=${y},w=${Math.round(cw * cellW * pc.sc)},h=${h},c=${cw},r=${to - from},C=1,z=${z},q=1\x1b\\`;
}
function retirePlacements(): string {
  let out = "";
  for (const k of placedLast) if (!placedNow.has(k)) { const [i, p] = k.split(":"); out += `\x1b_Ga=d,d=i,i=${i},p=${p},q=2\x1b\\`; }
  placedLast = placedNow; placedNow = new Set(); pidCount.clear();
  return out;
}
const hex = (c: string) => "#" + c.split(";").map((n) => Number(n).toString(16).padStart(2, "0")).join("");

// iMessage bubble. The words stay terminal text on cells coloured like the bubble, so they can be
// selected and copied; this picture only paints around them: the half rows above and below, and the
// padding columns at each side, which is where the round corners and the tail live. A bubble of up to
// three text rows has a picture of its own height; a taller one repeats its middle row.
// Proportions are iMessage's: corner radius about one line, a gap of about a fifth of a line between
// bubbles from the same sender, and the tail hanging under the last bubble of a run.
function bubblePic(textCols: number, n: number, fill: string, side: "left" | "right", tail: boolean, padX: number): { pc: Pic; cols: number; rows: number } {
  const rows = Math.min(n, 3), cols = textCols + 2 * padX, W = cols * cellW, H = (rows + 2) * cellH;
  const gap = Math.max(1, Math.round(cellH * 0.1));
  const x0 = 0, x1 = W, y0 = cellH * 0.5 + gap, y1 = cellH * (rows + 1.5) - gap;
  // The corner may not cut into the first text cell: its corner sits padX cells in and half a row down.
  const px = padX * cellW, py = cellH * 0.5 - gap;
  const rad = Math.min(cellH * 1.05, (y1 - y0) / 2, px + py + Math.sqrt(2 * px * py));
  const pc = makePic(`b3|${textCols}|${rows}|${fill}|${side}|${tail}|${padX}|${cellW}x${cellH}`, W, H, (g) => {
    g.fillStyle = hex(fill);
    g.beginPath(); g.roundRect(x0, y0, x1 - x0, y1 - y0, rad); g.fill();
    if (tail) {
      // A small hook under the corner, curling outward and down: points in iMessage units, one line = 20.
      const u = cellH / 20, d = side === "left" ? 1 : -1, cx = side === "left" ? x0 : x1;
      const P = (x: number, y: number) => [cx + d * x * u, y1 + y * u] as const;
      g.beginPath(); g.moveTo(...P(22, -1));
      g.quadraticCurveTo(...P(15, 1.5), ...P(5, 7));
      g.quadraticCurveTo(...P(10, 0.5), ...P(8, -7));
      g.closePath(); g.fill();
    }
  });
  return { pc, cols, rows };
}

// Photo stack: the front photo with up to two cards peeking out behind its right edge.
const stackFront = new Map<string, number>();
async function noop() {}
function stackPic(key: string, imgs: Img[], front: number, cols: number, rows: number): Pic | null {
  const order = imgs.map((_, i) => imgs[(front + i) % imgs.length]);
  // Photos decode in the background; draw the stack once they're ready.
  if (!order.slice(0, 3).every((o) => { const im = loadCanvasImage(o.png); return im && im.complete && im.width > 0; })) return null;
  return makePic(`s|${key}|${front}|${cols}x${rows}|${cellW}x${cellH}|${T.base}`, cols * cellW, rows * cellH, (g, W, H) => {
    const peek = Math.min(order.length - 1, 2);
    const pw = W - peek * 9, ph = H - 4;
    if (existsSync(join(HOME, ".local/state/rex-chat/debug"))) require("fs").appendFileSync(join(HOME, ".local/state/rex-chat/render.log"), `stack ${key} W=${W} H=${H} ` + order.map((o) => { const im = loadCanvasImage(o.png); return `${o.png.split("/").pop()}:${im?.width}x${im?.height}:${im?.complete}`; }).join(" ") + "\n");
    for (let k = peek; k >= 1; k--) {
      const im = loadCanvasImage(order[k].png);
      g.save(); g.beginPath(); g.roundRect(k * 9, 2 + k * 6, pw, ph - k * 12, 16); g.clip();
      if (im) { const sc = Math.max(pw / im.width, ph / im.height); g.drawImage(im, k * 9 + (pw - im.width * sc) / 2, 2 + (ph - im.height * sc) / 2, im.width * sc, im.height * sc); }
      g.fillStyle = "rgba(0,0,0,0.35)"; g.fillRect(0, 0, W, H);
      g.restore();
    }
    const im = loadCanvasImage(order[0].png);
    g.save(); g.beginPath(); g.roundRect(0, 2, pw, ph, 16); g.clip();
    if (im) { const sc = Math.max(pw / im.width, ph / im.height); g.drawImage(im, (pw - im.width * sc) / 2, 2 + (ph - im.height * sc) / 2, im.width * sc, im.height * sc); }
    g.restore();
  });
}
const canvasImgs = new Map<string, any>();
function loadCanvasImage(path: string) {
  if (canvasImgs.has(path)) return canvasImgs.get(path);
  let im: any = null;
  try {
    im = new canvasMod.Image(); im.src = readFileSync(path);
    // The first draw of a fresh image can come out empty; draw it once off screen first.
    const warm = canvasMod.createCanvas(4, 4).getContext("2d"); warm.drawImage(im, 0, 0, 4, 4); warm.getImageData(0, 0, 1, 1);
  } catch { im = null; }
  canvasImgs.set(path, im);
  return im;
}

// Avatar colours per agent.
function avatarFor(agent: string): [string, string, string] {
  if (/codex/i.test(agent)) return ["#3A3A3C", "#1C1C1E", "◎"];
  if (/antigravity|agy|gemini/i.test(agent)) return ["#4C8DF6", "#9B72CB", "▲"];
  return ["#F0A36B", "#D97757", "✳"];
}
function navPic(W: number): Pic {
  const dark = T === DARK;
  return makePic(`nav|${W}|${state.agent}|${dark}|${cellW}x${cellH}`, W * cellW, 3 * cellH, (g, w, h) => {
    g.fillStyle = dark ? "#161618" : "#F6F6F6"; g.fillRect(0, 0, w, h);
    g.fillStyle = dark ? "#38383A" : "#C6C6C8"; g.fillRect(0, h - 1, w, 1);
    const [a, b, glyph] = avatarFor(state.agent);
    const r = cellH * 0.95, cx = w / 2, cy = cellH * 1.05;
    const gr = g.createLinearGradient(0, cy - r, 0, cy + r); gr.addColorStop(0, a); gr.addColorStop(1, b);
    g.fillStyle = gr; g.beginPath(); g.arc(cx, cy, r, 0, Math.PI * 2); g.fill();
    // Glyphs are drawn as shapes so they don't depend on fonts.
    g.strokeStyle = "#fff"; g.fillStyle = "#fff"; g.lineCap = "round"; g.lineWidth = Math.max(1.5, r * 0.16);
    if (glyph === "✳") {
      for (let k = 0; k < 8; k++) { const a = (k * Math.PI) / 4; g.beginPath(); g.moveTo(cx + Math.cos(a) * r * 0.12, cy + Math.sin(a) * r * 0.12); g.lineTo(cx + Math.cos(a) * r * 0.55, cy + Math.sin(a) * r * 0.55); g.stroke(); }
    } else if (glyph === "◎") {
      g.beginPath(); g.arc(cx, cy, r * 0.45, 0, Math.PI * 2); g.stroke();
    } else {
      g.beginPath(); g.moveTo(cx, cy - r * 0.5); g.lineTo(cx + r * 0.45, cy + r * 0.4); g.lineTo(cx - r * 0.45, cy + r * 0.4); g.closePath(); g.fill();
    }
  });
}
function composePic(cols: number, rows: number, mode: "send" | "stop" | "mic"): Pic {
  const dark = T === DARK;
  const canSend = mode === "send";
  return makePic(`cmp|${cols}|${rows}|${mode}|${dark}|${cellW}x${cellH}`, cols * cellW, rows * cellH, (g, w, h) => {
    const r = cellH * 0.62;
    const cy = h - cellH * 1.5; // middle of the last text row
    // Field. No "+" button: a terminal can't open the phone's photo picker; drop or paste files instead.
    const fx = cellW, fw = w - fx - 2, fy = cellH * 0.4, fh = h - cellH * 0.8;
    g.strokeStyle = dark ? "#3A3A3C" : "#C6C6C8"; g.lineWidth = 1; g.beginPath(); g.roundRect(fx + 0.5, fy, fw - 1, fh, Math.min(cellH * 0.75, fh / 2)); g.stroke();
    // Send button
    const sx = w - cellW * 2 - 2, sy = cy;
    if (canSend) {
      g.fillStyle = hex(T.blue); g.beginPath(); g.arc(sx, sy, r * 0.8, 0, Math.PI * 2); g.fill();
      g.strokeStyle = "#fff"; g.lineWidth = 2; g.lineCap = "round"; g.beginPath();
      g.moveTo(sx, sy + r * 0.4); g.lineTo(sx, sy - r * 0.4); g.moveTo(sx - r * 0.35, sy - r * 0.05); g.lineTo(sx, sy - r * 0.4); g.lineTo(sx + r * 0.35, sy - r * 0.05); g.stroke();
    } else if (mode === "stop") {
      g.fillStyle = dark ? "#3A3A3C" : "#D1D1D6"; g.beginPath(); g.arc(sx, sy, r * 0.8, 0, Math.PI * 2); g.fill();
      g.fillStyle = dark ? "#FFFFFF" : "#1C1C1E"; g.beginPath(); g.roundRect(sx - r * 0.28, sy - r * 0.28, r * 0.56, r * 0.56, 2); g.fill();
    } // an empty field shows no button: there's nothing to send and no voice messages
  });
}
// Thumbnails of photos about to be sent: rounded cards with a small remove badge.
function trayPic(imgs: Img[], tileCols: number, rows: number, badge = true): Pic | null {
  // Photos decode in the background, and the size is known before the pixels are: wait for both, or
  // an empty picture gets drawn and kept.
  if (!imgs.every((o) => { const im = loadCanvasImage(o.png); return im && im.complete && im.width > 0; })) return null;
  const dark = T === DARK;
  return makePic(`tray|${imgs.map((i) => i.id).join(",")}|${tileCols}x${rows}|${dark}|${cellW}x${cellH}|${badge}`, imgs.length * (tileCols + 1) * cellW, rows * cellH, (g, _w, h) => {
    const tw = tileCols * cellW;
    imgs.forEach((o, i) => {
      const im = loadCanvasImage(o.png); const x = i * (tileCols + 1) * cellW;
      g.save(); g.beginPath(); g.roundRect(x + 1, 1, tw - 2, h - 2, 10); g.clip();
      const sc = Math.max(tw / im.width, h / im.height);
      g.drawImage(im, x + (tw - im.width * sc) / 2, (h - im.height * sc) / 2, im.width * sc, im.height * sc);
      g.restore();
      g.strokeStyle = dark ? "rgba(255,255,255,0.18)" : "rgba(0,0,0,0.15)"; g.lineWidth = 1; g.beginPath(); g.roundRect(x + 1.5, 1.5, tw - 3, h - 3, 10); g.stroke();
      if (!badge) return;
      const bx = x + tw - 11, by = 11;
      g.fillStyle = "rgba(0,0,0,0.6)"; g.beginPath(); g.arc(bx, by, 7, 0, Math.PI * 2); g.fill();
      g.strokeStyle = "#fff"; g.lineWidth = 1.5; g.lineCap = "round"; g.beginPath();
      g.moveTo(bx - 3, by - 3); g.lineTo(bx + 3, by + 3); g.moveTo(bx + 3, by - 3); g.lineTo(bx - 3, by + 3); g.stroke();
    });
  });
}
function typingPic(k: number): Pic {
  return makePic(`typ|${k}|${T.gray}|${T.base}|${cellW}x${cellH}`, 9 * cellW, 3 * cellH, (g) => {
    const x0 = cellW + 4, y0 = cellH * 0.5, bw = 7 * cellW - 4, bh = cellH * 2 - 2;
    g.fillStyle = hex(T.gray);
    g.beginPath(); g.roundRect(x0, y0, bw, bh, bh / 2); g.fill();
    g.beginPath(); g.arc(x0 + 3, y0 + bh - 3, 6, 0, Math.PI * 2); g.fill();
    g.beginPath(); g.arc(x0 - 3, y0 + bh + 4, 3, 0, Math.PI * 2); g.fill();
    for (let i = 0; i < 3; i++) {
      g.fillStyle = i === k ? hex(T.text) : hex(T.sub);
      g.beginPath(); g.arc(x0 + bw / 2 + (i - 1) * 11, y0 + bh / 2, 4, 0, Math.PI * 2); g.fill();
    }
  });
}

type Layer = { line: number; rows: number; col: number; cols: number; pc: Pic; z?: number; bub?: { n: number; rows: number; pad: number } };
let stackHits: { r0: number; r1: number; c0: number; c1: number; key: string; imgs: Img[] }[] = [];

// Laying out a message (markdown, wrapping, widths) is the costly part of a frame, and a sent
// message never changes, so each one is laid out once per width and theme.
const memo = new Map<string, any>();
function memoize<T>(key: string, make: () => T): T {
  if (memo.has(key)) return memo.get(key);
  if (memo.size > 4000) memo.clear();
  const v = make(); memo.set(key, v); return v;
}
const themeKey = () => (T === DARK ? "d" : "l");
function agentLines(text: string, width: number): string[] {
  return memoize(`a|${themeKey()}|${width}|${text}`, () => {
    const lines: string[] = [];
    for (const l of prose(text)) lines.push(...wrap(l, width));
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    while (lines.length && !lines[0].trim()) lines.shift();
    return lines.length ? lines : [""];
  });
}
function userLines(text: string, width: number): string[] {
  // Your messages get the same Markdown formatting as the agent's (lists, bold, code, links).
  return memoize(`u|${themeKey()}|${width}|${text}`, () => { const out: string[] = []; if (text) for (const l of prose(text)) out.push(...wrap(l, width)); return out; });
}
const plainOf = (m: { role: Role; text: string }) => memoize(`p|${m.role}|${m.text}`, () => m.role === "user" ? splitAttachments(m.text).text : prose(m.text).map((l) => (l.startsWith(TABLE_MARK) ? tablePlain(l) : l)).join("\n").replace(ESC_RE, "").replace(/[\u0002\u0004]/g, ""));
const splitMemo = (text: string) => memoize(`s|${text}`, () => splitAttachments(text));
const widest = (lines: string[]) => memoize(`w|${lines.join("\u0000")}`, () => Math.max(1, ...lines.map(vis)));
// Photos the agent names by path in a reply (a screenshot it took, images it made) show under it.
const agentPhotos = (text: string): Img[] => memoize(`ap|${text}`, () =>
  [...new Set(text.match(PATH_RE) || [])].map((p) => p.replace(/^file:\/\//, "").replace(/\\ /g, " ").replace(/^~/, HOME))
    .filter((p) => IMAGE_EXT.test(p) && existsSync(p)).map((p) => loadImg(p)).filter(Boolean) as Img[]);
// The reply's text without the paths of photos shown as thumbnails under it.
const withoutPhotoPaths = (text: string): string => memoize(`np|${text}`, () =>
  text.replace(PATH_RE, (p) => {
    const f = p.replace(/^file:\/\//, "").replace(/\\ /g, " ").replace(/^~/, HOME);
    return IMAGE_EXT.test(f) && existsSync(f) ? "" : p;
  }).replace(/``|\*\*\*\*/g, "").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim());
// Only the newest messages are laid out: TAIL to start with, doubling when you scroll near the top
// of what's laid out. Search lays out everything.
const TAIL = 12;
let tailN = TAIL;

// Reactions and the message menu. A tap on a bubble from a touch screen (or a right-click) opens a
// sheet above the field: reactions for the agent's messages, then Reply and Copy. A reaction shows as
// a badge on the bubble at once; the agent hears about it as a note at the top of your next message,
// so a heart never costs a turn. Taking it off before you send means nothing is sent.
const REACTIONS = ["❤️", "👍", "👎", "😂", "‼️", "❓"];
type MsgRef = { key: string; role: Role; text: string; at?: number };
const msgKey = (m: { role: Role; text: string; at?: number }) => `${m.role}|${m.at ?? 0}|${m.text.slice(0, 80)}`;
const REACT_FILE = TEST ? join(require("os").tmpdir(), "rexchat-test-reactions.json") : join(HOME, ".local", "state", "rex-chat", "reactions.json");
let reactions: Record<string, string> = (() => { try { return JSON.parse(readFileSync(REACT_FILE, "utf8")) || {}; } catch { return {}; } })();
let reactQueue: { key: string; emoji: string; excerpt: string }[] = [];
let sheetFor: MsgRef | null = null, replyTo: MsgRef | null = null;
let rowRef = new Map<number, MsgRef>();
let inputChunk = 0, pressChunk = -1;
// One line of a message, for notes and quotes.
function excerpt(text: string, n = 70): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t;
}
function react(m: MsgRef, emoji: string) {
  const had = reactions[m.key];
  if (had === emoji) delete reactions[m.key]; else reactions[m.key] = emoji;
  reactQueue = reactQueue.filter((r) => r.key !== m.key);
  if (reactions[m.key]) reactQueue.push({ key: m.key, emoji, excerpt: excerpt(plainOf(m)) });
  const keys = Object.keys(reactions);
  if (keys.length > 400) for (const k of keys.slice(0, keys.length - 400)) delete reactions[k];
  try { mkdirSync(dirname(REACT_FILE), { recursive: true }); writeFileSync(REACT_FILE, JSON.stringify(reactions)); } catch {}
  sheetFor = null; lastFrame = "";
}
// The notes your message carries: reactions since you last wrote, and what it replies to.
function withNotes(text: string): string {
  if (text.startsWith("/")) return text; // a command must stay first on its line
  const notes = reactQueue.map((r) => `[I reacted ${r.emoji} to your message: "${r.excerpt}"]`);
  if (replyTo) notes.push(`[Replying to your message: "${excerpt(plainOf(replyTo), 160)}"]`);
  reactQueue = []; replyTo = null;
  return notes.length ? [...notes, text].join("\n") : text;
}
// The other way: a message with notes shows its reply as a quote and hides the reaction notes,
// which already show as badges.
const NOTE_RE = /^\[(I reacted \S+ to your message|Replying to your message): "(.*)"\]$/;
function splitNotes(text: string): { reply: string; rest: string } {
  const lines = text.split("\n");
  let reply = "", k = 0;
  for (; k < lines.length; k++) { const m = lines[k].match(NOTE_RE); if (!m) break; if (m[1].startsWith("Replying")) reply = m[2]; }
  return k ? { reply, rest: lines.slice(k).join("\n") } : { reply: "", rest: text };
}
// A time under each run of bubbles: the time today, otherwise the day and time.
function shortWhen(ms: number): string {
  const st = dayStamp(ms);
  return st.startsWith("Today ") ? st.slice(6) : st;
}
// A one-row rounded panel: the sheet's reaction strip and its buttons, and the chosen reaction.
function pillPic(cols: number, fill: string): Pic {
  return makePic(`pl|${cols}|${fill}|${cellW}x${cellH}`, cols * cellW, cellH, (g, W, H) => {
    g.fillStyle = hex(fill); g.beginPath(); g.roundRect(0, 0, W, H, H / 2); g.fill();
  });
}
function badgePic(): Pic {
  return makePic(`rx|${T.chip}|${T.base}|${cellW}x${cellH}`, 4 * cellW, cellH, (g, W, H) => {
    g.fillStyle = hex(T.base); g.beginPath(); g.roundRect(0, 0, W, H, H / 2); g.fill();
    g.fillStyle = hex(T.chip); g.beginPath(); g.roundRect(1.5, 1.5, W - 3, H - 3, (H - 3) / 2); g.fill();
  });
}
function drawThreadGfx(W: number, H: number): string {
  const plain = chatStyle === "plain";
  // The plain look keeps lines to a readable 110 columns, centred.
  const margin = plain ? Math.max(0, Math.floor((W - Math.max(20, Math.min(W - 4, 110))) / 2)) : W > 166 ? Math.floor((W - 160) / 2) : W >= 100 ? 3 : 0;
  const inner = plain ? Math.max(20, Math.min(W - 4, 110)) : Math.max(24, W - margin * 2);
  const ind = plain ? 2 : 3; // where the compose text and the photo tray start
  // Phones use most of the width; wider screens keep a readable column.
  const maxText = Math.max(10, Math.floor(inner * (W >= 100 ? 0.62 : W >= 70 ? 0.74 : 0.92)) - 6);
  const msgs = state.msgs;
  const live = state.working && msgs.length && msgs[msgs.length - 1].role === "agent" ? msgs[msgs.length - 1] : null;
  prunePending(msgs);
  type Item = { role: Role; text: string; at?: number; pending?: boolean; steps?: string[]; trail?: Trail; live?: boolean };
  // Claude logs a stop as a message from you; it isn't one, so it stays out of the thread.
  const items: Item[] = msgs.filter((m) => !(m.role === "user" && /^\[Request interrupted by user/.test(m.text.trim()))).map((m) => ({ role: m.role, text: m.text, at: m.at, steps: m.steps, trail: m.trail }));
  for (const p of pending) items.push({ role: "user", text: p.text, at: p.at, pending: true });
  // With thinking shown, the turn in progress appears as it happens.
  // A turn that ended without a reply (stopped, or failed like a used-up quota) still shows its steps.
  const unanswered = !state.working && state.msgs[state.msgs.length - 1]?.role === "user";
  if (showThinking && (state.working || unanswered) && tailTrail(state.trail).length) items.push({ role: "agent", text: "", trail: tailTrail(state.trail), live: true });
  const lastUser = items.map((m) => m.role).lastIndexOf("user");

  const body: string[] = [];
  const layers: Layer[] = [];
  // Clickable spots, by body line; mapped to screen rows once the scroll position is known.
  const lineActs: { line: number; c0: number; c1: number; fn: () => void }[] = [];
  type Stack = { line: number; rows: number; col: number; cols: number; key: string; imgs: Img[] };
  const stacks: Stack[] = [];
  const strips: { line: number; rows: number; col: number; tc: number; imgs: Img[] }[] = [];
  lastPhotos = [];
  let prevAt = 0;
  // A bubble: picture behind, text on top. Returns nothing; pushes rows.
  const fills: { line: number; col: number; cols: number; rgb: string }[] = [];
  // Bubbles from the same sender share a row: the one above's lower edge and the next one's upper
  // edge. Anything else that follows a bubble first closes that row.
  const padX = inner >= 40 ? 2 : 1, edge = inner >= 40 ? 1 : 0; // edge: iMessage keeps bubbles off the screen's sides
  let capOpen = false;
  const pushBubble = (lines: string[], side: "left" | "right", fill: string, ink: string, tail: boolean) => {
    const textCols = widest(lines);
    const b = bubblePic(textCols, lines.length, fill, side, tail, padX);
    const col = side === "right" ? inner - b.cols - edge : edge;
    body.push(""); // its top edge; after another bubble, also that one's bottom edge
    layers.push({ line: body.length - 1, rows: lines.length + 2, col, cols: b.cols, pc: b.pc, z: -2, bub: { n: lines.length, rows: b.rows, pad: padX } });
    for (const l of lines) {
      // A code line's panel keeps its own colour; other text cells take the bubble's.
      const rowBg = l.startsWith(panelBg()) ? panelBg() : bg(fill), sty = rowBg + fg(ink);
      const t = l.split(C.reset).join(C.reset + sty).replace(/\x1b\[49m/g, rowBg);
      body.push(" ".repeat(col + padX) + sty + t + " ".repeat(Math.max(0, textCols - vis(l))) + C.reset);
    }
    capOpen = true;
    return { col, cols: b.cols };
  };
  const close = () => { if (capOpen) { body.push(""); capOpen = false; } }; // the last bubble's lower half-row
  // Plain look: your text right-aligned on a tinted block, the agent's indented under its name.
  const pushPlain = (lines: string[], side: "left" | "right") => {
    const w = side === "right" ? widest(lines) : 0;
    for (const l of lines) {
      if (side === "left") { body.push("  " + fg(T.text) + l.split(C.reset).join(C.reset + fg(T.text)) + C.reset); continue; }
      const tint = bg(T.gray) + fg(T.text);
      const cell = ` ${l}${" ".repeat(Math.max(0, w - vis(l)))} `;
      body.push(" ".repeat(Math.max(0, inner - vis(cell))) + tint + cell.split(C.reset).join(C.reset + tint).replace(/\x1b\[49m/g, bg(T.gray)) + C.reset);
    }
  };
  const label = (who: string, colour: string, at?: number, tag = "") =>
    `${fg(colour)}${C.bold}${who}${C.reset}${at ? `${fg(T.sub)} · ${stamp(at)}${C.reset}` : ""}${tag ? `${fg(T.sub)} · ${tag}${C.reset}` : ""}`;
  const pushPhotos = (imgs: Img[], side: "left" | "right" = "right") => {
    // Plain look: several photos are separate thumbnails, each opening on its own.
    if (imgs.length > 1) {
      const TR = W < 70 ? 5 : 7, tc = Math.max(4, Math.round((TR * cellH) / cellW) - 1);
      const perRow = Math.max(1, Math.floor((inner - 2) / (tc + 1)));
      for (let k = 0; k < imgs.length; k += perRow) {
        const row = imgs.slice(k, k + perRow), cols = row.length * (tc + 1);
        strips.push({ line: body.length, rows: TR, col: side === "left" ? 2 : inner - cols, tc, imgs: row });
        for (let r = 0; r < TR; r++) body.push("");
        if (k + perRow < imgs.length) body.push("");
      }
      lastPhotos = imgs;
      return;
    }
    const key = imgs.map((x) => x.id).join(",");
    const lab = imgs.length > 1 ? `▦ ${imgs.length} photos` : "";
    if (lab) body.push(side === "left" ? "  " + fg(T.blue) + lab + C.reset : fg(T.blue) + rightAlign(lab + " ", inner) + C.reset);
    const peek = Math.min(imgs.length - 1, 2);
    const box = fit(imgs[stackFront.get(key) ?? 0], Math.min(W >= 100 ? 36 : Math.floor(inner * 0.62), 44), 16);
    const cols = box.cols + Math.ceil((peek * 9) / cellW);
    stacks.push({ line: body.length, rows: box.rows, col: side === "left" ? 2 : inner - cols - 1, cols, key, imgs });
    for (let k = 0; k < box.rows; k++) body.push("");
    lastPhotos = imgs;
  };
  const pushSteps = (m: Item, when = "") => {
    if (!m.steps?.length) return;
    const key = `${m.at}|${m.steps[0]}`;
    const open = expandedSteps.has(key);
    const lab = `${when ? when + " · " : ""}${stepSummary(m.steps)} · ${open ? "hide" : "show"}`;
    lineActs.push({ line: body.length, c0: 2, c1: 2 + vis(lab), fn: () => { open ? expandedSteps.delete(key) : expandedSteps.add(key); } });
    body.push("  " + fg(T.sub) + clip(lab, inner - 4) + C.reset);
    if (open) for (const st of m.steps) body.push("    " + fg(T.sub) + clip(st, inner - 6) + C.reset);
  };
  const lineMsg: string[] = [];
  const lineRef: MsgRef[] = [];
  const T0 = performance.now();
  if (searchMode) tailN = Number.MAX_SAFE_INTEGER; // and stays laid out after, until you're back at the bottom
  const first = Math.max(0, items.length - tailN);
  prevAt = items[first - 1]?.at || 0;
  items.forEach((m, i) => {
    if (i < first) return;
    if (m.role === "event") { close(); body.push("", fg(T.sub) + center(`── ${m.text} ──`, inner) + C.reset, ""); return; }
    const from = body.length;
    try { renderItem(m, i); } finally {
      const t = plainOf(m), ref = m.live ? null : { key: msgKey(m), role: m.role, text: m.text, at: m.at };
      for (let k = from; k < body.length; k++) { lineMsg[k] = t; if (ref) lineRef[k] = ref; }
    }
  });
  close();
  if (!welcomed) body.push(...welcomeCard(inner));
  if (!plain) body.push(""); // keeps the last line off the rows above the field
  function renderItem(m: Item, i: number) {
    const next = items[i + 1], prev = items[i - 1];
    if (plain) {
      body.push("");
      if (m.role === "user") {
        const { text, files } = splitMemo(m.text);
        const imgs = files.filter((f) => f.kind === "image" && f.path).map((f) => loadImg(f.path!)).filter(Boolean) as Img[];
        const rest = files.filter((f) => !imgs.some((g) => g.src === f.path));
        const lab = label("You", T.blue, m.at, m.pending ? (state.working ? "queued" : "sending") : "");
        body.push(" ".repeat(Math.max(0, inner - vis(lab))) + lab);
        if (imgs.length) pushPhotos(imgs);
        if (rest.length) body.push(fg(T.sub) + rightAlign(`▸ ${clip(attachLabel(rest), inner - 4)} `, inner) + C.reset);
        const nt = splitNotes(text);
        if (nt.reply) body.push(fg(T.sub) + rightAlign(`↩ “${clip(nt.reply, inner - 8)}” `, inner) + C.reset);
        pushPlain(userLines(nt.rest, Math.max(16, Math.floor(inner * 0.8)) - 2), "right");
      } else {
        const rxp = reactions[msgKey(m)];
        body.push(label(state.agent, T.orange, m.at, m.live && state.working ? "working" : m.live ? "stopped" : "") + (rxp ? "  " + rxp : ""));
        if (showThinking && m.trail?.length) {
          // Everything but the final reply; a turn in progress shows all of it.
          const wl = workLines(m.trail, m.live ? -1 : m.trail.map((e) => e.k).lastIndexOf("note"), inner - 4);
          for (const l of wl) body.push("  " + l);
          if (m.live) return;
          if (wl.length) body.push("");
        }
        const shown = agentPhotos(m.text);
        pushPlain(agentLines(shown.length ? withoutPhotoPaths(m.text) : m.text, inner - 2), "left");
        if (shown.length) { body.push(""); pushPhotos(shown, "left"); }
        if (!showThinking && (!next || next.role !== "agent")) pushSteps(m);
      }
      return;
    }
    if (m.at && (!prevAt || m.at - prevAt > 60 * 60 * 1000 || new Date(m.at).toDateString() !== new Date(prevAt).toDateString())) {
      // iMessage's divider: the day in bold, the time in regular weight.
      close(); const st = dayStamp(m.at), k = st.lastIndexOf(" ");
      body.push("", " ".repeat(Math.max(0, Math.floor((inner - vis(st)) / 2))) + fg(T.sub) + C.bold + st.slice(0, k) + "\x1b[22m" + st.slice(k) + C.reset);
    }
    if (m.at) prevAt = m.at;
    if (prev && prev.role !== m.role) close();
    const runEnd = !next || next.role !== m.role;
    if (m.role === "user") {
      const { text, files } = splitMemo(m.text);
      const imgs = files.filter((f) => f.kind === "image" && f.path).map((f) => loadImg(f.path!)).filter(Boolean) as Img[];
      const rest = files.filter((f) => !imgs.some((g) => g.src === f.path));
      if (imgs.length) { close(); pushPhotos(imgs); }
      if (rest.length) { pushBubble([attachLabel(rest)], "right", T.chip, T.text, false); }
      const nt = splitNotes(text);
      if (nt.reply) { close(); body.push("", fg(T.sub) + rightAlign(`↩ “${clip(nt.reply, maxText)}”` + " ".repeat(padX + edge), inner) + C.reset); }
      const lines = userLines(nt.rest, maxText);
      if (lines.length) pushBubble(lines, "right", T.fill, T.onBlue, runEnd);
      if (runEnd) close();
      const sent = m.at ? shortWhen(m.at) : "";
      if (i === lastUser) {
        const reply = items.slice(i + 1).find((x) => x.role === "agent");
        const receipt = m.pending ? (state.working ? "Queued" : "Sending…") : state.working || reply ? "Read" : "Delivered";
        // "Read 20:01" like iMessage: the word in bold, then when the agent picked it up.
        const when = receipt === "Read" && reply?.at ? " " + readWhen(reply.at) : "";
        close(); body.push(fg(T.sub) + rightAlign((sent && !m.pending && receipt !== "Read" ? sent + " · " : "") + C.bold + receipt + "\x1b[22m" + when + " ".repeat(padX + edge), inner) + C.reset);
      } else if (runEnd && sent) body.push(fg(T.sub) + rightAlign(sent + " ".repeat(padX + edge), inner) + C.reset);
    } else {
      if (showThinking && m.trail?.length) {
        close();
        const wl = workLines(m.trail, m.live ? -1 : m.trail.map((e) => e.k).lastIndexOf("note"), Math.min(inner - 4, maxText + 6));
        for (const l of wl) body.push("  " + l);
        if (m.live) return;
      }
      const shown = agentPhotos(m.text);
      const rx = reactions[msgKey(m)];
      if (rx) close(); // the badge sits on the bubble's top edge, so that row can't be shared
      const top = body.length;
      const bb = pushBubble(agentLines(shown.length ? withoutPhotoPaths(m.text) : m.text, maxText), "left", T.gray, T.text, runEnd && !shown.length);
      if (rx) {
        // On the top right corner, like a tapback: the emoji is text, the round chip behind it a picture.
        const ec = bb.col + bb.cols - 2;
        body[top] = " ".repeat(ec) + rx;
        layers.push({ line: top, rows: 1, col: ec - 1, cols: 4, pc: badgePic(), z: -1 });
      }
      if (shown.length) { close(); pushPhotos(shown, "left"); }
      if (runEnd) {
        close();
        const when = m.at ? shortWhen(m.at) : "";
        if (!showThinking && m.steps?.length) pushSteps(m, when);
        else if (when) body.push("  " + fg(T.sub) + when + C.reset);
      }
    }
  }
  if (prompt) {
    const q: string[] = [];
    prompt.question.forEach((l, k) => q.push(...wrap(k === 0 ? C.bold + l + C.reset : l, maxText)));
    const lines: string[] = [...q];
    if (q.length) lines.push("");
    const optLine: number[] = [];
    prompt.options.forEach((o, k) => {
      optLine.push(lines.length);
      const mark = k === prompt!.cur ? "›" : " ";
      wrap(`${mark} ${o.n}. ${o.label}`, maxText).forEach((w, j) => lines.push((j ? "     " : "") + fg(T.blue) + w + C.reset));
      if (o.desc) wrap(o.desc, maxText - 5).forEach((w) => lines.push("     " + fg(T.sub) + w + C.reset));
    });
    if (body.length && body[body.length - 1] !== "") body.push("");
    if (plain) body.push(label(state.agent, T.orange, undefined, "needs you"));
    close();
    const first = plain ? body.length : body.length + 1; // pushBubble adds a spacer row first
    if (plain) pushPlain(lines, "left"); else pushBubble(lines, "left", T.gray, T.text, true);
    prompt.options.forEach((_, k) => {
      const end = k + 1 < optLine.length ? optLine[k + 1] : lines.length;
      for (let r = optLine[k]; r < end; r++) lineActs.push({ line: first + r, c0: 0, c1: maxText + 6, fn: () => choosePrompt(k) });
    });
    if (plain) body.push(""); else close();
    body.push("  " + fg(T.sub) + `Tap an option or press its number` + C.reset, "");
  } else if (state.working && !plain) {
    layers.push({ line: body.length, rows: 3, col: 0, cols: 9, pc: typingPic(tick % 3) });
    const el = state.since ? fmtElapsed(Date.now() - state.since) : "";
    const lastStep = live?.steps?.length ? live.steps[live.steps.length - 1] : "";
    const note = lastStep || (live ? (live.text.split("\n").find((l) => l.trim()) || "") : "");
    const meta = [el, state.steps ? `${state.steps} step${state.steps === 1 ? "" : "s"}` : "", note].filter(Boolean).join(" · ");
    body.push("", " ".repeat(10) + fg(T.sub) + clip(meta, inner - 11) + C.reset, "");
  }

  // Navigation bar: avatar (picture), name and status (text), back chevron.
  const errShown = !prompt && !state.note && !state.working && !!agentError;
  const status = prompt ? "needs you" : state.note || (state.working ? "typing…" : errShown ? short(agentError, Math.max(20, inner - 20)) : "");
  const nameTxt = `${state.agent} ›`;
  if (PROF) require("fs").appendFileSync(PROF, `  items ${(performance.now() - T0).toFixed(1)}ms n=${items.length}\n`);
  const nav = [
    fg(T.blue) + " ‹" + C.reset,
    "",
    center(fg(T.text) + nameTxt + C.reset + (status ? fg(errShown ? T.red : state.note ? T.orange : T.sub) + "  " + status + C.reset : ""), inner + (status ? vis(status) + 2 : 0) - (status ? vis(status) + 2 : 0)),
  ];
  if (flash && Date.now() < flashUntil) nav[2] = fg(T.red) + center(flash, inner) + C.reset;
  {
    // One header row: name and status on the left, keys on the right.
    const left = `${C.bold}${state.agent}${C.reset}${fg(T.sub)} · chat${C.reset}` + (prompt || state.note ? `  ${fg(T.orange)}${prompt ? "needs you" : state.note}${C.reset}` : "");
    const keys = "";
    nav.length = 0;
    // On a phone, Rex's own title bar already names the agent; the thread gets the row.
    if (W >= 70) nav.push(clip(left + " ".repeat(Math.max(1, inner - vis(left) - keys.length)) + fg(T.sub) + keys + C.reset, inner));
  }

  // Compose bar: "+" button, rounded field (picture) and the typed text on top.
  const fieldCols = plain ? inner - 3 : inner - 7;
  const iv = inputView(fieldCols);
  const shown = input ? iv.shown : [""];
  const canSend = !!(input.trim() || attached.length);
  const mode: "send" | "stop" | "mic" = canSend ? "send" : state.working ? "stop" : "mic";
  let barRows = shown.length + 2;
  // On a phone, one empty row under the input keeps it off Rex's own message bar.
  const padBottom = plain ? 3 : 0; // plain: rule, empty row and key hints under the input
  const bar: string[] = [];
  const chipRows: string[] = [];
  // Claude's task list sits above the field while there's work on it; tap its first row to fold it.
  const taskTop = chipRows.length, tRows = taskRows(inner - 2, W < 70);
  for (const r of tRows) chipRows.push("  " + r);
  let infoRow = -1, infoCols = 0;
  // Photos waiting to be sent show as thumbnail cards above the field; other files as chips.
  const trayImgs = (attached as Attach[]).filter((f) => f.kind === "image" && f.path).map((f) => loadImg(f.path!)).filter(Boolean) as Img[];
  const TRAY_ROWS = 4, tileCols = Math.max(4, Math.round((TRAY_ROWS * cellH) / cellW));
  const others = (attached as Attach[]).filter((f) => !(f.kind === "image" && f.path && loadImg(f.path)));
  if (trayImgs.length) {
    chipRows.push("");
    for (let k = 0; k < TRAY_ROWS; k++) chipRows.push("");
    const hint = fg(T.sub) + "click to view · ⌫ removes" + C.reset;
    chipRows[TRAY_ROWS] = " ".repeat(ind + 1 + trayImgs.length * (tileCols + 1) + 1) + hint;
  }
  if (others.length) {
    const chips = others.map((f) => `${bg(T.chip)}${fg(T.text)} ${ICONS[f.kind]} ${f.name}${f.bytes !== undefined ? ` · ${fmtBytes(f.bytes)}` : ""} ${C.reset}`).join(" ");
    chipRows.push(" ".repeat(ind) + clip(chips, inner - 16) + (trayImgs.length ? "" : "  " + fg(T.sub) + "⌫ removes" + C.reset));
  }
  // The reaction sheet for a tapped message, or the reply you're writing.
  let sheetTop = -1, replyRow = -1;
  if (sheetFor) {
    sheetTop = chipRows.length;
    chipRows.push("", "  " + fg(T.sub) + "“" + clip(excerpt(plainOf(sheetFor), inner), inner - 8) + "”" + C.reset);
    if (sheetFor.role === "agent") {
      const cur = reactions[sheetFor.key];
      chipRows.push("  " + REACTIONS.map((e) => " " + e + " ").join("  "));
    } else chipRows.push("");
    chipRows.push("");
    chipRows.push("  " + fg(T.blue) + " Reply " + C.reset + "   " + fg(T.blue) + " Copy " + C.reset + "   " + fg(T.text) + " Cancel " + C.reset, "");
  } else if (replyTo) {
    replyRow = chipRows.length;
    chipRows.push("  " + fg(T.sub) + "↩ Replying to “" + clip(excerpt(plainOf(replyTo), inner), inner - 26) + "”  " + C.reset + fg(T.blue) + "✕" + C.reset);
  }
  // Slash-command menu above the field.
  const menu = slashMatches();
  // The plain look draws the menu as a tinted panel set off from the thread by an empty row.
  if (plain && menu.length) chipRows.push("");
  const menuTop = chipRows.length;
  if (plain) menu.forEach((c, k) => {
    const on = k === menuSel, w = inner - ind;
    const panel = on ? bg(T.fill) : bg(T.gray);
    const nameW = Math.min(18, Math.max(...menu.map((m) => m.name.length)));
    const name = (on ? fg(T.onBlue) + C.bold : fg(T.blue) + C.bold) + c.name + "\x1b[22m" + " ".repeat(Math.max(0, nameW - c.name.length));
    const desc = c.desc ? "  " + (on ? fg(T.onBlue) : fg(T.sub)) + c.desc : "";
    const row = clip(" " + name + desc, w - 1);
    chipRows.push(" ".repeat(ind) + panel + row.split(C.reset).join(C.reset + panel) + panel + " ".repeat(Math.max(0, w - vis(row))) + C.reset);
  });
  else menu.forEach((c, k) => {
    const row = clip(`${c.name}${c.desc ? "  " + fg(T.sub) + c.desc : ""}`, inner - 10);
    chipRows.push(" ".repeat(ind) + (k === menuSel ? `\x1b[${T === DARK ? "48;2;44;44;46" : "48;2;229;229;234"}m` : "") + fg(T.text) + " " + row + " " + C.reset);
  });
  const ph = plain ? "Message" : "rexMessage";
  const hintIdle = plain ? ph : W < 60 ? ph : state.working ? `${ph}  ·  Ctrl+C stops  ·  Ctrl+F search` : `${ph}  ·  / commands  ·  Ctrl+F search  ·  Esc terminal`;
  shown.forEach((l, i) => {
    const content = searchMode
      ? fg(T.text) + "Search: " + search.q + C.reset + fg(T.sub) + (search.q ? `   ${search.count ? `${(search.idx % search.count) + 1} of ${search.count}` : "no matches"}  ·  Enter older  ·  Esc done` : "   type to find in this chat  ·  Esc done") + C.reset
      : input ? fg(T.text) + l + C.reset
      : suggestion && !state.working && !prompt ? fg(T.sub) + clip(suggestion, fieldCols - 8) + "  " + fg(T.hair) + "Tab" + C.reset
      : fg(T.sub) + hintIdle + C.reset;
    // The field ends where the send button begins; hints that don't fit are cut, never wrapped.
    const fit = input && !searchMode ? content : clip(content, plain ? inner - 2 : inner - 8);
    bar.push(plain ? (i === 0 ? fg(T.blue) + "›" + C.reset + " " : "  ") + fit : " ".repeat(ind) + fit);
  });
  if (plain) {
    // A rule, then a status line (working, ready, messages), then the input.
    let st: string;
    if (state.working) {
      const el = state.since ? fmtElapsed(Date.now() - state.since) : "";
      const lastStep = live?.steps?.length ? live.steps[live.steps.length - 1] : "";
      // Phones get the short form; the latest step only fits on a wider screen.
      const note = W < 70 ? "" : lastStep || (live ? (live.text.split("\n").find((l) => l.trim()) || "") : "");
      st = fg(T.blue) + `${spin[tick % spin.length]} Working${el ? " · " + el : ""}${state.steps ? ` · ${state.steps} step${state.steps === 1 ? "" : "s"}` : ""}` + C.reset + (note ? "  " + fg(T.sub) + note + C.reset : "");
    } else st = prompt ? fg(T.orange) + "● Waiting for your answer" + C.reset : agentError ? fg(T.red) + "● " + clip(`${state.agent}: ${agentError}`, inner - 4) + C.reset : fg(T.sub) + "● Ready" + C.reset;
    if (foot.compacting) st = fg(T.orange) + "● Compacting the conversation…" + C.reset;
    if (foot.ctx) st += "  " + fg(T.orange) + `${foot.ctx} context left` + C.reset;
    if (W < 70 && (prompt || state.note)) st += "  " + fg(T.orange) + (prompt ? "needs you" : state.note) + C.reset;
    if (flash && Date.now() < flashUntil) st += "  " + fg(T.orange) + flash + C.reset;
    // A tappable stop at the right end while the agent works (phones have no Ctrl+C).
    const stopLab = state.working ? "■ Stop" : "";
    st = clip(st, inner - (stopLab ? stopLab.length + 2 : 0));
    if (stopLab) st += " ".repeat(Math.max(2, inner - vis(st) - stopLab.length)) + fg(T.red) + stopLab + C.reset;
    // Laid out like Claude Code's own: status, the input between two lines, then key hints.
    const rule = fg(T.hair) + "─".repeat(inner) + C.reset;
    const keys = state.working ? (W < 60 ? "Ctrl+C stops · Esc terminal" : "Ctrl+C stops · / commands · Esc terminal") : W < 60 ? "/ commands · Esc terminal" : W < 90 ? "/ commands · Ctrl+F search · Esc terminal" : `/ commands · Ctrl+T ${showThinking ? "hide" : "show"} thinking · Ctrl+F search · Esc terminal`;
    bar.unshift("", st, rule);
    // Mode, model and background work on the left (tap the mode to switch), key hints on the right.
    const inf = infoText();
    const fits = (k: string) => W >= 70 && vis(inf.text) + vis(k) + 3 <= inner - 2;
    const k2 = fits(keys) ? keys : fits("/ commands · Esc terminal") ? "/ commands · Esc terminal" : "";
    const hint = !inf.text ? fg(T.sub) + keys : fg(T.sub) + inf.text + (k2 ? " ".repeat(inner - 2 - vis(inf.text) - vis(k2)) + k2 : "");
    bar.push(rule, "", "  " + clip(hint, inner - 2) + C.reset);
    infoRow = -2; infoCols = inf.modeCols;
    barRows = bar.length;
  } else { bar.unshift(""); bar.push(""); } // the field's picture reaches half a row above and below the text

  const BOTTOM = W < 70 && !plain ? 2 : 0;
  const top = nav.length;
  // iMessage has no status line: anything you need to see gets a row above the field while it lasts.
  if (!plain) {
    const n = flash && Date.now() < flashUntil ? fg(T.orange) + flash : prompt ? fg(T.orange) + "● Waiting for your answer" : foot.compacting ? fg(T.orange) + "● Compacting the conversation…" : state.note ? fg(T.orange) + "● " + state.note : errShown ? fg(T.red) + `● ${state.agent}: ${agentError}` : foot.ctx ? fg(T.orange) + `● ${foot.ctx} context left` : "";
    if (n) chipRows.push("  " + clip(n, inner - 4) + C.reset);
    // Mode, model and background work, dim, under everything else; tap the mode to switch it.
    const inf = infoText();
    if (inf.text) { infoRow = chipRows.length; infoCols = inf.modeCols; chipRows.push("  " + fg(T.sub) + clip(inf.text, inner - 4) + C.reset); }
  }
  const footer = chipRows.length + barRows;
  const avail = Math.max(1, H - (top + footer + BOTTOM));
  const maxScroll = Math.max(0, body.length - avail);
  if (first > 0 && scroll + avail * 2 > body.length) { tailN *= 2; return drawThreadGfx(W, H); }
  if (!scroll && !searchMode) tailN = TAIL;
  // Search: find matching lines (newest first) and scroll the current one into the middle.
  if (searchMode && search.q) {
    const q = search.q.toLowerCase();
    const found: number[] = [];
    for (let k = body.length - 1; k >= 0; k--) if (body[k].replace(ESC_RE, "").toLowerCase().includes(q)) found.push(k);
    search.count = found.length;
    if (search.jump && found.length) {
      const k = found[search.idx % found.length];
      scroll = Math.max(0, Math.min(maxScroll, body.length - (k + Math.ceil(avail / 2))));
    }
    search.jump = false;
  } else search.count = 0;
  scroll = Math.min(scroll, maxScroll);
  threadRows = [top + 1, top + avail];
  const end = body.length - scroll, start = Math.max(0, end - avail);
  const view = body.slice(start, end);
  const padTop = avail - view.length;
  while (view.length < avail) view.unshift("");
  if (scroll) view[view.length - 1] = fg(T.blue) + center(`↓ ${scroll} lines below`, inner) + C.reset;

  const rows = [...nav, ...view, ...chipRows, ...bar];
  if (PROF) require("fs").appendFileSync(PROF, `  layout ${(performance.now() - T0).toFixed(1)}ms body=${body.length}\n`);
  let out = paintFrame(rows, margin, agentTitle || state.agent, H);
  // Images are collected separately and only touched when they change. Then every position is
  // cleared (not the image data) and placed fresh: moving a placement left stale copies behind.
  const frameText = out; out = "";
  hits = []; stackHits = [];
  // Pictures behind the text.
  const firstRow = top + padTop + 1; // screen row of body[start]
  rowMsg = new Map(); rowRef = new Map();
  for (let k = start; k < end; k++) { if (lineMsg[k]) rowMsg.set(firstRow + (k - start), lineMsg[k]); if (lineRef[k]) rowRef.set(firstRow + (k - start), lineRef[k]); }
  rowActs = [];
  for (const a of lineActs) if (a.line >= start && a.line < end) rowActs.push({ row: firstRow + (a.line - start), c0: margin + 1 + a.c0, c1: margin + 1 + a.c1, fn: a.fn });
  const chipRow = (k: number) => top + avail + k + 1;
  if (tRows.length) rowActs.push({ row: chipRow(taskTop), c0: margin + 1, c1: margin + inner, fn: () => { tasksOpen = !(tasksOpen ?? W >= 70); } });
  if (infoCols) {
    const row = infoRow === -2 ? rows.length : chipRow(infoRow);
    rowActs.push({ row, c0: margin + 2, c1: margin + 3 + infoCols, fn: () => { cycleMode(); } });
  }
  if (sheetTop >= 0 && sheetFor) {
    const m = sheetFor;
    if (m.role === "agent") REACTIONS.forEach((e, k) => rowActs.push({ row: chipRow(sheetTop + 2), c0: margin + 2 + k * 6, c1: margin + 6 + k * 6, sheet: true, fn: () => react(m, e) }));
    const r3 = chipRow(sheetTop + 4);
    rowActs.push({ row: r3, c0: margin + 2, c1: margin + 9, sheet: true, fn: () => { replyTo = m; sheetFor = null; } });
    rowActs.push({ row: r3, c0: margin + 11, c1: margin + 17, sheet: true, fn: () => { copyText(plainOf(m)); sheetFor = null; } });
    rowActs.push({ row: r3, c0: margin + 19, c1: margin + 28, sheet: true, fn: () => { sheetFor = null; } });
  }
  if (replyRow >= 0) rowActs.push({ row: chipRow(replyRow), c0: margin + 1, c1: margin + inner, fn: () => { replyTo = null; } });
  const menuRow0 = rows.length - barRows - chipRows.length + 1 + menuTop;
  menu.forEach((c, k) => rowActs.push({ row: menuRow0 + k, c0: margin + 1, c1: margin + inner, fn: () => { input = c.name + " "; menuSel = 0; } }));
  // Send / stop button at the right end of the field's last text row.
  // Tapping a suggestion fills it in.
  if (!input && suggestion && !state.working && !prompt && !searchMode) rowActs.push({ row: plain ? rows.length - padBottom - shown.length + 1 : rows.length - 1, c0: margin + 1, c1: margin + inner - 6, fn: () => { input = suggestion; } });
  if (plain && state.working) rowActs.push({ row: rows.length - padBottom - shown.length - 1, c0: margin + inner - 6, c1: margin + inner, fn: stopAgent });
  if (!plain) rowActs.push({ row: rows.length - 1, c0: margin + inner - 4, c1: margin + inner, btn: true, fn: () => {
    if (input.trim() || attached.length) { const t = input; input = ""; send(t); } else if (state.working) stopAgent();
  } });
  const visLines = end - start;
  for (const L of layers) {
    const relTop = L.line - start;
    const from = Math.max(0, -relTop), to = Math.min(L.rows, visLines - relTop);
    if (L.bub) {
      const { n, rows, pad } = L.bub, sc = margin + L.col + 1;
      for (let r = Math.max(0, from); r < Math.min(n + 2, to); r++) {
        // Bubble row r shows picture row pr: caps and the first and last text rows 1:1, the middle repeated.
        const pr = r === 0 ? 0 : r === n + 1 ? rows + 1 : n <= 3 ? r : r === 1 ? 1 : r === n ? 3 : 2;
        const at = firstRow + relTop + r - pr;
        if (r === 0 || r === n + 1) out += putPic(L.pc, at, sc, L.cols, rows + 2, pr, pr + 1, L.z ?? -1);
        else out += putPic(L.pc, at, sc, L.cols, rows + 2, pr, pr + 1, L.z ?? -1, 0, pad) + putPic(L.pc, at, sc, L.cols, rows + 2, pr, pr + 1, L.z ?? -1, L.cols - pad, pad);
      }
      continue;
    }
    out += putPic(L.pc, firstRow + relTop, margin + L.col + 1, L.cols, L.rows, from, to, L.z ?? -1);
  }
  if (!plain) for (const f of fills) if (f.line >= start && f.line < end) out += fillRect(f.rgb, firstRow + (f.line - start), margin + 1 + f.col, f.cols);
  for (const st of stacks) {
    const relTop = st.line - start;
    const from = Math.max(0, -relTop), to = Math.min(st.rows, visLines - relTop);
    if (to <= from) continue;
    const pc = stackPic(st.key, st.imgs, stackFront.get(st.key) ?? 0, st.cols, st.rows);
    if (pc) out += putPic(pc, firstRow + relTop, margin + st.col + 1, st.cols, st.rows, from, to, 0);
    const r0 = firstRow + relTop + from, r1 = firstRow + relTop + to - 1, c0 = margin + st.col + 1, c1 = c0 + st.cols;
    hits.push({ r0, r1, c0, c1, imgs: st.imgs.map((_, i) => st.imgs[((stackFront.get(st.key) ?? 0) + i) % st.imgs.length]) });
    stackHits.push({ r0, r1, c0, c1, key: st.key, imgs: st.imgs });
  }
  for (const sp of strips) {
    // Like a single photo, a row of thumbnails shows whatever part of it is on screen.
    const relTop = sp.line - start;
    const from = Math.max(0, -relTop), to = Math.min(sp.rows, visLines - relTop);
    if (to <= from) continue;
    const c0 = margin + 1 + sp.col;
    const tp = trayPic(sp.imgs, sp.tc, sp.rows, false);
    if (tp) out += putPic(tp, firstRow + relTop, c0, sp.imgs.length * (sp.tc + 1), sp.rows, from, to, 0);
    const r0 = firstRow + relTop + from, r1 = firstRow + relTop + to - 1;
    sp.imgs.forEach((im, i) => hits.push({ r0, r1, c0: c0 + i * (sp.tc + 1), c1: c0 + i * (sp.tc + 1) + sp.tc - 1, imgs: [im] }));
  }
  out += linkIcons();
  const barTop = rows.length - barRows + 1;
  if (!plain) out += putPic(composePic(inner, barRows, mode), barTop, margin + 1, inner, barRows, 0, barRows, -2);
  if (sheetTop >= 0 && sheetFor) {
    const c0 = margin + 2;
    if (sheetFor.role === "agent") {
      out += putPic(pillPic(36, T.chip), chipRow(sheetTop + 2), c0, 36, 1, 0, 1, -2);
      const k = REACTIONS.indexOf(reactions[sheetFor.key] ?? "");
      if (k >= 0) out += putPic(pillPic(4, T.fill), chipRow(sheetTop + 2), c0 + 1 + k * 6, 4, 1, 0, 1, -1);
    }
    out += putPic(pillPic(28, T.chip), chipRow(sheetTop + 4), c0, 28, 1, 0, 1, -2);
  }
  if (trayImgs.length) {
    const trayTop = rows.length - barRows - chipRows.length + 2, c0 = margin + 1 + ind;
    const cols = trayImgs.length * (tileCols + 1);
    const tp = trayPic(trayImgs, tileCols, TRAY_ROWS);
    if (tp) out += putPic(tp, trayTop, c0, cols, TRAY_ROWS, 0, TRAY_ROWS, 0);
    trayImgs.forEach((im, i) => hits.push({ r0: trayTop, r1: trayTop + TRAY_ROWS - 1, c0: c0 + i * (tileCols + 1), c1: c0 + i * (tileCols + 1) + tileCols - 1, imgs: [...trayImgs.slice(i), ...trayImgs.slice(0, i)] }));
  }
  placedLast.clear(); placedNow.clear(); pidCount.clear();
  out = frameText + (out !== lastImg ? ((lastImg = out), "\x1b_Ga=d,d=a,q=2\x1b\\" + out) : "");
  const inputRow = (plain ? rows.length - padBottom : rows.length - 1) - (input ? shown.length - 1 - iv.row : 0);
  const inputCol = margin + ind + 1 + (input ? iv.col : 0);
  fieldMap = input ? { top: inputRow - iv.row, col: margin + ind + 1, lines: iv.lines } : null;
  return out + `${E}${inputRow};${inputCol}H${E}?25h`;
}
// The text renderer's photo cards use their own placements; clear them when switching.
function retiredClear() { return ""; }

const PROF = process.env.REXCHAT_PROF;
let lastKind = "", lastOverlay = "", lastCursor = "", lastSize = "";
function draw() {
  const t0 = performance.now();
  // Read the size fresh every frame: a resize signal can go missing (the iPhone keyboard
  // closing, say), which left the old, shorter frame on screen.
  let W = process.stdout.columns || 80, H = process.stdout.rows || 24;
  try { const ws = process.stdout.getWindowSize?.(); if (ws?.[0] && ws?.[1]) [W, H] = ws; } catch {}
  if (`${W}x${H}` !== lastSize) { if (lastSize) { lastFrame = ""; process.stdout.write(E + "16t"); } lastSize = `${W}x${H}`; }
  const kind = preview ? "preview" : graphics() ? "gfx" : "text";
  // lastFrame = "" anywhere means "repaint everything" (resize, theme, errors, new cell size).
  // lastImg starts as something no frame produces, so the first frame always clears old images,
  // even when it has none of its own (switching to the plain look).
  if (lastFrame === "" || kind !== lastKind) { painted = []; paintedTitle = ""; lastImg = "\0"; lastOverlay = ""; }
  lastKind = kind; lastFrame = "drawn";
  const render = () => (kind === "preview" ? drawPreview(W, H) : kind === "gfx" ? drawThreadGfx(W, H) : drawThread(W, H));
  let out = render();
  // A highlight (selection, search) sits on top of rows; when it changes, repaint rows under it.
  let ov = selectionOverlay();
  if (ov !== lastOverlay) {
    painted = [];
    out = `\x1b_Ga=d,d=i,i=${swatch(SELECT()).id},q=2\x1b\\\x1b_Ga=d,d=i,i=${swatch(FOUND()).id},q=2\x1b\\` + out.replace(/\x1b\[\d+;\d+H\x1b\[\?25[hl]$/, "") + render();
    ov = selectionOverlay(); lastOverlay = ov;
  }
  // The cursor sequence ends every frame; split it off so an unchanged frame writes nothing.
  const cur = out.match(/\x1b\[\d+;\d+H\x1b\[\?25[hl]$/)?.[0] || "";
  const body = cur ? out.slice(0, -cur.length) : out;
  if (!body && cur === lastCursor) { if (PROF) require("fs").appendFileSync(PROF, `same ${(performance.now() - t0).toFixed(1)}ms\n`); return; }
  lastCursor = cur;
  // Synchronized update: Rex shows the whole frame at once, so nothing flickers mid-draw.
  process.stdout.write("\x1b[?2026h" + body + (body && ov ? ov : "") + cur + "\x1b[?2026l");
  if (PROF) require("fs").appendFileSync(PROF, `draw ${(performance.now() - t0).toFixed(1)}ms ${body.length}b sends=${(body.match(/a=t,/g) || []).length}\n`);
}

function drawThread(W: number, H: number): string {
  // Very wide windows cap at 160 columns, centred, so your bubbles and the replies stay within one glance.
  const margin = W > 166 ? Math.floor((W - 160) / 2) : W >= 100 ? 3 : 1;
  const inner = Math.max(24, W - margin * 2);
  const bubbleText = Math.max(12, Math.floor(inner * (W >= 100 ? 0.62 : 0.78)) - 4);
  const msgs = state.msgs;
  const live = state.working && msgs.length && msgs[msgs.length - 1].role === "agent" ? msgs[msgs.length - 1] : null;
  // A send is confirmed once any user message at or after it reaches the transcript.
  prunePending(msgs);

  type Item = { role: Role; text: string; at?: number; pending?: boolean; steps?: string[]; trail?: Trail };
  const items: Item[] = msgs.map((m) => ({ role: m.role, text: m.text, at: m.at, trail: m.trail }));
  for (const p of pending) items.push({ role: "user", text: p.text, at: p.at, pending: true });
  const lastUser = items.map((m) => m.role).lastIndexOf("user");

  const body: string[] = [];
  type Card = { line: number; rows: number; cols: number; x: number; fan: number; imgs: Img[] };
  const cards: Card[] = [];
  lastPhotos = [];
  let prevAt = 0;
  if (searchMode) tailN = Number.MAX_SAFE_INTEGER; // and stays laid out after, until you're back at the bottom
  const first = Math.max(0, items.length - tailN);
  prevAt = items[first - 1]?.at || 0;
  items.forEach((m, i) => {
    if (i < first) return;
    if (m.role === "event") { body.push("", fg(T.sub) + center(`── ${m.text} ──`, inner) + C.reset, ""); return; }
    const next = items[i + 1], prev = items[i - 1];
    if (m.at && (!prevAt || m.at - prevAt > 15 * 60 * 1000)) { body.push(""); body.push(fg(T.sub) + center(dayStamp(m.at), inner) + C.reset); }
    if (m.at) prevAt = m.at;
    if (prev && prev.role !== m.role) body.push("");
    if (m.role === "user") {
      const { text, files } = splitMemo(m.text);
      const imgs = files.filter((f) => f.kind === "image" && f.path).map((f) => loadImg(f.path!)).filter(Boolean) as Img[];
      const rest = files.filter((f) => !imgs.some((g) => g.src === f.path));
      if (imgs.length) {
        // Photo card; several photos fan out behind the first, as in Messages.
        const fan = Math.min(imgs.length - 1, 2);
        const maxCols = Math.min(W >= 100 ? 34 : Math.floor(inner * 0.6), 40);
        const box = fit(imgs[0], maxCols, 14);
        const x = Math.max(0, inner - box.cols - fan * 2 - 1);
        cards.push({ line: body.length, rows: box.rows, cols: box.cols, x, fan, imgs });
        for (let k = 0; k < box.rows + fan; k++) body.push("");
        const cap = imgs.length > 1 ? `🖼 ${imgs.length} photos · click to view` : `🖼 ${imgs[0].name} · click to view`;
        body.push(fg(T.sub) + rightAlign(cap + " ", inner) + C.reset);
        lastPhotos = imgs;
      }
      if (rest.length) body.push(...bubble([attachLabel(rest)], T.chip, T.text, false, "right", inner));
      const lines: string[] = [];
      if (text) lines.push(...memoize(`tu|${bubbleText}|${text}`, () => text.split("\n").flatMap((l) => wrap(l, bubbleText))));
      if (lines.length) body.push(...bubble(lines, T.fill, T.onBlue, !next || next.role !== "user", "right", inner));
      if (i === lastUser) {
        const agentAfter = items.slice(i + 1).some((x) => x.role === "agent");
        const receipt = m.pending ? (state.working ? "Queued" : "Sending…") : state.working || agentAfter ? "Read" : "Delivered";
        body.push(fg(T.sub) + rightAlign(receipt + " ", inner) + C.reset);
      }
    } else {
      if (showThinking && m.trail?.length) for (const l of workLines(m.trail, m.trail.map((e) => e.k).lastIndexOf("note"), inner - 4)) body.push("  " + l);
      const lines: string[] = [...memoize(`ta|${themeKey()}|${bubbleText}|${m.text}`, () => prose(m.text).flatMap((l) => wrap(l, bubbleText)))];
      while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
      body.push(...bubble(lines.length ? lines : [""], T.gray, T.text, !next || next.role !== "agent", "left", 1));
    }
  });
  if (!welcomed) body.push(...welcomeCard(inner));
  if (showThinking && (state.working || state.msgs[state.msgs.length - 1]?.role === "user") && tailTrail(state.trail).length) { body.push(state.working ? "" : "  " + C.gray + "stopped" + C.reset); for (const l of workLines(tailTrail(state.trail), -1, inner - 4)) body.push("  " + l); }
  if (state.working) {
    body.push("");
    const k = tick % 3;
    const dots = [0, 1, 2].map((d) => (d === k ? fg(T.text) : fg(T.sub)) + "●").join(" ");
    body.push(...bubble([dots + C.reset], T.gray, T.text, true, "left", 1));
    const el = state.since ? fmtElapsed(Date.now() - state.since) : "";
    const note = live ? (live.text.split("\n").find((l) => l.trim()) || "") : ""; // text renderer
    const meta = [el, state.steps ? `${state.steps} step${state.steps === 1 ? "" : "s"}` : "", note].filter(Boolean).join(" · ");
    if (meta) body.push("  " + fg(T.sub) + clip(meta, inner - 3) + C.reset);
  }

  // Navigation bar: "‹ Terminal", centred name and status, hairline.
  const back = fg(T.blue) + "‹ Terminal" + C.reset;
  const titleRow = back + " ".repeat(Math.max(1, Math.floor((inner - vis(state.agent)) / 2) - vis("‹ Terminal"))) + C.bold + state.agent + C.reset;
  const subText = [foot.compacting ? "compacting…" : state.note || (state.working ? "typing…" : "Active"), infoText().text].filter(Boolean).join(" · ");
  const nav = [titleRow, center(fg(state.note ? T.orange : T.sub) + subText + C.reset, inner), fg(T.hair) + "─".repeat(inner) + C.reset];

  // Input bar: attachment chips, a rounded field, placeholder, and a send button.
  const fw = inner, iw = fw - 7;
  const iv = inputView(iw);
  const shown = input ? iv.shown : [""];
  const arrow = (input.trim() || attached.length ? fg(T.blue) : fg(T.hair)) + "⬆" + C.reset;
  const edge = fg(T.hair);
  const bar: string[] = [];
  if (attached.length) {
    const chips = attached.map((f) => `${bg(T.chip)}${fg(T.text)} ${ICONS[f.kind]} ${f.name}${f.bytes !== undefined ? ` · ${fmtBytes(f.bytes)}` : ""} ${C.reset}`).join(" ");
    bar.push(" " + clip(chips, fw - 14) + "  " + fg(T.sub) + "⌫ removes" + C.reset);
  }
  bar.push(edge + "╭" + "─".repeat(fw - 2) + "╮" + C.reset);
  shown.forEach((l, i) => {
    const content = input ? l : fg(T.sub) + (lastPhotos.length ? "Message  ·  Ctrl+O views photos" : "Message") + C.reset;
    const last = i === shown.length - 1;
    bar.push(edge + "│" + C.reset + " " + content + " ".repeat(Math.max(0, fw - 4 - vis(content) - (last ? 2 : 0))) + (last ? arrow + " " : "") + edge + "│" + C.reset);
  });
  bar.push(edge + "╰" + "─".repeat(fw - 2) + "╯" + C.reset);

  const BOTTOM = W < 70 ? 3 : 1;
  const avail = Math.max(1, H - (nav.length + bar.length + BOTTOM));
  const maxScroll = Math.max(0, body.length - avail);
  if (first > 0 && scroll + avail * 2 > body.length) { tailN *= 2; return drawThread(W, H); }
  if (!scroll && !searchMode) tailN = TAIL;
  scroll = Math.min(scroll, maxScroll);
  const end = body.length - scroll, start = Math.max(0, end - avail);
  const view = body.slice(start, end);
  const padTop = avail - view.length;
  while (view.length < avail) view.unshift("");
  if (scroll) view[view.length - 1] = fg(T.blue) + center(`↓ ${scroll} lines below · PgDn`, inner) + C.reset;
  if (flash && Date.now() < flashUntil) nav[1] = fg(T.red) + center(flash, inner) + C.reset;

  const rows = [...nav, ...view, ...bar];
  let out = paintFrame(rows, margin, agentTitle || state.agent, H);
  // Photo cards: only those fully on screen are drawn.
  out += CLEAR_IMAGES;
  hits = [];
  const rowOf = (line: number) => nav.length + padTop + (line - start) + 1;
  let pid = 1;
  for (const c of cards) {
    if (c.line < start || c.line + c.rows + c.fan > end - (scroll ? 1 : 0)) continue;
    const top = rowOf(c.line), left = margin + c.x + 1;
    for (let k = c.fan; k >= 1; k--) {
      const im = c.imgs[k];
      out += transmit(im) + place(im, top + c.fan - k, left + k * 2, c.cols, c.rows, -k, pid++);
    }
    out += transmit(c.imgs[0]) + place(c.imgs[0], top + c.fan, left, c.cols, c.rows, 0, pid++);
    hits.push({ r0: top, r1: top + c.fan + c.rows, c0: left, c1: left + c.cols + c.fan * 2, imgs: c.imgs });
  }
  const inputRow = rows.length - 1 - (input ? shown.length - 1 - iv.row : 0);
  const inputCol = margin + 3 + (input ? iv.col : 0);
  fieldMap = input ? { top: inputRow - iv.row, col: margin + 3, lines: iv.lines } : null;
  return out + `${E}${inputRow};${inputCol}H${E}?25h`;
}

// ----- updates -----
// About once a day a chat view asks GitHub for the newest release of rex-chat. Only published
// releases count, never whatever is on main. If the installed copy is older, it installs the
// release in the background (install.sh --update); the next chat view runs it. Turned off
// (/update off) or on a development copy, it only says an update is out.
const REPO = "gabeperez/rex-chat";
const SHARE = dirname(import.meta.path);
const AUTO_FILE = join(HOME, ".config", "rex-chat", "autoupdate");
const CHECK_FILE = join(HOME, ".local", "state", "rex-chat", "update-check");
let updateNote = "", updating = false;
function installed(): { version: string; dev: boolean } {
  try { const v = JSON.parse(readFileSync(join(SHARE, "version.json"), "utf8")); return { version: String(v.version || ""), dev: !!v.dev }; } catch { return { version: "", dev: true }; }
}
// "v1.2.10" > "v1.2.9"; anything unreadable counts as oldest.
function newer(a: string, b: string): boolean {
  const n = (v: string) => (v.match(/\d+/g) || []).map(Number);
  const x = n(a), y = n(b);
  for (let k = 0; k < Math.max(x.length, y.length); k++) if ((x[k] || 0) !== (y[k] || 0)) return (x[k] || 0) > (y[k] || 0);
  return false;
}
async function checkUpdate(now = false) {
  if (updating && now) { flash = "An update is already installing"; flashUntil = Date.now() + 3000; return; }
  if (TEST || updating || !existsSync(join(SHARE, "install.sh"))) return;
  if (!now) try {
    if (Date.now() - statSync(CHECK_FILE).mtimeMs < 20 * 3600e3) {
      // Checked recently: keep showing what that check found, without asking GitHub again.
      const seen = readFileSync(CHECK_FILE, "utf8").trim(), me = installed();
      if (/^v\d+(\.\d+)*$/.test(seen) && newer(seen, me.version)) { updateNote = `Update ${seen} available · /update`; lastFrame = ""; draw(); }
      return;
    }
  } catch {}
  let tag = "";
  try {
    const r = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { "User-Agent": "rex-chat", Accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(8000) });
    if (r.ok) tag = String((await r.json())?.tag_name || "");
  } catch {}
  if (!/^v\d+(\.\d+)*$/.test(tag)) { if (now) { flash = "Couldn't reach GitHub to check for updates"; flashUntil = Date.now() + 4000; lastFrame = ""; draw(); } return; }
  // Only a check that got an answer waits a day; a failed one tries again next time.
  try { mkdirSync(dirname(CHECK_FILE), { recursive: true }); writeFileSync(CHECK_FILE, tag + "\n"); } catch {}
  const me = installed();
  if (!newer(tag, me.version)) { updateNote = ""; if (now) { flash = `rex-chat is up to date (${me.version || "development copy"})`; flashUntil = Date.now() + 3000; lastFrame = ""; draw(); } return; }
  const auto = (() => { try { return readFileSync(AUTO_FILE, "utf8").trim() !== "off"; } catch { return true; } })();
  if (now && me.dev) { updateNote = `Update ${tag} available`; flash = `${tag} is out. This is a development copy, so update it from your checkout (./install.sh).`; flashUntil = Date.now() + 6000; lastFrame = ""; draw(); return; }
  if (!now && (me.dev || !auto)) { updateNote = `Update ${tag} available · /update`; lastFrame = ""; draw(); return; }
  updating = true; updateNote = `Updating to ${tag}…`; lastFrame = ""; draw();
  const log = join(dirname(CHECK_FILE), "update.log");
  const pr = Bun.spawn(["sh", "-c", `sh "$0" --update "$1" >"$2" 2>&1`, join(SHARE, "install.sh"), tag, log], { stdout: "ignore", stderr: "ignore" });
  const code = await pr.exited;
  updating = false;
  updateNote = code === 0 ? `Updated to ${tag} · reopen chat mode to use it` : "Update failed · /update tries again";
  flash = code === 0 ? `rex-chat ${tag} installed. Reopen chat mode to use it.` : `Update failed, see ${log.replace(HOME, "~")}`;
  flashUntil = Date.now() + 6000; lastFrame = ""; draw();
}
function setAutoUpdate(on: boolean) {
  try { mkdirSync(dirname(AUTO_FILE), { recursive: true }); writeFileSync(AUTO_FILE, on ? "on\n" : "off\n"); } catch {}
  flash = on ? "Updates install automatically" : "Updates won't install on their own; /update installs one"; flashUntil = Date.now() + 3500;
}

function send(text: string, submit = "enter") {
  if (!text.trim() && !attached.length) return;
  if (!attached.length && /^\/(code|terminal|exit-chat)$/.test(text.trim())) return quit();
  const th = text.trim().match(/^\/(light|dark|auto)$/);
  if (!attached.length && th) { setTheme(th[1] as any); flash = `Appearance: ${th[1]}`; flashUntil = Date.now() + 2500; return; }
  const thk = text.trim().match(/^\/thinking(?:\s+(on|off))?$/);
  if (!attached.length && thk) { setThinking(thk[1] ? thk[1] === "on" : !showThinking); return; }
  const md = text.trim().match(/^\/mode(?:\s+(\S+))?$/);
  if (!attached.length && md) { cycleMode((md[1] || "").toLowerCase()); return; }
  if (!attached.length && text.trim() === "/welcome") { setWelcomed(!welcomed); return; }
  const up = text.trim().match(/^\/update(?:\s+(on|off))?$/);
  if (!attached.length && up) { if (up[1]) setAutoUpdate(up[1] === "on"); else checkUpdate(true); return; }
  if (!attached.length && text.trim() === "/tasks") { tasksOpen = !(tasksOpen ?? (process.stdout.columns || 80) >= 70); return; }
  const sty = text.trim().match(/^\/(plain|bluebubbles|imessage)$/); // /imessage: the old name, still accepted
  if (!attached.length && sty) { setStyle(sty[1] === "plain" ? "plain" : "imessage"); flash = sty[1] === "plain" ? "Plain look" : "BlueBubbles look"; flashUntil = Date.now() + 2500; return; }
  if (!welcomed) setWelcomed(true);
  text = withNotes(text.trim());
  // Attachments go first as escaped paths, the way a terminal drop would type them.
  const paths = attached.map((f) => (f.path || "").replace(/ /g, "\\ ")).filter(Boolean);
  let full = [...paths, text.trim()].filter(Boolean).join(" ");
  // Several lines go over as one paste so the agent doesn't take each newline as Enter.
  if (full.includes("\n")) full = "\x1b[200~" + full + "\x1b[201~";
  attached = [] as any;
  // Clear anything left in the agent's own input (an interrupted message comes back there).
  // The message shows at once; typing it into the agent happens in the background.
  // Codex treats an Enter that lands right after pasted text as part of the paste; give it a beat.
  const item = { text: full.replace(/\x1b\[20[01]~/g, ""), at: Date.now() };
  // /rewind only opens Claude's picker; it never becomes a message.
  if (full.trim() !== "/rewind") pending.push(item);
  rexSeq([["send-key", "-b", target, "ctrl+u"], ["send", "-b", target, "--", full], 350, ["send-key", "-b", target, submit]]).then((ok) => {
    if (ok) return;
    pending = pending.filter((x) => x !== item);
    if (!input) input = text;
    flash = "Couldn't send to the agent pane"; flashUntil = Date.now() + 4000; lastFrame = ""; draw();
  });
  scroll = 0;
}

const stripPath = (p: string) => p.replace(/^['"]|['"]$/g, "").replace(/^file:\/\//, "").replace(/\\ /g, " ");
const isFilePath = (p: string) => { try { return statSync(stripPath(p).replace(/^~/, HOME)).isFile(); } catch { return false; } };
// A file path dropped or typed into the field (Rex types drops rather than pasting) becomes an attachment.
function absorbPaths() {
  if (!/[~\/]/.test(input)) return;
  const before = input;
  input = input.replace(PATH_RE, (m) => (isFilePath(m) ? (addAttach(m), "") : m));
  if (input !== before) input = input.replace(/[ \t]{2,}/g, " ").replace(/^ +/, "");
}
function addAttach(p: string) {
  const orig = stripPath(p).replace(/^~/, HOME); const name = orig.split("/").pop() || orig;
  const path = keepCopy(orig);
  let bytes: number | undefined; try { bytes = statSync(path).size; } catch {}
  (attached as Attach[]).push({ kind: IMAGE_EXT.test(name) ? "image" : VIDEO_EXT.test(name) ? "video" : "file", name, bytes, path });
}
// Pasted text that names existing files becomes attachments; the rest stays as typed text.
function takePaste(raw: string) {
  const norm = raw.replace(/\r\n?/g, "\n");
  const isFile = isFilePath;
  const add = addAttach;
  if (isFile(norm.trim())) { add(norm.trim()); return; }  // one path, spaces unescaped
  // Line by line, so pasted text keeps its line breaks; file paths inside become attachments.
  const kept = norm.split("\n").map((line) => {
    if (!/[~\/]/.test(line)) return line;
    let rest = "";
    for (const tok of line.split(/(?<!\\) +/)) {        // split on unescaped spaces
      if (tok && isFile(tok)) add(tok); else rest += (rest ? " " : "") + tok;
    }
    return rest.replace(PATH_RE, (m) => (isFile(m) ? (add(m), " ") : m)).replace(/ {2,}/g, " ");
  });
  const rest = kept.join("\n").replace(/^\n+|\n+$/g, "");
  if (!rest.trim()) return;
  syncCur();
  const before = input.slice(0, fieldSel()?.[0] ?? cur);
  insertText((before && !/\s$/.test(before) && !rest.startsWith("\n") ? " " : "") + rest);
}

// Swap the agent back into this pane's place; the action closes this pane.
function quit() {
  returnDraft();
  // Leaving goes through its own action, which only ever puts the agent back.
  if (!rexRun(["do", "chat_mode_exit", "-s", target, "--args", JSON.stringify({ agent: target })])) rexRun(["focus", target]);
  bye();
}
// ----- your draft follows you between the terminal and chat mode -----
// Read what's typed in the agent's input line (Claude "❯", Codex "›", Antigravity ">"). Text that arrives already
// styled is the agent's grey suggestion, not something you typed.
function agentDraft(vt: string): { text: string; lines: number } {
  // A menu on screen hides the input box, and its marked option ("› 1. Review hooks") looks like it.
  const sc = plainText(vt);
  if (parsePrompt(sc) || parseArrowMenu(sc)) return { text: "", lines: 0 };
  const rows = stripOsc(vt.replace(/\r/g, "")).split("\n").slice(-12);
  for (let i = rows.length - 1; i >= 0; i--) {
    const line = rows[i].replace(/^(\x1b\[[0-9;]*m)+/, "");
    let m = line.match(/^[❯›][  ](.*)$/);
    // Antigravity: a blue ">" then a one-cell step, between two rules. Its own transcript also
    // starts lines with ">", so only the line right under a rule counts.
    const above = (rows[i - 1] || "").replace(/\x1b\[[0-9;]*m/g, "").trim();
    // Typed text follows a one-cell step; its grey hint ("Accept-edits mode: …") a reset and a space.
    if (!m && /^[─━]{4,}$/.test(above)) { m = line.match(/^>(.*)$/); if (m) m[1] = m[1].replace(/^(?:\x1b\[0?m)*(?: |\x1b\[1C)?/, ""); }
    if (!m) continue;
    // Typed text may follow a bare colour reset; a suggestion starts styled (cursor block, grey).
    m[1] = m[1].replace(/^(\x1b\[0?m)+/, "");
    if (/^\x1b\[/.test(m[1]) || !m[1].trim()) return { text: "", lines: 0 };
    const plain = (l: string) => plainText(l).replace(/\s+$/, "");
    // The agent wraps a long line onto indented rows, as it does a real newline. A row is a wrap
    // when the next row's first word couldn't have fit after it; a word longer than a row is cut
    // mid-word with no space. Pane width comes from the input box's rule, else the longest row.
    const all = vt.replace(/\r/g, "").split("\n").map(plain), cols = (r: string) => [...r].length;
    const rules = all.filter((r) => /^[─━]{4,}$/.test(r.trim())).map((r) => cols(r.trim()));
    const width = rules.length ? Math.max(...rules) : Math.max(0, ...all.map(cols));
    let text = plain(m[1]), prev = plain(rows[i]), lines = 1;
    for (let k = i + 1; k < rows.length; k++) {
      const t = plain(rows[k]); if (!t.trim() || /^[─━]{4,}/.test(t.trim())) break;
      const body = t.replace(/^ {2}/, ""), first = body.match(/^\S*/)![0], last = prev.match(/\S*$/)![0];
      text += cols(prev) + 1 + cols(first) <= width ? "\n" + body : cols(prev) >= width && cols(last) + cols(first) > width - 2 ? body : " " + body;
      prev = t; lines++;
    }
    return { text, lines };
  }
  return { text: "", lines: 0 };
}
async function takeDraft() {
  if (TEST) return;
  const d = agentDraft(dropPadding(await outOf([REX, "capture", "-b", target, "--format", "vt", "--trim"])));
  if (!d.text || input) return;
  input = d.text; lastFrame = ""; draw();
  // A queued message brought back to edit is no longer queued.
  pending = pending.filter((p) => p.text.trim() !== d.text.trim());
  const keys: string[][] = [];
  for (let k = 0; k < d.lines; k++) { keys.push(["send-key", "-b", target, "ctrl+u"]); if (k < d.lines - 1) keys.push(["send-key", "-b", target, "backspace"]); }
  rexSeq(keys);
}
let draftReturned = false;
function returnDraft() {
  if (draftReturned || !input.trim() || !target) return;
  draftReturned = true;
  rexRun(["send-key", "-b", target, "ctrl+u"]);
  rexRun(["send", "-b", target, "--", "\x1b[200~" + input + "\x1b[201~"]);
}
function bye() {
  returnDraft();
  for (const id of statusSent.keys()) process.stdout.write(`\x1b]7501;state=clear${id ? `:id=${id}` : ""}\x1b\\`);
  process.stdout.write(CLEAR_IMAGES.replace("d=a", "d=A") + E + "<u" + E + "?2004l" + E + "?1004l" + E + "?1002l" + E + "?1000l" + E + "?1006l" + E + "?1049l" + E + "?25h");
  process.exit(0);
}

if (args[0] === "dump") {
  refreshSource();
  // Antigravity looks up its conversation in the background; wait for it here.
  if (source instanceof AgySource) source.found = await source.find();
  if (source) state = source.poll();
  console.log(JSON.stringify({ ...state, msgs: state.msgs.length, last: state.msgs.slice(-3).map((m) => ({ role: m.role, text: prose(m.text).join("\n").replace(ESC_RE, "").slice(0, 300) })) }, null, 1));
  process.exit(0);
}

process.stdout.write(E + "?1049h" + E + "2J" + E + "?1002h" + E + "?1006h" + E + "?1004h" + E + "?2004h" + E + ">1u" + "\x1b]11;?\x07" + E + "16t");
process.stdin.setRawMode?.(true);
// Keys chat mode has no use for go to the agent pane as pressed, so its own shortcuts keep
// working (Claude, Codex or Antigravity alike). Chat mode keeps typing, Enter, Esc, Tab,
// Shift+Tab, paging, Ctrl+C, its Ctrl+F, Ctrl+O and Ctrl+T, and the editing keys (see editKey).
const FWD = "\uE000", SUBMIT = "\uE002", KEY_END = "\uE001";
const keyName = (mods: number, k: string) => [mods & 8 && "super", mods & 4 && "ctrl", mods & 2 && "alt", mods & 1 && "shift", k].filter(Boolean).join("+");
const CSI_KEYS: Record<string, string> = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end", P: "f1", Q: "f2", R: "f3", S: "f4" };
const TILDE_KEYS: Record<string, string> = { "2": "insert", "3": "delete", "5": "pageup", "6": "pagedown", "15": "f5", "17": "f6", "18": "f7", "19": "f8", "20": "f9", "21": "f10", "23": "f11", "24": "f12" };
function csiName(seq: string): string {
  const m = seq.match(/^\x1b\[(\d*)(?:;(\d+))?([~A-Z])$/);
  if (!m) return "";
  const mods = Math.max(0, (+m[2] || 1) - 1) & 15;
  const k = m[3] === "~" ? TILDE_KEYS[m[1]] : CSI_KEYS[m[3]];
  return k ? keyName(mods, k) : "";
}
function csiKey(seq: string): string {
  const m = seq.match(/^\x1b\[(\d*)(?:;(\d+))?([~A-Z])$/);
  if (!m) return "";
  const mods = Math.max(0, (+m[2] || 1) - 1) & 15;
  const k = m[3] === "~" ? TILDE_KEYS[m[1]] : CSI_KEYS[m[3]];
  // Bare cursor keys would move a cursor the field doesn't have; only modified ones go over.
  if (!k || (!mods && /^(left|right|home|end|insert|delete)$/.test(k))) return "";
  return keyName(mods, k);
}
function forwardKey(name: string) {
  if (!name || !target) return;
  if (process.env.REXCHAT_DEBUG) try { require("fs").appendFileSync(join(HOME, ".local/state/rex-chat/render.log"), `forward ${name}\n`); } catch {}
  rexSeq([["send-key", "-b", target, name]]).then(() => setTimeout(() => { lastCap = 0; pollPrompt(); }, 150));
}
// Up and Down with an empty field act as in the agent's own input: Up brings back a queued
// message to edit, or the last one sent. Pressed again, it walks back through what you sent.
let histAt = -1, histText = "";
function historyKey(dir: "up" | "down") {
  const mine = state.msgs.filter((m) => m.role === "user").map((m) => splitMemo(m.text).text.trim()).filter(Boolean);
  if (!input || (histAt < 0 && dir === "up" && input === histText)) {
    if (dir === "down") { scroll = Math.max(0, scroll - 1); return; }
    if (!input) {
      histAt = -1;
      // The agent can take a moment to fill its input; look a few times.
      rexSeq([["send-key", "-b", target, "up"]]).then(async () => {
        for (const ms of [150, 300, 500, 800]) { await Bun.sleep(ms); await takeDraft(); if (input) break; }
        histText = input;
      });
      return;
    }
  }
  if (input !== histText && histAt < 0) { scroll = Math.max(0, scroll + (dir === "up" ? 1 : -1)); return; }
  // Walking: the field holds what an earlier Up or Down put there.
  let i = histAt < 0 ? mine.lastIndexOf(input) : histAt;
  if (i < 0) i = mine.length;
  i = dir === "up" ? Math.max(0, i - 1) : i + 1;
  if (i >= mine.length) { histAt = -1; input = histText = ""; return; }
  histAt = i; input = histText = mine[i];
}
// Every open chat view follows the thinking, look and appearance settings, so a change made in
// one view shows in the others at once. Watching the folder costs nothing while nothing changes.
function syncPrefs() {
  const read = (f: string) => { try { return readFileSync(f, "utf8").trim(); } catch { return ""; } };
  const th = read(THINK_FILE) === "on";
  if (th !== showThinking) setThinking(th, false);
  const st = read(STYLE_FILE) === "imessage" ? "imessage" : "plain";
  if (st !== chatStyle && !(TEST && process.env.REXCHAT_STYLE)) setStyle(st, false);
  const tp = read(THEME_FILE);
  const want = tp === "light" || tp === "dark" ? tp : "auto";
  if (want !== themePref) setTheme(want, false);
  if (lastFrame === "") draw();
}
try {
  const dir = join(HOME, ".config", "rex-chat");
  mkdirSync(dir, { recursive: true });
  let t: ReturnType<typeof setTimeout> | undefined;
  watch(dir, () => { clearTimeout(t); t = setTimeout(syncPrefs, 80); });
} catch {}
// A few seconds after opening, then now and then while it stays open (the check itself runs at most daily).
setTimeout(() => { checkUpdate(); }, 5000);
setInterval(() => { checkUpdate(); }, 6 * 3600e3);
process.stdin.resume();
const PAGE = () => Math.max(1, (process.stdout.rows || 24) - 8);
// Input can arrive batched (typed text plus Enter in one read), so walk it key by key.
process.stdin.on("data", (d: Buffer) => {
  inputChunk++; // a phone sends a tap's press and release together; a mouse sends them apart
  lastInputAt = Date.now();
  let s = d.toString("utf8");
  // With the kitty keyboard protocol on, some keys arrive as CSI <code>;<mods> u. Turn them back
  // into the plain bytes the rest of this handler understands; Shift+Enter becomes Esc+Enter.
  s = s.replace(/\x1b\[(\d+)(?::\d+)*(?:;(\d+)(?::\d+)?)?u/g, (_m, c, m) => {
    const code = +c, mods = Math.max(0, (+m || 1) - 1) & 15;
    if (code === 13) return !mods ? "\r" : mods & 12 ? SUBMIT + keyName(mods, "enter") + KEY_END : "\x1b\r";
    if (code === 27) return mods ? FWD + keyName(mods, "escape") + KEY_END : "\x1b";
    if (code === 9) return !mods ? "\t" : mods === 1 ? "\x1b[Z" : FWD + keyName(mods, "tab") + KEY_END;
    if (code === 127) return !mods ? "\x7f" : FWD + keyName(mods, "backspace") + KEY_END;
    if (mods === 4 && code >= 97 && code <= 122) return String.fromCharCode(code - 96); // Ctrl+letter
    if (mods & 14 && code >= 32 && code < 0xe000) return FWD + keyName(mods, code === 32 ? "space" : String.fromCodePoint(code).toLowerCase()) + KEY_END;
    return String.fromCodePoint(code);
  });
  const escape = () => {
    if (preview) { preview = null; return true; }
    if (sheetFor) { sheetFor = null; return true; }
    if (replyTo) { replyTo = null; return true; }
    if (searchMode) { searchMode = false; search.q = ""; return true; }
    if (/^\/\S*$/.test(input)) { input = ""; return true; }
    return false;
  };
  if (s === "\x1b" || s === "\x1b\x1b") { if (escape()) { draw(); return; } return quit(); }
  while (s.length) {
    const fk = s.match(/^([\uE000\uE002])([^\uE001]*)\uE001/);
    if (fk) {
      s = s.slice(fk[0].length);
      // Ctrl+Enter and the like: send what's in the field with that key instead of Enter.
      if (fk[1] === SUBMIT && input.trim()) { const t = input; input = ""; send(t, fk[2]); }
      else if (!editKey(fk[2])) forwardKey(fk[2]);
      continue;
    }
    const paste = s.match(/^\x1b\[200~([\s\S]*?)(\x1b\[201~|$)/);
    if (paste) { takePaste(paste[1]); s = s.slice(paste[0].length); continue; }
    const osc = s.match(/^\x1b\]11;rgb:([0-9a-f]+)\/([0-9a-f]+)\/([0-9a-f]+)(\x07|\x1b\\)/i);
    if (osc) {
      const v = osc.slice(1, 4).map((h) => parseInt(h, 16) / (16 ** h.length - 1));
      termIsLight = 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2] > 0.5;
      applyTheme(); s = s.slice(osc[0].length); continue;
    }
    const gr = s.match(/^\x1b_G([^\x1b]*)\x1b\\/);
    if (gr) {
      const id = gr[1].match(/(?:^|,)i=(\d+)/);
      if (id && /ENOENT/.test(gr[1])) picMissing(+id[1]);
      s = s.slice(gr[0].length); continue;
    }
    const cell = s.match(/^\x1b\[6;(\d+);(\d+)t/);
    if (cell) {
      // Rex answers this at start and after every resize; only a new cell size makes pictures stale.
      if (+cell[1] !== cellH || +cell[2] !== cellW) { cellH = +cell[1]; cellW = +cell[2]; pics.clear(); picSent.clear(); picUsed.clear(); lastFrame = ""; }
      s = s.slice(cell[0].length); continue;
    }
    // Focus reports: notifications only go out while you're looking at another tab.
    if (s.startsWith("\x1b[I") || s.startsWith("\x1b[O")) { focused = s[2] === "I"; s = s.slice(3); continue; }
    const mouse = s.match(/^\x1b\[<(\d+);(\d+);(\d+)([Mm])/);
    if (mouse) { onMouse(+mouse[1], +mouse[2], +mouse[3], mouse[4] === "M"); s = s.slice(mouse[0].length); continue; }
    const seq = s.match(/^\x1b\[[0-9;]*[~A-Za-z]/);
    if (seq) {
      const k = seq[0];
      if (k === "\x1b[Z" && !preview) { cycleMode(); s = s.slice(k.length); continue; }
      if (preview) {
        if (k === "\x1b[D") preview.idx = (preview.idx + preview.imgs.length - 1) % preview.imgs.length;
        else if (k === "\x1b[C") preview.idx = (preview.idx + 1) % preview.imgs.length;
      } else if ((k === "\x1b[A" || k === "\x1b[B") && slashMatches().length) {
        const n = slashMatches().length;
        menuSel = (menuSel + (k === "\x1b[A" ? n - 1 : 1)) % n;
      } else if (!searchMode && (k === "\x1b[A" || k === "\x1b[B") && input.includes("\n") && lineMove(k === "\x1b[A" ? -1 : 1, false)) {
        // Up and Down move between the lines of a message of several lines.
      } else if (!searchMode && editKey(csiName(k))) {
        // An editing key: arrows, Home and End, Delete, with or without Shift, Option or Cmd.
      } else if (k === "\x1b[5~") scroll += PAGE();
      else if (k === "\x1b[6~") scroll = Math.max(0, scroll - PAGE());
      else if ((k === "\x1b[A" || k === "\x1b[B") && !searchMode) historyKey(k === "\x1b[A" ? "up" : "down");
      else if (k === "\x1b[A") scroll += 1;
      else if (k === "\x1b[B") scroll = Math.max(0, scroll - 1);
      else { const n = csiKey(k); if (n && !searchMode) forwardKey(n); }
      s = s.slice(k.length); continue;
    }
    // Shift+Enter (and Option+Enter, Ctrl+J) start a new line. Terminals spell it several ways;
    // the Esc+Enter form must be caught here or the bare Esc would leave chat mode.
    const nl = s.match(/^(\x1b\r|\x1b\n|\x1b\[13;\d+u|\x1b\[27;\d+;13~|\n)/);
    if (nl && !preview) { insertText("\n"); s = s.slice(nl[0].length); continue; }
    const ch = [...s][0]; s = s.slice(ch.length);
    // A lone Esc leaves; an escape sequence we don't know is dropped rather than read as Esc.
    if (ch === "\x1b" && /^[^\[O\x1b]/.test(s)) { const c2 = [...s][0]; s = s.slice(c2.length); const n = keyName(2, c2 === "\x7f" || c2 === "\b" ? "backspace" : c2 < " " ? String.fromCharCode(c2.charCodeAt(0) + 96) : c2.toLowerCase()); if (!editKey(n)) forwardKey(n); continue; }
    if (ch === "\x1b") { if (s.length) { s = s.replace(/^[[O]?[^A-Za-z~]*[A-Za-z~]?/, ""); continue; } if (escape()) continue; return quit(); }
    if (preview) { if (ch === "\r" || ch === "q" || ch === " ") preview = null; continue; }
    if (ch === "\x0f") { if (lastPhotos.length) preview = { imgs: lastPhotos, idx: 0 }; continue; }
    if (ch === "\x06") { searchMode = !searchMode; search.q = ""; search.idx = 0; continue; }
    if (ch === "\x14") { setThinking(!showThinking); continue; }
    if (searchMode) {
      if (ch === "\r") { search.idx++; search.jump = true; }
      else if (ch === "\x7f" || ch === "\b") { search.q = [...search.q].slice(0, -1).join(""); search.idx = 0; search.jump = true; }
      else if (ch === "\x03") { searchMode = false; search.q = ""; }
      else if (ch >= " ") { search.q += ch; search.idx = 0; search.jump = true; }
      continue;
    }
    // A prompt is waiting and the field is empty: its number picks that option.
    if (prompt && !input && /^[1-9]$/.test(ch) && +ch <= prompt.options.length) { choosePrompt(+ch - 1); continue; }
    const menu = slashMatches();
    if (menu.length && ch === "\t") { input = menu[menuSel].name + " "; menuSel = 0; continue; }
    if (ch === "\t" && !input && suggestion && !state.working) { input = suggestion; continue; }
    if (ch === "\x03") { if (input) input = ""; else if (state.working) stopAgent(); else { flash = "Nothing to stop · Esc leaves chat mode"; flashUntil = Date.now() + 2000; } }
    else if (ch === "\r") {
      // In the slash menu, Enter sends the highlighted command unless you already typed one exactly.
      if (menu.length && !menu.some((c) => c.name === input)) input = menu[menuSel].name;
      menuSel = 0;
      const t = input; input = ""; send(t);
    }
    else if (ch === "\x7f" || ch === "\b") { if (input) editKey("backspace"); else attached.pop(); }
    else if (ch === "\x1f") editKey("super+z"); // Ctrl+_ (Ctrl+/), the shell's undo
    else if (ch >= " ") insertText(ch, ch === " " ? "space" : "type");
    else if (ch < " " && ch !== "\t") { const n = "ctrl+" + String.fromCharCode(ch.charCodeAt(0) + 96); if (!editKey(n)) forwardKey(n); }
  }
  absorbPaths();
  draw();
});
process.stdout.on("resize", () => { lastFrame = ""; process.stdout.write(E + "16t"); draw(); });

// Trackpads and phones send a burst of scroll events per swipe; page once per burst.
let lastSwipe = 0;
// One swipe sends a burst of scroll events (momentum included); only the first of a burst acts,
// so a swipe moves one photo, and a swipe that closes the viewer doesn't then scroll the thread.
let wheelAt = 0, wheelSwallow = false;
function wheelBurstStart(): boolean {
  const now = Date.now(), fresh = now - wheelAt > 400;
  wheelAt = now;
  if (fresh) wheelSwallow = false;
  return fresh;
}
function swipePage(fwd: boolean, vertical: boolean) {
  if (!preview || !wheelBurstStart()) return;
  const n = preview.imgs.length;
  // Swiping down on the first (or only) photo closes, like dismissing a photo on iPhone.
  if (vertical && !fwd && (preview.idx === 0 || n === 1)) { preview = null; wheelSwallow = true; return; }
  if (n === 1) { if (vertical) { preview = null; wheelSwallow = true; } return; }
  preview.idx = (preview.idx + (fwd ? 1 : n - 1)) % n;
}
let rowMsg = new Map<number, string>();
let rowActs: { row: number; c0: number; c1: number; fn: () => void; sheet?: boolean; btn?: boolean }[] = [];
const expandedSteps = new Set<string>();
let threadRows: [number, number] = [0, 0];

// ----- questions and permission prompts, read off the hidden agent pane -----
type Prompt = { question: string[]; options: { n: number; label: string; desc: string }[]; cur: number; kind?: "rewind" };
let prompt: Prompt | null = null, promptHold = 0, capBusy = false, lastCap = 0;
function parsePrompt(screen: string): Prompt | null {
  const lines = screen.split("\n").slice(-50).map((l) => l.replace(/[│┃╭╮╰╯]/g, " ").replace(/\s+$/, ""));
  const opt = /^\s*([❯›>▶→])?\s*(\d{1,2})[.)]\s+(.*\S)/;
  let last = -1;
  for (let i = lines.length - 1; i >= 0 && i >= lines.length - 14; i--) if (opt.test(lines[i])) { last = i; break; }
  if (last < 0) return null;
  const opts: { n: number; label: string; desc: string; marked: boolean; at: number }[] = [];
  let gap = 0;
  for (let i = last; i >= 0; i--) {
    const m = lines[i].match(opt);
    if (m) {
      const n = +m[2];
      if (opts.length && n !== opts[0].n - 1) break;
      // Indented lines between this option and the next describe this one.
      const desc = opts.length ? lines.slice(i + 1, opts[0].at).map((x) => x.trim()).filter(Boolean).join(" ") : "";
      opts.unshift({ n, label: m[3].trim(), desc, marked: !!m[1], at: i });
      gap = 0;
      if (n === 1) break;
    } else if (++gap > 3) break;
  }
  if (opts.length < 2 || opts[0].n !== 1 || !opts.some((o) => o.marked)) return null;
  // Descriptions sit under their option; the walk above attached each to the wrong neighbour, so redo it.
  for (let k = 0; k < opts.length; k++) {
    const stop = k + 1 < opts.length ? opts[k + 1].at : Math.min(lines.length, opts[k].at + 3);
    const d: string[] = [];
    for (let i = opts[k].at + 1; i < stop; i++) { if (!/^\s{3,}\S/.test(lines[i])) break; d.push(lines[i].trim()); }
    opts[k].desc = d.join(" ");
  }
  const question: string[] = [];
  let i = opts[0].at - 1;
  while (i >= 0 && !lines[i].trim()) i--;
  for (; i >= 0 && question.length < 5; i--) {
    const t = lines[i].trim();
    if (!t || /^[─━═\-_]{4,}$/.test(t)) break;
    question.unshift(t.replace(/^[☐☒✔]\s*/, ""));
  }
  return { question, options: opts.map(({ n, label, desc }) => ({ n, label, desc })), cur: Math.max(0, opts.findIndex((o) => o.marked)) };
}
// Unnumbered menus: the current choice has a marker in front and a hint line sits under them.
// Antigravity's hint reads "↑/↓ Navigate · enter Confirm"; Claude's (folder trust) "enter to confirm ·
// esc to cancel". Options are told apart by that marker or a two-space indent.
function parseArrowMenu(screen: string): Prompt | null {
  const lines = screen.split("\n").slice(-40).map((l) => l.replace(/[│┃╭╮╰╯]/g, " ").replace(/\s+$/, ""));
  // Claude's hint must be the whole row, so a reply that quotes those words isn't read as a menu.
  const claudeHint = /^\s*enter to confirm\s*·\s*esc to cancel\s*$/i;
  let hint = -1;
  for (let i = lines.length - 1; i >= 0 && i >= lines.length - 8; i--) {
    if (claudeHint.test(lines[i]) || (/↑\s*\/?\s*↓/.test(lines[i]) && /enter/i.test(lines[i]))) { hint = i; break; }
  }
  if (hint < 0) return null;
  const claude = claudeHint.test(lines[hint]);
  let end = hint - 1;
  while (end >= 0 && !lines[end].trim()) end--;
  // Claude's hint sits right under its options; further away it belongs to something else.
  if (claude && hint - end > 2) return null;
  const opt = /^(\s*)([>❯›▶])?\s*(\S.*)$/;
  const opts: { label: string; marked: boolean; at: number }[] = [];
  let indent = -1;
  for (let i = end; i >= 0 && opts.length < 12; i--) {
    const m = lines[i].match(opt);
    if (!m || !lines[i].trim() || /^[─━═]{4,}/.test(lines[i].trim())) break;
    const ind = m[2] ? m[1].length : m[1].length - 2;
    if (indent >= 0 && ind !== indent) break;
    indent = ind;
    opts.unshift({ label: m[3].trim(), marked: !!m[2], at: i });
  }
  if (opts.length < 2 || opts.filter((o) => o.marked).length !== 1) return null;
  // Its slash-command menu has the same hint; that's typing in progress, not a question.
  if (/tab Complete/i.test(lines[hint]) || opts.every((o) => o.label.startsWith("/"))) return null;
  const question: string[] = [];
  let i = opts[0].at - 1;
  while (i >= 0 && !lines[i].trim()) i--;
  // The question can sit a paragraph or two above the explanation (Claude's trust prompt has three).
  let paras = 0;
  const maxParas = claude ? 3 : 2;
  for (; i >= 0 && question.length < (claude ? 8 : 6); i--) {
    const t = lines[i].trim();
    if (/^[─━═\-_]{4,}$/.test(t)) break;
    if (!t) { if (++paras >= maxParas || !lines[i - 1]?.trim()) break; continue; }
    question.unshift(t);
  }
  return { question, options: opts.map((o, k) => ({ n: k + 1, label: o.label, desc: "" })), cur: opts.findIndex((o) => o.marked) };
}
// Claude's rewind picker (double Esc or /rewind): your earlier messages, unnumbered, with what each
// would undo on the line under it. Entries are told from those lines by matching your messages.
function parseRewind(screen: string): Prompt | null {
  const lines = screen.split("\n").slice(-60).map((l) => l.replace(/\s+$/, ""));
  const end = lines.findLastIndex((l) => /enter to continue/.test(l));
  if (end < 0) return null;
  let start = -1;
  for (let i = end - 1; i >= 0 && i > end - 50; i--) if (lines[i].trim() === "Rewind") { start = i; break; }
  if (start < 0) return null;
  const mine = [...everMine];
  const isEntry = (t: string) => t === "(current)" || mine.some((u) => { const q = t.replace(/…$/, "").trim(); return q.length >= 2 && u.startsWith(q.slice(0, 40)); });
  const options: Prompt["options"] = [];
  let cur = 0;
  for (let i = start + 1; i < end; i++) {
    const raw = lines[i], marked = /^\s*❯\s/.test(raw), t = raw.replace(/^\s*❯?\s*/, "").trim();
    if (!t) continue;
    if (marked || isEntry(t)) { if (marked) cur = options.length; options.push({ n: options.length + 1, label: t, desc: "" }); }
    else if (options.length) options[options.length - 1].desc = (options[options.length - 1].desc + " " + t).trim();
  }
  return options.length >= 2 ? { question: ["Rewind", "Go back to before which message?"], options, cur, kind: "rewind" } : null;
}
// Claude Code's footer: its mode ("⏵⏵ accept edits on", "⏸ plan mode on"), then whatever else is
// running ("1 shell", "← 4 agents"). Also the low-context warning and compaction in progress.
type Foot = { mode: string; extras: string[]; ctx: string; compacting: boolean };
let foot: Foot = { mode: "", extras: [], ctx: "", compacting: false };
function readFoot(screen: string): Foot {
  const rows = screen.split("\n").map((r) => r.trim()).filter(Boolean);
  const tail = rows.slice(-6);
  let mode = "", extras: string[] = [];
  for (let i = tail.length - 1; i >= 0; i--) {
    const m = tail[i].match(/^(?:⏵⏵|⏸|⏵)\s+(.+?)\s+on\b\s*(.*)$/), q = /^\? for shortcuts/.test(tail[i]);
    if (!m && !q) continue;
    mode = m ? m[1].replace(/ mode$/, "") : "default";
    extras = (m ? m[2] : tail[i]).split("·").map((x) => x.replace(/\(shift\+tab to cycle\)|\? for shortcuts/g, "").trim().replace(/^[←→↑↓]\s*/, ""))
      .filter((x) => x && !/^esc to|to cycle|to manage|shortcuts|^ctrl\+|^shift\+|^tab to/i.test(x));
    break;
  }
  const near = rows.slice(-15).join("\n");
  const ctx = near.match(/Context left until auto-compact:\s*(\d+%)/)?.[1] || near.match(/Context low \((\d+%) remaining\)/)?.[1] || "";
  return { mode, extras, ctx, compacting: /Compacting conversation/.test(near) };
}
// Antigravity's footer, bottom right: "accept-edits · Gemini 4 Hydrogen · medium" (mode, model, effort).
let agyModel = "";
function readAgyFoot(screen: string): Foot {
  const rows = screen.split("\n").map((r) => r.trim()).filter(Boolean).slice(-3);
  for (let i = rows.length - 1; i >= 0; i--) {
    const m = rows[i].match(/(?:^|\s{2,})([a-z][\w-]*) · ([^·]+ · \S+)$/);
    if (m) { agyModel = m[2]; return { mode: m[1], extras: [], ctx: "", compacting: false }; }
  }
  return { mode: "", extras: [], ctx: "", compacting: false };
}
const modeLabel = (m: string) => (m === "plan" || m === "manual" ? "⏸ " : m === "default" ? "" : "⏵⏵ ") + (m === "default" ? "default mode" : m === "plan" || m === "auto" || m === "manual" ? m + " mode" : m);
// What chat mode shows under the field: Claude's mode, model and effort, and background work.
function infoText(): { text: string; modeCols: number } {
  const agy = state.agent === "Antigravity";
  const mode = !foot.mode ? "" : state.agent === "Claude" ? modeLabel(foot.mode) : agy ? foot.mode : "";
  const model = agy ? agyModel : state.model ? state.model + (state.effort ? " · " + state.effort : "") : "";
  const rest = [model, ...foot.extras, updateNote].filter(Boolean).join(" · ");
  return { text: [mode, rest].filter(Boolean).join(" · "), modeCols: vis(mode) };
}
// Shift+Tab, as in Claude Code: the next mode. "/mode plan" presses it until that mode is on.
let cycling = false;
async function cycleMode(want = "") {
  const agy = state.agent === "Antigravity";
  if (state.agent !== "Claude" && !agy) { forwardKey("shift+tab"); return; }
  if (cycling || TEST) return;
  cycling = true;
  try {
    for (let k = 0; k < 6; k++) {
      if (!(await rexSeq([["send-key", "-b", target, "shift+tab"]]))) break;
      await Bun.sleep(300);
      const sc = dropPadding(plainText(await outOf([REX, "capture", "-b", target, "--trim"])));
      const f = agy ? readAgyFoot(sc) : readFoot(sc);
      if (f.mode) foot = { ...foot, mode: f.mode, extras: f.extras };
      if (prompt || !want || foot.mode.startsWith(want)) break;
    }
  } finally { cycling = false; }
  if (!prompt) { flash = foot.mode ? `Mode: ${agy ? foot.mode : modeLabel(foot.mode).replace(/^\S+ /, "")}` : "Mode changed"; flashUntil = Date.now() + 2500; }
  lastFrame = ""; draw();
}
// Some screens (Codex's folder trust) draw at the top and pad the pane with rows holding one space,
// which --trim keeps; they'd push the content out of the bottom-anchored windows the readers use.
function dropPadding(screen: string): string {
  const rows = screen.split("\n");
  let n = rows.length;
  while (n > 0 && !plainText(rows[n - 1]).trim()) n--;
  return rows.slice(0, n).join("\n");
}
// Screen text from a vt capture: cursor steps become spaces; colours, hyperlinks (OSC 8, as on
// Claude's "Security guide" link) and any other escape sequences go.
function stripOsc(vt: string): string { return vt.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\x1b[P^_X][^\x1b]*\x1b\\/g, ""); }
function plainText(vt: string): string {
  return stripOsc(vt.replace(/\r/g, "")).replace(/\x1b\[(\d*)C/g, (_x, n) => " ".repeat(+n || 1)).replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "")
    .replace(/\x1b[()#%][0-9A-Za-z@]/g, "").replace(/\x1b[^\[\]]?/g, "").replace(/\u00a0/g, " ");
}
// The task list, above the field: one line folded (done/total and the current task), or every task.
let tasksOpen: boolean | null = null;
function taskRows(width: number, phone: boolean): string[] {
  const td = state.todos || [];
  if (!td.length || (td.every((t) => t.status === "completed") && !state.working)) return [];
  const done = td.filter((t) => t.status === "completed").length, cur = td.find((t) => t.status === "in_progress");
  const open = tasksOpen ?? !phone;
  const rows = [clip(fg(T.sub) + (open ? "▾" : "▸") + ` Tasks ${done}/${td.length}` + C.reset + (cur && !open ? "  " + fg(T.blue) + (cur.active || cur.text) + C.reset : ""), width)];
  if (open) for (const t of td.slice(0, 10)) rows.push(clip(
    t.status === "completed" ? fg(T.sub) + "  ✓ \x1b[9m" + t.text + C.reset
      : t.status === "in_progress" ? fg(T.blue) + C.bold + "  ◼ " + (t.active || t.text) + C.reset
      : fg(T.text) + "  ◻ " + t.text + C.reset, width));
  if (open && td.length > 10) rows.push(fg(T.sub) + `    +${td.length - 10} more` + C.reset);
  return rows;
}
// Claude's suggested next prompt: grey text in its empty input line (Tab accepts it there).
let suggestion = "";
function readSuggestion(vt: string): string {
  const rows = stripOsc(vt.replace(/\r/g, "")).split("\n").slice(-12);
  for (let i = rows.length - 1; i >= 0; i--) {
    const m = rows[i].replace(/^(\x1b\[[0-9;]*m)+/, "").match(/^[❯›][\u00a0 ](.*)$/);
    if (!m) continue;
    // Typed text starts plain; a suggestion starts styled (the cursor block, then grey).
    if (!/^\x1b\[/.test(m[1].replace(/^(\x1b\[0?m)+/, ""))) return "";
    const text = plainText(m[1]).trim();
    // Claude's empty-field placeholder (Try "how does <filepath> work?") is an example, not a suggestion.
    return text.length > 1 && !/^Try "[^"]+"$/.test(text) ? text : "";
  }
  return "";
}
let agentError = "";
function codexError(screen: string): string {
  const rows = screen.split("\n").slice(-20);
  const i = rows.map((r) => r.trimStart().startsWith("■ ")).lastIndexOf(true);
  if (i < 0) return "";
  let e = rows[i].trim().slice(2);
  for (let k = i + 1; k < rows.length && rows[k].trim() && !/^[›❯]/.test(rows[k].trim()); k++) e += " " + rows[k].trim();
  const m = e.match(/"message":"((?:[^"\\]|\\.)*)"/);
  return (m ? m[1].replace(/\\"/g, '"') : e).replace(/\s+/g, " ").trim().slice(0, 400);
}
// Antigravity prints a failed turn ("⚠ Individual quota reached…") on screen only, under your
// message, and its conversation is left looking unfinished. Only a warning after your latest
// message counts; the input box (between the last two rules) is left out.
function agyError(screen: string): string {
  const rows = screen.split("\n").slice(-30).map((r) => r.trim());
  const rules = rows.map((r, i) => (/^[─━]{20,}$/.test(r) ? i : -1)).filter((i) => i >= 0);
  const end = rules.length >= 2 ? rules[rules.length - 2] : rows.length;
  const body = rows.slice(0, end);
  const w = body.map((r) => r.startsWith("⚠")).lastIndexOf(true);
  if (w < 0 || body.map((r) => /^> \S/.test(r)).lastIndexOf(true) > w) return "";
  let e = body[w].slice(1).trim();
  for (let k = w + 1; k < body.length && body[k] && !/^(Error ID|[─━])/.test(body[k]); k++) e += " " + body[k];
  return e.replace(/\s+/g, " ").trim().slice(0, 400);
}
function pollPrompt() {
  if (capBusy || Date.now() - lastCap < (busy() ? 900 : 2500) || !target) return;
  capBusy = true; lastCap = Date.now();
  const pr = Bun.spawn([REX, "capture", "-b", target, "--format", "vt", "--trim"], { stdout: "pipe", stderr: "ignore" });
  new Response(pr.stdout).text().then((raw) => {
    const vt = dropPadding(raw);
    const t = plainText(vt);
    // Codex shows a failed request ("■ …") on screen only; it never reaches the transcript.
    const err = state.agent === "Codex" ? codexError(t) : state.agent === "Antigravity" ? agyError(t) : "";
    if (err !== agentError) { agentError = err; lastFrame = ""; draw(); }
    const sg = readSuggestion(vt);
    if (sg !== suggestion) { suggestion = sg; lastFrame = ""; }
    if (state.agent === "Antigravity") {
      const m0 = agyModel, f = readAgyFoot(t);
      if (f.mode && (f.mode !== foot.mode || agyModel !== m0)) { foot = { ...foot, mode: f.mode }; lastFrame = ""; }
    }
    if (state.agent === "Claude") {
      const f = readFoot(t);
      const nf = { mode: f.mode || foot.mode, extras: f.mode ? f.extras : foot.extras, ctx: f.ctx, compacting: f.compacting };
      if (JSON.stringify(nf) !== JSON.stringify(foot)) { foot = nf; lastFrame = ""; }
    }
    const np = Date.now() < promptHold ? null : parsePrompt(t) ?? (state.agent === "Claude" ? parseRewind(t) ?? parseArrowMenu(t) : state.agent === "Antigravity" ? parseArrowMenu(t) : null);
    if (JSON.stringify(np) !== JSON.stringify(prompt)) {
      if (np && !prompt) notify(`${state.agent} needs you`, np.question[0] || np.options.map((o) => o.label).join(" / "));
      prompt = np; lastFrame = ""; draw();
    }
  }).catch(() => {}).finally(() => { capBusy = false; });
}
// Move the agent's highlighted option to the chosen one with arrow keys, then press Enter:
// that works the same in Claude Code and Codex menus.
let rewindPick = "";
function choosePrompt(k: number) {
  if (!prompt) return;
  const o = prompt.options[k];
  if (prompt.kind === "rewind") rewindPick = o.label === "(current)" ? "" : o.label;
  else if (rewindPick && /^Restore.*conversation/.test(o.label)) {
    // The thread goes back with Claude: the chosen message and everything after it leave, and the
    // message comes back to the field (Claude puts it in its own input; it's taken from there).
    const q = rewindPick.replace(/…$/, "").trim().slice(0, 40);
    const i = state.msgs.map((m) => m.role === "user" && m.text.replace(/\s+/g, " ").trim().startsWith(q)).lastIndexOf(true);
    if (i >= 0 && source instanceof ClaudeSource) source.rewindTo(i);
    rewindPick = "";
    setTimeout(() => { takeDraft(); }, 900);
  } else if (rewindPick && /Never mind|Summarize|^Restore code$/.test(o.label)) rewindPick = "";
  const d = k - prompt.cur;
  rexSeq([...Array(Math.abs(d)).fill(d > 0 ? "down" : "up"), "enter"].map((key) => ["send-key", "-b", target, key]));
  flash = `Chose: ${short(prompt.options[k].label, 50)}`; flashUntil = Date.now() + 2000;
  prompt = null; promptHold = Date.now() + 1200; lastFrame = "";
}
function stopAgent() {
  // The agent puts the interrupted message back in its own input; bring it back here instead.
  rexSeq([["send-key", "-b", target, "escape"], 300, ["send-key", "-b", target, "ctrl+u"]]);
  const mine = [...state.msgs].reverse().find((m) => m.role === "user");
  if (!input && mine && state.since && (mine.at ?? 0) >= state.since - 2000) input = splitAttachments(mine.text).text;
  flash = "Stopped"; flashUntil = Date.now() + 2000;
}

// ----- search -----
let searchMode = false;
const search = { q: "", idx: 0, count: 0, jump: false };

// ----- slash commands -----
type Cmd = { name: string; desc: string };
let commands: Cmd[] | null = null;
let menuSel = 0;
const CLAUDE_CMDS: [string, string][] = [
  ["/compact", "summarize the conversation to free space"], ["/clear", "start a fresh conversation"], ["/context", "show what's using the context"],
  ["/cost", "show token usage"], ["/model", "pick the model"], ["/resume", "resume an earlier conversation"], ["/rewind", "go back to an earlier point"],
  ["/review", "review a pull request"], ["/init", "write a CLAUDE.md for this project"], ["/memory", "edit memory files"], ["/mcp", "manage MCP servers"],
  ["/agents", "manage subagents"], ["/permissions", "view tool permissions"], ["/status", "show account and model status"], ["/usage", "show plan usage"],
  ["/todos", "show the to-do list"], ["/export", "export the conversation"], ["/help", "list commands"],
];
const CODEX_CMDS: [string, string][] = [
  ["/model", "pick the model"], ["/approvals", "change approval mode"], ["/new", "start a new conversation"], ["/compact", "summarize the conversation"],
  ["/diff", "show the git diff"], ["/review", "review changes"], ["/status", "show session status"], ["/init", "write an AGENTS.md"], ["/mention", "mention a file"],
];
const CHAT_CMDS: [string, string][] = [["/light", "chat mode: light look"], ["/dark", "chat mode: dark look"], ["/auto", "chat mode: match the terminal"], ["/plain", "chat mode: names, times and text"], ["/bluebubbles", "chat mode: message bubbles"], ["/thinking", "chat mode: show or hide thinking and steps (Ctrl+T)"], ["/mode", "switch the agent's mode (Shift+Tab); /mode plan picks one"], ["/tasks", "chat mode: show or fold the task list"], ["/welcome", "chat mode: show or hide the quick tips"], ["/update", "chat mode: install the newest version; /update off stops automatic updates"], ["/code", "leave chat mode"]];
function frontDesc(file: string): string {
  try {
    const lines = readFileSync(file, "utf8").split("\n");
    const i = lines.findIndex((l) => /^description:/.test(l));
    if (i < 0) return "";
    let v = lines[i].replace(/^description:\s*/, "").trim();
    // YAML block styles (">-", "|") put the text on the indented lines that follow.
    if (/^[>|][-+]?$/.test(v) || !v) { const more: string[] = []; for (let k = i + 1; k < lines.length && /^\s+\S/.test(lines[k]); k++) more.push(lines[k].trim()); v = more.join(" "); }
    return short(v.replace(/^["']|["']$/g, ""), 70);
  } catch { return ""; }
}
// Antigravity's own commands (its menu also lists every skill, read from the skill folders below).
const AGY_CMDS: [string, string][] = [
  ["/add-dir", "add a directory to the workspace"], ["/agents", "list custom agents"], ["/artifact", "view and review artifacts"],
  ["/btw", "ask a side question"], ["/changelog", "show release notes"], ["/clear", "start a new conversation"], ["/compact", "compact the conversation"],
  ["/config", "open settings"], ["/context", "show what's using the context"], ["/copy", "copy the last reply"], ["/credits", "show remaining credits"],
  ["/diff", "view uncommitted changes"], ["/effort", "set the reasoning effort"], ["/feedback", "send feedback"], ["/fork", "branch the conversation"],
  ["/help", "list commands"], ["/hooks", "manage hooks"], ["/mcp", "manage MCP servers"], ["/model", "pick the model"], ["/open", "open a file"],
  ["/permissions", "manage tool permissions"], ["/plan", "plan before acting"], ["/projects", "create and edit projects"], ["/rename", "rename the conversation"],
  ["/resume", "resume an earlier conversation"], ["/rewind", "rewind the conversation"], ["/schedule", "run an instruction on a schedule"],
  ["/skills", "list skills"], ["/tasks", "view background tasks"], ["/usage", "view model quota"],
];
function loadCommands(): Cmd[] {
  const out = new Map<string, string>();
  const kind = state.agent;
  for (const [n, d] of kind === "Codex" ? CODEX_CMDS : kind === "Claude" ? CLAUDE_CMDS : kind === "Antigravity" ? AGY_CMDS : []) out.set(n, d);
  if (kind === "Antigravity") for (const d of [join(HOME, ".gemini", "antigravity-cli", "builtin", "skills"), join(HOME, ".gemini", "skills"), join(HOME, ".agents", "skills")])
    try { for (const f of readdirSync(d)) if (existsSync(join(d, f, "SKILL.md")) && !out.has("/" + f)) out.set("/" + f, frontDesc(join(d, f, "SKILL.md"))); } catch {}
  const cwd = foreground(target)?.cwd || "";
  const dirs = kind === "Claude" ? [join(HOME, ".claude"), cwd && join(cwd, ".claude")] : kind === "Codex" ? [join(HOME, ".codex")] : [];
  for (const d of dirs.filter(Boolean) as string[]) {
    try { for (const f of readdirSync(join(d, kind === "Codex" ? "prompts" : "commands"))) if (f.endsWith(".md")) out.set("/" + f.slice(0, -3), frontDesc(join(d, kind === "Codex" ? "prompts" : "commands", f))); } catch {}
    if (kind === "Claude") try { for (const f of readdirSync(join(d, "skills"))) if (existsSync(join(d, "skills", f, "SKILL.md"))) out.set("/" + f, frontDesc(join(d, "skills", f, "SKILL.md"))); } catch {}
  }
  for (const [n, d] of CHAT_CMDS) out.set(n, d);
  return [...out].map(([name, desc]) => ({ name, desc }));
}
function slashMatches(): Cmd[] {
  if (searchMode || prompt || !/^\/\S*$/.test(input)) return [];
  commands ??= loadCommands();
  const q = input.slice(1).toLowerCase();
  const first = commands.filter((c) => c.name.slice(1).toLowerCase().startsWith(q));
  const more = commands.filter((c) => !first.includes(c) && c.name.toLowerCase().includes(q));
  const all = [...first, ...more].slice(0, 6);
  if (menuSel >= all.length) menuSel = 0;
  return all;
}

// ----- notifications while you're in another tab -----
let focused = true, wasWorking = false;
function notify(title: string, body: string) {
  if (focused) return;
  const b = short(body.replace(ESC_RE, ""), 120).replace(/[\x00-\x1f;]/g, " ");
  process.stdout.write(`\x1b]9;${title}: ${b}\x07\x1b]777;notify;${title};${b}\x07`);
}

type Sel = { ax: number; ay: number; bx: number; by: number };
let sel: Sel | null = null;
let drag: { x: number; y: number; moved: boolean } | null = null;
let lastClick = { at: 0, x: 0, y: 0 };
function selRange(s: Sel) {
  const a = s.ay < s.by || (s.ay === s.by && s.ax <= s.bx);
  return a ? { x0: s.ax, y0: s.ay, x1: s.bx, y1: s.by } : { x0: s.bx, y0: s.by, x1: s.ax, y1: s.ay };
}
function selText(s: Sel): string {
  const { x0, y0, x1, y1 } = selRange(s);
  const lines: string[] = [];
  for (let y = y0; y <= y1; y++) {
    const cells = screenCells[y - 1] || [];
    const a = y === y0 ? x0 - 1 : 0, b = y === y1 ? x1 : cells.length;
    lines.push(cells.slice(a, b).join("").replace(/\s+$/, ""));
  }
  // Rows after the first carry the bubble's indent; drop the indent they share.
  const rest = lines.slice(1).filter((l) => l.trim());
  const ind = rest.length ? Math.min(...rest.map((l) => l.match(/^ */)![0].length)) : 0;
  return [lines[0].trimStart(), ...lines.slice(1).map((l) => l.slice(ind))].join("\n").replace(/\n+$/, "");
}
function searchOverlay(): string {
  if (!searchMode || !search.q || preview) return "";
  const q = search.q.toLowerCase();
  let out = "";
  for (let y = threadRows[0]; y <= threadRows[1]; y++) {
    const cells = screenCells[y - 1]; if (!cells) continue;
    const row = cells.map((c) => (c === "" ? "\u0001" : c)).join("").toLowerCase();
    for (let i = row.indexOf(q); i >= 0; i = row.indexOf(q, i + q.length))
      out += fillRect(FOUND(), y, i + 1, q.length) + `${E}${y};${i + 1}H\x1b[48;2;255;214;10m\x1b[38;2;0;0;0m${cells.slice(i, i + q.length).join("")}${C.reset}`;
  }
  return out;
}
function selectionOverlay(): string {
  if (!sel || preview) return searchOverlay();
  const { x0, y0, x1, y1 } = selRange(sel);
  const hi = T === DARK ? "48;2;38;79;140" : "48;2;179;215;255";
  let out = "";
  for (let y = y0; y <= y1; y++) {
    const cells = screenCells[y - 1] || [];
    const a = y === y0 ? x0 : 1, b = Math.min(y === y1 ? x1 : cells.length, cells.length);
    if (b < a) continue;
    out += fillRect(SELECT(), y, a, b - a + 1) + `${E}${y};${a}H\x1b[${hi}m${fg(T.text)}${cells.slice(a - 1, b).map((c) => c || "").join("")}${C.reset}`;
  }
  return out + searchOverlay() + `${E}?25l`;
}
function copyText(t: string) {
  t = t.replace(/\u00a0/g, " "); // link icon slots
  if (!t) return;
  // OSC 52 reaches the clipboard of whichever device is showing the pane (phone included);
  // pbcopy covers the Mac in case the terminal ignores OSC 52.
  process.stdout.write(`\x1b]52;c;${Buffer.from(t).toString("base64")}\x07`);
  if (process.platform === "darwin") { try { Bun.spawnSync(["pbcopy"], { stdin: Buffer.from(t) }); } catch {} }
  const n = t.split("\n").length;
  flash = n > 1 ? `Copied ${n} lines` : t.length > 40 ? `Copied ${t.length} characters` : `Copied “${t}”`;
  flashUntil = Date.now() + 1800;
}
// A click on a code/table card copies it; a click on a link opens it on the device you're using.
function clickText(x: number, y: number): boolean {
  const cells = screenCells[y - 1]; if (!cells) return false;
  const row = cells.map((c) => (c === "" ? "\u0001" : c)).join("");
  const at = (i: number, len: number) => x - 1 >= i && x - 1 < i + len;
  for (const [label, content] of chips) { const i = row.indexOf(label); if (i >= 0 && at(i, label.length)) { copyText(content); return true; } }
  for (const m of row.matchAll(/https?:\/\/[^\s\u0001)\]>"']+/g)) if (at(m.index!, m[0].length)) {
    // On a wrapped link this row holds only its start; the message has all of it.
    const full = (rowMsg.get(y)?.match(/https?:\/\/[^\s)\]>"']+/g) || []).find((u) => u.startsWith(m[0]) && u.length > m[0].length);
    openLink((full || m[0]).replace(/[.,;:]+$/, "")); return true;
  }
  for (const [text, url] of links) { let i = row.indexOf(text); while (i >= 0) { if (at(i, text.length)) { openLink(url); return true; } i = row.indexOf(text, i + 1); } }
  // A long link wraps, and its later lines don't start with https://: take the word under the tap
  // (or just right of a link icon) and open the message's link that contains it.
  const msg = rowMsg.get(y);
  if (msg) {
    const word = (c: string) => !!c && !/[\s\u0001\u00a0]/.test(c);
    let i = x - 1;
    while (i < row.length && i < x + 2 && !word(row[i])) i++;
    if (word(row[i])) {
      let a = i, b = i;
      while (a > 0 && word(row[a - 1])) a--;
      while (b < row.length - 1 && word(row[b + 1])) b++;
      const w = row.slice(a, b + 1).replace(/[.,;:]+$/, "");
      // Only a real piece of a wrapped link: it starts the link, or joins the line above or below to make part of it.
      const words = (r: number) => (screenCells[r - 1] || []).join("").replace(/[\u00a0]/g, " ").trim().split(/\s+/);
      const prev = words(y - 1).pop() || "", next = words(y + 1)[0] || "";
      const url = (msg.match(/https?:\/\/[^\s)\]>"']+/g) || []).find((u) => u.includes(w) && (/^https?:/.test(w) || (a === row.search(/\S/) && u.includes(prev + w)) || (b === row.trimEnd().length - 1 && u.includes(w + next))));
      if (url) { openLink(url.replace(/[.,;:]+$/, "")); return true; }
    }
  }
  return false;
}
function openLink(url: string) {
  rexSeq([["open", url]]);
  flash = `Opening ${short(url, 50)}`; flashUntil = Date.now() + 2000;
}
let fieldDrag = false;
function onMouse(b: number, x: number, y: number, press: boolean) {
  let tapRef: MsgRef | null = null;
  // Right-click on a message opens its sheet, the Mac's way to the same menu.
  if (b === 2 && press && !preview && rowRef.has(y)) { sheetFor = rowRef.get(y)!; lastFrame = ""; return; }
  // Left button: press starts a possible selection, motion extends it, release copies or clicks.
  if (!preview && (b === 0 || b === 32)) {
    if (b === 0 && press) {
      const onBtn = rowActs.some((a) => a.btn && a.row === y && x >= a.c0 && x <= a.c1);
      if (!onBtn && clickField(x, y, false)) { fieldDrag = true; draw(); return; }
      drag = { x, y, moved: false }; pressChunk = inputChunk; if (sel) { sel = null; lastFrame = ""; } return;
    }
    if (fieldDrag) { if (b === 32) { const a = anchor ?? cur; if (clickField(x, y, false)) { anchor = a === cur ? null : a; draw(); } } else fieldDrag = false; return; }
    if (b === 32 && drag) { if (Math.abs(x - drag.x) >= 2 || y !== drag.y) drag.moved = true; if (drag.moved) sel = { ax: drag.x, ay: drag.y, bx: x, by: y }; return; }
    if (b === 0 && !press) {
      const d = drag; drag = null;
      if (d?.moved && sel) { copyText(selText(sel)); return; }
      const dbl = Date.now() - lastClick.at < 450 && Math.abs(x - lastClick.x) <= 2 && y === lastClick.y;
      lastClick = { at: Date.now(), x, y };
      // A touch screen's tap on a message opens its sheet (a phone's hold is the terminal's own
      // text selection, and never reaches here); with a mouse, double-click copies as before.
      if (pressChunk === inputChunk) tapRef = rowRef.get(y) ?? null;
      else if (dbl && rowMsg.has(y)) { copyText(rowMsg.get(y)!.trim()); return; }
      press = true; // fall through to the click actions below
    }
  }
  if (!press) return;
  const W = process.stdout.columns || 80;
  if (b >= 64 && b <= 67) {
    const fwd = b === 65 || b === 67;
    if (preview) { swipePage(fwd, b === 64 || b === 65); return; }
    // The rest of a burst that closed the viewer is ignored, not used to scroll.
    if (wheelSwallow && !wheelBurstStart()) return;
    const st = stackHits.find((h) => y >= h.r0 && y <= h.r1 && x >= h.c0 && x <= h.c1);
    if (st && (b === 66 || b === 67)) { const n = st.imgs.length; stackFront.set(st.key, ((stackFront.get(st.key) ?? 0) + (fwd ? 1 : n - 1)) % n); return; }
    if (b === 64) scroll += 3; else if (b === 65) scroll = Math.max(0, scroll - 3);
    return;
  }
  if (b !== 0) return;
  if (preview) {
    const Hh = process.stdout.getWindowSize?.()?.[1] || process.stdout.rows || 24;
    if ((y <= 2 && x <= Math.max(16, W / 3)) || y >= Hh - 3) { preview = null; return; }
    if (preview.imgs.length > 1 && x < W / 3) preview.idx = (preview.idx + preview.imgs.length - 1) % preview.imgs.length;
    else if (preview.imgs.length > 1 && x > (W * 2) / 3) preview.idx = (preview.idx + 1) % preview.imgs.length;
    else preview = null;
    return;
  }
  if (y === 1 && x <= 14) return quit();
  const act = rowActs.find((a) => a.row === y && x >= a.c0 && x <= a.c1);
  // While the sheet is open, a tap anywhere else closes it; a link or photo tapped then still opens.
  if (sheetFor && !act?.sheet) { sheetFor = null; lastFrame = ""; tapRef = null; }
  if (act) { act.fn(); lastFrame = ""; return; }
  if (clickText(x, y)) return;
  const h = hits.find((h) => y >= h.r0 && y <= h.r1 && x >= h.c0 && x <= h.c1);
  if (h) { openPhotos(h.imgs); return; }
  if (tapRef) { sheetFor = tapRef; lastFrame = ""; }
}
// Photos open in the device's own viewer (Quick Look on iPhone, Preview on a Mac): rex open
// copies the file to whichever device is showing this pane.
// Ctrl+O keeps the built-in viewer, which also takes over if the device can't open them.
async function openPhotos(imgs: Img[]) {
  const files = imgs.map((im) => (existsSync(im.src) ? im.src : im.png)).filter((f) => existsSync(f));
  if (!files.length) return;
  flash = "Opening photo…"; flashUntil = Date.now() + 3000;
  // One photo at a time: iOS shows only the last of several files, so the tapped one goes alone.
  const pr = Bun.spawn([REX, "open", files[0]], { stdout: "ignore", stderr: "ignore" });
  if (await pr.exited) { preview = { imgs, idx: 0 }; flash = ""; lastFrame = ""; draw(); }
}
process.on("SIGTERM", bye);
process.on("SIGHUP", bye);
// An error anywhere (drawing, a click, a bad transcript line) must not close the chat:
// log it and carry on with a fresh frame.
let crashes = 0;
function survive(e: any) {
  try {
    mkdirSync(join(HOME, ".local/state/rex-chat"), { recursive: true });
    require("fs").appendFileSync(join(HOME, ".local/state/rex-chat/crash.log"), `${new Date().toISOString()} ${e?.stack || e}\n`);
  } catch {}
  lastFrame = "";
  // A fault that repeats every frame would spin forever; give up cleanly after a burst.
  if (++crashes > 50) bye();
}
setInterval(() => { crashes = 0; }, 10000);
process.on("uncaughtException", survive);
process.on("unhandledRejection", survive);

// Mirror the agent pane's title (the task name Claude sets) so the sidebar entry doesn't change.
let agentTitle = "", titleAt = 0;
function refreshTitle() {
  if (Date.now() - titleAt < (busy() ? 2000 : 8000)) return;
  titleAt = Date.now();
  const pr = Bun.spawn([REX, "block", "call", "-b", target, "title"], { stdout: "pipe", stderr: "ignore" });
  new Response(pr.stdout).text().then((o) => { const t = JSON.parse(o || "{}").title; if (typeof t === "string") agentTitle = t; }).catch(() => {});
}

// Mirror the agent pane's program status (OSC 7501: working, blocked, done...) onto this pane, so Rex
// keeps showing its indicator on the tab and in the session picker while the agent's pane is hidden.
// Only a record that changed is sent again: Rex drops "done" once you've looked, and resending an
// unchanged one would bring the dot back.
let statusAt = 0, statusWorking = false;
const statusSent = new Map<string, string>();
function refreshStatus() {
  if (TEST) return; // a look-only view must not mark the pane it runs in
  if (state.working !== statusWorking) { statusWorking = state.working; statusAt = 0; } // a turn starting or ending shows at once
  if (Date.now() - statusAt < (busy() ? 2000 : 8000)) return;
  statusAt = Date.now();
  const pr = Bun.spawn([REX, "block", "call", "-b", target, "program_status"], { stdout: "pipe", stderr: "ignore" });
  new Response(pr.stdout).text().then((o) => {
    const recs: any[] = JSON.parse(o || "{}").records;
    if (!Array.isArray(recs)) return;
    const b64 = (t: string) => Buffer.from(t, "utf8").toString("base64");
    let out = "";
    const seen = new Set<string>();
    for (const r of recs) {
      if (!/^(idle|working|done|blocked|error)$/.test(String(r.state))) continue;
      const id = typeof r.id === "string" ? r.id : "";
      const pairs = [`state=${r.state}`];
      if (id) pairs.push(`id=${id}`);
      if (typeof r.kind === "string" && /^[a-z]+$/.test(r.kind)) pairs.push(`kind=${r.kind}`);
      if (Number.isInteger(r.progress)) pairs.push(`progress=${r.progress}`);
      const app = String(r.app || r.effective_app || "");
      if (/^[A-Za-z0-9._-]+$/.test(app)) pairs.push(`app=${app}`);
      if (r.title) pairs.push(`title=${b64(String(r.title).slice(0, 200))}`);
      if (r.msg) pairs.push(`msg=${b64(String(r.msg).slice(0, 1500))}`);
      const seq = `\x1b]7501;${pairs.join(":")}\x1b\\`;
      seen.add(id);
      if (statusSent.get(id) !== seq) { statusSent.set(id, seq); out += seq; }
    }
    for (const id of [...statusSent.keys()]) if (!seen.has(id)) { statusSent.delete(id); out += `\x1b]7501;state=clear${id ? `:id=${id}` : ""}\x1b\\`; }
    if (out) process.stdout.write(out);
  }).catch(() => {});
}

let freedAt = 0;
function loop() {
  tick++;
  if (Date.now() - freedAt > 15000) { freedAt = Date.now(); const f = freeIdlePics(); if (f) process.stdout.write(f); }
  refreshTitle();
  refreshStatus();
  try {
    refreshSource();
    if (source) state = source.poll();
    // A turn that failed with an on-screen error is over, whatever the transcript says.
    if (agentError && state.agent === "Antigravity" && state.working) state = { ...state, working: false };
  } catch (e: any) { state.note = String(e?.message || e).slice(0, 80); }
  if (prompt && state.note.startsWith("Waiting for you")) state.note = "";
  pollPrompt();
  if (wasWorking && !state.working) {
    const last = state.msgs[state.msgs.length - 1];
    if (last?.role === "agent") notify(`${state.agent} replied`, prose(last.text).join(" "));
  }
  wasWorking = state.working;
  try { draw(); } catch (e) { survive(e); }
}
takeDraft().catch(() => {});
loop();
setInterval(loop, 400);
