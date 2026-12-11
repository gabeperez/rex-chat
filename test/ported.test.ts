import { describe, expect, test } from "bun:test";
import { agentDraft, ownTrail, pushMsg, tailTrail, type Msg, type TrailEntry } from "../src/parsers.ts";
import { editKey, fieldStyles, insertText, newEditor, type Field } from "../src/editor.ts";
import { newer } from "../src/updates.ts";

describe("newer", () => {
  test("compares release numbers, not strings", () => {
    expect(newer("v1.2.10", "v1.2.9")).toBe(true);
    expect(newer("v1.0.0", "v1.0.0")).toBe(false);
    expect(newer("v1.0.0", "v1.0.1")).toBe(false);
    expect(newer("v1.0.0", "")).toBe(true);
    expect(newer("v2", "v1.9.9")).toBe(true);
  });
});

describe("agentDraft for Antigravity", () => {
  const rule = "\x1b[0m\x1b[38;2;60;64;67m" + "─".repeat(40) + "\x1b[0m";
  const screen = (input: string) => ["x", rule, input, rule, "foot"].join("\n");
  test("its grey hint is not a draft", () => {
    expect(agentDraft(screen("\x1b[0m\x1b[38;2;138;180;248m>\x1b[0m \x1b[0m\x1b[38;2;154;160;166mAccept-edits mode: x\x1b[0m")).text).toBe("");
  });
  test("typed text is", () => {
    expect(agentDraft(screen("\x1b[0m\x1b[38;2;138;180;248m>\x1b[1C\x1b[0mhalf typed draft")).text).toBe("half typed draft");
  });
  test("Claude's prompt still works", () => {
    expect(agentDraft(screen("❯ fix the bug")).text).toBe("fix the bug");
  });
});

describe("separate replies", () => {
  test("each agent text is its own message, with its own steps", () => {
    const msgs: Msg[] = [], mine = new Set<string>(), trail: TrailEntry[] = [];
    pushMsg(msgs, mine, "user", "go", 1);
    trail.push({ k: "note", s: "first" }); const a = pushMsg(msgs, mine, "agent", "first", 2)!; a.trail = ownTrail(trail);
    trail.push({ k: "step", s: "Ran tests" }, { k: "note", s: "second" }); const b = pushMsg(msgs, mine, "agent", "second", 3)!; b.trail = ownTrail(trail);
    trail.push({ k: "step", s: "Edited x" });
    expect(msgs.map((x) => x.text)).toEqual(["go", "first", "second"]);
    expect(b.trail!.map((e) => e.s)).toEqual(["Ran tests", "second"]);
    expect(tailTrail(trail).map((e) => e.s)).toEqual(["Edited x"]);
  });
});

describe("message field editing", () => {
  const field = (t = ""): Field => { const f = { input: "", ed: newEditor() }; if (t) insertText(f, t); return f; };
  test("cursor moves and inserts in the middle", () => {
    const f = field("hello world");
    editKey(f, "alt+left"); insertText(f, "big ");
    expect(f.input).toBe("hello big world");
  });
  test("Cmd+A then Cmd+B bolds the whole message, again unbolds", () => {
    const f = field("note");
    editKey(f, "super+a"); editKey(f, "super+b");
    expect(f.input).toBe("**note**");
    // The selection stays on the word, so the same key takes the markers off.
    editKey(f, "super+b");
    expect(f.input).toBe("note");
  });
  test("Option+Delete deletes a word, Cmd+Z brings it back", () => {
    const f = field("one two");
    editKey(f, "alt+backspace");
    expect(f.input).toBe("one ");
    editKey(f, "super+z");
    expect(f.input).toBe("one two");
  });
  test("Cmd+C asks the app to copy the selection; unknown keys go to the agent", () => {
    const f = field("abc");
    editKey(f, "super+a");
    expect(editKey(f, "super+c")).toEqual({ copy: "abc" });
    expect(editKey(f, "ctrl+r")).toBeNull();
  });
  test("Markdown markers are dimmed and the text styled", () => {
    const st = fieldStyles("a **b** c");
    expect(st[2] & 16).toBe(16);
    expect(st[4] & 1).toBe(1);
  });
});
