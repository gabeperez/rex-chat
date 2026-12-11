// Runs before any test file: point HOME at an empty folder before src/state.ts reads it.
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

process.env.HOME = mkdtempSync(join(tmpdir(), "rexchat-test-"));
