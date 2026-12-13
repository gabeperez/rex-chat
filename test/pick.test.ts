import { describe, expect, test } from "bun:test";
import { sourceSpan, wordAt } from "../src/pick.ts";

const cells = (s: string) => [...s];
const plain = "The best method is a mix: one-tap buttons for the things you'll obviously want, and the preview for everything else.\n\n• Copy: the whole message as clean text.";

describe("tap-to-select", () => {
  test("wordAt finds the word under a column", () => {
    expect(wordAt(cells("  one-tap buttons"), 5)?.s).toBe("one-tap");
    expect(wordAt(cells("  one-tap buttons"), 12)?.s).toBe("buttons");
  });
  test("a selection across wrapped rows copies without the wrap breaks", () => {
    const a = { cells: cells("  The best method is a mix: one-tap"), x: 7 }; // "best"
    const b = { cells: cells("  you'll obviously want, and the"), x: 14 }; // "obviously"
    expect(sourceSpan(plain, a, b)).toBe("best method is a mix: one-tap buttons for the things you'll obviously");
  });
  test("paragraph breaks and bullets inside the selection are kept", () => {
    const a = { cells: cells("  preview for everything else."), x: 27 }; // "else."
    const b = { cells: cells("  • Copy: the whole message as"), x: 6 }; // "Copy:"
    expect(sourceSpan(plain, a, b)).toBe("else.\n\n• Copy:");
  });
  test("ends tapped in reverse order still give the span in reading order", () => {
    const a = { cells: cells("  you'll obviously want, and the"), x: 14 };
    const b = { cells: cells("  The best method is a mix: one-tap"), x: 7 };
    expect(sourceSpan(plain, a, b)).toBe("best method is a mix: one-tap buttons for the things you'll obviously");
  });
  test("a row that isn't in the text gives null", () => {
    expect(sourceSpan(plain, { cells: cells("│ v1.0.5 │ Bubble │"), x: 4 }, { cells: cells("  the things"), x: 4 })).toBeNull();
  });
});
