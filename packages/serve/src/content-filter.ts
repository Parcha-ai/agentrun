// A provider's content filter stopping a run's answer, read the same way on every harness from the words the run ended
// with (its row's summary): on pi, the words pi-ai gives that stop on each API (its stop reason is only "error", so its
// fixed words are what is read); on claude-agent, codex and opencode, the adapters' CONTENT_FILTERED, which the harness
// halts the turn with once its model proxy reads the provider's stop (a refusal, an answer incomplete for
// content_filter, a safety policy's refusal), named after its harness. A provider's refusal on its safety policies
// (PROVIDER_REFUSAL_CODES, the kernel's one list) reads the same on pi, where pi-ai ends the run in `<code>: <the
// provider's words>`. A run so ended fails `moderated` (the contract's own run error code) in words a person can act on;
// the Timeline's error row keeps the harness's words for the stop. A refusal whose provider gave its own explanation and
// no code (pi on the Messages API) has no fixed words: its turn ends in CONTENT_FILTERED, read from pi's refusal stop
// (runner/adapter-loop.ts piRefused), and reads so here.
import { CONTENT_FILTERED, PROVIDER_REFUSAL_CODES } from "@parcha/agentrun-kernel";

/** The run error code (agentrun-v2's RunErrorCode). */
export const MODERATED = "moderated";

/** The run's error for it: what stopped the answer and what a person can do. */
export const CONTENT_FILTER_WORDS = "The model provider stopped this answer (its content filter). Rephrase the request, or try another model.";

/** pi-ai's words for a provider's content-filter stop: the Responses API's answer incomplete for content_filter, Chat
 *  Completions' finish_reason, and the Messages API's refusal when the provider gave no explanation. */
const PI_AI_FILTERED = new Set(["Response incomplete: content_filter", "Provider finish_reason: content_filter", "The model refused to complete the request"]);

/** pi-ai's words for a Responses stream that ended `response.failed`: the error's code, then its message. */
const PI_AI_FAILED = /^([a-z][a-z0-9_]*): /;

/** Whether a run's end says the provider's content filter stopped its answer. A CLI harness's names its harness first
 *  (`<harness>: <the turn's error>`); pi's refusal on a safety policy starts with its code (PI_AI_FAILED). */
export function contentFiltered(message: string): boolean {
  if (PI_AI_FILTERED.has(message) || message === CONTENT_FILTERED) return true;
  const code = PI_AI_FAILED.exec(message)?.[1];
  if (code !== undefined && PROVIDER_REFUSAL_CODES.includes(code)) return true;
  const named = /^[a-z][a-z0-9-]*: ([\s\S]*)$/.exec(message);
  return named !== null && named[1] === CONTENT_FILTERED;
}
