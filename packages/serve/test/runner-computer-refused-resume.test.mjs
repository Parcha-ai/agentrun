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
import { readBackOf } from "@parcha/agentrun-computer";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { RUN_COMPUTER_REFUSED_RESUMES } = await import("../dist/runner/run-death.js");
const { claimComputer } = await import("../dist/workspace/index.js");
const { viewOverStore } = await import("../dist/store-view.js");
const { sendCommand } = await import("../dist/runner/commands.js");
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
  const docker = { held, made, asked: [], refuse: 0, refused: 0, deletes: [], stuck: () => false };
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
      if (docker.refused < docker.refuse) {
        docker.refused += 1;
        return { ok: false, error: { code: "limit", message: VENDOR } };
      }
      const ref = { id: `c${made.length + 1}`, name: `c${made.length + 1}` };
      made.push(ref.id);
      const computer = fakeComputer(spec.mount.path);
      computer.overrides["process.start"] = () => ({ id: "p1", pid: 42 });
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
    async release(ref) {
      docker.deletes.push(Date.now());
      if (docker.stuck()) return { ok: false, error: { code: "vendor", vendor: "fake", message: "Sandbox request timed out" } };
      held.delete(ref.id);
      return { ok: true, value: undefined };
    },
  };
  return docker;
}

/** A sandbox run whose first claim, on runner-a, made its sandbox at a bash and was stopped cleanly mid-request: the run
 *  left running with its turn cut, for the next claim to resume. */
async function cutMidTurn(t, { provider = "docker", stuck } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runner-computer-refused-resume-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const stores = [server];
  const runners = [];
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    for (const store of stores.reverse()) await store.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Box" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", computer: { kind: "sandbox", provider }, tools: ["bash"] } });
  const launch = { input: { content: "Work." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } };
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: launch });
  await server.flush?.();
  const docker = sandboxes();
  if (stuck) docker.stuck = stuck;
  // Archil's computers with Docker's own setup (no key, image or disk to have): the kind is what a run's wait reads.
  const docked = KINDS.PROVIDERS.find((one) => one.id === "docker");
  const kinds = provider === "docker" ? KINDS : { ...KINDS, PROVIDERS: KINDS.PROVIDERS.map((one) => (one.id === provider ? { ...docked, id: provider } : one)) };
  const computerDeps = { kinds, ...(provider === "docker" ? {} : { keyTable: { keys: { [provider]: [] }, labels: {} } }), providers: { [provider]: () => docker.provider }, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }), check: { readBackOf }, log: () => {} };
  const events = [];
  const start = async (name, fetch, timing = {}, claimed = {}) => {
    const store = await openSqliteStore({ dataDir: dir, role: "runner" });
    stores.push(store);
    const route = { model: "claude-sonnet-5.5", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch };
    const deps = { env: {}, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim: (of, over, given) => claimComputer(of, over, { ...given, ...claimed }), computerDeps };
    const onEvent = (event) => events.push({ ...event, runner: name });
    const runner = startRunner({ store, name, ...TIMING, ...timing, onEvent, createLoop: createAdapterLoop((claim, run) => adapterRunSpecFromLaunch(launch, run, deps, claim)) });
    runners.push(runner);
    return runner;
  };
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
  const released = (runner) => events.filter((event) => event.type === "released" && event.runner === runner).map((event) => event.end);
  const settled = (state) =>
    until(async () => {
      const row = await server.runs.get(RUN);
      return row.state === state && row.runner === null && released("runner-b").at(-1) === state && row;
    }, `the run is released ${state}`);
  return { server, docker, start, events, released, settled };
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
