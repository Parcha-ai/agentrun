// A run's process's command line (run-child-host.ts childArgv) carries three things, from the runner's bundle and from
// dist/ alike: its young generation capped (--max-semi-space-size, RUN_SEMI_SPACE_MIB or the runner's
// AGENTRUN_RUN_SEMI_SPACE_MIB), its OOM score raised before any other module loads (--import run-child-oom.js first,
// runner/oom-score.ts), and the secrets module it is handed its keys by (--import secrets.js), the bundle's own when it
// starts from the bundle, so it holds one instance of them. A merge that drops any of them from either mode fails here.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { childArgv, RUN_CHILD_BUNDLE, RUN_CHILD_BUNDLE_ENV, RUN_SEMI_SPACE_ENV } from "../dist/runner/run-child-host.js";
import { RUN_OOM_SCORE_ENV, runOomScore } from "../dist/runner/oom-score.js";
import { scratch } from "./support.mjs";
import { storeOn } from "./store-helpers.mjs";

const PACKAGE = fileURLToPath(new URL("../", import.meta.url));
const BUNDLE = join(PACKAGE, dirname(RUN_CHILD_BUNDLE));
const FROM_BUNDLE = pathToFileURL(`${BUNDLE}/`).href;
const LINUX = process.platform === "linux";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Each mode a runner starts its runs' processes in: the environment and where the runner itself started from. */
const MODES = {
  "bundle on (runner from the bundle)": { bundle: true, env: {}, from: FROM_BUNDLE },
  "bundle on (AGENTRUN_RUN_CHILD_BUNDLE=1)": { bundle: true, env: { [RUN_CHILD_BUNDLE_ENV]: "1" }, from: undefined },
  "bundle off (runner from dist/)": { bundle: false, env: {}, from: undefined },
  "bundle off (AGENTRUN_RUN_CHILD_BUNDLE=0 under a runner from the bundle)": { bundle: false, env: { [RUN_CHILD_BUNDLE_ENV]: "0" }, from: FROM_BUNDLE },
};

test("a run's process's command line, bundle on and off: the semi-space cap at the runner's size, the OOM score's import first, secrets.js from the bundle exactly when the bundle is on", () => {
  for (const [mode, { bundle, env, from }] of Object.entries(MODES)) {
    for (const [semi, mib] of [[undefined, 4], ["16", 16]]) {
      const argv = childArgv({ ...env, ...(semi === undefined ? {} : { [RUN_SEMI_SPACE_ENV]: semi }) }, from);
      const where = `${mode}, ${RUN_SEMI_SPACE_ENV}=${semi}: ${JSON.stringify(argv)}`;
      const root = bundle ? BUNDLE : join(PACKAGE, "dist");
      const file = (name) => join(root, bundle ? name.replace(/^runner\//, "") : name);
      const preload = (name) => pathToFileURL(file(name)).href;
      assert.deepEqual(argv, [process.execPath, `--max-semi-space-size=${mib}`, "--import", preload("runner/run-child-oom.js"), "--import", preload("secrets.js"), file("runner/run-child.js")], where);
      // The same, piece by piece, so a failure says which piece a change dropped.
      assert.deepEqual(argv.filter((arg) => arg.startsWith("--max-semi-space-size")), [`--max-semi-space-size=${mib}`], `one young generation cap, the runner's size: ${where}`);
      assert.ok(argv.indexOf(`--max-semi-space-size=${mib}`) < argv.indexOf("--import"), `a V8 flag before any module: ${where}`);
      const imports = argv.flatMap((arg, at) => (argv[at - 1] === "--import" ? [arg] : []));
      assert.equal(imports[0], preload("runner/run-child-oom.js"), `the OOM score's module is imported first: ${where}`);
      assert.equal(imports.includes(pathToFileURL(join(BUNDLE, "secrets.js")).href), bundle, `the bundle's own secrets.js under --import exactly when the bundle is on: ${where}`);
      assert.equal(imports.includes(pathToFileURL(join(PACKAGE, "dist/secrets.js")).href), !bundle, `dist/secrets.js under --import exactly when the bundle is off: ${where}`);
      for (const path of [...imports.map((url) => fileURLToPath(url)), argv.at(-1)]) assert.ok(existsSync(path), `${path} is built: ${where}`);
    }
  }
});

test("a runner starts both preloads in order from a bundle path with spaces and a literal %41", async (t) => {
  const folder = join(await scratch(t), "runner %41");
  mkdirSync(folder);
  for (const name of ["run-child-oom.js", "secrets.js", "run-child.js"]) {
    writeFileSync(join(folder, name), `process.stdout.write("${name} ");`);
  }
  const [node, ...args] = childArgv({}, pathToFileURL(`${folder}/`).href);
  const ran = spawnSync(node, args, { encoding: "utf8", timeout: 15_000 });
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout, "run-child-oom.js secrets.js run-child.js ");
});

/** A hook that says, on stderr, this process's oom_score_adj when run-child.js is loaded (before any module it imports). */
const SCORE_AT_LOAD = `data:text/javascript,${encodeURIComponent(`import { registerHooks } from "node:module"; import { readFileSync, writeSync } from "node:fs"; registerHooks({ load(url, context, next) { if (url.endsWith("/run-child.js")) writeSync(2, "SCORE_AT_RUN_CHILD " + readFileSync("/proc/self/oom_score_adj", "utf8").trim() + "\\n"); return next(url, context); } });`)}`;

test("a run's process raises its own OOM score above its runner's before run-child.js loads, from the bundle and from dist/", { skip: !LINUX && "oom_score_adj is Linux's", timeout: 60_000 }, (t) => {
  const own = Number(readFileSync("/proc/self/oom_score_adj", "utf8"));
  if (own === 1000) return t.skip("this process already scores the most there is: no run can score above it");
  const asked = runOomScore(own);
  for (const [mode, { env, from }] of Object.entries(MODES)) {
    const [node, flag, ...rest] = childArgv(env, from);
    // Started as the runner starts it, with no runner: no raise at its spawn, no channel, so it ends once its modules load.
    const ran = spawnSync(node, [flag, "--import", SCORE_AT_LOAD, ...rest], { encoding: "utf8", timeout: 45_000, env: { PATH: process.env.PATH, HOME: process.env.HOME, [RUN_OOM_SCORE_ENV]: String(asked) } });
    const at = /^SCORE_AT_RUN_CHILD (-?\d+)$/m.exec(ran.stderr);
    assert.ok(at, `${mode}: run-child.js loaded: status ${ran.status}, ${ran.stderr.slice(0, 600)}`);
    assert.equal(Number(at[1]), asked, `${mode}: raised from ${own} to ${asked} before run-child.js loaded`);
  }
});

/** Polls `get` every 50 ms, up to 10 s, until it gives a truthy value (runner-oom-victim.test.mjs's). */
const until = async (get) => {
  for (let i = 0; i < 200; i++) {
    const got = get();
    if (got) return got;
    await sleep(50);
  }
  return undefined;
};

test("a run's process started from the bundle by the runner's child loops scores above its runner for the OOM kill", { skip: !LINUX && "oom_score_adj is Linux's", timeout: 60_000 }, async (t) => {
  const runner = Number(readFileSync("/proc/self/oom_score_adj", "utf8"));
  if (runner === 1000) return t.skip("this process already scores the most there is");
  const { childLoops } = await import("../dist/runner/run-child-host.js");
  const { launchBody } = await import("../dist/run-launch.js");
  const { heldRedactor } = await import("../dist/runner/redact.js");
  const { store, dir: data } = await storeOn(t);
  await store.agents.create({ id: "agent", name: "Held" }, { id: "rev", kind: "agentic", body: { instructions: "Work." } });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" }, { body: launchBody({ input: { content: "Work." }, title: "Work", place: { mode: "runner" }, harness: "pi" }) });
  const claim = await store.claim("run", "fixture", { leaseMs: 60_000 });
  const deps = { store, data, sealKey: Buffer.alloc(32, 7), env: {}, computerForClaim: async () => { throw new Error("no computer here"); } };
  const argv = childArgv({}, FROM_BUNDLE);
  assert.equal(argv.at(-1), join(BUNDLE, "run-child.js"));
  const loop = childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log: () => {}, argv })({
    signal: new AbortController().signal, journal: (c) => store.journal(c), flush: async () => {}, delivered: Promise.resolve(), redact: heldRedactor((text) => text),
  });
  loop.start(claim).catch(() => undefined);
  t.after(() => loop.endFor("the test is over").catch(() => undefined));
  const root = (await until(() => loop.processes()))?.root;
  assert.ok(root, "the run's process is up");
  const score = Number(readFileSync(`/proc/${root}/oom_score_adj`, "utf8"));
  assert.ok(score > runner, `the bundle's run process scores ${score}, above its runner's ${runner}`);
  assert.equal(score, runOomScore(runner));
});
