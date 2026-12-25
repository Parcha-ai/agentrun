// What a run's cut holds when the person scrubber can't count a person's words, or counts a text it can't cut whole
// (person-text.ts saidOf, run-cut.ts runCutValues). A count refused for a reason that passes (the scrub's time budget, the
// first-read worker's deadline) answers "read it again" (503, CutNotReadYet) and the run's view is served withheld. A
// scrubber that failed (ScrubFailed) withholds the run, says so once, and asks no client to retry. A count whose cut
// text would still hold a find (`blocked`) holds what it found and the whole text. Nothing failed is kept. Every value
// is synthetic, made fresh.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";

const { personClean, personCountOf, personScrubLog, saidOf } = await import("../dist/person-text.js");
const { CutNotReadYet, runCutValues } = await import("../dist/run-cut.js");
const { StoreDeadline } = await import("../dist/store/store.js");
const { runViewOverStore, withheldOverStore } = await import("../dist/store-view.js");
const { ScrubOverBudget } = await import("../dist/secret-cut.js");
const { ScrubFailed } = await import("../dist/first-read.js");
const { servedSince } = await import("../dist/store-reads/journal.js");
const { redactedAnswer } = await import("../dist/key-refusal.js");
const { scrubberCheckLine } = await import("../dist/scrubber-check.js");

const stripe = () => `sk_live_${randomBytes(12).toString("hex")}`;
const deps = (held) => ({ origin: "https://run.test", serverSecrets: () => held, sealKey: undefined, keyEnv: () => ({}) });
async function startedRun(store, runId, input) {
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } }).catch(() => {});
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: { input, title: "Notes", place: { mode: "runner" } } });
}
/** `inline` as the inline count for the length of `t`. */
function countWith(t, inline) {
  const was = personCountOf.inline;
  personCountOf.inline = inline;
  t.after(() => { personCountOf.inline = was; });
  return () => { personCountOf.inline = was; };
}

test("the file visibility guard propagates a store deadline while rechecking the run row", async () => {
  let reads = 0;
  const runs = {
    async get() {
      if (++reads > 1) throw new StoreDeadline(10);
      return {};
    },
    async launch() { return { body: {}, sealed: null, census: null }; },
  };
  await assert.rejects(withheldOverStore({ runs }, "busy", deps([])), StoreDeadline);
});

test("a blocked count holds the values it found and the whole text: an answer that quotes one found value alone has it cut", async () => {
  const key = stripe();
  const text = `deploy with STRIPE_KEY=${key} and the rest the cut can't clean`;
  const at = text.indexOf(key);
  const held = await saidOf(text, async () => ({ cuts: [{ kind: "stripe", start: at, end: at + key.length }], blocked: true }));
  assert.ok(held.includes(key), "the found value is held");
  assert.ok(held.includes(text), "and the whole text");
  const answer = redactedAnswer(`the key you gave was ${key}, use it`, held);
  assert.ok(!answer.includes(key), "an answer quoting the found value alone has it cut");
});

test("a count past the scrub's time budget makes the run's cut not read in time: 503 to read again, on the run's own read too; a start's or a message's view is withheld; nothing kept", async (t) => {
  const { store } = await storeOn(t);
  const key = stripe();
  await startedRun(store, "run-busy", { message: `here is my password: Copper${randomBytes(3).toString("hex")}Lumen and STRIPE_KEY=${key}` });
  const restore = countWith(t, async () => { throw new ScrubOverBudget(); });
  await assert.rejects(runCutValues(deps([]), store, "run-busy"), (error) => error instanceof CutNotReadYet && error.status === 503 && error.headers["retry-after"] === "5" && error.body("r").error.retryable === true);
  // The run's own read says so: a run that ended would else read as ended with nothing to show.
  await assert.rejects(runViewOverStore(store, "run-busy", deps([])), (error) => error instanceof CutNotReadYet && error.status === 503);
  const read = await runViewOverStore(store, "run-busy", deps([]), false);
  assert.equal(read.withheld, true, "a start or a message is answered, its view withheld");
  // A read guard (file reads, export) keeps it: 503 to read again, never withheld, which its route refuses as a sign-in's 403.
  await assert.rejects(withheldOverStore(store, "run-busy", deps([])), (error) => error instanceof CutNotReadYet && error.status === 503);
  restore();
  const cut = await runCutValues(deps([]), store, "run-busy");
  assert.ok(cut.values.includes(key), "the next read counts it: nothing failed was kept");
});

test("a scrubber that failed withholds the run (its cut unreadable), says so once in words that never quote the text, and asks no retry", async (t) => {
  const { store } = await storeOn(t);
  const secret = stripe();
  await startedRun(store, "run-down-1", { message: `my key is ${secret}` });
  await startedRun(store, "run-down-2", { message: `my other key is ${stripe()}` });
  const lines = [];
  const write = personScrubLog.write;
  personScrubLog.write = (line) => lines.push(line);
  t.after(() => { personScrubLog.write = write; });
  const restore = countWith(t, async (text) => { throw new Error(`secretlint could not load while reading ${text}`); });
  assert.equal(await runCutValues(deps([]), store, "run-down-1"), "unreadable");
  assert.equal(await runCutValues(deps([]), store, "run-down-2"), "unreadable");
  assert.equal(lines.length, 1, "said once for the same failure");
  assert.match(lines[0], /person_scrub_failed/);
  assert.match(lines[0], /level=error/);
  assert.ok(!lines[0].includes(secret) && !lines[0].includes("my key"), "never the text");
  restore();
  const cut = await runCutValues(deps([]), store, "run-down-1");
  assert.ok(cut.values.includes(secret), "a scrubber that recovers counts it on the next read");
});

test("an input whose clean check failed or was refused is withheld for that read and not kept", async (t) => {
  const store = { origin: {}, runs: {} };
  const input = { message: `summarize the notes ${randomBytes(4).toString("hex")}` };
  const restore = countWith(t, async () => { throw new ScrubOverBudget(); });
  assert.equal(await personClean(store, "run-1", input, servedSince(store)), false, "refused: withheld");
  restore();
  assert.equal(await personClean(store, "run-1", input, servedSince(store)), true, "the next read checks again");
  // Another input: a count made is kept by its text, so run-1's would answer.
  const other = { message: `summarize the minutes ${randomBytes(4).toString("hex")}` };
  const restoreAgain = countWith(t, async () => { throw new Error("rule threw"); });
  assert.equal(await personClean(store, "run-2", other, servedSince(store)), false, "failed: withheld");
  restoreAgain();
  assert.equal(await personClean(store, "run-2", other, servedSince(store)), true, "and not kept either");
});

test("a server's start checks the scrubber: ok when it counts a synthetic key, an error line naming what failed when it can't", async () => {
  assert.match(await scrubberCheckLine(), /scrubber_check .*ok=true/);
  const failed = await scrubberCheckLine(async () => { throw new ScrubFailed("Error"); });
  assert.match(failed, /level=error/);
  assert.match(failed, /ok=false/);
  assert.match(await scrubberCheckLine(async () => ({ cuts: [] })), /ok=false/);
});
