// What the MCP probe (mcp-probe.ts: a save's and a refresh's listing) and the run's gateway (mcp-gateway.ts: a call) share
// of the wire: the one credential scrubber, the one cap on an upstream answer, and the one SDK client the two build.
// A leaf: no store, no run, nothing sent here.

import { MIN_SECRET, valueMatcher } from "./redact/secrets.js";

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
