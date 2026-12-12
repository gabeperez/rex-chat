// Colours, and the look settings saved in the config folder (appearance, look, thinking, welcome card).
import { existsSync, readFileSync, mkdirSync } from "fs";
import { join } from "path";
import { memo } from "./render.ts";
import { HOME, S, TEST } from "./state.ts";
import { E } from "./text.ts";

// ---------- iOS-style rendering ----------
export const rgb = (r: number, g: number, b: number) => `${r};${g};${b}`;
// iOS system colours for dark and light appearance.
export const DARK = {
  base: rgb(0, 0, 0), text: rgb(255, 255, 255), onBlue: rgb(255, 255, 255),
  blue: rgb(10, 132, 255), fill: rgb(0, 98, 220), gray: rgb(38, 38, 41), chip: rgb(44, 44, 46),
  sub: rgb(142, 142, 147), hair: rgb(56, 56, 58), orange: rgb(255, 159, 10), red: rgb(255, 69, 58),
};
export const LIGHT = {
  base: rgb(255, 255, 255), text: rgb(0, 0, 0), onBlue: rgb(255, 255, 255),
  blue: rgb(0, 122, 255), fill: rgb(0, 98, 220), gray: rgb(233, 233, 235), chip: rgb(242, 242, 247),
  sub: rgb(142, 142, 147), hair: rgb(198, 198, 200), orange: rgb(255, 149, 0), red: rgb(255, 59, 48),
};
// Appearance: "auto" follows the terminal's background colour; /light and /dark pin it.
export const THEME_FILE = join(HOME, ".config", "rex-chat", "theme");
// Look: "plain" (names, times and text, the default) or BlueBubbles (bubbles drawn as pictures),
// saved as "imessage", its old name, so earlier choices still load.
// Thinking: show the agent's narration, steps and thinking above each reply. Off by default.
export const THINK_FILE = join(HOME, ".config", "rex-chat", "thinking");
export let showThinking = (() => { try { return readFileSync(THINK_FILE, "utf8").trim() === "on"; } catch { return false; } })();
export function setThinking(v: boolean, save = true) {
  showThinking = v; S.lastFrame = "";
  if (!save) return;
  S.flash = v ? "Thinking shown · /thinking or Ctrl+T hides it" : "Thinking hidden"; S.flashUntil = Date.now() + 2500;
  try { mkdirSync(join(HOME, ".config", "rex-chat"), { recursive: true }); Bun.write(THINK_FILE, (v ? "on" : "off") + "\n"); } catch {}
}
export const STYLE_FILE = join(HOME, ".config", "rex-chat", "style");
// Tests can pick the look without touching the saved setting: REXCHAT_STYLE=imessage.
export let chatStyle: "plain" | "imessage" = (() => { if (TEST && process.env.REXCHAT_STYLE) return /^(imessage|bluebubbles)$/.test(process.env.REXCHAT_STYLE) ? "imessage" : "plain"; try { return readFileSync(STYLE_FILE, "utf8").trim() === "imessage" ? "imessage" : "plain"; } catch { return "plain"; } })();
export function setStyle(v: "plain" | "imessage", save = true) {
  chatStyle = v;
  if (save) try { mkdirSync(join(HOME, ".config", "rex-chat"), { recursive: true }); Bun.write(STYLE_FILE, v + "\n"); } catch {}
  // The two looks lay the screen out differently, so start from a blank screen: no old cells,
  // no old image placements, no cached layout, and the newest messages in view.
  memo.clear(); S.scroll = 0;
  process.stdout.write(`${E}0m${E}2J\x1b_Ga=d,d=a,q=2\x1b\\`);
  S.lastFrame = "";
}
export let themePref: "auto" | "light" | "dark" = (() => { try { const t = readFileSync(THEME_FILE, "utf8").trim(); return t === "light" || t === "dark" ? t : "auto"; } catch { return "auto"; } })();
export let termIsLight = false;
export function setTermIsLight(v: boolean) { termIsLight = v; }
export let T = DARK;
export let BASE = "";
export function applyTheme() {
  T = themePref === "light" || (themePref === "auto" && termIsLight) ? LIGHT : DARK;
  BASE = bg(T.base) + fg(T.text);
  S.lastFrame = "";
}
export function setTheme(t: "auto" | "light" | "dark", save = true) {
  themePref = t;
  if (save) try { mkdirSync(join(HOME, ".config", "rex-chat"), { recursive: true }); Bun.write(THEME_FILE, t + "\n"); } catch {}
  applyTheme();
}
export const fg = (c: string) => `${E}38;2;${c}m`;
export const bg = (c: string) => `${E}48;2;${c}m`;
// First run: a short card at the bottom of the thread with the basics. It goes after your first
// message and comes back with /welcome.
export const WELCOME_FILE = join(HOME, ".config", "rex-chat", "welcomed");
export let welcomed = existsSync(WELCOME_FILE);
export function setWelcomed(v: boolean) {
  welcomed = v;
  if (TEST) return;
  try { mkdirSync(join(HOME, ".config", "rex-chat"), { recursive: true }); if (v) Bun.write(WELCOME_FILE, "1\n"); } catch {}
}
