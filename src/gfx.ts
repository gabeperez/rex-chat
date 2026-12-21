// Pictures: photos sent with the kitty graphics protocol and, with the canvas library, the bubbles,
// bars and link icons drawn behind the text.
import { existsSync, readFileSync, statSync, openSync, readSync, closeSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { draw, memo, screenCells } from "./render.ts";
import { recovered } from "./sources.ts";
import { HOME, S, TEST } from "./state.ts";
import { E, VIDEO_EXT, links } from "./text.ts";
import { DARK, T, fg, rgb } from "./theme.ts";

// ---------- images (kitty graphics protocol) ----------
// Rex draws kitty-protocol images. Each picture is converted once to a PNG thumbnail with sips,
// sent to the terminal once under an id, then placed wherever its card lands on screen.
export const THUMBS = join(HOME, ".cache", "rex-chat", "thumbs");
export type Img = { id: number; src: string; png: string; w: number; h: number; name: string; mt?: number; checkedAt?: number };
export const imgCache = new Map<string, Img | null>();
export let nextImgId = 4100;
export const transmitted = new Set<number>();
export const converting = new Set<string>();
// Files that couldn't be converted, with their modification time then: one that was still being
// written is tried again once it changes.
const failed = new Map<string, number>();
const DEBUG_GFX = !!process.env.REXCHAT_DEBUG || existsSync(join(HOME, ".local/state/rex-chat/debug"));
// An agent often overwrites the same file (chart.png, then chart.png again), so a cached photo is
// checked against the file's modification time (at most once every 2s) and reloaded if it changed.
export function loadImg(src: string): Img | null {
  if (imgCache.has(src)) {
    const hit = imgCache.get(src)!;
    if (!hit) {
      let mt = 0; try { mt = statSync(src).mtimeMs; } catch { return null; }
      if (mt === failed.get(src)) return null;
      imgCache.delete(src);
      return loadImg(src);
    }
    if (!hit.mt) return hit;
    const now = Date.now();
    if (hit.checkedAt && now - hit.checkedAt < 2000) return hit;
    hit.checkedAt = now;
    let mt = 0;
    try { mt = statSync(src).mtimeMs; } catch { return hit; }
    if (mt === hit.mt) return hit;
    imgCache.delete(src);
  }
  if (!existsSync(src) && recovered.has(src)) { const im = loadImg(recovered.get(src)!); if (im) imgCache.set(src, im); return im; }
  let img: Img | null = null;
  try {
    const st = statSync(src);
    mkdirSync(THUMBS, { recursive: true });
    const png = join(THUMBS, `${Bun.hash(src + st.mtimeMs).toString(16)}.png`);
    if (!existsSync(png)) {
      // Converting takes a moment; do it in the background and redraw when the photo is ready.
      if (!converting.has(png)) {
        converting.add(png);
        (VIDEO_EXT.test(src) ? videoThumb(src, png) : Bun.spawn(["sips", "-s", "format", "png", "-Z", "1400", src, "--out", png], { stdout: "ignore", stderr: "ignore" }).exited)
          .then(() => {
            converting.delete(png);
            if (existsSync(png)) imgCache.delete(src); else { failed.set(src, st.mtimeMs); imgCache.set(src, null); }
            memo.clear(); S.lastFrame = ""; draw();
          });
      }
      return null;
    }
    // Width and height sit in the PNG header (IHDR), bytes 16 to 23.
    const fd = openSync(png, "r"), hd = Buffer.alloc(24); readSync(fd, hd, 0, 24, 0); closeSync(fd);
    const w = hd.readUInt32BE(16), h = hd.readUInt32BE(20);
    if (w && h) img = { id: nextImgId++, src, png, w, h, name: src.split("/").pop() || src, mt: st.mtimeMs, checkedAt: Date.now() };
  } catch {}
  if (img) imgCache.set(src, img);
  return img;
}
// A video shows as its first frame with a play badge; tapping it opens the video itself. Quick Look
// (qlmanage, part of macOS) makes the frame, so no video tools need installing.
async function videoThumb(src: string, png: string) {
  const dir = png.replace(/\.png$/, ".d");
  mkdirSync(dir, { recursive: true });
  await Bun.spawn(["qlmanage", "-t", "-s", "1000", "-o", dir, src], { stdout: "ignore", stderr: "ignore" }).exited;
  const frame = join(dir, (src.split("/").pop() || "") + ".png");
  try {
    if (!existsSync(frame)) return;
    if (!canvasMod) { writeFileSync(png, readFileSync(frame)); return; }
    const im = await canvasMod.loadImage(frame);
    const c = canvasMod.createCanvas(im.width, im.height), g = c.getContext("2d");
    g.drawImage(im, 0, 0);
    const r = Math.max(24, Math.min(im.width, im.height) * 0.12), cx = im.width / 2, cy = im.height / 2;
    g.fillStyle = "rgba(0,0,0,0.55)"; g.beginPath(); g.arc(cx, cy, r, 0, Math.PI * 2); g.fill();
    g.fillStyle = "#fff"; g.beginPath(); g.moveTo(cx - r * 0.35, cy - r * 0.5); g.lineTo(cx + r * 0.55, cy); g.lineTo(cx - r * 0.35, cy + r * 0.5); g.closePath(); g.fill();
    writeFileSync(png, c.toBuffer("image/png"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
export function transmit(img: Img): string {
  if (transmitted.has(img.id)) return "";
  transmitted.add(img.id);
  const data = readFileSync(img.png).toString("base64");
  let out = "";
  for (let i = 0; i < data.length; i += 4096) {
    const more = i + 4096 < data.length ? 1 : 0;
    out += i === 0 ? `\x1b_Gf=100,a=t,i=${img.id},q=2,m=${more};${data.slice(i, i + 4096)}\x1b\\` : `\x1b_Gm=${more};${data.slice(i, i + 4096)}\x1b\\`;
  }
  return out;
}
export const place = (img: Img, row: number, col: number, cols: number, rows: number, z = 0, pid = 1) =>
  `${E}${row};${col}H\x1b_Ga=p,i=${img.id},p=${pid},c=${cols},r=${rows},C=1,z=${z},q=2\x1b\\`;
export const CLEAR_IMAGES = "\x1b_Ga=d,d=a,q=2\x1b\\";
// Fit an image into a box of terminal cells; cells are about twice as tall as they are wide.
export function fit(img: Img, maxCols: number, maxRows: number) {
  let cols = maxCols, rows = Math.max(1, Math.round((cols * img.h) / img.w / 2));
  if (rows > maxRows) { rows = maxRows; cols = Math.max(1, Math.round((rows * 2 * img.w) / img.h)); }
  return { cols, rows };
}

// ---------- graphics layer ----------
// Rex draws kitty-protocol images, including images placed *behind* text (z < 0). So bubbles,
// the navigation bar, the compose field and photo stacks are drawn as smooth images underneath,
// while every word stays real terminal text that you can select and copy. Without the canvas
// library or a reported cell size, the plain text renderer is used instead.
export let canvasMod: any = null;
export let cellW = 0, cellH = 0;
export async function initGraphics() {
  try { canvasMod = await import("@napi-rs/canvas"); } catch {}
  // Tests run in windows nobody looks at, which never report a cell size: REXCHAT_CELL=8x16 stands in.
  if (TEST && process.env.REXCHAT_CELL) [cellW, cellH] = process.env.REXCHAT_CELL.split("x").map(Number);
}
export function setCellSize(w: number, h: number) { cellW = w; cellH = h; }
export const graphics = () => !!canvasMod && cellW > 0 && process.env.REXCHAT_TEXT !== "1";
export const PX = 3; // images are drawn at 3x the cell size so they stay sharp on Retina screens

export type Pic = { id: number; b64: string; sc: number };
export const pics = new Map<string, Pic>();
export let picId = 6000;
export const picSent = new Set<number>();
// Each placement is keyed "image id:placement id" so one image can be shown in several places.
export let placedLast = new Set<string>(), placedNow = new Set<string>();
export const pidCount = new Map<number, number>();
export function makePic(key: string, w: number, h: number, paint: (g: any, W: number, H: number) => void): Pic {
  let pc = pics.get(key);
  if (pc) return pc;
  // Huge images (a full-width top bar, a very long message) fail to show; cap each side and the area.
  const sc = Math.min(PX, 4096 / Math.max(1, w), 4096 / Math.max(1, h), Math.sqrt(6e6 / Math.max(1, w * h)));
  const c = canvasMod.createCanvas(Math.max(1, Math.round(w * sc)), Math.max(1, Math.round(h * sc)));
  const g = c.getContext("2d");
  g.scale(sc, sc);
  try { paint(g, w, h); } catch (e: any) { try { require("fs").appendFileSync(join(HOME, ".local/state/rex-chat/render.log"), `${new Date().toISOString()} ${key}: ${e?.stack || e}\n`); } catch {} }
  pc = { id: picId++, b64: Buffer.from(c.toBuffer("image/png")).toString("base64"), sc };
  if (DEBUG_GFX) { try { require("fs").appendFileSync(join(HOME, ".local/state/rex-chat/render.log"), `${key} id=${pc.id} ${Math.round(w * PX)}x${Math.round(h * PX)} ${pc.b64.length}b\n`); require("fs").writeFileSync(join(HOME, ".local/state/rex-chat", `pic-${pc.id}.png`), Buffer.from(pc.b64, "base64")); } catch {} }
  pics.set(key, pc);
  return pc;
}
// Rex keeps a limited amount of picture memory per pane and quietly drops pictures that aren't on
// screen when it fills. So pictures not placed for a while are freed here (and drawn again when they
// come back), and a placement Rex answers with "image not found" sends its picture again.
export const picUsed = new Map<number, number>();
export const resent = new Map<number, number>();
export function freeIdlePics(): string {
  const now = Date.now(), shown = new Set([...placedLast].map((k) => +k.split(":")[0]));
  const gone = new Set<number>();
  for (const [id, at] of picUsed) if (now - at > 45000 && !shown.has(id)) gone.add(id);
  if (!gone.size) return "";
  let out = "";
  for (const id of gone) { picUsed.delete(id); picSent.delete(id); resent.delete(id); out += `\x1b_Ga=d,d=I,i=${id},q=2\x1b\\`; }
  for (const [k, pc] of pics) if (gone.has(pc.id)) pics.delete(k);
  return out;
}
export function picMissing(id: number) {
  const n = (resent.get(id) ?? 0) + 1;
  resent.set(id, n);
  if (n > 3 || !picSent.has(id)) return; // one Rex can't keep isn't sent forever
  picSent.delete(id); S.lastFrame = "";
}
export function sendPic(pc: Pic): string {
  picUsed.set(pc.id, Date.now());
  if (picSent.has(pc.id)) return "";
  picSent.add(pc.id);
  let out = "";
  for (let i = 0; i < pc.b64.length; i += 4096) {
    const more = i + 4096 < pc.b64.length ? 1 : 0;
    out += i === 0 ? `\x1b_Gf=100,a=t,i=${pc.id},q=2,m=${more};${pc.b64.slice(i, i + 4096)}\x1b\\` : `\x1b_Gm=${more};${pc.b64.slice(i, i + 4096)}\x1b\\`;
  }
  return out;
}
// Place a picture that spans `rows` x `cols` cells starting at body row `row`, showing only the
// rows between `from` and `to` (screen-clipped), behind text.

// ---------- smart links: the site's icon in front, its brand colour on the text ----------
// Icons come from the linked site itself (never a third-party icon service) and are cached
// for 30 days, so a site is contacted once when one of its links first shows up.
export type Fav = { img: any; rgb: string | null; dark: boolean };
export const favs = new Map<string, Fav | null | "loading">();
export const FAV_DIR = join(HOME, ".cache", "rex-chat", "favicons");
export const hostOf = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };
export function fav(url: string): Fav | null {
  const h = hostOf(url);
  if (!h || !canvasMod) return null;
  const f = favs.get(h);
  if (f === undefined) { favs.set(h, "loading"); loadFav(h); return null; }
  return f === "loading" ? null : f;
}
export async function fetchIcon(h: string): Promise<Buffer | null> {
  const get = async (u: string) => {
    const r = await fetch(u, { signal: AbortSignal.timeout(4000), headers: { "User-Agent": "Mozilla/5.0 (Macintosh) rex-chat" }, redirect: "follow" });
    return r.ok ? r : null;
  };
  const tries: string[] = [];
  try {
    const page = await get(`https://${h}/`);
    if (page) {
      const html = (await page.text()).slice(0, 200000);
      const found: { href: string; score: number }[] = [];
      for (const tag of html.match(/<link\b[^>]*>/gi) || []) {
        const rel = tag.match(/\brel=["']?([^"'>]+)/i)?.[1]?.toLowerCase() || "";
        const href = tag.match(/\bhref=["']?([^"'\s>]+)/i)?.[1];
        if (!href || !/icon/.test(rel) || /mask-icon/.test(rel)) continue;
        const score = (/apple-touch/.test(rel) ? 3 : 0) + (/\.svg/i.test(href) ? 2 : /\.png/i.test(href) ? 1 : 0);
        found.push({ href: new URL(href.replace(/&amp;/g, "&"), page.url).href, score });
      }
      found.sort((a, b) => b.score - a.score);
      tries.push(...found.map((f) => f.href));
    }
  } catch {}
  tries.push(`https://${h}/favicon.ico`);
  for (const u of tries.slice(0, 4)) {
    try { const r = await get(u); if (r) { const b = Buffer.from(await r.arrayBuffer()); if (b.length > 50) return b; } } catch {}
  }
  return null;
}
export async function loadFav(h: string) {
  const file = join(FAV_DIR, h.replace(/[^a-z0-9.-]/gi, "_") + ".img");
  let bytes: Buffer | null = null;
  try { if (existsSync(file) && Date.now() - statSync(file).mtimeMs < 30 * 864e5) bytes = readFileSync(file); } catch {}
  if (!bytes) {
    bytes = await fetchIcon(h);
    try { mkdirSync(FAV_DIR, { recursive: true }); await Bun.write(file, bytes || ""); } catch {}
  }
  let out: Fav | null = null;
  if (bytes && bytes.length) {
    try {
      const img = await canvasMod.loadImage(bytes);
      // Brand colour: the average of the icon's clearly coloured pixels, if it has enough of them.
      const c = canvasMod.createCanvas(24, 24), g = c.getContext("2d");
      g.drawImage(img, 0, 0, 24, 24);
      const d = g.getImageData(0, 0, 24, 24).data;
      let r = 0, gg = 0, b = 0, n = 0, lumSum = 0, opaque = 0;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3] > 160) { opaque++; lumSum += (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255; }
        const mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]);
        if (d[i + 3] > 160 && mx > 40 && (mx - mn) / mx > 0.35) { r += d[i]; gg += d[i + 1]; b += d[i + 2]; n++; }
      }
      out = { img, rgb: n >= 12 ? rgb(Math.round(r / n), Math.round(gg / n), Math.round(b / n)) : null, dark: opaque > 0 && lumSum / opaque < 0.3 };
    } catch {}
  }
  favs.set(h, out);
  // Only messages that mention this site need laying out again.
  for (const k of memo.keys()) if (k.includes(h)) memo.delete(k);
  S.lastFrame = "";
}
// The brand colour nudged until it reads on this background; grey icons get the usual link blue.
export function linkColour(c: string | null): string {
  if (!c) return T.blue;
  let [r, g, b] = c.split(";").map(Number);
  const lum = () => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  const dark = T === DARK, to = dark ? 255 : 0;
  for (let k = 0; k < 14 && (dark ? lum() < 0.5 : lum() > 0.42); k++) { r += (to - r) * 0.15; g += (to - g) * 0.15; b += (to - b) * 0.15; }
  return rgb(Math.round(r), Math.round(g), Math.round(b));
}
// A link as text: two spaces for the icon when there is one, then the text in its colour.
// The spaces are non-breaking so wrapping never leaves the slot on the line above and the
// link at the start of the next, where the icon would land in the bubble's edge.
export function linkText(text: string, url: string): string {
  const f = fav(url);
  const slot = f?.img && graphics() ? "\u00a0\u00a0" : "";
  return `${slot}\x1b[4m${fg(linkColour(f?.rgb ?? null))}${text}\x1b[24m${fg(T.text)}`;
}
export function favPic(h: string, f: Fav): Pic {
  // A dark logo (GitHub's, say) on a dark background sits on a small white tile so it shows.
  const tile = f.dark && T === DARK;
  return makePic(`fav|${h}|${cellW}x${cellH}|${tile}`, cellW * 2, cellH, (g, w, hh) => {
    const s = Math.min(hh * 0.82, w * 0.62), x = (w - s) / 2 - w * 0.12, y = (hh - s) / 2;
    g.save(); g.beginPath(); g.roundRect(x, y, s, s, s * 0.22); g.clip();
    if (tile) { g.fillStyle = "#fff"; g.fillRect(x, y, s, s); const p = s * 0.14; g.drawImage(f.img, x + p, y + p, s - 2 * p, s - 2 * p); }
    else g.drawImage(f.img, x, y, s, s);
    g.restore();
  });
}
// Place each visible link's icon in the two blank cells in front of it.
export function linkIcons(): string {
  let out = "";
  screenCells.forEach((cells, ri) => {
    const row = cells.map((c) => (c === "" ? "\u0001" : c)).join("");
    const place = (i: number, url: string) => {
      const f = fav(url);
      if (!f?.img || i < 2 || row[i - 1] !== "\u00a0" || row[i - 2] !== "\u00a0") return;
      out += putPic(favPic(hostOf(url), f), ri + 1, i - 1, 2, 1, 0, 1, 0);
    };
    for (const [text, url] of links) { let i = row.indexOf(text); while (i >= 0) { place(i, url); i = row.indexOf(text, i + 1); } }
    for (const m of row.matchAll(/https?:\/\/[^\s\u0001)\]>"']+/g)) place(m.index!, m[0].replace(/[.,;:]+$/, ""));
  });
  return out;
}
// Bubble images sit above cell backgrounds, so anything that needs a background inside a bubble
// (code panels, inline code, selection, search hits) is drawn as a stretched colour swatch at
// z=-1, between the bubble (z=-2) and the text.
export function swatch(rgb: string): Pic {
  return makePic(`sw|${rgb}`, 4, 4, (g, w, h) => { g.fillStyle = hex(rgb); g.fillRect(0, 0, w, h); });
}
export function fillRect(rgb: string, row: number, col: number, cols: number, rows = 1, z = -1): string {
  if (cols <= 0 || rows <= 0) return "";
  const pc = swatch(rgb);
  const pid = (pidCount.get(pc.id) ?? 0) + 1; pidCount.set(pc.id, pid);
  return sendPic(pc) + `${E}${row};${col}H\x1b_Ga=p,i=${pc.id},p=${pid},c=${cols},r=${rows},C=1,z=${z},q=2\x1b\\`;
}
export const SELECT = () => (T === DARK ? rgb(38, 79, 140) : rgb(179, 215, 255));
export const FOUND = () => rgb(255, 214, 10);
export function putPic(pc: Pic, screenRow: number, col: number, cols: number, rows: number, from: number, to: number, z = -1, c0 = 0, cw = cols): string {
  if (to <= from) return "";
  const pid = (pidCount.get(pc.id) ?? 0) + 1;
  pidCount.set(pc.id, pid);
  placedNow.add(`${pc.id}:${pid}`);
  // Source crop in image pixels.
  const ih = rows * cellH * pc.sc, y = Math.round((from / rows) * ih), h = Math.round(((to - from) / rows) * ih);
  return sendPic(pc) + `${E}${screenRow + from};${col + c0}H\x1b_Ga=p,i=${pc.id},p=${pid},x=${Math.round(c0 * cellW * pc.sc)},y=${y},w=${Math.round(cw * cellW * pc.sc)},h=${h},c=${cw},r=${to - from},C=1,z=${z},q=1\x1b\\`;
}
export const hex = (c: string) => "#" + c.split(";").map((n) => Number(n).toString(16).padStart(2, "0")).join("");

// iMessage bubble. The words stay terminal text on cells coloured like the bubble, so they can be
// selected and copied; this picture only paints around them: the half rows above and below, and the
// padding columns at each side, which is where the round corners and the tail live. A bubble of up to
// three text rows has a picture of its own height; a taller one repeats its middle row.
// Proportions are iMessage's: corner radius about one line, a gap of about a fifth of a line between
// bubbles from the same sender, and the tail hanging under the last bubble of a run.
export function bubblePic(textCols: number, n: number, fill: string, side: "left" | "right", tail: boolean, padX: number): { pc: Pic; cols: number; rows: number } {
  const rows = Math.min(n, 3), cols = textCols + 2 * padX, W = cols * cellW, H = (rows + 2) * cellH;
  const gap = Math.max(1, Math.round(cellH * 0.1));
  const x0 = 0, x1 = W, y0 = cellH * 0.5 + gap, y1 = cellH * (rows + 1.5) - gap;
  // The corner may not cut into the first text cell: its corner sits padX cells in and half a row down.
  const px = padX * cellW, py = cellH * 0.5 - gap;
  const rad = Math.min(cellH * 1.05, (y1 - y0) / 2, px + py + Math.sqrt(2 * px * py));
  const pc = makePic(`b3|${textCols}|${rows}|${fill}|${side}|${tail}|${padX}|${cellW}x${cellH}`, W, H, (g) => {
    g.fillStyle = hex(fill);
    g.beginPath(); g.roundRect(x0, y0, x1 - x0, y1 - y0, rad); g.fill();
    if (tail) {
      // A small hook under the corner, curling outward and down: points in iMessage units, one line = 20.
      const u = cellH / 20, d = side === "left" ? 1 : -1, cx = side === "left" ? x0 : x1;
      const P = (x: number, y: number) => [cx + d * x * u, y1 + y * u] as const;
      g.beginPath(); g.moveTo(...P(22, -1));
      g.quadraticCurveTo(...P(15, 1.5), ...P(5, 7));
      g.quadraticCurveTo(...P(10, 0.5), ...P(8, -7));
      g.closePath(); g.fill();
    }
  });
  return { pc, cols, rows };
}

// Photo stack: the front photo with up to two cards peeking out behind its right edge.
export const stackFront = new Map<string, number>();
export function stackPic(key: string, imgs: Img[], front: number, cols: number, rows: number): Pic | null {
  const order = imgs.map((_, i) => imgs[(front + i) % imgs.length]);
  // Photos decode in the background; draw the stack once they're ready.
  if (!order.slice(0, 3).every((o) => { const im = loadCanvasImage(o.png); return im && im.complete && im.width > 0; })) return null;
  return makePic(`s|${key}|${front}|${cols}x${rows}|${cellW}x${cellH}|${T.base}`, cols * cellW, rows * cellH, (g, W, H) => {
    const peek = Math.min(order.length - 1, 2);
    const pw = W - peek * 9, ph = H - 4;
    if (DEBUG_GFX) require("fs").appendFileSync(join(HOME, ".local/state/rex-chat/render.log"), `stack ${key} W=${W} H=${H} ` + order.map((o) => { const im = loadCanvasImage(o.png); return `${o.png.split("/").pop()}:${im?.width}x${im?.height}:${im?.complete}`; }).join(" ") + "\n");
    for (let k = peek; k >= 1; k--) {
      const im = loadCanvasImage(order[k].png);
      g.save(); g.beginPath(); g.roundRect(k * 9, 2 + k * 6, pw, ph - k * 12, 16); g.clip();
      if (im) { const sc = Math.max(pw / im.width, ph / im.height); g.drawImage(im, k * 9 + (pw - im.width * sc) / 2, 2 + (ph - im.height * sc) / 2, im.width * sc, im.height * sc); }
      g.fillStyle = "rgba(0,0,0,0.35)"; g.fillRect(0, 0, W, H);
      g.restore();
    }
    const im = loadCanvasImage(order[0].png);
    g.save(); g.beginPath(); g.roundRect(0, 2, pw, ph, 16); g.clip();
    if (im) { const sc = Math.max(pw / im.width, ph / im.height); g.drawImage(im, (pw - im.width * sc) / 2, 2 + (ph - im.height * sc) / 2, im.width * sc, im.height * sc); }
    g.restore();
  });
}
export const canvasImgs = new Map<string, any>();
export function loadCanvasImage(path: string) {
  if (canvasImgs.has(path)) return canvasImgs.get(path);
  let im: any = null;
  try {
    im = new canvasMod.Image(); im.src = readFileSync(path);
    // The first draw of a fresh image can come out empty; draw it once off screen first.
    const warm = canvasMod.createCanvas(4, 4).getContext("2d"); warm.drawImage(im, 0, 0, 4, 4); warm.getImageData(0, 0, 1, 1);
  } catch { im = null; }
  canvasImgs.set(path, im);
  return im;
}

export function composePic(cols: number, rows: number, mode: "send" | "stop" | "mic"): Pic {
  const dark = T === DARK;
  const canSend = mode === "send";
  return makePic(`cmp|${cols}|${rows}|${mode}|${dark}|${cellW}x${cellH}`, cols * cellW, rows * cellH, (g, w, h) => {
    const r = cellH * 0.62;
    const cy = h - cellH * 1.5; // middle of the last text row
    // Field. No "+" button: a terminal can't open the phone's photo picker; drop or paste files instead.
    const fx = cellW, fw = w - fx - 2, fy = cellH * 0.4, fh = h - cellH * 0.8;
    g.strokeStyle = dark ? "#3A3A3C" : "#C6C6C8"; g.lineWidth = 1; g.beginPath(); g.roundRect(fx + 0.5, fy, fw - 1, fh, Math.min(cellH * 0.75, fh / 2)); g.stroke();
    // Send button
    const sx = w - cellW * 2 - 2, sy = cy;
    if (canSend) {
      g.fillStyle = hex(T.blue); g.beginPath(); g.arc(sx, sy, r * 0.8, 0, Math.PI * 2); g.fill();
      g.strokeStyle = "#fff"; g.lineWidth = 2; g.lineCap = "round"; g.beginPath();
      g.moveTo(sx, sy + r * 0.4); g.lineTo(sx, sy - r * 0.4); g.moveTo(sx - r * 0.35, sy - r * 0.05); g.lineTo(sx, sy - r * 0.4); g.lineTo(sx + r * 0.35, sy - r * 0.05); g.stroke();
    } else if (mode === "stop") {
      g.fillStyle = dark ? "#3A3A3C" : "#D1D1D6"; g.beginPath(); g.arc(sx, sy, r * 0.8, 0, Math.PI * 2); g.fill();
      g.fillStyle = dark ? "#FFFFFF" : "#1C1C1E"; g.beginPath(); g.roundRect(sx - r * 0.28, sy - r * 0.28, r * 0.56, r * 0.56, 2); g.fill();
    } // an empty field shows no button: there's nothing to send and no voice messages
  });
}
// Thumbnails of photos about to be sent: rounded cards with a small remove badge.
export function trayPic(imgs: Img[], tileCols: number, rows: number, badge = true): Pic | null {
  // Photos decode in the background, and the size is known before the pixels are: wait for both, or
  // an empty picture gets drawn and kept.
  if (!imgs.every((o) => { const im = loadCanvasImage(o.png); return im && im.complete && im.width > 0; })) return null;
  const dark = T === DARK;
  return makePic(`tray|${imgs.map((i) => i.id).join(",")}|${tileCols}x${rows}|${dark}|${cellW}x${cellH}|${badge}`, imgs.length * (tileCols + 1) * cellW, rows * cellH, (g, _w, h) => {
    const tw = tileCols * cellW;
    imgs.forEach((o, i) => {
      const im = loadCanvasImage(o.png); const x = i * (tileCols + 1) * cellW;
      g.save(); g.beginPath(); g.roundRect(x + 1, 1, tw - 2, h - 2, 10); g.clip();
      const sc = Math.max(tw / im.width, h / im.height);
      g.drawImage(im, x + (tw - im.width * sc) / 2, (h - im.height * sc) / 2, im.width * sc, im.height * sc);
      g.restore();
      g.strokeStyle = dark ? "rgba(255,255,255,0.18)" : "rgba(0,0,0,0.15)"; g.lineWidth = 1; g.beginPath(); g.roundRect(x + 1.5, 1.5, tw - 3, h - 3, 10); g.stroke();
      if (!badge) return;
      const bx = x + tw - 11, by = 11;
      g.fillStyle = "rgba(0,0,0,0.6)"; g.beginPath(); g.arc(bx, by, 7, 0, Math.PI * 2); g.fill();
      g.strokeStyle = "#fff"; g.lineWidth = 1.5; g.lineCap = "round"; g.beginPath();
      g.moveTo(bx - 3, by - 3); g.lineTo(bx + 3, by + 3); g.moveTo(bx + 3, by - 3); g.lineTo(bx - 3, by + 3); g.stroke();
    });
  });
}
export function typingPic(k: number): Pic {
  return makePic(`typ|${k}|${T.gray}|${T.base}|${cellW}x${cellH}`, 9 * cellW, 3 * cellH, (g) => {
    const x0 = cellW + 4, y0 = cellH * 0.5, bw = 7 * cellW - 4, bh = cellH * 2 - 2;
    g.fillStyle = hex(T.gray);
    g.beginPath(); g.roundRect(x0, y0, bw, bh, bh / 2); g.fill();
    g.beginPath(); g.arc(x0 + 3, y0 + bh - 3, 6, 0, Math.PI * 2); g.fill();
    g.beginPath(); g.arc(x0 - 3, y0 + bh + 4, 3, 0, Math.PI * 2); g.fill();
    for (let i = 0; i < 3; i++) {
      g.fillStyle = i === k ? hex(T.text) : hex(T.sub);
      g.beginPath(); g.arc(x0 + bw / 2 + (i - 1) * 11, y0 + bh / 2, 4, 0, Math.PI * 2); g.fill();
    }
  });
}
// A one-row rounded panel: the sheet's reaction strip and its buttons, and the chosen reaction.
export function pillPic(cols: number, fill: string): Pic {
  return makePic(`pl|${cols}|${fill}|${cellW}x${cellH}`, cols * cellW, cellH, (g, W, H) => {
    g.fillStyle = hex(fill); g.beginPath(); g.roundRect(0, 0, W, H, H / 2); g.fill();
  });
}
export function badgePic(): Pic {
  return makePic(`rx|${T.chip}|${T.base}|${cellW}x${cellH}`, 4 * cellW, cellH, (g, W, H) => {
    g.fillStyle = hex(T.base); g.beginPath(); g.roundRect(0, 0, W, H, H / 2); g.fill();
    g.fillStyle = hex(T.chip); g.beginPath(); g.roundRect(1.5, 1.5, W - 3, H - 3, (H - 3) / 2); g.fill();
  });
}
