/**
 * What one model request counts at under a spend cap: one rule for every path (pi's requests in serve's own process, and
 * the claude-agent, codex and opencode requests the kernel's model proxy books through the runner). The rule is never to
 * under-count: a request counts at what it can have cost, never less.
 *
 * A path says how its request ended (`Ended`), and `bookRequest` gives its figure:
 * - `answered`: a whole answer, at the cost its usage (or its gateway) says, else the hold. A figure the provider reported
 *   above the hold (the request's worst case at list) is not believed: the table's figure beside it, else the hold. A
 *   200 stream the provider ended in its error event after it reported tokens is one too (`error`): those tokens at list.
 *   One that said no usage but says what it can have streamed (`streamedTokens`: its content, and the reasoning its
 *   model can have streamed in the time it was open) is priced by them as a stop is, never past the hold;
 * - `nothing`: the provider answered a status before any event (not a gateway's timeout), the request provably never
 *   left (`isConnectCode`), or the provider refused it inside its answer (its error event in a 200 stream, an overload or
 *   a rate limit, before it reported any token): 0;
 * - `lost`: anything that can have been billed and says no cost (a transport error once it left, a cut answer, a
 *   gateway's 504 or 524, an answer after an attempt that was lost, which can have been billed twice, a crash): the hold;
 * - `stopped`: our abort, its client gone part way (a person's cancel or stop, the run's cap): what streamed (its input,
 *   its content, and, only when none of its content streamed, the part of a hidden reasoning budget its model can have
 *   reasoned in the time it was open), priced by the path (`stoppedPrice`),
 *   never past the hold. That figure is the request's cost, an estimate (turnCostOf): the provider bills a request it was
 *   streaming when the stop cut it, and its usage never comes. At the hold (no price for what streamed, or one that
 *   reached it) it is `atMost`: the most it can have cost. A stop behind a gateway that keeps no record of a stopped
 *   stream (`seenOnly`: LiteLLM's, which writes no spend row for it) is the one place this rule counts under: its input
 *   and the content that streamed, at list, with no allowance and no hidden reasoning. A row-less stop is billed at
 *   this figure, so it never stands at the ceiling; what the provider billed past it is absorbed by the host.
 * With no hold (no cap), a figure no one knows is `null`, as it always was. A request on a free model (`free`: its known
 * price is $0 for every token) is 0 however it ended: whatever it was billed for costs nothing.
 */

/** How a request ended, as its path saw it. `label` names the case for the record (`rule`); it changes no figure but
 *  `answered`'s `filtered` (a content-filter end: its reported usage, else the hold, as any answer). An answer's
 *  `tableUsd`: beside a figure the provider reported (`usd`), the price table's for the same usage. A refusal's or an
 *  error's `reason`: the provider's own words, the credential cut. A stop's `cachedInput`, with no `input`: of its
 *  input bound, what its provider was expected to read from its cache as it left, priced at the cache-read rate. A stop's
 *  `writtenTokens`: `streamedTokens` with its content counted as estimated tokens (host/text-tokens.ts), not one a byte.
 *  A stop's `inputCounted`: its `input` is a count asked at the gateway, not what its own answer reported. */
/** The input a request's answer reported before it was cut (Anthropic's message_start, Gemini's usageMetadata): its
 *  uncached input, what was read from the cache, and what was written to it, in tokens. A stop priced by it counts its
 *  input as the provider bills it, never the whole input bound uncached. */
export type InputRead = { input: number; cacheRead: number; cacheWrite?: number };

/** The size of a request as it left, before its answer: `local`, the policy's own local count, in tokens; `text`, an
 *  estimate in tokens from its body (host/input-size.ts). A number and its kind, never text. */
export type InputSize = { by: "text" | "local"; n: number };

export type Ended =
  | { end: "answered"; usd: number | null; label?: "filtered"; tableUsd?: number | null; streamedTokens?: number }
  | { end: "answered"; usd: number | null; label: "error"; reason?: string; tableUsd?: number | null; streamedTokens?: number }
  | { end: "nothing"; label: "status" | "never_left" }
  | { end: "nothing"; label: "refused"; reason?: string }
  | { end: "lost"; label: "error_before" | "error_after" | "gateway_timeout" | "retried" | "cut"; began?: boolean }
  | { end: "stopped"; streamedTokens: number; writtenTokens?: number; input?: InputRead; seenOnly?: true; cachedInput?: number; inputCounted?: true };

/** What a path prices a request with: what its cap held for it, and what it counts at when stopped having streamed
 *  `tokens` (its input, those tokens and the stop's allowance, at most its output limit, at its price; `seenOnly`: no
 *  allowance, only what was seen). `free`: its model's known price is $0 for every token, with no fee beside
 *  (runner.ts Admitted.free). */
export type StoppedPrice = (streamedTokens: number, input?: InputRead, seenOnly?: boolean, cachedInput?: number) => number;
/** `noUsage`: what its host books it at, at most, when it ends with no usage reported (Admission.noUsageUsd: a model
 *  whose ceiling was raised, booked at the output it was held at before), below `hold`. Absent: the hold. `usedInput`: a
 *  stopped request's input as its session estimates it, read by its `stoppedCostUsd` alone, never by `usd`. */
export type Priced = { hold?: number; stoppedPrice?: StoppedPrice; free?: boolean; noUsage?: number; usedInput?: InputRead };

/** A booked request: its figure (null when no one knows it and nothing was held), and the rule that gave it. `atMost`: a
 *  stopped request booked at its hold, the most it can have cost (turnCostOf), never less. `stoppedCostUsd`: a stopped
 *  request's estimate of what it used, its written part counted in tokens and with no allowance for the stop, at most `usd`. Only a usage line's
 *  `stopped_usd` reads it: every limit and every cost keeps `usd`. */
export type Booked = { usd: number | null; rule: string; atMost?: true; stoppedCostUsd?: number };

const figure = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);

/** An input read whose every count is a whole number of 0 or more and whose sum is above 0, else none: a count that is
 *  not one prices nothing, and the stop counts its whole input bound as before. */
export function inputReadOf(read: InputRead | undefined): InputRead | undefined {
  if (read === undefined || read === null || typeof read !== "object") return undefined;
  const whole = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if (!whole(read.input) || !whole(read.cacheRead) || !(read.cacheWrite === undefined || whole(read.cacheWrite))) return undefined;
  if (read.input + read.cacheRead + (read.cacheWrite ?? 0) === 0) return undefined;
  return { input: read.input, cacheRead: read.cacheRead, ...(read.cacheWrite === undefined ? {} : { cacheWrite: read.cacheWrite }) };
}

/** The input tokens of a stopped request whose answer reported none, from its size as it left. `base`: the last request
 *  of its conversation the provider billed, with that one's size of the same kind. A request no smaller than it: that
 *  bill, and what it grew by at the bill's tokens a unit of size, never more than one. Any other: its own size. At least
 *  1, at most `bound` (its input bound). Undefined, so the stop counts its bound: a figure that is no whole number above
 *  0. Growth that is a picture's or a file's data counted as text errs high; `bound` still holds it. */
export function stoppedInputOf({ size, bound, base }: { size: number; bound: number; base?: { n: number; billed: number } }): number | undefined {
  const whole = (n: number) => Number.isSafeInteger(n) && n > 0;
  if (!whole(size) || !whole(bound) || (base !== undefined && !(whole(base.n) && whole(base.billed)))) return undefined;
  const tokens = base !== undefined && size >= base.n ? Math.ceil(base.billed + (size - base.n) * Math.min(1, base.billed / base.n)) : size;
  return Math.min(bound, Math.max(1, tokens));
}

/** The one booking of a request: `ended` priced by `priced`. */
export function bookRequest(ended: Ended, priced: Priced): Booked {
  const hold = figure(priced.hold);
  // What it is booked at when nothing it reported says what it cost: its host's no-usage figure, never past the hold.
  const noUsage = figure(priced.noUsage);
  const unmetered = hold === undefined ? undefined : noUsage === undefined ? hold : Math.min(noUsage, hold);
  const rule = "label" in ended && ended.label ? `${ended.end}:${ended.label}` : ended.end;
  // Nothing it was billed for costs anything: a known $0, never the hold and never unknown. The rule still says how it ended.
  if (priced.free === true) return { usd: 0, rule };
  switch (ended.end) {
    case "answered": {
      // A content filter's end is an answer: its usage when it reported one, else the hold.
      const usd = figure(ended.usd);
      // A provider's figure above what the cap held for the request (its worst case at list) is not what it can have
      // cost: the table's figure for the same usage stands, else the hold. A table's own figure (no `tableUsd`) is not judged.
      if (usd !== undefined && hold !== undefined && usd > hold && ended.tableUsd !== undefined) return { usd: figure(ended.tableUsd) ?? hold, rule: `${rule}:over_hold` };
      // No usage said, but what it can have streamed: priced by that as a stop is, never past the hold.
      if (usd === undefined && unmetered !== undefined && priced.stoppedPrice) {
        const streamed = figure(ended.streamedTokens);
        const counted = streamed === undefined ? undefined : figure(priced.stoppedPrice(streamed));
        if (counted !== undefined && counted < unmetered) return { usd: counted, rule };
      }
      return { usd: usd ?? unmetered ?? null, rule };
    }
    case "nothing":
      return { usd: 0, rule };
    case "lost":
      return { usd: unmetered ?? null, rule };
    case "stopped": {
      const priceOf = (tokens: unknown, seenOnly: boolean, input = ended.input) => {
        const counted = figure(tokens);
        return unmetered !== undefined && counted !== undefined && priced.stoppedPrice ? figure(priced.stoppedPrice(counted, inputReadOf(input), seenOnly, figure(ended.cachedInput))) : undefined;
      };
      const stopped = priceOf(ended.streamedTokens, ended.seenOnly === true);
      if (unmetered === undefined) return { usd: null, rule };
      const booked: Booked = stopped !== undefined && stopped < unmetered ? { usd: stopped, rule } : { usd: unmetered, rule, atMost: true };
      // What it used takes no allowance for the stop on any route: those tokens were never seen.
      const cost = priceOf(ended.writtenTokens, true);
      // The session's estimate of its input only lowers it: one with no cached part can price above the bound's own.
      const estimated = priced.usedInput ? priceOf(ended.writtenTokens, true, priced.usedInput) : undefined;
      return cost === undefined ? booked : { ...booked, stoppedCostUsd: Math.min(cost, estimated ?? cost, booked.usd!) };
    }
  }
}

/** The connect-phase codes of a request that never left: refused, unresolved or unreachable, a connect timeout, or a TLS
 *  certificate refused before the request was written. Anything else (a reset, a timeout once connected, no code) left. */
const CONNECT_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT",
  "DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "SELF_SIGNED_CERT_IN_CHAIN", "ERR_TLS_CERT_ALTNAME_INVALID",
]);
export const isConnectCode = (code: unknown): boolean => typeof code === "string" && (CONNECT_CODES.has(code) || code.startsWith("CERT_"));

/** A gateway's answer that the provider was still at work when it gave up (Cloudflare's 524, a 504): billed, not a status. */
export const isGatewayTimeout = (status: number): boolean => status === 504 || status === 524;

/** The code of a fetch's rejection: its cause's (undici), else its own. */
export const rejectionCode = (error: unknown): string | undefined => {
  const at = error as { cause?: { code?: unknown }; code?: unknown } | undefined;
  const code = at?.cause?.code ?? at?.code;
  return typeof code === "string" ? code : undefined;
};
