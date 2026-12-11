#!/usr/bin/env bun
// rexchat: a chat-only view of a Claude Code, Codex or Antigravity CLI running in a Rex pane.
// It reads the agent's own transcript, so the agent keeps running untouched underneath.
import { BunRuntime } from "@effect/platform-bun";
import { cliProgram } from "./src/app.ts";

BunRuntime.runMain(cliProgram, { disableErrorReporting: true });
