// Finding the files a message names when they aren't written the way PATH_RE expects: names with
// plain spaces (every macOS screenshot), file:// links with %20, and paths relative to the folder
// the agent works in.
import { copyFileSync, existsSync, mkdirSync, statSync } from "fs";
import { join } from "path";
import { MEDIA, recovered } from "./sources.ts";
import { HOME } from "./state.ts";
import { IMAGE_EXT, PATH_RE, VIDEO_EXT } from "./text.ts";

const isFile = (p: string) => { try { return statSync(p).isFile(); } catch { return false; } };
export const unescapePath = (p: string) => p.replace(/^file:\/\//, "").replace(/\\(.)/g, "$1").replace(/^~(?=\/)/, HOME);
// On disk, or gone but kept as a copy.
export const available = (p: string) => existsSync(p) || recovered.has(p);

const ROOT = /(?<![\w\/.~\\])(?:file:\/\/)?(?:~|\/(?:Users|private|tmp|var|Volumes|home))\//g;
const END = /\.[A-Za-z0-9]{1,8}(?=$|[\s,;:)\]'*.])/g;
// Rewrites such a path the way a terminal types a dropped file ("\ "), which the rest of the viewer
// reads. Only a path that names a real file changes. `ext` limits it to those kinds of file.
export function escapePaths(text: string, ext?: RegExp): string {
  if (!/[~\/]/.test(text)) return text;
  let out = "", from = 0;
  const starts = [...text.matchAll(ROOT)].map((m) => m.index!);
  starts.forEach((at, i) => {
    if (at < from) return;
    const seg = text.slice(at, Math.min(at + 500, starts[i + 1] ?? Infinity)).split(/[\n\r`"<>|]/)[0];
    let tries = 0;
    for (const m of seg.matchAll(END)) {
      if (++tries > 12) break;
      const raw = seg.slice(0, m.index! + m[0].length);
      let p = unescapePath(raw);
      if (raw.startsWith("file://") && /%[0-9a-f]{2}/i.test(p) && !isFile(p)) try { p = decodeURIComponent(p); } catch {}
      if (!isFile(p)) continue;
      const plain = raw.replace(/\\[^\n]/g, "");
      if ((/\s/.test(plain) || p !== unescapePath(raw)) && (!ext || ext.test(p))) {
        out += text.slice(from, at) + (raw.startsWith("file://") ? "file://" : "") + p.replace(/[\s\\()\[\]'",;:*&]/g, "\\$&");
        from = at + raw.length;
      }
      break;
    }
  });
  return out + text.slice(from);
}

// Folders the agent has worked in, newest last.
export const workDirs = new Set<string>();
export function addWorkDir(d: unknown) {
  if (typeof d !== "string" || !d.startsWith("/") || [...workDirs].pop() === d) return;
  workDirs.delete(d); workDirs.add(d);
}
// "out/chart.png": the file it means, in the latest folder that has one. A bare name ("logo.png")
// is left alone, since agents mention those all the time without having made them.
const REL_RE = /(?<![\w\/.~:@%\\-])(?:\.{1,2}\/)?(?:[\w.-]+\/)+[\w.-]*\w\.[A-Za-z0-9]{1,5}(?![\w\/])/g;
export function relativeFiles(text: string, want: (p: string) => boolean): string[] {
  if (!workDirs.size) return [];
  const dirs = [...workDirs].reverse(), out: string[] = [];
  for (const r of new Set(text.match(REL_RE) || [])) {
    if (!want(r)) continue;
    const hit = dirs.map((d) => join(d, r)).find(isFile);
    if (hit) out.push(hit);
  }
  return out;
}

// A picture dropped from the clipboard sits in a temp folder that macOS empties. Antigravity keeps
// only its path, so a copy is kept while the file is there, and used once it's gone.
export function keepTemp(text: string) {
  for (const raw of text.match(PATH_RE) || []) {
    const p = unescapePath(raw);
    if (!/^\/(?:private\/)?(?:var\/folders|tmp)\//.test(p) || !(IMAGE_EXT.test(p) || VIDEO_EXT.test(p))) continue;
    const copy = join(MEDIA, `t-${Bun.hash(p).toString(16)}${p.match(/\.\w+$/)![0].toLowerCase()}`);
    try {
      const st = existsSync(p) ? statSync(p) : null;
      if (st && st.size < 50 * 1024 * 1024 && (!existsSync(copy) || statSync(copy).mtimeMs < st.mtimeMs)) { mkdirSync(MEDIA, { recursive: true }); copyFileSync(p, copy); }
      if (!st && existsSync(copy)) recovered.set(p, copy);
    } catch {}
  }
}
