import { describe, expect, test } from "bun:test";
import {
  parseCodexBrowse,
  parseKeyChoice,
  agentDraft,
  agyError,
  agyModel,
  parsePanel,
  codexError,
  dropPadding,
  parseArrowMenu,
  parseHistorySearch,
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
    const r = "─".repeat(20) + "\n";
    expect(readSuggestion(r + '❯ \x1b[0m\x1b[2mTry "how does <filepath> work?"\x1b[0m')).toBe("");
    expect(readSuggestion(r + "❯ \x1b[0m\x1b[2mrun the tests and fix what fails\x1b[0m")).toBe("run the tests and fix what fails");
    expect(readSuggestion(r + "❯ \x1b[90msuggested prompt\x1b[0m")).toBe("suggested prompt");
    expect(readSuggestion(r + "❯ \x1b[0mfix the build")).toBe("");
  });
  test("an earlier message of yours in Codex's history is not a suggestion", () => {
    const r = "─".repeat(20);
    expect(readSuggestion(["› \x1b[48;2;68;68;68mReply with just: cherry\x1b[0m", "", "• cherry", r, "\x1b[1m›\x1b[0m Reply with just: fig", r].join("\n"))).toBe("");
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

describe("agent panels", () => {
  const rule = "─".repeat(60);
  test("each agent's normal screen, with its input line under a rule, is not a panel", async () => {
    const { parsePanel } = await import("../src/parsers.ts");
    expect(parsePanel(["Some reply text.", "", rule, "❯ ", rule, "", "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 4 agents"].join("\n"))).toBeNull();
    expect(parsePanel([">_ OpenAI Codex", rule, "› Ask Codex to do anything", rule, "  gpt low · /work", "  ← for agents · ? for shortcuts"].join("\n"))).toBeNull();
    expect(parsePanel([rule, ">", rule, "? for shortcuts                        accept-edits · Gemini · medium"].join("\n"))).toBeNull();
    // An agent that quit leaves its shell, which isn't a panel either.
    expect(parsePanel("Bye!\nuser@host proj %")).toBeNull();
  });
  test("a settings panel with its key hint, started after the last rule", async () => {
    const { parsePanel } = await import("../src/parsers.ts");
    const p = parsePanel(["old reply", "▔".repeat(60), "  Status   Config   Usage", "", "  Model:   Opus", "  Email:   someone", "", "  ←/→ to switch · esc to close"].join("\n"));
    expect(p).toEqual({ lines: ["Status   Config   Usage", "", "Model:   Opus", "Email:   someone"], hint: "←/→ to switch · esc to close" });
  });
  test("a long list keeps every row and knows the selected one", async () => {
    const { parsePanel } = await import("../src/parsers.ts");
    const rows = Array.from({ length: 60 }, (_, i) => `  ${i === 3 ? "❯" : " "} ✔ server ${i}        ${i} tools`);
    const p = parsePanel(["old reply", "─".repeat(60), "  MCP servers", "", ...rows, "", "  ↑/↓ to navigate · enter to view · esc to close"].join("\n"))!;
    expect(p.lines.length).toBe(62);
    expect(p.sel).toBe(5);
    expect(p.lines[5]).toContain("server 3");
  });
  test("a scrolling report with no hint is still a panel", async () => {
    const { parsePanel } = await import("../src/parsers.ts");
    expect(parsePanel(["  Total      ~329 tok/turn", "", "  Current session        ↓"].join("\n"))).toEqual({ lines: ["Total      ~329 tok/turn", "", "Current session        ↓"], hint: "" });
  });
});

test("what a command printed: the new lines above the input, without its echo", async () => {
  const { aboveInput, printedSince } = await import("../src/parsers.ts");
  const rule = "─".repeat(60);
  const before = aboveInput(["• Earlier reply.", rule, "› Ask Codex", rule, "  footer"].join("\n"));
  const after = aboveInput(["• Earlier reply.", "/pwd", "• Current working directory: /work/proj", rule, "› Ask Codex", rule, "  footer"].join("\n"));
  expect(before).toEqual(["• Earlier reply."]);
  expect(printedSince(before, after, "/pwd")).toBe("• Current working directory: /work/proj");
  expect(printedSince(before, before, "/pwd")).toBe("");
});

test("Antigravity's panels open under its input box", async () => {
  const { parsePanel } = await import("../src/parsers.ts");
  const rule = "─".repeat(60);
  const p = parsePanel([rule, ">", rule, "Tasks", "  No background tasks.", "Keyboard: ↑/↓ Navigate  ←/→ Page  enter View output  k Kill Task", "                     accept-edits · Gemini · medium"].join("\n"));
  expect(p).toEqual({ lines: ["Tasks", "No background tasks."], hint: "Keyboard: ↑/↓ Navigate  ←/→ Page  enter View output  k Kill Task" });
  // Claude's footer under its box is not a panel.
  expect(parsePanel([rule, "❯\u00a0", rule, "", "  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt"].join("\n"))).toBeNull();
});

test("a command run twice: its second output is found, not mistaken for the first", async () => {
  const { printedSince } = await import("../src/parsers.ts");
  const before = ["/mcp", "• a: connected", "Use /mcp verbose."];
  expect(printedSince(before, [...before, "/mcp", "• a: connected", "Use /mcp verbose."], "/mcp")).toBe("• a: connected\nUse /mcp verbose.");
});

test("an output that fills the screen pushes the old lines off it: all of it is new", async () => {
  const { printedSince } = await import("../src/parsers.ts");
  expect(printedSince(["• old line"], ["• a: connected", "• b: connected"], "/mcp")).toBe("• a: connected\n• b: connected");
  expect(printedSince(["• old line"], ["• old line"], "/mcp")).toBe("");
});

test("a tall draft in Claude's input box is not a panel", () => {
  const rule = "─".repeat(60);
  const screen = ["⏺ Done.", "", rule, "❯ first line of a long draft", ...Array(20).fill("  more of the draft"), rule, "", "  ⏵⏵ bypass permissions on (shift+tab to cycle)"].join("\n");
  expect(parsePanel(screen)).toBeNull();
});

test("a named session's labeled rule still marks Claude's input box", () => {
  const screen = ["⏺ Working on it.", "", "─".repeat(50) + " PH Mod ─", "❯ ", "─".repeat(60), "", "  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt"].join("\n");
  expect(parsePanel(screen)).toBeNull();
});

describe("checkbox questions, tabs and amend", () => {
  test("Claude's multi-select question: checkboxes, its tabs, and no stray Next", () => {
    const screen = ["─".repeat(60), "  Ask  Cities ✔   Units   Submit", "", "  Which cities should be added?", "  ❯ 1. [✔] Paris", "           Add a Paris forecast.", "    2. [ ] London", "           Add a London forecast.", "    3. [ ] Type something else", "       Next", "", "  ↑/↓ to navigate · ←/→ to switch · space to toggle · esc to cancel"].join("\n");
    const p = parsePrompt(screen)!;
    expect(p.multi).toBe(true);
    expect(p.tabs).toBe("Cities ✔   Units   Submit");
    expect(p.options.map((o) => o.label)).toEqual(["[✔] Paris", "[ ] London", "[ ] Type something else"]);
    expect(p.options[2].desc).toBe("");
    expect(p.question).toEqual(["Which cities should be added?"]);
  });
  test("Antigravity's multi-select question submits with Enter", () => {
    const screen = ["Question 1/1: Which cities would you like to add?", "", "> 1. [ ] Paris", "  2. [x] London", "  4. Write-in...".replace("4", "3"), "", "  ↑/↓ Navigate · space Toggle · enter Submit · esc Skip"].join("\n");
    const p = parsePrompt(screen)!;
    expect(p.multi).toBe(true);
    expect(p.hint).toContain("enter Submit");
    expect(p.tabs).toBeUndefined();
  });
  test("a permission prompt that takes words with a choice", () => {
    const screen = [" Do you want to proceed?", " ❯ 1. Yes", "   2. Yes, and don't ask again", "   3. No", "", " tab to amend · ctrl+x r to report unwanted prompt · esc to cancel"].join("\n");
    const p = parsePrompt(screen)!;
    expect(p.amend).toBe(true);
    expect(p.multi).toBeUndefined();
  });
  test("an ordinary question is neither", () => {
    const p = parsePrompt(["Allow running tests?", "", "❯ 1. Yes", "  2. No"].join("\n"))!;
    expect(p.multi || p.amend || p.tabs).toBeFalsy();
  });
});

describe("Claude's prompt history search", () => {
  test("the query and the match, on a wide pane", () => {
    const screen = ["⏺ Done.", "", "─".repeat(40), "❯ What does this project do?", "─".repeat(40), "  search prompts: what does  ⏵⏵ accept edits on (shift+tab to cycle)"].join("\n");
    expect(parseHistorySearch(screen)!.lines).toEqual(["⌕ what does", "", "What does this project do?"]);
  });
  test("a narrow pane wraps the label over two rows", () => {
    const screen = ["─".repeat(30), "❯ Run the shell command", "─".repeat(30), "  search         Run the  ⏵⏵ accept edits", "  prompts:"].join("\n");
    expect(parseHistorySearch(screen)!.lines[0]).toBe("⌕ Run the");
  });
  test("no search, no panel", () => {
    expect(parseHistorySearch(box(30, "❯ hello"))).toBeNull();
  });
});

describe("Antigravity panels and footer", () => {
  test("parsePanel detects > and ▶ selection markers for Antigravity panels", () => {
    const screen = [
      "──────────────────────────────",
      "> /model",
      "──────────────────────────────",
      "  Gemini 4 Hydrogen",
      "> Gemini 4 Neon (Medium)",
      "  Gemini 4 Flash",
      "↑/↓ Navigate · enter Select · esc Close",
    ].join("\n");
    const p = parsePanel(screen);
    expect(p).not.toBeNull();
    expect(p!.sel).toBe(1);
  });

  test("readAgyFoot handles both 2-part and 3-part footers", async () => {
    const parsers = await import("../src/parsers.ts");
    const f1 = parsers.readAgyFoot("  accept-edits · Gemini 4 Hydrogen · medium\n");
    expect(f1.mode).toBe("accept-edits");
    expect(parsers.agyModel).toBe("Gemini 4 Hydrogen · medium");
    const f2 = parsers.readAgyFoot("  accept-edits · Gemini 4 Neon (Medium)\n");
    expect(f2.mode).toBe("accept-edits");
    expect(parsers.agyModel).toBe("Gemini 4 Neon (Medium)");
  });
});

describe("one-key choices and Codex's browsing", () => {
  const rule = "─".repeat(40);
  test("Claude's session survey is an optional one-key question", () => {
    const screen = ["● Done.", "", "● How is Claude doing this session? (optional)", "  1: Bad    2: Fine   3: Good   0: Dismiss", "", rule, "❯ ", rule, "  ⏵⏵ accept edits on"].join("\n");
    const p = parseKeyChoice(screen)!;
    expect(p.kind).toBe("keys");
    expect(p.question).toEqual(["How is Claude doing this session? (optional)"]);
    expect(p.options.map((o) => [o.n, o.label])).toEqual([[1, "Bad"], [2, "Fine"], [3, "Good"], [0, "Dismiss"]]);
    // It never hides what you type in the agent's input.
    expect(agentDraft(screen.replace("❯ ", "❯ hello")).text).toBe("hello");
  });
  test("Codex's bold input marker still reads as its input", () => {
    const rule = "\x1b[0m\x1b[38;2;128;128;128m" + "─".repeat(40);
    const vt = ["• done", rule, "\x1b[0m\x1b[1m›\x1b[0m Reply with just: cherry", rule, "  GPT-6.1-Sol low"].join("\r\n");
    expect(agentDraft(vt).text).toBe("Reply with just: cherry");
  });
  test("the same words far up the conversation are not a question", () => {
    const screen = ["  1: Bad    2: Fine   3: Good   0: Dismiss", ...Array(10).fill("text"), rule, "❯ ", rule].join("\n");
    expect(parseKeyChoice(screen)).toBeNull();
  });
  test("Codex's browsing lists your messages, the highlighted one current", () => {
    const vt = ["\x1b[0m› \x1b[7mReply with just: cherry\x1b[0m", "", "• cherry", rule, "› Ask Codex to do anything", rule,
      "  Browsing · ↑↓/jk scroll · ←→/hl prompts · ⌃t details · ↵ rewind · esc back"].join("\r\n");
    const p = parseCodexBrowse(vt, ["Reply with just: cherry", "Reply with just: date"])!;
    expect(p.kind).toBe("browse");
    expect(p.options.map((o) => o.label)).toEqual(["Reply with just: cherry", "Reply with just: date"]);
    expect(p.cur).toBe(0);
    expect(parseCodexBrowse(vt.replace("Browsing", "Idle"), ["a"])).toBeNull();
  });
});
