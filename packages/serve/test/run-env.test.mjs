// A run's environment as its runner hands it (runner/run-env.ts runEnv): the runner's process's, less the runner's own
// secrets. Each of them is pinned by name here, given both in the environment the runner's process starts with (which
// secrets.ts takes in at its import, as it takes what the launcher's pipe hands it) and in the environment runEnv is
// given, so dropping any one from the runner's list fails a test. Run in a process of its own, with an environment this
// test sets whole: a key the person running the tests has in theirs is never what is read.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { SEAL_KEY_ENV } from "../dist/tool-keys.js";
import { LAUNCH_HOOK_SECRET_ENV } from "../dist/trigger-launch-hook.js";
import { WEBHOOK_SECRET_ENV } from "../dist/webhooks.js";
import { RELAY_SIGNING_KEY_ENV } from "../dist/live-reach.js";
import { COMPOSIO_KEY_ENV } from "../dist/composio-made.js";
import { SECOND_LOGS_ENDPOINT } from "../dist/otel/logs-on.js";

test("the supplied runner grant wins over the process and stays out of the run", async (t) => {
  const { runnerLoop } = await import("../dist/runner/main.js");
  const { withEnv } = await import("./support.mjs");
  const { store, dir } = await (await import("./store-helpers.mjs")).storeOn(t);
  const grant = { workspace: "org:one", computer: "cmp-abcdefghijkmnpqr" };
  const name = "AGENTRUN_EMBEDDED_GRANT";
  withEnv(t, { [name]: JSON.stringify({ ...grant, workspace: "org:other" }) }, ["AGENTRUN_EMBEDDED_GRANTS"]);
  const runner = runnerLoop(store, dir, { [name]: JSON.stringify(grant) }, Buffer.alloc(32));
  assert.deepEqual(runner.computers.embeddedGrant, [grant]);
  assert.equal(runner.env[name], undefined);
  assert.equal(runnerLoop(store, dir, {}, Buffer.alloc(32)).computers.embeddedGrant, undefined);
});

test("a runner keeps a sandbox for unsaved files only with its switch on, and hands no run the switch", async (t) => {
  const { runnerLoop } = await import("../dist/runner/main.js");
  const { store, dir } = await (await import("./store-helpers.mjs")).storeOn(t);
  const name = "AGENTRUN_KEEP_UNSAVED_FILES";
  const on = runnerLoop(store, dir, { [name]: "1" }, Buffer.alloc(32));
  assert.equal(on.computers.keepsUnsaved, true);
  assert.equal(on.env[name], undefined);
  for (const env of [{}, { [name]: "0" }, { [name]: "maybe" }]) assert.ok(!("keepsUnsaved" in runnerLoop(store, dir, env, Buffer.alloc(32)).computers));
});

const RUNNER_ONLY = ["AGENTRUN_EMBEDDED_GRANT", "AGENTRUN_EMBEDDED_GRANTS", "AGENTRUN_KEEP_UNSAVED_FILES", "AGENTRUN_OWNED_COMPUTERS", "AGENTRUN_TOKEN", "AGENTRUN_TOKENS", "AGENTRUN_API_KEY", SEAL_KEY_ENV, LAUNCH_HOOK_SECRET_ENV, "AGENTRUN_EMAIL_HOOK_SECRET", WEBHOOK_SECRET_ENV, RELAY_SIGNING_KEY_ENV, COMPOSIO_KEY_ENV, SECOND_LOGS_ENDPOINT, "AGENTRUN_STORE_URL", "OTEL_EXPORTER_OTLP_HEADERS", "SENTRY_DSN"];

// In the child: runEnv given the environment its process started with (read from its stdin), and what it made, said as
// JSON.
const CHILD = `
const { runEnv } = await import(${JSON.stringify(new URL("../dist/runner/run-env.js", import.meta.url).href)});
const { readFileSync } = await import("node:fs");
const { given, names } = JSON.parse(readFileSync(0, "utf8"));
const env = runEnv(given);
process.stdout.write(JSON.stringify({
  read: Object.fromEntries(names.map((name) => [name, env[name] ?? null])),
  held: names.filter((name) => Object.getOwnPropertyDescriptor(env, name) !== undefined),
  model: env.OPENAI_API_KEY ?? null,
  path: env.PATH ?? null,
  text: JSON.stringify({ ...env }),
}));
`;

test("a run's environment holds none of the runner's own secrets, by any way a run could read it: each named here, from the environment and from what the process took in at its start", () => {
  assert.equal(LAUNCH_HOOK_SECRET_ENV, "AGENTRUN_LAUNCH_HOOK_SECRET");
  const given = { PATH: process.env.PATH ?? "/usr/bin", OPENAI_API_KEY: `not-a-secret-${"k"}` };
  for (const name of RUNNER_ONLY) given[name] = `runner-only-${name}-0123456789`;
  const out = spawnSync(process.execPath, ["--input-type=module", "-e", CHILD], { env: given, input: JSON.stringify({ given, names: RUNNER_ONLY }), encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  const seen = JSON.parse(out.stdout);
  for (const name of RUNNER_ONLY) assert.equal(seen.read[name], null, `${name} read by name`);
  assert.deepEqual(seen.held, [], "none held at all");
  // What a run may read stays: the model key, and the rest of the environment.
  assert.equal(seen.model, given.OPENAI_API_KEY);
  assert.equal(seen.path, given.PATH);
  // Nothing of the runner's in its text, however it is spread or printed.
  for (const name of RUNNER_ONLY) assert.ok(!seen.text.includes(given[name]), name);
});
