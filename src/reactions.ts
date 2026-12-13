// Reactions, replies and the message sheet: what a tapped message offers, the badges, and the notes
// your next message carries to the agent.
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { plainOf } from "./render.ts";
import { HOME, S, TEST } from "./state.ts";
import type { MsgRef, Role } from "./state.ts";

// Reactions and the message menu. A tap on a bubble from a touch screen (or a right-click) opens a
// sheet above the field: reactions for the agent's messages, then Reply and Copy. A reaction shows as
// a badge on the bubble at once; the agent hears about it as a note at the top of your next message,
// so a heart never costs a turn. Taking it off before you send means nothing is sent.
export const REACTIONS = ["❤️", "👍", "👎", "😂", "‼️", "❓"];
export const msgKey = (m: { role: Role; text: string; at?: number }) => `${m.role}|${m.at ?? 0}|${m.text.slice(0, 80)}`;
export const REACT_FILE = TEST ? join(tmpdir(), "rexchat-test-reactions.json") : join(HOME, ".local", "state", "rex-chat", "reactions.json");
export let reactions: Record<string, string> = (() => { try { return JSON.parse(readFileSync(REACT_FILE, "utf8")) || {}; } catch { return {}; } })();
export let reactQueue: { key: string; emoji: string; excerpt: string }[] = [];
// One line of a message, for notes and quotes.
export function excerpt(text: string, n = 70): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t;
}
export function react(m: MsgRef, emoji: string) {
  const had = reactions[m.key];
  if (had === emoji) delete reactions[m.key]; else reactions[m.key] = emoji;
  reactQueue = reactQueue.filter((r) => r.key !== m.key);
  if (reactions[m.key]) reactQueue.push({ key: m.key, emoji, excerpt: excerpt(plainOf(m)) });
  const keys = Object.keys(reactions);
  if (keys.length > 400) for (const k of keys.slice(0, keys.length - 400)) delete reactions[k];
  try { mkdirSync(dirname(REACT_FILE), { recursive: true }); writeFileSync(REACT_FILE, JSON.stringify(reactions)); } catch {}
  S.sheetFor = null; S.lastFrame = "";
}
// The notes your message carries: reactions since you last wrote, and what it replies to.
export function withNotes(text: string): string {
  if (text.startsWith("/")) return text; // a command must stay first on its line
  const notes = reactQueue.map((r) => `[I reacted ${r.emoji} to your message: "${r.excerpt}"]`);
  if (S.replyTo) notes.push(`[Replying to your message: "${excerpt(plainOf(S.replyTo), 160)}"]`);
  reactQueue = []; S.replyTo = null;
  return notes.length ? [...notes, text].join("\n") : text;
}
// The other way: a message with notes shows its reply as a quote and hides the reaction notes,
// which already show as badges.
export const NOTE_RE = /^\[(I reacted \S+ to your message|Replying to your message): "(.*)"\]$/;
export function splitNotes(text: string): { reply: string; rest: string } {
  const lines = text.split("\n");
  let reply = "", k = 0;
  for (; k < lines.length; k++) { const m = lines[k].match(NOTE_RE); if (!m) break; if (m[1].startsWith("Replying")) reply = m[2]; }
  return k ? { reply, rest: lines.slice(k).join("\n") } : { reply: "", rest: text };
}// The tables (or failing those, the code blocks) in a message, for the sheet's extra copy button.
// Tables copy as their Markdown; code without its fences.
export function sheetExtra(text: string): { label: string; content: string } | null {
  const lines = text.replace(/\r/g, "").split("\n");
  const tables: string[] = [], code: string[] = [];
  let cur: string[] = [], fence: string | null = null, block: string[] = [];
  for (const l of lines) {
    const f = l.match(/^\s*(```|~~~)/);
    if (fence) { if (f && f[1] === fence) { code.push(block.join("\n")); fence = null; block = []; } else block.push(l); continue; }
    if (f) { fence = f[1]; continue; }
    if (/^\s*\|.*\|\s*$/.test(l)) { cur.push(l.trim()); continue; }
    if (cur.length >= 2) tables.push(cur.join("\n"));
    cur = [];
  }
  if (cur.length >= 2) tables.push(cur.join("\n"));
  if (tables.length) return { label: tables.length > 1 ? "Copy Tables" : "Copy Table", content: tables.join("\n\n") };
  if (code.length) return { label: "Copy Code", content: code.join("\n\n") };
  return null;
}
