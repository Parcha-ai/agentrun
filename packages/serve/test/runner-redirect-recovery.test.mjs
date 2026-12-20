// A job was cut at its estimate. The runner obtains the job's own price,
// but the child delivers the charge to a different receipt.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { receiptDigest, runnerLedger, runnerLedgerKey } from "../dist/runner/runner-ledger.js";
import { runReadRoutes } from "../dist/routes/run-read.js";
import { runUsageOverStore } from "../dist/run-usage.js";
import { healedOverStore, runCostOverStore } from "../dist/store-view.js";
import { call } from "./tool-admission-support.mjs";
import { queued, storeOn, T0 } from "./store-helpers.mjs";

const id = "run-1", source = "job", destination = "render";
const key = runnerLedgerKey(id);
const marker = { intended: receiptDigest(source), observed: receiptDigest(destination), usd: 0.4 };

async function fixture(t, { estimated = true, live = false, ordinary = false, offline = false, report = 0.4, unpricedSource = false, second = false } = {}) {
  const { store } = await storeOn(t);
  if (live) {
    await store.runs.createInline({
      agent: { id: "agent", name: "Example", ref: "example:program:42" },
      revision: { id: "revision", version: "1", kind: "agentic", body: { instructions: "Render." }, skills: {} },
      run: { id }, launch: { body: { host_scope: call.host_scope, turn_id: call.turn_id, place: { mode: "runner" }, features: { live_usage_v1: true } } },
    });
  } else await queued(store);
  let claim = await store.claim(id, "runner", { leaseMs: 60_000 });
  const sessions = memorySessionStore();
  const open = async () => runCap({ sessions, capUsd: () => 20, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
  const firstLedger = runnerLedger(store, claim, 40);
  const first = firstLedger.over(await open());
  await first.admit({ id: destination, name: "render", basis: "estimate", holdUsd: 2, chargedBy: "other", reported: true });
  await first.settle(destination, null, { awaitingCharge: { key: destination } });
  if (!ordinary) {
    await first.admit({ id: source, name: "fal lightricks/ltx-2.5/text-to-video/fast", basis: "estimate", holdUsd: 2.6, chargedBy: "fal", pending: true });
    if (unpricedSource) await first.settle(source, null, { awaitingCharge: { key: source, limitUsd: 2.6, unitLimit: 260 } });
    else await first.rememberCharge(source, { key: source, ceilingUsd: 2.6, limitUsd: 2.6, ...(estimated ? { unitLimit: 260 } : {}) });
  }
  if (second) {
    await first.admit({ id: "second", name: "render", basis: "estimate", holdUsd: 1, chargedBy: "independent", reported: true });
    await first.settle("second", null, { awaitingCharge: { key: "second" } });
  }
  // A settle queues its write. The next ledger must see the receipt before delivery.
  // This handoff assumes success. A timeout, lost claim or crash can outlast the bounded flush.
  assert.equal(await firstLedger.flush(5_000), true);
  const paid = await open();
  let ledger = runnerLedger(store, claim, 40);
  await ledger.spentUsd();
  const read = () => store.settings.get(key);
  let reads = 0;
  function counted(from) {
    return new Proxy(from, { get(target, name) {
      if (name === "snapshot") return work => target.snapshot(inner => work(counted(inner)));
      if (name === "settings") return { ...target.settings, get(k) {
        if (k === key) reads++;
        if (k === key && offline) return Promise.reject(new Error("ledger unavailable"));
        return target.settings.get(k);
      } };
      const value = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
  }
  const from = counted(store);
  const { runRead } = runReadRoutes({
    ctx, readSources: { store: from }, runReadDepsFor: () => ({ origin: "", serverSecrets: () => [] }),
    learning: "off", learningShown: async () => ({ name: x => x }),
  });
  return {
    store, read, usage: () => runUsageOverStore(from, id),
    async seed(update) {
      const row = await read();
      assert.equal(await store.settings.replaceIf(key, row, update(row), claim), true);
    },
    async deliver(child, loss, to = destination, fromKey = source) {
      const delivery = ledger.over({ ...paid, amend: async (_, price) => {
        const result = await paid.amend(to, async (...args) => {
          await price(...args);
          if (loss === "before") throw new Error("delivery lost");
          return child;
        });
        if (loss === "after") throw new Error("delivery lost");
        return result;
      } }).amend(fromKey, () => report);
      if (loss) await assert.rejects(delivery, /delivery lost/);
      else await delivery;
    },
    async reclaim() {
      await store.release(claim, { cut: "drain" });
      claim = await store.claim(id, "next", { leaseMs: 60_000 });
      ledger = runnerLedger(store, claim, 40);
      return ledger.spentUsd();
    },
    retry: child => ledger.over({ ...paid, amend: async (_, price) => {
      await price(undefined, destination);
      return child;
    } }).amend(source, () => assert.fail("repriced the committed job")),
    async finish({ stored, independent, order, extra = false, absorbedBrowser = false } = {}) {
      const records = await sessions.read(TOOL_SESSION);
      const turn = records.find(e => e.kind === "runner.turn" && e.data.awaitingCharge?.key === destination).data.turn;
      if (independent !== undefined) {
        const index = records.findIndex(e => e.kind === "runner.charge");
        const at = order === "before" && index >= 0 ? index : records.length;
        records.splice(at, 0, { kind: "runner.charge", data: { turn, key: destination, usd: independent } });
      }
      if (absorbedBrowser) records.push(
        { kind: "runner.request", data: { turn: 5, model: "paid:browser", paid: true, charged_by: "steel", tool: "browser", tag: "unheld:s1", owed: true, heldUsd: 0.01 } },
        { kind: "runner.turn", data: { turn: 5, usd: 0.01, bookedUsd: 0.01, rule: "owed" } },
      );
      if (extra) records.push(
        { kind: "runner.request", data: { turn: 3, model: "paid:lookup", tool: "lookup", charged_by: "lookup", ledgerId: "separate", heldUsd: 1 } },
        { kind: "runner.turn", data: { turn: 3, usd: 0.9, rule: "answered", awaitingCharge: { key: "independent" } } },
      );
      const journal = store.journal(claim);
      const conversation = await journal.mintId();
      const writes = [1, conversation].map(n => ({ type: "conversation", value: { id: n } }));
      for (const record of [{ kind: "agentrun.session.key", data: { key: TOOL_SESSION, conversation } }, ...records]) {
        const conversationId = record.kind === "agentrun.session.key" ? 1 : conversation;
        writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId, ...record } });
      }
      await commitWrites(journal, writes, ctx);
      await store.runs.update(claim, { state: "ended", outcome: "completed", endedAt: T0 + 1_000, ...(stored !== undefined && { costUsd: stored }) });
    },
    async view() {
      reads = 0;
      const cost = (await runRead(id, "")).cost;
      assert.equal(reads, 1, "the view, tools and bill share one receipt read");
      const usage = await runUsageOverStore(from, id);
      return { cost, usage, line: name => usage.lines.find(l => l.charged_by === name) };
    },
  };
}

function checkPartial({ cost, usage }, known, bill) {
  assert.deepEqual([cost.usd, cost.so_far_usd, cost.unpriced], [null, known, 1]);
  assert.deepEqual(usage.total, { usd: null, so_far_usd: known, unpriced: 1 });
  assert.equal(cost.billable_usd, bill);
}

for (const loss of ["after", undefined]) {
  const state = loss ? "unacknowledged" : "confirmed";
  test(`an unrelated job keeps its acknowledged price on the bill beside a redirect (${state})`, async t => {
    const f = await fixture(t, { second: true });
    await f.deliver(0.9, loss);
    await f.deliver(0.9, undefined, "second", "second");
    await f.finish(loss ? { stored: 4.4 } : {});
    const { cost, line } = await f.view();
    const bill = loss ? 2.2 : 1.3;
    assert.deepEqual([cost.usd, cost.so_far_usd, cost.unpriced], [null, 1.3, 1]);
    assert.deepEqual([cost.tools_usd, cost.billable_usd, cost.learning_spend.bill_usd], [bill, bill, bill]);
    assert.equal(line("independent").usd, 0.9, "usage keeps the acknowledged booking, as the bill does");
  });

  test(`a unit-bound job without a price reconciles a redirect (${state})`, async t => {
    const f = await fixture(t, { unpricedSource: true });
    await f.deliver(0.9, loss);
    await f.finish();
    const { cost, usage, line } = await f.view();
    const known = loss ? 0 : 0.4;
    const bill = loss ? 0.9 : 0.4;
    assert.deepEqual([cost.usd, cost.so_far_usd, cost.unpriced], [null, known, loss ? 2 : 1]);
    assert.deepEqual(usage.total, { usd: null, so_far_usd: known, unpriced: loss ? 2 : 1 });
    assert.deepEqual([line("fal").usd, line("other").usd], loss ? [null, 0.9] : [0.4, null]);
    assert.deepEqual([cost.tools_usd, cost.billable_usd, cost.learning_spend.bill_usd], [bill, bill, bill]);
  });
}

for (const order of ["before", "after"]) for (const { independent, absorbedBrowser, total, bill } of [
  { independent: 0.9, absorbedBrowser: false, total: 1.3, bill: 1.3 },
  { independent: 0.75, absorbedBrowser: false, total: 1.15, bill: 1.15 },
  { independent: 0.9, absorbedBrowser: true, total: 1.31, bill: 1.3 },
]) {
  test(`a reconciled source bills the independent ${independent} ${order} the redirect, absorbed browser ${absorbedBrowser}`, async t => {
    const f = await fixture(t, { unpricedSource: true });
    await f.deliver(0.9);
    await f.finish({ independent, order, absorbedBrowser });
    const { cost, usage } = await f.view();
    assert.deepEqual([cost.usd, usage.total.usd, cost.tools_usd], [total, total, bill]);
    assert.deepEqual([cost.billable_usd, cost.learning_spend.bill_usd], [bill, bill]);
    assert.equal((await f.view()).cost.billable_usd, bill);
  });
}

for (const live of [false, true]) test(`a reconciled source leaves a missing destination price unknown, live ${live}`, async t => {
  const f = await fixture(t, { unpricedSource: true, live });
  await f.deliver(0.9);
  await f.finish({ absorbedBrowser: true });
  const view = await f.view();
  checkPartial(view, 0.41, live ? null : 0.4);
  assert.equal(view.cost.learning_spend.bill_usd, live ? null : 0.4);
});

for (const child of [0.9, 0.4]) {
  for (const stored of [undefined, 2.6 + child]) test(`a confirmed redirect removes only the misplaced ${child} from the read, stored ${stored}`, async t => {
    const f = await fixture(t);
    await f.deliver(child);
    await f.finish({ stored });
    assert.equal(await healedOverStore(f.store, id), false);
    const view = await f.view();
    checkPartial(view, 0.4, 0.4);
    assert.equal(view.cost.tools_usd, 0.4);
    assert.equal(view.cost.learning_spend.bill_usd, 0.4);
    assert.equal(view.line("other").usd, null);
    assert.equal((await f.store.runs.get(id)).costUsd, stored ?? null);
  });

  test(`lost acknowledgement on ${child} leaves the total uncertain and its durable charge intact`, async t => {
    const f = await fixture(t);
    await f.deliver(child, "after");
    await f.finish({ stored: 2.6 + child });
    const view = await f.view();
    const bill = child === 0.9 ? 1.3 : 0.8;
    assert.equal(view.line("other").usd, child);
    assert.equal(view.line("other").billable, true);
    assert.equal(view.cost.learning_spend.bill_usd, bill);
    checkPartial(view, 0.4, bill);
  });

  for (const order of ["before", "after"]) test(`independent 0.9 on the destination ${order} the redirected ${child} still counts once`, async t => {
    const f = await fixture(t);
    await f.deliver(child);
    await f.finish({ independent: 0.9, order });
    const { cost, usage, line } = await f.view();
    assert.deepEqual([cost.usd, cost.tools_usd, cost.billable_usd, usage.total.usd], [1.3, 1.3, 1.3, 1.3]);
    assert.equal(line("other").usd, 0.9);
  });
}

for (const loss of ["before", "after"]) test(`the marker survives loss ${loss} the child append and a new claim, then clears on acknowledgement`, async t => {
  const f = await fixture(t);
  await f.deliver(0.9, loss);
  const committed = await f.read();
  assert.equal(committed.awaiting[source].reported, 0.4);
  assert.deepEqual(committed.pendingRedirects, [marker]);
  assert.equal(await f.reclaim(), 2.4);
  assert.deepEqual((await f.read()).pendingRedirects, [marker]);
  assert.equal(await f.retry(0.9), 0.4);
  const ack = await f.read();
  assert.equal(ack.pendingRedirects, undefined);
  assert.equal(ack.awaiting?.[source], undefined);
  assert.equal(ack.settled, committed.settled);
  assert.equal(ack.mismatches.length, 1);
  assert.equal(await f.retry(0.9), undefined);
  assert.equal(await f.reclaim(), 2.4);
  await f.finish();
  checkPartial(await f.view(), 0.4, 0.4);
});

test("a lost response to the report write leaves the destination marker in that same write", async t => {
  const f = await fixture(t);
  const replace = f.store.settings.replaceIf.bind(f.store.settings);
  let lost = false;
  t.mock.method(f.store.settings, "replaceIf", async (...args) => {
    const ok = await replace(...args);
    if (ok && args[0] === key && args[2].awaiting?.[source]?.reported === 0.4 && !lost) {
      lost = true;
      throw new Error("response lost");
    }
    return ok;
  });
  await assert.rejects(f.deliver(0.9), /response lost/);
  assert.equal(lost, true);
  const row = await f.read();
  assert.equal(row.awaiting[source].reported, 0.4);
  assert.deepEqual(row.pendingRedirects, [marker]);
  assert.equal(await f.reclaim(), 2.4);
  assert.deepEqual((await f.read()).pendingRedirects, [marker]);
});

test("a redirect does not absorb an independent booking with a different ledger id at the same price", async t => {
  const f = await fixture(t);
  await f.deliver(0.9);
  await f.finish({ extra: true });
  const view = await f.view();
  checkPartial(view, 1.3, 1.3);
  assert.equal(view.line("lookup").usd, 0.9);
});

test("a refused redirect uses the runner price even for the partial subtotal", async t => {
  const f = await fixture(t, { estimated: false });
  await f.deliver(0.9);
  await f.finish();
  checkPartial(await f.view(), 0.4, 0.4);
});

test("a live run still waiting for the destination has no bill", async t => {
  const f = await fixture(t, { live: true });
  await f.deliver(0.9);
  await f.finish();
  checkPartial(await f.view(), 0.4, null);
});

test("an older report without delivery evidence keeps both booked figures", async t => {
  const f = await fixture(t);
  await f.deliver(0.9, "after");
  await f.seed(({ pendingRedirects, ...row }) => row);
  await f.finish();
  const { cost, usage } = await f.view();
  assert.deepEqual([cost.usd, cost.billable_usd, usage.total.usd], [1.3, 1.3, 1.3]);
});

test("a confirmed destination takes precedence if a copy of the source report also survives", async t => {
  const f = await fixture(t);
  const before = await f.read();
  await f.deliver(0.9);
  await f.seed(row => ({ ...row, awaiting: { ...row.awaiting, [source]: { ...before.awaiting[source], reported: 0.4 } } }));
  await f.finish();
  checkPartial(await f.view(), 0.4, 0.4);
});

test("a loss before the child write leaves no destination charge to bill", async t => {
  const f = await fixture(t);
  await f.deliver(0.9, "before");
  await f.finish();
  const view = await f.view();
  checkPartial(view, 0.4, 0.4);
  assert.equal(view.line("other").usd, null);
});

for (const acknowledged of [0.9, 0.4]) {
  const disagreement = acknowledged !== 0.4;
  test(`${disagreement ? "an amount disagreement" : "an agreed amount"} on the same receipt keeps the journal booking on the run read and /usage`, async t => {
    const f = await fixture(t);
    await f.deliver(acknowledged, undefined, source);
    const row = await f.read();
    assert.equal(row.pendingRedirects, undefined);
    const own = receiptDigest(source);
    // The ledger still records the runner's amount beside the acknowledged one.
    assert.deepEqual((row.mismatches ?? []).filter(m => m.intended === own), disagreement ? [{ intended: own, observed: own, usd: 0.4 }] : []);
    await f.finish({ independent: 0.9 });
    const { cost, usage, line } = await f.view();
    assert.equal(line("other").usd, 0.9);
    const total = disagreement ? 1.8 : 1.3;
    assert.deepEqual([cost.usd, cost.tools_usd, cost.billable_usd, usage.total.usd], [total, total, total, total]);
    assert.equal(usage.total.usd, cost.usd, "/usage and the run read agree");
  });
}

test("delivering the source on reclaim cannot confirm an earlier charge on another receipt", async t => {
  const f = await fixture(t);
  await f.deliver(0.9, "after");
  await f.reclaim();
  await f.deliver(0.4, undefined, source);
  assert.deepEqual((await f.read()).pendingRedirects, [marker]);
  await f.finish();
  assert.equal(await healedOverStore(f.store, id), false);
  checkPartial(await f.view(), 0.4, 1.3);
});

test("an unpriced paid line alone preserves the stored amount unless its ceiling check failed", async t => {
  const f = await fixture(t, { ordinary: true });
  await f.finish({ stored: 0.9 });
  const { epoch } = await f.store.runs.get(id);
  const reports = { committed: [], mismatches: [] };
  for (const storedCeiling of [true, false]) {
    const read = await runCostOverStore(f.store, id, null, undefined, true, { epoch, storedCeiling, reports });
    assert.deepEqual([read.all.usd, read.all.all_in_usd], [0.9, 0.9]);
  }
  const unread = await runCostOverStore(f.store, id, null, undefined, true, { epoch, storedCeiling: true, reports: null });
  assert.equal(unread.all.usd, null);
});

test("a failed estimate check keeps the tools lines and withholds the bill without a redirect", async t => {
  const f = await fixture(t, { offline: true });
  await f.finish({ independent: 0.9 });
  const { cost, usage, line } = await f.view();
  assert.deepEqual([cost.usd, cost.so_far_usd, cost.unpriced, cost.billable_usd, cost.learning_spend.bill_usd], [null, 0, 2, null, null]);
  assert.deepEqual(usage.total, { usd: null, so_far_usd: 0, unpriced: 2 });
  assert.deepEqual([line("fal").usd, line("other").usd], [2.6, 0.9]);
  assert.ok(usage.lines.every(l => l.billable));
});

test("once both receipts have folded, a failed ledger read still rejects the run and usage reads", async t => {
  const f = await fixture(t, { offline: true });
  await f.deliver(0.4, undefined, source);
  await f.finish({ independent: 0.9 });
  await assert.rejects(f.view(), /ledger unavailable/);
  await assert.rejects(f.usage(), /ledger unavailable/);
});

for (const child of [0, 0.9]) for (const loss of [undefined, "before", "after"]) {
  for (const stored of [undefined, 2.6 + child]) test(`zero report to ${child}, loss ${loss}, stored ${stored} keeps only a proven zero`, async t => {
    const f = await fixture(t, { report: 0 });
    await f.deliver(child, loss);
    await f.finish({ stored });
    const view = await f.view();
    const { cost, usage } = view;
    if (loss === "after" && child === 0) {
      // Even if the destination charge is independent, it cannot change the total.
      assert.deepEqual([cost.usd, usage.total.usd, cost.billable_usd, cost.learning_spend.bill_usd], [0, 0, 0, 0]);
      return;
    }
    // Without a stored figure or a child write, the original missing line
    // already left only the source's known zero on the bill.
    const bill = loss === "after" ? child : loss === "before" && stored === undefined ? 0 : null;
    checkPartial(view, 0, bill);
    assert.equal(cost.learning_spend.bill_usd, bill);
  });
}
