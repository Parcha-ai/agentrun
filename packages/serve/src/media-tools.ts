import type { Amounts, Candidate, Observation, ToolDecision, ToolItem, ToolKey } from "./store/tool-admission.js";
import { admitTool, deliverToolOutcomes, type Admission } from "./tool-admission.js";
import type { PaidBooking } from "./paid-calls.js";

export type MediaToolKey = ToolKey & { call_id: string; claim_epoch: number };
export type MediaCandidate = Candidate & ToolItem;
export type MediaDecision = ToolDecision & Amounts & { call_id: string; decision: "allow" };

/** Only preflight receives the normalized inputs. The trusted sender binds them
 * to the quote and verifies the exact approved terms again before forwarding.
 * Lookup can recover observations after a restart but cannot forward a call. */
export interface MediaToolAdapter {
  preflight(key: MediaToolKey, model: string, input: Record<string, unknown>, signal: AbortSignal): Promise<ToolItem>;
  dispatchTool(candidate: MediaCandidate, decision: MediaDecision, signal: AbortSignal): Promise<readonly Observation[]>;
  lookup(candidate: MediaCandidate, signal: AbortSignal): Promise<readonly Observation[]>;
}


export type MediaTools = Omit<Admission, "paid" | "signal"> & {
  key: ToolKey & { claim_epoch: number };
  adapter: MediaToolAdapter;
};

const unknown = () => new Error("Media submit outcome unknown. The job was not sent again.");

function mediaCandidate(c: Candidate, model: string): asserts c is MediaCandidate {
  if ("items" in c || c.carrier !== "fal" || c.provider !== "fal" || c.operation !== model || c.route !== "gateway") {
    throw new Error("Invalid media binding.");
  }
}

// The journal checks the full candidate binding and assigns the sequence. A
// repeated provider record keeps its original number, even after a reclaim.
async function observe(tools: MediaTools, c: MediaCandidate, events: readonly Observation[]) {
  for (const { sequence: _, ...event } of events) {
    if (event.decision_id !== c.decision_id || event.call_id !== c.call_id ||
        (event.outcome === "accepted" && !event.provider_request_id)) throw new Error("Invalid media receipt.");
    await tools.journal.record(event);
  }
}

async function receipt(tools: MediaTools, c: MediaCandidate, signal: AbortSignal) {
  const history = (await tools.journal.history(c)).filter(e => e.decision_id === c.decision_id);
  await deliverToolOutcomes(tools.journal, tools.host, c, signal);
  const accepted = history.find(e => e.outcome === "accepted" && e.provider_request_id);
  if (!accepted) {
    const proof = history.find(e => e.outcome === "unsent");
    if (proof) throw new Error(proof.reason ?? "Media submit was not sent.");
    throw unknown();
  }
  const actual = history.findLast(e => e.actual_provider_micros !== undefined)?.actual_provider_micros;
  return { request_id: accepted.provider_request_id!, usd: actual == null ? null : actual / 1e6 };
}

export async function lookupMedia(tools: MediaTools, model: string, step: string, signal: AbortSignal) {
  const saved = await tools.journal.lookup({ ...tools.key, call_id: "media-" + step });
  if (!saved || saved.state === "ready" || saved.state === "unsent") throw unknown();
  const c = saved.candidate;
  mediaCandidate(c, model);
  // A failed status read cannot revoke an earlier durable acceptance.
  const events = await tools.adapter.lookup(c, signal).catch(() => {
    signal.throwIfAborted();
    return [];
  });
  await observe(tools, c, events);
  return receipt(tools, c, signal);
}

export async function submitMedia(tools: MediaTools, model: string, step: string, input: () => Promise<Record<string, unknown>>,
  paid: PaidBooking, signal: AbortSignal, allowRequote = true): Promise<{ request_id: string; usd: number | null }> {
  const { journal, host, adapter } = tools;
  const key = { ...tools.key, call_id: "media-" + step };
  const saved = await journal.lookup(key);
  let replace: string | undefined;
  if (saved) {
    mediaCandidate(saved.candidate, model);
    await deliverToolOutcomes(journal, host, key, signal);
    if (saved.state === "ready" || !saved.decision) {
      // An unanswered assessment may have registered. It has no send right.
      // Fence the old owner before issuing any replacement.
      if (saved.candidate.claim_epoch === key.claim_epoch) throw unknown();
      if (!saved.decision) await journal.cancelAssessment(saved.candidate);
      else await journal.retire(saved.candidate, key.claim_epoch, "stale_claim");
      await deliverToolOutcomes(journal, host, key, signal);
    } else if (saved.state !== "unsent") {
      return lookupMedia(tools, model, step, signal);
    } else if (saved.decision.decision !== "allow" && !saved.decision.retryable) {
      throw new Error(saved.decision.decision);
    }
    replace = saved.candidate.decision_id;
  }
  signal.throwIfAborted();
  const payload = await input();
  const item = await adapter.preflight(key, model, payload, signal);
  if (item.call_id !== key.call_id || item.carrier !== "fal" || item.provider !== "fal" ||
      item.route !== "gateway" || item.operation !== model || "items" in item || item.estimated !== false || item.quote_basis === "unknown") throw new Error("Invalid media binding.");
  if (saved && "quote_id" in saved.candidate && saved.candidate.quote_id === item.quote_id && (await journal.history(key)).some(event =>
    event.decision_id === replace && event.outcome === "unsent" && event.reason === "stale_quote")) throw new Error("stale_quote");
  const { decision, result } = await admitTool({ ...tools, paid, signal }, { ...item, ...key }, async (c, booking, d) => {
    mediaCandidate(c, model);
    if ("items" in d || d.decision !== "allow" || d.call_id !== c.call_id) throw new Error("Invalid media decision.");
    const events = await adapter.dispatchTool(c, { ...d, decision: "allow" }, signal);
    if (!events.length) throw unknown();
    if (events.some(e => e.outcome === "unsent") && events.length !== 1) throw new Error("Invalid unsent proof.");
    await observe(tools, c, events);
    if (events[0]!.outcome === "unsent") await booking.release();
    else if (events.some(e => e.outcome === "accepted")) {
      // Gateway receipts own this charge. Never debit the local tools ledger too.
      await booking.settle(c.call_id, 0);
    }
    return { c, stale: events[0]!.outcome === "unsent" && events[0]!.reason === "stale_quote" };
  }, replace).catch(async error => {
    await deliverToolOutcomes(journal, host, key, signal);
    throw error;
  });
  if (!result) {
    await deliverToolOutcomes(journal, host, key, signal);
    if (decision.decision === "allow") throw unknown();
    throw new Error(decision.reason);
  }
  // One bounded retry. A timeout, an expired lease or an empty lookup is
  // never proof. Reenter through the journal, including the acknowledgement.
  if (result.stale && allowRequote) return submitMedia(tools, model, step, async () => payload, paid, signal, false);
  return receipt(tools, result.c, signal);
}
