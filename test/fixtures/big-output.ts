// Prints a large block through writeOut under the app's runMain.
import { writeOut } from "../../src/app.ts";
import { runMain } from "../../src/platform.ts";

runMain(writeOut("x".repeat(Number(process.argv[2])) + "\n"));
