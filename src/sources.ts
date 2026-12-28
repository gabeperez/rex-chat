// Reading each agent's own transcript: Claude Code and Codex JSONL, Antigravity's SQLite of protobuf steps.
import { existsSync, readFileSync, readdirSync, statSync, openSync, readSync, closeSync, mkdirSync } from "fs";
import { join } from "path";
import { StringDecoder } from "string_decoder";
import { Database } from "bun:sqlite";
import { descendants, openFiles, outOf, procStart } from "./rex.ts";
import { addWorkDir, keepTemp, unescapePath } from "./paths.ts";
import { HOME } from "./state.ts";
import { IMAGE_EXT, PATH_RE } from "./text.ts";
import type { Msg, Role, State, Todo, Trail } from "./state.ts";
// Claude Code wraps a pasted block in <pasted_content id="…"> … </pasted_content id="…"> tags in its
// transcript; you typed (and want to copy) only what's inside.
export const unwrapPastes = (t: string) => t.replace(/<\/?pasted_content(?:\s+id="[^"]*")?\s*>\n?/g, "").trim();

// ---------- incremental JSONL reader ----------
export class Jsonl {
  private decoder = new StringDecoder("utf8");
  off = 0; buf = ""; constructor(public path: string) {}
  read(): any[] {
    let size = 0;
    try { size = statSync(this.path).size; } catch { return []; }
    if (size < this.off) { this.off = 0; this.buf = ""; this.decoder = new StringDecoder("utf8"); }
    if (size === this.off) return [];
    const fd = openSync(this.path, "r");
    const b = Buffer.alloc(size - this.off);
    let count: number;
    try { count = readSync(fd, b, 0, b.length, this.off); }
    finally { closeSync(fd); }
    this.off += count;
    this.buf += this.decoder.write(b.subarray(0, count));
    const lines = this.buf.split("\n"); this.buf = lines.pop() || "";
    const out: any[] = [];
    for (const l of lines) { if (!l.trim()) continue; try { out.push(JSON.parse(l)); } catch {} }
    return out;
  }
}
// Each piece of agent text is its own message, so several replies in one turn show as several bubbles.
// `at` is when the message was written (ms).
// Every message of yours ever read, rewound ones included: Claude's rewind picker still lists those.
export const everMine = new Set<string>();
// A helper's report without the notes Claude Code adds around it for the agent.
export function cleanResult(t: string): string {
  return t.replace(/<tools-used-before-summary>[\s\S]*?<\/tools-used-before-summary>/g, "").replace(/\[Harness note[^\]]*\]/g, "").replace(/\n{3,}/g, "\n\n").trim();
}
export function pushMsg(msgs: Msg[], role: Role, text: string, at?: number): Msg | null {
  text = text.trim(); if (!text) return null;
  if (role === "user") everMine.add(text.replace(/\s+/g, " "));
  const m: Msg = { role, text, parts: [text], at };
  msgs.push(m);
  return m;
}
// A reply's own work: the turn's trail since the reply before it, ending with this reply's text.
export function ownTrail(trail: Trail): Trail {
  const k = trail.slice(0, -1).map((e) => e.k).lastIndexOf("note");
  return trail.slice(k + 1);
}
// The turn's work after its latest reply, still in progress or left without a reply.
export function tailTrail(trail: Trail | undefined): Trail {
  if (!trail) return [];
  return trail.slice(trail.map((e) => e.k).lastIndexOf("note") + 1);
}

// ---------- what the agent did ----------
export const base = (p: string) => {
  const name = String(p || "").split("/").filter(Boolean).pop() || String(p || "");
  return String(p || "").startsWith(MEDIA + "/") ? copyName(p, name) : name;
};
// A file sent from the chat goes to the agent as a copy with a safe name ("1f3a…-notes__1_.md");
// steps that touch it show the name it was sent as, kept beside the copy.
const sentNames = new Map<string, string>();
function copyName(path: string, name: string): string {
  if (!sentNames.has(path)) {
    let n = ""; try { n = readFileSync(path + ".name", "utf8").trim(); } catch {}
    sentNames.set(path, n || name.replace(/^[0-9a-f]{6,16}-/, ""));
  }
  return sentNames.get(path)!;
}
export const short = (t: string, n = 60) => { t = String(t || "").replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };
// One plain-English line per tool call, starting with a verb the summary can count.
export const lineCount = (t: any) => (typeof t === "string" && t ? t.split("\n").length : 0);
export function stepLine(name: string, a: any = {}): string {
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
    case "TodoWrite": case "TaskCreate": case "TaskUpdate": case "update_steps": return "Updated the to-do list";
    case "ExitPlanMode": return "Proposed a plan";
    case "spawn_agent": return `Started a helper: ${short(String(a.task_name || "a task").replace(/[_-]+/g, " "), 40)}`;
    case "wait_agent": return "Waited for a helper";
    case "invoke_subagent": return `Started a helper: ${short(a.Role || a.TaskName || a.Description || a.Name || a.Prompt || "a task", 40)}`;
    case "define_subagent": return `Defined helper ${short(a.Name || "subagent", 40)}`;
    case "manage_subagents": return `Managed helpers (${a.Action || "list"})`;
    case "send_message": return "Messaged a helper";
    case "manage_task": return `Managed background task (${a.Action || "status"})`;
    case "schedule": return a.CronExpression ? `Scheduled cron (${a.CronExpression})` : `Set a timer (${a.DurationSeconds || 0}s)`;
    case "run_workflow": return `Ran workflow: ${short(a.Description || a.ScriptPath || "script", 50)}`;
    case "swarm": return `Swarm: ${a.action || "update"}${a.name ? " " + a.name : ""}`;
    case "AskUserQuestion": case "ask_question": case "request_user_input": case "request_user_input_async": return "Asked you a question";
    // Antigravity's tools.
    case "run_command": return a.toolSummary ? `Ran: ${short(a.toolSummary, 70)}` : `Ran ${short(a.CommandLine || "")}`;
    case "read_file": case "view_file": return `Read ${base(a.Path || a.AbsolutePath || "")}`;
    case "write_file": return `Created ${base(a.Path || "")}` + (typeof a.Content === "string" ? ` (+${lineCount(a.Content)})` : "");
    case "edit_file": {
      if (Array.isArray(a.Edits) && a.Edits.length) return `Edited ${base(a.Path || "")} (+${a.Edits.reduce((n: number, x: any) => n + lineCount(x.Replacement), 0)} −${a.Edits.reduce((n: number, x: any) => n + lineCount(x.Target), 0)})`;
      return `Edited ${base(a.Path || "")}` + (typeof a.Replacement === "string" ? ` (+${lineCount(a.Replacement)} −${lineCount(a.Target)})` : "");
    }
    case "search_web": return `Searched the web for ${short(a.query || "", 40)}`;
    case "grep_search": case "find_by_name": return `Searched ${short(a.Query || a.Pattern || "", 40)}`;
    case "call_mcp_tool": return `Used ${String(a.ToolName || "a tool").replace(/_/g, " ")}`;
    case "list_resources": case "read_resource": return `Read ${short(a.Uri || a.ServerName || "MCP resource", 40)}`;
    // Newer Codex runs its tools from a short script: tools.exec_command({cmd: "ls -la"}) and the like.
    case "exec": {
      const src = String(a.input ?? a ?? "");
      const cmds = [...src.matchAll(/tools\.exec_command\(\s*\{[^}]*?\bcmd\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`)/g)].map((m) => { try { return m[1].startsWith('"') ? JSON.parse(m[1]) : m[1].slice(1, -1); } catch { return m[1].slice(1, -1); } });
      if (cmds.length) return `Ran ${short(cmds.join(" · "))}`;
      if (/tools\.apply_patch/.test(src)) return stepLine("apply_patch", src);
      const t = src.match(/tools\.(\w+)\(/);
      return t ? stepLine(t[1], {}) : "Ran a script";
    }
    case "apply_patch": {
      const files = [...String(a.input || a.patch || a || "").matchAll(/\*\*\* (?:Update|Add) File: (.+)/g)].map((m) => base(m[1]));
      return files.length ? `Edited ${files.join(", ")}` : "Edited files";
    }
  }
  return name.startsWith("mcp__") ? `Used ${n.replace(/_/g, " ")}` : `Used ${name}`;
}
// Cached per list and length: a turn's step list only ever grows.
export const summaries = new WeakMap<string[], [number, string]>();
export function stepSummary(steps: string[]): string {
  const c = summaries.get(steps);
  if (c && c[0] === steps.length) return c[1];
  const v = stepSummaryOf(steps); summaries.set(steps, [steps.length, v]); return v;
}
export function stepSummaryOf(steps: string[]): string {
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
export const MEDIA = join(HOME, ".cache", "rex-chat", "media");
// Original path -> cached copy, for photos recovered from a transcript.
export const recovered = new Map<string, string>();
export function keepCopy(path: string): string {
  try {
    const st = statSync(path);
    const ext = (path.match(/\.[A-Za-z0-9]{1,8}$/)?.[0] || "").toLowerCase();
    mkdirSync(MEDIA, { recursive: true });
    const out = join(MEDIA, `${Bun.hash(path + st.size + st.mtimeMs).toString(16)}-${path.split("/").pop()!.replace(/[^\w.-]/g, "_")}`);
    if (!existsSync(out)) require("fs").copyFileSync(path, out);
    if (!existsSync(out + ".name")) require("fs").writeFileSync(out + ".name", path.split("/").pop()!);
    return ext ? out : path;
  } catch { return path; }
}
export function saveB64(data: string, mediaType: string): string {
  const ext = mediaType.includes("png") ? ".png" : mediaType.includes("gif") ? ".gif" : mediaType.includes("webp") ? ".webp" : ".jpg";
  mkdirSync(MEDIA, { recursive: true });
  const out = join(MEDIA, `${Bun.hash(data).toString(16)}${ext}`);
  if (!existsSync(out)) require("fs").writeFileSync(out, Buffer.from(data, "base64"));
  return out;
}

// What you sent Claude as content blocks. Pictures arrive as data: they're saved, and the
// "[Image #N]" markers point at the saved files so they render as photos.
export function userBlocks(c: any[]): string {
  let t = unwrapPastes(c.filter((x: any) => x.type === "text").map((x: any) => x.text).join("\n"));
  const pics = c.filter((x: any) => x.type === "image" && x.source?.data).map((x: any) => saveB64(x.source.data, x.source.media_type || ""));
  if (!pics.length) return t;
  // A picture sent by path is in the text already; its data stands in once that file is gone.
  const named = (t.match(PATH_RE) || []).map(unescapePath).filter((p) => IMAGE_EXT.test(p));
  let k = 0;
  t = t.replace(/\[Image #\d+\]/g, (m) => (k < pics.length ? pics[k++] + " " : m));
  const rest = pics.slice(k);
  for (const p of named) { const d = rest.shift(); if (d && !recovered.has(p)) recovered.set(p, d); }
  return rest.length ? rest.join(" ") + " " + t : t;
}

export class ClaudeSource {
  name = "Claude"; file: Jsonl | null = null; sid = ""; msgs: Msg[] = []; lastPrompt: number | null = null; steps = 0;
  reads = new Map<string, string>(); // tool_use id -> file Claude opened with Read
  helpers = new Map<string, Msg>(); // a helper's tool_use id, or its agent id once launched, -> its card
  turn: string[] = []; // steps since your last message, shared by that turn's replies
  stepAt = new Map<string, { turn: string[]; i: number; tr: { k: "step"; s: string } }>(); // each tool call's step, to relabel it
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
      addWorkDir(e.cwd);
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
      // A built-in command you ran (/context, /cost, /model...) and what it printed, kept as system lines.
      if (e.type === "system" && e.subtype === "local_command" && typeof e.content === "string") {
        const cmd = e.content.match(/<command-name>([^<]+)<\/command-name>/);
        const args = e.content.match(/<command-args>([^<]*)<\/command-args>/)?.[1].trim();
        const out = e.content.match(/<local-command-std(?:out|err)>([\s\S]*?)<\/local-command-std(?:out|err)>/)?.[1].replace(/\x1b\[[0-9;]*m/g, "").replace(/\s+$/, "");
        if (cmd) { pushMsg(this.msgs, "user", cmd[1] + (args ? " " + args : ""), at); this.mark(e); }
        else if (out?.trim()) pushMsg(this.msgs, "agent", out.includes("\n") ? "```\n" + out.replace(/^\n+/, "") + "\n```" : out.trim(), at);
        continue;
      }
      if (e.type === "system" && e.subtype === "compact_boundary") { pushMsg(this.msgs, "event", e.compactMetadata?.trigger === "manual" ? "Conversation compacted" : "Conversation compacted automatically", at); continue; }
      if (e.type === "assistant") { if (e.message?.model && !/synthetic/.test(e.message.model)) this.model = e.message.model; if (e.effort) this.effort = e.effort; }
      if (e.isCompactSummary || e.isVisibleInTranscriptOnly) continue; // Claude's own summary after compacting, not something you typed
      // A message you sent while Claude was working joins the running turn as a queued_command.
      if (e.type === "attachment" && e.attachment?.type === "queued_command" && typeof e.attachment.prompt === "string" && (e.attachment.prompt.includes("<task-notification>") || e.attachment.prompt.includes("<agent-message from="))) { this.notice(e.attachment.prompt); continue; }
      if (e.type === "attachment" && e.attachment?.type === "queued_command" && e.attachment.origin?.kind === "human" && (typeof e.attachment.prompt === "string" || Array.isArray(e.attachment.prompt))) {
        // With pictures in it, the message is a list of blocks.
        const qt = (Array.isArray(e.attachment.prompt) ? userBlocks(e.attachment.prompt) : unwrapPastes(e.attachment.prompt)).trim();
        if (qt && !qt.startsWith("<")) { pushMsg(this.msgs, "user", qt, e.attachment.timestamp ? Date.parse(e.attachment.timestamp) : at); this.turn = []; this.trail = []; }
        continue;
      }
      // A helper's report can also come as a hidden message.
      if (e.type === "user" && e.isMeta && typeof c === "string" && c.includes("<agent-message from=")) { this.notice(c); continue; }
      if (e.type === "user" && !e.isMeta) {
        if (typeof c === "string" && (c.includes("<task-notification>") || c.includes("<agent-message from="))) this.notice(c);
        else if (typeof c === "string") {
          const cmd = c.match(/<command-name>([^<]+)<\/command-name>/);
          const ct = unwrapPastes(c);
          // A "!" shell command you ran, and what it printed.
          const bash = c.match(/^<bash-input>([\s\S]*)<\/bash-input>\s*$/);
          const bout = c.match(/^<bash-stdout>([\s\S]*?)<\/bash-stdout>\s*<bash-stderr>([\s\S]*?)<\/bash-stderr>\s*$/);
          if (bash) { pushMsg(this.msgs, "user", "!" + bash[1], at); this.mark(e); }
          else if (bout) {
            const out = [bout[1], bout[2]].map((x) => x.replace(/\x1b\[[0-9;]*m/g, "").replace(/^\n+|\s+$/g, "")).filter(Boolean).join("\n");
            pushMsg(this.msgs, "agent", out ? "```\n" + out + "\n```" : "(no output)", at);
          }
          else if (cmd) { pushMsg(this.msgs, "user", cmd[1], at); this.mark(e); }
          else if (!ct.startsWith("<")) { pushMsg(this.msgs, "user", ct, at); this.mark(e); }
        } else if (Array.isArray(c)) {
          // Photos Claude opened: their data is in the tool result, so a deleted upload can be rebuilt.
          // A new task's number comes back in its tool result ("Task #3 created").
          // A helper's result, or, for one running in the background, its id (its finish comes later).
          // A step you turned down at its permission prompt didn't happen: say so instead of "Ran".
          for (const x of c) if (x.type === "tool_result" && x.is_error && this.stepAt.has(x.tool_use_id)) {
            const txt = typeof x.content === "string" ? x.content : Array.isArray(x.content) ? x.content.map((y: any) => y.text || "").join(" ") : "";
            if (!/^The user doesn't want to proceed/.test(txt)) continue;
            const st = this.stepAt.get(x.tool_use_id)!, was = st.turn[st.i];
            const now = was.replace(/^Ran:? /, "Not run: ").replace(/^(Edited|Created) /, "Not changed: ").replace(/ \(\+\d+(?: −\d+)?\)$/, "");
            st.turn[st.i] = st.tr.s = now === was ? "Declined: " + was : now;
          }
          for (const x of c) if (x.type === "tool_result" && this.helpers.has(x.tool_use_id)) {
            const txt = typeof x.content === "string" ? x.content : Array.isArray(x.content) ? x.content.map((y: any) => y.text || "").join("\n") : "";
            const h = this.helpers.get(x.tool_use_id)!;
            const id = txt.match(/^Async agent launched[\s\S]*?agentId: (\w+)/);
            if (id) this.helpers.set(id[1], h);
            else if (h.helper) { h.helper.status = x.is_error ? "failed" : "done"; h.helper.result = cleanResult(txt); }
          }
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
          if (c.some((x: any) => x.type === "text" || x.type === "image")) {
            const t = userBlocks(c);
            if (!t.startsWith("<")) { pushMsg(this.msgs, "user", t, at); this.mark(e); }
          }
        }
      } else if (e.type === "assistant" && Array.isArray(c)) {
        for (const x of c) {
          if (x.type === "text") { if (x.text?.trim()) this.trail.push({ k: "note", s: x.text.trim() }); const l = pushMsg(this.msgs, "agent", x.text, at); if (l) { l.steps = this.turn; l.trail = ownTrail(this.trail); } }
          else if (x.type === "thinking") { if (x.thinking?.trim()) this.trail.push({ k: "think", s: x.thinking.trim() }); }
          else if (x.type === "tool_use") { this.steps++; this.turn.push(stepLine(x.name, x.input)); const tr = { k: "step" as const, s: this.turn[this.turn.length - 1] }; this.trail.push(tr); this.stepAt.set(x.id, { turn: this.turn, i: this.turn.length - 1, tr }); const l = this.msgs[this.msgs.length - 1]; if (l?.role === "agent" && !l.steps) l.steps = this.turn; if (x.name === "Read" && x.input?.file_path) this.reads.set(x.id, x.input.file_path); this.tool(x, at); }
        }
      }
    }
    const st = String(meta.status || "");
    const working = st === "busy";
    // Other statuses (e.g. a background shell) aren't problems; only surface waiting-for-you states.
    const note = /wait|permission|input|approv/i.test(st) ? "Waiting for you · Esc to answer in the terminal" : "";
    return { agent: this.name, msgs: this.msgs, working, since: this.lastPrompt, steps: this.steps, note, trail: this.trail, todos: this.todos, model: prettyModel(this.model), effort: this.effort };
  }
  // A background helper finished (or failed, or was stopped). Notices for background shells are left out.
  notice(t: string) {
    // A helper's report can come on its own, as a message from the helper: the lines after "The
    // report follows:", indented by two spaces.
    const back = t.match(/<agent-message from="([^"]+)">([\s\S]*?)<\/agent-message>/);
    if (back) {
      const h = this.helpers.get(back[1]);
      const body = back[2].split(/The report follows:\n/)[1] ?? back[2];
      if (h?.helper) { h.helper.result = cleanResult(body.replace(/^  /gm, "")); if (h.helper.status === "working") h.helper.status = "done"; }
    }
    if (!t.includes("<task-notification>")) return;
    const tag = (k: string) => t.match(new RegExp(`<${k}>([\\s\\S]*?)</${k}>`))?.[1]?.trim() || "";
    const h = this.helpers.get(tag("tool-use-id")) || this.helpers.get(tag("task-id"));
    if (!h?.helper) return;
    const st = tag("status");
    h.helper.status = st === "completed" ? "done" : st === "killed" ? "stopped" : st === "failed" ? "failed" : h.helper.status;
    const r = tag("result");
    // When the report came as a message, the notice only says so; the card keeps the report.
    if (r && !/^This agent's report was delivered to you as a message/.test(r)) h.helper.result = cleanResult(r);
  }
  tool(x: any, at?: number) {
    const a = x.input || {};
    // A helper (subagent) gets a card in the thread where it started, kept up to date as it runs.
    if ((x.name === "Agent" || x.name === "Task") && x.id) {
      const m = pushMsg(this.msgs, "event", a.description || "a task", at);
      if (m) { m.helper = { desc: a.description || short(a.prompt || "a task", 60), bg: !!a.run_in_background, status: "working", result: "" }; this.helpers.set(x.id, m); }
    }
    if (x.name === "TodoWrite" && Array.isArray(a.todos)) this.todos = a.todos.map((t: any, k: number) => ({ id: String(t.id ?? k + 1), text: t.content || t.subject || "", active: t.activeForm, status: t.status || "pending" }));
    else if (x.name === "TaskCreate") { this.todos = [...this.todos, { id: String(this.todos.length + 1), text: a.subject || a.description || "", active: a.activeForm, status: "pending" }]; this.taskIds.set(x.id, this.todos.length - 1); }
    else if (x.name === "TaskUpdate") {
      const t = this.todos.find((t) => t.id === String(a.taskId));
      if (t && a.status === "deleted") this.todos = this.todos.filter((y) => y !== t);
      else if (t) { this.todos = [...this.todos]; Object.assign(t, a.status ? { status: a.status } : {}, a.subject ? { text: a.subject } : {}, a.activeForm ? { active: a.activeForm } : {}); }
    } else if (/^(SendUserFile|SendFile|send_file)$/.test(x.name) && (Array.isArray(a.files) || a.file || a.path)) {
      // Files the agent hands you: shown as their own message, the caption then each file. The
      // file:// prefix marks them as sent, so any kind of file gets a chip, not only documents.
      const files: string[] = (Array.isArray(a.files) ? a.files : [a.file || a.path]).filter((f: any) => typeof f === "string");
      const text = [typeof a.caption === "string" ? a.caption.trim() : "", files.map((f) => "file://" + f.replace(/ /g, "\\ ")).join("\n")].filter(Boolean).join("\n\n");
      // No steps of its own: the reply before it already lists them, including this one.
      if (files.length) { const l = pushMsg(this.msgs, "agent", text, at); if (l) { l.steps = []; l.trail = []; } }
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
export function prettyModel(id: string): string {
  const m = id.match(/claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-|$)/);
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? "." + m[3] : ""}` : id;
}

// "gpt-6-luna" → "GPT-6 Luna", as Codex's menu names it.
export const codexModel = (id: string) => id.replace(/^gpt-/i, "GPT-").replace(/-([a-z])([a-z]*)$/i, (_, a, b) => " " + a.toUpperCase() + b);
// Codex writes a conversation in parts. A part after the first (a rewind starts one, Esc twice) begins
// with only what follows: its first record names the part it continues and how much of that part's
// history it keeps (history_base: thread_id, end_byte_offset). Those earlier records, oldest first.
export function codexHistory(file: string, depth = 0): any[] {
  const base = firstRecord(file)?.payload?.history_base;
  const end = Number(base?.end_byte_offset) || 0;
  const prev = base?.thread_id && end > 0 && depth < 40 ? codexPart(file, String(base.thread_id)) : null;
  if (!prev) return [];
  const out = codexHistory(prev, depth + 1);
  try {
    const fd = openSync(prev, "r"), b = Buffer.alloc(end), n = readSync(fd, b, 0, end, 0); closeSync(fd);
    for (const l of b.subarray(0, n).toString("utf8").split("\n")) { if (!l.trim()) continue; try { out.push(JSON.parse(l)); } catch {} }
  } catch {}
  return out;
}
// A transcript's first line, read only as far as its end (Codex's runs to tens of kilobytes).
function firstRecord(file: string): any {
  try {
    const fd = openSync(file, "r"), parts: Buffer[] = [];
    try {
      for (let off = 0; off < 8 << 20;) {
        const b = Buffer.alloc(65536), n = readSync(fd, b, 0, b.length, off);
        if (!n) break;
        const k = b.subarray(0, n).indexOf(10);
        if (k >= 0) { parts.push(b.subarray(0, k)); break; }
        parts.push(b.subarray(0, n)); off += n;
      }
    } finally { closeSync(fd); }
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch { return null; }
}
// The file of a conversation part: "rollout-<time>-<id>.jsonl" for the first, "…_<id>.jsonl" after.
// Usually beside the later part; one that ran past midnight has parts in earlier days' folders.
function codexPart(near: string, id: string): string | null {
  const named = (n: string) => n.endsWith(`-${id}.jsonl`) || n.endsWith(`_${id}.jsonl`);
  const dir = near.slice(0, near.lastIndexOf("/"));
  try { const f = readdirSync(dir).find(named); if (f) return join(dir, f); } catch {}
  const root = join(HOME, ".codex/sessions"), days: string[] = [];
  const ls = (d: string) => { try { return readdirSync(d).sort().reverse(); } catch { return []; } };
  for (const y of ls(root)) for (const m of ls(join(root, y))) for (const d of ls(join(root, y, m))) if (days.length < 60) days.push(join(root, y, m, d));
  for (const d of days) { const f = ls(d).find(named); if (f) return join(d, f); }
  return null;
}
// ---------- Codex ----------
export class CodexSource {
  name = "Codex"; file: Jsonl | null = null; msgs: Msg[] = []; working = false; since: number | null = null; steps = 0; lastFind = 0; turn: string[] = []; trail: Trail = []; model = ""; effort = "";
  helpers = new Map<string, Msg>(); // a helper's task path (/root/name) -> its card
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
      if (p && p !== this.file?.path) {
        this.file = new Jsonl(p); this.msgs = []; this.steps = 0; this.working = false; this.turn = []; this.trail = []; this.helpers.clear();
        // A later part of the conversation starts with only what came after the earlier parts.
        for (const e of codexHistory(p)) this.apply(e);
        this.working = false;
      }
    }
    for (const e of this.file?.read() || []) this.apply(e);
    return { agent: this.name, msgs: this.msgs, working: this.working, since: this.since, steps: this.steps, note: this.file ? "" : "looking for the Codex transcript…", trail: this.trail, model: codexModel(this.model), effort: this.effort };
  }
  apply(e: any) {
    {
      const p = e.payload || {};
      // Each turn notes the model and effort it ran with.
      if (e.type === "turn_context") { if (p.model) this.model = String(p.model); if (p.effort || p.reasoning_effort) this.effort = String(p.effort || p.reasoning_effort); }
      const ts = e.timestamp ? Date.parse(e.timestamp) : Date.now();
      if (e.type === "event_msg" && p.type === "task_started") { this.working = true; this.since = ts; this.steps = 0; }
      else if (e.type === "event_msg" && (p.type === "task_complete" || p.type === "turn_aborted")) this.working = false;
      else if (e.type === "response_item" && p.type === "message") {
        const t = (p.content || []).filter((x: any) => /text/.test(x.type)).map((x: any) => x.text).join("\n");
        // A message sent while Codex works joins the running turn, so its steps so far stay with it.
        // A "!" shell command you ran: its command and what it printed come back as one record.
        const sh = p.role === "user" && t.match(/^\s*<user_shell_command>\s*<command>\s*([\s\S]*?)\s*<\/command>[\s\S]*?(?:Output:\n([\s\S]*?))?\s*<\/result>/);
        if (sh) {
          pushMsg(this.msgs, "user", "!" + sh[1], ts);
          const out = (sh[2] || "").replace(/\x1b\[[0-9;]*m/g, "").replace(/^\n+|\s+$/g, "");
          pushMsg(this.msgs, "agent", out ? "```\n" + out + "\n```" : "(no output)", ts);
        } else if (p.role === "user" && !t.trimStart().startsWith("<") && !t.startsWith("# AGENTS.md")) { pushMsg(this.msgs, "user", t, ts); if (!this.working) { this.turn = []; this.trail = []; } }
        else if (p.role === "assistant") { if (t.trim()) this.trail.push({ k: "note", s: t.trim() }); const l = pushMsg(this.msgs, "agent", t, ts); if (l) { l.steps = this.turn; l.trail = ownTrail(this.trail); } }
      } else if (e.type === "response_item" && p.type === "agent_message") {
        // A helper's report: "Message Type: FINAL_ANSWER … Payload:\n<report>".
        const h = this.helpers.get(String(p.author || ""));
        const t = (p.content || []).map((x: any) => x.text || "").join("\n");
        if (h?.helper) {
          const body = t.split(/\nPayload:\n/)[1] ?? t;
          h.helper.result = cleanResult(body.trim());
          h.helper.status = /Message Type:\s*(ERROR|FAILED)/i.test(t) ? "failed" : /FINAL_ANSWER|Message Type:\s*(DONE|COMPLETE)/i.test(t) ? "done" : h.helper.status;
        }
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
        // A helper (spawn_agent) gets a card; its report comes later as a message from it.
        if (p.name === "spawn_agent" && a.task_name) {
          const m = pushMsg(this.msgs, "event", String(a.task_name), ts);
          if (m) { m.helper = { desc: String(a.task_name).replace(/[_-]+/g, " "), bg: false, status: "working", result: "" }; this.helpers.set("/root/" + a.task_name, m); }
        }
        // Codex's asynchronous question ends the turn and waits for a typed answer; its options are
        // only in the call, so they're shown here.
        if (/^request_user_input/.test(p.name || "") && Array.isArray(a.questions)) {
          const q = a.questions.map((x: any) => [x.title || x.question || "", ...(Array.isArray(x.options) ? x.options.map((o: any, k: number) => `${k + 1}. ${typeof o === "string" ? o : o.label || o.title || ""}`) : [])].filter(Boolean).join("\n")).join("\n\n");
          // It counts as a reply in the trail, so the next reply doesn't list the question again.
          if (q) { this.trail.push({ k: "note", s: q }); const l = pushMsg(this.msgs, "agent", q, ts); if (l) { l.steps = this.turn; l.trail = ownTrail(this.trail); } }
        }
      }
    }
  }
}

// ---------- Antigravity (SQLite of protobuf steps) ----------
export function varint(b: Uint8Array, i: number): [number, number] {
  let r = 0, m = 1;
  // A record cut off mid-number must end the read, not spin forever.
  for (;;) { if (i >= b.length || m > 2 ** 63) throw new Error("bad varint"); const c = b[i++]; r += (c & 0x7f) * m; m *= 128; if (c < 0x80) return [r, i]; }
}
// Top-level fields of a protobuf message: field -> list of raw values.
export function pb(b: Uint8Array): Map<number, (number | Uint8Array)[]> {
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
export function pbGet(b: Uint8Array, ...path: number[]): Uint8Array | number | undefined {
  let cur: any = b;
  for (const f of path) { if (!(cur instanceof Uint8Array)) return; cur = pb(cur).get(f)?.[0]; }
  return cur;
}
export const dec = new TextDecoder();
// SQLite WAL writes update the -wal file while the main .db mtime stays unchanged until checkpoint.
function dbMtime(p: string): number {
  let m = 0;
  try { m = statSync(p).mtimeMs; } catch {}
  try { m = Math.max(m, statSync(p + "-wal").mtimeMs); } catch {}
  return m;
}
function saveMediaBytes(bytes: Uint8Array, mime: string): string {
  const ext = mime.includes("png") ? ".png" : mime.includes("gif") ? ".gif" : mime.includes("webp") ? ".webp" : mime.includes("pdf") ? ".pdf" : ".jpg";
  mkdirSync(MEDIA, { recursive: true });
  const out = join(MEDIA, `${Bun.hash(bytes).toString(16)}${ext}`);
  if (!existsSync(out)) require("fs").writeFileSync(out, bytes);
  return out;
}
// Extract uploaded media paths from an Antigravity user input step (f19 field 9: mime 1, bytes 2, path 5).
function agyUserMedia(f19: Map<number, (number | Uint8Array)[]>): string[] {
  const out: string[] = [];
  for (const raw of f19.get(9) || []) {
    if (!(raw instanceof Uint8Array)) continue;
    const mf = pb(raw);
    const p = mf.get(5)?.[0], mime = mf.get(1)?.[0], bytes = mf.get(2)?.[0];
    const path = p instanceof Uint8Array ? dec.decode(p).trim() : "";
    if (path && existsSync(path)) { out.push(path); continue; }
    if (bytes instanceof Uint8Array && bytes.length) {
      const m = mime instanceof Uint8Array ? dec.decode(mime) : "image/jpeg";
      try { out.push(saveMediaBytes(bytes, m)); } catch {}
    }
  }
  return out;
}
// Resolve an Antigravity process's conversation DB from its open files.
// Antigravity closes idle .db handles but keeps presence/<uuid>.lock (and brain/<uuid>) open,
// so matching presence locks first uniquely identifies each session even when multiple agy panes run.
export function agyDbFromOpenFiles(paths: string[], convDir = join(HOME, ".gemini/antigravity-cli/conversations")): string | null {
  const pick = (cands: string[]) => {
    const existing = [...new Set(cands)].filter((p) => existsSync(p));
    return existing.length ? existing.sort((a, b) => dbMtime(b) - dbMtime(a))[0] : null;
  };
  const fromLock: string[] = [], fromDb: string[] = [], fromBrain: string[] = [];
  for (const p of paths) {
    const lm = p.match(/antigravity-cli\/presence\/([^/]+)\.lock$/);
    if (lm) { fromLock.push(join(convDir, `${lm[1]}.db`)); continue; }
    if (/antigravity-cli\/conversations\/[^/]+\.db$/.test(p)) { fromDb.push(p); continue; }
    const bm = p.match(/antigravity-cli\/brain\/([^/]+)(?:\/|$)/);
    if (bm) fromBrain.push(join(convDir, `${bm[1]}.db`));
  }
  return pick(fromLock) ?? pick(fromDb) ?? pick(fromBrain);
}
// Pick this process's new conversation: created after it started, open in no other process.
// Two or more candidates are ambiguous, so pick none and wait for the process to open its own.
export function agyPickNewConversation(dbs: { p: string; born: number }[], started: number, taken: Set<string>): string | null {
  const id = (p: string) => p.split("/").pop()!.replace(/\.db$/, "");
  const cands = dbs.filter((d) => d.born >= started - 2000 && !taken.has(id(d.p)));
  return cands.length === 1 ? cands[0].p : null;
}
export class AgySource {
  name = "Antigravity"; db: Database | null = null; dbPath = ""; lastFind = 0; sig = ""; cached: State | null = null;
  // Incremental state up to committedIdx (all rows with idx < committedIdx are immutable/done).
  committedIdx = 0; committedCount = 0;
  msgs: Msg[] = []; since: number | null = null; steps = 0; turn: string[] = []; trail: Trail = [];
  todos: Todo[] = []; helpers = new Map<string, Msg>(); ours = false;
  constructor(public pid: number) {}
  finding = false; found: string | null = null; cwd = "";
  close() {
    try { this.db?.close(); } catch {}
    this.db = null;
  }
  private reset() {
    this.committedIdx = 0; this.committedCount = 0;
    this.msgs = []; this.since = null; this.steps = 0; this.turn = []; this.trail = [];
    this.todos = []; this.helpers.clear(); this.ours = false; this.sig = "";
  }
  async find(): Promise<string | null> {
    const pids = await descendants(this.pid);
    if (!this.cwd) { this.cwd = (await outOf(["lsof", "-a", "-d", "cwd", "-Fn", "-p", String(this.pid)])).match(/^n(\/.*)$/m)?.[1] || ""; addWorkDir(this.cwd); }
    const open = await openFiles(pids, /antigravity-cli\/(?:presence\/[^/]+\.lock|conversations\/[^/]+\.db|brain\/[^/]+(?:\/|$))/);
    const hit = agyDbFromOpenFiles(open);
    if (hit) return hit;
    // Before this process opens its own conversation, only a conversation created after it started,
    // and open in no other process, may be its own. Never pick one by mtime alone: another
    // Antigravity session (or the IDE) can be writing to an older conversation at that moment.
    const root = join(HOME, ".gemini/antigravity-cli");
    const dir = join(root, "conversations");
    try {
      const dbs = readdirSync(dir).filter((n) => n.endsWith(".db")).map((n) => {
        const p = join(dir, n);
        let born = 0;
        try { born = statSync(p).birthtimeMs; } catch {}
        return { p, born };
      });
      const started = await procStart(this.pid);
      if (!started || !dbs.some((d) => d.born >= started - 2000)) return null;
      const mine = new Set(pids.map(String));
      const taken = new Set<string>();
      for (const sub of ["presence", "brain", "conversations"]) {
        let pid = "";
        for (const l of (await outOf(["lsof", "-Fpn", "+d", join(root, sub)])).split("\n")) {
          if (l.startsWith("p")) { pid = l.slice(1); continue; }
          if (!l.startsWith("n") || mine.has(pid)) continue;
          const id = l.match(/antigravity-cli\/(?:presence|brain|conversations)\/([0-9a-f-]{36})/)?.[1];
          if (id) taken.add(id);
        }
      }
      return agyPickNewConversation(dbs, started, taken);
    } catch { return null; }
  }
  private applyRow(r: any, msgs: Msg[], helpers: Map<string, Msg>, acc: { since: number | null; steps: number; turn: string[]; trail: Trail; todos: Todo[]; ours: boolean }) {
    const b = new Uint8Array(r.step_payload || []);
    const secs = pbGet(b, 5, 1, 1);
    const at = typeof secs === "number" ? secs * 1000 : undefined;
    if (r.step_type === 14) {
      const f19Raw = pbGet(b, 19);
      const f19 = f19Raw instanceof Uint8Array ? pb(f19Raw) : new Map();
      const t = f19.get(2)?.[0];
      const text = t instanceof Uint8Array ? dec.decode(t) : "";
      acc.ours = /^\/(chat|chat-mode|media|strip)$/.test(text.trim());
      if (acc.ours) return;
      keepTemp(text);
      const media = agyUserMedia(f19).filter((p) => !text.includes(p));
      const full = [...media, text].filter(Boolean).join("\n");
      if (full) pushMsg(msgs, "user", full, at);
      acc.since = typeof secs === "number" ? secs * 1000 : Date.now();
      acc.steps = 0; acc.turn = []; acc.trail = [];
      if (acc.todos.length && acc.todos.every((x) => x.status === "completed")) acc.todos = [];
    } else if (r.step_type === 101) {
      // A message to the agent; one from a helper ("Message from ROLE (type)") is its report.
      const txt = dec.decode(b);
      const from = txt.match(/Message from (.+?) \(\w+\)/);
      const h = from && helpers.get(from[1]);
      const body = txt.match(/\] timestamp=\S+ sender=\S+ priority=\S+ content=([^\x00-\x08\x0b-\x1f]*)/);
      if (h?.helper && body) { h.helper.result = cleanResult(body[1].trim()); h.helper.status = "done"; }
    } else if (r.step_type === 15) {
      acc.ours = false;
      // A reply: its thinking (3), what it says (1) and its tool calls (7: name 2, JSON args 3).
      const body = (pbGet(b, 20) as Uint8Array) || new Uint8Array();
      const f = pb(body);
      const think = f.get(3)?.[0];
      if (think instanceof Uint8Array && think.length) acc.trail.push({ k: "think", s: dec.decode(think).trim() });
      const t = f.get(1)?.[0];
      const ni = acc.trail.length;
      if (t instanceof Uint8Array && t.length) acc.trail.push({ k: "note", s: dec.decode(t).trim() });
      for (const c of f.get(7) || []) {
        if (!(c instanceof Uint8Array)) continue;
        const cf = pb(c), n = cf.get(2)?.[0], a = cf.get(3)?.[0];
        const name = n instanceof Uint8Array ? dec.decode(n) : "tool";
        let args: any = {};
        try { if (a instanceof Uint8Array) args = JSON.parse(dec.decode(a)); } catch {}
        const line = stepLine(name, args);
        acc.turn.push(line); acc.trail.push({ k: "step", s: line });
        // Antigravity's checklist tool (update_steps) feeds the live task list.
        if (name === "update_steps" && Array.isArray(args.steps)) {
          acc.todos = args.steps.map((x: any, k: number) => ({
            id: String(k + 1),
            text: String(x.title || ""),
            status: x.status === "done" ? "completed" : x.status === "in_progress" ? "in_progress" : "pending",
          })).filter((x: Todo) => x.text);
        }
        // A helper (invoke_subagent) gets a card; it reports back later in a message step (101).
        if (name === "invoke_subagent") {
          const role = String(args.Role || args.TaskName || "a helper");
          const m = pushMsg(msgs, "event", role, at);
          if (m) { m.helper = { desc: role + (args.Prompt ? ": " + short(String(args.Prompt), 60) : ""), bg: false, status: "working", result: "" }; helpers.set(role, m); }
        }
        acc.steps++;
      }
      const l = t instanceof Uint8Array ? pushMsg(msgs, "agent", dec.decode(t), at) : null;
      if (l) { l.steps = acc.turn; l.trail = ownTrail(acc.trail.slice(0, ni + 1)); }
    }
  }
  poll(): State {
    if (!this.finding && ((!this.db && Date.now() - this.lastFind > 1000) || Date.now() - this.lastFind > 5000)) {
      this.lastFind = Date.now(); this.finding = true;
      this.find().then((f) => { this.found = f; }).catch(() => {}).finally(() => { this.finding = false; });
    }
    {
      const p = this.found;
      if (p && p !== this.dbPath) {
        this.close();
        this.reset();
        // Read-only opens fail on these WAL databases (no -shm to map), so open read-write and only SELECT.
        try { this.db = new Database(p, { readwrite: true }); this.db.exec("PRAGMA busy_timeout = 200;"); this.dbPath = p; } catch { this.db = null; }
      }
    }
    if (!this.db) {
      this.cached = { agent: this.name, msgs: [], working: false, since: null, steps: 0, note: "looking for the Antigravity conversation…", trail: [] };
      return this.cached;
    }
    let meta: any = null;
    try {
      meta = this.db.query("select count(*) n, max(idx) m, (select status||':'||length(step_payload) from steps order by idx desc limit 1) l, (select group_concat(idx||':'||status||':'||length(step_payload)) from steps where status not in (3, 5, 6, 7)) p from steps").get();
    } catch {
      // Transient SQLITE_BUSY while Antigravity writes: keep the last good frame instead of flashing blank.
      if (this.cached) return this.cached;
    }
    const sig = meta ? `${this.dbPath}|${meta.n}|${meta.m}|${meta.l}|${meta.p ?? ""}` : "";
    if (sig && sig === this.sig && this.cached) return this.cached;
    // A rewind or truncated DB resets the incremental cursor.
    if (meta && meta.n < this.committedCount) this.reset();
    let tailRows: any[] = [], last: any = null;
    try {
      // Only fetch user/assistant/helper-message steps from committedIdx onward, skipping huge tool-result (132) blobs.
      tailRows = this.db.query("select idx, step_type, status, step_payload from steps where idx >= ? and step_type in (14, 15, 101) order by idx").all(this.committedIdx);
      last = this.db.query("select idx, step_type, status, step_payload from steps order by idx desc limit 1").get();
    } catch {
      if (this.cached) return this.cached;
    }
    // Commit only known terminal prefix rows (3 = done, 5 = cleared, 6 = cancelled, 7 = error).
    // Streaming replies arrive with status 8 (generating) and must stay uncommitted until terminal.
    const doneCut = tailRows.findIndex((r) => r.status !== 3 && r.status !== 5 && r.status !== 6 && r.status !== 7);
    const toCommit = doneCut < 0 ? tailRows : tailRows.slice(0, doneCut);
    const pendingRows = doneCut < 0 ? [] : tailRows.slice(doneCut);
    const baseAcc = { since: this.since, steps: this.steps, turn: this.turn, trail: this.trail, todos: this.todos, ours: this.ours };
    for (const r of toCommit) {
      this.applyRow(r, this.msgs, this.helpers, baseAcc);
      this.committedIdx = r.idx + 1;
    }
    this.since = baseAcc.since; this.steps = baseAcc.steps; this.turn = baseAcc.turn;
    this.trail = baseAcc.trail; this.todos = baseAcc.todos; this.ours = baseAcc.ours;
    if (meta) this.committedCount = meta.n;

    let msgs = this.msgs, trail = this.trail, todos = this.todos;
    let since = this.since, steps = this.steps, ours = this.ours;
    if (pendingRows.length) {
      msgs = this.msgs.slice();
      const tmpHelpers = new Map(this.helpers);
      const tmpAcc = { since, steps, turn: this.turn.slice(), trail: this.trail.slice(), todos: this.todos.slice(), ours };
      for (const r of pendingRows) this.applyRow(r, msgs, tmpHelpers, tmpAcc);
      since = tmpAcc.since; steps = tmpAcc.steps; trail = tmpAcc.trail; todos = tmpAcc.todos; ours = tmpAcc.ours;
    }
    let working = false;
    if (last) {
      const lb = new Uint8Array(last.step_payload || []);
      const finalReply = last.step_type === 15 && !(pb((pbGet(lb, 20) as Uint8Array) || new Uint8Array()).get(7)?.length);
      // Status 3 is done, 6 is stopped (Ctrl+C), 7 is error; step_type 17 is an error step.
      working = !ours && !((finalReply && last.status === 3) || last.status === 6 || last.status === 7 || (last.step_type === 17 && last.status === 3));
    }
    if (sig) this.sig = sig;
    this.cached = { agent: this.name, msgs, working, since, steps, note: "", trail, ...(todos.length ? { todos } : {}) };
    return this.cached;
  }
}
