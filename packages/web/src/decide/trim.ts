// A trim: under ranking, how much of each later search result's snippet the model is shown (JudgeConfig.rank.trim).

/** The most relevant `keepWhole` results keep their whole snippet; each later one keeps at most `chars` characters of
 *  it, its url, title and relevance kept. `pick`: which characters, the snippet's start ("start") or its passage
 *  (passagesOfSnippet) the decider scores most likely to hold what the search needs ("best"; the start where that ask
 *  fails). */
export type Trim = { keepWhole: number; chars: number; pick: "start" | "best" };

/** `s` cut to at most `n` characters on a word, with "…" after it; "" for n = 0; whole when it fits. */
export function cutSnippet(s: string, n: number): string {
  if (n <= 0) return "";
  if (s.length <= n) return s;
  const high = (s.charCodeAt(n - 1) & 0xfc00) === 0xd800;
  const head = s.slice(0, high ? n - 1 : n);
  const space = head.lastIndexOf(" ");
  return `${(space > n / 2 ? head.slice(0, space) : head).trimEnd()}…`;
}

/** The most passages one snippet is cut into for a "best" pick. */
export const SNIPPET_PASSAGES_MAX = 24;
/** `snippet` as passages of at most `size` characters, in order: its sentences and lines packed together, a sentence
 *  longer than `size` cut on a word. A passage is never part of a character: one of two code units is a passage
 *  of its own where `size` is 1. Its excerpts (Parallel and Exa join theirs with " … ") stay apart: two packed into
 *  one passage are joined with " … " again, never run together. At most SNIPPET_PASSAGES_MAX (the rest dropped). */
export function passagesOfSnippet(snippet: string, size: number): string[] {
  const pieces = snippet.split(/\s…\s/).flatMap((excerpt, e) =>
    excerpt
      .split(/\n+/)
      .flatMap((part) => part.split(/(?<=[.!?])\s+/))
      .map((one) => one.trim())
      .filter(Boolean)
      .flatMap((one) => {
        const out: string[] = [];
        let rest = one;
        while (rest.length > size) {
          // A cut can hold nothing (size 1 on a character of two code units); the passage is then that one character,
          // so every pass takes at least one.
          const cut = cutSnippet(rest, size).replace(/…$/, "");
          const head = cut || rest.slice(0, (rest.codePointAt(0) ?? 0) > 0xffff ? 2 : 1);
          out.push(head);
          rest = rest.slice(head.length).trimStart();
        }
        if (rest) out.push(rest);
        return out;
      })
      .map((text) => ({ text, e })),
  );
  const passages: string[] = [];
  let lastExcerpt = -1;
  for (const { text, e } of pieces) {
    const last = passages.at(-1);
    const gap = e === lastExcerpt ? " " : " … ";
    if (last !== undefined && last.length + gap.length + text.length <= size) passages[passages.length - 1] = `${last}${gap}${text}`;
    else passages.push(text);
    lastExcerpt = e;
  }
  return passages.slice(0, SNIPPET_PASSAGES_MAX);
}
