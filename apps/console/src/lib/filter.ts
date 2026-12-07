/** Whether `query` keeps a row: each of its words, case aside, is in one of `texts` ("issue comment" keeps
 *  GITHUB_CREATE_AN_ISSUE_COMMENT). An empty query keeps every row. */
export function matchesFilter(query: string, ...texts: (string | null | undefined)[]): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const said = texts.filter(Boolean).join("\n").toLowerCase();
  return words.every((word) => said.includes(word));
}

/** Where `query`'s row sorts among the rows it keeps (matchesFilter), lowest first: 0 when one of `texts` starts with
 *  the query ("gma" and Gmail), 1 when each word typed starts a word of them ("added" and Star Added), else 2 (Figma).
 *  An empty query ranks every row 0, so a list sorted by it keeps its order. */
export function filterRank(query: string, ...texts: (string | null | undefined)[]): 0 | 1 | 2 {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return 0;
  const said = texts.filter((text): text is string => Boolean(text)).map((text) => text.toLowerCase());
  if (said.some((text) => text.trimStart().startsWith(words.join(" ")))) return 0;
  const starts = said.flatMap((text) => text.split(/[^\p{L}\p{N}]+/u)).filter(Boolean);
  return words.every((word) => starts.some((start) => start.startsWith(word))) ? 1 : 2;
}
