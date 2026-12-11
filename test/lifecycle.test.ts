import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Effect, Fiber, FileSystem, Layer, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { returnDraftTo } from "../src/app.ts";
import { AppConfig, makeAppConfig, PrefsStore, PrefsStoreLive, RexClient, RexClientLive } from "../src/platform.ts";

describe("RexClient serialized queue lifecycle", () => {
  test("executes seq steps strictly in order and honors numeric sleeps", async () => {
    const executed: Array<string> = [];

    const mockSpawner = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((cmd) => {
        if (cmd._tag === "StandardCommand") {
          executed.push([cmd.command, ...cmd.args].join(" "));
        }
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            stdin: {} as any,
            stdout: Stream.empty,
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => ({}) as any,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          }),
        );
      }),
    );

    const testClock = TestClock.layer();
    const cfgLayer = Layer.effect(AppConfig, makeAppConfig({ testMode: false, rexBin: "rex" })).pipe(
      Layer.provide(BunPath.layer),
    );
    const layer = RexClientLive.pipe(Layer.provideMerge(Layer.mergeAll(cfgLayer, mockSpawner, testClock)));

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const rex = yield* RexClient;
        const fiber = yield* Effect.forkChild(
          rex.seq([
            ["send-key", "-b", "b1", "ctrl+u"],
            350,
            ["send-key", "-b", "b1", "enter"],
          ]),
        );
        yield* TestClock.adjust("100 millis");
        const mid = [...executed];
        yield* TestClock.adjust("300 millis");
        const ok = yield* Fiber.await(fiber);
        return { mid, final: [...executed], ok };
      }).pipe(Effect.provide(layer)),
    );

    expect(result.mid).toEqual(["rex send-key -b b1 ctrl+u"]);
    expect(result.final).toEqual(["rex send-key -b b1 ctrl+u", "rex send-key -b b1 enter"]);
    expect(result.ok._tag).toBe("Success");
  });
});

describe("PrefsStore SubscriptionRef lifecycle", () => {
  test("persists theme, style, and thinking and reloads via syncFromDisk", async () => {
    const out = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const home = yield* fs.makeTempDirectoryScoped({ prefix: "rexchat-prefs-" });
          const cfgLayer = Layer.effect(AppConfig, makeAppConfig({ home, testMode: false })).pipe(
            Layer.provide(BunPath.layer),
          );
          const layer = PrefsStoreLive.pipe(Layer.provide(Layer.mergeAll(cfgLayer, BunFileSystem.layer)));

          return yield* Effect.gen(function* () {
            const prefs = yield* PrefsStore;
            const before = yield* prefs.get;
            yield* prefs.setTheme("light");
            yield* prefs.setStyle("imessage");
            yield* prefs.setThinking(true);
            const after = yield* prefs.get;

            // Simulate another chat view editing the theme file directly on disk.
            const cfg = yield* AppConfig;
            yield* fs.writeFileString(cfg.themeFile, "dark\n");
            const synced = yield* prefs.syncFromDisk;
            return { before, after, synced };
          }).pipe(Effect.provide(layer), Effect.provide(cfgLayer));
        }),
      ).pipe(Effect.provide(BunFileSystem.layer)),
    );

    expect(out.before).toEqual({ theme: "auto", style: "plain", showThinking: false, welcomed: false });
    expect(out.after).toEqual({ theme: "light", style: "imessage", showThinking: true, welcomed: false });
    expect(out.synced.theme).toBe("dark");
  });
});

describe("leaving the view returns the draft", () => {
  for (const sig of ["SIGHUP", "SIGTERM", "SIGINT"] as const) {
    test(`${sig} runs async finalizers before exit`, async () => {
      const out = join(mkdtempSync(join(tmpdir(), "rexchat-sig-")), "done");
      const proc = Bun.spawn([process.execPath, new URL("./fixtures/signal-main.ts", import.meta.url).pathname, out], { stdout: "pipe", stderr: "ignore" });
      const reader = proc.stdout.getReader();
      let seen = "";
      while (!seen.includes("ready")) { const { value, done } = await reader.read(); if (done) break; seen += new TextDecoder().decode(value); }
      proc.kill(sig);
      await proc.exited;
      expect(await Bun.file(out).text()).toBe("finalized");
    });
  }

  test("interrupting the session sends ctrl+u and the draft as a paste", async () => {
    const executed: string[] = [];
    const handle = ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(1),
      exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
      exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
      isRunning: Effect.succeed(false),
      kill: () => Effect.void,
      stdin: {} as any,
      stdout: Stream.empty,
      stderr: Stream.empty,
      all: Stream.empty,
      getInputFd: () => ({}) as any,
      getOutputFd: () => Stream.empty,
      unref: Effect.succeed(Effect.void),
    });
    const spawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, ChildProcessSpawner.make((cmd) => {
      if (cmd._tag === "StandardCommand") executed.push([cmd.command, ...cmd.args].join(" "));
      return Effect.succeed(handle);
    }));
    const cfgLayer = Layer.effect(AppConfig, makeAppConfig({ testMode: false, rexBin: "rex" })).pipe(Layer.provide(BunPath.layer));
    const layer = RexClientLive.pipe(Layer.provideMerge(Layer.mergeAll(cfgLayer, spawner)));
    const m = { input: "half-typed message", draftReturned: false };
    await Effect.runPromise(Effect.gen(function* () {
      const rex = yield* RexClient;
      const session = yield* Effect.forkChild(Effect.scoped(Effect.gen(function* () {
        yield* Effect.acquireRelease(Effect.void, () => returnDraftTo(rex, "b1", m));
        yield* Effect.never;
      })));
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(session);
    }).pipe(Effect.provide(layer)));
    expect(executed).toEqual(["rex send-key -b b1 ctrl+u", "rex send -b b1 -- \x1b[200~half-typed message\x1b[201~"]);
    expect(m.draftReturned).toBe(true);
  });
});

describe("CLI output", () => {
  test("a large write reaches a slow reader through a pipe in full", async () => {
    const size = 300_000;
    const proc = Bun.spawn([process.execPath, new URL("./fixtures/big-output.ts", import.meta.url).pathname, String(size)], { stdout: "pipe", stderr: "ignore" });
    // Let the pipe fill before reading, so the write is still pending when the program ends.
    await Bun.sleep(300);
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    expect(out.length).toBe(size + 1);
  });
});
