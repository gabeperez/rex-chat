// The message field's text editing: cursor, selection, word and line moves, undo, Markdown keys.
import { copyText, preview, searchMode, takePaste } from "./app.ts";
import { fieldMap, memoize } from "./render.ts";
import { S } from "./state.ts";
import { chipBg, vis, wrapLine } from "./text.ts";
import { T, fg } from "./theme.ts";

// ---------- editing the field ----------
// The field edits like a Mac text field and a shell prompt: a cursor, a selection, word and line
// moves, deletes, undo, copy and paste. Positions count UTF-16 units and step over surrogate pairs.
// Code that sets `input` wholesale (history, drafts, sending) leaves the cursor at the end.
export let cur = 0, anchor: number | null = null, curFor = "", killed = "", lastEdit = "";
export const undos: { t: string; c: number }[] = [], redos: { t: string; c: number }[] = [];
export function setAnchor(a: number | null) { anchor = a; }
export function syncCur() {
  if (S.input !== curFor) { cur = S.input.length; anchor = null; curFor = S.input; lastEdit = ""; if (!S.input) { undos.length = 0; redos.length = 0; } }
  cur = Math.max(0, Math.min(cur, S.input.length));
  if (anchor !== null) anchor = Math.max(0, Math.min(anchor, S.input.length));
}
// Typing runs undo as one step; any other kind of change is a step of its own.
export function setText(t: string, c: number, kind = "") {
  if (t !== S.input && (!kind || kind !== lastEdit)) { undos.push({ t: S.input, c: cur }); if (undos.length > 300) undos.shift(); redos.length = 0; }
  S.input = t; cur = c; anchor = null; curFor = t; lastEdit = kind;
}
export function fieldSel(): [number, number] | null { return anchor === null || anchor === cur ? null : [Math.min(anchor, cur), Math.max(anchor, cur)]; }
export function insertText(t: string, kind = "") {
  syncCur();
  const [a, b] = fieldSel() || [cur, cur];
  setText(S.input.slice(0, a) + t + S.input.slice(b), a + t.length, kind);
}
export function cutRange(a: number, b: number, keep = true) {
  if (a > b) [a, b] = [b, a];
  if (a === b) return;
  if (keep) killed = S.input.slice(a, b);
  setText(S.input.slice(0, a) + S.input.slice(b), a);
}
export const lowSur = (i: number) => { const c = S.input.charCodeAt(i); return c >= 0xdc00 && c <= 0xdfff; };
export const stepL = (i: number) => { if (i <= 0) return 0; i--; if (i > 0 && lowSur(i)) i--; return i; };
export const stepR = (i: number) => { if (i >= S.input.length) return S.input.length; i++; if (i < S.input.length && lowSur(i)) i++; return i; };
export const wordCh = (ch: string | undefined) => !!ch && /[\p{L}\p{N}_]/u.test(ch);
export const wordL = (i: number) => { while (i > 0 && !wordCh(S.input[i - 1])) i = stepL(i); while (i > 0 && wordCh(S.input[i - 1])) i = stepL(i); return i; };
export const wordR = (i: number) => { while (i < S.input.length && !wordCh(S.input[i])) i = stepR(i); while (i < S.input.length && wordCh(S.input[i])) i = stepR(i); return i; };
export const lineStart = (i: number) => S.input.lastIndexOf("\n", i - 1) + 1;
export const lineEnd = (i: number) => { const k = S.input.indexOf("\n", i); return k < 0 ? S.input.length : k; };
// Up and Down inside a message of several lines: same column on the line above or below.
export function lineMove(dir: -1 | 1, extend: boolean): boolean {
  syncCur();
  const s0 = lineStart(cur), col = cur - s0;
  if (dir < 0 && s0 === 0) return false;
  const e0 = lineEnd(cur);
  if (dir > 0 && e0 === S.input.length) return false;
  const t0 = dir < 0 ? lineStart(s0 - 1) : e0 + 1;
  moveTo(Math.min(t0 + col, lineEnd(t0)), extend);
  return true;
}
export function moveTo(to: number, extend: boolean) {
  if (extend) { if (anchor === null) anchor = cur; cur = to; if (anchor === cur) anchor = null; }
  else { cur = to; anchor = null; }
  lastEdit = "";
}
// Markdown formatting from the keyboard. With a selection, `m` goes around it (or comes off if
// it's already there); without one, a pair goes in with the cursor between.
export function wrapSel(m: string) {
  syncCur();
  const sel = fieldSel();
  if (!sel) { setText(S.input.slice(0, cur) + m + m + S.input.slice(cur), cur + m.length); return; }
  // Markers go around the words, not the spaces at the selection's edges ("* this*" isn't Markdown).
  let [a, b] = sel;
  while (a < b && /\s/.test(S.input[a])) a++;
  while (b > a && /\s/.test(S.input[b - 1])) b--;
  if (a === b) return;
  if (S.input.slice(a - m.length, a) === m && S.input.slice(b, b + m.length) === m) {
    setText(S.input.slice(0, a - m.length) + S.input.slice(a, b) + S.input.slice(b + m.length), b - m.length);
    anchor = a - m.length; return;
  }
  setText(S.input.slice(0, a) + m + S.input.slice(a, b) + m + S.input.slice(b), b + m.length);
  anchor = a + m.length;
}
// Cmd+K: the selection becomes a link's text (or its address, if it is one).
export function makeLink() {
  syncCur();
  const [a, b] = fieldSel() || [cur, cur], t = S.input.slice(a, b);
  if (/^https?:\/\/\S+$/.test(t)) setText(S.input.slice(0, a) + "[](" + t + ")" + S.input.slice(b), a + 1);
  else setText(S.input.slice(0, a) + "[" + t + "]()" + S.input.slice(b), a + t.length + 3 - (t ? 0 : 2));
}
// Cmd+Shift+8 and Cmd+Shift+7: the lines under the cursor or selection become a list, or stop being one.
export function makeList(numbered: boolean) {
  syncCur();
  const [a, b] = fieldSel() || [cur, cur];
  const s0 = lineStart(a), e0 = lineEnd(b);
  const lines = S.input.slice(s0, e0).split("\n");
  const mark = (k: number) => (numbered ? `${k + 1}. ` : "- ");
  const re = numbered ? /^\d+\. / : /^[-*•] /;
  const off = lines.every((l) => re.test(l));
  const out = lines.map((l, k) => (off ? l.replace(re, "") : mark(k) + l.replace(/^([-*•] |\d+\. )/, ""))).join("\n");
  setText(S.input.slice(0, s0) + out + S.input.slice(e0), s0 + out.length);
}
// One editing key, by name ("alt+left", "super+backspace", "ctrl+w"). False: not an editing key,
// so it goes on to the agent as before.
export function editKey(name: string): boolean {
  if (!name || searchMode || preview) return false;
  syncCur();
  const parts = name.split("+"), key = parts.pop()!, m = new Set(parts);
  const sh = m.has("shift"), sup = m.has("super"), alt = m.has("alt"), ctl = m.has("ctrl");
  const sel = fieldSel();
  const del = (to: number, cut = false) => { if (sel) cutRange(sel[0], sel[1], false); else cutRange(cur, to, cut); };
  switch (key) {
    case "left": case "right": {
      const L = key === "left";
      if (sel && !sh && !sup && !alt && !ctl) { moveTo(L ? sel[0] : sel[1], false); return true; }
      moveTo(sup ? (L ? lineStart(cur) : lineEnd(cur)) : alt || ctl ? (L ? wordL(cur) : wordR(cur)) : L ? stepL(cur) : stepR(cur), sh);
      return true;
    }
    case "home": case "end": moveTo(ctl || sup ? (key === "home" ? 0 : S.input.length) : key === "home" ? lineStart(cur) : lineEnd(cur), sh); return true;
    case "up": case "down":
      if (sup || (ctl && !sh)) { moveTo(key === "up" ? 0 : S.input.length, sh); return true; }
      if (alt) { moveTo(key === "up" ? lineStart(cur) : lineEnd(cur), sh); return true; }
      return sh ? (lineMove(key === "up" ? -1 : 1, true) || (moveTo(key === "up" ? 0 : S.input.length, true), true)) : false;
    case "backspace":
      if (!S.input) return true;
      del(sup ? lineStart(cur) === cur ? stepL(cur) : lineStart(cur) : alt || ctl ? wordL(cur) : stepL(cur), sup || alt || ctl);
      return true;
    case "delete":
      del(sup ? lineEnd(cur) === cur ? stepR(cur) : lineEnd(cur) : alt || ctl ? wordR(cur) : stepR(cur), sup || alt || ctl);
      return true;
  }
  if (sup && !alt && !ctl) {
    if (key === "a" && !sh) { anchor = 0; cur = S.input.length; if (!S.input) anchor = null; return true; }
    if (key === "z" && !sh) { const u = undos.pop(); if (u) { redos.push({ t: S.input, c: cur }); S.input = u.t; cur = u.c; anchor = null; curFor = S.input; lastEdit = ""; } return true; }
    if ((key === "z" && sh) || key === "y") { const r = redos.pop(); if (r) { undos.push({ t: S.input, c: cur }); S.input = r.t; cur = r.c; anchor = null; curFor = S.input; lastEdit = ""; } return true; }
    if (key === "c" && !sh) { if (sel) copyText(S.input.slice(sel[0], sel[1])); return true; }
    if (key === "x" && !sh) { if (sel) { copyText(S.input.slice(sel[0], sel[1])); cutRange(sel[0], sel[1], false); } return true; }
    if (key === "v" && !sh) { try { const t = Bun.spawnSync(["pbpaste"]).stdout.toString(); if (t) takePaste(t); } catch {} return true; }
    if (!sh && key === "b") { wrapSel("**"); return true; }
    if (!sh && key === "i") { wrapSel("*"); return true; }
    if (!sh && key === "e") { wrapSel("`"); return true; }
    if (!sh && key === "k") { makeLink(); return true; }
    if (sh && key === "x") { wrapSel("~~"); return true; }
    if (sh && (key === "8" || key === "*")) { makeList(false); return true; }
    if (sh && (key === "7" || key === "&")) { makeList(true); return true; }
    return false;
  }
  if (ctl && !alt && !sup && !sh) switch (key) {
    case "a": moveTo(lineStart(cur), false); return true;
    case "e": moveTo(lineEnd(cur), false); return true;
    case "b": moveTo(stepL(cur), false); return true;
    case "h": if (S.input) del(stepL(cur)); return true;
    case "k": if (!S.input) return false; if (sel) del(cur); else cutRange(cur, lineEnd(cur) === cur ? stepR(cur) : lineEnd(cur)); return true;
    case "u": if (sel) del(cur); else cutRange(lineStart(cur) === cur ? stepL(cur) : lineStart(cur), cur); return true;
    case "w": if (S.input) del(wordL(cur), true); return true;
    case "y": if (killed) insertText(killed); return true;
    case "d": if (!S.input) return false; del(stepR(cur)); return true;
  }
  if (alt && !ctl && !sup && !sh) switch (key) {
    case "b": moveTo(wordL(cur), false); return true;
    case "f": moveTo(wordR(cur), false); return true;
    case "d": del(wordR(cur), true); return true;
  }
  return false;
}
// The field's lines for drawing: the window of up to `max` wrapped lines around the cursor, the
// selection in reverse video, and the cursor's line (within that window) and column.
export function inputView(width: number, max = 5): { shown: string[]; row: number; col: number; lines: { s: string; at: number }[] } {
  syncCur();
  const lines: { s: string; at: number }[] = [];
  let off = 0;
  for (const p of S.input.split("\n")) { let o = off; for (const l of wrapLine(p, width)) { lines.push({ s: l, at: o }); o += l.length; } off += p.length + 1; }
  let li = 0;
  for (let k = 0; k < lines.length; k++) if (lines[k].at <= cur) li = k;
  const start = Math.max(0, Math.min(li, lines.length - max));
  const sel = fieldSel(), st = fieldStyles();
  const shown = lines.slice(start, start + max).map(({ s, at }) => {
    // One style per character: Markdown you type shows as it will look, its markers dimmed.
    let out = "", prev = "";
    for (let i = 0; i < s.length; i++) {
      const g = at + i, f = st[g] || 0, inSel = !!sel && g >= sel[0] && g < sel[1];
      const code = (f & 1 ? "\x1b[1m" : "") + (f & 2 ? "\x1b[3m" : "") + (f & 4 ? "\x1b[9m" : "") + (f & 8 ? chipBg() : "") + (f & 16 ? fg(T.sub) : "") + (inSel ? "\x1b[7m" : "");
      if (code !== prev) { out += "\x1b[22;23;29;27;49m" + fg(T.text) + code; prev = code; }
      out += s[i];
    }
    return prev ? out + "\x1b[22;23;29;27;49m" + fg(T.text) : out;
  });
  return { shown, row: li - start, col: vis(S.input.slice(lines[li].at, cur)), lines: lines.slice(start, start + max) };
}
// Markdown styles for each character of the field: 1 bold, 2 italic, 4 struck, 8 code, 16 marker.
export function fieldStyles(): number[] {
  return memoize(`fs|${S.input}`, () => {
    const st: number[] = new Array(S.input.length).fill(0);
    const mark = (m: RegExpMatchArray, open: number, close: number, f: number) => {
      const a = m.index!, b = a + m[0].length;
      for (let i = a; i < b; i++) st[i] |= i < a + open || i >= b - close ? 16 : f;
    };
    for (const m of S.input.matchAll(/`[^`\n]+`/g)) mark(m, 1, 1, 8);
    const free = (m: RegExpMatchArray) => !st.slice(m.index!, m.index! + m[0].length).some((x) => x & 8);
    for (const m of S.input.matchAll(/\*\*[^*\n]+\*\*|__[^_\n]+__/g)) if (free(m)) mark(m, 2, 2, 1);
    for (const m of S.input.matchAll(/(?<![*\w])\*[^*\s][^*\n]*?\*(?!\*)|(?<!\w)_[^_\s][^_\n]*?_(?!\w)/g)) if (free(m)) mark(m, 1, 1, 2);
    for (const m of S.input.matchAll(/~~[^~\n]+~~/g)) if (free(m)) mark(m, 2, 2, 4);
    for (const m of S.input.matchAll(/^(?:[-*•] |\d+\. |> )/gm)) for (let i = m.index!; i < m.index! + m[0].length; i++) st[i] |= 16;
    return st;
  });
}
export function clickField(x: number, y: number, extend: boolean): boolean {
  const f = fieldMap;
  if (!f || !S.input || y < f.top || y >= f.top + f.lines.length || x < f.col - 1) return false;
  syncCur();
  const { s, at } = f.lines[y - f.top];
  let i = 0;
  while (i < s.length && vis(s.slice(0, i + 1)) <= x - f.col) i++;
  if (i < s.length && lowSur(at + i)) i++;
  moveTo(Math.min(S.input.length, at + i), extend);
  return true;
}
