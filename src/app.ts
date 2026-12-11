import { ByteSize, Clock, Deferred, Duration, Effect, FiberHandle, FileSystem, Layer, Option, Queue, Ref, Schedule, Scope, Stream } from "effect";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import { Reactivity } from "effect/reactivity";
import { BunServices } from "@effect/platform-bun";
import {
  agentDraft, agyError, codexError, csiKey, csiName, E, emptyAgentState, emptyFoot, ESC_RE, expandHome, IMAGE_EXT,
  parseArrowMenu, parsePrompt, parseRewind, parseTerminalInput, PATH_RE, plainMarkdownContext, plainText, prose,
  readAgyFoot, readFoot, readSuggestion, short, splitAttachments, stripPath, TermEvent, VIDEO_EXT, type Img,
} from "./parsers.ts";
import { AppConfig, AppConfigLive, ClipboardService, ClipboardServiceLive, CommandsCatalog, CommandsCatalogLive, debugOn, orElse, PrefsStore, PrefsStoreLive, ProcessInspectorLive, renderLog, RexClient, RexClientLive } from "./platform.ts";
import { makeUpdater } from "./updates.ts";
import { clickAt, editKey, insertText, lineMove, newEditor, pasteText, type EditEffect } from "./editor.ts";
import { CLEAR_ALL_IMAGES, FaviconService, FaviconServiceLive, GraphicsCanvas, GraphicsCanvasLive, MediaService, MediaServiceLive } from "./assets.ts";
import { AgentSourceManager, AgentSourceManagerLive } from "./sources.ts";
import { DARK, makeRenderer, modeLabel, slashMatchesOf, TAIL_INITIAL, type AppModel } from "./render.ts";

const TERM_INIT = E + "?1049h" + E + "2J" + E + "?1002h" + E + "?1006h" + E + "?1004h" + E + "?2004h" + E + ">1u\x1b]11;?\x07" + E + "16t";
const TERM_RESTORE = CLEAR_ALL_IMAGES + E + "<u" + E + "?2004l" + E + "?1004l" + E + "?1002l" + E + "?1000l" + E + "?1006l" + E + "?1049l" + E + "?25h";
const termEvents: Stream.Stream<TermEvent> = Stream.callback((q) => Effect.gen(function* () {
  const onData = (b: Buffer) => parseTerminalInput(b.toString("utf8")).forEach((ev) => Queue.offerUnsafe(q, ev));
  const onResize = () => Queue.offerUnsafe(q, TermEvent.Resize({ cols: process.stdout.columns || 80, rows: process.stdout.rows || 24 }));
  process.stdin.on("data", onData); process.stdout.on("resize", onResize); process.stdin.resume();
  yield* Effect.addFinalizer(() => Effect.sync(() => { process.stdin.off("data", onData); process.stdout.off("resize", onResize); process.stdin.pause(); }));
}));
export const initModel = (target: string, now: number): AppModel => ({
  target, agent: { ...emptyAgentState }, pending: [], attached: [], input: "", scroll: 0, flash: "", flashUntil: 0, tick: 0, idleSince: 0, lastInputAt: now,
  focused: true, wasWorking: false, termIsLight: false, agentTitle: "", agyModel: "", agentError: "", suggestion: "", foot: { ...emptyFoot }, prompt: null,
  promptHold: 0, cycling: false, tasksOpen: null, preview: null, search: { active: false, q: "", idx: 0, count: 0, jump: false }, menuSel: 0, histAt: -1,
  histText: "", rewindPick: "", sel: null, drag: null, lastClick: { at: 0, x: 0, y: 0 }, wheelAt: 0, wheelSwallow: false, draftReturned: false,
  tailN: TAIL_INITIAL, fullRepaint: true, screenCells: [], hits: [], stackHits: [], lastPhotos: [], rowMsg: new Map(), rowActs: [], threadRows: [0, 0],
  expandedSteps: new Set(), stackFront: new Map(), chips: new Map(), links: new Map(),
  ed: newEditor(), fieldMap: null, fieldDrag: false, updateNote: "",
});

// Text left in the chat field goes back to the agent's input when the view ends, however it ends.
export const returnDraftTo = (rex: { run: (args: readonly string[]) => Effect.Effect<boolean> }, target: string, m: { input: string; draftReturned: boolean }) => Effect.gen(function* () {
  if (m.draftReturned || !m.input.trim()) return;
  m.draftReturned = true;
  yield* rex.run(["send-key", "-b", target, "ctrl+u"]);
  yield* rex.run(["send", "-b", target, "--", "\x1b[200~" + m.input + "\x1b[201~"]);
});

export const runViewSession = (target: string) => Effect.scoped(Effect.gen(function* () {
  const cfg = yield* AppConfig, fs = yield* FileSystem.FileSystem, rex = yield* RexClient, prefs = yield* PrefsStore;
  const media = yield* MediaService, favs = yield* FaviconService, clip = yield* ClipboardService, catalog = yield* CommandsCatalog;
  const sources = yield* AgentSourceManager, canvas = yield* GraphicsCanvas, scope = yield* Scope.Scope;
  const m = initModel(target, yield* Clock.currentTimeMillis);
  const dirtyQ = yield* Queue.sliding<void>(1), wakeCapQ = yield* Queue.sliding<void>(1), shutdown = yield* Deferred.make<void>(), crashesRef = yield* Ref.make(0);
  const histH = yield* FiberHandle.make<void>(), modeH = yield* FiberHandle.make<void>(), photoH = yield* FiberHandle.make<void>();
  const requestShutdown = Deferred.succeed(shutdown, undefined).pipe(Effect.asVoid);
  const drawSoon = (full = false) => { if (full) m.fullRepaint = true; Queue.offerUnsafe(dirtyQ, undefined); };
  const setFlash = (text: string, ms = 2500) => Clock.currentTimeMillis.pipe(Effect.map((t) => { m.flash = text; m.flashUntil = t + ms; drawSoon(); }));
  const isBusy = Clock.currentTimeMillis.pipe(Effect.map((t) => m.agent.working || !!m.prompt || m.cycling || t - m.lastInputAt < 10000));
  const renderer = yield* makeRenderer(m, crashesRef, requestShutdown);
  // A throw in a raw callback (stdin, a timer, a watcher, a promise) would end the view with nothing
  // logged; log it like any other fault and carry on with a fresh frame.
  const onFault = (err: unknown) => { Effect.runFork(renderer.survive(err)); drawSoon(true); };
  yield* Effect.acquireRelease(
    Effect.sync(() => { process.on("uncaughtException", onFault); process.on("unhandledRejection", onFault); }),
    () => Effect.sync(() => { process.off("uncaughtException", onFault); process.off("unhandledRejection", onFault); }),
  );
  const updater = makeUpdater(cfg.home, !!cfg.testMode, { note: (s) => { if (s !== m.updateNote) { m.updateNote = s; drawSoon(true); } }, flash: (s, ms) => setFlash(s, ms).pipe(Effect.andThen(Effect.sync(() => drawSoon(true)))) });

  const returnDraft = returnDraftTo(rex, target, m);
  yield* Effect.acquireRelease(
    // Once the pane is closed the terminal is gone and writes to it fail; that must not end the
    // process before the draft has gone back.
    Effect.sync(() => { process.stdout.on("error", () => {}); renderer.write(TERM_INIT); process.stdin.setRawMode?.(true); }),
    () => returnDraft.pipe(Effect.ignore, Effect.ensuring(Effect.sync(() => { process.stdin.setRawMode?.(false); renderer.write(TERM_RESTORE); }))),
  );

  const isFile = (p: string) => orElse(fs.stat(expandHome(stripPath(p), cfg.home)).pipe(Effect.map((i) => i.type === "File")), false);
  const addAttach = (raw: string) => Effect.gen(function* () {
    const orig = expandHome(stripPath(raw), cfg.home), name = orig.split("/").pop() || orig, kept = yield* media.keepCopy(orig), info = yield* orElse(fs.stat(kept), null);
    m.attached.push({ kind: IMAGE_EXT.test(name) ? "image" : VIDEO_EXT.test(name) ? "video" : "file", name, bytes: info ? Number(ByteSize.toBigInt(info.size)) : undefined, path: kept });
  });
  const absorbPaths = Effect.gen(function* () {
    if (!/[~/]/.test(m.input)) return; let next = m.input, chg = false;
    for (const mt of [...m.input.matchAll(PATH_RE)]) if (yield* isFile(mt[0])) { yield* addAttach(mt[0]); next = next.replace(mt[0], ""); chg = true; }
    if (chg) m.input = next.replace(/[ \t]{2,}/g, " ").replace(/^ +/, "");
  });
  const takePaste = (raw: string) => Effect.gen(function* () {
    const norm = raw.replace(/\r\n?/g, "\n"); if (yield* isFile(norm.trim())) return yield* addAttach(norm.trim());
    const out: string[] = [];
    for (const ln of norm.split("\n")) {
      if (!/[~/]/.test(ln)) { out.push(ln); continue; }
      let rest = ""; for (const tok of ln.split(/(?<!\\) +/)) if (tok && (yield* isFile(tok))) yield* addAttach(tok); else rest += (rest ? " " : "") + tok;
      for (const mt of [...rest.matchAll(PATH_RE)]) if (yield* isFile(mt[0])) { yield* addAttach(mt[0]); rest = rest.replace(mt[0], " "); }
      out.push(rest.replace(/ {2,}/g, " "));
    }
    const text = out.join("\n").replace(/^\n+|\n+$/g, ""); if (text.trim()) pasteText(m, text);
  });
  const takeDraft = Effect.gen(function* () {
    if (cfg.testMode) return; const d = agentDraft(yield* rex.capture(target, true)); if (!d.text || m.input) return;
    m.input = d.text; m.pending = m.pending.filter((p) => p.text.trim() !== d.text.trim()); drawSoon(true);
    const keys: string[][] = []; for (let k = 0; k < d.lines; k++) { keys.push(["send-key", "-b", target, "ctrl+u"]); if (k < d.lines - 1) keys.push(["send-key", "-b", target, "backspace"]); }
    yield* rex.enqueueSeq(keys);
  });
  const quit = Effect.gen(function* () { yield* returnDraft; if (!(yield* rex.run(["do", "chat_mode_exit", "-s", target, "--args", JSON.stringify({ agent: target })]))) yield* rex.run(["focus", target]); yield* requestShutdown; });
  const forwardKey = (name: string) => !name ? Effect.void : Effect.sync(() => { if (debugOn(cfg)) renderLog(cfg, `forward ${name}`); }).pipe(Effect.andThen(Effect.forkIn(rex.seq([["send-key", "-b", target, name]]).pipe(Effect.andThen(Effect.sleep(Duration.millis(150))), Effect.andThen(Queue.offer(wakeCapQ, undefined)), Effect.ignore), scope)), Effect.asVoid);
  const stopAgent = Effect.gen(function* () {
    yield* rex.enqueueSeq([["send-key", "-b", target, "escape"], 300, ["send-key", "-b", target, "ctrl+u"]]);
    const mine = [...m.agent.msgs].reverse().find((x) => x.role === "user");
    if (!m.input && mine && m.agent.since && (mine.at ?? 0) >= m.agent.since - 2000) m.input = splitAttachments(mine.text, cfg.home).text;
    yield* setFlash("Stopped", 2000);
  });
  const cycleMode = (want = "") => {
    const agy = m.agent.agent === "Antigravity"; if (m.agent.agent !== "Claude" && !agy) return forwardKey("shift+tab");
    if (m.cycling || cfg.testMode) return Effect.void;
    return FiberHandle.run(modeH, Effect.ensuring(Effect.gen(function* () {
      m.cycling = true;
      for (let k = 0; k < 6; k++) {
        if (!(yield* rex.seq([["send-key", "-b", target, "shift+tab"]]))) break;
        yield* Effect.sleep(Duration.millis(300)); const sc = plainText(yield* rex.capture(target));
        if (agy) { const r = readAgyFoot(sc); if (r.model) m.agyModel = r.model; if (r.foot.mode) m.foot = { ...m.foot, mode: r.foot.mode, extras: r.foot.extras }; }
        else { const f = readFoot(sc); if (f.mode) m.foot = { ...m.foot, mode: f.mode, extras: f.extras }; }
        if (m.prompt || !want || m.foot.mode.startsWith(want)) break;
      }
    }), Effect.gen(function* () { m.cycling = false; if (!m.prompt) yield* setFlash(m.foot.mode ? `Mode: ${agy ? m.foot.mode : modeLabel(m.foot.mode).replace(/^\S+ /, "")}` : "Mode changed", 2500); drawSoon(true); })), { onlyIfMissing: true }).pipe(Effect.asVoid);
  };
  const choosePrompt = (k: number) => Effect.gen(function* () {
    const pr = m.prompt; if (!pr || k < 0 || k >= pr.options.length) return; const o = pr.options[k];
    if (pr.kind === "rewind") m.rewindPick = o.label === "(current)" ? "" : o.label;
    else if (m.rewindPick && /^Restore.*conversation/.test(o.label)) {
      const q = m.rewindPick.replace(/…$/, "").trim().slice(0, 40), i = m.agent.msgs.map((x) => x.role === "user" && x.text.replace(/\s+/g, " ").trim().startsWith(q)).lastIndexOf(true);
      if (i >= 0 && sources.currentKind() === "claude") sources.rewindTo(i);
      m.rewindPick = ""; yield* Effect.forkIn(Effect.sleep(Duration.millis(900)).pipe(Effect.andThen(takeDraft), Effect.ignore), scope);
    } else if (m.rewindPick && /Never mind|Summarize|^Restore code$/.test(o.label)) m.rewindPick = "";
    const d = k - pr.cur; yield* rex.enqueueSeq([...Array(Math.abs(d)).fill(d > 0 ? "down" : "up"), "enter"].map((key) => ["send-key", "-b", target, key]));
    m.prompt = null; m.promptHold = (yield* Clock.currentTimeMillis) + 1200; yield* setFlash(`Chose: ${short(o.label, 50)}`, 2000); drawSoon(true);
  });
  const send = (text: string, submit = "enter") => Effect.gen(function* () {
    if (!text.trim() && !m.attached.length) return; const t = text.trim();
    if (!m.attached.length) {
      let mt: RegExpMatchArray | null;
      if (/^\/(code|terminal|exit-chat)$/.test(t)) return yield* quit;
      if ((mt = t.match(/^\/(light|dark|auto)$/))) { yield* prefs.setTheme(mt[1] as any); yield* setFlash(`Appearance: ${mt[1]}`); drawSoon(true); return; }
      if ((mt = t.match(/^\/thinking(?:\s+(on|off))?$/))) { const nx = mt[1] ? mt[1] === "on" : !(yield* prefs.get).showThinking; yield* prefs.setThinking(nx); yield* setFlash(nx ? "Thinking shown · /thinking or Ctrl+T hides it" : "Thinking hidden"); drawSoon(true); return; }
      if ((mt = t.match(/^\/mode(?:\s+(\S+))?$/))) return yield* cycleMode((mt[1] || "").toLowerCase());
      if ((mt = t.match(/^\/update(?:\s+(on|off))?$/))) return yield* (mt[1] ? updater.setAuto(mt[1] === "on") : Effect.forkIn(updater.check(true), scope).pipe(Effect.asVoid));
      if (t === "/welcome") { yield* prefs.setWelcomed(!(yield* prefs.get).welcomed); drawSoon(true); return; }
      if (t === "/tasks") { m.tasksOpen = !(m.tasksOpen ?? (process.stdout.columns || 80) >= 70); drawSoon(); return; }
      if ((mt = t.match(/^\/(plain|imessage)$/))) { yield* prefs.setStyle(mt[1] as any); yield* renderer.clearForStyle; yield* setFlash(mt[1] === "plain" ? "Plain look" : "iMessage look"); return; }
    }
    if (!(yield* prefs.get).welcomed) yield* prefs.setWelcomed(true);
    let full = [...m.attached.map((f) => (f.path || "").replace(/ /g, "\\ ")).filter(Boolean), t].filter(Boolean).join(" ");
    if (full.includes("\n")) full = "\x1b[200~" + full + "\x1b[201~";
    m.attached = []; m.scroll = 0; const item = { text: full.replace(/\x1b\[20[01]~/g, ""), at: yield* Clock.currentTimeMillis };
    if (full.trim() !== "/rewind") m.pending.push(item);
    yield* Effect.forkIn(rex.seq([["send-key", "-b", target, "ctrl+u"], ["send", "-b", target, "--", full], 350, ["send-key", "-b", target, submit]]).pipe(
      Effect.flatMap((ok) => ok ? Effect.void : (m.pending = m.pending.filter((x) => x !== item), !m.input && (m.input = text), setFlash("Couldn't send to the agent pane", 4000).pipe(Effect.tap(() => Effect.sync(() => drawSoon(true)))))),
      Effect.ignore,
    ), scope);
  });
  const copyFlash = (s: string) => !s ? Effect.void : clip.copy(s, renderer.write).pipe(Effect.flatMap((msg) => msg ? setFlash(msg, 1800) : Effect.void));
  const openUrl = (u: string) => rex.enqueueSeq([["open", u]]).pipe(Effect.andThen(setFlash(`Opening ${short(u, 50)}`, 2000)));
  const openPhotos = (imgs: readonly Img[]) => FiberHandle.run(photoH, Effect.gen(function* () {
    const files: string[] = []; for (const im of imgs) if (yield* orElse(fs.exists(im.src), false)) files.push(im.src); else if (yield* orElse(fs.exists(im.png), false)) files.push(im.png);
    if (!files.length) return; yield* setFlash("Opening photo…", 3000);
    if (!(yield* rex.open(files[0]))) { m.preview = { imgs, idx: 0 }; m.flash = ""; drawSoon(true); }
  }).pipe(Effect.ignore)).pipe(Effect.asVoid);

  // An editing key's copy and paste; everything else it did is already in the field.
  const applyEdit = (r: EditEffect) => Effect.gen(function* () {
    if (r.copy) yield* copyFlash(r.copy);
    if (r.paste) { const t = yield* clip.paste; if (t) { yield* takePaste(t); yield* absorbPaths; } }
  });
  // Keys the field doesn't edit with go to the agent, as before.
  const editOrForward = (name: string) => Effect.gen(function* () {
    const r = m.search.active || m.preview ? null : editKey(m, name);
    if (r) return yield* applyEdit(r);
    yield* forwardKey(name);
  });
  const resetSearch = (active = false) => { m.search = { active, q: "", idx: 0, count: 0, jump: false }; };
  const handleEvent = (ev: TermEvent): Effect.Effect<void> => Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis; m.lastInputAt = now;
    switch (ev._tag) {
      case "Escape": if (m.preview) m.preview = null; else if (m.search.active) resetSearch(); else if (/^\/\S*$/.test(m.input)) m.input = ""; else yield* quit; return;
      case "ForwardKey": return yield* editOrForward(ev.name);
      case "SubmitKey": if (m.input.trim()) { const t = m.input; m.input = ""; yield* send(t, ev.name); } else yield* forwardKey(ev.name); return;
      case "Paste": yield* takePaste(ev.text); yield* absorbPaths; return;
      case "OscBg": m.termIsLight = ev.isLight; m.fullRepaint = true; return;
      case "CellSize": if (canvas.setCellSize(ev.width, ev.height)) m.fullRepaint = true; return;
      case "Focus": m.focused = ev.focused; return;
      case "Resize": m.fullRepaint = true; renderer.write(E + "16t"); return;
      case "Newline": if (!m.preview) insertText(m, "\n"); return;
      case "Csi": {
        const k = ev.seq, menu = slashMatchesOf(m, catalog.getCached(m.agent.agent)), pg = Math.max(1, (process.stdout.rows || 24) - 8);
        if (k === "\x1b[Z" && !m.preview) return yield* cycleMode();
        if (m.preview) { if (k === "\x1b[D" || k === "\x1b[C") m.preview = { ...m.preview, idx: (m.preview.idx + (k === "\x1b[C" ? 1 : m.preview.imgs.length - 1)) % m.preview.imgs.length }; return; }
        if ((k === "\x1b[A" || k === "\x1b[B") && menu.length) { m.menuSel = (m.menuSel + (k === "\x1b[A" ? menu.length - 1 : 1)) % menu.length; return; }
        // Up and Down move between the lines of a message of several lines; arrows, Home, End and
        // Delete, with or without Shift, Option or Cmd, edit the field.
        if (!m.search.active && (k === "\x1b[A" || k === "\x1b[B") && m.input.includes("\n") && lineMove(m, k === "\x1b[A" ? -1 : 1, false)) return;
        if (!m.search.active) { const r = editKey(m, csiName(k)); if (r) return yield* applyEdit(r); }
        if (k === "\x1b[5~" || k === "\x1b[6~") { m.scroll = Math.max(0, m.scroll + (k === "\x1b[5~" ? pg : -pg)); return; }
        if ((k === "\x1b[A" || k === "\x1b[B") && !m.search.active) {
          const up = k === "\x1b[A", mine = m.agent.msgs.filter((x) => x.role === "user").map((x) => splitAttachments(x.text, cfg.home).text.trim()).filter(Boolean);
          if (!m.input || (m.histAt < 0 && up && m.input === m.histText)) {
            if (!up) { m.scroll = Math.max(0, m.scroll - 1); return; }
            if (!m.input) { m.histAt = -1; yield* FiberHandle.run(histH, rex.seq([["send-key", "-b", target, "up"]]).pipe(Effect.andThen(Effect.gen(function* () { for (const ms of [150, 300, 500, 800]) { yield* Effect.sleep(Duration.millis(ms)); yield* takeDraft; if (m.input) break; } m.histText = m.input; })), Effect.ignore)); return; }
          }
          if (m.input !== m.histText && m.histAt < 0) { m.scroll = Math.max(0, m.scroll + (up ? 1 : -1)); return; }
          const cur = m.histAt < 0 ? mine.lastIndexOf(m.input) : m.histAt, i = up ? Math.max(0, (cur < 0 ? mine.length : cur) - 1) : (cur < 0 ? mine.length : cur) + 1;
          if (i >= mine.length) { m.histAt = -1; m.input = m.histText = ""; } else { m.histAt = i; m.input = m.histText = mine[i]; }
          return;
        }
        if (k === "\x1b[A" || k === "\x1b[B") { m.scroll = Math.max(0, m.scroll + (k === "\x1b[A" ? 1 : -1)); return; }
        const fk = csiKey(k); if (fk && !m.search.active) yield* forwardKey(fk); return;
      }
      case "Mouse": {
        let { button: b, x, y, press } = ev;
        if (!m.preview && (b === 0 || b === 32)) {
          const field = (extend: boolean) => { const f = m.fieldMap; return !!f && y >= f.top && clickAt(m, f.lines, y - f.top, x - f.col, extend); };
          if (b === 0 && press && field(false)) { m.fieldDrag = true; return; }
          if (m.fieldDrag) { if (b === 32) { const a = m.ed.anchor ?? m.ed.cur; if (field(false)) m.ed.anchor = a === m.ed.cur ? null : a; } else m.fieldDrag = false; return; }
          if (b === 0 && press) { m.drag = { x, y, moved: false }; if (m.sel) { m.sel = null; m.fullRepaint = true; } return; }
          if (b === 32 && m.drag) { m.drag = { ...m.drag, moved: m.drag.moved || Math.abs(x - m.drag.x) >= 2 || y !== m.drag.y }; if (m.drag.moved) m.sel = { ax: m.drag.x, ay: m.drag.y, bx: x, by: y }; return; }
          if (b === 0 && !press) { const d = m.drag; m.drag = null; if (d?.moved && m.sel) return yield* copyFlash(renderer.selText(m.sel)); const dbl = now - m.lastClick.at < 450 && Math.abs(x - m.lastClick.x) <= 2 && y === m.lastClick.y; m.lastClick = { at: now, x, y }; if (dbl && m.rowMsg.has(y)) return yield* copyFlash(m.rowMsg.get(y)!.trim()); press = true; }
        }
        if (!press) return;
        const W = process.stdout.columns || 80, burst = () => { const f = now - m.wheelAt > 400; m.wheelAt = now; if (f) m.wheelSwallow = false; return f; };
        if (b >= 64 && b <= 67) {
          const fwd = b === 65 || b === 67;
          if (m.preview) { if (!burst()) return; const n = m.preview.imgs.length; if ((b === 64 || b === 65) && ((!fwd && (m.preview.idx === 0 || n === 1)) || n === 1)) { m.preview = null; m.wheelSwallow = true; } else if (n > 1) m.preview = { ...m.preview, idx: (m.preview.idx + (fwd ? 1 : n - 1)) % n }; return; }
          if (m.wheelSwallow && !burst()) return;
          const st = m.stackHits.find((h) => y >= h.r0 && y <= h.r1 && x >= h.c0 && x <= h.c1);
          if (st && (b === 66 || b === 67)) m.stackFront.set(st.key, ((m.stackFront.get(st.key) ?? 0) + (fwd ? 1 : st.imgs.length - 1)) % st.imgs.length);
          else if (b === 64 || b === 65) m.scroll = Math.max(0, m.scroll + (b === 64 ? 3 : -3));
          return;
        }
        if (b !== 0) return;
        if (m.preview) { const Hh = process.stdout.getWindowSize?.()?.[1] || process.stdout.rows || 24; if ((y <= 2 && x <= Math.max(16, W / 3)) || y >= Hh - 3 || m.preview.imgs.length <= 1 || (x >= W / 3 && x <= (W * 2) / 3)) m.preview = null; else m.preview = { ...m.preview, idx: (m.preview.idx + (x > (W * 2) / 3 ? 1 : m.preview.imgs.length - 1)) % m.preview.imgs.length }; return; }
        if (y === 1 && x <= 14) return yield* quit;
        const act = m.rowActs.find((a) => a.row === y && x >= a.c0 && x <= a.c1); if (act) { act.run(); m.fullRepaint = true; return; }
        const cells = m.screenCells[y - 1];
        if (cells) {
          const row = cells.map((c) => c || "\u0001").join(""), at = (i: number, len: number) => x - 1 >= i && x - 1 < i + len;
          for (const [label, content] of m.chips) { const i = row.indexOf(label); if (i >= 0 && at(i, label.length)) return yield* copyFlash(content); }
          for (const mt of row.matchAll(/https?:\/\/[^\s\u0001)\]>"']+/g)) if (at(mt.index!, mt[0].length)) return yield* openUrl(mt[0].replace(/[.,;:]+$/, ""));
          for (const [text, u] of m.links) for (let i = row.indexOf(text); i >= 0; i = row.indexOf(text, i + 1)) if (at(i, text.length)) return yield* openUrl(u);
        }
        const hit = m.hits.find((h) => y >= h.r0 && y <= h.r1 && x >= h.c0 && x <= h.c1); if (hit) yield* openPhotos(hit.imgs); return;
      }
      case "Key": {
        const ch = ev.ch;
        if (m.preview) { if (ch === "\r" || ch === "q" || ch === " ") m.preview = null; return; }
        if (ch === "\x0f") { if (m.lastPhotos.length) m.preview = { imgs: m.lastPhotos, idx: 0 }; return; }
        if (ch === "\x06") return resetSearch(!m.search.active);
        if (ch === "\x14") { const nx = !(yield* prefs.get).showThinking; yield* prefs.setThinking(nx); yield* setFlash(nx ? "Thinking shown · /thinking or Ctrl+T hides it" : "Thinking hidden"); m.fullRepaint = true; return; }
        if (m.search.active) { if (ch === "\r") m.search = { ...m.search, idx: m.search.idx + 1, jump: true }; else if (ch === "\x7f" || ch === "\b") m.search = { ...m.search, q: [...m.search.q].slice(0, -1).join(""), idx: 0, jump: true }; else if (ch === "\x03") resetSearch(); else if (ch >= " ") m.search = { ...m.search, q: m.search.q + ch, idx: 0, jump: true }; return; }
        if (m.prompt && !m.input && /^[1-9]$/.test(ch) && +ch <= m.prompt.options.length) return yield* choosePrompt(+ch - 1);
        const menu = slashMatchesOf(m, catalog.getCached(m.agent.agent));
        if (ch === "\t") { if (menu.length) { m.input = menu[m.menuSel].name + " "; m.menuSel = 0; } else if (!m.input && m.suggestion && !m.agent.working) m.input = m.suggestion; return; }
        if (ch === "\x03") { if (m.input) m.input = ""; else if (m.agent.working) yield* stopAgent; else yield* setFlash("Nothing to stop · Esc leaves chat mode", 2000); return; }
        if (ch === "\r") { if (menu.length && !menu.some((c) => c.name === m.input)) m.input = menu[m.menuSel].name; m.menuSel = 0; yield* absorbPaths; const t = m.input; m.input = ""; return yield* send(t); }
        if (ch === "\x7f" || ch === "\b") { if (m.input) editKey(m, "backspace"); else m.attached.pop(); return; }
        if (ch === "\x1f") { editKey(m, "super+z"); return; } // Ctrl+_ (Ctrl+/), the shell's undo
        // A typed path is taken once a space ends it; taken on its last letter, the space would be left
        // in the field (hiding its hint), and a longer name ("a.png.bak") would lose its tail.
        if (ch >= " ") { insertText(m, ch, ch === " " ? "space" : "type"); if (ch === " ") yield* absorbPaths; if (m.input.startsWith("/") && !catalog.getCached(m.agent.agent)) yield* Effect.forkIn(catalog.load(m.agent.agent, target).pipe(Effect.tap(() => Effect.sync(() => drawSoon())), Effect.ignore), scope); return; }
        if (ch < " " && ch !== "\t") yield* editOrForward("ctrl+" + String.fromCharCode(ch.charCodeAt(0) + 96));
      }
    }
  });

  const safe = (eff: Effect.Effect<void>) => eff.pipe(Effect.catchCause((c) => renderer.survive(c)));
  const fork = (eff: Effect.Effect<void>) => Effect.runFork(Effect.forkIn(safe(eff), scope));
  renderer.setCallbacks({ choosePrompt: (i) => fork(choosePrompt(i)), cycleMode: () => fork(cycleMode()), stopAgent: () => fork(stopAgent), sendText: (t) => fork(send(t)) });

  let missing = 0;
  const checkProc = Effect.gen(function* () {
    const { proc, stderr } = yield* rex.foreground(target);
    if (!proc && /not found/i.test(stderr)) { if (++missing >= 5 && !cfg.testMode) return yield* requestShutdown; } else missing = 0;
    const { note, resetState } = yield* sources.applyProc(proc);
    if (resetState) m.agent = { ...emptyAgentState, agent: m.agent.agent, note: note ?? "" }; else if (note !== null) m.agent = { ...m.agent, note };
  });
  const pollPrompt = Effect.gen(function* () {
    const vt = yield* rex.capture(target, true), t = plainText(vt), err = m.agent.agent === "Codex" ? codexError(t) : m.agent.agent === "Antigravity" ? agyError(t) : "";
    let dirty = err !== m.agentError; m.agentError = err;
    const sg = readSuggestion(vt); if (sg !== m.suggestion) { m.suggestion = sg; dirty = true; }
    if (m.agent.agent === "Antigravity") { const r = readAgyFoot(t); if (r.foot.mode && (r.foot.mode !== m.foot.mode || r.model !== m.agyModel)) { m.agyModel = r.model; m.foot = { ...m.foot, mode: r.foot.mode }; dirty = true; } }
    else if (m.agent.agent === "Claude") { const f = readFoot(t), nf = { mode: f.mode || m.foot.mode, extras: f.mode ? f.extras : m.foot.extras, ctx: f.ctx, compacting: f.compacting }; if (JSON.stringify(nf) !== JSON.stringify(m.foot)) { m.foot = nf; dirty = true; } }
    const np = (yield* Clock.currentTimeMillis) < m.promptHold ? null : parsePrompt(t) ?? (m.agent.agent === "Claude" ? parseRewind(t, sources.everMine) ?? parseArrowMenu(t) : m.agent.agent === "Antigravity" ? parseArrowMenu(t) : null);
    if (JSON.stringify(np) !== JSON.stringify(m.prompt)) { if (np && !m.prompt) yield* renderer.notify(`${m.agent.agent} needs you`, np.question[0] || np.options.map((o) => o.label).join(" / ")); m.prompt = np; dirty = true; }
    if (dirty) drawSoon(true);
  });
  const pollTranscript = Effect.gen(function* () {
    m.tick++; const polled = yield* sources.poll;
    if (polled) m.agent = { ...polled, working: m.agentError && polled.agent === "Antigravity" ? false : polled.working, note: m.prompt && polled.note.startsWith("Waiting for you") ? "" : polled.note };
    if (m.wasWorking && !m.agent.working) { const l = m.agent.msgs[m.agent.msgs.length - 1]; if (l?.role === "agent") yield* renderer.notify(`${m.agent.agent} replied`, prose(l.text, plainMarkdownContext(DARK)).join(" ").replace(ESC_RE, "")); }
    m.wasWorking = m.agent.working; drawSoon();
  });

  yield* checkProc; yield* Effect.forkScoped(takeDraft.pipe(Effect.ignore)); yield* pollTranscript; yield* Effect.forkScoped(pollPrompt.pipe(Effect.ignore));
  yield* Effect.forkScoped(Effect.forever(safe(Queue.take(dirtyQ).pipe(Effect.andThen(renderer.draw)))));
  // A few seconds after opening, then now and then while it stays open (the check itself runs at most daily).
  yield* Effect.forkScoped(Effect.sleep(Duration.seconds(5)).pipe(Effect.andThen(safe(updater.check()).pipe(Effect.repeat(Schedule.spaced(Duration.hours(6)))))));
  yield* Effect.forkScoped(Ref.set(crashesRef, 0).pipe(Effect.repeat(Schedule.spaced(Duration.seconds(10)))));
  yield* Effect.forkScoped(termEvents.pipe(Stream.runForEach((ev) => safe(handleEvent(ev).pipe(Effect.tap(() => Effect.sync(() => drawSoon())))))));
  let prevStyle = (yield* prefs.get).style;
  yield* Effect.forkScoped(prefs.changes.pipe(Stream.runForEach((p) => (p.style !== prevStyle ? (prevStyle = p.style, renderer.clearForStyle) : Effect.void).pipe(Effect.tap(() => Effect.sync(() => drawSoon(true)))))));
  yield* Effect.forkScoped(Stream.merge(media.updates.pipe(Stream.map(() => undefined as string | undefined)), favs.updates).pipe(Stream.runForEach((h) => Effect.sync(() => { renderer.clearMemo(h); drawSoon(true); }))));
  yield* Effect.forkScoped(safe(pollTranscript).pipe(Effect.repeat(Schedule.spaced(Duration.millis(400)))));
  yield* Effect.forkScoped(Effect.forever(safe(Effect.gen(function* () { yield* Effect.sleep(!sources.hasSource() ? Duration.seconds(1) : (yield* isBusy) ? Duration.seconds(3) : Duration.seconds(8)); yield* checkProc; const t = yield* rex.title(target); if (Option.isSome(t) && t.value !== m.agentTitle) { m.agentTitle = t.value; drawSoon(); } }))));
  yield* Effect.forkScoped(Effect.forever(safe(Effect.gen(function* () { yield* Queue.take(wakeCapQ).pipe(Effect.timeoutOption((yield* isBusy) ? Duration.millis(900) : Duration.millis(2500))); yield* pollPrompt; }))));
  if (Option.isSome(cfg.exitAfter)) yield* Effect.forkScoped(Effect.sleep(cfg.exitAfter.value).pipe(Effect.andThen(requestShutdown)));
  yield* Deferred.await(shutdown);
}));

// A write to a pipe can still be in flight when the program ends, and the rest is lost (dump
// piped to jq got 512 bytes); wait until stdout has taken all of it.
export const writeOut = (s: string) => Effect.callback<void>((resume) => { process.stdout.write(s, () => resume(Effect.void)); });

const runDump = (target: string) => Effect.gen(function* () {
  const rex = yield* RexClient, sources = yield* AgentSourceManager;
  const { note } = yield* sources.applyProc((yield* rex.foreground(target)).proc); yield* sources.waitReady;
  const st = (yield* sources.poll) ?? { ...emptyAgentState, note: note ?? "" }, ctx = plainMarkdownContext(DARK);
  yield* writeOut(JSON.stringify({ ...st, msgs: st.msgs.length, last: st.msgs.slice(-3).map((x) => ({ role: x.role, text: prose(x.text, ctx).join("\n").replace(ESC_RE, "").slice(0, 300) })) }, null, 1) + "\n");
});

const BaseLayer = Layer.mergeAll(BunServices.layer, FetchHttpClient.layer, Reactivity.layer);
const CoreLayer = Layer.mergeAll(AppConfigLive, ProcessInspectorLive, ClipboardServiceLive).pipe(Layer.provideMerge(BaseLayer));
const DomainLayer = Layer.mergeAll(RexClientLive, PrefsStoreLive, MediaServiceLive, GraphicsCanvasLive).pipe(Layer.provideMerge(CoreLayer));
const AppLayer = Layer.mergeAll(AgentSourceManagerLive, FaviconServiceLive, CommandsCatalogLive).pipe(Layer.provideMerge(DomainLayer));

const targetFlag = Flag.String("target").pipe(Flag.withDescription("Rex block ID running the agent"));
export const rexchatCommand = Command.make("rexchat").pipe(
  Command.withDescription("Chat-only view for Claude Code, Codex and Antigravity panes in Rex"),
  Command.withSubcommands([
    Command.make("view", { target: targetFlag }, ({ target }) => runViewSession(target).pipe(Effect.provide(AppLayer))).pipe(Command.withDescription("Open chat mode for an agent pane")),
    Command.make("dump", { target: targetFlag }, ({ target }) => runDump(target).pipe(Effect.provide(AppLayer))).pipe(Command.withDescription("Print parsed transcript state without drawing")),
  ]),
);
export const cliProgram = Command.run(rexchatCommand, { version: "0.1.0" }).pipe(Effect.provide(BunServices.layer));
