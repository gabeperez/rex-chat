// Reading the agent's screen: questions and menus, its footer, the draft in its input line, its
// suggestion and on-screen errors. Each takes the captured text and changes nothing else, except that
// readAgyFoot keeps the model it saw in agyModel.
import { everMine } from "./sources.ts";

// ----- your draft follows you between the terminal and chat mode -----
// Read what's typed in the agent's input line (Claude "❯", Codex "›", Antigravity ">"). Text that arrives already
// styled is the agent's grey suggestion, not something you typed.
export function agentDraft(vt: string): { text: string; lines: number } {
  // A menu on screen hides the input box, and its marked option ("› 1. Review hooks") looks like it.
  const sc = plainText(vt);
  if (parsePrompt(sc) || parseArrowMenu(sc)) return { text: "", lines: 0 };
  const rows = stripOsc(vt.replace(/\r/g, "")).split("\n").slice(-40);
  for (let i = rows.length - 1; i >= 0; i--) {
    const line = rows[i].replace(/^(\x1b\[[0-9;]*m)+/, "");
    // Codex draws its "›" bold, so a reset can sit between the marker and the space.
    let m = line.match(/^[❯›](?:\x1b\[0?m)*[  ](.*)$/);
    // Antigravity: a blue ">" then a one-cell step, between two rules. Its own transcript also
    // starts lines with ">", so only the line right under a rule counts.
    const above = (rows[i - 1] || "").replace(/\x1b\[[0-9;]*m/g, "").trim();
    // Past the bottom 12 rows (a long draft, such as a history search match) only the row right
    // under the input box's rule counts, so a menu's marked option higher up isn't taken for it.
    if (m && i < rows.length - 12 && !/^[─━]{4,}$/.test(above)) m = null;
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
    const rules = all.filter((r) => RULE.test(r)).map((r) => cols(r.trim()));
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

// ----- questions and permission prompts, read off the hidden agent pane -----
// multi: options are checkboxes (Space ticks one, a separate step moves on). tabs: Claude's row of
// questions above a multi-question prompt. hint: the agent's key line under the options. amend: Claude's
// "tab to amend", which takes words with a choice in place of a write-in option.
export type Prompt = { question: string[]; options: { n: number; label: string; desc: string }[]; cur: number; kind?: "rewind" | "keys" | "browse"; multi?: boolean; tabs?: string; hint?: string; amend?: boolean };
const CHECKBOX = /^\[[ ✔✓xX×]\]/;
export function parsePrompt(screen: string): Prompt | null {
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
  const p: Prompt = { question, options: opts.map(({ n, label, desc }) => ({ n, label, desc })), cur: Math.max(0, opts.findIndex((o) => o.marked)) };
  if (p.options.some((o) => CHECKBOX.test(o.label))) {
    p.multi = true;
    // Claude puts its "Next" row under the last option, where it reads as that option's description.
    const lastOpt = p.options[p.options.length - 1];
    lastOpt.desc = lastOpt.desc.replace(/(^|\s)Next$/, "").trim();
  }
  // Claude's question tabs ("Cities ✔   Units   Submit") sit above the question, past a blank row.
  for (let k = i, seen = 0; k >= 0 && seen < 2; k--) {
    const t = lines[k].trim();
    if (!t) continue;
    seen++;
    if (/\bSubmit$/.test(t) && /\S\s{2,}\S/.test(t)) { p.tabs = t.replace(/^Ask\s+/, ""); break; }
  }
  const lastAt = opts[opts.length - 1].at;
  const hint = lines.slice(lastAt + 1, lastAt + 8).map((l) => l.trim()).find((l) => /navigate|to select|toggle|to cancel|esc /i.test(l));
  if (hint) { p.hint = hint; if (/tab to amend/i.test(hint)) p.amend = true; }
  return p;
}
// Unnumbered menus: the current choice has a marker in front and a hint line sits under them.
// Antigravity's hint reads "↑/↓ Navigate · enter Confirm"; Claude's (folder trust) "enter to confirm ·
// esc to cancel". Options are told apart by that marker or a two-space indent.
export function parseArrowMenu(screen: string): Prompt | null {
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
// A panel an agent command opened (settings, status, a list, a scrolling report) that isn't a
// question chat mode can show as options. Every agent's normal screen ends with its input line, at
// the left edge right under a rule ("❯" Claude, "›" Codex, ">" Antigravity); when that's gone, what
// shows instead is a panel. Its key hint ("esc to close", "↑/↓ to navigate"...) goes under it.
// sel: the row the agent's own marker (❯, ›, > or ▶) is on, the one Enter picks.
export type Panel = { lines: string[]; hint: string; sel?: number };
const withSel = (p: Panel): Panel => { const k = p.lines.findIndex((l) => /^\s*[❯›>▶]\s/.test(l)); return k >= 0 ? { ...p, sel: k } : p; };
// A rule may carry a label: Claude prints a named session's name in it ("──── PH Mod ─").
const RULE = /^\s*[─━═▔▁]{20,}(\s[^─━═▔▁]{1,60}\s[─━═▔▁]*)?\s*$/;
export const PANEL_HINT = /\b(esc|escape)\b[^·]*\b(close|cancel|exit|back|dismiss|done|clear|skip)\b|[←→↑↓]\s*(\/\s*[←→↑↓]\s*)?(to\b|navigate|switch)|\benter\b[^·]*\b(select|confirm|save|view|open|choose|toggle|continue)\b|\bspace\b[^·]*\b(select|toggle)\b/i;
// The agent's input box: a prompt row right under a rule. Searched over the whole screen, since a
// long draft in the box can fill most of it.
export function inputRow(lines: string[]): number {
  for (let i = lines.length - 1; i >= 1; i--) if (/^[❯›>](\s|$)/.test(lines[i]) && RULE.test(lines[i - 1])) return i;
  return -1;
}
export const hasInput = (lines: string[]) => inputRow(lines) >= 0;
// The lines above the agent's input box: its conversation as the terminal shows it.
export function aboveInput(screen: string): string[] {
  const lines = screen.split("\n").map((l) => l.replace(/\s+$/, ""));
  const i = inputRow(lines);
  return i < 0 ? [] : lines.slice(0, i - 1);
}
// What a command printed: the lines above the input that weren't there before it ran, without the
// command's own echo. The tail of the old screen is found in the new one; everything after it is new.
export function printedSince(before: string[], after: string[], cmd: string): string {
  const b = before.filter((l) => l.trim()), a = after.filter((l) => l.trim());
  // The longest stretch of the old screen's end that shows in the new one marks where the new lines
  // start. A long stretch matters: run a command twice and its two outputs look the same, but the
  // lines before each differ. Older lines scroll off the top, so the stretch can sit anywhere.
  let from = -1;
  for (let k = Math.min(40, b.length); k >= 1 && from < 0; k--) {
    const tail = b.slice(-k).join("\n");
    // The first place it shows: the same lines further down are what the command printed.
    for (let i = 0; i + k <= a.length; i++) if (a.slice(i, i + k).join("\n") === tail) { from = i + k; break; }
  }
  // Nothing of the old screen is left: the output filled it (agents like Codex keep no scrollback in
  // the pane), so all of it is new, unless the screen didn't change at all.
  if (from < 0) from = a.join("\n") === b.join("\n") ? a.length : 0;
  // Start after the command's own echo when it shows.
  const echo = new RegExp(`^[›>❯]?\\s*${cmd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`);
  for (let i = a.length - 1; i >= from; i--) if (echo.test(a[i])) { from = i + 1; break; }
  return a.slice(from).join("\n").trim();
}
export function parsePanel(screen: string): Panel | null {
  const lines = screen.split("\n").map((l) => l.replace(/\s+$/, ""));
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  if (!lines.length) return null;
  if (hasInput(lines)) {
    // Antigravity opens its panels under the input box instead: rows with a key hint below the
    // box's closing rule, above its status line.
    const input = inputRow(lines);
    let close = -1;
    for (let k = input + 1; k < lines.length; k++) if (RULE.test(lines[k])) { close = k; break; }
    if (close < 0) return null;
    const below = lines.slice(close + 1);
    const h = below.findIndex((l) => PANEL_HINT.test(l) && !/tab Complete/i.test(l));
    if (h < 0) return null;
    const body = below.slice(0, h).filter((l, i, a) => l.trim() || (i > 0 && i < a.length - 1));
    while (body.length && !body[0].trim()) body.shift();
    return body.length ? withSel({ lines: body.map((l) => l.replace(/^\s{0,2}/, "")), hint: below[h].trim() }) : null;
  }
  // The agent quit and its shell is back: that's not a panel.
  if (/[%$#]$/.test(lines[lines.length - 1])) return null;
  let hint = -1;
  for (let i = lines.length - 1, seen = 0; i >= 0 && seen < 4; i--) {
    if (!lines[i].trim()) continue;
    seen++;
    if (PANEL_HINT.test(lines[i]) && !/tab Complete/i.test(lines[i])) { hint = i; break; }
  }
  const end = hint >= 0 ? hint : lines.length;
  // The panel starts after the last rule above it. Long lists (/mcp, /config) run well past a
  // screen, so the whole panel is kept and the view shows the part around the selected row.
  let top = Math.max(0, end - 150);
  for (let i = end - 1; i >= top; i--) if (RULE.test(lines[i])) { top = i + 1; break; }
  const body = lines.slice(top, end);
  while (body.length && !body[0].trim()) body.shift();
  while (body.length && !body[body.length - 1].trim()) body.pop();
  if (!body.length) return null;
  // Trim the indent all rows share, so the panel sits flush in the card.
  const ind = Math.min(...body.filter((l) => l.trim()).map((l) => l.match(/^\s*/)![0].length));
  return withSel({ lines: body.map((l) => l.slice(Math.min(ind, l.match(/^\s*/)![0].length))), hint: hint >= 0 ? lines[hint].trim() : "" });
}
// Claude's prompt history search (Ctrl+R): "search prompts: <query>" takes the place of its status
// line and the match fills its input box. Shown as a panel so the search can be seen and typed into.
export function parseHistorySearch(screen: string): Panel | null {
  const lines = screen.split("\n").map((l) => l.replace(/\s+$/, ""));
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  // On a narrow pane Claude wraps the label: "search" on one row, "prompts: <query>" on the next.
  let at = -1, q = "";
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 5); i--) {
    if (/^\s*search prompts:/.test(lines[i])) { at = i; q = lines[i].replace(/^\s*search prompts:\s?/, ""); break; }
    if (/^\s*search\b/.test(lines[i]) && /^\s*prompts:/.test(lines[i + 1] || "")) { at = i; q = lines[i].replace(/^\s*search\b/, "").replace(/\s{2,}[⏵⏸].*$/, "") + " " + lines[i + 1].replace(/^\s*prompts:\s?/, ""); break; }
  }
  if (at < 0) return null;
  q = q.replace(/\s{2,}[⏵⏸].*$/, "").trim();
  let close = at - 1;
  while (close >= 0 && !RULE.test(lines[close])) close--;
  let open = close - 1;
  while (open >= 0 && !RULE.test(lines[open])) open--;
  const match = open >= 0 ? lines.slice(open + 1, close).map((l) => l.replace(/^\s*❯\s?/, "").trim()).filter(Boolean) : [];
  return { lines: [`⌕ ${q || "type to search your earlier prompts"}`, "", ...(match.length ? match : ["(no match)"])], hint: "ctrl+r older match · enter sends it · esc puts it in the field to edit" };
}
// Claude's rewind picker (double Esc or /rewind): your earlier messages, unnumbered, with what each
// would undo on the line under it. Entries are told from those lines by matching your messages.
export function parseRewind(screen: string): Prompt | null {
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
// Claude's one-row choices over its input box, answered with a single key and never required: its
// session survey ("How is Claude doing this session? (optional)" then "1: Bad    2: Fine   3: Good
// 0: Dismiss") and notes like "1: Learn more   2: Know this already   0: Dismiss".
export function parseKeyChoice(screen: string): Prompt | null {
  const lines = screen.split("\n").map((l) => l.replace(/\s+$/, ""));
  const inp = inputRow(lines);
  if (inp < 0) return null;
  for (let i = inp - 2; i >= Math.max(0, inp - 8); i--) {
    const t = lines[i].trim();
    if (!/^\d: \S/.test(t) || !/\s{2,}0: \S/.test(t)) continue;
    const options = [...t.matchAll(/(\d): (.+?)(?=\s{2,}\d: |$)/g)].map((m) => ({ n: +m[1], label: m[2].trim(), desc: "" }));
    if (options.length < 2) return null;
    const question: string[] = [];
    for (let k = i - 1; k >= 0 && question.length < 3; k--) {
      const q = lines[k].trim();
      if (!q || RULE.test(lines[k])) break;
      question.unshift(q.replace(/^[●⏺✻*]\s*/, ""));
    }
    return { question, options, cur: -1, kind: "keys" };
  }
  return null;
}
// Codex's way back to an earlier message (Esc twice): it highlights one of your messages (reverse
// video) and its footer reads "Browsing · ↑↓/jk scroll · ←→/hl prompts · … · ↵ rewind · esc back".
// Your messages in this conversation are the options; ← and → move the highlight there.
export function parseCodexBrowse(vt: string, mine: string[]): Prompt | null {
  const rows = stripOsc(vt.replace(/\r/g, "")).split("\n");
  const foot = rows.slice(-4).map(plainText).join("\n");
  if (!/Browsing\b[^\n]*\brewind\b/.test(foot) || !mine.length) return null;
  const lit = rows.findLast((r) => r.includes("\x1b[7m"));
  const hl = lit ? plainText(lit.slice(lit.indexOf("\x1b[7m"))).trim() : "";
  const flat = mine.map((m) => m.replace(/\s+/g, " ").trim());
  let cur = hl ? flat.findLastIndex((m) => m.startsWith(hl.slice(0, 40))) : -1;
  if (cur < 0) cur = flat.length - 1;
  // The newest nine, so each has a number key; further back, the nine from the highlighted one.
  const from = Math.max(0, Math.min(cur, flat.length - 9));
  const options = flat.slice(from, from + 9).map((m, k) => ({ n: k + 1, label: m.length > 80 ? m.slice(0, 79) + "…" : m, desc: "" }));
  return { question: ["Go back to before which message?", "It comes back to the field to edit, and Codex forgets what came after it. File changes stay."], options, cur: cur - from, kind: "browse" };
}
// Claude Code's footer: its mode ("⏵⏵ accept edits on", "⏸ plan mode on"), then whatever else is
// running ("1 shell", "← 4 agents"). Also the low-context warning and compaction in progress.
export type Foot = { mode: string; extras: string[]; ctx: string; compacting: boolean };
export function readFoot(screen: string): Foot {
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
// Antigravity's footer, bottom right: "accept-edits · Gemini 4 Hydrogen · medium" or "accept-edits · Gemini 4 Neon (Medium)".
export let agyModel = "";
export function readAgyFoot(screen: string): Foot {
  const rows = screen.split("\n").map((r) => r.trim()).filter(Boolean).slice(-3);
  for (let i = rows.length - 1; i >= 0; i--) {
    const m = rows[i].match(/(?:^|\s{2,})([a-z][\w-]*) · ([^·]+(?: · \S+)?)$/);
    if (m) { agyModel = m[2].trim(); return { mode: m[1], extras: [], ctx: "", compacting: false }; }
  }
  return { mode: "", extras: [], ctx: "", compacting: false };
}
export const modeLabel = (m: string) => (m === "plan" || m === "manual" ? "⏸ " : m === "default" ? "" : "⏵⏵ ") + (m === "default" ? "default mode" : m === "plan" || m === "auto" || m === "manual" ? m + " mode" : m);
// Some screens (Codex's folder trust) draw at the top and pad the pane with rows holding one space,
// which --trim keeps; they'd push the content out of the bottom-anchored windows the readers use.
export function dropPadding(screen: string): string {
  const rows = screen.split("\n");
  let n = rows.length;
  while (n > 0 && !plainText(rows[n - 1]).trim()) n--;
  return rows.slice(0, n).join("\n");
}
// Screen text from a vt capture: cursor steps become spaces; colours, hyperlinks (OSC 8, as on
// Claude's "Security guide" link) and any other escape sequences go.
export function stripOsc(vt: string): string { return vt.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\x1b[P^_X][^\x1b]*\x1b\\/g, ""); }
export function plainText(vt: string): string {
  return stripOsc(vt.replace(/\r/g, "")).replace(/\x1b\[(\d*)C/g, (_x, n) => " ".repeat(+n || 1)).replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "")
    .replace(/\x1b[()#%][0-9A-Za-z@]/g, "").replace(/\x1b[^\[\]]?/g, "").replace(/\u00a0/g, " ");
}
// Claude's suggested next prompt: grey text in its empty input line (Tab accepts it there).
export function readSuggestion(vt: string): string {
  const rows = stripOsc(vt.replace(/\r/g, "")).split("\n").slice(-40);
  for (let i = rows.length - 1; i >= 1; i--) {
    // Only the input row, right under a rule: Codex starts your earlier messages with "›" too.
    if (!/^[─━]{4,}$/.test(plainText(rows[i - 1]).trim())) continue;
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
export function codexError(screen: string): string {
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
export function agyError(screen: string): string {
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
