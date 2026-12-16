import { describe, expect, test } from "bun:test";
import { writeFileSync } from "fs";
import { join } from "path";
import { csiKey, csiName, keyName } from "../src/keys.ts";
import { toCells } from "../src/render.ts";
import { HOME } from "../src/state.ts";
import { ESC_RE, PATH_RE, attachLabel, charW, chips, clip, cutVis, fmtBytes, inline, links, moreRows, openCode, prose, splitAttachments, vis, wrap, wrapLine } from "../src/text.ts";
import { newer } from "../src/updates.ts";

describe("width", () => {
  test("vis and toCells agree for ASCII, CJK-free text, emoji and styles", () => {
    for (const s of ["hello", "hi 🚀!", "\x1b[1mbold\x1b[0m", "✳ star"]) expect(vis(s)).toBe(toCells(s).length);
    expect(vis("🚀")).toBe(2);
    expect(vis("\x1b[38;2;1;2;3mab\x1b[0m")).toBe(2);
  });

  test("clip and cutVis count visible characters only", () => {
    expect(clip("hello world", 6)).toBe("hello…\x1b[0m");
    expect(clip("short", 10)).toBe("short");
    expect(cutVis("\x1b[1mabc\x1b[22mdef", 4)).toEqual(["\x1b[1mabc\x1b[22md", "ef"]);
  });
});

describe("wrapping", () => {
  test("long words break at the width; lists wrap under their text", () => {
    expect(wrap("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"]);
    expect(wrap("• one two three", 9).map((l) => l.replace(ESC_RE, ""))).toEqual(["• one two", "  three"]);
  });

  test("typed text keeps each line's trailing space", () => {
    expect(wrapLine("one two three", 8)).toEqual(["one two ", "three"]);
  });
});

describe("Markdown", () => {
  test("a code block becomes a card you can click to copy", () => {
    const lines = prose("```ts\nconst x = 1\n```");
    expect(lines[0]).toContain("▤ ts · 1 line · click to copy");
    expect(chips.get("▤ ts · 1 line · click to copy")).toBe("const x = 1");
    expect(lines[1].replace(ESC_RE, "")).toBe("\u0002 const x = 1");
  });

  test("tables, lists, headings and inline styles", () => {
    const plain = (t: string) => prose(t).map((l) => l.replace(ESC_RE, "").replace(/[\u0002\u0004]/g, ""));
    // A table is laid out by wrap() once the width is known: a number column lines up on the right.
    const table = prose("| a | b |\n|---|---|\n| 1 | 22 |").flatMap((l) => wrap(l, 40)).map((l) => l.replace(ESC_RE, ""));
    expect(table).toEqual(["a    b", "──────", "1   22", "▦ table · 1 rows · click to copy"]);
    expect(plain("# Title\n- item\n  - sub\n1. first\n- [x] done")).toEqual(["Title", "• item", "  ◦ sub", "1. first", "☑ done"]);
    expect(prose("**b** *i* `c`")[0]).toContain("\x1b[1mb\x1b[22m");
  });
});

describe("attachments", () => {
  test("paths of files in a message become attachments", () => {
    const f = join(HOME, "shot one.png");
    writeFileSync(f, "x".repeat(2048));
    const { text, files } = splitAttachments(`look at ${f.replace(/ /g, "\\ ")} please [Image #1]`);
    expect(text).toBe("look at please");
    expect(files.map((x) => [x.kind, x.name, x.bytes])).toEqual([["image", "", undefined], ["image", "shot one.png", 2048]]);
    expect(attachLabel(files)).toBe("📎 2 images · 2 KB");
    expect(fmtBytes(512)).toBe("512 B");
    expect(fmtBytes(3 * 1024 * 1024)).toBe("3.0 MB");
  });
  test("spacing the person typed stays; only a removed path's gap closes", () => {
    expect(splitAttachments("typed first  then   composer\n\nline three").text).toBe("typed first  then   composer\n\nline three");
    const f = join(HOME, "a.png"); writeFileSync(f, "x");
    expect(splitAttachments(`see  ${f}  here,  ok`).text).toBe("see here,  ok");
  });
});

describe("keys", () => {
  test("escape sequences to key names", () => {
    expect(csiName("\x1b[1;3D")).toBe("alt+left");
    expect(csiName("\x1b[3;2~")).toBe("shift+delete");
    expect(csiName("\x1b[A")).toBe("up");
    expect(keyName(9, "z")).toBe("super+shift+z");
    // Bare cursor keys stay in the field; modified ones and the rest can go to the agent.
    expect(csiKey("\x1b[D")).toBe("");
    expect(csiKey("\x1b[1;5D")).toBe("ctrl+left");
    expect(csiKey("\x1b[15~")).toBe("f5");
  });
});

describe("updates", () => {
  test("release numbers compare as numbers", () => {
    expect(newer("v1.2.10", "v1.2.9")).toBe(true);
    expect(newer("v1.0.0", "v1.0.0")).toBe(false);
    expect(newer("v1.0.0", "v1.0.1")).toBe(false);
    expect(newer("v1.0.0", "")).toBe(true);
    expect(newer("v2", "v1.9.9")).toBe(true);
  });
});

describe("character widths", () => {
  test("emoji with a variation selector take two cells; the selector takes none", () => {
    expect(charW("\u2764")).toBe(2); // the heart counts as an emoji even before its selector
    expect(charW("\uFE0F")).toBe(0);
    expect(vis("❤️")).toBe(2);
    expect(vis("‼️")).toBe(2);
    expect(vis("👍")).toBe(2);
    expect(charW("日")).toBe(2);
    expect(charW("a")).toBe(1);
    expect(charW("▶")).toBe(1);
    expect(charW("◀")).toBe(1);
    expect(charW("◼")).toBe(1);
    expect(vis("日本 ok")).toBe(7);
  });

  test("clip and cutVis never split a two-cell character", () => {
    expect(clip("日本語のテキスト", 7)).toBe("日本語…\x1b[0m");
    expect(cutVis("日本語", 3)).toEqual(["日", "本語"]);
  });
});

describe("photo paths", () => {
  const paths = (t: string) => t.match(PATH_RE) || [];
  test("a path can end at a backtick, an asterisk or a closing angle bracket", () => {
    expect(paths("Saved to `/tmp/shot.png` just now")).toEqual(["/tmp/shot.png"]);
    expect(paths("**/tmp/out/chart.png**")).toEqual(["/tmp/out/chart.png"]);
    expect(paths("<~/Desktop/a.jpg>")).toEqual(["~/Desktop/a.jpg"]);
    expect(paths("see /tmp/a.png, then /tmp/b.png")).toEqual(["/tmp/a.png", "/tmp/b.png"]);
    expect(paths("not a path: tmp/a.png")).toEqual([]);
  });
});

describe("tables", () => {
  const lay = (t: string, w: number) => prose(t).flatMap((l) => wrap(l, w)).map((l) => l.replace(ESC_RE, ""));
  test("a long cell wraps inside its column and numbers line up on the right", () => {
    expect(lay("| Name | Notes |\n|:--|--:|\n| alpha | a long note that has to wrap inside its column |\n| beta | 12 |", 30)).toEqual([
      "Name                     Notes",
      "──────────────────────────────",
      "alpha     a long note that has",
      "            to wrap inside its",
      "                        column",
      "┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈",
      "beta                        12",
      "▦ table · 2 rows · click to",
      "copy",
    ]);
  });

  test("too narrow for columns, each row becomes a card", () => {
    const out = lay("| Name | Size | Notes |\n|---|---|---|\n| alpha | 12 MB | a long note that has to wrap |", 24);
    expect(out.slice(0, 6)).toEqual(["alpha", "  Size", "    12 MB", "  Notes", "    a long note that has", "    to wrap"]);
  });
});

describe("named links", () => {
  test("bold before a named link doesn't swallow the line", () => {
    const out = inline("**3. A named link** (tap them): [the release page](https://example.com/releases/v1)");
    expect(out.replace(ESC_RE, "").replace(/\u00a0/g, "").trim()).toBe("3. A named link (tap them): the release page");
    expect(links.get("the release page")).toBe("https://example.com/releases/v1");
  });
});

import { unwrapPastes } from "../src/sources.ts";
describe("pasted text", () => {
  test("Claude Code's paste tags are removed from your message", () => {
    expect(unwrapPastes('<pasted_content id="0fb3">\nHello there\nsecond line\n</pasted_content id="0fb3">')).toBe("Hello there\nsecond line");
    expect(unwrapPastes('see this: <pasted_content id="a1">x</pasted_content id="a1"> ok')).toBe("see this: x ok");
  });
});

describe("long code lines", () => {
  test("wrap onto indented rows instead of being cut, breaking at spaces", () => {
    const md = "```\ncd ~/code/app && npx wrangler secret put GOOGLE_MAPS_API_KEY --env production\n```";
    const rows = prose(md).flatMap((l) => wrap(l, 40)).map((r) => r.replace(/\x1b\[[0-9;]*m/g, ""));
    const code = rows.slice(1);
    expect(code.join(" ").replace(/\s+/g, " ").trim()).toBe("cd ~/code/app && npx wrangler secret put GOOGLE_MAPS_API_KEY --env production");
    expect(code.length).toBeGreaterThan(1);
    expect(code.every((r) => [...r].length === 40)).toBe(true);
    expect(code.slice(1).every((r) => r.startsWith("   "))).toBe(true);
    expect(rows.join("")).not.toContain("…");
  });
});

describe("long code blocks", () => {
  test("show 14 lines and a row that opens the rest", () => {
    const code = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
    const md = "```\n" + code.join("\n") + "\n```";
    const shown = () => prose(md).map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").replace(/[\u0002]/g, "").trim());
    const before = shown();
    expect(before).toContain("line 14");
    expect(before).not.toContain("line 15");
    const row = before.find((l) => l.includes("more lines"))!;
    expect(row).toBe("… 6 more lines · tap to show all");
    expect(moreRows.get(row)).toBe(code.join("\n"));
    openCode.add(moreRows.get(row)!);
    const after = shown();
    expect(after).toContain("line 20");
    expect(after.some((l) => l.includes("more lines"))).toBe(false);
  });
});

describe("shell-escaped file paths", () => {
  test("a dropped file with spaces and brackets in its name is an attachment", () => {
    const dir = join(HOME, ".cache"), name = "rexchat test (1).md", path = join(dir, name);
    require("fs").mkdirSync(dir, { recursive: true });
    writeFileSync(path, "hi");
    try {
      const escaped = path.replace(/([ ()])/g, "\\$1");
      const r = splitAttachments("Build this:\n" + escaped);
      expect(r.text).toBe("Build this:");
      expect(r.files).toHaveLength(1);
      expect(r.files[0].name).toBe(name);
      expect(r.files[0].bytes).toBe(2);
    } finally { require("fs").unlinkSync(path); }
  });
});

describe("bare links inside styles", () => {
  test("a bold or underscored bare URL still renders as a styled link", () => {
    const boldUrl = inline("Opened PR **https://github.com/gabeperez/rex-chat/pull/10**");
    expect(boldUrl).toMatch(/\x1b\[4m[^\n]*https:\/\/github\.com\/gabeperez\/rex-chat\/pull\/10\x1b\[24m/);
    expect(boldUrl).not.toContain("**");
    const underUrl = inline("See https://example.com/_foo_/bar");
    expect(underUrl).toMatch(/\x1b\[4m[^\n]*https:\/\/example\.com\/_foo_\/bar\x1b\[24m/);
    expect(underUrl).not.toContain("\x1b[3m");
  });
});
