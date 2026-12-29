// OpenCode Go (https://opencode.ai/docs/console/go/), OpenCode's own subscription, as the upstream of a session's model
// proxy: what its requests carry, how its limits are read, and where the plan stops paying. Written for AgentRun.
//
// Go serves the Responses API at `<base>/openai/v1/responses`. Its docs ask a client for a stable `x-opencode-session` per
// conversation and a user agent of its own. An answer's usage says who paid for it (`usage.opencode.billing_source`: `go`
// or `go-plus`, or `balance`, the person's own money, where they turned "Use balance" on).
//
// The docs give no status or body for a request past a limit. So a 429 or a 402 is read against Go's usage endpoint
// (`<base>/v1/usage`), whose meters say `rate-limited` once a limit is used up:
//  - a meter is used up: the plan's limit, which no retry mends. The turn ends, and names it;
//  - a 402 with none: the plan does not pay for the request. The turn ends the same, with no limit named;
//  - a 429 with none, or whose usage can't be read: a limit on the rate, which OpenCode waits out and asks again.
import { createHash } from "node:crypto";
import { PLAN_LIMIT_CODE, type PlanLimit, type PlanRefusal } from "@parcha/agentrun-kernel";
import { CREDENTIAL_UNAVAILABLE, MODEL_REFUSED, type ProviderPolicy } from "@parcha/agentrun-kernel/host";
import { textUpTo } from "../../answer-text.js";

/** The header Go routes and caches a conversation by. */
export const GO_SESSION_HEADER = "x-opencode-session";

/** The id a session is known to Go by: the same for each of its requests, on every drive, and saying nothing of the
 *  session's own key, which may name the run. */
export const goSessionId = (key: string): string => createHash("sha256").update(`opencode-go-session\0${key}`).digest("hex").slice(0, 32);

/** The error type goFetch answers for a request the plan does not pay for, read by goLimitOf alone. */
const GO_LIMIT_ERROR = "opencode_go_limit";
/** Go's three meters, the words a person knows each by. */
const METERS: Readonly<Record<string, string>> = Object.freeze({ rolling: "5-hour", weekly: "weekly", monthly: "monthly" });
/** How long the usage endpoint has to answer, and the most of its answer that is read. */
const USAGE_MS = 10_000;
const USAGE_MOST_BYTES = 64 * 1024;

const isPlain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Go's usage endpoint, beside the API at `origin` (`<base>/openai`). */
export const goUsageUrl = (origin: string): string => `${origin.replace(/\/openai$/, "")}/v1/usage`;

/** The limit that is used up in a usage answer, or undefined where none is. Of several, the one that resets last: the plan
 *  pays again only then. */
export function goLimitIn(answer: unknown): PlanLimit | undefined {
  const usage = isPlain(answer) && isPlain(answer.usage) ? answer.usage : {};
  const spent = Object.keys(METERS).flatMap((limit): PlanLimit[] => {
    const meter = usage[limit];
    if (!isPlain(meter) || meter.status !== "rate-limited") return [];
    const resetsAt = typeof meter.resetsAt === "string" ? Date.parse(meter.resetsAt) : NaN;
    const percent = meter.percent;
    return [{ limit, status: "rejected", ...(typeof percent === "number" && percent >= 0 && percent <= 100 ? { usedPercent: percent } : {}), ...(Number.isSafeInteger(resetsAt) && resetsAt > 0 ? { resetsAt } : {}) }];
  });
  return spent.reduce<PlanLimit | undefined>((last, one) => (last === undefined || (one.resetsAt ?? 0) > (last.resetsAt ?? 0) ? one : last), undefined);
}

/** The fetch a session's proxy forwards to Go with, over `forward`: a 429 or a 402 is asked of the usage endpoint, on the
 *  key it was sent with, and comes back as this file's own error where the plan does not pay (GO_LIMIT_ERROR). Every
 *  other answer is passed on as it came. */
export function goFetch(origin: string, forward: typeof fetch, say: (message: string, fields?: Record<string, unknown>) => void = () => {}): typeof fetch {
  const limitNow = async (init: RequestInit | undefined): Promise<PlanLimit | undefined> => {
    try {
      const sent = new Headers(init?.headers);
      const headers: Record<string, string> = { accept: "application/json" };
      for (const name of ["authorization", "user-agent"]) if (sent.has(name)) headers[name] = sent.get(name)!;
      const response = await forward(goUsageUrl(origin), { headers, redirect: "error", signal: AbortSignal.any([AbortSignal.timeout(USAGE_MS), ...(init?.signal ? [init.signal] : [])]) });
      const text = await textUpTo(response, USAGE_MOST_BYTES);
      if (response.ok && text !== undefined) return goLimitIn(JSON.parse(text));
      say("opencode go: its usage could not be read after a refusal", { status: response.status });
    } catch (error) {
      say("opencode go: its usage could not be read after a refusal", { error: String((error as Error)?.name ?? "error") });
    }
    return undefined;
  };
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const response = await forward(input, init);
    if (response.status !== 429 && response.status !== 402) return response;
    const limit = await limitNow(init);
    if (limit === undefined && response.status === 429) return response;
    await response.body?.cancel().catch(() => {});
    const headers = new Headers(response.headers);
    for (const name of ["content-encoding", "content-length"]) headers.delete(name);
    headers.set("content-type", "application/json");
    return new Response(JSON.stringify({ error: { type: GO_LIMIT_ERROR, limit: limit ?? { status: "rejected" } } }), { status: response.status, headers });
  }) as typeof fetch;
}

/** What a turn says where the plan stopped paying, or refused it, and its host gave no words of its own. */
export function goRefusedWords(refusal: PlanRefusal): string {
  if (refusal.why === "forbidden") return "OpenCode Go refused the request (HTTP 403): the key may not make it, or its plan does not include the model.";
  if (refusal.why === "model_unavailable") return `OpenCode Go has no such model for this key (HTTP ${refusal.status ?? 404}).`;
  const { limit, resetsAt, paidFrom } = refusal.limit;
  if (paidFrom === "balance") return "OpenCode Go's limit is reached: the last answer was paid from your OpenCode balance, so the turn stopped there. Send a message once the limit resets.";
  const name = limit === undefined ? undefined : METERS[limit];
  return `OpenCode Go's ${name ? `${name} ` : ""}limit is reached${resetsAt === undefined ? "" : `, and resets at ${new Date(resetsAt).toISOString()}`}. Send a message once it resets.`;
}

const ended = (limit: PlanLimit) => ({ message: goRefusedWords({ why: "plan_limit", limit }), code: PLAN_LIMIT_CODE, planLimit: limit });

/** What an event that names who paid must have: the field's name, whose letters JSON may write as escapes. */
const MAY_NAME_PAYER = /billing_source|\\u00/;

/** Whether an answer's event (its data), or a whole JSON answer, says the person's balance paid for it. */
function paidFromBalance(data: string): boolean {
  if (!MAY_NAME_PAYER.test(data)) return false;
  try {
    const event = JSON.parse(data) as unknown;
    const response = isPlain(event) && isPlain(event.response) ? event.response : event;
    const usage = isPlain(response) && isPlain(response.usage) ? response.usage : {};
    return isPlain(usage.opencode) && usage.opencode.billing_source === "balance";
  } catch {
    return false;
  }
}

/** The codes the session's proxy ends a turn with (ModelProxyOptions.onFinal) where the plan refused it, or stopped paying
 *  for it: such a turn is over, and nothing takes it up again. */
export const GO_ENDS: ReadonlySet<string> = new Set([PLAN_LIMIT_CODE, MODEL_REFUSED, CREDENTIAL_UNAVAILABLE]);

/** What Go adds to the session's proxy policy. */
export const goRules: Required<Pick<ProviderPolicy, "finalError" | "finalEvent" | "pastPlan">> = Object.freeze({
  finalError(_status: number, body: string) {
    if (!body.includes(GO_LIMIT_ERROR)) return undefined;
    const { error } = JSON.parse(body) as { error?: { type?: unknown; limit?: PlanLimit } };
    return error?.type === GO_LIMIT_ERROR && error.limit ? ended(error.limit) : undefined;
  },
  finalEvent: ({ message, code }: { message: string; code: string }) => `event: error\ndata: ${JSON.stringify({ type: "error", sequence_number: 0, error: { type: code, code, message } })}\n\n`,
  pastPlan: (data: string) => (paidFromBalance(data) ? ended({ status: "rejected", paidFrom: "balance" }) : undefined),
});
