// A capped run whose model calls fal for a job the gateway limits to its hold (FAL_COUNT_LIMIT_HEADER), whole:
// the adapter loop, the runner, the store and the fal tool. The provider's figure past the cap does not end the run, and
// no read of the run gives that figure as its cost; one without the limit still ends it, as before.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { localWorkspace } from "../dist/workspace/index.js";
import { FAL_COST_HEADER, FAL_COUNT_LIMIT_HEADER, FAL_COUNT_AT_HOLD, FAL_PRICING_PATH, falTool } from "../dist/fal-gateway.js";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { startRunner } from "../dist/runner/runner.js";
import { runUsageOverStore } from "../dist/run-usage.js";
import { traceSpans } from "../dist/run-trace.js";
import { viewOverStore } from "../dist/store-view.js";
import { timelineOf } from "../dist/timeline/index.js";
import { cap, rootEntries } from "./adapter-pi-cap-support.mjs";
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { sendCommand } from "../dist/runner/commands.js";
import { queue, release, STEADY_LEASE, stores, until } from "./runner-support.mjs";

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
 *  after another, then answers. `during(server)` acts once the first job is out. */
async function cappedRun(t, { capUsd = 8, jobs, during, held = false }) {
  const dir = mkdtempSync(join(tmpdir(), "fal-count-limit-run-"));
  const db = await stores({ runners: 1, time: () => Date.now() });
  await queue(db.server, "run-1");
  const answers = [];
  const posts = [];
  const requests = [];
  const gateway = `https://gateway-count-limit-${(bases += 1)}.invalid`;
  const idOf = (n) => `6d1e2f30-2b5c-4e7d-9f80-9b0c1d2e3f0${n}`;
  const hooks = { beforeIntent: async () => {}, beforeResult: async () => {} };
  const spec = piAdapterSpec({ script: [...jobs.map(() => ({ call: "fal" })), { say: "done" }], tools: { fal: { name: "fal", run() { assert.fail(); } } }, hooks }, { requests });
  let out;
  let done = false;
  const sent = new Promise((resolve) => { out = resolve; });
  const createLoop = createAdapterLoop(async (claim, run) => {
    const base = await spec(claim, run);
    const falDeps = {
      runId: claim.runId, base: gateway, key: () => "fixture", models: [MODEL], prices: { prices: new Map() }, lengths: NO_DEFAULT,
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
        if (String(url).endsWith("/status")) return Response.json({ status: held && !done ? "IN_PROGRESS" : "COMPLETED" });
        const n = Number(String(url).at(-1));
        return Response.json({ file: { url: MADE }, usage: { cost: jobs[n].bill } }, { headers: jobs[n].result ?? {} });
      },
    };
    const tool = falTool(() => falDeps, [MODEL], "gateway", falDeps.prices, undefined, false, false, run.falDelivery);
    const call = async (_, context) => {
      const done = await tool.execute({ model: MODEL, input: INPUT }, { callId: context.callId }, { abortSignal: context.signal });
      answers.push(done.details);
      return { text: JSON.stringify(done.details) };
    };
    return {
      ...base, modelKey: { fresh: async () => {}, everHeld: () => true }, release: async () => {},
      cap: { capUsd, park: (refusal) => cap.parkOf(refusal, capUsd), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf },
      runCap: { capUsd: () => capUsd, modelOf: () => MODEL_AT_ZERO },
      session: { ...base.session, tools: [{ ...base.session.tools[0], call }] },
    };
  });
  const runner = startRunner({ store: db.runners[0], createLoop, name: "runner-a", ...STEADY_LEASE, pollMs: 10, commandPollMs: 20 });
  t.after(async () => {
    await runner.close();
    await release(db);
    rmSync(dir, { recursive: true, force: true });
  });
  if (during) await sent.then(() => during(db.server));
  const row = await until(async () => {
    const at = await db.server.runs.get("run-1");
    return ["ended", "failed", "stopped", "parked"].includes(at.state) && at.runner === null ? at : undefined;
  }, "settled run", 40_000);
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
  return { row, usage, view, trace: traceSpans(rows, entries), lines: (usage?.lines ?? []).filter((l) => l.meter === "tools"), answers, posts, requests, rows };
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
