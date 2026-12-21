// A page as web_fetch answers it: read once, answered in parts. Every field is capped so one answer stays under the
// host's bound.
import { linksOf } from "./text-urls.js";

/** One part of a page. `chars` is this part's length; `truncated` and `next_offset` say more follows; `original_chars`
 *  is the whole text's length when known; `beyond_read` marks the last part of a page longer than PAGE_READ_MAX_CHARS.
 *  The first part carries the links (`links_omitted` counts what the caps left out; `links_truncated` means the reader
 *  stopped resolving links early). `html_chars` and `cut_bytes` mark a page cut before reading (its HTML, or its body
 *  past PAGE_MAX_BYTES), so its parts are only the page's start; `cut_reset`, a page whose host reset the connection
 *  before closing it, so it may end early. `converted: "text"` means markdown conversion timed out
 *  and the text is plain. */
export type Page = { ok: boolean; withheld?: true; retryable?: true; url: string; status: number; title: string; text: string; chars?: number; truncated?: true; original_chars?: number; beyond_read?: true; offset?: number; next_offset?: number; html_chars?: number; cut_bytes?: number; cut_reset?: true; converted?: "text"; links: string[]; links_omitted?: number; links_truncated?: true; refused?: string; refused_code?: RefusedCode; error?: string };
/** Why a page was refused, typed, where a next step follows from it: `pdf`, a PDF (by its type or its bytes) web_fetch
 *  can't read as text; `not_text`, any other body that is not text. */
export type RefusedCode = "pdf" | "not_text";

/** The most text one answer holds, the default part size, and the least max_chars a call may ask for. */
export const TEXT_CAP = 50_000;
export const PAGE_CHARS = 20_000;
export const MAX_CHARS_MIN = 200;
/** The most of a page's text web_fetch reads, from any provider; an offset at or past it is refused. */
export const PAGE_READ_MAX_CHARS = 1_000_000;
/** The most links the first part lists, and the most characters they take. */
export const LINKS_CAP = 200;
export const LINKS_CHARS = 20_000;
export const TITLE_CAP = 500;
/** The longest URL fetched: a longer one is refused before anything is sent. */
export const URL_MAX = 4_096;
export const TIMEOUT_MS = 30_000;
/** Where the HTML reader cuts a page's HTML before reading. Mirrors pi-browser's READ_MAX_CHARS (a test holds them
 *  equal) so the tool's words can name it without loading a reader. */
export const HTML_READ_CHARS = 1_000_000;
/** The most bytes of a page any path reads. Mirrors pi-browser's PUBLIC_MAX_BYTES (a test holds them equal). */
export const PAGE_MAX_BYTES = 5 * 1024 * 1024;

/** `text`'s first `max` UTF-16 units, one fewer where the cut would split a surrogate pair. */
export function cutAt(text: string, max: number): string {
  const split = (text.charCodeAt(max - 1) & 0xfc00) === 0xd800 && (text.charCodeAt(max) & 0xfc00) === 0xdc00;
  return text.slice(0, split ? max - 1 : max);
}
/** `text` cut to `max` units with an ellipsis, when longer. */
export const clip = (text: string, max: number) => (text.length > max ? `${cutAt(text, max - 1)}…` : text);
/** `text` with any URL's user name and password removed (undici quotes a refused redirect's URL whole). Run it before
 *  any cut, which could leave no "@" to find. It reads to the last "@" since a password may hold an unencoded one. */
export const withoutUserinfo = (text: string) => text.replace(/\/\/[^\s/?#]*@/g, "//");
/** `url` without user name or password, cleared as a parsed URL (a text scrub can stop at a space a URL encodes); ""
 *  when it does not parse. A redirect's final URL may hold credentials. Run it before any cut. */
export function withoutCredentials(url: string): string {
  const parsed = URL.parse(url);
  if (!parsed) return "";
  if (!parsed.username && !parsed.password) return url;
  parsed.username = "";
  parsed.password = "";
  return clip(parsed.href, URL_MAX);
}
/** The URL a call asked for, as a page names it: no credentials, cut; "" when not a parsable string. */
export const askedUrl = (url: unknown) => (typeof url === "string" ? clip(withoutCredentials(url), URL_MAX) : "");

/** Which part of a page's text an answer holds: from `offset` (default 0), about `maxChars` (default PAGE_CHARS). */
export type Part = { offset?: number; maxChars?: number };
/** Why a tool's call may not read `part`, or undefined. A maxChars past TEXT_CAP is not refused; it reads TEXT_CAP. */
export function partProblem({ offset, maxChars }: Part): string | undefined {
  const shown = (value: unknown) => (typeof value === "number" ? String(value) : String(JSON.stringify(value)).slice(0, 40));
  if (offset !== undefined && !(Number.isInteger(offset) && offset >= 0)) return `offset must be a whole number, 0 or more (it was ${shown(offset)})`;
  if (offset !== undefined && offset >= PAGE_READ_MAX_CHARS) return `offset must be under ${PAGE_READ_MAX_CHARS.toLocaleString("en-US")}: web_fetch reads a page's first ${PAGE_READ_MAX_CHARS.toLocaleString("en-US")} characters (it was ${shown(offset)})`;
  if (maxChars !== undefined && !(typeof maxChars === "number" && maxChars >= MAX_CHARS_MIN)) return `max_chars must be ${typeof maxChars === "number" ? "" : "a number, "}at least ${MAX_CHARS_MIN} (it was ${shown(maxChars)})`;
  return undefined;
}

/** `part` clamped into range. */
export const partOf = (part: Part = {}): Required<Part> => ({
  offset: Math.max(0, Math.floor(Number(part.offset) || 0)),
  maxChars: Math.max(1, Math.min(TEXT_CAP, Math.floor(Number(part.maxChars) || PAGE_CHARS))),
});

/** Where the longest run of `text` from `start` ends whose JSON-escaped form fits `budget`. Never splits a surrogate
 *  pair, and always takes at least one character so a part advances. */
export function partEnd(text: string, start: number, budget: number): number {
  let at = start;
  for (let used = 0; at < text.length; ) {
    const unit = text.charCodeAt(at);
    let width = 1;
    let cost = 1;
    if (unit >= 0xd800 && unit <= 0xdbff && at + 1 < text.length && (text.charCodeAt(at + 1) & 0xfc00) === 0xdc00) [width, cost] = [2, 2];
    else if ((unit & 0xf800) === 0xd800) cost = 6;
    else if (unit === 0x22 || unit === 0x5c || unit === 0x08 || unit === 0x09 || unit === 0x0a || unit === 0x0c || unit === 0x0d) cost = 2;
    else if (unit < 0x20) cost = 6;
    if (used + cost > budget && at > start) break;
    used += cost;
    at += width;
  }
  return at;
}

/** A page's text as read: at most PAGE_READ_MAX_CHARS, whether it goes on (`beyond`), its whole length when known. */
export type Text = { text: string; beyond: boolean; length?: number };
/** `text` as a Text; `whole` says it is all of the page's, so its length is known. */
export function textOf(text: string, whole: boolean): Text {
  const beyond = text.length > PAGE_READ_MAX_CHARS;
  return { text: beyond ? cutAt(text, PAGE_READ_MAX_CHARS) : text, beyond, ...(whole ? { length: text.length } : {}) };
}

/** The part of a page's text an answer holds, and what it says of the rest. */
export function pageText({ text, beyond, length }: Text, part: Part = {}): Pick<Page, "text" | "chars" | "truncated" | "original_chars" | "beyond_read" | "offset" | "next_offset"> {
  const { offset, maxChars } = partOf(part);
  const start = Math.min(offset, text.length);
  const end = partEnd(text, start, maxChars);
  const held = text.slice(start, end);
  const more = end < text.length;
  const last = !more && beyond;
  return {
    text: held,
    chars: held.length,
    ...(more ? { truncated: true as const } : {}),
    ...(length !== undefined && (offset > 0 || more || last) ? { original_chars: length } : {}),
    ...(last ? { beyond_read: true as const } : {}),
    ...(offset > 0 ? { offset } : {}),
    ...(more ? { next_offset: end } : {}),
  };
}

/** `links` within LINKS_CAP and LINKS_CHARS, in page order, and how many were left out. */
export function linksWithin(links: Iterable<string>): Pick<Page, "links" | "links_omitted"> {
  const kept: string[] = [];
  let used = 0;
  let omitted = 0;
  for (const link of links) {
    const cost = JSON.stringify(link).length + 1;
    if (kept.length === LINKS_CAP || used + cost > LINKS_CHARS) {
      omitted += 1;
      continue;
    }
    kept.push(link);
    used += cost;
  }
  return { links: kept, ...(omitted ? { links_omitted: omitted } : {}) };
}

/** A page read once, before any part is taken. `written`, for markdown from a reading service, is every link its text
 *  writes, so a part lists only the links its own text does not. */
export type Read = { ok: true; url: string; status: number; title: string; links: string[]; links_omitted?: number; links_truncated?: true; html_chars?: number; cut_bytes?: number; cut_reset?: true; converted?: "text"; written?: readonly string[] } & Text;
/** A Page that was not read, saying why. */
export type Unread = Page & { ok: false };

/** The links of `written` that `text` does not write, within the caps: a link in the text is not listed again. */
export function unwrittenLinks(written: readonly string[], text: string): Pick<Page, "links" | "links_omitted"> {
  const inText = new Set(linksOf(text));
  return linksWithin(written.filter((link) => !inText.has(link)));
}

/** The part `part` names of a Read, as a Page; only the first part carries links. */
export function partOfRead({ text, beyond, length, links, links_omitted, links_truncated, html_chars, converted, written, ...page }: Read, part: Part = {}): Page {
  const first = partOf(part).offset === 0;
  const held = pageText({ text, beyond, length }, part);
  const listed = !first ? { links: [] } : { ...(written ? unwrittenLinks(written, held.text) : { links, ...(links_omitted ? { links_omitted } : {}) }), ...(links_truncated ? { links_truncated } : {}) };
  return { ...page, ...held, ...(html_chars === undefined ? {} : { html_chars }), ...(converted ? { converted } : {}), ...listed };
}

/** A reading service's text as a Read's text and links. */
export const writtenRead = (text: string, whole: boolean): Pick<Read, "links" | "links_omitted" | "written"> & Text => {
  const written = [...linksOf(text)];
  return { ...textOf(text, whole), ...linksWithin(written), written };
};

/** A page a provider read as markdown (Parallel, keyless Firecrawl), as a Read. */
export const markdownRead = (url: string, title: string, text: string, whole: boolean, status = 200): Read => ({ ok: true, url: clip(withoutCredentials(url), URL_MAX), status, title: clip(title, TITLE_CAP), ...writtenRead(text, whole) });
