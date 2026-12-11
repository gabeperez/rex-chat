import { describe, expect, test } from "bun:test";
import {
  agentDraft,
  agyError,
  agyModel,
  codexError,
  dropPadding,
  parseArrowMenu,
  parsePrompt,
  parseRewind,
  plainText,
  readAgyFoot,
  readFoot,
  readSuggestion,
} from "../src/parsers.ts";
import { everMine } from "../src/sources.ts";

const fixture = (name: string) => Bun.file(new URL(`./fixtures/${name}`, import.meta.url)).text();
// Claude's input box: a rule, the input rows, a rule, then its footer.
const box = (width: number, ...rows: string[]) => ["● Done.", "", "─".repeat(width), ...rows, "─".repeat(width), "  ? for shortcuts"].join("\n");

describe("questions and menus", () => {
  test("a numbered question card", () => {
    const screen = ["────────────────────────", "Allow running tests?", "", "❯ 1. Yes, allow once", "     Run bun test now", "  2. No, cancel"].join("\n");
    const p = parsePrompt(screen);
    expect(p).not.toBeNull();
    expect(p!.question).toEqual(["Allow running tests?"]);
    expect(p!.cur).toBe(0);
    expect(p!.options).toEqual([
      { n: 1, label: "Yes, allow once", desc: "Run bun test now" },
      { n: 2, label: "No, cancel", desc: "" },
    ]);
  });

  test("Antigravity's arrow menu, but not its slash-command menu", () => {
    const menu = ["Choose an option:", "  > Approve plan", "    Ask for changes", "↑/↓ Navigate · enter Confirm"].join("\n");
    const p = parseArrowMenu(menu);
    expect(p).not.toBeNull();
    expect(p!.cur).toBe(0);
    expect(p!.options.map((o) => o.label)).toEqual(["Approve plan", "Ask for changes"]);
    const slash = ["  > /plan", "    /clear", "↑/↓ Navigate · tab Complete · enter Confirm"].join("\n");
    expect(parseArrowMenu(slash)).toBeNull();
  });

  test("Claude's unnumbered folder-trust menu", () => {
    const screen = [
      " Quick safety check: Is this a project you created or one you trust? (Like your",
      " own code, a well-known open source project, or work from your team). If not,",
      " take a moment to review what's in this folder first.",
      "",
      " Claude Code'll be able to read, edit, and execute files here.",
      "",
      " Security guide",
      "",
      " ❯ No, exit",
      "   Yes, I trust this folder",
      "",
      " enter to confirm · esc to cancel",
    ].join("\n");
    const p = parseArrowMenu(screen);
    expect(p).not.toBeNull();
    expect(p!.cur).toBe(0);
    expect(p!.options.map((o) => o.label)).toEqual(["No, exit", "Yes, I trust this folder"]);
    expect(p!.question[0]).toStartWith("Quick safety check:");
    expect(p!.question).toContain("Claude Code'll be able to read, edit, and execute files here.");
  });

  test("Claude's input box is not a menu", () => {
    const screen = box(24, "❯ ");
    expect(parseArrowMenu(screen)).toBeNull();
    expect(parsePrompt(screen)).toBeNull();
  });

  test("a reply that quotes Claude's menu hint is not a menu, and the draft is kept", () => {
    const screen = [
      "● Pick one of these:",
      "  ❯ Keep going",
      "    Stop here",
      "  The hint under them says enter to confirm · esc to cancel, as usual.",
      "─".repeat(80),
      "❯ fix the tests",
      "─".repeat(80),
      "  ? for shortcuts",
    ].join("\n");
    expect(parseArrowMenu(screen)).toBeNull();
    expect(parsePrompt(screen)).toBeNull();
    expect(agentDraft(screen)).toEqual({ text: "fix the tests", lines: 1 });
  });

  test("a menu drawn at the top of a pane padded with blank rows (Codex folder trust)", async () => {
    const vt = await fixture("codex-trust.vt");
    expect(parsePrompt(plainText(vt))).toBeNull();
    const p = parsePrompt(plainText(dropPadding(vt)));
    expect(p).not.toBeNull();
    expect(p!.question[0]).toStartWith("Trust this folder? Codex can read, edit, and run files here");
    expect(p!.cur).toBe(0);
    expect(p!.options.map((o) => o.label)).toEqual(["Trust and continue", "Back to Agent Command Center"]);
  });

  test("Claude's trust menu from a live capture with a hyperlink in it", async () => {
    const vt = await fixture("claude-trust.vt");
    const t = plainText(dropPadding(vt));
    expect(t).not.toContain("\x1b");
    expect(parsePrompt(t)).toBeNull();
    const p = parseArrowMenu(t);
    expect(p).not.toBeNull();
    expect(p!.question[0]).toStartWith("Quick safety check:");
    expect(p!.cur).toBe(0);
    expect(p!.options.map((o) => o.label)).toEqual(["No, exit", "Yes, I trust this folder"]);
    expect(agentDraft(dropPadding(vt))).toEqual({ text: "", lines: 0 });
  });

  test("Codex's hooks menu, read the way the view reads the pane", async () => {
    const raw = await fixture("codex-hooks-menu.txt");
    const p = parsePrompt(plainText(dropPadding(raw)));
    expect(p!.options.map((o) => o.label)).toEqual(["Review hooks", "Trust all and continue", "Continue without trusting (hooks won't run)"]);
    expect(p!.cur).toBe(0);
    // Its marked option ("› 1. Review hooks") is not something you typed.
    expect(agentDraft(raw)).toEqual({ text: "", lines: 0 });
    expect(agentDraft(dropPadding(raw))).toEqual({ text: "", lines: 0 });
  });

  test("Claude's rewind picker", () => {
    everMine.add("First prompt");
    everMine.add("Second prompt");
    const screen = ["Rewind", "  First prompt", "    2 files edited", "❯ Second prompt", "  (current)", "enter to continue"].join("\n");
    const p = parseRewind(screen);
    expect(p).not.toBeNull();
    expect(p!.kind).toBe("rewind");
    expect(p!.cur).toBe(1);
    expect(p!.options.map((o) => o.label)).toEqual(["First prompt", "Second prompt", "(current)"]);
    expect(p!.options[0].desc).toBe("2 files edited");
  });
});

describe("screen text", () => {
  test("escapes, hyperlinks and cursor steps", () => {
    expect(plainText("a\x1b]8;id=1;https://x.test\x1b\\link\x1b]8;;\x1b\\ b\x1b]0;title\x07c\x1b(Bd\x1b=e")).toBe("alink bcde");
    expect(plainText("one\x1b[1Ctwo\x1b[3Cthree")).toBe("one two   three");
    expect(plainText("\x1b[1m\x1b[38;2;1;2;3mbold\x1b[0m")).toBe("bold");
  });

  test("dropPadding removes blank rows at the bottom only", () => {
    expect(dropPadding("top\n\nmiddle\n \n\x1b[0m \n")).toBe("top\n\nmiddle");
  });
});

describe("footers", () => {
  test("Claude's mode, background work and context left", () => {
    const f = readFoot("Context left until auto-compact: 14%\n⏵⏵ accept edits on (shift+tab to cycle) · 2 shells");
    expect(f.mode).toBe("accept edits");
    expect(f.ctx).toBe("14%");
    expect(f.extras).toEqual(["2 shells"]);
    expect(readFoot("  ? for shortcuts").mode).toBe("default");
    expect(readFoot("✻ Compacting conversation…").compacting).toBe(true);
  });

  test("Antigravity's mode and model", () => {
    const f = readAgyFoot("  accept-edits · Gemini 4 Neon · high");
    expect(f.mode).toBe("accept-edits");
    expect(agyModel).toBe("Gemini 4 Neon · high");
  });
});

describe("the agent's input line", () => {
  test("a typed draft, but not a grey suggestion", () => {
    expect(agentDraft("❯ hello world")).toEqual({ text: "hello world", lines: 1 });
    expect(agentDraft("❯ \x1b[90msuggested prompt\x1b[0m")).toEqual({ text: "", lines: 0 });
  });

  test("a draft that starts like a numbered option is still a draft", () => {
    expect(agentDraft(box(80, "❯ 1. fix the tests"))).toEqual({ text: "1. fix the tests", lines: 1 });
  });

  test("soft-wrapped rows join into one line; real newlines stay", () => {
    expect(agentDraft(box(80,
      "❯ this is one long single line draft for main that is definitely longer than",
      "  eighty columns so the agent input wraps it onto two rows",
    ))).toEqual({ text: "this is one long single line draft for main that is definitely longer than eighty columns so the agent input wraps it onto two rows", lines: 2 });
    expect(agentDraft(box(80, "❯ first line", "  second line")).text).toBe("first line\nsecond line");
    // A word longer than the row is cut mid-word, with no space to put back.
    expect(agentDraft(box(80, "❯ see " + "a".repeat(74), "  " + "b".repeat(20) + " end")).text).toBe("see " + "a".repeat(74) + "b".repeat(20) + " end");
  });

  for (const width of [80, 120]) {
    test(`a pasted draft of several short lines keeps its newlines at ${width} columns`, () => {
      const lines = ["first line of the paste", "second line", "a third, somewhat longer line of the paste", "- a list item", "the end"];
      const d = agentDraft(box(width, "❯ " + lines[0], ...lines.slice(1).map((l) => "  " + l)));
      expect(d).toEqual({ text: lines.join("\n"), lines: lines.length });
    });
  }

  test("Antigravity's input line: typed text, not its grey hint", () => {
    const rule = "\x1b[0m\x1b[38;2;60;64;67m" + "─".repeat(40) + "\x1b[0m";
    const screen = (input: string) => ["x", rule, input, rule, "foot"].join("\n");
    expect(agentDraft(screen("\x1b[0m\x1b[38;2;138;180;248m>\x1b[0m \x1b[0m\x1b[38;2;154;160;166mAccept-edits mode: x\x1b[0m")).text).toBe("");
    expect(agentDraft(screen("\x1b[0m\x1b[38;2;138;180;248m>\x1b[1C\x1b[0mhalf typed draft")).text).toBe("half typed draft");
    expect(agentDraft(screen("❯ fix the bug")).text).toBe("fix the bug");
  });

  test("a menu on screen is not the draft; the input box under a rule is", () => {
    const trust = [" Claude Code'll be able to read, edit, and execute files here.", "", " ❯ No, exit", "   Yes, I trust this folder", "", " enter to confirm · esc to cancel"].join("\n");
    expect(agentDraft(trust)).toEqual({ text: "", lines: 0 });
    expect(agentDraft(["─".repeat(40), "› fix the hooks", "─".repeat(40), "  gpt-5 · 80% left"].join("\n")).text).toBe("fix the hooks");
  });

  test("Claude's suggestion, but not its empty-field placeholder", () => {
    expect(readSuggestion('❯ \x1b[0m\x1b[2mTry "how does <filepath> work?"\x1b[0m')).toBe("");
    expect(readSuggestion("❯ \x1b[0m\x1b[2mrun the tests and fix what fails\x1b[0m")).toBe("run the tests and fix what fails");
    expect(readSuggestion("❯ \x1b[90msuggested prompt\x1b[0m")).toBe("suggested prompt");
    expect(readSuggestion("❯ \x1b[0mfix the build")).toBe("");
  });
});

describe("errors shown only on screen", () => {
  test("Codex", () => {
    expect(codexError('■ {"message":"Model unavailable"}')).toBe("Model unavailable");
    expect(codexError("■ stream disconnected\n  before completion\n› ")).toBe("stream disconnected before completion");
    expect(codexError("all good")).toBe("");
  });

  test("Antigravity, only after your latest message", () => {
    expect(agyError("> hi\n⚠ Quota reached\n──────────────────────\n> \n──────────────────────")).toBe("Quota reached");
    expect(agyError("⚠ Quota reached\n> try again\n──────────────────────\n> \n──────────────────────")).toBe("");
  });
});
