import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { DECISION_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import type { RunLaunch } from "../run-launch.js";
import type { Claim, Store } from "../store/store.js";
import { LIGHT_JOURNAL, runEntries } from "../store-reads/journal.js";
import type { LocalReceipt } from "./decision-ticket.js";
import { jevAllowanceKey } from "./jev-allowance.js";
import { sessionConversations } from "./metrics.js";
import { runnerLedgerKey } from "./runner-ledger.js";
import { journalSessions } from "./sessions.js";
import { turnAdmission } from "./turn-limits.js";

// The operator settled, but the claim may have ended before the customer journal recorded the answer.
// Restore only the price of the original admission. The workflow still owns the outcome of the decision.
export async function recoverLocalDecisions(store: Store, claim: Claim, launch: RunLaunch) {
  const { runId } = claim;
  const allowance = await store.settings.get(jevAllowanceKey(runId)) as { local?: LocalReceipt[] } | undefined;
  if (!allowance?.local?.length) return;
  const entries = await runEntries(store, runId, context, LIGHT_JOURNAL);
  const conversation = sessionConversations(entries).get(DECISION_SESSION);
  if (conversation === undefined) return;
  const attempts = (await store.runAttempts.forRun(runId)).toSorted((a, b) => a.epoch - b.epoch);
  const starts = new Map<number, { entry: number; model: string; ledgerId?: string }>();
  const answers = new Map<number, { usd?: number; recoveredEntry?: number }>();
  for (const entry of entries) {
    if (Number(entry.conversationId) !== conversation) continue;
    const data = entry.data as { turn: number; model: string; ledgerId?: string; usd?: number; recoveredEntry?: number };
    if (entry.kind === "runner.request") starts.set(data.turn, { ...data, entry: Number(entry.id) });
    if (entry.kind === "runner.turn") answers.set(data.turn, data);
  }
  const ledger = await store.settings.get(runnerLedgerKey(runId)) as {
    unsent?: Record<string, unknown>; open?: Record<string, unknown>; charges?: Record<string, { inherited?: unknown }>;
  } | undefined;
  const missing = [];
  const corrections = [];
  for (const receipt of allowance.local) {
    const { turn, entry, decisionId, ledgerId, usd, epoch } = receipt;
    const start = starts.get(turn);
    if (!start || receipt.runId !== runId || epoch >= claim.epoch || !Number.isFinite(usd) || usd < 0 ||
        start.entry !== entry || start.model !== "decision:" + decisionId || start.ledgerId !== ledgerId ||
        attempts.findLast(a => a.journalFrom <= entry)?.epoch !== epoch) continue;
    if (ledgerId && ledger?.unsent?.[ledgerId]) continue;
    const answer = answers.get(turn);
    if (answer) {
      // A crash after the journal sync can leave only the reservation correction outstanding.
      if (answer.usd !== usd || (answer.recoveredEntry !== undefined && answer.recoveredEntry !== entry)) continue;
    } else {
      missing.push({ kind: "runner.turn", data: { turn, usd, recoveredEntry: entry } });
      answers.set(turn, { usd });
    }
    if (ledgerId && (ledger?.open?.[ledgerId] || ledger?.charges?.[ledgerId]?.inherited)) corrections.push({ ledgerId, usd });
  }
  if (missing.length) {
    const harness = await Harness.open(store.journal(claim), { models: createModels(), registry: createRegistry(), onReport: () => {} }, context);
    try {
      const sessions = journalSessions(harness, context, { flush: () => store.flush() });
      const writer = await sessions.open(DECISION_SESSION);
      await writer.append(missing);
      await writer.sync();
    } finally { await harness.close(context); }
  }
  if (corrections.length) {
    const { recoverReservation } = turnAdmission(launch, store, claim);
    for (const { ledgerId, usd } of corrections) await recoverReservation?.(ledgerId, usd, "typesafe");
  }
}
