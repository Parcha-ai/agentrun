// The check of an MCP listing against the header values it was sent (mcp-probe.ts unechoed): the part that reads every
// text of the listing, kept apart so it runs where the caller puts it, inline or off the request path in a worker
// (mcp-listing-worker.ts). It reads no grant: what it answers is by position, and the caller decides what a held tool
// means for its save (mcp-probe.ts settled).
import { bareToken, echoedIn, scrub } from "./mcp-wire.js";
import type { Listed } from "./mcp-probe.js";
import { MIN_SECRET, valueMatcher } from "./redact/secrets.js";

/** What a listing holds of the values it was sent. `cut`: the listing with each value cut from its strings and keys, or
 *  null when the matcher found none whole (the listing as it came). `server`: its info or instructions hold a value read
 *  whole. `tools`: the positions, in `cut` (else the listing), of each tool that holds a value read whole.
 *  `residual`: a value the listing still holds once those tools are left out (only where one was found). */
export type Held = { readonly cut: Listed | null; readonly server: boolean; readonly tools: readonly number[]; readonly residual: boolean };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** What `listed` holds of `sent` (each a value at least MIN_SECRET characters as its bare token). */
export function heldIn(listed: Listed, sent: readonly string[]): Held {
  const text = JSON.stringify(listed);
  const found = scrub(text, sent) !== text;
  const cut = (value: unknown): unknown => (typeof value === "string" ? scrub(value, sent) : Array.isArray(value) ? value.map(cut) : isObject(value) ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [scrub(key, sent), cut(inner)])) : value);
  const out = found ? (cut(listed) as Listed) : listed;
  // A listing the matcher found nothing in whole holds nothing in one of its tools read whole either: only across its texts.
  const echoed = echoedIn(sent, { whole: found });
  const { tools, ...server } = out;
  if (echoed(server)) return { cut: found ? out : null, server: true, tools: [], residual: false };
  const held: number[] = [];
  tools.forEach((tool, at) => {
    if (echoed(tool)) held.push(at);
  });
  const left = new Set(held);
  const shown = left.size ? { ...out, tools: tools.filter((_, at) => !left.has(at)) } : out;
  const residual = found && valueMatcher([...new Set(sent.flatMap((value) => [value, bareToken(value)]))].filter((value) => value.length >= MIN_SECRET))(JSON.stringify(shown));
  return { cut: found ? out : null, server: false, tools: held, residual };
}
