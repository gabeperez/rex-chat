// Key names from terminal escape sequences (plain CSI and the kitty keyboard protocol).

// Keys chat mode has no use for go to the agent pane as pressed, so its own shortcuts keep
// working (Claude, Codex or Antigravity alike). Chat mode keeps typing, Enter, Esc, Tab,
// Shift+Tab, paging, Ctrl+C, its Ctrl+F, Ctrl+O and Ctrl+T, and the editing keys (see editKey).
export const FWD = "\uE000", SUBMIT = "\uE002", KEY_END = "\uE001";
export const keyName = (mods: number, k: string) => [mods & 8 && "super", mods & 4 && "ctrl", mods & 2 && "alt", mods & 1 && "shift", k].filter(Boolean).join("+");
export const CSI_KEYS: Record<string, string> = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end", P: "f1", Q: "f2", R: "f3", S: "f4" };
export const TILDE_KEYS: Record<string, string> = { "2": "insert", "3": "delete", "5": "pageup", "6": "pagedown", "15": "f5", "17": "f6", "18": "f7", "19": "f8", "20": "f9", "21": "f10", "23": "f11", "24": "f12" };
export function csiName(seq: string): string {
  const m = seq.match(/^\x1b\[(\d*)(?:;(\d+))?([~A-Z])$/);
  if (!m) return "";
  const mods = Math.max(0, (+m[2] || 1) - 1) & 15;
  const k = m[3] === "~" ? TILDE_KEYS[m[1]] : CSI_KEYS[m[3]];
  return k ? keyName(mods, k) : "";
}
export function csiKey(seq: string): string {
  const m = seq.match(/^\x1b\[(\d*)(?:;(\d+))?([~A-Z])$/);
  if (!m) return "";
  const mods = Math.max(0, (+m[2] || 1) - 1) & 15;
  const k = m[3] === "~" ? TILDE_KEYS[m[1]] : CSI_KEYS[m[3]];
  // Bare cursor keys would move a cursor the field doesn't have; only modified ones go over.
  if (!k || (!mods && /^(left|right|home|end|insert|delete)$/.test(k))) return "";
  return keyName(mods, k);
}
