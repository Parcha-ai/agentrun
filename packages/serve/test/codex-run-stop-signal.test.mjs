// A platform stopping a runner's container signals every process in it, the run's and its Codex app-server's too. A
// command under way goes on in the run's computer while the runner drains, and its result has to reach the model: an
// app-server that exits takes its code-mode script, and so the output the model waits for, with it
// (run-adapters-codex host/machine.ts holdStops). On Codex's pinned binary against a gateway on loopback.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { findCodex } from "../../run-adapters-codex/dist/binary.js";
import { verifyCodexBinary } from "../../run-adapters-codex/dist/verify.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { streamingSandbox } from "./fixtures/streaming-sandbox.mjs";
import { scratch, serve, startInProcessRunner, withEnv } from "./support.mjs";

const { runFolder } = await import("../dist/workspace/index.js");

const pinned = verifyCodexBinary(findCodex());
const skip = process.platform !== "linux" ? "the stop signals are held on Linux alone" : pinned instanceof Error && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== "1" ? pinned.message : false;

const until = async (done, what, ms = 60_000) => {
  for (const end = Date.now() + ms; !(await done()); await new Promise((r) => setTimeout(r, 100))) if (Date.now() > end) assert.fail(`not within ${ms} ms: ${what}`);
};

/** This test process's own descendants, so nothing else on the machine is ever signalled. */
function descendants() {
  const rows = execFileSync("ps", ["-eo", "pid=,ppid=,args="], { maxBuffer: 64 * 1024 * 1024 }).toString().split("\n").map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean).map(([, pid, ppid, args]) => ({ pid: Number(pid), ppid: Number(ppid), args }));
  const under = new Set([process.pid]);
  for (let grown = true; grown; ) {
    grown = false;
    for (const row of rows) if (under.has(row.ppid) && !under.has(row.pid)) under.add(row.pid), (grown = true);
  }
  return rows.filter((row) => row.pid !== process.pid && under.has(row.pid));
}
const APP_SERVER = /codex app-server --stdio/;
const CODE_MODE_HOST = /codex-code-mode-host/;

test("a command under way when a stop signals every process of the runner's still gives the model its output", { skip, timeout: 240_000 }, async (t) => {
  const dir = await scratch(t);
  const started = join(dir, "started");
  // The script yields before the command ends, as one of minutes does, and the model waits on it.
  const script = `// @exec: {"yield_time_ms": 3000}\nconst r = await tools.bash({ command: "echo once >> ${started}; sleep 20; echo MARK-$((6*7))" }); text(JSON.stringify(r));`;
  let waiting = false;
  const gw = await startFauxGateway({
    text: "done",
    call: (request) => {
      const input = request.body.input ?? [];
      if (!input.some((item) => item.type === "additional_tools")) return;
      if (!input.some((item) => item.type === "custom_tool_call")) return { custom: true, name: "exec", input: script, id: "call_exec_1" };
      const cell = JSON.stringify(input).match(/Script running with cell ID (\w+)/)?.[1];
      if (!cell || input.some((item) => item.type === "function_call")) return;
      waiting = true;
      return { name: "wait", input: { cell_id: cell, yield_time_ms: 120_000 }, id: "call_wait_1" };
    },
  });
  t.after(() => gw.close());
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENT_MODEL_BASE_URL: `${gw.url}/v1`, AGENT_MODEL: "gpt-6.1-terra", AGENT_MODEL_API_KEY: randomBytes(8).toString("hex"), AGENT_MODEL_PRICE: "1,2,0.5" }, ["AGENTRUN_EXPERIMENTAL_CODEX_TUI", "AGENTRUN_CODEX_STANDIN", "AGENTRUN_SERVE_CODEX_STANDIN"]);
  const data = join(dir, "agents");
  const server = await serve(t, { faux: undefined, data, runner: false });
  const close = await startInProcessRunner(data, { faux: undefined, childRuns: {}, computerForClaim: async (launch) => streamingSandbox(runFolder(data, launch.agentId, launch.runId)), mcpOwn: server.own, serverFacts: server.serverFacts, runnerTiming: { drainMs: 90_000 } });
  let closed = false;
  t.after(() => (closed ? undefined : close()));
  await server.store.agents.create({ id: "coder", name: "coder" }, { id: "rev-stop", kind: "agentic", body: { instructions: "Answer.", harness: "codex", tools: ["bash"] } });
  await server.store.runs.create({ id: "run-stop-1", agentId: "coder", revisionId: "rev-stop" }, { body: { input: { content: "Run the command." }, title: "t", place: { mode: "runner" }, harness: "codex", model: { provider: "agent-model", modelId: "gpt-6.1-terra" }, caller: "token:default" } });
  // The wait's own id is in a request only once the command has ended, so what is waited for is the gateway's answer.
  await until(() => existsSync(started) && waiting, "the model waits on the command");

  const hit = descendants().filter((row) => APP_SERVER.test(row.args) || CODE_MODE_HOST.test(row.args) || /run-child\.js/.test(row.args));
  assert.ok(hit.some((row) => APP_SERVER.test(row.args)) && hit.some((row) => CODE_MODE_HOST.test(row.args)), hit.map((row) => row.args).join("\n"));
  assert.ok(!gw.requests.some((request) => JSON.stringify(request.body).includes("call_wait_1")), "the command is still under way");
  for (const row of hit) for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.kill(row.pid, signal);
  closed = true;
  await close();

  const run = (await server.api("GET", "/runs/run-stop-1")).body;
  assert.equal(run.status, "completed", JSON.stringify(run.error));
  assert.ok(JSON.stringify(gw.requests.at(-1).body.input).includes("MARK-42"), JSON.stringify(gw.requests.at(-1).body.input.slice(-4)));
  assert.equal(readFileSync(started, "utf8"), "once\n", "run once");
  // Held stops and all, the run's end took both.
  await until(() => !descendants().some((row) => APP_SERVER.test(row.args) || CODE_MODE_HOST.test(row.args)), "the app-server and its code-mode host are gone", 10_000);
});
