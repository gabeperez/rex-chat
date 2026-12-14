// The media pane: a short pane under an agent (rexchat media --target BLOCK) that shows the
// photos, videos, files and links from its conversation, newest first. A tap opens one on the
// device you're using. It reads the same transcript as chat mode and never touches the agent.
import { existsSync, readFileSync, statSync } from "fs";
import { refreshSource, source } from "./app.ts";
import { fileColour, preview, whenPreviewReady } from "./cards.ts";
import { CLEAR_IMAGES, type Img, cellH, cellW, fav, graphics, loadCanvasImage, makePic, picSent, sendPic, setCellSize } from "./gfx.ts";
import { DOC_EXT, agentFiles, agentPhotos } from "./render.ts";
import { REX, S, type Msg, rs } from "./state.ts";
import { C, E, VIDEO_EXT, clip, fmtBytes, vis } from "./text.ts";
import { T, bg, fg } from "./theme.ts";

export type Item =
  | { kind: "photo" | "video"; key: string; img: Img }
  | { kind: "file"; key: string; path: string; name: string; bytes: number }
  | { kind: "link"; key: string; url: string; label: string; named: boolean };

// Files the pane lists: the documents chat shows as chips, plus notes and data files.
// Built on first use: render.ts and this file import each other, so DOC_EXT may not exist yet at load.
let paneFiles: RegExp | null = null;
const PANE_FILES = () => (paneFiles ??= new RegExp(DOC_EXT.source.replace("pdf|", "pdf|md|markdown|txt|json|ya?ml|toml|xml|log|"), "i"));
const URL_RE = /\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]+)\)|https?:\/\/[^\s<>"'`)\]]+/g;
export const hostOf = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return u; } };

// Everything worth opening in the agent's replies, newest first, each once.
export function stripItems(msgs: Msg[]): Item[] {
  const out: Item[] = [], seen = new Set<string>();
  const add = (it: Item) => { if (!seen.has(it.key)) { seen.add(it.key); out.push(it); } };
  for (let i = msgs.length - 1; i >= 0 && out.length < 80; i--) {
    const m = msgs[i];
    // The agent's replies, and what its helpers reported.
    const text = m.role === "agent" ? m.text : m.helper?.result || "";
    if (!text) continue;
    const found: Item[] = [];
    for (const img of agentPhotos(text)) found.push({ kind: VIDEO_EXT.test(img.src) ? "video" : "photo", key: img.src, img });
    for (const f of agentFiles(text, PANE_FILES())) found.push({ kind: "file", key: f.path, path: f.path, name: f.name, bytes: f.bytes });
    for (const mm of text.matchAll(URL_RE)) {
      const url = (mm[2] || mm[0]).replace(/[.,;:!?]+$/, "");
      const named = mm[1] && mm[1] !== url ? mm[1].replace(/[*_`]/g, "") : "";
      // The host goes on the card's second line, so a bare link shows its path on the first.
      let path = ""; try { const u = new URL(url); path = decodeURIComponent(u.pathname + u.search).replace(/^\/|\/$/g, ""); } catch {}
      found.push({ kind: "link", key: url, url, label: named || path || hostOf(url), named: !!named });
    }
    // Within one reply, keep the order it was written in.
    for (const it of found) add(it);
  }
  return out;
}

let items: Item[] = [], first = 0, hits: { c0: number; c1: number; r0: number; r1: number; it?: Item; filter?: Filter; page?: number }[] = [];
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
// once at one size and scaled to its tile, so it is sent once and only moved after that.
const inTerminal = new Set<number>(), retried = new Map<number, number>(), seenAt = new Map<number, number>();
function tilePic(img: Img) {
  const im = loadCanvasImage(img.png);
  if (!im || !im.width) return null;
  return makePic(`t|${img.png}`, 128, 128, (g, W, H) => {
    g.save(); g.beginPath(); g.roundRect(0, 0, W, H, 6); g.clip();
    const sc = Math.max(W / im.width, H / im.height);
    g.drawImage(im, (W - im.width * sc) / 2, (H - im.height * sc) / 2, im.width * sc, im.height * sc);
    g.restore();
  });
}
// A preview picture cropped to fill a card's middle; documents keep their top, photos their middle.
function previewPic(png: string, cols: number, rows: number, top: boolean) {
  const im = loadCanvasImage(png);
  if (!im || !im.width) return null;
  const w = 240, h = Math.max(8, Math.round((w * rows * cellH) / (cols * cellW)));
  return makePic(`c|${png}|${h}`, w, h, (g, W, H) => {
    g.save(); g.beginPath(); g.roundRect(0, 0, W, H, 4); g.clip();
    g.fillStyle = "#fff"; g.fillRect(0, 0, W, H);
    const sc = Math.max(W / im.width, H / im.height);
    g.drawImage(im, (W - im.width * sc) / 2, top ? 0 : (H - im.height * sc) / 2, im.width * sc, im.height * sc);
    g.restore();
  });
}
// A site's icon, square: two cells wide by one tall.
function iconPic(url: string) {
  const f = fav(url);
  if (!f?.img) return null;
  return makePic(`f|${hostOf(url)}`, 48, 48, (g, W, H) => {
    // A dark icon (GitHub's, say) would vanish on the dark band: give it a light circle.
    if (f.dark) { g.fillStyle = "#f2f3f5"; g.beginPath(); g.arc(W / 2, H / 2, W / 2, 0, Math.PI * 2); g.fill(); g.drawImage(f.img, W * 0.12, H * 0.12, W * 0.76, H * 0.76); }
    else g.drawImage(f.img, 0, 0, W, H);
  });
}
// A brand colour made dark enough for white text on it.
function band(c: string) {
  let [r, g, b] = c.split(";").map(Number);
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255, k = lum > 0.32 ? 0.32 / lum : 1;
  return `${Math.round(r * k)};${Math.round(g * k)};${Math.round(b * k)}`;
}

// What is on screen now: each row's text, and where each picture sits. A frame writes only what
// differs from the last one, the way chat mode paints: the screen is never cleared, a picture that
// didn't move isn't touched, and one that scrolled off only loses its placement. (Clearing the screen
// every frame dropped the pictures, so each scroll step sent them all again.)
let painted: string[] = [];
const placedAt = new Map<string, string>();
// A full repaint first takes every picture off the screen (keeping their data), so nothing from
// the old layout is left behind when the pane changes size or comes back into view.
let wipe = false;
function repaintAll() { painted = []; placedAt.clear(); wipe = true; }

export function drawStrip() {
  // Read fresh: a resize signal can go missing when the pane moves between devices.
  let W = process.stdout.columns || 80, H = process.stdout.rows || 7;
  try { const ws = process.stdout.getWindowSize?.(); if (ws?.[0] && ws?.[1]) [W, H] = ws; } catch {}
  if (`${W}x${H}` !== lastSize) { lastSize = `${W}x${H}`; repaintAll(); }
  const gfx = graphics() && cellsKnown;
  // Tall (a phone shows panes one at a time, so the strip gets the whole screen): a grid of square
  // tiles. Short (under the agent on a big screen): one row of them.
  const grid = H >= 14;
  const flash = S.flash && Date.now() < S.flashUntil ? S.flash : "";
  const list = shown();
  // Text goes into rows as pieces at columns; pictures into a list of placements.
  const segs: { col: number; s: string }[][] = Array.from({ length: H + 1 }, () => []);
  const put = (row: number, col: number, t: string) => { if (row >= 1 && row <= H) segs[row].push({ col, s: t }); };
  // Keyed "picture:placement", so one picture (a site's icon, say) can sit on several cards.
  const want = new Map<string, { pc: any; at: string }>();
  hits = [];
  // The filters, as pills; a kind with nothing in it isn't offered.
  const pillRow = grid ? 2 : 1;
  let pc = 2;
  for (const [f, name] of FILTERS) {
    const n = f === "all" ? items.length : items.filter((x) => x.kind === f).length;
    if (!n && f !== "all") continue;
    const lab = ` ${name} ${n} `;
    if (pc + vis(lab) > W - 1) break;
    put(pillRow, pc, (f === filter ? bg(T.blue) + fg("255;255;255") + C.bold : bg(T.chip) + fg(T.text)) + lab + C.reset);
    hits.push({ c0: pc, c1: pc + vis(lab) - 1, r0: pillRow, r1: pillRow, filter: f });
    pc += vis(lab) + 1;
  }
  const top = grid ? 4 : 2;
  const avail = Math.max(1, H - top + 1);
  // Tiles: square on screen. Cells are about twice as tall as wide, so a tile has half as many rows.
  const ratio = gfx ? cellW / cellH : 0.5;
  // Two columns between cards: about as wide as the one row between rows of them is tall.
  const GAP = 2;
  const perRow = grid ? Math.max(2, Math.min(6, Math.floor((W - 2 + GAP) / (16 + GAP)))) : Math.max(1, Math.floor((W - 2 + GAP) / (Math.round(avail / ratio) + GAP)));
  const tc = grid ? Math.floor((W - 2 - (perRow - 1) * GAP) / perRow) : Math.round(avail / ratio);
  const tr = grid ? Math.max(3, Math.round(tc * ratio)) : avail;
  const rowsFit = grid ? Math.max(1, Math.floor((avail + 1) / (tr + 1))) : 1;
  const page = perRow * rowsFit;
  first = Math.max(0, Math.min(first, Math.max(0, list.length - 1)));
  first -= first % perRow;
  step = perRow;
  // Item k always has the same place in the grid; scrolling only changes which rows are shown.
  for (let k = first; k < list.length && k < first + page; k++) {
    const it = list[k], n = k - first;
    const row = top + Math.floor(n / perRow) * (tr + 1), col = 2 + (n % perRow) * (tc + GAP);
    const pic = gfx && (it.kind === "photo" || it.kind === "video") ? tilePic(it.img) : null;
    if (pic) {
      want.set(`${pic.id}:${n + 1}`, { pc: pic, at: `${row};${col};${tc};${tr}` });
      if (it.kind === "video") {
        const len = videoLength(it.img.src);
        if (len) put(row + tr - 1, col + tc - vis(len) - 1, `${fg("255;255;255")}${C.bold}${len}${C.reset}`);
      }
    } else {
      // A card: a band in the site's or file type's colour with its icon and name, then a preview
      // (the page's image, or the file's first page) when there is one, then the title and details.
      const link = it.kind === "link", f = link ? fav(it.url) : null;
      const pv = it.kind === "link" ? preview("link", it.url) : it.kind === "file" ? preview("file", it.path) : null;
      const colour = band(link ? f?.rgb || "88;98;112" : fileColour(it.kind === "file" ? it.name : ""));
      const ext = it.kind === "file" ? (it.name.split(".").pop() || "").toUpperCase() : "";
      const head = link ? hostOf(it.url) : ext ? `${ext} file` : "";
      const icon = gfx && link ? iconPic(it.url) : null;
      const lead = icon ? "    " : ` ${link ? "🔗" : /^HTML?$/.test(ext) ? "🌐" : "📄"} `;
      put(row, col, `${bg(colour)}${fg("255;255;255")}${C.bold}${lead}${clip(head, tc - vis(lead) - 1)}${" ".repeat(Math.max(0, tc - vis(lead) - vis(clip(head, tc - vis(lead) - 1))))}${C.reset}`);
      if (icon) want.set(`${icon.id}:${n + 101}`, { pc: icon, at: `${row};${col + 1};2;1` });
      const c = card(it);
      // A link's own words come first, then the page's title; a file's name sits under its title.
      let path = ""; if (it.kind === "link") { try { const u = new URL(it.url); path = decodeURIComponent(u.pathname + u.search).replace(/^\/|\/$/g, ""); } catch {} }
      const title = it.kind === "link" ? (it.named ? it.label : pv?.title || it.label) : pv?.title || c.top;
      const sub = it.kind === "link" ? (it.named ? pv?.title || path : pv?.title ? path : "") : it.kind === "file" ? (pv?.title ? `${it.name} · ${c.sub}` : c.sub) : c.sub;
      const pr = tr - 3;
      const pic = gfx && pv?.png && pr >= 2 ? previewPic(pv.png, tc, pr, it.kind === "file") : null;
      const rowStyle = (t: string, sty: string) => `${bg(T.chip)}${sty}${t.split(C.reset).join(C.reset + bg(T.chip) + sty)}${" ".repeat(Math.max(0, tc - vis(t)))}${C.reset}`;
      if (pic) {
        want.set(`${pic.id}:${n + 201}`, { pc: pic, at: `${row + 1};${col};${tc};${pr}` });
        put(row + tr - 2, col, rowStyle(` ${clip(title, tc - 2)}`, fg(T.text) + C.bold));
        put(row + tr - 1, col, rowStyle(` ${clip(sub, tc - 2)}`, fg(T.sub)));
      } else {
        const words = wrapWords(title, tc - 2, Math.max(1, tr - 2 - (sub ? 1 : 0)));
        for (let r = 1; r < tr; r++) {
          const last = r === tr - 1 && sub;
          const t = last ? ` ${clip(sub, tc - 2)}` : r - 1 < words.length ? ` ${words[r - 1]}` : "";
          put(row + r, col, rowStyle(t, last ? fg(T.sub) : fg(T.text) + C.bold));
        }
      }
    }
    hits.push({ c0: col, c1: col + tc - 1, r0: row, r1: row + tr - 1, it });
  }
  const end = Math.min(list.length, first + page);
  const nav = list.length > page ? `‹ ${first + 1}-${end} of ${list.length} ›` : "";
  if (nav) {
    hits.push({ c0: W - vis(nav), c1: W - Math.ceil(vis(nav) / 2), r0: 1, r1: 1, page: -1 }, { c0: W - Math.ceil(vis(nav) / 2) + 1, c1: W, r0: 1, r1: 1, page: 1 });
    put(1, Math.max(1, W - vis(nav) + 1), `${fg(T.blue)}${nav}${C.reset}`);
  }
  const note = flash || (items.length ? "" : "nothing yet");
  if (grid) put(1, 1, ` ${C.bold}Media${C.reset}${fg(T.sub)}  ${clip(note, Math.max(0, W - 10 - vis(nav)))}${C.reset}`);
  else if (note) { segs[1] = segs[1].filter((x) => !hits.some((h) => h.filter && h.c0 === x.col)); put(1, 1, ` ${fg(T.sub)}${clip(note, W - vis(nav) - 3)}${C.reset}`); }

  let out = wipe ? CLEAR_IMAGES : "";
  wipe = false;
  // Text: each row built from its pieces, written only when it changed (erased just before).
  for (let r = 1; r <= H; r++) {
    let line = "", cur = 1;
    for (const g of segs[r].sort((x, y) => x.col - y.col)) {
      if (g.col < cur) continue;
      line += " ".repeat(g.col - cur) + g.s; cur = g.col + vis(g.s);
    }
    const seg = `${E}${r};1H${E}2K${line}`;
    if (painted[r] !== seg) { out += seg; painted[r] = seg; }
  }
  // Pictures: sent if the terminal doesn't have them, placed only where they moved.
  const now = Date.now(), live = new Set<number>();
  for (const [key, w] of want) {
    const id = w.pc.id, pid = key.split(":")[1];
    live.add(id); seenAt.set(id, now); inTerminal.add(id);
    const sent = sendPic(w.pc);
    if (sent || placedAt.get(key) !== w.at) {
      const [row, col, cols, rows] = w.at.split(";");
      out += sent + `${E}${row};${col}H\x1b_Ga=p,i=${id},p=${pid},c=${cols},r=${rows},C=1,z=-1,q=1\x1b\\`;
      placedAt.set(key, w.at);
    }
  }
  for (const key of [...placedAt.keys()]) if (!want.has(key)) { const [id, pid] = key.split(":"); out += `\x1b_Ga=d,d=i,i=${id},p=${pid},q=2\x1b\\`; placedAt.delete(key); }
  // Picture data stays a while after it leaves the screen, so scrolling back doesn't send it again.
  for (const id of [...inTerminal].filter((id) => !live.has(id)).sort((a, b) => (seenAt.get(a) ?? 0) - (seenAt.get(b) ?? 0))) {
    if (now - (seenAt.get(id) ?? 0) < 20000 && inTerminal.size <= 36) continue;
    out += `\x1b_Ga=d,d=I,i=${id},q=2\x1b\\`; inTerminal.delete(id); picSent.delete(id); seenAt.delete(id);
  }
  if (out) process.stdout.write(out);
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
function resend() { repaintAll(); }

function open(args: string[], what: string) {
  S.flash = `Opening ${what}…`; S.flashUntil = Date.now() + 3000; drawStrip();
  Bun.spawn([REX, ...rs(), "open", ...args], { stdout: "ignore", stderr: "ignore" }).exited.then((code) => {
    if (code) { S.flash = "Couldn't open it: no device is showing this pane"; S.flashUntil = Date.now() + 4000; }
    drawStrip();
  });
}
function tap(x: number, y: number) {
  const h = hits.find((h) => x >= h.c0 && x <= h.c1 && y >= h.r0 && y <= h.r1);
  if (!h) return;
  if (h.filter) { filter = h.filter; first = 0; drawStrip(); return; }
  if (h.page) { const n = hits.filter((x) => x.it).length || 1; first = Math.max(0, first + h.page * n); drawStrip(); return; }
  const it = h.it!;
  if (it.kind === "link") open([it.url], hostOf(it.url));
  else if (it.kind === "file") existsSync(it.path) ? open([it.path], it.name) : ((S.flash = "That file is gone"), (S.flashUntil = Date.now() + 3000), drawStrip());
  else open([existsSync(it.img.src) ? it.img.src : it.img.png], it.kind);
}

// A swipe is a burst of scroll events: draw once it settles, not for every step.
let timer: ReturnType<typeof setTimeout> | null = null;
function soon() { if (!timer) timer = setTimeout(() => { timer = null; drawStrip(); }, 60); }

export function startStrip() {
  whenPreviewReady(() => soon());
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
    if (cell) { if (+cell[2] !== cellW || +cell[1] !== cellH) setCellSize(+cell[2], +cell[1]); if (!cellsKnown) repaintAll(); cellsKnown = true; }
    for (const g of s.matchAll(/\x1b_G([^\x1b]*)\x1b\\/g)) {
      const id = g[1].match(/(?:^|,)i=(\d+)/);
      // A picture Rex no longer has goes again, at most once a second each.
      if (id && /ENOENT/.test(g[1]) && Date.now() - (retried.get(+id[1]) ?? 0) > 1000) { retried.set(+id[1], Date.now()); picSent.delete(+id[1]); for (const k of [...placedAt.keys()]) if (k.startsWith(`${id[1]}:`)) placedAt.delete(k); }
    }
    for (const m of s.matchAll(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g)) {
      const b = +m[1], x = +m[2], y = +m[3];
      if (b === 64 || b === 66) first = Math.max(0, first - step);
      else if (b === 65 || b === 67) first = Math.min(Math.max(0, shown().length - 1), first + step);
      else if (b === 0 && m[4] === "m") { tap(x, y); continue; }
      else continue;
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
