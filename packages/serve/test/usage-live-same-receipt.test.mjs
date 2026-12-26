// /usage bills a same-receipt amount disagreement at the acknowledged amount, but the live usage cut a host meters from
// (provider_micros, final) keeps the runner's amount.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { runnerLedger } from "../dist/runner/runner-ledger.js";
import { liveUsageOverStore, runUsageOverStore, usageJournalSample } from "../dist/run-usage.js";
import { paidPartsOverStore } from "../dist/store-view.js";
import { storeOn, T0 } from "./store-helpers.mjs";
import { call } from "./tool-admission-support.mjs";

const { run_id: runId, turn_id: turnId, host_scope: hostScope } = call;
const key = "first-receipt";

for (const [scenario, childUsd] of [["agree", 1.5], ["higher", 3], ["lower", 0.2]]) {
  test(`the live usage cut keeps the runner's amount on a same-receipt ${scenario}`, async t => {
    const { store, clock } = await storeOn(t);
    await store.runs.createInline({
      agent: { id: "agent", name: "Example", ref: "example:program:42" },
      revision: { id: "revision", version: "1", kind: "agentic", body: { instructions: "Render." }, skills: {} },
      run: { id: runId }, launch: { body: { host_scope: hostScope, turn_id: turnId, place: { mode: "runner" }, features: { live_usage_v1: true } } },
    });
    const claim = await store.claim(runId, "runner", { leaseMs: 60_000 });
    const sessions = memorySessionStore();
    const paid = await runCap({ sessions, capUsd: () => 10, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
    const ledger = runnerLedger(store, claim, 20, () => {}, () => 2);
    const both = ledger.over(paid);
    await both.admit({ id: key, name: "render", basis: "estimate", holdUsd: 2, chargedBy: "fal", reported: true });
    await both.settle(key, null, { awaitingCharge: { key } });
    const wrong = ledger.over({ ...paid, amend: (receipt, price) => paid.amend(receipt, async (unit, matched) => { await price(unit, matched); return childUsd; }) });
    await wrong.amend(key, () => 1.5);
    const records = await sessions.read(TOOL_SESSION);
    const journal = store.journal(claim);
    const conversation = await journal.mintId();
    const writes = [1, conversation].map(id => ({ type: "conversation", value: { id } }));
    for (const row of [{ kind: "agentrun.session.key", data: { key: TOOL_SESSION, conversation } }, ...records]) {
      writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: row.kind === "agentrun.session.key" ? 1 : conversation, ...row } });
    }
    await commitWrites(journal, writes, BACKGROUND_CONTEXT);
    await store.runs.update(claim, { state: "ended", outcome: "completed", endedAt: clock.now });
    const usage = await runUsageOverStore(store, runId);
    const parts = await store.snapshot(s => paidPartsOverStore(s, runId));
    const cuts = store.usageSnapshots;
    const head = await cuts.head(runId);
    let sampleMicros = null, liveMicros = null, liveFinal = null;
    if (head) {
      const base = { runId, turnId, claimEpoch: (await store.runs.get(runId)).epoch, complete: true, observedThrough: new Date(clock.now).toISOString() };
      for (const source of ["compute_time", "browser_time"]) await cuts.recordTimeSample({ ...base, source, revision: (await cuts.head(runId)).sequence + 1, lines: [] });
      for (const source of ["tools", "gateway"]) await cuts.reportCoverage(source, { ...base, hostScope, revision: 1, coveredIds: [], unmatched: [] });
      const sample = await usageJournalSample(store, runId, clock.now);
      sampleMicros = sample.lines.filter(l => l.meter === "tools").map(l => l.providerMicros);
      await cuts.recordSource(sample);
      const live = await liveUsageOverStore(store, runId, clock.now, true);
      liveMicros = live.lines.filter(l => l.meter === "tools").map(l => l.provider_micros);
      liveFinal = live.final;
    }
    assert.ok(head, "a live run has a usage head");
    assert.deepEqual([usage.total.usd, parts.tools_usd], [childUsd, childUsd], "/usage and the run read take the acknowledged amount");
    assert.deepEqual(sampleMicros, [1_500_000], "the sample keeps the runner's amount");
    assert.deepEqual([liveMicros, liveFinal], [[1_500_000], true], "the final live cut keeps the runner's amount");
  });
}
