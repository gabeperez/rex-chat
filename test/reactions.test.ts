import { describe, expect, test } from "bun:test";
import { excerpt, msgKey, react, reactions, splitNotes, withNotes, sheetExtra } from "../src/reactions.ts";
import { S } from "../src/state.ts";
import type { MsgRef } from "../src/state.ts";

const ref = (role: MsgRef["role"], text: string, at = 1000): MsgRef => ({ key: msgKey({ role, text, at }), role, text, at });

describe("message keys and excerpts", () => {
  test("msgKey is the role, the time and the first 80 characters", () => {
    expect(msgKey({ role: "agent", text: "hello", at: 42 })).toBe("agent|42|hello");
    expect(msgKey({ role: "user", text: "no time" })).toBe("user|0|no time");
    expect(msgKey({ role: "agent", text: "x".repeat(100), at: 1 })).toBe("agent|1|" + "x".repeat(80));
  });

  test("excerpt keeps one line and cuts long text with an ellipsis", () => {
    expect(excerpt("  two\n\nlines   here ")).toBe("two lines here");
    expect(excerpt("a".repeat(70))).toBe("a".repeat(70));
    expect(excerpt("a".repeat(71))).toBe("a".repeat(69) + "…");
    expect(excerpt("word word word", 10)).toBe("word word…");
  });
});

describe("notes on your next message", () => {
  test("a reaction becomes a note at the top of the next message, once", () => {
    const m = ref("agent", "All **done**, tests pass.");
    react(m, "❤️");
    expect(reactions[m.key]).toBe("❤️");
    expect(withNotes("thanks")).toBe('[I reacted ❤️ to your message: "All done, tests pass."]\nthanks');
    expect(withNotes("again")).toBe("again");
  });

  test("taking a reaction off before you send sends nothing", () => {
    const m = ref("agent", "Second reply", 2000);
    react(m, "👍");
    react(m, "👍");
    expect(reactions[m.key]).toBeUndefined();
    expect(withNotes("next")).toBe("next");
  });

  test("a reply quotes the message it answers", () => {
    S.replyTo = ref("agent", "Which file should I edit?", 3000);
    expect(withNotes("the README")).toBe('[Replying to your message: "Which file should I edit?"]\nthe README');
    expect(S.replyTo).toBeNull();
  });

  test("a command gets no notes; they wait for the next message", () => {
    const m = ref("agent", "Third reply", 4000);
    react(m, "😂");
    expect(withNotes("/compact")).toBe("/compact");
    expect(withNotes("ok")).toBe('[I reacted 😂 to your message: "Third reply"]\nok');
  });

  test("splitNotes shows the reply as a quote and hides reaction notes", () => {
    const text = '[I reacted ❤️ to your message: "All done"]\n[Replying to your message: "Which file?"]\nthe README';
    expect(splitNotes(text)).toEqual({ reply: "Which file?", rest: "the README" });
    expect(splitNotes('[I reacted 👍 to your message: "ok"]\nsure')).toEqual({ reply: "", rest: "sure" });
    expect(splitNotes("plain message")).toEqual({ reply: "", rest: "plain message" });
    // Only notes at the very top count.
    expect(splitNotes('hi\n[Replying to your message: "x"]')).toEqual({ reply: "", rest: 'hi\n[Replying to your message: "x"]' });
  });

  test("what withNotes writes, splitNotes reads back", () => {
    const m = ref("agent", "Round trip", 5000);
    react(m, "‼️");
    S.replyTo = m;
    const sent = withNotes("yes");
    expect(splitNotes(sent)).toEqual({ reply: "Round trip", rest: "yes" });
  });
});

describe("sheet copy button", () => {
  test("a table gets Copy Table, with its Markdown", () => {
    const t = "Intro\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\nAfter";
    expect(sheetExtra(t)).toEqual({ label: "Copy Table", content: "| A | B |\n|---|---|\n| 1 | 2 |" });
  });
  test("two tables copy together", () => {
    expect(sheetExtra("| a |\n|---|\n\ntext\n\n| b |\n|---|")?.label).toBe("Copy Tables");
  });
  test("code without fences, and tables win over code", () => {
    expect(sheetExtra("x\n```ts\nconst a = 1;\n```\n")).toEqual({ label: "Copy Code", content: "const a = 1;" });
    expect(sheetExtra("```\n| not | a table |\n```\n| t |\n|---|")?.label).toBe("Copy Table");
  });
  test("plain text gets nothing", () => {
    expect(sheetExtra("just words | with a pipe")).toBeNull();
  });
});
