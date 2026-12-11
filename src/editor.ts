// The message field edits like a Mac text field and a shell prompt: a cursor, a selection, word
// and line moves, deletes, undo, Markdown formatting keys. Positions count UTF-16 units and step
// over surrogate pairs. Code that sets `input` wholesale (history, drafts, sending) leaves the
// cursor at the end: the editor notices the text changed under it and resyncs.
import { vis, wrapInput } from "./parsers.ts";

type Snap = { t: string; c: number };
export interface Editor { cur: number; anchor: number | null; curFor: string; killed: string; lastEdit: string; undos: Snap[]; redos: Snap[] }
export interface Field { input: string; ed: Editor }
export const newEditor = (): Editor => ({ cur: 0, anchor: null, curFor: "", killed: "", lastEdit: "", undos: [], redos: [] });
// What an editing key asks of the app besides changing the field.
export type EditEffect = { copy?: string; paste?: true };

export const syncCur = (f: Field) => {
  const e = f.ed;
  if (f.input !== e.curFor) { e.cur = f.input.length; e.anchor = null; e.curFor = f.input; e.lastEdit = ""; if (!f.input) { e.undos.length = 0; e.redos.length = 0; } }
  e.cur = Math.max(0, Math.min(e.cur, f.input.length));
  if (e.anchor !== null) e.anchor = Math.max(0, Math.min(e.anchor, f.input.length));
};
// Typing runs undo as one step; any other kind of change is a step of its own.
const setText = (f: Field, t: string, c: number, kind = "") => {
  const e = f.ed;
  if (t !== f.input && (!kind || kind !== e.lastEdit)) { e.undos.push({ t: f.input, c: e.cur }); if (e.undos.length > 300) e.undos.shift(); e.redos.length = 0; }
  f.input = t; e.cur = c; e.anchor = null; e.curFor = t; e.lastEdit = kind;
};
export const fieldSel = (f: Field): [number, number] | null => { const { anchor, cur } = f.ed; return anchor === null || anchor === cur ? null : [Math.min(anchor, cur), Math.max(anchor, cur)]; };
export const insertText = (f: Field, t: string, kind = "") => {
  syncCur(f);
  const [a, b] = fieldSel(f) || [f.ed.cur, f.ed.cur];
  setText(f, f.input.slice(0, a) + t + f.input.slice(b), a + t.length, kind);
};
// Pasted text joins what's before the cursor with a space, as typing a word would.
export const pasteText = (f: Field, t: string) => {
  syncCur(f);
  const before = f.input.slice(0, fieldSel(f)?.[0] ?? f.ed.cur);
  insertText(f, (before && !/\s$/.test(before) && !t.startsWith("\n") ? " " : "") + t);
};
const cutRange = (f: Field, a: number, b: number, keep = true) => {
  if (a > b) [a, b] = [b, a];
  if (a === b) return;
  if (keep) f.ed.killed = f.input.slice(a, b);
  setText(f, f.input.slice(0, a) + f.input.slice(b), a);
};
const lowSur = (s: string, i: number) => { const c = s.charCodeAt(i); return c >= 0xdc00 && c <= 0xdfff; };
const stepL = (s: string, i: number) => { if (i <= 0) return 0; i--; if (i > 0 && lowSur(s, i)) i--; return i; };
const stepR = (s: string, i: number) => { if (i >= s.length) return s.length; i++; if (i < s.length && lowSur(s, i)) i++; return i; };
const wordCh = (ch: string | undefined) => !!ch && /[\p{L}\p{N}_]/u.test(ch);
const wordL = (s: string, i: number) => { while (i > 0 && !wordCh(s[i - 1])) i = stepL(s, i); while (i > 0 && wordCh(s[i - 1])) i = stepL(s, i); return i; };
const wordR = (s: string, i: number) => { while (i < s.length && !wordCh(s[i])) i = stepR(s, i); while (i < s.length && wordCh(s[i])) i = stepR(s, i); return i; };
const lineStart = (s: string, i: number) => s.lastIndexOf("\n", i - 1) + 1;
const lineEnd = (s: string, i: number) => { const k = s.indexOf("\n", i); return k < 0 ? s.length : k; };
const moveTo = (f: Field, to: number, extend: boolean) => {
  const e = f.ed;
  if (extend) { if (e.anchor === null) e.anchor = e.cur; e.cur = to; if (e.anchor === e.cur) e.anchor = null; }
  else { e.cur = to; e.anchor = null; }
  e.lastEdit = "";
};
// Up and Down inside a message of several lines: same column on the line above or below.
export const lineMove = (f: Field, dir: -1 | 1, extend: boolean): boolean => {
  syncCur(f);
  const s = f.input, cur = f.ed.cur, s0 = lineStart(s, cur), col = cur - s0;
  if (dir < 0 && s0 === 0) return false;
  const e0 = lineEnd(s, cur);
  if (dir > 0 && e0 === s.length) return false;
  const t0 = dir < 0 ? lineStart(s, s0 - 1) : e0 + 1;
  moveTo(f, Math.min(t0 + col, lineEnd(s, t0)), extend);
  return true;
};
// Markdown formatting from the keyboard. With a selection, `mk` goes around it (or comes off if
// it's already there); without one, a pair goes in with the cursor between.
const wrapSel = (f: Field, mk: string) => {
  syncCur(f);
  const s = f.input, sel = fieldSel(f), cur = f.ed.cur;
  if (!sel) { setText(f, s.slice(0, cur) + mk + mk + s.slice(cur), cur + mk.length); return; }
  // Markers go around the words, not the spaces at the selection's edges ("* this*" isn't Markdown).
  let [a, b] = sel;
  while (a < b && /\s/.test(s[a])) a++;
  while (b > a && /\s/.test(s[b - 1])) b--;
  if (a === b) return;
  if (s.slice(a - mk.length, a) === mk && s.slice(b, b + mk.length) === mk) {
    setText(f, s.slice(0, a - mk.length) + s.slice(a, b) + s.slice(b + mk.length), b - mk.length);
    f.ed.anchor = a - mk.length; return;
  }
  setText(f, s.slice(0, a) + mk + s.slice(a, b) + mk + s.slice(b), b + mk.length);
  f.ed.anchor = a + mk.length;
};
// Cmd+K: the selection becomes a link's text (or its address, if it is one).
const makeLink = (f: Field) => {
  syncCur(f);
  const s = f.input, [a, b] = fieldSel(f) || [f.ed.cur, f.ed.cur], t = s.slice(a, b);
  if (/^https?:\/\/\S+$/.test(t)) setText(f, s.slice(0, a) + "[](" + t + ")" + s.slice(b), a + 1);
  else setText(f, s.slice(0, a) + "[" + t + "]()" + s.slice(b), a + t.length + 3 - (t ? 0 : 2));
};
// Cmd+Shift+8 and Cmd+Shift+7: the lines under the cursor or selection become a list, or stop being one.
const makeList = (f: Field, numbered: boolean) => {
  syncCur(f);
  const s = f.input, [a, b] = fieldSel(f) || [f.ed.cur, f.ed.cur];
  const s0 = lineStart(s, a), e0 = lineEnd(s, b), lines = s.slice(s0, e0).split("\n");
  const re = numbered ? /^\d+\. / : /^[-*•] /, off = lines.every((l) => re.test(l));
  const out = lines.map((l, k) => (off ? l.replace(re, "") : (numbered ? `${k + 1}. ` : "- ") + l.replace(/^([-*•] |\d+\. )/, ""))).join("\n");
  setText(f, s.slice(0, s0) + out + s.slice(e0), s0 + out.length);
};
const undo = (f: Field, from: Snap[], to: Snap[]) => { const u = from.pop(); if (u) { to.push({ t: f.input, c: f.ed.cur }); f.input = u.t; f.ed.cur = u.c; f.ed.anchor = null; f.ed.curFor = f.input; f.ed.lastEdit = ""; } };

// One editing key, by name ("alt+left", "super+backspace", "ctrl+w"). null: not an editing key,
// so it goes on to the agent as before.
export const editKey = (f: Field, name: string): EditEffect | null => {
  if (!name) return null;
  syncCur(f);
  const parts = name.split("+"), key = parts.pop()!, mods = new Set(parts);
  const sh = mods.has("shift"), sup = mods.has("super"), alt = mods.has("alt"), ctl = mods.has("ctrl");
  const s = f.input, cur = f.ed.cur, sel = fieldSel(f), ok: EditEffect = {};
  const del = (to: number, keep = false) => { if (sel) cutRange(f, sel[0], sel[1], false); else cutRange(f, cur, to, keep); };
  switch (key) {
    case "left": case "right": {
      const L = key === "left";
      if (sel && !sh && !sup && !alt && !ctl) { moveTo(f, L ? sel[0] : sel[1], false); return ok; }
      moveTo(f, sup ? (L ? lineStart(s, cur) : lineEnd(s, cur)) : alt || ctl ? (L ? wordL(s, cur) : wordR(s, cur)) : L ? stepL(s, cur) : stepR(s, cur), sh);
      return ok;
    }
    case "home": case "end": moveTo(f, ctl || sup ? (key === "home" ? 0 : s.length) : key === "home" ? lineStart(s, cur) : lineEnd(s, cur), sh); return ok;
    case "up": case "down":
      if (sup || (ctl && !sh)) { moveTo(f, key === "up" ? 0 : s.length, sh); return ok; }
      if (alt) { moveTo(f, key === "up" ? lineStart(s, cur) : lineEnd(s, cur), sh); return ok; }
      if (!sh) return null;
      if (!lineMove(f, key === "up" ? -1 : 1, true)) moveTo(f, key === "up" ? 0 : s.length, true);
      return ok;
    case "backspace":
      if (!s) return ok;
      del(sup ? (lineStart(s, cur) === cur ? stepL(s, cur) : lineStart(s, cur)) : alt || ctl ? wordL(s, cur) : stepL(s, cur), sup || alt || ctl);
      return ok;
    case "delete":
      del(sup ? (lineEnd(s, cur) === cur ? stepR(s, cur) : lineEnd(s, cur)) : alt || ctl ? wordR(s, cur) : stepR(s, cur), sup || alt || ctl);
      return ok;
  }
  if (sup && !alt && !ctl) {
    if (key === "a" && !sh) { f.ed.anchor = s ? 0 : null; f.ed.cur = s.length; return ok; }
    if (key === "z" && !sh) { undo(f, f.ed.undos, f.ed.redos); return ok; }
    if ((key === "z" && sh) || key === "y") { undo(f, f.ed.redos, f.ed.undos); return ok; }
    if (key === "c" && !sh) return sel ? { copy: s.slice(sel[0], sel[1]) } : ok;
    if (key === "x" && !sh) { if (!sel) return ok; const t = s.slice(sel[0], sel[1]); cutRange(f, sel[0], sel[1], false); return { copy: t }; }
    if (key === "v" && !sh) return { paste: true };
    if (!sh && key === "b") { wrapSel(f, "**"); return ok; }
    if (!sh && key === "i") { wrapSel(f, "*"); return ok; }
    if (!sh && key === "e") { wrapSel(f, "`"); return ok; }
    if (!sh && key === "k") { makeLink(f); return ok; }
    if (sh && key === "x") { wrapSel(f, "~~"); return ok; }
    if (sh && (key === "8" || key === "*")) { makeList(f, false); return ok; }
    if (sh && (key === "7" || key === "&")) { makeList(f, true); return ok; }
    return null;
  }
  if (ctl && !alt && !sup && !sh) switch (key) {
    case "a": moveTo(f, lineStart(s, cur), false); return ok;
    case "e": moveTo(f, lineEnd(s, cur), false); return ok;
    case "b": moveTo(f, stepL(s, cur), false); return ok;
    case "h": if (s) del(stepL(s, cur)); return ok;
    case "k": if (!s) return null; if (sel) del(cur); else cutRange(f, cur, lineEnd(s, cur) === cur ? stepR(s, cur) : lineEnd(s, cur)); return ok;
    case "u": if (sel) del(cur); else cutRange(f, lineStart(s, cur) === cur ? stepL(s, cur) : lineStart(s, cur), cur); return ok;
    case "w": if (s) del(wordL(s, cur), true); return ok;
    case "y": if (f.ed.killed) insertText(f, f.ed.killed); return ok;
    case "d": if (!s) return null; del(stepR(s, cur)); return ok;
    case "_": undo(f, f.ed.undos, f.ed.redos); return ok;
  }
  if (alt && !ctl && !sup && !sh) switch (key) {
    case "b": moveTo(f, wordL(s, cur), false); return ok;
    case "f": moveTo(f, wordR(s, cur), false); return ok;
    case "d": del(wordR(s, cur), true); return ok;
  }
  return null;
};

// Markdown styles for each character of the field: 1 bold, 2 italic, 4 struck, 8 code, 16 marker.
export const fieldStyles = (input: string): number[] => {
  const st: number[] = new Array(input.length).fill(0);
  const mark = (m: RegExpMatchArray, open: number, close: number, fl: number) => {
    const a = m.index!, b = a + m[0].length;
    for (let i = a; i < b; i++) st[i] |= i < a + open || i >= b - close ? 16 : fl;
  };
  for (const m of input.matchAll(/`[^`\n]+`/g)) mark(m, 1, 1, 8);
  const free = (m: RegExpMatchArray) => !st.slice(m.index!, m.index! + m[0].length).some((x) => x & 8);
  for (const m of input.matchAll(/\*\*[^*\n]+\*\*|__[^_\n]+__/g)) if (free(m)) mark(m, 2, 2, 1);
  for (const m of input.matchAll(/(?<![*\w])\*[^*\s][^*\n]*?\*(?!\*)|(?<!\w)_[^_\s][^_\n]*?_(?!\w)/g)) if (free(m)) mark(m, 1, 1, 2);
  for (const m of input.matchAll(/~~[^~\n]+~~/g)) if (free(m)) mark(m, 2, 2, 4);
  for (const m of input.matchAll(/^(?:[-*•] |\d+\. |> )/gm)) for (let i = m.index!; i < m.index! + m[0].length; i++) st[i] |= 16;
  return st;
};

export type FieldLine = { s: string; at: number };
// The field's lines for drawing: the window of up to `max` wrapped lines around the cursor,
// Markdown styled with markers dimmed, the selection in reverse video, and the cursor's line
// (within that window) and column.
export const inputView = (f: Field, width: number, styles: number[], colors: { text: string; sub: string; chip: string }, max = 5): { shown: string[]; row: number; col: number; lines: FieldLine[] } => {
  syncCur(f);
  const input = f.input, cur = f.ed.cur, lines: FieldLine[] = [];
  let off = 0;
  for (const p of input.split("\n")) { let o = off; for (const l of wrapInput(p, width)) { lines.push({ s: l, at: o }); o += l.length; } off += p.length + 1; }
  let li = 0;
  for (let k = 0; k < lines.length; k++) if (lines[k].at <= cur) li = k;
  const start = Math.max(0, Math.min(li, lines.length - max)), sel = fieldSel(f), reset = "\x1b[22;23;29;27;49m" + colors.text;
  const shown = lines.slice(start, start + max).map(({ s, at }) => {
    let out = "", prev = "";
    for (let i = 0; i < s.length; i++) {
      const g = at + i, fl = styles[g] || 0, inSel = !!sel && g >= sel[0] && g < sel[1];
      const code = (fl & 1 ? "\x1b[1m" : "") + (fl & 2 ? "\x1b[3m" : "") + (fl & 4 ? "\x1b[9m" : "") + (fl & 8 ? colors.chip : "") + (fl & 16 ? colors.sub : "") + (inSel ? "\x1b[7m" : "");
      if (code !== prev) { out += reset + code; prev = code; }
      out += s[i];
    }
    return prev ? out + reset : out;
  });
  return { shown, row: li - start, col: lines[li] ? vis(input.slice(lines[li].at, cur)) : 0, lines: lines.slice(start, start + max) };
};
// A click in the field: the text position under column `x` of field line `row`.
export const clickAt = (f: Field, lines: FieldLine[], row: number, xCol: number, extend: boolean): boolean => {
  if (!f.input || row < 0 || row >= lines.length || xCol < -1) return false;
  syncCur(f);
  const { s, at } = lines[row];
  let i = 0;
  while (i < s.length && vis(s.slice(0, i + 1)) <= xCol) i++;
  if (i < s.length && lowSur(f.input, at + i)) i++;
  moveTo(f, Math.min(f.input.length, at + i), extend);
  return true;
};
