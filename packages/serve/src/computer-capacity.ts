// A computer's create its provider refused for capacity: the computer package's code `limit` on a create, which each
// provider maps from its vendor's own answer (Daytona's 400 "Total memory limit exceeded", a 402, 429 or 507, Agent37's
// no_capacity). The run is told in the server's words alone, the same for every provider, and may be started again; the
// vendor's words (its body, which can link the operator's own dashboard) go to the server's log with the run's id. The
// run's end begins with its code, so a reader of the run's summary serves it as the error computer_unavailable,
// retryable (store-view.ts errorOfRow), as a lost sandbox's end is served (computer-lost.ts).
import type { ComputerError, Refusal } from "@parcha/agentrun-computer";
import { COMPUTER_UNAVAILABLE_CODE } from "./computer-lost.js";
import { redactSecrets } from "./learn/secrets.js";
import { asOwnWords, ownWords, providerError } from "./workspace/provider-error-words.js";

/** The server's words for a provider at capacity: what the run's error and its Timeline say. */
export const CAPACITY_WORDS = "the computer provider is at capacity; try again shortly or choose another computer";

/** The run's error's `details.reason` for a create refused for capacity: what a client matches, not the words. */
export const CAPACITY_REASON = "capacity";

/** A create its provider refused for capacity, in the server's words; the vendor's were logged where it was thrown. Marked
 *  as serve's own words (provider-error-words.ts), so a site that says a provider's failure passes it as it is. */
export class CapacityRefused extends Error {
  override name = "CapacityRefused";
  constructor() {
    super(CAPACITY_WORDS);
    asOwnWords(this);
  }
}

/** What a claim throws for a create `provider` refused for run `runId`: CapacityRefused for code limit, once `log` has
 *  the vendor's words, cut of every secret shape and of `secrets` (the provider's keys, where the site holds them); a
 *  create refused for what the provider's check() refuses of the same spec (`checked`: a computer this spec can't be, as
 *  an Archil mount under network none where nothing holds the machine to Archil alone) in serve's own words
 *  (specRefusedWords), since starting the run again gives the same answer; else the provider's failure, marked as the
 *  provider's (providerError), for its site to say in serve's words. */
export function createRefusal(error: ComputerError, runId: string, provider: string, log: (line: string) => void, secrets: readonly string[] = [], checked: readonly Refusal[] = []): Error {
  if (error.code === "refused" && checked.length > 0) return ownWords(specRefusedWords(checked, secrets));
  if (error.code !== "limit") return providerError(error);
  log(`run ${runId}: ${provider} refused its computer's create for capacity: ${redactSecrets(error.message, secrets, Number.POSITIVE_INFINITY)}`);
  return new CapacityRefused();
}

/** A computer its provider's check() refuses (`checked`: each field and why, the adapter's words, made of the spec and
 *  never of the vendor's answer), said as a choice to change: starting again makes the same refusal. Cut of every secret
 *  shape and of `secrets`. */
export const specRefusedWords = (checked: readonly Refusal[], secrets: readonly string[] = []): string =>
  `its provider won't make a computer of this run's spec (${redactSecrets(checked.map(({ field, message }) => `${field}: ${message}`).join("; "), secrets, Number.POSITIVE_INFINITY)}). Starting the run again gives the same answer: change this agent's computer in Settings → Computers`;

const CAPACITY_END = `${COMPUTER_UNAVAILABLE_CODE}: `;
const CAPACITY_TAIL = `: ${CAPACITY_WORDS}.`;

/** The run's end once `label`'s `kind` computer could not be made for capacity. */
export const capacityEnd = (label: string, kind: string): string => `${CAPACITY_END}${label} could not start a ${kind} computer${CAPACITY_TAIL}`;

/** The message of a run's end in capacityEnd's words: what follows its code; undefined for any other summary. */
export const capacityEndMessage = (summary: string | null | undefined): string | undefined =>
  typeof summary === "string" && summary.startsWith(CAPACITY_END) && summary.endsWith(CAPACITY_TAIL) ? summary.slice(CAPACITY_END.length) : undefined;
