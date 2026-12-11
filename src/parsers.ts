import { Data } from "effect";
import { ProtobufReader } from "effect/protobuf";
import { statSync } from "fs";

export type Role = "user" | "agent" | "event";
export type AgentKind = "claude" | "codex" | "agy";
export type ThemePref = "auto" | "light" | "dark";
export type ChatStyle = "plain" | "imessage";
export type TrailEntry = { readonly k: "note" | "step" | "think"; readonly s: string };
export type Msg = { readonly role: Role; text: string; parts?: string[]; at?: number; steps?: string[]; trail?: TrailEntry[] };
export type Todo = { id: string; text: string; active?: string; status: string };
export type Proc = { readonly pid: number; readonly name: string; readonly argv0: string; readonly path: string; readonly script: string; readonly cwd: string };
export type Attach = { readonly kind: "image" | "video" | "file"; readonly name: string; readonly bytes?: number; readonly path?: string };
export type Img = { readonly id: number; readonly src: string; readonly png: string; readonly w: number; readonly h: number; readonly name: string };
export type Prompt = { readonly question: readonly string[]; readonly options: readonly { readonly n: number; readonly label: string; readonly desc: string }[]; readonly cur: number; readonly kind?: "rewind" };
export type Foot = { readonly mode: string; readonly extras: readonly string[]; readonly ctx: string; readonly compacting: boolean };
export type SlashCmd = { readonly name: string; readonly desc: string };
export type Prefs = { readonly theme: ThemePref; readonly style: ChatStyle; readonly showThinking: boolean; readonly welcomed: boolean };
export type AgentState = { readonly agent: string; readonly msgs: readonly Msg[]; readonly working: boolean; readonly since: number | null; readonly steps: number; readonly note: string; readonly trail?: readonly TrailEntry[]; readonly todos?: readonly Todo[]; readonly model?: string; readonly effort?: string };

export type TermEvent = Data.TaggedEnum<{
  readonly Key: { readonly ch: string }; readonly Escape: {}; readonly Newline: {}; readonly Csi: { readonly seq: string };
  readonly ForwardKey: { readonly name: string }; readonly SubmitKey: { readonly name: string }; readonly Paste: { readonly text: string };
  readonly OscBg: { readonly isLight: boolean }; readonly CellSize: { readonly width: number; readonly height: number };
  readonly Focus: { readonly focused: boolean }; readonly Mouse: { readonly button: number; readonly x: number; readonly y: number; readonly press: boolean };
  readonly Resize: { readonly cols: number; readonly rows: number };
}>;
export const TermEvent = Data.taggedEnum<TermEvent>();
export const emptyAgentState: AgentState = { agent: "agent", msgs: [], working: false, since: null, steps: 0, note: "" };
export const emptyFoot: Foot = { mode: "", extras: [], ctx: "", compacting: false };

export const kindOfProc = (p: Proc): AgentKind | null => {
  const s = `${p.argv0} ${p.path} ${p.name} ${p.script}`.toLowerCase();
  return s.includes("claude") ? "claude" : s.includes("codex") ? "codex" : /\bagy\b|antigravity/.test(s) ? "agy" : null;
};
// Each piece of agent text is its own message, so several replies in one turn show as several bubbles.
export const pushMsg = (msgs: Msg[], everMine: Set<string>, role: Role, text: string, at?: number): Msg | null => {
  const t = text.trim(); if (!t) return null;
  if (role === "user") everMine.add(t.replace(/\s+/g, " "));
  const m: Msg = { role, text: t, parts: [t], at };
  msgs.push(m);
  return m;
};
// A reply's own work: the turn's trail since the reply before it, ending with this reply's text.
export const ownTrail = (trail: readonly TrailEntry[]): TrailEntry[] => trail.slice(trail.slice(0, -1).map((e) => e.k).lastIndexOf("note") + 1);
// The turn's work after its latest reply, still in progress or left without a reply.
export const tailTrail = (trail: readonly TrailEntry[] | undefined): TrailEntry[] => trail ? trail.slice(trail.map((e) => e.k).lastIndexOf("note") + 1) : [];

// ---- Steps & formatters ----
const base = (p: string) => String(p || "").split("/").filter(Boolean).pop() || String(p || "");
const lc = (t: unknown) => (typeof t === "string" && t ? t.split("\n").length : 0);
export const short = (t: string, n = 60) => { const s = String(t || "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
const diff = (add: unknown, del?: unknown) => add !== undefined ? ` (+${lc(add)}${del !== undefined ? ` −${lc(del)}` : ""})` : "";
const STEPS: Record<string, (a: Record<string, any>) => string> = {
  Edit: (a) => `Edited ${base(a.file_path)}${diff(a.new_string, a.old_string)}`,
  MultiEdit: (a) => { const e: any[] = Array.isArray(a.edits) ? a.edits : []; return `Edited ${base(a.file_path)}` + (e.length ? ` (+${e.reduce((s, x) => s + lc(x.new_string), 0)} −${e.reduce((s, x) => s + lc(x.old_string), 0)})` : ""); },
  NotebookEdit: (a) => `Edited ${base(a.notebook_path)}`,
  Write: (a) => `Created ${base(a.file_path)}${typeof a.content === "string" ? ` (+${lc(a.content)})` : ""}`,
  Read: (a) => `Read ${base(a.file_path)}`,
  Bash: (a) => a.description ? `Ran: ${short(a.description, 70)}` : `Ran ${short(Array.isArray(a.command) ? a.command.slice(-1)[0] : a.command || a.cmd || "")}`,
  Grep: (a) => `Searched ${short(a.pattern || a.query || "", 40)}`,
  WebSearch: (a) => `Searched the web for ${short(a.query || "", 40)}`,
  WebFetch: (a) => { try { return `Opened ${new URL(a.url).host}`; } catch { return "Opened a web page"; } },
  Task: (a) => `Started a ${a.run_in_background ? "background " : ""}helper: ${short(a.description || a.prompt || "", 40)}`,
  TodoWrite: () => "Updated the to-do list", ExitPlanMode: () => "Proposed a plan", AskUserQuestion: () => "Asked you a question",
  run_command: (a) => a.toolSummary ? `Ran: ${short(a.toolSummary, 70)}` : `Ran ${short(a.CommandLine || "")}`,
  read_file: (a) => `Read ${base(a.Path || a.AbsolutePath || "")}`,
  write_file: (a) => `Created ${base(a.Path || "")}${typeof a.Content === "string" ? ` (+${lc(a.Content)})` : ""}`,
  edit_file: (a) => `Edited ${base(a.Path || "")}${typeof a.Replacement === "string" ? diff(a.Replacement, a.Target) : ""}`,
  grep_search: (a) => `Searched ${short(a.Query || a.Pattern || "", 40)}`,
  call_mcp_tool: (a) => `Used ${String(a.ToolName || "a tool").replace(/_/g, " ")}`,
  apply_patch: (a) => { const f = [...String(a.input || a.patch || a || "").matchAll(/\*\*\* (?:Update|Add) File: (.+)/g)].map((m) => base(m[1])); return f.length ? `Edited ${f.join(", ")}` : "Edited files"; },
};
const ALIAS: Record<string, string> = { shell: "Bash", exec_command: "Bash", local_shell: "Bash", Glob: "Grep", search_web: "WebSearch", Agent: "Task", TaskCreate: "TodoWrite", TaskUpdate: "TodoWrite", view_file: "read_file", find_by_name: "grep_search" };
export const stepLine = (name: string, a: Record<string, any> = {}) => STEPS[ALIAS[name] || name]?.(a) ?? (name.startsWith("mcp__") ? `Used ${name.replace(/^mcp__[^_]+(?:_[^_]+)*?__/, "").replace(/_/g, " ")}` : `Used ${name}`);

const summaries = new WeakMap<readonly string[], readonly [number, string]>();
export const stepSummaryOf = (steps: readonly string[]) => {
  const uniq = (v: string) => new Set(steps.filter((x) => x.startsWith(v)).map((x) => x.slice(v.length + 1).replace(/ \(\+\d+(?: −\d+)?\)$/, ""))).size;
  const cnt = (v: string) => steps.filter((x) => x.startsWith(v)).length;
  const ed = uniq("Edited") + uniq("Created"), ran = cnt("Ran"), rd = uniq("Read"), sr = cnt("Searched") + cnt("Opened"), oth = steps.length - cnt("Edited") - cnt("Created") - ran - cnt("Read") - sr;
  const p = [ed && `edited ${ed} file${ed === 1 ? "" : "s"}`, ran && `ran ${ran} command${ran === 1 ? "" : "s"}`, rd && `read ${rd} file${rd === 1 ? "" : "s"}`, sr && `searched ${sr}×`, oth && `${oth} other step${oth === 1 ? "" : "s"}`].filter(Boolean).join(" · ");
  return p.charAt(0).toUpperCase() + p.slice(1);
};
export const stepSummary = (steps: readonly string[]) => { const c = summaries.get(steps); if (c?.[0] === steps.length) return c[1]; const v = stepSummaryOf(steps); summaries.set(steps, [steps.length, v]); return v; };
export const prettyModel = (id: string) => { const m = id.match(/claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-|$)/); return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? "." + m[3] : ""}` : id; };
export const fmtBytes = (n: number) => n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const stamp = (ms: number, nowMs = Date.now()) => { const d = new Date(ms), hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; return d.toDateString() === new Date(nowMs).toDateString() ? hm : `${MONTHS[d.getMonth()]} ${d.getDate()} ${hm}`; };
export const fmtElapsed = (ms: number) => { const s = Math.max(0, Math.floor(ms / 1000)), m = Math.floor(s / 60), h = Math.floor(m / 60); return h ? `${h}h ${m % 60}m` : m ? `${m}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`; };

// ---- Protobuf (effect/protobuf) ----
export type ProtoValue = number | Uint8Array;
export const parseProtobuf = (bytes: Uint8Array) => {
  const out = new Map<number, ProtoValue[]>(), r = ProtobufReader.make(bytes);
  try {
    while (!r.isDone()) {
      const tag = r.tag(), f = ProtobufReader.fieldNumber(tag), w = ProtobufReader.wireType(tag), s = r.offset;
      const v: ProtoValue | null = w === 0 ? r.uint64Number() : w === 1 ? (r.fixed64(), bytes.subarray(s, r.offset)) : w === 5 ? (r.fixed32(), bytes.subarray(s, r.offset)) : w === 2 ? r.bytesView() : null;
      if (v === null) break;
      (out.get(f) ?? out.set(f, []).get(f)!).push(v);
    }
  } catch {}
  return out;
};
export const pbGet = (b: Uint8Array, ...path: number[]): ProtoValue | undefined => path.reduce<ProtoValue | undefined>((c, f) => c instanceof Uint8Array ? parseProtobuf(c).get(f)?.[0] : undefined, b);

// ---- Attachments ----
export const PATH_RE = /(?:file:\/\/)?(?:~|\/(?:Users|private|tmp|var|Volumes|home))(?:\\ |[^\s\\])+?\.[A-Za-z0-9]{1,8}(?=$|[\s,;:)\]'"])/g;
export const IMAGE_EXT = /\.(png|jpe?g|gif|heic|heif|webp|bmp|tiff?|svg)$/i, VIDEO_EXT = /\.(mov|mp4|m4v|webm|avi|mkv)$/i;
export const ICONS = { image: "🖼", video: "🎬", file: "📄" } as const;
export const stripPath = (p: string) => p.replace(/^['"]|['"]$/g, "").replace(/^file:\/\//, "").replace(/\\ /g, " ");
export const expandHome = (p: string, home: string) => p.replace(/^~/, home);
export const splitAttachments = (text: string, home: string) => {
  const files: Attach[] = [];
  const t = text.replace(/\[Image #\d+\]/g, () => (files.push({ kind: "image", name: "" }), " ")).replace(PATH_RE, (m) => {
    const raw = m.replace(/^file:\/\//, "").replace(/\\ /g, " "), name = raw.split("/").pop() || raw, path = expandHome(raw, home);
    let bytes: number | undefined; try { bytes = statSync(path).size; } catch {}
    files.push({ kind: IMAGE_EXT.test(name) ? "image" : VIDEO_EXT.test(name) ? "video" : "file", name, bytes, path }); return " ";
  });
  return { text: t.replace(/[ \t]{2,}/g, " ").trim(), files };
};
export const attachLabel = (files: readonly Attach[]) => {
  const parts = (["image", "video", "file"] as const).map((k) => { const n = files.filter((f) => f.kind === k).length; return n ? `${n} ${k}${n === 1 ? "" : "s"}` : ""; }).filter(Boolean);
  const sized = files.filter((f) => f.bytes !== undefined);
  return `📎 ${parts.join(", ")}${sized.length ? ` · ${fmtBytes(sized.reduce((t, f) => t + (f.bytes || 0), 0))}` : ""}`;
};

// ---- VT screen scrapers ----
// Screen text from a vt capture: cursor steps become spaces; colours, hyperlinks (OSC 8, as on
// Claude's "Security guide" link) and any other escape sequences go.
export const stripOsc = (vt: string) => vt.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\x1b[P^_X][^\x1b]*\x1b\\/g, "");
export const plainText = (vt: string) => stripOsc(vt.replace(/\r/g, "")).replace(/\x1b\[(\d*)C/g, (_x, n) => " ".repeat(+n || 1)).replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "")
  .replace(/\x1b[()#%][0-9A-Za-z@]/g, "").replace(/\x1b[^\[\]]?/g, "").replace(/\u00a0/g, " ");
// Some screens (Codex's folder trust) draw at the top and pad the pane with rows holding one space,
// which --trim keeps; they'd push the content out of the bottom-anchored windows the readers use.
export const dropPadding = (screen: string) => {
  const rows = screen.split("\n"); let n = rows.length;
  while (n > 0 && !plainText(rows[n - 1]).trim()) n--;
  return rows.slice(0, n).join("\n");
};
const cleanLines = (s: string, tail: number) => s.split("\n").slice(-tail).map((l) => l.replace(/[│┃╭╮╰╯]/g, " ").replace(/\s+$/, ""));
const readQuestion = (lines: string[], from: number, maxLines: number, maxParas: number) => {
  const q: string[] = []; let i = from - 1; while (i >= 0 && !lines[i].trim()) i--;
  for (let p = 0; i >= 0 && q.length < maxLines; i--) {
    const t = lines[i].trim(); if (/^[─━═\-_]{4,}$/.test(t)) break;
    if (!t) { if (++p >= maxParas || !lines[i - 1]?.trim()) break; continue; }
    q.unshift(t.replace(/^[☐☒✔]\s*/, ""));
  }
  return q;
};
const joinCont = (rows: string[], start: number, head: string, stopRe: RegExp) => {
  let e = head; for (let k = start + 1; k < rows.length && rows[k].trim() && !stopRe.test(rows[k].trim()); k++) e += " " + rows[k].trim();
  return e.replace(/\s+/g, " ").trim().slice(0, 400);
};

export const agentDraft = (vt: string) => {
  // A menu on screen hides the input box, and its marked option ("› 1. Review hooks") looks like it.
  const sc = plainText(vt);
  if (parsePrompt(sc) || parseArrowMenu(sc)) return { text: "", lines: 0 };
  const rows = stripOsc(vt.replace(/\r/g, "")).split("\n").slice(-12);
  for (let i = rows.length - 1; i >= 0; i--) {
    const line = rows[i].replace(/^(\x1b\[[0-9;]*m)+/, "");
    // Antigravity: typed text follows a one-cell step; its grey hint ("Accept-edits mode: …") a reset and a space.
    const agy = !/^[❯›]/.test(line) && /^[─━]{4,}$/.test((rows[i - 1] || "").replace(/\x1b\[[0-9;]*m/g, "").trim());
    const m = /^[❯›]\s+\d{1,2}[.)]\s/.test(plainText(line)) ? null : line.match(/^[❯›][\u00a0 ](.*)$/) ?? (agy ? line.match(/^>(.*)$/) : null);
    if (!m) continue;
    const stripped = (agy ? m[1].replace(/^(?:\x1b\[0?m)*(?: |\x1b\[1C)?/, "") : m[1]).replace(/^(\x1b\[0?m)+/, ""); if (/^\x1b\[/.test(stripped) || !stripped.trim()) return { text: "", lines: 0 };
    // The agent wraps a long line onto indented rows, as it does a real newline. A row is a wrap
    // when the next row's first word couldn't have fit after it; a word longer than a row is cut
    // mid-word with no space. Pane width comes from the input box's rule, else the longest row.
    const plain = (r: string) => plainText(r).replace(/\s+$/, ""), cols = (r: string) => [...r].length;
    const all = vt.split("\n").map(plain), rules = all.filter((r) => /^[─━]{4,}$/.test(r.trim())).map((r) => cols(r.trim()));
    const width = rules.length ? Math.max(...rules) : Math.max(0, ...all.map(cols));
    let text = plain(stripped), prev = plain(rows[i]), lines = 1;
    for (let k = i + 1; k < rows.length; k++) {
      const t = plain(rows[k]); if (!t.trim() || /^[─━]{4,}/.test(t.trim())) break;
      const body = t.replace(/^ {2}/, ""), first = body.match(/^\S*/)![0], last = prev.match(/\S*$/)![0];
      text += cols(prev) + 1 + cols(first) <= width ? "\n" + body : cols(prev) >= width && cols(last) + cols(first) > width - 2 ? body : " " + body;
      prev = t; lines++;
    }
    return { text, lines };
  }
  return { text: "", lines: 0 };
};

export const parsePrompt = (screen: string): Prompt | null => {
  const lines = cleanLines(screen, 50), opt = /^\s*([❯›>▶→])?\s*(\d{1,2})[.)]\s+(.*\S)/;
  let last = -1; for (let i = lines.length - 1; i >= Math.max(0, lines.length - 14); i--) if (opt.test(lines[i])) { last = i; break; }
  if (last < 0) return null;
  const opts: { n: number; label: string; desc: string; marked: boolean; at: number }[] = [];
  for (let i = last, gap = 0; i >= 0; i--) {
    const m = lines[i].match(opt);
    if (m) { const n = +m[2]; if (opts.length && n !== opts[0].n - 1) break; opts.unshift({ n, label: m[3].trim(), desc: "", marked: !!m[1], at: i }); gap = 0; if (n === 1) break; }
    else if (++gap > 3) break;
  }
  if (opts.length < 2 || opts[0].n !== 1 || !opts.some((o) => o.marked)) return null;
  opts.forEach((o, k) => { const d: string[] = []; for (let i = o.at + 1; i < (k + 1 < opts.length ? opts[k + 1].at : Math.min(lines.length, o.at + 3)) && /^\s{3,}\S/.test(lines[i]); i++) d.push(lines[i].trim()); o.desc = d.join(" "); });
  return { question: readQuestion(lines, opts[0].at, 5, 1), options: opts.map(({ n, label, desc }) => ({ n, label, desc })), cur: Math.max(0, opts.findIndex((o) => o.marked)) };
};

// Unnumbered menus: Antigravity's hint reads "↑/↓ Navigate · enter Confirm", Claude's (folder trust)
// "enter to confirm · esc to cancel". Claude's sits right under its options, so a distant one is ignored.
export const parseArrowMenu = (screen: string): Prompt | null => {
  const lines = cleanLines(screen, 40);
  let hint = -1, claude = false;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 8); i--) {
    claude = /enter to confirm|esc to cancel/i.test(lines[i]);
    if (claude || (/↑\s*\/?\s*↓/.test(lines[i]) && /enter/i.test(lines[i]))) { hint = i; break; }
  }
  if (hint < 0) return null;
  let end = hint - 1; while (end >= 0 && !lines[end].trim()) end--;
  if (claude && hint - end > 2) return null;
  const opts: { label: string; marked: boolean; at: number }[] = [];
  for (let i = end, ind = -1; i >= 0 && opts.length < 12; i--) {
    const m = lines[i].match(/^(\s*)([>❯›▶])?\s*(\S.*)$/); if (!m || !lines[i].trim() || /^[─━═]{4,}/.test(lines[i].trim())) break;
    const curInd = m[2] ? m[1].length : m[1].length - 2; if (ind >= 0 && curInd !== ind) break;
    ind = curInd; opts.unshift({ label: m[3].trim(), marked: !!m[2], at: i });
  }
  if (opts.length < 2 || opts.filter((o) => o.marked).length !== 1 || /tab Complete/i.test(lines[hint]) || opts.every((o) => o.label.startsWith("/"))) return null;
  return { question: readQuestion(lines, opts[0].at, claude ? 8 : 6, claude ? 3 : 2), options: opts.map((o, k) => ({ n: k + 1, label: o.label, desc: "" })), cur: opts.findIndex((o) => o.marked) };
};

export const parseRewind = (screen: string, everMine: ReadonlySet<string>): Prompt | null => {
  const lines = screen.split("\n").slice(-60).map((l) => l.replace(/\s+$/, "")), end = lines.findLastIndex((l) => /enter to continue/.test(l));
  if (end < 0) return null;
  let start = -1; for (let i = end - 1; i >= Math.max(0, end - 50); i--) if (lines[i].trim() === "Rewind") { start = i; break; }
  if (start < 0) return null;
  const mine = [...everMine], opts: { n: number; label: string; desc: string }[] = []; let cur = 0;
  for (let i = start + 1; i < end; i++) {
    const raw = lines[i], marked = /^\s*❯\s/.test(raw), t = raw.replace(/^\s*❯?\s*/, "").trim(); if (!t) continue;
    if (marked || t === "(current)" || mine.some((u) => { const q = t.replace(/…$/, "").trim(); return q.length >= 2 && u.startsWith(q.slice(0, 40)); })) { if (marked) cur = opts.length; opts.push({ n: opts.length + 1, label: t, desc: "" }); }
    else if (opts.length) opts[opts.length - 1].desc = (opts[opts.length - 1].desc + " " + t).trim();
  }
  return opts.length >= 2 ? { question: ["Rewind", "Go back to before which message?"], options: opts, cur, kind: "rewind" } : null;
};

export const readFoot = (screen: string): Foot => {
  const rows = screen.split("\n").map((r) => r.trim()).filter(Boolean), near = rows.slice(-15).join("\n");
  let mode = "", extras: string[] = [];
  for (const r of rows.slice(-6).reverse()) {
    const m = r.match(/^(?:⏵⏵|⏸|⏵)\s+(.+?)\s+on\b\s*(.*)$/); if (!m && !/^\? for shortcuts/.test(r)) continue;
    mode = m ? m[1].replace(/ mode$/, "") : "default";
    extras = (m ? m[2] : r).split("·").map((x) => x.replace(/\(shift\+tab to cycle\)|\? for shortcuts/g, "").trim().replace(/^[←→↑↓]\s*/, "")).filter((x) => x && !/^esc to|to cycle|to manage|shortcuts|^ctrl\+|^shift\+|^tab to/i.test(x));
    break;
  }
  const ctx = near.match(/Context left until auto-compact:\s*(\d+%)/)?.[1] || near.match(/Context low \((\d+%) remaining\)/)?.[1] || "";
  return { mode, extras, ctx, compacting: /Compacting conversation/.test(near) };
};
export const readAgyFoot = (screen: string) => {
  for (const r of screen.split("\n").map((x) => x.trim()).filter(Boolean).slice(-3).reverse()) {
    const m = r.match(/(?:^|\s{2,})([a-z][\w-]*) · ([^·]+ · \S+)$/);
    if (m) return { foot: { mode: m[1], extras: [] as string[], ctx: "", compacting: false }, model: m[2] };
  }
  return { foot: emptyFoot, model: "" };
};
// Claude's empty-field placeholder (Try "how does <filepath> work?") is an example, not a suggestion.
const CLAUDE_PLACEHOLDER = /^Try "[^"]+"$/;
export const readSuggestion = (vt: string) => {
  for (const r of stripOsc(vt.replace(/\r/g, "")).split("\n").slice(-12).reverse()) {
    const m = r.replace(/^(\x1b\[[0-9;]*m)+/, "").match(/^[❯›][\u00a0 ](.*)$/);
    if (m) return /^\x1b\[/.test(m[1].replace(/^(\x1b\[0?m)+/, "")) ? ((t) => t.length > 1 && !CLAUDE_PLACEHOLDER.test(t) ? t : "")(plainText(m[1]).trim()) : "";
  }
  return "";
};
export const codexError = (screen: string) => {
  const rows = screen.split("\n").slice(-20), i = rows.map((r) => r.trimStart().startsWith("■ ")).lastIndexOf(true);
  if (i < 0) return "";
  const e = joinCont(rows, i, rows[i].trim().slice(2), /^[›❯]/), m = e.match(/"message":"((?:[^"\\]|\\.)*)"/);
  return m ? m[1].replace(/\\"/g, '"') : e;
};
export const agyError = (screen: string) => {
  const rows = screen.split("\n").slice(-30).map((r) => r.trim()), rules = rows.map((r, i) => (/^[─━]{20,}$/.test(r) ? i : -1)).filter((i) => i >= 0);
  const body = rows.slice(0, rules.length >= 2 ? rules[rules.length - 2] : rows.length), w = body.map((r) => r.startsWith("⚠")).lastIndexOf(true);
  return w < 0 || body.map((r) => /^> \S/.test(r)).lastIndexOf(true) > w ? "" : joinCont(body, w, body[w].slice(1).trim(), /^(Error ID|[─━])/);
};

// ---- Terminal input parser ----
const FWD = "\uE000", KEY_END = "\uE001", SUBMIT = "\uE002";
const CSI_K: Record<string, string> = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end", P: "f1", Q: "f2", R: "f3", S: "f4" };
const TLD_K: Record<string, string> = { "2": "insert", "3": "delete", "5": "pageup", "6": "pagedown", "15": "f5", "17": "f6", "18": "f7", "19": "f8", "20": "f9", "21": "f10", "23": "f11", "24": "f12" };
export const keyName = (mods: number, k: string) => [mods & 8 && "super", mods & 4 && "ctrl", mods & 2 && "alt", mods & 1 && "shift", k].filter(Boolean).join("+");
export const csiKey = (seq: string) => { const m = seq.match(/^\x1b\[(\d*)(?:;(\d+))?([~A-Z])$/); if (!m) return ""; const mods = Math.max(0, (+m[2] || 1) - 1) & 15, k = m[3] === "~" ? TLD_K[m[1]] : CSI_K[m[3]]; return !k || (!mods && /^(left|right|home|end|insert|delete)$/.test(k)) ? "" : keyName(mods, k); };
// Any arrow, Home, End or Delete by name, modified or not, for the message field's editing keys.
export const csiName = (seq: string) => { const m = seq.match(/^\x1b\[(\d*)(?:;(\d+))?([~A-Z])$/); if (!m) return ""; const mods = Math.max(0, (+m[2] || 1) - 1) & 15, k = m[3] === "~" ? TLD_K[m[1]] : CSI_K[m[3]]; return k ? keyName(mods, k) : ""; };

const SEQ_RULES: [RegExp, (m: RegExpMatchArray) => TermEvent][] = [
  [/^([\uE000\uE002])([^\uE001]*)\uE001/, (m) => m[1] === SUBMIT ? TermEvent.SubmitKey({ name: m[2] }) : TermEvent.ForwardKey({ name: m[2] })],
  [/^\x1b\[200~([\s\S]*?)(\x1b\[201~|$)/, (m) => TermEvent.Paste({ text: m[1] })],
  [/^\x1b\]11;rgb:([0-9a-f]+)\/([0-9a-f]+)\/([0-9a-f]+)(\x07|\x1b\\)/i, (m) => { const v = m.slice(1, 4).map((h) => parseInt(h, 16) / (16 ** h.length - 1)); return TermEvent.OscBg({ isLight: 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2] > 0.5 }); }],
  [/^\x1b\[6;(\d+);(\d+)t/, (m) => TermEvent.CellSize({ height: +m[1], width: +m[2] })],
  [/^\x1b\[([IO])/, (m) => TermEvent.Focus({ focused: m[1] === "I" })],
  [/^\x1b\[<(\d+);(\d+);(\d+)([Mm])/, (m) => TermEvent.Mouse({ button: +m[1], x: +m[2], y: +m[3], press: m[4] === "M" })],
  [/^\x1b\[[0-9;]*[~A-Za-z]/, (m) => TermEvent.Csi({ seq: m[0] })],
  [/^(\x1b\r|\x1b\n|\x1b\[13;\d+u|\x1b\[27;\d+;13~|\n)/, () => TermEvent.Newline()],
];
export const parseTerminalInput = (raw: string): TermEvent[] => {
  const out: TermEvent[] = [];
  let s = raw.replace(/\x1b\[(\d+)(?::\d+)*(?:;(\d+)(?::\d+)?)?u/g, (_m, c, m) => {
    const code = +c, mods = Math.max(0, (+m || 1) - 1) & 15;
    if (code === 13) return !mods ? "\r" : mods & 12 ? SUBMIT + keyName(mods, "enter") + KEY_END : "\x1b\r";
    if (code === 27) return mods ? FWD + keyName(mods, "escape") + KEY_END : "\x1b";
    if (code === 9) return !mods ? "\t" : mods === 1 ? "\x1b[Z" : FWD + keyName(mods, "tab") + KEY_END;
    if (code === 127) return !mods ? "\x7f" : FWD + keyName(mods, "backspace") + KEY_END;
    if (mods === 4 && code >= 97 && code <= 122) return String.fromCharCode(code - 96);
    return mods & 14 && code >= 32 && code < 0xe000 ? FWD + keyName(mods, code === 32 ? "space" : String.fromCodePoint(code).toLowerCase()) + KEY_END : String.fromCodePoint(code);
  });
  if (s === "\x1b" || s === "\x1b\x1b") return [TermEvent.Escape()];
  outer: while (s.length) {
    for (const [re, make] of SEQ_RULES) { const m = s.match(re); if (m) { out.push(make(m)); s = s.slice(m[0].length); continue outer; } }
    const ch = [...s][0]; s = s.slice(ch.length);
    if (ch === "\x1b" && /^[^\[O\x1b]/.test(s)) { const c2 = [...s][0]; s = s.slice(c2.length); out.push(TermEvent.ForwardKey({ name: keyName(2, c2 === "\x7f" || c2 === "\b" ? "backspace" : c2 < " " ? String.fromCharCode(c2.charCodeAt(0) + 96) : c2.toLowerCase()) })); }
    else if (ch === "\x1b") { if (s.length) s = s.replace(/^[[O]?[^A-Za-z~]*[A-Za-z~]?/, ""); else out.push(TermEvent.Escape()); }
    else out.push(TermEvent.Key({ ch }));
  }
  return out;
};

// ---- Markdown, ANSI width & wrapping ----
export const E = "\x1b[", C = { reset: E + "0m", bold: E + "1m", gray: E + "38;5;244m" } as const, ESC_RE = /\x1b\[[0-9;]*m/g, CODE_MARK = "\u0002", ROW_MARK = "\u0004";
const WIDE = /\p{Extended_Pictographic}/u, ESC_AT = new RegExp("^(?:" + ESC_RE.source + ")");
export const fg = (c: string) => `${E}38;2;${c}m`, bg = (c: string) => `${E}48;2;${c}m`, panelBgFor = (d: boolean) => d ? "\x1b[48;2;24;24;26m" : "\x1b[48;2;250;250;252m";
const charW = (ch: string) => ch === "\uFE0F" ? 0 : WIDE.test(ch) ? 2 : Math.min(2, Bun.stringWidth(ch));
export const vis = (s: string) => { let n = 0; for (const ch of s.replace(ESC_RE, "")) n += charW(ch); return n; };
export const toCells = (s: string) => { const o: string[] = []; for (const ch of s.replace(ESC_RE, "")) { const w = charW(ch); if (w) { o.push(ch); if (w === 2) o.push(""); } } return o; };
export interface MarkdownTheme { readonly isDark: boolean; readonly text: string; readonly sub: string; readonly hair: string; readonly blue: string }
export interface MarkdownContext { readonly theme: MarkdownTheme; readonly registerChip: (l: string, c: string) => string; readonly registerLink: (t: string, u: string) => void; readonly formatLink: (t: string, u: string) => string }
export const plainMarkdownContext = (theme: MarkdownTheme): MarkdownContext => ({ theme, registerChip: (l) => l, registerLink: () => {}, formatLink: (t) => t });

export const inline = (text: string, ctx: MarkdownContext) => {
  const spans: string[] = [], cbg = ctx.theme.isDark ? "\x1b[48;2;58;58;62m" : "\x1b[48;2;214;214;219m";
  return text.replace(/`([^`]+)`/g, (_m, c) => (spans.push(c), `\u0003${spans.length - 1}\u0003`))
    .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, (_m, a, b) => `\x1b[1m${a ?? b}\x1b[22m`)
    .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\*)/g, (_m, p, a) => `${p}\x1b[3m${a}\x1b[23m`)
    .replace(/(^|\W)_([^_\s][^_]*?)_(?=\W|$)/g, (_m, p, a) => `${p}\x1b[3m${a}\x1b[23m`)
    .replace(/~~([^~]+)~~/g, "\x1b[9m$1\x1b[29m")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_m, x, u) => (ctx.registerLink(x, u), ctx.formatLink(x, u)))
    .replace(/\[([^\]]+)\]\((?:file:\/\/)?[^)]+\)/g, "$1")
    .replace(/(^|[\s(])(https?:\/\/[^\s)\]>"'\x1b]+[^\s)\]>"'.,;:\x1b])/g, (_m, p, u) => p + ctx.formatLink(u, u))
    .replace(/\u0003(\d+)\u0003/g, (_m, k) => `${cbg}${spans[+k]}\x1b[49m`);
};

export const prose = (text: string, ctx: MarkdownContext): string[] => {
  const out: string[] = [], lines = text.replace(/\r/g, "").split("\n"), pbg = panelBgFor(ctx.theme.isDark), strCol = ctx.theme.isDark ? "\x1b[38;2;152;195;121m" : "\x1b[38;2;60;120;40m";
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i], fence = l.match(/^\s*(```|~~~)/);
    if (fence) {
      const lang = l.trim().slice(3).trim().split(/\s/)[0], code: string[] = [];
      for (i++; i < lines.length && !lines[i].trimStart().startsWith(fence[1]); i++) code.push(lines[i]);
      out.push(`${fg(ctx.theme.sub)}${ctx.registerChip(`▤ ${lang || "code"} · ${code.length} line${code.length === 1 ? "" : "s"} · click to copy`, code.join("\n"))}${C.reset}`);
      for (const raw of code.slice(0, 14)) { const c = raw.replace(/\t/g, "  "), m = c.match(/^(.*?)(\s(?:#|\/\/)\s.*|^\s*(?:#|\/\/).*)$/); out.push(CODE_MARK + pbg + " " + fg(ctx.theme.text) + (m ? m[1] : c).replace(/("[^"]*"|'[^']*'|`[^`]*`)/g, `${strCol}$1${fg(ctx.theme.text)}`) + (m ? fg(ctx.theme.sub) + m[2] + fg(ctx.theme.text) : "")); }
      if (code.length > 14) out.push(CODE_MARK + pbg + " " + fg(ctx.theme.sub) + `… ${code.length - 14} more lines`);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(l)) {
      const raw: string[] = []; while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) raw.push(lines[i++]); i--;
      const rows = raw.filter((r) => !/^\s*\|?\s*:?-{2,}/.test(r)).map((r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => inline(c.trim(), ctx)));
      if (rows.length) {
        const cols = Math.max(...rows.map((r) => r.length)), w = Array.from({ length: cols }, (_, k) => Math.max(...rows.map((r) => vis(r[k] || ""))));
        rows.forEach((r, k) => {
          const cells = Array.from({ length: cols }, (_, j) => (r[j] || "") + " ".repeat(Math.max(0, w[j] - vis(r[j] || "")))).join("   ");
          out.push(ROW_MARK + (k === 0 ? `\x1b[1m${cells}\x1b[22m` : cells));
          if (k === 0) out.push(ROW_MARK + fg(ctx.theme.hair) + w.map((n) => "─".repeat(n)).join("───") + C.reset);
        });
        out.push(`${fg(ctx.theme.sub)}${ctx.registerChip(`▦ table · ${rows.length - 1} rows · click to copy`, raw.join("\n"))}${C.reset}`);
      }
      continue;
    }
    let m: RegExpMatchArray | null;
    if ((m = l.match(/^(#{1,6})\s+(.*)$/))) out.push(`\x1b[1m${inline(m[2], ctx)}\x1b[22m`);
    else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) out.push(fg(ctx.theme.hair) + "─".repeat(24) + C.reset);
    else if ((m = l.match(/^\s*>\s?(.*)$/))) out.push(`${fg(ctx.theme.sub)}▎ \x1b[3m${inline(m[1], ctx)}\x1b[23m${C.reset}`);
    else if ((m = l.match(/^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/))) out.push(`${m[1]}${m[2] === " " ? "☐" : "☑"} ${inline(m[3], ctx)}`);
    else if ((m = l.match(/^(\s*)[-*+]\s+(.*)$/))) out.push(`${m[1]}${fg(ctx.theme.sub)}${m[1].length >= 2 ? "◦" : "•"}${C.reset} ${inline(m[2], ctx)}`);
    else if ((m = l.match(/^(\s*)(\d+)[.)]\s+(.*)$/))) out.push(`${m[1]}${fg(ctx.theme.sub)}${m[2]}.${C.reset} ${inline(m[3], ctx)}`);
    else out.push(inline(l, ctx));
  }
  return out;
};

const sgrOpen = (s: string) => { let o = ""; for (const m of s.matchAll(/\x1b\[([0-9;]*)m/g)) o = m[1] === "0" || !m[1] ? "" : o + m[0]; return o; };
const cutVis = (s: string, n: number): [string, string] => {
  let i = 0, k = 0;
  while (i < s.length && k < n) { const m = s.charCodeAt(i) === 27 ? s.slice(i).match(ESC_AT) : null; if (m) { i += m[0].length; continue; } const ch = String.fromCodePoint(s.codePointAt(i)!), w = charW(ch); if (k + w > n && k > 0) break; i += ch.length; k += w; }
  while (i < s.length && s.charCodeAt(i) === 27) { const m = s.slice(i).match(ESC_AT); if (!m) break; i += m[0].length; }
  return [s.slice(0, i), s.slice(i)];
};
export const clip = (s: string, width: number) => {
  if (vis(s) <= width) return s; let out = "", n = 0;
  for (const part of s.split(/(\x1b\[[0-9;]*m)/)) { if (part.startsWith("\x1b[")) { out += part; continue; } for (const ch of part) { const w = charW(ch); if (n + w > width - 1) return out + "…" + C.reset; out += ch; n += w; } }
  return out;
};
export const wrap = (line: string, width: number): string[] => {
  if (line.startsWith(CODE_MARK)) { const b = clip(line.slice(1), width); return [b + " ".repeat(Math.max(0, width - vis(b))) + "\x1b[49m" + C.reset]; }
  if (line.startsWith(ROW_MARK)) return [clip(line.slice(1), width)];
  if (vis(line) <= width) return [line];
  const lead = line.replace(ESC_RE, "").match(/^(\s*(?:[•◦☐☑▎] |\d+\. ))/), hang = lead ? " ".repeat(vis(lead[1])) : "", out: string[] = [];
  // Breaks only at ordinary spaces: a link's icon slot is non-breaking and stays with the link.
  let cur = ""; const next = (d: string) => (out.push(d.replace(/[ \t]+$/, "")), hang + sgrOpen(d));
  for (const w of line.split(/([ \t]+)/)) { cur = vis(cur + w) > width && vis(cur.trim()) ? next(cur) + w.replace(/^[ \t]+/, "") : cur + w; for (let g = 0; vis(cur) > width && g < 200; g++) { const [h, r] = cutVis(cur, width); cur = next(h) + r; } }
  if (cur.replace(ESC_RE, "").trim()) out.push(cur);
  return out;
};
export const wrapInput = (text: string, width: number) => text.split("\n").flatMap((p) => {
  const out: string[] = []; let cur = "";
  for (const tok of p.split(/(?<= )/)) { if ([...cur].length + [...tok.trimEnd()].length > width && cur) { out.push(cur); cur = ""; } cur += tok; while ([...cur].length > width) { const ch = [...cur]; out.push(ch.slice(0, width).join("")); cur = ch.slice(width).join(""); } }
  return [...out, cur];
});

const workCache = new WeakMap<readonly TrailEntry[], { key: string; lines: string[] }>();
export const workLines = (tr: readonly TrailEntry[], skip: number, width: number, ctx: MarkdownContext) => {
  const key = `${tr.length}|${skip}|${width}|${ctx.theme.isDark ? "d" : "l"}`, c = workCache.get(tr); if (c?.key === key) return c.lines;
  const out: string[] = []; let steps: string[] = [];
  const flush = () => { if (steps.length <= 2) for (const st of steps) wrap(st, width - 2).slice(0, 2).forEach((l, i) => out.push(fg(ctx.theme.sub) + (i ? "  " : "⎿ ") + l + C.reset)); else out.push(fg(ctx.theme.sub) + "⎿ " + clip(stepSummaryOf(steps), width - 2) + C.reset); steps = []; };
  tr.forEach((e, i) => {
    if (i === skip) return; if (e.k === "step") { steps.push(e.s); return; }
    flush();
    const ls = prose(e.s, ctx).flatMap((l) => wrap(l, width - 2)).map((l) => l.replace(ESC_RE, "")); while (ls.length && !ls[ls.length - 1].trim()) ls.pop();
    const sty = e.k === "think" ? fg(ctx.theme.sub) + E + "3m" : fg(ctx.theme.sub);
    ls.forEach((l, j) => out.push(sty + (j ? "  " : e.k === "think" ? "✻ " : "● ") + l + C.reset));
  });
  flush(); workCache.set(tr, { key, lines: out }); return out;
};
