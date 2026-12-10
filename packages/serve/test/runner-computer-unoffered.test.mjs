// A run whose computer this server can't offer: its provider's machines dial in to the server, and the server can't take
// their dial (the computer package's ComputerError.serverLacks: a runner in a process of its own that relays no
// machine's socket, or no public https address). The run fails computer_unavailable, not retryable, saying the computer
// isn't available on this server, never "its model or agent reported an error". The fix names the server's environment
// (AGENTRUN_PUBLIC_URL), so the run says it only on a server that serves its owner alone; anywhere else the fix goes to
// the runner's log with the run's id, and the run says the fact. Through the runner, its store and the spec builder pi
// uses (adapter-run-spec.ts), with a stand-in provider whose create answers the refusal, as runner-computer-capacity's.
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
const { claimComputer } = await import("../dist/workspace/index.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { viewOverStore } = await import("../dist/store-view.js");
const { computerDepsFrom } = await import("../dist/workspace/computer-deps.js");
const { unofferedEnd, unofferedEndMessage } = await import("../dist/computer-unoffered.js");
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");

const RUN = "run-1";
const SEAL_KEY = Buffer.alloc(32, 7);
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30, interruptBackoffMs: 20 };
after(closeOpenSessions);

/** The computer package's refusal of a dial host's create on a runner that relays no machine's socket (hosted/provider.ts). */
const FIX = "Docker machines dial in to this server, and this runner runs in a process of its own and relays no machine's socket: give the runner AGENTRUN_PUBLIC_URL (this server's public address), or start the image with the server options alone, without server-and-runner (outside the image: agentrun-serve without --no-runner)";
const REFUSAL = { code: "refused", message: FIX, serverLacks: "relay" };
const FACT = "Docker sandbox computers aren't available on this server.";
/** What a reader who is not the server's operator must never be told: its environment's names. */
const OPERATOR = /AGENTRUN_[A-Z_]+|--no-runner|server-and-runner/;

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

async function failedRun(t, refusal, servesOwner) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runner-computer-unoffered-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const stores = [server];
  const runners = [];
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    for (const store of stores.reverse()) await store.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Box" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", computers: [{ kind: "sandbox", provider: "docker" }], tools: ["read", "write"] } });
  const launch = { input: { content: "Work." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } };
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: launch });
  await server.flush?.();
  const vendor = refusing(refusal);
  const logged = [];
  const computerDeps = { kinds: KINDS, providers: { docker: () => vendor.provider }, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }), check: { readBackOf }, log: (line) => logged.push(line), ...(servesOwner ? { servesOwner } : {}) };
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
  return { row, timeline, served, logged, creates: vendor.creates, requests };
}

test("on a server that serves others, a computer it can't offer fails the run computer_unavailable in the fact alone; the fix reaches the runner's log", { timeout: 120_000 }, async (t) => {
  const run = await failedRun(t, REFUSAL);
  assert.deepEqual(run.served.error, { code: "computer_unavailable", message: FACT, retryable: false }, JSON.stringify(run.served.error));
  assert.equal(run.served.status, "failed");
  for (const said of [JSON.stringify(run.served), JSON.stringify(run.timeline), run.row.summary]) assert.doesNotMatch(said, OPERATOR, "no environment name reaches the run");
  const rows = run.timeline.filter((row) => [row.summary, row.text].some((text) => typeof text === "string" && text.includes(FACT)));
  assert.ok(rows.length > 0, `a Timeline row says the fact: ${JSON.stringify(run.timeline.map((row) => [row.kind, row.summary, row.text]))}`);
  const line = run.logged.find((one) => one.includes(RUN) && one.includes(FIX));
  assert.ok(line, `the runner's log keeps the fix with the run: ${JSON.stringify(run.logged)}`);
});

test("on a server that serves its owner alone, the run's end names the fix after the fact", { timeout: 120_000 }, async (t) => {
  const run = await failedRun(t, REFUSAL, async () => true);
  assert.equal(run.served.error.code, "computer_unavailable", JSON.stringify(run.served.error));
  assert.equal(run.served.error.retryable, false);
  assert.equal(run.served.error.message, `${FACT.slice(0, -1)}: ${FIX}.`);
});

test("a claim that can't read whom its server serves says the fact alone", { timeout: 120_000 }, async (t) => {
  const run = await failedRun(t, REFUSAL, async () => { throw new Error("no answer from the server"); });
  assert.equal(run.served.error.message, FACT);
});

test("a refused create with nothing the server lacks is still a provider's failure: computer_unavailable, reason start_refused, in serve's words", { timeout: 120_000 }, async (t) => {
  const run = await failedRun(t, { code: "refused", message: FIX });
  assert.equal(run.served.error.code, "computer_unavailable", JSON.stringify(run.served.error));
  assert.deepEqual(run.served.error.details, { reason: "start_refused" }, JSON.stringify(run.served.error));
});

test("the runner's deps say whom its server serves from its facts: a runner in a process of its own told nothing serves others", async () => {
  const deps = (facts) => computerDepsFrom({ env: {}, store: { sealedKeys: {}, computerLedger: {} }, sealKey: undefined, ...(facts ? { serverFacts: () => facts } : {}) }).computerDeps;
  assert.equal(deps(undefined).servesOwner, undefined, "no facts: no owner reading, the fact alone");
  assert.equal(await deps({ runner: { placement: "separate" } }).servesOwner(), false);
  assert.equal(await deps({ runner: { placement: "separate", server: { reach: "ok", verified: true, fresh: true, servesOthers: false } } }).servesOwner(), true);
  assert.equal(await deps({ env: { AGENTRUN_API_ONLY: "0" }, host: "127.0.0.1", runner: { placement: "beside" } }).servesOwner(), true);
  assert.equal(await deps({ env: { AGENTRUN_API_ONLY: "0", AGENTRUN_PUBLIC_URL: "https://agents.example.com" }, host: "127.0.0.1", runner: { placement: "beside" } }).servesOwner(), false);
});

test("only the server's own words for an unoffered computer read as its end", () => {
  assert.equal(unofferedEndMessage(unofferedEnd("Daytona", "desktop")), "Daytona desktop computers aren't available on this server.");
  assert.equal(unofferedEndMessage(unofferedEnd("Daytona", "desktop", "set X.")), "Daytona desktop computers aren't available on this server: set X.");
  for (const other of [null, "The run failed.", "computer_unavailable: Docker could not start a sandbox computer: the computer provider is at capacity; try again shortly or choose another computer.", "computer_unavailable:  computers aren't available on this server.", "computer_unavailable: Daytona desktop computers aren't available on this server; later.", "run_failed: Daytona desktop computers aren't available on this server."]) {
    assert.equal(unofferedEndMessage(other), undefined, String(other));
  }
});
