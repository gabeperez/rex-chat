import { describe, expect, test } from "bun:test";
import { Effect, FileSystem, Path, Stream } from "effect";
import { ProtobufWriter } from "effect/protobuf";
import { Reactivity } from "effect/reactivity";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { makeAppConfig, type ProcessInspectorShape } from "../src/platform.ts";
import { type MediaServiceShape } from "../src/assets.ts";
import { JsonlTailer, makeAgySource, makeClaudeSource } from "../src/sources.ts";

const mockMedia: MediaServiceShape = {
  keepCopy: (p) => Effect.succeed(p),
  saveB64: () => Effect.succeed("/tmp/mock.png"),
  rememberRecovered: () => {},
  hasRecovered: () => false,
  loadImgSync: () => null,
  transmitted: new Set(),
  updates: Stream.empty,
};

describe("JsonlTailer", () => {
  test("reads appended lines incrementally and resets on truncation", async () => {
    const res = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "rexchat-jsonl-" });
          const file = `${dir}/log.jsonl`;
          const tailer = new JsonlTailer(file);

          yield* fs.writeFileString(file, '{"a":1}\n{"a":2}\n');
          const first = yield* tailer.read(fs);
          const none = yield* tailer.read(fs);

          yield* fs.writeFileString(file, '{"a":3}\n', { flag: "a" });
          const second = yield* tailer.read(fs);

          // Truncate to a shorter file and verify offset resets.
          yield* fs.writeFileString(file, '{"a":9}\n');
          const third = yield* tailer.read(fs);

          return { first, none, second, third };
        }),
      ).pipe(Effect.provide(BunFileSystem.layer)),
    );

    expect(res.first).toEqual([{ a: 1 }, { a: 2 }]);
    expect(res.none).toEqual([]);
    expect(res.second).toEqual([{ a: 3 }]);
    expect(res.third).toEqual([{ a: 9 }]);
  });
});

describe("ClaudeSource", () => {
  test("parses session JSONL, thinking, tools, todos, and rewind cuts", async () => {
    const state = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = yield* fs.makeTempDirectoryScoped({ prefix: "rexchat-claude-" });
          const config = yield* makeAppConfig({ home });

          const pid = 4242;
          const sid = "sess-1";
          const cwd = "/work/demo";
          const slug = cwd.replace(/[^A-Za-z0-9]/g, "-");
          const sessDir = path.join(home, ".claude", "sessions");
          const projDir = path.join(home, ".claude", "projects", slug);
          yield* fs.makeDirectory(sessDir, { recursive: true });
          yield* fs.makeDirectory(projDir, { recursive: true });
          yield* fs.writeFileString(
            path.join(sessDir, `${pid}.json`),
            JSON.stringify({ sessionId: sid, cwd, status: "idle" }),
          );

          const lines = [
            JSON.stringify({
              type: "user",
              uuid: "u1",
              timestamp: "2026-12-11T10:00:00Z",
              message: { content: "First question" },
            }),
            JSON.stringify({
              type: "assistant",
              uuid: "a1",
              parentUuid: "u1",
              timestamp: "2026-12-11T10:00:02Z",
              effort: "high",
              message: {
                model: "claude-opus-4-5",
                content: [
                  { type: "thinking", thinking: "Let me check" },
                  { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/work/demo/a.ts" } },
                  {
                    type: "tool_use",
                    id: "t2",
                    name: "TodoWrite",
                    input: { todos: [{ id: "1", content: "Ship Effect", status: "in_progress" }] },
                  },
                  { type: "text", text: "All done." },
                ],
              },
            }),
          ];
          yield* fs.writeFileString(path.join(projDir, `${sid}.jsonl`), lines.join("\n") + "\n");

          const everMine = new Set<string>();
          const source = makeClaudeSource(pid, everMine, { fs, path, config, media: mockMedia });
          const first = yield* source.poll;

          // Append a rewound message hanging off u1 (drops a1).
          yield* fs.writeFileString(
            path.join(projDir, `${sid}.jsonl`),
            JSON.stringify({
              type: "user",
              uuid: "u2",
              parentUuid: "u1",
              timestamp: "2026-12-11T10:01:00Z",
              message: { content: "Rewound prompt" },
            }) + "\n",
            { flag: "a" },
          );
          const second = yield* source.poll;
          return { first: { ...first, msgs: [...first.msgs] }, second: { ...second, msgs: [...second.msgs] } };
        }),
      ).pipe(Effect.provide(BunFileSystem.layer), Effect.provide(BunPath.layer)),
    );

    expect(state.first.agent).toBe("Claude");
    expect(state.first.model).toBe("Opus 4.5");
    expect(state.first.effort).toBe("high");
    expect(state.first.msgs.map((m) => m.text)).toEqual(["First question", "All done."]);
    expect(state.first.todos).toEqual([{ id: "1", text: "Ship Effect", active: undefined, status: "in_progress" }]);
    expect(state.second.msgs.map((m) => m.text)).toEqual(["First question", "Rewound prompt"]);
  });
});

describe("AgySource (@effect/sql-sqlite-bun + effect/protobuf)", () => {
  test("reads SQLite protobuf conversation steps cleanly", async () => {
    const state = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const reactivity = yield* Reactivity.Reactivity;
          const home = yield* fs.makeTempDirectoryScoped({ prefix: "rexchat-agy-" });
          const config = yield* makeAppConfig({ home });

          const dbFile = path.join(home, ".gemini", "antigravity-cli", "conversations", "conv-1.db");
          yield* fs.makeDirectory(path.dirname(dbFile), { recursive: true });

          const tsInner = ProtobufWriter.make().tag(1, 0).uint64(1700000100n).finish();
          const tsOuter = ProtobufWriter.make().tag(1, 2).bytes(tsInner).finish();
          const userInner = ProtobufWriter.make().tag(2, 2).string("Refactor to Effect").finish();
          const userStep = ProtobufWriter.make().tag(5, 2).bytes(tsOuter).tag(19, 2).bytes(userInner).finish();

          const replyBody = ProtobufWriter.make()
            .tag(1, 2)
            .string("Refactored cleanly.")
            .tag(3, 2)
            .string("Plan the layers")
            .finish();
          const agentStep = ProtobufWriter.make().tag(5, 2).bytes(tsOuter).tag(20, 2).bytes(replyBody).finish();

          yield* Effect.scoped(
            Effect.gen(function* () {
              const sql = yield* SqliteClient.make({ filename: dbFile, create: true, readwrite: true });
              yield* sql`create table steps (idx integer primary key, step_type integer, status integer, step_payload blob)`;
              yield* sql`insert into steps values (${1}, ${14}, ${3}, ${userStep})`;
              yield* sql`insert into steps values (${2}, ${15}, ${3}, ${agentStep})`;
            }),
          );

          const mockProc: ProcessInspectorShape = {
            descendants: (p) => Effect.succeed([p]),
            procStart: () => Effect.succeed(0),
            openFiles: () => Effect.succeed([dbFile]),
          };

          const source = yield* makeAgySource(999, new Set(), {
            fs,
            path,
            config,
            proc: mockProc,
            reactivity,
          });
          yield* source.waitReady!;
          return yield* source.poll;
        }),
      ).pipe(
        Effect.provide(BunFileSystem.layer),
        Effect.provide(BunPath.layer),
        Effect.provide(Reactivity.layer),
      ),
    );

    expect(state.agent).toBe("Antigravity");
    expect(state.working).toBe(false);
    expect(state.msgs.map((m) => [m.role, m.text])).toEqual([
      ["user", "Refactor to Effect"],
      ["agent", "Refactored cleanly."],
    ]);
    expect(state.trail?.some((e) => e.k === "think" && e.s === "Plan the layers")).toBe(true);
  });
});
