// A person's message joins a turn that then ends with no answer: the model is asked once to go on, and when it says nothing
// again the run ends as it is: with the wake it set on itself, and the file it wrote before that message. A run nobody else wrote in fails with no answer, as ever.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { dueWake, runEntries, server } from "./goes-on-support.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { follow, scratch } from "./support.mjs";
import { until } from "./trigger-support.mjs";

const CONTINUE = "Your last turn ended without an answer. If the task is not finished, finish it with your tools first. Then reply with your final answer.";
const later = (times) => ["wake", { action: "set", reason: "Look again.", ...times }];

/** A run that makes `calls`, holds its answer until the message has joined, and then says nothing, whatever comes. */
async function silent(t, calls, { joins = true } = {}) {
  await serverStoreOnTarget();
  const at = await server(t);
  const gate = join(await scratch(t), "go");
  const run = await at.start("keeper", { more: `\nCalls ${JSON.stringify(calls)}\nWait for ${gate}\nSay nothing.`, tools: ["wake", "write"] });
  await until(async () => (await runEntries(at.store, run)).filter(({ kind }) => kind === "pi.tool-result").length >= calls.length, 60_000, "its calls are done");
  if (joins) assert.equal((await at.api("POST", `/runs/${run}/messages`, { content: "And the date?" })).status, 202);
  await writeFile(gate, "");
  await follow(at.api, run, ["completed", "failed", "input_required"], { deadlineMs: 55_000 });
  const view = (await at.api("GET", `/runs/${run}`)).body;
  const asks = (await at.api("GET", `/runs/${run}/timeline`)).body.rows.filter((row) => row.text === CONTINUE).length;
  return { ...at, run, view, asks };
}

for (const [what, times] of [["once", { in_s: 3600 }], ["again and again", { every_s: 3600 }]]) {
  test(`a run that set a wake ${what}, a message in its turn and no answer to either asking: it ends as it is, its wake stands and comes`, { timeout: 180_000 }, async (t) => {
    const at = await silent(t, [later(times)]);
    assert.deepEqual([at.view.status, at.asks, typeof at.view.wake?.at], ["completed", 1, "string"], JSON.stringify(at.view));
    const became = await dueWake(at, "keeper", at.run);
    await until(async () => (await became())[0] !== "due", 60_000, "what became of the wake");
    assert.deepEqual(await became(), ["sent", null]);
  });
}

test("a run that wrote its report before a message joined, and gave no answer to either asking, is completed with its report", { timeout: 120_000 }, async (t) => {
  const at = await silent(t, [["write", { path: "report.md", content: "# Prices\n\nAll current.\n" }]]);
  assert.deepEqual([at.view.status, at.asks], ["completed", 1], JSON.stringify(at.view));
  assert.match(JSON.stringify((await at.api("GET", `/runs/${at.run}/files`)).body), /"report\.md"/);
});

test("a run nobody else wrote in fails with no answer when it says nothing again", { timeout: 120_000 }, async (t) => {
  const at = await silent(t, [["write", { path: "report.md", content: "# Prices\n" }]], { joins: false });
  assert.deepEqual([at.view.status, at.asks, at.view.error?.details], ["failed", 1, { reason: "no_answer" }], JSON.stringify(at.view));
});
