// A run's process is started with an allowlist of its runner's environment (runner/run-env.ts, run-child-host.ts
// childEnv): agentrun's own settings and what it starts reads. What a platform puts in every container (Northflank's NF_*,
// Kubernetes' KUBERNETES_* and each service's link variables, a workload identity's GOOGLE_APPLICATION_CREDENTIALS, the
// pod's HOSTNAME) and any other variable an operator sets never reaches the code a run executes: none in the run's
// process's environment as the kernel holds it (/proc/<pid>/environ). Every value here is fake.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";

const { childLoops } = await import("../dist/runner/run-child-host.js");
const { launchBody } = await import("../dist/run-launch.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { forRun, RUN_ENV_NAMES } = await import("../dist/runner/run-env.js");

const SEAL_KEY = Buffer.alloc(32, 7);
const fake = (label) => `not-a-secret-canary-${label}`;

/** What a Northflank runner pod's container holds that is not agentrun's, by name: the platform's own variables, the
 *  Kubernetes API's and a service's link variables (one whose service name starts like agentrun's), the workload
 *  identity's file, the pod's host name, and a variable an operator set for something else. */
const PLATFORM = {
  NF_HOSTS: fake("nf-hosts"),
  NF_OBJECT_ID: fake("nf-object"),
  NF_DEPLOYMENT_SHA: fake("nf-sha"),
  NF_PROJECT_ID: fake("nf-project"),
  NF_SERVICE_ID: fake("nf-service"),
  KUBERNETES_SERVICE_HOST: "10.96.0.1",
  KUBERNETES_SERVICE_PORT: "443",
  KUBERNETES_SERVICE_PORT_HTTPS: "443",
  KUBERNETES_PORT: "tcp://10.96.0.1:443",
  KUBERNETES_PORT_443_TCP: "tcp://10.96.0.1:443",
  KUBERNETES_PORT_443_TCP_ADDR: "10.96.0.1",
  KUBERNETES_PORT_443_TCP_PORT: "443",
  KUBERNETES_PORT_443_TCP_PROTO: "tcp",
  AGENTRUN_SERVER_PROD_SERVICE_HOST: "10.96.7.7",
  AGENTRUN_SERVER_PROD_SERVICE_PORT: "7340",
  AGENTRUN_SERVER_PROD_PORT: "tcp://10.96.7.7:7340",
  AGENTRUN_SERVER_PROD_PORT_7340_TCP_ADDR: "10.96.7.7",
  GOOGLE_APPLICATION_CREDENTIALS: `/tmp/${fake("gcpcreds")}`,
  HOSTNAME: fake("pod-host"),
  OPERATOR_PLAIN_CANARY: fake("operator-plain"),
};

/** What the run's process still gets: the process's own, agentrun's settings, the model's route, a provider's setting. */
const KEPT = {
  PATH: process.env.PATH,
  HOME: "/tmp",
  LANG: "C.UTF-8",
  TZ: "UTC",
  AGENTRUN_TELEMETRY: "0",
  AGENTRUN_MAX_RUNS: "1",
  AGENT_MODEL_BASE_URL: "http://127.0.0.1:4000",
  ANTHROPIC_BASE_URL: "http://127.0.0.1:4000",
  DAYTONA_API_URL: "https://daytona.invalid/api",
};

/** A run's process that writes its environment as the kernel holds it (/proc/self/environ) to the file its one argument
 *  names, then exits. */
const DUMP = `require("node:fs").writeFileSync(process.argv.at(-1), require("node:fs").readFileSync("/proc/self/environ").toString("latin1")); process.exit(0);`;
const namesOf = (text) => text.split("\0").filter(Boolean).map((pair) => pair.slice(0, pair.indexOf("=")));

/** The environment a run's process is started with by a runner whose environment is `env`. */
async function startedWith(t, env) {
  const { store, dir: data } = await storeOn(t);
  await store.agents.create({ id: "agent", name: "Plain" }, { id: "rev", kind: "agentic", body: { instructions: "Answer." } });
  const body = launchBody({ input: { content: "Answer." }, title: "Answer", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" }, { body });
  const out = join(data, "environ.txt");
  const deps = { store, data, sealKey: SEAL_KEY, env, computerForClaim: async () => { throw new Error("no computer here"); } };
  const loop = childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log: () => {}, argv: [process.execPath, "-e", DUMP, out] })({
    signal: new AbortController().signal, journal: (claim) => store.journal(claim), flush: async () => {}, delivered: Promise.resolve(), redact: heldRedactor((text) => text),
  });
  const claim = await store.claim("run", "fixture", { leaseMs: 60_000 });
  await assert.rejects(loop.start(claim), /ended with its run/);
  return readFileSync(out, "latin1");
}

test("a run's process is started with no variable the platform or an operator put in its runner's container: no NF_*, KUBERNETES_*, service link, GOOGLE_APPLICATION_CREDENTIALS or HOSTNAME, and no plain canary", { timeout: 60_000 }, async (t) => {
  const environ = await startedWith(t, { ...PLATFORM, ...KEPT });
  const names = namesOf(environ);
  assert.deepEqual(names.filter((name) => name in PLATFORM), [], "no platform or operator variable's name in the run's process environment");
  for (const [name, value] of Object.entries(PLATFORM)) if (value.startsWith("not-a-secret") || value.startsWith("/tmp/not-a-secret")) assert.ok(!environ.includes(value), `${name}'s value is not in the run's process environment`);
  for (const name of Object.keys(KEPT)) assert.ok(names.includes(name), `${name} still reaches the run's process`);
});

test("the allowlist's rule: agentrun's families and the named settings pass; a Kubernetes service's link variables never do, under agentrun's prefix too", () => {
  for (const name of ["AGENTRUN_TELEMETRY", "AGENT_MODEL", "AGENT_MODEL_BASE_URL", "LC_ALL", "PATH", "HOME", "TMPDIR", "DOCKER_HOST", "DAYTONA_TARGET", "CHROME_PATH"]) assert.equal(forRun(name, "x"), true, `${name} passes`);
  for (const name of Object.keys(PLATFORM)) assert.equal(forRun(name, PLATFORM[name]), false, `${name} does not pass`);
  assert.equal(forRun("AGENTRUN_PORT", "7340"), true, "a setting named like a port, holding a port, passes");
  assert.equal(forRun("AGENTRUN_PORT", "tcp://10.0.0.1:7340"), false, "a service link's <SERVICE>_PORT, holding its address, does not");
  for (const name of RUN_ENV_NAMES) assert.ok(!/^(NF_|KUBERNETES_)/.test(name) && !["GOOGLE_APPLICATION_CREDENTIALS", "HOSTNAME"].includes(name), `${name} is not the platform's`);
});

test("the secrets cut still applies after the allowlist: a key it names (a computer provider's), a key-shaped name in agentrun's family and the store's address never reach a run's process", { timeout: 60_000 }, async (t) => {
  const keys = { DAYTONA_API_KEY: fake("daytona-key"), AGENTRUN_PLAIN_TOKEN: fake("agentrun-token"), AGENTRUN_STORE_URL: `postgres://${fake("store")}@db.invalid/agentrun` };
  for (const name of Object.keys(keys)) assert.equal(forRun(name, keys[name]), true, `${name} is a name the allowlist passes: the cut after it is what keeps it out`);
  const environ = await startedWith(t, { ...keys, ...KEPT });
  assert.deepEqual(namesOf(environ).filter((name) => name in keys), [], "no key's name in the run's process environment");
  for (const [name, value] of Object.entries(keys)) assert.ok(!environ.includes(value), `${name}'s value is not in the run's process environment`);
});
