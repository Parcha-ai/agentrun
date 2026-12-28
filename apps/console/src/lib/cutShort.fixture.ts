/** A run list whose server ends its pages early: the first page is empty, each one after it holds one item, and every page
 *  but the last carries a cursor. `listed` is the whole list, newest first. */
export function cutShort<T>(listed: T[], cursor: string | null): { runs: T[]; next_cursor: string | null } {
  if (cursor === null) return { runs: [], next_cursor: listed.length ? "0" : null };
  const at = Number(cursor);
  return { runs: listed.slice(at, at + 1), next_cursor: at + 1 < listed.length ? String(at + 1) : null };
}
