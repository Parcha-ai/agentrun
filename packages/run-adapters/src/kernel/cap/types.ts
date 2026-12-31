// The kernel cap's requests and answers: one door (Cap.admit) for every paid step a run takes, a model request on any
// harness, a priced tool, a decision; the same rule and the same words for each. Not exported from the package until the
// cutover.
import type { InputRead } from "../../booking.js";
import type { Ended } from "../../booking.js";
import type { InputShape } from "../../host/overhead.js";
import type { CapMarks } from "./marks.js";

/** A model's rates, in USD per million tokens. No cache rates: the input rate. */
export interface PriceRates {
  readonly input: number;
  readonly output: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}
/** A tier of a model's price, as the catalog gives it (pi-ai's cost tiers): its rates for a request whose whole input
 *  (fresh, cached and written to the cache) is above `inputTokensAbove` tokens. */
export interface PriceTier extends PriceRates {
  readonly inputTokensAbove: number;
}
/** A model's list price, in USD per million tokens, as the catalog gives it: its base rates, and its tiers when the
 *  catalog has any (the catalog's own table, passed as given). */
export interface ModelPrice extends PriceRates {
  readonly tiers?: readonly PriceTier[];
}

/** A model as the cap prices it: its API (what its provider adds server-side, and whether its thinking takes a budget),
 *  its price (null: none known), and its output ceiling (null: none). `plan`: billed to a person's subscription plan (a
 *  ChatGPT plan's model), never by the token: a request on it costs the run no dollars, so the cap holds it at $0 and
 *  never limits its output, whatever its price says. */
export interface CapModel {
  readonly id: string;
  readonly api: string;
  readonly price: ModelPrice | null;
  readonly outputCeiling: number | null;
  readonly reasoning?: boolean;
  readonly plan?: boolean;
  /** `local`: a model on the host's own machine (serve's Ollama models), $0 with no provider quota behind it: a free model
   *  whose requests never count toward the run's free-model limit (free.ts limitedFree). */
  readonly local?: boolean;
  /** Who charges for a request on it: the provider whose invoice it lands on, whose allowance pays it first on a run with
   *  allowances (RunCapOptions.allowances). Absent: a model no provider bills the run for (a plan's, a local one, the faux
   *  model), or one whose vendor is not known: it draws the run's pool alone. */
  readonly chargedBy?: string;
  /** Maximum output booked when usage is missing. Admission still holds the full
   *  request and any reduction for spend still marks the answer as cap-limited. */
  readonly baseCeiling?: number;
}

/** A model request about to be sent, from any harness (pi in process, a CLI's through the model proxy). */
export interface ModelCapRequest {
  readonly kind: "model";
  /** The request's own id: it holds and settles under it, so requests in flight together never share a hold. */
  readonly id: string;
  readonly model: CapModel;
  /** Its input bound: one token per UTF-8 byte of what is sent. Undefined: not measured. */
  readonly inputTokens: number | undefined;
  /** Its bounds by itself, where an earlier answer may have set `inputTokens` or `outputTokensLeast` lower: priced only
   *  for a refusal's `freshNeedsUsd`, never admitted or held at. Absent: not known. */
  readonly alone?: import("../../types.js").RequestAlone;
  /** Of its input bound, the tokens its provider is expected to read from its cache (the model proxy's `cachedAfter`: the
   *  session's last billed request on its model, which it carries whole, within CACHE_WARM_MS): priced at the cache-read
   *  rate (price.ts pricingOf). Set only on a run that prices "expected" (BeforeRequestOptions.capPricing). Absent: its
   *  whole input priced uncached, the worst case. */
  readonly cachedInputTokens?: number;
  /** The host's dollars one of its provider's dollars counts at against the cap (serve's `limits.rates`, the port's
   *  rateOf): its price and every figure priced from it (its hold, least and uncut figure) are multiplied by it. Set only
   *  on a run with rates. Absent: its provider's dollars, as ever. */
  readonly rate?: number;
  /** What its provider adds server-side, by what it carries (tools, images). */
  readonly shape?: InputShape;
  /** What its hosted tools read into its input that its body does not hold (a native search's allowance). */
  readonly extraInputTokens?: number;
  /** The most its hosted tools may charge beside its tokens. */
  readonly feeUsd?: number;
  /** The output it asks for. Undefined: its model's ceiling. */
  readonly outputAsked?: number;
  /** The least output it may be limited to and still answer (the proxy's policy says). Absent: 1,024 for the answer, and
   *  its thinking's least. */
  readonly outputTokensLeast?: number;
  /** Its thinking budget, on an API whose thinking takes one beside the answer's output. */
  readonly thinkingBudget?: number;
  /** A side call (a title, a summary), never its turn's own. */
  readonly side?: boolean;
  /** It carries the cap's wrap-up note (Cap.note) in its body, its bytes in `inputTokens`: told once it is answered. */
  readonly noted?: boolean;
}

/** A workflow decision about to be judged, held as main holds it (serve decision-cap.ts holdOf): its model at its
 *  catalog's price (`outputCeiling`: the catalog's most completion tokens), "unreadable" when the catalog could not be
 *  read for one. Its output is its model's most (no answer can take more); its input its
 *  state and questions' bytes plus DECISION_IMAGE_TOKENS an image; its fees the catalog's per request and per image. With
 *  no cap it is not priced at all. */
export interface DecisionCapRequest {
  readonly kind: "decision";
  readonly id: string;
  readonly model: CapModel | "unreadable";
  /** The UTF-8 bytes of its state and questions as JSON, one token a byte. */
  readonly inputTokens: number;
  /** How many images it sends. */
  readonly images?: number;
  /** The catalog's price per request and per image, in USD. */
  readonly requestUsd?: number;
  readonly imageUsd?: number;
}

/** A priced tool call about to be made: held at its quote, or its allowance, until it is charged. */
export interface ToolCapRequest {
  readonly kind: "tool";
  readonly id: string;
  readonly name: string;
  readonly holdUsd: number;
  /** Why it is held at that: "its quote", "the allowance". */
  readonly basis: string;
  /** The least it may be sent at (a scrape asking fewer pages), and why: with it, a call `holdUsd` does not fit is held
   *  at what the cap has left, when that holds the least, and its sender asks no more than that buys. */
  readonly least?: { readonly usd: number; readonly basis: string };
}

export type CapRequest = ModelCapRequest | ToolCapRequest | DecisionCapRequest;

/** A step the cap let go: what it is held at until it settles (a model request's worst case at the output it may be sent
 *  with: its whole input bound uncached), and for a model request the output it is limited to and what it counts at if
 *  stopped having streamed that many tokens. */
export interface Admission {
  readonly id: string;
  readonly heldUsd: number;
  /** A paid call the cap held below its price (ToolCapRequest.least: what it had left): that hold, the most its sender
   *  may send for. Absent when it was held at its price, and on a run with no cap (which holds nothing). */
  readonly fitUsd?: number;
  readonly outputTokensMax?: number;
  readonly thinkingBudget?: number;
  stoppedUsd(streamedTokens: number, input?: InputRead, seenOnly?: boolean, cachedInput?: number): number;
}

/** What a run's turn may cost beside its cap: `usd`, counted over what the run spends past `fromUsd`, its spend at the
 *  message that gave the figure. */
export interface TurnFigure {
  readonly usd: number;
  readonly fromUsd: number;
}

/** A refusal for room's figures, beside its words: what the run had spent (never a hold), what its steps in flight held,
 *  the least the step needs, and the least cap that sends it, in the same units as admission even when the words are converted. */
export interface RefusalFigures {
  readonly spentUsd: number;
  /** `spentUsd` counts a request booked at the most it can have cost: the words say "at most". */
  readonly spentAtMost?: true;
  readonly heldUsd?: number;
  readonly needsUsd: number;
  /** What the same step needs by itself, its input uncached (ModelCapRequest.alone): never below `needsUsd`. Absent: not known, or no model request's least. */
  readonly freshNeedsUsd?: number;
  /** The same request at step zero, so a host with a journal can apply its own priced history. */
  readonly freshStep0Usd?: number;
  /** Room at the request's standalone minimum to avoid a wrap-up note and pass the first tool call's wrap-up gate. */
  readonly workNeedsUsd?: number;
  readonly leastCapUsd: number;
  /** A paid call's refusal: the call (its name, hold and basis), so a pause that lands after the refusal can say it again
   *  with the run's spend as it is then (paidRefusal). */
  readonly step?: { readonly name: string; readonly holdUsd: number; readonly basis: string };
  /** A refusal under a run's allowances (allowanceRefusal): what the step could draw, which its words say in place of
   *  the cap's alone. */
  readonly allowance?: AllowanceRoom;
  /** A refusal under a ceiling of a request the cap or the key would cut (or refuse at its least), for the least cap
   *  that sends it whole: the raise a park offers is at least that cap, so the host that takes it is not parked again. */
  readonly wholeAsk?: true;
  /** On a run whose turn has a figure (TurnFigure), which of the two limits the step met. "turn": every figure here is
   *  the turn's (its own spend, and `leastCapUsd` the least figure whose own turn sends the step), and `turnUsd` is the
   *  figure it met. */
  readonly limit?: "turn" | "run";
  readonly turnUsd?: number;
}

/** What a step may draw on a run with allowances: what is left of the allowance of the provider its charge names (null:
 *  that provider has none, or its charge names none), then what is left of the run's pool (the cap less every
 *  allowance, less every charge that drew it: one past its own allowance, or one with none). Its room is the two
 *  together; another provider's allowance is never in it. */
export interface AllowanceRoom {
  readonly provider: string | null;
  readonly allowanceLeftUsd: number | null;
  readonly poolLeftUsd: number;
}

/** How a step ended, for settle: a model request's as booking.ts reads it; a paid call's charge (null: it did not say). */
export type Settled = Ended | { end: "charged"; usd: number | null; receiptKey?: string };

export interface CapOptions {
  /** The run's cap, read before every paid check, so a raise holds from the next one. Undefined: no cap. */
  capUsd(): number | undefined;
  /** Its host's ceiling (`ceiling_usd`), read with the cap: the wrap-up counts what is left against the higher of the two
   *  (capReachOf). Undefined: the cap alone. */
  ceilingUsd?(): number | undefined;
  /** What the run has spent when the cap opens (null: unknown). openCap reads it from `marks`. */
  spentUsd?: number | null;
  now?: () => number;
  /** Where each step's start and end marks go (the journal binds it); none: the cap keeps no marks. */
  marks?: CapMarks;
  /** How long settle waits for a step's end mark before it fails loudly. Default 10 s. */
  endMarkWaitMs?: number;
}

export interface Cap {
  admit(request: CapRequest): Promise<Admission>;
  /** Books a step that ended, its hold let go: a model request by how it ended, a paid call at its charge (its hold when
   *  it said none). Answers its figure. */
  settle(id: string, ended: Settled): Promise<number | null>;
  /** Replace one unknown tool charge. Returns undefined for a stale or already priced receipt. */
  amend(id: string, receiptKey: string, usd: number): Promise<number | undefined>;
  /** A request's least admission: its input and least output at its price, the figure admit refuses it below. */
  leastUsd(request: ModelCapRequest): number;
  spentUsd(): number | null;
  heldUsd(): number;
  /** The wrap-up note for `request`, the run's next main-model request measured before the note is placed, when it is
   *  due and not yet told; none for a side call, or when the request fits what is left only without the note's bytes. */
  note(request: ModelCapRequest): { words: string; leftUsd: number } | undefined;
  /** The run's own priced answers on `model`, the wrap-up's typical cost's costs. */
  ownCosts(model: string): number[];
}
