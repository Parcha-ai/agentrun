import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { jevAllowance } from "../dist/runner/jev-allowance.js";
import { startRunnerProcess } from "../dist/runner/main.js";
import { storeOn } from "./store-helpers.mjs";
import { startServe, withEnv } from "./support.mjs";

const setting = "AGENTRUN_JEV_OPERATOR_RUN_USD";

for (const [value, micros] of [[undefined, 500000], ["0.10", 100000], ["0.000123", 123], ["0.0001231", 124]]) {
  test(`operator Jev ceiling ${value ?? "unset"} admits exactly ${micros} microdollars`, async t => {
    const { store } = await storeOn(t);
    await store.agents.create({ id: "agent", name: "Reader" }, { id: "rev", kind: "agentic", body: { instructions: "Read.", tools: [] } });
    await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" });
    const claim = await store.claim("run", "runner");
    const reserve = jevAllowance(store, claim, value === undefined ? {} : { [setting]: value }, () => {});
    await reserve((micros - 2) / 1e6);
    await reserve(0.000002);
    await assert.rejects(reserve(0.000001), { code: "operator_jev_ceiling" });
    assert.equal((await store.settings.get("runner-jev.run")).spent, micros);
  });
}

for (const value of ["-1", "abc", "0.5usd", "", "1e2", "99999999999999999"]) {
  test(`malformed operator Jev ceiling ${JSON.stringify(value)} refuses server startup`, async t => {
    withEnv(t, { [setting]: value });
    const data = mkdtempSync(join(tmpdir(), "jev-limit-"));
    t.after(() => rmSync(data, { recursive: true, force: true }));
    await assert.rejects(startServe({ data, port: 0, runnerApart: true }).then(server => server.close()), /AGENTRUN_JEV_OPERATOR_RUN_USD.*non-negative decimal/);
  });
}

test("a separate runner refuses a malformed operator Jev ceiling before opening the store", async t => {
  const dataDir = mkdtempSync(join(tmpdir(), "jev-runner-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  await assert.rejects(startRunnerProcess({ dataDir, env: { [setting]: "-1" } }), /AGENTRUN_JEV_OPERATOR_RUN_USD.*non-negative decimal/);
});

test("only reservations that can still settle make the operator ceiling retryable", async t => {
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent", name: "Reader" }, { id: "rev", kind: "agentic", body: { instructions: "Read.", tools: [] } });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" });
  const claim = await store.claim("run", "runner");
  const reserve = jevAllowance(store, claim, {}, () => {});
  const settle = await reserve(0.25);
  const unknown = await reserve(0.25);
  const refused = (book, retryable) => assert.rejects(book(0.01), { code: "operator_jev_ceiling", retryable });
  await settle(0.25);
  await refused(reserve, true);
  // The settled quarter stays spent even if the live call returns its entire hold.
  await assert.rejects(reserve(0.250001), { code: "operator_jev_ceiling", retryable: false });
  await unknown(null);
  await refused(reserve, false);
  await store.release(claim);
  await refused(jevAllowance(store, await store.claim("run", "next"), {}, () => {}), false);
  assert.equal((await store.settings.get("runner-jev.run")).spent, 500000);
});

test("local receipts last through recovery and expire on the next claim's first allowance write", async t => {
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent", name: "Reader" }, { id: "rev", kind: "agentic", body: { instructions: "Read.", tools: [] } });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" });
  const first = await store.claim("run", "first");
  const reserve = jevAllowance(store, first, {}, () => {});
  for (let i = 1; i <= 5; i++) {
    const settle = await reserve(0.01);
    await settle(0.02, undefined, undefined, undefined, { decisionId: "ask", entry: i, turn: i });
  }
  const read = () => store.settings.get("runner-jev.run");
  assert.equal((await read()).local.length, 5);
  await store.release(first);
  const next = await store.claim("run", "next");
  let writes = 0;
  const settings = {
    get: key => store.settings.get(key),
    replaceIf: (...args) => { writes++; return store.settings.replaceIf(...args); },
  };
  const book = jevAllowance({ settings }, next, {}, () => {});
  assert.equal((await read()).local.length, 5);
  await book(0.01);
  assert.equal(writes, 1);
  const after = await read();
  assert.deepEqual([after.epoch, after.spent, after.local?.length ?? 0], [next.epoch, 110000, 0]);
});

test("ordinary resume reads the operator row once and requires no other store access", async () => {
  const { recoverLocalDecisions } = await import("../dist/runner/local-decisions.js");
  const reads = [];
  const store = { settings: { get: async key => { reads.push(key); return { epoch: 1, spent: 10000 }; } } };
  await recoverLocalDecisions(store, { runId: "run", epoch: 2 }, {});
  assert.deepEqual(reads, ["runner-jev.run"]);
});
