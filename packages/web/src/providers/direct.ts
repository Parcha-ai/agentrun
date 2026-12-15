// The guarded direct fetch: one page through the injected public-host guard. A refusal or a failure is a Page with ok
// false, never a throw. With no guard nothing is fetched.
import { type Guard, type GuardOptions, isRefused, notTextOf } from "../guard.js";
import { askedUrl, clip, linksWithin, PAGE_MAX_BYTES, type Page, type Part, partOfRead, type Read, TIMEOUT_MS, TITLE_CAP, textOf, type Unread, URL_MAX, withoutCredentials, withoutUserinfo } from "../page.js";
import { defineProvider, type ProviderRun } from "../provider.js";
import { bare, type Failure, type FailureClass } from "../search.js";
import { linksOf } from "../text-urls.js";
import { thrownFailure } from "./keyed.js";

/** A page the direct fetch did not read, with why typed (the provider's own; readDirect answers it bare). */
export type UnreadTyped = Unread & { failure: Failure };

/** The page at `url`, read once through `guard`'s fetch (an HTML page through its reader), or why it was not. `options`
 *  are the guard's resolver and fetch, for a test; a signal ends it early. */
export async function readDirect(url: unknown, guard: Guard | undefined, options: GuardOptions = {}): Promise<Read | Unread> {
  return bare(await readTyped(url, guard, options));
}

/** readDirect, with why a page was not read typed. */
async function readTyped(url: unknown, guard: Guard | undefined, options: GuardOptions): Promise<Read | UnreadTyped> {
  const failed = (kind: FailureClass, code: string, fields: Partial<Omit<Page, "ok" | "refused" | "error">> & ({ refused: string } | { error: string })): UnreadTyped => {
    const page: Unread = { ok: false, url: askedUrl(url), status: 0, title: "", text: "", links: [], ...fields };
    return { ...page, failure: { class: kind, code, message: "refused" in fields ? fields.refused : fields.error } };
  };
  if (typeof url !== "string" || !URL.canParse(url)) return failed("error", "BAD_URL", { error: "url is not an absolute URL" });
  const target = new URL(url);
  // The bound is on the href, what the guard fetches: percent-encoding can grow it past the string as asked.
  if (target.href.length > URL_MAX) return failed("error", "URL_TOO_LONG", { error: `url is longer than ${URL_MAX.toLocaleString("en-US")} characters` });
  const { port, username, password } = target;
  if (port && port !== "80" && port !== "443") return failed("refused", "PORT", { refused: `refused: port ${port} is not 80 or 443` });
  // A URL's user name and password are never sent anywhere: a fetch refuses them, never a third party's read of them.
  if (username || password) return failed("refused", "CREDENTIALS", { refused: "refused: the URL holds a user name or password" });
  if (!guard) return failed("refused", "NO_GUARD", { error: "no public-host guard was given, so nothing is fetched directly" });
  try {
    const signal = AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), ...(options.signal ? [options.signal] : [])]);
    // A body past the guard's cap is read to the cap and answered as the page's start (cut_bytes), never refused whole.
    const answer = await guard.fetch(url, { ...options, signal, cut: true });
    if (answer.body === null) return failed(answer.status >= 500 ? "infra" : "error", `PAGE_${answer.status}`, { url: clip(withoutCredentials(answer.url), URL_MAX), status: answer.status, error: `the page answered ${answer.status}` });
    // The caller's stop reaches the read too; the timeout is the network's, and the reader keeps its own deadline.
    const read = guard.html && /html/i.test(answer.contentType) ? await guard.html(answer.body, answer.url, options.signal ? { signal: options.signal } : {}) : null;
    const page = read ?? { title: "", text: answer.body, links: linksOf(answer.body) };
    // The guard's cap, which the direct fetch never lowers: pi-browser's PUBLIC_MAX_BYTES, PAGE_MAX_BYTES here.
    const cut = answer.cut ? { cut_bytes: PAGE_MAX_BYTES } : {};
    // A body whose host reset the connection before closing it, with nothing else to say where it ends: what came is
    // kept, and the page says it may end early. Its length is not known to be the page's.
    const reset = answer.reset ? { cut_reset: true as const } : {};
    const whole = !answer.cut && !answer.reset;
    return {
      ok: true,
      url: clip(withoutCredentials(answer.url), URL_MAX),
      status: answer.status,
      title: clip(page.title, TITLE_CAP),
      // A body cut at the cap: its text is the page's start, its length not the page's, and readPage's html_chars, the
      // length of what it was handed, not the page's either.
      ...textOf(page.text, !read?.truncated && whole),
      ...(read?.truncated && whole ? { html_chars: read.html_chars! } : {}),
      ...cut,
      ...reset,
      ...(read?.converted === "text" ? { converted: "text" as const } : {}),
      ...linksWithin(page.links),
      // The reader resolved only the page's first links (pi-browser's readPage caps): links_omitted counts within those.
      ...(read?.links_truncated ? { links_truncated: true as const } : {}),
    };
  } catch (error) {
    // Never a URL's user name or password: an error may quote a URL whole (undici's refusal of one does).
    const message = withoutUserinfo((error as Error)?.message ?? String(error));
    // A body that is not text, by the guard's typed fact: its code names what a run can do with it (webFetchText).
    const notText = notTextOf(error);
    if (notText) return failed("refused", "NOT_TEXT", { refused: message, refused_code: notText.pdf ? "pdf" : "not_text" });
    if (isRefused(error)) return failed("refused", "GUARD", { refused: message });
    // Typed as every provider types a thrown failure (thrownFailure); the page says what the error said, whole.
    return failed("infra", thrownFailure(error, { who: "the direct fetch", what: "fetch", signal: options.signal }).failure.code, { error: message });
  }
}

/** The part `options` names of the page at `url`, as a Page, read through the guarded direct fetch. */
export async function fetchPage(url: unknown, { guard, offset, maxChars, ...options }: GuardOptions & Part & { guard?: Guard } = {}): Promise<Page> {
  const read = await readDirect(url, guard, options);
  return read.ok ? partOfRead(read, { offset, maxChars }) : read;
}

/** The guarded direct fetch, web_fetch only: it ends the order, answering whatever it reads (a refusal or a failure is
 *  its page). With no guard nothing is fetched. */
export const direct = defineProvider({ id: "direct", label: "the guarded direct fetch", ops: ["fetch"], fetch: { ends: true } }, ({ guard }): ProviderRun => ({
  read: (url, { client: _client, fees: _fees, ...options }) => readTyped(url, guard, options),
}));
