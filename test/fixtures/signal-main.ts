// Runs under the app's runMain: prints "ready", then waits. Its finalizer does async work (like
// sending the draft back through rex) before writing the file named on the command line.
import { Effect } from "effect";
import { runMain } from "../../src/platform.ts";

const out = process.argv[2];
runMain(Effect.scoped(Effect.gen(function* () {
  yield* Effect.acquireRelease(Effect.sync(() => console.log("ready")), () => Effect.sleep("50 millis").pipe(Effect.andThen(Effect.promise(() => Bun.write(out, "finalized")))));
  yield* Effect.never;
})), { disableErrorReporting: true });
