// A run whose turn was cut (a server's clean stop mid-request) and is resumed on another runner, whose provider refuses
// the resumed claim's sandbox for capacity: the run had a sandbox, so the resumed claim starts one at the claim, before
// anything of the turn runs there, and a refusal hands the run back to try again after a backoff, up to the turn's
// budget (run-death.ts RUN_COMPUTER_REFUSED_RESUMES). A provider back within it finishes the run with its answer; one
// that keeps refusing ends it computer_unavailable, retryable, in the server's words, as a first claim's refusal does.
// Through the runner, its store and the spec builder pi really uses (adapter-run-spec.ts); the sandbox is a loopback
// stand-in for Docker's (the kind registry is workspace-kinds-fixture.mjs), and the model a script.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { readBackOf } from "@parcha/agentrun-computer";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { serve, withEnv } from "./support.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const { openStore } = await import("../dist/store/index.js");
const { endedReason, NEVER_DELIVERED, TOLD_AT_NEXT_OPENING, WITHDRAWN_BY_STOP } = await import("../dist/store/store.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { RUN_COMPUTER_REFUSED_RESUMES } = await import("../dist/runner/run-death.js");
const { claimComputer } = await import("../dist/workspace/index.js");
const { momentOverStore, refusedMessagesOf, viewOverStore } = await import("../dist/store-view.js");
const { approve, cancel, message, stop } = await import("../dist/runs-over-store.js");
const { setHeld } = await import("../dist/runner/held.js");
const { launchBody } = await import("../dist/run-launch.js");
const { wakeTarget } = await import("../dist/run-wakes.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { journalEntries } = await import("../dist/runner/journal-reader.js");
const { refusalOf } = await import("../dist/runner/computer-refusal.js");
const { olderComputerKeyOf } = await import("../dist/store/older-computer-key.js");
const { OLDER_WAIT_MS, olderPause, olderWait, waitsFor } = await import("../dist/workspace/older-computer.js");

const RUN = "run-1";
const SEAL_KEY = Buffer.alloc(32, 7);
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30, interruptBackoffMs: 20, computerBackoffMs: 40 };
after(closeOpenSessions);

const BASH = { call: "bash", args: { command: "true" } };
/** Daytona's own refusal of a create past its organization's memory limit (code limit: capacity). */
const VENDOR = "Total memory limit exceeded. Maximum allowed: 10GiB.";
const OURS = "Docker could not start a sandbox computer: the computer provider is at capacity; try again shortly or choose another computer.";

const until = async (done, what, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

/** `stuck`: whether a delete gets no answer now; `deletes`: when each was asked. */
/** Docker's stand-in: each claim's sandbox made over the run's folder it binds and deleted at its release. Once `refuse`
 *  is set, that many creates after it answer capacity's refusal and make nothing. `asked`: when each create came. */
function sandboxes() {
  const held = new Map();
  const made = [];
  const docker = { held, made, starts: [], folders: [], asked: [], refuse: 0, refused: 0, deletes: [], stuck: () => false };
  docker.provider = {
    id: "fake",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
    async list(labels) {
      const listed = [...held.values()].filter((one) => Object.entries(labels).every(([name, value]) => one.labels[name] === value));
      return { ok: true, value: listed.map((one) => ({ ref: one.ref, labels: one.labels, state: "running", network: "none" })) };
    },
    async create(spec) {
      docker.asked.push(Date.now());
      docker.folders.push(spec.mount.path);
      if (docker.refused < docker.refuse) {
        docker.refused += 1;
        return { ok: false, error: docker.refusal ?? { code: "limit", message: VENDOR } };
      }
      const ref = { id: `c${made.length + 1}`, name: `c${made.length + 1}` };
      made.push(ref.id);
      const computer = fakeComputer(spec.mount.path);
      computer.overrides["process.start"] = () => {
        docker.starts.push(ref.id);
        return { id: "p1", pid: 42 };
      };
      computer.overrides["process.read"] = ({ offset }) => ({ data: "", nextOffset: offset, dropped: 0, exited: true });
      held.set(ref.id, { ref, labels: spec.labels, computer });
      return { ok: true, value: { ...ref, resources: { cpus: 2, memoryMb: 2048 } } };
    },
    async connect(ref) {
      return { ok: true, value: { client: held.get(ref.id).computer.client, hello: { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] }, close: async () => {} } };
    },
    async attach(ref) {
      const read = await held.get(ref.id).computer.readBack();
      return { ok: true, value: { ...ref, spec: { image: "i", user: "1000:1000", network: "none", ...(read.ok ? { mount: read.value } : {}) } } };
    },
    async release(ref, how, context) {
      docker.deletes.push(Date.now());
      if (docker.expired && ref.id === "c1") context?.onUnsaved?.({ code: "refused", left: false });
      else if (docker.unsaved && ref.id === "c1") return { ok: false, error: { code: "vendor", vendor: "fake", message: "shared disk save failed", left: true } };
      if (docker.stuck()) return { ok: false, error: { code: "vendor", vendor: "fake", message: "Sandbox request timed out" } };
      if (docker.saves) context?.onSaved?.();
      held.delete(ref.id);
      return { ok: true, value: undefined };
    },
  };
  return docker;
}

/** A sandbox run that no runner has claimed yet, its computer's settings `computer`, its runners' times TIMING with `timing`. `stuck`: whether a
 *  delete of its computers gets no answer now. */
async function sandboxRun(t, computer = {}, timing = {}, tools = ["bash"], { provider = "docker", stuck, maxCostUsd, toolSettings } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runner-computer-refused-resume-"));
  await serverStoreOnTarget();
  const server = await openStore({ dataDir: dir, role: "server" });
  const stores = [server];
  const runners = [];
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    for (const store of stores.reverse()) await store.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Box" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", computer: { kind: "sandbox", provider, ...computer }, tools, toolSettings } });
  const launch = { maxCostUsd, input: { content: "Work." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } };
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: maxCostUsd === undefined ? launch : launchBody(launch) });
  await server.flush?.();
  const docker = sandboxes();
  if (stuck) docker.stuck = stuck;
  // Archil's computers with Docker's own setup (no key, image or disk to have): the kind is what a run's wait reads.
  const docked = KINDS.PROVIDERS.find((one) => one.id === "docker");
  const kinds = provider === "docker" ? KINDS : { ...KINDS, PROVIDERS: KINDS.PROVIDERS.map((one) => (one.id === provider ? { ...docked, id: provider } : one)) };
  const computerDeps = { kinds, ...(provider === "docker" ? {} : { keyTable: { keys: { [provider]: [] }, labels: {} } }), providers: { [provider]: () => docker.provider }, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }), check: { readBackOf }, log: line => log.push(line) };
  const log = [], events = [];
  const hooks = {};
  const start = async (name, fetch, times = {}, claimed = {}) => {
    const store = await openStore({ dataDir: dir, role: "runner" });
    stores.push(store);
    const release = store.release.bind(store);
    store.release = async (...args) => { await hooks.beforeRelease?.(); return await release(...args); };
    const route = { model: "claude-sonnet-5.5", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch };
    if (maxCostUsd !== undefined) {
      route.outputCeiling = 4096;
      route.cost = { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 };
    }
    const deps = { env: { ...(tools.includes("wake") ? { AGENTRUN_RUN_WAKES: "1" } : {}) }, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim: (of, over, given) => claimComputer(of, over, { ...given, ...claimed }), computerDeps };
    const onEvent = (event) => events.push({ ...event, runner: name });
    const runner = startRunner({ store, name, ...TIMING, ...timing, ...times, onEvent, createLoop: createAdapterLoop(async (claim, run) => ({ ...(await adapterRunSpecFromLaunch(launch, run, deps, claim)), ...(hooks.endOfRun ? { agentId: "agent-1", endOfRun: hooks.endOfRun } : {}) })) });
    runners.push(runner);
    return runner;
  };
  const released = (runner) => events.filter((event) => event.type === "released" && event.runner === runner).map((event) => event.end);
  const settled = (state, name = "runner-b") =>
    until(async () => {
      const row = await server.runs.get(RUN);
      return row.state === state && row.runner === null && released(name).at(-1) === state && row;
    }, `the run is released ${state}`);
  return { dir, server, docker, start, events, released, settled, hooks, launch, log };
}

/** A sandbox run whose first claim, on runner-a, made its sandbox at a bash and was stopped cleanly mid-request: the run
 *  left running with its turn cut, for the next claim to resume. */
async function cutMidTurn(t, from = {}) {
  const run = await sandboxRun(t, {}, {}, ["bash"], from);
  const { server, docker, start } = run;
  // The first runner's first request asks for a bash, which makes its sandbox; its next is in flight until the stop cuts it.
  let inFlight;
  let requested = false;
  const asked = new Promise((resolve) => (inFlight = () => { requested = true; resolve(); }));
  const cuts = [];
  const opening = scriptedOrigin([BASH]);
  let sent = 0;
  const hanging = async (url, init = {}) => {
    sent += 1;
    if (sent === 1) return opening(url, init);
    inFlight();
    return await new Promise((_resolve, reject) => {
      const cut = () => reject(Object.assign(new Error("the server stopped"), { name: "AbortError" }));
      cuts.push(cut);
      init.signal?.addEventListener("abort", cut, { once: true });
    });
  };
  const first = await start("runner-a", hanging);
  await Promise.race([asked, until(async () => { const row = await server.runs.get(RUN); if (row.state === "failed") throw new Error(row.summary); return requested; }, "the request", 60_000)]);
  assert.deepEqual(docker.made, ["c1"], "the first claim made its sandbox");
  const stopping = first.close();
  for (const cut of cuts) cut();
  await stopping;
  assert.equal((await server.runs.get(RUN)).state, "running", "the cut turn is left running, for the next claim");
  return run;
}

/** Each refused start held the run back before the next claim's try: the backoff, then twice it, then four times it. The
 *  creates after the first claim's own, in order. */
function waitedDoubling(tries) {
  assert.equal(tries.length, RUN_COMPUTER_REFUSED_RESUMES + 1, JSON.stringify(tries));
  for (let i = 1; i < tries.length; i += 1) {
    const least = TIMING.computerBackoffMs * 2 ** (i - 1);
    assert.ok(tries[i] - tries[i - 1] >= least, `try ${i + 1} came ${tries[i] - tries[i - 1]} ms after try ${i}, before its ${least} ms backoff`);
  }
}

test("a resumed claim whose provider refuses its sandbox for capacity hands the run back; once the provider makes one, the run finishes with its answer", { timeout: 120_000 }, async (t) => {
  const run = await cutMidTurn(t);
  const refusals = RUN_COMPUTER_REFUSED_RESUMES;
  run.docker.refuse = refusals;
  const after = [];
  // Its script picks each answer by the tool results it was sent: the resume goes on at the model's second turn, a bash.
  await run.start("runner-b", scriptedOrigin([BASH, BASH, { say: "done" }], after));
  const row = await run.settled("ended");
  assert.equal(row.state, "ended");
  assert.equal(run.docker.refused, refusals, "each refused start was the provider's");
  assert.deepEqual(run.docker.made, ["c1", "c2"], "the resume's sandbox, made once the provider could");
  assert.deepEqual(run.released("runner-b"), [...Array(refusals).fill("interrupted"), "ended"], "handed back after each refusal, then ended");
  const handedBack = run.events.filter((event) => event.type === "error" && event.step === "computer refused");
  assert.equal(handedBack.length, refusals, JSON.stringify(handedBack));
  assert.match(handedBack[0].message, new RegExp(`try 1 of ${RUN_COMPUTER_REFUSED_RESUMES} this turn`));
  assert.ok(after.length >= 1, "the resume asked the model once its sandbox was up");
  waitedDoubling(run.docker.asked.slice(1));
  const served = await viewOverStore(run.server, RUN, { origin: "https://run.test", serverSecrets: () => [] });
  assert.equal(served.status, "completed", JSON.stringify(served.error));
  assert.equal(served.error ?? null, null);
});

test("a resumed claim whose provider keeps refusing past the turn's budget ends the run computer_unavailable, retryable, in the server's capacity words", { timeout: 120_000 }, async (t) => {
  const run = await cutMidTurn(t);
  run.docker.refuse = 1_000;
  await run.start("runner-b", scriptedOrigin([BASH, BASH, { say: "done" }]));
  await run.settled("failed");
  assert.equal(run.docker.refused, RUN_COMPUTER_REFUSED_RESUMES + 1, "one try more than the budget hands back");
  assert.deepEqual(run.docker.made, ["c1"]);
  assert.deepEqual(run.released("runner-b"), [...Array(RUN_COMPUTER_REFUSED_RESUMES).fill("interrupted"), "failed"]);
  waitedDoubling(run.docker.asked.slice(1));
  const served = await viewOverStore(run.server, RUN, { origin: "https://run.test", serverSecrets: () => [] });
  assert.deepEqual(served.error, { code: "computer_unavailable", message: OURS, retryable: true, details: { reason: "capacity" } }, JSON.stringify(served.error));
  assert.doesNotMatch(JSON.stringify(served), /Total memory/, "nothing of the vendor's words is served");
});

const served = async (run) => await viewOverStore(run.server, RUN, { origin: "https://run.test", serverSecrets: () => [] });

test("a first computer refused for capacity at the run's first call hands the run back; each claim after it asks for the computer before the model, and the turn goes on from the answer it had", { timeout: 120_000 }, async (t) => {
  const run = await sandboxRun(t);
  run.docker.refuse = 2;
  const requests = [];
  await run.start("runner-b", scriptedOrigin([BASH, { say: "done" }], requests));
  await run.settled("ended");
  assert.deepEqual([run.docker.refused, run.docker.made], [2, ["c1"]]);
  assert.deepEqual(run.released("runner-b"), ["interrupted", "interrupted", "ended"]);
  assert.equal(requests.length, 2, `one request before the refusals and one once the computer was there: ${JSON.stringify(requests.map(({ messages }) => messages.length))}`);
  const told = JSON.stringify(requests[1].messages);
  assert.match(told, /no computer could be started for this call then, so nothing it was to do in the computer was done/);
  assert.doesNotMatch(told, /may still be running/);
  const { status, cost } = await served(run);
  assert.deepEqual([status, cost.tokens.requests, cost.tokens.input], ["completed", 2, 200], "each request is on the bill once");
});

test("a first computer refused for capacity at the claim, before any model was asked, hands the run back until it is there", { timeout: 120_000 }, async (t) => {
  const run = await sandboxRun(t, { needs: ["git"] });
  run.docker.refuse = 2;
  const requests = [];
  await run.start("runner-b", scriptedOrigin([{ say: "done" }], requests));
  await run.settled("ended");
  assert.deepEqual([run.docker.refused, run.docker.made, requests.length], [2, ["c1"], 1]);
});

test("a first computer refused for capacity past the turn's tries ends the run as before, one model request in all", { timeout: 120_000 }, async (t) => {
  const run = await sandboxRun(t);
  run.docker.refuse = 1_000;
  const requests = [];
  await run.start("runner-b", scriptedOrigin([BASH, { say: "done" }], requests));
  await run.settled("failed");
  assert.deepEqual([run.docker.refused, requests.length], [RUN_COMPUTER_REFUSED_RESUMES + 1, 1]);
  const { error, cost } = await served(run);
  assert.deepEqual(error, { code: "computer_unavailable", message: OURS, retryable: true, details: { reason: "capacity" } });
  assert.equal(cost.tokens.requests, 1, "and one on its bill");
});

test("the run's read says since when its turn waits for a computer, why, and when it asks next; once it has one, nothing of it", { timeout: 120_000 }, async (t) => {
  const run = await sandboxRun(t, {}, { computerBackoffMs: 1_000 });
  run.docker.refuse = 2;
  await run.start("runner-b", scriptedOrigin([BASH, { say: "done" }]));
  const wait = async (tries) => await until(async () => {
    const view = run.docker.refused === tries && (await served(run));
    return view && view.computer_wait && view;
  }, `the read after refusal ${tries}`);
  const first = await wait(1);
  assert.equal(first.status, "working");
  assert.deepEqual(Object.keys(first.computer_wait).sort(), ["next_try_at", "reason", "since"]);
  assert.equal(first.computer_wait.reason, "capacity");
  const second = await wait(2);
  assert.equal(second.computer_wait.since, first.computer_wait.since, "since the first refusal, not the last");
  assert.ok(Date.parse(first.computer_wait.since) >= run.docker.asked[0]);
  assert.ok(Date.parse(first.computer_wait.next_try_at) <= run.docker.asked[1], "not asked for before the time it said");
  assert.ok(Date.parse(second.computer_wait.next_try_at) > Date.parse(first.computer_wait.next_try_at));
  assert.doesNotMatch(JSON.stringify(second), /Total memory/, "nothing of the provider's own words");
  await run.settled("ended");
  const ended = await served(run);
  assert.equal(ended.status, "completed");
  assert.ok(!("computer_wait" in ended));
});

test("that a turn waits for a computer is said in the run's own read alone: in no list, and in nothing an agent reads", { timeout: 120_000 }, async (t) => {
  const run = await sandboxRun(t, {}, { computerBackoffMs: 60_000 });
  run.docker.refuse = 1_000;
  const runner = await run.start("runner-b", scriptedOrigin([BASH, { say: "done" }]));
  await until(async () => (await served(run)).computer_wait, "the turn waits");
  await runner.close();
  await run.server.close();
  const { api } = await serve(t, { data: run.dir, runner: false });
  const get = async (path) => {
    const { status, body } = await api("GET", path);
    assert.equal(status, 200, `${path}: ${JSON.stringify(body)}`);
    return JSON.stringify(body);
  };
  const said = /computer_?wait|next_try_at/i;
  assert.match(await get(`/runs/${RUN}`), said);
  for (const path of ["/runs", "/agents/agent-1/runs", "/computers/running", `/runs/${RUN}/timeline`]) assert.doesNotMatch(await get(path), said, path);
  assert.equal((await api("GET", `/runs/${RUN}/export`)).body.error?.code, "run_not_final", "a run exports once it has ended, when it waits no more");
  const { body: tool } = await api("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "runs_get", arguments: { run_id: RUN } } }, { accept: "application/json, text/event-stream" });
  assert.equal(tool.result.structuredContent.run_id, RUN, JSON.stringify(tool));
  assert.doesNotMatch(JSON.stringify(tool), said);
});

for (const [when, needs, asked] of [["at its first call", {}, 1], ["at the claim, before any model was asked", { needs: ["git"] }, 0]])
test(`a first computer refused for its key ${when} ends the run at once, and its error says so`, { timeout: 120_000 }, async (t) => {
  const run = await sandboxRun(t, needs);
  run.docker.refuse = 1_000;
  run.docker.refusal = { code: "denied", message: "bad key" };
  const requests = [];
  await run.start("runner-b", scriptedOrigin([BASH, { say: "done" }], requests));
  await run.settled("failed");
  assert.deepEqual([run.docker.refused, requests.length, run.released("runner-b")], [1, asked, ["failed"]]);
  const { error } = await served(run);
  assert.deepEqual([error.code, error.details], ["computer_unavailable", { reason: "start_refused" }]);
});

/** The run as the routes hand it to a stop or a cancel. */
const moment = async (run) => {
  const row = await run.server.runs.get(RUN);
  return { id: RUN, agentId: row.agentId, terminal: row.state !== "running", cancelled: false };
};

for (const [when, computer, script] of [
  ["at its first call", {}, [BASH, { say: "done" }]],
  ["at the claim", { needs: ["git"] }, [{ say: "done" }]],
]) for (const [what, end, said] of [["stop", stop, "stopped"], ["cancel", cancel, "cancelled"]]) {
  test(`a ${what} while the turn waits for a computer refused ${when} ends it at once, and nothing asks for one again`, { timeout: 120_000 }, async (t) => {
    const run = await sandboxRun(t, computer, { computerBackoffMs: 60_000 });
    run.docker.refuse = 1_000;
    const requests = [];
    await run.start("runner-b", scriptedOrigin(script, requests));
    await until(async () => (await served(run)).computer_wait, "the turn waits");
    const [asked, sent] = [run.docker.asked.length, requests.length];
    const at = Date.now();
    await end(run.server, await moment(run));
    const row = await run.settled("stopped");
    assert.ok(Date.now() - at < 30_000, "not after the wait");
    assert.equal(row.outcome, said);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual([run.docker.asked.length, requests.length], [asked, sent]);
    assert.ok(!("computer_wait" in (await served(run))));
  });
}

for (const [what, end, said] of [["stop", stop, "stopped"], ["cancel", cancel, "cancelled"]])
  test(`a ${what} written as the run is handed back to wait for a refused computer ends it at once, not after the wait`, { timeout: 120_000 }, async (t) => {
    const run = await sandboxRun(t, {}, { computerBackoffMs: 60_000 });
    run.docker.refuse = 1_000;
    let at;
    run.hooks.beforeRelease = async () => {
      if (at !== undefined) return;
      at = Date.now();
      await end(run.server, await moment(run));
    };
    await run.start("runner-b", scriptedOrigin([BASH, { say: "done" }]));
    const row = await run.settled("stopped");
    assert.ok(Date.now() - at < 30_000, "not after the wait");
    assert.equal(row.outcome, said);
    assert.equal(run.docker.asked.length, 1);
  });

/** What the row of wake `n`'s firing says. */
const firingOf = async (run, n, id = `own-${n}`) => {
  const { status, reason } = await run.server.triggers.firing(id, `own-${n}`);
  return [status, reason];
};

/** Wake `n` of the run's own opens it: a one-time wake, or one more time of the wake `id`. */
const wake = async (run, n, id = `own-${n}`, max_turn_cost_usd) => {
  const key = `own-${n}`, at = Date.now();
  if (!(await run.server.triggers.get(id))) await run.server.triggers.create({ id, agentId: "agent-1", name: id, enabled: true, source: { kind: "schedule", at: new Date(at).toISOString() }, target: wakeTarget(RUN, { by: "run", reason: "Look again." }), nextAt: at, catchupWindowS: 3_600 });
  await run.server.triggers.record(id, [{ key, by: "schedule", nominalAt: at, status: "due", attrs: {} }], { patch: { enabled: false, nextAt: null } });
  await run.server.runs.reopen(RUN, { kind: "steer", body: { text: `Wake ${n}.`, max_turn_cost_usd, message_id: key, origin: { kind: "trigger", trigger_id: id, source: "schedule", owner: false } } }, { firing: { triggerId: id, key, completedOnly: true } });
};

test("a wake whose turn is refused its computer twice is told once and answered once", { timeout: 120_000 }, async (t) => {
  const run = await sandboxRun(t);
  const requests = [];
  await run.start("runner-b", scriptedOrigin([{ say: "set" }, BASH, { say: "looked" }], requests));
  await run.settled("ended");
  run.docker.refuse = 2;
  await wake(run, 1);
  await until(async () => run.docker.made.length === 1 && (await run.server.runs.get(RUN)).state === "ended", "the wake's turn has ended");
  assert.deepEqual([run.docker.refused, requests.length], [2, 3], "the wake's two requests, and none for a refusal");
  for (const { messages } of requests.slice(1)) assert.equal(JSON.stringify(messages).split("Wake 1.").length - 1, 1);
  assert.equal((await served(run)).status, "completed");
});

test("a wake whose turn is refused its computer twice at the claim is told once and answered once", { timeout: 120_000 }, async (t) => {
  const run = await sandboxRun(t, { needs: ["git"] });
  const requests = [];
  await run.start("runner-b", scriptedOrigin([{ say: "set" }, { say: "looked" }], requests));
  await run.settled("ended");
  run.docker.refuse = 2;
  await wake(run, 1);
  await until(async () => run.docker.made.length === 2 && (await run.server.runs.get(RUN)).state === "ended", "the wake's turn has ended");
  assert.deepEqual([run.docker.refused, requests.length], [2, 2], "one request of the wake's, and none for a refusal");
  // A runner of an earlier build reads past a claim's own rows by their kinds: a refusal adds none it does not know.
  const entries = await journalEntries(run.server.readJournal(RUN), BACKGROUND_CONTEXT);
  const refusals = entries.filter((entry) => refusalOf(entry));
  assert.deepEqual(refusals.map(({ kind, data }) => [kind, data.summary, data.refused]), [1, 2].map(() => ["agentrun.phase", OURS, { reason: "capacity" }]));
  assert.deepEqual([...new Set(entries.map(({ kind }) => kind))].filter((kind) => /computer/.test(kind)).sort(), ["agentrun.computer.made", "agentrun.computer_note"]);
  assert.equal(JSON.stringify(requests[1].messages).split("Wake 1.").length - 1, 1);
  assert.equal((await served(run)).status, "completed");
});

test("a message sent while the turn waits for a computer is answered once, after it", { timeout: 120_000 }, async (t) => {
  const run = await sandboxRun(t, {}, { computerBackoffMs: 1_000 });
  run.docker.refuse = 1;
  const requests = [];
  await run.start("runner-b", scriptedOrigin([BASH, { say: "done" }, { say: "and that" }], requests));
  await until(async () => (await served(run)).computer_wait, "the turn waits");
  await run.server.command(RUN, { kind: "steer", body: { text: "And this?", message_id: "person-1" } });
  await run.settled("ended");
  const told = requests.map(({ messages }) => JSON.stringify(messages).split("And this?").length - 1);
  assert.equal(told[0], 0);
  assert.equal(told.at(-1), 1, JSON.stringify(told));
  assert.ok(requests.length <= 3, "no request but its turn's and the message's");
  assert.deepEqual((await run.server.commands(RUN, 0)).map(({ takenAt, refused }) => [takenAt !== null, refused]), [[true, null]]);
  assert.deepEqual([run.docker.refused, run.docker.made], [1, ["c1"]]);
});

/** What the read of a run that rests without a computer says it waits for. */
const RESTS = (why, message) => ({ kind: "stopped", broke_off: true, computer_unavailable: why, message });

/** A run on `script` whose first turn has ended, its next computers refused as `refusal` says, and a second message sent. */
async function workedBefore(t, script, refusal, computerBackoffMs = 5) {
  const run = await sandboxRun(t, {}, { computerBackoffMs });
  const requests = [];
  await run.start("runner-b", scriptedOrigin(script, requests));
  await run.settled("ended");
  Object.assign(run.docker, { refuse: 1_000, refusal });
  await run.server.runs.reopen(RUN, { kind: "steer", body: { text: "The second.", message_id: "person-2" } });
  return { run, requests };
}

for (const [what, refusal, why, asks] of [
  ["for capacity", undefined, { reason: "capacity" }, RUN_COMPUTER_REFUSED_RESUMES + 1],
  ["by its provider's rate limit", { code: "limit", message: "Too many requests", status: 429, rateLimited: true }, { reason: "rate_limited", provider: "docker", status: 429 }, RUN_COMPUTER_REFUSED_RESUMES + 1],
  ["for its key", { code: "denied", message: "bad key" }, { reason: "start_refused" }, 1],
  ["as one that is not attached", { code: "refused", message: "Laptop is not attached now: open its driver on that computer, which dials this server" }, { reason: "start_refused" }, 1],
]) test(`a run that has already worked rests where its next computer is refused ${what}, and its next message goes on in the same folder`, { timeout: 120_000 }, async (t) => {
  const { run, requests } = await workedBefore(t, [BASH, { say: "first" }, BASH, BASH, { say: "third" }], refusal);
  await run.settled("stopped");
  assert.equal(run.docker.asked.length - 1, asks);
  assert.equal(requests.length, 3, "one request of the second turn");
  const rests = await served(run);
  const { message } = rests.pending;
  assert.deepEqual([rests.status, rests.error ?? null, rests.pending], ["input_required", null, RESTS(why, message)]);
  assert.match(message, /^Docker could not start a sandbox computer: /);
  assert.doesNotMatch(JSON.stringify(rests), /Total memory|bad key|Too many requests/, "nothing of the provider's own words");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(run.docker.asked.length - 1, asks, "nothing asks for one while it rests");
  run.docker.refuse = 0;
  await run.server.runs.reopen(RUN, { kind: "steer", body: { text: "The third.", message_id: "person-3" } });
  await run.settled("ended");
  assert.deepEqual([(await served(run)).status, run.docker.made, run.docker.folders.at(-1)], ["completed", ["c1", "c2"], run.docker.folders[0]]);
  const told = JSON.stringify(requests.at(-1).messages);
  assert.deepEqual(["The second.", "The third."].map((text) => told.split(text).length - 1), [1, 1]);
});

test("a run that has already worked rests where files in its last computer are not saved yet, with nothing started beside it, and its next message goes on in the same folder", { timeout: 120_000 }, async (t) => {
  const run = await sandboxRun(t);
  run.docker.unsaved = true;
  const asked = [];
  await run.start("runner-b", scriptedOrigin([BASH, { say: "first" }, BASH, { say: "third" }], asked));
  await run.settled("ended");
  await run.server.runs.reopen(RUN, { kind: "steer", body: { text: "The second.", message_id: "person-2" } });
  const key = olderComputerKeyOf(RUN);
  const kept = await until(() => run.server.settings.get(key), "waiting for a save", 4000);
  await run.server.settings.put(key, { ...kept, since: kept.since - OLDER_WAIT_MS });
  await run.settled("stopped");
  const { status, pending } = await served(run);
  assert.deepEqual([status, pending], ["input_required", RESTS({ reason: "start_refused" }, pending.message)]);
  assert.equal(pending.message, "Files in the computer from before are not saved yet. The next message or wake tries again.");
  assert.deepEqual(run.docker.made, ["c1"], "nothing is started beside it");
  run.docker.unsaved = false;
  await run.server.runs.reopen(RUN, { kind: "steer", body: { text: "The third.", message_id: "person-3" } });
  await run.settled("ended");
  assert.deepEqual([run.docker.made, run.docker.folders[1]], [["c1", "c2"], run.docker.folders[0]]);
  for (const text of ["The second.", "The third."]) assert.equal(JSON.stringify(asked.at(-1).messages).split(text).length - 1, 1, text);
});

for (const [which, first, waits] of [["its first turn", [], false], ["a later turn", [BASH, { say: "before" }], false], ["its first turn", [], true]])
  test(`a run whose runner is lost while it learns from ${which}, its computer refused from then on, stays completed with its answer, and ${waits ? "a message that waits meanwhile is its next turn, once" : "its next message goes on"}`, { timeout: 120_000 }, async (t) => {
    const run = await sandboxRun(t, {}, { computerBackoffMs: 5 });
    const learns = async (step) => void (await step.ask("What did you learn?", { origin: "reflect", deadlineMs: 60_000 }));
    const requests = [];
    const script = scriptedOrigin([...first, BASH, { say: "the answer" }, { say: "went on" }], requests);
    let cut;
    const fetch = async (url, init = {}) => {
      if (cut || !String(init.body).includes("What did you learn?")) return await script(url, init);
      return await new Promise((_resolve, reject) => {
        cut = () => reject(Object.assign(new Error("the server stopped"), { name: "AbortError" }));
        init.signal?.addEventListener("abort", cut, { once: true });
      });
    };
    if (first.length === 0) run.hooks.endOfRun = learns;
    const runner = await run.start("runner-a", fetch);
    if (first.length > 0) {
      await run.settled("ended", "runner-a");
      run.hooks.endOfRun = learns;
      await run.server.runs.reopen(RUN, { kind: "steer", body: { text: "The second.", message_id: "person-2" } });
    }
    await until(() => cut, "it learns");
    const answered = await served(run);
    assert.equal(answered.status, "completed");
    run.docker.refuse = 1_000;
    const closing = runner.close();
    cut();
    await closing;
    assert.equal((await run.server.runs.get(RUN)).state, "running", "its learning is left for the next claim");
    const goOn = { kind: "steer", body: { text: "Go on.", message_id: "person-3" } };
    if (waits) {
      run.docker.refuse = RUN_COMPUTER_REFUSED_RESUMES + 1;
      run.hooks.endOfRun = undefined;
      await run.server.command(RUN, goOn);
    }
    const [before, read] = [requests.length, new Set()];
    await run.start("runner-b", fetch);
    await until(async () => (read.add((await served(run)).status), run.released("runner-b").includes("ended") || run.released("runner-b").some((end) => end === "failed" || end === "stopped")), "the run's end is written");
    if (!waits) {
      const { state } = await run.server.runs.get(RUN);
      const after = await served(run);
      assert.deepEqual([state, [...read], after.ended_at, after.output, after.error ?? null], ["ended", ["completed"], answered.ended_at, answered.output, null]);
    }
    assert.equal(run.docker.refused, RUN_COMPUTER_REFUSED_RESUMES + 1);
    run.docker.refuse = 0;
    run.hooks.endOfRun = undefined;
    if (!waits) await run.server.runs.reopen(RUN, goOn);
    await until(async () => { const row = await run.server.runs.get(RUN); return row.state === "ended" && row.runner === null && run.released("runner-b").at(-1) === "ended" && (await run.server.commands(RUN, 0)).every(({ takenAt }) => takenAt !== null); }, "the next message is answered");
    assert.equal(requests.length - before, 1, "the message's request alone");
    assert.equal(JSON.stringify(requests.at(-1).messages).split("Go on.").length - 1, 1);
    const last = await served(run);
    assert.equal(last.status, "completed");
    assert.match(JSON.stringify(last), /went on/);
    const ends = (await journalEntries(run.server.readJournal(RUN), BACKGROUND_CONTEXT)).filter(({ kind }) => kind === "agentrun.end");
    assert.deepEqual(ends.map(({ data }) => data.state), Array(first.length > 0 ? 3 : 2).fill("ended"), "each turn ended once");
    assert.deepEqual((await run.server.commands(RUN, 0)).map(({ refused }) => refused).filter(Boolean), [], "no message is refused");
  });

test("a run that has already worked, stopped by a person while it waits for its computer, reads as a person's stop", { timeout: 120_000 }, async (t) => {
  const { run } = await workedBefore(t, [BASH, { say: "first" }, BASH], undefined, 60_000);
  await until(async () => run.docker.refused === 1 && (await run.server.runs.get(RUN)).runner === null, "it waits for its computer");
  await run.server.command(RUN, { kind: "stop", body: {} });
  await run.settled("stopped");
  assert.deepEqual((await served(run)).pending, { kind: "stopped" });
});

test("a run whose earlier turn had no computer fails where its first one is refused", { timeout: 120_000 }, async (t) => {
  const { run } = await workedBefore(t, [{ say: "first" }, BASH]);
  await run.settled("failed");
  assert.equal((await served(run)).error.code, "computer_unavailable");
});

/** A run that set a wake on itself and rests, its computer refused past the turn's tries. Its model says `script` from there. */
async function restingRun(t, script, maxCostUsd) {
  // The wake tool asks the runner that holds the run, which is no process of its own here: this one answers its call.
  withEnv(t, { AGENTRUN_RUN_WAKES: "1" });
  t.after(() => setHeld(undefined));
  const run = await sandboxRun(t, {}, { computerBackoffMs: 5 }, ["bash", "wake"], { maxCostUsd });
  run.docker.refuse = 1_000;
  const requests = [];
  const WAKE = { call: "wake", args: { action: "set", reason: "Look again.", in_s: 3_600 } };
  const origin = scriptedOrigin([WAKE, BASH, ...script], requests);
  await run.start("runner-b", (url, init) => {
    setHeld(requests.length === 0 ? { wakeCall: async () => ({ content: [{ type: "text", text: "Set." }] }) } : undefined);
    return origin(url, init);
  });
  await run.settled("stopped");
  assert.equal(requests.length, 2, "the wake's call and the computer's");
  const rests = await served(run);
  assert.deepEqual([rests.status, rests.pending], ["input_required", RESTS({ reason: "capacity" }, OURS)], JSON.stringify(rests.error));
  return { run, requests };
}

test("a run that wakes itself rests once its computer stays refused; its wakes in that outage ask no model, and the first with a computer goes on", { timeout: 120_000 }, async (t) => {
  const { run, requests } = await restingRun(t, [1, 2, 3, 4, 5, 6].map((n) => ({ say: `looked ${n}` })));
  for (let n = 1; n <= 5; n += 1) {
    const asked = run.docker.asked.length;
    await wake(run, n);
    await until(async () => run.docker.asked.length === asked + RUN_COMPUTER_REFUSED_RESUMES + 1 && (await run.server.runs.get(RUN)).state === "stopped", `wake ${n} was refused its computer and the run rests`);
  }
  assert.equal(requests.length, 2, "five wakes, and no request for one of them");
  // A person's message waits for the computer too. Told that it did not run, it doesn't start the tries again.
  const refusedOf = async () => (await run.server.commands(RUN, 0)).filter(({ kind }) => kind === "steer").map(({ body, refused }) => [body.message_id, refused]);
  await run.server.runs.reopen(RUN, { kind: "steer", body: { text: "And now?", message_id: "person-1" } });
  await run.settled("stopped");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal((await run.server.runs.get(RUN)).state, "stopped");
  assert.deepEqual(await refusedOf(), [...[1, 2, 3, 4, 5].map((n) => [`own-${n}`, TOLD_AT_NEXT_OPENING]), ["person-1", NEVER_DELIVERED]]);
  assert.deepEqual(refusedMessagesOf(await run.server.refusedMessages(RUN), (words) => words).map((one) => one.message_id), ["person-1"], "a wake that waits is no message to send again");
  assert.deepEqual(await firingOf(run, 1), ["skipped", TOLD_AT_NEXT_OPENING], "the wake's own row says that the run was not told");
  run.docker.refuse = 0;
  await wake(run, 6);
  await run.settled("ended");
  assert.equal((await served(run)).status, "completed");
  const told = JSON.stringify(requests.at(-1).messages);
  assert.deepEqual([...told.matchAll(/Wake (\d)\./g)].map(([, n]) => n), ["1", "2", "3", "4", "5", "6"], "each wake is told once, in order");
  assert.equal(requests.length, 8, "one request for each, as for any messages that wait");
  assert.doesNotMatch(told, /And now/, "a message that was refused is not told later");
  assert.deepEqual(await firingOf(run, 1), ["sent", null]);
});

for (const turnCost of [undefined, 2]) {
  test(`a kept wake loses its figure when a person opens the run ${turnCost === undefined ? "without a figure" : "with a new figure"}`, { timeout: 120_000 }, async (t) => {
    const { run, requests } = await restingRun(t, [{ say: "Looked." }, { say: "Done." }], 10);
    const store = run.server;
    await wake(run, 1, "own-1", 1);
    await run.settled("stopped");
    assert.deepEqual(await firingOf(run, 1), ["skipped", TOLD_AT_NEXT_OPENING]);
    const steers = async () => (await store.commands(RUN, 0)).filter((row) => row.kind === "steer");
    assert.equal((await steers())[0].body.max_turn_cost_usd, 1);
    run.docker.refuse = 0;
    const [beside] = await store.runners.live(60_000);
    await message(store, await momentOverStore(store, RUN), "And now?", { turnCost, beside });
    await run.settled("ended");
    const [kept, opener] = await steers();
    assert.equal("max_turn_cost_usd" in kept.body, false);
    assert.equal(opener.body.max_turn_cost_usd, turnCost);
    assert.deepEqual(await firingOf(run, 1), ["sent", null]);
    const told = JSON.stringify(requests.at(-1).messages);
    assert.equal(told.split("Wake 1.").length - 1, 1);
    assert.match(told, /And now\?/);
    const entries = await journalEntries(store.readJournal(RUN), BACKGROUND_CONTEXT);
    const figures = entries.filter((entry) => entry.kind === "agentrun.turn.figure");
    assert.deepEqual(figures.map(({ data }) => [data.command, data.usd]), turnCost === undefined ? [] : [[opener.id, turnCost]]);
  });
}

test("of a wake by the clock only the newest waits for the run's next opening, and one put to rest meanwhile is told no more", { timeout: 120_000 }, async (t) => {
  const { run, requests } = await restingRun(t, [{ say: "looked" }, { say: "looked again" }]);
  const refusedAgain = async (n, of) => {
    const asked = run.docker.asked.length;
    await wake(run, n, of);
    await until(async () => run.docker.asked.length === asked + RUN_COMPUTER_REFUSED_RESUMES + 1 && (await run.server.runs.get(RUN)).state === "stopped", `wake ${n} was refused its computer and the run rests`);
  };
  await refusedAgain(1, "own-beat");
  await refusedAgain(2, "own-beat");
  await refusedAgain(3);
  await run.server.triggers.update("own-3", { disabled: { at: new Date().toISOString(), reason: "run_ended" } });
  run.docker.refuse = 0;
  await wake(run, 4);
  await run.settled("ended");
  assert.deepEqual([...JSON.stringify(requests.at(-1).messages).matchAll(/Wake (\d)\./g)].map(([, n]) => n), ["2", "4"]);
  assert.deepEqual([await firingOf(run, 1, "own-beat"), await firingOf(run, 2, "own-beat"), await firingOf(run, 3)], [["skipped", NEVER_DELIVERED], ["sent", null], ["skipped", endedReason("stopped")]]);
});

/** The words of a run that waits for its last computer, and of its end once that one is still there after its time. */
const WAITS = "The computer from before has not ended yet. The run goes on as soon as it has.";
const STAYS = "The computer from before did not end, so no new one was started. Try again in a few minutes, and check your files then: what was written last may not have been saved.";
const { runTimeline } = await import("../dist/store-reads/journal.js");
const timesSaid = async (run, words) => JSON.stringify(await runTimeline(run.server, RUN, { origin: "https://run.test", serverSecrets: () => [] })).split(words).length - 1;
/** The time of each of the run's computers that a claim held, in ms: what the run is billed of it. */
const heldTime = async (run) => (await run.server.computerIntervals.forRun(RUN)).map((one) => [one.providerId, one.bookedMs]);
/** More tries of the delete than a refused start has. */
const TRIES = RUN_COMPUTER_REFUSED_RESUMES + 2;
/** A run whose last computer's delete gets no answer until `docker.stuck` says otherwise, taken up by runner-b. */
async function waiting(t, { provider = "archil", script = [BASH, BASH, { say: "done" }], asked = [], timing, claimed } = {}) {
  const run = await cutMidTurn(t, { provider, stuck: () => true });
  const before = run.docker.deletes.length;
  await run.start("runner-b", scriptedOrigin(script, asked), timing, claimed);
  return { ...run, tried: () => run.docker.deletes.length - before };
}

test("a run whose last computer does not end waits past a refused start's budget, says so once, and goes on in one new computer", { timeout: 120_000 }, async (t) => {
  const run = await waiting(t);
  await until(() => run.tried() >= 1, "the first try");
  const billed = await heldTime(run);
  assert.ok(billed.length === 1 && billed[0][1] > 0, JSON.stringify(billed));
  await until(() => run.tried() >= TRIES, "the tries");
  assert.deepEqual(run.docker.made, ["c1"], "nothing is started beside it");
  assert.deepEqual(await heldTime(run), billed, "none of the wait is the run's");
  const held = await run.server.runs.get(RUN);
  assert.equal(held.state, "running", JSON.stringify(held.summary));
  run.docker.stuck = () => false;
  await run.settled("ended");
  assert.deepEqual(run.docker.made, ["c1", "c2"]);
  assert.equal(await timesSaid(run, WAITS), 1);
  assert.equal(run.events.filter((event) => event.type === "error" && event.step === "computer refused").length, 0, "no refused start is counted");
});

test("a new computer refused after that wait still has the whole budget of a refused start, and then ends the run", { timeout: 120_000 }, async (t) => {
  const run = await waiting(t);
  await until(() => run.tried() >= TRIES, "the tries");
  run.docker.refuse = 1_000;
  run.docker.stuck = () => false;
  await run.settled("failed");
  assert.equal(run.docker.refused, RUN_COMPUTER_REFUSED_RESUMES + 1);
  assert.deepEqual(run.docker.made, ["c1"]);
});

test("a message sent while a run waits for its last computer is asked once", { timeout: 120_000 }, async (t) => {
  const asked = [];
  const run = await waiting(t, { asked, script: [BASH, BASH, { say: "done" }, { say: "read" }] });
  await until(() => run.tried() >= 2, "a try");
  await sendCommand(run.server, RUN, { kind: "steer", body: { text: "And the second file." } });
  await until(() => run.tried() >= TRIES, "the tries");
  run.docker.stuck = () => false;
  await run.settled("ended");
  const last = JSON.stringify(asked.at(-1));
  assert.equal(last.split("And the second file.").length - 1, 1);
});

for (const kind of ["stop", "cancel"])
  test(`a ${kind} ends a run that waits for its last computer at once, in its own words`, { timeout: 120_000 }, async (t) => {
    const run = await waiting(t);
    await until(() => run.tried() >= TRIES, "the tries");
    await sendCommand(run.server, RUN, { kind, body: {} });
    const row = await run.settled("stopped");
    assert.doesNotMatch(String(row.summary), /computer/i);
    assert.equal(await timesSaid(run, STAYS), 0);
    assert.deepEqual(run.docker.made, ["c1"]);
  });

for (const kind of ["stop", "cancel"])
  test(`a ${kind} sent in a pause between two tries does not wait for the pause to end`, { timeout: 120_000 }, async (t) => {
    const run = await waiting(t, { timing: { computerBackoffMs: 90_000 } });
    const paused = await until(async () => { const row = await run.server.runs.get(RUN); return run.released("runner-b").length === 1 && row.runner === null && row; }, "the pause");
    assert.equal(paused.state, "running");
    const sent = Date.now();
    await sendCommand(run.server, RUN, { kind, body: {} });
    await run.settled("stopped");
    assert.ok(Date.now() - sent < 30_000, "ended within the pause");
    assert.deepEqual(run.docker.made, ["c1"]);
  });

test("a caller whose start is not tried again fails as a refused start does, and keeps no wait", { timeout: 120_000 }, async (t) => {
  const run = await waiting(t, { claimed: { waitsForOlder: false } });
  await run.settled("failed");
  assert.equal(await timesSaid(run, WAITS), 0);
  assert.equal(await run.server.settings.get(olderComputerKeyOf(RUN)), undefined);
  assert.deepEqual(run.docker.made, ["c1"]);
});

test("a run whose last computer is still there after the wait ends, and nothing was started beside it", { timeout: 120_000 }, async (t) => {
  const run = await waiting(t, { script: [BASH, BASH, { say: "done" }] });
  const key = olderComputerKeyOf(RUN);
  const kept = await until(() => run.server.settings.get(key), "the wait is kept");
  // Every later try, by whichever claim, goes on counting from the first.
  await until(() => run.tried() >= TRIES, "the tries");
  assert.deepEqual(await run.server.settings.get(key), kept);
  await run.server.settings.put(key, { ...kept, since: kept.since - OLDER_WAIT_MS });
  await run.settled("failed");
  const served = await viewOverStore(run.server, RUN, { origin: "https://run.test", serverSecrets: () => [] });
  assert.deepEqual(served.error, { code: "computer_unavailable", message: STAYS, retryable: true, details: { reason: "unreached" } });
  assert.deepEqual(run.docker.made, ["c1"], "nothing is started beside it");
});

test("a run that wakes itself rests once its last computer is still there after the wait, and its next wake goes on in one new computer", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENTRUN_RUN_WAKES: "1" });
  t.after(() => setHeld(undefined));
  const run = await sandboxRun(t, {}, {}, ["bash", "wake"], { provider: "archil", stuck: () => true });
  const requests = [];
  const WAKE = { call: "wake", args: { action: "set", reason: "Look again.", in_s: 3_600 } };
  const origin = scriptedOrigin([WAKE, BASH, { say: "looked" }, { say: "looked again" }], requests);
  await run.start("runner-b", (url, init) => {
    setHeld(requests.length === 0 ? { wakeCall: async () => ({ content: [{ type: "text", text: "Set." }] }) } : undefined);
    return origin(url, init);
  });
  await run.settled("ended");
  const [sent, key] = [requests.length, olderComputerKeyOf(RUN)];
  await wake(run, 1);
  const kept = await until(() => run.server.settings.get(key), "the wait is kept");
  await run.server.settings.put(key, { ...kept, since: kept.since - OLDER_WAIT_MS });
  await run.settled("stopped");
  const rests = await served(run);
  assert.deepEqual([rests.status, rests.pending], ["input_required", RESTS({ reason: "unreached" }, STAYS)], JSON.stringify(rests.error));
  assert.deepEqual([run.docker.made, requests.length], [["c1"], sent], "nothing is started beside it, and no model is asked");
  run.docker.stuck = () => false;
  await wake(run, 2);
  await run.settled("ended");
  assert.equal((await served(run)).status, "completed");
  assert.equal(JSON.stringify(requests.at(-1).messages).split("Wake 2.").length - 1, 1, "the wake is told once");
});

test("a turn that waited and got its computer waits anew for that one, with the whole time", { timeout: 120_000 }, async (t) => {
  const run = await cutMidTurn(t, { provider: "archil", stuck: () => true });
  const key = olderComputerKeyOf(RUN);
  const cuts = [];
  const second = await run.start("runner-b", (_url, init = {}) => new Promise((_resolve, reject) => {
    const cut = () => reject(Object.assign(new Error("the server stopped"), { name: "AbortError" }));
    cuts.push(cut);
    init.signal?.addEventListener("abort", cut, { once: true });
  }));
  await until(() => run.server.settings.get(key), "the first wait");
  run.docker.stuck = () => false;
  await until(() => cuts.length, "a request on the second computer");
  assert.deepEqual(run.docker.made, ["c1", "c2"]);
  run.docker.stuck = () => true;
  const stopping = second.close();
  for (const cut of cuts) cut();
  await stopping;
  // Long after: a wait still kept would be over.
  const kept = await run.server.settings.get(key);
  if (kept) await run.server.settings.put(key, { ...kept, since: kept.since - OLDER_WAIT_MS });
  const before = run.docker.deletes.length;
  await run.start("runner-c", scriptedOrigin([BASH, BASH, { say: "done" }]));
  await until(() => run.docker.deletes.length >= before + TRIES, "the tries", 15_000);
  assert.equal((await run.server.runs.get(RUN)).state, "running");
  run.docker.stuck = () => false;
  await until(async () => (await run.server.runs.get(RUN)).state === "ended", "the run ends");
  assert.deepEqual(run.docker.made, ["c1", "c2", "c3"]);
  assert.equal(await timesSaid(run, WAITS), 2);
});

test("a provider whose computers are not waited for has a refused start's budget", { timeout: 120_000 }, async (t) => {
  const run = await waiting(t, { provider: "docker" });
  await run.settled("failed");
  assert.equal(run.tried(), RUN_COMPUTER_REFUSED_RESUMES + 1);
  assert.equal(await timesSaid(run, WAITS), 0);
});

test("a turn waits ten minutes in all, its pauses grow, and the next turn's wait is its own", async () => {
  const rows = new Map();
  const settings = { get: async (key) => rows.get(key), put: async (key, value) => void rows.set(key, value) };
  const at = (after, turn = 1) => ({ runId: RUN, turn, now: 1_000_000 + after });
  assert.equal((await olderWait(settings, at(0))).first, true);
  const pauses = [];
  for (const after of [0, 120_000, 540_000, 600_000]) pauses.push(await olderPause(settings, at(after), 30_000));
  assert.deepEqual(pauses, [30_000, 60_000, 60_000, 0]);
  assert.match((await olderWait(settings, at(599_999))).words, /has not ended yet/);
  assert.match((await olderWait(settings, at(600_000))).words, /did not end/);
  assert.equal((await olderWait(settings, at(600_000, 2))).first, true);
  const left = [{ ref: { id: "c1", name: "c1" }, code: "vendor" }];
  assert.equal(waitsFor(left, "archil"), true);
  assert.equal(waitsFor([...left, { ...left[0], code: "refused" }], "archil"), false, "a delete refused for good is not waited for");
});

test("a message to a run at rest waits for its last computer too, and is answered in one new computer", { timeout: 120_000 }, async (t) => {
  const run = await waiting(t, { script: [BASH, BASH, { say: "done" }, BASH, { say: "again" }] });
  await until(() => run.tried() >= 1, "a try");
  // Its next computer is made, and does not end with the turn.
  run.docker.stuck = () => run.docker.made.length > 1;
  await run.settled("ended");
  const before = run.docker.deletes.length;
  await run.server.runs.reopen(RUN, { kind: "steer", body: { text: "Once more." } });
  await until(() => run.docker.deletes.length >= before + TRIES, "the tries");
  assert.deepEqual(run.docker.made, ["c1", "c2"], "nothing is started beside it");
  run.docker.stuck = () => false;
  await until(async () => run.docker.made.length === 3 && (await run.server.runs.get(RUN)).state === "ended", "the second turn's end");
  assert.deepEqual(run.docker.made, ["c1", "c2", "c3"]);
});

test("an unsaved computer waits across claims on any provider, then delivers the message once", { timeout: 120_000 }, async t => {
  const run = await sandboxRun(t, {}, { computerBackoffMs: 80 });
  const requests = [];
  run.docker.unsaved = true;
  await run.start("runner-b", scriptedOrigin([BASH, { say: "first" }, BASH, { say: "second" }], requests));
  await run.settled("ended");
  const before = requests.length;
  await run.server.runs.reopen(RUN, { kind: "steer", body: { text: "The second.", message_id: "person-2" } });
  await until(() => run.docker.deletes.length >= TRIES, "waiting for the save", 6000);
  const wait = await until(async () => (await served(run)).computer_wait, "wait on read", 3000);
  assert.equal(wait.reason, "unsaved");
  assert.ok(Date.parse(wait.since) < Date.parse(wait.next_try_at));
  assert.deepEqual([requests.length, run.docker.made], [before, ["c1"]]);
  assert.equal(run.events.filter(e => e.step === "computer refused").length, 0);
  assert.equal(await run.server.settings.get("folder_unsaved:" + RUN), true);
  const interval = (await run.server.computerIntervals.forRun(RUN))[0];
  assert.ok(interval.endedAt && interval.endedAt <= Date.parse(wait.since));
  run.docker.saves = true;
  run.docker.unsaved = false;
  await run.settled("ended");
  const notes = (await journalEntries(run.server.readJournal(RUN), BACKGROUND_CONTEXT)).filter(e => e.kind.startsWith("agentrun.folder_sync_"));
  assert.deepEqual(notes.map(e => [e.kind, e.data.computer]), [["agentrun.folder_sync_failed", "c1"], ["agentrun.folder_sync_landed", "c1"]]);
  assert.equal((await run.server.computerIntervals.forRun(RUN))[0].endedAt, interval.endedAt);
  assert.deepEqual(run.docker.made, ["c1", "c2"]);
  assert.equal(JSON.stringify(requests.at(-1).messages).split("The second.").length - 1, 1);
});

for (const over of [false, true]) test(`a wake waits for an unsaved computer ${over ? "until the run rests for a person" : "that ends by itself"}`, { timeout: 120_000 }, async t => {
  withEnv(t, { AGENTRUN_RUN_WAKES: "1" });
  const run = await sandboxRun(t, {}, { computerBackoffMs: 100 });
  const asked = [];
  run.docker.unsaved = true;
  await run.start("runner-b", scriptedOrigin([BASH, { say: "ready" }, BASH, { say: "resumed" }], asked));
  await run.settled("ended");
  const before = asked.length;
  await wake(run, 1);
  const key = olderComputerKeyOf(RUN);
  const wait = await until(() => run.server.settings.get(key), "wake waits");
  assert.equal((await until(async () => (await served(run)).computer_wait, "read the wait")).reason, "unsaved");
  assert.deepEqual([run.docker.made, asked.length], [["c1"], before]);
  if (over) {
    await run.server.settings.put(key, { ...wait, since: wait.since - OLDER_WAIT_MS });
    await run.settled("stopped");
    const view = await served(run);
    assert.equal(view.status, "input_required");
    assert.equal(view.pending.kind, "stopped");
    assert.equal(view.pending.computer_unavailable.reason, "start_refused");
    assert.deepEqual(await firingOf(run, 1), ["skipped", TOLD_AT_NEXT_OPENING]);
  }
  run.docker.held.clear();
  run.docker.unsaved = false;
  if (over) await wake(run, 2);
  await run.settled("ended");
  const told = JSON.stringify(asked.at(-1).messages);
  assert.equal(told.split("Wake 1.").length - 1, 1);
  assert.deepEqual(await firingOf(run, 1), ["sent", null]);
  if (over) assert.equal(told.split("Wake 2.").length - 1, 1);
  assert.equal((await served(run)).folder_sync_failed.reason, "failed");
});

const waitingOnSave = async (t, more = [], backoff = 100, maxCostUsd) => {
  const run = await sandboxRun(t, {}, { computerBackoffMs: backoff }, ["bash"], { maxCostUsd });
  const requests = [];
  run.docker.unsaved = true;
  await run.start("runner-b", scriptedOrigin([BASH, { say: "ready" }, ...more], requests));
  await run.settled("ended");
  return { run, requests, before: requests.length };
};

for (const kind of ["stop", "cancel"]) test(`a ${kind} while a message waits on a save releases the turn with no new usage`, { timeout: 120_000 }, async t => {
  const { run, requests, before } = await waitingOnSave(t, [], 60_000);
  const held = await heldTime(run);
  const { runUsageOverStore } = await import("../dist/run-usage.js");
  const compute = async () => (await runUsageOverStore(run.server, RUN)).lines.filter(line => line.meter === "compute_time");
  const first = await compute();
  assert.ok(first.length && first.every(line => line.open_computers === 0));
  await run.server.runs.reopen(RUN, { kind: "steer", body: { text: "Wait for it.", message_id: "later" } });
  await until(async () => (await served(run)).computer_wait, "a pause between saves");
  assert.deepEqual(await heldTime(run), held);
  await sendCommand(run.server, RUN, { kind, body: {} });
  await run.settled("stopped");
  const waiting = (await run.server.commands(RUN, 0)).find(c => c.kind === "steer");
  assert.ok(waiting.refused && waiting.takenAt);
  assert.deepEqual([run.docker.made, requests.length, await heldTime(run), await compute()], [["c1"], before, held, first]);
  assert.equal((await served(run)).computer_wait, undefined);
});

test("a second run of the same agent works while the first waits, then the deadline frees the first", { timeout: 120_000 }, async t => {
  const { run, requests, before } = await waitingOnSave(t, [BASH, { say: "other" }, BASH, { say: "resumed" }]);
  const [initial] = await run.server.computerIntervals.forRun(RUN);
  await run.server.runs.reopen(RUN, { kind: "steer", body: { text: "After the deadline." } });
  await until(async () => (await served(run)).computer_wait, "the first run waits");
  await run.server.runs.create({ id: "run-2", agentId: "agent-1", revisionId: "rev-1" }, { body: run.launch });
  await until(async () => (await run.server.runs.get("run-2")).state === "ended", "the other run ends", 12_000);
  assert.deepEqual([run.docker.made, requests.length], [["c1", "c2"], before + 2]);
  run.docker.expired = true;
  await run.settled("ended");
  assert.deepEqual(run.docker.made, ["c1", "c2", "c3"]);
  assert.equal(JSON.stringify(requests.at(-1).messages).split("After the deadline.").length - 1, 1);
  assert.deepEqual((await run.server.computerIntervals.forRun(RUN))[0], initial);
  assert.equal((await served(run)).folder_sync_failed.reason, "failed");
  assert.equal(run.log.filter(line => line.includes("unsaved_computer_ended")).length, 1);
});

test("the team's news resumes once after a save", { timeout: 120_000 }, async t => {
  const { teamWakeId } = await import("../dist/team-workers.js");
  const { run, requests, before } = await waitingOnSave(t, [{ say: "read" }]);
  const id = teamWakeId(RUN), key = "worker-finished", at = Date.now();
  await run.server.triggers.create({ id, agentId: "agent-1", name: id, enabled: true, source: { kind: "schedule", at: new Date(at).toISOString() }, target: wakeTarget(RUN, { by: "run", reason: "Team news." }), nextAt: at, catchupWindowS: 3_600 });
  await run.server.triggers.record(id, [{ key, by: "schedule", nominalAt: at, status: "due", attrs: { workers: ["worker-1"] } }]);
  const body = { text: "Run worker-1 ended.", message_id: key, origin: { kind: "trigger", trigger_id: id, source: "schedule", owner: false } };
  await run.server.runs.reopen(RUN, { kind: "steer", body }, { firing: { triggerId: id, key, completedOnly: true } });
  await until(async () => (await served(run)).computer_wait, "the news waits", 6000);
  assert.equal(requests.length, before);
  run.docker.saves = true;
  run.docker.unsaved = false;
  await run.settled("ended");
  assert.equal((await run.server.triggers.firing(id, key)).status, "sent");
  assert.equal(JSON.stringify(requests.at(-1).messages).split(body.text).length - 1, 1);
  assert.equal(requests.length, before + 1);
});

test("a raise stays with the waiting message and is taken once after the save", { timeout: 120_000 }, async t => {
  const { run, requests, before } = await waitingOnSave(t, [{ say: "done" }], 100, 5);
  await run.server.runs.reopen(RUN, { kind: "steer", body: { text: "Go on." } });
  await until(async () => (await served(run)).computer_wait, "a turn waiting on a save");
  await sendCommand(run.server, RUN, { kind: "raise", body: { capUsd: 100 } });
  const raises = async () => (await run.server.commands(RUN, 0)).filter(c => c.kind === "raise");
  await until(() => run.docker.deletes.length >= TRIES, "tries after the raise");
  assert.equal(requests.length, before);
  assert.equal((await raises())[0].takenAt, null);
  run.docker.saves = true;
  run.docker.unsaved = false;
  await run.settled("ended");
  assert.deepEqual((await raises()).map(c => [c.takenAt !== null, c.refused]), [[true, null]]);
  assert.equal(requests.length, before + 1);
});

async function restAfterWait(run) {
  const key = olderComputerKeyOf(RUN);
  const wait = await until(async () => (await served(run)).computer_wait, "the unsaved wait", 10_000);
  assert.equal(wait.reason, "unsaved");
  const row = await run.server.settings.get(key);
  await run.server.settings.put(key, { ...row, since: row.since - OLDER_WAIT_MS });
  await run.settled("stopped");
  assert.equal((await served(run)).pending.computer_unavailable.reason, "start_refused");
}

for (const approval of [true, false]) test(`a person's ${approval ? "approval" : "answer"} waits through a rest for unsaved files`, { timeout: 120_000 }, async t => {
  const run = await sandboxRun(t, {}, { computerBackoffMs: 200 }, ["read", approval ? "bash" : "ask_person"],
    approval ? { toolSettings: { bash: { permission: "ask" } } } : {});
  const { server, docker } = run;
  const capabilities = docker.provider.capabilities;
  docker.provider.capabilities = () => ({ ...capabilities(), parks: "pause" });
  docker.unsaved = true;
  const requests = [];
  const ask = approval ? BASH : { call: "ask_person", args: { question: "Which color?" } };
  await run.start("runner-b", scriptedOrigin([{ call: "read", args: { path: "notes.md" } }, ask, { say: "Done." }, { say: "Finished." }], requests));
  await run.settled("parked");
  assert.equal(await server.settings.get("folder_unsaved:" + RUN), true);
  const moment = await momentOverStore(server, RUN);
  if (approval) {
    assert.equal(moment.approvalIds.size, 1);
    await approve(server, moment, [...moment.approvalIds][0], "allow");
  } else await message(server, moment, "Violet.");
  await restAfterWait(run);
  assert.deepEqual([docker.made, docker.starts, requests.length], [["c1"], [], 2]);
  docker.unsaved = false;
  docker.saves = true;
  const before = run.released("runner-b").length;
  await message(server, await momentOverStore(server, RUN), "Continue now.");
  await run.settled("ended");
  const entries = await journalEntries(server.readJournal(RUN), BACKGROUND_CONTEXT);
  const parked = run.released("runner-b").slice(before).includes("parked");
  if (approval) assert.equal(parked, false);
  if (parked && docker.made.length === 3) assert.deepEqual(docker.made, ["c1", "c2", "c3"]);
  else assert.deepEqual(docker.made, ["c1", "c2"]);
  assert.equal(docker.held.size, 0);
  const commands = await server.commands(RUN, 0);
  const messages = commands.filter(c => c.kind === "steer");
  assert.deepEqual(messages.map(c => [c.body.text, c.takenAt !== null, c.refused]),
    (approval ? ["Continue now."] : ["Violet.", "Continue now."]).map(text => [text, true, null]));
  for (let i = 1; i < requests.length; i++) assert.notDeepEqual(requests[i].messages, requests[i - 1].messages);
  const told = JSON.stringify(requests.at(-1).messages);
  assert.equal(told.split("Continue now.").length - 1, 1);
  const blocks = requests.at(-1).messages.flatMap(m => m.content);
  const calls = blocks.filter(b => b.type === "tool_use" && b.name === ask.call);
  assert.equal(calls.length, 1);
  if (approval) {
    // The withdrawn call may be reported in a request of its own before the message.
    assert.ok(requests.length === 3 || requests.length === 4);
    for (const request of requests.slice(0, -1)) assert.ok(!JSON.stringify(request.messages).includes("Continue now."));
    const id = calls[0].id;
    assert.deepEqual(entries.filter(e => e.kind === "agentrun.ask").map(e => e.data.callId), [id]);
    assert.deepEqual(entries.filter(e => e.kind === "agentrun.answer").map(e => [e.data.callId, e.data.decision]), [[id, "withdrawn"]]);
    assert.deepEqual(blocks.filter(b => b.type === "tool_result" && b.tool_use_id === id).map(b => [b.is_error, b.content]),
      [[true, "Not run: the run was stopped while it waited"]]);
    assert.deepEqual(docker.starts, []);
    const approvals = commands.filter(c => c.kind === "approve");
    assert.equal(approvals.length, 1);
    assert.ok(approvals[0].refused && approvals[0].takenAt);
  } else {
    assert.equal(requests.length, 4);
    assert.equal(told.split("Violet.").length - 1, 1);
  }
});

test("a stop at the unsaved rest withdraws the message held for the next opening", { timeout: 120_000 }, async t => {
  const { run, requests } = await waitingOnSave(t, [{ say: "Done." }], 200);
  const store = run.server;
  await message(store, await momentOverStore(store, RUN), "Withdraw this.");
  await restAfterWait(run);
  const held = async () => (await store.commands(RUN, 0)).find(c => c.kind === "steer");
  assert.equal((await held()).refused, TOLD_AT_NEXT_OPENING);
  assert.equal((await stop(store, await momentOverStore(store, RUN))).stopped, true);
  run.docker.unsaved = false;
  run.docker.held.clear();
  await message(store, await momentOverStore(store, RUN), "Only this.");
  await run.settled("ended");
  const told = JSON.stringify(requests.at(-1).messages);
  assert.equal(told.split("Only this.").length - 1, 1);
  assert.doesNotMatch(told, /Withdraw this/);
  assert.equal((await held()).refused, WITHDRAWN_BY_STOP);
});
