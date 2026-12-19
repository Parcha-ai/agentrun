import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LIGHT_JOURNAL } from "../store-reads/journal.js";
import { KINDS } from "./journal-kinds.js";
import { newestRootEntryOf } from "./journal-reader.js";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { DecisionProviderError, type DecisionProvider } from "@parcha/agentrun-dsl";
import { JEV_MODEL, type Hit, type WebDecider } from "@parcha/agentrun-web";
import { GUARD_CHARS, judgeRequest, pageGuardRequest, siftRequest } from "@parcha/agentrun-web/server";
import { absorbedProviders } from "../absorbed.js";
import { jevHoldUsd } from "../decision-cap.js";
import { OPERATOR_JEV_MODELS, ranking as currentRanking, type HostedJev } from "../jev-operator.js";
import type { Store } from "../store/store.js";
import { admittingDecision } from "./decision-ticket.js";
import { decisionDigest, jevAllowance, jevCeilingError, jevOperatorLimit } from "./jev-allowance.js";
import type { Claim } from "./loop-contract.js";
import type { RunnerLedger } from "./runner-ledger.js";

const refusal = (message: string) => Object.assign(new DecisionProviderError("payment_required", message, { unsent: true }), { retryable: false });
const unbilled = new Set(["configuration", "auth", "payment_required", "rate_limited", "invalid_request", "connection"]);

// An unbound runner can keep the job end without a Jev index. The newest
// root end determines whether learning is still open on this recovery claim.
async function learningBoundary(store: Store, claim: Claim) {
  const journal = store.readJournal(claim.runId, LIGHT_JOURNAL);
  try {
    const end = await newestRootEntryOf(journal, [KINDS.jobEnd, KINDS.end], BACKGROUND_CONTEXT);
    if (end?.kind !== KINDS.jobEnd) return;
    const head = await store.usageSnapshots.head(claim.runId);
    if (head?.turnBudgetV1) {
      // A follow-up can start after a direct final patch without a journal end.
      const current = (await store.usageSnapshots.turns(claim.runId)).at(-1);
      if (current?.afterEpoch) {
        const first = (await store.runAttempts.forRun(claim.runId)).find(a => a.epoch > current.afterEpoch);
        if (!first || Number(end.id) < first.journalFrom) return;
      }
    } else {
      // Without a turn budget, the first claim of the current turn sets the
      // journal boundary. A retry of that turn can still be learning.
      const attempts = await store.runAttempts.forRun(claim.runId);
      const turn = attempts.find(a => a.epoch === claim.epoch)?.turn;
      if (turn === undefined) return;
      const first = attempts.find(a => a.turn === turn && a.attempt === 1);
      if (!first || Number(end.id) < first.journalFrom) return;
    }
    return { turnId: head?.turnId };
  } finally { await journal.close(BACKGROUND_CONTEXT); }
}

/** Only the metered decision adapter goes in init. The runner handles page verdicts separately. */
export function heldJev(binding: HostedJev | undefined, store: Store, claim: Claim, env: NodeJS.ProcessEnv,
  ledger: RunnerLedger | "journal", log: (line: string) => void, authorized: (kind: "decision" | "page" | "web_search" | "web_fetch") => Promise<boolean>, stop?: AbortSignal) {
  if (binding?.provider) store.settings.bindOperatorJev?.(claim);
  const reserve = jevAllowance(store, claim, binding ? env : {}, log,
    binding?.provider && claim.epoch > 1 ? () => learningBoundary(store, claim) : undefined);
  // In the runner process the journal owns customer charges. The operator reservation still covers every send.
  const charger = "typesafe";
  const absorbed = absorbedProviders(env).has(charger);
  const paid = ledger === "journal" || absorbed ? undefined : ledger.over(undefined);
  let blocked = false;
  async function send<T>(holdUsd: number, guard: boolean, signal: AbortSignal, invoke: () => Promise<T>, cost: (answer: T) => number | null, rankTag?: string, digest?: string) {
    if (blocked) throw refusal("The operator Jev account refused this run.");
    signal.throwIfAborted();
    const rank = currentRanking.getStore();
    const admittedRank = rankTag !== undefined && rank?.tag === rankTag && rank.admittedBy === ledger;
    const settle = await reserve(holdUsd, !guard && ledger !== "journal").catch(error => {
      if (guard && error.code === "operator_jev_ceiling") {
        if (ledger === "journal" && jevOperatorLimit(env) > 0) throw jevCeilingError(true);
        throw error;
      }
      throw refusal(error.code === "operator_jev_ceiling" ? error.message : "Operator Jev spend is unavailable.");
    });
    const { id } = settle;
    const booking = guard || admittedRank || settle.operatorOnly ? undefined : paid;
    let result: T;
    let operatorPaid = false;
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
      result = await invoke();
      actual = cost(result);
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
          const record = ledger !== "journal" && !guard && sent && (!failure || actual !== 0);
          const local = ledger === "journal" && !guard && !rankTag && sent && (!failure || actual !== 0);
          operatorPaid = await settle(actual, record ? !!paid : undefined, ledgerId, rankTag, local ? admittingDecision.getStore()?.ticket : undefined, digest) === true;
          if (operatorPaid && failure) Object.assign(failure, { costUsd: 0, costBasis: "reported", operatorPaid: "jev" });
        } finally {
          // Only this booking can be released. Keep the host's actual on
          // the operator allowance even when the run owes nothing.
          if (admitted) await booking?.settle(id, operatorPaid ? 0 : actual, operatorPaid || actual === 0 ? { givenBack: true } : {});
        }
      } catch (error) {
        if (guard || !sent) throw error;
        log(`level=error event=operator_jev_settlement_failed run_id=${claim.runId}`);
        if (failure?.code === "outcome_unknown" || failure?.unsent || (failure && unbilled.has(failure.code))) throw failure;
        throw new DecisionProviderError("outcome_unknown", "The operator decision was sent but its settlement could not be confirmed.", { costUsd: actual });
      }
    }
    // The child journals the run's share, never a second provider charge.
    return operatorPaid ? { ...result, cost_usd: 0, cost_basis: "reported", operator_paid: true } : result;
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
      if (!raw || !await authorized(rankTag ? tool : "decision") || !OPERATOR_JEV_MODELS.includes(model)) {
        throw new DecisionProviderError("invalid_request", "This decision is unavailable on the operator route.", { unsent: true });
      }
      if (!rankTag && ledger === "journal" && binding?.route === "operator_gateway" && absorbed) {
        throw refusal("Not sent: this decision runs in process, and the operator route can't record its payer there.");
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
      return send(jevHoldUsd(asked), false, signal, async () => {
        try {
          const answer = await raw.decide(asked, { decisionId: randomUUID(), signal, deadlineMs });
          // A reported free answer has a known payer even though it adds no host spend.
          return answer.cost_usd === 0 && answer.cost_basis === "reported" ? { ...answer, operator_paid: true as const } : answer;
        } catch (error) {
          if (deadline.aborted && signal.reason === deadline.reason && error instanceof DecisionProviderError &&
              !error.unsent && (error.code === "aborted" || error.code === "timeout")) {
            throw new DecisionProviderError("outcome_unknown", "The operator deadline expired after dispatch.",
              { ...error, costUsd: error.costUsd ?? null, costBasis: error.costBasis ?? "unknown", cause: error });
          }
          throw error;
        }
      }, r => r.cost_usd, rankTag, !rankTag && typeof ctx.decisionId === "string" ? decisionDigest(ctx.decisionId) : undefined);
    };
  };
  const provider = raw && { id: raw.id, capabilities: raw.capabilities, needs: raw.needs, decide: decide() };
  async function ranking() {
    const tag = `operator_jev_rank:${randomUUID()}`;
    return { tag, decide: decide(tag) };
  }
  const guard: WebDecider["guard"] | undefined = binding?.guard && (async (url, status, text, ctx) => {
    const signal = combined(ctx.signal);
    const ask = pageGuardRequest(url, status, text);
    return send(jevHoldUsd(ask), true, signal, () => binding.guard!(url, status, text, { signal, deadlineMs: 30_000 }), r => r.cost.usd);
  });
  return {
    child: binding && { route: binding.route, base: binding.base, ...(binding.operatorEnded && { operatorEnded: true as const }), ...(provider && { provider, ranking }) },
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
