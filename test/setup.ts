// Runs before any test file. Tests get a throwaway home folder, so nothing reads or writes your own
// config, transcripts or reactions, and rex is a stand-in that only records its arguments, so no
// test can reach a real Rex pane.
import { mock } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "fs";
import * as os from "os";
import { join } from "path";

const home = mkdtempSync(join(os.tmpdir(), "rexchat-test-"));
process.env.HOME = home;
// Bun's os.homedir() reads the account's home, not $HOME, so replace it for src/state.ts.
mock.module("os", () => ({ ...os, default: { ...os, homedir: () => home }, homedir: () => home }));
const rex = join(home, "rex");
writeFileSync(rex, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${join(home, "rex-calls.log")}"\n`);
chmodSync(rex, 0o755);
process.env.REX_BIN = rex;
