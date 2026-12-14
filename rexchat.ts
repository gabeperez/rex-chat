#!/usr/bin/env bun
// rexchat: a chat-only view of a Claude Code, Codex or Antigravity CLI running in a Rex pane.
// It reads the agent's own transcript, so the agent keeps running untouched underneath.
//   rexchat view --target BLOCK   the chat view, drawn in this terminal
//   rexchat dump --target BLOCK   print what was parsed from the agent pane, without drawing
//   rexchat media --target BLOCK  the media pane: the photos, videos, files and links, for under the pane
// The code lives in src/; README.md says what each file holds.
import { dump, startView } from "./src/app.ts";
import { initGraphics } from "./src/gfx.ts";
import { startStrip } from "./src/strip.ts";
import { TEST, setTarget } from "./src/state.ts";
import { applyTheme } from "./src/theme.ts";

if (TEST && process.env.REXCHAT_EXIT_AFTER) setTimeout(() => process.exit(0), +process.env.REXCHAT_EXIT_AFTER);
const args = process.argv.slice(2);
const target = args[args.indexOf("--target") + 1];
if (!["view", "dump", "media", "strip"].includes(args[0]) || !target || args.indexOf("--target") < 0) {
  console.error("usage: rexchat view|dump|media --target BLOCK_ID");
  process.exit(2);
}
setTarget(target);
applyTheme();
await initGraphics();
if (args[0] === "dump") await dump();
else if (args[0] === "media" || args[0] === "strip") startStrip();
else startView();
