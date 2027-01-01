import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { sessionRequestOutcome } from "../port-models.js";

/** The members of Models that send a request to a model, each with its options (and their abort signal) third. */
const SENDS = new Set<PropertyKey>(["stream", "streamSimple", "streamDeferred", "complete", "completeSimple", "fetchDeferred"]);
/** Of those, the ones that answer with an event stream rather than a message. */
const STREAMS = new Set<PropertyKey>(["stream", "streamSimple", "streamDeferred"]);

/** The words an unsent request's message carries. pi never writes them: the request ends only once its task is aborted. */
const UNSENT = "the run's loop was stopped: this request was not sent, and the run's next claim makes it";

/** `models`, whose requests are not sent while `unsent()` says so when one is made (read at each request): such a request
 *  waits for its own abort (its options' signal, the pi task's, aborted when the turn is aborted or the Harness closes)
 *  and then ends aborted, nothing sent. pi reads an answer that comes after its task's abort as no answer at all: it
 *  writes nothing of it, and the task stays where it was for the next Harness to run. A request with no signal ends
 *  aborted at once. A request under way when `unsent()` begins to say so keeps an answer that ends well. One that ends in an
 *  error from then on, its client's own retries over, waits for its abort in the same way: the next Harness makes it again.
 *  The cap's refusal is the run's own answer and is passed on. Every other member is `models`'s own. */
export function unsentWhile(models: Models, unsent: () => boolean): Models {
  return new Proxy(models, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if (typeof value !== "function") return value;
      if (!SENDS.has(key)) return value.bind(target);
      return (model: Model<string>, context: unknown, options?: { signal?: AbortSignal }) => {
        /** The answer a request ends with: its own, or for one the next Harness makes again, an aborted one at its abort. */
        const endOf = (message: AssistantMessage): AssistantMessage | Promise<AssistantMessage> =>
          message.stopReason === "error" && unsent() && sessionRequestOutcome(message).kind !== "refused" ? abortedOf(model, options?.signal) : message;
        const stream = createAssistantMessageEventStream();
        const end = (message: AssistantMessage, reason: "error" | "aborted"): void => {
          stream.push({ type: "error", reason, error: message });
          stream.end(message);
        };
        if (!unsent()) {
          const sent = (value as (...args: unknown[]) => unknown).call(target, model, context, options);
          if (!STREAMS.has(key)) return (sent as Promise<AssistantMessage>).then(endOf);
          const own = sent as AssistantMessageEventStream;
          void (async () => {
            for await (const event of own) if (event.type !== "error") stream.push(event);
            // Its result, not its last event: what the session's proxy said of it is read there (sessionRequestOutcome).
            return await own.result();
          })()
            .catch((error: unknown) => endedOf(model, "error", error instanceof Error ? error.message : String(error)))
            .then(endOf)
            .then((ended) => (ended.stopReason === "error" || ended.stopReason === "aborted" ? end(ended, ended.stopReason) : stream.end(ended)));
          return stream;
        }
        const ended = abortedOf(model, options?.signal);
        if (!STREAMS.has(key)) return ended;
        void ended.then((message) => end(message, "aborted"));
        return stream;
      };
    },
  });
}

/** A message of a request on `model` that ended with no answer, in `words`. */
const endedOf = (model: Model<string>, stopReason: "error" | "aborted", words: string): AssistantMessage => ({
  role: "assistant",
  content: [],
  api: model.api,
  provider: model.provider,
  model: model.id,
  stopReason,
  timestamp: Date.now(),
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  errorMessage: words,
}) as AssistantMessage;

/** The aborted message of an unsent request on `model`, once `signal` aborts. */
function abortedOf(model: Model<string>, signal: AbortSignal | undefined): Promise<AssistantMessage> {
  const message = (): AssistantMessage => endedOf(model, "aborted", UNSENT);
  if (!signal || signal.aborted) return Promise.resolve(message());
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(message()), { once: true }));
}
