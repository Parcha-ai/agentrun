// A run whose dialing computer can't start, since the server serves it another daemon than its runner's (a create refused
// daemon_mismatch). Its runner hands it back once, the turn cut as a
// drain cuts it; a runner of the same daemon leaves it for its wait, and one of another takes it at once and goes on. The
// call a loss cut is never run again, and a stop ends the run whenever it comes. Through the runner, its store and the
// spec builder pi really uses (adapter-run-spec.ts); the sandbox is a stand-in for a provider's, and the model a script.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { NEW_RUNNER_PREFIX, NEW_RUNNER_WAIT_MS } = await import("../dist/store/new-runner-wait.js");
const { viewOverStore } = await import("../dist/store-view.js");
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");

const RUN = "run-1";
const SEAL_KEY = Buffer.alloc(32, 7);
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30, interruptBackoffMs: 20 };
after(closeOpenSessions);

const HELLO = { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] };
const GONE = (id) => ({ ok: false, error: { code: "gone", message: `the connection to ${id} ended` } });

const until = async (done, what, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

/**
 * Docker's stand-in: each sandbox made over the run's folder it binds. `docker.lose(one, method)` says whether a call
 * loses the sandbox it goes to: the provider deletes it then (as a vendor's own API can), and that call and every later
 * one on its connection answer gone (or `docker.lostAnswer`, a hosted provider's confirmed deletion).
 * Each process.start is kept in `docker.starts` as [sandbox id, argv]. `docker.attachAnswer`, when set, is what the provider's read of a machine answers
 * (a failing read, a 5xx); else a held one is found and a deleted one is not_found. Each create's request id is kept.
 * `docker.createAnswer(made)`, when it answers, is what a create answers with `made` sandboxes made so far: a refusal.
 */
function sandboxes() {
  const held = new Map();
  const made = [];
  const requests = [];
  const released = [];
  const starts = [];
  const docker = { held, made, requests, released, starts, lose: () => false, attachAnswer: undefined, lostAnswer: GONE, createAnswer: undefined };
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
    async create(spec, context) {
      requests.push(context.requestId);
      const refused = docker.createAnswer?.(made.length);
      if (refused) return refused;
      const ref = { id: `c${made.length + 1}`, name: `c${made.length + 1}` };
      made.push(ref.id);
      held.set(ref.id, { ref, labels: spec.labels, computer: fakeComputer(spec.mount.path), alive: true });
      return { ok: true, value: ref };
    },
    async connect(ref) {
      const one = held.get(ref.id);
      const client = {
        async call(method, params, options) {
          if (!one.alive) return docker.lostAnswer(ref.id);
          if (method === "process.start") starts.push([ref.id, params.argv]);
          if (docker.lose(one, method)) {
            one.alive = false;
            held.delete(ref.id);
            return docker.lostAnswer(ref.id);
          }
          return one.computer.client.call(method, params, options);
        },
        close() {},
      };
      return { ok: true, value: { client, hello: HELLO, close: async () => {} } };
    },
    async attach(ref) {
      if (docker.attachAnswer) return docker.attachAnswer;
      const one = held.get(ref.id);
      if (!one) return { ok: false, error: { code: "not_found", message: `no fake computer has the id ${ref.id}` } };
      const read = await one.computer.readBack();
      return { ok: true, value: { ...ref, spec: { image: "i", user: "1000:1000", network: "none", ...(read.ok ? { mount: read.value } : {}) } } };
    },
    async release(ref) {
      released.push(ref.id);
      held.delete(ref.id);
      return { ok: true, value: undefined };
    },
  };
  return docker;
}

const file = (dir) => readdirSync(dir).find((name) => /\.(?:db|sqlite3?)$/.test(name));

async function opened(t, computer = { kind: "sandbox", provider: "docker" }, extra = {}, tools = ["read", "write"]) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runner-passes-run-on-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const stores = [server];
  const runners = [];
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    for (const store of stores.reverse()) await store.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Box" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", computer, tools } });
  const launch = { input: { content: "Work." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } };
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: launch });
  await server.flush?.();
  const docker = sandboxes();
  const computerDeps = { kinds: KINDS, providers: { docker: () => docker.provider }, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }), check: { readBackOf }, ...extra };
  const ends = [];
  const start = async (fetch, name = "runner-a") => {
    const store = await openSqliteStore({ dataDir: dir, role: "runner" });
    stores.push(store);
    const route = { model: "claude-sonnet-5.5", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch };
    const deps = { env: {}, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim: claimComputer, computerDeps };
    const onEvent = (event) => event.type === "released" && ends.push(event.end);
    runners.push(startRunner({ store, name, ...TIMING, onEvent, createLoop: createAdapterLoop((claim, run) => adapterRunSpecFromLaunch(launch, run, deps, claim)) }));
  };
  const settled = (states) => until(async () => {
    const now = await server.runs.get(RUN);
    return states.includes(now.state) && now.runner === null && states.includes(ends.at(-1)) && now;
  }, `the run is released ${states.join(" or ")}`);
  const summaries = async () => (await runTimeline(server, RUN, ctx)).map((row) => row.summary);
  const served = () => viewOverStore(server, RUN, { origin: "https://run.test", serverSecrets: () => [] });
  const passedOn = () => until(async () => {
    const now = await server.runs.get(RUN);
    return ends.at(-1) === "interrupted" && now.state === "running" && now.runner === null && now;
  }, "the run is passed on");
  // The runner writes from this process too, so a locked file is asked again later: waiting in place would hold its write open.
  const sql = (statement, ...values) => until(() => {
    const db = new DatabaseSync(join(dir, file(dir)));
    try { return db.prepare(statement).run(...values); }
    catch (error) { if (error.errcode !== 5) throw error; }
    finally { db.close(); }
  }, "the row is written");
  /** The runners so far are gone, and the one that comes next is of another daemon: the mark leaves out one not its own. */
  const another = async () => {
    for (const runner of runners.splice(0)) await runner.close();
    await server.settings.put(NEW_RUNNER_PREFIX + RUN, { ...(await server.settings.get(NEW_RUNNER_PREFIX + RUN)), besides: "0.0.1" });
  };
  return { server, docker, start, settled, summaries, served, passedOn, another, ends, sql };
}

const WRITE = { call: "write", args: { path: "notes.txt", content: "kept across sandboxes" } };
const READ = { call: "read", args: { path: "notes.txt" } };
/** The tool results the model was sent, in order: each one's text and whether it is an error. */
const toolResults = (requests) => {
  const last = requests.at(-1)?.messages ?? [];
  return last.flatMap((message) => (Array.isArray(message.content) ? message.content : [])).filter((block) => block.type === "tool_result").map((block) => ({
    error: block.is_error === true,
    text: (Array.isArray(block.content) ? block.content.map((part) => part.text ?? "").join("") : String(block.content ?? "")),
  }));
};

const MISMATCH = { ok: false, error: { code: "daemon_mismatch", message: "c2 did not dial: agentrun-dial exited 4: this runner and the server the daemon is fetched from must run the same release" } };
const BASH = (command) => ({ call: "bash", args: { command } });
const DOCKER = { kind: "sandbox", provider: "docker" };
const ran = (docker, word) => docker.starts.filter(([, argv]) => JSON.stringify(argv).includes(word)).length;

test("a sandbox lost mid-run whose new one is refused for its daemon: the run is passed on, a runner of the same daemon leaves it, one of another goes on, and no call runs twice", { timeout: 120_000 }, async (t) => {
  const run = await opened(t, DOCKER, {}, ["read", "write"]);
  run.docker.lose = (one, method) => one.ref.id === "c1" && method === "files.read";
  run.docker.createAnswer = (made) => (made === 1 ? MISMATCH : undefined);
  await run.start(scriptedOrigin([WRITE, READ, READ, { say: "done" }]));
  const row = await run.passedOn();
  assert.equal(row.backoffUntil > Date.now() + NEW_RUNNER_WAIT_MS / 2, true, "it waits");
  const asked = run.docker.requests.length;
  await run.start(scriptedOrigin([{ say: "never" }]), "runner-same");
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(run.docker.requests.length, asked, "no runner of the same daemon tries");
  assert.equal((await run.server.runs.get(RUN)).epoch, row.epoch);
  run.docker.createAnswer = undefined;
  const requests = [];
  await run.another();
  await run.start(scriptedOrigin([WRITE, READ, READ, READ, { say: "done" }], requests), "runner-b");
  await run.settled(["ended"]);
  assert.deepEqual(run.docker.made, ["c1", "c2"], "one new sandbox, on the next runner");
  const results = toolResults(requests);
  assert.deepEqual(results.map((one) => one.error).slice(0, 3), [false, true, true], `the write, the read the loss cut, the one the hand-back cut: ${JSON.stringify(results)}`);
  assert.match(results.at(-1).text, /kept across sandboxes/, "the folder is as it was");
  assert.equal((await run.served()).status, "completed");
  const paid = (await run.server.computerIntervals.forRun(RUN)).sort((a, b) => a.startedAt - b.startedAt);
  assert.deepEqual(paid.map((one) => one.providerId), ["c1", "c2"], "each computer's time once, and none for the refused start");
  assert.equal(paid.every((one) => one.endedAt !== null) && paid[0].endedAt <= paid[1].startedAt, true, JSON.stringify(paid));
});

test("a run's first sandbox refused for its daemon, at its first call: passed on, that call answers interrupted and never runs by itself, and the run goes on", { timeout: 120_000 }, async (t) => {
  const run = await opened(t, DOCKER, {}, ["bash"]);
  run.docker.createAnswer = () => MISMATCH;
  await run.start(scriptedOrigin([BASH("echo once"), { say: "done" }]));
  await run.passedOn();
  assert.equal(ran(run.docker, "echo once"), 0);
  run.docker.createAnswer = undefined;
  const requests = [];
  await run.another();
  await run.start(scriptedOrigin([BASH("echo once"), BASH("echo twice"), { say: "done" }], requests), "runner-b");
  const row = await run.settled(["ended"]);
  assert.equal(row.state, "ended");
  assert.equal(ran(run.docker, "echo once"), 0, "not run by the resume");
  assert.match(toolResults(requests)[0].text, /interrupted before it reported an outcome, and it is not run again by itself/);
  assert.equal(ran(run.docker, "echo twice"), 1);
  assert.deepEqual(run.docker.made, ["c1"]);
  assert.equal((await run.served()).error, null);
});

test("a computer started at the claim and refused for its daemon: the claim is passed on before the model is asked, and the next runner does the turn", { timeout: 120_000 }, async (t) => {
  const run = await opened(t, { kind: "desktop", provider: "docker" }, {}, ["read", "write"]);
  run.docker.createAnswer = () => MISMATCH;
  const before = [], after = [];
  await run.start(scriptedOrigin([{ say: "never" }], before));
  await run.passedOn();
  assert.equal(before.length, 0);
  run.docker.createAnswer = undefined;
  await run.another();
  await run.start(scriptedOrigin([{ say: "done" }], after), "runner-b");
  await run.settled(["ended"]);
  assert.equal(after.length, 1);
  assert.deepEqual(run.docker.made, ["c1"]);
});

test("a run no other runner took ends in the words of its computer's refused start, passed on once", { timeout: 120_000 }, async (t) => {
  const run = await opened(t, DOCKER, {}, ["bash"]);
  run.docker.createAnswer = () => MISMATCH;
  await run.start(scriptedOrigin([BASH("echo once"), BASH("echo twice"), { say: "done" }]));
  await run.passedOn();
  await run.sql("UPDATE runs SET backoff_until = ? WHERE id = ?", Date.now() - 1, RUN);
  await run.settled(["failed"]);
  assert.deepEqual(run.ends, ["interrupted", "failed"]);
  const { status, error } = await run.served();
  assert.equal(status, "failed");
  assert.equal(error.code, "computer_unavailable");
  assert.match(error.message, /release|version/, error.message);
  assert.equal(ran(run.docker, "echo"), 0);
});

test("a run that had a computer and no other runner took ends at the first refusal after its wait, not tried again", { timeout: 120_000 }, async (t) => {
  const run = await opened(t, DOCKER, {}, ["read", "write"]);
  run.docker.lose = (one, method) => one.ref.id === "c1" && method === "files.read";
  run.docker.createAnswer = (made) => (made === 1 ? MISMATCH : undefined);
  await run.start(scriptedOrigin([WRITE, READ, READ, { say: "done" }]));
  await run.passedOn();
  const asked = run.docker.requests.length;
  await run.sql("UPDATE runs SET backoff_until = ? WHERE id = ?", Date.now() - 1, RUN);
  await run.settled(["failed"]);
  assert.deepEqual(run.ends, ["interrupted", "failed"]);
  assert.equal(run.docker.requests.length, asked + 1, "one more create, at the claim after the wait");
  assert.equal((await run.served()).error.code, "computer_unavailable");
});

test("a stop during the wait ends the run at once, on any runner, with no computer started", { timeout: 120_000 }, async (t) => {
  const run = await opened(t, DOCKER, {}, ["bash"]);
  run.docker.createAnswer = () => MISMATCH;
  await run.start(scriptedOrigin([BASH("echo once"), { say: "done" }]));
  await run.passedOn();
  const asked = run.docker.requests.length;
  await run.server.command(RUN, { kind: "stop" });
  await run.settled(["stopped"]);
  assert.equal(run.docker.requests.length, asked);
});

test("a stop sent as the computer is refused ends the run, never passed on", { timeout: 120_000 }, async (t) => {
  const run = await opened(t, DOCKER, {}, ["bash"]);
  let sent;
  const create = run.docker.provider.create;
  run.docker.provider.create = async (...args) => {
    sent ??= run.server.command(RUN, { kind: "stop" });
    await sent;
    return (run.docker.createAnswer = () => MISMATCH) && create(...args);
  };
  await run.start(scriptedOrigin([BASH("echo once"), { say: "done" }]));
  await run.settled(["stopped"]);
  assert.deepEqual(run.ends, ["stopped"]);
  assert.equal(await run.server.settings.get(NEW_RUNNER_PREFIX + RUN), undefined);
});
