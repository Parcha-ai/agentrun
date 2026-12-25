// What a pi run's summary costs, and what a crash or a cap makes of one (runner/compaction.ts): booked once at its own
// usage; not sent when the cap has too little left, the run resting until a raise; made again after a lost runner, the
// conversation then holding one summary and every message once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { seen, sized } from "./fixtures/faux-compacts.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, follow, serve } from "./support.mjs";

const { journalEntries } = await import("../dist/runner/journal-reader.js");

const FAUX = new URL("./fixtures/faux-compacts.mjs", import.meta.url).pathname;
const SETTLED = ["completed", "failed", "cancelled", "input_required"];
const PRICE = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const CRASHABLE = { leaseMs: 1_500, renewEveryMs: 300, stopMarginMs: 300, pollMs: 20, commandPollMs: 30 };
const shape = (window, steps, held) => sized({ contextWindow: window, maxTokens: 32_000, cost: PRICE, step: Math.floor(window / 20), steps, held });
/** Steps enough for one summary, and too few for a second. */
const STEPS = 14;
async function run(t, window, { steps = window === 32_000 ? STEPS : 18, cap, held, timing } = {}) {
  shape(window, steps, held);
  await serverStoreOnTarget();
  const served = await serve(t, { faux: FAUX, ...(timing ? { runnerTiming: timing } : {}) });
  assert.equal((await served.api("POST", "/agents", agent("long"))).status, 201);
  const { status, body } = await served.api("POST", "/agents/long/runs", { input: { content: "Work through it." }, ...(cap === undefined ? {} : { max_cost_usd: cap }) });
  assert.ok(status < 300, JSON.stringify(body));
  return { ...served, id: body.run_id, view: async () => (await served.api("GET", `/runs/${body.run_id}`)).body };
}

/** The run's records, on either store. */
async function entriesOf(store, id) {
  const run = await store.runs.get(id);
  return journalEntries(store.journal({ runId: id, runner: "reader", epoch: run.epoch, until: 0, from: run.state }), BACKGROUND_CONTEXT);
}
/** Each request the run's records hold, by turn: what it was held at, and what it was booked at, each booking its own. */
async function requestsOf(store, id) {
  const entries = await entriesOf(store, id);
  const booked = entries.filter((entry) => entry.kind === "runner.turn").map((entry) => entry.data);
  return entries.filter((entry) => entry.kind === "runner.request").map(({ data: one }) => ({ turn: one.turn, summary: one.unanswered === true, heldUsd: one.heldUsd, booked: booked.filter((turn) => turn.turn === one.turn) }));
}
const compactions = async (store, id) => (await entriesOf(store, id)).filter((entry) => entry.kind === "pi.compaction").length;
const results = async (store, id) => (await entriesOf(store, id)).filter((entry) => entry.kind === "pi.tool-result").length;

const summaries = () => seen.filter((one) => one.summary);

for (const window of [32_000, 128_000]) {
  test(`a summary on a window of ${window} is booked once, at its own usage; one the cap has too little left for is not sent, the run rests with nothing held, and a raise goes on`, { timeout: 120_000 }, async (t) => {
    const w = await run(t, window, { cap: 100 });
    await follow(w.api, w.id, SETTLED, { deadlineMs: 50_000 });
    const all = await requestsOf(w.store, w.id);
    const made = all.findIndex((one) => one.summary);
    assert.deepEqual([all.filter((one) => one.summary).length, summaries().length], [1, 1], JSON.stringify(all));
    for (const one of all) assert.equal(one.booked.length, 1, `booked once: ${JSON.stringify(one)}`);
    const [{ usd, usage }] = all[made].booked;
    assert.equal(usage.input, summaries()[0].tokens, "at the tokens its own request came with");
    assert.ok(usd > 0 && Math.abs(usd - (usage.input + usage.output) / 1e6) < 1e-9, `at their price: ${usd}`);
    const total = all.reduce((sum, one) => sum + one.booked[0].usd, 0);
    assert.ok(Math.abs((await w.view()).cost.usd - total) < 1e-6, "the run's cost counts it once");

    // The same run under a cap that leaves half of what the summary is held at.
    const before = all.slice(0, made).reduce((sum, one) => sum + one.booked[0].usd, 0);
    const c = await run(t, window, { cap: before + all[made].heldUsd / 2 });
    await follow(c.api, c.id, SETTLED, { deadlineMs: 50_000 });
    const rests = await c.view();
    assert.deepEqual([rests.status, rests.pending?.kind, rests.pending?.held_usd], ["input_required", "budget", 0], JSON.stringify(rests.pending));
    assert.match(rests.pending.said, /^Not sent: this run has spent /);
    assert.equal(summaries().length, 0, "the summary was not sent");
    assert.equal(seen.length, made, "nor anything after it");
    assert.ok(Math.abs(rests.cost.usd - before) < 1e-6, `spent what its steps cost: ${rests.cost.usd}`);
    assert.equal((await c.api("PATCH", `/runs/${c.id}`, { max_cost_usd: 100 })).body.resumed, true);
    await follow(c.api, c.id, ["completed", "failed", "cancelled"], { deadlineMs: 50_000 });
    const on = await c.view();
    assert.equal(on.status, "completed", JSON.stringify(on.error));
    assert.ok(summaries().length >= 1, "the raise let the summary go");
    assert.equal(await compactions(c.store, c.id), summaries().length, "each summary made is in the conversation once");
    for (const one of await requestsOf(c.store, c.id)) assert.equal(one.booked.length, 1, `booked once: ${JSON.stringify(one)}`);
  });
}

test("a runner lost while a summary is made: the next makes it again, the conversation holds one, and no step is lost or run twice", { timeout: 120_000 }, async (t) => {
  let reached;
  const out = new Promise((resolve) => { reached = resolve; });
  const w = await run(t, 32_000, { cap: 100, timing: CRASHABLE, held: (n) => (n === 1 ? (reached(), new Promise(() => {})) : undefined) });
  await out;
  const before = await results(w.store, w.id);
  assert.ok(before > 0 && before < STEPS, `in the middle of its work: ${before}`);
  await w.crashRunner();
  await follow(w.api, w.id, SETTLED, { deadlineMs: 90_000 });
  const ended = await w.view();
  assert.equal(ended.status, "completed", JSON.stringify(ended.error));
  assert.deepEqual([summaries().length, await compactions(w.store, w.id)], [2, 1], "asked for twice, held once");
  assert.equal(await results(w.store, w.id), STEPS, "every step once");
  const all = await requestsOf(w.store, w.id);
  assert.equal(all.length, STEPS + 1 + 2, "no step's request was made twice");
  for (const one of all) assert.equal(one.booked.length, 1, `booked once: ${JSON.stringify(one)}`);
  const [cut, made] = all.filter((one) => one.summary);
  assert.equal(cut.booked[0].cut, true, "the lost one counts against the cap at what it was held at");
  assert.equal(cut.booked[0].bookedUsd, cut.heldUsd);
  assert.ok(made.booked[0].usd < made.heldUsd, "the one made, at its own usage");
});
