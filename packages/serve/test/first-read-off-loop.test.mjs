// A run's first reads of a long text run in the first-read worker (first-read-pool.ts), off the server's event loop:
// whether its input is whole under its cut (store-view.ts inputWhole) and what the person scrubber counts of a text
// (person-text.ts counted). What is served is what an inline read serves. A read the worker refuses (its deadline, its
// failure) fails closed for that read alone, the input withheld or the text held whole, and keeps nothing, so the next
// read asks again. Every value is synthetic, made fresh.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";

const { FIRST_READ_CHARS, firstReadBudget, firstReadJobs } = await import("../dist/first-read-pool.js");
const { inputPasses, runViewOverStore } = await import("../dist/store-view.js");
const { personKept, personSaid } = await import("../dist/person-text.js");
const { servedSince } = await import("../dist/store-reads/journal.js");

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

test("a person's long text whose count the worker refused is held whole for that read and not kept; the next read counts it and keeps what it holds", async (t) => {
  const budget = firstReadBudget.ms;
  t.after(() => { firstReadBudget.ms = budget; });
  const store = { origin: {}, runs: {} };
  const key = stripe();
  const text = `${"the notes say the order shipped on time. ".repeat(Math.ceil(FIRST_READ_CHARS / 40))} STRIPE_KEY=${key} and then`;
  assert.ok(text.length >= FIRST_READ_CHARS);
  firstReadBudget.ms = 0;
  assert.deepEqual(await personSaid(store, "run-1", [text], servedSince(store)), [text], "refused: the whole text held, failing closed");
  assert.equal(personKept(store, "run-1"), undefined, "and nothing kept");
  firstReadBudget.ms = budget;
  assert.deepEqual(await personSaid(store, "run-1", [text], servedSince(store)), [key]);
  assert.deepEqual(personKept(store, "run-1")?.values, [key], "counted, and kept");
});
