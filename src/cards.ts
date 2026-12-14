// Previews for the media strip's file and link cards: a Quick Look picture of a local file's first
// page, and a link's preview image (its og:image) with its title. Link previews come from the linked
// page itself, the same way chat mode fetches a site's icon, and both are cached on disk so each
// file or page is looked at once.
import { createHash } from "crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { join } from "path";
import { THUMBS, canvasMod } from "./gfx.ts";

export type Preview = { png: string | null; title: string };
const previews = new Map<string, Preview | "loading">();
let onReady = () => {};
export function whenPreviewReady(f: () => void) { onReady = f; }

// A function, not a constant: gfx.ts and the files that use this module import each other, so
// THUMBS may not exist yet when this file loads.
const dir = () => join(THUMBS, "cards");
const DAY = 864e5;
const keyFile = (k: string, ext: string) => join(dir(), createHash("sha1").update(k).digest("hex").slice(0, 20) + ext);

// The preview for a file or link, or null while it's still being made (onReady fires when it is).
export function preview(kind: "file" | "link", target: string): Preview | null {
  const p = previews.get(target);
  if (p === "loading") return null;
  if (p) return p;
  previews.set(target, "loading");
  (kind === "file" ? filePreview(target) : linkPreview(target))
    .catch(() => ({ png: null, title: "" }))
    .then((r) => { previews.set(target, r); onReady(); });
  return null;
}

// A local file: Quick Look draws its first page (HTML, PDF, CSV, Word, Excel, Keynote and more).
// An HTML file's <title> becomes the card's name.
async function filePreview(path: string): Promise<Preview> {
  let title = "";
  if (/\.html?$/i.test(path)) {
    try { title = decode(readFileSync(path, "utf8").slice(0, 100000).match(/<title[^>]*>([^<]{1,200})<\/title>/i)?.[1] || ""); } catch {}
  }
  if (!canvasMod) return { png: null, title };
  let mtime = 0;
  try { mtime = statSync(path).mtimeMs; } catch { return { png: null, title }; }
  const png = keyFile(`${path}|${mtime}`, ".png");
  if (existsSync(png)) return { png, title };
  mkdirSync(dir(), { recursive: true });
  const tmp = png.replace(/\.png$/, ".d");
  mkdirSync(tmp, { recursive: true });
  try {
    await Bun.spawn(["qlmanage", "-t", "-s", "600", "-o", tmp, path], { stdout: "ignore", stderr: "ignore" }).exited;
    const out = join(tmp, (path.split("/").pop() || "") + ".png");
    if (!existsSync(out)) return { png: null, title };
    writeFileSync(png, readFileSync(out));
    return { png, title };
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

// A link: the page's og:image (or twitter:image) and title, fetched from the page itself and kept
// for a week.
async function linkPreview(url: string): Promise<Preview> {
  const meta = keyFile(url, ".json"), png = keyFile(url, ".png");
  try {
    if (existsSync(meta) && Date.now() - statSync(meta).mtimeMs < 7 * DAY) {
      const m = JSON.parse(readFileSync(meta, "utf8"));
      return { png: m.png && existsSync(png) ? png : null, title: m.title || "" };
    }
  } catch {}
  let title = "", saved = false;
  try {
    const get = (u: string) => fetch(u, { signal: AbortSignal.timeout(5000), headers: { "User-Agent": "Mozilla/5.0 (Macintosh) rex-chat" }, redirect: "follow" });
    const page = await get(url);
    if (page.ok && /html/i.test(page.headers.get("content-type") || "")) {
      const html = (await page.text()).slice(0, 300000);
      const tag = (names: string[]) => {
        for (const t of html.match(/<meta\b[^>]*>/gi) || []) {
          const n = t.match(/\b(?:property|name)=["']([^"']+)/i)?.[1]?.toLowerCase();
          if (n && names.includes(n)) { const c = t.match(/\bcontent=["']([^"']*)/i)?.[1]; if (c) return decode(c); }
        }
        return "";
      };
      title = tag(["og:title", "twitter:title"]) || decode(html.match(/<title[^>]*>([^<]{1,300})<\/title>/i)?.[1] || "");
      const src = tag(["og:image", "og:image:url", "twitter:image", "twitter:image:src"]);
      if (src && canvasMod) {
        const r = await get(new URL(src, page.url).href);
        const len = +(r.headers.get("content-length") || 0);
        if (r.ok && len < 8e6) {
          const buf = Buffer.from(await r.arrayBuffer());
          if (buf.length < 8e6) {
            // Kept small: a card shows it at a few hundred pixels at most.
            const im = await canvasMod.loadImage(buf);
            const sc = Math.min(1, 800 / im.width);
            const c = canvasMod.createCanvas(Math.max(1, Math.round(im.width * sc)), Math.max(1, Math.round(im.height * sc)));
            c.getContext("2d").drawImage(im, 0, 0, c.width, c.height);
            mkdirSync(dir(), { recursive: true });
            writeFileSync(png, c.toBuffer("image/png"));
            saved = true;
          }
        }
      }
    }
  } catch {}
  try { mkdirSync(dir(), { recursive: true }); writeFileSync(meta, JSON.stringify({ title, png: saved })); } catch {}
  return { png: saved ? png : null, title };
}

const decode = (s: string) =>
  s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/\s+/g, " ").trim();

// A colour for each kind of file, for cards without a site to take one from.
export function fileColour(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() || "";
  if (/^html?$/.test(ext)) return "227;99;56";
  if (ext === "pdf") return "214;58;58";
  if (/^(csv|tsv|xlsx?|numbers)$/.test(ext)) return "40;160;100";
  if (/^(docx?|pages|rtf|epub)$/.test(ext)) return "52;104;196";
  if (/^(pptx?|key)$/.test(ext)) return "222;120;40";
  if (/^(mp3|m4a|wav|aac|flac)$/.test(ext)) return "150;80;200";
  if (/^(md|markdown|txt)$/.test(ext)) return "96;104;190";
  if (/^(json|ya?ml|toml|xml|log)$/.test(ext)) return "170;140;40";
  return "110;118;130";
}
