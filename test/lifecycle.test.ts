import { describe, expect, test } from "bun:test";
import { Effect, Fiber, FileSystem, Layer, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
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
