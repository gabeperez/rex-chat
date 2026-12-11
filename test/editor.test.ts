import { beforeEach, describe, expect, test } from "bun:test";
import { cur, editKey, fieldSel, fieldStyles, inputView, insertText, lineMove, redos, syncCur, undos } from "../src/editor.ts";
import { S } from "../src/state.ts";

// A fresh field holding `t`, the cursor at its end.
const field = (t = "") => {
  S.input = "";
  syncCur();
  undos.length = 0; redos.length = 0;
  if (t) { insertText(t); undos.length = 0; }
};
const keys = (...names: string[]) => { for (const n of names) expect(editKey(n)).toBe(true); };
beforeEach(() => field());

describe("moving", () => {
  test("by word, line and character, and typing in the middle", () => {
    field("hello world");
    keys("alt+left");
    expect(cur).toBe(6);
    insertText("big ");
    expect(S.input).toBe("hello big world");
    keys("ctrl+a");
    expect(cur).toBe(0);
    keys("alt+right", "alt+right");
    expect(cur).toBe(9);
    keys("ctrl+e");
    expect(cur).toBe(S.input.length);
    keys("super+left", "right");
    expect(cur).toBe(1);
  });

  test("word moves skip punctuation and step over emoji as one character", () => {
    field("foo.bar, 🚀 baz");
    keys("alt+left");
    expect(S.input.slice(cur)).toBe("baz");
    keys("left");
    expect(S.input.slice(cur)).toBe(" baz");
    keys("left");
    expect(S.input.slice(cur)).toBe("🚀 baz");
    keys("alt+left");
    expect(S.input.slice(cur)).toBe("bar, 🚀 baz");
  });

  test("Up and Down keep the column across lines", () => {
    field("first line\nsecond\nthird line");
    expect(lineMove(-1, false)).toBe(true);
    expect(cur).toBe("first line\n".length + "second".length);
    expect(lineMove(-1, false)).toBe(true);
    expect(cur).toBe("second".length);
    expect(lineMove(-1, false)).toBe(false);
  });
});

describe("selecting and deleting", () => {
  test("Shift extends a selection; Backspace deletes it", () => {
    field("one two three");
    keys("alt+shift+left");
    expect(fieldSel()).toEqual([8, 13]);
    keys("backspace");
    expect(S.input).toBe("one two ");
  });

  test("Option+Delete deletes a word, Cmd+Z brings it back, Cmd+Shift+Z takes it again", () => {
    field("one two");
    keys("alt+backspace");
    expect(S.input).toBe("one ");
    keys("super+z");
    expect(S.input).toBe("one two");
    keys("super+shift+z");
    expect(S.input).toBe("one ");
  });

  test("typing undoes as one step", () => {
    field();
    for (const ch of "abc") insertText(ch, "type");
    expect(S.input).toBe("abc");
    keys("super+z");
    expect(S.input).toBe("");
  });

  test("Ctrl+W, Ctrl+U and Ctrl+K cut; Ctrl+Y puts back the last cut", () => {
    field("alpha beta gamma");
    keys("ctrl+w");
    expect(S.input).toBe("alpha beta ");
    keys("ctrl+y");
    expect(S.input).toBe("alpha beta gamma");
    keys("alt+left", "ctrl+k");
    expect(S.input).toBe("alpha beta ");
    keys("ctrl+u");
    expect(S.input).toBe("");
  });

  test("keys the field doesn't use go on to the agent", () => {
    field("abc");
    expect(editKey("ctrl+r")).toBe(false);
    expect(editKey("f5")).toBe(false);
    expect(editKey("up")).toBe(false);
    field();
    expect(editKey("ctrl+d")).toBe(false);
  });
});

describe("Markdown from the keyboard", () => {
  test("Cmd+A then Cmd+B bolds the whole message; again unbolds it", () => {
    field("note");
    keys("super+a", "super+b");
    expect(S.input).toBe("**note**");
    keys("super+b");
    expect(S.input).toBe("note");
  });

  test("markers go around the words, not the spaces at the selection's edges", () => {
    field("say this now");
    keys("alt+left", "alt+shift+left", "shift+left");
    keys("super+i");
    expect(S.input).toBe("say *this* now");
  });

  test("Cmd+K makes a link; Cmd+Shift+8 a list", () => {
    field("docs");
    keys("super+a", "super+k");
    expect(S.input).toBe("[docs]()");
    expect(cur).toBe("[docs](".length);
    field("a\nb");
    keys("super+a", "super+shift+8");
    expect(S.input).toBe("- a\n- b");
    keys("super+a", "super+shift+8");
    expect(S.input).toBe("a\nb");
  });

  test("the field shows Markdown as it will look, markers dimmed", () => {
    field("a **b** `c`");
    const st = fieldStyles();
    expect(st[2] & 16).toBe(16); // a marker
    expect(st[4] & 1).toBe(1); // bold
    expect(st[9] & 8).toBe(8); // code
  });

  test("the field's window follows the cursor", () => {
    field("one\ntwo\nthree");
    const v = inputView(20, 2);
    expect(v.lines.map((l) => l.s)).toEqual(["two", "three"]);
    expect(v.row).toBe(1);
    expect(v.col).toBe(5);
  });
});
