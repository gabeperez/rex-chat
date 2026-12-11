import { ByteSize, Clock, Context, Duration, Effect, FileSystem, Layer, Option, Path, PubSub, Queue, Stream } from "effect";
import { Base64 } from "effect/encoding";
import { HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "fs";
import { E, type Img } from "./parsers.ts";
import { AppConfig, debugOn, orElse, renderLog } from "./platform.ts";

export const CLEAR_IMAGES = "\x1b_Ga=d,d=a,q=2\x1b\\", CLEAR_ALL_IMAGES = "\x1b_Ga=d,d=A,q=2\x1b\\";
export const transmitB64 = (id: number, b64: string) => { let o = ""; for (let i = 0; i < b64.length; i += 4096) o += `${i === 0 ? `\x1b_Gf=100,a=t,i=${id},q=2,` : "\x1b_G"}m=${i + 4096 < b64.length ? 1 : 0};${b64.slice(i, i + 4096)}\x1b\\`; return o; };
export const placeImg = (img: Img, row: number, col: number, cols: number, rows: number, z = 0, pid = 1) => `${E}${row};${col}H\x1b_Ga=p,i=${img.id},p=${pid},c=${cols},r=${rows},C=1,z=${z},q=2\x1b\\`;
export const fitImg = (img: Img, maxCols: number, maxRows: number) => { let c = maxCols, r = Math.max(1, Math.round((c * img.h) / img.w / 2)); if (r > maxRows) { r = maxRows; c = Math.max(1, Math.round((r * 2 * img.w) / img.h)); } return { cols: c, rows: r }; };
export const rgb = (r: number, g: number, b: number) => `${r};${g};${b}`;
export const hex = (c: string) => "#" + c.split(";").map((n) => (+n).toString(16).padStart(2, "0")).join("");
export type Pic = { readonly id: number; readonly b64: string; readonly sc: number };
export type Fav = { readonly img: any; readonly rgb: string | null; readonly dark: boolean };
export interface CanvasTheme { readonly isDark: boolean; readonly base: string; readonly text: string; readonly blue: string; readonly gray: string; readonly sub: string }

const capMap = <K, V>(m: Map<K, V>, max: number, onEvict?: (v: V) => void) => { if (m.size >= max) { const k = m.keys().next().value; if (k !== undefined) { onEvict?.(m.get(k)!); m.delete(k); } } };
const circle = (g: any, x: number, y: number, r: number, color: string) => { g.fillStyle = color; g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill(); };
const cover = (g: any, im: any, x: number, y: number, w: number, h: number) => { const s = Math.max(w / im.width, h / im.height); g.drawImage(im, x + (w - im.width * s) / 2, y + (h - im.height * s) / 2, im.width * s, im.height * s); };
const makeWorker = <J, E>(run: (job: J) => Effect.Effect<E>) => Effect.gen(function* () {
  const jobs = yield* Queue.unbounded<J>(), pub = yield* PubSub.sliding<E>(64);
  yield* Effect.forkScoped(Effect.forever(Queue.take(jobs).pipe(Effect.flatMap(run), Effect.flatMap((ev) => PubSub.publish(pub, ev)), Effect.ignore)));
  return { enqueue: (j: J) => Queue.offerUnsafe(jobs, j), updates: Stream.fromPubSub(pub) };
});

// ---- GraphicsCanvas (optional @napi-rs/canvas + bounded LRU caches) ----
const makeGraphicsCanvas = Effect.gen(function* () {
  const cfg = yield* AppConfig, pkg = "@napi-rs/canvas";
  const canvasMod = yield* orElse(Effect.tryPromise(() => import(pkg)), null as any);
  let cellW = Option.match(cfg.forcedCell, { onNone: () => 0, onSome: (c) => c.width }), cellH = Option.match(cfg.forcedCell, { onNone: () => 0, onSome: (c) => c.height }), picId = 6000;
  const pics = new Map<string, Pic>(), picSent = new Set<number>(), pidCount = new Map<number, number>(), cImgs = new Map<string, any>();

  const loadCImg = (path: string) => {
    if (cImgs.has(path)) return cImgs.get(path); capMap(cImgs, 200); let im: any = null;
    try { im = new canvasMod.Image(); im.src = readFileSync(path); const w = canvasMod.createCanvas(4, 4).getContext("2d"); w.drawImage(im, 0, 0, 4, 4); w.getImageData(0, 0, 1, 1); } catch {}
    return cImgs.set(path, im).get(path);
  };
  const makePic = (key: string, w: number, h: number, paint: (g: any, W: number, H: number) => void): Pic => {
    const hit = pics.get(key); if (hit) return hit; capMap(pics, 600, (o) => picSent.delete(o.id));
    const sc = Math.min(3, 4096 / Math.max(1, w), 4096 / Math.max(1, h), Math.sqrt(6e6 / Math.max(1, w * h)));
    const c = canvasMod.createCanvas(Math.max(1, Math.round(w * sc)), Math.max(1, Math.round(h * sc))), g = c.getContext("2d");
    // One bad image must not drop the frame: log it and keep what was painted.
    g.scale(sc, sc); try { paint(g, w, h); } catch (e: any) { renderLog(cfg, `${new Date().toISOString()} ${key}: ${e?.stack || e}`); }
    const pc: Pic = { id: picId++, b64: Buffer.from(c.toBuffer("image/png")).toString("base64"), sc };
    if (debugOn(cfg)) { renderLog(cfg, `${key} id=${pc.id} ${Math.round(w * sc)}x${Math.round(h * sc)} ${pc.b64.length}b`); try { writeFileSync(`${cfg.stateDir}/pic-${pc.id}.png`, Buffer.from(pc.b64, "base64")); } catch {} }
    return pics.set(key, pc), pc;
  };
  const sendPic = (pc: Pic) => picSent.has(pc.id) ? "" : (picSent.add(pc.id), transmitB64(pc.id, pc.b64));
  const nextPid = (id: number) => { const n = (pidCount.get(id) ?? 0) + 1; pidCount.set(id, n); return n; };
  const putPic = (pc: Pic, row: number, col: number, cols: number, rows: number, from: number, to: number, z = -1) =>
    to <= from ? "" : sendPic(pc) + `${E}${row + from};${col}H\x1b_Ga=p,i=${pc.id},p=${nextPid(pc.id)},x=0,y=${Math.round((from / rows) * rows * cellH * pc.sc)},w=${Math.round(cols * cellW * pc.sc)},h=${Math.round(((to - from) / rows) * rows * cellH * pc.sc)},c=${cols},r=${to - from},C=1,z=${z},q=2\x1b\\`;
  const swatch = (c: string) => makePic(`sw|${c}`, 4, 4, (g, w, h) => { g.fillStyle = hex(c); g.fillRect(0, 0, w, h); });

  return {
    available: !!canvasMod, canvasMod, cellW: () => cellW, cellH: () => cellH, isGraphicsActive: () => !!canvasMod && cellW > 0 && !cfg.forceText,
    setCellSize: (w: number, h: number) => w === cellW && h === cellH ? false : (cellW = w, cellH = h, pics.clear(), picSent.clear(), true),
    clearPlacementCounters: () => pidCount.clear(), putPic, swatch,
    fillRect: (c: string, row: number, col: number, cols: number, rows = 1, z = -1) => cols <= 0 || rows <= 0 ? "" : ((pc) => sendPic(pc) + `${E}${row};${col}H\x1b_Ga=p,i=${pc.id},p=${nextPid(pc.id)},c=${cols},r=${rows},C=1,z=${z},q=2\x1b\\`)(swatch(c)),
    loadImageFromBytes: (b: Uint8Array) => canvasMod ? orElse(Effect.tryPromise(() => canvasMod.loadImage(Buffer.from(b))), null) : Effect.succeed(null),

    bubblePic: (tc: number, n: number, fill: string, side: "left" | "right", tail: boolean) => {
      const cols = tc + 5, tx = ((side === "left" ? 1 : 0) + 2) * cellW, x0 = tx - cellW, x1 = tx + (tc + 1) * cellW, y0 = cellH * 0.5, y1 = cellH * (n + 1.5) - 2, rad = Math.max(4, Math.min(18, cellH * 0.5 - 2)), tl = Math.min(16, cellH * 0.5 - 2);
      const pc = makePic(`b2|${tc}|${n}|${fill}|${side}|${tail}|${cellW}x${cellH}`, cols * cellW, (n + 2) * cellH, (g) => {
        g.fillStyle = hex(fill); g.beginPath(); g.roundRect(x0, y0, x1 - x0, y1 - y0, Math.min(rad, (y1 - y0) / 2)); g.fill();
        if (tail) { const s = side === "right" ? 1 : -1, e = side === "right" ? x1 : x0; g.beginPath(); g.moveTo(e - 12 * s, y1 - tl); g.quadraticCurveTo(e - 2 * s, y1 - 2, e + 6 * s, y1); g.quadraticCurveTo(e - 8 * s, y1 + 1, e - 20 * s, y1 - 6); g.fill(); }
      });
      return { pc, cols, textOff: tx / cellW };
    },
    stackPic: (key: string, imgs: readonly Img[], front: number, cols: number, rows: number, T: CanvasTheme): Pic | null => {
      const ord = imgs.map((_, i) => imgs[(front + i) % imgs.length]);
      if (!ord.slice(0, 3).every((o) => { const im = loadCImg(o.png); return im?.complete && im.width > 0; })) return null;
      return makePic(`s|${key}|${front}|${cols}x${rows}|${cellW}x${cellH}|${T.base}`, cols * cellW, rows * cellH, (g, W, H) => {
        const peek = Math.min(ord.length - 1, 2), pw = W - peek * 9, ph = H - 4;
        if (debugOn(cfg)) renderLog(cfg, `stack ${key} W=${W} H=${H} ` + ord.map((o) => { const im = loadCImg(o.png); return `${o.png.split("/").pop()}:${im?.width}x${im?.height}:${im?.complete}`; }).join(" "));
        for (let k = peek; k >= 0; k--) { g.save(); g.beginPath(); g.roundRect(k * 9, 2 + k * 6, pw, ph - k * 12, 16); g.clip(); const im = loadCImg(ord[k].png); if (im) cover(g, im, k * 9, 2, pw, ph); if (k > 0) { g.fillStyle = "rgba(0,0,0,0.35)"; g.fillRect(0, 0, W, H); } g.restore(); }
      });
    },
    trayPic: (imgs: readonly Img[], tc: number, rows: number, T: CanvasTheme, badge = true): Pic | null => {
      if (!imgs.every((o) => loadCImg(o.png)?.width > 0)) return null;
      return makePic(`tray|${imgs.map((i) => i.id).join(",")}|${tc}x${rows}|${T.isDark}|${cellW}x${cellH}|${badge}`, imgs.length * (tc + 1) * cellW, rows * cellH, (g, _w, h) => {
        const tw = tc * cellW;
        imgs.forEach((o, i) => {
          const x = i * (tc + 1) * cellW;
          g.save(); g.beginPath(); g.roundRect(x + 1, 1, tw - 2, h - 2, 10); g.clip(); cover(g, loadCImg(o.png), x, 0, tw, h); g.restore();
          g.strokeStyle = T.isDark ? "rgba(255,255,255,0.18)" : "rgba(0,0,0,0.15)"; g.lineWidth = 1; g.beginPath(); g.roundRect(x + 1.5, 1.5, tw - 3, h - 3, 10); g.stroke();
          if (badge) { const bx = x + tw - 11, by = 11; circle(g, bx, by, 7, "rgba(0,0,0,0.6)"); g.strokeStyle = "#fff"; g.lineWidth = 1.5; g.lineCap = "round"; g.beginPath(); g.moveTo(bx - 3, by - 3); g.lineTo(bx + 3, by + 3); g.moveTo(bx + 3, by - 3); g.lineTo(bx - 3, by + 3); g.stroke(); }
        });
      });
    },
    composePic: (cols: number, rows: number, mode: "send" | "stop" | "mic", T: CanvasTheme) => makePic(`cmp|${cols}|${rows}|${mode}|${T.isDark}|${cellW}x${cellH}`, cols * cellW, rows * cellH, (g, w, h) => {
      const d = T.isDark, r = cellH * 0.62, cy = h - cellH * 1.5, sx = w - cellW * 2 - 2;
      circle(g, cellW * 2, cy, r, d ? "#2C2C2E" : "#E9E9EB");
      g.strokeStyle = d ? "#AEAEB2" : "#8E8E93"; g.lineWidth = 1.6; g.beginPath(); g.moveTo(cellW * 2 - r * 0.45, cy); g.lineTo(cellW * 2 + r * 0.45, cy); g.moveTo(cellW * 2, cy - r * 0.45); g.lineTo(cellW * 2, cy + r * 0.45); g.stroke();
      g.strokeStyle = d ? "#3A3A3C" : "#C6C6C8"; g.lineWidth = 1; g.beginPath(); g.roundRect(cellW * 4 + 0.5, cellH * 0.4, w - cellW * 4 - 3, h - cellH * 0.8, Math.min(cellH * 0.75, (h - cellH * 0.8) / 2)); g.stroke();
      if (mode === "send") { circle(g, sx, cy, r * 0.8, hex(T.blue)); g.strokeStyle = "#fff"; g.lineWidth = 2; g.lineCap = "round"; g.beginPath(); g.moveTo(sx, cy + r * 0.4); g.lineTo(sx, cy - r * 0.4); g.moveTo(sx - r * 0.35, cy - r * 0.05); g.lineTo(sx, cy - r * 0.4); g.lineTo(sx + r * 0.35, cy - r * 0.05); g.stroke(); }
      else if (mode === "stop") { circle(g, sx, cy, r * 0.8, d ? "#3A3A3C" : "#D1D1D6"); g.fillStyle = d ? "#FFFFFF" : "#1C1C1E"; g.beginPath(); g.roundRect(sx - r * 0.28, cy - r * 0.28, r * 0.56, r * 0.56, 2); g.fill(); }
      else { g.strokeStyle = "#8E8E93"; g.lineWidth = 1.6; g.lineCap = "round"; g.beginPath(); g.roundRect(sx - 3, cy - 7, 6, 10, 3); g.stroke(); g.beginPath(); g.arc(sx, cy - 1, 6, 0.1 * Math.PI, 0.9 * Math.PI); g.stroke(); g.beginPath(); g.moveTo(sx, cy + 5); g.lineTo(sx, cy + 8); g.stroke(); }
    }),
    typingPic: (k: number, T: CanvasTheme) => makePic(`typ|${k}|${T.gray}|${T.base}|${cellW}x${cellH}`, 9 * cellW, 3 * cellH, (g) => {
      const x0 = cellW + 4, y0 = cellH * 0.5, bw = 7 * cellW - 4, bh = cellH * 2 - 2;
      g.fillStyle = hex(T.gray); g.beginPath(); g.roundRect(x0, y0, bw, bh, bh / 2); g.fill();
      circle(g, x0 + 3, y0 + bh - 3, 6, hex(T.gray)); circle(g, x0 - 3, y0 + bh + 4, 3, hex(T.gray));
      for (let i = 0; i < 3; i++) circle(g, x0 + bw / 2 + (i - 1) * 11, y0 + bh / 2, 4, hex(i === k ? T.text : T.sub));
    }),
    favPic: (h: string, f: Fav, T: CanvasTheme) => makePic(`fav|${h}|${cellW}x${cellH}|${f.dark && T.isDark}`, cellW * 2, cellH, (g, w, hh) => {
      const s = Math.min(hh * 0.82, w * 0.62), x = (w - s) / 2 - w * 0.12, y = (hh - s) / 2;
      g.save(); g.beginPath(); g.roundRect(x, y, s, s, s * 0.22); g.clip();
      if (f.dark && T.isDark) { g.fillStyle = "#fff"; g.fillRect(x, y, s, s); const p = s * 0.14; g.drawImage(f.img, x + p, y + p, s - 2 * p, s - 2 * p); } else g.drawImage(f.img, x, y, s, s);
      g.restore();
    }),
  };
});
export class GraphicsCanvas extends Context.Service<GraphicsCanvas, Effect.Success<typeof makeGraphicsCanvas>>()("rex-chat/GraphicsCanvas") {}
export const GraphicsCanvasLive = Layer.effect(GraphicsCanvas, makeGraphicsCanvas);

// ---- MediaService & FaviconService ----
const makeMediaService = Effect.gen(function* () {
  const cfg = yield* AppConfig, fs = yield* FileSystem.FileSystem, p = yield* Path.Path, sp = yield* ChildProcessSpawner.ChildProcessSpawner;
  const recovered = new Map<string, string>(), imgCache = new Map<string, Img | null>(), conv = new Set<string>(), transmitted = new Set<number>(); let nextId = 4100;
  const worker = yield* makeWorker<{ src: string; png: string }, string>(({ src, png }) => Effect.gen(function* () {
    yield* fs.makeDirectory(cfg.thumbsDir, { recursive: true }).pipe(Effect.ignore);
    yield* sp.exitCode(ChildProcess.make("sips", ["-s", "format", "png", "-Z", "1400", src, "--out", png], { stdout: "ignore", stderr: "ignore" })).pipe(Effect.ignore);
    conv.delete(png);
    if (yield* orElse(fs.exists(png), false)) imgCache.delete(src); else imgCache.set(src, null);
    return src;
  }));
  const loadImgSync = (src: string): Img | null => {
    if (imgCache.has(src)) return imgCache.get(src)!;
    if (!existsSync(src) && recovered.has(src)) { const im = loadImgSync(recovered.get(src)!); if (im) imgCache.set(src, im); return im; }
    try {
      const st = statSync(src), png = p.join(cfg.thumbsDir, `${Bun.hash(src + st.mtimeMs).toString(16)}.png`);
      if (!existsSync(png)) { if (!conv.has(png)) { conv.add(png); worker.enqueue({ src, png }); } return null; }
      const fd = openSync(png, "r"), hd = Buffer.alloc(24); readSync(fd, hd, 0, 24, 0); closeSync(fd);
      const w = hd.readUInt32BE(16), h = hd.readUInt32BE(20);
      if (w && h) { capMap(imgCache, 400); const img: Img = { id: nextId++, src, png, w, h, name: src.split("/").pop() || src }; imgCache.set(src, img); return img; }
    } catch {}
    return null;
  };
  return {
    transmitted, loadImgSync, updates: worker.updates,
    rememberRecovered: (orig: string, saved: string) => { if (saved) recovered.set(orig, saved); },
    hasRecovered: (orig: string) => recovered.has(orig),
    keepCopy: (fp: string) => orElse(Effect.gen(function* () {
      const info = yield* fs.stat(fp), ext = (fp.match(/\.[A-Za-z0-9]{1,8}$/)?.[0] || "").toLowerCase();
      yield* fs.makeDirectory(cfg.mediaDir, { recursive: true });
      const out = p.join(cfg.mediaDir, `${Bun.hash(fp + Number(ByteSize.toBigInt(info.size)) + (info.mtime._tag === "Some" ? info.mtime.value.getTime() : 0)).toString(16)}-${(fp.split("/").pop() || "file").replace(/[^\w.-]/g, "_")}`);
      if (!(yield* fs.exists(out))) yield* fs.copyFile(fp, out);
      return ext ? out : fp;
    }), fp),
    saveB64: (data: string, mt: string) => orElse(Effect.gen(function* () {
      const out = p.join(cfg.mediaDir, `${Bun.hash(data).toString(16)}${mt.includes("png") ? ".png" : mt.includes("gif") ? ".gif" : mt.includes("webp") ? ".webp" : ".jpg"}`);
      yield* fs.makeDirectory(cfg.mediaDir, { recursive: true });
      if (!(yield* fs.exists(out))) { const d = Base64.decode(data); yield* fs.writeFile(out, d._tag === "Success" ? d.success : new Uint8Array(Buffer.from(data, "base64"))); }
      return out;
    }), ""),
  };
});
export type MediaServiceShape = Effect.Success<typeof makeMediaService>;
export class MediaService extends Context.Service<MediaService, MediaServiceShape>()("rex-chat/MediaService") {}
export const MediaServiceLive = Layer.effect(MediaService, makeMediaService);

export const hostOfUrl = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };
const makeFaviconService = Effect.gen(function* () {
  const cfg = yield* AppConfig, fs = yield* FileSystem.FileSystem, p = yield* Path.Path, http = yield* HttpClient.HttpClient, canvas = yield* GraphicsCanvas;
  const favs = new Map<string, Fav | null | "loading">();
  const getOk = (u: string) => http.execute(HttpClientRequest.get(u).pipe(HttpClientRequest.setHeader("User-Agent", "Mozilla/5.0 (Macintosh) rex-chat")))
    .pipe(Effect.timeout(Duration.seconds(4)), Effect.flatMap((r) => r.status >= 200 && r.status < 300 ? Effect.succeed(r) : Effect.fail("bad")));
  const worker = yield* makeWorker<string, string>((h) => Effect.gen(function* () {
    const file = p.join(cfg.faviconsDir, h.replace(/[^a-z0-9.-]/gi, "_") + ".img"), info = yield* orElse(fs.stat(file), null);
    let bytes: Uint8Array | null = info?.mtime._tag === "Some" && (yield* Clock.currentTimeMillis) - info.mtime.value.getTime() < 30 * 864e5 ? yield* orElse(fs.readFile(file), null) : null;
    if (!bytes) {
      const tries: string[] = [], pg = yield* orElse(getOk(`https://${h}/`).pipe(Effect.flatMap((r) => r.text.pipe(Effect.map((html) => ({ html: html.slice(0, 200000), url: r.url }))))), null);
      if (pg) {
        const found: { href: string; score: number }[] = [];
        for (const tag of pg.html.match(/<link\b[^>]*>/gi) || []) { const rel = tag.match(/\brel=["']?([^"'>]+)/i)?.[1]?.toLowerCase() || "", href = tag.match(/\bhref=["']?([^"'\s>]+)/i)?.[1]; if (href && /icon/.test(rel) && !/mask-icon/.test(rel)) try { found.push({ href: new URL(href.replace(/&amp;/g, "&"), pg.url).href, score: (/apple-touch/.test(rel) ? 3 : 0) + (/\.svg/i.test(href) ? 2 : /\.png/i.test(href) ? 1 : 0) }); } catch {} }
        tries.push(...found.sort((a, b) => b.score - a.score).map((f) => f.href));
      }
      for (const u of [...tries, `https://${h}/favicon.ico`].slice(0, 4)) { const b = yield* orElse(getOk(u).pipe(Effect.flatMap((r) => r.arrayBuffer), Effect.map((ab) => new Uint8Array(ab))), null); if (b && b.length > 50) { bytes = b; break; } }
      yield* fs.makeDirectory(cfg.faviconsDir, { recursive: true }).pipe(Effect.andThen(fs.writeFile(file, bytes ?? new Uint8Array())), Effect.ignore);
    }
    let out: Fav | null = null;
    if (bytes?.length && canvas.available) {
      const img = yield* canvas.loadImageFromBytes(bytes);
      if (img) try {
        const g = canvas.canvasMod.createCanvas(24, 24).getContext("2d"); g.drawImage(img, 0, 0, 24, 24);
        const d: Uint8ClampedArray = g.getImageData(0, 0, 24, 24).data; let r = 0, gg = 0, b = 0, n = 0, lum = 0, op = 0;
        for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 160) { op++; lum += (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255; const mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]); if (mx > 40 && (mx - mn) / mx > 0.35) { r += d[i]; gg += d[i + 1]; b += d[i + 2]; n++; } }
        out = { img, rgb: n >= 12 ? rgb(Math.round(r / n), Math.round(gg / n), Math.round(b / n)) : null, dark: op > 0 && lum / op < 0.3 };
      } catch {}
    }
    favs.set(h, out); return h;
  }));
  return {
    hostOf: hostOfUrl, updates: worker.updates,
    getSync: (url: string): Fav | null => {
      const h = hostOfUrl(url); if (!h || !canvas.available) return null;
      const f = favs.get(h); if (f === undefined) { capMap(favs, 300); favs.set(h, "loading"); worker.enqueue(h); return null; }
      return f === "loading" ? null : f;
    },
  };
});
export class FaviconService extends Context.Service<FaviconService, Effect.Success<typeof makeFaviconService>>()("rex-chat/FaviconService") {}
export const FaviconServiceLive = Layer.effect(FaviconService, makeFaviconService);
