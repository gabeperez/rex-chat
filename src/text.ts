// Text helpers: visible width, attachments in a message, Markdown to styled terminal lines, wrapping
// and clipping, and times.
import { statSync } from "fs";
import { linkText } from "./gfx.ts";
import { HOME } from "./state.ts";
import { DARK, T, fg } from "./theme.ts";
import { escapePaths } from "./paths.ts";
import { memoize } from "./render.ts";

// ---------- rendering ----------
export const E = "\x1b[";
export const C = { youBg: E + "48;5;236m" + E + "38;5;255m", reset: E + "0m", dim: E + "2m", bold: E + "1m", you: E + "38;5;75m", agent: E + "38;5;214m", work: E + "38;5;114m", gray: E + "38;5;244m", inv: E + "7m" };
export const ESC_RE = /\x1b\[[0-9;]*m/g;
// Cells a character takes on screen: Japanese, Chinese and Korean text and emoji take two.
// Arrows and geometric shapes (U+2190..U+25FF, e.g. ▶, ◀, ◼, ◻) render as 1-cell glyphs in terminal
// fonts even though Unicode marks some of them Extended_Pictographic.
export const WIDE = /\p{Extended_Pictographic}/u;
export function charW(ch: string): number {
  const c = ch.charCodeAt(0);
  if (ch.length === 1 && c >= 32 && c < 127) return 1;
  if (ch === "\uFE0F") return 0;
  if (ch.length === 1 && c >= 0x2190 && c <= 0x25ff) return Math.min(2, Bun.stringWidth(ch));
  return WIDE.test(ch) ? 2 : Math.min(2, Bun.stringWidth(ch));
}
export function vis(s: string): number {
  if (!s) return 0;
  // Fast path for plain printable ASCII (no escape sequences, no wide chars).
  let ascii = true;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 32 || c >= 127) { ascii = false; break; }
  }
  if (ascii) return s.length;
  const clean = s.includes("\x1b") ? s.replace(ESC_RE, "") : s;
  let n = 0;
  for (const ch of clean) n += charW(ch);
  return n;
}

// ---------- attachments ----------
// Pasted file paths (shell-escaped, as a terminal types a dropped file: "\ ", "\("), file:// URLs and Claude's [Image #N] markers.
export const PATH_RE = /(?:file:\/\/)?(?:~|\/(?:Users|private|tmp|var|Volumes|home))(?:\\[^\n]|[^\s\\])+?\.[A-Za-z0-9]{1,8}(?=$|[\s,;:)\]'"`*>]|\.(?:\s|$))/g;
export const IMAGE_EXT = /\.(png|jpe?g|gif|heic|heif|webp|bmp|tiff?|svg)$/i;
export const VIDEO_EXT = /\.(mov|mp4|m4v|webm|avi|mkv)$/i;
export type Attach = { kind: "image" | "video" | "file"; name: string; bytes?: number; path?: string };
export function splitAttachments(text: string): { text: string; files: Attach[] } {
  text = escapePaths(text);
  const files: Attach[] = [];
  // A removed image or path leaves a \u0001 so only the space around it closes up; spaces the
  // person typed stay as they are.
  let t = text.replace(/\[Image #\d+\]/g, () => { files.push({ kind: "image", name: "" }); return "\u0001"; });
  t = t.replace(PATH_RE, (m) => {
    const path = m.replace(/^file:\/\//, "").replace(/\\(.)/g, "$1");
    const name = path.split("/").pop() || path;
    let bytes: number | undefined;
    try { bytes = statSync(path.replace(/^~/, HOME)).size; } catch {}
    files.push({ kind: IMAGE_EXT.test(name) ? "image" : VIDEO_EXT.test(name) ? "video" : "file", name, bytes, path: path.replace(/^~/, HOME) });
    return "\u0001";
  });
  return { text: t.replace(/[ \t]*\u0001[ \t\u0001]*/g, " ").replace(/^\s+|\s+$/g, ""), files };
}
export const ICONS = { image: "🖼", video: "🎬", file: "📄" } as const;
// Styled after Antigravity's CLI: "📎 1 image · 130 KB", "📎 2 images, 1 file · 1.4 MB".
export function attachLabel(files: Attach[]): string {
  const parts: string[] = [];
  for (const k of ["image", "video", "file"] as const) {
    const n = files.filter((f) => f.kind === k).length;
    if (n) parts.push(`${n} ${k}${n === 1 ? "" : "s"}`);
  }
  const sized = files.filter((f) => f.bytes !== undefined);
  const total = sized.reduce((t, f) => t + (f.bytes || 0), 0);
  return `📎 ${parts.join(", ")}${sized.length ? ` · ${fmtBytes(total)}` : ""}`;
}
export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

// Hide code: fenced blocks become one dim line; keep prose and lists.
// Code blocks and tables show as one-line cards; clicking the card copies what it stands for.
export const chips = new Map<string, string>();
export function chip(label: string, content: string): string {
  let l = label, k = 2;
  while (chips.has(l) && chips.get(l) !== content) l = `${label} (${k++})`;
  chips.set(l, content);
  return l;
}
// Long code blocks show their first lines and a "more lines" row; a tap on that row shows them all.
// The row's label -> the block (its code), and the blocks opened so far.
export const moreRows = new Map<string, string>();
export const openCode = new Set<string>();
// Markdown link text -> URL, so a click on the text opens it.
export const links = new Map<string, string>();
// Markdown to styled terminal lines. Two private markers tell wrap() a line must not wrap:
// \u0002 = a code line (drawn on a darker panel, cut to width), \u0004 = a row cut to width, and
// \u0005 = a whole table, laid out by wrap() once it knows the width.
export const CODE_MARK = "\u0002", ROW_MARK = "\u0004", TABLE_MARK = "\u0005";
export const panelBg = () => (T === DARK ? "\x1b[48;2;24;24;26m" : "\x1b[48;2;250;250;252m");
export const chipBg = () => (T === DARK ? "\x1b[48;2;58;58;62m" : "\x1b[48;2;214;214;219m");
// Inline markdown: code spans, bold, italic, strikethrough, links.
export function inline(t: string): string {
  const spans: string[] = [];
  t = t.replace(/`([^`]+)`/g, (_m, c) => { spans.push(c); return `\u0003${spans.length - 1}\u0003`; });
  // Links (named and bare) come out before styles: bold/italic add escape codes (with "[" and "m")
  // that would hide a bare URL inside **https://…** or corrupt underscores inside a URL.
  const named: string[] = [];
  t = t
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_m, x, u) => { links.set(x, u); named.push(linkText(x, u)); return `\u0006${named.length - 1}\u0006`; })
    .replace(/\[([^\]]+)\]\((?:file:\/\/)?[^)]+\)/g, "$1")
    .replace(/(^|[\s(<*`~_])(https?:\/\/[^\s)\]>"'*~`\x1b]+[^\s)\]>"'.,;:*~`\x1b])/g, (_m, p, u) => { named.push(linkText(u, u)); return `${p}\u0006${named.length - 1}\u0006`; });
  t = t
    .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, (_m, a, b) => `\x1b[1m${a ?? b}\x1b[22m`)
    .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\*)/g, (_m, p, a) => `${p}\x1b[3m${a}\x1b[23m`)
    .replace(/(^|\W)_([^_\s][^_]*?)_(?=\W|$)/g, (_m, p, a) => `${p}\x1b[3m${a}\x1b[23m`)
    .replace(/~~([^~]+)~~/g, "\x1b[9m$1\x1b[29m");
  return t.replace(/\u0006(\d+)\u0006/g, (_m, k) => named[+k]).replace(/\u0003(\d+)\u0003/g, (_m, k) => `${chipBg()}${spans[+k]}\x1b[49m`);
}
// A light touch of colour in code: comments dimmed, strings tinted.
export function codeColor(l: string): string {
  const str = T === DARK ? "\x1b[38;2;152;195;121m" : "\x1b[38;2;60;120;40m";
  const com = fg(T.sub);
  const m = l.match(/^(.*?)(\s(?:#|\/\/)\s.*|^\s*(?:#|\/\/).*)$/);
  let code = m ? m[1] : l, comment = m ? m[2] : "";
  code = code.replace(/("[^"]*"|'[^']*'|`[^`]*`)/g, `${str}$1${fg(T.text)}`);
  return fg(T.text) + code + (comment ? com + comment + fg(T.text) : "");
}
export function prose(text: string): string[] {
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
      const body = code.join("\n"), all = n <= MAX || openCode.has(body);
      for (const c of all ? code : code.slice(0, MAX)) out.push(CODE_MARK + panelBg() + " " + codeColor(c.replace(/\t/g, "  ")));
      if (!all) {
        let label = `… ${n - MAX} more lines · tap to show all`, k = 2;
        while (moreRows.has(label) && moreRows.get(label) !== body) label = `… ${n - MAX} more lines · tap to show all (${k++})`;
        moreRows.set(label, body);
        out.push(CODE_MARK + panelBg() + " " + fg(T.blue) + label);
      }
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
export function sgrOpen(s: string): string {
  let open = "";
  for (const m of s.matchAll(/\x1b\[([0-9;]*)m/g)) open = m[1] === "0" || m[1] === "" ? "" : open + m[0];
  return open;
}
export function wrap(line: string, width: number): string[] {
  if (line.startsWith(CODE_MARK)) {
    // A long code line wraps onto indented rows instead of being cut: a command has to be readable
    // whole. (Copying the block still gives the original line.)
    const fill = (r: string) => r + " ".repeat(Math.max(0, width - vis(r))) + "\x1b[49m" + C.reset;
    const rows: string[] = [];
    let cur = line.slice(1);
    for (let g = 0; vis(cur) > width && width > 8 && g < 200; g++) {
      let [head, rest] = cutVis(cur, width);
      // Break at the last space in the row's back half, so words and flags stay whole.
      const sp = head.replace(ESC_RE, "").lastIndexOf(" ");
      if (sp > width / 2) [head, rest] = cutVis(cur, sp + 1);
      rows.push(fill(head));
      cur = panelBg() + "   " + sgrOpen(head).replace(/\x1b\[49m/g, "") + rest;
    }
    rows.push(fill(cur));
    return rows;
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
export type Table = { a: string[]; r: string[][] };
export const TGAP = 3;
// Close a cell's styles before the padding, so bold or a link colour can't run into the next column.
export const closeCell = (s: string) => s + (/\x1b\[38/.test(s) ? fg(T.text) : "") + (/\x1b\[(?:1|2|3|9)m/.test(s) ? "\x1b[22;23;29m" : "");
export const NUMERIC = /^[(+\-−~≈<>]*[¥$€£]?\s?\d[\d.,]*\s?(?:%|[kKmMbB]|ms|s|h|MB|GB|KB|TB|x|×|pt|px)?\)?$/;
export function layTable(t: Table, width: number): string[] {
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
export function fitColumns(nat: number[], minW: number[], room: number): number[] {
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
export function shortest(rows: string[][], w: number[], minW: number[]): number[] {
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
export function tableCards(t: Table, width: number): string[] {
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
export const tablePlain = (line: string) => (JSON.parse(line.slice(1)) as Table).r.map((r) => r.map((c) => c.replace(ESC_RE, "")).join("  ")).join("\n");
// The first n visible characters of a styled string (its escape codes kept), and the rest.
export const ESC_AT = new RegExp("^(?:" + ESC_RE.source + ")");
export function cutVis(s: string, n: number): [string, string] {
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
export function clip(s: string, width: number): string {
  if (vis(s) <= width) return s;
  let out = "", n = 0;
  for (const part of s.split(/(\x1b\[[0-9;]*m)/)) {
    if (part.startsWith("\x1b[")) { out += part; continue; }
    for (const ch of part) { const w = charW(ch); if (n + w > width - 1) return out + "…" + C.reset; out += ch; n += w; }
  }
  return out;
}
// Wrap typed text at spaces, keeping each line's trailing space so the cursor lands right.
export function wrapLine(text: string, width: number): string[] {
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
export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export function stamp(ms: number): string {
  const d = new Date(ms), now = new Date();
  const same = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return same ? hm : `${MONTHS[d.getMonth()]} ${d.getDate()} ${hm}`;
}
export function fmtElapsed(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000)), m = Math.floor(s / 60), h = Math.floor(m / 60);
  return h ? `${h}h ${m % 60}m` : m ? `${m}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}
