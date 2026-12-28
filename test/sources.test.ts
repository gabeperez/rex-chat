import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AgySource, ClaudeSource, CodexSource, Jsonl, keepCopy, ownTrail, pb, pbGet, prettyModel, pushMsg, stepLine, stepSummary, tailTrail } from "../src/sources.ts";
import { HOME } from "../src/state.ts";
import type { Msg, Trail } from "../src/state.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "rexchat-src-"));
const lines = (...entries: object[]) => entries.map((e) => JSON.stringify(e)).join("\n") + "\n";

// A small protobuf writer for Antigravity's step records.
const varint = (n: number) => { const out: number[] = []; do { let b = n % 128; n = Math.floor(n / 128); if (n) b |= 128; out.push(b); } while (n); return out; };
const field = (f: number, v: number | string | Uint8Array): number[] => {
  if (typeof v === "number") return [...varint(f * 8), ...varint(v)];
  const b = typeof v === "string" ? new TextEncoder().encode(v) : v;
  return [...varint(f * 8 + 2), ...varint(b.length), ...b];
};
const msg = (...parts: number[][]) => new Uint8Array(parts.flat());

describe("Jsonl", () => {
  test("preserves Unicode at every append boundary", () => {
    const bytes = Buffer.from(JSON.stringify({ text: "日本語 😀 café" }) + "\n");
    for (let cut = 1; cut < bytes.length; cut++) {
      const file = join(tmp(), "unicode.jsonl");
      writeFileSync(file, bytes.subarray(0, cut));
      const reader = new Jsonl(file);
      expect(reader.read()).toEqual([]);
      appendFileSync(file, bytes.subarray(cut));
      expect(reader.read()).toEqual([{ text: "日本語 😀 café" }]);
    }
  });
  test("reads appended lines and starts over when the file is cut", () => {
    const file = join(tmp(), "log.jsonl");
    writeFileSync(file, '{"a":1}\n{"a":2}\n{"a":');
    const j = new Jsonl(file);
    expect(j.read()).toEqual([{ a: 1 }, { a: 2 }]);
    expect(j.read()).toEqual([]);
    appendFileSync(file, '3}\nnot json\n');
    expect(j.read()).toEqual([{ a: 3 }]);
    writeFileSync(file, '{"a":9}\n');
    expect(j.read()).toEqual([{ a: 9 }]);
  });
});

describe("messages and steps", () => {
  test("each piece of agent text is its own message, with its own steps", () => {
    const msgs: Msg[] = [], trail: Trail = [];
    pushMsg(msgs, "user", "go", 1);
    expect(pushMsg(msgs, "agent", "   ", 2)).toBeNull();
    trail.push({ k: "note", s: "first" }); const a = pushMsg(msgs, "agent", "first", 2)!; a.trail = ownTrail(trail);
    trail.push({ k: "step", s: "Ran tests" }, { k: "note", s: "second" }); const b = pushMsg(msgs, "agent", "second", 3)!; b.trail = ownTrail(trail);
    trail.push({ k: "step", s: "Edited x" });
    expect(msgs.map((x) => x.text)).toEqual(["go", "first", "second"]);
    expect(a.trail!.map((e) => e.s)).toEqual(["first"]);
    expect(b.trail!.map((e) => e.s)).toEqual(["Ran tests", "second"]);
    expect(tailTrail(trail).map((e) => e.s)).toEqual(["Edited x"]);
  });

  test("step lines, their summary and model names", () => {
    const steps = [
      stepLine("Edit", { file_path: "/a/b/foo.ts", old_string: "a", new_string: "a\nb" }),
      stepLine("Bash", { description: "Run tests" }),
      stepLine("Read", { file_path: "/a/b/bar.ts" }),
      stepLine("mcp__github__create_issue", {}),
      stepLine("apply_patch", { input: "*** Update File: src/x.ts\n*** Add File: src/y.ts" }),
    ];
    expect(steps).toEqual(["Edited foo.ts (+2 −1)", "Ran: Run tests", "Read bar.ts", "Used create issue", "Edited x.ts, y.ts"]);
    expect(stepSummary(steps)).toBe("Edited 2 files · ran 1 command · read 1 file · 1 other step");
    expect(prettyModel("claude-sonnet-4-5-20250929")).toBe("Sonnet 4.5");
    expect(prettyModel("claude-opus-5-5")).toBe("Opus 5.5");
    expect(prettyModel("gpt-5")).toBe("gpt-5");
  });

  test("protobuf fields, and a record cut off mid-number", () => {
    const step = msg(field(5, msg(field(1, msg(field(1, 1700000000))))), field(20, msg(field(1, "Done"), field(7, msg(field(2, "read_file"))), field(7, msg(field(2, "run_command"))))));
    expect(pbGet(step, 5, 1, 1)).toBe(1700000000);
    const body = pb(pbGet(step, 20) as Uint8Array);
    expect(new TextDecoder().decode(body.get(1)![0] as Uint8Array)).toBe("Done");
    expect(body.get(7)?.length).toBe(2);
    expect(pb(new Uint8Array([0x08, 0x96])).size).toBe(0);
  });
});

describe("ClaudeSource", () => {
  test("a ! shell command and its output show in the thread", () => {
    const pid = 4343, sid = "sess-bang", cwd = "/work/bang";
    const proj = join(HOME, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
    mkdirSync(join(HOME, ".claude", "sessions"), { recursive: true });
    mkdirSync(proj, { recursive: true });
    writeFileSync(join(HOME, ".claude", "sessions", `${pid}.json`), JSON.stringify({ sessionId: sid, cwd, status: "idle" }));
    writeFileSync(join(proj, `${sid}.jsonl`), lines(
      { type: "user", uuid: "b1", timestamp: "2026-12-11T10:00:00Z", message: { content: "<bash-input>ls</bash-input>" } },
      { type: "user", uuid: "b2", timestamp: "2026-12-11T10:00:00Z", message: { content: "<bash-stdout>a.txt\nb.txt</bash-stdout><bash-stderr></bash-stderr>" } },
      { type: "user", uuid: "b3", timestamp: "2026-12-11T10:00:05Z", message: { content: "<bash-input>true</bash-input>" } },
      { type: "user", uuid: "b4", timestamp: "2026-12-11T10:00:05Z", message: { content: "<bash-stdout></bash-stdout><bash-stderr></bash-stderr>" } },
    ));
    const st = new ClaudeSource(pid).poll();
    expect(st.msgs.map((m) => [m.role, m.text])).toEqual([["user", "!ls"], ["agent", "```\na.txt\nb.txt\n```"], ["user", "!true"], ["agent", "(no output)"]]);
  });

  test("reads a session's transcript, its model, tasks, and a rewind", () => {
    const pid = 4242, sid = "sess-1", cwd = "/work/demo";
    const proj = join(HOME, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
    mkdirSync(join(HOME, ".claude", "sessions"), { recursive: true });
    mkdirSync(proj, { recursive: true });
    writeFileSync(join(HOME, ".claude", "sessions", `${pid}.json`), JSON.stringify({ sessionId: sid, cwd, status: "busy" }));
    const file = join(proj, `${sid}.jsonl`);
    writeFileSync(file, lines(
      { type: "user", uuid: "u1", timestamp: "2026-12-11T10:00:00Z", message: { content: "First question" } },
      { type: "assistant", uuid: "a1", parentUuid: "u1", timestamp: "2026-12-11T10:00:02Z", effort: "high", message: { model: "claude-opus-4-5", content: [
        { type: "thinking", thinking: "Let me check" },
        { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/work/demo/a.ts" } },
        { type: "tool_use", id: "t2", name: "TodoWrite", input: { todos: [{ content: "Ship it", status: "in_progress", activeForm: "Shipping it" }] } },
        { type: "text", text: "All done." },
      ] } },
      { type: "user", uuid: "m1", isMeta: true, message: { content: "<local-command-caveat>" } },
    ));
    const src = new ClaudeSource(pid);
    const first = src.poll();
    expect(first.agent).toBe("Claude");
    expect(first.working).toBe(true);
    expect(first.model).toBe("Opus 4.5");
    expect(first.effort).toBe("high");
    expect(first.msgs.map((m) => m.text)).toEqual(["First question", "All done."]);
    expect(first.msgs[1].steps).toEqual(["Read a.ts", "Updated the to-do list"]);
    expect(first.msgs[1].trail!.map((e) => e.k)).toEqual(["think", "step", "step", "note"]);
    expect(first.todos).toEqual([{ id: "1", text: "Ship it", active: "Shipping it", status: "in_progress" }]);
    // A message that hangs off an earlier point drops what came after it.
    appendFileSync(file, lines({ type: "user", uuid: "u2", parentUuid: "u1", timestamp: "2026-12-11T10:01:00Z", message: { content: "Rewound prompt" } }));
    expect(src.poll().msgs.map((m) => m.text)).toEqual(["First question", "Rewound prompt"]);
  });
});

describe("CodexSource", () => {
  test("a ! shell command and its output show in the thread", () => {
    const file = join(tmp(), "rollout-bang.jsonl");
    const sh = (cmd: string, out: string) => ({ type: "response_item", timestamp: "2026-12-11T10:00:00Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: `<user_shell_command>\n<command>\n${cmd}\n</command>\n<result>\nExit code: 0\nDuration: 0.02 seconds\nOutput:\n${out}\n</result>\n</user_shell_command>` }] } });
    writeFileSync(file, lines({ type: "session_meta", payload: { cwd: "/work/demo" } }, sh("ls", "a.txt\nb.txt\n"), sh("true", "")));
    const src = new CodexSource(1, "/work/demo");
    src.finding = true; src.found = file;
    expect(src.poll().msgs.map((m) => [m.role, m.text])).toEqual([["user", "!ls"], ["agent", "```\na.txt\nb.txt\n```"], ["user", "!true"], ["agent", "(no output)"]]);
  });

  test("reads a rollout: messages, reasoning, tool calls and the turn's state", () => {
    const file = join(tmp(), "rollout-1.jsonl");
    writeFileSync(file, lines(
      { type: "session_meta", payload: { cwd: "/work/demo" } },
      { type: "event_msg", timestamp: "2026-12-11T10:00:00Z", payload: { type: "task_started" } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>x</environment_context>" }] } },
      { type: "response_item", timestamp: "2026-12-11T10:00:01Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "list the files" }] } },
      { type: "response_item", payload: { type: "reasoning", summary: [{ text: "Use ls" }] } },
      { type: "response_item", payload: { type: "function_call", name: "shell", arguments: JSON.stringify({ command: ["bash", "-lc", "ls"] }) } },
      { type: "response_item", timestamp: "2026-12-11T10:00:03Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Two files." }] } },
    ));
    const src = new CodexSource(1, "/work/demo");
    src.finding = true; src.found = file; // skip looking for the transcript
    const st = src.poll();
    expect(st.working).toBe(true);
    expect(st.since).toBe(Date.parse("2026-12-11T10:00:00Z"));
    expect(st.msgs.map((m) => [m.role, m.text])).toEqual([["user", "list the files"], ["agent", "Two files."]]);
    expect(st.msgs[1].steps).toEqual(["Ran ls"]);
    expect(st.msgs[1].trail!.map((e) => e.k)).toEqual(["think", "step", "note"]);
    appendFileSync(file, lines({ type: "event_msg", payload: { type: "task_complete" } }));
    expect(src.poll().working).toBe(false);
  });
});

describe("helpers", () => {
  test("a helper gets a card that follows it from start to finish, in front and in the background", () => {
    const pid = 4343, sid = "sess-helpers", cwd = "/work/helpers";
    const proj = join(HOME, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
    mkdirSync(join(HOME, ".claude", "sessions"), { recursive: true });
    mkdirSync(proj, { recursive: true });
    writeFileSync(join(HOME, ".claude", "sessions", `${pid}.json`), JSON.stringify({ sessionId: sid, cwd, status: "busy" }));
    writeFileSync(join(proj, `${sid}.jsonl`), lines(
      { type: "user", uuid: "u1", timestamp: "2026-12-11T10:00:00Z", message: { content: "Look into it" } },
      { type: "assistant", uuid: "a1", parentUuid: "u1", timestamp: "2026-12-11T10:00:02Z", message: { content: [
        { type: "text", text: "Sending two helpers." },
        { type: "tool_use", id: "h1", name: "Agent", input: { description: "Read the docs", prompt: "..." } },
        { type: "tool_use", id: "h2", name: "Agent", input: { description: "Check the tests", prompt: "...", run_in_background: true } },
      ] } },
      { type: "user", uuid: "u2", parentUuid: "a1", message: { content: [
        { type: "tool_result", tool_use_id: "h1", content: [{ type: "text", text: "[Harness note, not part of the agent's report: nothing saved.]\nThe docs cover three things." }] },
        { type: "tool_result", tool_use_id: "h2", content: "Async agent launched successfully.\nagentId: abc123 (internal ID)" },
      ] } },
      { type: "assistant", uuid: "a2", parentUuid: "u2", message: { content: [{ type: "text", text: "Waiting on the tests." }] } },
      { type: "attachment", uuid: "n1", attachment: { type: "queued_command", prompt: "<task-notification>\n<task-id>abc123</task-id>\n<tool-use-id>h2</tool-use-id>\n<status>completed</status>\n<summary>Agent finished</summary>\n<result>All 12 tests pass.</result>\n</task-notification>" } },
      { type: "assistant", uuid: "a3", message: { content: [{ type: "tool_use", id: "h3", name: "Agent", input: { description: "Sum it up", prompt: "..." } }] } },
      { type: "user", uuid: "u3", message: { content: [{ type: "tool_result", tool_use_id: "h3", content: "Async agent launched successfully.\nagentId: def456 (internal ID)" }] } },
      { type: "attachment", uuid: "n3", attachment: { type: "queued_command", prompt: "<agent-message from=\"def456\">\n[Subagent hand-back] The report follows:\n  Line one.\n  Line two.\n</agent-message>" } },
      { type: "attachment", uuid: "n4", attachment: { type: "queued_command", prompt: "<task-notification>\n<task-id>def456</task-id>\n<tool-use-id>h3</tool-use-id>\n<status>completed</status>\n<result>This agent's report was delivered to you as a message from \"def456\".</result>\n</task-notification>" } },
      { type: "assistant", uuid: "a4", message: { content: [{ type: "tool_use", id: "h4", name: "Agent", input: { description: "Check it", prompt: "...", run_in_background: true } }] } },
      { type: "user", uuid: "u4", message: { content: [{ type: "tool_result", tool_use_id: "h4", content: "Async agent launched successfully.\nagentId: ghi789 (internal ID)" }] } },
      { type: "user", uuid: "n5", isMeta: true, message: { content: "Another Claude session sent a message:\n<agent-message from=\"ghi789\">\n[Subagent hand-back] The report follows:\n  All good.\n</agent-message>" } },
      { type: "user", uuid: "n2", message: { content: "<task-notification>\n<task-id>shell9</task-id>\n<tool-use-id>x9</tool-use-id>\n<status>completed</status>\n<summary>Background command finished</summary>\n</task-notification>" } },
    ));
    const st = new ClaudeSource(pid).poll();
    expect(st.msgs.map((m) => [m.role, m.helper ? `${m.helper.status}|${m.helper.bg}|${m.helper.desc}|${m.helper.result}` : m.text])).toEqual([
      ["user", "Look into it"],
      ["agent", "Sending two helpers."],
      ["event", "done|false|Read the docs|The docs cover three things."],
      ["event", "done|true|Check the tests|All 12 tests pass."],
      ["agent", "Waiting on the tests."],
      ["event", "done|false|Sum it up|Line one.\nLine two."],
      ["event", "done|true|Check it|All good."],
    ]);
  });
});

describe("AgySource", () => {
  test("reads the SQLite conversation of protobuf steps", () => {
    const file = join(tmp(), "conv-1.db");
    const db = new Database(file);
    db.run("create table steps (idx integer, step_type integer, status integer, step_payload blob)");
    const at = (secs: number) => field(5, msg(field(1, msg(field(1, secs)))));
    const user = msg(at(1700000000), field(19, msg(field(2, "hello there"))));
    const reply = msg(at(1700000005), field(20, msg(field(3, "thinking it over"), field(1, "Hi! Reading it."), field(7, msg(field(2, "read_file"), field(3, JSON.stringify({ Path: "/x/notes.md" })))))));
    const final = msg(at(1700000009), field(20, msg(field(1, "All read."))));
    const ins = db.prepare("insert into steps values (?, ?, ?, ?)");
    ins.run(1, 14, 3, user); ins.run(2, 15, 3, reply); ins.run(3, 15, 3, final);
    db.close();
    const src = new AgySource(1);
    src.finding = true; src.found = file;
    const st = src.poll();
    expect(st.agent).toBe("Antigravity");
    expect(st.msgs.map((m) => [m.role, m.text, m.at])).toEqual([["user", "hello there", 1700000000000], ["agent", "Hi! Reading it.", 1700000005000], ["agent", "All read.", 1700000009000]]);
    expect(st.msgs[1].steps).toEqual(["Read notes.md"]);
    expect(st.since).toBe(1700000000000);
    expect(st.steps).toBe(1);
    // The last step is a finished reply with no tool calls: the turn is over.
    expect(st.working).toBe(false);
    // Nothing changed: the same state comes back without reading the steps again.
    expect(src.poll()).toBe(st);
  });

  test("/chat and /media, which the hook stops before the model runs, are not messages and leave it idle", () => {
    const file = join(tmp(), "conv-2.db");
    const db = new Database(file);
    db.run("create table steps (idx integer, step_type integer, status integer, step_payload blob)");
    const at = (secs: number) => field(5, msg(field(1, msg(field(1, secs)))));
    const ins = db.prepare("insert into steps values (?, ?, ?, ?)");
    ins.run(1, 14, 3, msg(at(1700000000), field(19, msg(field(2, "hello there")))));
    ins.run(2, 15, 3, msg(at(1700000005), field(20, msg(field(1, "Hi!")))));
    ins.run(3, 14, 3, msg(at(1700000010), field(19, msg(field(2, "/media")))));
    db.close();
    const src = new AgySource(1);
    src.finding = true; src.found = file;
    const st = src.poll();
    expect(st.msgs.map((m) => m.text)).toEqual(["hello there", "Hi!"]);
    expect(st.working).toBe(false);
    src.close();
  });

  test("reads update_steps todos, user media attachments, and polls incrementally", () => {
    const dir = tmp();
    const img = join(dir, "shot.jpg");
    writeFileSync(img, "fake-jpg");
    const file = join(dir, "agy-inc.db");
    const db = new Database(file);
    db.run("create table steps (idx integer, step_type integer, status integer, step_payload blob)");
    const at = (secs: number) => field(5, msg(field(1, msg(field(1, secs)))));
    const ins = db.prepare("insert into steps values (?, ?, ?, ?)");
    const media = msg(field(1, "image/jpeg"), field(5, img));
    ins.run(1, 14, 3, msg(at(1700000000), field(19, msg(field(2, "check this"), field(9, media)))));
    const call = msg(field(2, "update_steps"), field(3, JSON.stringify({ steps: [{ title: "Audit", status: "done" }, { title: "Fix bugs", status: "in_progress" }, { title: "Verify", status: "pending" }] })));
    ins.run(2, 15, 3, msg(at(1700000005), field(20, msg(field(7, call)))));
    ins.run(3, 132, 3, msg(at(1700000006))); // tool result blob (skipped)
    ins.run(4, 15, 2, msg(at(1700000007), field(20, msg(field(1, "Working on it"))))); // in-progress reply

    const src = new AgySource(1);
    src.finding = true; src.found = file;
    const s1 = src.poll();
    expect(s1.msgs[0].text).toBe(`${img}\ncheck this`);
    expect(s1.todos).toEqual([
      { id: "1", text: "Audit", status: "completed" },
      { id: "2", text: "Fix bugs", status: "in_progress" },
      { id: "3", text: "Verify", status: "pending" },
    ]);
    expect(s1.working).toBe(true);
    expect(s1.msgs[1].text).toBe("Working on it");

    // Finalize the streaming step in place and verify incremental poll picks up the final text and idle state.
    db.prepare("update steps set status = 3, step_payload = ? where idx = 4").run(msg(at(1700000009), field(20, msg(field(1, "All done!")))));
    const s2 = src.poll();
    expect(s2.working).toBe(false);
    expect(s2.msgs.map((m) => m.text)).toEqual([`${img}\ncheck this`, "All done!"]);
    expect(stepLine("edit_file", { Path: "/tmp/a.ts", Edits: [{ Target: "a\nb", Replacement: "c" }, { Target: "d", Replacement: "e\nf\ng" }] })).toBe("Edited a.ts (+4 −3)");
    expect(stepLine("invoke_subagent", { Role: "Codebase Researcher", Prompt: "long prompt" })).toBe("Started a helper: Codebase Researcher");
    expect(stepLine("update_steps", {})).toBe("Updated the to-do list");
    src.close();
    db.close();
  });

  test("resolves idle Antigravity sessions by presence lock before falling back", async () => {
    const { agyDbFromOpenFiles } = await import("../src/sources.ts");
    const convDir = tmp();
    const dbA = join(convDir, "aaaa-1111.db"), dbB = join(convDir, "bbbb-2222.db");
    writeFileSync(dbA, "a"); writeFileSync(dbB, "b");
    expect(agyDbFromOpenFiles([
      "/Users/test/.gemini/antigravity-cli/presence/aaaa-1111.lock",
      "/Users/test/.gemini/antigravity-cli/brain/aaaa-1111",
    ], convDir)).toBe(dbA);
    expect(agyDbFromOpenFiles([
      "/Users/test/.gemini/antigravity-cli/presence/bbbb-2222.lock",
      dbA,
    ], convDir)).toBe(dbB);
    expect(agyDbFromOpenFiles([
      "/Users/test/.gemini/antigravity-cli/brain/aaaa-1111/.user_uploaded/pic.jpg",
    ], convDir)).toBe(dbA);
  });

  test("a new Antigravity pane never adopts an older or busy conversation", async () => {
    const { agyPickNewConversation } = await import("../src/sources.ts");
    const started = 1_000_000;
    const old = { p: "/c/aaaaaaaa-0000-0000-0000-000000000001.db", born: started - 60_000 };
    const fresh = { p: "/c/bbbbbbbb-0000-0000-0000-000000000002.db", born: started + 3_000 };
    const other = { p: "/c/cccccccc-0000-0000-0000-000000000003.db", born: started + 4_000 };
    // An older conversation, even one being written right now, is never picked.
    expect(agyPickNewConversation([old], started, new Set())).toBeNull();
    expect(agyPickNewConversation([old, fresh], started, new Set())).toBe(fresh.p);
    // A new conversation another process has open belongs to that process.
    expect(agyPickNewConversation([fresh], started, new Set(["bbbbbbbb-0000-0000-0000-000000000002"]))).toBeNull();
    // Two unclaimed new conversations are ambiguous: wait rather than guess.
    expect(agyPickNewConversation([fresh, other], started, new Set())).toBeNull();
  });

  test("keeps status 8 (generating) steps uncommitted so streamed thinking and replies appear", () => {
    const file = join(tmp(), "agy-gen.db");
    const db = new Database(file);
    db.run("create table steps (idx integer, step_type integer, status integer, step_payload blob)");
    const at = (secs: number) => field(5, msg(field(1, msg(field(1, secs)))));
    const ins = db.prepare("insert into steps values (?, ?, ?, ?)");
    const upd = db.prepare("update steps set status = ?, step_payload = ? where idx = ?");
    ins.run(0, 14, 5, msg(at(1699999990))); // cleared earlier step (status 5) must not block commits
    ins.run(1, 14, 3, msg(at(1700000000), field(19, msg(field(2, "explain it")))));
    // Antigravity inserts a generating reply (status 8) before thinking or text arrives.
    ins.run(2, 15, 8, msg(at(1700000001), field(20, msg())));

    const src = new AgySource(1);
    src.finding = true; src.found = file;
    const s0 = src.poll();
    expect(s0.working).toBe(true);
    expect(s0.msgs.map((m) => m.text)).toEqual(["explain it"]);

    // Thinking streams in while still status 8.
    upd.run(8, msg(at(1700000002), field(20, msg(field(3, "Checking the DB...")))), 2);
    const s1 = src.poll();
    expect(s1.working).toBe(true);
    expect(s1.trail).toEqual([{ k: "think", s: "Checking the DB..." }]);

    // Final reply arrives and transitions to status 3.
    upd.run(3, msg(at(1700000005), field(20, msg(field(3, "Checking the DB..."), field(1, "Here is the answer.")))), 2);
    const s2 = src.poll();
    expect(s2.working).toBe(false);
    expect(s2.msgs.map((m) => [m.role, m.text])).toEqual([["user", "explain it"], ["agent", "Here is the answer."]]);
    expect(s2.trail).toEqual([{ k: "think", s: "Checking the DB..." }, { k: "note", s: "Here is the answer." }]);

    // Error step (step_type 17, status 3) ends the turn cleanly.
    ins.run(3, 14, 3, msg(at(1700000010), field(19, msg(field(2, "another")))));
    ins.run(4, 17, 3, msg(at(1700000011)));
    const s3 = src.poll();
    expect(s3.working).toBe(false);
    src.close();
    db.close();
  });
});

describe("files the agent sends with a tool", () => {
  test("SendUserFile becomes its own message: the caption, then each file", async () => {
    const { ClaudeSource } = await import("../src/sources.ts");
    const s = new ClaudeSource(0);
    s.tool({ name: "SendUserFile", input: { files: ["/tmp/a clip.mp4", "/tmp/notes.txt"], caption: "Here you go" } });
    expect(s.msgs.at(-1)?.text).toBe("Here you go\n\nfile:///tmp/a\\ clip.mp4\nfile:///tmp/notes.txt");
    expect(s.msgs.at(-1)?.steps).toEqual([]);
  });
});

test("Codex's script steps read as the commands they run", async () => {
  const { stepLine } = await import("../src/sources.ts");
  expect(stepLine("exec", { input: 'const r = await tools.exec_command({cmd:"ls -la", max_output_tokens:1000});\ntext(r.output);' })).toBe("Ran ls -la");
  expect(stepLine("exec", { input: 'await tools.exec_command({cmd:"git status"}); await tools.exec_command({cmd:"cat \\"a b\\""});' })).toBe('Ran git status · cat "a b"');
  expect(stepLine("exec", { input: "await tools.apply_patch(`*** Begin Patch\n*** Update File: src/x.ts\n`)" })).toBe("Edited x.ts");
});

test("Codex: model and effort, helper cards, and the options of a typed-answer question", () => {
  const file = join(tmp(), "rollout-2.jsonl");
  writeFileSync(file, lines(
    { type: "session_meta", payload: { cwd: "/work/demo" } },
    { type: "turn_context", payload: { model: "gpt-6-luna", effort: "low" } },
    { type: "event_msg", payload: { type: "task_started" } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "count it" }] } },
    { type: "response_item", payload: { type: "function_call", name: "spawn_agent", arguments: JSON.stringify({ task_name: "line_count", message: "x" }) } },
    { type: "response_item", payload: { type: "agent_message", author: "/root/line_count", content: [{ type: "input_text", text: "Message Type: FINAL_ANSWER\nTask name: /root\nPayload:\nIt has 1 line." }] } },
    { type: "response_item", payload: { type: "function_call", name: "request_user_input_async", arguments: JSON.stringify({ questions: [{ title: "Which colour?", options: ["Red", "Blue"] }] }) } },
  ));
  const src = new CodexSource(1, "/work/demo");
  src.finding = true; src.found = file;
  const st = src.poll();
  expect([st.model, st.effort]).toEqual(["GPT-6 Luna", "low"]);
  expect(st.msgs.find((m) => m.helper)!.helper).toEqual({ desc: "line count", bg: false, status: "done", result: "It has 1 line." });
  expect(st.msgs[st.msgs.length - 1].text).toBe("Which colour?\n1. Red\n2. Blue");
});

describe("files sent from the chat", () => {
  test("a step on the agent's copy shows the name the file was sent as", () => {
    const dir = mkdtempSync(join(tmpdir(), "rexchat-sent-")), orig = join(dir, "notes (1).md");
    writeFileSync(orig, "hello");
    const copy = keepCopy(orig);
    expect(copy).not.toBe(orig);
    expect(stepLine("Read", { file_path: copy })).toBe("Read notes (1).md");
    expect(stepLine("Edit", { file_path: copy, old_string: "a", new_string: "b" })).toBe("Edited notes (1).md (+1 −1)");
  });
  test("an older copy with no saved name drops the hash", () => {
    const old = join(HOME, ".cache", "rex-chat", "media", "aebc9c6ad886b4f7-report.md");
    expect(stepLine("Read", { file_path: old })).toBe("Read report.md");
  });
});

test("a later part of a Codex conversation starts with the earlier part's kept history", () => {
  const dir = mkdtempSync(join(tmpdir(), "rexchat-codex-"));
  const rec = (o: any) => JSON.stringify(o) + "\n";
  const say = (role: string, text: string) => rec({ timestamp: "2026-12-17T00:00:00Z", type: "response_item", payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] } });
  const head = rec({ type: "session_meta", payload: { id: "ROOT" } }) + say("user", "first question") + say("assistant", "first answer");
  writeFileSync(join(dir, "rollout-2026-12-17T00-00-00-ROOT.jsonl"), head + say("user", "rewound away") + say("assistant", "gone"));
  const part = join(dir, "rollout-2026-12-17T00-05-00-ROOT_SEG.jsonl");
  writeFileSync(part, rec({ type: "session_meta", payload: { id: "ROOT", history_mode: "paginated", history_base: { thread_id: "ROOT", end_byte_offset: Buffer.byteLength(head) } } }) + say("user", "second question"));
  const src = new CodexSource(1, "");
  src.finding = true; src.found = part;
  expect(src.poll().msgs.map((m) => m.text)).toEqual(["first question", "first answer", "second question"]);
});
