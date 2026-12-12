// Whether a run's view serves its input (store-view.ts inputWhole: its cut leaves the input exactly as given) is read
// once per run and held value set, and kept without any text of the input: a run's input never changes once its launch
// is written. Many runs with large inputs, read in turn, stay within the served-slot bound and are not read whole again.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";

const { forgetServed, inputPasses, runViewOverStore } = await import("../dist/store-view.js");
const { answerBudget } = await import("../dist/store-reads/journal.js");

const KEY = ["Zq8V", "bN3x", "LmT6", "pR2w", "Yk9H", "sD4f"].join("");
/** An input of about `chars` characters of prose, none of it a held value. */
const largeInput = (chars) => ({ message: "Summarize the notes.", notes: Array.from({ length: Math.ceil(chars / 60) }, (_, i) => `note ${i}: the widget order shipped on time and was counted.`).join("\n") });

async function startedRun(store, runId, input) {
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } }).catch(() => {});
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: { input, title: "Notes", place: { mode: "runner" } } });
}
const deps = (held) => ({ origin: "https://run.test", serverSecrets: () => held, sealKey: undefined, keyEnv: () => ({}) });

test("many runs with large inputs read in turn: each input is read whole once, and every later round reads none, under a served-slot bound smaller than their inputs", async (t) => {
  const { store } = await storeOn(t);
  const budget = answerBudget.bytes;
  t.after(() => { answerBudget.bytes = budget; });
  const input = largeInput(200_000);
  // Room for two of these inputs as text (2 bytes a character): a slot that kept the input would push the others out.
  answerBudget.bytes = 2 * 2 * JSON.stringify(input).length;
  const ids = Array.from({ length: 6 }, (_, i) => `run-${i}`);
  for (const id of ids) await startedRun(store, id, input);
  const at = inputPasses.count;
  for (const id of ids) assert.deepEqual((await runViewOverStore(store, id, deps([KEY]))).view.input, input, `${id} served whole`);
  assert.equal(inputPasses.count, at + ids.length, "the first round reads each input once");
  for (let round = 0; round < 2; round++) for (const id of ids) assert.deepEqual((await runViewOverStore(store, id, deps([KEY]))).view.input, input);
  assert.equal(inputPasses.count, at + ids.length, "later rounds read none whole again");
});

test("an input's verdict is read again when the held value set moves, and after a forget; an input holding a held value is never served", async (t) => {
  const { store } = await storeOn(t);
  const secret = `Lumen${randomBytes(8).toString("hex")}`;
  await startedRun(store, "run-a", { message: "Summarize the notes, please." });
  await startedRun(store, "run-b", { message: `Use ${secret} to sign in, then summarize.` });
  let at = inputPasses.count;
  assert.ok((await runViewOverStore(store, "run-a", deps([KEY]))).view.input);
  assert.ok((await runViewOverStore(store, "run-a", deps([KEY]))).view.input);
  assert.equal(inputPasses.count, at + 1, "same held set: read once");
  assert.ok((await runViewOverStore(store, "run-a", deps([KEY, secret]))).view.input);
  assert.equal(inputPasses.count, at + 2, "a held value added: read again");
  assert.deepEqual(forgetServed(store, "run-a").includes("input run-a"), true);
  at = inputPasses.count;
  await runViewOverStore(store, "run-a", deps([KEY, secret]));
  assert.equal(inputPasses.count, at + 1, "forgotten: read again");
  assert.equal((await runViewOverStore(store, "run-b", deps([KEY, secret]))).view.input, null, "an input holding a held value is withheld");
  assert.equal((await runViewOverStore(store, "run-b", deps([KEY, secret]))).view.input, null, "and stays withheld when read from what was kept");
});
