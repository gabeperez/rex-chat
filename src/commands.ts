// The slash-command menu: the agent's own commands, your custom commands and skills, and chat mode's.
import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";
import { prompt, searchMode, state } from "./app.ts";
import { foreground } from "./rex.ts";
import { short } from "./sources.ts";
import { HOME, S, target } from "./state.ts";

// ----- slash commands -----
export type Cmd = { name: string; desc: string };
export let commands: Cmd[] | null = null;
export const CLAUDE_CMDS: [string, string][] = [
  ["/compact", "summarize the conversation to free space"], ["/clear", "start a fresh conversation"], ["/context", "show what's using the context"],
  ["/cost", "show token usage"], ["/model", "pick the model"], ["/resume", "resume an earlier conversation"], ["/rewind", "go back to an earlier point"],
  ["/review", "review a pull request"], ["/init", "write a CLAUDE.md for this project"], ["/memory", "edit memory files"], ["/mcp", "manage MCP servers"],
  ["/agents", "manage subagents"], ["/permissions", "view tool permissions"], ["/status", "show account and model status"], ["/usage", "show plan usage"],
  ["/todos", "show the to-do list"], ["/export", "export the conversation"], ["/help", "list commands"],
  ["/tasks", "background tasks and helpers"], ["/config", "open settings"], ["/hooks", "manage hooks"], ["/plugin", "manage plugins"],
  ["/add-dir", "add a working directory"], ["/doctor", "check the installation"], ["/theme", "change the colour theme"], ["/ide", "connect to an editor"],
];
export const CODEX_CMDS: [string, string][] = [
  ["/model", "pick the model and effort"], ["/permissions", "choose what Codex may do"], ["/approve", "review auto-review denials"], ["/status", "session settings and usage"],
  ["/new", "start a new conversation"], ["/resume", "resume an earlier conversation"], ["/fork", "branch the conversation"], ["/rename", "rename the conversation"],
  ["/compact", "summarize the conversation"], ["/review", "review changes"], ["/diff", "show the git diff"], ["/init", "write an AGENTS.md"],
  ["/mention", "mention a file"], ["/plan", "plan before acting"], ["/config", "open settings"], ["/hooks", "manage hooks"], ["/mcp", "list MCP servers"],
  ["/plugins", "manage plugins"], ["/skills", "list skills"], ["/memories", "manage memories"], ["/presets", "saved prompts and commands"],
  ["/usage", "view usage"], ["/theme", "change the theme"], ["/keymap", "remap shortcuts"], ["/statusline", "set the status line"], ["/title", "set the title"],
  ["/experimental", "experimental features"], ["/ps", "background terminals"], ["/pwd", "show the working directory"], ["/cd", "change directory"],
  ["/vim", "toggle Vim mode"], ["/ide", "include context from your editor"], ["/feedback", "send feedback"], ["/logout", "sign out"], ["/exit", "quit Codex"],
];
export const CHAT_CMDS: [string, string][] = [["/light", "chat mode: light look"], ["/dark", "chat mode: dark look"], ["/auto", "chat mode: match the terminal"], ["/plain", "chat mode: names, times and text"], ["/bluebubbles", "chat mode: message bubbles"], ["/thinking", "chat mode: show or hide thinking and steps (Ctrl+T)"], ["/mode", "switch the agent's mode (Shift+Tab); /mode plan picks one"], ["/helpers", "chat mode: the helpers and the task list"], ["/welcome", "chat mode: show or hide the quick tips"], ["/media", "show or hide the photos, videos, files and links (Ctrl+A then M)"], ["/update", "chat mode: install the newest version; /update off stops automatic updates"], ["/code", "leave chat mode"]];
export function frontDesc(file: string): string {
  try {
    const lines = readFileSync(file, "utf8").split("\n");
    const i = lines.findIndex((l) => /^description:/.test(l));
    if (i < 0) return "";
    let v = lines[i].replace(/^description:\s*/, "").trim();
    // YAML block styles (">-", "|") put the text on the indented lines that follow.
    if (/^[>|][-+]?$/.test(v) || !v) { const more: string[] = []; for (let k = i + 1; k < lines.length && /^\s+\S/.test(lines[k]); k++) more.push(lines[k].trim()); v = more.join(" "); }
    return short(v.replace(/^["']|["']$/g, ""), 70);
  } catch { return ""; }
}
// Antigravity's own commands (its menu also lists every skill, read from the skill folders below).
export const AGY_CMDS: [string, string][] = [
  ["/add-dir", "add a directory to the workspace"], ["/agents", "list custom agents"], ["/artifact", "view and review artifacts"],
  ["/boost", "deep thinking, planning and verification"], ["/browser", "browse or interact with web apps"],
  ["/btw", "ask a side question"], ["/changelog", "show release notes"], ["/clear", "start a new conversation"], ["/compact", "compact the conversation"],
  ["/config", "open settings"], ["/context", "show what's using the context"], ["/copy", "copy the last reply"], ["/credits", "show remaining credits"],
  ["/diff", "view uncommitted changes"], ["/effort", "set the reasoning effort"], ["/feedback", "send feedback"], ["/fork", "branch the conversation"],
  ["/goal", "run a long-running task until finished"], ["/grill-me", "align on a plan through an interview"],
  ["/help", "list commands"], ["/hooks", "manage hooks"], ["/learn", "save a correction or setup for later"],
  ["/mcp", "manage MCP servers"], ["/model", "pick the model"], ["/open", "open a file"],
  ["/permissions", "manage tool permissions"], ["/plan", "plan before acting"], ["/projects", "create and edit projects"], ["/rename", "rename the conversation"],
  ["/resume", "resume an earlier conversation"], ["/rewind", "rewind the conversation"], ["/schedule", "run an instruction on a schedule"],
  ["/skills", "list skills"], ["/swarm", "coordinate a swarm of agents"], ["/tasks", "view background tasks"],
  ["/teamwork", "run a team of autonomous agents"], ["/usage", "view model quota"],
];
const OURS = new Set(["/chat", "/media"]);
let agentNames = new Set<string>();
let commandsFor = "";
// Reload commands whenever the active agent changes (or finishes detection).
function ensureCommands(): Cmd[] {
  if (!commands || commandsFor !== state.agent) {
    commandsFor = state.agent;
    commands = loadCommands();
  }
  return commands;
}
// True when the agent has a command by this name (built in, or a custom command or skill of yours).
export function agentHas(name: string): boolean { ensureCommands(); return agentNames.has(name) && !OURS.has(name); }
export function loadCommands(): Cmd[] {
  const out = new Map<string, string>();
  const kind = state.agent;
  const cwd = foreground(target)?.cwd || "";
  for (const [n, d] of kind === "Codex" ? CODEX_CMDS : kind === "Claude" ? CLAUDE_CMDS : kind === "Antigravity" ? AGY_CMDS : []) out.set(n, d);
  if (kind === "Antigravity") for (const d of [
    join(HOME, ".gemini", "antigravity-cli", "builtin", "skills"),
    join(HOME, ".gemini", "antigravity-cli", "skills"),
    join(HOME, ".gemini", "skills"),
    join(HOME, ".agents", "skills"),
    cwd && join(cwd, ".gemini", "skills"),
    cwd && join(cwd, ".agents", "skills"),
  ].filter(Boolean) as string[])
    try { for (const f of readdirSync(d)) if (existsSync(join(d, f, "SKILL.md")) && !out.has("/" + f)) out.set("/" + f, frontDesc(join(d, f, "SKILL.md"))); } catch {}
  const dirs = kind === "Claude" ? [join(HOME, ".claude"), cwd && join(cwd, ".claude")] : kind === "Codex" ? [join(HOME, ".codex")] : [];
  for (const d of dirs.filter(Boolean) as string[]) {
    try { for (const f of readdirSync(join(d, kind === "Codex" ? "prompts" : "commands"))) if (f.endsWith(".md")) out.set("/" + f.slice(0, -3), frontDesc(join(d, kind === "Codex" ? "prompts" : "commands", f))); } catch {}
    if (kind === "Claude") try { for (const f of readdirSync(join(d, "skills"))) if (existsSync(join(d, "skills", f, "SKILL.md"))) out.set("/" + f, frontDesc(join(d, "skills", f, "SKILL.md"))); } catch {}
  }
  // The agent's own command (or one of yours) wins a clash: chat mode never hides one. /chat and
  // /media are chat mode's, installed into each agent by the hooks setup.
  agentNames = new Set(out.keys());
  // Codex has no command for its Esc twice; chat mode gives it this one.
  if (kind === "Codex" && !out.has("/rewind")) out.set("/rewind", "go back to an earlier message to edit it (Esc twice)");
  for (const [n, d] of CHAT_CMDS) if (!out.has(n) || OURS.has(n)) out.set(n, d);
  return [...out].map(([name, desc]) => ({ name, desc }));
}
// Files in the agent's folder for "@" mentions, as its own input offers: a few levels deep, skipping
// dot folders and dependencies, read again at most every 30 seconds.
let fileList: { cwd: string; at: number; files: string[] } | null = null;
function agentFiles(): string[] {
  if (fileList && Date.now() - fileList.at < 30000) return fileList.files;
  const cwd = foreground(target)?.cwd || "";
  if (!cwd) return [];
  const files: string[] = [];
  const walk = (rel: string, depth: number) => {
    let names: string[] = [];
    try { names = readdirSync(join(cwd, rel)); } catch { return; }
    for (const n of names.sort()) {
      if (files.length > 2000 || n.startsWith(".") || n === "node_modules" || n === "__pycache__") continue;
      const r = rel ? rel + "/" + n : n;
      let dir = false;
      try { dir = statSync(join(cwd, r)).isDirectory(); } catch { continue; }
      files.push(dir ? r + "/" : r);
      if (dir && depth < 3) walk(r, depth + 1);
    }
  };
  walk("", 0);
  fileList = { cwd, at: Date.now(), files };
  return files;
}
export const AT_TOKEN = /(^|\s)@([^\s@]*)$/;
function atMatches(): Cmd[] {
  const m = S.input.match(AT_TOKEN);
  if (!m) return [];
  const q = m[2].toLowerCase(), files = agentFiles();
  const base = (f: string) => f.replace(/\/$/, "").split("/").pop()!.toLowerCase();
  const first = files.filter((f) => base(f).startsWith(q));
  const more = files.filter((f) => !first.includes(f) && f.toLowerCase().includes(q));
  return [...first, ...more].slice(0, 6).map((f) => ({ name: "@" + f, desc: "" }));
}
export function slashMatches(): Cmd[] {
  if (searchMode || prompt) return [];
  if (!/^\/\S*$/.test(S.input)) { const a = atMatches(); if (S.menuSel >= a.length) S.menuSel = 0; return a; }
  const list = ensureCommands();
  const q = S.input.slice(1).toLowerCase();
  const first = list.filter((c) => c.name.slice(1).toLowerCase().startsWith(q));
  const more = list.filter((c) => !first.includes(c) && c.name.toLowerCase().includes(q));
  const all = [...first, ...more].slice(0, 6);
  if (S.menuSel >= all.length) S.menuSel = 0;
  return all;
}
