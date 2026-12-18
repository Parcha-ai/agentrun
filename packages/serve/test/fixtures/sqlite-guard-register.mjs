// `node --import ./test/fixtures/sqlite-guard-register.mjs --test ...`: the serve package's test script (package.json) loads
// this in every test process, so node:sqlite in a test is sqlite-guard.mjs's guarded one (see there).
// registerHooks runs the hook on this thread, for a test's import and its require alike. module.register ran it on a
// loader thread that every import in the process waited on (loading dist/index.js took about twice as long) and that
// never saw a require.
// It also removes the tool keys a machine's environment may hold (ambient-tool-keys.mjs), before secrets.js reads them,
// and gives the process its own temporary folder (tmpdir-own.mjs), before anything reads os.tmpdir().
import "./ambient-tool-keys.mjs";
import "./tmpdir-own.mjs";
import { registerHooks } from "node:module";
import { resolve } from "./sqlite-guard-hooks.mjs";

registerHooks({ resolve });

// A test process in which any read of the store was missed by its read-ahead (read-ahead.ts readAheadFallbacks.missed:
// a reader built outside its snapshot made a read its list did not, and was built again inside one) exits failed, so a
// view or a timeline whose read-ahead list falls behind its build fails the suite whichever test showed it. A read ahead
// that failed is not counted here: the oracles force the old path that way.
let fallbacks;
try {
  ({ readAheadFallbacks: fallbacks } = await import("../../dist/read-ahead.js"));
} catch {
  // Not built: every test reading dist fails on its own.
}
process.on("exit", () => {
  if (!fallbacks?.missed) return;
  process.stderr.write(`read-ahead: ${fallbacks.missed} read(s) missed in this process (event=read_ahead_missed lines above); the read-ahead list must make every read its build makes\n`);
  process.exitCode = 1;
});
