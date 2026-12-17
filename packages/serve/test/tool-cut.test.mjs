import assert from "node:assert/strict";
import { test } from "node:test";
import { reportedTurns } from "@parcha/agentrun-kernel";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { runnerLedger } from "../dist/runner/runner-ledger.js";
import { bookToolDecision } from "../dist/paid-calls.js";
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
