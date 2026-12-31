import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { Fenced } from "../dist/store/index.js";
import { bookCutRequests } from "../dist/runner/book-cut.js";
import { journalEntries } from "../dist/runner/journal-reader.js";
import { journalTarget } from "../dist/runner/run-child-host.js";
import { ClaimLost } from "../dist/runner/runner.js";
import { runCostOf } from "../dist/runner/metrics.js";
import { STEADY_LEASE, until } from "./runner-support.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, scratch, serve, whenFree } from "./support.mjs";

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
  await serverStoreOnTarget();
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

// Move the claim while the model is still out. The new owner has already booked the cut
// by the time the model answers, so only a report can correct its bound.
async function takeOver(t, { child = true, die = false, repeat = false } = {}) {
  const dir = await scratch(t);
  const out = dir + "/asked";
  const go = dir + "/answer";
  const faux = dir + "/waiting.mjs";
  writeFileSync(faux, `
    import { existsSync, writeFileSync } from "node:fs";
    import { setTimeout as wait } from "node:timers/promises";
    export const cost = { input: 0, output: 100, cacheRead: 0, cacheWrite: 0 };
    export const usage = () => ({ input: 120, output: 400, cacheRead: 25, cacheWrite: 5 });
    export default async function answer(context, model) {
      writeFileSync(${JSON.stringify(out)}, "");
      while (!existsSync(${JSON.stringify(go)}) && !model.signal?.aborted) await wait(20);
      return model.message("Done.");
    }
  `);
  let first, loop, finished;
  await serverStoreOnTarget();
  const { api, store } = await serve(t, {
    faux,
    ...(child && { childRuns: {} }),
    runnerTiming: STEADY_LEASE,
    watchRunnerLoop(current) {
      loop = current;
      const start = current.start.bind(current);
      current.start = claim => {
        first = claim;
        const done = start(claim);
        done.then(() => { finished = true; }, () => { finished = true; });
        return done;
      };
    },
  });
  const made = await whenFree(() => api("POST", "/agents", agent("waiting")));
  assert.equal(made.status, 201);
  const input = { content: "Say hello." };
  const started = await whenFree(() => api("POST", "/agents/waiting/runs", { input, max_cost_usd: 1 }));
  assert.equal(started.status, 202);
  const id = started.body.run_id;
  await until(() => existsSync(out) || finished, "the model request", 30000);
  assert.ok(existsSync(out), "the model received the request");
  if (child) assert.ok(loop.processRoot() && loop.processRoot() !== process.pid);
  else assert.equal(loop.processRoot?.(), undefined);
  await store.release(first, { state: "running" });
  const next = await store.claim(id, "replacement", { leaseMs: 90000 });
  assert.ok(next.epoch > first.epoch);
  const drain = () => bookCutRequests(store.journal(next), ctx, () => store.flush(next), { reports: store.modelReports, claim: next });
  const read = () => journalEntries(store.readJournal(id), ctx);
  const rows = () => store.modelReports.forRun(id);
  await drain();
  const cut = await read();
  const request = cut.find(e => e.kind === "runner.request");
  assert.ok(request.data.heldUsd > 0.04);
  assert.equal(runCostOf(cut).atMost, 1);
  if (die) loop.killNow();
  else writeFileSync(go, "");
  await until(() => finished, "the first adapter to finish", 30000);
  if (child) assert.equal(loop.processRoot(), undefined);
  const reports = await rows();
  assert.deepEqual(reports.map(r => r.data.usd), die ? [] : [0.04]);
  for (let i = 0; i < 2; i++) {
    // Deliver the duplicate after the first row is gone. The journal must prevent a second correction.
    if (repeat && i === 1) {
      await store.modelReports.refusedTurn(first, Number(request.conversationId), reports[0].data);
      assert.deepEqual(await rows(), reports);
    }
    await drain();
    const entries = await read();
    const turns = entries.filter(e => e.kind === "runner.turn");
    assert.equal(turns.length, 1);
    assert.equal(entries.filter(e => e.kind === "runner.modelReport").length, die ? 0 : 1);
    const turn = turns[0].data;
    if (die) {
      assert.equal(turn.cut, true);
      assert.equal(turn.usd, null);
      assert.equal(turn.usage, undefined);
      assert.equal(runCostOf(entries).usd, request.data.heldUsd);
      assert.equal(runCostOf(entries).atMost, 1);
    } else {
      assert.equal(turn.cut, undefined);
      assert.deepEqual(turn.usage, { input: 120, output: 400, cacheRead: 25, cacheWrite: 5 });
      assert.equal(runCostOf(entries).usd, 0.04);
      assert.equal(runCostOf(entries).atMost, 0);
    }
    assert.deepEqual(await rows(), []);
  }
}

test("a child answering after takeover corrects the cut once with its tokens", t => takeOver(t));
test("a child that dies before reporting leaves only the original bound", t => takeOver(t, { die: true }));
test("the same child report received twice corrects the cut once", t => takeOver(t, { repeat: true }));
test("an adapter in the runner still books a late answer once", t => takeOver(t, { child: false }));
