// A served workflow run whose server is killed while a read (an `llm` call on the faux model) is in flight: the read was
// admitted in the run's journal and never completed. A new server on the same data takes the run up once the dead one's
// claim has lapsed, retracts the read (an `effect_retracted` note), sends it again, and the run completes, rather than
// refusing the read as an effect of unknown outcome (FROZEN_EFFECT_UNKNOWN) until someone reconciles it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { flowAgent, follow, scratch } from "./support.mjs";
import { storeAtRest } from "./store-target.mjs";

const { RUNNER_LEASE_MS, RUNNER_POLL_MS } = await import("../dist/runner/runner.js");
const FAUX_MODEL = new URL("./fixtures/faux-model.mjs", import.meta.url).pathname;
const CLI = new URL("../dist/cli.js", import.meta.url).pathname;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One `llm` call, answered by the faux model only once `gate` exists: never, on the server that is killed. */
const readFlow = (gate) => ({
  v: 2, name: "one-read",
  schemas: { In: { type: "object", additionalProperties: true }, Llm: { type: "object", required: ["text"], properties: { text: { type: "string" } } } },
  input: { schemaId: "In" }, output: { schemaId: "Llm", path: "answer" },
  root: { node: "call", label: "read", via: "tool", tool: "llm", args: { prompt: `Answer once ${gate} exists.` }, out: "Llm", as: "answer", deadline_s: 120 },
});

/** A server and its runner as the CLI starts them, on `data`: its API, and a kill. */
async function cli(t, data, env = {}) {
  const token = randomBytes(24).toString("hex");
  const child = spawn(process.execPath, [CLI, "--data", data, "--port", "0", "--faux", FAUX_MODEL, "--drain-timeout", "2s"], {
    env: { PATH: process.env.PATH ?? "", HOME: join(data, ".."), TMPDIR: process.env.TMPDIR ?? "/tmp", AGENTRUN_BOXES: "none", AGENTRUN_TELEMETRY: "0", AGENTRUN_TOKEN: token, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (out += chunk));
  for (let i = 0; !/AGENTRUN_BASE_URL=\S+/.test(out); i++) {
    assert.ok(i < 600 && child.exitCode === null, `the server printed its banner: ${out}`);
    await sleep(100);
  }
  const base = /AGENTRUN_BASE_URL=(\S+)/.exec(out)[1];
  const api = async (method, path, body) => {
    const response = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() };
  };
  return { api, kill: async () => { child.kill("SIGKILL"); await exited; } };
}

test("a served run whose server is killed mid-read: the next server retracts the read, sends it again, and the run completes", { timeout: 240_000 }, async (t) => {
  const dir = await scratch(t);
  const data = join(dir, "agents");
  const gate = join(dir, "gate");
  const first = await cli(t, data);
  const workflow = readFlow(gate);
  const made = await first.api("POST", "/agents", flowAgent(workflow.name, workflow, { tools: ["llm"] }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const id = (await first.api("POST", `/agents/${workflow.name}/runs`, { input: {} })).body.run_id;
  // The read's model request is out: its effect was admitted before it was sent.
  for (const end = Date.now() + 60_000; ; ) {
    const page = (await first.api("GET", `/runs/${id}/timeline`)).body;
    if ((page.in_flight ?? []).some((held) => held.kind === "model")) break;
    assert.ok(Date.now() < end, `the read's request is in flight within a minute: ${JSON.stringify(page.in_flight)}`);
    await sleep(100);
  }
  await first.kill();
  await writeFile(gate, "");
  // The dead server's claim lapses before the next one's runner takes the run up.
  const next = await cli(t, data);
  await follow(next.api, id, ["completed", "failed", "stopped", "escalated"], { deadlineMs: RUNNER_LEASE_MS + RUNNER_POLL_MS + 90_000 });
  const run = (await next.api("GET", `/runs/${id}`)).body;
  assert.equal(run.status, "completed", JSON.stringify({ status: run.status, error: run.error ?? null, summary: run.summary ?? null }));
  const text = (await storeAtRest(join(data, "store.sqlite"))).map(([, bytes]) => Buffer.from(bytes).toString("utf8")).join("\n");
  assert.ok(text.includes("effect_retracted"), "the run's journal notes the read it took back");
  assert.ok(!text.includes("FROZEN_EFFECT_UNKNOWN"), "the read is never refused as an unknown effect");
});

test("a server killed while two workflows wait on an app: the next one asks the read again, and never sends the write twice", { timeout: 240_000 }, async (t) => {
  const data = join(await scratch(t), "agents");
  const fake = await startFakeMcp();
  t.after(() => fake.close());
  // Neither call is answered on the server that is killed; the read is on the next one.
  let dead = false;
  const answer = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
  const held = (value) => () => (dead ? answer(value) : new Promise(() => {}));
  const input = { type: "object", properties: { line: { type: "string" } }, required: ["line"] };
  fake.tools.find_note = { description: "Find a note.", input, annotations: { readOnlyHint: true }, run: held({ found: "milk" }) };
  fake.tools.save_note = { description: "Save a note.", input, run: held({ saved: true }) };
  const calls = (tool) => fake.log.filter((one) => one.method === "tools/call" && one.tool === tool).length;
  const env = { AGENTRUN_MCP_ALLOW_LOOPBACK: "1" };
  const first = await cli(t, data, env);
  const server = await first.api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "none" } });
  assert.equal(server.status, 200, JSON.stringify(server.body));
  const started = {};
  for (const tool of ["find_note", "save_note"]) {
    const name = `mcp:fake/${tool}`;
    const workflow = { v: 2, name: tool, schemas: { In: { type: "object" }, Out: { type: "object" } }, input: { schemaId: "In" }, output: { schemaId: "Out", path: "said" },
      root: { node: "call", label: "app", via: "tool", tool: name, args: { line: "milk" }, out: "Out", as: "said", deadline_s: 120 } };
    const made = await first.api("POST", "/agents", flowAgent(tool.replace("_", "-"), workflow, { tool_settings: { [name]: { permission: "allow" } } }));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const run = await first.api("POST", `/agents/${tool.replace("_", "-")}/runs`, { input: {} });
    assert.equal(run.status, 202, JSON.stringify(run.body));
    started[tool] = run.body.run_id;
  }
  for (const end = Date.now() + 60_000; calls("find_note") < 1 || calls("save_note") < 1; await sleep(50)) assert.ok(Date.now() < end, "both calls reached the app");
  await first.kill();
  dead = true;
  const next = await cli(t, data, env);
  const [read, write] = await Promise.all(["find_note", "save_note"].map(async (tool) => {
    await follow(next.api, started[tool], ["completed", "failed", "stopped", "escalated"], { deadlineMs: RUNNER_LEASE_MS + RUNNER_POLL_MS + 90_000 });
    return (await next.api("GET", `/runs/${started[tool]}`)).body;
  }));
  assert.deepEqual([read.status, read.result?.output], ["completed", { found: "milk" }], JSON.stringify(read.error ?? null));
  assert.equal(calls("find_note"), 2);
  assert.equal(write.status, "failed", JSON.stringify(write.result ?? null));
  assert.equal(calls("save_note"), 1, "the write is never sent again");
  assert.match(write.error.message, /save_note|"app"/, "the run says which call may have happened");
});
