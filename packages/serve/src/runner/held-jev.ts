import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { DecisionProviderError, type DecisionProvider } from "@parcha/agentrun-dsl";
import { JEV_MODEL, type Hit, type WebDecider } from "@parcha/agentrun-web";
import { GUARD_CHARS, judgeRequest, pageGuardRequest, siftRequest } from "@parcha/agentrun-web/server";
import { absorbedProviders } from "../absorbed.js";
import { jevHoldUsd } from "../decision-cap.js";
import { HOSTED_JEV_MODELS, ranking as currentRanking, type HostedJev } from "../jev-operator.js";
import type { Store } from "../store/store.js";
import { isMcpName } from "../tool-names.js";
import { admittingDecision } from "./decision-ticket.js";
import { jevAllowance, jevCeilingError, jevOperatorLimit } from "./jev-allowance.js";
import type { Claim } from "./loop-contract.js";
import type { RunnerLedger } from "./runner-ledger.js";

const refusal = (message: string) => Object.assign(new DecisionProviderError("payment_required", message, { unsent: true }), { retryable: false });
const unbilled = new Set(["configuration", "auth", "payment_required", "rate_limited", "invalid_request", "connection"]);

/** Only the metered decision adapter goes in init. The runner handles page verdicts separately. */
export function heldJev(binding: HostedJev | undefined, store: Store, claim: Claim, env: NodeJS.ProcessEnv,
  ledger: RunnerLedger | "journal", log: (line: string) => void, authorized: (kind: "decision" | "page" | "web_search" | "web_fetch") => Promise<boolean>, stop?: AbortSignal) {
  const reserve = jevAllowance(store, claim, binding ? env : {}, log);
  // In the runner process the journal owns customer charges. The operator reservation still covers every send.
  const charger = "typesafe";
  const absorbed = absorbedProviders(env).has(charger);
  const paid = ledger === "journal" || absorbed ? undefined : ledger.over(undefined);
  const operatorPaysLocal = (rankTag?: string) =>
    ledger === "journal" && binding?.route === "operator_gateway" && absorbed && rankTag === undefined;
  let blocked = false;
  async function send<T>(holdUsd: number, guard: false | "page" | "mcp", signal: AbortSignal, invoke: () => Promise<T>, cost: (answer: T) => number | null, rankTag?: string) {
    if (blocked) throw refusal("The operator Jev account refused this run.");
    signal.throwIfAborted();
    const id = randomUUID();
    const rank = currentRanking.getStore();
    const admittedRank = rankTag !== undefined && rank?.tag === rankTag && rank.admittedBy === ledger;
    const booking = guard || admittedRank ? undefined : paid;
    const ticket = ledger === "journal" && !guard && !rankTag ? admittingDecision.getStore()?.ticket : undefined;
    const operatorPaid = operatorPaysLocal(rankTag);
    const settle = await reserve(holdUsd, operatorPaid ? ticket : undefined).catch(error => {
      if (guard && error.code === "operator_jev_ceiling") {
        // Web can retry the page read. An MCP tool already ran, so only a live hold warrants retry advice.
        if (guard === "page" && ledger === "journal" && jevOperatorLimit(env) > 0) throw jevCeilingError(true);
        throw error;
      }
      // An oversized ranking says nothing about the account's ability to pay for a smaller one.
      if (error.code === "operator_jev_ceiling" && (rankTag !== undefined || error.retryable === true)) {
        throw Object.assign(new DecisionProviderError("operator_jev_ceiling", error.message, { unsent: true }), { retryable: error.retryable === true });
      }
      throw refusal(error.code === "operator_jev_ceiling" ? error.message : "Operator Jev spend is unavailable.");
    });
    let actual: number | null = 0;
    let admitted = false;
    let ledgerId: string | undefined;
    let sent = false;
    let failure: DecisionProviderError | undefined;
    try {
      const admission = await booking?.admit({ id, name: "Jev decision", chargedBy: charger, tag: "operator_jev", holdUsd, basis: "Jev input at the published price" });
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
          const record = ledger !== "journal" && !guard && sent && (!failure || actual !== 0);
          const local = sent && (!failure || actual !== 0 || (operatorPaid && !failure.unsent));
          await settle(actual, record ? !!paid : undefined, ledgerId, rankTag, local ? ticket : undefined);
        }
      } catch (error) {
        if (guard || !sent) throw error;
        log(`level=error event=operator_jev_settlement_failed run_id=${claim.runId}`);
        if (failure?.code === "outcome_unknown" || failure?.unsent || (failure && unbilled.has(failure.code))) throw failure;
        throw new DecisionProviderError("outcome_unknown", "The operator decision was sent but its settlement could not be confirmed.", { costUsd: actual });
      }
    }
  }
  const combined = (signal: AbortSignal, deadline = AbortSignal.timeout(30_000)) =>
    AbortSignal.any([...(stop ? [stop] : []), signal, deadline]);
  const raw = binding?.provider;
  // A tag supplied by the child cannot identify a host settlement. A ranking
  // handle binds its own tag to one use of the web package's fixed questions.
  const decide = (rankTag?: string): DecisionProvider["decide"] => {
    let used = false;
    return async (request, ctx) => {
      const { label, kind, state, questions, images, model = JEV_MODEL } = request;
      const tool = kind === "sift" ? "web_search" : "web_fetch";
      if (rankTag && used) throw new DecisionProviderError("invalid_request", "This ranking booking is spent.", { unsent: true });
      used = true;
      if (!raw || !await authorized(rankTag ? tool : "decision") || !HOSTED_JEV_MODELS.includes(model)) {
        throw new DecisionProviderError("invalid_request", "This decision is unavailable on the operator route.", { unsent: true });
      }
      const asked = structuredClone({ label, kind, state, questions, ...(images && { images }), model });
      if (rankTag) {
        const first = Number(Object.keys(asked.questions)[0]?.slice(1));
        const input = asked.state as { query: string; task: string; url: string; results?: Record<string, Hit>; passages?: Record<string, string> };
        const expected = kind === "sift" ? siftRequest(input?.query, Object.values(input?.results ?? {}), input?.task, first)
          : judgeRequest(input?.url, input?.task, Object.values(input?.passages ?? {}), first);
        if (!Number.isSafeInteger(first) || first < 1 || !isDeepStrictEqual(asked, { ...expected, model: JEV_MODEL })) {
          throw new DecisionProviderError("invalid_request", "Only a web ranking request can use this booking.", { unsent: true });
        }
      }
      const deadline = AbortSignal.timeout(30_000);
      const signal = combined(ctx.signal, deadline);
      const deadlineMs = ctx.deadlineMs === null ? 30_000 : Math.min(ctx.deadlineMs, 30_000);
      const pending = send(jevHoldUsd(asked), false, signal, async () => {
        try {
          return await raw.decide(asked, { decisionId: randomUUID(), signal, deadlineMs });
        } catch (error) {
          if (deadline.aborted && signal.reason === deadline.reason && error instanceof DecisionProviderError &&
              !error.unsent && (error.code === "aborted" || error.code === "timeout")) {
            throw new DecisionProviderError("outcome_unknown", "The operator deadline expired after dispatch.",
              { ...error, costUsd: error.costUsd ?? null, costBasis: error.costBasis ?? "unknown", cause: error });
          }
          throw error;
        }
      }, r => r.cost_usd, rankTag);
      if (!operatorPaysLocal(rankTag)) return pending;
      // The operator settles the provider price inside send. Only the run's
      // share crosses into the workflow, including on a lost or rejected answer.
      try {
        return { ...await pending, cost_usd: 0, cost_basis: "reported" };
      } catch (error) {
        if (!(error instanceof DecisionProviderError) || error.unsent || unbilled.has(error.code)) throw error;
        throw new DecisionProviderError(error.code, error.message, { ...error, cause: error, costUsd: 0, costBasis: "reported" });
      }
    };
  };
  const provider = raw && { id: raw.id, capabilities: raw.capabilities, needs: raw.needs, decide: decide() };
  async function ranking() {
    const tag = `operator_jev_rank:${randomUUID()}`;
    return { tag, decide: decide(tag) };
  }
  const guard: WebDecider["guard"] | undefined = binding?.guard && (async (url, status, text, ctx) => {
    const signal = combined(ctx.signal);
    const ask = pageGuardRequest(url, status, text, ctx.source);
    return send(jevHoldUsd(ask), isMcpName(url) ? "mcp" : "page", signal, () => binding.guard!(url, status, text, { signal, deadlineMs: 30_000, ...(ctx.source && { source: ctx.source }) }), r => r.cost.usd);
  });
  return {
    child: binding && { route: binding.route, base: binding.base, ...(provider && { provider, ranking }) },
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
