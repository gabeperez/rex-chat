// Select Text: a message opened as a page on the device showing the chat (Quick Look on iPhone, the
// browser on a Mac), where the system's own selection works on the text itself rather than on
// screen cells. Pictures are embedded so the single file is all the device needs. Copy buttons are
// added by the page's script, so they only appear where they can work: Quick Look runs no scripts.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "fs";
import { createHash } from "crypto";
import { join } from "path";
import { HOME, REX, rs } from "./state.ts";

const DIR = join(HOME, ".cache", "rex-chat", "select");
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const URL_RE = /https?:\/\/[^\s<>"')\]]+[^\s<>"')\].,;:]/g;
const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml" };
const IMG_CAP = 12 * 1024 * 1024; // embedded pictures in total; past this they're left out

function inlineHtml(t: string): string {
  const keep: string[] = [];
  const hold = (h: string) => { keep.push(h); return `\u0007${keep.length - 1}\u0007`; };
  t = t.replace(/`([^`]+)`/g, (_m, c) => hold(`<code>${esc(c)}</code>`));
  t = t.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_m, x, u) => hold(`<a href="${esc(u)}">${esc(x)}</a>`));
  t = t.replace(URL_RE, (u) => hold(`<a href="${esc(u)}">${esc(u)}</a>`));
  t = esc(t)
    .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, (_m, a, b) => `<strong>${a ?? b}</strong>`)
    .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\*)/g, "$1<em>$2</em>")
    .replace(/~~([^~]+)~~/g, "<del>$1</del>");
  return t.replace(/\u0007(\d+)\u0007/g, (_m, k) => keep[+k]);
}

// The Markdown agents write, as HTML: headings, paragraphs, lists, quotes, tables, code, rules.
// Blocks a reader would want whole (tables, code, quotes, pictures) carry data-copy for the buttons.
export function mdToHtml(md: string, images: { alt: string; src: string }[] = []): string {
  const lines = md.replace(/\r/g, "").split("\n");
  const out: string[] = [];
  let para: string[] = [], list: { tag: string; items: string[] } | null = null;
  const flushPara = () => { if (para.length) out.push(`<p>${para.map(inlineHtml).join("<br>")}</p>`); para = []; };
  // Numbers and bullets are written as text: a selection's copy leaves out list markers drawn by CSS.
  const flushList = () => { if (list) out.push(`<${list.tag}>${list.items.map((i, k) => `<li><span class="mk">${list!.tag === "ol" ? `${k + 1}.` : "•"} </span>${i}</li>`).join("")}</${list.tag}>`); list = null; };
  const flush = () => { flushPara(); flushList(); };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const fence = l.match(/^\s*(```|~~~)\s*(\S*)/);
    if (fence) {
      flush();
      const body: string[] = [];
      while (++i < lines.length && !lines[i].trim().startsWith(fence[1])) body.push(lines[i]);
      out.push(`<pre data-copy="code"><code>${esc(body.join("\n"))}</code></pre>`);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(l)) {
      flush();
      const rows: string[] = [];
      for (; i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]); i++) rows.push(lines[i].trim());
      i--;
      const cells = (r: string) => r.slice(1, -1).split("|").map((c) => c.trim());
      const isSep = (r: string) => /^\|[\s:|-]+\|$/.test(r);
      const body = rows.filter((r) => !isSep(r));
      const head = rows.length > 1 && isSep(rows[1]) ? body.shift() : undefined;
      out.push(`<table data-copy="table">${head ? `<thead><tr>${cells(head).map((c) => `<th>${inlineHtml(c)}</th>`).join("")}</tr></thead>` : ""}<tbody>${body.map((r) => `<tr>${cells(r).map((c) => `<td>${inlineHtml(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`);
      continue;
    }
    if (/^\s*>/.test(l)) {
      flush();
      const q: string[] = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) q.push(lines[i].replace(/^\s*>\s?/, ""));
      i--;
      out.push(`<blockquote data-copy="draft">${mdToHtml(q.join("\n"))}</blockquote>`);
      continue;
    }
    const h = l.match(/^(#{1,4})\s+(.*)$/);
    if (h) { flush(); out.push(`<h${h[1].length + 1}>${inlineHtml(h[2])}</h${h[1].length + 1}>`); continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { flush(); out.push("<hr>"); continue; }
    const li = l.match(/^(\s*)([-*•]|\d+[.)])\s+(.*)$/);
    if (li) {
      flushPara();
      const tag = /\d/.test(li[2]) ? "ol" : "ul";
      if (!list || list.tag !== tag) { flushList(); list = { tag, items: [] }; }
      list.items.push(inlineHtml(li[3]));
      continue;
    }
    if (!l.trim()) { flush(); continue; }
    if (list && /^\s{2,}\S/.test(l)) { list.items[list.items.length - 1] += " " + inlineHtml(l.trim()); continue; }
    flushList();
    para.push(l.trim());
  }
  flush();
  for (const im of images) out.push(`<figure data-copy="img"><img alt="${esc(im.alt)}" src="${im.src}"></figure>`);
  return out.join("\n");
}

const PAGE_CSS = `:root{color-scheme:light dark}body{overflow-wrap:anywhere;font:17px/1.55 -apple-system,system-ui,sans-serif;margin:20px auto;padding:0 20px;max-width:760px}
h2,h3,h4,h5{line-height:1.3;margin:1.2em 0 .4em}p,ul,ol{margin:.5em 0}ul,ol{list-style:none;padding-left:.3em}li{margin:.2em 0;padding-left:1.6em;text-indent:-1.6em}.mk{display:inline-block;width:1.6em;text-indent:0;white-space:pre;color:#8e8e93}a{color:#0a84ff}
code{font:.9em ui-monospace,Menlo,monospace;background:#8882;padding:.1em .3em;border-radius:5px}
pre{background:#8882;padding:12px 14px;border-radius:10px;overflow-x:auto}pre code{background:none;padding:0;font-size:14px;line-height:1.45}
table{border-collapse:collapse;margin:.6em 0;display:block;overflow-x:auto}th,td{border-bottom:1px solid #8885;padding:6px 16px 6px 0;text-align:left;vertical-align:top}
blockquote{margin:.8em 0;padding:.1em 0 .1em 14px;border-left:3px solid #0a84ff}figure{margin:1em 0}img{max-width:100%;border-radius:10px}
hr{border:0;border-top:1px solid #8885;margin:1.4em 0}.who{color:#8e8e93;font-size:14px;margin-bottom:4px}
.bar{text-align:right;margin:.8em 0 -.3em}.copy{font:600 14px -apple-system,system-ui,sans-serif;padding:8px 14px;min-height:36px;border-radius:18px;border:0;background:#0a84ff;color:#fff}
#status{position:fixed;left:0;right:0;bottom:16px;text-align:center;font-weight:600}`;

// Copy keeps the formatting where the system allows it: rich HTML plus plain text, and the picture itself.
const PAGE_JS = `const say=t=>{const s=document.getElementById("status");s.textContent=t;setTimeout(()=>s.textContent="",2000)};
async function rich(el,text){try{await navigator.clipboard.write([new ClipboardItem({"text/html":new Blob([el.outerHTML],{type:"text/html"}),"text/plain":new Blob([text],{type:"text/plain"})})]);return true}catch(e){}
try{await navigator.clipboard.writeText(text);return true}catch(e){}const t=document.createElement("textarea");t.value=text;document.body.appendChild(t);t.select();const ok=document.execCommand("copy");t.remove();return ok}
const names={table:"table",code:"code",draft:"draft",img:"picture"};
document.querySelectorAll("[data-copy]").forEach(el=>{const k=el.dataset.copy,b=document.createElement("button");b.className="copy";b.textContent="Copy "+names[k];
const bar=document.createElement("div");bar.className="bar";bar.appendChild(b);b.onclick=async()=>{let ok=false;if(k==="img"){try{const img=el.querySelector("img");await navigator.clipboard.write([new ClipboardItem({[img.src.slice(5,img.src.indexOf(";"))]:fetch(img.src).then(r=>r.blob())})]);ok=true}catch(e){}}
else if(k==="table"){ok=await rich(el,[...el.rows].map(r=>[...r.cells].map(c=>c.innerText).join("\\t")).join("\\n"))}else ok=await rich(el,el.innerText);say(ok?"Copied "+names[k]:"Couldn't copy here")};el.before(bar)});`;

export function previewPage(title: string, who: string, bodyHtml: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>${PAGE_CSS}</style></head><body>
<div class="who">${esc(who)}</div>
${bodyHtml}
<p id="status"></p><script>${PAGE_JS}</script></body></html>`;
}

function embed(paths: string[]): { alt: string; src: string }[] {
  const out: { alt: string; src: string }[] = [];
  let total = 0;
  for (const p of paths) {
    const ext = (p.split(".").pop() || "").toLowerCase();
    const mime = MIME[ext];
    if (!mime || !existsSync(p)) continue;
    const size = statSync(p).size;
    if (total + size > IMG_CAP) continue;
    total += size;
    out.push({ alt: p.split("/").pop() || "picture", src: `data:${mime};base64,${readFileSync(p).toString("base64")}` });
  }
  return out;
}

// Pages are kept a day, so reopening the same message reuses its file.
function sweep() {
  try { for (const f of readdirSync(DIR)) { const p = join(DIR, f); if (Date.now() - statSync(p).mtimeMs > 86400000) unlinkSync(p); } } catch {}
}

// Writes the page and opens it on the device showing this pane. Resolves false if it couldn't open.
export async function openPreview(text: string, who: string, imagePaths: string[]): Promise<boolean> {
  mkdirSync(DIR, { recursive: true });
  sweep();
  const first = text.replace(/[#*_`>|\[\]]/g, "").split("\n").find((l) => l.trim())?.trim().slice(0, 40) || "Message";
  const name = `${first.replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-").slice(0, 32) || "message"}-${createHash("sha1").update(text).digest("hex").slice(0, 6)}.html`;
  const file = join(DIR, name);
  writeFileSync(file, previewPage(first, who, mdToHtml(text, embed(imagePaths))));
  const pr = Bun.spawn([REX, ...rs(), "open", file], { stdout: "ignore", stderr: "ignore" });
  return (await pr.exited) === 0;
}
