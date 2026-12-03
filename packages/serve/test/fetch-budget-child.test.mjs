// A run's own process (run-child.ts) asks its runner for web_fetch's budget (fetch-budget.ts askBudgetsVia) in place of
// counting itself. This file is a process of its own: askBudgetsVia sets the process's asker for good, as a run's
// process does once, and the other cases count in this process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { admitFetchOf, askBudgetsVia } from "../dist/fetch-budget.js";

const HOST = "public.example";

test("a run's own process asks its runner: the runner's words refuse the read, its none admits it, and anything else is a failure", async () => {
  const asked = [];
  let answer = null;
  askBudgetsVia(async (host) => (asked.push(host), answer));
  const admit = admitFetchOf("ignored: the runner counts the claim's run");
  assert.equal(await admit(HOST), undefined);
  answer = undefined;
  assert.equal(await admit(HOST), undefined);
  answer = "this run reached web_fetch's limit";
  assert.equal(await admit(HOST), answer);
  answer = { not: "words" };
  await assert.rejects(admit(HOST), /neither words nor nothing/);
  assert.deepEqual(asked, [HOST, HOST, HOST, HOST]);
});
