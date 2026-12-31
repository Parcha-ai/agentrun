import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { Fenced } from "../dist/store/index.js";
import { bookCutRequests } from "../dist/runner/book-cut.js";
import { journalEntries } from "../dist/runner/journal-reader.js";
import { journalTarget } from "../dist/runner/run-child-host.js";
import { ClaimLost } from "../dist/runner/runner.js";
import { runCostOf } from "../dist/runner/metrics.js";
import { until } from "./runner-support.mjs";
import { agent, serve, whenFree } from "./support.mjs";

test("a child adapter's fenced answer survives its process and the next runner books it once", { timeout: 90000 }, async t => {
  let loop, pid, next, refused;
  const watchRunnerStore = store => {
    const open = store.journal.bind(store);
    store.journal = claim => {
      const journal = open(claim);
      const commit = journal.commit.bind(journal);
      journal.commit = async (batches, ...rest) => {
        const turn = batches.flat().find(w => w.type === "entry" && w.value.kind === "runner.turn");
        if (!turn || next) return commit(batches, ...rest);
        // The child has answered. Move the claim before its booking reaches the store.
        pid = loop.processRoot();
        await store.release(claim, { state: "running" });
        next = await store.claim(claim.runId, "replacement", { leaseMs: 90000 });
        try {
          return await commit(batches, ...rest);
        } catch (error) {
          refused = { error, data: turn.value.data };
          throw error;
        }
      };
      return journal;
    };
  };
  const { api, store } = await serve(t, {
    faux: new URL("./fixtures/faux-workflow-priced.mjs", import.meta.url).pathname,
    childRuns: {}, watchRunnerStore, watchRunnerLoop: child => { loop = child; },
  });
  const made = await whenFree(() => api("POST", "/agents", agent("priced")));
  assert.equal(made.status, 201);
  const started = await whenFree(() => api("POST", "/agents/priced/runs", { input: { content: "Say hello." }, max_cost_usd: 1 }));
  assert.equal(started.status, 202);
  const id = started.body.run_id;
  await until(() => refused && !loop.processRoot(), "the fenced child to exit", 60000);
  assert.ok(pid && pid !== process.pid);
  assert.ok(refused.error instanceof Fenced);
  assert.equal(refused.data.usd, 0.04);
  const rows = () => store.modelReports.forRun(id);
  assert.deepEqual((await rows()).map(r => r.data.usd), [0.04]);
  for (let i = 0; i < 2; i++) {
    await bookCutRequests(store.journal(next), ctx, () => store.flush(next), { reports: store.modelReports, claim: next });
    const entries = await journalEntries(store.readJournal(id), ctx);
    const turns = entries.filter(e => e.kind === "runner.turn");
    assert.equal(turns.length, 1);
    assert.equal(turns[0].data.usage.output, 400);
    assert.equal(turns[0].data.cut, undefined);
    assert.equal(runCostOf(entries).usd, 0.04);
    assert.equal(runCostOf(entries).atMost, 0);
    assert.deepEqual(await rows(), []);
  }
});

test("the parent's local fence waits for the handoff and returns the original refusal", async () => {
  const lost = new ClaimLost("claim lost");
  const journal = { commit: async () => { throw lost; } };
  const saved = Promise.withResolvers();
  const calls = [];
  const target = journalTarget(journal, {}, () => undefined, undefined, undefined, async (conversation, data) => {
    calls.push([conversation, data.turn]);
    await saved.promise;
    calls.push("saved");
  });
  const turn = { type: "entry", value: { conversationId: 2, kind: "runner.turn", data: { turn: 3, usd: 0.04 } } };
  const writing = target("commit", [[[turn]]]).catch(error => {
    calls.push("refused");
    throw error;
  });
  const refused = assert.rejects(writing, error => error === lost);
  await new Promise(resolve => setImmediate(resolve));
  saved.resolve();
  await refused;
  assert.deepEqual(calls, [[2, 3], "saved", "refused"]);
});
