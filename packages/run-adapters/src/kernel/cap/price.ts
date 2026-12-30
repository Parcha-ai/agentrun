// The kernel cap's one pricing rule, the same for every harness: a request at its worst case. Its input bound (its
// measured bytes, what its provider adds, what its hosted tools read) is priced uncached, every token at the dearer of the
// input and cache-write prices, so a cache miss costs no more than it was held at; its output at what it is sent with,
// its thinking budget included. No request can pass the cap.
// On a run whose host prices "expected" (BeforeRequestOptions.capPricing), a request's input its provider is expected to
// read from its cache (ModelCapRequest.cachedInputTokens) is priced at the cache-read rate instead, and only the rest
// at the dearer of the two. A step then fits what its cache makes it cost, never what it would cost with none. The price
// is an expectation: a miss can cost more than it was held at, and a booked spend can pass the cap by what the steps in
// flight at the cap missed. A host that prices so bills no more than the cap and absorbs the difference.
import { providerInputOverhead } from "../../host/overhead.js";
import type { InputRead } from "../../booking.js";
import type { ModelCapRequest, ModelPrice, PriceRates } from "./types.js";

/** The tokens a limited request keeps for its answer. */
export const ANSWER_TOKENS_LEAST = 1_024;
/** The least thinking budget Anthropic takes. */
export const THINKING_BUDGET_LEAST = 1_024;
/** What a stopped request counts beyond what it streamed: what the provider may have produced after the last word read. */
export const STOP_ALLOWANCE_TOKENS = 1_024;
/** How far past what is left a sum may read and still fit it: a float's own tail, never a spend past the cap. */
export const FIT_TOLERANCE = 1e-12;
/** How near two caps are the same cap: a raise must be above a run's cap by more. */
export const CAP_TOLERANCE = 1e-9;
/** The APIs whose thinking takes a token budget added to the request's own output limit. */
const BUDGET_APIS: ReadonlySet<string> = new Set(["anthropic-messages", "bedrock-converse-stream"]);

/** A price as a function of its input tokens, its output tokens and, of its input, the tokens read from the cache
 *  (none: all uncached), in USD. */
export type Pricing = (inputTokens: number, output: number, cachedTokens?: number) => number;

/** The rates of `price` for a request of `inputTokens` in all (fresh and cached): its tier with the highest threshold
 *  that input is above, else its base rates. pi-ai's calculateCost picks them so, on the same table (the catalog's), and
 *  then prices the whole request at them; serve's kernel-cap-tiers-parity test holds the two together. */
export function ratesFor(price: ModelPrice, inputTokens: number): PriceRates {
  let rates: PriceRates = price;
  let threshold = -1;
  for (const tier of price.tiers ?? []) {
    if (inputTokens > tier.inputTokensAbove && tier.inputTokensAbove > threshold) {
      rates = tier;
      threshold = tier.inputTokensAbove;
    }
  }
  return rates;
}

/** `price` as the cap prices with it: every input token uncached, at the dearer of the input and cache-write rates (a
 *  cache read is cheaper and a cache write is the dearest an input token bills at), and its output at the output rate,
 *  each at the rates of the tier its whole input passes (ratesFor). A hold the cap prices is so never under what the
 *  provider bills for the same tokens, whatever the cache did. `cachedTokens` of the input (from 0 to all of it): at the
 *  cache-read rate (the input rate when the price has none), never dearer than uncached; the tier is still read from the
 *  whole input, as pi-ai's calculateCost reads it. With none, the worst case to the bit. */
export function pricingOf(price: ModelPrice): Pricing {
  return (inputTokens, output, cachedTokens = 0) => {
    const rates = ratesFor(price, inputTokens);
    const fresh = Math.max(rates.input, rates.cacheWrite ?? rates.input);
    const cached = Math.min(Math.max(0, cachedTokens), inputTokens);
    if (!(cached > 0)) return (inputTokens * fresh + output * rates.output) / 1e6;
    const read = Math.min(rates.cacheRead ?? rates.input, fresh);
    return ((inputTokens - cached) * fresh + cached * read + output * rates.output) / 1e6;
  };
}

/** `price` with its cache writes kept for an hour: Anthropic bills those at twice the input rate, at every tier. */
export function longCacheWrites(price: ModelPrice): ModelPrice {
  const long = <R extends PriceRates>(rates: R): R => ({ ...rates, cacheWrite: Math.max(rates.cacheWrite ?? 0, 2 * rates.input) });
  return { ...long(price), ...(price.tiers ? { tiers: price.tiers.map(long) } : {}) };
}

/** A stopped request's price when its answer reported its input (`read`): that input as the provider bills it (uncached
 *  tokens at the input rate, cache reads at the cache-read rate, cache writes at the cache-write rate, each the input rate
 *  where the price has none, at the tier the whole input passes) and `output` tokens at the output rate, with the fee. */
export function readInputPrice(price: ModelPrice, read: InputRead, output: number, feeUsd = 0): number {
  const written = read.cacheWrite ?? 0;
  const rates = ratesFor(price, read.input + read.cacheRead + written);
  return (read.input * rates.input + read.cacheRead * (rates.cacheRead ?? rates.input) + written * (rates.cacheWrite ?? rates.input) + output * rates.output) / 1e6 + feeUsd;
}

/** A request of `bound` input tokens at its worst case: what it costs at `output` tokens, its hosted tools' most fee
 *  included. It is held at this, so it is booked at no more, answered, missed or cut. With `cachedTokens` of it expected
 *  read from the cache (a run that prices "expected"): those at the cache-read rate, so a miss can cost more. */
export function requestPrice(pricing: Pricing, bound: number, feeUsd = 0, cachedTokens = 0): (output: number) => number {
  return (output) => pricing(bound, output, cachedTokens) + feeUsd;
}

/** Of a request's input bound `bound`, the tokens its cap prices as read from the cache: its `cachedInputTokens` when it
 *  is a count above 0, never more than the bound; else 0. */
export function cachedOf(request: ModelCapRequest, bound: number): number {
  const cached = request.cachedInputTokens;
  return typeof cached === "number" && Number.isFinite(cached) && cached > 0 ? Math.min(cached, bound) : 0;
}

/** A request's whole input bound: its measured bytes, what its provider adds for what it carries, and what its hosted tools
 *  read. Undefined when its bytes were not measured. */
export function inputBound(request: ModelCapRequest): number | undefined {
  const measured = request.inputTokens;
  if (typeof measured !== "number" || !Number.isFinite(measured) || measured < 0) return undefined;
  // Below 0 only by images' data counted at their billed size instead; a shape that says more such bytes than were
  // measured is no bound.
  const added = request.shape ? providerInputOverhead(request.model.api, { model: request.model.id, ...request.shape }) : 0;
  const bound = measured + added + (request.extraInputTokens ?? 0);
  return bound < 0 ? undefined : bound;
}

/** The output a request is sent with at most: what it asks (its model's ceiling when it says none), and its thinking budget
 *  on an API whose thinking takes one, within the ceiling. Undefined: no ceiling and none asked. */
export function outputAsked(request: ModelCapRequest): number | undefined {
  const ceiling = request.model.outputCeiling ?? undefined;
  const asked = request.outputAsked ?? ceiling;
  if (asked === undefined) return undefined;
  const withThinking = asked + (thinks(request) && BUDGET_APIS.has(request.model.api) ? request.thinkingBudget! : 0);
  return ceiling === undefined ? withThinking : Math.min(withThinking, ceiling);
}

/** The least output a request may be limited to and still answer: what its body says, else the answer's 1,024 tokens and
 *  its thinking's least (the least budget where thinking takes one, else its whole budget, which then shares the limit);
 *  never more than it asks. */
export function outputLeast(request: ModelCapRequest, asked: number): number {
  const least = request.outputTokensLeast ?? ANSWER_TOKENS_LEAST + (thinks(request) ? (BUDGET_APIS.has(request.model.api) ? THINKING_BUDGET_LEAST : request.thinkingBudget!) : 0);
  return Math.min(least, asked);
}

const thinks = (request: ModelCapRequest): boolean => typeof request.thinkingBudget === "number" && request.thinkingBudget > 0;

/** The thinking budget a request limited to `output` keeps: its own, squeezed so the answer keeps its 1,024 tokens. */
export function thinkingWithin(request: ModelCapRequest, output: number): number | undefined {
  if (!thinks(request) || !BUDGET_APIS.has(request.model.api)) return undefined;
  return Math.max(0, Math.min(request.thinkingBudget!, output - ANSWER_TOKENS_LEAST));
}

/** The most output tokens from `least` to `asked` whose request costs no more than `left`; undefined when even `least`
 *  costs more. A search, so a price with tiers is exact. */
export function mostOutput(cost: (output: number) => number, least: number, asked: number, left: number): number | undefined {
  const fits = (tokens: number) => cost(tokens) <= left + FIT_TOLERANCE;
  if (!fits(least)) return undefined;
  if (fits(asked)) return asked;
  let [low, high] = [least, asked];
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid;
  }
  return low;
}
