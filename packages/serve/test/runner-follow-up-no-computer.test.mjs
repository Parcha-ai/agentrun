// A follow-up message on an ended run starts a sandbox only when the follow-up's answer needs one:
// - A words-only follow-up starts no sandbox, and the model is asked even when the provider would refuse one.
// - A follow-up whose answer runs a command starts one sandbox at that command, and tells the model once that its
//   earlier sandbox is gone.
// - A follow-up's own turn cut mid-turn and resumed starts its sandbox at the claim, before asking the model.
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
const { claimComputer } = await import("../dist/workspace/index.js");
const { viewOverStore } = await import("../dist/store-view.js");

const RUN = "run-1";
const SEAL_KEY = Buffer.alloc(32, 7);
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30, interruptBackoffMs: 20, computerBackoffMs: 40 };
after(closeOpenSessions);

const BASH = { call: "bash", args: { command: "true" } };
const VENDOR = "Total memory limit exceeded. Maximum allowed: 10GiB.";

const until = async (done, what, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

function sandboxes() {
  const held = new Map();
  const made = [];
  const docker = { held, made, asked: [], refuse: 0, refused: 0 };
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
      return { ok: true, value: ref };
    },
    async connect(ref) {
      return { ok: true, value: { client: held.get(ref.id).computer.client, hello: { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] }, close: async () => {} } };
    },
    async attach(ref) {
      const read = await held.get(ref.id).computer.readBack();
      return { ok: true, value: { ...ref, spec: { image: "i", user: "1000:1000", network: "none", ...(read.ok ? { mount: read.value } : {}) } } };
    },
    async release(ref) {
      held.delete(ref.id);
      return { ok: true, value: undefined };
    },
  };
  return docker;
}

/** A sandbox run whose first turn ran a bash command and ended cleanly, leaving no sandbox alive. */
async function endedAfterCommand(t) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runner-follow-up-no-computer-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const stores = [server];
  const runners = [];
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    for (const store of stores.reverse()) await store.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Box" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", computer: { kind: "sandbox", provider: "docker" }, tools: ["bash"] } });
  const launch = { input: { content: "Work." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } };
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: launch });
  await server.flush?.();
  const docker = sandboxes();
  const computerDeps = { kinds: KINDS, providers: { docker: () => docker.provider }, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }), check: { readBackOf }, log: () => {} };
  const events = [];
  const start = async (name, fetch) => {
    const store = await openSqliteStore({ dataDir: dir, role: "runner" });
    stores.push(store);
    const route = { model: "claude-sonnet-5.5", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch };
    const deps = { env: {}, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim: claimComputer, computerDeps };
    const onEvent = (event) => events.push({ ...event, runner: name });
    const runner = startRunner({ store, name, ...TIMING, onEvent, createLoop: createAdapterLoop((claim, run) => adapterRunSpecFromLaunch(launch, run, deps, claim)) });
    runners.push(runner);
    return runner;
  };
  const released = (runner) => events.filter((event) => event.type === "released" && event.runner === runner).map((event) => event.end);
  const settled = (runner, expectedState, count = 1) =>
    until(async () => {
      const row = await server.runs.get(RUN);
      const ends = released(runner);
      if (row.runner !== null || ends.length < count) return false;
      const last = ends.at(-1);
      if (last === expectedState && row.state === expectedState) return row;
      if ((last === "ended" || last === "failed") && row.state === last) return row;
      return false;
    }, `the run is released ${expectedState} by ${runner}`);

  const first = await start("runner-a", scriptedOrigin([BASH, { say: "first answer" }]));
  await settled("runner-a", "ended");
  await first.close();
  assert.deepEqual(docker.made, ["c1"], "the first turn made its sandbox");
  assert.equal(docker.held.size, 0, "the first turn released its sandbox at end");
  return { server, docker, start, events, released, settled };
}

const textParts = (messages) =>
  (messages ?? []).flatMap((message) =>
    typeof message.content === "string"
      ? [message.content]
      : Array.isArray(message.content)
        ? message.content.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text)
        : [],
  );

test("a follow-up answered with words alone starts no sandbox and asks the model even when the provider would refuse one", { timeout: 120_000 }, async (t) => {
  const run = await endedAfterCommand(t);
  run.docker.refuse = 1_000;
  await run.server.runs.reopen(RUN, { kind: "steer", body: { text: "Summarize what you ran." } });
  const requests = [];
  await run.start("runner-b", scriptedOrigin([BASH, { say: "first answer" }, { say: "words only" }], requests));
  const row = await run.settled("runner-b", "ended");
  assert.equal(row.state, "ended");
  assert.equal(requests.length, 1, "the model was asked for the follow-up");
  assert.deepEqual(run.docker.made, ["c1"], "the follow-up started no sandbox");
  assert.equal(run.docker.asked.length, 1, "the provider was not asked to create a sandbox");
  assert.equal(run.docker.refused, 0);
  const served = await viewOverStore(run.server, RUN, { origin: "https://run.test", serverSecrets: () => [] });
  assert.equal(served.status, "completed", JSON.stringify(served.error));
  assert.equal(served.error ?? null, null);
});

test("a follow-up whose answer runs a command starts one sandbox at that command and tells the model once that its earlier sandbox is gone", { timeout: 120_000 }, async (t) => {
  const run = await endedAfterCommand(t);
  await run.server.runs.reopen(RUN, { kind: "steer", body: { text: "Run another check." } });
  const requests = [];
  const madeAtRequest = [];
  const origin = scriptedOrigin([BASH, { say: "first answer" }, BASH, { say: "checked" }], requests);
  await run.start("runner-b", async (url, init) => {
    madeAtRequest.push([...run.docker.made]);
    return origin(url, init);
  });
  const row = await run.settled("runner-b", "ended");
  assert.equal(row.state, "ended");
  assert.equal(requests.length, 2, "one request before the command and one after");
  assert.deepEqual(madeAtRequest[0], ["c1"], "no sandbox was started before the follow-up asked the model");
  assert.deepEqual(madeAtRequest[1], ["c1", "c2"], "one sandbox was started at the follow-up's command");
  assert.deepEqual(run.docker.made, ["c1", "c2"]);
  const notices = textParts(requests.at(-1).messages).filter((text) => text.includes("your computer was replaced. The earlier one is gone"));
  assert.equal(notices.length, 1, `expected the replaced-computer note once, saw ${notices.length}: ${JSON.stringify(notices)}`);
  const served = await viewOverStore(run.server, RUN, { origin: "https://run.test", serverSecrets: () => [] });
  assert.equal(served.status, "completed", JSON.stringify(served.error));
});

test("a follow-up's own turn cut mid-turn and resumed starts its sandbox at the claim", { timeout: 120_000 }, async (t) => {
  const run = await endedAfterCommand(t);
  await run.server.runs.reopen(RUN, { kind: "steer", body: { text: "Run a command and continue." } });

  let inFlight;
  const asked = new Promise((resolve) => (inFlight = resolve));
  const cuts = [];
  const opening = scriptedOrigin([BASH, { say: "first answer" }, BASH]);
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
  const followUp = await run.start("runner-b", hanging);
  await asked;
  assert.deepEqual(run.docker.made, ["c1", "c2"], "the follow-up's command made its sandbox");
  const stopping = followUp.close();
  for (const cut of cuts) cut();
  await stopping;
  assert.equal((await run.server.runs.get(RUN)).state, "running", "the cut follow-up turn is left running, for the next claim");

  const madeAtResumeRequest = [];
  const resumeOrigin = scriptedOrigin([BASH, { say: "first answer" }, BASH, { say: "resumed answer" }]);
  await run.start("runner-c", async (url, init) => {
    madeAtResumeRequest.push([...run.docker.made]);
    return resumeOrigin(url, init);
  });
  const row = await run.settled("runner-c", "ended");
  assert.equal(row.state, "ended");
  assert.equal(madeAtResumeRequest.length, 1);
  assert.deepEqual(madeAtResumeRequest[0], ["c1", "c2", "c3"], "the resumed claim started its sandbox at the claim, before asking the model");
  assert.deepEqual(run.docker.made, ["c1", "c2", "c3"]);
  const served = await viewOverStore(run.server, RUN, { origin: "https://run.test", serverSecrets: () => [] });
  assert.equal(served.status, "completed", JSON.stringify(served.error));
});
