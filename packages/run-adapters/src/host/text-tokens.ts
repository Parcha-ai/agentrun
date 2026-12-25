// An estimate of the tokens a piece of streamed text is, for the cost figure of a stopped request (booking.ts
// `writtenTokens`). The cap counts such a request by its UTF-8 bytes, one a token, which no tokenizer exceeds; as a cost
// that is several times too much. No tokenizer runs here and no text is kept: each character has a fixed weight, set
// against o200k counts of prose in several scripts, code and JSON, to stay near them or below.

/** Kana, CJK ideographs and punctuation, Hangul syllables and full-width forms. */
const isCjk = (c: number): boolean => (c >= 0x3000 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef);

/** The estimated tokens of `text`, not rounded (the whole answer's sum is rounded up once): per character, 1/8 for a
 *  space (a tokenizer joins it to the word after it), 1/4 for any other of 1 or 2 UTF-8 bytes; for one of 3 bytes, 5/8 where it is CJK and 5/16 elsewhere; 2 for one of 4 bytes. */
export function estimatedTokens(text: string): number {
  let tokens = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.codePointAt(i)!;
    if (c > 0xffff) (tokens += 2), (i += 1);
    else tokens += c === 0x20 ? 0.125 : c < 0x800 ? 0.25 : isCjk(c) ? 0.625 : 0.3125;
  }
  return tokens;
}
