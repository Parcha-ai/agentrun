// A code comes from typed facts only (status, class names, cause-chain codes, refusal constants by identity), never
// from an error's message.

import { UNANSWERED_CALL } from "./unanswered.js";

export const FAILURE_CODES = Object.freeze([
  "browser_unavailable", "auth", "timeout", "aborted", "refused", "stale_snapshot", "session_ended",
  "session_replaced", "effect_unknown", "code_error", "command_failed", "not_content", "blocked", "rate_limited", "waiting_for_human",
] as const);
export type FailureCode = (typeof FAILURE_CODES)[number];

export type BrowserFailure = {
  ok: false;
  code: FailureCode;
  retryable: boolean;
  /** `partial`: a run of several actions stopped partway, the first `completed` of them done. */
  effect: "none" | "possibly_effected" | "partial";
  /** With `partial`: how many of the run's actions ran before it stopped. */
  completed?: number;
  message: string;
  /** Provider or page text, at most 2,000 characters; redacted before it reaches the model. */
  detail?: string;
  /** The one step that gets past this failure, when there is one. */
  next?: Next;
  /** The receipt filed for the page that failed (a wall a browser page showed), or null when none was filed. */
  evidence?: string | null;
};

export type Next = { action: "drive_page" | "other_source" | "browser_relaunch"; note: string };

/** A run of several actions that stopped partway on an error a call's own handling must still see as it is (a dropped
 *  connection, whose driver is let go): the error is passed on as it is, marked with how many of the run's actions ran. */
export const PARTIAL = Symbol.for("pi-browser.partial");
export type PartialRun = { completed: number; of: number };
/** The mark PARTIAL left on `error`, if any. */
export const partialOf = (error: unknown): PartialRun | undefined => (error !== null && typeof error === "object" ? (error as { [PARTIAL]?: PartialRun })[PARTIAL] : undefined);
/** `failure` as a run stopped partway says it: partial, with how many ran, before its own words. */
export const asPartial = (failure: BrowserFailure, partial: PartialRun): BrowserFailure =>
  ({ ...failure, effect: "partial", completed: partial.completed, message: `${partial.completed} of the ${partial.of} actions ran, then this one failed: ${failure.message}` });

export const browserFailure = (code: FailureCode, message: string, options: { retryable?: boolean; effect?: BrowserFailure["effect"]; detail?: string } = {}): BrowserFailure =>
  ({ ok: false, code, retryable: options.retryable ?? false, effect: options.effect ?? "none", message, ...(options.detail === undefined ? {} : { detail: options.detail }) });

/** What a fresh session means for the model where its browser opens on no saved sign-ins: every site forgot it. */
export const SIGNED_OUT = "you are signed out everywhere and have to sign in again";

export type FailureFacts = {
  sessionEnded?: boolean;
  /** The next session opens on the agent's saved sign-ins (a host's kept profile), so an ended one signs it out of nothing. */
  signIns?: boolean;
  aborted?: boolean;
  /** The call ran to the driver's batch deadline, which Stagehand reports as a plain Error. */
  timedOut?: boolean;
  /** What an effectful call ran, named when it threw; "Your browser code" when unset. */
  action?: string;
  /** Removes the run's registered values from the error text; it runs over the whole text before any cut below, so no fragment of a value survives a cut point. */
  redact?: (text: string) => string;
};

/** The vendored facade's refusal texts (vendor/stagehand-facade/contract.ts), copied so the root entry does not load the facade; a test pins
 *  them to the facade's own. */
export const NO_HYDRATED_SNAPSHOT_ERROR = "No hydrated snapshot exists for the active page; call snapshot first.";
export const NAVIGATED_SNAPSHOT_ERROR = "The active page navigated after its snapshot; call snapshot again.";
export const STALE_SNAPSHOT_ID_ERROR = 'Snapshot ID "${id}" is stale or not actionable; call snapshot again.';

const [STALE_ID_HEAD, STALE_ID_TAIL] = STALE_SNAPSHOT_ID_ERROR.split("${id}");
const isStaleSnapshot = (message: string): boolean => message === NO_HYDRATED_SNAPSHOT_ERROR || message === NAVIGATED_SNAPSHOT_ERROR
  || (message.startsWith(STALE_ID_HEAD) && message.endsWith(STALE_ID_TAIL) && message.length > STALE_ID_HEAD.length + STALE_ID_TAIL.length);

/** Stagehand's extension lost its own CDP connection to the browser (a refusal constant of Stagehand's, matched by identity): its
 *  host rethrows it with the extension's JSON-RPC internal error (-32603) as the cause. The driver is gone, not the session. */
export const STAGEHAND_LOOPBACK_DISCONNECTED = "Stagehand loopback CDP is disconnected";
const JSONRPC_INTERNAL_ERROR = -32603;
/** A property of a thrown value when it is an object: errors carry facts (a cause, a code, a status) no type declares. */
const field = (value: unknown, key: string): unknown => (value !== null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined);

const lostLoopback = (error: unknown): boolean => {
  const cause = field(error, "cause");
  return field(cause, "code") === JSONRPC_INTERNAL_ERROR && field(cause, "message") === STAGEHAND_LOOPBACK_DISCONNECTED;
};

const UNREACHABLE_CAUSES = new Set(["ECONNREFUSED", "ENOTFOUND", "ECONNRESET", "EAI_AGAIN", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]);
// A host call the browser left unanswered past its deadline is a dropped connection too.
const UNREACHABLE_NAMES = new Set(["CDPConnectionClosedError", UNANSWERED_CALL]);

export type TransportFact = { status?: number; errorName?: string; causeCode?: string };

/** A throw site's `transport` record, else class name, `code` and `status` down the cause chain; first found wins. */
export function transportFactOf(error: unknown): TransportFact {
  const out: TransportFact = {};
  const found = out as Record<string, unknown>;
  for (let depth = 0, current = error; current && typeof current === "object" && depth < 6; depth += 1, current = field(current, "cause")) {
    const attached = field(current, "transport");
    if (attached && typeof attached === "object") {
      for (const [key, value] of Object.entries(attached)) if (value !== undefined && found[key] === undefined) found[key] = value;
    }
    const name = field(current, "name"), code = field(current, "code"), status = field(current, "status");
    if (out.errorName === undefined && typeof name === "string" && name !== "Error") out.errorName = name;
    if (out.causeCode === undefined && typeof code === "string" && code) out.causeCode = code;
    if (out.status === undefined && typeof status === "number" && Number.isInteger(status)) out.status = status;
  }
  return out;
}

/** An error's text with its cause's: a JSON-RPC error object (Stagehand's extension answers with one) gives its own text
 *  and code, never "[object Object]". */
function withCause(own: string, cause: unknown): string {
  if (cause instanceof Error) return [own, cause.message].filter(Boolean).join(": ");
  if (!cause) return own;
  if (typeof cause !== "object") return [own, String(cause)].filter(Boolean).join(": ");
  const { code, message } = cause as { code?: unknown; message?: unknown };
  const text = typeof message === "string" && message && message !== own ? `: ${message}` : "";
  const tag = typeof code === "number" || (typeof code === "string" && code) ? ` (code ${code})` : "";
  return `${own}${text}${tag}`;
}

/** The HTTP status an error carries. Stagehand wraps SDK failures with { cause }: the status may live on the cause. */
const statusOf = (error: unknown, fact = transportFactOf(error)): number =>
  fact.status ?? Number(field(error, "statusCode") ?? field(field(error, "cause"), "statusCode") ?? NaN);

/** The provider refused the call (401 or 403): its own answer that it did nothing. */
export function isRefusal(error: unknown): boolean {
  const status = statusOf(error);
  return status === 401 || status === 403;
}

/** The name of the vendored page's error for a goto Chrome answered as a download (vendor/browser-use-pi/page.ts
 *  NavigationDownloadError), copied so this entry does not load the vendored page; a test pins them together. */
export const NAVIGATION_DOWNLOAD_ERROR = "NavigationDownloadError";

export function classifyBrowserError(error: unknown, effectful: boolean, facts: FailureFacts = {}): BrowserFailure {
  // Stagehand wraps SDK failures with { cause }: the HTTP status and the real message live on the cause.
  const cause = field(error, "cause");
  const own = error instanceof Error ? error.message : String(error);
  const message = (facts.redact ?? ((text: string) => text))(withCause(own, cause));
  const fact = transportFactOf(error);
  const status = statusOf(error, fact);
  const effect = effectful ? "possibly_effected" : "none";
  const detail = message.slice(0, 2_000);
  if (facts.aborted || fact.errorName === "AbortError") return browserFailure("aborted", "The browser call was cancelled by the run.", { effect, detail });
  if (status === 401) return browserFailure("auth", "The browser provider refused the credential (401). The browser plane is unavailable for this run; use fetch (executor tools).", { detail });
  if (status === 403) return browserFailure("auth", "The browser provider refused this session type (403). Retry without `verified`, or use web_fetch.", { detail });
  if (status === 429) return browserFailure("rate_limited", `The browser provider is rate limiting this run (429). ${effectful ? "Your call may have acted: take a snapshot before you act again." : "Wait a moment, then try again."}`, { retryable: !effectful, effect, detail });
  if (facts.sessionEnded) return browserFailure("session_ended", `The browser session ended (the provider closed it at its timeout, or the browser died). Your next browser call opens a fresh session automatically; the old tabs, page state and cookies are gone${facts.signIns ? "" : `, so ${SIGNED_OUT}`} — navigate to the page again with run, then continue from there.`, { retryable: true, effect, detail });
  if (facts.timedOut || fact.errorName === "TimeoutError") return browserFailure("timeout", "The browser call timed out. Take a fresh snapshot before acting again; split a long `run` into smaller batches; if the page never loads, use web_fetch or another source.", { retryable: true, effect, detail });
  if (isStaleSnapshot(own)) return browserFailure("stale_snapshot", message, { retryable: true, detail });
  if (fact.errorName === NAVIGATION_DOWNLOAD_ERROR) {
    // The same goto downloads again: not retryable. The document is read the way a PDF in the viewer is (core/tools.ts).
    // The URL is read from the same error that carries the name: a batch's driver wraps it in an Error whose cause it is.
    let download: unknown = error;
    for (let depth = 0; depth < 6 && download && field(download, "name") !== NAVIGATION_DOWNLOAD_ERROR; depth += 1) download = field(download, "cause");
    const url = field(download, "url");
    const target = typeof url === "string" ? (facts.redact ?? ((text: string) => text))(url).slice(0, 500) : "this URL";
    const note = `Fetch ${target} with web_fetch, which reads a PDF's text and files it as evidence.`;
    return { ok: false, code: "not_content", retryable: false, effect, message: `${target} is a file the site serves for download (a PDF or another document), not a page: the browser did not open it, and it is still on the page it was on, so browser_read and a screenshot would show that page. ${note}`, detail, next: { action: "other_source", note } };
  }
  if ((fact.causeCode && UNREACHABLE_CAUSES.has(fact.causeCode)) || (fact.errorName && UNREACHABLE_NAMES.has(fact.errorName)) || lostLoopback(error)) return browserFailure("browser_unavailable", "The browser could not be reached on this lane. The browser plane is unavailable for this run; use web_fetch or executor tools.", { effect, detail });
  return browserFailure(effectful ? "code_error" : "command_failed", effectful ? `${facts.action ?? "Your browser code"} threw: ${message.slice(0, 600)}` : `The browser call failed: ${message.slice(0, 600)}`, { retryable: true, effect, detail });
}
