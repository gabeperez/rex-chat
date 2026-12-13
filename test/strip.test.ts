import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { stripItems } from "../src/strip.ts";

describe("the media strip", () => {
  test("collects the agent's files and links, newest reply first, each once", () => {
    const d = mkdtempSync(join(tmpdir(), "rexchat-strip-"));
    writeFileSync(join(d, "report.pdf"), "x");
    const items = stripItems([
      { role: "agent", text: `Old: [the docs](https://example.com/docs) and ${d}/report.pdf` },
      { role: "user", text: "https://example.com/mine" },
      { role: "agent", text: "New: https://github.com/owner/repo/pulls. Again [the docs](https://example.com/docs)" },
    ]);
    expect(items.map((x) => [x.kind, x.kind === "link" ? x.label : x.kind === "file" ? x.name : ""])).toEqual([
      ["link", "owner/repo/pulls"],
      ["link", "the docs"],
      ["file", "report.pdf"],
    ]);
    rmSync(d, { recursive: true, force: true });
  });
});

test("a video's length comes from its mvhd box", async () => {
  const { videoLength } = await import("../src/strip.ts");
  const d = mkdtempSync(join(tmpdir(), "rexchat-len-"));
  // size, "mvhd", version 0 + flags, created, modified, timescale 600, duration 600 * 75
  const b = Buffer.alloc(32);
  b.writeUInt32BE(32, 0); b.write("mvhd", 4); b.writeUInt32BE(600, 20); b.writeUInt32BE(600 * 75, 24);
  writeFileSync(join(d, "clip.mp4"), Buffer.concat([Buffer.from("....moov"), b]));
  expect(videoLength(join(d, "clip.mp4"))).toBe("1:15");
  rmSync(d, { recursive: true, force: true });
});
