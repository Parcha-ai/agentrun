// pi through the adapter under a cap the loop spec carries (E2 fills it from the run's launch): what a refusal does to the
// run is the kernel's rule (parkOf), as on main. A refusal for room (a raise would let the request fit) parks the run, its
// row saying the cap's words, with what it needs (an agentrun.budget entry: the pending budget, the least cap that sends
// it and the raise it is offered); a refusal no raise could fix fails it in the cap's words, never parked.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeOpenSessions, piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { capRun, quiet, rootEntries, SONNET, specCap } from "./adapter-pi-cap-support.mjs";
import { FOLDER_SYNC_FAILED, timelineOf } from "../dist/timeline/index.js";
import { keepOf } from "../dist/runner/final-sync.js";
import { liveKey } from "../dist/store/live-place-keys.js";
import { StoreDeadline } from "../dist/store/store.js";
import { stores } from "./runner-support.mjs";

after(closeOpenSessions);
const ROOM = "spend_cap_reached (out of budget): ";
const CAP = 0.01;

test("a refusal for room parks the run in the cap's words, with its pending budget in an agentrun.budget entry: the least cap that sends the request, and the raise offered", async (t) => {
  const { row, asked, sent, store } = await capRun(t, { script: [{ say: "never sent" }], cap: specCap(CAP), runCap: ({ capUsd: () => CAP, modelOf: () => SONNET }) });
  const refusal = asked[0]?.answer?.refuse ?? "";
  assert.ok(refusal.startsWith(ROOM), `a refusal for room: ${refusal}`);
  assert.equal(sent.length, 0, "nothing reached the provider");
  assert.deepEqual([row.state, row.summary], ["parked", refusal.slice(ROOM.length)], JSON.stringify(row));
  const [budget, ...more] = await rootEntries(store, "agentrun.budget");
  assert.equal(more.length, 0, "one budget entry");
  assert.equal(budget?.words, refusal.slice(ROOM.length));
  assert.equal(budget?.pending?.kind, "budget");
  assert.equal(budget?.pending?.cap_usd, CAP);
  assert.ok(budget?.pending?.least_cap_usd > CAP, `the least cap that sends it is above the cap: ${JSON.stringify(budget?.pending)}`);
  assert.ok(budget?.pending?.suggested_cap_usd >= budget?.pending?.least_cap_usd, "the raise offered sends it");
  assert.match(refusal, new RegExp(`Raise the cap to at least \\$${budget.pending.least_cap_usd.toFixed(2)} to continue\\.$`), "its words name that least cap");
  // The run's Timeline: the park says what happened, so the proxy's own refusal of the request (its 400, which pi records
  // as the request's error) is no "Model request failed" row, and no model request.
  const rows = timelineOf(await rootEntries(store), { settled: true });
  assert.deepEqual(rows.filter((r) => String(r.summary ?? "").startsWith("Model request failed")).map((r) => r.summary), [], JSON.stringify(rows.map((r) => [r.kind, r.summary])));
  assert.equal(rows.find((r) => r.kind === "usage")?.usage?.requests ?? 0, 0, "the refused request is no model request");
});

test("with a cap in the spec, a refusal no raise could fix (the run's spend unknown) still fails the run in the cap's words, never parked", async (t) => {
  const { row, store } = await capRun(t, { script: [{ say: "never sent" }], cap: specCap(1), runCap: ({ capUsd: () => 1, modelOf: () => SONNET, spentUsd: () => null }) });
  assert.deepEqual([row.state, row.summary], ["failed", "spend_cap_reached: Not sent: what the run has spent is unknown, so its cap of $1 cannot be kept: the run is out of budget."], JSON.stringify(row));
  assert.deepEqual(await rootEntries(store, "agentrun.budget"), [], "no budget entry");
});

test("a refusal's park keeps the run's computer for a raise: its spec's release is told the park's cause, which the computer's live view says", async (t) => {
  const script = [{ say: "never sent" }];
  const releases = [];
  const specOf = (sent) => {
    const base = piAdapterSpec({ script, tools: {}, hooks: quiet }, { fetch: scriptedOrigin(script, sent) });
    return async (claim, run) => {
      const spec = await base(claim, run);
      return { ...spec, keptWords: () => "The desktop is kept for 10 minutes while you decide.", release: async (how) => { releases.push(how); await spec.release?.(how); } };
    };
  };
  const { row } = await capRun(t, { script, specOf, cap: specCap(CAP), runCap: ({ capUsd: () => CAP, modelOf: () => SONNET }) });
  assert.equal(row.state, "parked", JSON.stringify(row));
  assert.deepEqual(releases, [{ parked: "refusal" }], "parked at the refusal, waiting for a raise");
});

test("a park whose computer was turned off by then keeps nothing, and says nothing of keeping it: its kept words read undefined at the park", async (t) => {
  const script = [{ say: "never sent" }];
  const releases = [];
  const KEPT = "The desktop is kept for 10 minutes while you decide.";
  const specOf = (sent) => {
    const base = piAdapterSpec({ script, tools: {}, hooks: quiet }, { fetch: scriptedOrigin(script, sent) });
    return async (claim, run) => {
      const spec = await base(claim, run);
      return { ...spec, keptWords: () => undefined, release: async (how) => { releases.push(how); await spec.release?.(how); } };
    };
  };
  const { row, store } = await capRun(t, { script, specOf, cap: specCap(CAP), runCap: ({ capUsd: () => CAP, modelOf: () => SONNET }) });
  assert.equal(row.state, "parked", JSON.stringify(row));
  assert.deepEqual(releases, [{}], "released with no park cause: the computer goes, as at the run's end");
  const rows = timelineOf(await rootEntries(store), { settled: true });
  assert.equal(rows.some((r) => String(r.summary ?? "").includes(KEPT)), false, JSON.stringify(rows.map((r) => [r.kind, r.summary])));
});

test("a park whose keep's own copy of the folder failed or ran out of time says so on the run before it is let go, and nothing of a keep; one refused for another reason says neither", async (t) => {
  const KEPT = "The sandbox is kept for 10 minutes while you decide.";
  const parked = async (lost) => {
    const script = [{ say: "never sent" }];
    const releases = [];
    const keep = keepOf({ keeps: "sandbox", keepRow: async () => false, finalSync: { provider: "daytona", lostAtKeep: async () => lost } });
    const specOf = (sent) => {
      const base = piAdapterSpec({ script, tools: {}, hooks: quiet }, { fetch: scriptedOrigin(script, sent) });
      return async (claim, run) => {
        const spec = await base(claim, run);
        return { ...spec, keptWords: () => KEPT, keep, release: async (how) => { releases.push(how); await spec.release?.(how); } };
      };
    };
    const { row, store } = await capRun(t, { script, specOf, cap: specCap(CAP), runCap: ({ capUsd: () => CAP, modelOf: () => SONNET }) });
    assert.equal(row.state, "parked", JSON.stringify(row));
    assert.deepEqual(releases, [{}], "the computer goes, as at the run's end");
    assert.equal(JSON.stringify(await rootEntries(store)).includes(KEPT), false);
    return (await rootEntries(store, FOLDER_SYNC_FAILED)).map((data) => [data.code, data.timed_out]);
  };
  assert.deepEqual(await parked({ code: "unavailable" }), [["unavailable", false]]);
  assert.deepEqual(await parked({ code: "timeout", late: true }), [["timeout", true]], "it had not answered in time");
  assert.deepEqual(await parked({ code: "timeout" }), [["timeout", false]], "it answered `timeout` itself: it failed");
  assert.deepEqual(await parked(undefined), []);
});

test("a park whose keep's own copy failed says so though the store could not take that note at once: written again before the computer goes", async (t) => {
  const script = [{ say: "never sent" }];
  const order = [];
  let faults = 0;
  const keep = keepOf({ keeps: "sandbox", keepRow: async () => false, finalSync: { provider: "daytona", lostAtKeep: async () => ({ code: "unavailable" }) } });
  const specOf = (sent) => {
    const base = piAdapterSpec({ script, tools: {}, hooks: quiet }, { fetch: scriptedOrigin(script, sent) });
    return async (claim, run) => {
      const spec = await base(claim, run);
      return { ...spec, keptWords: () => "The sandbox is kept for 10 minutes while you decide.", keep, release: async (how) => { order.push("released"); await spec.release?.(how); } };
    };
  };
  const bound = (target, key, swap) => {
    const value = Reflect.get(target, key, target);
    return swap[key] ?? (typeof value === "function" ? value.bind(target) : value);
  };
  const storesOf = async () => {
    const opened = await stores({ runners: 1 });
    const journalOf = (journal) => new Proxy(journal, { get: (target, key) => bound(target, key, { commit: async (batches, ...rest) => {
      if (!batches.flat().some((write) => write.value?.kind === FOLDER_SYNC_FAILED)) return target.commit(batches, ...rest);
      if (faults++ < 2) throw new StoreDeadline(10_000);
      const result = await target.commit(batches, ...rest);
      order.push("said");
      return result;
    } }) });
    return { server: { agents: { create: async () => {} }, runs: opened.server.runs }, store: new Proxy(opened.runners[0], { get: (target, key) => bound(target, key, { journal: (claim) => journalOf(target.journal(claim)) }) }) };
  };
  const { row, store } = await capRun(t, { script, specOf, storesOf, cap: specCap(CAP), runCap: ({ capUsd: () => CAP, modelOf: () => SONNET }) });
  assert.equal(row.state, "parked", JSON.stringify(row));
  assert.deepEqual(order, ["said", "released"]);
  assert.deepEqual((await rootEntries(store, FOLDER_SYNC_FAILED)).map((data) => data.code), ["unavailable"], "said once");
});

test("a park for having nothing to do says its computer is kept, and asks no one to decide", async (t) => {
  const script = [{ say: "done" }];
  const releases = [];
  const specOf = (sent) => {
    const base = piAdapterSpec({ script, tools: {}, hooks: quiet }, { fetch: scriptedOrigin(script, sent) });
    return async (claim, run) => {
      const spec = await base(claim, run);
      return { ...spec, attached: { held: () => false, used() {}, idle: () => true }, keptWords: () => "The sandbox is kept for 10 minutes while you decide.", release: async (how) => { releases.push(how); await spec.release?.(how); } };
    };
  };
  const { row, store } = await capRun(t, { script, specOf, cap: specCap(100), runCap: ({ capUsd: () => 100, modelOf: () => SONNET }) });
  assert.equal(row.state, "parked", JSON.stringify(row));
  assert.deepEqual(releases, [{ parked: "idle" }]);
  const said = timelineOf(await rootEntries(store), { settled: true }).map((r) => String(r.summary ?? ""));
  // Whatever words the spec gives are written whole: the loop cuts nothing off them for an idle pause.
  assert.deepEqual(said.filter((summary) => summary.includes("is kept")), ["The sandbox is kept for 10 minutes while you decide."], JSON.stringify(said));
});

for (const persistent of [false, true]) test(`model admission waits for fresh usage, persistent=${persistent}`, async t => {
  let reads = 0;
  const { row, sent, store } = await capRun(t, {
    script: [{ say: "done" }], cap: specCap(100), ms: 30000,
    runCap: { capUsd: () => 100, modelOf: () => SONNET, async turnBudget() {
      if (++reads === 1 || persistent) throw Object.assign(new Error("no fresh cut"), { name: "UsageCutUnavailable" });
      return { spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0, guardUsd: 1000 };
    } },
  });
  if (persistent) {
    assert.equal(row.state, "parked", row.summary);
    assert.match(row.summary, /usage.*stale/i);
    assert.ok(reads >= 2 && reads <= 3, String(reads));
    assert.equal(sent.length, 0);
    assert.deepEqual(await rootEntries(store, "agentrun.budget"), []);
  } else {
    assert.equal(row.state, "ended", row.summary);
    assert.deepEqual([reads, sent.length], [2, 1]);
  }
});

test("a park for stale usage asks for no raise, and its computer's release is told so, not that it waits for one", async (t) => {
  const script = [{ say: "never sent" }];
  const releases = [];
  const specOf = (sent) => {
    const base = piAdapterSpec({ script, tools: {}, hooks: quiet }, { fetch: scriptedOrigin(script, sent) });
    return async (claim, run) => {
      const spec = await base(claim, run);
      return { ...spec, keptWords: () => "The desktop is kept for 10 minutes while you decide.", release: async (how) => { releases.push(how); await spec.release?.(how); } };
    };
  };
  // A place shared with the run (live-place.ts) ends with this rest: only a message goes on from it.
  let settings;
  const storesOf = async () => {
    const opened = await stores({ runners: 1 });
    settings = opened.server.settings;
    await settings.put(liveKey("run-1"), { by: "ada" });
    return { server: { agents: { create: async () => {} }, runs: opened.server.runs }, store: opened.runners[0] };
  };
  const { row } = await capRun(t, { script, specOf, storesOf, cap: specCap(100), ms: 30000, runCap: { capUsd: () => 100, modelOf: () => SONNET, async turnBudget() {
    throw Object.assign(new Error("no fresh cut"), { name: "UsageCutUnavailable" });
  } } });
  assert.equal(row.state, "parked", row.summary);
  assert.deepEqual(releases, [{ parked: "stale" }]);
  assert.equal(await settings.get(liveKey("run-1")), undefined, "nothing is shared with a run that rests");
});
