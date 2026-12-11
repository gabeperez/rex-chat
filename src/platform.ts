import { Cause, Clock, Config, Context, Deferred, Duration, Effect, FileSystem, Layer, Option, Path, Queue, Ref, Runtime, Stream, SubscriptionRef } from "effect";
import { Base64 } from "effect/encoding";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { appendFileSync, existsSync, mkdirSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";
import { dropPadding, short, type ChatStyle, type Prefs, type Proc, type SlashCmd, type ThemePref } from "./parsers.ts";

// Like BunRuntime.runMain, but SIGHUP interrupts too: closing the pane (Rex "block close") hangs up,
// and without a handler the process dies on the spot, skipping the finalizer that returns your draft.
const EXIT_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
export const runMain = Runtime.makeRunMain(({ fiber, teardown }) => {
  let signalled = false;
  const onSignal = () => { signalled = true; fiber.interruptUnsafe(fiber.id); };
  fiber.addObserver((exit) => {
    for (const s of EXIT_SIGNALS) process.removeListener(s, onSignal);
    teardown(exit, (code) => { if (signalled || code !== 0) process.exit(code); });
  });
  for (const s of EXIT_SIGNALS) process.on(s, onSignal);
});

export const orElse = <A, B>(eff: Effect.Effect<A, any>, fallback: B) => eff.pipe(Effect.catch(() => Effect.succeed(fallback)));

// ---- AppConfig ----
const envCfg = Config.all({
  home: Config.String("HOME").pipe(Config.withDefault(homedir())), rexBin: Config.String("REX_BIN").pipe(Config.withDefault("rex")),
  testRaw: Config.option(Config.String("REXCHAT_TEST")), textRaw: Config.option(Config.String("REXCHAT_TEXT")),
  cellRaw: Config.option(Config.String("REXCHAT_CELL")), exitAfterRaw: Config.option(Config.String("REXCHAT_EXIT_AFTER")),
  debugRaw: Config.option(Config.String("REXCHAT_DEBUG")), profilePath: Config.option(Config.String("REXCHAT_PROF")),
});

export const makeAppConfig = (ov?: { home?: string; rexBin?: string; testMode?: boolean; forceText?: boolean }) => Effect.gen(function* () {
  const p = yield* Path.Path, e = yield* envCfg, home = ov?.home ?? e.home, testMode = ov?.testMode ?? Option.exists(e.testRaw, (v) => v.length > 0 && v !== "0");
  const configDir = p.join(home, ".config", "rex-chat"), cacheDir = p.join(home, ".cache", "rex-chat"), stateDir = p.join(home, ".local", "state", "rex-chat");
  return {
    home, rexBin: ov?.rexBin ?? e.rexBin, testMode, forceText: ov?.forceText ?? Option.exists(e.textRaw, (v) => v === "1"),
    forcedCell: testMode ? Option.flatMap(e.cellRaw, (s) => { const [w, h] = s.split("x").map(Number); return w > 0 && h > 0 ? Option.some({ width: w, height: h }) : Option.none(); }) : Option.none(),
    exitAfter: testMode ? Option.flatMap(e.exitAfterRaw, (v) => (+v > 0 ? Option.some(Duration.millis(+v)) : Option.none())) : Option.none(),
    debug: Option.exists(e.debugRaw, (v) => v.length > 0 && v !== "0"), profilePath: Option.filter(e.profilePath, (v) => v.length > 0),
    configDir, cacheDir, stateDir, mediaDir: p.join(cacheDir, "media"), thumbsDir: p.join(cacheDir, "thumbs"), faviconsDir: p.join(cacheDir, "favicons"),
    themeFile: p.join(configDir, "theme"), styleFile: p.join(configDir, "style"), thinkingFile: p.join(configDir, "thinking"),
    welcomeFile: p.join(configDir, "welcomed"), crashLogFile: p.join(stateDir, "crash.log"), renderLogFile: p.join(stateDir, "render.log"),
  };
});
export type AppConfigShape = Effect.Success<ReturnType<typeof makeAppConfig>>;

// Logs are written synchronously so a line survives the crash it describes.
export const appendLog = (file: string, line: string) => { try { mkdirSync(dirname(file), { recursive: true }); appendFileSync(file, line + "\n"); } catch {} };
// render.log: paint errors always; the rest with REXCHAT_DEBUG set or a "debug" file in the state dir.
export const debugOn = (cfg: AppConfigShape) => cfg.debug || existsSync(join(cfg.stateDir, "debug"));
export const renderLog = (cfg: AppConfigShape, line: string) => appendLog(cfg.renderLogFile, line);
// Faults reach survive as an Effect Cause (from a fiber) or a thrown value (from a raw callback).
export const crashText = (err: unknown) => Cause.isCause(err) ? Cause.pretty(err) : (err as any)?.stack || String(err);
export class AppConfig extends Context.Service<AppConfig, AppConfigShape>()("rex-chat/AppConfig") {}
export const AppConfigLive = Layer.effect(AppConfig, makeAppConfig());

// ---- RexClient (ChildProcessSpawner + serialized Queue worker) ----
export type RexSeqStep = readonly string[] | number;
const readStr = (s: Stream.Stream<Uint8Array, unknown>) => orElse(s.pipe(Stream.decodeText(), Stream.mkString), "");

const makeRexClient = Effect.gen(function* () {
  const cfg = yield* AppConfig, sp = yield* ChildProcessSpawner.ChildProcessSpawner;
  const q = yield* Queue.unbounded<{ steps: readonly RexSeqStep[]; done: Deferred.Deferred<boolean> }>();
  const run = (args: readonly string[]) => cfg.testMode ? Effect.succeed(true) : orElse(sp.exitCode(ChildProcess.make(cfg.rexBin, [...args], { stdout: "ignore", stderr: "ignore" })).pipe(Effect.map((c) => Number(c) === 0)), false);
  const json = <A = any>(args: readonly string[]) => orElse(Effect.scoped(Effect.gen(function* () {
    const h = yield* sp.spawn(ChildProcess.make(cfg.rexBin, [...args], { stdout: "pipe", stderr: "pipe" }));
    const [out, stderr, code] = yield* Effect.all([readStr(h.stdout), readStr(h.stderr), h.exitCode], { concurrency: "unbounded" });
    if (Number(code) !== 0) return { data: null as A | null, stderr };
    try { return { data: JSON.parse(out) as A, stderr: "" }; } catch { return { data: null as A | null, stderr: "" }; }
  })), { data: null as A | null, stderr: "" });
  const output = (args: readonly string[]) => orElse(sp.string(ChildProcess.make(cfg.rexBin, [...args], { stdout: "pipe", stderr: "ignore" })), "");

  yield* Effect.forkScoped(Effect.forever(Effect.gen(function* () {
    const job = yield* Queue.take(q); let ok = true;
    if (!cfg.testMode) for (const st of job.steps) { if (typeof st === "number") yield* Effect.sleep(Duration.millis(st)); else if (!(yield* run(st))) { ok = false; break; } }
    yield* Deferred.succeed(job.done, ok);
  })));
  const seq = (steps: readonly RexSeqStep[]) => Effect.gen(function* () { const done = yield* Deferred.make<boolean>(); yield* Queue.offer(q, { steps, done }); return yield* Deferred.await(done); });
  return {
    json, output, run, seq, open: (t: string) => run(["open", t]),
    enqueueSeq: (steps: readonly RexSeqStep[]) => Deferred.make<boolean>().pipe(Effect.flatMap((done) => Queue.offer(q, { steps, done })), Effect.asVoid),
    capture: (t: string, vt = false) => output(vt ? ["capture", "-b", t, "--format", "vt", "--trim"] : ["capture", "-b", t, "--trim"]).pipe(Effect.map(dropPadding)),
    title: (t: string) => json<{ title?: unknown }>(["block", "call", "-b", t, "title"]).pipe(Effect.map(({ data }) => typeof data?.title === "string" ? Option.some(data.title) : Option.none())),
    foreground: (t: string) => json<any>(["block", "call", "-b", t, "process"]).pipe(Effect.map(({ data, stderr }) => { const f = data?.foreground; return { proc: (f?.pid ? { pid: +f.pid, name: String(f.name || ""), argv0: String(f.argv0 || ""), path: String(f.path || ""), script: String(f.script || ""), cwd: String(f.cwd || "") } : null) as Proc | null, stderr }; })),
  };
});
export class RexClient extends Context.Service<RexClient, Effect.Success<typeof makeRexClient>>()("rex-chat/RexClient") {}
export const RexClientLive = Layer.effect(RexClient, makeRexClient);

// ---- ProcessInspector ----
const makeProcessInspector = Effect.gen(function* () {
  const sp = yield* ChildProcessSpawner.ChildProcessSpawner;
  const outOf = (cmd: string, args: string[]) => orElse(sp.string(ChildProcess.make(cmd, args, { stdout: "pipe", stderr: "ignore" })), "");
  return {
    descendants: (pid: number) => outOf("ps", ["-axo", "pid=,ppid="]).pipe(Effect.map((o) => {
      const kids = new Map<number, number[]>(); for (const l of o.split("\n")) { const [a, b] = l.trim().split(/\s+/).map(Number); if (a) (kids.get(b) ?? kids.set(b, []).get(b)!).push(a); }
      const res = [pid], q = [pid]; while (q.length) for (const k of kids.get(q.shift()!) || []) { res.push(k); q.push(k); }
      return res as readonly number[];
    })),
    procStart: (pid: number) => Effect.gen(function* () {
      const raw = (yield* outOf("ps", ["-o", "etime=", "-p", String(pid)])).trim(); if (!raw) return 0;
      const [d, rest] = raw.includes("-") ? raw.split("-") : ["0", raw], p = rest.split(":").map(Number); while (p.length < 3) p.unshift(0);
      return (yield* Clock.currentTimeMillis) - ((Number(d) * 24 + p[0]) * 3600 + p[1] * 60 + p[2]) * 1000;
    }),
    openFiles: (pids: readonly number[], pat: RegExp) => !pids.length ? Effect.succeed([] as readonly string[])
      : outOf("lsof", ["-Fn", "-p", pids.join(",")]).pipe(Effect.map((o) => [...new Set(o.split("\n").filter((l) => l.startsWith("n") && pat.test(l)).map((l) => l.slice(1)))])),
  };
});
export type ProcessInspectorShape = Effect.Success<typeof makeProcessInspector>;
export class ProcessInspector extends Context.Service<ProcessInspector, ProcessInspectorShape>()("rex-chat/ProcessInspector") {}
export const ProcessInspectorLive = Layer.effect(ProcessInspector, makeProcessInspector);

// ---- PrefsStore (SubscriptionRef + FileSystem.watch) ----
const makePrefsStore = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem, cfg = yield* AppConfig;
  const rd = (f: string) => orElse(fs.readFileString(f).pipe(Effect.map((s) => s.trim())), "");
  const wr = (f: string, s: string) => fs.makeDirectory(cfg.configDir, { recursive: true }).pipe(Effect.andThen(fs.writeFileString(f, s)), Effect.ignore);
  const readAll = (): Effect.Effect<Prefs> => Effect.all([rd(cfg.themeFile), rd(cfg.styleFile), rd(cfg.thinkingFile), orElse(fs.exists(cfg.welcomeFile), false)])
    .pipe(Effect.map(([t, s, th, w]) => ({ theme: (t === "light" || t === "dark" ? t : "auto") as ThemePref, style: (s === "imessage" ? "imessage" : "plain") as ChatStyle, showThinking: th === "on", welcomed: w })));
  const eq = (a: Prefs, b: Prefs) => a.theme === b.theme && a.style === b.style && a.showThinking === b.showThinking && a.welcomed === b.welcomed;
  const ref = yield* SubscriptionRef.make<Prefs>(yield* readAll());
  const syncFromDisk = Effect.gen(function* () { const nx = yield* readAll(), prev = yield* SubscriptionRef.get(ref), merged = cfg.testMode ? { ...nx, welcomed: prev.welcomed } : nx; if (!eq(prev, merged)) yield* SubscriptionRef.set(ref, merged); return merged; });
  yield* fs.makeDirectory(cfg.configDir, { recursive: true }).pipe(Effect.ignore);
  yield* Effect.forkScoped(fs.watch(cfg.configDir).pipe(Stream.debounce(Duration.millis(80)), Stream.runForEach(() => syncFromDisk.pipe(Effect.asVoid)), Effect.ignore));
  const set = <K extends keyof Prefs>(k: K, v: Prefs[K], file: string, txt: string, save: boolean) =>
    SubscriptionRef.update(ref, (p) => ({ ...p, [k]: v })).pipe(Effect.andThen(save ? wr(file, txt) : Effect.void));
  return {
    ref, get: SubscriptionRef.get(ref), changes: SubscriptionRef.changes(ref).pipe(Stream.changesWith(eq)), syncFromDisk,
    setTheme: (v: ThemePref, save = true) => set("theme", v, cfg.themeFile, v + "\n", save),
    setStyle: (v: ChatStyle, save = true) => set("style", v, cfg.styleFile, v + "\n", save),
    setThinking: (v: boolean, save = true) => set("showThinking", v, cfg.thinkingFile, (v ? "on" : "off") + "\n", save),
    setWelcomed: (v: boolean) => set("welcomed", v, cfg.welcomeFile, "1\n", !cfg.testMode && v),
  };
});
export class PrefsStore extends Context.Service<PrefsStore, Effect.Success<typeof makePrefsStore>>()("rex-chat/PrefsStore") {}
export const PrefsStoreLive = Layer.effect(PrefsStore, makePrefsStore);

// ---- ClipboardService & CommandsCatalog ----
const enc = new TextEncoder();
const makeClipboard = Effect.gen(function* () {
  const sp = yield* ChildProcessSpawner.ChildProcessSpawner;
  return {
    copy: (raw: string, write: (s: string) => void) => Effect.gen(function* () {
      const text = raw.replace(/\u00a0/g, " "); // link icon slots
      if (!text) return "";
      yield* Effect.sync(() => write(`\x1b]52;c;${Base64.encode(enc.encode(text))}\x07`));
      if (process.platform === "darwin") yield* sp.exitCode(ChildProcess.make("pbcopy", [], { stdin: Stream.make(enc.encode(text)), stdout: "ignore", stderr: "ignore" })).pipe(Effect.ignore);
      const n = text.split("\n").length; return n > 1 ? `Copied ${n} lines` : text.length > 40 ? `Copied ${text.length} characters` : `Copied “${text}”`;
    }),
    // Cmd+V in the field (Rex's own paste arrives as a bracketed paste instead).
    paste: process.platform === "darwin" ? orElse(sp.string(ChildProcess.make("pbpaste", [], { stdout: "pipe", stderr: "ignore" })), "") : Effect.succeed(""),
  };
});
export class ClipboardService extends Context.Service<ClipboardService, Effect.Success<typeof makeClipboard>>()("rex-chat/ClipboardService") {}
export const ClipboardServiceLive = Layer.effect(ClipboardService, makeClipboard);

const parseTable = (raw: string): [string, string][] => raw.split("\n").map((l) => { const i = l.indexOf(":"); return ["/" + l.slice(0, i), l.slice(i + 1)]; });
const CMDS: Record<string, [string, string][]> = {
  Claude: parseTable("compact:summarize the conversation to free space\nclear:start a fresh conversation\ncontext:show what's using the context\ncost:show token usage\nmodel:pick the model\nresume:resume an earlier conversation\nrewind:go back to an earlier point\nreview:review a pull request\ninit:write a CLAUDE.md for this project\nmemory:edit memory files\nmcp:manage MCP servers\nagents:manage subagents\npermissions:view tool permissions\nstatus:show account and model status\nusage:show plan usage\ntodos:show the to-do list\nexport:export the conversation\nhelp:list commands"),
  Codex: parseTable("model:pick the model\napprovals:change approval mode\nnew:start a new conversation\ncompact:summarize the conversation\ndiff:show the git diff\nreview:review changes\nstatus:show session status\ninit:write an AGENTS.md\nmention:mention a file"),
  Antigravity: parseTable("add-dir:add a directory to the workspace\nagents:list custom agents\nartifact:view and review artifacts\nbtw:ask a side question\nchangelog:show release notes\nclear:start a new conversation\ncompact:compact the conversation\nconfig:open settings\ncontext:show what's using the context\ncopy:copy the last reply\ncredits:show remaining credits\ndiff:view uncommitted changes\neffort:set the reasoning effort\nfeedback:send feedback\nfork:branch the conversation\nhelp:list commands\nhooks:manage hooks\nmcp:manage MCP servers\nmodel:pick the model\nopen:open a file\npermissions:manage tool permissions\nplan:plan before acting\nprojects:create and edit projects\nrename:rename the conversation\nresume:resume an earlier conversation\nrewind:rewind the conversation\nschedule:run an instruction on a schedule\nskills:list skills\ntasks:view background tasks\nusage:view model quota"),
};
const CHAT_CMDS = parseTable("light:chat mode: light look\ndark:chat mode: dark look\nauto:chat mode: match the terminal\nplain:chat mode: names, times and text\nimessage:chat mode: iMessage bubbles\nthinking:chat mode: show or hide thinking and steps (Ctrl+T)\nmode:switch the agent's mode (Shift+Tab); /mode plan picks one\ntasks:chat mode: show or fold the task list\nwelcome:chat mode: show or hide the quick tips\nupdate:chat mode: install the newest version; /update off stops automatic updates\ncode:leave chat mode");

const makeCommandsCatalog = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem, p = yield* Path.Path, cfg = yield* AppConfig, rex = yield* RexClient;
  const cache = new Map<string, readonly SlashCmd[]>(), busy = yield* Ref.make(new Set<string>());
  const ls = (d: string) => orElse(fs.readDirectory(d), [] as string[]);
  const front = (f: string) => orElse(fs.readFileString(f).pipe(Effect.map((s) => {
    const ls = s.split("\n"), i = ls.findIndex((l) => /^description:/.test(l)); if (i < 0) return "";
    let v = ls[i].replace(/^description:\s*/, "").trim();
    if (/^[>|][-+]?$/.test(v) || !v) { const m: string[] = []; for (let k = i + 1; k < ls.length && /^\s+\S/.test(ls[k]); k++) m.push(ls[k].trim()); v = m.join(" "); }
    return short(v.replace(/^["']|["']$/g, ""), 70);
  })), "");
  const addSkills = (out: Map<string, string>, d: string, skip: boolean) => Effect.gen(function* () {
    for (const f of yield* ls(d)) { const sf = p.join(d, f, "SKILL.md"); if ((!skip || !out.has("/" + f)) && (yield* orElse(fs.exists(sf), false))) out.set("/" + f, yield* front(sf)); }
  });
  return {
    getCached: (a: string) => cache.get(a) ?? null,
    load: (agent: string, target: string) => Effect.gen(function* () {
      if (cache.has(agent) || (yield* Ref.get(busy)).has(agent)) return cache.get(agent) ?? [];
      yield* Ref.update(busy, (s) => new Set([...s, agent]));
      return yield* Effect.ensuring(Effect.gen(function* () {
        const out = new Map<string, string>(CMDS[agent] || []);
        if (agent === "Antigravity") for (const d of [p.join(cfg.home, ".gemini", "antigravity-cli", "builtin", "skills"), p.join(cfg.home, ".gemini", "skills"), p.join(cfg.home, ".agents", "skills")]) yield* addSkills(out, d, true);
        else {
          const cwd = (yield* rex.foreground(target)).proc?.cwd || "", dirs = agent === "Claude" ? [p.join(cfg.home, ".claude"), ...(cwd ? [p.join(cwd, ".claude")] : [])] : agent === "Codex" ? [p.join(cfg.home, ".codex")] : [];
          for (const d of dirs) {
            const sub = agent === "Codex" ? "prompts" : "commands";
            for (const f of yield* ls(p.join(d, sub))) if (f.endsWith(".md")) out.set("/" + f.slice(0, -3), yield* front(p.join(d, sub, f)));
            if (agent === "Claude") yield* addSkills(out, p.join(d, "skills"), false);
          }
        }
        for (const [n, d] of CHAT_CMDS) out.set(n, d);
        const list = [...out].map(([name, desc]) => ({ name, desc })); cache.set(agent, list); return list;
      }), Ref.update(busy, (s) => { const n = new Set(s); n.delete(agent); return n; }));
    }),
  };
});
export class CommandsCatalog extends Context.Service<CommandsCatalog, Effect.Success<typeof makeCommandsCatalog>>()("rex-chat/CommandsCatalog") {}
export const CommandsCatalogLive = Layer.effect(CommandsCatalog, makeCommandsCatalog);
