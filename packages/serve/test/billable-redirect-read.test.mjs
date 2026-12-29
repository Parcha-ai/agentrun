// The run read beside /usage for a refused redirect, with and without an absorbed line and with each figure the run's
// end may keep: the raw journal still lacks the source's price, so its non-billable part is unknown and the read bills
// /usage's billable lines from its known lines.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { runnerLedger } from "../dist/runner/runner-ledger.js";
import { runUsageOverStore } from "../dist/run-usage.js";
import { knownLinesOverStore, paidPartsOverStore } from "../dist/store-view.js";
import { queued, storeOn, T0 } from "./store-helpers.mjs";
const { runReadRoutes: routes } = await import("../dist/routes/run-read.js");
const runId = "run-1";
const A = "source-receipt";
const C = "unknown-receipt";
const round = (x) => Math.round(x * 1e12) / 1e12;

/** As runner-redirect-cap.test.mjs sets up: source A held `hold`, step C held 2 awaiting its own report; `race` adds a browser a
 *  create race left running ($0.0625, absorbed) to the paid-tools session. */
async function setup(t, { hold = 2, race = false, stored } = {}) {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim(runId, "runner", { leaseMs: 60_000 });
  const sessions = memorySessionStore();
  const paid = await runCap({ sessions, capUsd: () => 20, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
  const ledger = runnerLedger(store, claim, 40, () => {});
  const both = ledger.over(paid);
  await both.admit({ id: A, name: "render", basis: "estimate", holdUsd: hold, chargedBy: "fal", reported: true });
  await both.settle(A, null, { awaitingCharge: { key: A } });
  await both.admit({ id: C, name: "render", basis: "estimate", holdUsd: 2, chargedBy: "other", reported: true });
  await both.settle(C, null, { awaitingCharge: { key: C } });
  const redirect = (child) => ledger.over({ ...paid, amend: (_, price) => paid.amend(C, async (unit, matched, ceiling) => { await price(unit, matched, ceiling); return child; }) });
  const own = (usd) => both.amend(C, () => usd);
  const end = async () => {
    const records = await sessions.read(TOOL_SESSION);
    const journal = store.journal(claim);
    const conversation = await journal.mintId();
    const writes = [1, conversation].map((id) => ({ type: "conversation", value: { id } }));
    const extra = race ? [
      { kind: "runner.request", data: { turn: 90, model: "paid:browser", paid: true, charged_by: "browserbase", tool: "browser", tag: "unheld:bb-raced", ref: "browser:unheld:bb-raced/final" } },
      { kind: "runner.turn", data: { turn: 90, usd: 0.0625, bookedUsd: 0.0625, rule: "answered" } },
      { kind: "agentrun.browser_charged", root: true, data: { tool: "browser", charged_by: "browserbase", seconds: 60, tag: "unheld:bb-raced", final: true } },
    ] : [];
    for (const { root, ...row } of [{ kind: "agentrun.session.key", data: { key: TOOL_SESSION, conversation } }, ...records, ...extra]) {
      const conversationId = row.kind === "agentrun.session.key" || root ? 1 : conversation;
      writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId, ...row } });
    }
    await commitWrites(journal, writes, BACKGROUND_CONTEXT);
    // `stored`: a figure the run's end kept on its row: the run cap's (source at its hold) or /usage's.
    const costUsd = stored === "cap" ? round(paid.spentUsd() + (race ? 0.0625 : 0)) : typeof stored === "number" ? stored : undefined;
    await store.runs.update(claim, { state: "ended", outcome: "completed", endedAt: T0 + 1_000, ...(costUsd !== undefined ? { costUsd } : {}) });
  };
  return { store, redirect, own, end };
}

const read = async (store) => {
  const usage = await runUsageOverStore(store, runId);
  const parts = await paidPartsOverStore(store, runId);
  const known = await knownLinesOverStore(store, runId);
  const { runRead } = routes({ ctx: BACKGROUND_CONTEXT, readSources: { store }, runReadDepsFor: () => ({ origin: "", serverSecrets: () => [] }),
    learning: "off", learningShown: async () => ({ name: (x) => x }) });
  const { cost } = await runRead(runId, "");
  const lines = usage.lines;
  return {
    usage: { total: usage.total, billable: round(lines.filter((l) => l.billable && l.usd !== null).reduce((a, l) => a + l.usd, 0)),
      nonBillable: lines.filter((l) => !l.billable).map((l) => [l.charged_by ?? l.provider, l.usd, l.absorbed ?? null]) },
    parts, known: known ?? null,
    route: { usd: cost.usd, upper_bound: cost.upper_bound ?? null, unpriced: cost.unpriced ?? null, tools_usd: cost.tools_usd, billable_usd: cost.billable_usd },
  };
};

for (const stored of [undefined, "cap", "usage"]) for (const race of [false, true]) for (const hold of [1, 2]) for (const reports of [true, false]) {
  test(`redirect refused at 1.5, source held ${hold}, C ${reports ? "reports 0.4" : "never reports"}${race ? ", plus an absorbed create-race browser 0.0625" : ""}${stored ? `, row cost the ${stored}'s` : ""}: the run read bills /usage's billable lines`, async (t) => {
    const run = await setup(t, { hold, race, stored: stored === "usage" ? round((reports ? 1.9 : 1.5) + (race ? 0.0625 : 0)) : stored });
    assert.equal(await run.redirect(1.5).amend(A, () => 1.5), undefined, "refused");
    if (reports) assert.equal(await run.own(0.4), 0.4);
    await run.end();
    const got = await read(run.store);
    assert.equal(got.route.billable_usd, got.usage.billable, "the run read's billable_usd is /usage's billable lines");
  });
}
