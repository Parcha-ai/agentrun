// The card a person approves, as one digest: the tool the ask names and the arguments it showed, as canonical JSON (each
// object's keys in order, undefined dropped), hashed. The server records it on the approve command when the person
// answers (runs-over-store.ts approve), from the card its view showed them; a runner holding a run's call to that
// approval (runner/held-mcp-gate.ts) lets the call go only when its own tool and arguments digest the same. The command
// row is the server's, so what the run's process writes in its journal afterwards never changes what was approved.
import { createHash } from "node:crypto";

/** An approve command proves full visibility only for the card the server checked. */
export function visibleCardOf(body: unknown): string | undefined {
  const answer = body as { fullPreview?: unknown; card?: unknown } | null;
  return answer?.fullPreview === true && typeof answer.card === "string" ? answer.card : undefined;
}

/** `value` as JSON with each object's keys in order, so two readings of one input compare equal; null or none is {}. */
export function canonicalArgs(value: unknown): string {
  const sorted = (one: unknown): unknown => {
    if (Array.isArray(one)) return one.map(sorted);
    if (one && typeof one === "object") return Object.fromEntries(Object.keys(one).sort().map((key) => [key, sorted((one as Record<string, unknown>)[key])]));
    return one;
  };
  const plain = JSON.stringify(value ?? {});
  return JSON.stringify(sorted(JSON.parse(plain === undefined || plain === "null" ? "{}" : plain)));
}

/** The digest of the card of a call of `tool` with `args`. */
export const approvalCardDigest = (tool: string, args: unknown): string => createHash("sha256").update(JSON.stringify([tool, canonicalArgs(args)])).digest("hex");
