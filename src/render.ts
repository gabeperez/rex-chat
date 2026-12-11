import { Clock, Effect, FileSystem, Option, Ref } from "effect";
import { existsSync, readFileSync } from "fs";
import {
  attachLabel, bg, C, clip, E, ESC_RE, expandHome, fg, fmtBytes, fmtElapsed, ICONS, IMAGE_EXT, panelBgFor,
  PATH_RE, prose, short, splitAttachments, stamp, stepSummary, tailTrail, toCells, vis, workLines, wrap,
  type AgentState, type Attach, type ChatStyle, type Foot, type Img, type MarkdownContext, type MarkdownTheme,
  type Prompt, type Role, type SlashCmd, type ThemePref, type Todo, type TrailEntry,
} from "./parsers.ts";
import { AppConfig, appendLog, CommandsCatalog, crashText, PrefsStore } from "./platform.ts";
import { fieldStyles, inputView, type Editor, type FieldLine } from "./editor.ts";
import { CLEAR_IMAGES, FaviconService, fitImg, GraphicsCanvas, MediaService, placeImg, rgb, transmitB64, type CanvasTheme, type Pic } from "./assets.ts";

export interface Palette extends MarkdownTheme, CanvasTheme { readonly onBlue: string; readonly fill: string; readonly chip: string; readonly orange: string; readonly red: string }
export const DARK: Palette = { isDark: true, base: rgb(0, 0, 0), text: rgb(255, 255, 255), onBlue: rgb(255, 255, 255), blue: rgb(10, 132, 255), fill: rgb(0, 98, 220), gray: rgb(38, 38, 41), chip: rgb(44, 44, 46), sub: rgb(142, 142, 147), hair: rgb(56, 56, 58), orange: rgb(255, 159, 10), red: rgb(255, 69, 58) };
export const LIGHT: Palette = { isDark: false, base: rgb(255, 255, 255), text: rgb(0, 0, 0), onBlue: rgb(255, 255, 255), blue: rgb(0, 122, 255), fill: rgb(0, 98, 220), gray: rgb(233, 233, 235), chip: rgb(242, 242, 247), sub: rgb(142, 142, 147), hair: rgb(198, 198, 200), orange: rgb(255, 149, 0), red: rgb(255, 59, 48) };
const resolveTheme = (p: ThemePref, light: boolean) => p === "light" || (p === "auto" && light) ? LIGHT : DARK;
const selectCol = (T: Palette) => T.isDark ? rgb(38, 79, 140) : rgb(179, 215, 255), foundCol = () => rgb(255, 214, 10);
const center = (t: string, w: number) => " ".repeat(Math.max(0, Math.floor((w - vis(t)) / 2))) + t;
const rightAlign = (t: string, w: number) => " ".repeat(Math.max(0, w - vis(t))) + t;
export const modeLabel = (m: string) => (m === "plan" || m === "manual" ? "⏸ " : m === "default" ? "" : "⏵⏵ ") + (m === "default" ? "default mode" : /^(plan|auto|manual)$/.test(m) ? m + " mode" : m);

const linkCol = (c: string | null, T: Palette) => {
  if (!c) return T.blue;
  let [r, g, b] = c.split(";").map(Number); const to = T.isDark ? 255 : 0;
  for (let k = 0; k < 14 && (T.isDark ? (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 < 0.5 : (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 > 0.42); k++) { r += (to - r) * 0.15; g += (to - g) * 0.15; b += (to - b) * 0.15; }
  return rgb(Math.round(r), Math.round(g), Math.round(b));
};
const textBubble = (lines: readonly string[], fill: string, ink: string, tail: boolean, side: "left" | "right", edge: number) => {
  const tw = Math.max(1, ...lines.map(vis)), bw = tw + 4, sp = " ".repeat(Math.max(0, side === "right" ? edge - bw : edge)), cap = fg(fill);
  return [sp + cap + "▗" + "▄".repeat(bw - 2) + "▖" + C.reset, ...lines.map((l) => sp + bg(fill) + fg(ink) + "  " + l.split(C.reset).join(C.reset + bg(fill) + fg(ink)) + " ".repeat(tw - vis(l)) + "  " + C.reset), (!tail ? sp : side === "right" ? sp : sp.slice(1)) + cap + "▝" + "▀".repeat(bw - (tail ? 1 : 2)) + "▘" + C.reset];
};
const TIPS = ["Type and press Enter to message the agent. Shift+Enter adds a line.", "Esc or /code goes back to the terminal. Ctrl+A then C switches again.", "Type / for commands. Ctrl+F searches. Ctrl+T shows the agent's steps.", "Up in an empty field edits a queued message or your last one.", "/imessage or /plain picks the look. /light, /dark or /auto the colours.", "The agent's own shortcuts still work here. /welcome shows this again."];
const welcomeCard = (inner: number, T: Palette) => {
  const w = Math.max(24, Math.min(inner - 2, 76)), pad = " ".repeat(Math.max(0, Math.floor((inner - w) / 2))), row = (t: string, c: string) => pad + fg(T.sub) + "│ " + fg(c) + t + " ".repeat(Math.max(0, w - 4 - vis(t))) + fg(T.sub) + " │" + C.reset;
  return ["", pad + fg(T.sub) + "╭" + "─".repeat(w - 2) + "╮" + C.reset, row("Welcome to chat mode", T.text), row("", T.text), ...TIPS.flatMap((tip) => wrap(tip, w - 6).map((l, k) => row((k ? "  " : "• ") + l, T.text))), row("", T.text), row("This card goes away after your first message.", T.sub), pad + fg(T.sub) + "╰" + "─".repeat(w - 2) + "╯" + C.reset];
};
const dayStamps = new Map<string, string>();
const dayStamp = (ms: number, nowMs: number) => {
  const now = new Date(nowMs), k = `${Math.floor(ms / 60000)}|${now.toDateString()}`; let v = dayStamps.get(k);
  if (v === undefined) {
    if (dayStamps.size > 5000) dayStamps.clear();
    const d = new Date(ms), hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`, y = new Date(now); y.setDate(now.getDate() - 1);
    dayStamps.set(k, v = d.toDateString() === now.toDateString() ? `Today ${hm}` : d.toDateString() === y.toDateString() ? `Yesterday ${hm}` : `${d.toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric" })} ${hm}`);
  }
  return v;
};
const taskRows = (td: readonly Todo[], working: boolean, openPref: boolean | null, width: number, phone: boolean, T: Palette) => {
  if (!td.length || (td.every((t) => t.status === "completed") && !working)) return [];
  const done = td.filter((t) => t.status === "completed").length, cur = td.find((t) => t.status === "in_progress"), open = openPref ?? !phone;
  const rows = [clip(fg(T.sub) + (open ? "▾" : "▸") + ` Tasks ${done}/${td.length}` + C.reset + (cur && !open ? "  " + fg(T.blue) + (cur.active || cur.text) + C.reset : ""), width)];
  if (open) { for (const t of td.slice(0, 10)) rows.push(clip(t.status === "completed" ? fg(T.sub) + "  ✓ \x1b[9m" + t.text + C.reset : t.status === "in_progress" ? fg(T.blue) + C.bold + "  ◼ " + (t.active || t.text) + C.reset : fg(T.text) + "  ◻ " + t.text + C.reset, width)); if (td.length > 10) rows.push(fg(T.sub) + `    +${td.length - 10} more` + C.reset); }
  return rows;
};

export interface Hit { readonly r0: number; readonly r1: number; readonly c0: number; readonly c1: number; readonly imgs: readonly Img[] }
export interface StackHit extends Hit { readonly key: string }
export interface RowAction { readonly row: number; readonly c0: number; readonly c1: number; readonly run: () => void }
export interface Sel { readonly ax: number; readonly ay: number; readonly bx: number; readonly by: number }
export interface AppModel {
  readonly target: string; agent: AgentState; pending: { text: string; at: number }[]; attached: Attach[];
  input: string; scroll: number; flash: string; flashUntil: number; tick: number; idleSince: number; lastInputAt: number;
  focused: boolean; wasWorking: boolean; termIsLight: boolean; agentTitle: string; agyModel: string; agentError: string; suggestion: string;
  foot: Foot; prompt: Prompt | null; promptHold: number; cycling: boolean; tasksOpen: boolean | null;
  preview: { imgs: readonly Img[]; idx: number } | null; search: { active: boolean; q: string; idx: number; count: number; jump: boolean };
  menuSel: number; histAt: number; histText: string; rewindPick: string; sel: Sel | null; drag: { x: number; y: number; moved: boolean } | null;
  lastClick: { at: number; x: number; y: number }; wheelAt: number; wheelSwallow: boolean; draftReturned: boolean; tailN: number; fullRepaint: boolean;
  screenCells: string[][]; hits: Hit[]; stackHits: StackHit[]; lastPhotos: readonly Img[];
  rowMsg: Map<number, string>; rowActs: RowAction[]; threadRows: readonly [number, number];
  expandedSteps: Set<string>; stackFront: Map<string, number>; chips: Map<string, string>; links: Map<string, string>;
  // The message field's cursor and selection, and where its text sat on screen at the last draw.
  ed: Editor; fieldMap: { top: number; col: number; lines: FieldLine[] } | null; fieldDrag: boolean;
  // Shown under the field: an update is out, installing, or installed.
  updateNote: string;
}
export interface RenderCallbacks { choosePrompt: (i: number) => void; cycleMode: () => void; stopAgent: () => void; sendText: (t: string) => void }
export const TAIL_INITIAL = 12; const SPIN = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

export const infoTextOf = (m: AppModel) => {
  const agy = m.agent.agent === "Antigravity", mode = !m.foot.mode ? "" : m.agent.agent === "Claude" ? modeLabel(m.foot.mode) : agy ? m.foot.mode : "";
  const mdl = agy ? m.agyModel : m.agent.model ? m.agent.model + (m.agent.effort ? " · " + m.agent.effort : "") : "";
  return { text: [mode, [mdl, ...m.foot.extras, m.updateNote].filter(Boolean).join(" · ")].filter(Boolean).join(" · "), modeCols: vis(mode) };
};
export const slashMatchesOf = (m: AppModel, cmds: readonly SlashCmd[] | null) => {
  if (m.search.active || m.prompt || !/^\/\S*$/.test(m.input) || !cmds?.length) return [];
  const q = m.input.slice(1).toLowerCase(), first = cmds.filter((c) => c.name.slice(1).toLowerCase().startsWith(q));
  const all = [...first, ...cmds.filter((c) => !first.includes(c) && c.name.toLowerCase().includes(q))].slice(0, 6);
  if (m.menuSel >= all.length) m.menuSel = 0; return all;
};

export const makeRenderer = (m: AppModel, crashesRef: Ref.Ref<number>, requestShutdown: Effect.Effect<void>) => Effect.gen(function* () {
  const cfg = yield* AppConfig, fs = yield* FileSystem.FileSystem, prefsStore = yield* PrefsStore;
  const canvas = yield* GraphicsCanvas, media = yield* MediaService, favs = yield* FaviconService, catalog = yield* CommandsCatalog;
  let cb: RenderCallbacks = { choosePrompt: () => {}, cycleMode: () => {}, stopAgent: () => {}, sendText: () => {} };
  const memo = new Map<string, any>(), memoize = <T>(k: string, fn: () => T): T => { if (memo.has(k)) return memo.get(k); if (memo.size > 4000) memo.clear(); const v = fn(); memo.set(k, v); return v; };

  let painted: string[] = [], paintedTitle = "", lastImg = "\0", lastKind = "", lastOverlay = "", lastCursor = "", lastSize = "";
  const write = (s: string) => { process.stdout.write(s); };
  const txImg = (im: Img) => media.transmitted.has(im.id) ? "" : (media.transmitted.add(im.id), (() => { try { return transmitB64(im.id, readFileSync(im.png).toString("base64")); } catch { return ""; } })());
  const mdCtx = (T: Palette): MarkdownContext => ({
    theme: T,
    registerChip: (label, content) => { if (m.chips.size > 800) m.chips.clear(); let l = label, k = 2; while (m.chips.has(l) && m.chips.get(l) !== content) l = `${label} (${k++})`; m.chips.set(l, content); return l; },
    registerLink: (t, u) => { if (m.links.size > 800) m.links.clear(); m.links.set(t, u); },
    // Non-breaking icon slot, so wrapping never splits it from the link.
    formatLink: (t, u) => { const f = favs.getSync(u); return `${f?.img && canvas.isGraphicsActive() ? "\u00a0\u00a0" : ""}\x1b[4m${fg(linkCol(f?.rgb ?? null, T))}${t}\x1b[24m${fg(T.text)}`; },
  });
  const splitMemo = (t: string) => memoize(`s|${t}`, () => splitAttachments(t, cfg.home));
  const widest = (ls: readonly string[]) => memoize(`w|${ls.join("\u0000")}`, () => Math.max(1, ...ls.map(vis)));
  const agentPhotos = (t: string) => memoize(`ap|${t}`, () => [...new Set(t.match(PATH_RE) || [])].map((p) => expandHome(p.replace(/^file:\/\//, "").replace(/\\ /g, " "), cfg.home)).filter((p) => IMAGE_EXT.test(p) && existsSync(p)).map((p) => media.loadImgSync(p)).filter((x): x is Img => !!x));
  const stripPhotoPaths = (t: string) => memoize(`np|${t}`, () => t.replace(PATH_RE, (p) => { const f = expandHome(p.replace(/^file:\/\//, "").replace(/\\ /g, " "), cfg.home); return IMAGE_EXT.test(f) && existsSync(f) ? "" : p; }).replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim());
  const fmtLines = (tag: string, text: string, w: number, T: Palette, ctx: MarkdownContext) => memoize(`${tag}|${T.isDark ? "d" : "l"}|${w}|${text}`, () => {
    const ls = text ? prose(text, ctx).flatMap((l) => wrap(l, w)) : [];
    if (tag === "a") { while (ls.length && !ls[ls.length - 1].trim()) ls.pop(); while (ls.length && !ls[0].trim()) ls.shift(); return ls.length ? ls : [""]; }
    return ls;
  });
  const paintFrame = (rows: readonly string[], margin: number, title: string, H: number, T: Palette) => {
    const BASE = bg(T.base) + fg(T.text), pad = " ".repeat(margin); m.screenCells = rows.map((r) => toCells(pad + r));
    let out = title !== paintedTitle ? ((paintedTitle = title), `\x1b]0;${title}\x07`) : "";
    for (let i = 0; i < H; i++) { const seg = `${E}${i + 1};1H${BASE}${E}2K` + (i < rows.length ? BASE + pad + rows[i].split(C.reset).join(C.reset + BASE).replace(/\x1b\[49m/g, bg(T.base)) : ""); if (painted[i] !== seg) { out += seg; painted[i] = seg; } }
    painted.length = H; return out;
  };
  const selRange = (s: Sel) => s.ay < s.by || (s.ay === s.by && s.ax <= s.bx) ? { x0: s.ax, y0: s.ay, x1: s.bx, y1: s.by } : { x0: s.bx, y0: s.by, x1: s.ax, y1: s.ay };
  const selText = (s: Sel) => {
    const { x0, y0, x1, y1 } = selRange(s), ls = Array.from({ length: y1 - y0 + 1 }, (_, k) => { const y = y0 + k, c = m.screenCells[y - 1] || []; return c.slice(y === y0 ? x0 - 1 : 0, y === y1 ? x1 : c.length).join("").replace(/\s+$/, ""); });
    const rest = ls.slice(1).filter((l) => l.trim()), ind = rest.length ? Math.min(...rest.map((l) => l.match(/^ */)![0].length)) : 0;
    return [ls[0].trimStart(), ...ls.slice(1).map((l) => l.slice(ind))].join("\n").replace(/\n+$/, "");
  };
  const overlay = (T: Palette, gfx: boolean) => {
    if (m.preview) return ""; let out = "";
    if (m.sel) {
      const { x0, y0, x1, y1 } = selRange(m.sel), hi = T.isDark ? "48;2;38;79;140" : "48;2;179;215;255";
      for (let y = y0; y <= y1; y++) { const c = m.screenCells[y - 1] || [], a = y === y0 ? x0 : 1, b = Math.min(y === y1 ? x1 : c.length, c.length); if (b >= a) out += (gfx ? canvas.fillRect(selectCol(T), y, a, b - a + 1) : "") + `${E}${y};${a}H\x1b[${hi}m${fg(T.text)}${c.slice(a - 1, b).join("")}${C.reset}`; }
    }
    if (m.search.active && m.search.q) {
      const q = m.search.q.toLowerCase();
      for (let y = m.threadRows[0]; y <= m.threadRows[1]; y++) { const c = m.screenCells[y - 1]; if (!c) continue; const row = c.map((x) => x || "\u0001").join("").toLowerCase(); for (let i = row.indexOf(q); i >= 0; i = row.indexOf(q, i + q.length)) out += (gfx ? canvas.fillRect(foundCol(), y, i + 1, q.length) : "") + `${E}${y};${i + 1}H\x1b[48;2;255;214;10m\x1b[38;2;0;0;0m${c.slice(i, i + q.length).join("")}${C.reset}`; }
    }
    return out + (m.sel ? `${E}?25l` : "");
  };
  const drawPreview = (W: number, H: number, T: Palette) => {
    const pv = m.preview!, img = pv.imgs[pv.idx], box = fitImg(img, W - 6, H - 8), dw = Math.min(W - 4, 40);
    const rows = [`${fg(T.blue)}‹ Back${C.reset}` + " ".repeat(Math.max(1, Math.floor((W - 2) / 2) - 6 - Math.floor(vis(`${pv.idx + 1} of ${pv.imgs.length}`) / 2))) + `${C.bold}${pv.idx + 1} of ${pv.imgs.length}${C.reset}`, ...Array(Math.max(0, H - 2)).fill("")];
    rows[H - 4] = fg(T.sub) + center(clip(pv.imgs.length > 1 ? (pv.idx === 0 ? "Swipe up for the next photo · swipe down to close" : "Swipe up: next · swipe down: back") : "Swipe down to close", W - 4), W - 2) + C.reset;
    rows[H - 2] = center(bg(T.gray) + fg(T.blue) + C.bold + " ".repeat(Math.floor((dw - 4) / 2)) + "Done" + " ".repeat(Math.ceil((dw - 4) / 2)) + C.reset, W - 2);
    m.hits = [];
    return paintFrame(rows, 1, m.agentTitle || m.agent.agent, H, T) + CLEAR_IMAGES + txImg(img) + placeImg(img, 3 + Math.floor((H - 8 - box.rows) / 2), 1 + Math.floor((W - box.cols) / 2), box.cols, box.rows, 0, 9) + `${E}?25l`;
  };

  const drawThread = (W: number, H: number, T: Palette, now: number, style: ChatStyle, showThinking: boolean, welcomed: boolean, gfx: boolean): string => {
    const st = m.agent, ctx = mdCtx(T), plain = style === "plain", cellW = canvas.cellW() || 8, cellH = canvas.cellH() || 16;
    const margin = plain ? Math.max(0, Math.floor((W - Math.max(20, Math.min(W - 4, 110))) / 2)) : W > 166 ? Math.floor((W - 160) / 2) : W >= 100 ? 3 : gfx ? 0 : 1;
    const inner = plain ? Math.max(20, Math.min(W - 4, 110)) : Math.max(24, W - margin * 2), ind = plain ? 2 : gfx ? 6 : 2;
    const maxText = Math.max(10, Math.floor(inner * (W >= 100 ? 0.62 : W >= 70 ? 0.74 : 0.92)) - (gfx ? 6 : 4));
    const live = st.working && st.msgs[st.msgs.length - 1]?.role === "agent" ? st.msgs[st.msgs.length - 1] : null;
    if (st.working) m.idleSince = 0; else if (!m.idleSince) m.idleSince = now;
    m.pending = m.pending.filter((p) => { const sn = p.text.replace(PATH_RE, "").replace(/\s+/g, " ").trim().slice(0, 30); return !st.msgs.some((x) => x.role === "user" && (x.at ?? 0) >= p.at - 5000 && (!sn || x.text.replace(/\s+/g, " ").includes(sn))) && !(m.idleSince > 0 && now - m.idleSince > 15000 && now - p.at > 15000) && now - p.at < 600000; });

    type Item = { role: Role; text: string; at?: number; pending?: boolean; steps?: readonly string[]; trail?: readonly TrailEntry[]; live?: boolean };
    const items: Item[] = [
      ...st.msgs.filter((x) => !(x.role === "user" && /^\[Request interrupted by user/.test(x.text.trim()))).map((x) => ({ role: x.role, text: x.text, at: x.at, steps: x.steps, trail: x.trail })),
      ...m.pending.map((p) => ({ role: "user" as const, text: p.text, at: p.at, pending: true })),
      ...(showThinking && (st.working || st.msgs[st.msgs.length - 1]?.role === "user") && tailTrail(st.trail).length ? [{ role: "agent" as const, text: "", trail: tailTrail(st.trail), live: true }] : []),
    ];
    const lastUser = items.map((x) => x.role).lastIndexOf("user"), pbg = panelBgFor(T.isDark);
    const body: string[] = [], lineMsg: string[] = [], lineActs: { line: number; c0: number; c1: number; run: () => void }[] = [];
    const layers: { line: number; rows: number; col: number; cols: number; pc: Pic; z?: number; caps?: number }[] = [];
    const stacks: { line: number; rows: number; col: number; cols: number; key: string; imgs: readonly Img[] }[] = [];
    const strips: { line: number; rows: number; col: number; tc: number; imgs: readonly Img[] }[] = [];
    const cards: { line: number; rows: number; cols: number; x: number; fan: number; imgs: readonly Img[] }[] = [];
    m.lastPhotos = [];

    const pushBubble = (lines: readonly string[], side: "left" | "right", fill: string, ink: string, tail: boolean) => {
      if (!gfx) { body.push(...textBubble(lines, fill, ink, tail, side, side === "right" ? inner : 1)); return; }
      const tc = widest(lines), b = canvas.bubblePic(tc, 1, fill, side, tail), col = side === "right" ? inner - b.cols : 0;
      layers.push({ line: body.length, rows: lines.length + 2, col, cols: b.cols, pc: b.pc, z: -2, caps: lines.length }); body.push("");
      for (const l of lines) { const rbg = l.startsWith(pbg) ? pbg : bg(fill), sty = rbg + fg(ink); body.push(" ".repeat(Math.max(0, col + b.textOff - 1)) + sty + " " + l.split(C.reset).join(C.reset + sty).replace(/\x1b\[49m/g, rbg) + " ".repeat(Math.max(0, tc - vis(l))) + " " + C.reset); }
    };
    const pushPlain = (lines: readonly string[], side: "left" | "right") => {
      const w = side === "right" ? widest(lines) : 0, tint = bg(T.gray) + fg(T.text);
      for (const l of lines) body.push(side === "left" ? "  " + fg(T.text) + l.split(C.reset).join(C.reset + fg(T.text)) + C.reset : ((c) => " ".repeat(Math.max(0, inner - vis(c))) + tint + c.split(C.reset).join(C.reset + tint).replace(/\x1b\[49m/g, bg(T.gray)) + C.reset)(` ${l}${" ".repeat(Math.max(0, w - vis(l)))} `));
    };
    const lbl = (who: string, col: string, at?: number, tag = "") => `${fg(col)}${C.bold}${who}${C.reset}${at ? `${fg(T.sub)} · ${stamp(at, now)}${C.reset}` : ""}${tag ? `${fg(T.sub)} · ${tag}${C.reset}` : ""}`;
    const pushPhotos = (imgs: readonly Img[], side: "left" | "right" = "right") => {
      m.lastPhotos = imgs;
      if (!gfx) {
        const fan = Math.min(imgs.length - 1, 2), box = fitImg(imgs[0], Math.min(W >= 100 ? 34 : Math.floor(inner * 0.6), 40), 14);
        cards.push({ line: body.length, rows: box.rows, cols: box.cols, x: side === "left" ? 2 : Math.max(0, inner - box.cols - fan * 2 - 1), fan, imgs });
        body.push(...Array(box.rows + fan).fill(""), fg(T.sub) + (side === "left" ? "  " : "") + rightAlign((imgs.length > 1 ? `🖼 ${imgs.length} photos · click to view` : `🖼 ${imgs[0].name} · click to view`) + " ", side === "left" ? 0 : inner) + C.reset);
        return;
      }
      if (imgs.length > 1) {
        const TR = W < 70 ? 5 : 7, tc = Math.max(4, Math.round((TR * cellH) / cellW) - 1), per = Math.max(1, Math.floor((inner - 2) / (tc + 1)));
        for (let k = 0; k < imgs.length; k += per) { const row = imgs.slice(k, k + per); strips.push({ line: body.length, rows: TR, col: side === "left" ? 2 : inner - row.length * (tc + 1), tc, imgs: row }); body.push(...Array(TR).fill("")); if (k + per < imgs.length) body.push(""); }
        return;
      }
      const key = imgs.map((x) => x.id).join(","), box = fitImg(imgs[m.stackFront.get(key) ?? 0], Math.min(W >= 100 ? 36 : Math.floor(inner * 0.62), 44), 16);
      const cols = box.cols + Math.ceil((Math.min(imgs.length - 1, 2) * 9) / cellW);
      stacks.push({ line: body.length, rows: box.rows, col: side === "left" ? 2 : inner - cols - 1, cols, key, imgs });
      body.push(...Array(box.rows).fill(""));
    };

    if (m.search.active) m.tailN = Number.MAX_SAFE_INTEGER;
    const first = Math.max(0, items.length - m.tailN); let prevAt = items[first - 1]?.at || 0;
    items.forEach((it, i) => {
      if (i < first) return;
      if (it.role === "event") { body.push("", fg(T.sub) + center(`── ${it.text} ──`, inner) + C.reset, ""); return; }
      const from = body.length, next = items[i + 1], prev = items[i - 1], runEnd = !next || next.role !== it.role;
      if (plain) body.push("");
      else { if (it.at && (!prevAt || it.at - prevAt > 900000)) body.push("", fg(T.sub) + center(dayStamp(it.at, now), inner) + C.reset); if (it.at) prevAt = it.at; if (prev && prev.role !== it.role) body.push(""); }
      if (it.role === "user") {
        const { text, files } = splitMemo(it.text), imgs = files.filter((f) => f.kind === "image" && f.path).map((f) => media.loadImgSync(f.path!)).filter((x): x is Img => !!x), rest = files.filter((f) => !imgs.some((g) => g.src === f.path));
        if (plain) { const lab = lbl("You", T.blue, it.at, it.pending ? (st.working ? "queued" : "sending") : ""); body.push(" ".repeat(Math.max(0, inner - vis(lab))) + lab); }
        if (imgs.length) pushPhotos(imgs);
        if (rest.length) { if (plain) body.push(fg(T.sub) + rightAlign(`▸ ${clip(attachLabel(rest), inner - 4)} `, inner) + C.reset); else pushBubble([attachLabel(rest)], "right", T.chip, T.text, false); }
        const ls = fmtLines("u", text, plain ? Math.max(16, Math.floor(inner * 0.8)) - 2 : maxText, T, ctx);
        if (plain) pushPlain(ls, "right"); else { if (ls.length) pushBubble(ls, "right", T.fill, T.onBlue, runEnd); if (gfx && (ls.length || rest.length)) body.push(""); }
        if (!plain && i === lastUser) body.push(fg(T.sub) + rightAlign((it.pending ? (st.working ? "Queued" : "Sending…") : st.working || items.slice(i + 1).some((x) => x.role === "agent") ? "Read" : "Delivered") + "  ", inner) + C.reset);
      } else {
        if (plain) body.push(lbl(st.agent, T.orange, it.at, it.live && st.working ? "working" : it.live ? "stopped" : ""));
        let skip = false;
        if (showThinking && it.trail?.length) { const wl = workLines(it.trail, it.live ? -1 : it.trail.map((e) => e.k).lastIndexOf("note"), plain ? inner - 4 : Math.min(inner - 4, maxText + 6), ctx); wl.forEach((l) => body.push("  " + l)); if (it.live) skip = true; else if (plain && wl.length) body.push(""); }
        if (!skip) {
          const ph = agentPhotos(it.text), ls = fmtLines("a", ph.length ? stripPhotoPaths(it.text) : it.text, plain ? inner - 2 : maxText, T, ctx);
          if (plain) pushPlain(ls, "left"); else pushBubble(ls, "left", T.gray, T.text, runEnd && !ph.length);
          if (ph.length) { body.push(""); pushPhotos(ph, "left"); }
          if (!plain && gfx && runEnd) body.push("");
          if (!showThinking && runEnd && it.steps?.length) {
            const key = `${it.at}|${it.steps[0]}`, open = m.expandedSteps.has(key), lab = `${stepSummary(it.steps)} · ${open ? "hide" : "show"}`;
            lineActs.push({ line: body.length, c0: 2, c1: 2 + vis(lab), run: () => { open ? m.expandedSteps.delete(key) : m.expandedSteps.add(key); } });
            body.push("  " + fg(T.sub) + clip(lab, inner - 4) + C.reset, ...(open ? it.steps.map((s) => "    " + fg(T.sub) + clip(s, inner - 6) + C.reset) : []), ...(!plain ? [""] : []));
          }
        }
      }
      const pt = memoize(`p|${it.role}|${it.text}`, () => it.role === "user" ? splitMemo(it.text).text : prose(it.text, ctx).join("\n").replace(ESC_RE, "").replace(/[\u0002\u0004]/g, ""));
      for (let k = from; k < body.length; k++) lineMsg[k] = pt;
    });

    if (!welcomed) body.push(...welcomeCard(inner, T));
    if (m.prompt) {
      const pr = m.prompt, q = pr.question.flatMap((l, k) => wrap(k === 0 ? C.bold + l + C.reset : l, maxText)), ls = [...q, ...(q.length ? [""] : [])], optL: number[] = [];
      pr.options.forEach((o, k) => { optL.push(ls.length); wrap(`${k === pr.cur ? "›" : " "} ${o.n}. ${o.label}`, maxText).forEach((w, j) => ls.push((j ? "     " : "") + fg(T.blue) + w + C.reset)); if (o.desc) wrap(o.desc, maxText - 5).forEach((w) => ls.push("     " + fg(T.sub) + w + C.reset)); });
      if (body[body.length - 1]) body.push(""); if (plain) body.push(lbl(st.agent, T.orange, undefined, "needs you"));
      const f0 = plain ? body.length : body.length + 1;
      if (plain) pushPlain(ls, "left"); else pushBubble(ls, "left", T.gray, T.text, true);
      pr.options.forEach((_, k) => { for (let r = optL[k]; r < (k + 1 < optL.length ? optL[k + 1] : ls.length); r++) lineActs.push({ line: f0 + r, c0: 0, c1: maxText + 6, run: () => cb.choosePrompt(k) }); });
      body.push(...(gfx ? [""] : []), "  " + fg(T.sub) + "Tap an option or press its number" + C.reset, "");
    } else if (st.working && !plain) {
      const meta = [st.since ? fmtElapsed(now - st.since) : "", st.steps ? `${st.steps} step${st.steps === 1 ? "" : "s"}` : "", live?.steps?.[live.steps.length - 1] || live?.text.split("\n").find((l) => l.trim()) || ""].filter(Boolean).join(" · ");
      if (gfx) { layers.push({ line: body.length, rows: 3, col: 0, cols: 9, pc: canvas.typingPic(m.tick % 3, T) }); body.push("", " ".repeat(10) + fg(T.sub) + clip(meta, inner - 11) + C.reset, ""); }
      else body.push("", ...textBubble([[0, 1, 2].map((d) => (d === m.tick % 3 ? fg(T.text) : fg(T.sub)) + "●").join(" ") + C.reset], T.gray, T.text, true, "left", 1), ...(meta ? ["  " + fg(T.sub) + clip(meta, inner - 3) + C.reset] : []));
    }

    // The text renderer's iMessage look has an iOS navigation bar: "‹ Terminal" (click leaves), the
    // agent's name, then its state and mode/model centred under it; that row stands in for the info row.
    const textNav = !gfx && !plain, inf = infoTextOf(m);
    const nav = textNav ? [
      fg(T.blue) + "‹ Terminal" + C.reset + " ".repeat(Math.max(1, Math.floor((inner - vis(st.agent)) / 2) - vis("‹ Terminal"))) + C.bold + st.agent + C.reset,
      m.flash && now < m.flashUntil ? fg(T.red) + center(clip(m.flash, inner), inner) + C.reset
        : center(fg(st.note ? T.orange : T.sub) + clip([m.foot.compacting ? "compacting…" : st.note || (st.working ? "typing…" : "Active"), inf.text].filter(Boolean).join(" · "), inner) + C.reset, inner),
      fg(T.hair) + "─".repeat(inner) + C.reset,
    ] : W >= 70 ? [clip(`${C.bold}${st.agent}${C.reset}${fg(T.sub)} · chat${C.reset}` + (m.prompt || st.note ? `  ${fg(T.orange)}${m.prompt ? "needs you" : st.note}${C.reset}` : ""), inner)] : [];
    const chipRows = taskRows(st.todos || [], st.working, m.tasksOpen, inner - 2, W < 70, T).map((r) => "  " + r), tRowsLen = chipRows.length;
    const trayImgs = gfx ? m.attached.filter((f) => f.kind === "image" && f.path).map((f) => media.loadImgSync(f.path!)).filter((x): x is Img => !!x) : [];
    const TRAY_R = 4, tileCols = Math.max(4, Math.round((TRAY_R * cellH) / cellW)), others = m.attached.filter((f) => !(gfx && f.kind === "image" && f.path && media.loadImgSync(f.path)));
    if (trayImgs.length) { chipRows.push("", ...Array(TRAY_R).fill("")); chipRows[chipRows.length - 1] = " ".repeat(ind + 1 + trayImgs.length * (tileCols + 1) + 1) + fg(T.sub) + "click to view · ⌫ removes" + C.reset; }
    if (others.length) chipRows.push(" ".repeat(ind) + clip(others.map((f) => `${bg(T.chip)}${fg(T.text)} ${ICONS[f.kind]} ${f.name}${f.bytes !== undefined ? ` · ${fmtBytes(f.bytes)}` : ""} ${C.reset}`).join(" "), inner - 16) + (trayImgs.length ? "" : "  " + fg(T.sub) + "⌫ removes" + C.reset));
    const menu = slashMatchesOf(m, catalog.getCached(st.agent)); if (plain && menu.length) chipRows.push(""); const menuTop = chipRows.length;
    menu.forEach((c, k) => {
      if (plain) { const on = k === m.menuSel, w = inner - ind, panel = on ? bg(T.fill) : bg(T.gray), nw = Math.min(18, Math.max(...menu.map((x) => x.name.length))), row = clip(" " + (on ? fg(T.onBlue) : fg(T.blue)) + C.bold + c.name + "\x1b[22m" + " ".repeat(Math.max(0, nw - c.name.length)) + (c.desc ? "  " + (on ? fg(T.onBlue) : fg(T.sub)) + c.desc : ""), w - 1); chipRows.push(" ".repeat(ind) + panel + row.split(C.reset).join(C.reset + panel) + panel + " ".repeat(Math.max(0, w - vis(row))) + C.reset); }
      else chipRows.push(" ".repeat(ind) + (k === m.menuSel ? `\x1b[${T.isDark ? "48;2;44;44;46" : "48;2;229;229;234"}m` : "") + fg(T.text) + " " + clip(`${c.name}${c.desc ? "  " + fg(T.sub) + c.desc : ""}`, inner - 10) + " " + C.reset);
    });

    const fieldCols = plain ? inner - 3 : gfx ? inner - 9 : inner - 7;
    const iv = inputView(m, fieldCols, memoize(`fs|${m.input}`, () => fieldStyles(m.input)), { text: fg(T.text), sub: fg(T.sub), chip: T.isDark ? "\x1b[48;2;58;58;62m" : "\x1b[48;2;214;214;219m" });
    const shown = m.input ? iv.shown : [""], canSend = !!(m.input.trim() || m.attached.length);
    const mode: "send" | "stop" | "mic" = canSend ? "send" : st.working ? "stop" : "mic", ph = plain || textNav ? "Message" : "iMessage";
    const hintIdle = textNav ? (m.lastPhotos.length ? "Message  ·  Ctrl+O views photos" : "Message") : plain || W < 60 ? ph : st.working ? `${ph}  ·  Ctrl+C stops  ·  Ctrl+F search` : `${ph}  ·  / commands  ·  Ctrl+F search  ·  Esc terminal`;
    const bar = shown.map((l, i) => {
      const content = m.search.active ? fg(T.text) + "Search: " + m.search.q + C.reset + fg(T.sub) + (m.search.q ? `   ${m.search.count ? `${(m.search.idx % m.search.count) + 1} of ${m.search.count}` : "no matches"}  ·  Enter older  ·  Esc done` : "   type to find in this chat  ·  Esc done") + C.reset
        : m.input ? fg(T.text) + l + C.reset : m.suggestion && !st.working && !m.prompt ? fg(T.sub) + clip(m.suggestion, fieldCols - 8) + "  " + fg(T.hair) + "Tab" + C.reset : fg(T.sub) + hintIdle + C.reset;
      const fitL = m.input && !m.search.active ? content : clip(content, plain ? inner - 2 : gfx ? inner - 13 : inner - 6);
      if (plain) return (i === 0 ? fg(T.blue) + "›" + C.reset + " " : "  ") + fitL;
      if (gfx) return " ".repeat(6) + fitL;
      const last = i === shown.length - 1; return fg(T.hair) + "│" + C.reset + " " + fitL + " ".repeat(Math.max(0, inner - 4 - vis(fitL) - (last ? 2 : 0))) + (last ? (canSend ? fg(T.blue) : fg(T.hair)) + "⬆" + C.reset + " " : "") + fg(T.hair) + "│" + C.reset;
    });

    let infoRow = -1, infoCols = 0; const padBottom = plain ? 3 : 0;
    const alertLine = m.foot.compacting ? fg(T.orange) + "● Compacting the conversation…" : m.prompt ? fg(T.orange) + "● Waiting for your answer" : !st.working && m.agentError ? fg(T.red) + `● ${clip(`${st.agent}: ${m.agentError}`, inner - 4)}` : "";
    if (plain) {
      let status = alertLine ? alertLine + C.reset : st.working ? fg(T.blue) + `${SPIN[m.tick % SPIN.length]} Working${st.since ? " · " + fmtElapsed(now - st.since) : ""}${st.steps ? ` · ${st.steps} step${st.steps === 1 ? "" : "s"}` : ""}` + C.reset + (W < 70 ? "" : ((n) => n ? "  " + fg(T.sub) + n + C.reset : "")(live?.steps?.[live.steps.length - 1] || live?.text.split("\n").find((l) => l.trim()) || "")) : fg(T.sub) + "● Ready" + C.reset;
      if (m.foot.ctx) status += "  " + fg(T.orange) + `${m.foot.ctx} context left` + C.reset;
      if (W < 70 && (m.prompt || st.note)) status += "  " + fg(T.orange) + (m.prompt ? "needs you" : st.note) + C.reset;
      if (m.flash && now < m.flashUntil) status += "  " + fg(T.orange) + m.flash + C.reset;
      const stopLab = st.working ? "■ Stop" : "", cs = clip(status, inner - (stopLab ? stopLab.length + 2 : 0));
      status = cs + (stopLab ? " ".repeat(Math.max(2, inner - vis(cs) - stopLab.length)) + fg(T.red) + stopLab + C.reset : "");
      const rule = fg(T.hair) + "─".repeat(inner) + C.reset, keys = st.working ? (W < 60 ? "Ctrl+C stops · Esc terminal" : "Ctrl+C stops · / commands · Esc terminal") : W < 60 ? "/ commands · Esc terminal" : W < 90 ? "/ commands · Ctrl+F search · Esc terminal" : `/ commands · Ctrl+T ${showThinking ? "hide" : "show"} thinking · Ctrl+F search · Esc terminal`;
      const fits = (k: string) => W >= 70 && vis(inf.text) + vis(k) + 3 <= inner - 2, k2 = fits(keys) ? keys : fits("/ commands · Esc terminal") ? "/ commands · Esc terminal" : "";
      bar.unshift("", status, rule); bar.push(rule, "", "  " + clip(!inf.text ? fg(T.sub) + keys : fg(T.sub) + inf.text + (k2 ? " ".repeat(inner - 2 - vis(inf.text) - vis(k2)) + k2 : ""), inner - 2) + C.reset);
      infoRow = -2; infoCols = inf.modeCols;
    } else {
      bar.unshift(gfx ? "" : fg(T.hair) + "╭" + "─".repeat(inner - 2) + "╮" + C.reset); bar.push(gfx ? "" : fg(T.hair) + "╰" + "─".repeat(inner - 2) + "╯" + C.reset);
      const n = textNav ? alertLine || (m.foot.ctx ? fg(T.orange) + `● ${m.foot.ctx} context left` : "") : m.flash && now < m.flashUntil ? fg(T.orange) + m.flash : alertLine || (st.note ? fg(T.orange) + "● " + st.note : m.foot.ctx ? fg(T.orange) + `● ${m.foot.ctx} context left` : "");
      if (n) chipRows.push("  " + clip(n, inner - 4) + C.reset);
      if (inf.text && !textNav) { infoRow = chipRows.length; infoCols = inf.modeCols; chipRows.push("  " + fg(T.sub) + clip(inf.text, inner - 4) + C.reset); }
    }

    const top = nav.length, avail = Math.max(1, H - (top + chipRows.length + bar.length + (textNav ? (W < 70 ? 3 : 1) : W < 70 && !plain ? 2 : 0))), maxScroll = Math.max(0, body.length - avail);
    if (first > 0 && m.scroll + avail * 2 > body.length) { m.tailN *= 2; return drawThread(W, H, T, now, style, showThinking, welcomed, gfx); }
    if (!m.scroll && !m.search.active) m.tailN = TAIL_INITIAL;
    if (m.search.active && m.search.q) {
      const q = m.search.q.toLowerCase(), found: number[] = []; for (let k = body.length - 1; k >= 0; k--) if (body[k].replace(ESC_RE, "").toLowerCase().includes(q)) found.push(k);
      const jump = m.search.jump; m.search = { ...m.search, count: found.length, jump: false };
      if (jump && found.length) m.scroll = Math.max(0, Math.min(maxScroll, body.length - (found[m.search.idx % found.length] + Math.ceil(avail / 2))));
    } else if (m.search.count) m.search = { ...m.search, count: 0 };

    m.scroll = Math.min(m.scroll, maxScroll); m.threadRows = [top + 1, top + avail];
    const end = body.length - m.scroll, start = Math.max(0, end - avail), view = body.slice(start, end), padTop = avail - view.length;
    while (view.length < avail) view.unshift("");
    if (m.scroll) view[view.length - 1] = fg(T.blue) + center(`↓ ${m.scroll} lines below`, inner) + C.reset;

    const rows = [...nav, ...view, ...chipRows, ...bar], frameText = paintFrame(rows, margin, m.agentTitle || st.agent, H, T);
    m.hits = []; m.stackHits = []; m.rowMsg = new Map(); m.rowActs = [];
    const firstRow = top + padTop + 1, chipRow = (k: number) => top + avail + k + 1, visLines = end - start;
    for (let k = start; k < end; k++) if (lineMsg[k]) m.rowMsg.set(firstRow + (k - start), lineMsg[k]);
    for (const a of lineActs) if (a.line >= start && a.line < end) m.rowActs.push({ row: firstRow + (a.line - start), c0: margin + 1 + a.c0, c1: margin + 1 + a.c1, run: a.run });
    if (tRowsLen) m.rowActs.push({ row: chipRow(0), c0: margin + 1, c1: margin + inner, run: () => { m.tasksOpen = !(m.tasksOpen ?? W >= 70); } });
    if (infoCols) m.rowActs.push({ row: infoRow === -2 ? rows.length : chipRow(infoRow), c0: margin + 2, c1: margin + 3 + infoCols, run: () => cb.cycleMode() });
    menu.forEach((c, k) => m.rowActs.push({ row: chipRow(menuTop + k), c0: margin + 1, c1: margin + inner, run: () => { m.input = c.name + " "; m.menuSel = 0; } }));
    if (!m.input && m.suggestion && !st.working && !m.prompt && !m.search.active) m.rowActs.push({ row: plain ? rows.length - padBottom - shown.length + 1 : rows.length - 1, c0: margin + 1, c1: margin + inner - 6, run: () => { m.input = m.suggestion; } });
    if (plain && st.working) m.rowActs.push({ row: rows.length - padBottom - shown.length - 1, c0: margin + inner - 6, c1: margin + inner, run: () => cb.stopAgent() });
    if (!plain) m.rowActs.push({ row: rows.length - 1, c0: margin + inner - 5, c1: margin + inner, run: () => { if (m.input.trim() || m.attached.length) { const t = m.input; m.input = ""; cb.sendText(t); } else if (st.working) cb.stopAgent(); } });

    let imgOut = "";
    if (gfx) {
      for (const L of layers) { const rt = L.line - start, fr = Math.max(0, -rt), to = Math.min(L.rows, visLines - rt); if (L.caps !== undefined) for (const [ln, pr] of [[0, 0], [L.caps + 1, 2]] as const) { const r = rt + ln; if (r >= 0 && r < visLines) imgOut += canvas.putPic(L.pc, firstRow + r - pr, margin + L.col + 1, L.cols, 3, pr, pr + 1, L.z ?? -1); } else imgOut += canvas.putPic(L.pc, firstRow + rt, margin + L.col + 1, L.cols, L.rows, fr, to, L.z ?? -1); }
      for (const s of stacks) { const rt = s.line - start, fr = Math.max(0, -rt), to = Math.min(s.rows, visLines - rt); if (to <= fr) continue; const front = m.stackFront.get(s.key) ?? 0, pc = canvas.stackPic(s.key, s.imgs, front, s.cols, s.rows, T); if (pc) imgOut += canvas.putPic(pc, firstRow + rt, margin + s.col + 1, s.cols, s.rows, fr, to, 0); const hit = { r0: firstRow + rt + fr, r1: firstRow + rt + to - 1, c0: margin + s.col + 1, c1: margin + s.col + 1 + s.cols, imgs: s.imgs.map((_, i) => s.imgs[(front + i) % s.imgs.length]) }; m.hits.push(hit); m.stackHits.push({ ...hit, key: s.key, imgs: s.imgs }); }
      for (const sp of strips) { const rt = sp.line - start; if (rt < 0 || rt + sp.rows > visLines) continue; const r0 = firstRow + rt, c0 = margin + 1 + sp.col, tp = canvas.trayPic(sp.imgs, sp.tc, sp.rows, T, false); if (tp) imgOut += canvas.putPic(tp, r0, c0, sp.imgs.length * (sp.tc + 1), sp.rows, 0, sp.rows, 0); sp.imgs.forEach((im, i) => m.hits.push({ r0, r1: r0 + sp.rows - 1, c0: c0 + i * (sp.tc + 1), c1: c0 + i * (sp.tc + 1) + sp.tc - 1, imgs: [im] })); }
      m.screenCells.forEach((cells, ri) => { const row = cells.map((c) => c || "\u0001").join(""), put = (i: number, u: string) => { const f = favs.getSync(u); if (f?.img && i >= 2 && row[i - 1] === "\u00a0" && row[i - 2] === "\u00a0") imgOut += canvas.putPic(canvas.favPic(favs.hostOf(u), f, T), ri + 1, i - 1, 2, 1, 0, 1, 0); }; for (const [text, u] of m.links) for (let i = row.indexOf(text); i >= 0; i = row.indexOf(text, i + 1)) put(i, u); for (const mt of row.matchAll(/https?:\/\/[^\s\u0001)\]>"']+/g)) put(mt.index!, mt[0].replace(/[.,;:]+$/, "")); });
      if (!plain) imgOut += canvas.putPic(canvas.composePic(inner, bar.length, mode, T), rows.length - bar.length + 1, margin + 1, inner, bar.length, 0, bar.length, -2);
      if (trayImgs.length) { const tTop = chipRow(tRowsLen + 1), c0 = margin + 1 + ind, tp = canvas.trayPic(trayImgs, tileCols, TRAY_R, T); if (tp) imgOut += canvas.putPic(tp, tTop, c0, trayImgs.length * (tileCols + 1), TRAY_R, 0, TRAY_R, 0); trayImgs.forEach((_, i) => m.hits.push({ r0: tTop, r1: tTop + TRAY_R - 1, c0: c0 + i * (tileCols + 1), c1: c0 + i * (tileCols + 1) + tileCols - 1, imgs: [...trayImgs.slice(i), ...trayImgs.slice(0, i)] })); }
      canvas.clearPlacementCounters();
    } else {
      let pid = 1;
      for (const c of cards) { if (c.line < start || c.line + c.rows + c.fan > end - (m.scroll ? 1 : 0)) continue; const topR = firstRow + (c.line - start), left = margin + c.x + 1; for (let k = c.fan; k >= 1; k--) imgOut += txImg(c.imgs[k]) + placeImg(c.imgs[k], topR + c.fan - k, left + k * 2, c.cols, c.rows, -k, pid++); imgOut += txImg(c.imgs[0]) + placeImg(c.imgs[0], topR + c.fan, left, c.cols, c.rows, 0, pid++); m.hits.push({ r0: topR, r1: topR + c.fan + c.rows, c0: left, c1: left + c.cols + c.fan * 2, imgs: c.imgs }); }
    }
    // The cursor sits where the editor says, which may be on an earlier line of the field.
    const inputRow = (plain ? rows.length - padBottom : rows.length - 1) - (m.input ? shown.length - 1 - iv.row : 0), fieldCol = margin + ind + 1;
    m.fieldMap = m.input && !m.search.active ? { top: inputRow - iv.row, col: fieldCol, lines: iv.lines } : null;
    return frameText + (imgOut !== lastImg ? ((lastImg = imgOut), CLEAR_IMAGES + imgOut) : "") + `${E}${inputRow};${fieldCol + (m.input ? iv.col : 0)}H${E}?25h`;
  };

  return {
    setCallbacks: (c: RenderCallbacks) => { cb = c; }, write, selText,
    clearMemo: (sub?: string) => { if (!sub) memo.clear(); else for (const k of memo.keys()) if (k.includes(sub)) memo.delete(k); },
    clearForStyle: Effect.sync(() => { memo.clear(); m.scroll = 0; write(`${E}0m${E}2J${CLEAR_IMAGES}`); m.fullRepaint = true; }),
    notify: (title: string, body: string) => Effect.sync(() => { if (!m.focused) { const b = short(body.replace(ESC_RE, ""), 120).replace(/[\x00-\x1f;]/g, " "); write(`\x1b]9;${title}: ${b}\x07\x1b]777;notify;${title};${b}\x07`); } }),
    survive: (err: unknown) => Effect.gen(function* () { appendLog(cfg.crashLogFile, `${new Date(yield* Clock.currentTimeMillis).toISOString()} ${crashText(err)}`); m.fullRepaint = true; if ((yield* Ref.updateAndGet(crashesRef, (n) => n + 1)) > 50) yield* requestShutdown; }),
    draw: Effect.gen(function* () {
      const t0 = performance.now(), now = yield* Clock.currentTimeMillis, prefs = yield* prefsStore.get, T = resolveTheme(prefs.theme, m.termIsLight);
      let W = process.stdout.columns || 80, H = process.stdout.rows || 24; try { const ws = process.stdout.getWindowSize?.(); if (ws?.[0] && ws?.[1]) [W, H] = ws; } catch {}
      if (`${W}x${H}` !== lastSize) { if (lastSize) { m.fullRepaint = true; write(E + "16t"); } lastSize = `${W}x${H}`; }
      const gfx = canvas.isGraphicsActive(), kind = m.preview ? "preview" : gfx ? "gfx" : "text";
      if (m.fullRepaint || kind !== lastKind) { painted = []; paintedTitle = ""; lastImg = "\0"; lastOverlay = ""; }
      lastKind = kind; m.fullRepaint = false;
      const runR = () => kind === "preview" ? drawPreview(W, H, T) : drawThread(W, H, T, now, prefs.style, prefs.showThinking, prefs.welcomed, gfx);
      let out = runR(), ov = overlay(T, gfx);
      if (ov !== lastOverlay) { painted = []; out = (gfx ? `\x1b_Ga=d,d=i,i=${canvas.swatch(selectCol(T)).id},q=2\x1b\\\x1b_Ga=d,d=i,i=${canvas.swatch(foundCol()).id},q=2\x1b\\` : "") + out.replace(/\x1b\[\d+;\d+H\x1b\[\?25[hl]$/, "") + runR(); ov = overlay(T, gfx); lastOverlay = ov; }
      const cur = out.match(/\x1b\[\d+;\d+H\x1b\[\?25[hl]$/)?.[0] || "", bodyStr = cur ? out.slice(0, -cur.length) : out;
      if (!bodyStr && cur === lastCursor) return;
      lastCursor = cur; write("\x1b[?2026h" + bodyStr + (bodyStr && ov ? ov : "") + cur + "\x1b[?2026l");
      if (Option.isSome(cfg.profilePath)) yield* fs.writeFileString(cfg.profilePath.value, `draw ${(performance.now() - t0).toFixed(1)}ms ${bodyStr.length}b\n`, { flag: "a" }).pipe(Effect.ignore);
    }),
  };
});
