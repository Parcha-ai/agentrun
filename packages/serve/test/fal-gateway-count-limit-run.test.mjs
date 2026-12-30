// A capped run whose model calls fal for a job the gateway limits to its hold (FAL_COUNT_LIMIT_HEADER), whole:
// the adapter loop, the runner, the store and the fal tool. The provider's figure past the cap does not end the run, and
// no read of the run gives that figure as its cost; one without the limit still ends it, as before.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { computeMeter } from "../dist/compute-cost.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { FAL_ASKS_COST_HEADER, FAL_COSTS_NOW_HEADER, FAL_COST_HEADER, FAL_COUNT_LIMIT_HEADER, FAL_COUNT_AT_HOLD, FAL_PRICING_PATH, falTool } from "../dist/fal-gateway.js";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { startRunner } from "../dist/runner/runner.js";
import { runUsageOverStore } from "../dist/run-usage.js";
import { traceSpans } from "../dist/run-trace.js";
import { viewOverStore } from "../dist/store-view.js";
import { timelineOf } from "../dist/timeline/index.js";
import { cap, rootEntries } from "./adapter-pi-cap-support.mjs";
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { sendCommand } from "../dist/runner/commands.js";
import { release, STEADY_LEASE, stores, until } from "./runner-support.mjs";

after(closeOpenSessions);
const MODEL = "google/nano-banana-3/layer-decomposition";
const INPUT = { image_url: "https://v3b.fal.media/files/b/x/y.png" };
const NO_DEFAULT = { ruleFor: async () => ({ why: "is not read in this test" }), sizeFor: async () => ({ why: "states no default for its input's image_size" }), worstFor: async () => ({ why: "is not read in this test" }) };
const MODEL_AT_ZERO = { id: "claude-sonnet-5-5", api: "anthropic-messages", price: { input: 0, output: 0 }, outputCeiling: 8_192 };
const UNLIMITED = { [FAL_COST_HEADER]: "0" };
const LIMITED = { ...UNLIMITED, [FAL_COUNT_LIMIT_HEADER]: FAL_COUNT_AT_HOLD };
// A figure no other part of a run's reads could hold (no second or minute reaches 87).
const BILL = 87.654321;
const MADE = "https://v3b.fal.media/files/b/made/result.mp4";
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
let bases = 0;

/** One run under a cap of `capUsd` whose model calls fal once a job of `jobs` (its submit's headers and its result's cost), one
 *  after another, then answers. `during(server)` acts once the first job is out. `says`: the run's server says what its
 *  cap counts. `asks`: how often a final cost was asked for. `rateOf`: its host's rates. `script`: the
 *  model's steps, in place of the jobs' and an answer. `later({ server, costs, keys })`: what comes once the run first
 *  settles, one step after another, each once the run has settled again; `keys.now` is the run's model key; `moves()` hands
 *  the run to another runner. `onAsk(server, { costs, dies })`: what comes while the first question for a final cost (or the
 *  `askAt`th) is on its way, no command being looked for by the runner until it is answered; `dies()` loses the runner there
 *  and has another take the run. `limits`: the budgets the cap is split into, its model openai's. `beside({ ledger, costs, server })`:
 *  what the run's ledger is asked for once the first call's result is in, before the model hears of it; with no `jobs` that
 *  call makes none. What it answers is called as the run lets its tools go. */
async function cappedRun(t, { capUsd = 8, jobs, during, held = false, costs = {}, price = MODEL_AT_ZERO.price, says = true, rateOf, script, later = [], onAsk, askAt = 1, limits, beside }) {
  const dir = mkdtempSync(join(tmpdir(), "fal-count-limit-run-"));
  let ahead = 0;
  const db = await stores({ runners: 2, time: () => Date.now() + ahead });
  await db.server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Go." }, place: { mode: "runner" }, max_cost_usd: capUsd, ...(limits && { limits }) } });
  const answers = [];
  let stops;
  const keys = { now: "fixture" };
  const posts = [];
  let asks = 0;
  const requests = [];
  const gateway = `https://gateway-count-limit-${(bases += 1)}.invalid`;
  const idOf = (n) => `6d1e2f30-2b5c-4e7d-9f80-9b0c1d2e3f0${n}`;
  const hooks = { beforeIntent: async () => {}, beforeResult: async () => {} };
  const spec = piAdapterSpec({ script: script ?? [...jobs.map(() => ({ call: "fal" })), { say: "done" }], tools: { fal: { name: "fal", run() { assert.fail(); } } }, hooks }, { requests });
  let out;
  let done = false;
  const sent = new Promise((resolve) => { out = resolve; });
  const createLoop = createAdapterLoop(async (claim, run) => {
    const base = await spec(claim, run);
    const falDeps = {
      runId: claim.runId, base: gateway, key: () => keys.now, models: [MODEL], prices: { prices: new Map() }, lengths: NO_DEFAULT,
      work: localWorkspace(dir), workspace: "original", wait: (ms, signal) => new Promise((resolve) => { const timer = setTimeout(resolve, 5); signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true }); }),
      fetch: async (url, init = {}) => {
        const { method = "GET", signal } = init;
        signal?.throwIfAborted();
        if (String(url).includes(FAL_PRICING_PATH)) return Response.json({ error: { message: "key not allowed to access this route" } }, { status: 403 });
        if (method === "POST") {
          const n = posts.push(String(url)) - 1;
          out();
          return Response.json({ request_id: idOf(n) }, { headers: jobs[n].submit });
        }
        if (new Headers(init.headers).has(FAL_ASKS_COST_HEADER) && (asks += 1) === askAt) await onAsk?.(db.server, { costs, dies });
        const costsNow = new Headers(init.headers).get(FAL_ASKS_COST_HEADER) && costs[String(url).replace("/status", "").at(-1)];
        if (costsNow !== undefined && costsNow !== null) return Response.json({}, { headers: { [FAL_COSTS_NOW_HEADER]: costsNow } });
        if (String(url).endsWith("/status")) return Response.json({ status: held && !done ? "IN_PROGRESS" : "COMPLETED" });
        const n = Number(String(url).at(-1));
        return Response.json({ file: { url: MADE }, usage: { cost: jobs[n].bill } }, { headers: jobs[n].result ?? {} });
      },
    };
    const tool = falTool(() => falDeps, [MODEL], "gateway", falDeps.prices, undefined, false, false, run.falDelivery);
    const besides = async () => void (stops = await beside?.({ ledger: run.ledger, costs, server: db.server }));
    const call = async (_, context) => {
      if (jobs.length === 0) {
        await besides();
        return { text: "nothing made" };
      }
      const done = await tool.execute({ model: MODEL, input: INPUT }, { callId: context.callId }, { abortSignal: context.signal });
      answers.push(done.details);
      if (answers.length === 1) await besides();
      return { text: JSON.stringify(done.details) };
    };
    return {
      ...base, modelKey: { fresh: async () => {}, everHeld: () => true }, release: async () => void (await stops?.stops()),
      // At the run's end the computer is settled as the runner's own: what it ran is booked before the end reads the cost.
      lifecycle: { onConversation: [], beforeResume: [], beforeRelease: [], ...base.lifecycle, settle: [{ ending: () => stops?.ending(), settle: async () => void (await stops?.stops()) }] },
      cap: { capUsd, park: (refusal) => cap.parkOf(refusal, capUsd), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf },
      runCap: { ...(says && { capSpent: true }), ...(rateOf && { rateOf }), capUsd: () => capUsd, ...(limits && { allowances: () => limits.allowances }), modelOf: () => ({ ...MODEL_AT_ZERO, price, ...(limits && { chargedBy: "openai" }) }) },
      session: { ...base.session, tools: [{ ...base.session.tools[0], call }] },
    };
  });
  const runs = (n) => startRunner({ store: db.runners[n], createLoop, name: ["runner-a", "runner-b"][n], ...STEADY_LEASE, pollMs: 10, commandPollMs: onAsk ? 1_000 : 20 });
  let runner = runs(0);
  const moves = async () => {
    await runner.close();
    runner = runs(1);
  };
  const dies = () => {
    runner.kill();
    ahead += 2 * STEADY_LEASE.leaseMs;
    runner = runs(1);
  };
  t.after(async () => {
    await runner.close();
    await release(db);
    rmSync(dir, { recursive: true, force: true });
  });
  if (during) await sent.then(() => during(db.server));
  const settledRun = () => until(async () => {
    const at = await db.server.runs.get("run-1");
    const waiting = (await db.server.commands("run-1", 0)).some((command) => command.takenAt === null);
    return !waiting && ["ended", "failed", "stopped", "parked"].includes(at.state) && at.runner === null ? at : undefined;
  }, "settled run", 40_000);
  let row = await settledRun();
  for (const next of later) {
    await next({ server: db.server, costs, keys, moves });
    row = await settledRun();
  }
  const usage = await runUsageOverStore(db.server, "run-1");
  if (held) {
    // The job completes, its cost stated, once the run has ended: nothing reads it, starts or books.
    done = true;
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(await db.server.runs.get("run-1"), row, "the run's end stays as it was");
    assert.deepEqual((await runUsageOverStore(db.server, "run-1")).total, usage.total, "its cost too");
  }
  const entries = await rootEntries(db.server);
  const rows = timelineOf(entries, { settled: true });
  const view = await viewOverStore(db.server, "run-1", { origin: "https://run.test", serverSecrets: () => [] });
  return { row, usage, view, trace: traceSpans(rows, entries), lines: (usage?.lines ?? []).filter((l) => l.meter === "tools"), answers, posts, asks, requests, rows, entries };
}

test("a limited job whose result costs more than the cap: the run goes on, answers with the result and ends, its cost what it counted", async (t) => {
  const run = await cappedRun(t, { jobs: [{ submit: LIMITED, bill: BILL }] });
  assert.equal(run.row.state, "ended", JSON.stringify({ state: run.row.state, summary: run.row.summary }));
  assert.equal(run.answers[0].ok, true, JSON.stringify(run.answers[0]));
  assert.match(JSON.stringify(run.answers[0]), /https?:|result/, "the result is in the call's answer");
  near(run.usage.total.usd, 3, "the run's reported cost");
  near(run.lines[0].usd, 3, "its line");
  // fal's own answer is handed to the model whole, as before, its own usage in it: that is no figure of the run's.
  const fals = JSON.stringify(JSON.stringify({ usage: { cost: BILL } }).slice(1, -1)).slice(1, -1);
  const written = (read) => JSON.stringify(read, (_, v) => (typeof v === "bigint" ? String(v) : v)).replaceAll(fals, "").replaceAll(JSON.stringify({ cost: BILL }), "");
  for (const [what, read] of [["usage", run.usage], ["timeline", run.rows], ["view", run.view], ["trace", run.trace], ["the call's answer", run.answers], ["the run's row", run.row]]) {
    assert.ok(!written(read).includes("87.65"), `${what} gives no other figure`);
  }
  near(run.view.cost.usd, 3, "the view's cost");
});

test("limited to an amount, lowered beside each result to what the cap has left: both videos are handed over and the run ends", async (t) => {
  const upTo = (usd) => ({ ...UNLIMITED, [FAL_COUNT_LIMIT_HEADER]: usd });
  const run = await cappedRun(t, { jobs: [{ submit: upTo("5.2"), bill: BILL, result: upTo("5.2") }, { submit: upTo("2.8"), bill: BILL, result: upTo("0.000000") }] });
  assert.equal(run.row.state, "ended", JSON.stringify({ state: run.row.state, summary: run.row.summary }));
  assert.deepEqual(run.answers.map((a) => a.ok), [true, true], JSON.stringify(run.answers));
  near(run.usage.total.usd, 5.2, "the run's reported cost");
});

test("a job counted at its hold, then a second the cap has no room for: it is sent once the first one's bill is known, and the run's reported cost stays what its jobs were counted at", async (t) => {
  const jobs = [{ submit: LIMITED, bill: BILL }, { submit: LIMITED, bill: BILL }];
  const open = await cappedRun(t, { capUsd: 3, jobs });
  assert.equal(open.posts.length, 1, "the bill is still open: refused");
  assert.equal(open.row.state, "parked", JSON.stringify(open.row.summary));
  const run = await cappedRun(t, { capUsd: 3, jobs, costs: { 0: "0.5" } });
  assert.equal(run.row.state, "ended", JSON.stringify({ state: run.row.state, summary: run.row.summary }));
  assert.deepEqual(run.answers.map((a) => a.ok), [true, true], JSON.stringify(run.answers));
  near(run.usage.total.usd, 5.5, "the first at its hold of 3, the second at the 2.5 the bill left");
  near(run.view.cost.usd, 5.5, "the view's cost");
  near(run.view.cost.cap_spent_usd, 3, "and what its cap counts: the bill of 0.5 beside 2.5, which is less by the first job's hold minus its bill");
  assert.equal(open.view.cost.cap_spent_usd, open.view.cost.usd, "no count fell: the same figure");
});

test("a run whose server does not say what its cap counts asks for no final cost, and its jobs keep their count", async (t) => {
  const run = await cappedRun(t, { capUsd: 3, jobs: [{ submit: LIMITED, bill: BILL }, { submit: LIMITED, bill: BILL }], costs: { 0: "0.5" }, says: false });
  assert.deepEqual([run.asks, run.posts.length, run.row.state], [0, 1, "parked"]);
  near(run.view.cost.usd, 3, "the first at its hold");
});

test("a run whose host counts at rates asks for no final cost, and what its cap counts of its cost is that cost", async (t) => {
  const run = await cappedRun(t, { capUsd: 6, jobs: [{ submit: LIMITED, bill: BILL }, { submit: LIMITED, bill: BILL }], costs: { 0: "0.5" }, rateOf: () => 2 });
  assert.deepEqual([run.asks, run.posts.length, run.row.state], [0, 1, "parked"], JSON.stringify(run.row.summary));
  near(run.view.cost.usd, 3, "the first at its hold, in its provider's dollars");
  assert.equal(run.view.cost.cap_spent_usd, run.view.cost.usd);
});

const raise = (server, capUsd) => sendCommand(server, "run-1", { kind: "raise", body: { capUsd } });
const message = (server) => server.runs.reopen("run-1", { kind: "steer", body: { text: "Go on." } });
const EACH_AT_3 = Array.from({ length: 6 }, () => ({ submit: LIMITED, bill: BILL }));
const CALL = { call: "fal" };
const keepsItsCount = (run, made, count) => {
  assert.deepEqual([run.posts.length, run.row.state], [made, "parked"], JSON.stringify(run.row.summary));
  near(run.view.cost.usd, count, "the reported cost");
  near(run.view.cost.cap_spent_usd, count, "what the cap counts: no earlier job fell");
};

test("a run paused at its cap and raised, its job's final cost in by then: the job keeps its count, so the raise gives the room it was worked out to give and no more", async (t) => {
  const run = await cappedRun(t, { capUsd: 3, jobs: EACH_AT_3, later: [async ({ server, costs }) => {
    costs[0] = "0.5";
    await raise(server, 6);
  }] });
  keepsItsCount(run, 2, 6);
});

test("the next message on a new key, then its raise, the earlier turn's job billed by then: that job keeps its count", async (t) => {
  const run = await cappedRun(t, { capUsd: 3, jobs: EACH_AT_3, script: [CALL, { say: "done" }, CALL, CALL, { say: "done" }], later: [async ({ server, costs, keys }) => {
    costs[0] = "0.5";
    keys.now = "second";
    await message(server);
    await raise(server, 6);
  }] });
  keepsItsCount(run, 2, 6);
});

for (const [what, second] of [["late", undefined], ["twice", 6]]) {
  test(`the same with the raise coming ${what}: the earlier turn's job keeps its count`, async (t) => {
    const run = await cappedRun(t, { capUsd: 3, jobs: EACH_AT_3, script: [CALL, { say: "done" }, CALL, CALL, CALL, CALL, { say: "done" }], later: [
      async ({ server, costs, keys }) => {
        costs[0] = "0.5";
        keys.now = "second";
        await message(server);
      },
      async ({ server }) => {
        await raise(server, 6);
        if (second !== undefined) await raise(server, second);
      },
    ] });
    keepsItsCount(run, 2, 6);
  });
}

test("the raise taken before the message, on the earlier turn's key: that turn's job keeps its count", async (t) => {
  const run = await cappedRun(t, { capUsd: 3, jobs: EACH_AT_3, script: [CALL, CALL, { say: "done" }, CALL, CALL, { say: "done" }], later: [
    async ({ server, costs }) => {
      costs[0] = "0.5";
      await raise(server, 6);
    },
    async ({ server, keys }) => {
      keys.now = "second";
      await message(server);
    },
  ] });
  keepsItsCount(run, 2, 6);
});

for (const [what, move] of [["", false], [" on another runner", true]]) {
  test(`a run at rest with a job's bill open goes on${what} on the same key, the bill in by then: it asks for nothing and the count stands`, async (t) => {
    const run = await cappedRun(t, { capUsd: 3, jobs: EACH_AT_3, script: [CALL, { say: "done" }, CALL, { say: "done" }], later: [async ({ server, costs, moves }) => {
      costs[0] = "0.5";
      if (move) await moves();
      await message(server);
    }] });
    assert.equal(run.asks, 0);
    keepsItsCount(run, 1, 3);
  });
}

test("the next turn's own job falls to its bill, and the count never goes below what it was at rest", async (t) => {
  const run = await cappedRun(t, { capUsd: 6, jobs: EACH_AT_3, script: [CALL, { say: "done" }, CALL, CALL, { say: "done" }], later: [async ({ server, costs }) => {
    Object.assign(costs, { 0: "0.5", 1: "0.5" });
    await message(server);
  }] });
  assert.deepEqual([run.posts.length, run.row.state], [3, "ended"], JSON.stringify(run.row.summary));
  near(run.view.cost.usd, 8.5, "the reported cost");
  near(run.view.cost.cap_spent_usd, 6, "3 at rest, 0.5 of the second job, the 2.5 that left to the third");
});

test("a stop accepted while the final cost is asked for, before the runner has it: nothing falls, and a message after it finds the same count", async (t) => {
  const stop = (server) => sendCommand(server, "run-1", { kind: "stop", body: {} });
  const run = await cappedRun(t, { capUsd: 3, jobs: EACH_AT_3, costs: { 0: "0.5" }, onAsk: stop, script: [CALL, CALL, { say: "done" }, CALL, { say: "done" }], later: [({ server }) => message(server)] });
  assert.equal(run.asks, 1, "only the turn that sent the job asked");
  near(run.view.cost.usd, 3, "the reported cost");
  near(run.view.cost.cap_spent_usd, 3, "what the cap counts");
  assert.equal(run.posts.length, 1);
});

test("a raise accepted while the final cost is asked for: the count it was worked out from stands", async (t) => {
  const run = await cappedRun(t, { capUsd: 3, jobs: EACH_AT_3, costs: { 0: "0.5" }, onAsk: (server) => raise(server, 6) });
  near(run.view.cost.cap_spent_usd - run.view.cost.usd, 0, "no job fell");
  assert.deepEqual([run.posts.length, run.row.state], [2, "parked"], JSON.stringify(run.row.summary));
});

test("a message that waits while the turn ends past its cap: the count stands, and the turn ends as with the bill open", async (t) => {
  const submit = { ...UNLIMITED, [FAL_COUNT_LIMIT_HEADER]: "7" };
  const run = await cappedRun(t, { price: { input: 1000, output: 60 }, jobs: [{ submit, bill: BILL }, { submit, bill: BILL }], costs: { 0: "0.5" }, onAsk: (server) => sendCommand(server, "run-1", { kind: "steer", body: { text: "Go on." } }) });
  assert.match(run.row.summary, /^spend_cap_reached: The run cost \$14, /);
  near(run.view.cost.cap_spent_usd, 14, "both at their limit");
});

/** Two jobs of the same `limit` under one cap, the first one's bill at `bill` (undefined: still open). What the run was told
 *  and how each call ended, from its timeline. */
async function twoJobs(t, { capUsd = 8, limit, input, bill }) {
  const submit = { ...UNLIMITED, [FAL_COUNT_LIMIT_HEADER]: limit };
  const run = await cappedRun(t, { capUsd, price: { input, output: 60 }, jobs: [{ submit, bill: BILL }, { submit, bill: BILL }], costs: { 0: bill } });
  const told = run.rows.filter((r) => r.kind === "phase").map((r) => /budget is about (\S+),/.exec(r.summary)?.[1]).filter(Boolean);
  const calls = run.rows.filter((r) => r.kind === "tool_result").map((r) => (r.summary.startsWith("Refused: ") ? "refused" : "done"));
  return { ...run, told, calls };
}

test("the wrap-up's note and the tools' gate read the count as the bill left it", async (t) => {
  const open = await twoJobs(t, { limit: "7.5", input: 300 });
  assert.deepEqual([open.told, open.calls], [["$0.50"], ["done", "refused"]], "the bill is still open: as without the question");
  const low = await twoJobs(t, { limit: "7.5", input: 300, bill: "0.5" });
  assert.deepEqual([low.told, low.calls], [[], ["done", "done"]], "a bill of 0.5 leaves room: no note, and the call is made");
  const near = await twoJobs(t, { limit: "7.5", input: 300, bill: "7.3" });
  assert.deepEqual([near.told, near.calls], [["$0.70"], ["done", "refused"]], "a bill of 7.3 leaves 0.7: the note says that, and the gate still refuses");
});

test("a job whose limit is many times its bill: the run spends the freed room once the bill is in, and wraps up when it asks before that", async (t) => {
  const job = { capUsd: 6.5, limit: "6.00", input: 300 };
  const billed = await twoJobs(t, { ...job, bill: "0.01" });
  assert.deepEqual([billed.told, billed.calls, billed.posts.length], [["$0.49"], ["done", "done"], 2], "told only once the second job has taken its limit beside the first one's bill");
  const open = await twoJobs(t, job);
  assert.deepEqual([open.told, open.calls, open.posts.length], [["$0.50"], ["done", "refused"], 1]);
  assert.equal(open.row.state, "ended", "the model answers from what it has: a bill that comes later finds no run");
  near(open.usage.total.usd, 6, "the count stands");
});

test("a bill only a little lower: the note is told in time, with the figure the bill left, and the run answers", async (t) => {
  const one = await twoJobs(t, { limit: "7.5", input: 300, bill: "7.49" });
  assert.deepEqual([one.told, one.calls, one.row.state], [["$0.51"], ["done", "refused"], "ended"]);
  // Two jobs, the second one's bill in only after the first one's.
  const upTo = (usd) => ({ submit: { ...UNLIMITED, [FAL_COUNT_LIMIT_HEADER]: usd }, bill: BILL });
  let asks = 0;
  const costs = { 0: "3.99", get 1() { return (asks += 1) > 1 ? "3.49" : undefined; } };
  const two = await cappedRun(t, { capUsd: 8, price: { input: 300, output: 60 }, jobs: [upTo("4"), upTo("3.5")], costs });
  assert.equal(two.row.state, "ended", JSON.stringify(two.row.summary));
  assert.match(two.rows.filter((r) => r.kind === "phase").map((r) => r.summary).join("\n"), /budget is about \$0\.51,/);
});

test("the stop past the cap reads the count as the bill left it", async (t) => {
  const open = await twoJobs(t, { limit: "7", input: 1000 });
  assert.equal(open.row.state, "failed");
  assert.match(open.row.summary, /^spend_cap_reached: The run cost \$14, /);
  const billed = await twoJobs(t, { limit: "7", input: 1000, bill: "0.5" });
  assert.deepEqual(billed.calls, ["done", "done"]);
  assert.notEqual(billed.row.state, "failed", "7.5 of 8 is not past the cap");
  assert.match(billed.row.summary, /has spent \$7\.50 of its \$8 cap/, "and what a raise is asked for starts there");
});

test("the same job without the limit: the run stops at its cap, as before", async (t) => {
  const run = await cappedRun(t, { jobs: [{ submit: UNLIMITED, bill: BILL }] });
  assert.notEqual(run.row.state, "ended", JSON.stringify(run.row.summary));
  near(run.usage.total.usd, BILL, "the run's reported cost");
});

test("a limited job, then one without past the rest: the second stops the run, and both keep their figures", async (t) => {
  const run = await cappedRun(t, { jobs: [{ submit: LIMITED, bill: BILL }, { submit: UNLIMITED, bill: 9 }] });
  assert.notEqual(run.row.state, "ended", JSON.stringify(run.row.summary));
  assert.equal(run.posts.length, 2);
  near(run.usage.total.usd, 12, "3 counted beside the other's 9");
});

for (const [kind, state] of [["stop", "stopped"], ["cancel", "stopped"]]) {
  test(`a ${kind} while the job is made ends the run as before, nothing new is sent, and a result after the end changes nothing`, async (t) => {
    const ended = (submit) => cappedRun(t, { held: true, jobs: [{ submit, bill: BILL }, { submit, bill: BILL }], during: (server) => sendCommand(server, "run-1", { kind, body: {} }) });
    const [run, before] = [await ended(LIMITED), await ended(UNLIMITED)];
    for (const one of [run, before]) {
      assert.equal(one.row.state, state, JSON.stringify(one.row.summary));
      assert.equal(one.posts.length, 1);
    }
    assert.deepEqual(run.usage.total, before.usage.total, "with no result, the run reads as one without the limit");
  });
}

// A cap in four parts: three providers' own, and the 0.306 left, which any of them may draw.
const PARTS = { time_usd: 0, other_usd: 0.306, allowances: [{ provider: "fal", usd: 2.61 }, { provider: "openai", usd: 24.99 }, { provider: "daytona", usd: 0.166 }] };
const PRICES = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: "0.0001", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_DAYTONA: "0.00005" };
const FIGURES = { cpus: 3, memoryMb: 4096, gpuType: null, gpuCount: null, diskGb: null };
/** A computer on `ledger` at 0.0005 a second, 0.15 a stretch. `runs(seconds)`: its time goes on. `asks()`: a stretch ends,
 *  what ran is booked and the next one asked for; the answer: "held", "refused" (the run paused for it before), or
 *  "paused". `said`: every answer so far, and each booking of its time. A stretch is one booking per priced resource:
 *  `said` names its CPUs' alone, and `memory` counts its memory's. `fails(n)`: the next `n` times the run asks whether it
 *  goes on (`tried`, each time it asks), it can't tell; `refused`: the refusal it paused the run for. */
function computerOn(ledger) {
  const said = [];
  const memory = [];
  let clock = 1_000_000;
  let beat;
  const admit = async (request) => {
    if (!request.hold) (/\(vcpu/.test(request.name) ? said : memory).push("booked");
    try {
      const admission = await ledger.paid.admit(request);
      if (request.hold) said.push("held");
      return admission;
    } catch (error) {
      said.push("refused");
      throw error;
    }
  };
  const asks = { tried: 0, fail: 0 };
  let refused;
  const pause = async (refusal, goesOn) => {
    refused = refusal;
    await ledger.pause(refusal, async () => {
      asks.tried += 1;
      if ((asks.fail -= 1) >= 0) throw new Error("no answer");
      return goesOn();
    });
    said.push("paused");
  };
  const meter = computeMeter({ env: PRICES, ledger: { paid: { ...ledger.paid, admit }, pause, judges: () => true }, now: () => clock, every: (tick) => ((beat = tick), () => {}), log: () => {} });
  const answered = async (from) => {
    await until(() => said.slice(from).some((one) => one !== "booked"), "the next stretch's answer");
    await new Promise((resolve) => setTimeout(resolve, 100));
    return said.at(-1);
  };
  return {
    said,
    memory,
    fails: (n) => void (asks.fail = n),
    tried: () => asks.tried,
    refused: () => refused,
    /** Its provider says it is gone. */
    gone: () => meter.stop("daytona", "computer-1"),
    starts: () => (void meter.start("daytona", "computer-1", FIGURES), answered(0)),
    runs: (seconds) => void (clock += seconds * 1000),
    asks: () => {
      const from = said.length;
      beat();
      return answered(from);
    },
    ending: () => meter.ending(),
    stops: () => meter.stopAll(),
  };
}
/** One job counted at 11.07 beside a computer that ran 92 s (0.046), under PARTS. `then({ computer, costs, ledger, server })`: what
 *  comes after the computer's next stretch was asked for (its answer: `asked`), before the model's next request. */
async function besideComputer(t, { then, ...options }) {
  let asked;
  let computer;
  const run = await cappedRun(t, { capUsd: 28.072, limits: PARTS, jobs: [{ submit: { ...UNLIMITED, [FAL_COUNT_LIMIT_HEADER]: "11.07" }, bill: BILL }], ...options, beside: async ({ ledger, costs, server }) => {
    computer = computerOn(ledger);
    assert.equal(await computer.starts(), "held");
    computer.runs(92);
    asked = await computer.asks();
    await then?.({ computer, costs, ledger, server });
    return computer;
  } });
  assert.equal(computer.memory.length, computer.said.filter((one) => one === "booked").length, "both resources of every stretch are booked");
  const pauses = run.entries.filter(({ kind }) => kind === "agentrun.budget").length;
  return { ...run, asked, said: computer.said, memory: computer.memory, tried: computer.tried(), pauses, used: Object.fromEntries((run.view.cost.allowances_used ?? []).map(({ provider, usd }) => [provider, usd])) };
}
/** The run answered: fal's part drawn by the bill (what is past it is of the part they share), the computer's by all it
 *  ran, once. */
const wentOn = (run, computerUsd, bill = 1) => {
  assert.deepEqual([run.row.state, run.requests.length, run.pauses], ["ended", 2, 0], JSON.stringify(run.row.summary));
  near(run.view.cost.usd, 11.07 + computerUsd, "the reported cost");
  near(run.view.cost.cap_spent_usd, bill + computerUsd, "what the cap counts");
  near(run.used.fal, Math.min(bill, 2.61), "fal's part");
  near(run.used.daytona, computerUsd, "the computer's part");
};

test("a computer's next stretch refused for a job counted at its limit, the job's bill in before the model's next request: what the computer ran is booked, its next stretch held, and the request goes out", async (t) => {
  const run = await besideComputer(t, { then: ({ computer, costs }) => {
    costs[0] = "1";
    computer.runs(40);
  } });
  assert.deepEqual([run.asked, run.asks], ["paused", 2], "the bill is asked for as the stretch is refused, and once more at the request");
  assert.deepEqual(run.said, ["held", "booked", "refused", "paused", "booked", "held"]);
  wentOn(run, 0.066);
});

test("the same with the computer's next stretch held by itself first, and room for that one alone: the kept refusal goes, never counted beside the stretch it was for", async (t) => {
  // The bill leaves 0.1 of the shared part and 0.1 of the computer's: 0.2, of which a stretch takes 0.15.
  const run = await besideComputer(t, { then: async ({ computer, costs }) => {
    costs[0] = "2.816";
    computer.runs(40);
    assert.equal(await computer.asks(), "held");
  } });
  assert.deepEqual(run.said, ["held", "booked", "refused", "paused", "booked", "held"]);
  wentOn(run, 0.066, 2.816);
});

/** The computer's part raised by `usd` in the claim whose pause is pending: answered once the run took it. The job at its
 *  limit is 8.154 past fal's part and the shared one, so a stretch has room once the raise covers that too: from 8.184,
 *  with nothing run since the refusal. */
const raiseComputer = async (server, usd) => {
  const allowances = PARTS.allowances.map((one) => (one.provider === "daytona" ? { ...one, usd: 0.166 + usd } : one));
  const { id } = await sendCommand(server, "run-1", { kind: "raise", body: { capUsd: 28.072 + usd, limits: { ...PARTS, allowances } } });
  return { id, taken: () => until(async () => (await server.commands("run-1", id - 1)).some((row) => row.id === id && row.takenAt !== null), "the raise taken") };
};

test("a raise in the same claim, no bill: what the computer ran is booked, its next stretch held, and the request goes out", async (t) => {
  const run = await besideComputer(t, { then: async ({ server, computer }) => {
    await (await raiseComputer(server, 8.5)).taken();
    computer.runs(40);
  } });
  assert.deepEqual([run.row.state, run.requests.length, run.pauses], ["ended", 2, 0], JSON.stringify(run.row.summary));
  assert.deepEqual(run.said, ["held", "booked", "refused", "paused", "booked", "held"]);
  near(run.view.cost.usd, 11.136, "the reported cost");
  near(run.view.cost.cap_spent_usd, 11.136, "no job fell");
});

test("a raise in the same claim that what the computer ran since leaves too small: its next stretch is refused again, and the run pauses once, never ends", async (t) => {
  // Raised by 8.2: room for a stretch, until the 0.03 of 60 s more is booked.
  const run = await besideComputer(t, { then: async ({ server, computer }) => {
    await (await raiseComputer(server, 8.2)).taken();
    computer.runs(60);
  } });
  assert.deepEqual([run.row.state, run.requests.length, run.pauses], ["parked", 1, 1], JSON.stringify(run.row.summary));
  assert.deepEqual(run.said, ["held", "booked", "refused", "paused", "booked", "refused"]);
  assert.match(run.row.summary, /daytona's allowance has \$8\.29 left/);
  near(run.view.cost.usd, 11.146, "the reported cost: all the computer ran, once");
});

/** Each way the pause can go: the job's bill, or a raise. */
const FREED = [["the job's bill in", ({ costs }) => void (costs[0] = "1"), 1], ["a raise taken", async ({ server }) => (await raiseComputer(server, 8.5)).taken(), 11.07]];
for (const [what, free, count] of FREED) {
  test(`${what}, and the computer can't tell once: it is asked again, and the run goes on with all it ran booked once and its next stretch held`, async (t) => {
    const run = await besideComputer(t, { then: async (given) => {
      await free(given);
      given.computer.fails(1);
      given.computer.runs(40);
    } });
    assert.deepEqual([run.row.state, run.requests.length, run.pauses, run.tried], ["ended", 2, 0, 2], JSON.stringify(run.row.summary));
    assert.deepEqual(run.said, ["held", "booked", "refused", "paused", "booked", "held"]);
    near(run.view.cost.usd, 11.136, "the reported cost: all the computer ran, once");
    near(run.view.cost.cap_spent_usd, count + 0.066, "what the cap counts");
  });

  test(`${what}, and the computer can't tell three times: the run stays paused, and a raise after that has it go on`, async (t) => {
    let parked;
    const run = await besideComputer(t, { then: async (given) => {
      await free(given);
      given.computer.fails(3);
    }, later: [async ({ server }) => {
      parked = await server.runs.get("run-1");
      await raiseComputer(server, 17);
    }] });
    assert.deepEqual([parked.state, run.tried, run.pauses], ["parked", 3, 1], JSON.stringify(parked.summary));
    assert.deepEqual(run.said, ["held", "booked", "refused", "paused"], "no stretch was held for it");
    assert.deepEqual([run.row.state, run.requests.length], ["ended", 2], JSON.stringify(run.row.summary));
  });

  test(`${what}, one computer can't tell and the next is refused: both are asked, and the run pauses`, async (t) => {
    let next = 0;
    const run = await besideComputer(t, { then: async (given) => {
      const { computer, ledger } = given;
      await ledger.pause(computer.refused(), async () => ((next += 1), computer.refused()));
      await free(given);
      computer.fails(3);
    } });
    assert.deepEqual([run.row.state, run.requests.length, run.pauses, run.tried, next], ["parked", 1, 1, 3, 1], JSON.stringify(run.row.summary));
  });

  test(`${what}, and the computer is gone: the run goes on at once, with what it ran booked`, async (t) => {
    const run = await besideComputer(t, { then: async (given) => {
      given.computer.runs(40);
      await given.computer.gone();
      await free(given);
    } });
    assert.deepEqual([run.row.state, run.requests.length, run.pauses, run.tried], ["ended", 2, 0, 1], JSON.stringify(run.row.summary));
    assert.deepEqual(run.said, ["held", "booked", "refused", "paused", "booked"]);
    near(run.view.cost.usd, 11.136, "the reported cost");
  });
}

test("the bill in before the computer's next stretch is asked for: nothing is refused", async (t) => {
  const run = await besideComputer(t, { costs: { 0: "1" } });
  assert.deepEqual(run.said, ["held", "booked", "held"]);
  wentOn(run, 0.046);
});

test("no bill: the run pauses once, in the refused stretch's words", async (t) => {
  const run = await besideComputer(t, {});
  assert.deepEqual([run.asked, run.row.state, run.requests.length, run.pauses], ["paused", "parked", 1, 1]);
  assert.match(run.row.summary, /daytona's allowance has \$0\.12 left/);
  near(run.view.cost.cap_spent_usd, 11.116, "what the cap counts");
});

test("a bill that leaves too little for the stretch: the run pauses once, its words from the count the bill left", async (t) => {
  const run = await besideComputer(t, { then: ({ computer, costs }) => {
    costs[0] = "2.9";
    computer.runs(40);
  } });
  assert.deepEqual([run.row.state, run.requests.length, run.pauses], ["parked", 1, 1]);
  assert.match(run.row.summary, /daytona's allowance has \$0\.10 left/);
  near(run.view.cost.cap_spent_usd, 2.966, "what the cap counts");
});

test("a bill after the pause is written: the count stands, and a raise of the computer's part has the run go on at it", async (t) => {
  const run = await besideComputer(t, { later: [async ({ server, costs }) => {
    costs[0] = "1";
    await raiseComputer(server, 8.5);
  }] });
  assert.deepEqual([run.row.state, run.pauses, run.asks], ["ended", 1, 2], JSON.stringify(run.row.summary));
  near(run.view.cost.cap_spent_usd, run.view.cost.usd, "no job fell");
  near(run.view.cost.usd, 11.116, "the reported cost");
});

test("the runner lost between the refusal and the model's next request: the run's next claim judges the kept refusal on the bill too", async (t) => {
  const run = await besideComputer(t, { askAt: 2, onAsk: (_, { costs, dies }) => {
    costs[0] = "1";
    dies();
    return new Promise(() => {});
  } });
  assert.equal(run.asked, "paused");
  assert.equal(run.posts.length, 1, "the job is not made again");
  wentOn(run, 0.046);
});

test("a stop for good that comes while the kept refusal is judged stands, whatever the bill leaves", async (t) => {
  let ledger;
  const run = await besideComputer(t, { askAt: 2, then: (given) => void ({ ledger } = given), onAsk: async (_, { costs }) => {
    costs[0] = "1";
    await ledger.pause({ refuse: "Stopped for good.", forGood: true });
  } });
  assert.deepEqual([run.row.state, run.requests.length], ["failed", 1], JSON.stringify(run.row.summary));
  assert.match(run.row.summary, /Stopped for good\./);
});

test("a run with no such job pauses at a refused stretch: no question, no second try, no record of final costs", async (t) => {
  const run = await besideComputer(t, { jobs: [], capUsd: 27.766, limits: { ...PARTS, other_usd: 0 }, script: [CALL, { say: "done" }] });
  assert.deepEqual([run.row.state, run.pauses, run.asks], ["parked", 1, 0]);
  assert.deepEqual(run.said, ["held", "booked", "refused", "paused"]);
  assert.ok(!JSON.stringify(run.entries, (_, v) => (typeof v === "bigint" ? String(v) : v)).includes("finalCosts"));
  assert.deepEqual(run.entries.filter(({ kind }) => ["runner.bill", "agentrun.fal.unpriced", "agentrun.fal.rested"].includes(kind)), []);
  assert.equal(run.view.cost.cap_spent_can_fall, false);
});
