import assert from "node:assert/strict";
import { test } from "node:test";
import { reportedTurns } from "@parcha/agentrun-kernel";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { runnerLedger } from "../dist/runner/runner-ledger.js";
import { bookToolDecision, pendingToolSteps, recoverMcpCuts } from "../dist/paid-calls.js";
import { admitTool } from "../dist/tool-admission.js";
import { usageJournalSample, usageLinesOf } from "../dist/run-usage.js";
import { call, read, response, scenario } from "./tool-admission-support.mjs";

for (const carrier of ["web", "mcp"]) {
  for (const outcome of ["unsent", "uncertain", "metered"]) {
    test("recover a priced tool booking: " + carrier + " " + outcome, async t => {
      const { store, clock, journal, reclaim } = await scenario(t, true, true);
      const runId = call.run_id;
      const input = { ...call, carrier, operation: "search", provider: "example", call_id: carrier + "-1",
        route: carrier === "web" ? "direct" : "mcp" };
      const { candidate: c } = await journal.begin(input, read);
      const decision = { ...response("equality"), call_id: c.call_id, decision_id: c.decision_id };
      await journal.decide(c, decision);
      const sessions = memorySessionStore();
      const child = async () => runCap({ sessions, capUsd: () => 0.3, modelOf: () => undefined })
        .tools(await sessions.open(TOOL_SESSION));
      const ledger = epoch => runnerLedger(store, { runId, epoch, runner: "runner" }, 1, undefined, () => 2);
      await bookToolDecision(ledger(3), await child(), c, decision);
      if (outcome !== "unsent") assert.equal((await journal.claim(c, read, () => decision.room_revision)).won, true);
      const epoch = await reclaim(), paid = await child();
      assert.equal(paid.spentUsd(), 0.192);
      const usage = async () => {
        const records = reportedTurns(await sessions.read(TOOL_SESSION));
        const entries = [{ conversationId: 1, kind: "agentrun.session.key", data: { key: TOOL_SESSION, conversation: 9 } },
          ...records.map((e, i) => ({ ...e, id: String(i + 2), conversationId: 9 }))];
        return usageLinesOf(entries, undefined, undefined, undefined, [], entries, { ended: true }).lines;
      };
      const proofs = outcome === "unsent" ? await journal.retire(c, epoch, "unused") : [];
      if (outcome !== "unsent") {
        const receipt = await journal.record({ ...c, record_id: "result", outcome,
          ...(outcome === "metered" ? { actual_provider_micros: 75000 } : {}) });
        await journal.ack(receipt);
      }
      const runner = ledger(epoch);
      const options = { journal, runner, paid, signal: new AbortController().signal, read, now: () => clock.now,
        host: { assessTool: async () => { throw new Error("no replacement quote"); } } };
      const replay = () => admitTool(options, { ...input, claim_epoch: epoch }, () => assert.fail("sent twice"));
      if (proofs.length) {
        await replay();
        assert.equal(paid.spentUsd(), 0.192);
        for (const proof of proofs) await journal.ack(proof);
      }
      await replay();
      if (outcome === "uncertain") {
        assert.equal((await child()).spentUsd(), 0.192);
        assert.equal((await usage()).some(line => line.billable), false);
        await store.runs.update({ runId, epoch, runner: "runner" }, { state: "ended", costUsd: 0 });
        assert.equal((await usageJournalSample(store, runId, clock.now)).complete, false);
      } else {
        const amount = outcome === "unsent" ? 0 : 0.075;
        assert.equal(paid.spentUsd(), amount);
        await replay();
        assert.equal(paid.spentUsd(), amount);
        assert.equal((await sessions.read(TOOL_SESSION)).filter(r => r.kind === "runner.charge").length, 1);
        assert.equal((await child()).spentUsd(), amount);
        assert.deepEqual((await usage()).map(line => line.usd), outcome === "unsent" ? [] : [amount]);
      }
    });
  }
}

test("a metered MCP overage counts against the turn guard after a crash without a run cap", async t => {
  const { store, journal, reclaim } = await scenario(t, true, true);
  const { run_id: runId, turn_id: turnId } = call;
  const input = { ...call, carrier: "mcp", call_id: "mcp-overage", route: "mcp" };
  const { candidate: c } = await journal.begin(input, read);
  const decision = { ...response("equality"), call_id: c.call_id, decision_id: c.decision_id };
  await journal.decide(c, decision);
  const turn = { turnId, baselineSequence: 0, guardUsd: 0.8, spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0 };
  const ledger = epoch => runnerLedger(store, { runId, epoch, runner: "runner" }, undefined, undefined, () => 2, async () => turn);
  const sessions = memorySessionStore();
  const paid = await runCap({ sessions, capUsd: () => 1, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
  await bookToolDecision(ledger(3), paid, c, decision);
  const [request, pending] = await sessions.read(TOOL_SESSION);
  const id = request.data.ledgerId;
  assert.ok(id);
  assert.equal(pending.data.awaitingCharge.key, "tool-booking:" + c.decision_id + ":0");
  assert.equal((await journal.claim(c, read, () => decision.room_revision)).won, true);
  await journal.record({ ...c, record_id: "actual", outcome: "metered", actual_provider_micros: 384000 });

  // No local settlement. The original hold was 0.384 rated, the meter costs
  // 0.768, and the next step needs 0.04 of a 0.80 turn guard.
  const next = ledger(await reclaim());
  await assert.rejects(next.over(undefined).admit({ id: "next", name: "next", basis: "catalog", holdUsd: 0.02 }), /spend_cap_reached/);
  const saved = await store.settings.get("runner-ledger." + runId);
  assert.deepEqual([saved.settled, saved.turn.settled], [768000, 768000]);
  assert.deepEqual(saved.charges[id], { turnId, micros: 768000 });
  assert.equal(await ledger(await reclaim()).spentUsd(), 0.768);
});

for (const mode of ["once", "again", "failed write"]) {
  test("recover the child MCP meter without repeating the call: " + mode, async t => {
    const { openToolSession, finishUsage } = await import("./tool-admission-support.mjs");
    const { store, journal, clock, reclaim } = await scenario(t, true, true);
    const runId = call.run_id;
    const ledger = epoch => runnerLedger(store, { runId, epoch, runner: "runner" }, 1, undefined, () => 2);
    const { candidate: c } = await journal.begin({ ...call, carrier: "mcp", call_id: "mcp-cut", route: "mcp" }, read);
    const decision = { ...response("equality"), call_id: c.call_id, decision_id: c.decision_id };
    await journal.decide(c, decision);
    const first = await openToolSession(store, runId, 3);
    await bookToolDecision(ledger(3), first.paid, c, decision);
    assert.ok((await journal.claim(c, read, () => decision.room_revision)).won);
    await journal.ack(await journal.record({ ...c, record_id: "meter", outcome: "metered", actual_provider_micros: 384000 }));
    await first.close(); // Receipt durable, neither ledger settled.
    for (let left = mode === "again" ? 2 : 1; left; left--) {
      const epoch = await reclaim(), runner = ledger(epoch);
      const { sessions, paid, close } = await openToolSession(store, runId, epoch);
      const failed = mode === "failed write";
      const child = failed ? { ...paid, async amend() { throw new Error("lost write"); } } : paid;
      const recover = async () => recoverMcpCuts({ runner, paid: child, journal, key: { ...call, claim_epoch: epoch } },
        pendingToolSteps(await sessions.read(TOOL_SESSION)));
      try {
        if (failed) await assert.rejects(recover(), /lost write/);
        else await recover();
        assert.equal(await runner.spentUsd(), 0.768);
        assert.equal(paid.spentUsd(), failed ? 0.192 : 0.384);
        assert.equal((await sessions.read(TOOL_SESSION)).filter(r => r.kind === "runner.charge").length, failed ? 0 : 1);
      } finally { await close(); }
      if (left > 1) continue;
      const live = await finishUsage(store, clock, epoch, paid.spentUsd());
      assert.equal(live.final, !failed);
      assert.deepEqual(live.lines.filter(l => l.billable).map(l => l.provider_micros), failed ? [] : [384000]);
      if (!failed) {
        const { runUsageOverStore } = await import("../dist/run-usage.js");
        assert.equal((await runUsageOverStore(store, runId)).total.usd, 0.384);
      }
    }
  });
}
