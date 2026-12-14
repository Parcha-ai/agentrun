// computers_exec, the MCP endpoint's command in the background on a held computer (mcp-computers.ts): one call of POST
// /v2/computers/held/{id}/exec. A client that declares the Tasks extension (io.modelcontextprotocol/tasks, 2026-07-28)
// gets it as a task, `exec:<computer id>:<process id>`, which tasks/get follows to its exit through the computer's call
// route (computer-exec.ts readExec) and tasks/cancel kills; any other client gets the process's id and a poll line whose
// waits stay under the 60 s a stock Claude Code cuts a silent tool call at. Every tasks/* result is checked
// against the extension's vendored JSON schema (mcp-tasks.test.mjs says where it is from).
//
// The served case runs on --faux's desktops, claimed through the runner's seam (computers-held-fixture.mjs), so nothing is
// rented; the task's reads of a long output run over a scripted call route.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import { claimSeam, heldServer, tableNow } from "./computers-held-fixture.mjs";
import { scratch, serve } from "./support.mjs";

const { computerTools, EXEC_TASKS, START_TASKS } = await import("../dist/mcp-computers.js");
const { EXEC_TAIL, WAIT_MS } = await import("../dist/computer-exec.js");
const { tasksExtension } = await import("../dist/mcp-tasks.js");
const { MAX_TEXT } = await import("../dist/mcp-tool.js");

const TASKS = "io.modelcontextprotocol/tasks";
/** How long a command's kept end is read: a day (computers-held.ts EXEC_KEEP_MS). */
const DAY = 24 * 60 * 60_000;
const DECLARES = { extensions: { [TASKS]: {} } };
const schema = JSON.parse(await readFile(new URL("./fixtures/ext-tasks-2026-07-28.schema.json", import.meta.url), "utf8"));
const ajv = new Ajv2020({ strict: false, validateFormats: false });
ajv.addSchema(schema);
/** `value` is the extension's `name` ($defs), or the test fails naming why. */
function holds(name, value) {
  const valid = ajv.getSchema(`${schema.$id}#/$defs/${name}`);
  assert.ok(valid(value), `${name}: ${JSON.stringify(valid.errors)} for ${JSON.stringify(value)}`);
}
/** A tasks/cancel or tasks/update result: resultType alone, beside the server's _meta. */
const acked = (result) => assert.deepEqual(Object.keys(result).filter((key) => key !== "_meta"), ["resultType"], JSON.stringify(result));

/** A 2026-07-28 caller of the endpoint with these client capabilities (the extension declared by default). */
function caller(server, capabilities = DECLARES) {
  let id = 0;
  const post = async (method, params = {}, expectedStatus = 200) => {
    const named = method === "tools/call" ? params.name : method.startsWith("tasks/") ? params.taskId : undefined;
    const res = await fetch(`${server.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${server.token}`,
        "mcp-protocol-version": "2026-07-28", "mcp-method": method, ...(named ? { "mcp-name": named } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": capabilities } } }),
    });
    const text = await res.text();
    assert.equal(res.status, expectedStatus, `${method}: ${text}`);
    return JSON.parse(text);
  };
  const result = async (method, params, shape) => {
    const body = await post(method, params);
    assert.equal(body.error, undefined, `${method}: ${JSON.stringify(body)}`);
    if (shape) holds(shape, body.result);
    return body.result;
  };
  const tool = (name, args) => result("tools/call", { name, arguments: args });
  /** tasks/get until its status is one of `wanted`, each answer a GetTaskResult. */
  const until = async (taskId, wanted) => {
    for (const end = Date.now() + 60_000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 100))) {
      const task = await result("tasks/get", { taskId }, "GetTaskResult");
      if (wanted.includes(task.status)) return task;
    }
    assert.fail(`task ${taskId} never reached ${wanted}`);
  };
  return { post, result, tool, until };
}

for (const fails of [false, true]) {
  test(`served: a slow computers_start task follows its first run through ${fails ? "a refusal" : "a provider change"}`, { timeout: 120_000 }, async (t) => {
    const seam = claimSeam(await scratch(t), { full: ["faux-dial"] });
    const gate = Promise.withResolvers();
    const server = await serve(t, {
      mcpRouteTable: tableNow(), mcpTiming: { startMs: 1_000, stepMs: 200 },
      computerForClaim: async (...args) => {
        await gate.promise;
        return seam.computerForClaim(...args);
      },
    });
    const mcp = caller(server);
    const args = { kind: "desktop", idempotency_key: "slow", ...(fails ? { provider: "faux-dial" } : {}) };
    const { tools } = await mcp.result("tools/list");
    const schemaOf = (name) => ajv.compile(tools.find((one) => one.name === name).outputSchema);
    const valid = schemaOf("computers_start");
    const start = await mcp.tool("computers_start", args);
    const { taskId } = start;
    try {
      holds("CreateTaskResult", start);
      assert.equal(start.status, "working");
      const listed = (await mcp.tool("computers_list", {})).structuredContent;
      assert.ok(schemaOf("computers_list")(listed), JSON.stringify(listed));
      assert.equal(taskId, `start:${listed.computers[0].id}`);
      const plain = await caller(server, {}).tool("computers_start", args);
      assert.ok(valid(plain.structuredContent), JSON.stringify(valid.errors));
      assert.deepEqual([plain.resultType, plain.structuredContent.state, plain.structuredContent.idempotency_key], ["complete", "starting", "slow"]);
      acked(await mcp.result("tasks/update", { taskId, inputResponses: {} }, "UpdateTaskResult"));
      const working = await mcp.result("tasks/get", { taskId }, "GetTaskResult");
      assert.deepEqual([working.status, working.createdAt], ["working", start.createdAt]);
      assert.equal((await caller(server, {}).post("tasks/get", { taskId }, 400)).error.code, -32021);
    } finally {
      gate.resolve();
    }
    const done = await mcp.until(taskId, ["completed"]);
    assert.equal(done.createdAt, start.createdAt);
    const value = done.result.structuredContent;
    assert.ok(valid(value), JSON.stringify(valid.errors));
    assert.deepEqual(JSON.parse(done.result.content[0].text), value);
    if (fails) {
      assert.equal(done.result.isError, true);
      assert.equal(value.error.code, "computer_unavailable");
      return;
    }
    assert.equal(done.result.isError, undefined);
    assert.equal(value.provider, "faux-desktop");
    assert.notEqual(taskId, `start:${value.id}`, "use the provider that came up");
    acked(await mcp.result("tasks/cancel", { taskId }, "CancelTaskResult"));
    const replay = await mcp.tool("computers_start", args);
    assert.equal(replay.resultType, "complete", "an immediate answer stays inline");
    assert.deepEqual({ ...value, age_s: replay.structuredContent.age_s }, replay.structuredContent);
    assert.equal(seam.boxes.length, 1);
    await mcp.tool("computers_release", { id: value.id });
  });
}

test("cancelling a pending start releases its first run, and an unknown start is never released", async () => {
  const first = "01234567-89ab-7cde-8fab-0123456789ab";
  const taskId = `start:${first}`;
  const calls = [];
  const context = {
    call: async ({ method, path }) => {
      calls.push([method, path]);
      const status = path.endsWith(first) ? (method === "GET" ? 202 : 200) : 404;
      return { status, bytes: Buffer.from(JSON.stringify({ id: first, state: "starting", provider: "fake" })) };
    },
  };
  const extension = tasksExtension(new Map([["start", START_TASKS]]));
  assert.deepEqual(await extension.answer("tasks/cancel", { taskId }, context, DECLARES), { result: {} });
  assert.deepEqual(calls, [["GET", `/computers/held/${first}`], ["DELETE", `/computers/held/${first}`]]);
  const missing = await extension.answer("tasks/cancel", { taskId: taskId.slice(0, -1) + "c" }, context, DECLARES);
  assert.equal(missing.error.code, -32602);
  assert.equal(calls.at(-1)[0], "GET");
});

/** A fake process on `box`, as process.start, process.list, process.read and process.signal answer it: `state` is
 *  changed by the test, and a KILL ends it, killed. */
function fakeProcess(box, state) {
  const signals = [];
  box.overrides["process.start"] = () => ({ id: state.id, pid: 77 });
  box.overrides["process.list"] = () => ({ processes: [{ id: state.id, pid: 77, argv: ["make", "test"], argvClipped: false, pty: false, running: state.running, exitCode: state.running || state.signal ? null : state.exitCode, signal: state.signal ?? null, startedAt: state.startedAt, endedAt: state.running ? null : state.startedAt + 1_000 }], truncated: false, next: 1 });
  box.overrides["process.read"] = ({ stream, offset, maxBytes }) => {
    const all = Buffer.from(state[stream] ?? "");
    const part = all.subarray(offset, offset + maxBytes);
    return { data: part.toString("base64"), nextOffset: offset + part.length, dropped: 0, exited: !state.running, size: all.length };
  };
  box.overrides["process.signal"] = (params) => {
    signals.push(params);
    if (params.signal === "KILL") Object.assign(state, { running: false, signal: "KILL" });
    return {};
  };
  return signals;
}

test("computers_exec is one call of POST /computers/held/{id}/exec, its argv, cwd and env the route's body; a refusal of the route is the tool's error as it is", async () => {
  const sent = [];
  const refusal = { error: { code: "input_invalid", message: "argv is a non-empty array of strings: the program and its arguments", retryable: false, request_id: "req_test", fields: [{ field: "argv", reason: "wrong_type", message: "m" }] } };
  const context = { call: async (request) => (sent.push(request), { status: 422, headers: {}, bytes: Buffer.from(JSON.stringify(refusal)), tooBig: false }), origin: "http://serve.test", version: "0", requestId: "req_test" };
  const exec = computerTools().find((one) => one.name === "computers_exec");
  const refused = await exec.run({ id: "run/1", argv: "make test", cwd: "/w", env: { A: "1" } }, context);
  assert.deepEqual(sent, [{ method: "POST", path: "/computers/held/run%2F1/exec", body: { argv: "make test", cwd: "/w", env: { A: "1" } } }]);
  assert.deepEqual([refused.isError, refused.structuredContent], [true, refusal], "the route's 422, its field the tool's argument of the same name");
});

test("served: computers_exec answers a client without tasks the process's id and a poll line under 60 s a wait; a Tasks client a task that tasks/get follows to its exit and tasks/cancel kills; its release keeps each command's end (killing one still running), says what became of each, and the task and GET /computers/held/{id}/exec/{process_id} read that end after", { timeout: 240_000 }, async (t) => {
  const seam = claimSeam(await scratch(t));
  const { server } = await heldServer(t, { seam });
  const mcp = caller(server);
  const plainClient = caller(server, {});
  const got = (await plainClient.tool("computers_start", { kind: "desktop" })).structuredContent;
  assert.equal(typeof got.id, "string", JSON.stringify(got));
  const box = seam.boxes[0];
  const state = { id: "p7", running: true, startedAt: Date.now() - 3_000, stdout: "line 1\nline 2\n", stderr: "warn\n", exitCode: 0 };
  const signals = fakeProcess(box, state);

  // A client without tasks: the route's answer, and how to follow it with computers_call.
  const plain = await plainClient.tool("computers_exec", { id: got.id, argv: ["make", "test"] });
  assert.equal(plain.resultType, "complete");
  assert.deepEqual([plain.structuredContent.id, plain.structuredContent.process_id, plain.structuredContent.pid], [got.id, "p7", 77], JSON.stringify(plain.structuredContent));
  const poll = plain.structuredContent.poll;
  for (const how of [`process.wait", params: {id: "p7", timeoutMs: ${WAIT_MS}}}`, "Claude Code's is 60 s unless MCP_TOOL_TIMEOUT raises it", `process.read {id: "p7"`, `process.signal {id: "p7"`, `computers_call {id: "${got.id}", method:`, "stays held while it does"]) assert.ok(poll.includes(how), `its poll says ${how}: ${poll}`);
  assert.ok(WAIT_MS <= 50_000, "a wait the poll line names is 50 s or less: under the 60 s a stock Claude Code cuts a silent tool call at");

  // A Tasks client: a task at once, followed to its exit.
  const exec = await mcp.tool("computers_exec", { id: got.id, argv: ["make", "test"], cwd: "/workspace", env: { CI: "1" } });
  holds("CreateTaskResult", exec);
  assert.deepEqual([exec.resultType, exec.taskId, exec.status, exec.createdAt], ["task", `exec:${got.id}:p7`, "working", new Date(state.startedAt).toISOString()]);
  assert.deepEqual(box.calls.filter(([method]) => method === "process.start").at(-1)[1], { argv: ["make", "test"], cwd: "/workspace", env: { CI: "1" } });
  const running = await mcp.result("tasks/get", { taskId: exec.taskId }, "GetTaskResult");
  assert.equal(running.status, "working");
  assert.match(running.statusMessage, /^Running for \d+ s: make test\. stdout \(14 bytes\) ends: line 1\nline 2\. stderr \(5 bytes\) ends: warn\.$/, running.statusMessage);
  // GET /computers/held/{id}/exec/{process_id} while it runs: each stream's data says its encoding; nothing is kept yet.
  const read = (processId) => fetch(`${server.baseUrl}/computers/held/${got.id}/exec/${processId}`, { headers: { authorization: `Bearer ${server.token}` } });
  const live = await (await read("p7")).json();
  assert.deepEqual([live.running, live.ended_by, live.kept_until, live.stdout.encoding, live.stderr.encoding], [true, null, null, "base64", "base64"], JSON.stringify(live));
  acked(await mcp.result("tasks/update", { taskId: exec.taskId, inputResponses: { any: { action: "accept" } } }, "UpdateTaskResult"));
  state.running = false;
  const ended = await mcp.until(exec.taskId, ["completed"]);
  const valid = ajv.compile(computerTools().find((one) => one.name === "computers_exec").outputSchema);
  assert.ok(valid(ended.result.structuredContent), JSON.stringify(valid.errors));
  assert.deepEqual(ended.result.structuredContent, { ok: true, value: { process: "p7", exitCode: 0, signal: null, ended_by: "itself", stdout: "line 1\nline 2\n", stderr: "warn\n", stdout_bytes: 14, stderr_bytes: 5, encoding: "utf8" } }, JSON.stringify(ended.result));
  // Its end is kept from that read on (as a GET's is), for a day: ttlMs is from the task's creation to then.
  const endedKept = await (await read("p7")).json();
  assert.equal(typeof endedKept.kept_until, "number", JSON.stringify(endedKept));
  assert.ok(Math.abs(endedKept.kept_until - (Date.now() + DAY)) < 60_000, `kept a day from now: ${endedKept.kept_until}`);
  assert.equal(Date.parse(ended.createdAt) + ended.ttlMs, endedKept.kept_until, "createdAt + ttlMs is when its kept end goes");

  // Another command, which tasks/cancel kills: its end says so (KILL), and that nothing else ended it.
  Object.assign(state, { id: "p9", running: true, exitCode: null });
  const cancelled = await mcp.tool("computers_exec", { id: got.id, argv: ["make", "test"] });
  assert.equal(cancelled.taskId, `exec:${got.id}:p9`);
  acked(await mcp.result("tasks/cancel", { taskId: cancelled.taskId }, "CancelTaskResult"));
  assert.deepEqual(signals, [{ id: "p9", signal: "KILL" }], "the cancel killed the process");
  const killed = await mcp.until(cancelled.taskId, ["completed"]);
  assert.deepEqual([killed.result.structuredContent.value.exitCode, killed.result.structuredContent.value.signal, killed.result.structuredContent.value.ended_by], [null, "KILL", "itself"], "a killed process reads completed, its signal saying so");

  for (const taskId of [`exec:${got.id}:p99`, `exec:${got.id}`, "exec:no-such-computer:p7"]) assert.equal((await mcp.post("tasks/get", { taskId })).error?.code, -32602, taskId);

  // Let go: the release kept the end of each command computers_exec started, and says what became of each.
  const released = (await mcp.tool("computers_release", { id: got.id })).structuredContent;
  assert.equal(released.released, true);
  assert.deepEqual(released.processes, [{ task_id: exec.taskId, process_id: "p7", argv: ["make", "test"], started_at: state.startedAt, exit_code: 0, signal: null, ended_by: "itself" }, { task_id: cancelled.taskId, process_id: "p9", argv: ["make", "test"], started_at: state.startedAt, exit_code: null, signal: "KILL", ended_by: "itself" }], JSON.stringify(released));
  // The task reads its end after the release, as it read before; one the computer never ran here is over.
  const after = await mcp.result("tasks/get", { taskId: exec.taskId }, "GetTaskResult");
  assert.equal(after.status, "completed", JSON.stringify(after));
  assert.deepEqual(after.result.structuredContent, { ok: true, value: { process: "p7", exitCode: 0, signal: null, ended_by: "itself", stdout: "line 1\nline 2\n", stderr: "warn\n", stdout_bytes: 14, stderr_bytes: 5, encoding: "utf8" } }, JSON.stringify(after.result));
  assert.equal(after.ttlMs, ended.ttlMs, "the same end, kept once");
  const over = await mcp.post("tasks/get", { taskId: `exec:${got.id}:p99` });
  assert.equal(over.error?.code, -32602, JSON.stringify(over));
  assert.match(over.error.message, new RegExp(`exec:${got.id}:p99 is over: its computer was let go`));
  // GET /computers/held/{id}/exec/{process_id} answers the kept end; a process with none kept is 404.
  const kept = await read("p7");
  const keptBody = await kept.json();
  assert.equal(kept.status, 200, JSON.stringify(keptBody));
  assert.deepEqual([keptBody.id, keptBody.process_id, keptBody.running, keptBody.exit_code, keptBody.signal, keptBody.ended_by, keptBody.argv, keptBody.kept_until], [got.id, "p7", false, 0, null, "itself", ["make", "test"], endedKept.kept_until]);
  assert.deepEqual([Buffer.from(keptBody.stdout.data, "base64").toString(), keptBody.stdout.size, keptBody.stdout.from, keptBody.stdout.encoding, keptBody.stderr.encoding], ["line 1\nline 2\n", 14, 0, "base64", "base64"]);
  assert.equal((await read("p99")).status, 404);
  const refused = await plainClient.post("tools/call", { name: "computers_exec", arguments: { id: got.id, argv: ["true"] } });
  assert.deepEqual([refused.result?.isError, refused.result?.structuredContent?.error?.code], [true, "computer_not_live"], JSON.stringify(refused));

  // A command still running when its computer is let go: the release kills it and keeps that end, said as the release's.
  const second = (await plainClient.tool("computers_start", { kind: "desktop" })).structuredContent;
  const secondBox = seam.boxes.at(-1);
  const busy = { id: "p8", running: true, startedAt: Date.now() - 1_000, stdout: "training\n", stderr: "", exitCode: null };
  const busySignals = fakeProcess(secondBox, busy);
  const job = await mcp.tool("computers_exec", { id: second.id, argv: ["sleep", "300"] });
  // A read of the command between the release's KILL and its own read of the end (a task's tasks/get, say) finds it
  // ended: the end it keeps is still the release's.
  const kill = secondBox.overrides["process.signal"];
  let raced;
  secondBox.overrides["process.signal"] = async (params) => {
    const answer = kill(params);
    raced = await (await fetch(`${server.baseUrl}/computers/held/${second.id}/exec/p8`, { headers: { authorization: `Bearer ${server.token}` } })).json();
    return answer;
  };
  const letGo = (await mcp.tool("computers_release", { id: second.id })).structuredContent;
  assert.deepEqual([raced?.running, raced?.ended_by], [false, "release"], `a read while the release kills it keeps the release's end: ${JSON.stringify(raced)}`);
  assert.deepEqual(busySignals, [{ id: "p8", signal: "KILL" }], "the release killed the command before it let the computer go");
  assert.deepEqual(letGo.processes, [{ task_id: job.taskId, process_id: "p8", argv: raced.argv, started_at: raced.started_at, exit_code: null, signal: "KILL", ended_by: "release" }], JSON.stringify(letGo));
  const killedAtRelease = await mcp.result("tasks/get", { taskId: job.taskId }, "GetTaskResult");
  assert.deepEqual([killedAtRelease.status, killedAtRelease.result.structuredContent.value.signal, killedAtRelease.result.structuredContent.value.ended_by, killedAtRelease.result.structuredContent.value.stdout], ["completed", "KILL", "release", "training\n"], JSON.stringify(killedAtRelease));
  const releaseKept = await (await fetch(`${server.baseUrl}/computers/held/${second.id}/exec/p8`, { headers: { authorization: `Bearer ${server.token}` } })).json();
  assert.equal(Date.parse(killedAtRelease.createdAt) + killedAtRelease.ttlMs, releaseKept.kept_until, "createdAt + ttlMs is when the end its release kept goes");
  // A computer whose commands none were started by exec answers an empty list.
  const third = (await plainClient.tool("computers_start", { kind: "desktop" })).structuredContent;
  assert.deepEqual((await plainClient.tool("computers_release", { id: third.id })).structuredContent.processes, []);
});

test("served: a command started while its computer's release reads the ones before it is refused and killed, never answered and then lost: each exec and the release are ordered through one store row per computer", { timeout: 120_000 }, async (t) => {
  const seam = claimSeam(await scratch(t));
  const { server } = await heldServer(t, { seam });
  const mcp = caller(server);
  const got = (await mcp.tool("computers_start", { kind: "desktop" })).structuredContent;
  const box = seam.boxes[0];
  const procs = new Map();
  const signals = [];
  let next = 8;
  box.overrides["process.start"] = ({ argv }) => {
    const id = `p${next++}`;
    procs.set(id, { id, argv, running: true, signal: null, startedAt: Date.now() });
    return { id, pid: 70 + next };
  };
  box.overrides["process.read"] = ({ offset }) => ({ data: "", nextOffset: offset, dropped: 0, exited: true, size: 0 });
  box.overrides["process.signal"] = (params) => {
    signals.push(params);
    const one = procs.get(params.id);
    if (one && params.signal === "KILL") Object.assign(one, { running: false, signal: "KILL" });
    return {};
  };
  // The release's first read of a command exec started: another exec starts on the computer then, and is answered,
  // before that read is.
  let armed = false;
  let late;
  box.overrides["process.list"] = async () => {
    if (armed && late === undefined) {
      late = fetch(`${server.baseUrl}/computers/held/${got.id}/exec`, { method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" }, body: JSON.stringify({ argv: ["sleep", "301"] }) })
        .then(async (res) => ({ status: res.status, body: await res.json() }));
      await late;
    }
    return { processes: [...procs.values()].map((one) => ({ id: one.id, pid: 77, argv: one.argv, argvClipped: false, pty: one.pty, running: one.running, exitCode: null, signal: one.signal, startedAt: one.startedAt, endedAt: one.running ? null : one.startedAt + 1 })), truncated: false, next: 1 };
  };
  const first = await mcp.tool("computers_exec", { id: got.id, argv: ["sleep", "300"] });
  assert.equal(first.taskId, `exec:${got.id}:p8`, JSON.stringify(first));
  armed = true;
  const released = (await mcp.tool("computers_release", { id: got.id })).structuredContent;
  assert.ok(late, "the release read the command before it");
  const lateAnswer = await late;
  assert.deepEqual([lateAnswer.status, lateAnswer.body.error?.code], [409, "computer_not_live"], `the exec that started once the release had begun is refused, never answered a process its release then loses: ${JSON.stringify(lateAnswer)}`);
  assert.ok(signals.some((one) => one.id === "p9" && one.signal === "KILL"), `its process was killed: ${JSON.stringify(signals)}`);
  assert.deepEqual(released.processes, [{ task_id: first.taskId, process_id: "p8", argv: ["sleep", "300"], started_at: procs.get("p8").startedAt, exit_code: null, signal: "KILL", ended_by: "release" }], JSON.stringify(released));
  const read = await fetch(`${server.baseUrl}/computers/held/${got.id}/exec/p9`, { headers: { authorization: `Bearer ${server.token}` } });
  assert.equal(read.status, 404, "nothing kept of a command refused");
});

/** What a process in a terminal wrote there, in boxProcesses: a prompt. */
const TERMINAL = Buffer.from("$ ");

/** Processes on held computer `box` as process.start, process.list, process.read and process.signal answer them: each
 *  runs until the test ends it (`procs`) or a KILL does, the KILLs in `signals`. */
function boxProcesses(box) {
  const procs = new Map();
  const signals = [];
  let next = 8;
  box.overrides["process.start"] = ({ argv, pty }) => {
    const id = `p${next++}`;
    procs.set(id, { id, argv, pty: pty !== undefined, running: true, exitCode: null, signal: null, startedAt: Date.now() });
    return { id, pid: 70 + next };
  };
  // A process in a terminal has one stream, "pty" (what it wrote there: TERMINAL); any other has stdout and stderr,
  // empty. A read of a stream the process does not have is refused, as the daemon refuses it.
  box.overrides["process.read"] = ({ id, stream, offset }) => {
    const one = procs.get(id);
    if (one && (one.pty ? stream !== "pty" : stream === "pty")) throw new Error(`process ${id} has no ${stream} stream`);
    const all = one?.pty ? TERMINAL : Buffer.alloc(0);
    return { data: all.subarray(offset).toString("base64"), nextOffset: all.length, dropped: 0, exited: !one?.running, size: all.length };
  };
  box.overrides["process.signal"] = (params) => {
    signals.push(params);
    const one = procs.get(params.id);
    if (one && params.signal === "KILL") Object.assign(one, { running: false, signal: "KILL" });
    return {};
  };
  const list = () => ({ processes: [...procs.values()].map((one) => ({ id: one.id, pid: 77, argv: one.argv, argvClipped: false, pty: one.pty, running: one.running, exitCode: one.exitCode, signal: one.signal, startedAt: one.startedAt, endedAt: one.running ? null : one.startedAt + 1 })), truncated: false, next: 1 });
  box.overrides["process.list"] = list;
  return { procs, signals, list };
}

test("served: a server started with process.start through POST /computers/held/{id}/call is in its computer's release answer, killed by it, as a command exec started is", { timeout: 120_000 }, async (t) => {
  const seam = claimSeam(await scratch(t));
  const { server } = await heldServer(t, { seam });
  const got = (await server.api("POST", "/computers/held", { kind: "desktop" })).body;
  const { procs, signals } = boxProcesses(seam.boxes[0]);
  const served = await server.api("POST", `/computers/held/${got.id}/call`, { method: "process.start", params: { argv: ["python3", "-m", "http.server", "8000"] } });
  assert.deepEqual([served.status, served.body.ok, served.body.value?.id], [200, true, "p8"], JSON.stringify(served.body));
  const job = await server.api("POST", `/computers/held/${got.id}/exec`, { argv: ["sleep", "75"] });
  assert.equal(job.body.process_id, "p9", JSON.stringify(job.body));
  Object.assign(procs.get("p9"), { running: false, exitCode: 0 });

  const released = await server.api("DELETE", `/computers/held/${got.id}`);
  assert.equal(released.status, 200, JSON.stringify(released.body));
  assert.deepEqual(released.body.processes, [
    { process_id: "p8", argv: ["python3", "-m", "http.server", "8000"], started_at: procs.get("p8").startedAt, exit_code: null, signal: "KILL", ended_by: "release" },
    { process_id: "p9", argv: ["sleep", "75"], started_at: procs.get("p9").startedAt, exit_code: 0, signal: null, ended_by: "itself" },
  ], JSON.stringify(released.body));
  assert.deepEqual(signals, [{ id: "p8", signal: "KILL" }], "the release killed the server before it let the computer go");
  const kept = await server.api("GET", `/computers/held/${got.id}/exec/p8`);
  assert.deepEqual([kept.status, kept.body.ended_by, kept.body.signal], [200, "release", "KILL"], JSON.stringify(kept.body));
});

test("served: a process.start in a terminal (pty) through POST /computers/held/{id}/call is killed by its computer's release and kept, its terminal's output as its stdout", { timeout: 120_000 }, async (t) => {
  const seam = claimSeam(await scratch(t));
  const { server } = await heldServer(t, { seam });
  const got = (await server.api("POST", "/computers/held", { kind: "desktop" })).body;
  const { procs, signals } = boxProcesses(seam.boxes[0]);
  const shell = await server.api("POST", `/computers/held/${got.id}/call`, { method: "process.start", params: { argv: ["sh", "-i"], pty: { cols: 80, rows: 24 } } });
  assert.deepEqual([shell.status, shell.body.value?.id], [200, "p8"], JSON.stringify(shell.body));

  const released = await server.api("DELETE", `/computers/held/${got.id}`);
  assert.equal(released.status, 200, JSON.stringify(released.body));
  assert.deepEqual(released.body.processes, [{ process_id: "p8", argv: ["sh", "-i"], started_at: procs.get("p8").startedAt, exit_code: null, signal: "KILL", ended_by: "release" }], JSON.stringify(released.body));
  assert.deepEqual(signals, [{ id: "p8", signal: "KILL" }], "the release killed the shell before it let the computer go");
  const kept = await server.api("GET", `/computers/held/${got.id}/exec/p8`);
  assert.deepEqual([kept.status, kept.body.ended_by, kept.body.signal], [200, "release", "KILL"], JSON.stringify(kept.body));
  assert.deepEqual([Buffer.from(kept.body.stdout.data, "base64").toString(), kept.body.stdout.size, kept.body.stderr.size], [TERMINAL.toString(), TERMINAL.length, 0], JSON.stringify(kept.body));
});

test("served: a process.start through POST /computers/held/{id}/call that lands once its computer's release began is killed and refused computer_not_live, never answered and then lost", { timeout: 120_000 }, async (t) => {
  const seam = claimSeam(await scratch(t));
  const { server } = await heldServer(t, { seam });
  const got = (await server.api("POST", "/computers/held", { kind: "desktop" })).body;
  const box = seam.boxes[0];
  const { procs, signals, list } = boxProcesses(box);
  const first = await server.api("POST", `/computers/held/${got.id}/call`, { method: "process.start", params: { argv: ["sleep", "300"] } });
  assert.equal(first.body.value?.id, "p8", JSON.stringify(first.body));
  // The release's first read of the processes started before it: another process.start lands on the computer then.
  let late;
  box.overrides["process.list"] = async () => {
    late ??= server.api("POST", `/computers/held/${got.id}/call`, { method: "process.start", params: { argv: ["sleep", "301"] } });
    await late;
    return list();
  };
  const released = await server.api("DELETE", `/computers/held/${got.id}`);
  assert.ok(late, "the release read the process before it");
  const lateAnswer = await late;
  assert.deepEqual([lateAnswer.status, lateAnswer.body.error?.code], [409, "computer_not_live"], JSON.stringify(lateAnswer.body));
  assert.ok(signals.some((one) => one.id === "p9" && one.signal === "KILL"), `its process was killed: ${JSON.stringify(signals)}`);
  assert.deepEqual(released.body.processes, [{ process_id: "p8", argv: ["sleep", "300"], started_at: procs.get("p8").startedAt, exit_code: null, signal: "KILL", ended_by: "release" }], JSON.stringify(released.body));
  assert.equal((await server.api("GET", `/computers/held/${got.id}/exec/p9`)).status, 404, "nothing kept of a process refused");
});

/** The end GET /computers/held/run-1/exec/p1 answers for `state`'s process once it ended, as the route reads and keeps
 *  it: each stream's last EXEC_TAIL bytes, ended_by itself, kept a day from its end. */
function routeEnd(state) {
  const stream = (all) => {
    const from = Math.max(0, all.length - EXEC_TAIL);
    return { size: all.length, from, data: all.subarray(from).toString("base64"), encoding: "base64" };
  };
  const endedAt = state.startedAt + 5_000;
  return { id: "run-1", process_id: "p1", running: false, argv: ["sh", "-c", "build"], started_at: state.startedAt, ended_at: endedAt, exit_code: 2, signal: null, ended_by: "itself", kept_until: endedAt + DAY, stdout: stream(state.stdout), stderr: stream(state.stderr) };
}

/** An exec task's computer route, scripted: process.list and process.read answer `state`'s process, and `status`
 *  overrides the call route's answer (a computer let go). GET /computers/held/run-1/exec/{process} answers `state.kept`
 *  (the end its release kept), else the end of a process listed and ended (routeEnd), 404 when there is neither. */
function execServer(state) {
  const calls = [];
  let status = 200;
  const answer = (code, body) => ({ status: code, headers: {}, bytes: Buffer.from(JSON.stringify(body)), tooBig: false });
  const call = async ({ method, path, body }) => {
    if (method === "GET") {
      assert.equal(path, "/computers/held/run-1/exec/p1");
      calls.push(["GET", path]);
      if (state.routeStatus) return answer(state.routeStatus, { error: { code: "upstream_failed", message: "the computer refused the read" } });
      const end = state.kept ?? (status === 200 && state.listed && !state.running ? routeEnd(state) : undefined);
      return end ? answer(200, end) : answer(404, { error: { code: "not_found", message: "no end kept for process p1" } });
    }
    assert.deepEqual([method, path], ["POST", "/computers/held/run-1/call"]);
    calls.push([body.method, body.params]);
    if (status !== 200) return answer(status, { error: { code: "computer_not_live", message: "run run-1's computer was let go" } });
    if (body.method === "process.list") {
      // A daemon whose table is full drops an ended process once a new command starts: listed this once, then gone.
      const listed = state.listed;
      if (state.evictAfterList) state.listed = false;
      return answer(200, { ok: true, value: { processes: listed ? [{ id: "p1", pid: 9, argv: ["sh", "-c", "build"], running: state.running, exitCode: state.running ? null : 2, signal: null, startedAt: state.startedAt, endedAt: state.running ? null : state.startedAt + 5_000 }] : [], truncated: false, next: 1 } });
    }
    if (body.method === "process.read") {
      const all = state[body.params.stream];
      const part = all.subarray(body.params.offset, body.params.offset + body.params.maxBytes);
      return answer(200, { ok: true, value: { data: part.toString("base64"), nextOffset: body.params.offset + part.length, dropped: 0, exited: !state.running, size: all.length } });
    }
    if (body.method === "process.signal") return answer(200, { ok: true, value: {} });
    throw new Error(`no ${body.method} here`);
  };
  return { calls, setStatus: (code) => (status = code), context: { call, origin: "http://serve.test", version: "0", requestId: "req_test", client: DECLARES } };
}

test("an exec task: its output's ends while it runs; at its exit the last EXEC_TAIL bytes of each stream, cut on a whole character and saying how to read the rest; once its computer is let go, the end its release kept, or over when none was", async () => {
  // stdout over the tail, a two-byte character across the cut; stderr short.
  const big = Buffer.concat([Buffer.alloc(10, "a"), Buffer.from("é"), Buffer.alloc(EXEC_TAIL - 15, "b"), Buffer.from("\nend of build\n")]);
  const cutAt = big.length - EXEC_TAIL;
  assert.deepEqual([big[cutAt - 1], big[cutAt]], [0xc3, 0xa9], "the tail starts inside é");
  const state = { listed: true, running: true, startedAt: Date.now() - 10_000, stdout: big, stderr: Buffer.from("warning: slow\n") };
  const server = execServer(state);
  const extension = tasksExtension(new Map([["exec", EXEC_TASKS]]));
  const get = async () => {
    const answered = await extension.answer("tasks/get", { taskId: "exec:run-1:p1" }, server.context, DECLARES);
    if (answered.result) holds("GetTaskResult", { resultType: "complete", ...answered.result });
    return answered;
  };

  const running = (await get()).result;
  assert.deepEqual([running.status, running.ttlMs], ["working", null], "kept as long as its computer is held");
  assert.match(running.statusMessage, new RegExp(`^Running for 10 s: sh -c build\\. stdout \\(${big.length} bytes\\) ends: b+\\nend of build\\. stderr \\(14 bytes\\) ends: warning: slow\\.$`), running.statusMessage);

  state.running = false;
  const ended = (await get()).result;
  assert.equal(ended.status, "completed");
  const { value } = ended.result.structuredContent;
  assert.deepEqual([value.exitCode, value.signal, value.ended_by, value.stdout_bytes, value.stderr, value.encoding], [2, null, "itself", big.length, "warning: slow\n", "utf8"]);
  assert.equal(ended.ttlMs, 5_000 + DAY, "kept a day from its end, counted from the task's creation (its start)");
  assert.deepEqual(server.calls.at(-1), ["GET", "/computers/held/run-1/exec/p1"], "its end read where it is kept");
  assert.equal(value.stdout, big.subarray(cutAt + 1).toString("utf8"), "the tail from the first whole character");
  assert.match(value.note, new RegExp(`^stdout shown from byte ${cutAt + 1} of ${big.length}: read the rest with computers_call process\\.read \\{id: "p1", stream, offset\\}$`));
  assert.equal(ended.lastUpdatedAt, new Date(state.startedAt + 5_000).toISOString());

  assert.deepEqual(await extension.answer("tasks/cancel", { taskId: "exec:run-1:p1" }, server.context, DECLARES), { result: {} });
  assert.deepEqual(server.calls.at(-1), ["process.signal", { id: "p1", signal: "KILL" }]);

  state.listed = false;
  assert.equal((await get()).error?.code, -32602, "a process the computer does not have");
  server.setStatus(409);
  const over = await get();
  assert.equal(over.error?.code, -32602);
  assert.match(over.error.message, /exec:run-1:p1 is over: its computer was let go/);
  assert.deepEqual(server.calls.at(-1), ["GET", "/computers/held/run-1/exec/p1"], "a computer let go: its kept end asked for first");

  // Its end kept by the release: the task reads it as it read before, completed.
  state.kept = { id: "run-1", process_id: "p1", running: false, argv: ["sh", "-c", "build"], started_at: state.startedAt, ended_at: state.startedAt + 5_000, exit_code: null, signal: "KILL", ended_by: "release", kept_until: state.startedAt + 6_000 + DAY, stdout: { size: 6, from: 0, data: Buffer.from("built\n").toString("base64"), encoding: "base64" }, stderr: { size: 0, from: 0, data: "", encoding: "base64" } };
  const kept = (await get()).result;
  assert.equal(kept.status, "completed", JSON.stringify(kept));
  assert.deepEqual(kept.result.structuredContent, { ok: true, value: { process: "p1", exitCode: null, signal: "KILL", ended_by: "release", stdout: "built\n", stderr: "", stdout_bytes: 6, stderr_bytes: 0, encoding: "utf8" } });
  assert.equal(kept.lastUpdatedAt, new Date(state.startedAt + 5_000).toISOString());
  assert.equal(kept.ttlMs, 6_000 + DAY, "to when the kept end goes, from the task's creation");

  // The computer held, but no longer listing the process (its daemon drops the oldest ended ones once its table is
  // full): the end kept is answered, not over, for as long as its ttlMs says.
  server.setStatus(200);
  assert.equal(state.listed, false);
  const dropped = (await get()).result;
  assert.equal(dropped?.status, "completed", JSON.stringify(dropped));
  assert.deepEqual([dropped.result.structuredContent.value.signal, dropped.result.structuredContent.value.ended_by, dropped.ttlMs], ["KILL", "release", 6_000 + DAY]);
});

test("an exec task whose end its computer's hold could not read before it let the computer go at its cap is completed unread: its output unknown, never answered as empty", async () => {
  const state = { listed: false, running: false, startedAt: Date.now() - 10_000, stdout: Buffer.from(""), stderr: Buffer.from("") };
  const server = execServer(state);
  server.setStatus(409);
  // As GET /computers/held/{id}/exec/{process_id} answers an end its hold kept unread (computer-exec.ts unreadEnd).
  const none = { size: 0, from: 0, data: "", encoding: "base64" };
  state.kept = { id: "run-1", process_id: "p1", running: false, argv: ["sleep", "600"], started_at: state.startedAt, ended_at: null, exit_code: null, signal: null, ended_by: "cap", unread: true, kept_until: null, stdout: none, stderr: none };
  const answered = await tasksExtension(new Map([["exec", EXEC_TASKS]])).answer("tasks/get", { taskId: "exec:run-1:p1" }, server.context, DECLARES);
  assert.equal(answered.error, undefined, JSON.stringify(answered.error));
  holds("GetTaskResult", { resultType: "complete", ...answered.result });
  const { value } = answered.result.result.structuredContent;
  assert.deepEqual([answered.result.status, value.ended_by, value.unread, value.exitCode], ["completed", "cap", true, null], JSON.stringify(value));
  assert.match(value.note, /output is unknown/, "its empty streams are said not to be its output");
});

test("an exec task whose ended process its computer drops between the task's read and the route's (a full process table, a new start) answers the end it read: completed, kept by none", async () => {
  const state = { listed: true, running: false, evictAfterList: true, startedAt: Date.now() - 10_000, stdout: Buffer.from("built\n"), stderr: Buffer.from("") };
  const server = execServer(state);
  const answered = await tasksExtension(new Map([["exec", EXEC_TASKS]])).answer("tasks/get", { taskId: "exec:run-1:p1" }, server.context, DECLARES);
  assert.equal(answered.error, undefined, JSON.stringify(answered.error));
  holds("GetTaskResult", { resultType: "complete", ...answered.result });
  assert.deepEqual(server.calls.at(-1), ["GET", "/computers/held/run-1/exec/p1"], "the route asked, and had none");
  const { status, ttlMs, result } = answered.result;
  assert.deepEqual([status, ttlMs], ["completed", null], "kept by none: no ttl");
  assert.deepEqual(result.structuredContent, { ok: true, value: { process: "p1", exitCode: 2, signal: null, ended_by: "itself", stdout: "built\n", stderr: "", stdout_bytes: 6, stderr_bytes: 0, encoding: "utf8" } });
});

test("an exec task whose ended process the route fails to read (not a 404: the computer refused, the store was busy) is an error to ask again, never a completed end said as its own", async () => {
  for (const evictAfterList of [false, true]) {
    const state = { listed: true, running: false, evictAfterList, routeStatus: 502, startedAt: Date.now() - 10_000, stdout: Buffer.from("built\n"), stderr: Buffer.from("") };
    const server = execServer(state);
    const answered = await tasksExtension(new Map([["exec", EXEC_TASKS]])).answer("tasks/get", { taskId: "exec:run-1:p1" }, server.context, DECLARES);
    assert.equal(answered.result, undefined, `no result: ${JSON.stringify(answered.result)}`);
    assert.equal(answered.error?.code, -32603, JSON.stringify(answered));
    assert.match(answered.error.message, /502|upstream_failed|refused the read/, answered.error.message);
  }
});

/** The completed exec task's result for a process that ended with `stdout` and `stderr`, checked whole: structured
 *  content, and the same as its text, which fits MAX_TEXT. */
async function endedResult(stdout, stderr) {
  const state = { listed: true, running: false, startedAt: Date.now() - 10_000, stdout, stderr };
  const server = execServer(state);
  const answered = await tasksExtension(new Map([["exec", EXEC_TASKS]])).answer("tasks/get", { taskId: "exec:run-1:p1" }, server.context, DECLARES);
  holds("GetTaskResult", { resultType: "complete", ...answered.result });
  const { result } = answered.result;
  assert.ok(result.structuredContent, `the result whole: ${JSON.stringify(result).slice(0, 300)}`);
  const text = result.content[0].text;
  assert.ok(Buffer.byteLength(text) <= MAX_TEXT, `${Buffer.byteLength(text)} bytes, over ${MAX_TEXT}`);
  assert.deepEqual(JSON.parse(text), result.structuredContent);
  return result.structuredContent.value;
}

/** `shown` is the end of `stream`, and the note names the byte it starts at, or nothing was left out. */
function isTail(value, name, stream, shown) {
  assert.ok(shown.length > 0, `${name} shows something`);
  assert.ok(shown.equals(stream.subarray(stream.length - shown.length)), `${name} is the stream's own last ${shown.length} bytes`);
  const from = stream.length - shown.length;
  if (from > 0) assert.ok(value.note?.includes(`${name} shown from byte ${from} of ${stream.length}`), `the note names ${name}'s first byte shown: ${value.note}`);
}

test("an exec task's result stays whole whatever its output: two binary tails, as base64, are cut to fit the answer with every field kept, each a true tail named by the note; so is text whose escapes outgrow it", async () => {
  // Every byte a continuation byte: not UTF-8, so each tail goes as base64, 4/3 its size.
  const binary = (n, salt) => Buffer.from(Array.from({ length: n }, (_, i) => 0x80 | ((i + salt) % 64)));
  const stdout = binary(EXEC_TAIL + 100, 0);
  const stderr = binary(EXEC_TAIL + 200, 7);
  const both = await endedResult(stdout, stderr);
  assert.deepEqual([both.encoding, both.exitCode, both.stdout_bytes, both.stderr_bytes], ["base64", 2, stdout.length, stderr.length]);
  isTail(both, "stdout", stdout, Buffer.from(both.stdout, "base64"));
  isTail(both, "stderr", stderr, Buffer.from(both.stderr, "base64"));

  // UTF-8 whose every character JSON writes as \u0001: six bytes each.
  const controls = Buffer.alloc(EXEC_TAIL * 2, 1);
  const escaped = await endedResult(controls, Buffer.from("done\n"));
  assert.deepEqual([escaped.encoding, escaped.stderr], ["utf8", "done\n"]);
  isTail(escaped, "stdout", controls, Buffer.from(escaped.stdout, "utf8"));
});

test("an exec task's binary tail keeps every byte: a tail that starts with bytes like a character's middle is not trimmed when the stream is not UTF-8, nor a UTF-8 tail sent as base64 beside a binary one", async () => {
  // A binary stream whose last EXEC_TAIL bytes start with three continuation bytes.
  const binary = Buffer.concat([Buffer.from("head"), Buffer.from([0x80, 0x81, 0x82]), Buffer.alloc(EXEC_TAIL - 3, 0xff)]);
  const alone = await endedResult(binary, Buffer.from("warn\n"));
  assert.equal(alone.encoding, "base64");
  assert.ok(Buffer.from(alone.stdout, "base64").equals(binary.subarray(binary.length - EXEC_TAIL)), "the last EXEC_TAIL bytes, each one");

  // A UTF-8 stdout cut inside é, beside a binary stderr: both go as base64, stdout's from its cut, é's last byte kept.
  const text = Buffer.concat([Buffer.alloc(10, "a"), Buffer.from("é"), Buffer.alloc(EXEC_TAIL - 15, "b"), Buffer.from("\nend of build\n")]);
  const mixed = await endedResult(text, Buffer.from([0xff, 0x0a]));
  assert.equal(mixed.encoding, "base64");
  assert.ok(Buffer.from(mixed.stdout, "base64").equals(text.subarray(text.length - EXEC_TAIL)), "stdout's last EXEC_TAIL bytes, each one");
});
