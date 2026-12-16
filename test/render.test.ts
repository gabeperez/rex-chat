import { afterAll, describe, expect, setSystemTime, test } from "bun:test";
import { clickText, takePaste } from "../src/app.ts";
import { S } from "../src/state.ts";
import { setText } from "../src/editor.ts";
import { agentFiles, dayStamps, namedFiles, noteOf, paintFrame, readWhen, rowMsg, shortWhen } from "../src/render.ts";
import { rexQ } from "../src/rex.ts";
import { HOME } from "../src/state.ts";
import { existsSync, readFileSync, rmSync } from "fs";
import { join } from "path";

describe("times under messages", () => {
  // Local times, so the results don't depend on the machine's time zone.
  const now = new Date(2026, 4, 20, 15, 30);
  afterAll(() => { setSystemTime(); });

  test("today shows the time; other days the day too", () => {
    setSystemTime(now); dayStamps.clear();
    expect(shortWhen(new Date(2026, 4, 20, 9, 5).getTime())).toBe("09:05");
    expect(shortWhen(new Date(2026, 4, 19, 23, 59).getTime())).toBe("Yesterday 23:59");
    expect(shortWhen(new Date(2026, 4, 12, 8, 0).getTime())).toBe("Tue, May 12 08:00");
  });

  test("read receipts show the time today, otherwise only the day", () => {
    setSystemTime(now); dayStamps.clear();
    expect(readWhen(new Date(2026, 4, 20, 14, 1).getTime())).toBe("14:01");
    expect(readWhen(new Date(2026, 4, 19, 14, 1).getTime())).toBe("Yesterday");
    expect(readWhen(new Date(2026, 4, 12, 14, 1).getTime())).toBe("Tue, May 12");
  });
});

describe("tapping a link that wraps", () => {
  const url = "https://github.com/gabeperez/rex-chat/pulls?q=is%3Apr+is%3Amerged+sort%3Aupdated-desc";
  const msg = `Here is the list: ${url} and the rex-chat repo.`;
  // A bubble on screen: the link wrapped over three lines, its icon (two non-breaking cells) in front.
  const lines = ["   Here is the list:", "     https://github.com/gabeperez/rex-ch", "   at/pulls?q=is%3Apr+is%3Amerged+sort%", "   3Aupdated-desc and the rex-chat repo."];
  const log = join(HOME, "rex-calls.log");
  const tap = async (x: number, y: number) => {
    rmSync(log, { force: true });
    paintFrame(lines.map((l) => l.padEnd(45)), 0, "", 0);
    rowMsg.clear();
    lines.forEach((_, i) => rowMsg.set(i + 1, msg));
    const hit = clickText(x, y);
    await rexQ;
    // Opening a link runs rex open straight away, not through the queue: give it a moment.
    for (let k = 0; k < 40 && hit && !existsSync(log); k++) await Bun.sleep(25);
    let opened = "";
    try { opened = readFileSync(log, "utf8").trim(); } catch {}
    return { hit, opened };
  };

  test("every line of the link, and its icon, open the whole link", async () => {
    for (const [x, y] of [[10, 2], [4, 2], [15, 3], [5, 4]]) expect(await tap(x, y)).toEqual({ hit: true, opened: `open ${url}` });
  });

  test("a plain word, even one that is part of the link, opens nothing", async () => {
    expect(await tap(30, 4)).toEqual({ hit: false, opened: "" }); // "rex-chat" after the link
    expect(await tap(6, 1)).toEqual({ hit: false, opened: "" });
  });
});

describe("the agent's attachments", () => {
  test("documents become chips; source code it mentions stays text", async () => {
    const { agentFiles, withoutPhotoPaths } = await import("../src/render.ts");
    const { mkdtempSync, writeFileSync } = await import("fs");
    const { tmpdir } = await import("os");
    const d = mkdtempSync(join(tmpdir(), "rexchat-att-"));
    writeFileSync(join(d, "report.pdf"), "x".repeat(2048));
    writeFileSync(join(d, "main.ts"), "code");
    const text = `The report: ${d}/report.pdf. The code: ${d}/main.ts`;
    expect(agentFiles(text).map((f) => [f.name, f.bytes])).toEqual([["report.pdf", 2048]]);
    expect(withoutPhotoPaths(text)).toBe(`The report: The code: ${d}/main.ts`);
    rmSync(d, { recursive: true, force: true });
  });

  test("a Markdown link to a shown file keeps its words, an inline picture goes, and one file shows once", async () => {
    const { agentFiles, withoutPhotoPaths } = await import("../src/render.ts");
    const { mkdtempSync, writeFileSync } = await import("fs");
    const { tmpdir } = await import("os");
    const d = mkdtempSync(join(tmpdir(), "rexchat-md-"));
    writeFileSync(join(d, "shot.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"));
    writeFileSync(join(d, "notes.md"), "x");
    const text = `- File: [shot.png](file://${d}/shot.png)\n\n![Desktop](${d}/shot.png)\n\n- Notes: [notes.md](file://${d}/notes.md)\n- Site: [Example](https://example.com)`;
    expect(withoutPhotoPaths(text)).toBe("- File: shot.png\n\n- Notes: notes.md\n- Site: [Example](https://example.com)");
    writeFileSync(join(d, "r.pdf"), "x");
    expect(agentFiles(`[r.pdf](file://${d}/r.pdf) and ${d}/r.pdf`).length).toBe(1);
    // Code fences in the same reply survive; only the empty `` a removed path leaves goes.
    expect(withoutPhotoPaths("```python\nprint(1)\n```\n\nSee `" + d + "/r.pdf`")).toBe("```python\nprint(1)\n```\n\nSee");
    rmSync(d, { recursive: true, force: true });
  });
});

test("a helper's card: its state and task, then the start of its report", async () => {
  const { helperRows } = await import("../src/render.ts");
  const plain = (r: string[]) => r.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
  expect(plain(helperRows({ desc: "Check the tests", bg: true, status: "working", result: "" }, 60))).toEqual(["◌ Background helper working: Check the tests"]);
  const done = plain(helperRows({ desc: "Read the docs", bg: false, status: "done", result: "One.\n\nTwo.\n\nThree.\n\nFour." }, 60));
  expect(done).toEqual(["✓ Helper finished: Read the docs", "  One.", "  Two.", "  Three.", "  Read all"]);
});

test("/tasks in chat mode: a page of the helpers, newest first, then the task list", async () => {
  const { tasksPage } = await import("../src/app.ts");
  const base = { agent: "Claude", working: false, since: null, steps: 0, note: "" };
  expect(tasksPage({ ...base, msgs: [] })).toBe("");
  const page = tasksPage({ ...base, msgs: [
    { role: "event", text: "", at: 0, helper: { desc: "First", bg: false, status: "done", result: "It worked." } },
    { role: "event", text: "", at: 0, helper: { desc: "Second", bg: true, status: "working", result: "" } },
  ] as any, todos: [{ id: "1", text: "Ship it", status: "in_progress" }] });
  expect(page).toBe("# Helpers\n\n## ◌ working: Second\n\nIn the background.\nNo report yet.\n\n## ✓ finished: First\n\nIt worked.\n\n# Task list\n\n- ▸ Ship it");
});

test("pasted text keeps its spacing and line breaks after typed text", () => {
  setText("typed first", 11);
  takePaste("\n\n  then   composer\n\nline three\n\n");
  expect(S.input).toBe("typed first\n\n  then   composer\n\nline three\n\n");
  setText("", 0);
  takePaste("\n\nhello  there /no/such/file");
  expect(S.input).toBe("hello  there /no/such/file");
  setText("", 0);
});

describe("files a reply names inside a folder it names", () => {
  test("bare names under a folder path become files to open", () => {
    const dir = join(HOME, "out-test", "astra");
    require("fs").mkdirSync(dir, { recursive: true });
    for (const n of ["1-past.csv", "email-drafts.md", "run.ts"]) require("fs").writeFileSync(join(dir, n), "x");
    const text = `Files are in \`${dir}/\`:\n• 1-past.csv\n• email-drafts.md\n• run.ts\n• missing.csv`;
    const named = namedFiles(text);
    expect(named.get("1-past.csv")).toBe(join(dir, "1-past.csv"));
    expect(named.get("missing.csv")).toBeUndefined();
    expect(named.get(dir)).toBe(dir);
    // Documents get chips; source code stays text (it can still be clicked).
    expect(agentFiles(text).map((f) => f.name)).toEqual(["1-past.csv", "email-drafts.md"]);
  });
  test("no folder named, no guessing", () => {
    expect(namedFiles("I updated report.csv").size).toBe(0);
  });
});

test("the working line shows the reply's first prose, never a code fence", () => {
  expect(noteOf("```bash\nnpm i\n```\nNow **running** the tests")).toBe("Now running the tests");
  expect(noteOf("```")).toBe("");
  expect(noteOf("## Plan\n- step one")).toBe("Plan");
});

test("a notes file named by full path gets a chip", () => {
  const dir = join(HOME, "out-test", "notes");
  require("fs").mkdirSync(dir, { recursive: true });
  require("fs").writeFileSync(join(dir, "plan.md"), "x");
  expect(agentFiles(`Wrote the plan to ${dir}/plan.md.`).map((f) => f.name)).toEqual(["plan.md"]);
});

describe("tapping a path that wraps", () => {
  const dir = join(HOME, "out-test", "a-rather-long-folder-name");
  const path = join(dir, "notes-for-the-launch.md");
  const msg = `Saved it to ${path} for you.`;
  const cut = path.length - 12;
  const lines = ["   Saved it to", "   " + path.slice(0, cut), "   " + path.slice(cut) + " for you."];
  const log = join(HOME, "rex-calls.log");
  const tap = async (x: number, y: number) => {
    require("fs").mkdirSync(dir, { recursive: true });
    require("fs").writeFileSync(path, "x");
    rmSync(log, { force: true });
    paintFrame(lines.map((l) => l.padEnd(Math.max(...lines.map((k) => k.length)) + 2)), 0, "", 0);
    rowMsg.clear();
    lines.forEach((_, i) => rowMsg.set(i + 1, msg));
    const hit = clickText(x, y);
    await rexQ;
    for (let k = 0; k < 40 && hit && !existsSync(log); k++) await Bun.sleep(25);
    let opened = "";
    // A file opens on the device showing the pane: Rex is asked which one first.
    try { opened = readFileSync(log, "utf8").trim().split("\n").pop() || ""; } catch {}
    return { hit, opened };
  };
  test("both rows of the path open the whole file", async () => {
    expect(await tap(8, 2)).toEqual({ hit: true, opened: `open ${path}` });
    expect(await tap(5, 3)).toEqual({ hit: true, opened: `open ${path}` });
  });
  test("the words after it open nothing", async () => {
    expect((await tap(lines[2].length - 2, 3)).opened).toBe("");
  });
});

test("a chip for a file sent from chat shows the name it was sent as", () => {
  const media = join(HOME, ".cache", "rex-chat", "media");
  require("fs").mkdirSync(media, { recursive: true });
  const copy = join(media, "b9f6d1319cb48277-launch-notes.md");
  require("fs").writeFileSync(copy, "x");
  expect(agentFiles(`Here it is: ${copy}`).map((f) => f.name)).toEqual(["launch-notes.md"]);
});
