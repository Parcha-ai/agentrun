// The kernel cap's one rule, stateless: given the cap, what the run has spent and what its steps under way hold, judge
// admits a step (what it is held at, the output it may be sent with) or refuses it in words; noteFor decides the wrap-up.
// Every path calls these and nothing else decides: createCap (pi, decisions, tools, on its own ledger) and beforeRequestOf
// (the CLI harnesses, on the runner's booking). capRule.judge is called through the object, once per decision, so a test
// can see that no path decides without it.
import { CapRefused } from "./errors.js";
import type { InputRead } from "../../booking.js";
import { cachedOf, FIT_TOLERANCE, inputBound, mostOutput, outputAsked, outputLeast, pricingOf, readInputPrice, requestPrice, STOP_ALLOWANCE_TOKENS, thinkingWithin } from "./price.js";
import { capReachOf, typicalCost, typicalForWork, workNeedsFor, WRAP_UP_STEP0_ANSWER_TOKENS, wrapUpDue, wrapUpWords } from "./wrap-up.js";
import { allowanceRefusal, noCeiling, noPrice, noToolPrice, paidRefusal, roomLeftUsd, roomRefusal, turnRefusal, unknownHeld, unknownSpend, unmeasured } from "./words.js";
import type { AllowanceRoom, ModelCapRequest, ToolCapRequest } from "./types.js";

/** What a judgement reads: the cap (read before this check), the run's spend (null: unknown) and its holds (null:
 *  unknown). `keepUsd`: what the host keeps back beside a model request for the steps it may still ask for while it
 *  streams (serve's wrap-up reserve: one typical step and one least answer); judgeModel says how it limits the output.
 *  `room`: on a run with allowances, what the step may draw (its provider's allowance left, then the pool left): what is
 *  left to it in place of the cap less the run's spend and holds, and refused in allowanceRefusal's words. `turn`: the
 *  state is a turn's (TurnFigure): `capUsd` its figure, `spentUsd` and `heldUsd` its own, refused in turnRefusal's. */
export type JudgeState = { costs?: readonly number[]; capUsd: number; spentUsd: number | null; heldUsd: number | null; keepUsd?: number; room?: AllowanceRoom; spentAtMost?: true; turn?: true };
/** The state once both figures are known. */
type Known = JudgeState & { spentUsd: number; heldUsd: number };

/** A money figure the cap can count: a finite number of 0 or more. Anything else (null, NaN, Infinity, below 0) is
 *  unknown: it never reads as $0 and never frees room. */
export const isFigure = (usd: unknown): usd is number => typeof usd === "number" && Number.isFinite(usd) && usd >= 0;

/** A step admitted: what it is held at (its worst case: no answer, miss or cut books it past this; with a cached prefix,
 *  its expected cost, which a miss of that prefix can book past), the output it may be
 *  sent with and its thinking budget, and what it counts at if stopped having streamed that many tokens (within its hold).
 *  `uncutUsd`: sent with less output than it asks, what a cap must leave room for beside the run's spend and holds to send
 *  it whole (the figure a cut of its answer names): its worst case at all it asks, and the keep-back beside it when one
 *  was asked (with the float's tail judgeModel keeps it with), so at that cap the same request is sent whole and the
 *  keep-back stays free. */
export type Judged = { heldUsd: number; outputTokensMax?: number; thinkingBudget?: number; stoppedUsd(streamedTokens: number, input?: InputRead, seenOnly?: boolean, cachedInput?: number): number; uncutUsd?: number };

/** A model request priced: its output asked and least, and its price at an output (price.ts requestPrice): its worst
 *  case, or with a cached prefix (ModelCapRequest.cachedInputTokens) that prefix at the cache-read rate. Every reader of
 *  a request's price (its admission, the wrap-up's note, what a run keeps back, an output share) reads it here. */
export function priced(request: ModelCapRequest) {
  // A plan's request costs the run nothing at any output: its least, its step-0 figure and its worst are $0.
  if (request.model.plan) return { asked: outputAsked(request), cost: (_output: number) => 0, least: 0 };
  const bound = inputBound(request);
  const price = request.model.price;
  if (bound === undefined || price === null) return undefined;
  const asked = outputAsked(request);
  const provider = requestPrice(pricingOf(price), bound, request.feeUsd ?? 0, cachedOf(request, bound));
  // On a run with rates, in the host's dollars, as the cap and every figure judged beside it are (ModelCapRequest.rate).
  const rate = request.rate;
  const cost = rate === undefined ? provider : (output: number) => provider(output) * rate;
  return { asked, cost, least: asked === undefined ? 0 : outputLeast(request, asked) };
}

/** RefusalFigures.freshNeedsUsd: `request` at its bounds by itself, none of its input cached, on the price tier that input
 *  reaches. */
function freshNeeds({ alone, cachedInputTokens: _cached, ...request }: ModelCapRequest, needsUsd: number) {
  if (alone === undefined) return undefined;
  const p = requestFigures({ ...request, inputTokens: alone.inputTokensMax, ...(alone.outputTokensLeast === undefined ? {} : { outputTokensLeast: alone.outputTokensLeast }), ...(alone.outputTokensAsked === undefined ? {} : { outputAsked: alone.outputTokensAsked }) });
  return p && isFigure(p.leastUsd) ? { ...p, leastUsd: Math.max(p.leastUsd, needsUsd) } : undefined;
}

function judgeModel(request: ModelCapRequest, { costs = [], capUsd, spentUsd: spent, heldUsd: held, keepUsd, room, spentAtMost: atMost, turn }: Known): Judged {
  // A request on a person's subscription plan (CapModel.plan) is billed to the plan, never in dollars: held at $0, its
  // output never limited (the plan's own limits apply), and admitted at any known spend, even one at the cap. Whatever else the run pays for (a
  // paid tool, a model on a key) is judged as ever, so the cap still holds every dollar.
  if (request.model.plan) return { heldUsd: 0, stoppedUsd: () => 0 };
  if (inputBound(request) === undefined) throw new CapRefused(unmeasured(capUsd), { forGood: true, spentUsd: spent });
  const price = request.model.price;
  if (price === null) throw new CapRefused(noPrice(capUsd), { forGood: true, spentUsd: spent });
  if (request.model.outputCeiling === null && price.output > 0) throw new CapRefused(noCeiling(capUsd), { forGood: true, spentUsd: spent });
  const p = priced(request)!;
  // On a run with allowances, what its provider's allowance and the pool leave it (never another provider's allowance),
  // which is never more than the cap leaves.
  const left = room ? roomLeftUsd(room) : capUsd - spent - held;
  // The output it is sent with, clamped so its worst case fits: its whole input bound uncached and that output. With a
  // keep-back from its host, first the most that leaves `keepUsd` free: a tool call the request makes while it streams
  // then finds room for the steps after it (serve's wrap-up, which counts the request at its hold until it is booked).
  // When even its least and the keep-back do not fit, the run is wrapping up and this request may be its answer: it gets
  // the most what is left buys, as with no keep-back. Below its least, it is refused and the run parks for a raise.
  // Why no request can pass the cap: every branch admits only an output whose worst case is at most what is left (the
  // first at most what is left less the keep-back). The output is limited to that when sent, so whatever the cache did,
  // and if it is cut with no usage, the request is booked at no more than its hold, which counts in the run's records
  // while it is out; a stop counts what streamed, within the hold. (The keep-back is kept with a float's tail to spare,
  // so the host's sum of the same figures never reads it as passed.) A request priced with a cached prefix
  // (cachedInputTokens, a run that prices "expected") is the one exception, by its own terms: its price is what it is
  // expected to cost, so a miss of its prefix can book past what is left, by that prefix at the dearer rate less the read
  // rate. Its host absorbs that (price.ts).
  const keepBack = isFigure(keepUsd) && keepUsd > 0 ? keepUsd + 2 * FIT_TOLERANCE : undefined;
  const kept = keepBack === undefined ? undefined : mostOutput(p.cost, p.least, p.asked ?? 0, left - keepBack);
  const output = kept ?? mostOutput(p.cost, p.least, p.asked ?? 0, left);
  if (output === undefined) {
    const { text, figures } = turn ? turnRefusal(capUsd, spent, held, p.cost(p.least), undefined, atMost) : room ? allowanceRefusal(capUsd, spent, held, room, p.cost(p.least)) : roomRefusal(capUsd, spent, held, p.cost(p.least), atMost);
    const fresh = freshNeeds(request, p.cost(p.least));
    if (!fresh) throw new CapRefused(text, { forGood: false, spentUsd: spent, figures });
    const work = workNeedsFor(fresh, typicalForWork(costs, fresh), spent, held);
    throw new CapRefused(text, { forGood: false, spentUsd: spent, figures: {
      ...figures, freshNeedsUsd: fresh.leastUsd, ...(work === undefined ? {} : { freshStep0Usd: fresh.step0Usd, workNeedsUsd: work }),
    } });
  }
  const heldUsd = p.cost(output);
  // A stop counts what streamed and the allowance, with its input: as its answer reported it when it did (its cache read
  // at the cache-read rate), else its whole input bound, of which `cachedInput` (what its provider was expected to read
  // from its cache as the request left: ModelRequest.inputTokensCached, on every run) at the cache-read rate and the rest
  // uncached. Never past its hold (stoppedUsd). `seenOnly` (a stop behind a gateway that keeps no record of it,
  // booking.ts): what streamed alone, no allowance.
  const stoppedPrice = (streamed: number, read?: InputRead, seenOnly?: boolean, cachedInput?: number) => {
    const counted = Math.min(output, seenOnly === true ? streamed : streamed + STOP_ALLOWANCE_TOKENS);
    if (read === undefined) {
      const warm = typeof cachedInput === "number" && Number.isSafeInteger(cachedInput) && cachedInput > 0 ? priced({ ...request, cachedInputTokens: cachedInput }) : undefined;
      return (warm ?? p).cost(counted);
    }
    const usd = readInputPrice(price, read, counted, request.feeUsd ?? 0);
    return request.rate === undefined ? usd : usd * request.rate;
  };
  const thinking = thinkingWithin(request, output);
  return {
    heldUsd,
    ...(p.asked === undefined ? {} : { outputTokensMax: output }),
    ...(thinking === undefined ? {} : { thinkingBudget: thinking }),
    ...(p.asked !== undefined && output < p.asked ? { uncutUsd: p.cost(p.asked) + (keepBack ?? 0) } : {}),
    stoppedUsd: (streamed, read, seenOnly, cachedInput) => Math.min(heldUsd, stoppedPrice(streamed, read, seenOnly, cachedInput)),
  };
}

function judgeTool(request: ToolCapRequest, { capUsd, spentUsd: spent, heldUsd: held, room, spentAtMost: atMost, turn }: Known): Judged {
  // A hold that is not a finite figure of 0 or more cannot be kept within a cap (a NaN would fail every check open; a
  // negative one would free room): refused for good.
  if (typeof request.holdUsd !== "number" || !Number.isFinite(request.holdUsd) || request.holdUsd < 0) throw new CapRefused(noToolPrice(capUsd, request.name), { forGood: true, spentUsd: spent });
  // What is left to it: the cap less the run's spend and holds, or on a run with allowances what its provider's
  // allowance and the pool leave it.
  const left = room ? roomLeftUsd(room) : capUsd - spent - held;
  // Written so that a figure that is not a number refuses.
  if (room ? request.holdUsd <= left + FIT_TOLERANCE : spent + held + request.holdUsd <= capUsd + FIT_TOLERANCE) return { heldUsd: request.holdUsd, stoppedUsd: () => request.holdUsd };
  // A call that may be sent for less (`least`: a scrape with fewer pages asked) is held at what is left, when that holds
  // its least: its sender then asks no more than that buys. Never above its price, never below its least.
  const least = request.least;
  const fits = least !== undefined && isFigure(least.usd) && least.usd < request.holdUsd;
  if (fits && least.usd <= left + FIT_TOLERANCE) {
    const heldUsd = Math.min(request.holdUsd, Math.max(least.usd, left));
    return { heldUsd, stoppedUsd: () => heldUsd };
  }
  // Refused: in the words of what it needs at the least, so the cap its words name sends it.
  const [needs, basis] = fits ? [least.usd, least.basis] : [request.holdUsd, request.basis];
  const step = { name: request.name, holdUsd: needs, basis };
  const { text, figures } = turn ? turnRefusal(capUsd, spent, held, needs, step, atMost) : room ? allowanceRefusal(capUsd, spent, held, room, needs, step) : paidRefusal(capUsd, spent, held, request.name, needs, basis, atMost);
  throw new CapRefused(text, { forGood: false, spentUsd: spent, figures });
}

/** The one rule: admits `request` under `state`, or throws CapRefused. */
function judge(request: ModelCapRequest | ToolCapRequest, state: JudgeState): Judged {
  // An unknown figure refuses for good: no raise can make it fit, and none is read as $0 (its words never say NaN).
  if (!isFigure(state.spentUsd)) throw new CapRefused(unknownSpend(state.capUsd), { forGood: true, spentUsd: null });
  if (!isFigure(state.heldUsd)) throw new CapRefused(unknownHeld(state.capUsd), { forGood: true, spentUsd: state.spentUsd });
  const known: Known = { ...state, spentUsd: state.spentUsd, heldUsd: state.heldUsd };
  return request.kind === "model" ? judgeModel(request, known) : judgeTool(request, known);
}

/** The rule's entry, called through this object by every path. */
export const capRule = { judge };

/** A main-model request's figures as the cap prices it, for what a run keeps back to answer: its least (an answer at the
 *  fewest output tokens the cap admits it at), its step-0 typical cost (its input and a WRAP_UP_STEP0_ANSWER_TOKENS answer,
 *  the wrap-up's own). Undefined when it cannot be priced. */
export function requestFigures(request: ModelCapRequest): { leastUsd: number; step0Usd: number } | undefined {
  const p = priced(request);
  if (!p) return undefined;
  return { leastUsd: p.cost(p.least), step0Usd: p.cost(Math.min(p.asked ?? 0, WRAP_UP_STEP0_ANSWER_TOKENS)) };
}

/** What the wrap-up reads: the cap, spend and holds as admission counts them, the run's own priced answers on the
 *  request's model, and whether it was told; and its host's ceiling, where it has one (capReachOf: what is left is
 *  counted against the higher of the two). `turn`: the cap and spend are a turn's (TurnFigure), and the words say so. */
export type NoteState = { capUsd: number | undefined; spentUsd: number | null; heldUsd: number; costs: readonly number[]; told: boolean; ceilingUsd?: number | undefined; turn?: true };

/** The wrap-up for `request`, the run's next main-model request measured before the note is placed: due under three times
 *  the typical cost (step 0: its input and a 4,096-token answer) or twice its least, not yet told, never for a side call,
 *  and never when the request fits what is left only without the note's bytes. */
export function noteFor(request: ModelCapRequest, state: NoteState): { words: string; leftUsd: number } | undefined {
  // A plan's request is never stopped by the cap, so the model on it has nothing to wrap up for.
  if (request.side || request.model.plan || state.told || state.capUsd === undefined || state.spentUsd === null) return undefined;
  const p = priced(request);
  if (!p) return undefined;
  const least = p.cost(p.least);
  const typical = typicalCost(state.costs, p.cost(Math.min(p.asked ?? 0, WRAP_UP_STEP0_ANSWER_TOKENS)));
  const due = wrapUpDue(capReachOf(state.capUsd, state.ceilingUsd)!, state.spentUsd, state.heldUsd, typical, least);
  if (!due) return undefined;
  const words = wrapUpWords(due.leftUsd, state.costs.length === 0, state.turn);
  const noted = priced({ ...request, inputTokens: (request.inputTokens ?? 0) + Buffer.byteLength(words, "utf8") });
  if (noted && noted.cost(noted.least) > due.leftUsd + FIT_TOLERANCE && least <= due.leftUsd + FIT_TOLERANCE) return undefined;
  return { words, leftUsd: due.leftUsd };
}
