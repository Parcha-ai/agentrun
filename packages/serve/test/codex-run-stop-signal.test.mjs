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

/** A Codex run on `content` with a computer of its own, `bash` in it and its model at `gw`; `runner` starts another runner.
 *  On SQLite alone: a server on Postgres serves others, and runs a code-mode model only with its jail. */
async function commanded(t, gw, dir, content) {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENT_MODEL_BASE_URL: `${gw.url}/v1`, AGENT_MODEL: "gpt-6.1-terra", AGENT_MODEL_API_KEY: randomBytes(8).toString("hex"), AGENT_MODEL_PRICE: "1,2,0.5" }, ["AGENTRUN_EXPERIMENTAL_CODEX_TUI", "AGENTRUN_CODEX_STANDIN", "AGENTRUN_SERVE_CODEX_STANDIN"]);
  const data = join(dir, "agents");
  const server = await serve(t, { faux: undefined, data, runner: false });
  const runner = () => startInProcessRunner(data, { faux: undefined, childRuns: {}, computerForClaim: async (launch) => streamingSandbox(runFolder(data, launch.agentId, launch.runId)), mcpOwn: server.own, serverFacts: server.serverFacts, runnerTiming: { drainMs: 90_000 } });
  const close = await runner();
  await server.store.agents.create({ id: "coder", name: "coder" }, { id: "rev-stop", kind: "agentic", body: { instructions: "Answer.", harness: "codex", tools: ["bash"] } });
  await server.store.runs.create({ id: "run-stop-1", agentId: "coder", revisionId: "rev-stop" }, { body: { input: { content }, title: "t", place: { mode: "runner" }, harness: "codex", model: { provider: "agent-model", modelId: "gpt-6.1-terra" }, caller: "token:default" } });
  return { server, close, runner };
}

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
  const { server, close: closeRunner } = await commanded(t, gw, dir, "Run the command.");
  let closed = false;
  const close = () => ((closed = true), closeRunner());
  t.after(() => (closed ? undefined : close()));
  // The wait's own id is in a request only once the command has ended, so what is waited for is the gateway's answer.
  await until(() => existsSync(started) && waiting, "the model waits on the command");

  const hit = descendants().filter((row) => APP_SERVER.test(row.args) || CODE_MODE_HOST.test(row.args) || /run-child\.js/.test(row.args));
  assert.ok(hit.some((row) => APP_SERVER.test(row.args)) && hit.some((row) => CODE_MODE_HOST.test(row.args)), hit.map((row) => row.args).join("\n"));
  assert.ok(!gw.requests.some((request) => JSON.stringify(request.body).includes("call_wait_1")), "the command is still under way");
  for (const row of hit) for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.kill(row.pid, signal);
  await close();

  const run = (await server.api("GET", "/runs/run-stop-1")).body;
  assert.equal(run.status, "completed", JSON.stringify(run.error));
  assert.ok(JSON.stringify(gw.requests.at(-1).body.input).includes("MARK-42"), JSON.stringify(gw.requests.at(-1).body.input.slice(-4)));
  assert.equal(readFileSync(started, "utf8"), "once\n", "run once");
  // Held stops and all, the run's end took both.
  await until(() => !descendants().some((row) => APP_SERVER.test(row.args) || CODE_MODE_HOST.test(row.args)), "the app-server and its code-mode host are gone", 10_000);
});

const WORK = "(The person stopped the work above here.)";
for (const [where, command, half, lost, said, body = {}] of [
  ["between two steps", "echo one", false, false, 1],
  ["not between two steps by its host", "echo one", false, false, 0, { by_host: true }],
  ["not between two steps by its host's pause", "echo one", false, false, 0, { pause: "question" }],
  ["between two steps, and the next runner has the run", "echo one", false, true, 1],
  ["while a command runs, by the command's own result alone", "echo one; sleep 20", false, false, 0],
  ["half way through an answer after a step, by the answer's own note alone", "echo one", true, false, 0],
]) test(`Codex is told where a person stopped its work: ${where}`, { skip, timeout: 240_000 }, async (t) => {
  const items = (body) => body.input ?? [];
  const words = (item) => (item.content ?? []).map((part) => part.text).join("");
  const asks = (body, content) => items(body).some((item) => item.role === "user" && words(item) === content);
  const first = (body) => asks(body, "Take a step.") && !asks(body, "And now?");
  const stepped = (body) => items(body).at(-1)?.type === "custom_tool_call_output";
  const script = `const r = await tools.bash({ command: ${JSON.stringify(command)} }); text(JSON.stringify(r));`;
  const gw = await startFauxGateway({
    text: ({ body }) => (first(body) ? "Half of an answer. ".repeat(20) : "Answered."),
    call: ({ body }) => (first(body) && !stepped(body) ? { custom: true, name: "exec", input: script, id: "call_exec_1" } : undefined),
    begin: ({ body }) => half && first(body) && stepped(body),
    hang: ({ body }) => !half && first(body) && stepped(body),
  });
  t.after(() => gw.close());
  const asked = () => gw.requests.map(({ body }) => body).filter((body) => body && items(body).length > 0);
  const { server, close, runner } = await commanded(t, gw, await scratch(t), "Take a step.");
  const closing = [close];
  t.after(() => Promise.all(closing.map((end) => end())));
  await until(() => asked().some((body) => first(body) && (command.includes("sleep") || stepped(body))), "at the place to stop");
  await new Promise((r) => setTimeout(r, half || command.includes("sleep") ? 4_000 : 500));
  await server.store.command("run-stop-1", { kind: "stop", body });
  await until(async () => (await server.store.runs.get("run-stop-1")).state === "stopped", "stopped");
  if (lost) {
    await closing.pop()();
    closing.push(await runner());
  }
  const told = async (content) => {
    assert.equal((await server.api("POST", "/runs/run-stop-1/messages", { content })).status, 202);
    await until(() => asked().some((body) => asks(body, content)), `asked ${content}`);
    return items(asked().find((body) => asks(body, content)));
  };
  for (const content of ["And now?", "And then?"]) {
    const thread = await told(content);
    const places = thread.flatMap((item, at) => (words(item).includes(WORK) ? [at] : []));
    assert.equal(places.length, said, JSON.stringify(thread.slice(-6)));
    if (said) assert.deepEqual([thread[places[0] - 1].type, words(thread[places[0] + 1])], ["custom_tool_call_output", "And now?"]);
    await until(async () => (await server.api("GET", "/runs/run-stop-1")).body.state !== "working", "answered");
  }
});
