// The runner on its own entry (dist/runner/bin.js) and the switch that starts each run's process from the run bundle
// (scripts/bundle-runner.mjs, AGENTRUN_RUN_CHILD_BUNDLE): the entry takes the runner's arguments and exit codes without
// loading the CLI's server-only top level, and the switch is off unless set to 1, and refuses a start with no bundle.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { childArgv, RUN_CHILD_BUNDLE, RUN_CHILD_BUNDLE_ENV, RunChildBundleMissing } from "../dist/runner/run-child-host.js";

const BIN = fileURLToPath(new URL("../dist/runner/bin.js", import.meta.url));
const BUNDLE = fileURLToPath(new URL(`../${RUN_CHILD_BUNDLE}`, import.meta.url));
// Says each of serve's own CLI, server or usage-count modules the process loads (never another package's of that name).
const WATCHED = ["telemetry.js", "cli.js", "server.js"].map((name) => fileURLToPath(new URL(`../dist/${name}`, import.meta.url)));
const HOOK = `data:text/javascript,${encodeURIComponent(`import { registerHooks } from "node:module"; import { fileURLToPath } from "node:url"; const watched = new Set(${JSON.stringify(WATCHED)}); registerHooks({ load(url, context, next) { if (url.startsWith("file:") && watched.has(fileURLToPath(url))) process.stderr.write("LOADED " + url + "\\n"); return next(url, context); } });`)}`;

test("bin.js refuses bad arguments as `agentrun-serve runner` does (exit 2), loading neither the CLI, the server nor the usage counts", () => {
  const ran = spawnSync(process.execPath, ["--import", HOOK, BIN, "--no-such-flag"], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME } });
  assert.equal(ran.status, 2, ran.stderr);
  assert.match(ran.stderr, /agentrun-serve runner: /);
  assert.doesNotMatch(ran.stderr, /LOADED /);
});

test("each run's process starts from tsc's run-child.js unless the runner's environment sets the switch to exactly 1", () => {
  for (const env of [{}, { [RUN_CHILD_BUNDLE_ENV]: "0" }, { [RUN_CHILD_BUNDLE_ENV]: "true" }]) {
    const argv = childArgv(env);
    assert.equal(argv[0], process.execPath);
    assert.equal(argv[1], "--import");
    assert.match(argv[2], /\/dist\/secrets\.js$/);
    assert.match(argv[3], /\/dist\/runner\/run-child\.js$/);
  }
});

test("with the switch on, the bundle's run-child under the same dist/secrets.js, or a refusal naming the build step when none is built", () => {
  const on = { [RUN_CHILD_BUNDLE_ENV]: "1" };
  if (existsSync(BUNDLE)) {
    const argv = childArgv(on);
    assert.match(argv[2], /\/dist\/secrets\.js$/);
    assert.equal(argv[3], BUNDLE);
  } else {
    assert.throws(() => childArgv(on), (error) => error instanceof RunChildBundleMissing && /scripts\/bundle-runner\.mjs/.test(error.message));
  }
});
