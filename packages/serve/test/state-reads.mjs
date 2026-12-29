// Shared by the tests that a server's read of a run is the same whether its journal comes without the harness's kept
// state (Store.readJournal's `withoutState`) or whole: every such read, made on two stores of the same file, each with
// its own memory, one of them reading every journal whole.
import assert from "node:assert/strict";
import { mock } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { factoryLastActivity } from "../dist/factory-activity.js";
import { computerHoldOf } from "../dist/computer-commands.js";
import { driverPin } from "../dist/graph-view.js";
import { modelsInFlight } from "../dist/in-flight.js";
import { roundOpen } from "../dist/learning-rounds.js";
import { runRollouts } from "../dist/rollouts.js";
import { runCutValues } from "../dist/run-cut.js";
import { servedRunTrace } from "../dist/run-trace.js";
import { servedTimelineRows } from "../dist/run-timeline-served.js";
import { liveUsageOverStore, runUsageOverStore, servedRunUsage, usageJournalSample } from "../dist/run-usage.js";
import { traceOf } from "../dist/runner/learning-end.js";
import { journalRecords } from "../dist/runner/journal-reader.js";
import { metersOverStore, spendOverStore, spentOverStore } from "../dist/store-reads/cap.js";
import { decisionsOverStore } from "../dist/store-reads/decisions.js";
import { runEntries, runReflect, runTimeline } from "../dist/store-reads/journal.js";
import { factsOverStore, healedOverStore, knownLinesOverStore, listingOverStore, momentOverStore, paidPartsOverStore, runCostOverStore, statusOverStore, summaryOverStore, timelineOverStore, toolsUsdOverStore, viewOverStore, withheldOverStore } from "../dist/store-view.js";
import { unifiedUsage } from "../dist/unified-usage.js";

export const SERVED = { withoutState: true };

/** `store` with every journal read whole: `withoutState` dropped from each, its snapshots' and its origin's too. */
export function wholeState(store) {
  const kept = new WeakMap();
  const wrapped = (target) => {
    if (!kept.has(target)) kept.set(target, new Proxy(target, {
      get(of, key) {
        if (key === "readJournal") return (runId, { withoutState: _, ...options } = {}) => of.readJournal(runId, options);
        if (key === "origin") return wrapped(of.origin);
        if (key === "snapshot") return (read) => of.snapshot((inner) => read(wrapped(inner)));
        const value = Reflect.get(of, key, of);
        return typeof value === "function" ? value.bind(of) : value;
      },
    }));
    return kept.get(target);
  };
  return wrapped(store);
}

/** What each read of run `id` on the server answers, by its name; a read that throws, its words. */
async function answers(store, id) {
  const deps = { origin: "https://run.test", serverSecrets: () => ["a-server-secret-0123456789"], sealKey: undefined, keyEnv: () => ({}) };
  const url = new URL(`https://run.test/runs/${id}/rollouts`);
  const row = await store.runs.get(id);
  const reads = {
    view: () => viewOverStore(store, id, deps),
    status: () => statusOverStore(store, id, deps),
    summary: () => summaryOverStore(store, id, deps),
    listing: () => listingOverStore(store, id, deps),
    facts: () => factsOverStore(store, id, deps),
    moment: () => momentOverStore(store, id, deps),
    withheld: () => withheldOverStore(store, id, deps),
    timeline: () => timelineOverStore(store, id, deps),
    servedTimeline: () => servedTimelineRows(deps, store, id, context),
    servedCalls: () => servedTimelineRows(deps, store, id, context, true),
    runTimeline: () => runTimeline(store, id, context),
    usage: () => runUsageOverStore(store, id),
    servedUsage: () => servedRunUsage(deps, store, id),
    liveUsage: () => liveUsageOverStore(store, id),
    usageSample: () => usageJournalSample(store, id),
    unifiedUsage: () => unifiedUsage(store),
    cost: () => runCostOverStore(store, id, null),
    toolsUsd: () => toolsUsdOverStore(store, id),
    paidParts: () => paidPartsOverStore(store, id),
    knownLines: () => knownLinesOverStore(store, id),
    healed: () => healedOverStore(store, id),
    spent: () => spentOverStore(store, id, context),
    spend: () => spendOverStore(store, id, context),
    wholeSpend: () => spendOverStore(store, id, context, "whole"),
    meters: () => metersOverStore(store, id, context),
    decisions: () => decisionsOverStore(store, id, context),
    reflect: () => runReflect(store, id, context),
    learningTrace: () => traceOf(store, id, []),
    roundOpen: () => roundOpen(store, row),
    cut: () => runCutValues(deps, store, id),
    rollouts: () => runRollouts(deps, store, id, url, context),
    lastActivity: async () => factoryLastActivity(await journalRecords(store.readJournal(id, SERVED), context)),
    inFlight: async () => modelsInFlight(await runEntries(store, id, context)),
    trace: () => servedRunTrace(deps, store, id, context),
    computerHold: () => computerHoldOf(store, id),
    graphPin: () => driverPin(store, id, context),
  };
  const out = {};
  for (const [name, read] of Object.entries(reads)) {
    out[name] = await read().then((value) => ({ value }), (error) => ({ threw: `${error?.name}: ${error?.message}` }));
  }
  return out;
}

const bytes = (value) => JSON.stringify(value, (_, each) => (each instanceof Map || each instanceof Set ? [...each] : each));

/** Reads run `id` every way the server does, on `served` as the server reads it and on `other` (a second store of the same
 *  file) with every journal whole, at one moment, and asserts the same bytes of each. Returns the answers, and how many of
 *  the run's records came as stubs. */
export async function sameWithoutState(served, other, id) {
  const whole = (await journalRecords(other.readJournal(id), context)).entries;
  const stubs = (await journalRecords(served.readJournal(id, SERVED), context)).entries;
  assert.deepEqual(stubs.map(({ id, conversationId, kind }) => [id, conversationId, kind]), whole.map(({ id, conversationId, kind }) => [id, conversationId, kind]), "the same records, in the same order");
  const left = whole.filter((entry, i) => bytes(entry) !== bytes(stubs[i]));
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    const [a, b] = [await answers(served, id), await answers(wholeState(other), id)];
    for (const name of Object.keys(a)) assert.equal(bytes(a[name]), bytes(b[name]), `${name}: the same bytes with the kept state and without`);
    return { answers: a, left };
  } finally {
    mock.timers.reset();
  }
}
