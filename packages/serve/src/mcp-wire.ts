// What the MCP probe (mcp-probe.ts: a save's and a refresh's listing) and the run's gateway (mcp-gateway.ts: a call) share
// of the wire: the one credential scrubber, the one cap on an upstream answer, and the one SDK client the two build.
// A leaf: no store, no run, nothing sent here.

import { asciiLower, type Needles, viewsOfTexts } from "./redact/match.js";
import { heldNeedles, MIN_SECRET, valueMatcher } from "./redact/secrets.js";

/** The most of one upstream answer read, by the probe and the gateway alike. */
export const MAX_RESPONSE = 4 * 1024 * 1024;

/** A credential value's bare token: `value` with any one-word scheme (`Bearer `, `Basic `) taken off; as it is with none. */
export const bareToken = (value: string): string => value.replace(/^[A-Za-z][A-Za-z0-9_-]*\s+(?=\S+$)/, "");

/** `text` with every credential value in `values` replaced, whole and as its bare token (with any one-word scheme, such
 *  as `Bearer ` or `Basic `, taken off): an upstream answer or error that echoes a header, or only its token, never shows
 *  it to the model, the harness, the owner's save or the run's files. A value of any length is cut (a short token is a
 *  valid credential); only an empty one is skipped. An answer that still holds a value of MIN_SECRET characters or more
 *  in a form no cut in place finds (split by a control character, a terminal sequence, a character that shows as a box:
 *  the redaction matcher, valueMatcher) is withheld whole, "[redacted]". */
export const scrub = (text: string, values: Iterable<string>): string => {
  const forms = [...values].flatMap((value) => [value, bareToken(value)]).sort((a, b) => b.length - a.length);
  const out = forms.reduce((out, value) => (value.length > 0 ? out.split(value).join("[redacted]") : out), text);
  const held = forms.filter((value) => value.length >= MIN_SECRET);
  return held.length > 0 && valueMatcher(held)(out) ? "[redacted]" : out;
};

/** The texts of `value`, a listed tool or a server's info: each string in it and each key, as listed. */
export function textsOf(value: unknown, out: string[] = []): string[] {
  const stack = [value];
  for (let next = stack.pop(); next !== undefined || stack.length; next = stack.pop()) {
    if (typeof next === "string") out.push(next);
    else if (Array.isArray(next)) stack.push(...next);
    else if (next !== null && typeof next === "object") for (const [key, inner] of Object.entries(next)) (out.push(key), stack.push(inner));
  }
  return out;
}

/** A check of a listed tool, or of a server's info and instructions, for the values `values` (the headers a listing
 *  sent): whether one is in it still, as the matcher reads the whole of it (valueMatcher, over its JSON), or spelled
 *  across its texts (textsOf): the end of one, any number of whole ones, the start of another, in any order, in each way
 *  the matcher finds a value (spelledAcross). The values are scrub's own: each whole and as its bare token, those under
 *  MIN_SECRET left out, as the matcher leaves them. `whole: false`: across its texts alone, for a caller that read a
 *  text holding it whole already and found none (a part of a text holds no more than the text: unechoed). */
export function echoedIn(values: Iterable<string>, { whole = true }: { whole?: boolean } = {}): (value: unknown) => boolean {
  const held = [...new Set([...values].flatMap((value) => [value, bareToken(value)]))].filter((value) => value.length >= MIN_SECRET);
  if (!held.length) return () => false;
  const matches = valueMatcher(held);
  const needles = heldNeedles(held);
  return (value) => (whole && matches(JSON.stringify(value))) || spelledAcross(textsOf(value), needles);
}

/** Whether `texts` spell one of `needles` across their bounds (echoedIn), in each view holds reads a text through
 *  (redact/match.ts viewsOfTexts), with the needles holds reads in it (holdsView): plain, joined in a join, hexes in
 *  the view lowered, folded hex identifiers in it with their separators gone. */
export function spelledAcross(texts: readonly string[], needles: Needles): boolean {
  const shown = texts.filter((text) => text.length > 0);
  if (shown.length < 2) return false;
  for (const { join, pieces } of viewsOfTexts(shown, needles)) {
    if (needles.plain.some((needle) => spells(needle, pieces))) return true;
    if (join && needles.joined?.some((needle) => spells(needle, pieces))) return true;
    if (!needles.hexes.length && !needles.folds.length) continue;
    const lower = pieces.map(asciiLower);
    if (needles.hexes.some((needle) => spells(needle, lower))) return true;
    if (needles.folds.length && needles.folds.some((needle) => spells(needle, lower.map((piece) => piece.replace(FOLD_SEPARATORS, ""))))) return true;
  }
  return false;
}

/** A hex identifier's separators, gone from a view as holds flattens one (redact/match.ts flatOf). */
const FOLD_SEPARATORS = /[-_:.]+/g;

/** Whether `needle` is the end of one of `texts`, then any whole ones, then the start of one: reach[i] says its first i
 *  characters are spelled so far. Each text is read once per needle, at the places its first or last character stands. */
function spells(needle: string, texts: readonly string[]): boolean {
  const n = needle.length;
  if (n < 2) return false;
  const reach = new Uint8Array(n + 1);
  let any = false;
  for (const text of texts) {
    const last = text[text.length - 1]!;
    for (let at = needle.indexOf(last); at >= 0 && at < n - 1; at = needle.indexOf(last, at + 1)) {
      if (at + 1 <= text.length && text.endsWith(needle.slice(0, at + 1))) (reach[at + 1] = 1), (any = true);
    }
  }
  if (!any) return false;
  for (let from = 1; from < n; from++) {
    if (!reach[from]) continue;
    for (const text of texts) {
      if (needle[from] !== text[0]) continue;
      if (from + text.length >= n ? needle.slice(from) === text.slice(0, n - from) : needle.startsWith(text, from)) {
        if (from + text.length >= n) return true;
        reach[from + text.length] = 1;
      }
    }
  }
  return false;
}

/** `res` with its body cut off at MAX_RESPONSE: past it the body errors, and `over` is told. */
export function capped(res: Response, over?: () => void): Response {
  if (!res.body) return res;
  let read = 0;
  const body = res.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      read += chunk.byteLength;
      if (read > MAX_RESPONSE) {
        over?.();
        controller.error(new Error(`its answer is longer than ${MAX_RESPONSE} bytes`));
      } else controller.enqueue(chunk);
    },
  }));
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}

/** The official SDK client and its Streamable HTTP transport for `url`, one setup for every MCP connection: the
 *  2026-07-28 revision first, a 2025-era server through its initialize. `fetch` is how every request goes (the caller's
 *  guard: credential, address check, no redirect, cap); `requestInit` is what the transport sends with each. */
export function mcpClient(sdk: typeof import("@modelcontextprotocol/client"), { name, version, url, fetch, requestInit }: { name: string; version: string; url: URL; fetch: typeof globalThis.fetch; requestInit?: RequestInit }) {
  const transport = new sdk.StreamableHTTPClientTransport(url, { fetch, ...(requestInit ? { requestInit } : {}) });
  const client = new sdk.Client({ name, version }, { capabilities: {}, versionNegotiation: { mode: "auto" } });
  return { client, transport };
}
