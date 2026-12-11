import { ByteSize, Clock, Context, Effect, Exit, FiberHandle, FileSystem, Layer, Path, Ref, Scope, Stream } from "effect";
import { Reactivity } from "effect/reactivity/Reactivity";
import type { SqlClient } from "effect/sql/SqlClient";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { emptyAgentState, kindOfProc, ownTrail, parseProtobuf, pbGet, prettyModel, pushMsg, stepLine, tailTrail, type AgentKind, type AgentState, type Msg, type Proc, type Todo, type TrailEntry } from "./parsers.ts";
import { AppConfig, debugOn, orElse, ProcessInspector, renderLog, type AppConfigShape, type ProcessInspectorShape } from "./platform.ts";
import { MediaService, type MediaServiceShape } from "./assets.ts";

export class JsonlTailer {
  private off = 0; private buf = "";
  constructor(public readonly path: string) {}
  read(fs: FileSystem.FileSystem): Effect.Effect<readonly any[]> {
    const self = this;
    return Effect.gen(function* () {
      const info = yield* orElse(fs.stat(self.path), null); if (!info) return [];
      const size = Number(ByteSize.toBigInt(info.size));
      if (size < self.off) { self.off = 0; self.buf = ""; }
      if (size === self.off) return [];
      self.buf += yield* orElse(fs.stream(self.path, { offset: ByteSize.bytes(self.off) }).pipe(Stream.decodeText(), Stream.mkString), "");
      self.off = size;
      const lines = self.buf.split("\n"), out: any[] = []; self.buf = lines.pop() || "";
      for (const l of lines) if (l.trim()) try { out.push(JSON.parse(l)); } catch {}
      return out;
    });
  }
}

export interface AgentSource { readonly name: string; readonly poll: Effect.Effect<AgentState>; readonly waitReady?: Effect.Effect<void>; readonly rewindTo?: (i: number) => void }
const makeFinder = (find: Effect.Effect<string | null>) => Effect.gen(function* () {
  const ref = yield* Ref.make<string | null>(null), h = yield* FiberHandle.make<void>(); let last = 0;
  return {
    get: Ref.get(ref), waitReady: find.pipe(Effect.flatMap((p) => Ref.set(ref, p)), Effect.ignore),
    maybeFind: (has: boolean, now: number) => !has || now - last > 5000 ? (last = now, FiberHandle.run(h, find.pipe(Effect.flatMap((p) => Ref.set(ref, p)), Effect.ignore), { onlyIfMissing: true }).pipe(Effect.asVoid)) : Effect.void,
  };
});
const collectByExt = (fs: FileSystem.FileSystem, path: Path.Path, root: string, ext: string, maxDepth: number) => Effect.gen(function* () {
  const files: { p: string; m: number }[] = [];
  const walk = (d: string, depth: number): Effect.Effect<void> => Effect.gen(function* () {
    for (const n of yield* orElse(fs.readDirectory(d), [] as string[])) {
      const full = path.join(d, n);
      if (depth < maxDepth) yield* walk(full, depth + 1);
      else if (n.endsWith(ext)) { const st = yield* orElse(fs.stat(full), null); if (st?.mtime._tag === "Some") files.push({ p: full, m: st.mtime.value.getTime() }); }
    }
  });
  yield* walk(root, 0);
  return files.sort((a, b) => b.m - a.m);
});

// ---- ClaudeSource ----
export const makeClaudeSource = (pid: number, everMine: Set<string>, deps: { fs: FileSystem.FileSystem; path: Path.Path; config: AppConfigShape; media: MediaServiceShape }): AgentSource => {
  const { fs, path, config, media } = deps;
  let file: JsonlTailer | null = null, sid = "", msgs: Msg[] = [], lastPrompt: number | null = null, steps = 0, turn: string[] = [], trail: TrailEntry[] = [], todos: Todo[] = [], model = "", effort = "", lastUuid = "";
  const reads = new Map<string, string>(), taskIds = new Map<string, number>(), snaps = new Map<string, [number, number]>();
  const mark = (e: any, now: number) => { lastPrompt = e.timestamp ? Date.parse(e.timestamp) : now; steps = 0; turn = []; trail = []; };
  return {
    name: "Claude",
    rewindTo: (i) => { if (i >= 0 && i < msgs.length) { msgs.length = i; turn = []; trail = []; } },
    poll: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis; let meta: any = {};
      try { meta = JSON.parse(yield* orElse(fs.readFileString(path.join(config.home, ".claude", "sessions", `${pid}.json`)), "{}")); } catch {}
      if (meta.sessionId && meta.sessionId !== sid) {
        sid = String(meta.sessionId); msgs = []; steps = 0; lastPrompt = null; todos = []; snaps.clear(); lastUuid = "";
        const projs = path.join(config.home, ".claude", "projects");
        let p = path.join(projs, String(meta.cwd || "").replace(/[^A-Za-z0-9]/g, "-"), `${sid}.jsonl`);
        if (!(yield* orElse(fs.exists(p), false))) for (const d of yield* orElse(fs.readDirectory(projs), [] as string[])) { const c = path.join(projs, d, `${sid}.jsonl`); if (yield* orElse(fs.exists(c), false)) { p = c; break; } }
        file = new JsonlTailer(p);
      }
      for (const e of file ? yield* file.read(fs) : []) {
        if (e.isSidechain) continue;
        const c = e.message?.content, at = e.timestamp ? Date.parse(e.timestamp) : undefined;
        if (lastUuid) { const l = msgs[msgs.length - 1]; snaps.set(lastUuid, [msgs.length, l?.parts?.length || 0]); }
        if (e.type === "user" && !e.isMeta && e.parentUuid && e.parentUuid !== lastUuid && (typeof c === "string" || (Array.isArray(c) && !c.some((x: any) => x.type === "tool_result")))) {
          const sn = snaps.get(e.parentUuid);
          if (sn && sn[0] < msgs.length) { if (debugOn(config)) renderLog(config, `cut ${msgs.length}->${sn[0]} parent=${e.parentUuid} last=${lastUuid} text=${String(typeof c === "string" ? c : JSON.stringify(c)).slice(0, 80)}`); msgs.length = sn[0]; const l = msgs[sn[0] - 1]; if (l?.role === "agent" && l.parts && l.parts.length > sn[1]) { l.parts.length = sn[1]; l.text = l.parts[sn[1] - 1] || ""; } turn = []; trail = []; }
        }
        if (e.uuid) lastUuid = e.uuid;
        if (e.type === "system" && e.subtype === "compact_boundary") { pushMsg(msgs, everMine, "event", e.compactMetadata?.trigger === "manual" ? "Conversation compacted" : "Conversation compacted automatically", at); continue; }
        if (e.type === "assistant") { if (e.message?.model && !/synthetic/.test(e.message.model)) model = e.message.model; if (e.effort) effort = e.effort; }
        if (e.isCompactSummary || e.isVisibleInTranscriptOnly) continue;
        if (e.type === "attachment" && e.attachment?.type === "queued_command" && e.attachment.origin?.kind === "human" && typeof e.attachment.prompt === "string") {
          const qt = e.attachment.prompt.trim(); if (qt && !qt.startsWith("<")) { pushMsg(msgs, everMine, "user", qt, e.attachment.timestamp ? Date.parse(e.attachment.timestamp) : at); turn = []; trail = []; }
          continue;
        }
        if (e.type === "user" && !e.isMeta) {
          if (typeof c === "string") { const cmd = c.match(/<command-name>([^<]+)<\/command-name>/); if (cmd || !c.startsWith("<")) { pushMsg(msgs, everMine, "user", cmd ? cmd[1] : c, at); mark(e, now); } }
          else if (Array.isArray(c)) {
            for (const x of c) {
              if (x.type === "tool_result" && taskIds.has(x.tool_use_id)) { const t = todos[taskIds.get(x.tool_use_id)!], m = (typeof x.content === "string" ? x.content : Array.isArray(x.content) ? x.content.map((y: any) => y.text || "").join(" ") : "").match(/#(\d+)/); if (t && m) t.id = m[1]; }
              if (x.type === "tool_result" && Array.isArray(x.content)) { const rp = reads.get(x.tool_use_id), img = x.content.find((y: any) => y.type === "image" && y.source?.data); if (rp && img && !media.hasRecovered(rp)) media.rememberRecovered(rp, yield* media.saveB64(img.source.data, img.source.media_type || "")); }
            }
            if (c.some((x: any) => x.type === "text")) {
              let t = c.filter((x: any) => x.type === "text").map((x: any) => x.text).join("\n");
              const pasted: string[] = []; for (const x of c.filter((y: any) => y.type === "image" && y.source?.data)) { const sv = yield* media.saveB64(x.source.data, x.source.media_type || ""); if (sv) pasted.push(sv); }
              if (pasted.length) { let k = 0; t = t.replace(/\[Image #\d+\]/g, (m) => k < pasted.length ? pasted[k++] + " " : m); if (k < pasted.length) t = pasted.slice(k).join(" ") + " " + t; }
              if (!t.startsWith("<")) { pushMsg(msgs, everMine, "user", t, at); mark(e, now); }
            }
          }
        } else if (e.type === "assistant" && Array.isArray(c)) {
          for (const x of c) {
            if (x.type === "text") { if (x.text?.trim()) trail.push({ k: "note", s: x.text.trim() }); const l = pushMsg(msgs, everMine, "agent", x.text, at); if (l) { l.steps = turn; l.trail = ownTrail(trail); } }
            else if (x.type === "thinking") { if (x.thinking?.trim()) trail.push({ k: "think", s: x.thinking.trim() }); }
            else if (x.type === "tool_use") {
              steps++; const ln = stepLine(x.name, x.input), a = x.input || {}; turn.push(ln); trail.push({ k: "step", s: ln });
              const l = msgs[msgs.length - 1]; if (l?.role === "agent" && !l.steps) l.steps = turn;
              if (x.name === "Read" && a.file_path) reads.set(x.id, a.file_path);
              if (x.name === "TodoWrite" && Array.isArray(a.todos)) todos = a.todos.map((t: any, k: number) => ({ id: String(t.id ?? k + 1), text: t.content || t.subject || "", active: t.activeForm, status: t.status || "pending" }));
              else if (x.name === "TaskCreate") { todos = [...todos, { id: String(todos.length + 1), text: a.subject || a.description || "", active: a.activeForm, status: "pending" }]; taskIds.set(x.id, todos.length - 1); }
              else if (x.name === "TaskUpdate") { const t = todos.find((y) => y.id === String(a.taskId)); if (t && a.status === "deleted") todos = todos.filter((y) => y !== t); else if (t) { todos = [...todos]; Object.assign(t, a.status ? { status: a.status } : {}, a.subject ? { text: a.subject } : {}, a.activeForm ? { active: a.activeForm } : {}); } }
              else if (x.name === "ExitPlanMode") { const plan = typeof a.plan === "string" && a.plan ? a.plan : a.planFilePath ? yield* orElse(fs.readFileString(String(a.planFilePath)), "") : ""; if (plan.trim()) { const l = pushMsg(msgs, everMine, "agent", plan, at); if (l) { l.steps = turn; l.trail = tailTrail(trail); } } }
            }
          }
        }
      }
      const st = String(meta.status || "");
      return { agent: "Claude", msgs: [...msgs], working: st === "busy", since: lastPrompt, steps, note: /wait|permission|input|approv/i.test(st) ? "Waiting for you · Esc to answer in the terminal" : "", trail: [...trail], todos: [...todos], model: prettyModel(model), effort };
    }),
  };
};

// ---- CodexSource ----
export const makeCodexSource = (pid: number, cwd: string, everMine: Set<string>, deps: { fs: FileSystem.FileSystem; path: Path.Path; config: AppConfigShape; proc: ProcessInspectorShape }): Effect.Effect<AgentSource, never, Scope.Scope> => Effect.gen(function* () {
  const { fs, path, config, proc } = deps;
  let file: JsonlTailer | null = null, msgs: Msg[] = [], working = false, since: number | null = null, steps = 0, turn: string[] = [], trail: TrailEntry[] = [];
  const finder = yield* makeFinder(Effect.gen(function* () {
    const open = yield* proc.openFiles(yield* proc.descendants(pid), /\.codex\/sessions\/.*rollout-.*\.jsonl$/); if (open.length) return open[0];
    const started = yield* proc.procStart(pid);
    for (const f of (yield* collectByExt(fs, path, path.join(config.home, ".codex", "sessions"), ".jsonl", 3)).slice(0, 20)) {
      if (f.m < started - 2000) continue;
      const head = yield* orElse(fs.stream(f.p, { bytesToRead: ByteSize.bytes(65536) }).pipe(Stream.decodeText(), Stream.mkString), "");
      try { if (JSON.parse(head.split("\n", 1)[0])?.payload?.cwd === cwd) return f.p; } catch {}
    }
    return null;
  }));
  return {
    name: "Codex", waitReady: finder.waitReady,
    poll: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis; yield* finder.maybeFind(!!file, now);
      const found = yield* finder.get; if (found && found !== file?.path) { file = new JsonlTailer(found); msgs = []; steps = 0; working = false; }
      for (const e of file ? yield* file.read(fs) : []) {
        const p = e.payload || {}, ts = e.timestamp ? Date.parse(e.timestamp) : now;
        if (e.type === "event_msg" && p.type === "task_started") { working = true; since = ts; steps = 0; }
        else if (e.type === "event_msg" && (p.type === "task_complete" || p.type === "turn_aborted")) working = false;
        else if (e.type === "response_item" && p.type === "message") {
          const t = (p.content || []).filter((x: any) => /text/.test(x.type)).map((x: any) => x.text).join("\n");
          if (p.role === "user" && !t.trimStart().startsWith("<") && !t.startsWith("# AGENTS.md")) { pushMsg(msgs, everMine, "user", t, ts); turn = []; trail = []; }
          else if (p.role === "assistant") { if (t.trim()) trail.push({ k: "note", s: t.trim() }); const l = pushMsg(msgs, everMine, "agent", t, ts); if (l) { l.steps = turn; l.trail = ownTrail(trail); } }
        } else if (e.type === "response_item" && p.type === "reasoning") { const t = (p.summary || []).map((x: any) => x.text || "").join("\n").trim(); if (t) trail.push({ k: "think", s: t }); }
        else if (e.type === "response_item" && /call$/.test(p.type || "")) {
          steps++; let a: any = p.arguments ?? p.input ?? {}; if (typeof a === "string") try { a = JSON.parse(a); } catch { a = { input: a }; }
          const ln = stepLine(p.name || "tool", a); turn.push(ln); trail.push({ k: "step", s: ln });
        }
      }
      return { agent: "Codex", msgs: [...msgs], working, since, steps, note: file ? "" : "looking for the Codex transcript…", trail: [...trail] };
    }),
  };
});

// ---- AgySource (@effect/sql-sqlite-bun + effect/protobuf) ----
const dec = new TextDecoder();
export const makeAgySource = (pid: number, everMine: Set<string>, deps: { fs: FileSystem.FileSystem; path: Path.Path; config: AppConfigShape; proc: ProcessInspectorShape; reactivity: Reactivity }): Effect.Effect<AgentSource, never, Scope.Scope> => Effect.gen(function* () {
  const { fs, path, config, proc, reactivity } = deps;
  let db: (SqliteClient.SqliteClient & SqlClient) | null = null, dbScope: Scope.Closeable | null = null, dbPath = "", sig = "", cached: AgentState | null = null;
  yield* Effect.addFinalizer(() => dbScope ? Scope.close(dbScope, Exit.void).pipe(Effect.ignore) : Effect.void);
  const finder = yield* makeFinder(Effect.gen(function* () {
    const open = yield* proc.openFiles(yield* proc.descendants(pid), /antigravity-cli\/conversations\/[^/]+\.db$/); if (open.length) return open[0];
    const dbs = yield* collectByExt(fs, path, path.join(config.home, ".gemini", "antigravity-cli", "conversations"), ".db", 0);
    return dbs[0] && dbs[0].m >= (yield* proc.procStart(pid)) - 2000 ? dbs[0].p : null;
  }));
  return {
    name: "Antigravity", waitReady: finder.waitReady,
    poll: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis; yield* finder.maybeFind(!!db, now);
      const found = yield* finder.get;
      if (found && found !== dbPath) {
        if (dbScope) { yield* Scope.close(dbScope, Exit.void).pipe(Effect.ignore); dbScope = null; db = null; }
        const sc = yield* Scope.make();
        const client = yield* SqliteClient.make({ filename: found, readwrite: true }).pipe(Effect.provideService(Scope.Scope, sc), Effect.provideService(Reactivity, reactivity), Effect.catch(() => Scope.close(sc, Exit.void).pipe(Effect.ignore, Effect.as(null))));
        if (client) { dbScope = sc; db = client; dbPath = found; sig = ""; cached = null; }
      }
      if (db) {
        const r = (yield* orElse(db<{ n: number; m: number | null; l: string | null }>`select count(*) as n, max(idx) as m, (select status || ':' || length(step_payload) from steps order by idx desc limit 1) as l from steps`, []))[0];
        const nextSig = r ? `${dbPath}|${r.n}|${r.m}|${r.l}` : ""; if (nextSig && nextSig === sig && cached) return cached; sig = nextSig;
      }
      const msgs: Msg[] = []; let working = false, since: number | null = null, steps = 0, turn: string[] = [], trail: TrailEntry[] = [];
      if (db) {
        const rows = yield* orElse(db<{ idx: number; step_type: number; status: number; step_payload: Uint8Array | null }>`select idx, step_type, status, step_payload from steps order by idx`, []);
        for (const r of rows) {
          const b = r.step_payload ? new Uint8Array(r.step_payload) : new Uint8Array(), secs = pbGet(b, 5, 1, 1), at = typeof secs === "number" ? secs * 1000 : undefined;
          if (r.step_type === 14) { const t = pbGet(b, 19, 2); if (t instanceof Uint8Array) pushMsg(msgs, everMine, "user", dec.decode(t), at); since = typeof secs === "number" ? secs * 1000 : now; steps = 0; turn = []; trail = []; }
          else if (r.step_type === 15) {
            const body = pbGet(b, 20), f = parseProtobuf(body instanceof Uint8Array ? body : new Uint8Array()), th = f.get(3)?.[0], t = f.get(1)?.[0];
            if (th instanceof Uint8Array && th.length) trail.push({ k: "think", s: dec.decode(th).trim() });
            const ni = trail.length;
            if (t instanceof Uint8Array && t.length) trail.push({ k: "note", s: dec.decode(t).trim() });
            for (const c of f.get(7) || []) if (c instanceof Uint8Array) { const cf = parseProtobuf(c), n = cf.get(2)?.[0], a = cf.get(3)?.[0]; let args: Record<string, any> = {}; try { if (a instanceof Uint8Array) args = JSON.parse(dec.decode(a)); } catch {} const ln = stepLine(n instanceof Uint8Array ? dec.decode(n) : "tool", args); turn.push(ln); trail.push({ k: "step", s: ln }); steps++; }
            const l = t instanceof Uint8Array ? pushMsg(msgs, everMine, "agent", dec.decode(t), at) : null;
            if (l) { l.steps = turn; l.trail = ownTrail(trail.slice(0, ni + 1)); }
          }
        }
        const last = rows[rows.length - 1];
        if (last) { const body = pbGet(last.step_payload ? new Uint8Array(last.step_payload) : new Uint8Array(), 20); working = !(last.step_type === 15 && !parseProtobuf(body instanceof Uint8Array ? body : new Uint8Array()).get(7)?.length && last.status === 3); }
      }
      return (cached = { agent: "Antigravity", msgs, working, since, steps, note: db ? "" : "looking for the Antigravity conversation…", trail });
    }),
  };
});

// ---- AgentSourceManager ----
const makeAgentSourceManager = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem, path = yield* Path.Path, config = yield* AppConfig, media = yield* MediaService, proc = yield* ProcessInspector, reactivity = yield* Reactivity;
  const everMine = new Set<string>(); let source: AgentSource | null = null, scope: Scope.Closeable | null = null, pid = 0, kind: AgentKind | null = null;
  const close = Effect.gen(function* () { if (scope) { yield* Scope.close(scope, Exit.void).pipe(Effect.ignore); scope = null; } source = null; pid = 0; kind = null; });
  yield* Effect.addFinalizer(() => close);
  return {
    everMine: everMine as ReadonlySet<string>, hasSource: () => source !== null, currentKind: () => kind,
    rewindTo: (i: number) => source?.rewindTo?.(i), waitReady: Effect.suspend(() => source?.waitReady ?? Effect.void),
    poll: Effect.suspend(() => source ? source.poll.pipe(Effect.catch((e: any) => Effect.succeed({ ...emptyAgentState, agent: source?.name ?? "agent", note: String(e?.message || e).slice(0, 80) }))) : Effect.succeed(null)),
    applyProc: (p: Proc | null) => Effect.gen(function* () {
      if (!p) { yield* close; return { note: "can't read the agent pane", resetState: false }; }
      const k = kindOfProc(p);
      if (!k) { yield* close; return { note: `no Claude, Codex or Antigravity running here (found ${p.argv0 || p.name})`, resetState: true }; }
      if (p.pid === pid && source) return { note: null as string | null, resetState: false };
      yield* close; scope = yield* Scope.make(); pid = p.pid; kind = k;
      source = k === "claude" ? makeClaudeSource(p.pid, everMine, { fs, path, config, media })
        : yield* (k === "codex" ? makeCodexSource(p.pid, p.cwd, everMine, { fs, path, config, proc }) : makeAgySource(p.pid, everMine, { fs, path, config, proc, reactivity })).pipe(Effect.provideService(Scope.Scope, scope));
      return { note: null as string | null, resetState: false };
    }),
  };
});
export class AgentSourceManager extends Context.Service<AgentSourceManager, Effect.Success<typeof makeAgentSourceManager>>()("rex-chat/AgentSourceManager") {}
export const AgentSourceManagerLive = Layer.effect(AgentSourceManager, makeAgentSourceManager);
