// A run's sandbox its provider loses mid-run (a vendor's delete, a container gone): the call that finds it lost fails,
// and the next tool call starts a new one in its place under the same claim, the run's folder mounted in it again, said
// on the Timeline; the run goes on and completes. Past the claim's bound (two new ones) the next loss ends the run failed,
// served as computer_unavailable in the provider's words. A provider error that is not a loss (its read of the machine
// failing, a 5xx) starts nothing, and a desktop is never started again so. Through the runner, its store and the spec
// builder pi really uses (adapter-run-spec.ts); the sandbox is a loopback stand-in for Docker's over the run's folder
// (Mode 1's bind: the folder outside the computer survives it, as a Mode 2 folder on Archil does), and the model a script.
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
const { claimComputer, serverIdOf } = await import("../dist/workspace/index.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { viewOverStore } = await import("../dist/store-view.js");
const { callComputer } = await import("../dist/computer-channel.js");
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");

const RUN = "run-1";
const SEAL_KEY = Buffer.alloc(32, 7);
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30, interruptBackoffMs: 20 };
after(closeOpenSessions);

const HELLO = { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] };
/** What the model is told of the call a loss cut, after the file or folder the tool names first. */
const LOST_IN_CALL = /: The computer was lost while this call ran\. The call may have run in part, and it was not run again\. The next call gets a new computer\. Check what was done before you run it again\. Check your files\. What lay outside your folder or ran in the background is gone\.$/m;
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

async function opened(t, computer = { kind: "sandbox", provider: "docker" }, extra = {}, tools = ["read", "write"]) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runner-lost-sandbox-"));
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
  const start = async (fetch) => {
    const store = await openSqliteStore({ dataDir: dir, role: "runner" });
    stores.push(store);
    const route = { model: "claude-sonnet-5.5", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch };
    const deps = { env: {}, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim: (claim, store, deps) => {
      const { onSandboxLost } = deps;
      return claimComputer(claim, store, { ...deps, onSandboxLost: () => {
        docker.forwarded = typeof onSandboxLost === "function";
        onSandboxLost?.();
      } });
    }, computerDeps };
    const onEvent = (event) => event.type === "released" && ends.push(event.end);
    runners.push(startRunner({ store, name: "runner-a", ...TIMING, onEvent, createLoop: createAdapterLoop((claim, run) => adapterRunSpecFromLaunch(launch, run, deps, claim)) }));
  };
  const settled = (states) => until(async () => {
    const now = await server.runs.get(RUN);
    return states.includes(now.state) && now.runner === null && states.includes(ends.at(-1)) && now;
  }, `the run is released ${states.join(" or ")}`);
  const summaries = async () => (await runTimeline(server, RUN, ctx)).map((row) => row.summary);
  const served = () => viewOverStore(server, RUN, { origin: "https://run.test", serverSecrets: () => [] });
  // A claim's create request is its server's, its run's start and its run's, then its epoch (claimRequestId).
  const whose = async () => `${await serverIdOf(server)}:${(await server.runs.get(RUN)).startedAt}:${RUN}`;
  return { server, docker, start, settled, summaries, served, whose };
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

test("a sandbox its provider deletes mid-call: that call fails, the next starts a new one under the same claim, the folder's file still there, said on the Timeline, and the run completes", { timeout: 120_000 }, async (t) => {
  const run = await opened(t);
  // The first sandbox is deleted at its first read: the read in flight answers gone, and the provider no longer has it.
  run.docker.lose = (one, method) => one.ref.id === "c1" && method === "files.read";
  const requests = [];
  await run.start(scriptedOrigin([WRITE, READ, READ, { say: "done" }], requests));
  const row = await run.settled(["ended"]);
  assert.equal(row.state, "ended", "the run completes");
  assert.deepEqual(run.docker.made, ["c1", "c2"], "one new sandbox, made once");
  const whose = await run.whose();
  assert.deepEqual(run.docker.requests, [`${whose}#1`, `${whose}#1#lost-1`], "the new one's create is the claim's own request: a retry of it under this epoch finds it");
  const results = toolResults(requests);
  assert.deepEqual(results.map((one) => one.error), [false, true, false], "the write, the read the loss cut, the read on the new sandbox");
  assert.match(results[1].text, LOST_IN_CALL, "the cut read says it may have run");
  assert.doesNotMatch(results[1].text, /try again/i, "what may have run is never told to be tried again");
  assert.doesNotMatch(results[1].text, /the connection to c1 ended/, "the provider's own words are the runner log's");
  assert.match(results[2].text, /kept across sandboxes/, "the run's folder survived its sandbox: the new one mounts it");
  const said = await run.summaries();
  assert.deepEqual(said.filter((summary) => summary?.startsWith("Its computer was lost")), ["Its computer was lost; started a new one (c2)."], `the Timeline says it once: ${JSON.stringify(said)}`);
  assert.equal(said.filter((summary) => summary?.startsWith("Starting a sandbox")).length, 2, "each sandbox's start is said");
  assert.deepEqual(run.docker.released, ["c1", "c2"], "the lost one let go at once, the new one at the run's end");
  assert.equal(run.docker.held.size, 0);
  assert.equal((await run.served()).error, null);
});

test("a new sandbox its provider refuses for capacity: the call that needed it fails in the server's words, the vendor's words reach the server's log alone, and the next call starts it under the same request, so the run goes on and completes", { timeout: 120_000 }, async (t) => {
  const logged = [];
  const run = await opened(t, undefined, { log: (line) => logged.push(line) });
  const vendor = "Daytona's create failed: POST /api/sandbox: 400 {\"statusCode\":400,\"message\":\"Total memory limit exceeded. upgrade your organization's Tier by visiting https://app.daytona.io/dashboard/limits.\"}";
  run.docker.lose = (one, method) => one.ref.id === "c1" && method === "files.read";
  // The provider is at capacity through the model's third turn (the read that needs the new sandbox), then has room: a
  // squeeze that passes while the run goes on.
  const requests = [];
  run.docker.createAnswer = (made) => (made >= 1 && requests.length <= 3 ? { ok: false, error: { code: "limit", message: vendor } } : undefined);
  await run.start(scriptedOrigin([WRITE, READ, READ, READ, { say: "done" }], requests));
  const row = await run.settled(["ended"]);
  assert.equal(row.state, "ended", "a capacity refusal mid-run fails that call alone: the run goes on");
  const results = toolResults(requests);
  assert.deepEqual(results.map((one) => one.error), [false, true, true, false], "the read the loss cut, the read whose new sandbox was refused, the read on the new sandbox");
  assert.match(results[2].text, /the computer provider is at capacity; try again shortly or choose another computer/, results[2].text);
  assert.match(results[3].text, /kept across sandboxes/, "the next call started the new sandbox, which mounts the run's folder");
  const whose = await run.whose();
  assert.equal(run.docker.requests[0], `${whose}#1`);
  assert.ok(run.docker.requests.length >= 3, JSON.stringify(run.docker.requests));
  assert.deepEqual(new Set(run.docker.requests.slice(1)), new Set([`${whose}#1#lost-1`]), "a refused create counts for nothing: the next one is sent again under the same request");
  assert.deepEqual(run.docker.made, ["c1", "c2"]);
  const served = await run.served();
  assert.equal(served.status, "completed");
  assert.equal(served.error, null);
  for (const said of [JSON.stringify(results), JSON.stringify(await run.summaries()), JSON.stringify(served)]) assert.doesNotMatch(said, /Total memory|daytona\.io|organization/, "nothing of the vendor's body reaches the model, the Timeline or the run read");
  assert.ok(logged.some((line) => line.includes(RUN) && line.includes(vendor)), `the server's log keeps the vendor's words with the run: ${JSON.stringify(logged)}`);
});

// The provider list's last start (provider-last-start.ts): a lost sandbox made again is a start of its provider's, so one
// it refuses is the provider's last start, though the claim's first sandbox started.
test("a lost sandbox's new one its provider refuses is kept as the provider's last start, failed in the server's words", { timeout: 120_000 }, async (t) => {
  const run = await opened(t);
  run.docker.lose = (one, method) => one.ref.id === "c1" && method === "files.read";
  run.docker.createAnswer = (made) => (made >= 1 ? { ok: false, error: { code: "limit", message: "Total memory limit exceeded" } } : undefined);
  const requests = [];
  await run.start(scriptedOrigin([WRITE, READ, READ, { say: "done" }], requests));
  await run.settled(["ended"]);
  assert.deepEqual(toolResults(requests).map((one) => one.error), [false, true, true], "the read the loss cut, the read whose new sandbox was refused");
  const kept = await run.server.settings.get("computer.last_start.docker");
  assert.deepEqual({ ...kept, at: typeof kept?.at }, { at: "number", ok: false, words: "Docker could not start a sandbox computer: the computer provider is at capacity; try again shortly or choose another computer.", class: "capacity" }, JSON.stringify(kept));
});

/** A hosted provider's answer once its vendor deleted the machine (the computer package's deletedSaid), as Daytona's was. */
const DELETED = () => ({ ok: false, error: { code: "gone", goneReason: "provider_deleted", message: "The instance has been withdrawn." } });
const LOOP = "for i in $(seq 60); do echo tick >> ticks.txt; sleep 3; done";

test("a sandbox deleted while a bash command runs: that command ends failed saying the computer was lost and it was not run again, it ran once, the next call runs on a new sandbox, and the run completes", { timeout: 120_000 }, async (t) => {
  const run = await opened(t, undefined, {}, ["read", "write", "bash"]);
  run.docker.lostAnswer = DELETED;
  // The first sandbox is deleted while the loop runs: the read of its output finds it gone.
  run.docker.lose = (one, method) => one.ref.id === "c1" && method === "process.read";
  const requests = [];
  await run.start(scriptedOrigin([{ call: "bash", args: { command: LOOP } }, { call: "bash", args: { command: "echo next" } }, { say: "done" }], requests));
  const row = await run.settled(["ended"]);
  assert.equal(row.state, "ended", "the run completes");
  const loops = run.docker.starts.filter(([, argv]) => argv.at(-1).endsWith(LOOP));
  assert.deepEqual(loops.map(([id]) => id), ["c1"], `the loop ran once, on the lost sandbox, never again on the new one: ${JSON.stringify(run.docker.starts)}`);
  const results = toolResults(requests);
  assert.deepEqual(results.map((one) => one.error), [true, false], "the cut command failed; the next ran");
  assert.match(results[0].text, LOST_IN_CALL);
  assert.doesNotMatch(results[0].text, /try again/i);
  assert.doesNotMatch(results[0].text, /instance has been withdrawn/, "the provider's words are the runner log's");
  const next = run.docker.starts.filter(([, argv]) => argv.at(-1).endsWith("echo next"));
  assert.deepEqual(next.map(([id]) => id), ["c2"], "the next call ran on the new sandbox");
  assert.deepEqual(run.docker.made, ["c1", "c2"], "one new sandbox");
  const said = await run.summaries();
  assert.deepEqual(said.filter((summary) => summary?.startsWith("Its computer was lost")), ["Its computer was lost; started a new one (c2)."]);
});

test("the loss after two new sandboxes ends the run failed, served as computer_unavailable in serve's words, though the model answers right after it; no fourth is made", { timeout: 120_000 }, async (t) => {
  const run = await opened(t);
  // Every sandbox is deleted at its first read; the model answers at once after the third loss, with no further call.
  run.docker.lose = (_one, method) => method === "files.read";
  const requests = [];
  await run.start(scriptedOrigin([WRITE, READ, READ, READ, { say: "done" }], requests));
  const row = await run.settled(["failed"]);
  assert.equal(row.state, "failed");
  assert.deepEqual(run.docker.made, ["c1", "c2", "c3"], "two new ones, then none");
  assert.match(row.summary, /^computer_unavailable: the run's sandbox was lost 3 times, and a run starts at most 2 new ones in place of a lost one: Docker refused the sandbox, or no longer has it\. Try again, and a new one starts\.$/);
  const served = await run.served();
  assert.equal(served.status, "failed");
  assert.equal(served.error.code, "computer_unavailable", JSON.stringify(served.error));
  assert.match(served.error.message, /^the run's sandbox was lost 3 times/);
  const said = await run.summaries();
  assert.deepEqual(said.filter((summary) => summary?.startsWith("Its computer was lost")), ["Its computer was lost; started a new one (c2).", "Its computer was lost; started a new one (c3)."]);
  assert.equal(run.docker.held.size, 0, "nothing left running");
});

test("the final loss found by the owner's computer channel, outside any tool call, still ends the run failed computer_unavailable when the model then answers with no call", { timeout: 120_000 }, async (t) => {
  // No new sandbox allowed: the first loss is the final one.
  const run = await opened(t, undefined, { recreates: 0 });
  let armed = false;
  run.docker.lose = (_one, method) => armed && method === "files.stat";
  const requests = [];
  const scripted = scriptedOrigin([WRITE, { say: "done" }], requests);
  let channel;
  // Before the model's answer to the write: the owner's channel calls the computer, which finds it deleted.
  const fetch = async (url, init) => {
    if (requests.length === 1) {
      armed = true;
      channel = await callComputer(run.server, RUN, { method: "files.stat", params: { path: "/workspace" } }, { pollMs: 20 });
    }
    return scripted(url, init);
  };
  await run.start(fetch);
  const row = await run.settled(["failed"]);
  assert.equal(channel.ok, false);
  assert.match(channel.error.message, /^computer_unavailable: the run's sandbox was lost 1 time, and a run starts at most 0 new ones/, JSON.stringify(channel));
  assert.equal(row.state, "failed", "the model's answer did not end it completed");
  const served = await run.served();
  assert.equal(served.error.code, "computer_unavailable", JSON.stringify(served.error));
  assert.deepEqual(run.docker.made, ["c1"]);
});

test("a call answered gone while the provider's read of the machine fails (a 5xx): not lost, nothing new made, the next call waits and goes to the same sandbox", { timeout: 120_000 }, async (t) => {
  const run = await opened(t);
  let cut = false;
  // The first read's connection drops once; the sandbox itself is still there.
  run.docker.lose = (one, method) => {
    if (cut || method !== "files.read") return false;
    cut = true;
    run.docker.attachAnswer = { ok: false, error: { code: "vendor", message: "Docker answered 503" } };
    // Lost to this call alone: the machine runs on, and the provider answers again a moment later.
    queueMicrotask(() => {
      one.alive = true;
      run.docker.held.set(one.ref.id, one);
    });
    setTimeout(() => (run.docker.attachAnswer = undefined), 300);
    return true;
  };
  const requests = [];
  await run.start(scriptedOrigin([WRITE, READ, READ, { say: "done" }], requests));
  const row = await run.settled(["ended"]);
  assert.equal(row.state, "ended");
  assert.deepEqual(run.docker.made, ["c1"], "no new sandbox");
  assert.deepEqual(toolResults(requests).map((one) => one.error), [false, true, false], "the dropped read failed; the next read ran on c1");
  assert.ok(!(await run.summaries()).some((summary) => summary?.startsWith("Its computer was lost")), "nothing said lost");
});

test("a desktop its provider deletes is not started again: the run's later calls fail in the provider's words and no new one is made", { timeout: 120_000 }, async (t) => {
  const run = await opened(t, { kind: "desktop", provider: "docker" });
  run.docker.lose = (one, method) => one.ref.id === "c1" && method === "files.read";
  const requests = [];
  await run.start(scriptedOrigin([WRITE, READ, READ, { say: "done" }], requests));
  await run.settled(["ended", "failed"]);
  assert.deepEqual(toolResults(requests).map((one) => one.error), [false, true, true], "the loss cut the first read, and the read after it fails too");
  assert.deepEqual(run.docker.made, ["c1"], "no new desktop");
  assert.ok(!(await run.summaries()).some((summary) => summary?.startsWith("Its computer was lost")), "nothing said lost");
});

test("the adapter supplies a listener for a confirmed sandbox loss", async (t) => {
  const run = await opened(t);
  run.docker.lose = (one, method) => one.ref.id === "c1" && method === "files.read";
  await run.start(scriptedOrigin([WRITE, READ, { say: "done" }], []));
  await run.settled(["ended"]);
  assert.equal(run.docker.forwarded, true);
});
