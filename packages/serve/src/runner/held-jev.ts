import { randomUUID } from "node:crypto";
import { DecisionProviderError, type DecisionProvider } from "@parcha/agentrun-dsl";
import { JEV_MODEL, type WebDecider } from "@parcha/agentrun-web";
import { GUARD_CHARS, pageGuardRequest } from "@parcha/agentrun-web/server";
import { absorbedProviders } from "../absorbed.js";
import { jevHoldUsd } from "../decision-cap.js";
import { type HostedJev } from "../jev-operator.js";
import type { Store } from "../store/store.js";
import { jevAllowance } from "./jev-allowance.js";
import type { Claim } from "./loop-contract.js";
import type { RunnerLedger } from "./runner-ledger.js";

const refusal = (message: string) => Object.assign(new DecisionProviderError("payment_required", message, { unsent: true }), { retryable: false });
const unbilled = new Set(["configuration", "auth", "payment_required", "rate_limited", "invalid_request", "connection"]);

/** Only the metered decision adapter goes in init. The runner handles page verdicts separately. */
export function heldJev(binding: HostedJev | undefined, store: Store, claim: Claim, env: NodeJS.ProcessEnv,
  ledger: RunnerLedger, log: (line: string) => void, authorized: (kind: "decision" | "page") => Promise<boolean>, stop?: AbortSignal) {
  const reserve = jevAllowance(store, claim, binding ? env : {}, log);
  const paid = absorbedProviders(env).has("typesafe") ? undefined : ledger.over(undefined);
  let blocked = false;
  async function send<T>(holdUsd: number, guard: boolean, signal: AbortSignal, invoke: () => Promise<T>, cost: (answer: T) => number | null, rankTag?: string) {
    if (blocked) throw refusal("The operator Jev account refused this run.");
    signal.throwIfAborted();
    const id = randomUUID();
    const booking = guard ? undefined : paid;
    const settle = await reserve(holdUsd).catch(error => {
      if (guard && error.code === "operator_jev_ceiling") throw error;
      throw refusal(error.code === "operator_jev_ceiling" ? error.message : "Operator Jev spend is unavailable.");
    });
    let actual: number | null = 0;
    let admitted = false;
    let ledgerId: string | undefined;
    let sent = false;
    let failure: DecisionProviderError | undefined;
    try {
      const admission = await booking?.admit({ id, name: "Jev decision", chargedBy: "typesafe", tag: "operator_jev", holdUsd, basis: "Jev input at the published price" });
      if (admission && typeof admission === "object" && "ledgerId" in admission && typeof admission.ledgerId === "string") ledgerId = admission.ledgerId;
      admitted = true;
      signal.throwIfAborted();
      actual = null;
      sent = true;
      const result = await invoke();
      actual = cost(result);
      return result;
    } catch (error) {
      if (admitted && error instanceof Error) {
        failure = error as DecisionProviderError;
        if (failure.code === "payment_required" || failure.code === "auth") blocked = true;
        if (failure.unsent || unbilled.has(failure.code)) actual = 0;
        else if (typeof failure.costUsd === "number") actual = failure.costUsd;
      }
      throw error;
    } finally {
      try {
        try {
          if (admitted) await booking?.settle(id, actual, actual === 0 ? { givenBack: true } : {});
        } finally {
          await settle(actual, guard ? undefined : !!paid, ledgerId, rankTag);
        }
      } catch (error) {
        if (guard || !sent) throw error;
        log(`level=error event=operator_jev_settlement_failed run_id=${claim.runId}`);
        if (failure?.code === "outcome_unknown" || failure?.unsent || (failure && unbilled.has(failure.code))) throw failure;
        throw new DecisionProviderError("outcome_unknown", "The operator decision was sent but its settlement could not be confirmed.", { costUsd: actual });
      }
    }
  }
  const combined = (signal: AbortSignal) => AbortSignal.any([...(stop ? [stop] : []), signal, AbortSignal.timeout(30_000)]);
  const raw = binding?.provider;
  const provider: DecisionProvider | undefined = raw && {
    id: raw.id, capabilities: raw.capabilities, needs: raw.needs,
    async decide(request, ctx) {
      if (!await authorized("decision") || (request.model !== undefined && request.model !== JEV_MODEL)) {
        throw new DecisionProviderError("invalid_request", "This decision is unavailable on the operator route.", { unsent: true });
      }
      // Keep only data the provider takes. In particular, assets are built from the images we priced.
      const { label, kind, state, questions, images } = request;
      const asked = structuredClone({ label, kind, state, questions, ...(images && { images }), model: JEV_MODEL });
      const signal = combined(ctx.signal);
      const deadlineMs = ctx.deadlineMs === null ? 30_000 : Math.min(ctx.deadlineMs, 30_000);
      const rankTag = "rankTag" in ctx && typeof ctx.rankTag === "string" &&
        /^operator_jev_rank:[a-f0-9-]{36}$/.test(ctx.rankTag) ? ctx.rankTag : undefined;
      return send(jevHoldUsd(asked), false, signal, () => raw.decide(asked, { decisionId: randomUUID(), signal, deadlineMs }), r => r.cost_usd, rankTag);
    },
  };
  const guard: WebDecider["guard"] | undefined = binding?.guard && (async (url, status, text, ctx) => {
    const signal = combined(ctx.signal);
    const ask = pageGuardRequest(url, status, text);
    return send(jevHoldUsd(ask), true, signal, () => binding.guard!(url, status, text, { signal, deadlineMs: 30_000 }), r => r.cost.usd);
  });
  return {
    child: binding && { route: binding.route, base: binding.base, ...(provider && { provider }) },
    host: binding && { route: binding.route, base: binding.base, guard },
    async page(text: unknown, signal: unknown) {
      if (!guard || typeof text !== "string" || text.length > GUARD_CHARS || !(signal instanceof AbortSignal)) {
        throw new Error("A bounded page is required for the operator check.");
      }
      if (!await authorized("page")) throw new DecisionProviderError("invalid_request", "This run has no operator page check.", { unsent: true });
      signal.throwIfAborted();
      if (text === "") {
        log(`event=guard_skipped_empty run_id=${claim.runId}`);
        return { injection: 0, wall: null };
      }
      const { injection, wall, cost, tokens } = await guard("about:blank", 200, text, { signal, deadlineMs: 30_000 });
      log(`event=page_guard_usage run_id=${claim.runId} payer=operator provider=jev model=${JEV_MODEL} input_tokens=${tokens?.in ?? "unknown"} output_tokens=${tokens?.out ?? "unknown"} cost_usd=${cost.usd ?? "unknown"} basis=${cost.basis}`);
      return { injection, wall };
    },
  };
}
