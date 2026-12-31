// What a run's earlier claim left out when its runner went, booked by a claim that ends the run with no loop: each model
// request it admitted and never saw answered is booked once, cut, at its hold (the kernel's bookCut, the rule every
// loop's booking takes before it sends anything), so the run's cost reads what it may have spent, never an unknown.

import type { Context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { bookPendingReceipts, modelPortFor } from "@parcha/agentrun-kernel";
import { DECISION_SESSION, paidCalls, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { COMPUTE_TOOL } from "../cap.js";
import { bookOwed, type OwedIntervals } from "../compute-cost.js";
import type { ModelReports } from "../store/model-reports.js";
import type { Claim, Journal } from "./loop-contract.js";
import { journalSessions } from "./sessions.js";

/** `journal` as its Harness sees it: every method its own, but close, which is the claim's to do. */
export function unclosed<T extends object>(journal: T): T {
  return new Proxy(journal, {
    get(target, key) {
      if (key === "close") return async () => undefined;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Deliver committed prices without starting the agent or cutting any unrelated request. */
export async function bookToolReceipts(journal: Journal, context: Context, flush: () => Promise<void>, reports: readonly { key: string; usd: number }[], { pending }: { pending: boolean }): Promise<void> {
  const harness = await Harness.open(unclosed(journal), { models: createModels(), registry: createRegistry(), onReport: () => {} }, context);
  try {
    const sessions = journalSessions(harness, context, { flush });
    if (!(await sessions.keys()).includes(TOOL_SESSION)) return;
    const writer = await sessions.open(TOOL_SESSION);
    if (pending) await bookPendingReceipts(writer);
    if (!reports.length) return;
    // Amend only the matching receipt. A price already delivered wins.
    const booking = await modelPortFor(writer, { key: TOOL_SESSION });
    for (const { key, usd } of reports) {
      // Outside the live stop retry, only lower an existing price. A report
      // cannot supply a first price after the journal refused that charge.
      await booking.amend(key, (_unit, _receipt, ceiling) =>
        pending || (ceiling !== undefined && usd < ceiling) ? usd : undefined);
    }
  } finally {
    await harness.close(context).catch(() => undefined);
  }
}

/** Books, under the claim that holds `journal`, every model request of the run's sessions that an earlier claim left
 *  open (bookCut: at its hold, else at an unknown price). The paid-tools and decisions sessions are not model requests'
 *  and stay as they are. Idempotent: a booked request is answered. */
export async function bookCutRequests(journal: Journal | (() => Journal), context: Context, flush: () => Promise<void>,
  recovery?: { reports: ModelReports | undefined; claim: Claim; reportsOnly?: boolean }): Promise<void> {
  // An active loop can still have requests in flight. Visit only sessions with reports and cut nothing.
  const keys = recovery?.reportsOnly ? new Set((await recovery.reports?.forRun(recovery.claim.runId) ?? []).map(row => row.key)) : undefined;
  if (keys?.size === 0 || context.abortSignal?.aborted) return;
  const source = typeof journal === "function" ? await journal() : journal;
  const harness = await Harness.open(unclosed(source), { models: createModels(), registry: createRegistry(), onReport: () => {} }, context);
  try {
    const sessions = journalSessions(harness, context, { flush });
    for (const key of await sessions.keys()) {
      if (key === TOOL_SESSION || key === DECISION_SESSION || (keys && !keys.has(key))) continue;
      const writer = await sessions.open(key);
      const modelReports = recovery?.reports?.session(recovery.claim, key, undefined, context.abortSignal);
      await (await modelPortFor(writer, { key, ...(modelReports && { modelReports }) })).bookCut(keys ? () => false : undefined);
    }
    await flush();
  } finally {
    await harness.close(context).catch(() => undefined);
  }
}

/** Books, for an end written with no loop, the time of the run's computers that its process went without booking (store
 *  ComputerIntervals.owedForRun; bookOwed: each stretch once, at the prices it was held at), and settles the computer
 *  steps that process left open: a hold is given back, time already owed is booked at its figure. Every other paid step
 *  stays as it is. A run owed nothing that has no paid-tools session gets none. */
export async function bookOwedComputers(journal: Journal, context: Context, flush: () => Promise<void>, { intervals, runId }: { readonly intervals: OwedIntervals | undefined; readonly runId: string }): Promise<void> {
  // A store that keeps no owed time (an older test's) owes none.
  if (typeof intervals?.owedForRun !== "function") return;
  const owed = (await intervals.owedForRun(runId)).length > 0;
  const harness = await Harness.open(unclosed(journal), { models: createModels(), registry: createRegistry(), onReport: () => {} }, context);
  try {
    const sessions = journalSessions(harness, context, { flush });
    // Nothing owed: only a computer step left open is settled, in the session that holds it.
    if (!owed && !(await sessions.keys()).includes(TOOL_SESSION)) return;
    const writer = await sessions.open(TOOL_SESSION);
    const ours = (request: unknown) => (request as { tool?: unknown } | undefined)?.tool === COMPUTE_TOOL;
    // Its provider is owed it: no cap is asked.
    const paid = await paidCalls(writer, async () => undefined, { flush, cutOnly: ours });
    await bookOwed({ ledger: { paid }, intervals, runId });
    await flush();
  } finally {
    await harness.close(context).catch(() => undefined);
  }
}
