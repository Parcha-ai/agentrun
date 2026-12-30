// A computer whose setting says `keep_minutes` is kept after its run's turn (computer-kept.ts, keptPastEnd), through the
// runner, the pi spec and the adapter loop as they really run: the next message's claim takes the same computer back, with
// the files outside the run's folder and the server the turn left running; a person's stop keeps it too, with the stopped
// command ended; no message lets it go at its time, its runner there or gone; a cancel or a delete lets it go at once.
// Without the setting it goes at the turn's end.
//
// The sandbox is a loopback vendor in Docker's place over the run's folder that keeps its computers across claims: its
// processes are real ones, and each computer has its own /outside folder, gone with it. The model is a script.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { dropSchema, freshSchema, onPostgres, PG_URL } from "./store-target.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const { openPostgresStore, openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { claimComputer } = await import("../dist/workspace/index.js");
const { runEndComputers } = await import("../dist/workspace/run-end-computers.js");
const { keptKeyOf } = await import("../dist/workspace/computer-kept.js");
const { sweepKeptComputers } = await import("../dist/workspace/computer-janitor.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { momentOverStore } = await import("../dist/store-view.js");
const { cancel, message } = await import("../dist/runs-over-store.js");

const RUN = "run-1";
const SEAL_KEY = Buffer.alloc(32, 7);
const HELLO = { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] };
const HOLD = /^The sandbox is kept for up to \d+ minutes? while the run waits\.$/;
const SAME = "It's the same sandbox, as the wait left it.";
const NOTES = /AgentRun server note: your computer was replaced/;
const deps0 = { origin: "", serverSecrets: () => [], sealKey: SEAL_KEY };
after(closeOpenSessions);

const until = async (done, what, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Docker's stand-in: each sandbox's processes run for real over the run's folder, `/outside` in their commands being a
 *  folder of that sandbox's own, gone with it. A delete ends every program in it. */
function sandboxes(dir) {
  const held = new Map();
  const calls = [];
  let made = 0;
  const provider = {
    id: "fake",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
    async list(labels) {
      const matching = [...held.values()].filter((one) => Object.entries(labels).every(([name, value]) => one.labels[name] === value));
      return { ok: true, value: matching.map((one) => ({ ref: { id: one.id, name: one.id }, labels: { ...one.labels }, deadline: new Date(Date.now() + 3_600_000), state: "running", network: "open" })) };
    },
    async create(spec) {
      const id = `c${++made}`;
      calls.push(["create", id]);
      const outside = join(dir, `outside-${id}`);
      mkdirSync(outside);
      const computer = realProcesses(fakeComputer(spec.mount.path, { folders: { "/workspace": spec.mount.path } }), spec.mount.path);
      const start = computer.overrides["process.start"];
      computer.overrides["process.start"] = (params) => start({ ...params, argv: params.argv.map((arg) => arg.replaceAll("/outside", outside)) });
      held.set(id, { id, labels: { ...spec.labels }, computer, outside });
      return { ok: true, value: { id, name: id } };
    },
    async connect({ id }) {
      const one = held.get(id);
      if (!one) return { ok: false, error: { code: "gone", message: `no computer ${id}` } };
      return { ok: true, value: { client: { call: (...args) => one.computer.client.call(...args), close() {} }, hello: HELLO, close: async () => {} } };
    },
    async attach(ref) {
      const one = held.get(ref.id);
      if (!one) return { ok: false, error: { code: "not_found", message: `no computer ${ref.id}` } };
      const read = await one.computer.readBack();
      return { ok: true, value: { ...ref, spec: { image: "i", user: "1000:1000", network: "none", mount: read.value } } };
    },
    async release(ref, how) {
      calls.push(["release", ref.id, how]);
      const one = held.get(ref.id);
      if (how !== "delete" || !one) return { ok: true, value: undefined };
      const listed = await one.computer.client.call("process.list", {});
      for (const process_ of listed.value.processes) if (process_.running) await one.computer.client.call("process.signal", { id: process_.id, signal: "KILL" });
      held.delete(ref.id);
      rmSync(one.outside, { recursive: true, force: true });
      return { ok: true, value: undefined };
    },
  };
  return { provider, held, calls };
}

const creates = (vendor) => vendor.calls.filter(([verb]) => verb === "create").map(([, id]) => id);
const deletes = (vendor) => vendor.calls.filter(([verb, , how]) => verb === "release" && how === "delete").map(([, id]) => id);

const START = { call: "bash_background", args: { command: "while true; do echo tick >> /outside/ticks; sleep 0.05; done" } };
const WRITE = { call: "bash", args: { command: "echo left-here > /outside/marker" } };
const LOOK = { call: "bash", args: { command: "cat /outside/marker" } };

/** run-1 on a sandbox (`keep`: the setting's keep_minutes, or none) whose model follows `script`, run by a runner on the
 *  pi spec. The clock the keep is stamped and judged by is the test's. */
async function started(t, script, { keep = 5 } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runner-end-keeps-"));
  const clock = { offset: 0 };
  const now = () => Date.now() + clock.offset;
  const schema = onPostgres ? await freshSchema() : undefined;
  const open = (role) => (schema ? openPostgresStore({ url: PG_URL, schema, role, testClock: now }) : openSqliteStore({ dataDir: dir, role, now }));
  const server = await open("server");
  const store = await open("runner");
  const vendor = sandboxes(dir);
  let runner;
  t.after(async () => {
    await runner?.close().catch(() => {});
    for (const id of [...vendor.held.keys()]) await vendor.provider.release({ id }, "delete");
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    if (schema) await dropSchema(schema);
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Box" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", tools: ["bash", "bash_background", "ask_person"], computer: { kind: "sandbox", provider: "docker", ...(keep ? { keep_minutes: keep } : {}) } } });
  const launch = { input: { content: "Work." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } };
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: launch });
  await server.flush?.();
  const requests = [];
  const route = { model: "claude-sonnet-5.5", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch: scriptedOrigin(script, requests) };
  const computerDeps = { kinds: KINDS, providers: { docker: () => vendor.provider }, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 600_000, network: "none" }), check: { readBackOf }, now };
  const deps = { env: {}, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim: claimComputer, computerDeps };
  runner = startRunner({
    store, name: "runner-a", runEnded: runEndComputers({ store, computers: computerDeps, env: {}, sealKey: SEAL_KEY, watchMs: 25, log: () => {}, self: () => ({ runner: "runner-a", incarnation: runner.incarnation }) }), leaseMs: 30_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30,
    createLoop: createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (name, given) => (name === "pi" ? createAdapterLoop((claim, run) => adapterRunSpecFromLaunch(given, run, deps, claim)) : undefined) }),
  });
  const rests = async (state) => {
    const row = await until(async () => {
      const read = await server.runs.get(RUN);
      return ["ended", "failed", "stopped", "parked"].includes(read.state) && read.runner === null && read;
    }, "the run rests");
    assert.equal(row.state, state, JSON.stringify(row));
    return row;
  };
  const say = async (text) => message(server, await momentOverStore(server, RUN, deps0), text);
  const said = async () => (await runTimeline(server, RUN, ctx)).map((entry) => entry.summary ?? "");
  const outside = (id = "c1") => vendor.held.get(id).outside;
  /** The ticks the turn's server has written, and that it goes on writing them. */
  const stillRunning = async () => {
    const size = () => readFileSync(join(outside(), "ticks"), "utf8").length;
    const was = size();
    await pause(400);
    return size() > was;
  };
  /** The claim's release is over: its keep's row is written and its computer marked kept, or it is deleted. */
  const settled = () => pause(500);
  return { server, store, vendor, clock, requests, computerDeps, runner: () => runner, rests, say, said, outside, stillRunning, settled };
}

/** The tool results the model was handed on its last request, as one text. */
const lastResults = (requests) => JSON.stringify((requests.at(-1)?.messages ?? []).flatMap((one) => (Array.isArray(one.content) ? one.content : [])).filter((block) => block.type === "tool_result"));

test("after a turn's end, a message a minute later goes on on the same computer: a file outside the folder is there, and the server started before still runs", { timeout: 120_000 }, async (t) => {
  const one = await started(t, [START, WRITE, { say: "done" }, LOOK, { say: "again" }]);
  await one.rests("ended");
  await one.settled();
  assert.deepEqual(deletes(one.vendor), [], "kept after the turn");
  assert.equal((await one.said()).filter((summary) => HOLD.test(summary)).length, 1, "the timeline says it is kept");
  assert.ok(await one.stillRunning(), "its server runs on");
  one.clock.offset = 60_000;
  await one.say("Look again.");
  await until(async () => one.requests.length >= 5, "the follow-up's turn");
  await one.rests("ended");
  assert.deepEqual(creates(one.vendor), ["c1"], "the same computer");
  assert.match(lastResults(one.requests), /left-here/, "the file outside the folder");
  assert.ok(await one.stillRunning(), "the server started before still runs");
  const said = await one.said();
  assert.equal(said.filter((summary) => summary.endsWith(SAME)).length, 1, `said to be the same one: ${JSON.stringify(said)}`);
  assert.doesNotMatch(JSON.stringify(one.requests), NOTES, "no note of a new computer");
  assert.deepEqual(deletes(one.vendor), [], "kept again after the follow-up's turn");
});

test("after a person's stop, a message goes on on the same computer, the stopped command ended and the server still running", { timeout: 120_000 }, async (t) => {
  const one = await started(t, [START, WRITE, { call: "bash", args: { command: "echo $$ > /outside/pid; exec sleep 60" } }, LOOK, { say: "again" }]);
  const pid = await until(async () => {
    const held = one.vendor.held.get("c1");
    return held && existsSync(join(held.outside, "pid")) && Number(readFileSync(join(held.outside, "pid"), "utf8"));
  }, "the command runs");
  await one.server.command(RUN, { kind: "stop" });
  await one.rests("stopped");
  await one.settled();
  assert.deepEqual(deletes(one.vendor), [], "kept after the stop");
  await until(async () => !alive(pid), "the stopped command has ended", 10_000);
  assert.ok(await one.stillRunning(), "its server runs on");
  one.clock.offset = 60_000;
  await one.say("Look again.");
  await until(async () => one.requests.length >= 5, "the follow-up's turn");
  await one.rests("ended");
  assert.deepEqual(creates(one.vendor), ["c1"], "the same computer");
  assert.match(lastResults(one.requests), /left-here/);
  assert.ok(await one.stillRunning());
});

test("a person's stop of a run that waits on a question keeps its computer for the next message", { timeout: 120_000 }, async (t) => {
  const one = await started(t, [WRITE, { call: "ask_person", args: { question: "Which tab?" } }, LOOK, { say: "again" }]);
  await one.rests("parked");
  await one.server.command(RUN, { kind: "stop" });
  await until(async () => (await one.server.runs.get(RUN)).state === "stopped" && (await one.server.runs.get(RUN)).runner === null, "stopped");
  await one.settled();
  assert.deepEqual(deletes(one.vendor), [], "kept after the stop");
  one.clock.offset = 60_000;
  await one.say("Look again.");
  await until(async () => one.requests.length >= 4, "the follow-up's turn");
  await one.rests("ended");
  assert.deepEqual(creates(one.vendor), ["c1"], "the same computer");
  assert.match(lastResults(one.requests), /left-here/);
});

test("with no message the kept computer is deleted at its time, once, by its runner", { timeout: 150_000 }, async (t) => {
  const from = Date.now();
  const one = await started(t, [START, { say: "done" }], { keep: 1 });
  await one.rests("ended");
  await one.settled();
  assert.deepEqual(deletes(one.vendor), []);
  await until(async () => deletes(one.vendor).length > 0, "deleted at its time", 90_000);
  assert.ok(Date.now() - from >= 60_000, "not before its minute");
  await pause(500);
  assert.deepEqual(deletes(one.vendor), ["c1"], "once");
});

test("with no message and its runner gone, the janitor deletes the kept computer at its time, once", { timeout: 120_000 }, async (t) => {
  const one = await started(t, [START, { say: "done" }]);
  await one.rests("ended");
  await one.settled();
  await one.runner().close();
  const sweep = () => sweepKeptComputers({ store: one.server, computers: one.computerDeps, env: {}, sealKey: SEAL_KEY, log: () => {}, leftStart: {} });
  // Past the runner's presence, its time not yet come.
  one.clock.offset = 4 * 60_000;
  await sweep();
  assert.deepEqual(deletes(one.vendor), [], "left until its time");
  one.clock.offset = 6 * 60_000;
  await sweep();
  await sweep();
  assert.deepEqual(deletes(one.vendor), ["c1"], "once");
  assert.equal(await one.server.settings.get(keptKeyOf(RUN)), undefined, "its row removed");
});

test("two messages at once: one claim has the kept computer", { timeout: 120_000 }, async (t) => {
  const one = await started(t, [WRITE, { say: "done" }, LOOK, { say: "again" }, { say: "and again" }]);
  await one.rests("ended");
  await one.settled();
  one.clock.offset = 60_000;
  const sent = await Promise.allSettled([one.say("First."), one.say("Second.")]);
  assert.ok(sent.some((each) => each.status === "fulfilled"), JSON.stringify(sent));
  await until(async () => one.requests.length >= 4, "the follow-up's turn");
  await one.rests("ended");
  assert.deepEqual(creates(one.vendor), ["c1"], "no second computer");
  assert.deepEqual(deletes(one.vendor), []);
});

test("a cancel of a stopped run deletes its kept computer at once", { timeout: 120_000 }, async (t) => {
  const one = await started(t, [WRITE, { call: "bash", args: { command: "touch /outside/waiting; exec sleep 60" } }]);
  await until(async () => one.vendor.held.get("c1") && existsSync(join(one.outside(), "waiting")), "the command runs");
  await one.server.command(RUN, { kind: "stop" });
  await one.rests("stopped");
  await one.settled();
  assert.deepEqual(deletes(one.vendor), [], "kept after the stop");
  await cancel(one.server, await momentOverStore(one.server, RUN, deps0));
  await until(async () => deletes(one.vendor).length > 0, "deleted at once", 10_000);
  assert.deepEqual(deletes(one.vendor), ["c1"]);
});

test("a delete of an ended run deletes its kept computer at once", { timeout: 120_000 }, async (t) => {
  const one = await started(t, [WRITE, { say: "done" }]);
  await one.rests("ended");
  await one.settled();
  assert.deepEqual(deletes(one.vendor), [], "kept after the turn");
  await one.server.runs.purge(RUN, { meters: null, spend: { usd: 0 }, learning: null });
  assert.ok((await one.server.runs.get(RUN)).purgedAt, "purged");
  await until(async () => deletes(one.vendor).length > 0, "deleted at once", 10_000);
  assert.deepEqual(deletes(one.vendor), ["c1"]);
});

test("a cancel of a running run keeps nothing", { timeout: 120_000 }, async (t) => {
  const one = await started(t, [WRITE, { call: "bash", args: { command: "touch /outside/waiting; exec sleep 60" } }]);
  await until(async () => one.vendor.held.get("c1") && existsSync(join(one.outside(), "waiting")), "the command runs");
  await cancel(one.server, await momentOverStore(one.server, RUN, deps0));
  await one.rests("stopped");
  await until(async () => deletes(one.vendor).length > 0, "deleted at its end", 10_000);
  assert.deepEqual(deletes(one.vendor), ["c1"]);
  assert.deepEqual((await one.said()).filter((summary) => HOLD.test(summary)), []);
});

test("without the setting the computer is deleted at the turn's end, and nothing is said of keeping it", { timeout: 120_000 }, async (t) => {
  const one = await started(t, [START, { say: "done" }], { keep: 0 });
  await one.rests("ended");
  await until(async () => deletes(one.vendor).length > 0, "deleted at its end", 10_000);
  assert.deepEqual(deletes(one.vendor), ["c1"]);
  assert.deepEqual((await one.said()).filter((summary) => HOLD.test(summary)), []);
  assert.equal(await one.server.settings.get(keptKeyOf(RUN)), undefined);
});
