// The media strip: a short pane under an agent (rexchat strip --target BLOCK) that shows the
// photos, videos, files and links from its conversation, newest first. A tap opens one on the
// device you're using. It reads the same transcript as chat mode and never touches the agent.
import { existsSync } from "fs";
import { refreshSource, source } from "./app.ts";
import { CLEAR_IMAGES, type Img, fit, graphics, place, setCellSize, transmit, transmitted } from "./gfx.ts";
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

let items: Item[] = [], first = 0, hits: { c0: number; c1: number; r0: number; r1: number; it: Item }[] = [], lastFrame = "";
let cellsKnown = false;

const card = (it: Item) =>
  it.kind === "file" ? { icon: "📄", top: it.name, sub: fmtBytes(it.bytes) }
  : it.kind === "link" ? { icon: "🔗", top: it.label, sub: hostOf(it.url) }
  : { icon: it.kind === "video" ? "🎬" : "🖼", top: it.img.name, sub: it.kind };

export function drawStrip() {
  const W = process.stdout.columns || 80, H = process.stdout.rows || 7;
  const gfx = graphics() && cellsKnown;
  // Short (under the agent on a big screen): one row, left to right. Tall (a phone shows panes one
  // at a time, so the strip gets the whole screen): a list, newest at the top.
  const list = H >= 14;
  const counts = (["photo", "video", "file", "link"] as const).map((k) => [k, items.filter((x) => x.kind === k).length] as const).filter(([, n]) => n);
  const flash = S.flash && Date.now() < S.flashUntil ? S.flash : "";
  const summary = counts.length ? counts.map(([k, n]) => `${n} ${k}${n === 1 ? "" : "s"}`).join(" · ") : "nothing yet";
  let out = "", imgs = "";
  hits = [];
  first = Math.max(0, Math.min(first, items.length - 1));
  const cardAt = (it: Item, row: number, col: number, cols: number, rows: number) => {
    const c = card(it);
    for (let r = 0; r < rows; r++) {
      const t = r === 0 ? ` ${c.icon} ${clip(c.top, cols - 5)}` : r === 1 ? `   ${clip(c.sub, cols - 4)}` : "";
      out += `${E}${row + r};${col}H${bg(T.chip)}${r === 0 ? fg(T.text) + C.bold : fg(T.sub)}${t}${" ".repeat(Math.max(0, cols - vis(t)))}${C.reset}`;
    }
  };
  if (list) {
    let row = 3;
    for (let k = first; k < items.length && row < H; k++) {
      const it = items[k];
      if (gfx && (it.kind === "photo" || it.kind === "video")) {
        const box = fit(it.img, W - 2, Math.min(16, H - 4));
        if (row + box.rows - 1 > H && k > first) break;
        const rows = Math.min(box.rows, H - row + 1);
        imgs += transmit(it.img) + place(it.img, row, 2, box.cols, rows, 0);
        hits.push({ c0: 2, c1: 1 + box.cols, r0: row, r1: row + rows - 1, it });
        row += rows + 1;
      } else {
        const rows = Math.min(3, H - row + 1);
        cardAt(it, row, 2, W - 2, rows);
        hits.push({ c0: 2, c1: W - 1, r0: row, r1: row + rows - 1, it });
        row += rows + 1;
      }
    }
  } else {
    const rows = Math.max(1, H - 1);
    let col = 1;
    for (let k = first; k < items.length && col < W; k++) {
      const it = items[k];
      let cols: number;
      if (gfx && (it.kind === "photo" || it.kind === "video")) {
        const box = fit(it.img, Math.floor(W * 0.6), rows);
        cols = Math.min(box.cols, W - col + 1);
        if (cols < 4) break;
        imgs += transmit(it.img) + place(it.img, 2, col, cols, box.rows, 0);
      } else {
        cols = Math.min(Math.max(16, Math.min(30, vis(card(it).top) + 4)), W - col + 1);
        if (cols < 8) break;
        cardAt(it, 2, col, cols, rows);
      }
      hits.push({ c0: col, c1: col + cols - 1, r0: 2, r1: H, it });
      col += cols + 1;
    }
  }
  const more = first > 0 || hits.length < items.length;
  const nav = more ? `‹ ${first + 1}-${first + hits.length} of ${items.length} ›` : "";
  const note = flash || summary + (items.length ? " · tap to open" : "");
  const head = ` ${C.bold}Media${C.reset}${fg(T.sub)}  ${clip(note, Math.max(0, W - 10 - (nav ? vis(nav) + 1 : 0)))}`;
  out = `${E}H${E}2J${head}${C.reset}${nav ? `${E}1;${Math.max(1, W - vis(nav))}H${fg(T.blue)}${nav}${C.reset}` : ""}` + out;
  const frame = out + imgs.replace(/\x1b_Gf=100[^\\]*\\/g, "");
  if (frame === lastFrame) return;
  lastFrame = frame;
  process.stdout.write(CLEAR_IMAGES + out + imgs + `${E}?25l`);
}
// Pictures the terminal no longer has (a device attached after they were sent, say) go again.
function resend() { for (const it of items) if (it.kind === "photo" || it.kind === "video") transmitted.delete(it.img.id); lastFrame = ""; }

function open(args: string[], what: string) {
  S.flash = `Opening ${what}…`; S.flashUntil = Date.now() + 3000; drawStrip();
  Bun.spawn([REX, "open", ...args], { stdout: "ignore", stderr: "ignore" }).exited.then((code) => {
    if (code) { S.flash = "Couldn't open it: no device is showing this pane"; S.flashUntil = Date.now() + 4000; }
    drawStrip();
  });
}
function tap(x: number, y: number) {
  const W = process.stdout.columns || 80;
  if (y === 1) {
    // The arrows: the left half of the header pages back, the right half forward.
    if (x > W / 2) first = Math.min(items.length - 1, first + Math.max(1, hits.length)); else first = Math.max(0, first - Math.max(1, hits.length));
    lastFrame = ""; drawStrip(); return;
  }
  const h = hits.find((h) => x >= h.c0 && x <= h.c1 && y >= h.r0 && y <= h.r1);
  if (!h) return;
  const it = h.it;
  if (it.kind === "link") open([it.url], hostOf(it.url));
  else if (it.kind === "file") existsSync(it.path) ? open([it.path], it.name) : ((S.flash = "That file is gone"), (S.flashUntil = Date.now() + 3000), drawStrip());
  else open([existsSync(it.img.src) ? it.img.src : it.img.png], it.kind);
}

export function startStrip() {
  S.strip = true;
  cellsKnown = graphics(); // tests set the cell size up front
  process.stdout.write(`${E}?1049h${E}2J${E}?1002h${E}?1006h${E}?25l${E}16t`);
  process.stdin.setRawMode?.(true);
  process.stdin.resume();
  const leave = () => { process.stdout.write(CLEAR_IMAGES.replace("d=a", "d=A") + `${E}?1002l${E}?1006l${E}?1049l${E}?25h`); process.exit(0); };
  process.on("SIGTERM", leave); process.on("SIGHUP", leave);
  process.stdin.on("data", (d: Buffer) => {
    const s = d.toString("utf8");
    const cell = s.match(/\x1b\[6;(\d+);(\d+)t/);
    if (cell) { setCellSize(+cell[2], +cell[1]); cellsKnown = true; resend(); }
    for (const g of s.matchAll(/\x1b_G([^\x1b]*)\x1b\\/g)) {
      const id = g[1].match(/(?:^|,)i=(\d+)/);
      if (id && /ENOENT/.test(g[1])) { transmitted.delete(+id[1]); lastFrame = ""; }
    }
    for (const m of s.matchAll(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g)) {
      const b = +m[1], x = +m[2], y = +m[3];
      if (b === 64 || b === 66) first = Math.max(0, first - 1);
      else if (b === 65 || b === 67) first = Math.min(Math.max(0, items.length - 1), first + 1);
      else if (b === 0 && m[4] === "m") { tap(x, y); continue; }
      else continue;
      lastFrame = "";
    }
    if (s === "\x1b[D") first = Math.max(0, first - 1);
    if (s === "\x1b[C") first = Math.min(Math.max(0, items.length - 1), first + 1);
    drawStrip();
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
