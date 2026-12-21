import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { addWorkDir, escapePaths, keepTemp, relativeFiles, unescapePath } from "../src/paths.ts";
import { agentFiles, withoutPhotoPaths } from "../src/render.ts";
import { ClaudeSource, Jsonl, recovered, userBlocks } from "../src/sources.ts";
import { splitAttachments } from "../src/text.ts";

const dir = () => mkdtempSync(join("/tmp", "rexchat-files-"));
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const block = (n: number) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.concat([PNG, Buffer.from([n])]).toString("base64") } });

describe("files a message names", () => {
  test("a macOS screenshot name, plain or escaped, is one attachment", () => {
    const d = dir(), p = join(d, "Screenshot 2026-12-10 at 10.11.18\u202fPM.png");
    writeFileSync(p, PNG);
    for (const typed of [p, p.replace(/ /g, "\\ ")]) {
      const r = splitAttachments(`look at ${typed} please`);
      expect(r.files.map((f) => f.path)).toEqual([p]);
      expect(r.text).toBe("look at please");
    }
  });
  test("spaces, %20 links and Markdown links in a reply", () => {
    const d = dir(), p = join(d, "Q3 report (1).pdf");
    writeFileSync(p, "x");
    const url = "file://" + p.replace(/ /g, "%20");
    for (const t of [`Saved to ${p}.`, `Saved to \`${p}\``, `Saved: [report](<${p}>)`, `Saved to ${url}`])
      expect(agentFiles(t).map((f) => f.path)).toEqual([p]);
    expect(withoutPhotoPaths(`Saved: [report](<${p}>)`)).toBe("Saved: report");
  });
  test("text naming no real file is left as it is", () => {
    const t = "Run /Users/nobody/my app then open /tmp/no such file.png, or ~/x y.pdf";
    expect(escapePaths(t)).toBe(t);
  });
  test("a file that appears after the first look is found", async () => {
    const p = join(dir(), "late.pdf"), t = `Rendering to ${p}`;
    expect(agentFiles(t)).toEqual([]);
    writeFileSync(p, "x");
    await Bun.sleep(2100);
    expect(agentFiles(t).map((f) => f.path)).toEqual([p]);
  });
  test("relative paths resolve in the agent's folder; bare names and links don't", () => {
    const d = dir(); mkdirSync(join(d, "out")); writeFileSync(join(d, "out/chart.png"), PNG); writeFileSync(join(d, "logo.png"), PNG);
    addWorkDir(d);
    const png = (p: string) => p.endsWith(".png");
    expect(relativeFiles("Made `out/chart.png` and logo.png", png)).toEqual([join(d, "out/chart.png")]);
    expect(relativeFiles("See https://example.com/out/chart.png", png)).toEqual([]);
  });
  test("a temp picture is still shown after macOS removes it", () => {
    const p = join(dir(), "clip.png"); writeFileSync(p, PNG);
    keepTemp(`${p}\nhi`); rmSync(p); keepTemp(`${p}\nhi`);
    expect(recovered.has(p)).toBe(true);
  });
});

describe("pictures sent to Claude", () => {
  test("a queued message with pictures, and a picture with no words, both show", () => {
    const f = join(dir(), "s.jsonl");
    writeFileSync(f, [
      { type: "attachment", uuid: "a", attachment: { type: "queued_command", origin: { kind: "human" }, prompt: [{ type: "text", text: "[Image #1] fix this" }, block(1)] } },
      { type: "user", uuid: "b", message: { content: [block(2)] } },
    ].map((x) => JSON.stringify(x)).join("\n") + "\n");
    const s = new ClaudeSource(0); s.file = new Jsonl(f);
    const got = s.poll().msgs.filter((m) => m.role === "user").map((m) => splitAttachments(m.text));
    expect(got.map((g) => [g.text, g.files.length])).toEqual([["fix this", 1], ["", 1]]);
  });
  test("a picture sent by path shows once", () => {
    const p = join(dir(), "a b.png"); writeFileSync(p, PNG);
    const t = userBlocks([{ type: "text", text: `${unescapePath(p).replace(/ /g, "\\ ")} what is this` }, block(3)]);
    expect(splitAttachments(t).files.map((f) => f.path)).toEqual([p]);
  });
});
