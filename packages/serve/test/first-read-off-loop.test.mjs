// A run's first reads of a long text run in the first-read worker (first-read-pool.ts), off the server's event loop:
// whether its input is whole under its cut (store-view.ts inputWhole) and what the person scrubber counts of a text
// (person-text.ts counted). What is served is what an inline read serves. A read the worker refuses (its deadline, its
// failure) fails closed for that read alone, the input withheld or the run's cut not read (CutNotReadYet), and keeps
// nothing, so the next read asks again. Every value is synthetic, made fresh.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";

const { FIRST_READ_CHARS, firstReadBudget, firstReadJobs } = await import("../dist/first-read-pool.js");
const { inputPasses, runViewOverStore } = await import("../dist/store-view.js");
const { personKept, personSaid } = await import("../dist/person-text.js");
const { servedSince } = await import("../dist/store-reads/journal.js");
const { CutNotReadYet, runCutValues } = await import("../dist/run-cut.js");

const stripe = () => `sk_live_${randomBytes(12).toString("hex")}`;
/** An input of about `chars` characters of prose, none of it a held value, and `extra` fields. */
const largeInput = (chars, extra = {}) => ({ message: "Summarize the notes.", notes: Array.from({ length: Math.ceil(chars / 60) }, (_, i) => `note ${i}: the widget order shipped on time and was counted.`).join("\n"), ...extra });
const deps = (held) => ({ origin: "https://run.test", serverSecrets: () => held, sealKey: undefined, keyEnv: () => ({}) });

async function startedRun(store, runId, input) {
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } }).catch(() => {});
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: { input, title: "Notes", place: { mode: "runner" } } });
}

test("a long input is read whole in the first-read worker and served as an inline read serves it: whole when clean, withheld when a held value sits in it", async (t) => {
  const { store } = await storeOn(t);
  const held = stripe();
  const clean = largeInput(2 * FIRST_READ_CHARS);
  await startedRun(store, "run-clean", clean);
  await startedRun(store, "run-held", largeInput(2 * FIRST_READ_CHARS, { key: `use ${held}` }));
  const jobs = firstReadJobs.count;
  assert.deepEqual((await runViewOverStore(store, "run-clean", deps([held]))).view.input, clean);
  assert.equal((await runViewOverStore(store, "run-held", deps([held]))).view.input, null);
  assert.ok(firstReadJobs.count > jobs, "the long inputs were read in the worker");
  const short = { message: "A short question." };
  await startedRun(store, "run-short", short);
  const before = firstReadJobs.count;
  assert.deepEqual((await runViewOverStore(store, "run-short", deps([held]))).view.input, short);
  assert.equal(firstReadJobs.count, before, "a short input is read inline");
});

test("a first read the worker refuses withholds the input for that read alone and keeps nothing: the next read asks again and serves it", async (t) => {
  const { store } = await storeOn(t);
  const budget = firstReadBudget.ms;
  t.after(() => { firstReadBudget.ms = budget; });
  const input = largeInput(2 * FIRST_READ_CHARS);
  await startedRun(store, "run-1", input);
  firstReadBudget.ms = 0;
  assert.equal((await runViewOverStore(store, "run-1", deps([stripe()]))).view.input, null, "refused: withheld");
  firstReadBudget.ms = budget;
  const at = inputPasses.count;
  const held = [stripe()];
  assert.deepEqual((await runViewOverStore(store, "run-1", deps(held))).view.input, input, "the next read asks again");
  assert.deepEqual((await runViewOverStore(store, "run-1", deps(held))).view.input, input);
  assert.equal(inputPasses.count, at + 1, "kept once it was read");
});

test("a person's long text whose count the worker refused leaves the run's cut not read (503, read it again) and its view withheld, keeps nothing; the next read counts it and keeps what it holds", async (t) => {
  const budget = firstReadBudget.ms;
  t.after(() => { firstReadBudget.ms = budget; });
  const key = stripe();
  const password = `Copper${randomBytes(4).toString("hex")}Lumen`;
  // The random body is letters alone about once in 2,560 runs, so such a password is pinned beside it.
  const letters = "CoppercccebacbLumen";
  const text = `${"the notes say the order shipped on time. ".repeat(Math.ceil(FIRST_READ_CHARS / 40))} STRIPE_KEY=${key} and password: ${password} then password: ${letters} then`;
  assert.ok(text.length >= FIRST_READ_CHARS);
  // personSaid alone: the refusal is thrown on, never the whole text held in place of its finds.
  const bare = { origin: {}, runs: {} };
  firstReadBudget.ms = 0;
  await assert.rejects(personSaid(bare, "run-1", [text], servedSince(bare)), { name: "FirstReadUnserved" });
  assert.equal(personKept(bare, "run-1"), undefined, "nothing kept");
  // The run's cut: not read while the count is refused, so the run is withheld rather than served under a cut that
  // misses the password the text holds.
  const { store } = await storeOn(t);
  await startedRun(store, "run-2", { message: text });
  await assert.rejects(runCutValues(deps([]), store, "run-2"), (error) => error instanceof CutNotReadYet && error.status === 503, "refused: the cut is not read, read it again");
  assert.equal((await runViewOverStore(store, "run-2", deps([]))).withheld, true, "and the run's view withheld");
  firstReadBudget.ms = budget;
  const cut = await runCutValues(deps([]), store, "run-2");
  assert.notEqual(cut, "unreadable");
  assert.ok(cut.values.includes(key), "the next read counts it: the key is held");
  assert.ok(cut.values.some((value) => value.includes(password)), "and the password");
  assert.ok(cut.values.includes(letters), "and the password of letters alone");
});

test("overlapping first reads of one run's long input send it to the worker once", async (t) => {
  const { store } = await storeOn(t);
  const held = [stripe()];
  await startedRun(store, "run-alone", largeInput(2 * FIRST_READ_CHARS, { tag: "alone" }));
  await startedRun(store, "run-twice", largeInput(2 * FIRST_READ_CHARS, { tag: "twice" }));
  const a = firstReadJobs.count;
  await runViewOverStore(store, "run-alone", deps(held));
  const alone = firstReadJobs.count - a;
  const b = firstReadJobs.count;
  const passes = inputPasses.count;
  const [one, two] = await Promise.all([runViewOverStore(store, "run-twice", deps(held)), runViewOverStore(store, "run-twice", deps(held))]);
  assert.equal(firstReadJobs.count - b, alone, "two reads at once ask the worker what one read asks");
  assert.equal(inputPasses.count, passes + 1, "the input read once");
  assert.deepEqual(one.view.input, two.view.input);
});
