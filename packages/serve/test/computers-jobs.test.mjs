// A held computer as a job (computers-held.ts): POST /v2/computers/held takes a `name` and `limits.max_seconds`, every
// answer of the computer says its name, limits, age_s and gpu_seconds, and GET /v2/computers/held lists the computers let
// go in the last day, `state: "ended"` with `ended_by`, so a client that lost its ids finds what ran and what it took. At
// its cap the runner lets the computer go whatever runs on it (runner/held-run.ts): each process the owner started is
// read first, one still running killed, and its end kept as the cap's; a call or an exec at or past the cap is refused.
//
// The served cases run on --faux's desktops claimed through the runner's seam (computers-held-fixture.mjs): nothing is
// rented. gpu_seconds is read from the computers' intervals, which --faux's computers have none of, so it is checked
// over a fake of the routes it calls.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { claimSeam, heldServer, mcpClient, memoryWalks, tableNow } from "./computers-held-fixture.mjs";
import { scratch, serve, withEnv } from "./support.mjs";

const { attemptId, HELD_CAP_WORDS, heldComputersRoute, JOB, MAX_NAME, MAX_SECONDS } = await import("../dist/computers-held.js");
const { uuidv7, uuidv7Ms } = await import("../dist/ids.js");
const { computerTools } = await import("../dist/mcp-computers.js");
const { heldField } = await import("../dist/computer-held-routes.js");

/** Processes on a fake computer, as process.start, process.list, process.read and process.signal answer them: each
 *  running until a test ends it or a KILL does. `startMs`: how long each process.start takes to answer. */
function processes(box, { startMs = 0 } = {}) {
  const procs = new Map();
  const signals = [];
  let next = 7;
  box.overrides["process.start"] = async ({ argv }) => {
    if (startMs) await new Promise((resolve) => setTimeout(resolve, startMs));
    const id = `p${next++}`;
    procs.set(id, { id, argv, running: true, signal: null, exitCode: null, startedAt: Date.now(), stdout: `${argv.join(" ")} out\n` });
    return { id, pid: 70 + next };
  };
  box.overrides["process.list"] = () => ({
    processes: [...procs.values()].map((one) => ({ id: one.id, pid: 77, argv: one.argv, argvClipped: false, pty: false, running: one.running, exitCode: one.exitCode, signal: one.signal, startedAt: one.startedAt, endedAt: one.running ? null : one.startedAt + 1_000 })),
    truncated: false, next: 1,
  });
  box.overrides["process.read"] = ({ id, stream, offset, maxBytes }) => {
    const all = Buffer.from(stream === "stdout" ? (procs.get(id)?.stdout ?? "") : "");
    const part = all.subarray(offset, offset + maxBytes);
    return { data: part.toString("base64"), nextOffset: offset + part.length, dropped: 0, exited: !procs.get(id)?.running, size: all.length };
  };
  box.overrides["process.signal"] = (params) => {
    signals.push(params);
    const one = procs.get(params.id);
    if (one && params.signal === "KILL") Object.assign(one, { running: false, signal: "KILL" });
    return {};
  };
  return { procs, signals };
}

/** Reads until `check` holds, every 100 ms, for at most `ms`; `words` may be a function, read when it never does. */
async function until(check, words, ms = 30_000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 100))) if (await check()) return;
  assert.fail(`never: ${typeof words === "function" ? words() : words}`);
}

test("served: the server expires a held computer without a caller limit, even with a background process", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENTRUN_HELD_MAX_SECONDS: "5" });
  const { server, seam } = await heldServer(t);
  const { tool } = mcpClient(server);
  const got = (await tool("computers_start", { kind: "desktop" })).structuredContent;
  const expires = new Date(uuidv7Ms(got.id) + 5_000).toISOString();
  assert.deepEqual([got.limits, got.expires_at, got.until], [{ max_seconds: 5 }, expires, expires]);
  const { signals } = processes(seam.boxes[0]);
  const exec = await server.api("POST", `/computers/held/${got.id}/exec`, { argv: ["sleep", "600"] });
  assert.equal(exec.status, 200, JSON.stringify(exec.body));
  const list = async () => (await tool("computers_list", {})).structuredContent.computers[0];
  assert.equal((await list()).expires_at, expires);
  await until(() => seam.released.includes(got.id), "the runner released the computer without another request");
  assert.deepEqual(signals, [{ id: exec.body.process_id, signal: "KILL" }]);
  const ended = await list();
  assert.deepEqual([ended.state, ended.ended_by, ended.expires_at, ended.until], ["ended", "expired", expires, null]);
});

test("served: the run's record names the same until as the held computer's read: the limit where it is shorter than the hold's minutes, else the minutes' end; once let go, as before", { timeout: 120_000 }, async (t) => {
  const { server } = await heldServer(t);
  const start = async (body) => {
    const started = await server.api("POST", "/computers/held", { kind: "desktop", hold_minutes: 30, ...body });
    assert.equal(started.status, 201, JSON.stringify(started.body));
    return started.body.id;
  };
  const reads = async (id) => [(await server.api("GET", `/computers/held/${id}`)).body, (await server.api("GET", `/runs/${id}`)).body.computer.held];

  const short = await start({ limits: { max_seconds: 60 } });
  const [shortRead, shortHeld] = await reads(short);
  const limit = new Date(uuidv7Ms(short) + 60_000).toISOString();
  assert.deepEqual([shortRead.until, shortHeld.until], [limit, limit]);

  for (const body of [{}, { limits: { max_seconds: 7200 } }]) {
    const id = await start(body);
    const [read, held] = await reads(id);
    assert.equal(held.until, read.until, JSON.stringify(body));
    const left = Date.parse(held.until) - uuidv7Ms(id);
    assert.ok(left >= 30 * 60_000 && left < 31 * 60_000, `the minutes' end, ${JSON.stringify(body)}: ${left}`);
    await server.api("DELETE", `/computers/held/${id}`);
  }

  await server.api("DELETE", `/computers/held/${short}`);
  const [gone, released] = await reads(short);
  assert.deepEqual([gone.state, gone.until, released.state, released.until], ["ended", null, "released", undefined]);
});

test("served: a caller can shorten the server lifetime but cannot exceed it", async (t) => {
  withEnv(t, { AGENTRUN_HELD_MAX_SECONDS: "120" });
  const { server, seam } = await heldServer(t);
  const start = (max_seconds) => server.api("POST", "/computers/held", { kind: "desktop", limits: { max_seconds } });
  const refused = await start(121);
  assert.deepEqual([refused.status, refused.body.error?.fields?.[0]?.field], [422, "limits.max_seconds"]);
  assert.deepEqual(seam.opened, {});
  const shorter = await start(60);
  assert.equal(shorter.status, 201);
  assert.equal(shorter.body.expires_at, new Date(uuidv7Ms(shorter.body.id) + 60_000).toISOString());
  await server.api("DELETE", `/computers/held/${shorter.body.id}`);
});

test("served: a keyed retry of a start made under a higher server limit still answers it once the limit is lowered; a new start is held to the new limit", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENTRUN_HELD_MAX_SECONDS: "7200" });
  const seam = claimSeam(await scratch(t));
  const data = join(await scratch(t), "agents");
  const before = await serve(t, { data, mcpRouteTable: tableNow(), computerForClaim: seam.computerForClaim });
  const body = { kind: "desktop", limits: { max_seconds: 3600 } };
  const made = await before.api("POST", "/computers/held", body, { "idempotency-key": "job-lowered" });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  // The operator lowers the limit and restarts: the store's one server stops, and the next reads the limit at its start.
  await before.stop();
  process.env.AGENTRUN_HELD_MAX_SECONDS = "1800";
  const after = await serve(t, { data, mcpRouteTable: tableNow(), computerForClaim: seam.computerForClaim });
  const again = await after.api("POST", "/computers/held", { ...body, wait: false }, { "idempotency-key": "job-lowered" });
  assert.ok([201, 202].includes(again.status), JSON.stringify(again.body));
  assert.deepEqual([again.headers.get("idempotent-replayed"), again.body.id, again.body.expires_at], ["true", made.body.id, made.body.expires_at], JSON.stringify(again.body));
  const listed = async () => (await after.api("GET", "/computers/held")).body.computers.map((one) => one.id).sort();
  const held = await listed();
  const fresh = await after.api("POST", "/computers/held", body, { "idempotency-key": "job-new" });
  assert.deepEqual([fresh.status, fresh.body.error?.fields?.[0]?.field], [422, "limits.max_seconds"], JSON.stringify(fresh.body));
  assert.match(fresh.body.error.fields[0].message, /from 1 to 1800 on this server/);
  assert.deepEqual(await listed(), held, "the refusal starts none");
  await after.api("DELETE", `/computers/held/${again.body.id}`);
});

test("served: an invalid operator lifetime refuses startup", async (t) => {
  withEnv(t, { AGENTRUN_HELD_MAX_SECONDS: "0" });
  await assert.rejects(heldServer(t), /AGENTRUN_HELD_MAX_SECONDS/);
});

test("served: a computer started with a name and limits.max_seconds says them on every answer; at its cap the runner lets it go, killing the command still running and keeping its end as the cap's; it reads and lists ended for a day, found by its name", { timeout: 120_000 }, async (t) => {
  const seam = claimSeam(await scratch(t));
  const { server } = await heldServer(t, { seam });
  const started = await server.api("POST", "/computers/held", { kind: "desktop", name: "train-42", limits: { max_seconds: 4 } });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const got = started.body;
  assert.deepEqual([got.name, got.limits, got.gpu_seconds], ["train-42", { max_seconds: 4 }, 0], JSON.stringify(got));
  assert.ok(got.age_s >= 0 && got.age_s <= 4, `age_s: ${got.age_s}`);
  const startedAt = Date.parse((await server.api("GET", `/runs/${got.id}`)).body.created_at);
  assert.ok(Date.parse(got.until) <= startedAt + 5_000, `until says the cap, sooner than the hold's minutes: ${got.until}`);
  const run = (await server.api("GET", `/runs/${got.id}`)).body;
  assert.deepEqual([run.labels[JOB.name], run.labels[JOB.maxSeconds]], ["train-42", "4"]);

  const box = seam.boxes[0];
  const { procs, signals } = processes(box);
  const exec = await server.api("POST", `/computers/held/${got.id}/exec`, { argv: ["sleep", "600"] });
  assert.equal(exec.status, 200, JSON.stringify(exec.body));
  const listedUp = (await server.api("GET", "/computers/held?name=train-42")).body.computers;
  assert.deepEqual(listedUp.map((one) => [one.id, one.state, one.name, one.ended_by]), [[got.id, "waiting", "train-42", null]], JSON.stringify(listedUp));

  // The cap: let go with the command still running, which kept the hold past nothing.
  await until(async () => (await server.api("GET", `/computers/held/${got.id}`)).body.state === "ended", "the computer reads ended at its cap");
  const ended = (await server.api("GET", `/computers/held/${got.id}`)).body;
  assert.deepEqual([ended.state, ended.ended_by, ended.until, ended.name, ended.limits], ["ended", "expired", null, "train-42", { max_seconds: 4 }], JSON.stringify(ended));
  assert.equal(ended.expires_at, got.until);
  assert.deepEqual(ended.processes, [{ process_id: exec.body.process_id, argv: ["sleep", "600"], started_at: procs.get(exec.body.process_id).startedAt, exit_code: null, signal: "KILL", ended_by: "cap" }], JSON.stringify(ended.processes));
  assert.ok(Date.now() - startedAt < 4_000 + 15_000, "let go soon after its cap");
  assert.deepEqual(signals, [{ id: exec.body.process_id, signal: "KILL" }], "the runner killed the command before it let the computer go");
  const kept = (await server.api("GET", `/computers/held/${got.id}/exec/${exec.body.process_id}`)).body;
  assert.deepEqual([kept.running, kept.signal, kept.ended_by, Buffer.from(kept.stdout.data, "base64").toString()], [false, "KILL", "cap", "sleep 600 out\n"], JSON.stringify(kept));
  const timeline = (await server.api("GET", `/runs/${got.id}`)).body;
  assert.equal(timeline.computer.held.why, "cap", JSON.stringify(timeline.computer));

  // Listed ended for a day, by its name too; another name lists none.
  const listed = (await server.api("GET", "/computers/held?name=train-42")).body.computers;
  assert.deepEqual(listed.map((one) => [one.id, one.state, one.ended_by, one.name, one.gpu_seconds]), [[got.id, "ended", "expired", "train-42", 0]], JSON.stringify(listed));
  assert.deepEqual((await server.api("GET", "/computers/held?name=other")).body.computers, []);
  assert.equal((await server.api("GET", `/computers/held?name=${"x".repeat(MAX_NAME + 1)}`)).status, 422);

  // Past its cap a call and an exec are refused.
  assert.equal((await server.api("POST", `/computers/held/${got.id}/call`, { method: "ping" })).status, 409);
  const late = await server.api("POST", `/computers/held/${got.id}/exec`, { argv: ["true"] });
  assert.deepEqual([late.status, late.body.error?.code], [409, "computer_not_live"], JSON.stringify(late.body));
  // A push too, before its body is read (this one is no archive, which would be 400).
  const push = await server.api("POST", `/computers/held/${got.id}/push?to=/opt/app`, { not: "a tar" });
  assert.deepEqual([push.status, push.body.error?.code], [409, "computer_not_live"], JSON.stringify(push.body));
  await until(() => seam.released.includes(got.id), "the claim let the computer go");
});

test("served: a held computer whose run is cancelled (POST /runs/{id}/cancel) while it is up reads and lists ended, ended_by cancel, and its run's hold says why", { timeout: 120_000 }, async (t) => {
  const seam = claimSeam(await scratch(t));
  const { server } = await heldServer(t, { seam });
  const started = await server.api("POST", "/computers/held", { kind: "desktop", name: "cancelled-job" });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const id = started.body.id;
  assert.equal((await server.api("POST", `/runs/${id}/cancel`, {})).status, 202);
  await until(async () => (await server.api("GET", `/runs/${id}`)).body.status === "cancelled", "the run ends cancelled");
  // The run reads cancelled from the cancel's 202 on, before the runner writes its stopped row, and until then its hold
  // says no why: read it until it says cancel. A run that never says it still fails, with what it last said.
  let last;
  await until(async () => (last = (await server.api("GET", `/runs/${id}`)).body).computer?.held?.why === "cancel", () => `the run's hold says cancel; last read: ${JSON.stringify({ status: last?.status, computer: last?.computer })}`, 10_000);
  const read = (await server.api("GET", `/computers/held/${id}`)).body;
  assert.deepEqual([read.state, read.ended_by], ["ended", "cancel"], JSON.stringify(read));
  const listed = (await server.api("GET", "/computers/held?name=cancelled-job")).body.computers;
  assert.deepEqual(listed.map((one) => [one.id, one.state, one.ended_by]), [[id, "ended", "cancel"]], JSON.stringify(listed));
});

test("a run's hold says why it went when its run ended while the hold was up and wrote none: cancel for a cancelled run, lost for a failed one; a hold that never came up says none", async () => {
  const store = (row) => ({ runs: { launch: async () => ({ body: { input: { content: "x" }, title: "x", place: { mode: "runner" }, hold: { minutes: 1, agent: false } } }), get: async () => row } });
  const up = { entries: async () => [{ kind: "computer.held", data: { state: "waiting", at: 1, minutes: 1 } }] };
  const never = { entries: async () => [] };
  assert.equal((await heldField(store({ state: "stopped", outcome: "cancelled" }), "r", up)).why, "cancel");
  assert.equal((await heldField(store({ state: "failed", outcome: null }), "r", up)).why, "lost");
  const notUp = await heldField(store({ state: "failed", outcome: null }), "r", never);
  assert.deepEqual([notUp.state, notUp.why], ["released", undefined], JSON.stringify(notUp));
});

test("a live computer lost to a failed run and a failed start are listed with different reasons", async () => {
  const now = Date.parse("2026-12-08T12:00:00Z");
  const runOf = (runId) => ({ run_id: runId, status: "failed", created_at: new Date(now - 60_000).toISOString(), ended_at: new Date(now - 10_000).toISOString(), labels: { "agentrun.mcp": "computer" }, computer: { kind: "sandbox", provider: "modal", held: { state: "released", minutes: 10, agent: false, ...(runId === "was-up" ? { why: "lost" } : {}) } } });
  const reply = (body) => ({ status: 200, headers: {}, bytes: Buffer.from(JSON.stringify(body)), tooBig: false });
  const call = async ({ method, path }) => {
    if (method === "GET" && path === "/runs") return reply({ runs: [runOf("was-up"), runOf("never-up")], next_cursor: null });
    return reply(runOf(path.split("/").at(-1)));
  };
  const intervals = async () => [{ startedAt: now - 50_000, endedAt: now - 10_000, gpuCount: null }];
  const deps = { providers: async () => [], ready: async () => ({ ok: true }), table: [], now: () => new Date(now), walks: memoryWalks(), runnerEnds: async () => ({}), intervals };
  const listed = (await heldComputersRoute("listHeldComputers", call, deps, { query: new URLSearchParams() })).body.computers;
  assert.deepEqual(listed.map((one) => [one.id, one.state, one.ended_by]), [["was-up", "ended", "lost"], ["never-up", "ended", "start_failed"]], JSON.stringify(listed));
  const tool = computerTools().find((one) => one.name === "computers_list");
  const answer = await tool.run({}, { call: (request) => request.path === "/computers/held" ? reply({ computers: listed }) : call(request) });
  assert.deepEqual(answer.structuredContent.computers, listed);
});

test("served: an exec racing its computer's cap is refused and its process killed, never answered and then lost; one started before the cap has its end kept as the cap's", { timeout: 120_000 }, async (t) => {
  const seam = claimSeam(await scratch(t));
  const { server } = await heldServer(t, { seam });
  const got = (await server.api("POST", "/computers/held", { kind: "desktop", limits: { max_seconds: 3 } })).body;
  const startedAt = Date.parse((await server.api("GET", `/runs/${got.id}`)).body.created_at);
  const box = seam.boxes[0];
  const { procs } = processes(box);
  const before = await server.api("POST", `/computers/held/${got.id}/exec`, { argv: ["make"] });
  assert.equal(before.status, 200, JSON.stringify(before.body));

  // A process.start that answers only after the cap: its call is in flight when the cap comes.
  box.overrides["process.start"] = async ({ argv }) => {
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, startedAt + 3_000 - Date.now()) + 1_000));
    procs.set("p99", { id: "p99", argv, running: true, signal: null, exitCode: null, startedAt: Date.now(), stdout: "" });
    return { id: "p99", pid: 99 };
  };
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, startedAt + 2_500 - Date.now())));
  const racing = await server.api("POST", `/computers/held/${got.id}/exec`, { argv: ["train"] });
  assert.deepEqual([racing.status, racing.body.error?.code], [409, "computer_not_live"], JSON.stringify(racing.body));
  assert.match(racing.body.error.message, /reached its limits\.max_seconds of 3 s|let go/);
  assert.equal(procs.get("p99")?.running, false, "the process that started past the cap was killed");

  await until(async () => (await server.api("GET", `/computers/held/${got.id}`)).body.state === "ended", "the computer reads ended at its cap");
  const ended = (await server.api("GET", `/computers/held/${got.id}`)).body;
  assert.equal(ended.ended_by, "expired");
  const first = ended.processes.find((one) => one.process_id === before.body.process_id);
  assert.deepEqual(first, { process_id: before.body.process_id, argv: ["make"], started_at: procs.get(before.body.process_id).startedAt, exit_code: null, signal: "KILL", ended_by: "cap" }, JSON.stringify(ended.processes));
  assert.equal((await server.api("GET", `/computers/held/${got.id}/exec/${before.body.process_id}`)).body.ended_by, "cap");
});

test("POST /computers/held checks name and limits: a name of 1 to MAX_NAME characters with no control character, limits.max_seconds a whole number from 1 to MAX_SECONDS, nothing else under limits, max_cost_usd refused in its words; a retry under a key with another name or limit is 409", { timeout: 120_000 }, async (t) => {
  const { server } = await heldServer(t);
  for (const [body, field] of [
    [{ name: "" }, "name"], [{ name: "x".repeat(MAX_NAME + 1) }, "name"], [{ name: "a\nb" }, "name"], [{ name: 7 }, "name"],
    [{ limits: { max_seconds: 0 } }, "limits.max_seconds"], [{ limits: { max_seconds: MAX_SECONDS + 1 } }, "limits.max_seconds"], [{ limits: { max_seconds: 1.5 } }, "limits.max_seconds"],
    [{ limits: { max_minutes: 3 } }, "limits.max_minutes"], [{ limits: 90 }, "limits"],
  ]) {
    const refused = await server.api("POST", "/computers/held", { kind: "desktop", ...body });
    assert.deepEqual([refused.status, refused.body.error?.fields?.[0]?.field], [422, field], `${JSON.stringify(body)}: ${JSON.stringify(refused.body)}`);
  }
  const capped = await server.api("POST", "/computers/held", { kind: "desktop", limits: { max_cost_usd: 5 } });
  assert.deepEqual([capped.status, capped.body.error?.fields?.[0]?.message], [422, HELD_CAP_WORDS]);
  assert.match(HELD_CAP_WORDS, /limits\.max_seconds/);
  assert.equal((await server.api("GET", "/runs?label=agentrun.mcp:computer")).body.runs.length, 0, "no run made for a body not right");

  const keyed = await server.api("POST", "/computers/held", { kind: "desktop", name: "a" }, { "idempotency-key": "job-1" });
  assert.equal(keyed.status, 201, JSON.stringify(keyed.body));
  const other = await server.api("POST", "/computers/held", { kind: "desktop", name: "b" }, { "idempotency-key": "job-1" });
  assert.deepEqual([other.status, other.body.error?.code], [409, "idempotency_mismatch"], JSON.stringify(other.body));
  assert.match(other.body.error.message, /named "a".*not a desktop computer named "b"/);
  const limited = await server.api("POST", "/computers/held", { kind: "desktop", name: "a", limits: { max_seconds: 60 } }, { "idempotency-key": "job-1" });
  assert.equal(limited.status, 409, "another limit is another computer");
  const same = await server.api("POST", "/computers/held", { kind: "desktop", name: "a" }, { "idempotency-key": "job-1" });
  assert.deepEqual([same.status, same.body.id, same.body.name], [201, keyed.body.id, "a"]);
  await server.api("DELETE", `/computers/held/${keyed.body.id}`);
});

test("gpu_seconds is each computer's interval, its provider's create to its delete (or now while it lives), times its GPUs: live while held, final once deleted", async () => {
  const now = Date.parse("2026-12-08T12:00:00Z");
  let intervals = [{ startedAt: now - 90_000, endedAt: null, gpuCount: 1 }];
  let read = { status: "queued", held: { state: "waiting", until: new Date(now + 600_000).toISOString(), minutes: 10, agent: false } };
  const call = async ({ method, path }) => {
    assert.equal(`${method} ${path}`, "GET /runs/run-1");
    const body = { run_id: "run-1", status: read.status, created_at: new Date(now - 95_000).toISOString(), ended_at: read.status === "cancelled" ? new Date(now).toISOString() : null, labels: { "agentrun.mcp": "computer", [JOB.name]: "gpu-job", [JOB.maxSeconds]: "3600" }, computer: { kind: "sandbox", provider: "modal", gpu: { type: "T4", count: 1 }, held: read.held } };
    return { status: 200, headers: {}, bytes: Buffer.from(JSON.stringify(body)), tooBig: false };
  };
  const deps = { providers: async () => [], ready: async () => ({ ok: true }), table: [], now: () => new Date(now), walks: memoryWalks(), runnerEnds: async () => ({}), intervals: async () => intervals };
  const get = async () => (await heldComputersRoute("getHeldComputer", call, deps, { id: "run-1", query: new URLSearchParams() })).body;
  const live = await get();
  assert.deepEqual([live.state, live.name, live.limits, live.age_s, live.gpu_seconds, live.ended_by], ["waiting", "gpu-job", { max_seconds: 3600 }, 95, 90, null], JSON.stringify(live));
  // Two GPUs, and a second computer the run made (a lost sandbox's new one): each its own interval.
  intervals = [{ startedAt: now - 90_000, endedAt: now - 60_000, gpuCount: 2 }, { startedAt: now - 30_000, endedAt: null, gpuCount: 2 }];
  assert.equal((await get()).gpu_seconds, 120);
  // Deleted: final, whatever the clock says after.
  intervals = [{ startedAt: now - 90_000, endedAt: now - 1_000, gpuCount: 1 }];
  read = { status: "cancelled", held: { state: "released", minutes: 10, agent: false, why: "cap" } };
  const ended = await get();
  assert.deepEqual([ended.state, ended.ended_by, ended.gpu_seconds, ended.processes], ["ended", "expired", 89, []], JSON.stringify(ended));
  // No GPU, or no interval kept: 0.
  intervals = [{ startedAt: now - 90_000, endedAt: null, gpuCount: null }];
  assert.equal((await get()).gpu_seconds, 0);
});

test("age_s counts from a computer's start to now while it is held, and to its run's end once it ended: a read or a listing an hour later says the age it ended at", async () => {
  const start = Date.parse("2026-12-08T12:00:00Z");
  let clock = start + 95_000;
  let read = { status: "queued", ended_at: null, held: { state: "waiting", until: new Date(start + 600_000).toISOString(), minutes: 10, agent: false } };
  const run = () => ({ run_id: "run-1", status: read.status, created_at: new Date(start).toISOString(), ended_at: read.ended_at, labels: { "agentrun.mcp": "computer", [JOB.name]: "aged" }, computer: { kind: "sandbox", provider: "modal", gpu: null, held: read.held } });
  const reply = (body) => ({ status: 200, headers: {}, bytes: Buffer.from(JSON.stringify(body)), tooBig: false });
  const call = async ({ method, path }) => {
    if (method === "GET" && path === "/runs") return reply({ runs: [run()], next_cursor: null });
    assert.equal(`${method} ${path}`, "GET /runs/run-1");
    return reply(run());
  };
  const deps = { providers: async () => [], ready: async () => ({ ok: true }), table: [], now: () => new Date(clock), walks: memoryWalks(), runnerEnds: async () => ({}), intervals: async () => [] };
  const get = async () => (await heldComputersRoute("getHeldComputer", call, deps, { id: "run-1", query: new URLSearchParams() })).body;
  const list = async () => (await heldComputersRoute("listHeldComputers", call, deps, { query: new URLSearchParams() })).body.computers;
  assert.equal((await get()).age_s, 95, "held: to now");
  assert.deepEqual((await list()).map((one) => one.age_s), [95]);
  // Let go at 120 s; read an hour later.
  read = { status: "cancelled", ended_at: new Date(start + 120_000).toISOString(), held: { state: "released", minutes: 10, agent: false, why: "release" } };
  clock = start + 3_600_000;
  const ended = await get();
  assert.deepEqual([ended.state, ended.age_s], ["ended", 120], JSON.stringify(ended));
  assert.deepEqual((await list()).map((one) => [one.state, one.age_s]), [["ended", 120]]);
});

test("a start still on its way counts age_s from its start to now, though its first provider's attempt failed and ended: it grows with each read until a computer is up", async () => {
  const first = uuidv7();
  const second = attemptId(first, 1);
  const start = Date.now() - 20_000;
  const labels = { "agentrun.mcp": "computer", "agentrun.computer.walk": first, "agentrun.computer.plan": "modal daytona" };
  const runs = {
    // The first provider's attempt failed 10 s after the start, its run ended there.
    [first]: { run_id: first, status: "failed", created_at: new Date(start).toISOString(), ended_at: new Date(start + 10_000).toISOString(), labels, computer: { kind: "sandbox", provider: "modal", held: { state: "released", minutes: 10, agent: false } } },
    // The next is still coming up.
    [second]: { run_id: second, status: "queued", created_at: new Date().toISOString(), labels, computer: { kind: "sandbox", provider: "daytona", held: { state: "starting", minutes: 10, agent: false } } },
  };
  const reply = (status, body) => ({ status, headers: {}, bytes: Buffer.from(JSON.stringify(body)), tooBig: false });
  const call = async ({ method, path }) => {
    const run = method === "GET" ? runs[path.split("/").at(-1)] : undefined;
    return run ? reply(200, run) : reply(404, { error: { code: "not_found", message: path } });
  };
  let clock = start + 20_000;
  const deps = { providers: async () => [], ready: async () => ({ ok: true }), table: [], now: () => new Date(clock), walks: memoryWalks(), runnerEnds: async () => ({}), intervals: async () => [] };
  const read = async () => (await heldComputersRoute("getHeldComputer", call, deps, { id: first, query: new URLSearchParams() }));
  const before = await read();
  assert.deepEqual([before.status, before.body.state, before.body.provider, before.body.age_s], [202, "starting", "daytona", 20], JSON.stringify(before.body));
  clock += 15_000;
  assert.equal((await read()).body.age_s, 35, "it grows: the walk's start to now, never the failed attempt's end");
});

test("computers_start sends name and max_seconds as the route's name and limits.max_seconds, a refusal named back as the tool's argument; computers_list sends its name as the list's", async () => {
  const sent = [];
  const refusal = { error: { code: "input_invalid", message: "m", retryable: false, request_id: "req_test", fields: [{ field: "limits.max_seconds", reason: "not_an_option", message: "limits.max_seconds is a whole number" }] } };
  const context = { call: async (request) => (sent.push(request), { status: 422, headers: {}, bytes: Buffer.from(JSON.stringify(refusal)), tooBig: false }), origin: "http://serve.test", version: "0", requestId: "req_test" };
  const tool = (name) => computerTools().find((one) => one.name === name);
  const refused = await tool("computers_start").run({ kind: "sandbox", name: "job", max_seconds: 0, idempotency_key: "k" }, context);
  assert.deepEqual(sent[0].body, { kind: "sandbox", name: "job", limits: { max_seconds: 0 } });
  assert.deepEqual([refused.isError, refused.structuredContent.error.fields[0].field], [true, "max_seconds"], JSON.stringify(refused.structuredContent));
  const schema = tool("computers_start").inputSchema.properties;
  assert.deepEqual([schema.name.maxLength, schema.max_seconds.maximum], [MAX_NAME, MAX_SECONDS]);
  sent.length = 0;
  await tool("computers_list").run({ name: "job" }, context);
  assert.deepEqual([sent[0].path, sent[0].query], ["/computers/held", { name: "job" }]);
});

test("computers_list says a start on its way as it says a computer up: its name, limits, age_s from its start and gpu_seconds 0", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const created = new Date(Date.now() - 42_000).toISOString();
  const first = uuidv7({ at: Date.parse(created) });
  const labels = { "agentrun.mcp": "computer", "agentrun.computer.walk": first, "agentrun.computer.plan": "modal", [JOB.name]: "job", [JOB.maxSeconds]: "90" };
  const reply = (body) => ({ status: 200, headers: {}, bytes: Buffer.from(JSON.stringify(body)), tooBig: false });
  const context = {
    call: async ({ path }) => reply(path === "/computers/held" ? { computers: [] } : { runs: [{ run_id: first, status: "queued", created_at: created, labels }], next_cursor: null }),
    origin: "http://serve.test", version: "0", requestId: "req_test",
  };
  const listed = (await computerTools().find((one) => one.name === "computers_list").run({}, context)).structuredContent.computers;
  assert.equal(listed.length, 1, JSON.stringify(listed));
  const [one] = listed;
  assert.deepEqual([one.id, one.state, one.name, one.limits, one.gpu_seconds], [first, "starting", "job", { max_seconds: 90 }, 0], JSON.stringify(one));
  assert.equal(Date.parse(one.expires_at), Date.parse(created) + 90_000);
  assert.equal(one.age_s, 42);
  // A slow provider's recorded window keeps the same start visible past the default walk deadline.
  delete labels[JOB.maxSeconds];
  labels["agentrun.computer.windows"] = "900000";
  t.mock.timers.tick(500_000);
  const list = async () => (await computerTools().find((one) => one.name === "computers_list").run({}, context)).structuredContent.computers;
  assert.equal((await list())[0]?.id, first);
  t.mock.timers.tick(900_000);
  assert.deepEqual(await list(), []);
});
