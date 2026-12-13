// Selecting part of a message by its screen rows, and finding that part in the message's own text,
// so a copy has no screen wrapping, bubble padding or highlight-row artifacts.

type Tok = { s: string; c0: number; c1: number }; // c0/c1: 1-based columns, inclusive

const BULLET = /^[•◦▪‣·-]$/;

// Words on a screen row, with their columns. A wide character's second cell is "".
export function rowTokens(cells: string[]): Tok[] {
  const out: Tok[] = [];
  let cur: Tok | null = null;
  cells.forEach((c, i) => {
    const space = c === " " || c === " " || c === undefined;
    if (space) { if (cur) out.push(cur); cur = null; return; }
    if (!cur) cur = { s: "", c0: i + 1, c1: i + 1 };
    cur.s += c; cur.c1 = i + 1;
  });
  if (cur) out.push(cur);
  return out;
}

// The word under column x (or the nearest one on that row).
export function wordAt(cells: string[], x: number): Tok | null {
  const t = rowTokens(cells);
  if (!t.length) return null;
  return t.find((w) => x >= w.c0 && x <= w.c1) ?? t.reduce((a, w) => (Math.abs(w.c0 - x) < Math.abs(a.c0 - x) ? w : a));
}

type PTok = { s: string; i: number }; // i: index in the plain text
const plainTokens = (plain: string): PTok[] => [...plain.matchAll(/\S+/g)].map((m) => ({ s: m[0], i: m.index! }));

// Where the row sits in the plain text: the plain-token index of each row word, or null.
// The row's first and last words may be cut (a long link wrapped mid-word).
function locateRow(pt: PTok[], row: Tok[], from = 0): number[] | null {
  const words = row.filter((w) => !BULLET.test(w.s));
  if (!words.length) return null;
  const n = words.length;
  for (let i = from; i + n <= pt.length; i++) {
    let ok = true;
    for (let k = 0; k < n && ok; k++) {
      const p = pt[i + k].s, w = words[k].s;
      ok = n === 1 ? p.includes(w) : k === 0 ? p.endsWith(w) : k === n - 1 ? p.startsWith(w) : p === w;
    }
    if (ok) return row.map((w) => { const k = words.indexOf(w); return k < 0 ? -1 : i + k; });
  }
  return null;
}

export type End = { cells: string[]; x: number };

// The text between two selection ends (the first word of a through the last word of b), taken from
// the message's plain text. Null when either row can't be found there (a table, say).
export function sourceSpan(plain: string, a: End, b: End): string | null {
  const pt = plainTokens(plain);
  const ra = rowTokens(a.cells), rb = rowTokens(b.cells);
  const wa = wordAt(a.cells, a.x), wb = wordAt(b.cells, b.x);
  if (!wa || !wb) return null;
  const la = locateRow(pt, ra);
  if (!la) return null;
  let ia = la[ra.indexOf(ra.find((w) => w.c0 === wa.c0)!)];
  // Search for b from a's row on, so a repeated line resolves to the one after a.
  const lb = locateRow(pt, rb, Math.max(0, Math.min(...la.filter((v) => v >= 0)))) ?? locateRow(pt, rb);
  if (!lb) return null;
  let ib = lb[rb.indexOf(rb.find((w) => w.c0 === wb.c0)!)];
  if (ia < 0 || ib < 0) return null;
  if (ib < ia) [ia, ib] = [ib, ia];
  return plain.slice(pt[ia].i, pt[ib].i + pt[ib].s.length);
}
