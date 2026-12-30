// A job's final bill counts for the run's cap only while nothing was worked out from the count without it: not once the run
// ended, paused or waited after the job was sent, and not while a command of the run waits to be taken. Both are looked at in
// the commit that writes the bill, over a real store and a real journal, by the claim that sent the job and by a later one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { sessionSpendOf } from "@parcha/agentrun-kernel";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { sendCommand } from "../dist/runner/commands.js";
import { RESTS } from "../dist/runner/journal-kinds.js";
import { journalSessions } from "../dist/runner/sessions.js";
import { stores } from "./runner-support.mjs";

const LIMIT = 11;
const BILL = 1;

/** A claimed run whose paid-tools session has one job, counted at LIMIT. `job(id)` sends another, `rest(kind)` writes an
 *  entry on its root, `bill(id)` names a job's final cost, `counts()` is what a claim that opens now counts. */
async function started(t) {
  const db = await stores({ runners: 1, t });
  const store = db.runners[0];
  await db.server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Go." }, place: { mode: "runner" }, max_cost_usd: 40 } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 180_000 });
  const harness = await Harness.open(store.journal(claim), { models: createModels(), registry: createRegistry(), onReport() {} }, ctx);
  t.after(() => harness.close(ctx).catch(() => {}));
  const root = await harness.root(ctx);
  const sessions = journalSessions(harness, ctx, store);
  const paid = await runCap({ sessions, capUsd: () => 40, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
  const job = async (id) => {
    await paid.admit({ id, name: "fal", holdUsd: LIMIT, basis: "a job", chargedBy: "fal" });
    await paid.settle(id, LIMIT, { awaitingCharge: { key: `fal:${id}`, ceilingUsd: LIMIT, unitUsd: 1 } });
  };
  await job("one");
  return {
    store, server: db.server, paid, job, harness, claim,
    bill: (id = "one") => paid.bill(`fal:${id}`, BILL),
    rest: (kind) => harness.commit((tx) => tx.appendEntry(root.id, { kind, data: {} }), ctx),
    counts: async () => {
      const records = await journalSessions(harness, ctx, store).read(TOOL_SESSION);
      return sessionSpendOf(records).figures.reduce((sum, { usd }) => sum + usd, 0);
    },
  };
}
const stands = async (run, usd, what) => {
  assert.equal(await run.counts(), usd, `${what}: as the journal says it`);
  assert.equal(run.paid.capSpentUsd(), usd, `${what}: as this claim counts it`);
};

test("the turn that sent the job goes on: it falls to its bill, once", async (t) => {
  const run = await started(t);
  assert.deepEqual(await run.bill(), { wasUsd: LIMIT, usd: BILL });
  await stands(run, BILL, "the bill");
  assert.equal(await run.bill(), undefined);
  await stands(run, BILL, "named again");
});

for (const kind of RESTS) {
  test(`${kind} after the job was sent: its bill counts nothing; a job sent after it falls to its own`, async (t) => {
    const run = await started(t);
    await run.rest(kind);
    assert.equal(await run.bill(), undefined);
    await stands(run, LIMIT, "the count at rest");
    await run.job("two");
    await run.bill("two");
    await stands(run, LIMIT + BILL, "the later job alone");
  });
}

test("the run's end asked for just before the bill, neither yet written: the end comes first and the count stands", async (t) => {
  const run = await started(t);
  const [, fell] = await Promise.all([run.rest("agentrun.end"), run.bill()]);
  assert.equal(fell, undefined);
  await stands(run, LIMIT, "the count at the end");
});

for (const [kind, body] of [["stop", {}], ["cancel", {}], ["steer", { text: "Go on." }], ["raise", { capUsd: 50 }]]) {
  test(`a ${kind} accepted and not taken yet: the bill counts nothing, on this claim or the next`, async (t) => {
    const run = await started(t);
    await sendCommand(run.server, "run-1", { kind, body });
    assert.equal(await run.bill(), undefined);
    await stands(run, LIMIT, "the count the command was worked out from");
  });
}

test("a raise that is taken, in the turn that sent the job: it falls to its bill", async (t) => {
  const run = await started(t);
  const sent = await sendCommand(run.server, "run-1", { kind: "raise", body: { capUsd: 50 } });
  await run.store.runs.update(run.claim, {}, { take: [sent.id] });
  await run.bill();
  await stands(run, BILL, "the bill");
});

test("another run's waiting command holds no bill of this run back", async (t) => {
  const run = await started(t);
  await run.server.runs.create({ id: "run-2", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Go." }, place: { mode: "runner" } } });
  await sendCommand(run.server, "run-2", { kind: "steer", body: { text: "Go on." } });
  await run.bill();
  await stands(run, BILL, "the bill");
});
