// A run's rows are rendered once per journal, cut and options (store-reads/journal.ts rendersKept): a run read again with
// nothing changed (a Timeline's one-second tick, its view's) takes the rows it rendered last. These pin what that keeps:
// - an unchanged tick renders nothing, and serves the same page;
// - a secret rotated in (the server's secrets, read for each page) is cut on the very next tick, though the run's journal
//   is unchanged: its cut is a new set, so the rows are rendered and cut again;
// - a new entry renders again;
// - the same journal read with other render options (a server that shows no cost words) renders its own rows, never
//   the rows another set of options rendered: the memo's key holds the options;
// - a run forgotten (a purge or a delete) keeps no render, and a read that holds a caller's own redactor (a `calls` read)
//   is never kept.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { storeOn, T0 } from "./store-helpers.mjs";

const { viewOverStore } = await import("../dist/store-view.js");
const { servedTimelineRows } = await import("../dist/run-timeline-served.js");
const { runTimelines } = await import("../dist/run-reads-over-store.js");
const { forgetServedAnswers, rendersKeptOf, timelineRenders } = await import("../dist/store-reads/journal.js");
const { spendOverStore, spendsRead } = await import("../dist/store-reads/cap.js");

const context = BACKGROUND_CONTEXT;
const ROOT = 1;
// A plain-words value no secret shape takes, so only the server's own secrets cut it: a fake canary, never a key.
const VALUE = ["violet", "harbor", "teaspoon", "meadow"].join("-");

/** Run-1, running and held, its journal naming VALUE in its words and in a call's arguments. */
async function runningRun(t) {
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "First agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Go." }, title: "Memo", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 600_000 });
  const journal = store.journal(claim);
  const entry = async (kind, message) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind, model: [message] } });
  await commitWrites(journal, [
    { type: "conversation", value: { id: ROOT } },
    await entry("pi.user", { role: "user", content: "Check the service.", timestamp: T0 }),
    await entry("pi.assistant", { role: "assistant", stopReason: "tool_use", content: [{ type: "text", text: `Calling it as ${VALUE} now.` }, { type: "toolCall", id: "c1", name: "bash", arguments: { command: `echo ${VALUE}` } }], usage: { cost: { total: 0.01 } }, timestamp: T0 + 1_000 }),
  ], context);
  return { store, journal, entry };
}

/** The server's secrets as a page reads them (each page reads them again), `held` changed between pages by the test. */
function served() {
  const secrets = { held: [] };
  const deps = { serverSecrets: () => secrets.held, keyEnv: () => ({}) };
  const viewDeps = { origin: "https://run.test", serverSecrets: () => secrets.held };
  const timelines = runTimelines({ context, timelineRows: (store, runId, ctx, calls) => servedTimelineRows(deps, store, runId, ctx, calls), runView: (store, runId) => viewOverStore(store, runId, viewDeps) });
  return { secrets, deps, viewDeps, timelines };
}

/** The renders `run` makes (timelineRenders), by run. */
async function rendersOf(run) {
  const renders = [];
  timelineRenders.seen = (runId) => renders.push(runId);
  try {
    return { value: await run(), renders };
  } finally {
    timelineRenders.seen = undefined;
  }
}

test("a secret rotated in is cut on the next tick, though nothing else changed; an unchanged tick renders nothing", async (t) => {
  const { store } = await runningRun(t);
  const { secrets, viewDeps, timelines } = served();
  const first = await timelines.page(store, "run-1", 0, 0, 1_000);
  assert.ok(JSON.stringify(first.rows).includes(VALUE), "not held yet: the rows show it");
  const still = await rendersOf(() => timelines.page(store, "run-1", first.next_after, 0, 1_000));
  assert.equal(still.value.unchanged, true, "nothing changed");
  assert.deepEqual(still.renders, [], "an unchanged tick renders neither the view's rows nor the Timeline's");
  // The secret rotated in: the server holds it now. The journal, the run and its claim are as they were.
  secrets.held = [VALUE];
  const next = await rendersOf(() => timelines.page(store, "run-1", first.next_after, 0, 1_000));
  assert.equal(next.value.unchanged, false, "the cut rows are a change");
  assert.ok(next.renders.length > 0, "its rows are rendered again under the new cut");
  assert.ok(!JSON.stringify(next.value.rows).includes(VALUE), "the next tick's changed rows are cut");
  const whole = await timelines.page(store, "run-1", 0, 0, 1_000);
  assert.ok(whole.rows.length > 0 && !JSON.stringify(whole.rows).includes(VALUE), "no row of the page shows it");
  assert.ok(!JSON.stringify(await viewOverStore(store, "run-1", viewDeps)).includes(VALUE), "nor does the run's view");
});

test("a new entry renders the rows again, with it among them", async (t) => {
  const { store, journal, entry } = await runningRun(t);
  const { timelines } = served();
  const first = await timelines.page(store, "run-1", 0, 0, 1_000);
  await commitWrites(journal, [await entry("pi.assistant", { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Fresh words." }], usage: { cost: { total: 0.01 } }, timestamp: T0 + 2_000 })], context);
  const next = await rendersOf(() => timelines.page(store, "run-1", first.next_after, 0, 1_000));
  assert.ok(next.renders.length > 0, "rendered again");
  assert.ok(next.value.rows.some((row) => row.text === "Fresh words."), `the new entry's row is served: ${JSON.stringify(next.value.rows.map((row) => [row.kind, row.text]))}`);
});

test("the same journal read with other render options renders its own rows, never the rows kept for another's", async (t) => {
  const { store } = await runningRun(t);
  const { deps } = served();
  const usage = (rows) => rows.find((row) => row.kind === "usage")?.summary;
  // A server that shows no cost words reads it first: its rows are kept under its options.
  const plain = await servedTimelineRows({ ...deps, costWords: false }, store, "run-1", context);
  assert.equal(usage(plain), "1 model request");
  // The same journal, the same cut, read with cost words: its own render, with them.
  const worded = await rendersOf(() => servedTimelineRows(deps, store, "run-1", context));
  assert.ok(worded.renders.length > 0, "another set of options is rendered, not taken from the other's kept rows");
  assert.equal(usage(worded.value), "Cost so far: $0.0100 over 1 model request");
  assert.equal(rendersKeptOf(store).keys.filter((key) => key.startsWith("run-1\0")).length, 2, "each set of options keeps its own rows");
  // Each read again takes its own kept rows, and renders nothing.
  const again = await rendersOf(async () => [await servedTimelineRows({ ...deps, costWords: false }, store, "run-1", context), await servedTimelineRows(deps, store, "run-1", context)]);
  assert.deepEqual(again.renders, []);
  assert.deepEqual(again.value.map(usage), ["1 model request", "Cost so far: $0.0100 over 1 model request"]);
});

test("a run forgotten keeps no render; a read with a caller's own redactor (a calls read) is never kept", async (t) => {
  const { store } = await runningRun(t);
  const { deps } = served();
  await servedTimelineRows(deps, store, "run-1", context);
  assert.ok(rendersKeptOf(store).keys.some((key) => key.startsWith("run-1\0")), "the read's render is kept");
  forgetServedAnswers(store, "run-1");
  assert.deepEqual(rendersKeptOf(store).keys.filter((key) => key.startsWith("run-1\0")), [], "forgotten with the run's texts");
  assert.equal(rendersKeptOf(store).bytes, 0);
  const calls = await rendersOf(async () => {
    await servedTimelineRows(deps, store, "run-1", context, true);
    await servedTimelineRows(deps, store, "run-1", context, true);
  });
  assert.equal(calls.renders.length, 2, "each calls read renders: its own redactors are no cut's");
});

test("rows read from the memo are byte-equal to rows rendered fresh", async (t) => {
  const { store } = await runningRun(t);
  const { deps } = served();
  const fresh = await servedTimelineRows(deps, store, "run-1", context);
  const again = await rendersOf(() => servedTimelineRows(deps, store, "run-1", context));
  assert.deepEqual(again.renders, [], "taken from the memo");
  assert.equal(JSON.stringify(again.value), JSON.stringify(fresh));
  const { store: other } = await runningRun(t);
  assert.equal(JSON.stringify(await servedTimelineRows(deps, other, "run-1", context)), JSON.stringify(fresh), "the same as another store's first render");
});

test("what a kept render costs counts every string its rows hold, a long tool name and call id among them", async (t) => {
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "First agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Go." }, title: "Memo", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 600_000 });
  const journal = store.journal(claim);
  // A writer's own names, uncapped by the renderer: the bound has to see them.
  const name = "t".repeat(60_000);
  const callId = "c".repeat(60_000);
  await commitWrites(journal, [
    { type: "conversation", value: { id: ROOT } },
    { type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind: "pi.user", model: [{ role: "user", content: "Go.", timestamp: T0 }] } },
    { type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "tool_use", content: [{ type: "toolCall", id: callId, name, arguments: {} }], usage: { cost: { total: 0.01 } }, timestamp: T0 + 1_000 }] } },
  ], context);
  const rows = await servedTimelineRows(served().deps, store, "run-1", context);
  const held = rows.filter((row) => row.tool_name === name && row.tool_use_id === callId).length;
  assert.ok(held >= 1, "a row keeps the name and the call id whole");
  const { bytes } = rendersKeptOf(store);
  assert.ok(bytes >= held * 2 * (name.length + callId.length), `counted ${bytes} bytes for ${held} such rows`);
});

test("a running run's spend is summed once per journal revision: an unchanged read sums none, a new entry sums again", async (t) => {
  const { store, journal, entry } = await runningRun(t);
  const { viewDeps, timelines } = served();
  const sums = [];
  spendsRead.seen = (runId) => sums.push(runId);
  try {
    const first = await timelines.page(store, "run-1", 0, 0, 1_000);
    assert.equal(sums.length, 1, "the first tick sums it once");
    const before = await viewOverStore(store, "run-1", viewDeps);
    await timelines.page(store, "run-1", first.next_after, 0, 1_000);
    assert.equal(sums.length, 1, "read again unchanged, by the view and a tick: no sum");
    await commitWrites(journal, [await entry("pi.assistant", { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "More." }], usage: { cost: { total: 0.02 } }, timestamp: T0 + 2_000 })], context);
    const after = await viewOverStore(store, "run-1", viewDeps);
    assert.equal(sums.length, 2, "a new entry sums again");
    assert.equal(before.cost?.usd, 0.01, `before: ${JSON.stringify(before.cost)}`);
    assert.equal(after.cost?.usd, 0.03, `after: ${JSON.stringify(after.cost)}`);
  } finally {
    spendsRead.seen = undefined;
  }
});

test("reads of one journal revision at once share one sum: a second reader waits on the sum under way", async (t) => {
  const { store, journal, entry } = await runningRun(t);
  // Past TIMELINE_YIELD_EVERY entries, so the sum yields while it runs and the readers overlap it.
  const more = [];
  for (let i = 0; i < 300; i++) more.push(await entry("pi.user", { role: "user", content: `Line ${i}.`, timestamp: T0 + 2_000 + i }));
  await commitWrites(journal, more, context);
  const sums = [];
  spendsRead.seen = (runId) => sums.push(runId);
  try {
    const both = await Promise.all([spendOverStore(store, "run-1", context), spendOverStore(store, "run-1", context), viewOverStore(store, "run-1", served().viewDeps)]);
    assert.equal(sums.length, 1, `one sum for three readers at once: ${sums.length}`);
    assert.equal(both[0].usd, 0.01);
    assert.equal(both[1].usd, 0.01);
    assert.equal(both[2].cost?.usd, 0.01);
  } finally {
    spendsRead.seen = undefined;
  }
});

test("overlapping renders join only for the same cut and generation, and cannot refill a forgotten slot", async (t) => {
  const { store, journal } = await runningRun(t);
  const { rowCutsOnce, runTimeline, servedSince } = await import("../dist/store-reads/journal.js");
  const { journalRecords } = await import("../dist/runner/journal-reader.js");
  const records = await journalRecords(journal, context);
  const read = (values) => runTimeline(store, "run-1", context, rowCutsOnce(store, "run-1", { values }, servedSince(store)), records);
  const { renders, value } = await rendersOf(async () => {
    const together = [read([]), read([]), read([VALUE])];
    forgetServedAnswers(store, "run-1");
    return Promise.all(together);
  });
  assert.equal(renders.length, 2);
  assert.notEqual(value[0], value[1]);
  assert.deepEqual(value[0], value[1]);
  assert.ok(JSON.stringify(value[0]).includes(VALUE));
  assert.ok(!JSON.stringify(value[2]).includes(VALUE));
  assert.equal(rendersKeptOf(store).bytes, 0);
  assert.equal((await rendersOf(() => read([]))).renders.length, 1);
});
