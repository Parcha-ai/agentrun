// A run's environment as its runner hands it (runner/run-env.ts runEnv): the runner's process's, less the runner's own
// secrets. Each of them is pinned by name here, given both in the environment and on the launcher's pipe (secrets.ts
// secret, which falls back to the process's environment), so dropping any one from the runner's list fails a test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runEnv } from "../dist/runner/run-env.js";
import { SEAL_KEY_ENV } from "../dist/tool-keys.js";
import { LAUNCH_HOOK_SECRET_ENV } from "../dist/trigger-launch-hook.js";
import { RELAY_SIGNING_KEY_ENV } from "../dist/live-reach.js";
import { COMPOSIO_KEY_ENV } from "../dist/composio-made.js";
import { SECOND_LOGS_ENDPOINT } from "../dist/otel/logs-on.js";

const RUNNER_ONLY = ["AGENTRUN_TOKEN", "AGENTRUN_TOKENS", "AGENTRUN_API_KEY", SEAL_KEY_ENV, LAUNCH_HOOK_SECRET_ENV, RELAY_SIGNING_KEY_ENV, COMPOSIO_KEY_ENV, SECOND_LOGS_ENDPOINT, "AGENTRUN_STORE_URL", "OTEL_EXPORTER_OTLP_HEADERS", "SENTRY_DSN"];

test("a run's environment holds none of the runner's own secrets, by any way a run could read it: each named here, from the environment and from the launcher's pipe", (t) => {
  assert.equal(LAUNCH_HOOK_SECRET_ENV, "AGENTRUN_LAUNCH_HOOK_SECRET");
  const given = { PATH: "/usr/bin", OPENAI_API_KEY: `not-a-secret-${"k"}` };
  for (const name of RUNNER_ONLY) given[name] = `runner-only-${name}-0123456789`;
  // secret(name) falls back to the process's own environment: what a runner started with is there too.
  const before = Object.fromEntries(RUNNER_ONLY.map((name) => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  });
  for (const name of RUNNER_ONLY) process.env[name] = given[name];
  const env = runEnv(given);
  for (const name of RUNNER_ONLY) {
    assert.equal(env[name], undefined, `${name} read by name`);
    assert.equal(Object.getOwnPropertyDescriptor(env, name), undefined, `${name} held at all`);
  }
  // What a run may read stays: the model key, and the rest of the environment.
  assert.equal(env.OPENAI_API_KEY, given.OPENAI_API_KEY);
  assert.equal(env.PATH, "/usr/bin");
  // Nothing of the runner's in its text, however it is spread or printed.
  const text = JSON.stringify({ ...env });
  for (const name of RUNNER_ONLY) assert.ok(!text.includes(given[name]), name);
});
