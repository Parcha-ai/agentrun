import type { ModelPhase, OutcomeFields } from "./runner/outcome-fields.js";
// What the server prints on stdout: its banner at start, and one line per request, per run start and end, and per
// refused credential (logfmt: `at=<time> event=<name> key=value ...`). No line holds a token or any part of one.
import { join } from "node:path";
import type { HoldShort, NoUsage } from "@parcha/agentrun-kernel";
import { errLine } from "./line-out.js";

/** Where the token came from: made at this start (printed this once), kept in DIR/.token, the environment's
 *  (AGENTRUN_TOKEN), or the token list's alone (AGENTRUN_TOKENS). */
export type TokenSource = "made" | "file" | "env" | "list";

/** The banner's lines. The token is printed only when this start made it; else where it is. `publicUrl` is the address
 *  people open (AGENTRUN_PUBLIC_URL), which the base URL and the link use. With `accounts` the page is the owner's
 *  password, so its link holds nothing; with none, the link holds this start's launch code (`launchCode`), never the
 *  token. `tokenIds`: the ids of the tokens the server takes (api-token.ts), named when there is more than one or a list
 *  gave them, never a secret. `apiOnly`: no console to open, so the line says what is served instead. `shareHost`: the
 *  same, and its API is under /r/v2. `boxes`: which boxes are ready, in words (Serve's boxesLine), last. */
export function banner(o: { url: string; baseUrl: string; data: string; token: string; source: TokenSource; tokenIds?: readonly string[]; listen?: string; publicUrl?: string; accounts?: boolean; apiOnly?: boolean; shareHost?: boolean; launchCode?: string; boxes?: string }): string[] {
  const where = o.source === "env" ? "$AGENTRUN_TOKEN" : o.source === "list" ? "<a secret in $AGENTRUN_TOKENS>" : `<in ${join(o.data, ".token")}>`;
  const key = o.source === "made" ? o.token : where;
  return [
    `agentrun-serve on ${o.baseUrl} (agent store in ${o.data}${o.listen ? `, listening on ${o.listen}` : ""})`,
    `AGENTRUN_BASE_URL=${o.shareHost ? `${o.publicUrl ?? o.url}/r/v2` : o.publicUrl ? `${o.publicUrl}/v2` : o.baseUrl}`,
    `AGENTRUN_API_KEY=${key}`,
    ...(o.tokenIds && (o.tokenIds.length > 1 || o.source === "list") ? [`API tokens taken (ids): ${o.tokenIds.join(", ")}`] : []),
    o.shareHost
      ? `Share host (--share-host): shares at ${o.publicUrl ?? o.url}/r/<id>; uploads to /r/v2/shares take a token and are re-scrubbed; every other address is a 404, and no runner, model key or computer runs here.`
      : o.apiOnly
      ? "API only (AGENTRUN_API_ONLY=1): the run and deploy routes, a trigger's reads and its turn on or off, the MCP server names, a Composio server's save, a per_run server's save at an origin AGENTRUN_API_ONLY_MCP_ORIGINS lists and a server's delete are served; the console, sign-in, setup, other settings, the MCP endpoint, the other trigger routes and hooks are refused."
      : o.accounts || o.launchCode === undefined ? `Open ${o.publicUrl ?? o.url}/` : `Open ${o.publicUrl ?? o.url}/?launch=${o.launchCode}`,
    ...(o.boxes ? [o.boxes] : []),
  ];
}

const value = (v: string | number) => {
  const text = String(v);
  return /^[^\s"=]+$/.test(text) ? text : `"${text.replace(/[\s"]+/g, " ").trim()}"`;
};

/** One log line. A line that reports trouble says its level in a `level` field, last among its fields, and its log
 *  record is at that level when it is higher than the level its writer ships it at (otel/logs.ts logRecordOf):
 *  - `error`: an operation of the server's own failed (a store or file read or write, a sweep or tick that threw, an
 *    undo), or a request was answered 500 (requestLevel);
 *  - `warn`: one was retried later, degraded or dropped something (a setting refused or unreadable, an outside service
 *    unavailable or refusing, messages dropped), or a request was answered 502, 503 or 504.
 *  A run or request that failed for its own reasons (a run's error, a 4xx or 501, a refused credential, a sender's event
 *  not taken) says none: it is its caller's doing, not the server's trouble. So does a race the next read repairs. */
export const logLine = (event: string, fields: Record<string, string | number> = {}): string => logLineAt(new Date(), event, fields);

/** A request line's level field by the status it was answered (logLine's rule): `error` for a 500 and any other fault;
 *  `warn` for a 502, 503 or 504, something the request needs that is unavailable for now (an outside service, the
 *  server's stop, a busy or unfinished read), so it may be sent again; none for a 501 (a feature this server does not
 *  offer: the request's own reason) and for every status under 500. */
export const requestLevel = (status: number): Record<string, "error" | "warn"> =>
  status < 500 || status === 501 ? {} : status >= 502 && status <= 504 ? { level: "warn" } : { level: "error" };

/** One log line whose `at` is `at`, not now: a line said after the moment it is about (step-marks.ts stepLine). */
export const logLineAt = (at: Date, event: string, fields: Record<string, string | number> = {}): string =>
  [`at=${at.toISOString()}`, `event=${event}`, ...Object.entries(fields).map(([k, v]) => `${k}=${value(v)}`)].join(" ");

/** The warn line of a paid request whose answer billed more input than the bound its hold was priced on (the kernel's
 *  HoldShort), the cap's tripwire for a hold that was too small: `cap_hold_short` with the run, the request's session and
 *  turn, the harness, the model, the bound and what it billed in tokens, and in USD what was held and, when its answer was
 *  priced, what it billed and the shortfall (billed less held). Ids and figures only: no prompt, answer, header, key or
 *  token. */
export function holdShortLine(o: { run: string; session: string; turn: number; harness: string; model: string; boundTokens: number; billedTokens: number; heldUsd: number; billedUsd?: number }): string {
  const usd = (figure: number) => Number(figure.toFixed(6));
  return logLine("cap_hold_short", {
    run: o.run, session: o.session, turn: o.turn, harness: o.harness, model: o.model, bound_tokens: o.boundTokens, billed_tokens: o.billedTokens, held_usd: usd(o.heldUsd),
    ...(o.billedUsd === undefined ? {} : { billed_usd: usd(o.billedUsd), short_usd: usd(o.billedUsd - o.heldUsd) }),
  });
}

/** Writes `event`'s holdShortLine, when it is a booking's request_end that carries a `holdShort` (the kernel's booking,
 *  modelPortFor, tells one for a request billed past its hold's bound), to stderr with the runner's other warnings
 *  and as a warning log record in the run's trace (line-out.ts errLine); any other event writes nothing. The one place every caller of the booking prints it (the adapter loop, a workflow
 *  run's model nodes), under `run` and `harness` (the harness, or what the booking's requests are). */
export function warnHoldShort(run: string, harness: string, event: { type: string; key: string; turn?: number; holdShort?: HoldShort }, warn: (line: string) => void = (line) => errLine(line, "warn", run)): void {
  if (event.type !== "request_end" || !event.holdShort || event.turn === undefined) return;
  warn(holdShortLine({ run, session: event.key, turn: event.turn, harness, ...event.holdShort }));
}

/** The warn line of a model request booked with no usage reported (the kernel's NoUsage: cut, lost, stopped, or an
 *  answer that stated none), so an operator can count how often a provider drops usage: `cap_no_usage` with the run, the
 *  request's session and turn, the harness, the model, the booking's rule, and in USD what it was booked at ("unknown"
 *  when nothing bounds it) and what was held for it. A gateway model whose ceiling was raised is booked at its input and
 *  at most the base ceiling's output (model.ts GATEWAY_OUTPUT), below its hold. Ids and figures only. */
export function noUsageLine(o: { run: string; session: string; turn: number; harness: string } & NoUsage): string {
  const usd = (figure: number) => Number(figure.toFixed(6));
  return logLine("cap_no_usage", {
    run: o.run, session: o.session, turn: o.turn, harness: o.harness, model: o.model, rule: o.rule, booked_usd: o.bookedUsd === null ? "unknown" : usd(o.bookedUsd),
    ...(o.heldUsd === undefined ? {} : { held_usd: usd(o.heldUsd) }),
  });
}

/** Writes `event`'s noUsageLine, when it is a booking's request_end that carries a `noUsage` (modelPortFor tells one for
 *  each model request it books with no usage reported), to stderr and as a warning log record in the run's trace
 *  (line-out.ts errLine), so a deployment that counts exported logs sees it; any other event writes nothing. */
export function warnNoUsage(run: string, harness: string, event: { type: string; key: string; turn?: number; noUsage?: NoUsage }, warn: (line: string) => void = (line) => errLine(line, "warn", run)): void {
  if (event.type !== "request_end" || !event.noUsage || event.turn === undefined) return;
  warn(noUsageLine({ run, session: event.key, turn: event.turn, harness, ...event.noUsage }));
}

/** The log line of a runner's start or end event (runner.ts RunnerEvent): `run_started` (run, agent, kind) once a run's
 *  first claim, `run_ended` (run, agent, status, cost_usd) once it is final: `cost_usd` the exact cost or "unknown", and
 *  beside an unknown one `cost_usd_at_most` when the run's stored cost is the most it can have cost. A failed run's says
 *  why: `cause`, the failure's class (runner/failure-cause.ts). Any other event has none. Ids, numbers and fixed words
 *  only: none of a run's own words reach a line (its error serves them, under the run's own cut). */
function outcomeLogFields(fields?: OutcomeFields): Record<string, string> {
  return fields ? { analytics: fields.analytics, harness: fields.harness, model: fields.model } : {};
}

export function runLine(event: {
  type: string; runId?: string; agent?: string; kind?: string; status?: string;
  costUsd?: number | null; costAtMostUsd?: number; cause?: string;
  hosted?: OutcomeFields; modelPhase?: ModelPhase; failureCode?: string;
}): string | undefined {
  if (event.type === "started") return logLine("run_started", { run: event.runId!, agent: event.agent!, kind: event.kind!, run_outcomes_v1: 1, ...outcomeLogFields(event.hosted) });
  if (event.type === "ended") return logLine("run_ended", {
    run: event.runId!, agent: event.agent!, status: event.status === "ended" ? "completed" : event.status!,
    cost_usd: event.costUsd ?? "unknown",
    run_outcomes_v1: 1,
    ...(event.costAtMostUsd !== undefined ? { cost_usd_at_most: event.costAtMostUsd } : {}),
    ...(event.cause !== undefined ? { cause: event.cause } : {}),
    ...outcomeLogFields(event.hosted),
    ...(event.hosted && event.modelPhase ? { model_phase: event.modelPhase } : {}),
    ...(event.hosted && event.failureCode ? { failure_code: event.failureCode } : {}),
  });
  return undefined;
}

/** A duration as --drain-timeout takes it ("8s", "500ms", "1m"), in milliseconds; undefined when it is not one. */
export function durationMs(text: string): number | undefined {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m)$/.exec(text.trim());
  return m ? Math.round(Number(m[1]) * { ms: 1, s: 1_000, m: 60_000 }[m[2] as "ms" | "s" | "m"]) : undefined;
}
