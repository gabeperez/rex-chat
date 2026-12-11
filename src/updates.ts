// About once a day a chat view asks GitHub for the newest release of rex-chat. Only published
// releases count, never whatever is on main. If the installed copy is older, it installs the
// release in the background (install.sh --update); the next chat view runs it. Turned off
// (/update off) or on a development copy, it only says an update is out.
import { Effect } from "effect";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "fs";
import { dirname, join } from "path";

const REPO = "gabeperez/rex-chat";
const TAG_RE = /^v\d+(\.\d+)*$/;

// "v1.2.10" > "v1.2.9"; anything unreadable counts as oldest.
export const newer = (a: string, b: string): boolean => {
  const n = (v: string) => (v.match(/\d+/g) || []).map(Number);
  const x = n(a), y = n(b);
  for (let k = 0; k < Math.max(x.length, y.length); k++) if ((x[k] || 0) !== (y[k] || 0)) return (x[k] || 0) > (y[k] || 0);
  return false;
};

export interface UpdateUi { note: (s: string) => void; flash: (s: string, ms: number) => Effect.Effect<void> }
export const makeUpdater = (home: string, testMode: boolean, ui: UpdateUi) => {
  // The install folder holds the entry file, install.sh and version.json.
  const share = dirname(Bun.main), autoFile = join(home, ".config", "rex-chat", "autoupdate");
  const checkFile = join(home, ".local", "state", "rex-chat", "update-check"), log = join(dirname(checkFile), "update.log");
  let updating = false;
  const installed = (): { version: string; dev: boolean } => {
    try { const v = JSON.parse(readFileSync(join(share, "version.json"), "utf8")); return { version: String(v.version || ""), dev: !!v.dev }; } catch { return { version: "", dev: true }; }
  };
  const latest = Effect.tryPromise(async () => {
    const r = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { "User-Agent": "rex-chat", Accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(8000) });
    return r.ok ? String(((await r.json()) as any)?.tag_name || "") : "";
  }).pipe(Effect.orElseSucceed(() => ""));

  const check = (now = false): Effect.Effect<void> => Effect.gen(function* () {
    if (updating && now) return yield* ui.flash("An update is already installing", 3000);
    if (testMode || updating || !existsSync(join(share, "install.sh"))) return;
    if (!now) {
      // Checked recently: keep showing what that check found, without asking GitHub again.
      const recent = (() => { try { return Date.now() - statSync(checkFile).mtimeMs < 20 * 3600e3 ? readFileSync(checkFile, "utf8").trim() : null; } catch { return null; } })();
      if (recent !== null) { if (TAG_RE.test(recent) && newer(recent, installed().version)) ui.note(`Update ${recent} available · /update`); return; }
    }
    const tag = yield* latest;
    if (!TAG_RE.test(tag)) { if (now) yield* ui.flash("Couldn't reach GitHub to check for updates", 4000); return; }
    // Only a check that got an answer waits a day; a failed one tries again next time.
    try { mkdirSync(dirname(checkFile), { recursive: true }); writeFileSync(checkFile, tag + "\n"); } catch {}
    const me = installed();
    if (!newer(tag, me.version)) { ui.note(""); if (now) yield* ui.flash(`rex-chat is up to date (${me.version || "development copy"})`, 3000); return; }
    const auto = (() => { try { return readFileSync(autoFile, "utf8").trim() !== "off"; } catch { return true; } })();
    if (now && me.dev) { ui.note(`Update ${tag} available`); return yield* ui.flash(`${tag} is out. This is a development copy, so update it from your checkout (./install.sh).`, 6000); }
    if (!now && (me.dev || !auto)) return ui.note(`Update ${tag} available · /update`);
    updating = true; ui.note(`Updating to ${tag}…`);
    const code = yield* Effect.promise(() => Bun.spawn(["sh", "-c", `sh "$0" --update "$1" >"$2" 2>&1`, join(share, "install.sh"), tag, log], { stdout: "ignore", stderr: "ignore" }).exited);
    updating = false;
    ui.note(code === 0 ? `Updated to ${tag} · reopen chat mode to use it` : "Update failed · /update tries again");
    yield* ui.flash(code === 0 ? `rex-chat ${tag} installed. Reopen chat mode to use it.` : `Update failed, see ${log.replace(home, "~")}`, 6000);
  });
  const setAuto = (on: boolean) => Effect.gen(function* () {
    try { mkdirSync(dirname(autoFile), { recursive: true }); writeFileSync(autoFile, on ? "on\n" : "off\n"); } catch {}
    yield* ui.flash(on ? "Updates install automatically" : "Updates won't install on their own; /update installs one", 3500);
  });
  return { check, setAuto };
};
