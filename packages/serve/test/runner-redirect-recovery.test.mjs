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
import { healedOverStore } from "../dist/store-view.js";
import { call } from "./tool-admission-support.mjs";
import { queued, storeOn, T0 } from "./store-helpers.mjs";

const id = "run-1", source = "job", destination = "render";
const key = runnerLedgerKey(id);
const marker = { intended: receiptDigest(source), observed: receiptDigest(destination), usd: 0.4 };

async function fixture(t, { estimated = true, live = false } = {}) {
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
  const first = runnerLedger(store, claim, 40).over(await open());
  await first.admit({ id: destination, name: "render", basis: "estimate", holdUsd: 2, chargedBy: "other", reported: true });
  await first.settle(destination, null, { awaitingCharge: { key: destination } });
  await first.admit({ id: source, name: "fal lightricks/ltx-2.5/text-to-video/fast", basis: "estimate", holdUsd: 2.6, chargedBy: "fal", pending: true });
  await first.rememberCharge(source, { key: source, ceilingUsd: 2.6, limitUsd: 2.6, ...(estimated ? { unitLimit: 260 } : {}) });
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
        return target.settings.get(k);
      } };
      const value = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
  }
  const { runRead } = runReadRoutes({
    ctx, readSources: { store: counted(store) }, runReadDepsFor: () => ({ origin: "", serverSecrets: () => [] }),
    learning: "off", learningShown: async () => ({ name: x => x }),
  });
  return {
    store, read,
    async seed(update) {
      const row = await read();
      assert.equal(await store.settings.replaceIf(key, row, update(row), claim), true);
    },
    async deliver(child, loss, to = destination) {
      const delivery = ledger.over({ ...paid, amend: async (_, price) => {
        const result = await paid.amend(to, async (...args) => {
          await price(...args);
          if (loss === "before") throw new Error("delivery lost");
          return child;
        });
        if (loss === "after") throw new Error("delivery lost");
        return result;
      } }).amend(source, () => 0.4);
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
    async finish({ stored, independent, order, extra = false } = {}) {
      const records = await sessions.read(TOOL_SESSION);
      const turn = records.find(e => e.kind === "runner.turn" && e.data.awaitingCharge?.key === destination).data.turn;
      if (independent !== undefined) {
        const index = records.findIndex(e => e.kind === "runner.charge");
        const at = order === "before" && index >= 0 ? index : records.length;
        records.splice(at, 0, { kind: "runner.charge", data: { turn, key: destination, usd: independent } });
      }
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
      const usage = await runUsageOverStore(store, id);
      return { cost, usage, line: name => usage.lines.find(l => l.charged_by === name) };
    },
  };
}

function checkPartial({ cost, usage }, known, bill) {
  assert.deepEqual([cost.usd, cost.so_far_usd, cost.unpriced], [null, known, 1]);
  assert.deepEqual(usage.total, { usd: null, so_far_usd: known, unpriced: 1 });
  assert.equal(cost.billable_usd, bill);
}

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

test("an amount disagreement on the same receipt keeps the journal booking on the run read", async t => {
  const f = await fixture(t);
  await f.deliver(0.9, undefined, source);
  assert.equal((await f.read()).pendingRedirects, undefined);
  await f.finish({ independent: 0.9 });
  const { cost, usage, line } = await f.view();
  assert.equal(line("other").usd, 0.9);
  assert.deepEqual([cost.usd, cost.tools_usd, cost.billable_usd, usage.total.usd], [1.8, 1.8, 1.8, 1.3]);
});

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
