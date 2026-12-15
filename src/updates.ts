import { existsSync, readFileSync, statSync, mkdirSync, writeFileSync } from "fs";
import { basename, dirname, join } from "path";
import { draw } from "./render.ts";
import { HOME, S, TEST } from "./state.ts";

// ----- updates -----
// About once a day a chat view asks GitHub for the newest release of rex-chat. Only published
// releases count, never whatever is on main. If the installed copy is older, it installs the
// release in the background (install.sh --update); the next chat view runs it. Turned off
// (/update off) or on a development copy, it only says an update is out.
export const REPO = "gabeperez/rex-chat";
// The installed copy's folder: this file sits in its src/, or is bundled into rexchat.js there.
export const SHARE = basename(import.meta.dir) === "src" ? dirname(import.meta.dir) : import.meta.dir;
export const AUTO_FILE = join(HOME, ".config", "rex-chat", "autoupdate");
export const CHECK_FILE = join(HOME, ".local", "state", "rex-chat", "update-check");
export let updateNote = "", updating = false;
export function installed(): { version: string; dev: boolean } {
  try { const v = JSON.parse(readFileSync(join(SHARE, "version.json"), "utf8")); return { version: String(v.version || ""), dev: !!v.dev }; } catch { return { version: "", dev: true }; }
}
// "v1.2.10" > "v1.2.9"; anything unreadable counts as oldest.
export function newer(a: string, b: string): boolean {
  const n = (v: string) => (v.match(/\d+/g) || []).map(Number);
  const x = n(a), y = n(b);
  for (let k = 0; k < Math.max(x.length, y.length); k++) if ((x[k] || 0) !== (y[k] || 0)) return (x[k] || 0) > (y[k] || 0);
  return false;
}
export async function checkUpdate(now = false) {
  if (updating && now) { S.flash = "An update is already installing"; S.flashUntil = Date.now() + 3000; return; }
  if (TEST || updating || !existsSync(join(SHARE, "install.sh"))) return;
  if (!now) try {
    if (Date.now() - statSync(CHECK_FILE).mtimeMs < 20 * 3600e3) {
      // Checked recently: keep showing what that check found, without asking GitHub again.
      const seen = readFileSync(CHECK_FILE, "utf8").trim(), me = installed();
      // A copy run straight from a checkout has no version to compare, so a saved answer means nothing.
      if (/^v\d+(\.\d+)*$/.test(seen) && me.version && newer(seen, me.version)) { updateNote = `Update ${seen} available · /update`; S.lastFrame = ""; draw(); }
      return;
    }
  } catch {}
  let tag = "";
  try {
    const r = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { "User-Agent": "rex-chat", Accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(8000) });
    if (r.ok) tag = String(((await r.json()) as any)?.tag_name || "");
  } catch {}
  if (!/^v\d+(\.\d+)*$/.test(tag)) { if (now) { S.flash = "Couldn't reach GitHub to check for updates"; S.flashUntil = Date.now() + 4000; S.lastFrame = ""; draw(); } return; }
  // Only a check that got an answer waits a day; a failed one tries again next time.
  try { mkdirSync(dirname(CHECK_FILE), { recursive: true }); writeFileSync(CHECK_FILE, tag + "\n"); } catch {}
  const me = installed();
  if (!newer(tag, me.version)) { updateNote = ""; if (now) { S.flash = `rex-chat is up to date (${me.version || "development copy"})`; S.flashUntil = Date.now() + 3000; S.lastFrame = ""; draw(); } return; }
  const auto = (() => { try { return readFileSync(AUTO_FILE, "utf8").trim() !== "off"; } catch { return true; } })();
  if (now && me.dev) { updateNote = `Update ${tag} available`; S.flash = `${tag} is out. This is a development copy, so update it from your checkout (./install.sh).`; S.flashUntil = Date.now() + 6000; S.lastFrame = ""; draw(); return; }
  if (!now && (me.dev || !auto)) { updateNote = `Update ${tag} available · /update`; S.lastFrame = ""; draw(); return; }
  updating = true; updateNote = `Updating to ${tag}…`; S.lastFrame = ""; draw();
  const log = join(dirname(CHECK_FILE), "update.log");
  // The view may run from a terminal whose PATH lacks bun (it was started by its full path), and
  // the installer needs it: the bun running this view goes first on the installer's PATH.
  const env = { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH || "/usr/bin:/bin"}` };
  const pr = Bun.spawn(["sh", "-c", `sh "$0" --update "$1" >"$2" 2>&1`, join(SHARE, "install.sh"), tag, log], { stdout: "ignore", stderr: "ignore", env });
  const code = await pr.exited;
  updating = false;
  updateNote = code === 0 ? `Updated to ${tag} · reopen chat mode to use it` : "Update failed · /update tries again";
  S.flash = code === 0 ? `rex-chat ${tag} installed. Reopen chat mode to use it.` : `Update failed, see ${log.replace(HOME, "~")}`;
  S.flashUntil = Date.now() + 6000; S.lastFrame = ""; draw();
}
export function setAutoUpdate(on: boolean) {
  try { mkdirSync(dirname(AUTO_FILE), { recursive: true }); writeFileSync(AUTO_FILE, on ? "on\n" : "off\n"); } catch {}
  S.flash = on ? "Updates install automatically" : "Updates won't install on their own; /update installs one"; S.flashUntil = Date.now() + 3500;
}
