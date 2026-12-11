import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Cause, Effect, Layer, Ref, Stream } from "effect";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { initModel } from "../src/app.ts";
import { FaviconService, GraphicsCanvas, MediaService } from "../src/assets.ts";
import { AppConfig, CommandsCatalog, crashText, makeAppConfig, PrefsStore } from "../src/platform.ts";
import { makeRenderer } from "../src/render.ts";
import type { ChatStyle } from "../src/parsers.ts";

// Stand-ins: every graphics call returns an empty placement, and any image path loads as a photo.
const anyFn = (ret: (k: string) => unknown) => new Proxy({}, { get: (_t, k) => typeof k === "string" ? (ret(k) ?? (() => "")) : undefined });
const canvas = anyFn((k) => ({ available: true, cellW: () => 8, cellH: () => 16, isGraphicsActive: () => gfxOn, setCellSize: () => false, clearPlacementCounters: () => {} } as any)[k] ?? (k.endsWith("Pic") ? () => ({ id: 1, b64: "", sc: 1 }) : undefined));
let gfxOn = true;
const media = { transmitted: new Set<number>(), updates: Stream.empty, loadImgSync: (src: string) => ({ id: 7, src, png: "/nonexistent.png", w: 100, h: 100, name: src.split("/").pop()! }), rememberRecovered: () => {}, hasRecovered: () => false, keepCopy: (p: string) => Effect.succeed(p) };
const favs = { getSync: () => null, hostOf: (u: string) => u, updates: Stream.empty };

const render = (style: ChatStyle, gfx: boolean, W: number, H: number, setup: (m: ReturnType<typeof initModel>) => void) => {
  gfxOn = gfx;
  const prefs = { get: Effect.succeed({ theme: "dark", style, showThinking: false, welcomed: true }), changes: Stream.empty };
  const layer = Layer.mergeAll(
    Layer.effect(AppConfig, makeAppConfig({ home: "/tmp/rexchat-render-test", testMode: true })).pipe(Layer.provide(BunPath.layer)),
    BunFileSystem.layer,
    Layer.succeed(PrefsStore, prefs as any), Layer.succeed(GraphicsCanvas, canvas as any), Layer.succeed(MediaService, media as any),
    Layer.succeed(FaviconService, favs as any), Layer.succeed(CommandsCatalog, { getCached: () => [] } as any),
  );
  const m = initModel("b1", Date.now());
  m.agent = { ...m.agent, agent: "Claude", model: "Opus", msgs: [{ role: "user", text: "hello" } as any, { role: "assistant", text: "hi there" } as any] };
  m.foot = { ...m.foot, mode: "bypass permissions" };
  setup(m);
  const out = process.stdout, cols = out.columns, rows = out.rows, write = out.write;
  Object.assign(out, { columns: W, rows: H, write: () => true });
  (out as any).getWindowSize = () => [W, H];
  try {
    Effect.runSync(Effect.gen(function* () { const r = yield* makeRenderer(m, yield* Ref.make(0), Effect.void); yield* r.draw; }).pipe(Effect.provide(layer)) as any);
  } finally { Object.assign(out, { columns: cols, rows, write }); delete (out as any).getWindowSize; }
  return m.screenCells.map((c) => c.join("").replace(/\s+$/, ""));
};

describe("bottom area layout", () => {
  for (const [style, gfx] of [["imessage", true], ["imessage", false], ["plain", true], ["plain", false]] as const) {
    test(`${style} ${gfx ? "graphics" : "text"}: the field stays on screen with an attachment`, () => {
      for (const input of ["", "first line\nsecond line\nthird line"]) {
        const screen = render(style, gfx, 80, 40, (m) => { m.attached = [{ kind: "image", name: "red.png", path: "/tmp/red.png" }]; m.input = input; });
        expect(screen.length).toBeLessThanOrEqual(40);
        const text = screen.join("\n");
        expect(text).toContain(input ? "third line" : "Message");
      }
    });
  }
});

// A fixed stack, so the check doesn't depend on how the runtime fills one in.
const withStack = (msg: string) => Object.assign(new Error(msg), { stack: `Error: ${msg}\n    at handler (/tmp/app.ts:12:34)` });

describe("crash log", () => {
  test("a fiber's Die cause is logged with its stack", async () => {
    const home = mkdtempSync(join(tmpdir(), "rexchat-crash-"));
    const layer = Layer.mergeAll(
      Layer.effect(AppConfig, makeAppConfig({ home, testMode: true })).pipe(Layer.provide(BunPath.layer)), BunFileSystem.layer,
      Layer.succeed(PrefsStore, { get: Effect.succeed({ theme: "dark", style: "imessage", showThinking: false, welcomed: true }), changes: Stream.empty } as any),
      Layer.succeed(GraphicsCanvas, canvas as any), Layer.succeed(MediaService, media as any), Layer.succeed(FaviconService, favs as any),
      Layer.succeed(CommandsCatalog, { getCached: () => [] } as any),
    );
    await Effect.runPromise(Effect.gen(function* () {
      const r = yield* makeRenderer(initModel("b1", 0), yield* Ref.make(0), Effect.void);
      yield* r.survive(Cause.die(withStack("boom")));
    }).pipe(Effect.provide(layer)) as any);
    const log = readFileSync(join(home, ".local", "state", "rex-chat", "crash.log"), "utf8");
    expect(log).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z Error: boom/);
    expect(log).toContain("at handler (/tmp/app.ts:12:34)");
    expect(log).not.toContain("Cause([");
  });

  test("a thrown value outside a fiber is logged with its stack", () => {
    expect(crashText(withStack("raw callback"))).toBe("Error: raw callback\n    at handler (/tmp/app.ts:12:34)");
    expect(crashText("plain")).toBe("plain");
  });
});
test("text renderer shows the iOS navigation bar and a Message field", () => {
  const s = render("imessage", false, 80, 20, () => {});
  expect(s[0]).toMatch(/^ ‹ Terminal\s+Claude$/);
  expect(s[1].trim()).toBe("Active · ⏵⏵ bypass permissions · Opus");
  expect(s[2].trim()).toMatch(/^─+$/);
  expect(s.filter((r) => r.includes("bypass permissions"))).toHaveLength(1);
  expect(s[s.length - 2]).toMatch(/│ Message\s+⬆ │$/);
  const g = render("imessage", true, 80, 20, () => {});
  expect(g[0].trim()).toBe("Claude · chat");
  expect(g.some((r) => r.includes("/ commands"))).toBe(true);
});
