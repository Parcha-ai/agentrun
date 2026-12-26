// How often and how long an agent may ask one step of its turn again, and what the person is told of it. Written for
// AgentRun.
//
// An agent asks a failed step again on a schedule of its own, over and over, the turn waiting. Every answer that began
// is paid. So the session's model proxy counts, one rule for each agent it serves, by step and never by how a try
// failed: once STEP_TRIES_MOST tries of a step may have been paid with no whole answer, or it has failed for
// STEP_FAILING_MS, its next try is refused unsent, at a status the agent ends its turn on. Only a next try is refused:
// an answer that is arriving is never cut, and a provider that sends nothing at all is ended by the proxy's own bound
// (MODEL_STALL_MS), which is one request.
//
// A step is told by its input, which each try repeats: an answered step starts from nothing, and so does each new message,
// with STEP_TRIES_MOST tries of its own. An answer that ended with nothing to go on with (no words and no call, or no
// call that could be run) is no answer: the next step, whatever its input, goes on from its count. The
// count is kept in the turn's journal (StepTold.tries), so a turn another process goes on with keeps it (begin), and
// neither a summary of the conversation nor what a message says changes it. A row's first try is counted once it ended:
// one under way as its process is lost, or handed on, is asked again uncounted. A host that ends a turn lost three times
// in a row so bounds a row at two of those and STEP_TRIES_MOST, seven tries, but for the times it hands the turn on
// itself (a deploy), each one try more. A summary the agent asks for before a try is a request of its own, at most two
// a try.
import { createHash } from "node:crypto";
import { gatewayKeyRefusalOf, providerErrorOf } from "@parcha/agentrun-kernel/host";

/** How long nothing may come of a failing step before its next try is refused, from when it was last heard before its first
 *  failure. The time in which a later try was sending is not counted. */
export const STEP_FAILING_MS = 4 * 60_000;
/** The most tries of one step that may have been paid with no whole answer, before its next one is refused. */
export const STEP_TRIES_MOST = 5;
/** How long a step may go with nothing heard of its answer before the person is told, once a step. */
export const STEP_WAITING_MS = 60_000;

/** The code a turn fails with when its model did not answer a step whole, before the words. */
export const STEP_FAILED_CODE = "MODEL_NOT_ANSWERING";
/** True wherever the words are read: a host may end the run with the turn, so nothing here says a message goes on. */
const LATER = "Try again in a few minutes";
/** The words a turn ends in when a step of it kept failing. */
export const STEP_FAILED = `the model service is not answering: this step was tried again and kept failing. ${LATER}`;
/** The words a turn ends in when the one answer to its step broke off, or held nothing, and its agent did not ask again. */
export const STEP_BROKE_ONCE = `the model's answer broke off before its end. ${LATER}`;
/** The same after more than one. */
export const STEP_BROKE_OFF = `the model's answer broke off before its end, and asking again did not mend it. ${LATER}`;
/** The code and the words of a turn whose last answer was cut at the model's output limit: the service did answer. */
export const STEP_LIMIT_CODE = "MODEL_OUTPUT_LIMIT";
export const STEP_LIMIT = "the model's answer reached its output limit before its end. Try again, or ask for a shorter answer";
/** The words a turn ends in when the provider turned its last try away for asking too often. */
export const STEP_TURNED_AWAY = `the model service is turning requests away for now. ${LATER}`;
/** What the person is told when nothing was heard of a step for STEP_WAITING_MS. */
export const STEP_WAITING = "The model has not answered for a minute. It is still being asked: wait, or stop the turn.";
/** What the person is told when a step is asked again after part of its answer was shown. */
export const STEP_AGAIN = "The model's answer broke off here. It is asked again, and its new answer starts over below.";
/** The words a turn ends in when the provider refused its last try at `status`, a status no retry mends. */
export const stepRefused = (status: number): string => `the model service refused this request (status ${status}). Asking again as it is will not help`;

const NOT_ANSWERING = new RegExp(`^(?:[^:\\n]{1,40}: )?(?:${STEP_FAILED_CODE}: |the model sent nothing for \\d+ s, so the request was stopped)`);
/** Whether a turn's error says its model's service did not answer (AdapterFacts.modelNotAnswering). */
export const saysNotAnswering = (error: string): boolean => NOT_ANSWERING.test(error);

/** Whether an error answer of `status`, its error of `errorType`, may be mended by asking again: a refusal that is final
 *  (a key, a model, a request typed invalid) is no failing service. */
export const mayAskAgain = (status: number, errorType?: string): boolean =>
  [408, 409, 429].includes(status) || status >= 500 || (status === 400 && errorType !== "invalid_request_error");

/** A connection that was never made: nothing was sent, so nothing was paid. */
const NEVER_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);
const neverSent = (error: unknown): boolean => {
  const { code, cause } = (error ?? {}) as { code?: unknown; cause?: { code?: unknown } };
  return NEVER_SENT.has(String(code ?? cause?.code ?? ""));
};

/** What a turn ends in when its model's calls kept arriving so that none could be run (StepApi.unread). */
export const STEP_CALLS_UNREAD = "The model kept sending an incomplete tool call. None of these calls was run. Try again in a few minutes.";

/** The words a step's next try is refused in, unsent, each with the turn's code: they end the agent's turn alone, never the run. */
export const STEP_ENDS: ReadonlyMap<string, string> = new Map([[STEP_FAILED, STEP_FAILED_CODE], [STEP_CALLS_UNREAD, STEP_FAILED_CODE], [STEP_LIMIT, STEP_LIMIT_CODE]]);

/** The characters kept of a piece's end, so an end cut across two pieces is read. */
const CARRY = 64;
/** The most characters of a 200 that may be a refusal (StepApi.refusal). */
const REFUSAL_MOST = 16 * 1024;

/** What of an agent's API the count reads. */
export interface StepApi {
  /** Whether a request is a step of the turn, never a summary or a side call. */
  isStep(body: Record<string, unknown>): boolean;
  /** What a step's tries repeat. */
  inputOf(body: Record<string, unknown>): unknown;
  /** An event that ends an answer whole, by its `event:` line or its data's type: text inside an event has its quotes
   *  escaped and its line ends written out, so it never reads as one. */
  readonly ends: RegExp;
  /** Whether a 200's body, read to its end, is the provider's refusal and none of an answer: nothing was paid for it. */
  refusal?(body: string): boolean;
  /** Reads the answer to `body`, for an agent that asks on after one that gives it nothing: told each event, it says
   *  whether the answer so far is one to go on with, and tells `limit` of one cut at its output limit. Without it every
   *  answer that ended is, but for its unread calls. */
  reads?(body: Record<string, unknown>, limit: () => void): (event: string) => boolean;
}

/** The tries that may have been paid in a row with no answer to go on with; `unread`: the last was an answer whose calls
 *  could not be run; `limit`: it was cut at its output limit. */
export interface StepTries {
  readonly tries: number;
  readonly unread?: true;
  readonly limit?: true;
}

/** What the session is told of the turn's steps (AcpProxySession.step). */
export interface StepTold {
  /** A step is asked: a new one, or the last one `again`, whose new answer takes the place of what it said so far. */
  asked(again: boolean): void;
  /** Nothing was heard of the step for a minute. */
  waiting(words: string): void;
  /** The count changed: kept with the turn, for a process that goes on with it (begin). */
  tries?(count: StepTries): void;
}

/** What one session's proxy counts of the step its agent is asking. */
export interface FailingStep {
  /** A turn begins: a new message's from nothing, one a lost process left open at the count kept of it. */
  begin(kept?: StepTries): void;
  /** The answer that is arriving holds a tool call: `whole`, or one that cannot be run as it came. */
  call(whole: boolean): void;
  /** Before a request is sent: the words its try is refused in, unsent, or undefined. */
  refused(body: Record<string, unknown>): string | undefined;
  /** The proxy's fetch, each step's end counted; every answer goes on as it came. */
  fetch(base?: typeof fetch): typeof fetch;
  /** The words of a turn its agent calls complete, whose last answer ended with nothing to go on with (StepApi.reads) or
   *  never came whole; undefined otherwise. */
  nothing(): string | undefined;
  /** Why the last try of the step gave no whole answer, in our words; undefined when it did, or when a try ended for
   *  another reason (the run's cap, a stop). */
  failed(): string | undefined;
  close(): void;
}

export interface FailingStepOptions {
  api: StepApi;
  told?: StepTold;
  failingMs?: number;
  waitingMs?: number;
  now?: () => number;
  /** The host's log: why the provider refused a step, in its own words, which the person is never shown. */
  log?: (message: string, fields: Record<string, unknown>) => void;
}

/** The most of a refusal's words the log keeps. */
const SAID_MOST = 300;

export function failingStep(options: FailingStepOptions): FailingStep {
  const { api, told } = options;
  const failingMs = options.failingMs ?? STEP_FAILING_MS;
  const waitingMs = options.waitingMs ?? STEP_WAITING_MS;
  const now = options.now ?? Date.now;
  let step: string | undefined;
  /** When the step was last heard before its first failure, moved on by what each later try took to send. */
  let since: number | undefined;
  let paid = 0;
  /** The tries paid up to the last answer that ended; undefined while none has since the last try was sent. */
  let ended: number | undefined;
  /** The calls of the last answer: any whole one, any that could not be run. */
  let calls = { whole: false, unread: false };
  /** The last answer gave nothing so far (StepApi.reads). */
  let empty = false;
  /** It was cut at its output limit. */
  let cut = false;
  /** What the next step begins at. */
  let next: StepTries = { tries: 0 };
  let unread = false;
  /** The last try of the row was cut at its output limit. */
  let limit = false;
  let noted: StepTries = { tries: 0 };
  let why: string | undefined;
  let waiting: NodeJS.Timeout | undefined;
  let waited = false;
  const quiet = () => {
    clearTimeout(waiting);
    waiting = undefined;
  };
  const listen = () => {
    quiet();
    if (waited || !told) return;
    waiting = setTimeout(() => {
      waited = true;
      told.waiting(STEP_WAITING);
    }, waitingMs);
    waiting.unref();
  };
  const clear = () => {
    since = undefined;
    paid = 0;
  };
  const note = (count: StepTries) => {
    if (count.tries === noted.tries && count.limit === noted.limit) return;
    noted = count;
    told?.tries?.(count);
  };
  const of = (tries: number): StepTries => ({ tries, ...(unread && { unread }), ...(limit && { limit }) });
  const tally = () => {
    if (ended === undefined) return;
    next = calls.unread && !calls.whole ? { tries: ended + 1, unread: true } : { tries: empty ? ended + 1 : 0, ...(empty && cut && { limit: true }) };
    note(next);
  };
  /** One try of the step of now, its end told once: an answer read on after its step is over tells nothing. */
  const trying = () => {
    const mine = step;
    let heard = now();
    let first: number | undefined;
    let over = false;
    ended = undefined;
    calls = { whole: false, unread: false };
    empty = false;
    cut = false;
    next = { tries: 0 };
    // In a row already, it is counted as it is sent: a process lost while it is under way has paid it too.
    if (paid > 0) note(of(paid + 1));
    const once = (then: () => void) => {
      if (over) return;
      over = true;
      if (step === mine) then();
    };
    const fail = (words: string | undefined) => {
      since = since === undefined ? heard : since + (heard - (first ?? heard));
      why = words;
      limit = false;
    };
    return {
      reads: (useful: boolean) => {
        if (step !== mine || empty === !useful) return;
        empty = !useful;
        tally();
      },
      limit: () => {
        if (step !== mine || cut) return;
        cut = true;
        tally();
      },
      heard: () => {
        heard = now();
        first ??= heard;
        if (!over && step === mine) listen();
      },
      whole: () => once(() => ((ended = paid), tally(), clear(), quiet(), (why = undefined))),
      /** It may have been paid. */
      paid: (words: string | undefined) => once(() => (fail(words), paid++, note(of(paid)))),
      unpaid: (words: string | undefined) => once(() => (fail(words), note(of(paid)))),
      /** An answer that no retry mends: no failing service. */
      final: (words: string | undefined) => once(() => (quiet(), (why = words))),
    };
  };
  const named = (words: string) => `${STEP_ENDS.get(words) ?? STEP_FAILED_CODE}: ${words}`;
  /** Why a step is not over whose `tries`th paid answer broke off or held nothing. */
  const broken = (tries: number) => named(tries > 1 ? STEP_BROKE_OFF : STEP_BROKE_ONCE);
  /** `body`'s pieces as they come, its end counted. One its client left was paid as one that broke off is. */
  const counted = (body: ReadableStream<Uint8Array>, tell: ReturnType<typeof trying>, reads: ((event: string) => boolean) | undefined): ReadableStream<Uint8Array> => {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let carry = "";
    let said = "";
    let event = "";
    /** `piece`'s whole events read; what is left of it, once the answer is over. */
    const read = (piece: string, over = false) => {
      if (!reads) return;
      const events = (event + piece).split(/\r?\n\r?\n/);
      event = over ? "" : events.pop()!;
      for (const each of events) if (each.trim()) tell.reads(reads(each));
    };
    if (reads) tell.reads(false);
    // One its agent left itself (Grok, an answer that says one thing over and over) broke off for the person too.
    const broke = () => tell.paid(broken(paid + 1));
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            read("", true);
            if (said.length <= REFUSAL_MOST && api.refusal?.(said)) tell.unpaid(named(STEP_FAILED));
            else broke();
            return controller.close();
          }
          const piece = decoder.decode(value, { stream: true });
          if (api.refusal && said.length <= REFUSAL_MOST) said += piece;
          read(piece);
          const text = carry + piece;
          if (api.ends.test(text)) tell.whole();
          else tell.heard();
          carry = text.slice(-CARRY);
          controller.enqueue(value);
        } catch (error) {
          broke();
          controller.error(error);
        }
      },
      cancel(reason) {
        broke();
        return reader.cancel(reason);
      },
    }, { highWaterMark: 0 });
  };
  return {
    begin(kept = { tries: 0 }) {
      step = undefined;
      ended = undefined;
      clear();
      next = kept;
      noted = kept;
      why = undefined;
    },
    call(whole) {
      calls[whole ? "whole" : "unread"] = true;
      tally();
    },
    refused(body) {
      if (!api.isStep(body)) return undefined;
      const asked = createHash("sha256").update(JSON.stringify(api.inputOf(body) ?? null)).digest("hex");
      const again = asked === step;
      if (!again) {
        step = asked;
        clear();
        waited = false;
      }
      if (!again || ended !== undefined) {
        paid = next.tries;
        unread = next.unread === true;
        limit = next.limit === true;
        ended = undefined;
      }
      why = undefined;
      if (paid >= STEP_TRIES_MOST || (since !== undefined && now() - since >= failingMs)) {
        quiet();
        const words = unread ? STEP_CALLS_UNREAD : limit ? STEP_LIMIT : STEP_FAILED;
        why = named(words);
        return words;
      }
      told?.asked(again);
      if (!again || waiting === undefined) listen();
      return undefined;
    },
    fetch: (base = fetch) => async (input, init) => {
      const body = parsed(init?.body);
      if (!body || !api.isStep(body)) return base(input, init);
      const tell = trying();
      let response: Response;
      try {
        response = await base(input, init);
      } catch (error) {
        if (init?.signal?.aborted) tell.paid(undefined);
        else if (neverSent(error)) tell.unpaid(named(STEP_FAILED));
        else tell.paid(named(STEP_FAILED));
        throw error;
      }
      if (response.ok) {
        if (!response.body) {
          tell.paid(broken(paid + 1));
          return response;
        }
        return new Response(counted(response.body, tell, api.reads?.(body, tell.limit)), { status: response.status, statusText: response.statusText, headers: response.headers });
      }
      const text = await response.text();
      if (gatewayKeyRefusalOf(response.status, text) !== undefined) tell.final(undefined);
      else if (mayAskAgain(response.status, providerErrorOf(text).type)) tell.unpaid(named(response.status === 429 ? STEP_TURNED_AWAY : STEP_FAILED));
      else {
        options.log?.("the provider refused a step", { status: response.status, said: providerErrorOf(text).words.slice(0, SAID_MOST) });
        tell.final(stepRefused(response.status));
      }
      const headers = new Headers(response.headers);
      headers.delete("content-encoding");
      headers.delete("content-length");
      return new Response(text, { status: response.status, statusText: response.statusText, headers });
    },
    nothing: () => (ended === undefined ? why : empty ? (cut ? named(STEP_LIMIT) : broken(ended + 1)) : undefined),
    failed: () => why,
    close: quiet,
  };
}

function parsed(body: unknown): Record<string, unknown> | undefined {
  if (typeof body !== "string") return undefined;
  try {
    const read: unknown = JSON.parse(body);
    return typeof read === "object" && read !== null ? (read as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
