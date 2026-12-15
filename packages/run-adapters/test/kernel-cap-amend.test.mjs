import assert from "node:assert/strict";
import { test } from "node:test";
import { reportedTurns, sessionSpendOf } from "@parcha/agentrun-kernel";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { createCap, memoryMarks, openCap, runCap, spendOf, TOOL_SESSION } from "../dist/kernel/cap/index.js";

test("a cap without a marks store can amend the original booking exactly once", async () => {
  const cap = createCap({ capUsd: () => 1 });
  await cap.admit({ kind: "tool", id: "job", name: "render", holdUsd: 1, basis: "estimate" });
  await cap.settle("job", { end: "charged", usd: null, receiptKey: "receipt" });
  assert.equal(await cap.amend("job", "receipt", 0.25), 0.25);
  assert.equal(await cap.amend("job", "receipt", 1.5), undefined);
  assert.equal(cap.spentUsd(), 0.25);
});

test("ordinary admissions still reserve synchronously and never wait on a report on another cap", async () => {
  const first = createCap({ capUsd: () => 1 });
  const second = createCap({ capUsd: () => 1 });
  const job = { kind: "tool", id: "job", name: "render", holdUsd: 0.4, basis: "estimate" };
  await first.admit(job);
  await first.settle(job.id, { end: "charged", usd: null, receiptKey: "receipt" });
  const report = first.amend(job.id, "receipt", 1.5);
  const admission = second.admit(job);
  assert.equal(second.heldUsd(), 0.4);
  await Promise.all([report, admission]);
});

for (const kind of ["session", "ledger"]) {
  for (const fails of [false, true]) {
    test(`${kind} admission waits for an in-flight report that ${fails ? "fails" : "takes the run over its cap"}`, { timeout: 5000 }, async () => {
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      const price = async () => {
        started.resolve();
        await release.promise;
        if (fails) throw new Error("report lost");
        return 1.5;
      };
      const job = { kind: "tool", name: "render", basis: "estimate" };
      const sessions = memorySessionStore();
      const cap = runCap({ sessions, capUsd: () => 1, modelOf: () => undefined });
      const marks = memoryMarks();
      const paid = kind === "session" ? await cap.tools(await sessions.open(TOOL_SESSION)) : createCap({
        capUsd: () => 1, marks: { ...marks, async write(mark) {
          if (mark.kind === "charge") await price();
          await marks.write(mark);
        } },
      });
      await paid.admit({ ...job, id: "one", holdUsd: 0.4 });
      if (kind === "session") await paid.settle("one", null, { awaitingCharge: { key: "job" } });
      else await paid.settle("one", { end: "charged", usd: null, receiptKey: "job" });
      const report = kind === "session" ? paid.amend("job", price) : paid.amend("one", "job", 1.5);
      await started.promise;
      let judged = false;
      const next = paid.admit({ ...job, id: "two", holdUsd: 0.6 }).finally(() => { judged = true; });
      const outcome = next.then(() => "admitted", (error) => error.code);
      await new Promise(setImmediate);
      const early = judged;
      release.resolve();
      if (fails) await assert.rejects(report);
      else assert.equal(await report, 1.5);
      assert.equal(early, false);
      assert.equal(await outcome, fails ? "admitted" : "spend_cap_reached");
      assert.equal(paid.spentUsd(), fails ? 0.4 : 1.5);
    });
  }
}

test("a stopped claim cannot amend an unknown step, even if the price was in flight", async () => {
  for (const during of [false, true]) {
    const sessions = memorySessionStore();
    const stop = new AbortController();
    const paid = await runCap({ sessions, capUsd: () => 2, modelOf: () => undefined, stopped: stop.signal }).tools(await sessions.open(TOOL_SESSION));
    await paid.admit({ id: "job", name: "render", holdUsd: 2, basis: "estimate" });
    await paid.settle("job", null, { awaitingCharge: { key: "receipt" } });
    if (!during) stop.abort();
    let asked = false;
    assert.equal(await paid.amend("receipt", async () => {
      asked = true;
      stop.abort();
      return 0.2;
    }), undefined);
    assert.equal(asked, during);
    assert.equal(paid.capSpentUsd(), 2);
    assert.equal((await sessions.read(TOOL_SESSION)).some((r) => r.kind === "runner.charge"), false);
  }
});

test("a later charge replaces just its original paid hold, including in a rated cap after restart", async () => {
  const sessions = memorySessionStore();
  const open = async () => runCap({
    sessions, capUsd: () => 10, modelOf: () => undefined, rateOf: (who) => who === "video" ? 2 : 1,
  }).tools(await sessions.open(TOOL_SESSION));
  const first = await open();
  for (const id of ["one", "two"]) {
    await first.admit({ id, name: "render", holdUsd: 2, basis: "estimate", chargedBy: "video" });
    await first.settle(id, null, { awaitingCharge: { key: id, unitUsd: 0.25 } });
  }
  assert.equal(first.capSpentUsd(), 8);
  assert.equal(await first.amend("one", () => NaN), undefined);
  assert.equal(await first.amend("two", (price) => 3 * price), 0.75);
  assert.equal(first.capSpentUsd(), 5.5);
  const next = await open();
  assert.equal(next.capSpentUsd(), 5.5);
  assert.equal(await next.amend("two", () => 42), undefined);
  assert.equal(await next.amend("one", () => 5), 5);
  assert.equal(next.spentUsd(), 5.75);
  assert.equal(next.capSpentUsd(), 11.5);
  const rows = await sessions.read(TOOL_SESSION);
  assert.equal(sessionSpendOf(rows).chargedUsd, 5.75);
  assert.deepEqual(reportedTurns(rows).filter((r) => r.kind === "runner.turn").map((r) => r.data.usd), [5, 0.75]);
  assert.equal(rows.filter((r) => r.kind === "runner.charge").length, 2);
  assert.equal((await open()).capSpentUsd(), 11.5);
  assert.equal(rows.find((r) => r.kind === "runner.charge" && r.data.key === "one").data.overHoldUsd, 3);
  await assert.rejects(next.admit({ id: "three", name: "render", holdUsd: 0.01, basis: "estimate", chargedBy: "video" }));
});

test("the step ledger amends the matched unknown charge once, before the next admission", async () => {
  const job = { kind: "tool", name: "render", holdUsd: 1, basis: "estimate" };
  for (const amount of [0.25, 1.25]) {
    const marks = memoryMarks();
    const options = { marks, capUsd: () => 1 };
    const ledger = createCap(options);
    await ledger.admit({ ...job, id: "one" });
    const end = { end: "charged", usd: null, receiptKey: "first" };
    await ledger.settle("one", end);
    assert.equal(ledger.spentUsd(), 1);
    assert.equal(spendOf(marks.all()).reportedUsd, null);
    assert.equal(await ledger.amend("one", "wrong", amount), undefined);
    assert.equal(await ledger.amend("two", "first", amount), undefined);
    marks.failNext();
    await assert.rejects(ledger.amend("one", "first", amount));
    assert.equal(ledger.spentUsd(), 1);
    assert.equal(await ledger.amend("one", "first", amount), amount);
    assert.equal(await ledger.settle("one", end), amount);
    assert.equal(await ledger.amend("one", "first", 9), undefined);
    assert.equal(ledger.spentUsd(), amount);
    const recovered = await openCap(options);
    assert.equal(recovered.spentUsd(), amount);
    assert.equal(await recovered.amend("one", "first", 9), undefined);
    assert.equal(spendOf(marks.all()).reportedUsd, amount);
    const reports = marks.all().filter((m) => m.kind === "charge");
    assert.equal(reports.length, 1);
    assert.equal(reports[0].overHoldUsd, amount > 1 ? 0.25 : undefined);
    const next = ledger.admit({ ...job, id: "two", holdUsd: 0.75 });
    if (amount > 1) await assert.rejects(next);
    else await next;
  }
});

test("uncapped receipt recovery does not change a known step or another step with a reused id", async () => {
  const options = { marks: memoryMarks(), capUsd: () => undefined };
  const first = createCap(options);
  const job = { kind: "tool", id: "one", name: "render", holdUsd: 1, basis: "estimate" };
  await first.admit(job);
  await first.settle("one", { end: "charged", usd: null, receiptKey: "first" });
  const next = await openCap(options);
  assert.equal(next.spentUsd(), null);
  assert.equal(await next.amend("one", "first", 0.5), 0.5);
  await next.admit(job);
  await next.settle("one", { end: "charged", usd: 0.25, receiptKey: "second" });
  assert.equal(await next.amend("one", "first", 2), undefined);
  assert.equal(await next.amend("one", "second", 2), undefined);
  assert.equal(next.spentUsd(), 0.75);
  assert.equal((await openCap(options)).spentUsd(), 0.75);
});

test("a receipt on an uncapped run can turn an unknown total into a known cost", async () => {
  const sessions = memorySessionStore();
  const paid = await runCap({ sessions, capUsd: () => undefined, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
  await paid.admit({ id: "one", name: "render", holdUsd: 3, basis: "estimate" });
  await paid.settle("one", null, { awaitingCharge: { key: "one" } });
  assert.equal(paid.spentUsd(), null);
  await paid.amend("one", () => 0.125);
  assert.equal(paid.spentUsd(), 0.125);
});
