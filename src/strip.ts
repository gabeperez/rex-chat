// The media strip: a short pane under an agent (rexchat strip --target BLOCK) that shows the
// photos, videos, files and links from its conversation, newest first. A tap opens one on the
// device you're using. It reads the same transcript as chat mode and never touches the agent.
import { existsSync, readFileSync, statSync } from "fs";
import { refreshSource, source } from "./app.ts";
import { CLEAR_IMAGES, type Img, cellH, cellW, graphics, loadCanvasImage, makePic, picSent, sendPic, setCellSize } from "./gfx.ts";
import { agentFiles, agentPhotos } from "./render.ts";
import { REX, S, type Msg } from "./state.ts";
import { C, E, VIDEO_EXT, clip, fmtBytes, vis } from "./text.ts";
import { T, bg, fg } from "./theme.ts";

export type Item =
  | { kind: "photo" | "video"; key: string; img: Img }
  | { kind: "file"; key: string; path: string; name: string; bytes: number }
  | { kind: "link"; key: string; url: string; label: string };

const URL_RE = /\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]+)\)|https?:\/\/[^\s<>"'`)\]]+/g;
export const hostOf = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return u; } };

// Everything worth opening in the agent's replies, newest first, each once.
export function stripItems(msgs: Msg[]): Item[] {
  const out: Item[] = [], seen = new Set<string>();
  const add = (it: Item) => { if (!seen.has(it.key)) { seen.add(it.key); out.push(it); } };
  for (let i = msgs.length - 1; i >= 0 && out.length < 80; i--) {
    const m = msgs[i];
    if (m.role !== "agent") continue;
    const text = m.text;
    const found: Item[] = [];
    for (const img of agentPhotos(text)) found.push({ kind: VIDEO_EXT.test(img.src) ? "video" : "photo", key: img.src, img });
    for (const f of agentFiles(text)) found.push({ kind: "file", key: f.path, path: f.path, name: f.name, bytes: f.bytes });
    for (const mm of text.matchAll(URL_RE)) {
      const url = (mm[2] || mm[0]).replace(/[.,;:!?]+$/, "");
      const named = mm[1] && mm[1] !== url ? mm[1].replace(/[*_`]/g, "") : "";
      // The host goes on the card's second line, so a bare link shows its path on the first.
      let path = ""; try { const u = new URL(url); path = decodeURIComponent(u.pathname + u.search).replace(/^\/|\/$/g, ""); } catch {}
      found.push({ kind: "link", key: url, url, label: named || path || hostOf(url) });
    }
    // Within one reply, keep the order it was written in.
    for (const it of found) add(it);
  }
  return out;
}

let items: Item[] = [], first = 0, hits: { c0: number; c1: number; r0: number; r1: number; it?: Item; filter?: Filter; page?: number }[] = [], lastFrame = "";
let cellsKnown = false, step = 1, lastSize = ""; // step: one row of tiles, what a swipe moves
type Filter = "all" | Item["kind"];
let filter: Filter = "all";
const FILTERS: [Filter, string][] = [["all", "All"], ["photo", "Photos"], ["video", "Videos"], ["file", "Files"], ["link", "Links"]];
const shown = () => (filter === "all" ? items : items.filter((x) => x.kind === filter));

const card = (it: Item) =>
  it.kind === "file" ? { icon: "📄", top: it.name, sub: fmtBytes(it.bytes) }
  : it.kind === "link" ? { icon: "🔗", top: it.label, sub: hostOf(it.url) }
  : { icon: it.kind === "video" ? "🎬" : "🖼", top: it.img.name, sub: it.kind };

// A video's length, read from its mvhd box (MP4 and QuickTime files), so no tools are needed.
const lengths = new Map<string, string>();
export function videoLength(path: string): string {
  if (lengths.has(path)) return lengths.get(path)!;
  let out = "";
  try {
    const st = statSync(path);
    if (st.size < 512e6) {
      const b = readFileSync(path), i = b.indexOf("mvhd");
      if (i > 4) {
        const v1 = b[i + 4] === 1;
        const scale = b.readUInt32BE(i + (v1 ? 24 : 16));
        const dur = v1 ? Number(b.readBigUInt64BE(i + 28)) : b.readUInt32BE(i + 20);
        if (scale) { const sec = Math.round(dur / scale); out = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`; }
      }
    }
  } catch {}
  lengths.set(path, out);
  return out;
}

// A picture cropped to a rounded square, the way a photo library shows them. Each photo is drawn
// once at one size and scaled to its tile: tiles drawn per size (the Mac's small ones, the phone's
// big ones) filled the picture memory Rex keeps per pane, and it dropped them.
const onScreen = new Set<number>(), inTerminal = new Set<number>(), retried = new Map<number, number>();
function tile(img: Img, row: number, col: number, cols: number, rows: number): string {
  const im = loadCanvasImage(img.png);
  if (!im || !im.width) return "";
  const pc = makePic(`t|${img.png}`, 128, 128, (g, W, H) => {
    g.save(); g.beginPath(); g.roundRect(0, 0, W, H, 6); g.clip();
    const sc = Math.max(W / im.width, H / im.height);
    g.drawImage(im, (W - im.width * sc) / 2, (H - im.height * sc) / 2, im.width * sc, im.height * sc);
    g.restore();
  });
  onScreen.add(pc.id); inTerminal.add(pc.id);
  return sendPic(pc) + `${E}${row};${col}H\x1b_Ga=p,i=${pc.id},p=1,c=${cols},r=${rows},C=1,z=-1,q=1\x1b\\`;
}
// Placements of pictures no longer on screen go at once; their data stays a while, so scrolling
// back and forth doesn't send them again, and goes after 20 seconds unseen or when many are held.
// (Deleting and resending on every scroll step made the tiles blink.)
const placed = new Set<number>(), seenAt = new Map<number, number>();
function tidyPictures(): string {
  let out = "";
  const now = Date.now();
  for (const id of onScreen) seenAt.set(id, now);
  for (const id of placed) if (!onScreen.has(id)) out += `\x1b_Ga=d,d=i,i=${id},q=2\x1b\\`;
  placed.clear(); for (const id of onScreen) placed.add(id);
  const idle = [...inTerminal].filter((id) => !onScreen.has(id)).sort((a, b) => (seenAt.get(a) ?? 0) - (seenAt.get(b) ?? 0));
  for (const id of idle) {
    if (now - (seenAt.get(id) ?? 0) < 20000 && inTerminal.size <= 36) continue;
    out += `\x1b_Ga=d,d=I,i=${id},q=2\x1b\\`; inTerminal.delete(id); picSent.delete(id); seenAt.delete(id);
  }
  return out;
}

export function drawStrip() {
  // Read fresh: a resize signal can go missing when the pane moves between devices.
  let W = process.stdout.columns || 80, H = process.stdout.rows || 7;
  try { const ws = process.stdout.getWindowSize?.(); if (ws?.[0] && ws?.[1]) [W, H] = ws; } catch {}
  if (`${W}x${H}` !== lastSize) { lastSize = `${W}x${H}`; lastFrame = ""; }
  const gfx = graphics() && cellsKnown;
  // Tall (a phone shows panes one at a time, so the strip gets the whole screen): a grid of square
  // tiles. Short (under the agent on a big screen): one row of them.
  const grid = H >= 14;
  const flash = S.flash && Date.now() < S.flashUntil ? S.flash : "";
  const list = shown();
  let out = "", imgs = "";
  hits = [];
  onScreen.clear();
  // The filters, as pills; a kind with nothing in it isn't offered.
  let pills = " ", pc = 2;
  for (const [f, name] of FILTERS) {
    const n = f === "all" ? items.length : items.filter((x) => x.kind === f).length;
    if (!n && f !== "all") continue;
    const lab = ` ${name} ${n} `;
    if (pc + vis(lab) > W - 1) break;
    pills += (f === filter ? bg(T.blue) + fg("255;255;255") + C.bold : bg(T.chip) + fg(T.text)) + lab + C.reset + " ";
    hits.push({ c0: pc, c1: pc + vis(lab) - 1, r0: grid ? 2 : 1, r1: grid ? 2 : 1, filter: f });
    pc += vis(lab) + 1;
  }
  const top = grid ? 4 : 2;
  const avail = Math.max(1, H - top + 1);
  // Tiles: square on screen. Cells are about twice as tall as wide, so a tile has half as many rows.
  const ratio = gfx ? cellW / cellH : 0.5;
  const perRow = grid ? Math.max(2, Math.min(6, Math.floor((W - 1) / 17))) : Math.max(1, Math.floor((W - 1) / (Math.round(avail / ratio) + 1)));
  const tc = grid ? Math.floor((W - 1 - perRow) / perRow) : Math.round(avail / ratio);
  const tr = grid ? Math.max(3, Math.round(tc * ratio)) : avail;
  const rowsFit = grid ? Math.max(1, Math.floor((avail + 1) / (tr + 1))) : 1;
  const page = perRow * rowsFit;
  first = Math.max(0, Math.min(first, Math.max(0, list.length - 1)));
  first -= first % perRow;
  step = perRow;
  for (let k = first; k < list.length && k < first + page; k++) {
    const it = list[k], n = k - first;
    const row = top + Math.floor(n / perRow) * (tr + 1), col = 2 + (n % perRow) * (tc + 1);
    if (gfx && (it.kind === "photo" || it.kind === "video")) {
      imgs += tile(it.img, row, col, tc, tr);
      if (it.kind === "video") {
        const len = videoLength(it.img.src);
        if (len) out += `${E}${row + tr - 1};${col + tc - vis(len) - 1}H${fg("255;255;255")}${C.bold}${len}${C.reset}`;
      }
    } else {
      // A card: the icon, the name over as many lines as fit, then the size or site.
      const c = card(it), words = wrapWords(c.top, tc - 2, Math.max(1, tr - 3));
      for (let r = 0; r < tr; r++) {
        const t = r === 0 ? ` ${c.icon}` : r - 1 < words.length ? ` ${words[r - 1]}` : r === tr - 1 ? ` ${clip(c.sub, tc - 2)}` : "";
        const sty = r === 0 || r - 1 < words.length ? fg(T.text) + (r ? C.bold : "") : fg(T.sub);
        // clip() ends a cut line with a reset; put the card's colours back after it.
        out += `${E}${row + r};${col}H${bg(T.chip)}${sty}${t.split(C.reset).join(C.reset + bg(T.chip) + sty)}${" ".repeat(Math.max(0, tc - vis(t)))}${C.reset}`;
      }
    }
    hits.push({ c0: col, c1: col + tc - 1, r0: row, r1: row + tr - 1, it });
  }
  const end = Math.min(list.length, first + page);
  const nav = list.length > page ? `‹ ${first + 1}-${end} of ${list.length} ›` : "";
  if (nav) { hits.push({ c0: W - vis(nav), c1: W - Math.ceil(vis(nav) / 2), r0: 1, r1: 1, page: -1 }, { c0: W - Math.ceil(vis(nav) / 2) + 1, c1: W, r0: 1, r1: 1, page: 1 }); }
  const note = flash || (items.length ? "" : "nothing yet");
  if (grid) out = `${E}1;1H ${C.bold}Media${C.reset}${fg(T.sub)}  ${clip(note, Math.max(0, W - 10 - vis(nav)))}${C.reset}${E}2;1H${pills}` + out;
  else out = `${E}1;1H${note ? ` ${fg(T.sub)}${clip(note, W - vis(nav) - 3)}${C.reset}` : pills}` + out;
  if (nav) out += `${E}1;${Math.max(1, W - vis(nav) + 1)}H${fg(T.blue)}${nav}${C.reset}`;
  out = `${E}H${E}2J` + out;
  // Compared without picture data or placement numbers, which change on every draw.
  const frame = out + imgs.replace(/\x1b_G(?:f=100|m=)[^\\]*\\/g, "").replace(/,p=\d+/g, "");
  if (frame === lastFrame) return;
  lastFrame = frame;
  process.stdout.write(tidyPictures() + out + imgs + `${E}?25l`);
}
// Words on up to `max` lines of `w` columns; the last line is cut with an ellipsis.
function wrapWords(t: string, w: number, max: number): string[] {
  const lines: string[] = [];
  let cur = "";
  for (const word of t.split(/(?<=[\s/_-])/)) {
    if (vis(cur + word) > w && cur) { lines.push(cur.trimEnd()); cur = ""; if (lines.length === max) break; }
    cur += word;
  }
  if (cur && lines.length < max) lines.push(cur.trimEnd());
  if (lines.length === max && vis(lines.join("")) < vis(t.replace(/\s+/g, ""))) lines[max - 1] = clip(lines[max - 1] + "…", w);
  return lines.map((l) => clip(l, w));
}
// Pictures the terminal no longer has (a device attached after they were sent, say) go again.
function resend() { picSent.clear(); lastFrame = ""; }

function open(args: string[], what: string) {
  S.flash = `Opening ${what}…`; S.flashUntil = Date.now() + 3000; drawStrip();
  Bun.spawn([REX, "open", ...args], { stdout: "ignore", stderr: "ignore" }).exited.then((code) => {
    if (code) { S.flash = "Couldn't open it: no device is showing this pane"; S.flashUntil = Date.now() + 4000; }
    drawStrip();
  });
}
function tap(x: number, y: number) {
  const h = hits.find((h) => x >= h.c0 && x <= h.c1 && y >= h.r0 && y <= h.r1);
  if (!h) return;
  if (h.filter) { filter = h.filter; first = 0; lastFrame = ""; drawStrip(); return; }
  if (h.page) { const n = hits.filter((x) => x.it).length || 1; first = Math.max(0, first + h.page * n); lastFrame = ""; drawStrip(); return; }
  const it = h.it!;
  if (it.kind === "link") open([it.url], hostOf(it.url));
  else if (it.kind === "file") existsSync(it.path) ? open([it.path], it.name) : ((S.flash = "That file is gone"), (S.flashUntil = Date.now() + 3000), drawStrip());
  else open([existsSync(it.img.src) ? it.img.src : it.img.png], it.kind);
}

// A swipe is a burst of scroll events: draw once it settles, not for every step.
let timer: ReturnType<typeof setTimeout> | null = null;
function soon() { if (!timer) timer = setTimeout(() => { timer = null; drawStrip(); }, 60); }

export function startStrip() {
  S.strip = true;
  cellsKnown = graphics(); // tests set the cell size up front
  process.stdout.write(`${E}?1049h${E}2J${E}?1002h${E}?1006h${E}?1004h${E}?25l${E}16t`);
  process.stdin.setRawMode?.(true);
  process.stdin.resume();
  const leave = () => { process.stdout.write(CLEAR_IMAGES.replace("d=a", "d=A") + `${E}?1002l${E}?1006l${E}?1004l${E}?1049l${E}?25h`); process.exit(0); };
  process.on("SIGTERM", leave); process.on("SIGHUP", leave);
  process.stdin.on("data", (d: Buffer) => {
    const s = d.toString("utf8");
    // Back on this pane (switching to it on a phone, say): paint everything again, pictures too.
    if (s.includes("\x1b[I")) resend();
    const cell = s.match(/\x1b\[6;(\d+);(\d+)t/);
    // Rex answers at start and after resizes; only a new cell size makes the tiles stale.
    if (cell) { if (+cell[2] !== cellW || +cell[1] !== cellH) { setCellSize(+cell[2], +cell[1]); resend(); } cellsKnown = true; lastFrame = ""; }
    for (const g of s.matchAll(/\x1b_G([^\x1b]*)\x1b\\/g)) {
      const id = g[1].match(/(?:^|,)i=(\d+)/);
      // A picture Rex no longer has goes again, at most once a second each.
      if (id && /ENOENT/.test(g[1]) && Date.now() - (retried.get(+id[1]) ?? 0) > 1000) { retried.set(+id[1], Date.now()); picSent.delete(+id[1]); lastFrame = ""; }
    }
    for (const m of s.matchAll(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g)) {
      const b = +m[1], x = +m[2], y = +m[3];
      if (b === 64 || b === 66) first = Math.max(0, first - step);
      else if (b === 65 || b === 67) first = Math.min(Math.max(0, shown().length - 1), first + step);
      else if (b === 0 && m[4] === "m") { tap(x, y); continue; }
      else continue;
      lastFrame = "";
    }
    if (s === "\x1b[D" || s === "\x1b[A") first = Math.max(0, first - step);
    if (s === "\x1b[C" || s === "\x1b[B") first = Math.min(Math.max(0, shown().length - 1), first + step);
    soon();
  });
  process.stdout.on("resize", () => { resend(); process.stdout.write(`${E}16t`); drawStrip(); });
  const tick = () => {
    try {
      refreshSource();
      if (source) {
        const next = stripItems(source.poll().msgs);
        if (next.map((x) => x.key).join("\n") !== items.map((x) => x.key).join("\n")) { if (next[0]?.key !== items[0]?.key) first = 0; items = next; }
      }
    } catch {}
    drawStrip();
  };
  tick();
  // The transcript is read where it left off, so a check is a stat and a short read.
  setInterval(tick, 1500);
}
