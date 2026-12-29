// A view and a cost read of a run at work, with an operator's decisions and a retried claim, miss no read ahead: a miss
// is an assertion failure here, not only the process's exit code.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { queued, storeOn } from "./store-helpers.mjs";

const { viewOverStore, runCostOverStore } = await import("../dist/store-view.js");
const { readAheadFallbacks } = await import("../dist/read-ahead.js");
const { jevAllowance } = await import("../dist/runner/jev-allowance.js");
const { decisionKey } = await import("../dist/workflow/decisions.js");

let id = 0;
const e = (conversationId, kind, data) => ({ id: String(++id), conversationId, kind, data });
const keys = () => [
  e(1, "agentrun.session.key", { key: "harness", conversation: 7 }),
  e(1, "agentrun.session.key", { key: "decisions", conversation: 8 }),
  e(1, "agentrun.session.key", { key: "paid-tools", conversation: 9 }),
];

/** Count every store method reached, by its path, through snapshots and sub-stores. */
function counting(store) {
  const seen = new Map();
  const wrap = (target, path) => new Proxy(target, {
    get(of, prop) {
      const value = Reflect.get(of, prop, of);
      if (typeof prop !== "string") return value;
      const at = path ? `${path}.${prop}` : prop;
      if (typeof value === "function") {
        if (prop === "snapshot") return (read, ...rest) => value.call(of, (inside) => read(wrap(inside, path)), ...rest);
        return (...args) => { seen.set(at, (seen.get(at) ?? 0) + 1); return value.apply(of, args); };
      }
      if (value && typeof value === "object" && !Array.isArray(value) && path === "") return wrap(value, at);
      return value;
    },
  });
  return { store: wrap(store, ""), seen };
}

async function atWork(t, { operator = true, retry = true } = {}) {
  const { store } = await storeOn(t);
  const runId = "run-1";
  await queued(store, runId);
  const append = async (claim, records, writes = []) => {
    const journal = store.journal(claim);
    for (const record of records) writes.push({ type: "entry", value: { ...record, id: await journal.mintId() } });
    await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  };
  let claim = await store.claim(runId, "first", { leaseMs: 60_000 });
  await append(claim, [...keys(), e(7, "runner.request", { turn: 1, model: "m" }), e(7, "runner.turn", { turn: 1, usd: 0.25, bookedUsd: 0.25, cut: true, rule: "cut" })],
    [1, 7, 8, 9].map((n) => ({ type: "conversation", value: { id: n } })));
  if (retry) {
    await store.release(claim, { cut: "drain" });
    claim = await store.claim(runId, "second", { leaseMs: 60_000 });
  }
  if (operator) {
    const journal = store.journal(claim);
    const settle = await jevAllowance(store, claim, {}, assert.fail)(0.125);
    await settle(0.125, false);
    await commitWrites(journal, [
      { type: "document.create", record: { id: await journal.mintId(), kind: "agentrun.decisions", scope: { kind: "session" }, history: "latest", fork: "asOf", key: decisionKey(0) }, content: { kind: "base", version: 1, value: { decision_id: "d1", provider: "jev", model: "jev-1.14.0" } } },
    ], BACKGROUND_CONTEXT);
    await append(claim, [e(8, "runner.request", { turn: 2, model: "decision:d1" }), e(8, "runner.turn", { turn: 2, usd: 0.125, bookedUsd: 0.125, rule: "answered" })]);
  }
  return { store, runId };
}

for (const [name, options] of [["operator + retried claim", {}], ["operator, one claim", { retry: false }], ["retried claim, no operator", { operator: false }], ["one claim, no operator", { operator: false, retry: false }]]) {
  test(`a run at work (${name}): its view and its cost read miss no read ahead`, async (t) => {
    const { store: raw, runId } = await atWork(t, options);
    const { store, seen } = counting(raw);
    const before = readAheadFallbacks.missed;
    await viewOverStore(store, runId, { origin: "https://run.test", serverSecrets: () => [] });
    seen.clear();
    await runCostOverStore(store, runId, null);
    const missed = readAheadFallbacks.missed - before;
    readAheadFallbacks.missed = before;
    assert.equal(missed, 0, "every read the view and the cost read made was read ahead");
  });
}
