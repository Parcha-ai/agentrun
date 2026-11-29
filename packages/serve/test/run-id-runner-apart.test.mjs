// A run made under a caller's run_id on a server started with --no-runner is claimed and finished by a runner in a process
// of its own on the same data directory (`agentrun-serve runner --data DIR`), the image's server-and-runner shape: who
// minted the id does not matter to a runner, which claims queued rows from the store.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { agent, client, follow, printed } from "./support.mjs";

const { uuidv7 } = await import("../dist/ids.js");

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const FAUX = fileURLToPath(new URL("./fixtures/faux-model.mjs", import.meta.url));
const SEAL = Buffer.alloc(32, 7).toString("base64");
const TOKEN = "run-id-apart-token-0123456789abcdef";

/** `node dist/cli.js ...args` in an environment of its own (no AGENTRUN_* from this shell), killed with the test. */
function cli(t, args) {
  const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-run-id-apart-home-"));
  const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, XDG_CONFIG_HOME: home, TMPDIR: process.env.TMPDIR ?? tmpdir(), AGENTRUN_TELEMETRY: "0", AGENTRUN_SEAL_KEY: SEAL, AGENTRUN_ACCOUNTS: "0", AGENTRUN_TOKEN: TOKEN, AGENTRUN_RUN_USER: "same" };
  const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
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

test("a run under a caller's run_id, on a --no-runner server, is claimed and finished by a runner in a process of its own", { timeout: 150_000 }, async (t) => {
  const data = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-run-id-apart-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const server = cli(t, ["--data", data, "--port", "0", "--faux", FAUX, "--no-runner"]);
  const out = await printed(server.child, /^Open /m);
  const port = Number(/^agentrun-serve on http:\/\/127\.0\.0\.1:(\d+)\/v2 /m.exec(out)?.[1]);
  const api = client(`http://127.0.0.1:${port}/v2`, TOKEN);
  assert.equal((await api("POST", "/agents", agent("apart"))).status, 201);
  const id = uuidv7();
  const run = await api("POST", "/agents/apart/runs", { input: { content: "Say hello." }, run_id: id });
  assert.deepEqual([run.status, run.body.run_id], [202, id], JSON.stringify(run.body));
  const runner = cli(t, ["runner", "--data", data, "--name", "apart-1", "--faux", FAUX]);
  const end = Date.now() + 30_000;
  while (!/^Runner apart-1 ready: /m.test(runner.said.out) && runner.child.exitCode === null && Date.now() < end) await sleep(50);
  assert.match(runner.said.out, /^Runner apart-1 ready: /m, JSON.stringify(runner.said));
  const { last } = await follow(api, id, ["completed", "failed", "cancelled"], { deadlineMs: 90_000 });
  assert.equal(last.status, "completed", JSON.stringify((await api("GET", `/runs/${id}`)).body));
  runner.child.kill("SIGTERM");
  assert.equal((await runner.exited).code, 0, `the runner stops cleanly: ${runner.said.err}`);
  server.child.kill("SIGTERM");
  assert.equal((await server.exited).code, 0, `the server stops cleanly: ${server.said.err}`);
});
