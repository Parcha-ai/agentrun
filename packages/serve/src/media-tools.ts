import type { Amounts, Candidate, Observation, ToolDecision, ToolItem, ToolKey } from "./store/tool-admission.js";
import { admitTool, deliverToolOutcomes, flushToolOutcomes, permanentDeliveryFailure, type Admission } from "./tool-admission.js";
import { recoverToolBooking, type PaidBooking } from "./paid-calls.js";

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
  rejectedCall?: string;
  onReceiptRejected?(callId: string): void;
};

export class MediaWait extends Error {
  constructor(readonly reason: "retry" | "route" | "receipt" | "pause_budget" | "pause_balance", message: string) { super(message); }
}

/** Cancellation can stop a fresh attempt. An in-flight send still needs a receipt. */
export class MediaLookupWait extends MediaWait {
  constructor(message = "Media submit outcome unknown. The job was not sent again.") { super("retry", message); }
}

function terminal(tools: MediaTools, call: string, error: unknown, accepted = false) {
  if (!permanentDeliveryFailure(error)) return;
  tools.onReceiptRejected?.(call);
  // The loop must collect an accepted job even if the host rejected its
  // receipt. It records the rejection beside the handle and stops there.
  if (accepted && tools.onReceiptRejected) return;
  throw error;
}

async function deliver(tools: MediaTools, signal: AbortSignal, call: string) {
  try {
    await deliverToolOutcomes(tools.journal, tools.host, tools.key, signal, [call]);
  } catch (error) {
    signal.throwIfAborted();
    terminal(tools, call, error);
    throw new MediaWait("receipt", error instanceof Error ? error.message : "Media receipt pending.");
  }
}

class Retired extends Error {}
const unknown = () => new MediaLookupWait();

function mediaCandidate(c: Candidate, model: string): asserts c is MediaCandidate {
  if ("items" in c || c.carrier !== "fal" || c.provider !== "fal" || c.operation !== model || c.route !== "gateway") {
    throw new Error("Invalid media binding.");
  }
}

// The journal checks the full candidate binding and assigns the sequence. A
// repeated provider record keeps its original number, even after a reclaim.
async function observe(tools: MediaTools, c: MediaCandidate, events: readonly Observation[]) {
  if (events.some(e => e.outcome === "unsent") && events.length !== 1) throw new Error("Invalid unsent proof.");
  for (const { sequence: _, ...event } of events) {
    if (event.decision_id !== c.decision_id || event.call_id !== c.call_id ||
        (event.outcome === "accepted" && !event.provider_request_id)) throw new Error("Invalid media receipt.");
    await tools.journal.record(event, tools.key.claim_epoch);
  }
}

async function receipt(tools: MediaTools, c: MediaCandidate) {
  const history = (await tools.journal.history(c)).filter(e => e.decision_id === c.decision_id);
  const accepted = history.find(e => e.outcome === "accepted" && e.provider_request_id);
  if (!accepted) {
    const proof = history.find(e => e.outcome === "unsent");
    if (proof) throw new Retired(proof.reason ?? "Media submit was not sent.");
    throw unknown();
  }
  const actual = history.find(e => e.outcome === "metered")?.actual_provider_micros;
  const credits = history.reduce((sum, e) => sum + (e.credit_provider_micros ?? 0), 0);
  return { request_id: accepted.provider_request_id!, usd: actual == null ? null : (actual - credits) / 1e6 };
}

/** A rejected receipt stops delivery and new work. Resolve an outstanding
 * submit by its original identity before deciding whether there is a job. */
export async function recoverRejectedMedia(tools: MediaTools, model: string, step: string, decisionId: string,
  paid: PaidBooking, signal: AbortSignal) {
  const key = { ...tools.key, call_id: "media-" + step, decision_id: decisionId };
  const pending = await tools.journal.mediaForLookup(key);
  let absent: MediaCandidate | undefined;
  if (pending) {
    const c = pending.candidate;
    mediaCandidate(c, model);
    if (pending.noJob) absent = c;
    else {
      try {
        const events = await tools.adapter.lookup(c, signal);
        if (events.length === 1 && events[0]!.outcome === "not_charged") {
          const { sequence: _, ...event } = events[0]!;
          await tools.journal.confirmNoMediaJob(c, key.claim_epoch, event);
          absent = c;
        } else {
          if (events[0]?.outcome !== "accepted") throw unknown();
          await observe(tools, c, events);
        }
      } catch {
        signal.throwIfAborted();
        throw unknown();
      }
    }
  }
  const confirmed = absent ?? await tools.journal.acceptedForCollection(key);
  mediaCandidate(confirmed, model);
  try {
    await recoverToolBooking({ ...tools, paid }, confirmed, key.claim_epoch, false);
    if (absent) await tools.runner.releaseUnusedTool?.(confirmed.decision_id + ":0");
  } catch {
    signal.throwIfAborted();
    throw new MediaLookupWait("Media booking recovery pending.");
  }
  if (absent) throw new Error("Gateway confirmed no media job.");
  return receipt(tools, confirmed);
}

export async function lookupMedia(tools: MediaTools, model: string, step: string, signal: AbortSignal, decisionId?: string) {
  const key = { ...tools.key, call_id: "media-" + step };
  let c: Candidate;
  if (tools.rejectedCall) {
    if (!decisionId) throw Object.assign(new Error("Missing media decision."), { retryable: false });
    c = await tools.journal.acceptedForCollection({ ...key, decision_id: decisionId });
  } else {
    const saved = await tools.journal.lookup(key);
    if (!saved || saved.state === "ready" || saved.state === "unsent") throw unknown();
    c = saved.candidate;
  }
  mediaCandidate(c, model);
  // A failed status read cannot revoke an earlier durable acceptance.
  const events = await tools.adapter.lookup(c, signal).catch(() => {
    signal.throwIfAborted();
    return [];
  });
  try {
    await observe(tools, c, events);
  } finally {
    if (tools.rejectedCall !== c.call_id) {
      const failure = await flushToolOutcomes(tools.journal, tools.host, c, signal, tools.log, [c.call_id]);
      if (failure) terminal(tools, c.call_id, failure.error,
        (await tools.journal.history(c)).some(e => e.decision_id === c.decision_id && e.outcome === "accepted"));
    }
  }
  return receipt(tools, c);
}

export async function submitMedia(tools: MediaTools, model: string, step: string, input: () => Promise<Record<string, unknown>>,
  paid: PaidBooking, signal: AbortSignal, allowRequote = true): Promise<{ request_id: string; usd: number | null }> {
  const { journal, adapter } = tools;
  const key = { ...tools.key, call_id: "media-" + step };
  const prior = await journal.lookup(key);
  if (prior && (prior.state === "unsent" || prior.state === "uncertain")) await deliver(tools, signal, key.call_id);
  const saved = prior && await journal.lookup(key);
  let replace: string | undefined;
  if (saved) {
    mediaCandidate(saved.candidate, model);
    if (saved.state === "ready" || !saved.decision) {
      // An unanswered assessment may have registered. It has no send right.
      // Fence the old owner before issuing any replacement.
      if (saved.candidate.claim_epoch === key.claim_epoch) throw unknown();
      if (!saved.decision) await journal.cancelAssessment(saved.candidate);
      else await journal.retire(saved.candidate, key.claim_epoch, "stale_claim");
      await deliver(tools, signal, key.call_id);
    } else if (saved.state !== "unsent") {
      try {
        const receipt = await lookupMedia(tools, model, step, signal);
        await recoverToolBooking({ ...tools, paid }, saved.candidate, key.claim_epoch, false);
        return receipt;
      } catch (error) {
        if (!(error instanceof Retired)) throw error;
      }
    } else if (saved.decision.decision === "refuse_step") {
      throw new Error(saved.decision.decision);
    }
    replace = saved.candidate.decision_id;
    if (saved.candidate.claim_epoch < key.claim_epoch) {
      await recoverToolBooking({ ...tools, paid }, saved.candidate, key.claim_epoch, true);
    } else if (saved.decision?.decision === "allow") await tools.runner.releaseUnusedTool?.(replace + ":0");
  }
  signal.throwIfAborted();
  const payload = await input();
  const item = await adapter.preflight(key, model, payload, signal);
  if (item.call_id !== key.call_id || item.carrier !== "fal" || item.provider !== "fal" ||
      item.route !== "gateway" || item.operation !== model || "items" in item || item.estimated !== false || item.quote_basis === "unknown") throw new Error("Invalid media binding.");
  if (saved && "quote_id" in saved.candidate && saved.candidate.quote_id === item.quote_id && (await journal.history(key)).some(event =>
    event.decision_id === replace && event.outcome === "unsent" && event.reason === "stale_quote")) throw new Error("stale_quote");
  let pending: MediaWait | undefined;
  let accepted = false;
  const onDeliveryFailure = (error: unknown) => {
    terminal(tools, key.call_id, error, accepted);
    pending = new MediaWait("receipt", error instanceof Error ? error.message : "Media receipt pending.");
  };
  const answer = await admitTool({ ...tools, paid, signal, onDeliveryFailure }, { ...item, ...key }, async (c, booking, d) => {
    mediaCandidate(c, model);
    if ("items" in d || d.decision !== "allow" || d.call_id !== c.call_id) throw new Error("Invalid media decision.");
    const events = await adapter.dispatchTool(c, { ...d, decision: "allow" }, signal).catch(error => {
      signal.throwIfAborted();
      throw new MediaLookupWait(error instanceof Error ? error.message : undefined);
    });
    if (!events.length) throw unknown();
    await observe(tools, c, events);
    if (events.some(e => e.outcome === "accepted")) {
      accepted = true;
      // Gateway receipts own this charge. Never debit the local tools ledger too.
      await booking.settle(c.call_id, 0);
    }
    return { c, release: events[0]!.outcome === "unsent" ? booking.release : undefined };
  }, replace);
  if (!("result" in answer) || !answer.result) {
    if (pending) throw pending;
    const { decision } = answer;
    if (decision.decision === "allow") throw unknown();
    if (decision.decision === "refuse_step") throw new Error("Media submission refused.");
    throw new MediaWait(decision.decision, decision.reason);
  }
  // One bounded retry. A timeout, an expired lease or an empty lookup is
  // never proof. Reenter through the journal, including the acknowledgement.
  const { result } = answer;
  if (result.release) {
    // Unwind the local attempt. Its shared exposure stays live until the
    // host accepts the proposal. A rejected proposal forces lookup.
    await result.release();
    if (pending) throw pending;
    if ((await journal.lookup(key))?.state !== "unsent") throw unknown();
    if (allowRequote) return submitMedia(tools, model, step, async () => payload, paid, signal, false);
    throw new MediaWait("retry", "Media quote unavailable.");
  }
  return receipt(tools, result.c);
}
