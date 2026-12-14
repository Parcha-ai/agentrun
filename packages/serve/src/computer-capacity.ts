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
import { asOwnWords, DOWN_ANSWERED, DOWN_UNREACHED, providerError } from "./workspace/provider-error-words.js";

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

/** What a claim throws for a create `provider` refused for run `runId`: RateLimited for code limit that is the vendor's
 *  rate limit (ComputerError.rateLimited), else CapacityRefused for code limit, once `log` has
 *  the vendor's words, cut of every secret shape and of `secrets` (the provider's keys, where the site holds them);
 *  ServerCantDial for a create refused since this server can't take its machines' dial (serverLacks), once `log` has its
 *  fix; else the provider's failure, marked as the provider's (providerError), for its site to say in serve's words. */
export function createRefusal(error: ComputerError, runId: string, provider: string, log: (line: string) => void, secrets: readonly string[] = []): Error {
  if (error.code === "refused" && error.serverLacks !== undefined) {
    log(`run ${runId}: ${provider}'s computer can't be offered on this server: ${error.message}`);
    return new ServerCantDial(error.message);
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

/** The run's error's `details.reason` for a computer whose provider was not reached at its start, past its launch's
 *  tries (computer-for-claim.ts providerLaunch): what a client matches, not the words. */
export const UNREACHED_REASON = "unreached";

/** How an unreachedEnd ends: class down's sentence, not reached or answered with an error on its side (provider-error-words.ts). */
const UNREACHED_TAILS = [DOWN_UNREACHED, DOWN_ANSWERED];

/** The run's end once `label`'s `kind` computer could not be started because its provider was not reached (`words`:
 *  serve's sentence for a provider down, provider-error-words.ts). It begins with its code, as capacityEnd's does, so a
 *  reader of the run's summary serves it as computer_unavailable, retryable, never as the run's own failure or its cap. */
export const unreachedEnd = (label: string, kind: string, words: string): string => `${CAPACITY_END}${label} could not start a ${kind} computer: ${words}`;

/** The message of a run's end in unreachedEnd's words: what follows its code; undefined for any other summary. */
export const unreachedEndMessage = (summary: string | null | undefined): string | undefined =>
  typeof summary === "string" && summary.startsWith(CAPACITY_END) && UNREACHED_TAILS.some((tail) => summary.endsWith(tail)) && summary.includes(" could not start a ") ? summary.slice(CAPACITY_END.length) : undefined;

/** The run's error's `details.reason` for a computer its provider would not start for any other reason than capacity or
 *  an unreached provider (a key refused, a setting it rejects, a workspace to pick): what a client matches, not the
 *  words. Not retryable: the same start fails the same way until its owner changes something. */
export const START_REFUSED_REASON = "start_refused";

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

/** A start-refused end as a server before startRefusedEnd's code wrote it, kept on its run's row: the same sentence with no
 *  `computer_unavailable: ` before it (`<label> could not start a <kind> computer: <words>`, the label a built-in
 *  provider's, DESCRIPTORS). Read only to serve a stored run's error (run-failure.ts errorOfRow), never by a runner
 *  deciding a claim (computerStartRefused), which reads its own ends, all with the code. */
const UNCODED_START_REFUSED = /^could not start a [a-z]+(?: [a-z]+)? computer: \S/;
export const uncodedStartRefusedMessage = (summary: string | null | undefined): string | undefined => {
  if (typeof summary !== "string" || summary.startsWith(CAPACITY_END)) return undefined;
  const provider = DESCRIPTORS.find((descriptor) => summary.startsWith(`${descriptor.label} could not start a `));
  return provider && UNCODED_START_REFUSED.test(summary.slice(provider.label.length + 1)) ? summary : undefined;
};
