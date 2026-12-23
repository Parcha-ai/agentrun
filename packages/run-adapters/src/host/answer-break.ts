// An answer that broke off long after it began. A provider, or a gateway or load balancer before it, can end a long
// answer part way: the connection drops, or the stream closes with no final event. Its client reads that as worth asking
// again, and an answer that takes as long as the last one breaks at the same point, paid each time. So past
// ANSWER_BREAK_MS the model proxy ends the turn in words of its own and the answer is not asked for again; a break before
// it goes to the client as it came.

/** How long after its request left for the provider an answer that breaks off is not asked for again: 9.5 minutes, just
 *  under the 10 minutes a gateway commonly gives one answer. */
export const ANSWER_BREAK_MS = 570_000;
/** The code of the proxy's answer to a request whose answer broke off past ANSWER_BREAK_MS. */
export const MODEL_ANSWER_BROKEN = "model_answer_broken";
/** The words of that answer, `ms` how long the request was open. They name no cause, and none of the words a client takes
 *  as worth asking again (a status, "timeout", "terminated"). */
export const answerBrokenWords = (ms: number): string =>
  `The model's answer broke off after ${Math.round(ms / 60_000)} minutes, before it was finished. It was not asked for again. Ask for a shorter answer or split the task.`;
/** How an answer broke off: its connection `dropped`, or its stream `closed` with no final event. */
export type AnswerBreak = "dropped" | "closed";

/** Given by the model proxy to a host's route (ModelProxyOptions.fetch) on the request's init as `providerAnswer`: a
 *  translation writes a stream of its own, so the proxy reads of its provider only what the route says. */
export interface ProviderAnswer {
  /** A request left for the provider. A route that asks more than once for one answer says it each time: the last counts. */
  sent(): void;
  /** The provider's answer began, then broke off without its final event. Said before the route's own stream says that it
   *  failed (an `error` or a `response.failed` event), which the proxy may answer in its own words in place of the route's. */
  broke(how: AnswerBreak): void;
}

/** The most kept of a line to read what event it is. */
const LINE_KEPT = 16 * 1024;
const FINAL_TYPES = new Set(["message_stop", "error", "response.completed", "response.incomplete", "response.failed", "response.cancelled"]);
/** What a line that may be final says somewhere: no other line is parsed. */
const MAYBE_FINAL = /message_stop|response\.(?:completed|incomplete|failed|cancelled)|error|finish_?reason|blockreason/i;
const KNOWN = /"type"\s*:\s*"(?:message_start|response\.created)"|"choices"\s*:\s*\[|"candidates"\s*:\s*\[/;
/** The type of an event too long to parse, when it stands before the event's first nested value. */
const LEADING_TYPE = /^data:\s*\{[^{}[\]]*?"type"\s*:\s*"([^"]+)"/;
type Fields = Record<string, unknown>;
const fieldsOf = (value: unknown): Fields | undefined => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : undefined);
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** Whether one event ends its answer, read by its fields: Messages' and Responses' final events, a Chat Completions
 *  choice's finish reason, a Gemini candidate's (or its blocked prompt), or the provider's own error. */
function isFinal(event: Fields): boolean {
  if (typeof event.type === "string" && FINAL_TYPES.has(event.type)) return true;
  if (event.type === undefined && fieldsOf(event.error)) return true;
  if (listOf(event.choices).some((choice) => typeof fieldsOf(choice)?.finish_reason === "string")) return true;
  return listOf(event.candidates).some((candidate) => typeof fieldsOf(candidate)?.finishReason === "string") || typeof fieldsOf(event.promptFeedback)?.blockReason === "string";
}

/** Reads an event stream as it comes for its final event. `known`: that it is a stream whose final event is known here,
 *  so one that closes without it is broken. `final()`: whether the final event came. */
export function answerEndReader(): { push(text: string): void; final(): boolean; known(): boolean } {
  let line = "";
  /** That the line is longer than what is kept of it. */
  let long = false;
  let final = false;
  let known = false;
  const read = (): void => {
    // An error event is one by its name too: a host's route sends a failure in words, not JSON.
    if (/^event:\s*error\s*$/.test(line)) final = true;
    if (!line.startsWith("data:")) return;
    if (!known && KNOWN.test(line)) known = true;
    if (final || !MAYBE_FINAL.test(line)) return;
    if (long) {
      final = FINAL_TYPES.has(LEADING_TYPE.exec(line)?.[1] ?? "");
      return;
    }
    try {
      const event = fieldsOf(JSON.parse(line.slice("data:".length)));
      if (event && isFinal(event)) final = true;
    } catch {
      // Not an event of JSON, or one cut part way: no final event.
    }
  };
  return {
    push(text) {
      const parts = text.split(/\r\n|\r|\n/);
      for (let at = 0; at < parts.length; at++) {
        const part = parts[at]!;
        if (line.length + part.length > LINE_KEPT) long = true;
        if (line.length < LINE_KEPT) line += part.slice(0, LINE_KEPT - line.length);
        if (at === parts.length - 1) break;
        read();
        line = "";
        long = false;
      }
    },
    // A last line with no line end is read too, when it is whole.
    final: () => {
      if (!final && !long && line) read();
      return final;
    },
    known: () => known,
  };
}

/** `send` as it is, each answer it gets followed for a break: `broke()` says how the last one broke off, once it began and
 *  ended without its final event (undefined for one that ended whole, was let go, or never began). `sent` is told of each
 *  request as it leaves. */
export function watchedAnswers(send: typeof fetch, sent: () => void): { fetch: typeof fetch; broke: () => AnswerBreak | undefined } {
  type Answer = { ended?: AnswerBreak; began: boolean; reader: ReturnType<typeof answerEndReader> };
  let last: Answer | undefined;
  const watched = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    last = undefined;
    sent();
    const response = await send(input, init);
    if (!response.ok || !response.body || !/^text\/event-stream\b/i.test(response.headers.get("content-type") ?? "")) return response;
    const answer: Answer = { began: false, reader: answerEndReader() };
    last = answer;
    const decoder = new TextDecoder();
    const from = response.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await from.read();
          if (done) {
            answer.ended = "closed";
            controller.close();
            return;
          }
          answer.began = true;
          answer.reader.push(decoder.decode(value, { stream: true }));
          controller.enqueue(value);
        } catch (error) {
          answer.ended = "dropped";
          controller.error(error);
        }
      },
      cancel: (reason) => from.cancel(reason),
    }, { highWaterMark: 0 });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  }) as typeof fetch;
  return {
    fetch: watched,
    broke: () => (last?.ended === undefined || !last.began || last.reader.final() || (last.ended === "closed" && !last.reader.known()) ? undefined : last.ended),
  };
}
