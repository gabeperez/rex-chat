// Text helpers: visible width, attachments in a message, Markdown to styled terminal lines, wrapping
// and clipping, and times.
import { statSync } from "fs";
import { linkText } from "./gfx.ts";
import { HOME } from "./state.ts";
import { DARK, T, fg } from "./theme.ts";

// ---------- rendering ----------
export const E = "\x1b[";
export const C = { youBg: E + "48;5;236m" + E + "38;5;255m", reset: E + "0m", dim: E + "2m", bold: E + "1m", you: E + "38;5;75m", agent: E + "38;5;214m", work: E + "38;5;114m", gray: E + "38;5;244m", inv: E + "7m" };
export const ESC_RE = /\x1b\[[0-9;]*m/g;
export const WIDE = /\p{Extended_Pictographic}/u;
export const vis = (s: string) => { let n = 0; for (const ch of s.replace(ESC_RE, "")) n += WIDE.test(ch) ? 2 : ch === "\uFE0F" ? 0 : 1; return n; };

// ---------- attachments ----------
// Pasted file paths (backslash-escaped spaces allowed), file:// URLs and Claude's [Image #N] markers.
export const PATH_RE = /(?:file:\/\/)?(?:~|\/(?:Users|private|tmp|var|Volumes|home))(?:\\ |[^\s\\])+?\.[A-Za-z0-9]{1,8}(?=$|[\s,;:)\]'"])/g;
export const IMAGE_EXT = /\.(png|jpe?g|gif|heic|heif|webp|bmp|tiff?|svg)$/i;
export const VIDEO_EXT = /\.(mov|mp4|m4v|webm|avi|mkv)$/i;
export type Attach = { kind: "image" | "video" | "file"; name: string; bytes?: number; path?: string };
export function splitAttachments(text: string): { text: string; files: Attach[] } {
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
// Markdown link text -> URL, so a click on the text opens it.
export const links = new Map<string, string>();
// Markdown to styled terminal lines. Two private markers tell wrap() a line must not wrap:
// \u0002 = a code line (drawn on a darker panel, cut to width), \u0004 = a table row (cut to width).
export const CODE_MARK = "\u0002", ROW_MARK = "\u0004";
export const panelBg = () => (T === DARK ? "\x1b[48;2;24;24;26m" : "\x1b[48;2;250;250;252m");
export const chipBg = () => (T === DARK ? "\x1b[48;2;58;58;62m" : "\x1b[48;2;214;214;219m");
// Inline markdown: code spans, bold, italic, strikethrough, links.
export function inline(t: string): string {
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
      for (const c of code.slice(0, MAX)) out.push(CODE_MARK + panelBg() + " " + codeColor(c.replace(/\t/g, "  ")));
      if (n > MAX) out.push(CODE_MARK + panelBg() + " " + fg(T.sub) + `… ${n - MAX} more lines`);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(l)) {
      const raw: string[] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) { raw.push(lines[i]); i++; } i--;
      const rows = raw.filter((r) => !/^\s*\|?\s*:?-{2,}/.test(r)).map((r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => inline(c.trim())));
      const cols = Math.max(...rows.map((r) => r.length));
      const w = Array.from({ length: cols }, (_, k) => Math.max(...rows.map((r) => vis(r[k] || ""))));
      const pad = (c: string, k: number) => c + " ".repeat(Math.max(0, w[k] - vis(c)));
      rows.forEach((r, k) => {
        const cells = Array.from({ length: cols }, (_, j) => pad(r[j] || "", j));
        out.push(ROW_MARK + (k === 0 ? "\x1b[1m" + cells.join("   ") + "\x1b[22m" : cells.join("   ")));
        if (k === 0) out.push(ROW_MARK + fg(T.hair) + w.map((n) => "─".repeat(n)).join("───") + C.reset);
      });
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
    const body = clip(line.slice(1), width);
    return [body + " ".repeat(Math.max(0, width - vis(body))) + "\x1b[49m" + C.reset];
  }
  if (line.startsWith(ROW_MARK)) return [clip(line.slice(1), width)];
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
// The first n visible characters of a styled string (its escape codes kept), and the rest.
export const ESC_AT = new RegExp("^(?:" + ESC_RE.source + ")");
export function cutVis(s: string, n: number): [string, string] {
  let i = 0, k = 0;
  while (i < s.length && k < n) {
    const m = s.charCodeAt(i) === 27 ? s.slice(i).match(ESC_AT) : null;
    if (m) { i += m[0].length; continue; }
    i += String.fromCodePoint(s.codePointAt(i)!).length; k++;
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
    for (const ch of part) { if (n >= width - 1) return out + "…" + C.reset; out += ch; n++; }
  }
  return out;
}
// Wrap typed text at spaces, keeping each line's trailing space so the cursor lands right.
export function wrapInput(text: string, width: number): string[] {
  return text.split("\n").flatMap((p) => wrapLine(p, width));
}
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
