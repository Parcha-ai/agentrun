// Trusted singleton providers. The durable action ID identifies the logical
// operation across claims. Only the terms change between quote generations.
import { createHash } from "node:crypto";
import { canonical } from "./store/agent-body.js";
import type { RunLaunch } from "./run-launch.js";
import type { Candidate, Observation, ToolDecision, ToolItem, ToolKey } from "./store/tool-admission.js";
import type { Claim } from "./store/store.js";
import { held } from "./runner/held.js";
import { bookedIn, recoverToolBooking, type PaidBooking, type bookToolDecision } from "./paid-calls.js";
import { type Admission, admitTool, deliverToolOutcomes, flushToolOutcomes, ownsDispatch } from "./tool-admission.js";

export type DirectTools = Omit<Admission, "signal" | "paid"> & {
  key: ToolKey & { claim_epoch: number };
  quoteUntil(): string;
  stop(decision: ToolDecision): Promise<void>;
};
type Owner = Pick<Claim, "runId" | "epoch" | "runner">;
export type DirectDeps = { directTools?: (claim: Owner, runner?: Admission["runner"]) => DirectTools };
export type Direct = DirectTools | false | undefined;

export function directFor(deps: DirectDeps, launch: RunLaunch | undefined, claim: Partial<Owner> & { runId: string }, runner?: Admission["runner"]): Direct {
  if (!launch?.features?.tool_admission_v1) return undefined;
  if (!claim.runner || claim.epoch === undefined) return false;
  const tools = deps.directTools?.({ runId: claim.runId, runner: claim.runner, epoch: claim.epoch }, runner);
  if (!tools || (runner && tools.runner !== runner) || tools.key.run_id !== claim.runId ||
      tools.key.claim_epoch !== claim.epoch || !launch.hostScope ||
      canonical(tools.key.host_scope) !== canonical(launch.hostScope)) return false;
  return tools;
}

/** Reconcile only durable receipts from this run. Neither the caller's
 * step list nor a matching call ID supplies a price or authorizes a send. */
export async function recoverDirectCuts(tools: Direct, paid: PaidBooking | undefined, steps: readonly string[]) {
  if (tools === undefined || !paid || !steps.length) return;
  if (!tools) {
    const seam = held();
    if (seam) await bookedIn({ call: "direct-recovery", paid }, () => seam.recoverDirectCuts(steps));
    return;
  }
  await tools.runner.spentUsd();
  const meters = await tools.journal.bookingMeters(tools.key.run_id, steps, "direct");
  for (const id of new Set(steps)) {
    const meter = meters.get(id);
    if (!meter || meter.uncertain || canonical(meter.candidate.host_scope) !== canonical(tools.key.host_scope)) continue;
    await recoverToolBooking({ ...tools, paid }, meter.candidate, tools.key.claim_epoch, false);
  }
}

export async function flushDirect(tools: Direct) {
  if (tools) await flushToolOutcomes(tools.journal, tools.host, tools.key, AbortSignal.timeout(5000), tools.log, "web");
}

export const digest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
export type Booking = Awaited<ReturnType<typeof bookToolDecision>>;
export type Singleton = Candidate & ToolItem;
export function observation(c: Singleton, outcome: Observation["outcome"], provider_request_id?: string): Observation {
  const { host_scope, run_id, turn_id, claim_epoch, decision_id, call_id, input_digest, quote_id } = c;
  return { host_scope, run_id, turn_id, claim_epoch, decision_id, call_id, input_digest, quote_id,
    record_id: digest([decision_id, outcome, provider_request_id ?? null]), outcome,
    ...(provider_request_id ? { provider_request_id } : {}) };
}

type Terms = Pick<ToolItem, "provider_micros" | "estimated" | "quote_basis">;
type Action = Pick<ToolItem, "operation" | "provider" | "carrier" | "call_id" | "input_digest">;

export async function dispatchTool<T>(tools: DirectTools, paid: PaidBooking, signal: AbortSignal, action: Action,
  quote: () => Promise<Terms>, send: (candidate: Singleton, booking: Booking) => Promise<T>,
  replay: (candidate: Singleton) => Promise<T>, replace?: string): Promise<T> {
  const { key, journal, host } = tools;
  await deliverToolOutcomes(journal, host, key, signal, [action.call_id]);
  const prior = await journal.lookup({ ...key, call_id: action.call_id });
  const saved = prior?.candidate;
  if (saved && (!("call_id" in saved) || saved.input_digest !== action.input_digest || saved.operation !== action.operation ||
      saved.carrier !== action.carrier || saved.provider !== action.provider || saved.route !== "direct")) throw new Error("call_conflict");
  if (replace && saved?.decision_id !== replace) throw new DirectRefusal("superseded");
  if (saved && prior && prior.state !== "ready" && prior.state !== "unsent") {
    if (prior.state === "dispatching" && !ownsDispatch(saved.decision_id)) {
      await journal.record(observation(saved, "uncertain"));
      await flushDirect(tools);
    }
    await recoverToolBooking({ ...tools, paid }, saved, key.claim_epoch, false);
    return replay(saved);
  }
  if (prior?.state === "unsent" && prior.decision?.decision === "allow") {
    await recoverToolBooking({ ...tools, paid }, prior.candidate, key.claim_epoch, true);
  }
  // Only request fresh terms after positive evidence. An unanswered assessment
  // must instead reuse its entire saved request, including the quote expiry.
  if (!replace && prior?.state === "unsent" && (prior.decision || prior.retired)) replace = saved!.decision_id;
  const request = saved && !replace ? { ...saved, claim_epoch: key.claim_epoch } : await (async () => {
    const terms = { ...action, ...await quote(), route: "direct", valid_until: tools.quoteUntil() };
    return { ...key, ...terms, quote_id: digest([key, terms, replace ?? null]) };
  })();
  const answer = await admitTool({ ...tools, paid, signal }, request, async (c, booking, decision) => {
    if (!("call_id" in c) || c.quote_id !== request.quote_id || c.input_digest !== action.input_digest ||
        c.route !== "direct" || decision.decision_id !== c.decision_id) {
      await booking.release();
      throw new Error("tool binding changed");
    }
    return send(c, booking);
  }, replace);
  if ("result" in answer) return answer.result!;
  const d = answer.decision;
  if (prior?.state === "ready" && d.decision === "retry" && d.dispatch_state === "unsent") {
    await deliverToolOutcomes(journal, host, key, signal, [action.call_id]);
    await recoverToolBooking({ ...tools, paid }, prior.candidate, key.claim_epoch, true);
  }
  if (d.decision === "pause_balance" || d.decision === "pause_budget") await tools.stop(d);
  if (d.decision === "allow" && saved) return replay(saved);
  throw new DirectRefusal(d.decision === "allow" ? "already claimed" : d.decision);
}

export class DirectRefusal extends Error {}
