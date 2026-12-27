// What a failed Archil write said, in full, and whether it is worth another try.
//
// - archilAnswer: the failure as one log line, every layer of it. That covers the SDK's ArchilS3Error (its status, S3
//   code, request id and raw body) or this module family's own S3CallError (the same, and its Retry-After), and for a
//   call that got no answer the cause chain undici gives (TypeError "fetch failed" <- SocketError UND_ERR_SOCKET "other
//   side closed", an HTTP/2 stream's ERR_HTTP2_STREAM_ERROR...); and how long the call ran, its SDK retries included
//   (archil-disk.ts marks it). A body is cut to ANSWER_BODY_MAX characters: Archil answers an error with an XML
//   document, never the bytes written. The SDK keeps no response headers on its errors, so its calls have no
//   Retry-After to read.
// - noAnswerCode: a call Archil never answered, and the network code under it, for words that say so.
// - answeredStatus: the HTTP status of a call Archil did answer, for words that carry it.
// - archilSaid: a failed Archil call in serve's words, saying which of the two it was: no answer (noAnswerWords), or an
//   answer that was an error, with its status (answeredWords).
// - archilAgain: whether a write is worth another try. That is a call that got no answer (no HTTP status; a network code
//   on it or its cause, or undici's "fetch failed"), or a 429 or 5xx after the SDK's own short retries. A 4xx is never
//   tried again: Archil refused that write and would again.
// - markPassing / archilPassing: a disk failure in serve's words that may pass on its own (archilAgain's, but a 501, which
//   no wait mends: the file API does not do that call), so a request that met it answers 503, never 500 (agents.ts).
// - againAfter / writeAgain: the pause before try n (backoff from baseMs, doubling, at most capMs, its lower half drawn
//   at random when the backoff has a jitter), and a write made again on those pauses until it lands, fails otherwise, or
//   the next try would start past its deadline.
// - firstWriteAgain: a claim's first writes to its run's folder, made again while the disk's failure may pass.
// - gaveUpWords: a write tried again until its deadline and still failing, said naming the file and how many tries it
//   had, never "Try again in a minute" (it was, for as long as its caller allows).
import { setTimeout as sleep } from "node:timers/promises";
import { isWorkspaceError, WorkspaceError } from "./workspace.js";
import { type ProviderAt, type ProviderSaid, providerErrorWords } from "./provider-error-words.js";
import { ArchilDiskMissing, ReadBroke } from "./archil-disk.js";
import { redactSecrets } from "../redact/secrets.js";

/** The most characters of an error body archilAnswer keeps. */
export const ANSWER_BODY_MAX = 300;
/** Node's and undici's codes for a call that got no answer: a socket's (ECONNRESET, EPIPE...), undici's, an HTTP/2
 *  stream's or session's. */
const NETWORK_CODE = /^(?:E[A-Z]+|UND_ERR_[A-Z_]+|ERR_HTTP2_[A-Z_]+)$/;
const field = (value: unknown, name: string): unknown => (value !== null && typeof value === "object" ? (value as Record<string, unknown>)[name] : undefined);
/** `text` on one line, cut of `secrets` and every secret shape FIRST, then shortened to `max`: shortening first could cut
 *  a key across the boundary and leave most of it where redaction no longer matches it. */
const oneLine = (text: string, max: number, secrets: readonly string[] = []): string => {
  const flat = redactSecrets(text, secrets, Number.POSITIVE_INFINITY).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

/** `error` and each cause under it, at most five deep: a WorkspaceError's first. */
function* layers(error: unknown): Generator<unknown> {
  let at: unknown = error;
  for (let depth = 0; depth < 5 && at !== null && at !== undefined; depth++, at = field(at, "cause")) yield at;
}

/** One layer of a failure, said: its name and message, then what else it carries (status, code, request id, body). */
function layerWords(layer: unknown, secrets: readonly string[] = []): string {
  if (typeof layer !== "object" || layer === null) return oneLine(String(layer), 300, secrets);
  const name = typeof field(layer, "name") === "string" ? (field(layer, "name") as string) : "Error";
  const message = typeof field(layer, "message") === "string" ? oneLine(field(layer, "message") as string, 300, secrets) : "";
  const parts = [`${name}${message ? `: ${message}` : ""}`];
  const status = field(layer, "status") ?? field(layer, "statusCode");
  if (typeof status === "number") parts.push(`status ${status}`);
  const code = field(layer, "code");
  if (typeof code === "string" || typeof code === "number") parts.push(`code ${code}`);
  const requestId = field(layer, "requestId");
  if (typeof requestId === "string" && requestId) parts.push(`request id ${oneLine(requestId, 120, secrets)}`);
  const retryAfter = field(layer, "retryAfterMs");
  if (typeof retryAfter === "number") parts.push(`retry-after ${retryAfter} ms`);
  const body = field(layer, "raw") ?? field(layer, "body");
  if (typeof body === "string" && body.trim()) parts.push(`body ${oneLine(body, ANSWER_BODY_MAX, secrets)}`);
  const ms = field(layer, "archilMs");
  if (typeof ms === "number") parts.push(`after ${ms} ms`);
  return parts.join(" | ");
}

/** A failed Archil call as one line: every layer of it, a WorkspaceError's own words left out (they are serve's, and
 *  the caller says them). Each part is cut of `secrets` (the account key) before it is shortened. */
export function archilAnswer(error: unknown, secrets: readonly string[] = []): string {
  const said = [...layers(error)].filter((layer) => !isWorkspaceError(layer)).map((layer) => layerWords(layer, secrets));
  return said.length ? said.join(" <- ") : layerWords(error, secrets);
}

/** The HTTP status Archil answered a call with: the first one in the error or a cause under it. Undefined for a call it
 *  never answered. */
export function answeredStatus(error: unknown): number | undefined {
  for (const layer of layers(error)) {
    if (isWorkspaceError(layer)) continue;
    const status = field(layer, "status") ?? field(layer, "statusCode");
    if (typeof status === "number") return status;
  }
  return undefined;
}

/** For a call Archil never answered (no HTTP status anywhere in it; a network code, or undici's "fetch failed"): the
 *  deepest network code under it, or "no code" when there is none. Undefined for a call Archil answered, or a failure
 *  that is not the network's. */
export function noAnswerCode(error: unknown): string | undefined {
  let network = false;
  let deepest: string | undefined;
  for (const layer of layers(error)) {
    if (isWorkspaceError(layer)) continue;
    if (layer instanceof ArchilDiskMissing) return undefined;
    const status = field(layer, "status") ?? field(layer, "statusCode");
    if (typeof status === "number") return undefined;
    const code = field(layer, "code");
    if (typeof code === "string" && NETWORK_CODE.test(code)) {
      network = true;
      deepest = code;
    }
    if (field(layer, "message") === "fetch failed") network = true;
  }
  return network ? (deepest ?? "no code") : undefined;
}

/** Whether a failed Archil write is worth another try: no answer, a 429 or a 5xx. The first layer with an HTTP status
 *  decides; a disk not there never is. */
export function archilAgain(error: unknown): boolean {
  if (isWorkspaceError(error) && error.code !== "UNAVAILABLE") return false;
  for (const layer of layers(error)) {
    if (isWorkspaceError(layer)) continue;
    if (layer instanceof ArchilDiskMissing) return false;
    const status = field(layer, "status") ?? field(layer, "statusCode");
    if (typeof status === "number") return status === 429 || (status >= 500 && status <= 599);
    const code = field(layer, "code");
    if (typeof code === "string" && NETWORK_CODE.test(code)) return true;
    if (field(layer, "message") === "fetch failed") return true;
  }
  return false;
}

/** The WorkspaceErrors made of an Archil failure that may pass on its own (markPassing). */
const passing = new WeakSet<WorkspaceError>();

/** `why`, the WorkspaceError archil.ts made of Archil's `error`, marked when the same call may succeed later: Archil
 *  throttled it (a 429, a 503 SlowDown), failed (any other 5xx but 501, a call its file API does not do) or never
 *  answered, a call this server gave up on at its time (archil-disk.ts's TimeoutError, which has no code) among them. A WorkspaceError another site makes of it (an append that may have landed) carries no mark. */
export function markPassing(why: WorkspaceError, error: unknown): WorkspaceError {
  const timedOut = [...layers(error)].some((layer) => field(layer, "name") === "TimeoutError");
  if ((timedOut || archilAgain(error)) && answeredStatus(error) !== 501) passing.add(why);
  return why;
}

/** Whether `error` is a disk failure that may pass on its own (markPassing): its request may be sent again. */
export const archilPassing = (error: unknown): error is WorkspaceError => error instanceof WorkspaceError && passing.has(error);

/** The pauses between tries: from `baseMs`, doubling, at most `capMs`. With `jitter` (a draw in [0, 1): Math.random),
 *  each pause is half its step and a random part of the other half, so writers that failed together do not come back
 *  together, and each pause is still at least the one before it until the cap. */
export type Backoff = { readonly baseMs: number; readonly capMs: number; readonly jitter?: () => number };

/** How long to wait before try `tries + 1` after `error` failed try `tries`, or undefined when it is not tried again: the
 *  backoff's pause, or longer where Archil's answer had a Retry-After (only a call of this module family's own keeps
 *  one: the SDK's errors keep no headers, and a call with no answer has none). */
export function againAfter(error: unknown, tries: number, { baseMs, capMs, jitter }: Backoff): number | undefined {
  if (!archilAgain(error)) return undefined;
  const step = Math.min(capMs, baseMs * 2 ** Math.max(0, tries - 1));
  const pause = jitter === undefined ? step : Math.round(step / 2 + (step / 2) * Math.min(1, Math.max(0, jitter())));
  const asked = [...layers(error)].map((layer) => field(layer, "retryAfterMs")).find((ms): ms is number => typeof ms === "number");
  return asked === undefined ? pause : Math.max(pause, asked);
}

/** `write`, made again on againAfter's pauses while it fails as archilAgain says, until it lands or fails otherwise.
 *  No try starts at or after `deadlineAt`: the failure that would have waited past it is thrown then. */
export async function writeAgain<T>(write: () => Promise<T>, { deadlineAt, ...backoff }: Backoff & { readonly deadlineAt: number }): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await write();
    } catch (error) {
      const wait = againAfter(error, tries, backoff);
      if (wait === undefined || Date.now() + wait >= deadlineAt) throw error;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

/** How a claim's first writes are tried again: the pauses, how long in all, and `signal`, which ends the wait (the claim let
 *  go, or a person's stop). `claim`: the claim's own signal, aborted once its runner holds it no more. A person's stop is
 *  not in it: that run's process still starts, takes the stop and ends the run. */
export type FirstWrite = Partial<Backoff> & { readonly budgetMs?: number; readonly signal?: AbortSignal; readonly claim?: AbortSignal };
/** A claim's first writes (its run's folder, its message) while the disk is out: how long they are tried, and the pauses
 *  between tries. */
export const FIRST_WRITE: Backoff & { readonly budgetMs: number } = { baseMs: 1_000, capMs: 8_000, jitter: Math.random, budgetMs: 30_000 };

/** `write`, a claim's first write to its run's folder and safe to make twice, made again while the disk's failure may
 *  pass (archilPassing), so a disk out for a few seconds does not end the run. Only a failure a Workspace marked is tried
 *  again: a full local disk has a network-like code too (ENOSPC) and no wait mends it. One still failing at the budget's
 *  end, or when `signal` lets the claim go, is thrown saying that the run's storage was unavailable, for how long, and
 *  what Archil did last. With `claim` aborted before the first try, nothing is written, and the error says that the
 *  claim was let go before this write. */
export async function firstWriteAgain<T>(write: () => Promise<T>, options: FirstWrite = {}): Promise<T> {
  const { signal, claim, budgetMs, ...backoff } = { ...FIRST_WRITE, ...options };
  if (claim?.aborted) {
    const words = "the run's claim was let go before this write, so nothing was written";
    throw new WorkspaceError("UNAVAILABLE", words, { cause: claim.reason, words });
  }
  const began = Date.now();
  for (let tries = 1; ; tries++) {
    try {
      return await write();
    } catch (error) {
      const wait = archilPassing(error) ? againAfter(error, tries, backoff) : undefined;
      if (wait === undefined) throw error;
      const past = (ms: number) => Date.now() + ms >= began + budgetMs;
      const over = past(wait);
      if (!over) await sleep(wait, undefined, signal ? { signal } : {}).catch(() => undefined);
      // Read again after the pause: a busy process wakes late, and a try never starts past the budget.
      if (over || past(0) || signal?.aborted) throw storageUnavailable(error as WorkspaceError, tries, Date.now() - began);
    }
  }
}

/** `error`, a passing disk failure of each of `tries` over `ms`, in words that say whose fault it was. */
function storageUnavailable(error: WorkspaceError, tries: number, ms: number): WorkspaceError {
  const silent = noAnswerCode(error);
  const status = answeredStatus(error);
  const last = silent !== undefined ? noAnswerWords(silent) : status !== undefined ? answeredWords(status) : error.message;
  const words = `the storage that holds the run's files was unavailable (${tries} ${tries === 1 ? "try" : "tries"} in ${Math.round(ms / 1_000)} s). ${last}`;
  return markPassing(new WorkspaceError("UNAVAILABLE", words, { ...(error.path === undefined ? {} : { path: error.path }), cause: error, words }), error);
}

/** What a call Archil never answered says: the connection failed before any reply, `code` naming how (undici's or the
 *  socket's: UND_ERR_SOCKET, ECONNRESET, UND_ERR_CONNECT_TIMEOUT...). `again`: whether to say to try again (gaveUpWords
 *  does not: the write was). */
export const noAnswerWords = (code: string, again = true): string => `Archil didn't answer: the connection failed before any reply (${code}).${again ? " Try again in a minute." : ""}`;

/** What an answer Archil gave as an error says: its HTTP status, and for a 5xx to try again (unless `again` is false). */
export const answeredWords = (status: number, again = true): string => `Archil answered with an error (HTTP ${status}).${again && status >= 500 ? " Try again in a minute." : ""} The server log has its answer.`;

/** A write of file `path` that failed with `error` on each of its `tries`, over `ms`, and was not tried again because the
 *  next try would have started past its deadline: the file named, the tries counted, and what Archil did on the last,
 *  with no "Try again in a minute". */
export function gaveUpWords(path: string, error: unknown, tries: number, ms: number): string {
  const silent = noAnswerCode(error);
  const status = answeredStatus(error);
  const why = silent !== undefined ? noAnswerWords(silent, false) : status !== undefined ? answeredWords(status, false) : String((error as Error)?.message ?? error);
  const took = ms >= 1_000 ? `${Math.round(ms / 1_000)} s` : `${Math.max(0, Math.round(ms))} ms`;
  return `the file ${JSON.stringify(path)} couldn't be written after ${tries} ${tries === 1 ? "try" : "tries"} in ${took}: ${why}`;
}

/** What a read says whose connection broke after Archil's reply began (archil-disk.ts ReadBroke): that it broke part way,
 *  and why it did not go on. */
function readBrokeWords({ why, tries, cause }: ReadBroke): string {
  if (why === "changed") return "the file changed while it was being read, after the connection to Archil broke. Try again in a minute.";
  const code = noAnswerCode(cause);
  const broke = `the connection to Archil broke while the file was being read${code === undefined || code === "no code" ? "" : ` (${code})`}`;
  if (why === "unversioned") return `${broke}, and Archil gave no version of the file to go on from. Try again in a minute.`;
  return `${broke}, on the last of ${tries} tries. Try again in a minute.`;
}

/** A failed Archil call sorted and said (provider-error-words.ts), with what Archil did in the words: a call it never
 *  answered says so and how (noAnswerWords), and one it answered with a 5xx or a status no class names carries that
 *  status (answeredWords). A refused key, a quota or a disk gone keep their own words, which say what to do. */
export function archilSaid(error: unknown, at: Pick<ProviderAt, "provider" | "kind">): ProviderSaid {
  if (error instanceof ReadBroke) return { class: "down", words: readBrokeWords(error) };
  const silent = noAnswerCode(error);
  if (silent !== undefined) return { class: "down", words: noAnswerWords(silent) };
  const missing = error instanceof ArchilDiskMissing;
  const said = providerErrorWords(missing ? { code: "gone", message: error.message } : error, at);
  const status = missing ? undefined : answeredStatus(error);
  return status !== undefined && (said.class === "down" || said.class === "other") ? { class: said.class, words: answeredWords(status) } : said;
}
