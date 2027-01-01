// A run whose computer's create its provider refuses for capacity (code limit: a vendor's quota, tier or concurrency
// refusal, as Daytona's 400 "Total memory limit exceeded ... upgrade your organization's Tier" maps to): the run fails
// computer_unavailable, retryable, in the server's own words, on its read and its Timeline; the vendor's words go to the
// server's log alone. Any other create failure is said in serve's words for its class (provider-error-words.ts), the
// provider's on the server's log, and is not retryable. The sandbox starts at the run's first tool call that uses it
// (computer-for-claim.ts lazyLaunch), so the refusal ends the run at that call, after the model's first request. Through
// the runner, its store and the spec builder pi really uses (adapter-run-spec.ts); the provider is a stand-in whose
// create answers the refusal, and the model a script whose first answer writes a file. The turn asks again after its waits,
// here of milliseconds (computerBackoffMs), and the run fails after the last.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { claimComputer, serverIdOf } = await import("../dist/workspace/index.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { viewOverStore } = await import("../dist/store-view.js");
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");

const RUN = "run-1";
const SEAL_KEY = Buffer.alloc(32, 7);
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30, interruptBackoffMs: 20, computerBackoffMs: 5 };
after(closeOpenSessions);

/** Daytona's own refusal of a create past its organization's memory limit, as its REST host words it. */
const VENDOR = "Daytona's create failed: POST /api/sandbox: 400 {\"statusCode\":400,\"message\":\"Total memory limit exceeded. Maximum allowed: 10GiB. To increase concurrency limits, upgrade your organization's Tier by visiting https://app.daytona.io/dashboard/limits.\",\"error\":\"Bad Request\"}";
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

/** A provider whose every create answers `refusal`; it makes nothing. */
function refusing(refusal) {
  const creates = [];
  const provider = {
    id: "fake",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
    list: async () => ({ ok: true, value: [] }),
    async create(_spec, context) {
      creates.push(context.requestId);
      return { ok: false, error: refusal };
    },
    connect: async () => ({ ok: false, error: { code: "not_found", message: "nothing was made" } }),
    attach: async () => ({ ok: false, error: { code: "not_found", message: "nothing was made" } }),
    release: async () => ({ ok: true, value: undefined }),
  };
  return { provider, creates };
}

async function failedRun(t, refusal) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runner-computer-capacity-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const stores = [server];
  const runners = [];
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    for (const store of stores.reverse()) await store.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Box" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", computer: { kind: "sandbox", provider: "docker" }, tools: ["read", "write"] } });
  const launch = { input: { content: "Work." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } };
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: launch });
  await server.flush?.();
  const vendor = refusing(refusal);
  const logged = [];
  const computerDeps = { kinds: KINDS, providers: { docker: () => vendor.provider }, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }), check: { readBackOf }, launchRetry: { pausesMs: [1, 1], leastMs: 1, totalMs: 60_000 }, log: (line) => logged.push(line) };
  const ends = [];
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  stores.push(store);
  const requests = [];
  const route = { model: "claude-sonnet-5.5", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch: scriptedOrigin([{ call: "write", args: { path: "notes.txt", content: "x" } }, { say: "done" }], requests) };
  const deps = { env: {}, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim: claimComputer, computerDeps };
  const onEvent = (event) => event.type === "released" && ends.push(event.end);
  runners.push(startRunner({ store, name: "runner-a", ...TIMING, onEvent, createLoop: createAdapterLoop((claim, run) => adapterRunSpecFromLaunch(launch, run, deps, claim)) }));
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return now.state === "failed" && now.runner === null && ends.at(-1) === "failed" && now;
  }, "the run is released failed");
  const timeline = await runTimeline(server, RUN, ctx);
  const served = await viewOverStore(server, RUN, { origin: "https://run.test", serverSecrets: () => [] });
  // A claim's create request is its server's, its run's start and its run's, then its epoch (claimRequestId).
  const whose = `${await serverIdOf(server)}:${row.startedAt}:${RUN}`;
  return { row, timeline, served, logged, creates: vendor.creates, requests, whose, lastStart: await server.settings.get("computer.last_start.docker") };
}

test("a create the provider refuses for capacity fails the run computer_unavailable, retryable, in the server's words on the run read and the Timeline; the vendor's words reach the server's log alone", { timeout: 120_000 }, async (t) => {
  const run = await failedRun(t, { code: "limit", message: VENDOR });
  assert.deepEqual(run.creates, [1, 3, 5, 7].map((epoch) => `${run.whose}#${epoch}`), "one create for each of the turn's four claims, never sent again by a claim");
  assert.equal(run.requests.length, 1, "the model's first request alone: the run ended at the call that needed the sandbox");
  assert.deepEqual(run.served.error, { code: "computer_unavailable", message: OURS, retryable: true, details: { reason: "capacity" } }, JSON.stringify(run.served.error));
  assert.equal(run.served.status, "failed");
  const rows = run.timeline.filter((row) => [row.summary, row.text].some((text) => typeof text === "string" && text.includes(OURS)));
  assert.ok(rows.length > 0, `a Timeline row says why in the server's words: ${JSON.stringify(run.timeline.map((row) => [row.kind, row.summary, row.text]))}`);
  for (const said of [JSON.stringify(run.served), JSON.stringify(run.timeline), run.row.summary]) {
    assert.doesNotMatch(said, /Total memory|daytona\.io|organization|POST \/api\/sandbox/, "nothing of the vendor's body is served");
  }
  const line = run.logged.find((one) => one.includes(RUN) && one.includes(VENDOR));
  assert.ok(line, `the server's log keeps the vendor's words with the run: ${JSON.stringify(run.logged)}`);
  // The provider list's last start (provider-last-start.ts): failed, in the server's capacity words, never the vendor's.
  assert.deepEqual({ ...run.lastStart, at: typeof run.lastStart?.at }, { at: "number", ok: false, words: OURS, class: "capacity" }, JSON.stringify(run.lastStart));
});

// A start whose provider failed past its tries once ended the run run_failed, its stop carried as the cap's refusal for
// good (paid-calls.ts stopRun). It is a computer that could not be had: computer_unavailable, retryable, reason
// unreached, and never the cap's end, which a caller (Grep) settles as a cap stop. Here the provider's own server answered
// a 500 on each try: class down, so tried again, and said as answered rather than not reached.
test("a create whose provider answered its server's error past its tries fails the run computer_unavailable, retryable, reason unreached, in words that say it answered, never as the cap's stop; the provider's words on the server's log alone", { timeout: 120_000 }, async (t) => {
  const run = await failedRun(t, { code: "vendor", vendor: "docker", message: "Docker answered 500: the daemon is restarting", status: 500 });
  assert.deepEqual(run.served.error, { code: "computer_unavailable", message: "Docker could not start a sandbox computer: Docker answered with an error on its side. Try again, or pick another place in Settings.", retryable: true, details: { reason: "unreached" } }, JSON.stringify(run.served.error));
  assert.equal(run.served.status, "failed");
  assert.notEqual(run.served.error.code, "spend_cap_reached");
  assert.equal(run.served.error.limit, undefined, "no cap limit named");
  assert.equal(run.served.stopped_for ?? null, null, "not stopped for its budget");
  const rows = run.timeline.filter((row) => [row.summary, row.text].some((text) => typeof text === "string" && text.includes(run.served.error.message)));
  assert.ok(rows.length > 0, `a Timeline row says why in the run's error's words: ${JSON.stringify(run.timeline.map((row) => [row.kind, row.summary]))}`);
  const refused = run.timeline.filter((row) => String(row.summary ?? "").startsWith("Not sent: "));
  assert.deepEqual(refused.map((row) => row.summary), [], "the stop refuses no model request in the cap's words");
  assert.doesNotMatch(JSON.stringify(run.served), /daemon is restarting/, "nothing of the provider's words is served");
  const line = run.logged.find((one) => one.includes(RUN) && one.includes("the daemon is restarting"));
  assert.ok(line, `the server's log keeps the provider's words with the run: ${JSON.stringify(run.logged)}`);
  assert.deepEqual({ ...run.lastStart, at: typeof run.lastStart?.at }, { at: "number", ok: false, words: "Docker answered with an error on its side. Try again, or pick another place in Settings.", class: "down" }, JSON.stringify(run.lastStart));
});

// A computer its provider would not start for any other reason (a key refused, a setting it rejects) is a computer that
// could not be had too, never the run's own failure: computer_unavailable, reason start_refused, not retryable (the same
// start fails the same way until its owner changes something). A caller (Grep) reads the reason to say so in its words.
test("a create that fails for any other reason fails the run computer_unavailable, reason start_refused, not retryable, in serve's words for its class; the provider's on the server's log alone", { timeout: 120_000 }, async (t) => {
  const run = await failedRun(t, { code: "denied", vendor: "docker", message: "Docker answered 401: the key was refused" });
  assert.equal(run.served.error.code, "computer_unavailable", JSON.stringify(run.served.error));
  assert.deepEqual(run.served.error.details, { reason: "start_refused" });
  assert.equal(run.served.error.retryable, false);
  assert.equal(run.served.status, "failed");
  assert.match(run.served.error.message, /^Docker could not start a sandbox computer: /);
  const rows = run.timeline.filter((row) => [row.summary, row.text].some((text) => typeof text === "string" && text.includes(run.served.error.message)));
  assert.ok(rows.length > 0, `a Timeline row says why in the run's error's words: ${JSON.stringify(run.timeline.map((row) => [row.kind, row.summary]))}`);
  assert.doesNotMatch(JSON.stringify(run.timeline), /the key was refused/, "nothing of the provider's words is on the Timeline");
  assert.doesNotMatch(run.served.error.message, /couldn't be reached/);
  assert.doesNotMatch(JSON.stringify(run.served), /the key was refused/, "nothing of the provider's words is served");
  const line = run.logged.find((one) => one.includes(RUN) && one.includes("the key was refused"));
  assert.ok(line, `the server's log keeps the provider's words with the run: ${JSON.stringify(run.logged)}`);
  assert.deepEqual({ ...run.lastStart, at: typeof run.lastStart?.at }, { at: "number", ok: false, words: "Docker refused its key. Check the Docker key in Settings.", class: "key" }, JSON.stringify(run.lastStart));
});

// A create Groundbox's (or any provider's) rate limit kept refusing past the waits its calls had (ComputerError.rateLimited):
// the provider's side, never its capacity nor a refused start, so a caller tells it apart by its reason, rate_limited,
// retryable since the window resets in seconds.
test("a create its provider's rate limit kept refusing past the waits fails the run computer_unavailable, retryable, reason rate_limited, never capacity or start_refused; the vendor's words on the server's log alone", { timeout: 120_000 }, async (t) => {
  const vendor = "POST /v1/sandboxes answered 429 rate_limited: Too many requests for this API key; still refused after 4 tries and 96 s of waits for its rate limit";
  const run = await failedRun(t, { code: "limit", message: vendor, status: 429, rateLimited: true });
  const words = "Docker could not start a sandbox computer: the computer provider kept rate-limiting this server's calls; try again shortly.";
  assert.deepEqual(run.served.error, { code: "computer_unavailable", message: words, retryable: true, details: { reason: "rate_limited", provider: "docker", status: 429 } }, JSON.stringify(run.served.error));
  assert.doesNotMatch(JSON.stringify(run.served), /Too many requests|POST \/v1/, "nothing of the vendor's words is served");
  assert.ok(run.logged.some((one) => one.includes(RUN) && one.includes(vendor)), `the server's log keeps the vendor's words with the run: ${JSON.stringify(run.logged)}`);
  assert.deepEqual({ ...run.lastStart, at: typeof run.lastStart?.at }, { at: "number", ok: false, words, class: "rate_limited" }, JSON.stringify(run.lastStart));
});
