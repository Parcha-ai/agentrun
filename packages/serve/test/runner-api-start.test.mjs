// The runner API at the server's start: off unless AGENTRUN_RUNNER_API is on; once on, a setting it lacks (the runner keys'
// hashes, the runners' hosts, the TLS key and certificate) refuses the start in words naming it, and a whole set serves it
// on its own port, TLS pinned to its certificate's key, beside the server's API.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { fetch } from "undici";
import { runnerKey, tlsPair } from "./runner-api-support.mjs";
import { serve, withEnv } from "./support.mjs";

const { runnerApiFromEnv } = await import("../dist/runner-api/start.js");
const { RunnerApiRefused } = await import("../dist/runner-api/auth.js");
const { pinnedAgent } = await import("../dist/runner-api/tls.js");

const sha = (value) => createHash("sha256").update(value).digest("hex");
const noStore = {};

test("off unless AGENTRUN_RUNNER_API is on; on, each setting it lacks refuses the start in words naming it", async (t) => {
  const tls = tlsPair(t);
  const whole = { AGENTRUN_RUNNER_API: "on", AGENTRUN_RUNNER_KEY_HASHES: sha(runnerKey()), AGENTRUN_RUNNER_HOSTS: "10.0.0.0/8", AGENTRUN_RUNNER_TLS_CERT: tls.cert, AGENTRUN_RUNNER_TLS_KEY: tls.key };
  const start = (env) => runnerApiFromEnv({ store: noStore, storeKind: "sqlite", env, secretOf: () => undefined, log: () => {}, host: "127.0.0.1" });
  assert.equal(await start({}), undefined);
  assert.equal(await start({ AGENTRUN_RUNNER_API: "off" }), undefined);
  await assert.rejects(start({ ...whole, AGENTRUN_RUNNER_API: "yes" }), (error) => error instanceof RunnerApiRefused && /AGENTRUN_RUNNER_API is on or off/.test(error.message));
  for (const [name, why] of [["AGENTRUN_RUNNER_KEY_HASHES", /names no runner key/], ["AGENTRUN_RUNNER_HOSTS", /names no runner host/], ["AGENTRUN_RUNNER_TLS_KEY", /is not set: the runner API serves TLS only/], ["AGENTRUN_RUNNER_TLS_CERT", /is not set: the runner API serves TLS only/]]) {
    await assert.rejects(start({ ...whole, [name]: undefined }), (error) => error instanceof RunnerApiRefused && error.message.startsWith(name) && why.test(error.message), name);
  }
  await assert.rejects(start({ ...whole, AGENTRUN_RUNNER_KEY_HASHES: "not-a-digest" }), /not a SHA-256 in hex/);
  await assert.rejects(start({ ...whole, AGENTRUN_RUNNER_TLS_KEY: tlsPair(t).key }), /is not the private key of the certificate/);
  await assert.rejects(start({ ...whole, AGENTRUN_RUNNER_MAX_CLAIMS: "0" }), /AGENTRUN_RUNNER_MAX_CLAIMS is a whole number from 1/);
  await assert.rejects(start({ ...whole, AGENTRUN_RUNNER_REMOTE_LEASE_MS: "500" }), /AGENTRUN_RUNNER_REMOTE_LEASE_MS is a whole number from 10000/);
});

test("a server started with AGENTRUN_RUNNER_API on serves the runner API on its own port, pinned to its certificate's key, and answers a runner's hello with its store", { timeout: 60_000 }, async (t) => {
  const tls = tlsPair(t);
  const key = runnerKey();
  withEnv(t, { AGENTRUN_RUNNER_API: "on", AGENTRUN_RUNNER_API_PORT: "0", AGENTRUN_RUNNER_KEY_HASHES: sha(key), AGENTRUN_RUNNER_HOSTS: "127.0.0.1", AGENTRUN_RUNNER_TLS_CERT: tls.cert, AGENTRUN_RUNNER_TLS_KEY: tls.key });
  const server = await serve(t, { runner: false, runnerApiHost: "127.0.0.1" });
  assert.ok(server.runnerApi, "the server says where its runner API is");
  assert.equal(server.runnerApi.pin, tls.pin);
  assert.notEqual(server.runnerApi.port, server.port, "a port of its own");
  const agent = pinnedAgent(tls.pin);
  t.after(() => agent.close());
  const hello = await fetch(`https://127.0.0.1:${server.runnerApi.port}/v2/runner/hello`, { method: "POST", headers: { authorization: `Bearer ${key}`, "agentrun-runner": "runner-1", "content-type": "application/json" }, body: "{}", dispatcher: agent });
  assert.equal(hello.status, 200);
  const body = await hello.json();
  // This helper's server keeps its store in its data directory (no AGENTRUN_STORE_URL).
  assert.equal(body.store.kind, "sqlite");
  assert.equal(body.leaseMs, 30_000);
  // The server's own API is no runner API: a runner key is no token there.
  assert.equal((await fetch(`${server.baseUrl}/runs`, { headers: { authorization: `Bearer ${key}` } })).status, 401);
});
