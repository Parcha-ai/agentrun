// The public-host guard, injected: web holds no fetcher of its own that could reach a private address. A refusal is told
// from a failure by its shape alone (isRefused): the guard throws an error whose `failure.code` is "refused".
/** The guard's resolver and fetch, a signal that ends the fetch, and a check run before a redirect is followed. */
export type GuardOptions = {
  /** Every address a name resolves to; default the system resolver. */
  lookup?: (host: string) => Promise<string[]>;
  /** The fetch the guard dials through; default the guard's own. */
  fetchImpl?: (url: URL, init: Record<string, unknown>) => Promise<Response>;
  signal?: AbortSignal;
  /** Asked with each redirect's target after the guard passes it and before it is dialled; a throw ends the fetch. */
  beforeRedirect?: (url: string) => void | Promise<void>;
};
/** The answer that ended the redirects; `body` only for a 2xx text answer, `cut` when only its first bytes were read,
 *  `reset` when its host reset the connection before closing it and nothing else said where the body ends (it may end
 *  early). */
export type PublicAnswer = { url: string; status: number; contentType: string; body: string | null; cut?: true; reset?: true };
/** The guarded fetch. With `cut`, a body past `maxBytes` is answered as its first bytes; a guard that predates `cut`
 *  refuses it instead. */
export type PublicFetch = (url: string, options: GuardOptions & { maxBytes?: number; cut?: boolean }) => Promise<PublicAnswer>;
/** An HTML page read as markdown. `truncated` and `html_chars` mark HTML cut before reading, `converted: "text"` a
 *  conversion that timed out, `links_truncated` a reader that stopped resolving links at its caps. */
export type HtmlRead = { title: string; text: string; links: string[]; links_truncated?: true; converted?: "markdown" | "text"; truncated?: true; html_chars?: number };
/** The HTML reader the direct fetch hands an HTML page to; `signal` ends the read. */
export type HtmlReader = (html: string, url: string, options: { signal?: AbortSignal }) => Promise<HtmlRead>;
/** The guard's check of a URL's first hop with nothing sent: resolves when the guarded fetch would dial it, throws its
 *  refusal when not. A URL goes to a provider only once this passes. */
export type PublicCheck = (url: string, options: Pick<GuardOptions, "lookup" | "signal">) => Promise<void>;
/** The guarded fetch, its check, and for an HTML page its reader (none: an HTML page's body is read as plain text). */
export type Guard = { fetch: PublicFetch; check: PublicCheck; html?: HtmlReader };

/** Whether `error` is the guard's refusal of a non-public address or a non-http(s) scheme, or a redirect to one. */
export const isRefused = (error: unknown): boolean => (error as { failure?: { code?: unknown } } | null | undefined)?.failure?.code === "refused";

/** What the guard's refusal of a body that is not text says of it: the type it was served as, and whether it is a PDF. */
export type NotText = { contentType: string; pdf: boolean };
/** The not-text fact `error` carries when it is the guard's refusal of a body that is not text (pi-browser's
 *  NotTextError's `notText`), read from that typed fact and never from the words; undefined for any other error, a
 *  refusal without the fact included. */
export function notTextOf(error: unknown): NotText | undefined {
  if (!isRefused(error)) return undefined;
  const fact = (error as { notText?: unknown }).notText;
  if (fact === null || typeof fact !== "object") return undefined;
  const { contentType, pdf } = fact as { contentType?: unknown; pdf?: unknown };
  return typeof contentType === "string" && typeof pdf === "boolean" ? { contentType, pdf } : undefined;
}
