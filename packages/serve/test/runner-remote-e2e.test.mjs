// Design T1, end to end: a server started as the CLI starts it, with its runner API on and no runner of its own, and a
// runner in a process of its own in remote mode. The runner's environment holds no store URL, no seal key and no Archil
// key, only the server's URL, its pin and the runner key. It completes a hosted run: claimed, its journal written, its
// end committed, all through the API, and it never opens the store's file. On SQLite, and on Postgres with
// AGENTRUN_TEST_PG_URL (the server's store; the runner holds no URL either way).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runnerKey, tlsPair } from "./runner-api-support.mjs";
import { agent, client, follow, printed } from "./support.mjs";
import { freshSchema, dropSchema, PG_URL } from "./store-target.mjs";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const FAUX = fileURLToPath(new URL("./fixtures/faux-model.mjs", import.meta.url));
const TOKEN = "remote-e2e-token-0123456789abcdef";

/** `node dist/cli.js ...args` with `env` alone (nothing of this shell's AGENTRUN_*), killed with the test. */
function cli(t, args, env) {
  const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-remote-e2e-home-"));
  const child = spawn(process.execPath, [CLI, ...args], { env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin`, HOME: home, XDG_CONFIG_HOME: home, TMPDIR: process.env.TMPDIR ?? tmpdir(), AGENTRUN_TELEMETRY: "0", AGENTRUN_ACCOUNTS: "0", AGENTRUN_RUN_USER: "same", ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const said = { out: "", err: "" };
  child.stdout.on("data", (chunk) => void (said.out += chunk));
  child.stderr.on("data", (chunk) => void (said.err += chunk));
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    rmSync(home, { recursive: true, force: true });
  });
  return { child, said, exited };
}

test("T1: a runner in remote mode, holding no store URL and no seal key, completes a hosted run against a server's runner API, and never opens the store", { timeout: 180_000 }, async (t) => {
  const data = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-remote-e2e-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const schema = PG_URL ? await freshSchema() : undefined;
  if (schema) t.after(() => dropSchema(schema));
  const tls = tlsPair(t);
  const key = runnerKey();
  const seal = randomBytes(32).toString("base64");
  const server = cli(t, ["--data", data, "--port", "0", "--faux", FAUX, "--no-runner"], {
    AGENTRUN_TOKEN: TOKEN, AGENTRUN_SEAL_KEY: seal,
    ...(schema ? { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema } : {}),
    AGENTRUN_RUNNER_API: "on", AGENTRUN_RUNNER_API_PORT: "0", AGENTRUN_RUNNER_HOSTS: "127.0.0.1",
    AGENTRUN_RUNNER_KEY_HASHES: createHash("sha256").update(key).digest("hex"), AGENTRUN_RUNNER_TLS_KEY: tls.key, AGENTRUN_RUNNER_TLS_CERT: tls.cert,
  });
  const out = await printed(server.child, /^Open /m);
  const port = Number(/^agentrun-serve on http:\/\/127\.0\.0\.1:(\d+)\/v2 /m.exec(out)?.[1]);
  const apiPort = Number(/runner API on port (\d+)/.exec(server.said.err)?.[1]);
  assert.ok(port && apiPort, `the server says where it and its runner API listen: ${out}\n${server.said.err}`);
  const api = client(`http://127.0.0.1:${port}/v2`, TOKEN);
  assert.equal((await api("POST", "/agents", agent("remote"))).status, 201);
  const run = await api("POST", "/agents/remote/runs", { input: { content: "Say hello." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  // The runner's whole environment: the server's URL, its pin and the runner key. No store URL, no seal key.
  const runnerEnv = { AGENTRUN_RUNNER_SERVER_URL: `https://127.0.0.1:${apiPort}`, AGENTRUN_RUNNER_SERVER_PIN: tls.pin, AGENTRUN_RUNNER_KEY: key };
  const runner = cli(t, ["runner", "--data", data, "--name", "remote-e2e", "--faux", FAUX], runnerEnv);
  const end = Date.now() + 30_000;
  while (!/^Runner remote-e2e ready: /m.test(runner.said.out) && runner.child.exitCode === null && Date.now() < end) await sleep(50);
  assert.match(runner.said.out, /^Runner remote-e2e ready: /m, JSON.stringify(runner.said));
  const { last } = await follow(api, run.body.run_id, ["completed", "failed", "cancelled"], { deadlineMs: 90_000 });
  assert.equal(last.status, "completed", `${JSON.stringify((await api("GET", `/runs/${run.body.run_id}`)).body)}\n${runner.said.err}`);
  // The runner never held the store open: no file of the store's among its open files.
  const lsof = spawnSync("lsof", ["-p", String(runner.child.pid), "-Fn"], { encoding: "utf8" });
  if (lsof.status === 0) assert.ok(!/store\.sqlite/.test(lsof.stdout), "the runner has the store's file open");
  runner.child.kill("SIGTERM");
  assert.equal((await runner.exited).code, 0, `the runner stops cleanly: ${runner.said.err}`);
  server.child.kill("SIGTERM");
  assert.equal((await server.exited).code, 0, `the server stops cleanly: ${server.said.err}`);
});
