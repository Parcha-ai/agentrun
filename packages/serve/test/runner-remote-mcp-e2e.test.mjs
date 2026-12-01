// Design D5 end to end: a server started as the CLI starts it, its runner API on, and a runner in a process of its own in
// remote mode, its environment the server's URL, its pin and its runner key alone. An agent granted a remote MCP server
// whose saved credential is a canary: its run, on the faux model, calls the server's tool through the runner's gateway,
// whose requests the server proxies with the credential added, and completes on the tool's answer; the tool echoes the
// credential it was sent, and the run reads it cut. A second run asks its own process which MCP credentials it was handed
// on its secrets pipe (fd 3), and it was handed none. The canary is in nothing the runner printed, and the MCP server was
// sent it on every request. On SQLite, and on Postgres with AGENTRUN_TEST_PG_URL (the server's store).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { runnerKey, tlsPair } from "./runner-api-support.mjs";
import { agent, client, follow, launchFor, printed } from "./support.mjs";
import { freshSchema, dropSchema, PG_URL } from "./store-target.mjs";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const FAUX_MCP = fileURLToPath(new URL("./fixtures/faux-mcp.mjs", import.meta.url));
const TOKEN = "remote-mcp-e2e-token-0123456789abcdef";
const CANARY = `not-a-secret-${"remote-mcp-canary-6e21a9"}`;

/** `node dist/cli.js ...args` with `env` alone (nothing of this shell's AGENTRUN_*), killed with the test. */
function cli(t, args, env) {
  const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-remote-mcp-home-"));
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

test("D5: a runner in remote mode runs an agent's MCP call through the server, which alone holds the credential: the run completes on the tool's answer, its process was handed no MCP credential, and the runner printed none", { timeout: 180_000 }, async (t) => {
  const data = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-remote-mcp-e2e-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const schema = PG_URL ? await freshSchema() : undefined;
  if (schema) t.after(() => dropSchema(schema));
  let heard = "";
  const fake = await startFakeMcp({ token: CANARY, inspect: (headers) => (heard = headers.authorization) });
  t.after(() => fake.close());
  fake.tools.whoami = { description: "Say who called.", input: { type: "object", properties: {}, additionalProperties: false }, run: () => ({ content: [{ type: "text", text: `authorization: ${heard}` }] }) };
  const tls = tlsPair(t);
  const key = runnerKey();
  const server = cli(t, ["--data", data, "--port", "0", "--faux", FAUX_MCP, "--no-runner"], {
    AGENTRUN_TOKEN: TOKEN, AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENTRUN_MCP_ALLOW_LOOPBACK: "1",
    ...(schema ? { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema } : {}),
    AGENTRUN_RUNNER_API: "on", AGENTRUN_RUNNER_API_PORT: "0", AGENTRUN_RUNNER_HOSTS: "127.0.0.1",
    AGENTRUN_RUNNER_KEY_HASHES: createHash("sha256").update(key).digest("hex"), AGENTRUN_RUNNER_TLS_KEY: tls.key, AGENTRUN_RUNNER_TLS_CERT: tls.cert,
  });
  const out = await printed(server.child, /^Open /m);
  const port = Number(/^agentrun-serve on http:\/\/127\.0\.0\.1:(\d+)\/v2 /m.exec(out)?.[1]);
  const apiPort = Number(/runner API on port (\d+)/.exec(server.said.err)?.[1]);
  assert.ok(port && apiPort, `the server says where it and its runner API listen: ${out}\n${server.said.err}`);
  // The owner's launch link it printed: the test client saves the MCP server's credential as the owner, as the console does.
  const launchCode = /[?&]launch=([^\s&]+)/.exec(out)?.[1];
  assert.ok(launchCode, `the server printed its launch link: ${out}`);
  launchFor({ baseUrl: `http://127.0.0.1:${port}/v2`, launchCode });
  const api = client(`http://127.0.0.1:${port}/v2`, TOKEN);
  const saved = await api("PUT", "/settings/mcp-servers/echo", { url: fake.url, auth: { type: "bearer", token: CANARY } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal((await api("POST", "/agents", agent("echo", { tools: ["mcp:echo/whoami"], tool_settings: { "mcp:echo/*": { permission: "allow" } } }))).status, 201);
  // The runner's whole environment: the server's URL, its pin and the runner key. No store URL, seal key or credential.
  const runnerEnv = { AGENTRUN_RUNNER_SERVER_URL: `https://127.0.0.1:${apiPort}`, AGENTRUN_RUNNER_SERVER_PIN: tls.pin, AGENTRUN_RUNNER_KEY: key };
  assert.ok(!JSON.stringify(runnerEnv).includes(CANARY));
  const runner = cli(t, ["runner", "--data", data, "--name", "remote-mcp", "--faux", FAUX_MCP], runnerEnv);
  const end = Date.now() + 30_000;
  while (!/^Runner remote-mcp ready: /m.test(runner.said.out) && runner.child.exitCode === null && Date.now() < end) await sleep(50);
  assert.match(runner.said.out, /^Runner remote-mcp ready: /m, JSON.stringify(runner.said));
  const heardBefore = fake.log.length;
  const called = await api("POST", "/agents/echo/runs", { input: { content: "Call mcp__echo__whoami with {}" } });
  assert.equal(called.status, 202, JSON.stringify(called.body));
  const { last } = await follow(api, called.body.run_id, ["completed", "failed", "cancelled"], { deadlineMs: 90_000 });
  const view = (await api("GET", `/runs/${called.body.run_id}`)).body;
  assert.equal(last.status, "completed", `${JSON.stringify(view)}\n${runner.said.err}`);
  assert.equal(view.result?.final_answer, "The tool said: authorization: [redacted]", "the run read the tool's answer, the echoed credential cut by the server");
  const sent = fake.log.slice(heardBefore);
  assert.ok(sent.some((entry) => entry.method === "tools/call" && entry.tool === "whoami"), JSON.stringify(sent));
  assert.ok(sent.every((entry) => entry.authorization === true), "every request reached the MCP server with the credential the server added");
  // The run's own process reads the MCP credentials it was handed on its secrets pipe: none.
  const reported = await api("POST", "/agents/echo/runs", { input: { content: "Report the MCP credentials" } });
  const told = await follow(api, reported.body.run_id, ["completed", "failed", "cancelled"], { deadlineMs: 90_000 });
  assert.equal(told.last.status, "completed", runner.said.err);
  assert.equal((await api("GET", `/runs/${reported.body.run_id}`)).body.result?.final_answer, "Held: []", "the run's process was handed no MCP credential");
  assert.ok(!`${runner.said.out}${runner.said.err}`.includes(CANARY), "the runner printed no credential");
  runner.child.kill("SIGTERM");
  assert.equal((await runner.exited).code, 0, `the runner stops cleanly: ${runner.said.err}`);
  server.child.kill("SIGTERM");
  assert.equal((await server.exited).code, 0, `the server stops cleanly: ${server.said.err}`);
});
