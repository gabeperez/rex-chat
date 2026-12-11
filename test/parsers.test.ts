import { describe, expect, test } from "bun:test";
import { ProtobufWriter } from "effect/protobuf";
import {
  agentDraft,
  agyError,
  clip,
  codexError,
  dropPadding,
  parseArrowMenu,
  parsePrompt,
  parseProtobuf,
  parseRewind,
  parseTerminalInput,
  plainText,
  pbGet,
  plainMarkdownContext,
  prettyModel,
  prose,
  readAgyFoot,
  readFoot,
  readSuggestion,
  stepLine,
  stepSummary,
  toCells,
  vis,
  wrap,
} from "../src/parsers.ts";
import { DARK } from "../src/render.ts";

describe("protobuf parser (effect/protobuf)", () => {
  test("decodes nested Antigravity step fields and repeated tool calls", () => {
    const tsInner = ProtobufWriter.make().tag(1, 0).uint64(1700000000n).finish();
    const tsOuter = ProtobufWriter.make().tag(1, 2).bytes(tsInner).finish();
    const tool1 = ProtobufWriter.make()
      .tag(2, 2)
      .string("read_file")
      .tag(3, 2)
      .string(JSON.stringify({ Path: "/tmp/a.ts" }))
      .finish();
    const replyBody = ProtobufWriter.make()
      .tag(1, 2)
      .string("Done reading")
      .tag(3, 2)
      .string("Thinking carefully")
      .tag(7, 2)
      .bytes(tool1)
      .finish();
    const step = ProtobufWriter.make()
      .tag(5, 2)
      .bytes(tsOuter)
      .tag(20, 2)
      .bytes(replyBody)
      .finish();

    expect(pbGet(step, 5, 1, 1)).toBe(1700000000);
    const body = pbGet(step, 20);
    expect(body).toBeInstanceOf(Uint8Array);
    const fields = parseProtobuf(body as Uint8Array);
    expect(new TextDecoder().decode(fields.get(1)![0] as Uint8Array)).toBe("Done reading");
    expect(new TextDecoder().decode(fields.get(3)![0] as Uint8Array)).toBe("Thinking carefully");
    expect(fields.get(7)?.length).toBe(1);
  });

  test("handles truncated varint cleanly without throwing", () => {
    const truncated = new Uint8Array([0x08, 0x96]);
    expect(parseProtobuf(truncated).size).toBe(0);
  });
});

describe("screen parsers", () => {
  test("parses numbered prompt card", () => {
    const screen = [
      "────────────────────────",
      "Allow running tests?",
      "",
      "❯ 1. Yes, allow once",
      "     Run bun test now",
      "  2. No, cancel",
    ].join("\n");
    const p = parsePrompt(screen);
    expect(p).not.toBeNull();
    expect(p!.question).toEqual(["Allow running tests?"]);
    expect(p!.cur).toBe(0);
    expect(p!.options).toEqual([
      { n: 1, label: "Yes, allow once", desc: "Run bun test now" },
      { n: 2, label: "No, cancel", desc: "" },
    ]);
  });

  test("parses Antigravity arrow menu and ignores slash menus", () => {
    const menu = [
      "Choose an option:",
      "  > Approve plan",
      "    Ask for changes",
      "↑/↓ Navigate · enter Confirm",
    ].join("\n");
    const parsed = parseArrowMenu(menu);
    expect(parsed).not.toBeNull();
    expect(parsed!.cur).toBe(0);
    expect(parsed!.options.map((o) => o.label)).toEqual(["Approve plan", "Ask for changes"]);

    const slashMenu = ["  > /plan", "    /clear", "↑/↓ Navigate · tab Complete · enter Confirm"].join("\n");
    expect(parseArrowMenu(slashMenu)).toBeNull();
  });

  test("parses Claude's unnumbered folder-trust menu", () => {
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

  test("does not read Claude's input box as a menu", () => {
    const screen = ["● Done.", "", "────────────────────────", "❯ ", "────────────────────────", "  ? for shortcuts"].join("\n");
    expect(parseArrowMenu(screen)).toBeNull();
    expect(parsePrompt(screen)).toBeNull();
  });

  test("reads a menu drawn at the top of a pane padded with blank rows", async () => {
    const vt = await Bun.file(new URL("./fixtures/codex-trust.vt", import.meta.url)).text();
    expect(parsePrompt(plainText(vt))).toBeNull();
    const p = parsePrompt(plainText(dropPadding(vt)));
    expect(p).not.toBeNull();
    expect(p!.question[0]).toStartWith("Trust this folder? Codex can read, edit, and run files here");
    expect(p!.cur).toBe(0);
    expect(p!.options.map((o) => o.label)).toEqual(["Trust and continue", "Back to Agent Command Center"]);
  });

  test("reads Claude's trust menu from a live capture with a hyperlink in it", async () => {
    const vt = await Bun.file(new URL("./fixtures/claude-trust.vt", import.meta.url)).text();
    const t = plainText(dropPadding(vt));
    expect(t).not.toContain("\x1b");
    expect(parsePrompt(t)).toBeNull();
    const p = parseArrowMenu(t);
    expect(p).not.toBeNull();
    expect(p!.question[0]).toStartWith("Quick safety check:");
    expect(p!.cur).toBe(0);
    expect(p!.options.map((o) => o.label)).toEqual(["No, exit", "Yes, I trust this folder"]);
    expect(agentDraft(dropPadding(vt))).toEqual({ text: "", lines: 0 });
    expect(plainText("a\x1b]8;id=1;https://x.test\x1b\\link\x1b]8;;\x1b\\ b\x1b]0;title\x07c\x1b(Bd\x1b=e")).toBe("alink bcde");
  });

  test("parses Claude rewind picker", () => {
    const screen = [
      "Rewind",
      "  First prompt",
      "    2 files edited",
      "❯ Second prompt",
      "  (current)",
      "enter to continue",
    ].join("\n");
    const p = parseRewind(screen, new Set(["First prompt", "Second prompt"]));
    expect(p).not.toBeNull();
    expect(p!.kind).toBe("rewind");
    expect(p!.cur).toBe(1);
    expect(p!.options[0].desc).toBe("2 files edited");
  });

  test("parses Claude and Antigravity footers", () => {
    const claudeFoot = readFoot("Context left until auto-compact: 14%\n⏵⏵ accept edits on (shift+tab to cycle) · 2 shells");
    expect(claudeFoot.mode).toBe("accept edits");
    expect(claudeFoot.ctx).toBe("14%");
    expect(claudeFoot.extras).toEqual(["2 shells"]);

    const agyFoot = readAgyFoot("  accept-edits · Gemini 4 Neon · high");
    expect(agyFoot.foot.mode).toBe("accept-edits");
    expect(agyFoot.model).toBe("Gemini 4 Neon · high");
  });

  test("ignores Claude's empty-field placeholder but reads real suggestions", () => {
    expect(readSuggestion('❯\u00a0\x1b[0m\x1b[2mTry "how does <filepath> work?"\x1b[0m')).toBe("");
    expect(readSuggestion("❯\u00a0\x1b[0m\x1b[2mrun the tests and fix what fails\x1b[0m")).toBe("run the tests and fix what fails");
    expect(readSuggestion("❯\u00a0\x1b[0mfix the build")).toBe("");
  });

  test("joins the agent's soft-wrapped input rows but keeps real newlines", () => {
    const rule = "─".repeat(80);
    const box = (...rows: string[]) => ["● Done.", "", rule, ...rows, rule, "  ? for shortcuts"].join("\n");
    expect(agentDraft(box(
      "❯\u00a0this is one long single line draft for main that is definitely longer than",
      "  eighty columns so the agent input wraps it onto two rows",
    ))).toEqual({ text: "this is one long single line draft for main that is definitely longer than eighty columns so the agent input wraps it onto two rows", lines: 2 });
    expect(agentDraft(box("❯\u00a0first line", "  second line")).text).toBe("first line\nsecond line");
    expect(agentDraft(box("❯\u00a0see " + "a".repeat(74), "  " + "b".repeat(20) + " end")).text).toBe("see " + "a".repeat(74) + "b".repeat(20) + " end");
  });

  test("a menu on screen is not taken for the agent's input draft", async () => {
    const screen = await Bun.file(new URL("./fixtures/codex-hooks-menu.txt", import.meta.url)).text();
    expect(parsePrompt(dropPadding(screen))!.options.map((o) => o.label)).toEqual(["Review hooks", "Trust all and continue", "Continue without trusting (hooks won't run)"]);
    expect(agentDraft(screen)).toEqual({ text: "", lines: 0 });
    expect(agentDraft(dropPadding(screen))).toEqual({ text: "", lines: 0 });
    const trust = [" Claude Code'll be able to read, edit, and execute files here.", "", " ❯ No, exit", "   Yes, I trust this folder", "", " enter to confirm · esc to cancel"].join("\n");
    expect(agentDraft(trust)).toEqual({ text: "", lines: 0 });
    expect(agentDraft(["─".repeat(40), "› fix the hooks", "─".repeat(40), "  gpt-5 · 80% left"].join("\n")).text).toBe("fix the hooks");
  });

  test("parses drafts, suggestions, and screen-only errors", () => {
    expect(agentDraft("❯ hello world")).toEqual({ text: "hello world", lines: 1 });
    expect(agentDraft("❯ \x1b[90msuggested prompt\x1b[0m")).toEqual({ text: "", lines: 0 });
    expect(readSuggestion("❯ \x1b[90msuggested prompt\x1b[0m")).toBe("suggested prompt");
    expect(codexError('■ {"message":"Model unavailable"}')).toBe("Model unavailable");
    expect(agyError("> hi\n⚠ Quota reached\n──────────\n> \n──────────")).toBe("Quota reached");
  });
});

describe("terminal input parser", () => {
  test("parses Kitty CSI u, paste, OSC 11, cell size, mouse, and focus", () => {
    expect(parseTerminalInput("\x1b[13;2u")).toEqual([{ _tag: "Newline" }]);
    expect(parseTerminalInput("\x1b[13;5u")).toEqual([{ _tag: "SubmitKey", name: "ctrl+enter" }]);
    expect(parseTerminalInput("\x1b[200~hello\nworld\x1b[201~")).toEqual([{ _tag: "Paste", text: "hello\nworld" }]);
    expect(parseTerminalInput("\x1b]11;rgb:ffff/ffff/ffff\x07")).toEqual([{ _tag: "OscBg", isLight: true }]);
    expect(parseTerminalInput("\x1b[6;18;9t")).toEqual([{ _tag: "CellSize", height: 18, width: 9 }]);
    expect(parseTerminalInput("\x1b[<0;12;5M")).toEqual([{ _tag: "Mouse", button: 0, x: 12, y: 5, press: true }]);
    expect(parseTerminalInput("\x1b[I\x1b[O")).toEqual([
      { _tag: "Focus", focused: true },
      { _tag: "Focus", focused: false },
    ]);
    expect(parseTerminalInput("\x1b")).toEqual([{ _tag: "Escape" }]);
  });
});

describe("markdown, width, and steps", () => {
  test("vis and toCells stay aligned for ASCII, CJK, and emoji", () => {
    for (const sample of ["hello", "日本語", "hi 🚀!", "\x1b[1mbold\x1b[0m"]) {
      expect(vis(sample)).toBe(toCells(sample).length);
    }
    expect(vis("日本語")).toBe(6);
    expect(clip("hello world", 6)).toBe("hello…\x1b[0m");
  });

  test("formats prose code blocks and wraps long tokens", () => {
    const lines = prose("```ts\nconst x = 1\n```", plainMarkdownContext(DARK));
    expect(lines[0]).toContain("▤ ts · 1 line · click to copy");
    expect(wrap("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"]);
  });

  test("summarizes agent steps and pretty-prints models", () => {
    const steps = [
      stepLine("Edit", { file_path: "/a/b/foo.ts", old_string: "a", new_string: "a\nb" }),
      stepLine("Bash", { description: "Run tests" }),
      stepLine("Read", { file_path: "/a/b/bar.ts" }),
    ];
    expect(steps[0]).toBe("Edited foo.ts (+2 −1)");
    expect(stepSummary(steps)).toBe("Edited 1 file · ran 1 command · read 1 file");
    expect(prettyModel("claude-sonnet-4-5-20250929")).toBe("Sonnet 4.5");
  });
});
