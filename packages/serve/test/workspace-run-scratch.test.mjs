// The run's scratch (serve/src/workspace/run-tools.ts runHands, TMP_DIR): bash's TMPDIR is made beside the run's start,
// never before it. A run binds its hands while the mkdir is still going; a program run with that TMPDIR (an exec, a
// background start) waits for it, and a mkdir that failed fails that program in its own words. The Workspace here is
// the local one with its mkdir held by the test.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { localWorkspace } from "../dist/workspace/index.js";
import { afterScratch, runHands, TMP_DIR } from "../dist/workspace/run-tools.js";

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function scratch() {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-run-scratch-")));
  dirs.push(dir);
  const root = join(dir, "work");
  mkdirSync(root);
  return root;
}
/** The local Workspace over `root`, its mkdir of TMP_DIR answered by `held` (once `go` is called), its execs counted. */
function heldScratch(root) {
  const local = localWorkspace(root);
  let go;
  const gate = new Promise((resolve) => (go = resolve));
  const seen = { execs: 0, mkdirs: [] };
  const workspace = new Proxy(local, {
    get(target, key) {
      if (key === "mkdir") return async (dir) => {
        seen.mkdirs.push(dir);
        const how = await gate;
        if (how instanceof Error) throw how;
        return target.mkdir(dir);
      };
      if (key === "exec") return (...args) => ((seen.execs += 1), target.exec(...args));
      const value = target[key];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { workspace, seen, go: (how) => go(how) };
}
/** The claim still holds at the sweep (RunHands.sweep asks): it sweeps. */
const held = async () => true;
const soon = (promise, ms = 1_000) => Promise.race([promise, new Promise((resolve) => setTimeout(resolve, ms, "still waiting"))]);

test("scratch: the run's hands are bound while TMP_DIR's mkdir is still going; bash's exec waits for it, then runs with TMPDIR there", async () => {
  const root = scratch();
  const { workspace, seen, go } = heldScratch(root);
  const run = await soon(runHands(workspace, undefined, { mode: 2, context: ctx }));
  assert.notEqual(run, "still waiting", "runHands waited for the scratch's mkdir");
  assert.deepEqual(seen.mkdirs, [TMP_DIR], "the mkdir was asked for at the start");
  let said = "";
  const ran = run.hands.exec('printf %s "$TMPDIR"', { timeoutS: 10, onOutput: ({ data }) => (said += data) });
  assert.equal(await soon(ran, 100), "still waiting", "the exec waits for the scratch");
  assert.equal(seen.execs, 0, "no program ran before the scratch was there");
  go();
  assert.equal((await ran).exitCode, 0);
  assert.equal(said, `${run.cwd}/${TMP_DIR}`);
  await run.sweep(held);
});

test("scratch: a mkdir that failed fails the first program in its words, not the run's start; the sweep still ends", async () => {
  const { workspace, seen, go } = heldScratch(scratch());
  const run = await soon(runHands(workspace, undefined, { mode: 2, context: ctx }));
  assert.notEqual(run, "still waiting");
  go(new Error("the scratch could not be made: disk full"));
  await assert.rejects(run.hands.exec("true", { timeoutS: 10 }), /the scratch could not be made: disk full/);
  assert.equal(seen.execs, 0);
  await run.sweep(held);
});

test("scratch: a background start waits for the scratch as exec does; a process's other calls, and the file calls, go straight through", async () => {
  const calls = [];
  const processes = Object.fromEntries(["start", "read", "write", "signal", "wait", "list"].map((name) => [name, async (params) => (calls.push(name), { ok: true, value: params })]));
  const local = localWorkspace(scratch());
  const workspace = new Proxy(local, { get: (target, key) => (key === "process" ? processes : typeof target[key] === "function" ? target[key].bind(target) : target[key]) });
  let go;
  const made = new Promise((resolve) => (go = resolve));
  const scratched = afterScratch(workspace, made);
  const started = scratched.process.start({ argv: ["true"] });
  await scratched.process.read({ id: "p", stream: "stdout", offset: 0 });
  await scratched.write("a.txt", "one");
  assert.equal(await soon(started, 100), "still waiting");
  assert.deepEqual(calls, ["read"]);
  go();
  assert.deepEqual(await started, { ok: true, value: { argv: ["true"] } });
  assert.deepEqual(calls, ["read", "start"]);
  assert.equal(new TextDecoder().decode(await scratched.read("a.txt")), "one");
});
