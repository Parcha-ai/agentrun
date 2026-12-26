// A harness's request for a summary of its conversation, made to fit the model's window. Written for AgentRun.
//
// A harness sums its conversation up before the window is full, so the request for the summary fits. It does not when the
// window became smaller since (a gateway's settings, another model behind the same name) or the model wrote very long
// texts at once: the provider refuses the request, and the conversation can go on no more. The harnesses on the Responses
// API (Codex, OpenCode) ask again when the answer says so, and that request of their own is the second try: held, booked
// and stopped as any other. So nothing is ever sent twice from here.
//  - The first request goes out as the harness wrote it, unless even the lowest count of it is past the window.
//  - Refused for its length, its client is told to ask again (SummaryAnswers.again), and the next request for that summary
//    goes out as the first one was, shortened until the highest count of it fits.
//  - Refused again, or not to be shortened enough: SUMMARY_TOO_LONG, on which no client asks again.
// Only a request for a summary, and only a refusal for its length: every other request and answer passes as it is.
import { middleOut } from "../process/middle-out.js";
import { resultsEnd } from "../process/turn-budget.js";
import { RESULT_CHARS_PER_TOKEN } from "../process/tools.js";
import { DROPPED, isResult, isSaid, itemLeftOut } from "./fit.js";
import { responsesLocalInputTokens } from "./overhead.js";
import { eventReader, type ProviderPolicy, ProxyRefusal, type ProxyRequestContext } from "./proxy.js";

/** A turn's failed end when its conversation fits its model no more and could not be shortened enough for a summary. */
export const SUMMARY_TOO_LONG = "This conversation is too long for its model and could not be shortened enough. A new conversation works.";
/** What the person is told when a conversation was summed up from a shortened request. */
export const SUMMARY_SHORTENED = "Older long texts were shortened for the summary. The conversation itself is kept whole.";
/** What a long text keeps, in characters: first as much, then less when that is not enough. */
const KEEPS = [2_000, 400] as const;
/** The most of a refused request that is kept for the next, in characters of JSON. A longer one is not: the next is then
 *  shortened from what its client sends. */
export const SUMMARY_KEPT_MAX = 16 * 1024 * 1024;
/** How long it is kept at most, in ms: a client asks again within seconds. */
export const SUMMARY_KEPT_MS = 5 * 60_000;
/** The part of a count's figure that is certainly billed: the count's own margin, and the JSON around the texts, off. */
const LOW_SHARE = 0.7;
/** No text has more characters a token than this for long, where the model's tokens cannot be counted here. */
const LOW_CHARS_PER_TOKEN = 8;

type Item = Record<string, unknown>;
type Body = Record<string, unknown>;
const plain = (value: unknown): value is Item => typeof value === "object" && value !== null && !Array.isArray(value);
const sizeOf = (value: unknown): number => JSON.stringify(value).length;
const isCall = (item: unknown): item is Item => plain(item) && (item.type === "function_call" || item.type === "custom_tool_call");

/** `value` with each text in it through `change`. */
const inside = (value: unknown, change: (text: string) => string): unknown =>
  typeof value === "string" ? change(value) : Array.isArray(value) ? value.map((each) => inside(each, change)) : plain(value) ? Object.fromEntries(Object.entries(value).map(([key, each]) => [key, inside(each, change)])) : value;

/** `item` with each of its texts through `change`: a message's, a call's arguments (which stay JSON), a script, a result. */
function withTexts(item: Item, change: (text: string) => string): Item {
  const parts = (content: unknown): unknown => typeof content === "string" ? change(content) : Array.isArray(content) ? content.map((part) => (plain(part) && typeof part.text === "string" ? { ...part, text: change(part.text) } : part)) : content;
  if (item.type === "function_call_output" || item.type === "custom_tool_call_output") return { ...item, output: parts(item.output) };
  if (item.type === "custom_tool_call") return typeof item.input === "string" ? { ...item, input: change(item.input) } : item;
  if (item.type === "function_call") {
    try {
      return { ...item, arguments: JSON.stringify(inside(JSON.parse(String(item.arguments)), change)) };
    } catch {
      return item;
    }
  }
  return "content" in item ? { ...item, content: parts(item.content) } : item;
}

/**
 * The `input` of a request for a summary with long texts shortened until its JSON is within `most` characters, or
 * undefined when it cannot be. Earlier reasoning, images and files go (fit.ts). Then the middle of long texts, the oldest
 * first and only as many as it takes: the model's calls, its answers, the calls' results; then whole old calls with their
 * results, one line in the place of those that stood together; then the person's messages; and last what is new since the
 * model's last answer, an earlier summary (`isEarlier`), and the person's first and newest message. The last item, which
 * asks for the summary, the host's instructions and any text of 400 characters or fewer are never touched, and a call with
 * no result yet is never left out. `redact` cuts secrets before a text is shortened, since half of one is no longer found.
 */
export function shortenedInput(input: readonly unknown[], most: number, isEarlier: (item: unknown, at: number) => boolean, redact: (text: string) => string = (text) => text): unknown[] | undefined {
  const end = input.length - 1;
  const since = input.slice(0, end).findLastIndex(isSaid) + 1;
  const counts = { reasoning: 0, images: 0, files: 0 };
  const items = input.map((item, at) => (at < since ? itemLeftOut(item, counts) : item));
  let length = 2;
  for (const item of items) if (item !== DROPPED) length += sizeOf(item) + 1;
  if (length <= most) return items.filter((item) => item !== DROPPED);
  const all = [...items.keys()].filter((at) => at < end && plain(items[at]) && !/^(?:system|developer)$/.test(String((items[at] as Item).role)));
  const persons = all.filter((at) => (items[at] as Item).role === "user" && !isEarlier(input[at], at));
  const earlier = all.filter((at) => isEarlier(input[at], at));
  const edge = [...new Set([persons[0], persons.at(-1)])].filter((at) => at !== undefined);
  const old = all.filter((at) => at < since && !earlier.includes(at));
  const shorten = (group: readonly number[]): void => {
    for (const keep of KEEPS) {
      for (const at of group) {
        if (length <= most) return;
        const item = items[at];
        if (!plain(item)) continue;
        // From the item as it came, so what a line says was left out is counted once.
        const cut = withTexts(itemLeftOut(input[at], counts) as Item, (text) => (text.length <= keep ? text : middleOut(redact(text), keep)));
        const saved = sizeOf(item) - sizeOf(cut);
        if (saved <= 0) continue;
        length -= saved;
        items[at] = cut;
      }
    }
  };
  shorten(old.filter((at) => isCall(items[at])));
  shorten(old.filter((at) => (items[at] as Item).role === "assistant"));
  shorten(old.filter((at) => isResult(items[at])));
  // Many short calls: each goes with its result. The calls of one answer stand together, their results after them.
  const results = new Map<unknown, number>(all.flatMap((at) => (isResult(items[at]) ? [[(items[at] as Item).call_id, at] as const] : [])));
  /** The place of each line, with the calls and characters it stands for. */
  let line: { at: number; calls: number; characters: number } | undefined;
  const gone = new Set<number>();
  for (const at of old) {
    if (length <= most) break;
    if (gone.has(at)) continue;
    const item = items[at] as Item;
    const result = isCall(item) ? results.get(item.call_id) : undefined;
    if (result === undefined || result >= since) {
      line = undefined;
      continue;
    }
    const before = line ? sizeOf(items[line.at]) + 1 : 0;
    length -= before + sizeOf(item) + sizeOf(items[result]) + 2;
    line = { at: line?.at ?? at, calls: (line?.calls ?? 0) + 1, characters: (line?.characters ?? 0) + sizeOf(input[at]) + sizeOf(input[result]) };
    items[at] = items[result] = DROPPED;
    gone.add(at).add(result);
    const text = `[... ${line.calls.toLocaleString("en-US")} call${line.calls === 1 ? "" : "s"} with ${line.calls === 1 ? "its result" : "their results"} left out, ${line.characters.toLocaleString("en-US")} characters ...]`;
    items[line.at] = { type: "message", role: "user", content: [{ type: "input_text", text }] };
    length += sizeOf(items[line.at]) + 1;
  }
  shorten(persons.filter((at) => !edge.includes(at)));
  shorten(all.filter((at) => at >= since && !persons.includes(at)));
  shorten(earlier);
  shorten(edge);
  return length <= most ? items.filter((item) => item !== DROPPED) : undefined;
}

/** `kept`, the input of the refused request, with what its client's next one, `next`, holds beside it (a message sent in
 *  between), before the item that asks for the summary. A client may ask again with its oldest items dropped. */
export function withNewItems(kept: readonly unknown[], next: readonly unknown[]): unknown[] {
  const had = new Map<string, number>();
  const callIds = new Set<unknown>();
  for (const item of kept) {
    const text = JSON.stringify(item);
    had.set(text, (had.get(text) ?? 0) + 1);
    if (isCall(item) || isResult(item)) callIds.add(item.call_id);
  }
  const added = next.filter((item) => {
    const text = JSON.stringify(item);
    const left = had.get(text) ?? 0;
    if (left > 0) had.set(text, left - 1);
    return left === 0 && !((isCall(item) || isResult(item)) && callIds.has(item.call_id));
  });
  return [...kept.slice(0, -1), ...added, ...kept.slice(-1)];
}

/** The most tokens `body`'s input is, by the count a hold is made by, else by the characters a result is bound by. */
async function mostTokens(body: Body): Promise<{ tokens: number; counted: boolean }> {
  const counted = await responsesLocalInputTokens(body);
  return counted !== undefined ? { tokens: counted, counted: true } : { tokens: Math.ceil(sizeOf(body) / RESULT_CHARS_PER_TOKEN), counted: false };
}

/** The fewest tokens `body`'s input is, its encrypted reasoning and its images not counted. */
async function fewestTokens(body: Body): Promise<number> {
  const counts = { reasoning: 0, images: 0, files: 0 };
  const light = { ...body, input: (body.input as unknown[]).map((item) => itemLeftOut(item, counts)).filter((item) => item !== DROPPED) };
  const { tokens, counted } = await mostTokens(light);
  return counted ? tokens * LOW_SHARE : sizeOf(light) / LOW_CHARS_PER_TOKEN;
}

const LENGTH_CODES = new Set(["context_length_exceeded", "context_window_exceeded", "string_above_max_length"]);
const LENGTH_WORDS = /context (?:window|length)|(?:prompt|input) is too long|maximum (?:context|input|prompt) (?:length|tokens)/i;
/** Whether a provider's error (its JSON) refuses a request for its length, by its code or, with none that says so, by its
 *  words. Never a rate limit. */
export function refusedForLength(text: string): boolean {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return false;
  }
  if (!plain(json)) return false;
  const response = plain(json.response) ? json.response : undefined;
  const error = plain(response?.error) ? response.error : plain(json.error) ? json.error : json;
  const code = typeof error.code === "string" ? error.code : "";
  if (LENGTH_CODES.has(code)) return true;
  return !/rate_limit/.test(`${code} ${String(error.type)}`) && LENGTH_WORDS.test(String(error.message ?? ""));
}

/** The events a Responses stream opens with, before the model or an error. */
const OPENING = new Set(["response.created", "response.in_progress", "response.queued"]);
/** How long a stream's opening is read for a refusal, in ms: one for the length comes before the model reads anything. Its
 *  client has nothing of the answer until then. */
export const SUMMARY_OPENING_MS = 10_000;
/** `answer`, and what its provider said when that refuses its request for its length: by its status, or as the first event
 *  of a stream begun with a 200. A stream is read no further than that event, for `openingMs` at most, and passes whole. */
async function readRefusal(answer: Response, heard: () => void, openingMs: number): Promise<{ refused?: string; answer: Response }> {
  if (!answer.ok) {
    if (answer.status !== 400 && answer.status !== 413) return { answer };
    const text = await answer.text();
    const headers = new Headers(answer.headers);
    headers.delete("content-encoding");
    headers.delete("content-length");
    return { ...(refusedForLength(text) ? { refused: text } : {}), answer: new Response(text, { status: answer.status, headers }) };
  }
  if (!answer.body || !/^text\/event-stream\b/i.test(answer.headers.get("content-type") ?? "")) return { answer };
  const reader = answer.body.getReader();
  const events = eventReader(64 * 1024);
  const decoder = new TextDecoder();
  const read: Uint8Array[] = [];
  let said = "";
  /** The piece asked for last, when the time was up before it came or the stream broke off. */
  let coming: ReturnType<typeof reader.read> | undefined;
  let ended = false;
  let first: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => { timer = setTimeout(resolve, openingMs, undefined); });
  try {
    while (first === undefined && !ended) {
      coming = reader.read();
      // A stream that breaks off here breaks off for its reader below, after what came of it: it is booked by that.
      const piece = await Promise.race([coming, late]).catch(() => undefined);
      if (!piece) break;
      coming = undefined;
      if (piece.done) ended = true;
      else {
        heard();
        read.push(piece.value);
        const text = decoder.decode(piece.value, { stream: true });
        said += text;
        for (const event of events.push(text)) {
          const data = event.text === undefined ? "" : event.data.join("\n");
          if (event.text !== undefined && data.trim() === "") continue;
          const type = typeOf(data);
          if (OPENING.has(type)) continue;
          first ??= type === "error" || type === "response.failed" ? data : "";
        }
      }
    }
  } finally {
    clearTimeout(timer);
  }
  if (first && refusedForLength(first)) {
    await reader.cancel().catch(() => {});
    return { refused: said, answer };
  }
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = read.shift();
      if (next) return controller.enqueue(next);
      const asked = coming ?? (ended ? undefined : reader.read());
      coming = undefined;
      const piece = await asked;
      if (!piece || piece.done) controller.close();
      else controller.enqueue(piece.value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return { answer: new Response(body, { status: answer.status, headers: answer.headers }) };
}
function typeOf(data: string): string {
  try {
    const event: unknown = JSON.parse(data);
    return plain(event) ? String(event.type) : "";
  } catch {
    return "";
  }
}

/** What a harness's policy says of its requests for a summary. */
export interface SummaryFitOptions {
  /** The model's window, in tokens. */
  readonly window: number;
  /** Whether `body` asks for the summary the conversation goes on from. */
  isSummary(body: Body, context: ProxyRequestContext | undefined): boolean;
  /** The conversation a request belongs to, and its turn: a refused request is kept for its own turn alone. */
  of(body: Body, context: ProxyRequestContext | undefined): { conversation: string; turn: string };
  /** The items a request's input stands for, when its client writes the conversation as one text, and the input made of
   *  such items. Absent, or undefined: the input's own. */
  items?(input: readonly unknown[]): { items: unknown[]; input(items: readonly unknown[]): unknown[] } | undefined;
  /** The client drops its oldest items before it asks again: the refused request's input is kept for that one. */
  readonly drops?: boolean;
  /** Whether an input item is an earlier summary of the conversation. */
  isEarlier(item: unknown, at: number): boolean;
  /** The error, and headers, on which the client asks for the summary once more. */
  readonly again: { readonly error: Readonly<Record<string, unknown>>; readonly headers?: Readonly<Record<string, string>> };
  readonly redact?: (text: string) => string;
  /** SUMMARY_OPENING_MS, for a test. */
  readonly openingMs?: number;
  /** Told once the summary of a shortened request is being answered. */
  readonly shortened?: () => void;
}

/** One summary asked for again: the refused request's input, and when that request is booked. */
interface Again { readonly turn: string; readonly kept?: readonly unknown[]; readonly booked: Promise<void> }
/** A summary's request on its way: `last` when its client is not to ask again. */
interface Try { readonly conversation: string; readonly turn: string; readonly last: boolean; readonly input: readonly unknown[]; shortened?: true; booked?: () => void }

/** A policy's part in its harness's summaries: `fit` in its `apply`, and the rest as its own (ProviderPolicy). */
export interface SummaryFit extends Required<Pick<ProviderPolicy, "answered" | "settled">> {
  /** `body` as it goes out, given the body its client sent. */
  fit(body: Body, sent: Body, context: ProxyRequestContext | undefined): Promise<Body>;
}

export function summaryFit(options: SummaryFitOptions): SummaryFit {
  const waiting = new Map<string, Again>();
  const tries = new WeakMap<ProxyRequestContext, Try>();
  const limit = resultsEnd(options.window);

  const shorten = async (body: Body, asked: Try): Promise<Body> => {
    const view = options.items?.(body.input as unknown[]);
    let out = body;
    let most = Infinity;
    for (let round = 0; round < 5; round++) {
      const { tokens } = await mostTokens(out);
      if (tokens <= limit) {
        if (out !== body) asked.shortened = true;
        return out;
      }
      const around = sizeOf(out) - sizeOf(out.input);
      most = Math.min(most * 0.9, Math.floor(sizeOf(out) * (limit / tokens) * 0.98) - around);
      const items = most > 0 ? shortenedInput(view?.items ?? (body.input as unknown[]), most, options.isEarlier, options.redact) : undefined;
      if (!items) break;
      out = { ...body, input: view ? view.input(items) : items };
    }
    throw new ProxyRefusal(400, SUMMARY_TOO_LONG);
  };

  return {
    async fit(body, sent, context) {
      if (!context || context.host !== undefined || !Array.isArray(body.input) || body.input.length < 2) return body;
      const { conversation, turn } = options.of(sent, context);
      const again = waiting.get(conversation);
      if (!options.isSummary(sent, context) || again?.turn !== turn) waiting.delete(conversation);
      if (!options.isSummary(sent, context)) return body;
      if (again?.turn === turn) {
        // The refused request is booked, and its hold given back, before this one is held.
        await again.booked;
        const second: Try = { conversation, turn, last: true, input: [] };
        tries.set(context, second);
        return shorten({ ...body, input: again.kept ? withNewItems(again.kept, body.input) : body.input }, second);
      }
      const last = (await fewestTokens(body)) > options.window;
      const first: Try = { conversation, turn, last, input: body.input };
      tries.set(context, first);
      return last ? shorten(body, first) : body;
    },
    async answered(context, upstream, heard) {
      const asked = tries.get(context);
      if (!asked) return { answer: upstream };
      const { refused, answer } = await readRefusal(upstream, heard, options.openingMs ?? SUMMARY_OPENING_MS);
      if (refused === undefined) {
        if (asked.shortened && answer.ok) options.shortened?.();
        return { answer };
      }
      if (asked.last) {
        waiting.delete(asked.conversation);
        return { answer: refusal(answer, { message: SUMMARY_TOO_LONG, type: "agentrun_proxy" }), said: refused };
      }
      const again: Again = {
        turn: asked.turn,
        ...(options.drops && sizeOf(asked.input) <= SUMMARY_KEPT_MAX ? { kept: asked.input } : {}),
        booked: new Promise((resolve) => { asked.booked = resolve; }),
      };
      waiting.set(asked.conversation, again);
      setTimeout(() => { if (waiting.get(asked.conversation) === again) waiting.delete(asked.conversation); }, SUMMARY_KEPT_MS).unref();
      return { answer: refusal(answer, options.again.error, options.again.headers), said: refused };
    },
    settled(context) {
      tries.get(context)?.booked?.();
    },
  };
}

/** An answer at 400 in place of `answer`, which keeps the ids its provider gave it. */
function refusal(answer: Response, error: Readonly<Record<string, unknown>>, more: Readonly<Record<string, string>> = {}): Response {
  const headers = new Headers(answer.headers);
  for (const name of ["content-encoding", "content-length", "retry-after", "retry-after-ms", "x-should-retry"]) headers.delete(name);
  headers.set("content-type", "application/json");
  for (const [name, value] of Object.entries(more)) headers.set(name, value);
  return new Response(JSON.stringify({ error }), { status: 400, headers });
}
