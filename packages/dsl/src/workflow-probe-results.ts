import { isRecord } from "./record.js";

export function predicatePathMiss(subtrees: readonly unknown[], segments: readonly string[]): { missingAt: unknown } | undefined {
  // Resolve the full dotted path inside the probed subtree; a missing segment = a predicate
  // that can never fire against the shape the gate returns.
  let missingAt: unknown;
  for (const subtree of subtrees) {
    let cursor = subtree;
    let missing = false;
    for (const segment of segments) {
      if (typeof cursor === "function") return;
      // A computed key evaluated against the tolerant probe collapses to "" — the shape at this
      // level is state-dependent, so the check stands down rather than false-positive.
      if (cursor && typeof cursor === "object" && (Object.prototype.hasOwnProperty.call(cursor, "") || Object.prototype.hasOwnProperty.call(cursor, "undefined"))) return;
      if (!isRecord(cursor) || !(segment in cursor)) {
        missingAt = cursor;
        missing = true;
        break;
      }
      cursor = cursor[segment];
    }
    if (!missing) return;
  }
  return { missingAt };
}

export function missingOutputFields(
  subtrees: readonly unknown[], segments: readonly string[], required: readonly string[],
): string[] | null {
  let bestMissing: string[] | null = null;
  for (const subtree of subtrees) {
    let cursor = subtree;
    let standDown = false;
    for (const segment of segments) {
      if (!isRecord(cursor)) { standDown = true; break; }
      if (Object.prototype.hasOwnProperty.call(cursor, "") || Object.prototype.hasOwnProperty.call(cursor, "undefined")) { standDown = true; break; }
      if (!(segment in cursor)) { standDown = true; break; }
      cursor = cursor[segment];
    }
    if (standDown || !isRecord(cursor)) continue;
    if (Object.prototype.hasOwnProperty.call(cursor, "") || Object.prototype.hasOwnProperty.call(cursor, "undefined")) continue;
    const missing = required.filter((key) => !(key in cursor));
    if (!missing.length) { bestMissing = null; break; }
    if (!bestMissing || missing.length < bestMissing.length) bestMissing = missing;
  }
  return bestMissing;
}
