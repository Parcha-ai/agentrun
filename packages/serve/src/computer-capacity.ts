// A computer's create its provider refused for capacity: the computer package's code `limit` on a create, which each
// provider maps from its vendor's own answer (Daytona's 400 "Total memory limit exceeded", a 402, 429 or 507, Agent37's
// no_capacity). The run is told in the server's words alone, including a known one-phone limit, and may be started again; the
// vendor's words (its body, which can link the operator's own dashboard) go to the server's log with the run's id. The
// run's end begins with its code, so a reader of the run's summary serves it as the error computer_unavailable,
// retryable (store-view.ts errorOfRow), as a lost sandbox's end is served (computer-lost.ts).
import { type ComputerError, DESCRIPTORS } from "@parcha/agentrun-computer";
import { COMPUTER_UNAVAILABLE_CODE } from "./computer-lost.js";
import { ServerCantDial } from "./computer-unoffered.js";
import { redactSecrets } from "./redact/secrets.js";
import { asOwnWords, DOWN_ANSWERED, DOWN_UNREACHED, NOT_READY, providerError } from "./workspace/provider-error-words.js";

/** The server's words for a provider at capacity: what the run's error and its Timeline say. */
export const CAPACITY_WORDS = "the computer provider is at capacity; try again shortly or choose another computer";

export const PHONE_IN_USE = "this plan has one phone and it is in use. Try again after it is released";

/** The run's error's `details.reason` for a create refused for capacity: what a client matches, not the words. */
export const CAPACITY_REASON = "capacity";

/** The server's words for a provider that kept refusing the computer's calls for its rate limit past their waits. */
export const RATE_LIMITED_WORDS = "the computer provider kept rate-limiting this server's calls; try again shortly";

/** The run's error's `details.reason` for a computer whose provider's rate limit refused its start past the waits
 *  (ComputerError.rateLimited): the provider's side, never the run's or its capacity; what a client matches, not the words. */
export const RATE_LIMITED_REASON = "rate_limited";

/** A computer's start its provider's rate limit refused past the waits, in the server's words; the vendor's were logged
 *  where it was thrown. Marked as serve's own words, as CapacityRefused is. */
export class RateLimited extends Error {
  override name = "RateLimited";
  constructor() {
    super(RATE_LIMITED_WORDS);
    asOwnWords(this);
  }
}

/** Whether a provider's failure is its rate limit past the waits (ComputerError.rateLimited, kept by providerError). */
export const isRateLimited = (error: unknown): boolean => typeof error === "object" && error !== null && (error as { rateLimited?: unknown }).rateLimited === true;

/** A create its provider refused for capacity, in the server's words; the vendor's were logged where it was thrown. Marked
 *  as serve's own words (provider-error-words.ts), so a site that says a provider's failure passes it as it is. */
export class CapacityRefused extends Error {
  override name = "CapacityRefused";
  constructor(readonly sessionLimit?: number) {
    super(CAPACITY_WORDS);
    asOwnWords(this);
  }

  words(kind: string): string {
    return kind === "phone" && this.sessionLimit === 1 ? PHONE_IN_USE : CAPACITY_WORDS;
  }
}

/** How a spec refusal's words begin, after the start's lead: what a reader of the run's end matches (specRefusedEnd). */
const SPEC_REFUSED_LEAD = "the run's computer settings were refused before ";

/** A create its provider refused for the spec itself, before any call to its vendor (ComputerError.spec): the
 *  provider's check's words, which are the computer package's own and name what to change, never a vendor's. The same
 *  spec is refused the same way on every try, so the words invite none. Marked as serve's own words, as CapacityRefused is. */
export class SpecRefused extends Error {
  override name = "SpecRefused";
  constructor(label: string, words: string) {
    super(`${SPEC_REFUSED_LEAD}${label} was called (${words.replace(/\.$/, "")}). Change the agent's computer settings: starting the run again gets the same answer.`);
    asOwnWords(this);
  }
}

/** Whether a start-refused end's message (startRefusedEndMessage) is a spec refusal's (SpecRefused). */
export const specRefusedMessage = (message: string): boolean => message.includes(`computer: ${SPEC_REFUSED_LEAD}`);

/** What a claim throws for a create `provider` refused for run `runId`: SpecRefused for a refusal of the spec itself
 *  (ComputerError.spec), once `log` has its words; RateLimited for code limit that is the vendor's
 *  rate limit (ComputerError.rateLimited), else CapacityRefused for code limit, once `log` has
 *  the vendor's words, cut of every secret shape and of `secrets` (the provider's keys, where the site holds them);
 *  ServerCantDial for a create refused since this server can't take its machines' dial (serverLacks), once `log` has its
 *  fix; else the provider's failure, marked as the provider's (providerError), for its site to say in serve's words. */
export function createRefusal(error: ComputerError, runId: string, provider: string, log: (line: string) => void, secrets: readonly string[] = []): Error {
  if (error.code === "refused" && error.serverLacks !== undefined) {
    log(`run ${runId}: ${provider}'s computer can't be offered on this server: ${error.message}`);
    return new ServerCantDial(error.message);
  }
  if (error.code === "refused" && error.spec === true) {
    log(`run ${runId}: ${provider} refused its computer's spec before any call to its vendor: ${redactSecrets(error.message, secrets, Number.POSITIVE_INFINITY)}`);
    return new SpecRefused(DESCRIPTORS.find((descriptor) => descriptor.id === provider)?.label ?? provider, error.message);
  }
  if (error.code !== "limit") return providerError(error);
  if (error.rateLimited === true) {
    log(`run ${runId}: ${provider} refused its computer's create for its rate limit: ${redactSecrets(error.message, secrets, Number.POSITIVE_INFINITY)}`);
    return new RateLimited();
  }
  log(`run ${runId}: ${provider} refused its computer's create for capacity: ${redactSecrets(error.message, secrets, Number.POSITIVE_INFINITY)}`);
  return new CapacityRefused(error.sessionLimit);
}

const CAPACITY_END = `${COMPUTER_UNAVAILABLE_CODE}: `;
const CAPACITY_TAILS = [CAPACITY_WORDS, PHONE_IN_USE].map((words) => `: ${words}.`);

/** The run's end once `label`'s `kind` computer could not be made for capacity. */
export const capacityEnd = (label: string, kind: string, refusal?: CapacityRefused): string => `${CAPACITY_END}${label} could not start a ${kind} computer: ${refusal?.words(kind) ?? CAPACITY_WORDS}.`;

/** The message of a run's end in capacityEnd's words: what follows its code; undefined for any other summary. */
export const capacityEndMessage = (summary: string | null | undefined): string | undefined =>
  typeof summary === "string" && summary.startsWith(CAPACITY_END) && CAPACITY_TAILS.some((tail) => summary.endsWith(tail)) ? summary.slice(CAPACITY_END.length) : undefined;

const RATE_LIMITED_TAIL = `: ${RATE_LIMITED_WORDS}.`;

/** The run's end once `label`'s `kind` computer could not be started for its provider's rate limit, past the waits. It
 *  begins with its code, as capacityEnd's does, so a reader of the run's summary serves it as computer_unavailable,
 *  retryable, `details.reason` rate_limited. */
export const rateLimitedEnd = (label: string, kind: string): string => `${CAPACITY_END}${label} could not start a ${kind} computer${RATE_LIMITED_TAIL}`;

/** The message of a run's end in rateLimitedEnd's words: what follows its code; undefined for any other summary. Read
 *  before startRefusedEndMessage, which would take it too. */
export const rateLimitedEndMessage = (summary: string | null | undefined): string | undefined =>
  typeof summary === "string" && summary.startsWith(CAPACITY_END) && summary.endsWith(RATE_LIMITED_TAIL) && summary.includes(" could not start a ") ? summary.slice(CAPACITY_END.length) : undefined;

/** A rate-limited end's `details` (the message rateLimitedEndMessage read): its reason, the provider by its id where the
 *  message's label is a built-in provider's (DESCRIPTORS), and 429, the status its provider kept answering: data a
 *  client reads, never the words. */
export const rateLimitedDetails = (message: string): { reason: string; provider?: string; status: number } => {
  const label = message.slice(0, message.indexOf(" could not start a "));
  const provider = DESCRIPTORS.find((descriptor) => descriptor.label === label)?.id;
  return { reason: RATE_LIMITED_REASON, ...(provider === undefined ? {} : { provider }), status: 429 };
};

/** The run's error's `details.reason` for a computer whose provider was not reached at its start, or whose computer was
 *  not ready in time, past its launch's tries (computer-for-claim.ts providerLaunch): what a client matches, not the words. */
export const UNREACHED_REASON = "unreached";

/** How an unreachedEnd ends: class down's sentence, not reached or answered with an error on its side, or class
 *  unready's, its computer made and not ready in time (provider-error-words.ts). */
const UNREACHED_TAILS = [DOWN_UNREACHED, DOWN_ANSWERED, NOT_READY];

/** The run's end once `label`'s `kind` computer could not be started because its provider was not reached (`words`:
 *  serve's sentence for a provider down, provider-error-words.ts). It begins with its code, as capacityEnd's does, so a
 *  reader of the run's summary serves it as computer_unavailable, retryable, never as the run's own failure or its cap. */
export const unreachedEnd = (label: string, kind: string, words: string): string => `${CAPACITY_END}${label} could not start a ${kind} computer: ${words}`;

/** The message of a run's end in unreachedEnd's words: what follows its code; undefined for any other summary. */
export const unreachedEndMessage = (summary: string | null | undefined): string | undefined =>
  typeof summary === "string" && summary.startsWith(CAPACITY_END) && UNREACHED_TAILS.some((tail) => summary.endsWith(tail)) && summary.includes(" could not start a ") ? summary.slice(CAPACITY_END.length) : undefined;

/** Why a computer was refused for its provider's moment, which passes by itself: a later try may be given one. */
export type PassingRefusal = typeof CAPACITY_REASON | typeof UNREACHED_REASON | typeof RATE_LIMITED_REASON;

/** The passing refusal a run's end in `summary` tells; undefined for any other: a key, a setting, a ban, a loss. */
export const passingRefusal = (summary: string | null | undefined): PassingRefusal | undefined =>
  capacityEndMessage(summary) !== undefined ? CAPACITY_REASON : unreachedEndMessage(summary) !== undefined ? UNREACHED_REASON : rateLimitedEndMessage(summary) !== undefined ? RATE_LIMITED_REASON : undefined;

/** The run's error's `details.reason` for a computer its provider would not start for any other reason than capacity or
 *  an unreached provider (a key refused, a setting it rejects, a workspace to pick): what a client matches, not the
 *  words. Not retryable: the same start fails the same way until its owner changes something. Only a phone that gave no
 *  picture and was ended is (startRefusedRetryable). */
export const START_REFUSED_REASON = "start_refused";

/** A new phone that gave no picture of its screen, as its start's failure says it. */
export const NO_SCREEN_WORDS = "the phone could not show its screen, so the run did not use it. Start again for another one";
/** The same of a phone whose vendor did not take its delete, so it may still be up: no word of starting again. */
export const NO_SCREEN_LEFT_WORDS = "the phone could not show its screen, so the run did not use it, and its provider has not ended it yet";

/** Whether the same start may do better another time: for a phone that gave no picture and was ended, and for no other. */
export const startRefusedRetryable = (message: string): boolean => message.endsWith(NO_SCREEN_WORDS);

/** A start-refused end's `details` (the message startRefusedEndMessage read): its reason, and `spec` where its provider
 *  refused the computer's spec itself before any call to its vendor (SpecRefused): data a client reads, never the words. */
export const startRefusedDetails = (message: string): { reason: string; spec?: true } => ({ reason: START_REFUSED_REASON, ...(specRefusedMessage(message) ? { spec: true as const } : {}) });

const START_LEAD = " could not start a ";

/** The run's end once `label`'s `kind` computer could not be started for any other reason (`words`: serve's own, or its
 *  sentence for the provider's class, provider-error-words.ts; the provider's words went to the server's log). It begins
 *  with its code, as capacityEnd's does, so a reader of the run's summary serves it as computer_unavailable with
 *  `details.reason` start_refused, never as the run's own failure. */
export const startRefusedEnd = (label: string, kind: string, words: string): string => `${CAPACITY_END}${label}${START_LEAD}${kind} computer: ${words}`;

/** The message of a run's end in startRefusedEnd's words: what follows its code; undefined for any other summary. Read
 *  after capacity's, unreached's, an unoffered computer's and a lost one's, which begin with the same code. */
export const startRefusedEndMessage = (summary: string | null | undefined): string | undefined => {
  if (typeof summary !== "string" || !summary.startsWith(CAPACITY_END)) return undefined;
  const message = summary.slice(CAPACITY_END.length);
  return message.indexOf(START_LEAD) > 0 ? message : undefined;
};

