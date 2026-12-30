// A run's computer from the owner's side: the computer call channel (computer-channel.ts) and a held computer
// (computer-held.ts). Any running run's computer takes the owner's protocol calls, each a command row its runner answers
// behind the person's hold, its record a computer.call entry. A run started with hold: true claims its computer and waits,
// its agent not started, until its owner starts it; it keeps the computer after the agent's end until the owner releases
// it, or until no call came for the hold's minutes. The agent's own calls are kept on the tool_result row of the tool call
// that made them (computer_calls, computer-calls.ts).
//
// The run is pi through the adapter loop on a runner, its spec carrying `computer` (a client of the test's own that records
// each call) and, held, `held`. The routes are called as serve's dispatch calls them (heldRoute, with the server's store),
// and the run read's field as GET /runs/{id} adds it (heldField). The runner's hold is unit-tested on its own for its lapse
// and for a claim that lost the computer it held.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { capabilities } from "../dist/server.js";
import { servedTimelineRows } from "../dist/run-timeline-served.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { openSqliteStore } from "../dist/store/index.js";
import { startRunner } from "../dist/runner/runner.js";
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { STEADY_LEASE } from "./runner-support.mjs";
import { answerFlow, scratch, serve, withEnv } from "./support.mjs";

const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { heldField, heldRoute, runComputerRead } = await import("../dist/computer-held-routes.js");
const { browserHoldKey, clearBrowserHeld } = await import("../dist/browser-hold.js");
const { HOLD_MAX_MINUTES, HOLD_MINUTES, heldIn, holdIssues, holdOf } = await import("../dist/computer-held.js");
const { CALL_KIND, PROTOCOL_METHODS } = await import("../dist/computer-channel.js");
const { keptChord } = await import("../dist/timeline/computer.js");
const { callRecordOf, MAX_KEPT_NAME, MAX_RECORDED_CALLS, MAX_TARGET_NAME, recordedClient, recordingCalls, shownName, unrecorded } = await import("../dist/computer-calls.js");
const { entriesOf } = await import("../dist/computer-commands.js");
const { uuidv7, uuidv7Ms } = await import("../dist/ids.js");
const { CapSpent, journalHeld, startWithinCap } = await import("../dist/runner/held-run.js");
const { channelCallOf, runChannelCall } = await import("../dist/runner/computer-channel.js");
const { computerHold } = await import("../dist/workspace/computer-hold.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { ApiError } = await import("../dist/errors.js");

const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
const WAIT_MS = 15_000;
const FAST = { pollMs: 20, takeMs: 10_000, context: ctx };
after(closeOpenSessions);

/** A computer client that answers every call with what it was asked, and records each. */
function fakeClient() {
  const calls = [];
  return {
    calls,
    call: async (method, params) => {
      calls.push({ method, params });
      if (method === "hello") return { ok: true, value: { protocol: "0.1", groups: ["screen"] } };
      if (method === "files.read") return { ok: false, error: { code: "not_found", message: `no file ${params.path}` } };
      return { ok: true, value: { method, params } };
    },
    close() {},
  };
}

/** Resolves once `check` answers truthy, polled; fails past WAIT_MS saying `what`. */
async function until(check, what) {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const found = await check();
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`not within ${WAIT_MS} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function setup(t, { hold = { minutes: 1 }, sealKey } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-computer-held-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const runners = [];
  const stores = [];
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    for (const store of stores) await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Desk" }, { id: "rev-1", kind: "agentic", body: { computer: { kind: "desktop", provider: "e2b" } } });
  const body = { input: { content: "Do the task." }, title: "Do the task.", place: { mode: "runner" }, ...(hold ? { hold } : {}) };
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body });
  /** A route's answer, or its refusal as { status, code, message }. */
  const route = (name, body = {}, runId = "run-1") => heldRoute(name, runId, body, server, { ...FAST, sealKey }).then((answer) => ({ answer }), (error) => {
    if (!(error instanceof ApiError)) throw error;
    return { status: error.status, code: error.code, message: error.message };
  });
  const field = () => heldField(server, "run-1", FAST);
  const state = async () => (await field())?.state;
  const row = () => server.runs.get("run-1");
  /**
   * The run on a runner. The agent calls `tool` once and says done; by default a look that counts itself. Its spec's
   * computer is a desktop on `client` (with the person's hold `personHold`, when given), held for `minutes` when the run
   * was created with a hold.
   */
  const start = async ({ client = fakeClient(), minutes = 1, personHold, tool, projectCheckpoint, runnerKey = sealKey } = {}) => {
    const looks = [];
    const used = tool ?? { name: "look", replaySafe: true, run: async () => (looks.push(Date.now()), "a grey screen") };
    const spec = piAdapterSpec({ script: [{ call: used.name }, { say: "done" }], tools: { [used.name]: used }, hooks: quiet });
    const store = await openSqliteStore({ dataDir: dir, role: "runner" });
    stores.push(store);
    const computer = { kind: "desktop", client, ...(personHold ? { hold: personHold } : {}) };
    runners.push(startRunner({ store, ...(runnerKey ? { sealKey: runnerKey } : {}), createLoop: createAdapterLoop(async (claim, run) => ({ ...(await spec(claim, run)), agentId: "agent-1", computer, ...(hold ? { held: { minutes } } : {}), ...(projectCheckpoint ? { projectCheckpoint } : {}) })), name: "runner-a", ...TIMING }));
    return { client, looks };
  };
  const phases = async () => (await runTimeline(server, "run-1", ctx)).map((one) => one.summary).filter(Boolean);
  const callEntries = async () => (await entriesOf(server, "run-1", FAST)).filter((one) => one.kind === CALL_KIND).map((one) => one.data);
  return { server, route, field, state, row, start, phases, callEntries };
}

test("a held run: the owner's calls set the computer up before the start, the agent runs once started, and the run keeps the computer after its end until released", async (t) => {
  const world = await setup(t);
  assert.deepEqual(await world.field(), { state: "starting", minutes: 1 }, "no runner yet: the hold is not up");
  const early = await world.route("callRunComputer", { method: "hello" });
  assert.deepEqual([early.status, early.code], [409, "computer_not_live"], "a call before the computer is up is refused");
  assert.match(early.message, /not up now: the run is queued/);

  const run = await world.start();
  await until(async () => (await world.state()) === "waiting", "the computer is up and held");
  const waiting = await world.field();
  assert.ok(Date.parse(waiting.until) > Date.now(), `the hold lapses later: ${JSON.stringify(waiting)}`);

  // Before the start: the owner's calls reach the computer, answered verbatim, and the agent has not run.
  assert.deepEqual(await world.route("callRunComputer", { method: "hello" }), { answer: { ok: true, value: { protocol: "0.1", groups: ["screen"] } } });
  assert.deepEqual(await world.route("callRunComputer", { method: "exec.run", params: { argv: ["true"] } }), { answer: { ok: true, value: { method: "exec.run", params: { argv: ["true"] } } } });
  assert.deepEqual(await world.route("callRunComputer", { method: "files.read", params: { path: "/nope" } }), { answer: { ok: false, error: { code: "not_found", message: "no file /nope" } } }, "an error answer is the computer's, verbatim, with 200");
  assert.deepEqual(run.looks, [], "the agent waits for the start");
  assert.equal(await world.state(), "waiting");

  assert.deepEqual(await world.route("startRun"), { answer: { held: { state: "started" } } });
  const again = await world.route("startRun");
  assert.deepEqual([again.status, again.code], [409, "computer_not_live"], "a second start is refused");
  assert.match(again.message, /already started/);

  // After the agent's end the run keeps its computer: still going, and the owner's calls still reach it.
  await until(async () => (await world.state()) === "ended", "the agent is done, the computer kept");
  assert.equal(run.looks.length, 1, "the agent ran once started");
  assert.equal((await world.row()).state, "running", "the run waits for the release");
  assert.deepEqual(await world.route("callRunComputer", { method: "screen.shot", params: { format: "png" } }), { answer: { ok: true, value: { method: "screen.shot", params: { format: "png" } } } });

  assert.deepEqual(await world.route("releaseRunComputer"), { answer: { held: { state: "released" } } });
  await until(async () => (await world.row()).state === "ended", "the run ends once released");
  assert.equal((await world.row()).outcome, null, "it ends as its agent did: a plain completion");
  assert.deepEqual(run.client.calls.map((call) => call.method), ["hello", "exec.run", "files.read", "screen.shot"], "only the owner's calls went to the computer's client");

  // Each call's record is on the run's journal: its method, how it went and how long, never a param or an answer.
  const records = await world.callEntries();
  assert.deepEqual(records.map((one) => [one.method, one.ok, one.code]), [["hello", true, undefined], ["exec.run", true, undefined], ["files.read", false, "not_found"], ["screen.shot", true, undefined]]);
  for (const one of records) {
    assert.deepEqual(Object.keys(one).sort(), ["at", "by", "method", "ms", "ok", "started_at", ...(one.ok ? [] : ["code"])].sort(), JSON.stringify(one));
  }
  // A settled call's row keeps its method and no params: what an owner typed or wrote never stays in the store.
  const rows = (await world.server.commands("run-1", 0)).filter((one) => one.kind === "computer_call");
  assert.deepEqual(rows.map((one) => one.body), [{ method: "hello", answers: false }, { method: "exec.run", answers: false }, { method: "files.read", answers: false }, { method: "screen.shot", answers: false }]);

  const twice = await world.route("releaseRunComputer");
  assert.deepEqual([twice.status, twice.code], [404, "not_found"], "a second release finds nothing to let go");
  assert.doesNotMatch(twice.message, /^no route/, "and says so in words that are not a missing route");
  const late = await world.route("callRunComputer", { method: "hello" });
  assert.deepEqual([late.status, late.code], [409, "computer_not_live"], "a call after the release is refused");
  assert.equal(await world.state(), "released");

  const said = await world.phases();
  for (const words of [/^The computer is up and held/, /^The owner started the agent$/, /^The agent is done\. The run keeps its computer/, /^The owner released the computer$/]) {
    assert.ok(said.some((one) => words.test(one)), `the Timeline says ${words}: ${JSON.stringify(said)}`);
  }
});

test("a held run released before its start ends cancelled, its agent never run", async (t) => {
  const world = await setup(t);
  const run = await world.start();
  await until(async () => (await world.state()) === "waiting", "the computer is up and held");
  assert.deepEqual(await world.route("releaseRunComputer"), { answer: { held: { state: "released" } } });
  await until(async () => ["ended", "stopped", "failed"].includes((await world.row()).state), "the run ends");
  const ended = await world.row();
  assert.deepEqual([ended.state, ended.outcome], ["stopped", "cancelled"]);
  assert.deepEqual(run.looks, [], "the agent never ran");
  const rows = await servedTimelineRows({ serverSecrets: () => [], keyEnv: () => ({}) }, world.server, "run-1", ctx);
  assert.equal(rows.filter((r) => r.kind === "phase" && r.summary === "Run cancelled").length, 1);
});

// The release's row can reach the runner before the pass's wait for the start begins (it is applied once the pass opens,
// while the pass still reports its live state): the run still ends cancelled, its agent never run. Queued before the claim,
// the row lands in that window every time.
test("a held run whose release lands before the pass waits for its start ends cancelled, its agent never run", async (t) => {
  const world = await setup(t);
  await sendCommand(world.server, "run-1", { kind: "computer_release" });
  const run = await world.start();
  await until(async () => ["ended", "stopped", "failed"].includes((await world.row()).state), "the run ends");
  const ended = await world.row();
  assert.deepEqual([ended.state, ended.outcome, run.looks], ["stopped", "cancelled", []], "the agent never ran");
});

test("the channel: a run that holds nothing takes the owner's calls while its agent works, and a call waits while a person holds the computer", async (t) => {
  const world = await setup(t, { hold: false });
  let letGo;
  const working = new Promise((resolve) => (letGo = resolve));
  const tool = { name: "work", replaySafe: true, run: async () => (await working, "done working") };
  const personHold = computerHold();
  const run = await world.start({ personHold, tool });
  await until(async () => (await world.row()).state === "running", "the run is claimed");

  // The runner wakes on the write, and the server on the answer (both in this process): a call costs milliseconds.
  assert.deepEqual(await world.route("callRunComputer", { method: "ping" }), { answer: { ok: true, value: { method: "ping", params: {} } } });
  const times = [];
  for (const _ of Array.from({ length: 20 })) {
    const started = performance.now();
    await world.route("callRunComputer", { method: "ping" });
    times.push(performance.now() - started);
  }
  times.sort((a, b) => a - b);
  t.diagnostic(`a channel call's round trip, in process: median ${times[10].toFixed(1)} ms, slowest ${times.at(-1).toFixed(1)} ms`);
  assert.ok(times[10] < 200, `a call takes no poll interval: ${times.map((one) => one.toFixed(1)).join(", ")}`);

  // A person takes the computer: the owner's call waits for the hand-back, as the agent's would.
  assert.equal(personHold.take(), true);
  assert.equal(personHold.state(), "person");
  const asked = run.client.calls.length;
  const waited = world.route("callRunComputer", { method: "screen.shot", params: {} });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(run.client.calls.length, asked, "the call has not reached the computer while the person holds it");
  assert.equal(personHold.give(), true);
  assert.deepEqual(await waited, { answer: { ok: true, value: { method: "screen.shot", params: {} } } }, "the call ran once the person gave it back");

  letGo();
  await until(async () => (await world.row()).state === "ended", "the run ends with its agent");
  const late = await world.route("callRunComputer", { method: "ping" });
  assert.deepEqual([late.status, late.code], [409, "computer_not_live"]);
  assert.match(late.message, /not up now: the run is ended/);
  assert.equal(await world.field(), undefined, "a run that holds nothing has no held field");
});

test("a cancel cuts an owner's call still running on the computer: the run's end never waits out the call's time, and its project checkpoint is uncertain", async (t) => {
  const world = await setup(t, { hold: false });
  let letGo;
  const working = new Promise((resolve) => (letGo = resolve));
  const tool = { name: "work", replaySafe: true, run: async () => (await working, "done working") };
  const client = fakeClient();
  const answer = client.call;
  let cut;
  // exec.run runs until its signal aborts, as a command given ten minutes does.
  client.call = (method, params, options) => {
    if (method !== "exec.run") return answer(method, params);
    client.calls.push({ method, params });
    return new Promise((resolve) => options.signal.addEventListener("abort", () => {
      cut = options.signal.reason;
      resolve({ ok: false, error: { code: "aborted", message: "the command was cut" } });
    }, { once: true }));
  };
  const project = { version: 1, sourceId: "src-1", runId: "run-1", epoch: 1 };
  const captured = [];
  const projectCheckpoint = {
    capture: async () => (captured.push(Date.now()), { ...project, status: "discarded", reason: "auxiliary_project_changes_not_applied" }),
    uncertain: () => ({ ...project, status: "uncertain", reason: "project_not_settled" }),
  };
  await world.start({ client, tool, projectCheckpoint });
  await until(async () => (await world.row()).state === "running", "the run is claimed");

  const asked = world.route("callRunComputer", { method: "exec.run", params: { argv: ["sleep", "600"], timeoutMs: 600_000 } });
  await until(() => client.calls.some((one) => one.method === "exec.run"), "the call reached the computer");
  await sendCommand(world.server, "run-1", { kind: "cancel" });
  letGo();
  const ended = await until(async () => { const row = await world.row(); return row.state === "stopped" && row; }, "the cancelled run ends without waiting out the call");
  assert.equal(ended.outcome, "cancelled");
  assert.match(String(cut?.message ?? cut), /the run ended/, "the call was cut by the run's end");
  assert.equal(captured.length, 0, "no snapshot is taken while a cut command may still be stopping");
  const end = (await entriesOf(world.server, "run-1", FAST)).find((one) => one.kind === "agentrun.end");
  assert.deepEqual(end?.data.projectCheckpoint, { ...project, status: "uncertain", reason: "project_not_settled" }, "the end keeps an uncertain receipt: the cut call's outcome on the computer is unknown");
  const late = await world.route("callRunComputer", { method: "exec.run", params: { argv: ["true"], timeoutMs: 1_000 } });
  assert.equal(late.status, 409, "a call after the end is refused");
  assert.deepEqual(await asked, { answer: { ok: false, error: { code: "aborted", message: "the run ended before the call did" } } }, "the owner reads that the run's end cut the call, not that it ran out of time");
});

test("an owner's call that answered before the run's end leaves its project checkpoint to the snapshot", async (t) => {
  const world = await setup(t, { hold: false });
  let letGo;
  const working = new Promise((resolve) => (letGo = resolve));
  const tool = { name: "work", replaySafe: true, run: async () => (await working, "done working") };
  const project = { version: 1, sourceId: "src-1", runId: "run-1", epoch: 1 };
  const captured = [];
  const projectCheckpoint = {
    capture: async () => (captured.push(Date.now()), { ...project, status: "discarded", reason: "auxiliary_project_changes_not_applied" }),
    uncertain: () => ({ ...project, status: "uncertain", reason: "project_not_settled" }),
  };
  await world.start({ tool, projectCheckpoint });
  await until(async () => (await world.row()).state === "running", "the run is claimed");
  assert.deepEqual(await world.route("callRunComputer", { method: "ping" }), { answer: { ok: true, value: { method: "ping", params: {} } } });
  letGo();
  await until(async () => (await world.row()).state === "ended", "the run ends with its agent");
  assert.equal(captured.length, 1, "the snapshot was taken");
  const end = (await entriesOf(world.server, "run-1", FAST)).find((one) => one.kind === "agentrun.end");
  assert.equal(end?.data.projectCheckpoint?.status, "discarded");
});

test("the agent's computer calls are kept on its tool call's result row: methods, routes and outcomes, never a typed value", async (t) => {
  const world = await setup(t, { hold: false });
  const client = fakeClient();
  const plain = client.call;
  client.call = async (method, params) => {
    if (method !== "ui.act") return plain(method, params);
    client.calls.push({ method, params });
    return { ok: true, value: { steps: [{ route: "ax", verified: true }, { error: { kind: "not_found", message: "no button" } }], expect: "unmet" } };
  };
  // The run's client as the claim wraps it (resolve-computer.ts runComputerOf).
  const recorded = recordedClient(client);
  const tool = {
    name: "drive",
    replaySafe: false,
    run: async () => {
      await recorded.call("ui.act", { steps: [{ set: { target: "password", text: "hunter2-secret" } }, { press: { target: "Sign in" } }] });
      await recorded.call("files.read", { path: "/etc/secret-path" });
      return "drove";
    },
  };
  await world.start({ client: recorded, tool });
  await until(async () => (await world.row()).state === "ended", "the run ends");
  const rows = await runTimeline(world.server, "run-1", ctx);
  const result = rows.find((row) => row.kind === "tool_result" && row.computer_calls);
  assert.ok(result, `a tool_result row carries computer_calls: ${JSON.stringify(rows.map((row) => row.kind))}`);
  assert.deepEqual(result.computer_calls.map(({ ms, started_at, ...rest }) => (assert.equal(typeof ms, "number"), assert.ok(Date.parse(started_at) > 0, started_at), rest)), [
    { method: "ui.act", ok: true, steps: [{ do: "set", route: "ax", verified: true }, { do: "press", error: "not_found" }], expect: "unmet" },
    { method: "files.read", ok: false, code: "not_found" },
  ]);
  const all = JSON.stringify(rows);
  assert.doesNotMatch(all, /hunter2-secret|secret-path|no button/, "no param's value and no answer's text is on any row");
  assert.equal(result.computer_calls_dropped, undefined);
});

test("a call's record: ui.act steps by kind, an error by its code, the most a tool call keeps, and the channel's calls on no tool call", async () => {
  const T = Date.UTC(2026, 10, 14, 12, 0, 0);
  const at = new Date(T).toISOString();
  assert.deepEqual(callRecordOf("ui.act", { steps: [{ type: "x" }, { key: "Enter" }] }, { ok: true, value: { steps: [{ route: "keys", verified: false }, { route: "keys" }], expect: "met" } }, 12.6, T), {
    method: "ui.act", started_at: at, ok: true, ms: 13, steps: [{ do: "type", route: "keys", verified: false }, { do: "key", keys: "Enter", route: "keys" }], expect: "met",
  });
  assert.deepEqual(callRecordOf("exec.run", { argv: ["rm"] }, { ok: false, error: { code: "denied", message: "no" } }, 1, T), { method: "exec.run", started_at: at, ok: false, ms: 1, code: "denied" });
  assert.deepEqual(callRecordOf("screen.shot", {}, { ok: true, value: { data: "iVBOR" } }, 3, T), { method: "screen.shot", started_at: at, ok: true, ms: 3 }, "no bytes");
  assert.deepEqual(callRecordOf("apps.launch", { id: "com.apple.TextEdit", url: "file:///private/tmp/secret-name.txt" }, { ok: true, value: {} }, 3, T), { method: "apps.launch", started_at: at, app: "com.apple.TextEdit", ok: true, ms: 3 }, "the app, never its url");

  // A key step's chord is kept when it is a command or named keys only; a lone character, or shift and one, is typing.
  assert.deepEqual(["super+s", "ctrl+shift+t", "enter", "shift+tab", "alt++", "a", "A", "shift+a", "4", "shift++"].map((chord) => keptChord(chord) ?? null),
    ["super+s", "ctrl+shift+t", "enter", "shift+tab", "alt++", null, null, null, null, null]);

  // The client's call keeps its receiver: a provider's DaemonClient reads its own fields through `this`.
  class Daemon {
    #answer = { ok: true, value: { pong: true } };
    async call() { return this.#answer; }
    close() {}
  }
  const daemon = recordedClient(new Daemon());
  assert.deepEqual(await daemon.call("ping", {}), { ok: true, value: { pong: true } }, "outside a tool call");
  assert.deepEqual(await recordingCalls(() => daemon.call("ping", {}), async () => undefined), { ok: true, value: { pong: true } }, "inside one");

  // An element's name is kept whole: the run's redaction reads it whole at the read, and only then is it cut for the
  // row (shownName). A held secret across the cut is redacted whole, never shown in part.
  const secret = "s3cr3t-held-token-value";
  const crossing = `${"N".repeat(MAX_TARGET_NAME - 5)}${secret}`;
  const redact = (text) => text.replaceAll(secret, "[redacted]");
  assert.equal(shownName(crossing, redact), `${"N".repeat(MAX_TARGET_NAME - 5)}[redacted]`.slice(0, MAX_TARGET_NAME - 1) + "…");
  assert.doesNotMatch(shownName(crossing, redact), /s3cr/);
  assert.equal(shownName("Save", redact), "Save");
  assert.equal(shownName("L".repeat(80)), `${"L".repeat(MAX_TARGET_NAME - 1)}…`, "no redactor: only the cut");

  // A step's element by the names the client's observes gave its ref: role and name, never a value; the name whole
  // (normalized), and none at all past MAX_KEPT_NAME, which no element's name on a screen reaches.
  const long = "L".repeat(80);
  const huge = "H".repeat(MAX_KEPT_NAME + 1);
  const named = recordedClient({
    call: async (method, params) => (method === "ui.observe"
      ? { ok: true, value: { state: "s1", nodes: [{ ref: "@e1", role: "textbox", name: "Password", value: "hunter2-secret", flags: ["secure"] }, { ref: "@e2", role: "button", name: "Sign  in\n" }, { ref: "@e3", role: "text", name: long }, { ref: "@e4", role: "text", name: huge }] } }
      : { ok: true, value: { steps: params.steps.map(() => ({ route: "semantic", verified: true })) } }),
    close() {},
  });
  await named.call("ui.observe", { target: { app: "com.example.Mail" } });
  const acted = [];
  await recordingCalls(
    () => named.call("ui.act", { target: { app: "com.example.Mail" }, steps: [{ type: "hunter2-secret", into: "@e1" }, { press: "@e2" }, { click: "@e3" }, { click: "@e4" }, { click: [4, 5] }, { set: "@e9", value: "x" }, { nav: "back" }] }),
    async (calls) => void acted.push(...calls),
  );
  assert.deepEqual(acted.map(({ ms, started_at, ...rest }) => rest), [{ method: "ui.act", app: "com.example.Mail", ok: true, steps: [
    { do: "type", on: { role: "textbox", name: "Password" }, route: "semantic", verified: true },
    { do: "press", on: { role: "button", name: "Sign in" }, route: "semantic", verified: true },
    { do: "click", on: { role: "text", name: long }, route: "semantic", verified: true },
    { do: "click", on: { role: "text" }, route: "semantic", verified: true },
    { do: "click", route: "semantic", verified: true },
    { do: "set", route: "semantic", verified: true },
    { do: "nav", nav: "back", route: "semantic", verified: true },
  ] }], "an observe outside a tool call still names the refs a later step acts on");
  assert.doesNotMatch(JSON.stringify(acted), /hunter2-secret/);

  const client = recordedClient(fakeClient());
  const kept = [];
  await recordingCalls(async () => {
    for (const _ of Array.from({ length: MAX_RECORDED_CALLS + 3 })) await client.call("ping", {});
    await unrecorded(() => client.call("hello", {}));
  }, async (calls, dropped) => void kept.push({ count: calls.length, dropped, methods: new Set(calls.map((one) => one.method)) }));
  assert.deepEqual(kept, [{ count: MAX_RECORDED_CALLS, dropped: 3, methods: new Set(["ping"]) }], "an unrecorded call (the channel's) is on no tool call");
  const none = [];
  await recordingCalls(async () => "no calls", async () => void none.push(1));
  assert.deepEqual(none, [], "a tool call that made no call keeps nothing");
  await client.call("ping", {});

  // Calls made together read in the order they were made, whichever ends first.
  const slow = recordedClient({ call: async (method) => (await new Promise((resolve) => setTimeout(resolve, method === "screen.shot" ? 40 : 1)), { ok: true, value: {} }), close() {} });
  const order = [];
  await recordingCalls(() => Promise.all([slow.call("screen.shot", {}), slow.call("ping", {})]), async (calls) => void order.push(...calls.map((one) => one.method)));
  assert.deepEqual(order, ["screen.shot", "ping"]);
});

test("a channel call the deadline cuts answers timeout, whether it waited for a person or ran on the computer", async () => {
  // The daemon client answers its signal's abort with an error answer of its own, never a throw.
  const client = { call: (_method, _params, { signal }) => new Promise((resolve) => signal.addEventListener("abort", () => resolve({ ok: false, error: { code: "aborted", message: "aborted" } }), { once: true })), close() {} };
  const ran = await runChannelCall({ kind: "desktop", client }, { method: "screen.shot", params: {} }, AbortSignal.timeout(30));
  assert.equal(ran.answer.error.code, "timeout", JSON.stringify(ran.answer));
  assert.deepEqual([ran.record.method, ran.record.ok, ran.record.code], ["screen.shot", false, "timeout"]);
  const hold = computerHold();
  assert.equal(hold.take(), true);
  const waited = await runChannelCall({ kind: "desktop", client, hold }, { method: "screen.shot", params: {} }, AbortSignal.timeout(30));
  assert.equal(waited.answer.error.code, "timeout");
  assert.match(waited.answer.error.message, /a person held the run's computer/);
  hold.close();
});

test("the routes refuse in words: start and release of a run that holds no computer, a call of no run, a method the protocol lacks, a body field they keep none of", async (t) => {
  const world = await setup(t, { hold: false });
  for (const name of ["startRun", "releaseRunComputer"]) {
    const said = await world.route(name);
    assert.deepEqual([said.status, said.code], [404, "not_found"], name);
    assert.match(said.message, /holds no computer: a run started with hold: true holds one/);
  }
  const queued = await world.route("callRunComputer", { method: "hello" });
  assert.deepEqual([queued.status, queued.code], [409, "computer_not_live"]);
  const none = await world.route("callRunComputer", { method: "hello" }, "run-404");
  assert.deepEqual([none.status, none.code], [404, "not_found"]);
  const issues = (error) => [error.status, error.extra?.fields?.map((one) => [one.field, one.reason])];
  // A body's issues come before the run is read: a 422, whatever run it names.
  const wrong = await heldRoute("callRunComputer", "run-1", { method: "screen.capture" }, world.server, FAST).catch((error) => error);
  assert.deepEqual(issues(wrong), [422, [["method", "not_an_option"]]]);
  const extra = await heldRoute("startRun", "run-1", { now: true }, world.server, FAST).catch((error) => error);
  assert.deepEqual(issues(extra), [422, [["now", "not_allowed"]]]);
  const params = await heldRoute("callRunComputer", "run-1", { method: "hello", params: [] }, world.server, FAST).catch((error) => error);
  assert.deepEqual(issues(params), [422, [["params", "wrong_type"]]]);
});

test("the hold lets the computer go when no call comes for its minutes, and a new claim or a restart finds the hold it had gone with its computer", async () => {
  const written = [];
  let clock = 1_000;
  const commit = async (entries) => void written.push(...entries);
  const minutes = 0.01; // 600 ms
  const held = journalHeld({ minutes }, commit, () => clock);
  assert.equal(await held.up([]), "held");
  assert.deepEqual(written.map((one) => [one.kind, one.data.state]), [["computer.held", "waiting"], ["agentrun.phase", undefined]]);
  assert.equal(held.refusesCall(), undefined, "a waiting hold takes calls");
  // A call starts the count again: the runner tells the hold, and the journal reads it from the call's entry.
  clock += 500;
  written.push({ kind: CALL_KIND, data: { by: 7, at: clock, method: "ping", ok: true, ms: 1 } });
  held.touched(clock);
  assert.equal(heldIn(written).until, 1_500 + minutes * 60_000, "the journal reads the lapse from the last call");
  clock += 700;
  assert.equal(await held.untilStarted(new Promise(() => {})), "moved");
  assert.deepEqual([held.state(), held.lapse()], ["released", "timeout"]);
  assert.deepEqual(heldIn(written), { state: "released", minutes, until: 2_200 + minutes * 60_000, why: "timeout" });
  assert.match(written.at(-1).data.summary, /no call came from its owner/);
  assert.match(held.decide({ id: 8, kind: "computer_start", body: {} }).refused, /let go: no call came/);
  assert.match(held.refusesCall(), /let go: no call came/, "a lapsed hold refuses calls");

  // A new claim of a run whose hold was waiting: its computer is not the one held.
  const lost = [];
  const again = journalHeld({ minutes: 1 }, async (entries) => void lost.push(...entries), () => 5_000);
  assert.equal(await again.up([{ kind: "computer.held", data: { state: "waiting", at: 1_000, minutes: 1 } }]), "lost");
  assert.deepEqual(lost[0].data, { state: "released", at: 5_000, minutes: 1, why: "lost" });
  // Nor is a restart's within the claim (the faulted pass let its computer go): the started hold is lost with it.
  const restarted = [];
  const after = journalHeld({ minutes: 1 }, async (entries) => void restarted.push(...entries), () => 6_000);
  assert.equal(await after.up([{ kind: "computer.held", data: { state: "started", at: 1_000, minutes: 1, by: 3 } }]), "lost");
  assert.deepEqual([after.state(), after.lapse(), restarted[0].data.why], ["released", "lost", "lost"]);
  // A hold already over stays over.
  const over = journalHeld({ minutes: 1 }, async () => assert.fail("nothing written"), () => 6_000);
  assert.equal(await over.up([{ kind: "computer.held", data: { state: "released", at: 1_000, minutes: 1, by: 4 } }]), "released");
});

test("a call that runs longer than the hold keeps the computer, and the count starts again when the last call ends", async () => {
  const written = [];
  let clock = 1_000;
  const minutes = 0.01; // 600 ms
  const held = journalHeld({ minutes }, async (entries) => void written.push(...entries), () => clock);
  assert.equal(await held.up([]), "held");
  const waiting = held.untilStarted(new Promise(() => {}));
  let over = false;
  waiting.then(() => (over = true));
  held.callStarted();
  held.callStarted();
  clock += 5_000; // far past the hold's minutes, two calls still in flight
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.equal(over, false, "no lapse while a call is in flight");
  assert.equal(held.refusesCall(), undefined, "the computer is still held");
  held.callEnded(clock);
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.equal(over, false, "one call is still in flight");
  held.callEnded(clock);
  clock += 700;
  assert.equal(await waiting, "moved");
  assert.deepEqual([held.state(), held.lapse()], ["released", "timeout"]);
});

test("a process the owner started in the background keeps the computer while it runs, the journal saying when the hold lapses next; once none runs it lapses", async () => {
  const written = [];
  let clock = 1_000;
  const minutes = 0.01; // 600 ms
  const running = new Set(["p1", "p2"]);
  const asked = [];
  const probe = async (ids) => (asked.push([...ids]), ids.filter((one) => running.has(one)));
  const held = journalHeld({ minutes }, async (entries) => void written.push(...entries), () => clock, probe);
  assert.equal(await held.up([]), "held");
  held.ownerStarted("p1");
  held.ownerStarted("p2");
  const waiting = held.untilStarted(new Promise(() => {}));
  let over = false;
  waiting.then(() => (over = true));
  const lastHeld = () => written.filter((one) => one.kind === "computer.held").at(-1).data;

  // The count runs out: both still run, so the hold is kept, its count starting again from now.
  clock = 1_700;
  await until(() => asked.length === 1 && lastHeld().kept === 2, "the hold asks the computer and is kept");
  assert.deepEqual(asked[0], ["p1", "p2"]);
  assert.deepEqual(lastHeld(), { state: "waiting", at: 1_700, minutes, kept: 2 });
  assert.equal(heldIn(written).until, 1_700 + minutes * 60_000, "the run's read says when the hold lapses next");
  assert.match(written.at(-1).data.summary, /^The computer is kept: no call came from its owner for 0\.01 minutes, but a process they started in the background still runs/);
  assert.deepEqual([held.state(), over], ["waiting", false]);

  // One ended: only the other is asked after, and keeps it.
  running.delete("p1");
  clock = 2_400;
  await until(() => asked.length === 2 && lastHeld().at === 2_400, "kept again");
  assert.deepEqual([asked[1], lastHeld().kept], [["p1", "p2"], 1]);

  // The last one ended: the owner has the hold's whole minutes from then to read what it left.
  running.clear();
  clock = 3_100;
  await until(() => asked.length === 3 && lastHeld().at === 3_100, "kept once more after the end");
  assert.deepEqual([asked[2], lastHeld().kept], [["p2"], 0]);
  assert.equal(heldIn(written).until, 3_100 + minutes * 60_000);
  assert.match(written.at(-1).data.summary, /^The computer is kept for 0\.01 more minutes: the processes its owner started in the background have ended/);
  assert.deepEqual([held.state(), over], ["waiting", false]);

  // Then nothing runs and no call came: the hold lapses as one with no process does, the computer not asked again.
  clock = 3_800;
  assert.equal(await waiting, "moved");
  assert.equal(asked.length, 3, "an ended process is not asked about again");
  assert.deepEqual([held.state(), held.lapse()], ["released", "timeout"]);
  held.ownerStarted("p3");

  // A probe that fails tells nothing (neither running nor ended): the hold lapses as it would have.
  const failing = journalHeld({ minutes }, async () => {}, () => clock, async () => assert.fail("no computer answers"));
  assert.equal(await failing.up([]), "held");
  failing.ownerStarted("p1");
  const lapsed = failing.untilStarted(new Promise(() => {}));
  clock += 700;
  assert.equal(await lapsed, "moved");
  assert.deepEqual([failing.state(), failing.lapse()], ["released", "timeout"]);

  // No process of the owner's: the computer is not asked.
  const none = journalHeld({ minutes }, async () => {}, () => clock, async () => assert.fail("not asked"));
  assert.equal(await none.up([]), "held");
  const idle = none.untilStarted(new Promise(() => {}));
  clock += 700;
  assert.equal(await idle, "moved");
});

test("a hold that lapses keeps the end of each process its owner started, taken before it lets the computer go, in its released entry; one with none takes none", async () => {
  const written = [];
  let clock = 1_000;
  const minutes = 0.01; // 600 ms
  const taken = [];
  const ends = async (ids, by, into) => (taken.push([[...ids], by]), Object.assign(into, Object.fromEntries(ids.map((id) => [id, { exit_code: 0, signal: null, ended_by: "itself" }]))));
  const held = journalHeld({ minutes }, async (entries) => void written.push(...entries), () => clock, async () => [], ends);
  assert.equal(await held.up([]), "held");
  held.ownerStarted("p1");
  held.ownerStarted("p2");
  const waiting = held.untilStarted(new Promise(() => {}));
  // Seen ended at the first lapse: kept for the hold's minutes more to read what they left, then let go.
  clock = 1_700;
  await until(() => written.some((one) => one.data?.kept === 0), "kept after the end");
  clock = 2_400;
  assert.equal(await waiting, "moved");
  assert.deepEqual(taken, [[["p1", "p2"], "idle"]], "every process the owner started, the ended ones too");
  const released = written.filter((one) => one.kind === "computer.held").at(-1).data;
  assert.deepEqual([released.state, released.why, Object.keys(released.ends)], ["released", "timeout", ["p1", "p2"]]);
  assert.deepEqual(heldIn(written).ends, released.ends, "the run's read finds them");

  const quiet = [];
  const none = journalHeld({ minutes }, async (entries) => void quiet.push(...entries), () => clock, async () => [], async () => assert.fail("no process to take"));
  assert.equal(await none.up([]), "held");
  const lapsed = none.untilStarted(new Promise(() => {}));
  clock += 700;
  assert.equal(await lapsed, "moved");
  assert.equal(quiet.at(-2).data.ends, undefined, "no ends taken, none written");
});

test("a capped hold lets its computer go at its cap whatever runs on it: calls are refused from then, a call in flight is waited for and the process it started taken too, each still running killed as the cap's; the release entry says cap", async () => {
  const written = [];
  let clock = 1_000;
  const taken = [];
  const ends = async (ids, by, into) => (taken.push([[...ids], by]), Object.assign(into, Object.fromEntries(ids.map((id) => [id, { exit_code: null, signal: "KILL", ended_by: by }]))));
  // Its idle minutes far off, and its processes still running: only the cap lets it go.
  const held = journalHeld({ minutes: 30, cap: { at: 3_000, seconds: 2 } }, async (entries) => void written.push(...entries), () => clock, async (ids) => ids, ends);
  assert.equal(await held.up([]), "held");
  held.ownerStarted("p1");
  const waiting = held.untilStarted(new Promise(() => {}));
  let over = false;
  waiting.then(() => (over = true));
  // A call in flight when the cap comes (a process.start): waited for, its process taken with the rest.
  held.callStarted();
  clock = 3_000;
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(over, false, "the call in flight is waited for");
  assert.match(held.refusesCall(), /reached its limit of 2 seconds/, "every call is refused once the cap came");
  assert.match(held.decide({ id: 9, kind: "computer_release", body: {} }).refused, /reached its limit/);
  held.ownerStarted("p2");
  held.callEnded(clock);
  assert.equal(await waiting, "moved");
  assert.deepEqual(taken, [[["p1", "p2"], "cap"]]);
  assert.deepEqual([held.state(), held.lapse()], ["released", "cap"]);
  const released = written.filter((one) => one.kind === "computer.held").at(-1).data;
  assert.deepEqual([released.why, released.ends.p2.ended_by], ["cap", "cap"]);
  assert.match(written.at(-1).data.summary, /^The computer was let go: it reached its limit of 2 seconds/);
  assert.deepEqual(heldIn(written).why, "cap");

  // A cap already past when the hold comes up: let go at once.
  const late = journalHeld({ minutes: 30, cap: { at: 500, seconds: 1 } }, async () => {}, () => clock, async () => [], async () => ({}));
  assert.equal(await late.up([]), "held");
  assert.equal(await late.untilStarted(new Promise(() => {})), "moved");
  assert.equal(late.lapse(), "cap");
});

test("ends the hold takes past its bound are kept as they came: each read in time as it was, each still unread said unread as the hold's (killed with the computer), never all dropped for the slow one", async () => {
  const written = [];
  let clock = 1_000;
  // p1 reads at once; p2's read never comes back.
  const ends = (ids, by, into) => {
    into.p1 = { argv: ["true"], started_at: 1, ended_at: 2, exit_code: 0, signal: null, ended_by: "itself" };
    return new Promise(() => {});
  };
  const held = journalHeld({ minutes: 30, cap: { at: 3_000, seconds: 2 } }, async (entries) => void written.push(...entries), () => clock, async (ids) => ids, ends, 200);
  assert.equal(await held.up([]), "held");
  held.ownerStarted("p1", ["true"]);
  held.ownerStarted("p2", ["sleep", "600"]);
  const waiting = held.untilStarted(new Promise(() => {}));
  clock = 3_000;
  assert.equal(await waiting, "moved");
  const released = written.filter((one) => one.kind === "computer.held").at(-1).data;
  assert.deepEqual(Object.keys(released.ends).sort(), ["p1", "p2"], JSON.stringify(released.ends));
  assert.deepEqual([released.ends.p1.exit_code, released.ends.p1.ended_by], [0, "itself"], "the end read in time is kept as read");
  assert.deepEqual([released.ends.p2.unread, released.ends.p2.ended_by, released.ends.p2.argv, released.ends.p2.exit_code], [true, "cap", ["sleep", "600"], null], "the unread one is said unread, ended by the cap");
});

test("a process whose end the hold's probe could not read, though the probe finished (its read timed out or failed: endsBefore skips it), is kept unread too, never left with no end", async () => {
  const written = [];
  let clock = 1_000;
  // p1 reads; p2's read timed out, so the probe finishes with no end for it.
  const ends = async (ids, by, into) => {
    into.p1 = { argv: ["true"], started_at: 1, ended_at: 2, exit_code: 0, signal: null, ended_by: "itself" };
  };
  const held = journalHeld({ minutes: 30, cap: { at: 3_000, seconds: 2 } }, async (entries) => void written.push(...entries), () => clock, async (ids) => ids, ends, 5_000);
  assert.equal(await held.up([]), "held");
  held.ownerStarted("p1", ["true"]);
  held.ownerStarted("p2", ["sleep", "600"]);
  const waiting = held.untilStarted(new Promise(() => {}));
  clock = 3_000;
  assert.equal(await waiting, "moved");
  const released = written.filter((one) => one.kind === "computer.held").at(-1).data;
  assert.deepEqual(Object.keys(released.ends).sort(), ["p1", "p2"], JSON.stringify(released.ends));
  assert.equal(released.ends.p1.exit_code, 0);
  assert.deepEqual([released.ends.p2.unread, released.ends.p2.ended_by, released.ends.p2.argv], [true, "cap", ["sleep", "600"]]);
});

test("a held computer's start under its cap: none begun once the cap passed (CapSpent, nothing started), one still coming up at the cap cut and refused as the cap's, one up in time never cut after", async () => {
  let began = 0;
  assert.throws(() => startWithinCap({ at: 1_000, seconds: 1 }, undefined, async () => ++began, () => 1_000), (error) => error instanceof CapSpent && /limit of 1 seconds/.test(error.message));
  assert.equal(began, 0, "no start once the cap passed");
  // Coming up at the cap: its signal aborts there, its start's own cleanup goes, and the start is refused as the cap's.
  let seen;
  const slow = startWithinCap({ at: Date.now() + 100, seconds: 5 }, undefined, (signal) => new Promise((resolve, reject) => {
    seen = signal;
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  }));
  await assert.rejects(slow, (error) => error instanceof CapSpent);
  assert.equal(seen.aborted, true);
  // Up in time: its signal is the claim's and never aborts at the cap after.
  const claim = new AbortController();
  let kept;
  assert.equal(await startWithinCap({ at: Date.now() + 100, seconds: 5 }, claim.signal, async (signal) => ((kept = signal), "up")), "up");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(kept.aborted, false, "never cut once up");
  claim.abort();
  assert.equal(kept.aborted, true, "the claim's own abort still reaches it");
  // No cap: the start as it is.
  assert.equal(await startWithinCap(undefined, undefined, async (signal) => signal), undefined);
});

test("the hold's read says a release by its owner's row as `release`", () => {
  assert.equal(heldIn([{ kind: "computer.held", data: { state: "waiting", at: 1, minutes: 1 } }, { kind: "computer.held", data: { state: "released", at: 2, minutes: 1, by: 4 } }]).why, "release");
});

test("a process.list that never answers holds up no owner's start or release and no cut: the wait ends at once, the probe aborted, nothing kept", async () => {
  const minutes = 0.01; // 600 ms
  for (const end of ["start", "release", "cut"]) {
    const written = [];
    let clock = 1_000;
    const signals = [];
    // The computer never answers: only the signal the hold hands it can end its wait.
    const probe = (ids, signal) => (signals.push(signal), new Promise(() => {}));
    const held = journalHeld({ minutes }, async (entries) => void written.push(...entries), () => clock, probe);
    assert.equal(await held.up([]), "held");
    held.ownerStarted("p1");
    let cutNow;
    const cut = new Promise((resolve) => (cutNow = resolve));
    clock = 1_700; // the count ran out: the wait asks the computer at once
    const waiting = held.untilStarted(cut);
    await until(() => signals.length === 1, `${end}: the wait asks the computer`);
    const sent = Date.now();
    if (end === "start") await held.decide({ id: 7, kind: "computer_start", body: {} }).write();
    if (end === "release") await held.decide({ id: 7, kind: "computer_release", body: {} }).write();
    if (end === "cut") cutNow();
    assert.equal(await waiting, end === "cut" ? "cut" : "moved", end);
    assert.ok(Date.now() - sent < 1_000, `${end}: the wait ended at once, not after the probe's 15 s`);
    assert.equal(signals[0].aborted, true, `${end}: the probe that lost the race is aborted`);
    assert.equal(signals.length, 1, `${end}: asked once`);
    assert.deepEqual(written.filter((one) => one.kind === "computer.held").map((one) => [one.data.state, one.data.kept, one.data.why]), [["waiting", undefined, undefined], ...(end === "cut" ? [] : [[end === "start" ? "started" : "released", undefined, undefined]])], `${end}: nothing kept, nothing let go for a lapse`);
  }

  // An owner's call while the probe hangs: the probe is dropped and the call's count holds the computer, nothing kept.
  const written = [];
  let clock = 1_000;
  const signals = [];
  const held = journalHeld({ minutes }, async (entries) => void written.push(...entries), () => clock, (ids, signal) => (signals.push(signal), new Promise(() => {})));
  assert.equal(await held.up([]), "held");
  held.ownerStarted("p1");
  clock = 1_700;
  const waiting = held.untilStarted(new Promise(() => {}));
  await until(() => signals.length === 1, "the wait asks the computer");
  held.callStarted();
  await until(() => signals[0].aborted, "the call drops the probe");
  assert.equal(held.state(), "waiting");
  held.callEnded(clock);
  await held.decide({ id: 8, kind: "computer_release", body: {} }).write();
  assert.equal(await waiting, "moved");
  assert.deepEqual(written.filter((one) => one.kind === "computer.held").map((one) => one.data.kept), [undefined, undefined], "never kept");
});

test("a held run: a process the owner started through the channel keeps the computer past the hold's minutes while it runs, and the hold lapses once it ends", async (t) => {
  const world = await setup(t, { hold: { minutes: 0.01 } });
  const client = fakeClient();
  const quick = client.call;
  let running = true;
  client.call = async (method, params) => {
    if (method === "process.start") return client.calls.push({ method, params }), { ok: true, value: { id: "p1", pid: 41 } };
    if (method === "process.list") return client.calls.push({ method, params }), { ok: true, value: { processes: [{ id: "p1", pid: 41, argv: ["sleep", "9"], argvClipped: false, pty: false, running, exitCode: running ? null : 0, signal: null, startedAt: 1, endedAt: running ? null : 2 }], truncated: false, next: 1 } };
    return quick(method, params);
  };
  await world.start({ client, minutes: 0.01 });
  await until(async () => (await world.state()) === "waiting", "the computer is up and held");
  assert.deepEqual(await world.route("callRunComputer", { method: "process.start", params: { argv: ["sleep", "9"] } }), { answer: { ok: true, value: { id: "p1", pid: 41 } } });
  await until(() => client.calls.some((one) => one.method === "process.list"), "the hold asks the computer once its count runs out");
  await new Promise((resolve) => setTimeout(resolve, 1_500)); // 2.5 times the hold's 600 ms, no call
  assert.equal(await world.state(), "waiting", "the computer is still held while the process runs");
  assert.ok((await world.phases()).some((one) => /^The computer is kept: /.test(one)), "the Timeline says why");
  running = false;
  await until(async () => (await world.state()) === "released", "the hold lapses once the process ended");
  assert.equal((await world.field()).why, "timeout");
  assert.ok((await world.phases()).some((one) => /^The computer is kept for 0\.01 more minutes: /.test(one)), "after the end, the hold's minutes once more to read what it left");
});

test("a held run: an owner's call longer than the hold's minutes keeps the computer and answers", async (t) => {
  const world = await setup(t, { hold: { minutes: 0.01 } });
  const client = fakeClient();
  const quick = client.call;
  client.call = async (method, params) => {
    if (method === "exec.run") await new Promise((resolve) => setTimeout(resolve, 1_500)); // 2.5 times the hold's 600 ms
    return quick(method, params);
  };
  await world.start({ client, minutes: 0.01 });
  await until(async () => (await world.state()) === "waiting", "the computer is up and held");
  const slow = await world.route("callRunComputer", { method: "exec.run", params: { argv: ["sleep", "1"] } });
  assert.deepEqual(slow, { answer: { ok: true, value: { method: "exec.run", params: { argv: ["sleep", "1"] } } } }, "the long call answers");
  assert.equal(await world.state(), "waiting", "the computer is still held after it");
});

test("hold and hold_minutes on a run's create: a boolean, a whole number of minutes up to the most, and only for a computer that speaks the protocol", () => {
  assert.deepEqual(holdIssues({ hold: true }), []);
  assert.deepEqual(holdIssues({ hold: true, hold_minutes: HOLD_MAX_MINUTES }), []);
  assert.deepEqual(holdIssues({ hold: "yes" }).map((one) => [one.field, one.reason]), [["hold", "wrong_type"]]);
  assert.deepEqual(holdIssues({ hold: true, hold_minutes: HOLD_MAX_MINUTES + 1 }).map((one) => [one.field, one.reason]), [["hold_minutes", "not_an_option"]]);
  assert.deepEqual(holdIssues({ hold: true, hold_minutes: 1.5 }).map((one) => [one.field, one.reason]), [["hold_minutes", "not_an_option"]]);
  assert.deepEqual(holdIssues({ hold_minutes: 5 }).map((one) => [one.field, one.reason]), [["hold_minutes", "not_an_option"]], "minutes without a hold");
  assert.deepEqual(holdOf({ hold: true }, "desktop"), { minutes: HOLD_MINUTES });
  assert.deepEqual(holdOf({ hold: true, hold_minutes: 5 }, "phone"), { minutes: 5 });
  assert.equal(holdOf({}, "desktop"), undefined);
  for (const kind of ["none", "browser"]) {
    const issue = holdOf({ hold: true }, kind);
    assert.deepEqual([issue.field, issue.reason], ["hold", "not_an_option"], kind);
  }
});

test("the device protocol includes wasm.run but the generic HTTP and runner channels refuse it", async () => {
  assert.ok(PROTOCOL_METHODS.includes("wasm.run"));
  const body = { method: "wasm.run", params: {} };
  const error = await heldRoute("callRunComputer", "run-1", body, {}, FAST).catch(error => error);
  assert.deepEqual([error.status, error.extra?.fields?.map(issue => [issue.field, issue.reason])], [422, [["method", "not_an_option"]]]);
  assert.ok(channelCallOf({ body: { method: body.method, params: "{}" } }).refused);
  assert.deepEqual(channelCallOf({ body: { method: "hello", params: "{}" } }), { method: "hello", params: {} });
});

test("the protocol's methods are the spec's, and a call row names one with its params as an object's JSON text and answers no park", async () => {
  const spec = JSON.parse(readFileSync(new URL("../../../spec/computer/protocol.json", import.meta.url), "utf8"));
  assert.deepEqual([...PROTOCOL_METHODS].sort(), spec.methods.map((method) => method.name ?? method).sort());
  const sink = { command: async (runId, command) => ({ id: 1, runId, ...command }) };
  await assert.rejects(sendCommand(sink, "run-1", { kind: "computer_call", body: { answers: false } }), /names its protocol method/);
  await assert.rejects(sendCommand(sink, "run-1", { kind: "computer_call", body: { method: "hello" } }), /answers no park/);
  for (const params of [{}, "[]", "null", "{"]) {
    await assert.rejects(sendCommand(sink, "run-1", { kind: "computer_call", body: { method: "hello", params, answers: false } }), /params are a JSON object's text/, JSON.stringify(params));
  }
  assert.equal((await sendCommand(sink, "run-1", { kind: "computer_call", body: { method: "hello", params: "{\"a\":\"\\u0000\"}", answers: false } })).kind, "computer_call");
  await assert.rejects(sendCommand(sink, "run-1", { kind: "computer_start", body: { x: 1 } }), /carries nothing/);
  assert.equal((await sendCommand(sink, "run-1", { kind: "computer_release" })).kind, "computer_release");
});

test("the run read's computer field reads the run's journal at most once, and never for a sandbox run that holds nothing; a browser's take is its one settings row, never the journal", async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "computer-held-read-"));
  const store = await openSqliteStore({ dataDir: dir, role: "server" });
  t.after(async () => {
    await store.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  const runOf = async (id, computer, hold) => {
    await store.agents.create({ id: `agent-${id}`, name: id }, { id: `rev-${id}`, kind: "agentic", body: { computer } });
    await store.runs.create({ id, agentId: `agent-${id}`, revisionId: `rev-${id}` }, { body: { input: { content: "x" }, title: "x", place: { mode: "runner" }, ...(hold ? { hold: { minutes: 5 } } : {}) } });
  };
  await runOf("box", { kind: "sandbox", provider: "docker" });
  await runOf("held-box", { kind: "sandbox", provider: "docker" }, true);
  await runOf("desk", { kind: "desktop", provider: "e2b" });
  await runOf("held-desk", { kind: "desktop", provider: "e2b" }, true);
  await runOf("web", { kind: "browser", provider: "local-chrome" });
  /** The field as a running run's GET reads it, and how many times it read the run's journal. */
  const reads = async (id) => {
    let count = 0;
    const read = await runComputerRead(store, id, { status: "running" }, { context: ctx, entries: async () => (count += 1, []) });
    return [read.computer?.state, count];
  };
  assert.deepEqual(await reads("box"), ["ready", 0], "a sandbox is never taken over, and holds nothing");
  assert.deepEqual(await reads("held-box"), ["ready", 1], "a held sandbox reads its hold");
  assert.deepEqual(await reads("desk"), ["ready", 1], "a desktop reads who drives");
  assert.deepEqual(await reads("held-desk"), ["ready", 1], "who drives and the hold, from one read");
  assert.deepEqual(await reads("web"), ["ready", 0], "a browser no one took");
  await store.settings.put(browserHoldKey("web"), { session: "ar-web-1", at: new Date().toISOString(), epoch: 1 });
  assert.deepEqual(await reads("web"), ["taken_over", 0], "the owner drives the browser: Running now's You drive");
  await clearBrowserHeld(store.settings, "web", 1, "ar-web-other");
  assert.deepEqual(await reads("web"), ["taken_over", 0], "another session's end leaves this take");
  await clearBrowserHeld(store.settings, "web", 1, "ar-web-1");
  assert.deepEqual(await reads("web"), ["ready", 0], "handed back");
  await store.settings.put(browserHoldKey("web"), { session: "ar-web-2", at: new Date().toISOString(), epoch: 1 });
  assert.deepEqual((await runComputerRead(store, "web", { status: "completed" }, { context: ctx })).computer?.state, "ended", "an ended run's browser is no one's, whatever row is left");
});

test("the run read's computer.held.until is the limit's time for a computer held with no agent, and the hold's own for an agent's held run, whatever its labels say", async (t) => {
  const { server: store } = await setup(t, { hold: null });
  const first = uuidv7();
  const labels = { "agentrun.computer.walk": first, "agentrun.computer.max_seconds": "60" };
  const at = Date.now();
  for (const [id, hold] of [["no-agent", { minutes: 30, agent: false }], ["with-agent", { minutes: 30 }]]) {
    await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1", labels }, { body: { input: { content: "x" }, title: "x", place: { mode: "runner" }, hold } });
  }
  const until = async (id) => (await runComputerRead(store, id, { status: "running" }, { context: ctx, entries: async () => [{ kind: "computer.held", data: { state: "waiting", at, minutes: 30 } }] })).computer.held.until;
  assert.equal(await until("no-agent"), new Date(uuidv7Ms(first) + 60_000).toISOString());
  assert.equal(await until("with-agent"), new Date(at + 30 * 60_000).toISOString());
});

test("served: hold on a run's create, the run read's computer.held, and the three routes, each refusing in words where the run is not up", async (t) => {
  // A Docker sandbox, on a fake `docker` first on PATH that answers the server's start-time probe: no Docker command runs.
  const bin = join(await scratch(t), "bin");
  await mkdir(bin);
  await writeFile(join(bin, "docker"), "#!/bin/sh\nif [ \"$1\" = version ]; then echo 27.0.0-fake; fi\nexit 0\n", { mode: 0o755 });
  withEnv(t, { PATH: [bin, process.env.PATH ?? ""].join(delimiter) }, ["AGENTRUN_BOXES"]);
  const { api } = await serve(t, { runner: false });
  const desk = await api("POST", "/agents", { definition: { id: "desk", name: "desk", instructions: "Do it.", computer: { kind: "sandbox", provider: "docker" } } });
  assert.equal(desk.status, 201, JSON.stringify(desk.body));
  assert.equal((await api("POST", "/agents", { definition: { id: "plain", name: "plain", instructions: "Do it.", computer: { kind: "none" } } })).status, 201);
  const fields = (answer) => [answer.status, answer.body.error?.fields?.map((one) => [one.field, one.reason])];

  assert.deepEqual(fields(await api("POST", "/agents/plain/runs", { input: { content: "x" }, hold: true })), [422, [["hold", "not_an_option"]]], "an agent with no computer holds none");
  assert.deepEqual(fields(await api("POST", "/agents/desk/runs", { input: { content: "x" }, hold: true, hold_minutes: HOLD_MAX_MINUTES + 1 })), [422, [["hold_minutes", "not_an_option"]]]);
  assert.deepEqual(fields(await api("POST", "/agents/desk/runs", { input: { content: "x" }, hold: "yes" })), [422, [["hold", "wrong_type"]]]);
  assert.deepEqual(fields(await api("POST", "/agents/desk/runs", { input: { content: "x" }, hold_minutes: 5 })), [422, [["hold_minutes", "not_an_option"]]]);
  // A workflow's loop opens no held computer and takes no start or release: its run holds none, whatever its computer.
  const flow = await api("POST", "/agents", { definition: { id: "flow", name: "flow", workflow: answerFlow(), computer: { kind: "desktop", provider: "e2b" } } });
  assert.equal(flow.status, 201, JSON.stringify(flow.body));
  const refused = await api("POST", "/agents/flow/runs", { input: { question: "x" }, hold: true });
  assert.deepEqual(fields(refused), [422, [["hold", "not_an_option"]]], JSON.stringify(refused.body));
  assert.match(refused.body.error.fields[0].message, /workflow run does not hold its computer/);

  const held = await api("POST", "/agents/desk/runs", { input: { content: "Do the task." }, hold: true, hold_minutes: 5 });
  assert.equal(held.status, 202, JSON.stringify(held.body));
  const id = held.body.run_id;
  assert.deepEqual((await api("GET", `/runs/${id}`)).body.computer.held, { state: "starting", minutes: 5 }, "no runner claimed it: its computer is not up");
  for (const [path, body, words] of [["start", {}, /not up yet/], ["computer/call", { method: "hello" }, /not up now/], ["computer/release", {}, /not up yet/]]) {
    const said = await api("POST", `/runs/${id}/${path}`, body);
    assert.deepEqual([said.status, said.body.error.code], [409, "computer_not_live"], path);
    assert.match(said.body.error.message, words);
    const none = await api("POST", `/runs/run-404/${path}`, body);
    assert.equal(none.status, 404, `${path} of no run`);
  }
  assert.deepEqual(fields(await api("POST", `/runs/${id}/computer/call`, { method: "screen.capture" })), [422, [["method", "not_an_option"]]]);

  const plain = await api("POST", "/agents/desk/runs", { input: { content: "Do the task." } });
  assert.equal((await api("GET", `/runs/${plain.body.run_id}`)).body.computer.held, undefined, "a run with no hold has no held field");
  const notHeld = await api("POST", `/runs/${plain.body.run_id}/start`, {});
  assert.deepEqual([notHeld.status, notHeld.body.error.code], [404, "not_found"]);
  const call = await api("POST", `/runs/${plain.body.run_id}/computer/call`, { method: "hello" });
  assert.deepEqual([call.status, call.body.error.code], [409, "computer_not_live"], "a run that holds nothing takes calls too, once it is up");
});

test("a capped exec survives a missed process listing and repeated idle periods, but release, the cap and a cut still win", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  for (const end of ["release", "cap", "cut"]) {
    const written = [];
    let probes = 0;
    const held = journalHeld({ minutes: 1, cap: { at: Date.now() + 180_000, seconds: 180 } }, async (rows) => void written.push(...rows), Date.now, async (ids) => {
      assert.deepEqual(ids, ["training"]);
      if (++probes === 1) throw new Error("listing temporarily unavailable");
      return ids;
    });
    await held.up([]);
    held.ownerStarted("training");
    const cut = Promise.withResolvers();
    const wait = held.untilStarted(cut.promise);
    const advance = async (ms) => {
      t.mock.timers.tick(ms);
      await new Promise((done) => setImmediate(done));
    };
    await advance(60_000);
    assert.equal(held.state(), "waiting");
    await advance(60_000);
    assert.equal(held.state(), "waiting");
    assert.ok(probes >= 2);
    if (end === "cap") await advance(60_000);
    else if (end === "release") await held.decide({ id: 7, kind: "computer_release", body: {} }).write();
    else cut.resolve();
    assert.equal(await wait, end === "cut" ? "cut" : "moved");
    if (end !== "cut") assert.equal(held.state(), "released");
    if (end === "cap") assert.equal(held.lapse(), "cap");
  }
});

test("a call that names sealed_as reaches the computer with its params, and its row holds none of them while it waits or after", async (t) => {
  assert.equal((await capabilities({})).features.sealed_computer_calls, true, "a server that takes the field says so");
  const { server, route, state, start } = await setup(t, { sealKey: randomBytes(32) });
  let asked;
  const answered = new Promise((resolve) => (asked = resolve));
  let go;
  const wait = new Promise((resolve) => (go = resolve));
  const client = fakeClient();
  const plain = client.call;
  client.call = async (method, params) => {
    if (method === "exec.run") (asked(params), await wait);
    return plain(method, params);
  };
  await start({ client });
  await until(async () => (await state()) === "waiting", "the hold waits for its start");
  const call = route("callRunComputer", { method: "exec.run", params: { argv: ["sh", "-c", "a made-up line"] }, sealed_as: "file-1/3" });
  assert.deepEqual(await answered, { argv: ["sh", "-c", "a made-up line"] });
  const rowNow = async () => JSON.stringify((await server.commands("run-1", 0)).filter((one) => one.kind === "computer_call"));
  assert.match(await rowNow(), /file-1\/3/, "the row is there while the call runs");
  assert.doesNotMatch(await rowNow(), /made-up/);
  go();
  assert.equal((await call).answer?.ok, true, JSON.stringify(await call));
  assert.doesNotMatch(await rowNow(), /made-up|sealed/, "settled: its params are gone, sealed or not");
});

test("a sealed call its runner has no key for is refused in words and never reaches the computer", async (t) => {
  const { route, state, start } = await setup(t, { sealKey: randomBytes(32) });
  const { client } = await start({ runnerKey: null });
  await until(async () => (await state()) === "waiting", "the hold waits for its start");
  const refused = await route("callRunComputer", { method: "exec.run", params: { argv: ["true"] }, sealed_as: "file-1/3" });
  assert.deepEqual([refused.status, refused.code], [409, "computer_not_live"], JSON.stringify(refused));
  assert.match(refused.message, /did not open/);
  assert.equal(client.calls.some((one) => one.method === "exec.run"), false);
});
