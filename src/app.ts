// The chat view: which agent the pane runs, sending your messages, keys and clicks, the agent's
// questions and modes read off its screen, and the main loop. rexchat.ts runs dump() or startView().
import { existsSync, readFileSync, statSync, mkdirSync, watch, writeFileSync, unlinkSync } from "fs";
import { join } from "path";
import { AT_TOKEN, agentHas, slashMatches } from "./commands.ts";
import { anchor, clickField, cur, editKey, fieldSel, insertText, lineMove, setAnchor, syncCur } from "./editor.ts";
import { CLEAR_IMAGES, FOUND, SELECT, cellH, cellW, fillRect, freeIdlePics, picMissing, picSent, picUsed, pics, setCellSize, stackFront } from "./gfx.ts";
import type { Img } from "./gfx.ts";
import { FWD, KEY_END, SUBMIT, csiKey, csiName, keyName } from "./keys.ts";
import { agentDraft, agyError, agyModel, codexError, dropPadding, modeLabel, aboveInput, parseArrowMenu, parseCodexBrowse, parseHistorySearch, parseKeyChoice, parsePanel, parsePrompt, printedSince, parseRewind, plainText, readAgyFoot, readFoot, readSuggestion } from "./parsers.ts";
import type { Foot, Panel, Prompt } from "./parsers.ts";
import { DIR_RE, draw, hits, lastPhotos, lineRow, memo, namedFiles, panelSpan, plainOf, rowActs, rowDl, rowMsg, rowRef, screenCells, splitMemo, stackHits, threadRows } from "./render.ts";
import { sourceSpan, wordAt } from "./pick.ts";
import { foreground, kindOf, outOf, rexErr, rexRun, rexSeq } from "./rex.ts";
import type { Proc } from "./rex.ts";
import { AgySource, ClaudeSource, CodexSource, keepCopy, short } from "./sources.ts";
import { HOME, REX, S, TEST, target, rexOpen, rs } from "./state.ts";
import type { Msg, MsgRef, State } from "./state.ts";
import { C, E, ESC_RE, IMAGE_EXT, PATH_RE, VIDEO_EXT, chips, links, moreRows, openCode, prose, splitAttachments } from "./text.ts";
import type { Attach } from "./text.ts";
import { DARK, STYLE_FILE, T, THEME_FILE, THINK_FILE, applyTheme, chatStyle, fg, setStyle, setTermIsLight, setTheme, setThinking, setWelcomed, showThinking, themePref, welcomed } from "./theme.ts";
import { checkUpdate, setAutoUpdate } from "./updates.ts";
import { withNotes } from "./reactions.ts";

export let source: ClaudeSource | CodexSource | AgySource | null = null;
export let pending: { text: string; at: number }[] = [];
// What a Codex or Antigravity command printed (/pwd, /ps, /mcp): those agents keep it on screen only,
// so it's read from there and shown in the thread after the command. Claude writes it down itself.
export let screenNotes: { cmd: string; text: string; at: number }[] = [];
let capGen = 0;
const capPlain = async () => dropPadding(plainText(await outOf([REX, ...rs(), "capture", "-b", target, "--trim"])));
// A message sent while the agent works waits in its queue until the turn ends, so it stays here,
// marked queued, until a message of yours with its text reaches the transcript. It's dropped if the
// agent has sat idle for 15 s without it arriving, or after 10 minutes.
export let idleSince = 0;
export const snip = (t: string) => t.replace(PATH_RE, "").replace(/\s+/g, " ").trim().slice(0, 30);
export function prunePending(msgs: Msg[]) {
  if (state.working) idleSince = 0; else if (!idleSince) idleSince = Date.now();
  pending = pending.filter((p) => {
    const sn = snip(p.text);
    const landed = msgs.some((m) => m.role === "user" && (m.at ?? 0) >= p.at - 5000 && (!sn || m.text.replace(/\s+/g, " ").includes(sn)));
    const gone = idleSince && Date.now() - idleSince > 15000 && Date.now() - p.at > 15000;
    return !landed && !gone && Date.now() - p.at < 600000;
  });
}
// Files pasted into the input, held apart from the typed text so typing can't disturb them.
export let attached: Attach[] & { path?: string }[] = [] as any;
export let sourcePid = 0, lastProc = 0;
export let state: State = { agent: "agent", msgs: [], working: false, since: null, steps: 0, note: "" };
export const spin = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"; export let tick = 0;

// Which agent runs in the pane. The first look waits for the answer; re-checks every 3 s run in the
// background so the screen never stalls on them.
export let procBusy = false;
export let targetMissing = 0;
// Rex is asked about the agent pane quickly only while something is going on: the agent working,
// a question on screen, or you typing. A quiet chat checks a few times less often.
export let lastInputAt = Date.now();
export const busy = () => state.working || !!prompt || cycling || Date.now() - lastInputAt < 10000;
export function refreshSource() {
  if (!source) {
    if (Date.now() - lastProc < 1000) return;
    lastProc = Date.now();
    const p = foreground(target);
    // The agent pane was closed: a view with nothing to show would poll Rex forever, so it ends
    // (and Rex closes its pane).
    if (!p && /not found/i.test(rexErr)) { if (++targetMissing >= 5 && !TEST) bye(); } else targetMissing = 0;
    applyProc(p); return;
  }
  if (procBusy || Date.now() - lastProc < (busy() ? 3000 : 8000)) return;
  lastProc = Date.now(); procBusy = true;
  outOf([REX, ...rs(), "block", "call", "-b", target, "process"]).then((t) => {
    let f: any = null; try { f = JSON.parse(t).foreground; } catch {}
    applyProc(f?.pid ? { pid: f.pid, name: f.name || "", argv0: f.argv0 || "", path: f.path || "", script: f.script || "", cwd: f.cwd || "" } : null);
  }).finally(() => { procBusy = false; });
}
export function applyProc(p: Proc | null) {
  if (!p) { if (source instanceof AgySource) source.close(); source = null; sourcePid = 0; state.note = "can't read the agent pane"; return; }
  const k = kindOf(p);
  if (!k) { if (source instanceof AgySource) source.close(); source = null; sourcePid = 0; state = { ...state, msgs: [], working: false, note: `no Claude, Codex or Antigravity running here (found ${p.argv0 || p.name})` }; return; }
  if (p.pid === sourcePid && source) return;
  if (source instanceof AgySource) source.close();
  sourcePid = p.pid;
  source = k === "claude" ? new ClaudeSource(p.pid) : k === "codex" ? new CodexSource(p.pid, p.cwd) : new AgySource(p.pid);
}
// Full-screen preview of a message's photos; ← → or a tap on either side pages through them.
export let preview: { imgs: Img[]; idx: number } | null = null;
const HELPER_WORD = { working: "◌ working", done: "✓ finished", failed: "✕ failed", stopped: "■ stopped" } as const;
// The helpers this conversation sent off, newest first, then the task list; "" when there are no helpers.
export function tasksPage(st: State): string {
  const hs = st.msgs.flatMap((m) => (m.helper ? [m.helper] : [])).reverse();
  if (!hs.length) return "";
  const out = ["# Helpers", ""];
  for (const h of hs) out.push(`## ${HELPER_WORD[h.status]}: ${h.desc}`, "", h.bg ? "In the background." : "", h.result || (h.status === "working" ? "No report yet." : "No report."), "");
  if (st.todos?.length) {
    out.push("# Task list", "");
    for (const t of st.todos) out.push(`- ${t.status === "completed" ? "✓" : t.status === "in_progress" ? "▸" : "○"} ${t.text}`);
  }
  return out.filter((l, i, a) => !(l === "" && a[i - 1] === "")).join("\n").trim();
}
// Chat mode's own commands; true when the text was one and has been handled.
function chatCommand(text: string): boolean {
  if (/^\/(code|terminal|exit-chat|chat|chat-mode)$/.test(text.trim())) { quit(); return true; }
  const th = text.trim().match(/^\/(light|dark|auto)$/);
  if (th) { setTheme(th[1] as any); S.flash = `Appearance: ${th[1]}`; S.flashUntil = Date.now() + 2500; return true; }
  const thk = text.trim().match(/^\/thinking(?:\s+(on|off))?$/);
  if (thk) { setThinking(thk[1] ? thk[1] === "on" : !showThinking); return true; }
  const md = text.trim().match(/^\/mode(?:\s+(\S+))?$/);
  if (md) { cycleMode((md[1] || "").toLowerCase()); return true; }
  if (text.trim() === "/welcome") { setWelcomed(!welcomed); return true; }
  if (text.trim() === "/rewind" && state.agent === "Codex") { codexRewind(); return true; }
  // The media pane belongs to the agent, so it stays when you leave chat mode. (/strip is its old name.)
  if (/^\/(media|strip)$/.test(text.trim())) { if (!TEST) rexRun(["do", "chat_media", "-s", target, "-b", target]); S.flash = "Media toggled"; S.flashUntil = Date.now() + 2500; return true; }
  const up = text.trim().match(/^\/update(?:\s+(on|off))?$/);
  if (up) { if (up[1]) setAutoUpdate(up[1] === "on"); else checkUpdate(true); return true; }
  // A page of the helpers and the task list. With only a task list, it shows or folds that list.
  // (/tasks was its name, kept for agents that have no /tasks of their own.)
  if (text.trim() === "/helpers" || text.trim() === "/tasks") {
    const page = tasksPage(state);
    if (page) void import("./preview.ts").then((p) => p.openPreview(page, "Tasks", []));
    else if (state.todos?.length) S.tasksOpen = !(S.tasksOpen ?? (process.stdout.columns || 80) >= 70);
    else { S.flash = "No tasks or helpers yet"; S.flashUntil = Date.now() + 2500; }
    return true;
  }
  const sty = text.trim().match(/^\/(plain|bluebubbles|imessage)$/); // /imessage: the old name, still accepted
  if (sty) { setStyle(sty[1] === "plain" ? "plain" : "imessage"); S.flash = sty[1] === "plain" ? "Plain look" : "BlueBubbles look"; S.flashUntil = Date.now() + 2500; return true; }
  return false;
}
export function send(text: string, submit = "enter") {
  if (!text.trim() && !attached.length) return;
  // Chat mode's own commands run at once, even while the agent works or a photo is attached (it
  // stays attached). /chat here leaves chat mode, the way it toggles it in the terminal.
  // A command the agent has under the same name goes to the agent: chat mode never hides one.
  if (!(/^\/\S/.test(text.trim()) && agentHas(text.trim().split(/\s/)[0])) && chatCommand(text)) return;
  if (!welcomed) setWelcomed(true);
  text = withNotes(text.trim());
  // Attachments go first as escaped paths, the way a terminal drop would type them.
  const paths = attached.map((f) => (f.path || "").replace(/ /g, "\\ ")).filter(Boolean);
  let full = [...paths, text.trim()].filter(Boolean).join(" ");
  // Several lines go over as one paste so the agent doesn't take each newline as Enter.
  if (full.includes("\n")) full = "\x1b[200~" + full + "\x1b[201~";
  attached = [] as any;
  // Clear anything left in the agent's own input (an interrupted message comes back there).
  // The message shows at once; typing it into the agent happens in the background.
  // Codex treats an Enter that lands right after pasted text as part of the paste; give it a beat.
  const item = { text: full.replace(/\x1b\[20[01]~/g, ""), at: Date.now() };
  // An agent's own command isn't a message: what it prints comes back from the transcript, and a
  // panel it opens shows as one. Panels are never written down, so a "Sending…" would never clear.
  // (Chat mode's own commands never get this far.)
  const agentCmd = /^\/[\w:.-]+(\s|$)/.test(full.trim()) && !paths.length;
  // Antigravity never writes a "!" shell command down, so its output is read off the screen too.
  const bang = state.agent === "Antigravity" && /^!\S/.test(full.trim()) && !paths.length;
  if (!agentCmd && !bang) pending.push(item);
  else { S.flash = `Sent ${short(full.trim(), 40)}`; S.flashUntil = Date.now() + 2000; }
  // A command the agent doesn't list gets a space after it: otherwise Enter picks the agent's first
  // suggestion (in Antigravity "/status" would run "/statusline"), not what was typed.
  const typed = agentCmd && /^\/\S+$/.test(full.trim()) && !agentHas(full.trim()) ? full.trim() + " " : full;
  const steps: any[] = [["send-key", "-b", target, "ctrl+u"], ["send", "-b", target, "--", typed], 350, ["send-key", "-b", target, submit]];
  // Anything sent ends a capture still waiting for an earlier command's output.
  const gen = ++capGen;
  // Starting over (/new, /clear…) prints the agent's welcome, not output worth keeping.
  const resets = /^\/(new|clear|reset|resume|fork|compact|exit|quit)\b/.test(full.trim());
  if (((agentCmd && state.agent !== "Claude") || bang) && !TEST && !resets) {
    const cmd = full.trim(), sentAt = Date.now();
    void (async () => {
      const before = aboveInput(await capPlain());
      if (!(await rexSeq(steps))) { S.flash = "Couldn't send to the agent pane"; S.flashUntil = Date.now() + 4000; S.lastFrame = ""; draw(); return; }
      // Some take a moment (/mcp loads its list first): wait until the screen stops changing.
      let out = "", last = "";
      for (let t = 0; t < 8000; t += 700) {
        await Bun.sleep(700);
        if (gen !== capGen || state.working) return; // a newer message took over the screen
        out = printedSince(before, aboveInput(await capPlain()), cmd);
        if (out && out === last && !/…$|\.\.\.$/.test(out)) break;
        last = out;
      }
      // Antigravity echoes it as "● ! cmd" and indents the output five columns ("  ⎿  one").
      if (bang) { const o = out.split("\n").filter((l) => !/^\s*●\s*!/.test(l)).map((l) => (/^\s*⎿/.test(l) ? l.replace(/^\s*⎿ {0,2}/, "") : l.replace(/^ {1,5}/, ""))).join("\n").replace(/^\n+|\s+$/g, ""); out = o ? "```\n" + o + "\n```" : "(no output)"; }
      if (out && !prompt && !panel) { screenNotes = [...screenNotes, { cmd, text: out, at: sentAt }].slice(-20); S.lastFrame = ""; draw(); }
    })();
    S.scroll = 0;
    return;
  }
  rexSeq(steps).then((ok) => {
    if (ok) return;
    pending = pending.filter((x) => x !== item);
    if (!S.input) S.input = text;
    S.flash = "Couldn't send to the agent pane"; S.flashUntil = Date.now() + 4000; S.lastFrame = ""; draw();
  });
  S.scroll = 0;
}

export const stripPath = (p: string) => p.replace(/^['"]|['"]$/g, "").replace(/^file:\/\//, "").replace(/\\(.)/g, "$1");
export const isFilePath = (p: string) => { try { return statSync(stripPath(p).replace(/^~/, HOME)).isFile(); } catch { return false; } };
// A file path dropped or typed into the field (Rex types drops rather than pasting) becomes an attachment.
export function absorbPaths() {
  if (!/[~\/]/.test(S.input)) return;
  const before = S.input;
  S.input = S.input.replace(PATH_RE, (m) => (isFilePath(m) ? (addAttach(m), "") : m));
  if (S.input !== before) S.input = S.input.replace(/[ \t]{2,}/g, " ").replace(/^ +/, "");
}
export function addAttach(p: string) {
  const orig = stripPath(p).replace(/^~/, HOME); const name = orig.split("/").pop() || orig;
  const path = keepCopy(orig);
  let bytes: number | undefined; try { bytes = statSync(path).size; } catch {}
  (attached as Attach[]).push({ kind: IMAGE_EXT.test(name) ? "image" : VIDEO_EXT.test(name) ? "video" : "file", name, bytes, path });
}
// Pasted text that names existing files becomes attachments; the rest stays as typed text.
export function takePaste(raw: string) {
  const norm = raw.replace(/\r\n?/g, "\n");
  const isFile = isFilePath;
  const add = addAttach;
  if (isFile(norm.trim())) { add(norm.trim()); return; }  // one path, spaces unescaped
  // Line by line, so pasted text keeps its line breaks and spacing; file paths inside become
  // attachments, and only the space a removed path leaves closes up.
  const kept = norm.split("\n").map((line) => {
    if (!/[~\/]/.test(line)) return line;
    let took = false;
    const toks = line.split(/((?<!\\) +)/);              // unescaped runs of spaces, kept
    let out = toks.map((tok) => (tok.trim() && isFile(tok) ? ((took = true), add(tok), "\u0001") : tok)).join("");
    out = out.replace(PATH_RE, (m) => (isFile(m) ? ((took = true), add(m), "\u0001") : m));
    return took ? out.replace(/ *\u0001[ \u0001]*/g, " ").replace(/^ | $/g, "") : out;
  });
  syncCur();
  const before = S.input.slice(0, fieldSel()?.[0] ?? cur);
  // Line breaks around it stay (Enter twice, then more), except at the very start of the field.
  // The message is trimmed when it's sent.
  let rest = kept.join("\n");
  if (!before.trim()) rest = rest.replace(/^\n+/, "");
  if (!rest.trim()) return;
  insertText((before && !/\s$/.test(before) && !/^\s/.test(rest) ? " " : "") + rest);
}

// Swap the agent back into this pane's place; the action closes this pane.
export function quit() {
  returnDraft();
  // Leaving goes through its own action, which only ever puts the agent back.
  if (!rexRun(["do", "chat_mode_exit", "-s", target, "--args", JSON.stringify({ agent: target })])) rexRun(["focus", target]);
  bye();
}
// fromStart: the agent's cursor sits at the start of its input (after a history search), so each row
// is cleared forwards instead of backwards.
export async function takeDraft(fromStart = false) {
  if (TEST) return;
  const d = agentDraft(dropPadding(await outOf([REX, ...rs(), "capture", "-b", target, "--format", "vt", "--trim"])));
  if (process.env.REXCHAT_DEBUG) try { require("fs").appendFileSync(join(HOME, ".local/state/rex-chat/render.log"), `takeDraft ${JSON.stringify(d)} input=${JSON.stringify(S.input)}\n`); } catch {}
  if (!d.text || S.input) return;
  S.input = d.text; S.lastFrame = ""; draw();
  // A queued message brought back to edit is no longer queued.
  pending = pending.filter((p) => p.text.trim() !== d.text.trim());
  const keys: string[][] = [];
  for (let k = 0; k < d.lines; k++) { keys.push(["send-key", "-b", target, fromStart ? "ctrl+k" : "ctrl+u"]); if (k < d.lines - 1) keys.push(["send-key", "-b", target, fromStart ? "delete" : "backspace"]); }
  rexSeq(keys);
}
export let draftReturned = false;
export function returnDraft() {
  if (draftReturned || !S.input.trim() || !target) return;
  draftReturned = true;
  rexRun(["send-key", "-b", target, "ctrl+u"]);
  rexRun(["send", "-b", target, "--", "\x1b[200~" + S.input + "\x1b[201~"]);
}
export function bye() {
  returnDraft();
  if (source instanceof AgySource) source.close();
  for (const id of statusSent.keys()) process.stdout.write(`\x1b]7501;state=clear${id ? `:id=${id}` : ""}\x1b\\`);
  process.stdout.write(CLEAR_IMAGES.replace("d=a", "d=A") + E + "<u" + E + "?2004l" + E + "?1004l" + E + "?1002l" + E + "?1000l" + E + "?1006l" + E + "?1049l" + E + "?25h");
  process.exit(0);
}
// dump: print what was parsed from the agent pane, without drawing.
export async function dump() {
  refreshSource();
  // Antigravity looks up its conversation in the background; wait for it here.
  if (source instanceof AgySource) source.found = await source.find();
  if (source) state = source.poll();
  console.log(JSON.stringify({ ...state, msgs: state.msgs.length, last: state.msgs.slice(-3).map((m) => ({ role: m.role, text: prose(m.text).join("\n").replace(ESC_RE, "").slice(0, 300) })) }, null, 1));
  process.exit(0);
}
export function forwardKey(name: string) {
  if (!name || !target) return;
  if (process.env.REXCHAT_DEBUG) try { require("fs").appendFileSync(join(HOME, ".local/state/rex-chat/render.log"), `forward ${name}\n`); } catch {}
  rexSeq([["send-key", "-b", target, name]]).then(() => setTimeout(() => { lastCap = 0; pollPrompt(); }, 150));
}
// Up and Down with an empty field act as in the agent's own input: Up brings back a queued
// message to edit, or the last one sent. Pressed again, it walks back through what you sent.
export let histAt = -1, histText = "";
export function historyKey(dir: "up" | "down") {
  const mine = state.msgs.filter((m) => m.role === "user").map((m) => splitMemo(m.text).text.trim()).filter(Boolean);
  if (!S.input || (histAt < 0 && dir === "up" && S.input === histText)) {
    if (dir === "down") { S.scroll = Math.max(0, S.scroll - 1); return; }
    if (!S.input) {
      histAt = -1;
      // The agent can take a moment to fill its input; look a few times.
      rexSeq([["send-key", "-b", target, "up"]]).then(async () => {
        for (const ms of [150, 300, 500, 800]) { await Bun.sleep(ms); await takeDraft(); if (S.input) break; }
        histText = S.input;
      });
      return;
    }
  }
  if (S.input !== histText && histAt < 0) { S.scroll = Math.max(0, S.scroll + (dir === "up" ? 1 : -1)); return; }
  // Walking: the field holds what an earlier Up or Down put there.
  let i = histAt < 0 ? mine.lastIndexOf(S.input) : histAt;
  if (i < 0) i = mine.length;
  i = dir === "up" ? Math.max(0, i - 1) : i + 1;
  if (i >= mine.length) { histAt = -1; S.input = histText = ""; return; }
  histAt = i; S.input = histText = mine[i];
}
// Every open chat view follows the thinking, look and appearance settings, so a change made in
// one view shows in the others at once. Watching the folder costs nothing while nothing changes.
export function syncPrefs() {
  const read = (f: string) => { try { return readFileSync(f, "utf8").trim(); } catch { return ""; } };
  const th = read(THINK_FILE) === "on";
  if (th !== showThinking) setThinking(th, false);
  const st = read(STYLE_FILE) === "imessage" ? "imessage" : "plain";
  if (st !== chatStyle && !(TEST && process.env.REXCHAT_STYLE)) setStyle(st, false);
  const tp = read(THEME_FILE);
  const want = tp === "light" || tp === "dark" ? tp : "auto";
  if (want !== themePref) setTheme(want, false);
  if (S.lastFrame === "") draw();
}
export const PAGE = () => Math.max(1, (process.stdout.rows || 24) - 8);
export function startView() {
  process.stdout.write(E + "?1049h" + E + "2J" + E + "?1002h" + E + "?1006h" + E + "?1004h" + E + "?2004h" + E + ">1u" + "\x1b]11;?\x07" + E + "16t");
  process.stdin.setRawMode?.(true);
  try {
    const dir = join(HOME, ".config", "rex-chat");
    mkdirSync(dir, { recursive: true });
    let t: ReturnType<typeof setTimeout> | undefined;
    watch(dir, () => { clearTimeout(t); t = setTimeout(syncPrefs, 80); });
  } catch {}
  // A few seconds after opening, then now and then while it stays open (the check itself runs at most daily).
  setTimeout(() => { checkUpdate(); }, 5000);
  setInterval(() => { checkUpdate(); }, 6 * 3600e3);
  process.stdin.resume();
  // Input can arrive batched (typed text plus Enter in one read), so walk it key by key.
  process.stdin.on("data", (d: Buffer) => {
    inputChunk++; // a phone sends a tap's press and release together; a mouse sends them apart
    lastInputAt = Date.now();
    let s = d.toString("utf8");
    if (process.env.REXCHAT_DEBUG) try { require("fs").appendFileSync(join(HOME, ".local/state/rex-chat/render.log"), `in ${JSON.stringify(s)}\n`); } catch {}
    // With the kitty keyboard protocol on, some keys arrive as CSI <code>;<mods> u. Turn them back
    // into the plain bytes the rest of this handler understands; Shift+Enter becomes Esc+Enter.
    s = s.replace(/\x1b\[(\d+)(?::\d+)*(?:;(\d+)(?::\d+)?)?u/g, (_m, c, m) => {
      const code = +c, mods = Math.max(0, (+m || 1) - 1) & 15;
      if (code === 13) return !mods ? "\r" : mods & 12 ? SUBMIT + keyName(mods, "enter") + KEY_END : "\x1b\r";
      if (code === 27) return mods ? FWD + keyName(mods, "escape") + KEY_END : "\x1b";
      if (code === 9) return !mods ? "\t" : mods === 1 ? "\x1b[Z" : FWD + keyName(mods, "tab") + KEY_END;
      if (code === 127) return !mods ? "\x7f" : FWD + keyName(mods, "backspace") + KEY_END;
      if (mods === 4 && code >= 97 && code <= 122) return String.fromCharCode(code - 96); // Ctrl+letter
      if (mods & 14 && code >= 32 && code < 0xe000) return FWD + keyName(mods, code === 32 ? "space" : String.fromCodePoint(code).toLowerCase()) + KEY_END;
      return String.fromCodePoint(code);
    });
    const escape = () => {
      if (preview) { preview = null; return true; }
      if (S.pick) { S.pick = null; return true; }
      if (S.sheetFor) { S.sheetFor = null; return true; }
      if (S.replyTo) { S.replyTo = null; return true; }
      if (searchMode) { searchMode = false; search.q = ""; return true; }
      if (/^\/\S*$/.test(S.input)) { S.input = ""; return true; }
      return false;
    };
    // While an agent panel is open, keys go to it (Esc closes it there instead of leaving chat mode).
    // Mouse taps, focus and terminal replies still come here.
    if (panelOpen() && !searchMode && !/^\x1b(\[<|\[I|\[O|_G|\]|\[6;|\[200~)/.test(s)) {
      const keys: Record<string, string> = { "\x1b": "escape", "\x1b\x1b": "escape", "\r": "enter", "\t": "tab", "\x1b[Z": "shift+tab", "\x1b[A": "up", "\x1b[B": "down", "\x1b[C": "right", "\x1b[D": "left", "\x7f": "backspace", "\b": "backspace", " ": "space", "\x1b[5~": "pageup", "\x1b[6~": "pagedown", "\x03": "ctrl+c", "\x12": "ctrl+r" };
      // A second Esc while the same panel is still up leaves chat mode, so a panel the agent won't
      // close (or one misread from the screen) can never trap you.
      // It only counts when the panel didn't change since the first Esc: going back a level in a
      // nested panel changes it.
      if (keys[s] === "escape") {
        const same = JSON.stringify(panel) === panelEscWas, ago = Date.now() - panelEscAt;
        if (same && ago > 600 && ago < 6000) { panelEscAt = 0; return quit(); }
        panelEscAt = Date.now(); panelEscWas = JSON.stringify(panel);
      }
      if (keys[s]) panelKey(keys[s]);
      else if (/^[^\x00-\x1f\x7f]+$/.test(s)) panelKey(s);
      draw(); return;
    }
    // Esc on an agent's question cancels it there, as in the terminal.
    if (s === "\x1b" || s === "\x1b\x1b") { if (escape()) { draw(); return; } if (prompt && prompt.kind !== "keys") { panelKey("escape"); draw(); return; } return quit(); }
    while (s.length) {
      const fk = s.match(/^([\uE000\uE002])([^\uE001]*)\uE001/);
      if (fk) {
        s = s.slice(fk[0].length);
        // Ctrl+Enter and the like: send what's in the field with that key instead of Enter.
        if (fk[1] === SUBMIT && S.input.trim()) { const t = S.input; S.input = ""; send(t, fk[2]); }
        else if (!editKey(fk[2])) forwardKey(fk[2]);
        continue;
      }
      const paste = s.match(/^\x1b\[200~([\s\S]*?)(\x1b\[201~|$)/);
      if (paste) { takePaste(paste[1]); s = s.slice(paste[0].length); continue; }
      const osc = s.match(/^\x1b\]11;rgb:([0-9a-f]+)\/([0-9a-f]+)\/([0-9a-f]+)(\x07|\x1b\\)/i);
      if (osc) {
        const v = osc.slice(1, 4).map((h) => parseInt(h, 16) / (16 ** h.length - 1));
        setTermIsLight(0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2] > 0.5);
        applyTheme(); s = s.slice(osc[0].length); continue;
      }
      const gr = s.match(/^\x1b_G([^\x1b]*)\x1b\\/);
      if (gr) {
        const id = gr[1].match(/(?:^|,)i=(\d+)/);
        if (id && /ENOENT/.test(gr[1])) picMissing(+id[1]);
        s = s.slice(gr[0].length); continue;
      }
      const cell = s.match(/^\x1b\[6;(\d+);(\d+)t/);
      if (cell) {
        // Rex answers this at start and after every resize; only a new cell size makes pictures stale.
        if (+cell[1] !== cellH || +cell[2] !== cellW) { setCellSize(+cell[2], +cell[1]); pics.clear(); picSent.clear(); picUsed.clear(); S.lastFrame = ""; }
        s = s.slice(cell[0].length); continue;
      }
      // Focus reports: notifications only go out while you're looking at another tab.
      if (s.startsWith("\x1b[I") || s.startsWith("\x1b[O")) { focused = s[2] === "I"; s = s.slice(3); continue; }
      const mouse = s.match(/^\x1b\[<(\d+);(\d+);(\d+)([Mm])/);
      if (mouse) { onMouse(+mouse[1], +mouse[2], +mouse[3], mouse[4] === "M"); s = s.slice(mouse[0].length); continue; }
      const seq = s.match(/^\x1b\[[0-9;]*[~A-Za-z]/);
      if (seq) {
        const k = seq[0];
        if (k === "\x1b[Z" && !preview) { cycleMode(); s = s.slice(k.length); continue; }
        if (preview) {
          if (k === "\x1b[D") preview.idx = (preview.idx + preview.imgs.length - 1) % preview.imgs.length;
          else if (k === "\x1b[C") preview.idx = (preview.idx + 1) % preview.imgs.length;
        } else if ((k === "\x1b[A" || k === "\x1b[B") && slashMatches().length) {
          const n = slashMatches().length;
          S.menuSel = (S.menuSel + (k === "\x1b[A" ? n - 1 : 1)) % n;
        } else if (prompt && !S.input && (k === "\x1b[C" || k === "\x1b[D")) {
          // Claude's questions come in tabs; Left and Right switch them, as in the terminal.
          panelKey(k === "\x1b[C" ? "right" : "left");
        } else if (!searchMode && (k === "\x1b[A" || k === "\x1b[B") && S.input.includes("\n") && lineMove(k === "\x1b[A" ? -1 : 1, false)) {
          // Up and Down move between the lines of a message of several lines.
        } else if (!searchMode && editKey(csiName(k))) {
          // An editing key: arrows, Home and End, Delete, with or without Shift, Option or Cmd.
        } else if (searchMode && (k === "\x1b[A" || k === "\x1b[B") && search.count) {
          search.idx = k === "\x1b[A" ? (search.idx - 1 + search.count) % search.count : (search.idx + 1) % search.count;
          search.jump = true;
        } else if (!searchMode && !S.input && S.scroll && (k === "\x1b[F" || k === "\x1b[4~")) {
          S.scroll = 0;
        } else if (k === "\x1b[5~") S.scroll += PAGE();
        else if (k === "\x1b[6~") S.scroll = Math.max(0, S.scroll - PAGE());
        else if ((k === "\x1b[A" || k === "\x1b[B") && !searchMode) historyKey(k === "\x1b[A" ? "up" : "down");
        else if (k === "\x1b[A") S.scroll += 1;
        else if (k === "\x1b[B") S.scroll = Math.max(0, S.scroll - 1);
        else { const n = csiKey(k); if (n && !searchMode) forwardKey(n); }
        s = s.slice(k.length); continue;
      }
      // Shift+Enter (and Option+Enter, Ctrl+J) start a new line. Terminals spell it several ways;
      // the Esc+Enter form must be caught here or the bare Esc would leave chat mode.
      const nl = s.match(/^(\x1b\r|\x1b\n|\x1b\[13;\d+u|\x1b\[27;\d+;13~|\n)/);
      if (nl && !preview) { insertText("\n"); s = s.slice(nl[0].length); continue; }
      const ch = [...s][0]; s = s.slice(ch.length);
      // A lone Esc leaves; an escape sequence we don't know is dropped rather than read as Esc.
      if (ch === "\x1b" && /^[^\[O\x1b]/.test(s)) { const c2 = [...s][0]; s = s.slice(c2.length); const n = keyName(2, c2 === "\x7f" || c2 === "\b" ? "backspace" : c2 < " " ? String.fromCharCode(c2.charCodeAt(0) + 96) : c2.toLowerCase()); if (!editKey(n)) forwardKey(n); continue; }
      if (ch === "\x1b") { if (s.length) { s = s.replace(/^[[O]?[^A-Za-z~]*[A-Za-z~]?/, ""); continue; } if (escape()) continue; if (prompt && prompt.kind !== "keys") { panelKey("escape"); continue; } return quit(); }
      if (preview) { if (ch === "\r" || ch === "q" || ch === " ") preview = null; continue; }
      if (ch === "\x0f") { if (lastPhotos.length) preview = { imgs: lastPhotos, idx: 0 }; continue; }
      if (ch === "\x06") { searchMode = !searchMode; search.q = ""; search.idx = 0; continue; }
      if (ch === "\x0c") { S.lastFrame = ""; continue; } // Ctrl+L: clean repaint
      if (ch === "\x14") { setThinking(!showThinking); continue; }
      if (searchMode) {
        if (ch === "\r") { search.idx++; search.jump = true; }
        else if (ch === "\x10" && search.count) { search.idx = (search.idx - 1 + search.count) % search.count; search.jump = true; } // Ctrl+P: newer match
        else if (ch === "\x7f" || ch === "\b") { search.q = [...search.q].slice(0, -1).join(""); search.idx = 0; search.jump = true; }
        else if (ch === "\x03") { searchMode = false; search.q = ""; }
        else if (ch >= " ") { search.q += ch; search.idx = 0; search.jump = true; }
        continue;
      }
      // A prompt is waiting and the field is empty: its number picks that option.
      // With text in the field it still does, unless the question takes an answer in words.
      // A one-key choice of Claude's (its survey) is optional: its keys (0 too) count only with the field empty.
      if (prompt?.kind === "keys") { const k = prompt.options.findIndex((o) => String(o.n) === ch); if (!S.input && k >= 0) { choosePrompt(k); continue; } }
      else if (prompt && (!S.input || !prompt.options.some((o) => WRITE_IN.test(o.label))) && /^[1-9]$/.test(ch) && +ch <= prompt.options.length) { choosePrompt(+ch - 1); continue; }
      // Ctrl+G: write the message in your editor, as Ctrl+G does in Claude Code and Codex.
      if (ch === "\x07") { void editInEditor(); continue; }
      const menu = slashMatches();
      // An "@" file from the menu replaces the half-typed name (Tab or Enter; Enter doesn't send it).
      if (menu.length && menu[0].name.startsWith("@") && (ch === "\t" || ch === "\r")) { S.input = S.input.replace(AT_TOKEN, (_m, sp) => sp + menu[S.menuSel].name + (menu[S.menuSel].name.endsWith("/") ? "" : " ")); S.menuSel = 0; continue; }
      if (menu.length && ch === "\t") { S.input = menu[S.menuSel].name + " "; S.menuSel = 0; continue; }
      if (ch === "\t" && !S.input && suggestion && !state.working) { S.input = suggestion; continue; }
      if (ch === "\x03") { if (S.input) S.input = ""; else if (state.working) stopAgent(); else { S.flash = "Nothing to stop · Esc leaves chat mode"; S.flashUntil = Date.now() + 2000; } }
      else if (ch === "\r") {
        // In the slash menu, Enter sends the highlighted command unless you already typed one exactly.
        if (menu.length && !menu.some((c) => c.name === S.input)) S.input = menu[S.menuSel].name;
        S.menuSel = 0;
        // A question is open: Enter there picks the highlighted option, so typed text must not be sent
        // as a message. It answers through the question's own write-in option, or waits in the field.
        if (prompt && prompt.kind !== "keys" && S.input.trim() && !/^\/\S/.test(S.input.trim())) { answerInWords(S.input); continue; }
        if (prompt?.multi && !S.input.trim()) { promptDone(); continue; }
        const t = S.input; S.input = ""; send(t);
      }
      else if (ch === "\x7f" || ch === "\b") { if (S.input) editKey("backspace"); else attached.pop(); }
      else if (ch === "\x1f") editKey("super+z"); // Ctrl+_ (Ctrl+/), the shell's undo
      else if (ch >= " ") insertText(ch, ch === " " ? "space" : "type");
      else if (ch < " " && ch !== "\t") { const n = "ctrl+" + String.fromCharCode(ch.charCodeAt(0) + 96); if (!editKey(n)) forwardKey(n); }
    }
    absorbPaths();
    draw();
  });
  process.stdout.on("resize", () => { S.lastFrame = ""; process.stdout.write(E + "16t"); draw(); });
  process.on("SIGTERM", bye);
  process.on("SIGHUP", bye);
  setInterval(() => { crashes = 0; }, 10000);
  process.on("uncaughtException", survive);
  process.on("unhandledRejection", survive);
  takeDraft().catch(() => {});
  // Adaptive loop: 250ms while busy/streaming for snappier updates, 1000ms when completely idle.
  const step = () => { loop(); setTimeout(step, busy() || panel ? 250 : 1000); };
  step();
}
// One swipe sends a burst of scroll events (momentum included); only the first of a burst acts,
// so a swipe moves one photo, and a swipe that closes the viewer doesn't then scroll the thread.
export let wheelAt = 0, wheelSwallow = false;
export function wheelBurstStart(): boolean {
  const now = Date.now(), fresh = now - wheelAt > 400;
  wheelAt = now;
  if (fresh) wheelSwallow = false;
  return fresh;
}
export function swipePage(fwd: boolean, vertical: boolean) {
  if (!preview || !wheelBurstStart()) return;
  const n = preview.imgs.length;
  // Swiping down on the first (or only) photo closes, like dismissing a photo on iPhone.
  if (vertical && !fwd && (preview.idx === 0 || n === 1)) { preview = null; wheelSwallow = true; return; }
  if (n === 1) { if (vertical) { preview = null; wheelSwallow = true; } return; }
  preview.idx = (preview.idx + (fwd ? 1 : n - 1)) % n;
}
export let prompt: Prompt | null = null, promptHold = 0, capBusy = false, lastCap = 0;
// A panel an agent command opened that isn't a question (settings, status, lists): chat mode mirrors
// it and passes keys through, so no command leaves you stuck behind the hidden terminal.
export let panel: Panel | null = null;
let panelEscAt = 0, panelEscWas = "", histOpen = false;
export const panelOpen = () => !!panel && !prompt && !preview;
// Keys for the panel: named keys go as keys; letters, digits and punctuation are typed.
export function panelKey(k: string) {
  if (!target || TEST) return;
  const named = /^(up|down|left|right|enter|escape|tab|shift\+tab|backspace|space|pageup|pagedown|home|end|ctrl\+[a-z])$/.test(k);
  rexSeq([named ? ["send-key", "-b", target, k] : ["send", "-b", target, k]]).then(() => setTimeout(() => { lastCap = 0; pollPrompt(); }, 150));
}
// Tapping a panel row moves the agent's selection there with arrow keys, one at a time, reading
// the screen after each (headers and blank rows are skipped by the agent, so a count can't be
// trusted). Tapping the selected row presses Enter.
const rowText = (l: string) => l.replace(/^\s*[❯›>▶]?\s*/, "").trim();
let seeking = false;
export async function panelGoTo(idx: number) {
  if (!panel || !target || TEST || seeking) return;
  if (panel.sel === undefined) return;
  if (idx === panel.sel) { panelKey("enter"); return; }
  const want = rowText(panel.lines[idx] || "");
  if (!want) return;
  seeking = true;
  let dir = "";
  try {
    for (let k = 0; k < 80; k++) {
      const p: Panel | null = panel;
      if (!p || p.sel === undefined) break;
      const rows = p.lines.map(rowText), at = rows.indexOf(want);
      if (at < 0 || at === p.sel) break;
      const d = at < p.sel ? "up" : "down";
      if (dir && d !== dir) break; // passed it: that row can't be selected
      dir = d;
      const was = p.sel;
      await rexSeq([["send-key", "-b", target, d]]);
      const t = plainText(dropPadding(await outOf([REX, ...rs(), "capture", "-b", target, "--format", "vt", "--trim"])));
      const pn = parsePanel(t);
      panel = pn; S.lastFrame = ""; draw();
      if (!pn || pn.sel === was) break; // the agent didn't move: the list's end
    }
  } finally { seeking = false; }
}
// Over a panel, the wheel moves its selection, the way scrolling a list does.
let wheelKeyAt = 0;
export function panelWheel(up: boolean) {
  if (Date.now() - wheelKeyAt < 50) return;
  wheelKeyAt = Date.now();
  panelKey(up ? "up" : "down");
}
export let foot: Foot = { mode: "", extras: [], ctx: "", compacting: false };
// Shift+Tab, as in Claude Code: the next mode. "/mode plan" presses it until that mode is on.
export let cycling = false;
export async function cycleMode(want = "") {
  const agy = state.agent === "Antigravity";
  if (state.agent !== "Claude" && !agy) { forwardKey("shift+tab"); return; }
  if (cycling || TEST) return;
  cycling = true;
  try {
    for (let k = 0; k < 6; k++) {
      if (!(await rexSeq([["send-key", "-b", target, "shift+tab"]]))) break;
      await Bun.sleep(300);
      const sc = dropPadding(plainText(await outOf([REX, ...rs(), "capture", "-b", target, "--trim"])));
      const f = agy ? readAgyFoot(sc) : readFoot(sc);
      if (f.mode) foot = { ...foot, mode: f.mode, extras: f.extras };
      if (prompt || !want || foot.mode.startsWith(want)) break;
    }
  } finally { cycling = false; }
  if (!prompt) { S.flash = foot.mode ? `Mode: ${agy ? foot.mode : modeLabel(foot.mode).replace(/^\S+ /, "")}` : "Mode changed"; S.flashUntil = Date.now() + 2500; }
  S.lastFrame = ""; draw();
}
export let suggestion = "";
export let agentError = "";
export function pollPrompt() {
  if (capBusy || Date.now() - lastCap < (busy() || panel ? 900 : 2500) || !target) return;
  capBusy = true; lastCap = Date.now();
  outOf([REX, ...rs(), "capture", "-b", target, "--format", "vt", "--trim"]).then((raw) => {
    const vt = dropPadding(raw);
    const t = plainText(vt);
    // Codex shows a failed request ("■ …") on screen only; it never reaches the transcript.
    const err = state.agent === "Codex" ? codexError(t) : state.agent === "Antigravity" ? agyError(t) : "";
    if (err !== agentError) { agentError = err; S.lastFrame = ""; draw(); }
    const sg = readSuggestion(vt);
    if (sg !== suggestion) { suggestion = sg; S.lastFrame = ""; }
    if (state.agent === "Antigravity") {
      const m0 = agyModel, f = readAgyFoot(t);
      if (f.mode && (f.mode !== foot.mode || agyModel !== m0)) { foot = { ...foot, mode: f.mode }; S.lastFrame = ""; }
    }
    if (state.agent === "Claude") {
      const f = readFoot(t);
      const nf = { mode: f.mode || foot.mode, extras: f.mode ? f.extras : foot.extras, ctx: f.ctx, compacting: f.compacting };
      if (JSON.stringify(nf) !== JSON.stringify(foot)) { foot = nf; S.lastFrame = ""; }
    }
    const mine = () => state.msgs.filter((m) => m.role === "user").map((m) => splitMemo(m.text).text.trim()).filter(Boolean);
    const np = Date.now() < promptHold ? null : parsePrompt(t) ?? (state.agent === "Claude" ? parseRewind(t) ?? parseArrowMenu(t) ?? parseKeyChoice(t)
      : state.agent === "Antigravity" ? parseArrowMenu(t) : state.agent === "Codex" ? parseCodexBrowse(vt, mine()) : null);
    if (JSON.stringify(np) !== JSON.stringify(prompt)) {
      if (np && !prompt && np.kind !== "keys") notify(`${state.agent} needs you`, np.question[0] || np.options.map((o) => o.label).join(" / "));
      prompt = np; S.lastFrame = ""; draw();
    }
    const hs = !np && state.agent === "Claude" ? parseHistorySearch(t) : null;
    let pn = np ? null : hs ?? parsePanel(t);
    // Your editor, opened from the agent's own Ctrl+G, fills its pane: say where it is rather than
    // show it as a panel no key here can drive. When it closes, what you wrote comes to the field.
    if (pn && editorIn) pn = editorPanel(editorIn);
    else if (pn && !hs && !np && !pn.hint) void findEditor();
    else if (!pn && editorIn) { editorIn = ""; setTimeout(() => { void takeDraft(); }, 300); }
    // The search ends with the match in Claude's input: bring it into the field.
    if (histOpen && !hs) setTimeout(() => { void takeDraft(true); }, 300);
    histOpen = !!hs;
    if (JSON.stringify(pn) !== JSON.stringify(panel)) { panel = pn; S.lastFrame = ""; draw(); }
  }).catch(() => {}).finally(() => { capBusy = false; });
}
// An editor the agent opened (Ctrl+G in its own pane): its name while it's open.
export let editorIn = "";
let editorLooking = 0;
const EDITORS = /^(n?vim?|view|nano|pico|emacs(client)?|micro|hx|helix|kak|joe|ne|mg|code|cursor|subl|zed)$/;
export const editorPanel = (name: string): Panel => ({ lines: [
  `${name} is open in ${state.agent}'s pane.`,
  "Finish there: tap ‹ Terminal, save and quit.",
  "Your text then comes back to this field.", "",
  "Ctrl+G here opens your editor in chat mode.",
], hint: "" });
// The agent's own children are where its editor runs; one look per few seconds while a panel is up.
async function findEditor() {
  if (!sourcePid || Date.now() - editorLooking < 3000) return;
  editorLooking = Date.now();
  const kids = new Map<number, { pid: number; comm: string }[]>();
  for (const line of (await outOf(["ps", "-axo", "pid=,ppid=,comm="])).split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    if (!kids.has(+m[2])) kids.set(+m[2], []);
    kids.get(+m[2])!.push({ pid: +m[1], comm: m[3].split("/").pop() || "" });
  }
  const q = [sourcePid];
  while (q.length) for (const c of kids.get(q.shift()!) || []) {
    if (EDITORS.test(c.comm)) { editorIn = c.comm; panel = editorPanel(c.comm); S.lastFrame = ""; draw(); return; }
    q.push(c.pid);
  }
}
// Ctrl+G: the message goes to your editor ($VISUAL, $EDITOR, else vi) in this pane, and comes back
// to the field when you save and quit. The view hands the terminal over meanwhile.
let editing = false;
export async function editInEditor() {
  if (editing) return;
  editing = true;
  const dir = join(HOME, ".cache", "rex-chat");
  const f = join(dir, `message-${process.pid}.md`);
  try { mkdirSync(dir, { recursive: true }); writeFileSync(f, S.input); } catch { editing = false; return; }
  S.suspended = true;
  process.stdout.write(CLEAR_IMAGES.replace("d=a", "d=A") + E + "<u" + E + "?2004l" + E + "?1004l" + E + "?1002l" + E + "?1006l" + E + "?1049l" + E + "?25h");
  process.stdin.setRawMode?.(false); process.stdin.pause();
  const ed = process.env.VISUAL || process.env.EDITOR || "vi";
  try { await Bun.spawn(["sh", "-c", `${ed} "$1"`, "sh", f], { stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited; } catch {}
  process.stdin.setRawMode?.(true); process.stdin.resume();
  process.stdout.write(E + "?1049h" + E + "2J" + E + "?1002h" + E + "?1006h" + E + "?1004h" + E + "?2004h" + E + ">1u");
  try { S.input = readFileSync(f, "utf8").replace(/\s+$/, ""); unlinkSync(f); } catch {}
  S.suspended = false; editing = false; S.lastFrame = ""; draw();
}
// Codex's Esc twice, from chat mode: it opens Codex's browsing of your messages, shown as a question.
export function codexRewind() {
  if (state.working) { S.flash = "Codex is working: stop it first (Ctrl+C), then /rewind"; S.flashUntil = Date.now() + 3000; return; }
  if (!state.msgs.some((m) => m.role === "user")) { S.flash = "Nothing to go back to yet"; S.flashUntil = Date.now() + 2500; return; }
  // Its browsing shows a moment after the second Esc: look twice.
  rexSeq([["send-key", "-b", target, "escape"], 250, ["send-key", "-b", target, "escape"]]).then(() => { for (const ms of [300, 1000]) setTimeout(() => { lastCap = 0; pollPrompt(); }, ms); });
}
// Move the agent's highlighted option to the chosen one with arrow keys, then press Enter:
// that works the same in Claude Code and Codex menus.
export let rewindPick = "";
// "Type something else", "Write-in…", "Other", "No, and tell Claude what to do differently".
export const WRITE_IN = /type something|something else|write-in|^other\b|tell \w+ what to do|in your own words/i;
export function answerInWords(text: string) {
  if (!prompt) return;
  const k = prompt.options.findIndex((o) => WRITE_IN.test(o.label));
  // Claude's permission prompts take words with "No" (Tab amends the highlighted choice): "No, <words>".
  const no = prompt.amend ? prompt.options.findIndex((o) => /^No\b/.test(o.label)) : -1;
  if (k < 0 && no >= 0) {
    const d = no - prompt.cur;
    rexSeq([...Array(Math.abs(d)).fill(d > 0 ? "down" : "up").map((key) => ["send-key", "-b", target, key]), ["send-key", "-b", target, "tab"], 400, ["send", "-b", target, "--", text.trim()], 350, ["send-key", "-b", target, "enter"]]);
    S.input = ""; S.flash = `Told ${state.agent}: ${short(text.trim(), 50)}`; S.flashUntil = Date.now() + 2500;
    prompt = null; promptHold = Date.now() + 1200; S.lastFrame = "";
    return;
  }
  if (k < 0) { S.flash = "Pick an option first (tap it or press its number), or Esc to cancel"; S.flashUntil = Date.now() + 3500; S.lastFrame = ""; return; }
  S.input = "";
  choosePrompt(k);
  // The write-in field opens a moment after the option is picked.
  setTimeout(() => { rexSeq([["send", "-b", target, "--", text.trim()], 350, ["send-key", "-b", target, "enter"]]); }, 600);
}
export function choosePrompt(k: number) {
  if (!prompt) return;
  const o = prompt.options[k];
  if (prompt.kind === "keys" || prompt.kind === "browse") {
    // A one-key choice takes its key; Codex's browsing moves its highlight with ← and → and rewinds
    // with Enter, putting that message back in its input, from where it comes to the field.
    const d = k - prompt.cur;
    rexSeq(prompt.kind === "keys" ? [["send-key", "-b", target, String(o.n)]] : [...Array(Math.abs(d)).fill(d > 0 ? "right" : "left"), "enter"].map((key) => ["send-key", "-b", target, key]));
    // Codex puts the message back in its input a moment after the rewind; look a few times.
    if (prompt.kind === "browse") setTimeout(async () => { for (const ms of [0, 400, 800, 1200]) { await Bun.sleep(ms); await takeDraft(); if (S.input) break; } }, 600);
    S.flash = prompt.kind === "keys" ? `Chose: ${short(o.label, 50)}` : `Going back to: ${short(o.label, 50)}`; S.flashUntil = Date.now() + 2000;
    prompt = null; promptHold = Date.now() + 1200; S.lastFrame = "";
    return;
  }
  if (prompt.kind === "rewind") rewindPick = o.label === "(current)" ? "" : o.label;
  else if (rewindPick && /^Restore.*conversation/.test(o.label)) {
    // The thread goes back with Claude: the chosen message and everything after it leave, and the
    // message comes back to the field (Claude puts it in its own input; it's taken from there).
    const q = rewindPick.replace(/…$/, "").trim().slice(0, 40);
    const i = state.msgs.map((m) => m.role === "user" && m.text.replace(/\s+/g, " ").trim().startsWith(q)).lastIndexOf(true);
    if (i >= 0 && source instanceof ClaudeSource) source.rewindTo(i);
    rewindPick = "";
    setTimeout(() => { takeDraft(); }, 900);
  } else if (rewindPick && /Never mind|Summarize|^Restore code$/.test(o.label)) rewindPick = "";
  const d = k - prompt.cur;
  const moves = Array(Math.abs(d)).fill(d > 0 ? "down" : "up");
  // A checkbox ticks with Space in Claude Code and Antigravity; Enter would move on (or submit an
  // empty answer), so the question stays open until you tap Next.
  if (prompt.multi && /^\[/.test(o.label)) {
    rexSeq([...moves, "space"].map((key) => ["send-key", "-b", target, key]));
    S.flash = `${/^\[ \]/.test(o.label) ? "Ticked" : "Unticked"}: ${short(o.label.replace(/^\[.\]\s*/, ""), 50)}`; S.flashUntil = Date.now() + 2000;
    prompt.cur = k; S.lastFrame = ""; return;
  }
  rexSeq([...moves, "enter"].map((key) => ["send-key", "-b", target, key]));
  S.flash = `Chose: ${short(prompt.options[k].label, 50)}`; S.flashUntil = Date.now() + 2000;
  prompt = null; promptHold = Date.now() + 1200; S.lastFrame = "";
}
// Moves on from a question of checkboxes: Antigravity submits with Enter; Claude goes to its next
// question (or its Submit page) with Right.
export function promptDone() {
  if (!prompt) return;
  const key = /enter submit/i.test(prompt.hint || "") ? "enter" : "right";
  rexSeq([["send-key", "-b", target, key]]);
  if (key === "enter") { prompt = null; promptHold = Date.now() + 1200; }
  S.lastFrame = "";
}
export function stopAgent() {
  // The agent puts the interrupted message back in its own input; bring it back here instead.
  rexSeq([["send-key", "-b", target, "escape"], 300, ["send-key", "-b", target, "ctrl+u"]]);
  const mine = [...state.msgs].reverse().find((m) => m.role === "user");
  if (!S.input && mine && state.since && (mine.at ?? 0) >= state.since - 2000) S.input = splitAttachments(mine.text).text;
  S.flash = "Stopped"; S.flashUntil = Date.now() + 2000;
}

// ----- search -----
export let searchMode = false;
export const search = { q: "", idx: 0, count: 0, jump: false };

// ----- notifications while you're in another tab -----
export let focused = true, wasWorking = false;
export function notify(title: string, body: string) {
  if (focused) return;
  const b = short(body.replace(ESC_RE, ""), 120).replace(/[\x00-\x1f;]/g, " ");
  process.stdout.write(`\x1b]9;${title}: ${b}\x07\x1b]777;notify;${title};${b}\x07`);
}

export type Sel = { ax: number; ay: number; bx: number; by: number };
export let sel: Sel | null = null;
export let drag: { x: number; y: number; moved: boolean } | null = null;
export let lastClick = { at: 0, x: 0, y: 0 };
export function selRange(s: Sel) {
  const a = s.ay < s.by || (s.ay === s.by && s.ax <= s.bx);
  return a ? { x0: s.ax, y0: s.ay, x1: s.bx, y1: s.by } : { x0: s.bx, y0: s.by, x1: s.ax, y1: s.ay };
}
export function selText(s: Sel): string {
  const { x0, y0, x1, y1 } = selRange(s);
  const lines: string[] = [];
  for (let y = y0; y <= y1; y++) {
    const cells = screenCells[y - 1] || [];
    const a = y === y0 ? x0 - 1 : 0, b = y === y1 ? x1 : cells.length;
    lines.push(cells.slice(a, b).join("").replace(/\s+$/, ""));
  }
  // Rows after the first carry the bubble's indent; drop the indent they share.
  const rest = lines.slice(1).filter((l) => l.trim());
  const ind = rest.length ? Math.min(...rest.map((l) => l.match(/^ */)![0].length)) : 0;
  return [lines[0].trimStart(), ...lines.slice(1).map((l) => l.slice(ind))].join("\n").replace(/\n+$/, "");
}
export function searchOverlay(): string {
  if (!searchMode || !search.q || preview) return "";
  const q = search.q.toLowerCase();
  let out = "";
  for (let y = threadRows[0]; y <= threadRows[1]; y++) {
    const cells = screenCells[y - 1]; if (!cells) continue;
    const row = cells.map((c) => (c === "" ? "\u0001" : c)).join("").toLowerCase();
    for (let i = row.indexOf(q); i >= 0; i = row.indexOf(q, i + q.length))
      out += fillRect(FOUND(), y, i + 1, q.length) + `${E}${y};${i + 1}H\x1b[48;2;255;214;10m\x1b[38;2;0;0;0m${cells.slice(i, i + q.length).join("")}${C.reset}`;
  }
  return out;
}
// Tap-to-select's ends as a screen selection, clipped to the thread when scrolled partly away.
function pickSel(): Sel | null {
  const pk = S.pick;
  if (!pk?.a) return null;
  const b = pk.b ?? pk.a;
  let ya = lineRow(pk.a.key, pk.a.dl), yb = lineRow(b.key, b.dl);
  if (ya === null || yb === null) return null;
  let xa = pk.a.x, xb = b.x;
  if (ya > yb || (ya === yb && xa > xb)) { [ya, yb] = [yb, ya]; [xa, xb] = [xb, xa]; }
  const [t0, t1] = threadRows;
  if (yb < t0 || ya > t1) return null;
  if (ya < t0) { ya = t0; xa = 1; }
  if (yb > t1) { yb = t1; xb = 999; }
  return { ax: xa, ay: ya, bx: xb, by: yb };
}
// The text a selection ends on, found in the message itself; null when it can't be.
function spanOf(key: string, a: { cells: string[]; x: number }, b: { cells: string[]; x: number }): string | null {
  const ref = S.pick?.ref.key === key ? S.pick.ref : [...rowRef.values()].find((r) => r.key === key);
  return ref ? sourceSpan(plainOf(ref), a, b) : null;
}
export function copyPick() {
  const pk = S.pick;
  if (!pk?.a) return;
  const b = pk.b ?? pk.a;
  const s = pickSel();
  copyText(spanOf(pk.ref.key, pk.a, b) ?? (s ? selText(s) : ""));
}
// A tap while selecting: the first marks the start, later ones move the end.
function pickTap(x: number, y: number) {
  const pk = S.pick!, at = rowDl.get(y);
  if (!at || at.key !== pk.ref.key) { S.flash = "Tap inside the message you're selecting"; S.flashUntil = Date.now() + 2500; return; }
  const cells = screenCells[y - 1] || [];
  const w = wordAt(cells, x);
  if (!w) return;
  // First tap: where to start. Second: where to stop. A third starts over.
  if (!pk.a || pk.done) { pk.a = { ...at, x: w.c0, cells }; pk.b = { ...at, x: w.c1, cells }; pk.done = false; return; }
  pk.done = true;
  // The end snaps to the far side of its word, whichever way it lies from the start.
  const ya = lineRow(pk.a.key, pk.a.dl) ?? 0, before = y < ya || (y === ya && x < pk.a.x);
  if (before) { pk.b = { ...pk.a, x: wordAt(pk.a.cells, pk.a.x)?.c1 ?? pk.a.x }; pk.a = { ...at, x: w.c0, cells }; }
  else pk.b = { ...at, x: w.c1, cells };
}
export function selectionOverlay(): string {
  const cur = pickSel() ?? sel;
  if (!cur || preview) return searchOverlay();
  const { x0, y0, x1, y1 } = selRange(cur);
  const hi = T === DARK ? "48;2;38;79;140" : "48;2;179;215;255";
  let out = "";
  for (let y = y0; y <= y1; y++) {
    const cells = screenCells[y - 1] || [];
    // Only around the text: not the bubble's padding or the rest of the screen row.
    const lo = cells.findIndex((c) => c && c !== " " && c !== "\u00a0") + 1;
    let hi2 = cells.length; while (hi2 > 0 && (!cells[hi2 - 1] || cells[hi2 - 1] === " ")) hi2--;
    if (!lo) continue;
    const a = Math.max(y === y0 ? x0 : 1, lo), b = Math.min(y === y1 ? x1 : cells.length, cells.length, hi2);
    if (b < a) continue;
    out += fillRect(SELECT(), y, a, b - a + 1) + `${E}${y};${a}H\x1b[${hi}m${fg(T.text)}${cells.slice(a - 1, b).map((c) => c || "").join("")}${C.reset}`;
  }
  return out + searchOverlay() + `${E}?25l`;
}
export function copyText(t: string) {
  t = t.replace(/\u00a0/g, " "); // link icon slots
  if (!t) return;
  // OSC 52 reaches the clipboard of whichever device is showing the pane (phone included);
  // pbcopy covers the Mac in case the terminal ignores OSC 52.
  process.stdout.write(`\x1b]52;c;${Buffer.from(t).toString("base64")}\x07`);
  if (process.platform === "darwin") { try { Bun.spawnSync(["pbcopy"], { stdin: Buffer.from(t) }); } catch {} }
  const n = t.split("\n").length;
  S.flash = n > 1 ? `Copied ${n} lines` : t.length > 40 ? `Copied ${t.length} characters` : `Copied “${t}”`;
  S.flashUntil = Date.now() + 1800;
}
// The code or table card under a click. Cards with the same label are numbered ("… copy (2)"), so
// the longest label found at the click is the card's own, not one that only starts the same way.
export function chipAt(x: number, y: number): string | null {
  const cells = screenCells[y - 1]; if (!cells) return null;
  const row = cells.map((c) => (c === "" ? "\u0001" : c)).join("");
  let best: [string, string] | null = null;
  for (const [label, content] of chips) {
    for (let i = row.indexOf(label); i >= 0; i = row.indexOf(label, i + 1))
      if (x - 1 >= i && x - 1 < i + label.length && (!best || label.length > best[0].length)) best = [label, content];
  }
  return best ? best[1] : null;
}
// A click on a code/table card copies it; a click on a link opens it on the device you're using.
export function clickText(x: number, y: number): boolean {
  const cells = screenCells[y - 1]; if (!cells) return false;
  const row = cells.map((c) => (c === "" ? "\u0001" : c)).join("");
  const at = (i: number, len: number) => x - 1 >= i && x - 1 < i + len;
  const card = chipAt(x, y);
  if (card !== null) { copyText(card); return true; }
  for (const [label, body] of moreRows) { const i = row.indexOf(label); if (i >= 0 && at(i, label.length)) { openCode.add(body); memo.clear(); S.lastFrame = ""; draw(); return true; } }
  for (const m of row.matchAll(/https?:\/\/[^\s\u0001)\]>"']+/g)) if (at(m.index!, m[0].length)) {
    // On a wrapped link this row holds only its start; the message has all of it.
    const full = (rowMsg.get(y)?.match(/https?:\/\/[^\s)\]>"']+/g) || []).find((u) => u.startsWith(m[0]) && u.length > m[0].length);
    openLink((full || m[0]).replace(/[.,;:]+$/, "")); return true;
  }
  for (const [text, url] of links) { let i = row.indexOf(text); while (i >= 0) { if (at(i, text.length)) { openLink(url); return true; } i = row.indexOf(text, i + 1); } }
  // A long link wraps, and its later lines don't start with https://: take the word under the tap
  // (or just right of a link icon) and open the message's link that contains it.
  const msg = rowMsg.get(y);
  if (msg) {
    const word = (c: string) => !!c && !/[\s\u0001\u00a0]/.test(c);
    let i = x - 1;
    while (i < row.length && i < x + 2 && !word(row[i])) i++;
    if (word(row[i])) {
      let a = i, b = i;
      while (a > 0 && word(row[a - 1])) a--;
      while (b < row.length - 1 && word(row[b + 1])) b++;
      const w = row.slice(a, b + 1).replace(/[.,;:]+$/, "");
      // Only a real piece of a wrapped link: it starts the link, or joins the line above or below to make part of it.
      const words = (r: number) => (screenCells[r - 1] || []).join("").replace(/[\u00a0]/g, " ").trim().split(/\s+/);
      const prev = words(y - 1).pop() || "", next = words(y + 1)[0] || "";
      const url = (msg.match(/https?:\/\/[^\s)\]>"']+/g) || []).find((u) => u.includes(w) && (/^https?:/.test(w) || (a === row.search(/\S/) && u.includes(prev + w)) || (b === row.trimEnd().length - 1 && u.includes(w + next))));
      if (url) { openLink(url.replace(/[.,;:]+$/, "")); return true; }
      // A file or folder the reply names: a full path, or a bare name in a folder it names.
      const named = namedFiles(msg), t = w.replace(/^[`'"(]+|[`'")]+$/g, "");
      const full = t.replace(/\\ /g, " ").replace(/^~/, HOME).replace(/\/+$/, "");
      let path = named.get(t) ?? named.get(full) ?? (/^(~|\/)/.test(t) && msg.includes(t) && existsSync(full) ? full : undefined);
      // A path too long for its row wraps: the piece under the tap, joined to the row above or below,
      // is part of one the reply names.
      if (!path && t.length > 1) {
        const pv = prev.replace(/^[`'"(]+/, ""), nx = next.replace(/[`'").,;:]+$/, "");
        const hit = [...new Set([...(msg.match(PATH_RE) || []), ...(msg.match(DIR_RE) || [])])]
          .find((p) => p !== t && p.includes(t) && (p.startsWith(t) || (a === row.search(/\S/) && p.includes(pv + t)) || (b === row.trimEnd().length - 1 && p.includes(t + nx))));
        const f = hit?.replace(/^file:\/\//, "").replace(/\\ /g, " ").replace(/^~/, HOME).replace(/[.,;:)`'"]+$/, "").replace(/\/+$/, "");
        if (f && existsSync(f)) path = f;
      }
      if (path) { void openFile(path); return true; }
    }
  }
  return false;
}
export function openLink(url: string) {
  void rexOpen([url]);
  S.flash = `Opening ${short(url, 50)}`; S.flashUntil = Date.now() + 2000;
}
export let fieldDrag = false;
export let inputChunk = 0, pressChunk = -1;
export function onMouse(b: number, x: number, y: number, press: boolean) {
  let tapRef: MsgRef | null = null;
  // Right-click on a message opens its sheet, the Mac's way to the same menu.
  if (b === 2 && press && !preview && rowRef.has(y)) { S.sheetFor = rowRef.get(y)!; S.lastFrame = ""; return; }
  // Left button: press starts a possible selection, motion extends it, release copies or clicks.
  if (!preview && (b === 0 || b === 32)) {
    if (b === 0 && press) {
      const onBtn = rowActs.some((a) => a.btn && a.row === y && x >= a.c0 && x <= a.c1);
      if (!onBtn && clickField(x, y, false)) { fieldDrag = true; draw(); return; }
      drag = { x, y, moved: false }; pressChunk = inputChunk; if (sel) { sel = null; S.lastFrame = ""; } return;
    }
    if (fieldDrag) { if (b === 32) { const a = anchor ?? cur; if (clickField(x, y, false)) { setAnchor(a === cur ? null : a); draw(); } } else fieldDrag = false; return; }
    if (b === 32 && drag) { if (Math.abs(x - drag.x) >= 2 || y !== drag.y) drag.moved = true; if (drag.moved) sel = { ax: drag.x, ay: drag.y, bx: x, by: y }; return; }
    if (b === 0 && !press) {
      const d = drag; drag = null;
      if (d?.moved && sel) {
        const { x0, y0, x1, y1 } = selRange(sel), ra = rowDl.get(y0), rb = rowDl.get(y1);
        const span = ra && rb && ra.key === rb.key ? spanOf(ra.key, { cells: screenCells[y0 - 1] || [], x: x0 }, { cells: screenCells[y1 - 1] || [], x: x1 }) : null;
        copyText(span ?? selText(sel)); return;
      }
      const dbl = Date.now() - lastClick.at < 450 && Math.abs(x - lastClick.x) <= 2 && y === lastClick.y;
      lastClick = { at: Date.now(), x, y };
      // A touch screen's tap on a message opens its sheet (a phone's hold is the terminal's own
      // text selection, and never reaches here); with a mouse, double-click copies as before.
      if (pressChunk === inputChunk) tapRef = rowRef.get(y) ?? null;
      else if (dbl && rowMsg.has(y) && chipAt(x, y) === null) { copyText(rowMsg.get(y)!.trim()); return; }
      press = true; // fall through to the click actions below
    }
  }
  if (!press) return;
  const W = process.stdout.columns || 80;
  if (b >= 64 && b <= 67) {
    const fwd = b === 65 || b === 67;
    if (preview) { swipePage(fwd, b === 64 || b === 65); return; }
    // The rest of a burst that closed the viewer is ignored, not used to scroll.
    if (wheelSwallow && !wheelBurstStart()) return;
    const st = stackHits.find((h) => y >= h.r0 && y <= h.r1 && x >= h.c0 && x <= h.c1);
    if (st && (b === 66 || b === 67)) { const n = st.imgs.length; stackFront.set(st.key, ((stackFront.get(st.key) ?? 0) + (fwd ? 1 : n - 1)) % n); return; }
    if (panelOpen() && (b === 64 || b === 65) && panelSpan && y >= panelSpan.r0 && y <= panelSpan.r1) { panelWheel(b === 64); return; }
    if (b === 64) S.scroll += 3; else if (b === 65) S.scroll = Math.max(0, S.scroll - 3);
    return;
  }
  if (b !== 0) return;
  if (preview) {
    const Hh = process.stdout.getWindowSize?.()?.[1] || process.stdout.rows || 24;
    if ((y <= 2 && x <= Math.max(16, W / 3)) || y >= Hh - 3) { preview = null; return; }
    if (preview.imgs.length > 1 && x < W / 3) preview.idx = (preview.idx + preview.imgs.length - 1) % preview.imgs.length;
    else if (preview.imgs.length > 1 && x > (W * 2) / 3) preview.idx = (preview.idx + 1) % preview.imgs.length;
    else preview = null;
    return;
  }
  if (y === 1 && x <= 14) return quit();
  const act = rowActs.find((a) => a.row === y && x >= a.c0 && x <= a.c1);
  if (S.pick && !act?.sheet && y >= threadRows[0] && y <= threadRows[1]) { pickTap(x, y); S.lastFrame = ""; return; }
  // While the sheet is open, a tap anywhere else closes it; a link or photo tapped then still opens.
  if (S.sheetFor && !act?.sheet) { S.sheetFor = null; S.lastFrame = ""; tapRef = null; }
  if (act) { act.fn(); S.lastFrame = ""; return; }
  if (clickText(x, y)) return;
  const h = hits.find((h) => y >= h.r0 && y <= h.r1 && x >= h.c0 && x <= h.c1);
  if (h) { openPhotos(h.imgs); return; }
  if (tapRef) { S.sheetFor = tapRef; S.lastFrame = ""; }
}
// Photos open in the device's own viewer (Quick Look on iPhone, Preview on a Mac): rex open
// copies the file to whichever device is showing this pane.
// Ctrl+O keeps the built-in viewer, which also takes over if the device can't open them.
export async function openPhotos(imgs: Img[]) {
  const files = imgs.map((im) => (existsSync(im.src) ? im.src : im.png)).filter((f) => existsSync(f));
  if (!files.length) return;
  S.flash = VIDEO_EXT.test(files[0]) ? "Opening video…" : "Opening photo…"; S.flashUntil = Date.now() + 3000;
  // One photo at a time: iOS shows only the last of several files, so the tapped one goes alone.
  if (await rexOpen([files[0]])) { preview = { imgs, idx: 0 }; S.flash = ""; S.lastFrame = ""; draw(); }
}
// Any other file opens the same way, in the device's default app for it.
export async function openFile(path: string) {
  if (!existsSync(path)) { S.flash = "That file is gone"; S.flashUntil = Date.now() + 3000; draw(); return; }
  S.flash = "Opening " + (path.split("/").pop() || "file") + "…"; S.flashUntil = Date.now() + 3000; draw();
  if (await rexOpen([path])) { S.flash = "Couldn't open it: no device is showing this pane"; S.flashUntil = Date.now() + 4000; }
  else S.flash = "";
  S.lastFrame = ""; draw();
}
// An error anywhere (drawing, a click, a bad transcript line) must not close the chat:
// log it and carry on with a fresh frame.
export let crashes = 0;
export function survive(e: any) {
  try {
    mkdirSync(join(HOME, ".local/state/rex-chat"), { recursive: true });
    require("fs").appendFileSync(join(HOME, ".local/state/rex-chat/crash.log"), `${new Date().toISOString()} ${e?.stack || e}\n`);
  } catch {}
  S.lastFrame = "";
  // A fault that repeats every frame would spin forever; give up cleanly after a burst.
  if (++crashes > 50) bye();
}
// Mirror the agent pane's title (the task name Claude sets) so the sidebar entry doesn't change.
export let agentTitle = "", titleAt = 0, titleBusy = false;
export function refreshTitle() {
  if (titleBusy || Date.now() - titleAt < (busy() ? 2000 : 8000)) return;
  titleAt = Date.now(); titleBusy = true;
  outOf([REX, ...rs(), "block", "call", "-b", target, "title"]).then((o) => {
    const t = JSON.parse(o || "{}").title;
    if (typeof t === "string") agentTitle = t;
  }).catch(() => {}).finally(() => { titleBusy = false; });
}
// Mirror the agent pane's program status (OSC 7501: working, blocked, done...) onto this pane, so Rex
// keeps showing its indicator on the tab and in the session picker while the agent's pane is hidden.
// Only a record that changed is sent again: Rex drops "done" once you've looked, and resending an
// unchanged one would bring the dot back.
export let statusAt = 0, statusWorking = false, statusBusy = false;
export const statusSent = new Map<string, string>();
export function refreshStatus() {
  if (TEST || statusBusy) return; // a look-only view must not mark the pane it runs in
  if (state.working !== statusWorking) { statusWorking = state.working; statusAt = 0; } // a turn starting or ending shows at once
  if (Date.now() - statusAt < (busy() ? 2000 : 8000)) return;
  statusAt = Date.now(); statusBusy = true;
  outOf([REX, ...rs(), "block", "call", "-b", target, "program_status"]).then((o) => {
    const recs: any[] = JSON.parse(o || "{}").records;
    if (!Array.isArray(recs)) return;
    const b64 = (t: string) => Buffer.from(t, "utf8").toString("base64");
    let out = "";
    const seen = new Set<string>();
    for (const r of recs) {
      if (!/^(idle|working|done|blocked|error)$/.test(String(r.state))) continue;
      const id = typeof r.id === "string" ? r.id : "";
      const pairs = [`state=${r.state}`];
      if (id) pairs.push(`id=${id}`);
      if (typeof r.kind === "string" && /^[a-z]+$/.test(r.kind)) pairs.push(`kind=${r.kind}`);
      if (Number.isInteger(r.progress)) pairs.push(`progress=${r.progress}`);
      const app = String(r.app || r.effective_app || "");
      if (/^[A-Za-z0-9._-]+$/.test(app)) pairs.push(`app=${app}`);
      if (r.title) pairs.push(`title=${b64(String(r.title).slice(0, 200))}`);
      if (r.msg) pairs.push(`msg=${b64(String(r.msg).slice(0, 1500))}`);
      const seq = `\x1b]7501;${pairs.join(":")}\x1b\\`;
      seen.add(id);
      if (statusSent.get(id) !== seq) { statusSent.set(id, seq); out += seq; }
    }
    for (const id of [...statusSent.keys()]) if (!seen.has(id)) { statusSent.delete(id); out += `\x1b]7501;state=clear${id ? `:id=${id}` : ""}\x1b\\`; }
    if (out) process.stdout.write(out);
  }).catch(() => {}).finally(() => { statusBusy = false; });
}
export let freedAt = 0;

export function loop() {
  tick++;
  if (Date.now() - freedAt > 15000) { freedAt = Date.now(); const f = freeIdlePics(); if (f) process.stdout.write(f); }
  refreshTitle();
  refreshStatus();
  try {
    refreshSource();
    if (source) state = source.poll();
    // A turn that failed with an on-screen error is over, whatever the transcript says.
    if (agentError && state.agent === "Antigravity" && state.working) state = { ...state, working: false };
  } catch (e: any) { state.note = String(e?.message || e).slice(0, 80); }
  if (prompt && state.note.startsWith("Waiting for you")) state.note = "";
  pollPrompt();
  if (wasWorking && !state.working) {
    const last = state.msgs[state.msgs.length - 1];
    if (last?.role === "agent") notify(`${state.agent} replied`, prose(last.text).join(" "));
  }
  wasWorking = state.working;
  try { draw(); } catch (e) { survive(e); }
}
