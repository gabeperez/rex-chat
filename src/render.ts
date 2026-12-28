// Drawing a frame: the thread in the plain or BlueBubbles look (with pictures behind the text), the
// text-only renderer, and the full-screen photo viewer.
import { existsSync, statSync } from "fs";
import { agentError, agentTitle, attached, choosePrompt, promptDone, forwardKey, panel, panelGoTo, panelKey, panelOpen, copyPick, copyText, openFile, cycleMode, foot, pending, preview, prompt, prunePending, screenNotes, search, searchMode, selectionOverlay, send, spin, state, stopAgent, suggestion, tick } from "./app.ts";
import { AT_TOKEN, slashMatches } from "./commands.ts";
import { anchor as edAnchor, cur as edCur, inputView } from "./editor.ts";
import { CLEAR_IMAGES, FOUND, SELECT, badgePic, bubblePic, cellH, cellW, composePic, fillRect, fit, graphics, linkIcons, loadImg, pidCount, pillPic, place, placedLast, placedNow, putPic, stackFront, stackPic, swatch, transmit, trayPic, typingPic } from "./gfx.ts";
import type { Img, Pic } from "./gfx.ts";
import { agyModel, modeLabel } from "./parsers.ts";
import { base, short, stepSummary, stepSummaryOf, tailTrail } from "./sources.ts";
import { HOME, S, TEST } from "./state.ts";
import type { Helper, MsgRef, Role, Trail } from "./state.ts";
import { available, escapePaths, relativeFiles, unescapePath } from "./paths.ts";
import { C, E, ESC_RE, ICONS, IMAGE_EXT, PATH_RE, TABLE_MARK, VIDEO_EXT, attachLabel, charW, clip, fmtBytes, fmtElapsed, openCode, panelBg, prose, splitAttachments, stamp, tablePlain, vis, wrap } from "./text.ts";
import type { Attach } from "./text.ts";
import { BASE, DARK, T, bg, chatStyle, fg, showThinking, welcomed } from "./theme.ts";
import { openPreview } from "./preview.ts";
import { drawStrip } from "./strip.ts";
import { updateNote } from "./updates.ts";
import { REACTIONS, excerpt, msgKey, react, reactions, sheetExtra, splitNotes } from "./reactions.ts";

// A turn's work, laid out once per length, width and theme: dim narration (●), italic thinking (✻),
// and steps, one per line when there are one or two in a row, else a summary.
export const workCache = new WeakMap<Trail, { key: string; lines: string[] }>();
// `skip` is the entry shown as the reply itself (-1 for none).
export function workLines(tr: Trail, skip: number, width: number): string[] {
  const key = `${tr.length}|${skip}|${width}|${themeKey()}|${openCode.size}`;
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
// The reply being written, in a few words for the working line: its first line of prose, without
// Markdown marks. Code blocks (and their fences, "```bash") are skipped.
export function noteOf(t: string): string {
  let code = false;
  for (const l of t.split("\n")) {
    if (/^\s*(```|~~~)/.test(l)) { code = !code; continue; }
    const w = code ? "" : l.replace(/^[\s>#*+|-]+/, "").replace(/[*_`]/g, "").trim();
    if (w) return w;
  }
  return "";
}
// A rounded bubble with an iMessage tail on the last bubble of a run. `edge` is the right edge
// for your bubbles and the left edge for the agent's.
export function bubble(lines: string[], fill: string, ink: string, tail: boolean, side: "left" | "right", edge: number): string[] {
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
export const center = (text: string, w: number) => " ".repeat(Math.max(0, Math.floor((w - vis(text)) / 2))) + text;
export const WELCOME_TIPS = [
  "Type and press Enter to message the agent. Shift+Enter adds a line.",
  "Esc or /code goes back to the terminal. Ctrl+A then C switches again.",
  "Type / for commands. Ctrl+F searches. Ctrl+T shows the agent's steps.",
  "Up in an empty field edits a queued message or your last one.",
  "/bluebubbles or /plain picks the look. /light, /dark or /auto the colours.",
  "The agent's own shortcuts still work here. /welcome shows this again.",
];
export function welcomeCard(inner: number): string[] {
  const w = Math.max(24, Math.min(inner - 2, 76));
  const pad = " ".repeat(Math.max(0, Math.floor((inner - w) / 2)));
  const row = (t: string, c: string) => pad + fg(T.sub) + "│ " + fg(c) + t + " ".repeat(Math.max(0, w - 4 - vis(t))) + fg(T.sub) + " │" + C.reset;
  const out = ["", pad + fg(T.sub) + "╭" + "─".repeat(w - 2) + "╮" + C.reset, row("Welcome to chat mode", T.text), row("", T.text)];
  for (const tip of WELCOME_TIPS) for (const [k, l] of wrap(tip, w - 6).entries()) out.push(row((k ? "  " : "• ") + l, T.text));
  out.push(row("", T.text), row("This card goes away after your first message.", T.sub));
  out.push(pad + fg(T.sub) + "╰" + "─".repeat(w - 2) + "╯" + C.reset);
  return out;
}
export const rightAlign = (text: string, w: number) => " ".repeat(Math.max(0, w - vis(text))) + text;
export const dayStamps = new Map<string, string>();
let todayMin = -1, todayStr = "", yesterdayStr = "";
function dayStrings(): [string, string] {
  const min = Math.floor(Date.now() / 60000);
  if (min !== todayMin) {
    todayMin = min;
    const now = new Date();
    todayStr = now.toDateString();
    now.setDate(now.getDate() - 1);
    yesterdayStr = now.toDateString();
  }
  return [todayStr, yesterdayStr];
}
export function dayStamp(ms: number): string {
  const [tod, yest] = dayStrings(), k = `${Math.floor(ms / 60000)}|${tod}`;
  let v = dayStamps.get(k);
  if (v === undefined) {
    if (dayStamps.size > 5000) dayStamps.clear();
    const d = new Date(ms);
    const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    const ds = d.toDateString();
    v = ds === tod ? `Today ${hm}` : ds === yest ? `Yesterday ${hm}` : `${d.toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric" })} ${hm}`;
    dayStamps.set(k, v);
  }
  return v;
}
// When a message was read, as iMessage words it: the time today, otherwise the day.
export function readWhen(ms: number): string {
  const st = dayStamp(ms);
  return st.startsWith("Today ") ? st.slice(6) : st.slice(0, st.lastIndexOf(" "));
}
// A time under each run of bubbles: the time today, otherwise the day and time.
export function shortWhen(ms: number): string {
  const st = dayStamp(ms);
  return st.startsWith("Today ") ? st.slice(6) : st;
}
export function dayStampOf(ms: number, now: Date): string {
  const d = new Date(ms);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === now.toDateString()) return `Today ${hm}`;
  if (d.toDateString() === y.toDateString()) return `Yesterday ${hm}`;
  return `${d.toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric" })} ${hm}`;
}

// Plain text of each screen row, as cells (wide characters take two), for mouse selection.
export let screenCells: string[][] = [];
export function toCells(s: string): string[] {
  const out: string[] = [];
  for (const ch of s.replace(ESC_RE, "")) { const w = charW(ch); if (!w) continue; out.push(ch); if (w === 2) out.push(""); }
  return out;
}
// What each screen row holds now, so a frame only rewrites the rows that changed.
export let painted: string[] = [], paintedTitle = "", lastImg = "";
// A question that holds the agent up (not an optional one-key choice like Claude's survey).
const needsYou = () => !!prompt && prompt.kind !== "keys";
// The agent's "waiting for you" note says to answer in the terminal; with its panel mirrored here, it isn't needed.
const noteNow = () => (panelOpen() ? "" : state.note);
// A command's printed output read off the screen goes in at its time: your command, then what it printed.
function addScreenNotes(items: { role: Role; text: string; at?: number }[]) {
  for (const n of screenNotes) {
    let i = items.findIndex((m) => (m.at ?? 0) > n.at);
    if (i < 0) i = items.length;
    items.splice(i, 0, { role: "user", text: n.cmd, at: n.at }, { role: "agent", text: n.text.includes("\n") && !n.text.startsWith("```") ? "```\n" + n.text + "\n```" : n.text, at: n.at });
  }
}
export function paintFrame(rows: string[], margin: number, title: string, H: number) {
  const pad = " ".repeat(margin);
  const full = screenCells.length !== rows.length;
  if (full) screenCells = new Array(rows.length);
  // A background reset (the end of inline code) returns to this view's background, not the terminal's.
  const paint = (r: string) => BASE + pad + r.split(C.reset).join(C.reset + BASE).replace(/\x1b\[49m/g, bg(T.base));
  let out = title !== paintedTitle ? ((paintedTitle = title), `\x1b]0;${title}\x07`) : "";
  for (let i = 0; i < Math.max(H, rows.length); i++) {
    if (i < H) {
      const seg = i < rows.length ? `${E}${i + 1};1H${BASE}${E}2K${paint(rows[i])}` : `${E}${i + 1};1H${BASE}${E}2K`;
      if (painted[i] !== seg) {
        out += seg;
        painted[i] = seg;
        if (i < rows.length) screenCells[i] = toCells(pad + rows[i]);
      } else if (full && i < rows.length) {
        screenCells[i] = toCells(pad + rows[i]);
      }
    } else {
      screenCells[i] = toCells(pad + rows[i]);
    }
  }
  // Test views can write the screen's text out, so a test harness can tap on words.
  if (TEST && process.env.REXCHAT_SCREEN) require("fs").writeFileSync(process.env.REXCHAT_SCREEN, screenCells.map((c) => c.map((x) => x || "\u0000").join("")).join("\n"));
  painted.length = H;
  return out;
}

export function drawPreview(W: number, H: number) {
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

export type Hit = { r0: number; r1: number; c0: number; c1: number; imgs: Img[] };
export let hits: Hit[] = [];
export let lastPhotos: Img[] = [];
export type Layer = { line: number; rows: number; col: number; cols: number; pc: Pic; z?: number; bub?: { n: number; rows: number; pad: number } };
export let stackHits: { r0: number; r1: number; c0: number; c1: number; key: string; imgs: Img[] }[] = [];
// Laying out a message (markdown, wrapping, widths) is the costly part of a frame, and a sent
// message never changes, so each one is laid out once per width and theme.
export const memo = new Map<string, any>();
export function memoize<T>(key: string, make: () => T): T {
  if (memo.has(key)) return memo.get(key);
  if (memo.size > 4000) memo.clear();
  const v = make(); memo.set(key, v); return v;
}
// What a message's files look like on disk can change after it's first drawn: a video still being
// written, a chart made again. So a message that names a path is looked at again, at most every 2s.
export function memoFiles<T>(key: string, text: string, make: () => T): T {
  if (!text.includes("/")) return memoize(key, make);
  const hit = memo.get(key), now = Date.now();
  if (hit && now - hit.at < 2000) return hit.v;
  if (memo.size > 4000) memo.clear();
  const v = make(); memo.set(key, { v, at: now }); return v;
}
export const themeKey = () => (T === DARK ? "d" : "l");
export function agentLines(text: string, width: number): string[] {
  return memoize(`a|${themeKey()}|${width}|${text}`, () => {
    const lines: string[] = [];
    for (const l of prose(text)) lines.push(...wrap(l, width));
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    while (lines.length && !lines[0].trim()) lines.shift();
    return lines.length ? lines : [""];
  });
}
export function userLines(text: string, width: number): string[] {
  // Your messages get the same Markdown formatting as the agent's (lists, bold, code, links).
  return memoize(`u|${themeKey()}|${width}|${text}`, () => { const out: string[] = []; if (text) for (const l of prose(text)) out.push(...wrap(l, width)); return out; });
}
export const plainOf = (m: { role: Role; text: string }) => memoize(`p|${m.role}|${m.text}`, () => m.role === "user" ? splitAttachments(m.text).text : prose(m.text).map((l) => (l.startsWith(TABLE_MARK) ? tablePlain(l) : l)).join("\n").replace(ESC_RE, "").replace(/[\u0002\u0004]/g, ""));
export const splitMemo = (text: string) => memoFiles(`s|${text}`, text, () => splitAttachments(text));
export const widest = (lines: string[]) => memoize(`w|${lines.join("\u0000")}`, () => Math.max(1, ...lines.map(vis)));
// Photos the agent names by path in a reply (a screenshot it took, images it made) show under it.
export const agentPhotos = (text: string): Img[] => memoFiles(`ap|${text}`, text, () => {
  const media = (p: string) => IMAGE_EXT.test(p) || VIDEO_EXT.test(p);
  // The same file written two ways (with file:// and without, say) shows once.
  return [...new Set([...(escapePaths(text, SHOWN()).match(PATH_RE) || []).map(unescapePath).filter((p) => media(p) && available(p)), ...relativeFiles(text, media)])]
    .map((p) => loadImg(p)).filter(Boolean) as Img[];
});
// Files the agent made or names that you'd want to open (documents, sheets, pages, audio, archives),
// shown as chips under its reply. Source code it mentions stays text: it names those all the time.
const NOTE_EXT = /\.(md|markdown|txt)$/i;
export const DOC_EXT = /\.(pdf|html?|csv|tsv|xlsx?|docx?|pptx?|key|pages|numbers|rtf|epub|zip|mp3|m4a|wav|aac|flac|ics|vcf)$/i;
// Built on first use: text.ts and this file import each other.
let shownExt: RegExp | null = null;
const SHOWN = () => (shownExt ??= new RegExp([IMAGE_EXT, VIDEO_EXT, DOC_EXT].map((r) => r.source).join("|"), "i"));
// Folders a reply names by full path ("Files are in /Users/me/out/:"), and the bare file names it
// lists that are in one of them, each mapped to its full path. So "• report.csv" under that line
// opens, and gets a chip, like a full path would.
export const DIR_RE = /(?:~|\/(?:Users|private|tmp|var|Volumes|home))(?:\\ |[^\s`'"()\[\]<>*,;])*/g;
export const namedFiles = (text: string): Map<string, string> => memoize(`nf|${text}`, () => {
  const out = new Map<string, string>();
  const dirs = [...new Set((text.match(DIR_RE) || []).map((d) => d.replace(/\\ /g, " ").replace(/^~/, HOME).replace(/[.:]+$/, "").replace(/\/+$/, "")))]
    .filter((d) => { try { return statSync(d).isDirectory(); } catch { return false; } });
  if (!dirs.length) return out;
  for (const n of new Set(text.match(/(?<![\w\/.~-])[\w][\w.-]*\.[A-Za-z0-9]{1,8}(?![\w\/])/g) || []))
    for (const d of dirs) { const p = d + "/" + n; try { if (statSync(p).isFile()) { out.set(n, p); break; } } catch {} }
  for (const d of dirs) out.set(d, d);
  return out;
});
// The media pane passes a wider set (notes and data files too), so they show there without becoming
// chips in the conversation.
export const agentFiles = (text: string, ext: RegExp = DOC_EXT): { path: string; name: string; bytes: number }[] => memoFiles(`af|${ext.source}|${text}`, text, () =>
  [...new Set(escapePaths(text, SHOWN()).match(PATH_RE) || [])].map((p) => ({ sent: p.startsWith("file://"), p: unescapePath(p).replace(/[.,;:)]+$/, "") }))
    // Notes (.md, .txt) named by full path get a chip too, and their path stays in the text.
    .filter(({ sent, p }) => (sent ? !IMAGE_EXT.test(p) && !VIDEO_EXT.test(p) : ext.test(p) || NOTE_EXT.test(p)) && existsSync(p)).map(({ p }) => p)
    // A file listed under a folder was named to be opened, notes included.
    .concat([...namedFiles(text).values()].filter((p) => ext.test(p) || NOTE_EXT.test(p)))
    .concat(relativeFiles(text, (p) => /\.pdf$/i.test(p)))
    .filter((p, i, all) => all.indexOf(p) === i)
    // A file sent from the chat goes as a copy; its chip shows the name it was sent as.
    .flatMap((p) => { try { const st = statSync(p); return st.isFile() ? [{ path: p, name: base(p), bytes: st.size }] : []; } catch { return []; } }));
// The reply's text without the paths of photos shown as thumbnails under it.
const shownPath = (p: string) => {
  const f = unescapePath(p);
  return (SHOWN().test(f) || p.startsWith("file://")) && available(f);
};
export const withoutPhotoPaths = (text: string): string => memoFiles(`np|${text}`, text, () =>
  // A Markdown link to a file shown under the message keeps its words; an inline image goes, since
  // the picture is right below. (Taking out only the path left "[name]()" behind.)
  escapePaths(text, SHOWN()).replace(/(!?)\[([^\]\n]*)\]\(<?((?:\\[^\n]|[^)\s>\\])+)>?\)/g, (whole, bang, label, p) => (shownPath(p) ? (bang ? "\u0000" : label) : whole))
  // A removed path takes the sentence's period or comma with it, so no stray ". " is left behind.
  .replace(new RegExp(PATH_RE.source + "([.,;]?)", "g"), (whole, ...g) => {
    const tail = String(g[0] ?? ""), p = whole.slice(0, whole.length - tail.length);
    return shownPath(p) ? "\u0000" : whole;
  }).replace(/ ?\u0000 ?/g, (m) => (m.length > 2 ? " " : "")).replace(/(?<!`)``(?!`)|\*\*\*\*/g, "").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim());
// Where the field's text sits on screen, so a click can put the cursor there.
export let fieldMap: { top: number; col: number; lines: { s: string; at: number }[] } | null = null;
// Only the newest messages are laid out: TAIL to start with, doubling when you scroll near the top
// of what's laid out. Search lays out everything.
export const TAIL = 12;
export let tailN = TAIL;
// A helper's card: its state and task on one row, then the start of what it found.
const HELPER_ICON = { working: "◌", done: "✓", failed: "✕", stopped: "■" } as const;
export function helperRows(h: Helper, width: number): string[] {
  const colour = h.status === "done" ? "52;199;89" : h.status === "failed" ? T.red : T.sub;
  const what = h.status === "working" ? "working" : h.status === "done" ? "finished" : h.status;
  const who = h.bg ? "Background helper" : "Helper";
  const rows = [fg(colour) + HELPER_ICON[h.status] + C.reset + " " + fg(T.sub) + clip(`${who} ${what}: `, width) + C.reset + fg(T.text) + clip(h.desc, Math.max(8, width - vis(`${who} ${what}: `) - 2)) + C.reset];
  if (h.result) {
    const lines = prose(h.result).flatMap((l) => wrap(l, width - 2)).map((l) => l.replace(ESC_RE, "")).filter((l) => l.trim());
    for (const l of lines.slice(0, 3)) rows.push("  " + fg(T.sub) + l + C.reset);
    if (lines.length > 3) rows.push("  " + fg(T.blue) + "Read all" + C.reset);
  }
  return rows;
}
export function drawThreadGfx(W: number, H: number): string {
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
  type Item = { role: Role; text: string; at?: number; pending?: boolean; steps?: string[]; trail?: Trail; live?: boolean; helper?: Helper };
  // Claude logs a stop as a message from you; it isn't one, so it stays out of the thread.
  const items: Item[] = msgs.filter((m) => !(m.role === "user" && /^\[Request interrupted by user/.test(m.text.trim()))).map((m) => ({ role: m.role, text: m.text, at: m.at, steps: m.steps, trail: m.trail, helper: m.helper }));
  for (const p of pending) items.push({ role: "user", text: p.text, at: p.at, pending: true });
  addScreenNotes(items);
  // With thinking shown, the turn in progress appears as it happens.
  // A turn that ended without a reply (stopped, or failed like a used-up quota) still shows its steps.
  const unanswered = !state.working && state.msgs[state.msgs.length - 1]?.role === "user";
  if (showThinking && (state.working || unanswered) && tailTrail(state.trail).length) items.push({ role: "agent", text: "", trail: tailTrail(state.trail), live: true });
  const lastUser = items.map((m) => m.role).lastIndexOf("user");

  const body: string[] = [];
  const layers: Layer[] = [];
  let panelLines: { a: number; b: number } | null = null;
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
  // The agent's attachments: one tappable chip each, opening the file on the device you're using.
  const pushFiles = (text: string) => {
    const files = agentFiles(text);
    if (!files.length) return;
    body.push("");
    for (const f of files) {
      const lab = ` ${ICONS.file} ${clip(f.name, inner - 16)} · ${fmtBytes(f.bytes)} `;
      lineActs.push({ line: body.length, c0: 2, c1: 2 + vis(lab), fn: () => { void openFile(f.path); } });
      body.push("  " + bg(T.chip) + fg(T.text) + lab + C.reset);
    }
    body.push("");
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
    if (m.role === "event" && m.helper) {
      // Tap anywhere on the card to read the whole report as a page.
      close(); body.push("");
      const h = m.helper, from = body.length;
      for (const r of helperRows(h, Math.min(inner - 4, maxText + 6))) body.push("  " + r);
      if (h.result) lineActs.push(...Array.from({ length: body.length - from }, (_, k) => ({ line: from + k, c0: 1, c1: inner, fn: () => { void openPreview(`**${h.desc}**\n\n${h.result}`, h.bg ? "Background helper" : "Helper", []); } })));
      body.push("");
      return;
    }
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
        const imgs = files.filter((f) => (f.kind === "image" || f.kind === "video") && f.path).map((f) => loadImg(f.path!)).filter(Boolean) as Img[];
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
        pushPlain(agentLines(shown.length || agentFiles(m.text).length ? withoutPhotoPaths(m.text) : m.text, inner - 2), "left");
        if (shown.length) { body.push(""); pushPhotos(shown, "left"); }
        pushFiles(m.text);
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
      const imgs = files.filter((f) => (f.kind === "image" || f.kind === "video") && f.path).map((f) => loadImg(f.path!)).filter(Boolean) as Img[];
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
        // Claude holds a message sent mid-turn until its next step; Ctrl+Enter (or a tap) sends it now.
        const now = receipt === "Queued" && state.agent === "Claude" ? " · send now" : "";
        close(); body.push(fg(T.sub) + rightAlign((sent && !m.pending && receipt !== "Read" ? sent + " · " : "") + C.bold + receipt + "\x1b[22m" + (now ? fg(T.blue) + now + fg(T.sub) : "") + when + " ".repeat(padX + edge), inner) + C.reset);
        if (now) lineActs.push({ line: body.length - 1, c0: inner - padX - edge - 8, c1: inner - padX - edge, fn: () => forwardKey("ctrl+enter") });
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
      const bb = pushBubble(agentLines(shown.length || agentFiles(m.text).length ? withoutPhotoPaths(m.text) : m.text, maxText), "left", T.gray, T.text, runEnd && !shown.length);
      if (rx) {
        // On the top right corner, like a tapback: the emoji is text, the round chip behind it a picture.
        const ec = bb.col + bb.cols - 2;
        body[top] = " ".repeat(ec) + rx;
        layers.push({ line: top, rows: 1, col: ec - 1, cols: 4, pc: badgePic(), z: -1 });
      }
      if (shown.length) { close(); pushPhotos(shown, "left"); body.push(""); }
      if (agentFiles(m.text).length) { close(); pushFiles(m.text); }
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
    // Claude's tabs, so a prompt of several questions says so ("Cities ✔  Units  Submit").
    const lines: string[] = prompt.tabs ? [...wrap(fg(T.sub) + prompt.tabs + C.reset, maxText), "", ...q] : [...q];
    if (q.length) lines.push("");
    const optLine: number[] = [];
    prompt.options.forEach((o, k) => {
      optLine.push(lines.length);
      const mark = k === prompt!.cur ? "›" : " ";
      wrap(`${mark} ${o.n}. ${o.label}`, maxText).forEach((w, j) => lines.push((j ? "     " : "") + fg(T.blue) + w + C.reset));
      if (o.desc) wrap(o.desc, maxText - 5).forEach((w) => lines.push("     " + fg(T.sub) + w + C.reset));
    });
    if (body.length && body[body.length - 1] !== "") body.push("");
    if (plain) body.push(label(state.agent, T.orange, undefined, prompt.kind === "keys" ? "asks" : "needs you"));
    close();
    const first = plain ? body.length : body.length + 1; // pushBubble adds a spacer row first
    if (plain) pushPlain(lines, "left"); else pushBubble(lines, "left", T.gray, T.text, true);
    prompt.options.forEach((_, k) => {
      const end = k + 1 < optLine.length ? optLine[k + 1] : lines.length;
      for (let r = optLine[k]; r < end; r++) lineActs.push({ line: first + r, c0: 0, c1: maxText + 6, fn: () => choosePrompt(k) });
    });
    if (plain) body.push(""); else close();
    if (prompt.multi) {
      // Ticking doesn't move on; this row (or Enter in an empty field) does.
      const at = body.length, next = /enter submit/i.test(prompt.hint || "") ? "Submit ›" : "Next ›";
      body.push("  " + fg(T.blue) + C.bold + next + C.reset + fg(T.sub) + "  or Enter" + C.reset);
      lineActs.push({ line: at, c0: 0, c1: maxText + 6, fn: promptDone });
      body.push("  " + fg(T.sub) + `Tap options to tick them, or press their numbers` + C.reset, "");
    } else body.push("  " + fg(T.sub) + (prompt.kind === "keys" ? `Optional · tap an option or press its number, or just keep typing` : prompt.amend ? `Tap an option, or type what to do instead` : prompt.tabs ? `Tap an option · ←/→ switch questions` : `Tap an option or press its number`) + C.reset, "");
  } else if (panelOpen() && panel) {
    // The agent's panel as it shows in the terminal, then keys to steer it: on a phone there's no
    // keyboard for arrows or Esc.
    // A long panel shows the part around its selected row; the selected row is highlighted, and
    // every row can be tapped (once to select it, again to pick it).
    const all = panel.lines, sel = panel.sel ?? -1;
    const room = Math.max(6, H - 16);
    let from = 0, to = all.length;
    if (all.length > room) {
      from = Math.max(0, Math.min(all.length - room, (sel >= 0 ? sel : all.length) - Math.floor(room / 2)));
      to = Math.min(all.length, from + room);
    }
    // A row too wide closes up its column gaps first, so a list's second column (tool counts,
    // settings' values) stays readable on a narrow screen.
    const fit = (l: string) => (vis(l) > maxText ? l.replace(/(\S) {3,}/g, "$1  ") : l);
    const width = Math.min(maxText, Math.max(...all.slice(from, to).map((l) => vis(fit(l))), 10));
    const shown: { text: string; idx: number }[] = [];
    if (from > 0) shown.push({ text: fg(T.blue) + `↑ ${from} more` + C.reset, idx: from - 1 });
    for (let k = from; k < to; k++) {
      const t = clip(fit(all[k]), width);
      shown.push({ idx: k, text: k === sel ? bg(T.blue) + fg("255;255;255") + t.replace(/^(\s*)[❯›]/, "$1 ") + " ".repeat(Math.max(0, width - vis(t))) + C.reset : fg(T.text) + t + C.reset });
    }
    if (to < all.length) shown.push({ text: fg(T.blue) + `↓ ${all.length - to} more` + C.reset, idx: to });
    const lines = shown.map((r) => r.text);
    if (body.length && body[body.length - 1] !== "") body.push("");
    if (plain) body.push(label(state.agent, T.orange, undefined, "panel"));
    close();
    const startLine = body.length + (plain ? 0 : 1);
    if (plain) pushPlain(lines, "left"); else pushBubble(lines, "left", T.gray, T.text, true);
    shown.forEach((r, k) => lineActs.push({ line: startLine + k, c0: 0, c1: width + 6, fn: () => { void panelGoTo(r.idx); } }));
    panelLines = { a: startLine, b: startLine + shown.length - 1 };
    if (plain) body.push(""); else close();
    const keys: [string, string][] = [["↑", "up"], ["↓", "down"], ["←", "left"], ["→", "right"], ["Tab", "tab"], ["Enter", "enter"], ["Esc", "escape"]];
    let row = "  ", at = 2;
    for (const [lab, k] of keys) {
      const w = vis(lab) + 2;
      lineActs.push({ line: body.length, c0: at, c1: at + w, fn: () => panelKey(k) });
      row += fg(T.blue) + " " + lab + " " + C.reset + "  "; at += w + 2;
    }
    body.push(row, "  " + fg(T.sub) + clip(`${panel.hint ? panel.hint + " · " : ""}keys go to ${state.agent}`, maxText) + C.reset, "");
  } else if (state.working && !plain) {
    layers.push({ line: body.length, rows: 3, col: 0, cols: 9, pc: typingPic(tick % 3) });
    const el = state.since ? fmtElapsed(Date.now() - state.since) : "";
    const lastStep = live?.steps?.length ? live.steps[live.steps.length - 1] : "";
    const note = lastStep || (live ? noteOf(live.text) : "");
    const meta = [el, state.steps ? `${state.steps} step${state.steps === 1 ? "" : "s"}` : "", note].filter(Boolean).join(" · ");
    body.push("", " ".repeat(10) + fg(T.sub) + clip(meta, inner - 11) + C.reset, "");
  }

  // Header bar: agent name and live status on desktop (phones use Rex's own title bar).
  const errShown = !prompt && !noteNow() && !state.working && !!agentError;
  if (PROF) require("fs").appendFileSync(PROF, `  items ${(performance.now() - T0).toFixed(1)}ms n=${items.length}\n`);
  const nav: string[] = [];
  if (W >= 70) {
    const workMeta = state.working ? [state.since ? fmtElapsed(Date.now() - state.since) : "", state.steps ? `${state.steps} step${state.steps === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ") : "";
    const statusBit = prompt || noteNow()
      ? `  ${fg(T.orange)}${prompt ? "needs you" : noteNow()}${C.reset}`
      : state.working
        ? `  ${fg(T.blue)}${spin[tick % spin.length]} ${workMeta || "working"}${C.reset}`
        : "";
    const left = `${C.bold}${state.agent}${C.reset}${fg(T.sub)} · chat${C.reset}${statusBit}`;
    nav.push(clip(left, inner));
  }

  // Compose bar: "+" button, rounded field (picture) and the typed text on top.
  const fieldCols = plain ? inner - 3 : inner - 7;
  const iv = inputView(fieldCols);
  const shown = S.input ? iv.shown : [""];
  const canSend = !!(S.input.trim() || attached.length);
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
  const trayStart = chipRows.length;
  if (trayImgs.length) {
    chipRows.push("");
    for (let k = 0; k < TRAY_ROWS; k++) chipRows.push("");
    const hint = fg(T.sub) + "click to view · ⌫ removes" + C.reset;
    chipRows[trayStart + TRAY_ROWS] = " ".repeat(ind + 1 + trayImgs.length * (tileCols + 1) + 1) + hint;
  }
  if (others.length) {
    const chips = others.map((f) => `${bg(T.chip)}${fg(T.text)} ${ICONS[f.kind]} ${f.name}${f.bytes !== undefined ? ` · ${fmtBytes(f.bytes)}` : ""} ${C.reset}`).join(" ");
    chipRows.push(" ".repeat(ind) + clip(chips, inner - 16) + (trayImgs.length ? "" : "  " + fg(T.sub) + "⌫ removes" + C.reset));
  }
  // The reaction sheet for a tapped message, or the reply you're writing.
  let sheetTop = -1, replyRow = -1;
  // The sheet's buttons, in order; a message with tables or code gets a button to copy just those.
  // They wrap onto a second row when they don't fit across (a phone held upright).
  const sheetBtns: { label: string; color: string; fn: () => void; c0: number; w: number; row: number }[] = [];
  if (S.pick) {
    const pk = S.pick;
    const add = (label: string, color: string, fn: () => void) => {
      const last = sheetBtns[sheetBtns.length - 1], w = label.length + 2;
      let row = last?.row ?? 0, c0 = last ? last.c0 + last.w + 2 : 2;
      if (last && c0 + w > inner - 2) { row++; c0 = 2; }
      sheetBtns.push({ label, color, fn, c0, w, row });
    };
    if (pk.a) add("Copy", T.blue, () => { copyPick(); S.pick = null; });
    add("Open as Page", T.blue, () => { S.pick = null; selectText(pk.ref); });
    add("Cancel", T.text, () => { S.pick = null; });
  } else if (S.sheetFor) {
    const m = S.sheetFor, extra = sheetExtra(m.text);
    const add = (label: string, color: string, fn: () => void) => {
      const last = sheetBtns[sheetBtns.length - 1], w = label.length + 2;
      let row = last?.row ?? 0, c0 = last ? last.c0 + last.w + 2 : 2;
      if (last && c0 + w > inner - 2) { row++; c0 = 2; }
      sheetBtns.push({ label, color, fn, c0, w, row });
    };
    add("Reply", T.blue, () => { S.replyTo = m; S.sheetFor = null; });
    add("Copy", T.blue, () => { copyText(plainOf(m)); S.sheetFor = null; });
    if (extra) add(extra.label, T.blue, () => { copyText(extra.content); S.sheetFor = null; });
    add("Select Text", T.blue, () => { S.sheetFor = null; S.pick = { ref: m }; });
    add("Cancel", T.text, () => { S.sheetFor = null; });
  }
  const btnRows = sheetBtns.length ? sheetBtns[sheetBtns.length - 1].row + 1 : 0;
  if (S.pick) {
    sheetTop = chipRows.length;
    const hint = !S.pick.a ? "Tap (don't hold) where to start" : !S.pick.done ? "Now tap where to stop" : "Tap Copy, or tap to start over";
    chipRows.push("", "  " + fg(T.sub) + hint + C.reset, "", "");
    for (let r = 0; r < btnRows; r++) chipRows.push("  " + sheetBtns.filter((b) => b.row === r).map((b) => fg(b.color) + " " + b.label + " " + C.reset).join("  "));
    chipRows.push("");
  } else if (S.sheetFor) {
    sheetTop = chipRows.length;
    chipRows.push("", "  " + fg(T.sub) + "“" + clip(excerpt(plainOf(S.sheetFor), inner), inner - 8) + "”" + C.reset);
    if (S.sheetFor.role === "agent") {
      chipRows.push("  " + REACTIONS.map((e) => " " + e + " ").join("  "));
    } else chipRows.push("");
    chipRows.push("");
    for (let r = 0; r < btnRows; r++) chipRows.push("  " + sheetBtns.filter((b) => b.row === r).map((b) => fg(b.color) + " " + b.label + " " + C.reset).join("  "));
    chipRows.push("");
  } else if (S.replyTo) {
    replyRow = chipRows.length;
    chipRows.push("  " + fg(T.sub) + "↩ Replying to “" + clip(excerpt(plainOf(S.replyTo), inner), inner - 26) + "”  " + C.reset + fg(T.blue) + "✕" + C.reset);
  }
  // Slash-command menu above the field.
  const menu = slashMatches();
  // The plain look draws the menu as a tinted panel set off from the thread by an empty row.
  if (plain && menu.length) chipRows.push("");
  const menuTop = chipRows.length;
  if (plain) menu.forEach((c, k) => {
    const on = k === S.menuSel, w = inner - ind;
    const panel = on ? bg(T.fill) : bg(T.gray);
    const nameW = Math.min(18, Math.max(...menu.map((m) => m.name.length)));
    const name = (on ? fg(T.onBlue) + C.bold : fg(T.blue) + C.bold) + c.name + "\x1b[22m" + " ".repeat(Math.max(0, nameW - c.name.length));
    const desc = c.desc ? "  " + (on ? fg(T.onBlue) : fg(T.sub)) + c.desc : "";
    const row = clip(" " + name + desc, w - 1);
    chipRows.push(" ".repeat(ind) + panel + row.split(C.reset).join(C.reset + panel) + panel + " ".repeat(Math.max(0, w - vis(row))) + C.reset);
  });
  else menu.forEach((c, k) => {
    const row = clip(`${c.name}${c.desc ? "  " + fg(T.sub) + c.desc : ""}`, inner - 10);
    chipRows.push(" ".repeat(ind) + (k === S.menuSel ? `\x1b[${T === DARK ? "48;2;44;44;46" : "48;2;229;229;234"}m` : "") + fg(T.text) + " " + row + " " + C.reset);
  });
  const ph = plain ? "Message" : "rexMessage";
  const hintIdle = plain ? ph : W < 60 ? ph : panelOpen() ? `${ph}  ·  Esc closes the panel` : needsYou() ? `${ph}  ·  Esc cancels` : state.working ? `${ph}  ·  Ctrl+C stops  ·  Ctrl+F search` : `${ph}  ·  / commands  ·  Ctrl+F search  ·  Esc terminal`;
  shown.forEach((l, i) => {
    const content = searchMode
      ? fg(T.text) + "Search: " + search.q + C.reset + fg(T.sub) + (search.q ? `   ${search.count ? `${(search.idx % search.count) + 1} of ${search.count}` : "no matches"}  ·  Enter/↓ older · ↑ newer · Esc done` : "   type to find in this chat  ·  Esc done") + C.reset
      : S.input ? fg(T.text) + l + C.reset
      : suggestion && !state.working && !prompt ? fg(T.sub) + clip(suggestion, fieldCols - 8) + "  " + fg(T.hair) + "Tab" + C.reset
      : fg(T.sub) + hintIdle + C.reset;
    // The field ends where the send button begins; hints that don't fit are cut, never wrapped.
    const fit = S.input && !searchMode ? content : clip(content, plain ? inner - 2 : inner - 8);
    bar.push(plain ? (i === 0 ? fg(T.blue) + "›" + C.reset + " " : "  ") + fit : " ".repeat(ind) + fit);
  });
  if (plain) {
    // A rule, then a status line (working, ready, messages), then the input.
    let st: string;
    if (state.working) {
      const el = state.since ? fmtElapsed(Date.now() - state.since) : "";
      const lastStep = live?.steps?.length ? live.steps[live.steps.length - 1] : "";
      // Phones get the short form; the latest step only fits on a wider screen.
      const note = W < 70 ? "" : lastStep || (live ? noteOf(live.text) : "");
      st = fg(T.blue) + `${spin[tick % spin.length]} Working${el ? " · " + el : ""}${state.steps ? ` · ${state.steps} step${state.steps === 1 ? "" : "s"}` : ""}` + C.reset + (note ? "  " + fg(T.sub) + note + C.reset : "");
    } else st = needsYou() ? fg(T.orange) + "● Waiting for your answer" + C.reset : panelOpen() ? fg(T.orange) + `● ${state.agent} panel open · keys go to it` + C.reset : agentError ? fg(T.red) + "● " + clip(`${state.agent}: ${agentError}`, inner - 4) + C.reset : fg(T.sub) + "● Ready" + C.reset;
    if (foot.compacting) st = fg(T.orange) + "● Compacting the conversation…" + C.reset;
    if (foot.ctx) st += "  " + fg(T.orange) + `${foot.ctx} context left` + C.reset;
    if (W < 70 && (prompt || noteNow())) st += "  " + fg(T.orange) + (prompt ? "needs you" : noteNow()) + C.reset;
    if (S.flash && Date.now() < S.flashUntil) st += "  " + fg(T.orange) + S.flash + C.reset;
    // A tappable stop at the right end while the agent works (phones have no Ctrl+C).
    const stopLab = state.working ? "■ Stop" : "";
    st = clip(st, inner - (stopLab ? stopLab.length + 2 : 0));
    if (stopLab) st += " ".repeat(Math.max(2, inner - vis(st) - stopLab.length)) + fg(T.red) + stopLab + C.reset;
    // Laid out like Claude Code's own: status, the input between two lines, then key hints.
    const rule = fg(T.hair) + "─".repeat(inner) + C.reset;
    const keys = panelOpen() ? "Esc closes the panel, twice leaves" : needsYou() ? "Esc cancels" : state.working ? (W < 60 ? "Ctrl+C stops · Esc terminal" : "Ctrl+C stops · / commands · Esc terminal") : W < 60 ? "/ commands · Esc terminal" : W < 90 ? "/ commands · Ctrl+F search · Esc terminal" : `/ commands · Ctrl+T ${showThinking ? "hide" : "show"} thinking · Ctrl+F search · Esc terminal`;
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
    const n = S.flash && Date.now() < S.flashUntil ? fg(T.orange) + S.flash : needsYou() ? fg(T.orange) + "● Waiting for your answer" : panelOpen() ? fg(T.orange) + `● ${state.agent} panel open · keys go to it` : foot.compacting ? fg(T.orange) + "● Compacting the conversation…" : noteNow() ? fg(T.orange) + "● " + noteNow() : errShown ? fg(T.red) + `● ${state.agent}: ${agentError}` : foot.ctx ? fg(T.orange) + `● ${foot.ctx} context left` : "";
    if (n) chipRows.push("  " + clip(n, inner - 4) + C.reset);
    // Mode, model and background work, dim, under everything else; tap the mode to switch it.
    const inf = infoText();
    if (inf.text) { infoRow = chipRows.length; infoCols = inf.modeCols; chipRows.push("  " + fg(T.sub) + clip(inf.text, inner - 4) + C.reset); }
  }
  const footer = chipRows.length + barRows;
  const avail = Math.max(1, H - (top + footer + BOTTOM));
  const maxScroll = Math.max(0, body.length - avail);
  if (first > 0 && S.scroll + avail * 2 > body.length) { tailN *= 2; return drawThreadGfx(W, H); }
  if (!S.scroll && !searchMode) tailN = TAIL;
  // Hold your place: scrolled up, what you're reading stays put while lines arrive below. Only when
  // the scroll is as this view left it: your own scrolling always wins.
  if (S.scroll && anchor && S.scroll === anchor.scroll) {
    const f = lineRef.findIndex((r) => r?.key === anchor!.key);
    if (f >= 0) {
      // Same last line as before: new lines below don't move it, and a taller panel still lifts it.
      const top = f + anchor.dl - anchor.off;
      S.scroll = Math.max(1, Math.min(maxScroll, body.length - (Math.max(0, top) + anchor.avail)));
    }
  }
  // Search: find matching lines (newest first) and scroll the current one into the middle.
  if (searchMode && search.q) {
    const q = search.q.toLowerCase();
    const found: number[] = [];
    for (let k = body.length - 1; k >= 0; k--) if (body[k].replace(ESC_RE, "").toLowerCase().includes(q)) found.push(k);
    search.count = found.length;
    if (search.jump && found.length) {
      const k = found[search.idx % found.length];
      S.scroll = Math.max(0, Math.min(maxScroll, body.length - (k + Math.ceil(avail / 2))));
    }
    search.jump = false;
  } else search.count = 0;
  S.scroll = Math.min(S.scroll, maxScroll);
  threadRows = [top + 1, top + avail];
  const end = body.length - S.scroll, start = Math.max(0, end - avail);
  anchor = null;
  if (S.scroll) for (let k = start; k < end; k++) {
    const r = lineRef[k];
    if (!r) continue;
    let f = k; while (f > 0 && lineRef[f - 1]?.key === r.key) f--;
    anchor = { key: r.key, dl: k - f, off: k - start, scroll: S.scroll, avail: end - start };
    break;
  }
  const view = body.slice(start, end);
  const padTop = avail - view.length;
  while (view.length < avail) view.unshift("");
  if (S.scroll) view[view.length - 1] = fg(T.blue) + center(W >= 60 ? `↓ ${S.scroll} lines below · tap or End to jump` : `↓ ${S.scroll} lines below · tap`, inner) + C.reset;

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
  rowDl = new Map();
  const firstK = new Map<string, number>();
  const kFirst = (key: string, k = lineRef.findIndex((r) => r?.key === key)) => {
    let f = firstK.get(key);
    if (f === undefined) { f = k; while (f > 0 && lineRef[f - 1]?.key === key) f--; firstK.set(key, f); }
    return f;
  };
  for (let k = start; k < end; k++) {
    if (lineMsg[k]) rowMsg.set(firstRow + (k - start), lineMsg[k]);
    if (lineRef[k]) { rowRef.set(firstRow + (k - start), lineRef[k]); rowDl.set(firstRow + (k - start), { key: lineRef[k].key, dl: k - kFirst(lineRef[k].key, k) }); }
  }
  // Where a message's line is on screen now (above or below the thread when scrolled out of view).
  lineRow = (key, dl) => { const f = kFirst(key); return f < 0 ? null : firstRow + (f + dl - start); };
  panelSpan = panelLines ? { r0: firstRow + (panelLines.a - start), r1: firstRow + (panelLines.b - start) } : null;
  rowActs = [];
  for (const a of lineActs) if (a.line >= start && a.line < end) rowActs.push({ row: firstRow + (a.line - start), c0: margin + 1 + a.c0, c1: margin + 1 + a.c1, fn: a.fn });
  if (S.scroll) rowActs.push({ row: top + avail, c0: margin + 1, c1: margin + inner, fn: () => { S.scroll = 0; } });
  const chipRow = (k: number) => top + avail + k + 1;
  if (tRows.length) rowActs.push({ row: chipRow(taskTop), c0: margin + 1, c1: margin + inner, fn: () => { S.tasksOpen = !(S.tasksOpen ?? W >= 70); } });
  if (infoCols) {
    const row = infoRow === -2 ? rows.length : chipRow(infoRow);
    rowActs.push({ row, c0: margin + 2, c1: margin + 3 + infoCols, fn: () => { cycleMode(); } });
  }
  if (sheetTop >= 0 && S.pick) for (const b of sheetBtns) rowActs.push({ row: chipRow(sheetTop + 4 + b.row), c0: margin + 1 + b.c0, c1: margin + b.c0 + b.w, sheet: true, fn: b.fn });
  if (sheetTop >= 0 && S.sheetFor && !S.pick) {
    const m = S.sheetFor;
    if (m.role === "agent") REACTIONS.forEach((e, k) => rowActs.push({ row: chipRow(sheetTop + 2), c0: margin + 2 + k * 6, c1: margin + 6 + k * 6, sheet: true, fn: () => react(m, e) }));
    for (const b of sheetBtns) rowActs.push({ row: chipRow(sheetTop + 4 + b.row), c0: margin + 1 + b.c0, c1: margin + b.c0 + b.w, sheet: true, fn: b.fn });
  }
  if (replyRow >= 0) rowActs.push({ row: chipRow(replyRow), c0: margin + 1, c1: margin + inner, fn: () => { S.replyTo = null; } });
  const menuRow0 = rows.length - barRows - chipRows.length + 1 + menuTop;
  menu.forEach((c, k) => rowActs.push({ row: menuRow0 + k, c0: margin + 1, c1: margin + inner, fn: () => { S.input = c.name.startsWith("@") ? S.input.replace(AT_TOKEN, (_m, sp) => sp + c.name + (c.name.endsWith("/") ? "" : " ")) : c.name + " "; S.menuSel = 0; } }));
  // Send / stop button at the right end of the field's last text row.
  // Tapping a suggestion fills it in.
  if (!S.input && suggestion && !state.working && !prompt && !searchMode) rowActs.push({ row: plain ? rows.length - padBottom - shown.length + 1 : rows.length - 1, c0: margin + 1, c1: margin + inner - 6, fn: () => { S.input = suggestion; } });
  if (plain && state.working) rowActs.push({ row: rows.length - padBottom - shown.length - 1, c0: margin + inner - 6, c1: margin + inner, fn: stopAgent });
  if (!plain) rowActs.push({ row: rows.length - 1, c0: margin + inner - 4, c1: margin + inner, btn: true, fn: () => {
    if (S.input.trim() || attached.length) { const t = S.input; S.input = ""; send(t); } else if (state.working) stopAgent();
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
  if (sheetTop >= 0 && (S.sheetFor || S.pick)) {
    const c0 = margin + 2;
    if (S.sheetFor?.role === "agent" && !S.pick) {
      out += putPic(pillPic(36, T.chip), chipRow(sheetTop + 2), c0, 36, 1, 0, 1, -2);
      const k = REACTIONS.indexOf(reactions[S.sheetFor!.key] ?? "");
      if (k >= 0) out += putPic(pillPic(4, T.fill), chipRow(sheetTop + 2), c0 + 1 + k * 6, 4, 1, 0, 1, -1);
    }
    for (let r = 0; r < btnRows; r++) {
      const row = sheetBtns.filter((b) => b.row === r), lb = row[row.length - 1], pw = lb.c0 + lb.w - 1;
      out += putPic(pillPic(pw, T.chip), chipRow(sheetTop + 4 + r), c0, pw, 1, 0, 1, -2);
    }
  }
  if (trayImgs.length) {
    const trayTop = chipRow(trayStart + 1), c0 = margin + 1 + ind;
    const cols = trayImgs.length * (tileCols + 1);
    const tp = trayPic(trayImgs, tileCols, TRAY_ROWS);
    if (tp) out += putPic(tp, trayTop, c0, cols, TRAY_ROWS, 0, TRAY_ROWS, 0);
    trayImgs.forEach((im, i) => hits.push({ r0: trayTop, r1: trayTop + TRAY_ROWS - 1, c0: c0 + i * (tileCols + 1), c1: c0 + i * (tileCols + 1) + tileCols - 1, imgs: [...trayImgs.slice(i), ...trayImgs.slice(0, i)] }));
  }
  placedLast.clear(); placedNow.clear(); pidCount.clear();
  out = frameText + (out !== lastImg ? ((lastImg = out), "\x1b_Ga=d,d=a,q=2\x1b\\" + out) : "");
  const inputRow = (plain ? rows.length - padBottom : rows.length - 1) - (S.input ? shown.length - 1 - iv.row : 0);
  const inputCol = margin + ind + 1 + (S.input ? iv.col : 0);
  fieldMap = S.input ? { top: inputRow - iv.row, col: margin + ind + 1, lines: iv.lines } : null;
  return out + `${E}${inputRow};${inputCol}H${E}?25h`;
}

export const PROF = process.env.REXCHAT_PROF;
export let lastKind = "", lastOverlay = "", lastCursor = "", lastSize = "", lastFrameKey = "";
let lastStateRef: any = null, lastPromptRef: any = null, lastPanelRef: any = null, lastFootRef: any = null;
function frameSig(W: number, H: number, kind: string): string {
  const now = Date.now();
  const flash = S.flash && now < S.flashUntil ? S.flash : "";
  const workTick = state.working ? `${tick}|${state.since ? Math.floor((now - state.since) / 1000) : 0}` : "";
  return [
    W, H, kind, state.agent, state.msgs.length, state.msgs[state.msgs.length - 1]?.text.length || 0,
    state.working ? 1 : 0, state.steps, state.note,
    state.todos?.length || 0, state.trail?.length || 0, state.trail?.[state.trail.length - 1]?.s.length || 0, workTick,
    S.input, edCur, edAnchor ?? "", S.scroll, S.menuSel, S.tasksOpen ?? "",
    S.sheetFor?.key || "", S.pick ? `${S.pick.ref.key}:${S.pick.a?.dl}:${S.pick.a?.x}:${S.pick.b?.dl}:${S.pick.b?.x}:${S.pick.done ? 1 : 0}` : "",
    S.replyTo?.key || "", flash, agyModel, agentTitle, agentError, suggestion,
    attached.length, pending.length, screenNotes.length,
    searchMode ? `1:${search.q}:${search.idx}:${search.jump ? 1 : 0}` : "0",
    preview ? `${preview.idx}:${preview.imgs.length}` : "",
    themeKey(), chatStyle, showThinking ? 1 : 0, welcomed ? 1 : 0, updateNote,
    openCode.size, expandedSteps.size, Object.keys(reactions).length, stackFront.size ? [...stackFront.values()].join(",") : "",
  ].join("\u001f");
}
// Select Text: the message as a page on the device showing this pane, where the system's own
// selection follows the text rather than screen cells.
function selectText(m: MsgRef) {
  S.flash = "Opening the message…"; S.flashUntil = Date.now() + 5000;
  const pics = m.role === "agent" ? agentPhotos(m.text).map((im) => (existsSync(im.src) ? im.src : im.png)) : [];
  void openPreview(m.text, m.role === "agent" ? state.agent : "You", pics).then((ok) => {
    S.flash = ok ? "" : "Couldn't open it: no device is showing this pane";
    S.flashUntil = Date.now() + 4000; S.lastFrame = ""; draw();
  });
}
export function draw() {
  if (S.suspended) return;
  if (S.strip) return drawStrip(); // a photo finishing its conversion asks for a redraw
  const t0 = performance.now();
  // Read the size fresh every frame: a resize signal can go missing (the iPhone keyboard
  // closing, say), which left the old, shorter frame on screen.
  let W = process.stdout.columns || 80, H = process.stdout.rows || 24;
  try { const ws = process.stdout.getWindowSize?.(); if (ws?.[0] && ws?.[1]) [W, H] = ws; } catch {}
  if (`${W}x${H}` !== lastSize) { if (lastSize) { S.lastFrame = ""; process.stdout.write(E + "16t"); } lastSize = `${W}x${H}`; }
  const kind = preview ? "preview" : graphics() ? "gfx" : "text";
  // Fast skip when nothing that affects this frame changed (idle loop ticks cost ~0ms).
  const sig = frameSig(W, H, kind);
  const refsSame = state === lastStateRef && prompt === lastPromptRef && panel === lastPanelRef && foot === lastFootRef;
  if (S.lastFrame !== "" && kind === lastKind && refsSame && sig === lastFrameKey && selectionOverlay() === lastOverlay) return;
  lastFrameKey = sig; lastStateRef = state; lastPromptRef = prompt; lastPanelRef = panel; lastFootRef = foot;
  // lastFrame = "" anywhere means "repaint everything" (resize, theme, errors, new cell size).
  // lastImg starts as something no frame produces, so the first frame always clears old images,
  // even when it has none of its own (switching to the plain look).
  if (S.lastFrame === "" || kind !== lastKind) { painted = []; paintedTitle = ""; lastImg = "\0"; lastOverlay = ""; }
  lastKind = kind; S.lastFrame = "drawn";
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

export function drawThread(W: number, H: number): string {
  // Very wide windows cap at 160 columns, centred, so your bubbles and the replies stay within one glance.
  const margin = W > 166 ? Math.floor((W - 160) / 2) : W >= 100 ? 3 : 1;
  const inner = Math.max(24, W - margin * 2);
  const bubbleText = Math.max(12, Math.floor(inner * (W >= 100 ? 0.62 : 0.78)) - 4);
  const msgs = state.msgs;
  const live = state.working && msgs.length && msgs[msgs.length - 1].role === "agent" ? msgs[msgs.length - 1] : null;
  // A send is confirmed once any user message at or after it reaches the transcript.
  prunePending(msgs);

  type Item = { role: Role; text: string; at?: number; pending?: boolean; steps?: string[]; trail?: Trail; helper?: Helper };
  const items: Item[] = msgs.map((m) => ({ role: m.role, text: m.text, at: m.at, trail: m.trail, helper: m.helper }));
  for (const p of pending) items.push({ role: "user", text: p.text, at: p.at, pending: true });
  addScreenNotes(items);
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
    if (m.role === "event" && m.helper) { body.push("", ...helperRows(m.helper, inner - 2).map((r) => "  " + r), ""); return; }
    if (m.role === "event") { body.push("", fg(T.sub) + center(`── ${m.text} ──`, inner) + C.reset, ""); return; }
    const next = items[i + 1], prev = items[i - 1];
    if (m.at && (!prevAt || m.at - prevAt > 15 * 60 * 1000)) { body.push(""); body.push(fg(T.sub) + center(dayStamp(m.at), inner) + C.reset); }
    if (m.at) prevAt = m.at;
    if (prev && prev.role !== m.role) body.push("");
    if (m.role === "user") {
      const { text, files } = splitMemo(m.text);
      const imgs = files.filter((f) => (f.kind === "image" || f.kind === "video") && f.path).map((f) => loadImg(f.path!)).filter(Boolean) as Img[];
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
        body.push(fg(T.sub) + rightAlign(receipt + (receipt === "Queued" && state.agent === "Claude" ? " · Ctrl+Enter sends now" : "") + " ", inner) + C.reset);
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
    const note = live ? noteOf(live.text) : ""; // text renderer
    const meta = [el, state.steps ? `${state.steps} step${state.steps === 1 ? "" : "s"}` : "", note].filter(Boolean).join(" · ");
    if (meta) body.push("  " + fg(T.sub) + clip(meta, inner - 3) + C.reset);
  }

  // Navigation bar: "‹ Terminal", centred name and status, hairline.
  const back = fg(T.blue) + "‹ Terminal" + C.reset;
  const titleRow = back + " ".repeat(Math.max(1, Math.floor((inner - vis(state.agent)) / 2) - vis("‹ Terminal"))) + C.bold + state.agent + C.reset;
  const subText = [foot.compacting ? "compacting…" : noteNow() || (state.working ? "typing…" : "Active"), infoText().text].filter(Boolean).join(" · ");
  const nav = [titleRow, center(fg(noteNow() ? T.orange : T.sub) + subText + C.reset, inner), fg(T.hair) + "─".repeat(inner) + C.reset];

  // Input bar: attachment chips, a rounded field, placeholder, and a send button.
  const fw = inner, iw = fw - 7;
  const iv = inputView(iw);
  const shown = S.input ? iv.shown : [""];
  const arrow = (S.input.trim() || attached.length ? fg(T.blue) : fg(T.hair)) + "⬆" + C.reset;
  const edge = fg(T.hair);
  const bar: string[] = [];
  if (attached.length) {
    const chips = attached.map((f) => `${bg(T.chip)}${fg(T.text)} ${ICONS[f.kind]} ${f.name}${f.bytes !== undefined ? ` · ${fmtBytes(f.bytes)}` : ""} ${C.reset}`).join(" ");
    bar.push(" " + clip(chips, fw - 14) + "  " + fg(T.sub) + "⌫ removes" + C.reset);
  }
  bar.push(edge + "╭" + "─".repeat(fw - 2) + "╮" + C.reset);
  shown.forEach((l, i) => {
    const content = S.input ? l : fg(T.sub) + (lastPhotos.length ? "Message  ·  Ctrl+O views photos" : "Message") + C.reset;
    const last = i === shown.length - 1;
    bar.push(edge + "│" + C.reset + " " + content + " ".repeat(Math.max(0, fw - 4 - vis(content) - (last ? 2 : 0))) + (last ? arrow + " " : "") + edge + "│" + C.reset);
  });
  bar.push(edge + "╰" + "─".repeat(fw - 2) + "╯" + C.reset);

  const BOTTOM = W < 70 ? 3 : 1;
  const avail = Math.max(1, H - (nav.length + bar.length + BOTTOM));
  const maxScroll = Math.max(0, body.length - avail);
  if (first > 0 && S.scroll + avail * 2 > body.length) { tailN *= 2; return drawThread(W, H); }
  if (!S.scroll && !searchMode) tailN = TAIL;
  S.scroll = Math.min(S.scroll, maxScroll);
  const end = body.length - S.scroll, start = Math.max(0, end - avail);
  const view = body.slice(start, end);
  const padTop = avail - view.length;
  while (view.length < avail) view.unshift("");
  if (S.scroll) view[view.length - 1] = fg(T.blue) + center(`↓ ${S.scroll} lines below · PgDn`, inner) + C.reset;
  if (S.flash && Date.now() < S.flashUntil) nav[1] = fg(T.red) + center(S.flash, inner) + C.reset;

  const rows = [...nav, ...view, ...bar];
  let out = paintFrame(rows, margin, agentTitle || state.agent, H);
  // Photo cards: only those fully on screen are drawn.
  out += CLEAR_IMAGES;
  hits = [];
  const rowOf = (line: number) => nav.length + padTop + (line - start) + 1;
  let pid = 1;
  for (const c of cards) {
    if (c.line < start || c.line + c.rows + c.fan > end - (S.scroll ? 1 : 0)) continue;
    const top = rowOf(c.line), left = margin + c.x + 1;
    for (let k = c.fan; k >= 1; k--) {
      const im = c.imgs[k];
      out += transmit(im) + place(im, top + c.fan - k, left + k * 2, c.cols, c.rows, -k, pid++);
    }
    out += transmit(c.imgs[0]) + place(c.imgs[0], top + c.fan, left, c.cols, c.rows, 0, pid++);
    hits.push({ r0: top, r1: top + c.fan + c.rows, c0: left, c1: left + c.cols + c.fan * 2, imgs: c.imgs });
  }
  const inputRow = rows.length - 1 - (S.input ? shown.length - 1 - iv.row : 0);
  const inputCol = margin + 3 + (S.input ? iv.col : 0);
  fieldMap = S.input ? { top: inputRow - iv.row, col: margin + 3, lines: iv.lines } : null;
  return out + `${E}${inputRow};${inputCol}H${E}?25h`;
}
export let rowMsg = new Map<number, string>();
export let rowRef = new Map<number, MsgRef>();
// The line at the top of a scrolled-up thread (its message, line within it, row from the top) and
// the scroll it was drawn at, so the next frame can keep it in place.
let anchor: { key: string; dl: number; off: number; scroll: number; avail: number } | null = null;
// Each screen row's message line, for tap-to-select, and the reverse.
export let rowDl = new Map<number, { key: string; dl: number }>();
export let lineRow: (key: string, dl: number) => number | null = () => null;
// The open panel's rows on screen, so the wheel over it moves its selection.
export let panelSpan: { r0: number; r1: number } | null = null;
export let rowActs: { row: number; c0: number; c1: number; fn: () => void; sheet?: boolean; btn?: boolean }[] = [];
export const expandedSteps = new Set<string>();
export let threadRows: [number, number] = [0, 0];
// What chat mode shows under the field: Claude's mode, model and effort, and background work.
export function infoText(): { text: string; modeCols: number } {
  const agy = state.agent === "Antigravity";
  const mode = !foot.mode ? "" : state.agent === "Claude" ? modeLabel(foot.mode) : agy ? foot.mode : "";
  const model = agy ? agyModel : state.model ? state.model + (state.effort ? " · " + state.effort : "") : "";
  const rest = [model, ...foot.extras, updateNote].filter(Boolean).join(" · ");
  return { text: [mode, rest].filter(Boolean).join(" · "), modeCols: vis(mode) };
}
// The task list, above the field: one line folded (done/total and the current task), or every task.
export function taskRows(width: number, phone: boolean): string[] {
  const td = state.todos || [];
  if (!td.length || (td.every((t) => t.status === "completed") && !state.working)) return [];
  const done = td.filter((t) => t.status === "completed").length, cur = td.find((t) => t.status === "in_progress");
  const open = S.tasksOpen ?? !phone;
  const rows = [clip(fg(T.sub) + (open ? "▾" : "▸") + ` Tasks ${done}/${td.length}` + C.reset + (cur && !open ? "  " + fg(T.blue) + (cur.active || cur.text) + C.reset : ""), width)];
  if (open) for (const t of td.slice(0, 10)) rows.push(clip(
    t.status === "completed" ? fg(T.sub) + "  ✓ \x1b[9m" + t.text + C.reset
      : t.status === "in_progress" ? fg(T.blue) + C.bold + "  ◼ " + (t.active || t.text) + C.reset
      : fg(T.text) + "  ◻ " + t.text + C.reset, width));
  if (open && td.length > 10) rows.push(fg(T.sub) + `    +${td.length - 10} more` + C.reset);
  return rows;
}
