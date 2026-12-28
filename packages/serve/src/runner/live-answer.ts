// The text of an answer while the model still writes it, as a person's terminal is sent it (claude-run-screen.ts): in
// whole words, each once nothing it can be the beginning of is cut any more. The end of a text is held back and never
// sent from here: the whole answer follows, redacted whole, and takes the place of its pieces. An answer that is stopped
// or refused has no more of it sent.
import { widestForm } from "../held-form.js";
import { tailStart } from "../key-refusal.js";
import { privateKeyEnd } from "../redact/match.js";
import { beginningOf, beginsHeld, endsInScheme, foldsHeld, MIN_SECRET } from "../redact/secrets.js";

/** How much new text is gathered before what is held back is read again: an eighth of that, no less than the first and
 *  no more than the second, so a long hold costs about what a short one does. */
const LIVE_GATHER = [48, 512] as const;
/** The most text held back. Past it (a run with no blank, a key block with no end) no more of the answer is sent. */
export const LIVE_HELD_MAX = 64 << 10;

/** How much of a held value's beginning is looked for in what is held back (beginsHeld): the least the matcher finds,
 *  which ordinary text may hold too ("https://"), then enough that only the value itself is likely to have it. */
const BEGUN = [MIN_SECRET, 64] as const;
/** The most characters counted back from the end, about one piece of a redaction (key-refusal.ts ANSWER_PIECE). A value
 *  that may take more, once its first BEGUN[1] stand in the text, ends what is shown of the answer. */
const COUNTED_MAX = 8192;

/** A private key block's BEGIN line, or as much of a BEGIN line as there is yet. */
const BLOCK_HEADER = /^-----BEGIN[ A-Z0-9]*(?:PRIVATE KEY[ A-Z0-9]*-----|-{0,4}$)/;
/** An END line of a key block is no longer than this (redact/match.ts armorEnd). */
const BLOCK_LINE_MAX = 160;
/** Where a private key block that has no whole END line yet begins in `text`, or -1. */
function openBlock(text: string): number {
  const at = text.lastIndexOf("-----BEGIN");
  const header = at < 0 ? null : BLOCK_HEADER.exec(text.slice(at, at + BLOCK_LINE_MAX));
  if (!header) return -1;
  const dashes = text.indexOf("-----", at + header[0].length);
  return dashes < 0 || (text.length - dashes < BLOCK_LINE_MAX && privateKeyEnd(text, at) <= dashes) ? at : -1;
}

/** Takes an answer's text as it comes, and gives what may be shown of it by now, redacted by `redact` (`held`: the
 *  values it cuts). What it gives ends at a blank, where no key's shape goes on (as the pieces of a long answer do,
 *  key-refusal.ts redactedAnswer), before a private key block still being written, and:
 *  - before the text's last characters, in which a held value may have begun: as many as its beginning takes in its
 *    widest spelling (beginningOf, held-form.ts widestForm), or, where that much of it stands in the text (beginsHeld),
 *    as many as its next one (BEGUN) or all of it does. They are counted as the matcher reads them (key-refusal.ts
 *    tailStart): what stands between a value's characters and is nothing to it, blanks or a mark, is not counted;
 *  - only where the text up to there and the rest, redacted apart, are what they are redacted together: nothing that is
 *    cut runs across it. */
export function liveAnswer(redact: (text: string) => string, held: () => readonly string[]): (more: string) => string {
  let values: readonly string[] = [];
  /** Each of them as a set of its own, for beginsHeld. */
  let apart: readonly (readonly string[])[] = [];
  let text = "";
  let fresh = 0;
  let over = false;
  const upTo = (): number => {
    const now = held();
    // One array for one set of values: the matcher keeps what it derives of them by it.
    if (now.length !== values.length || now.some((value, at) => value !== values[at])) {
      values = [...now];
      apart = values.map((value) => [value]);
    }
    const block = openBlock(text);
    if (block === 0) return 0;
    // The next beginning a value could have in the text: the first, the second where one's first stands, then all of
    // each value whose second does (a short one's second is all of it, and a long one beside it has not begun).
    const next = BEGUN.find((most) => !beginsHeld(text, values, most));
    const count = widestForm(values.map((value, at) => beginningOf(value, next ?? (beginsHeld(text, apart[at]!, BEGUN[1]) ? Number.POSITIVE_INFINITY : BEGUN[1]))));
    let end = count > COUNTED_MAX ? 0 : tailStart(text, count, foldsHeld(values));
    if (block > 0) end = Math.min(end, block);
    while (end > 0 && (!/\s/.test(text[end - 1]!) || endsInScheme(text.slice(Math.max(0, end - 16), end)))) end--;
    return Math.max(0, end);
  };
  const next = (): string => {
    const end = upTo();
    if (end === 0) return "";
    const shown = redact(text.slice(0, end));
    if (shown + redact(text.slice(end)) !== redact(text)) return "";
    text = text.slice(end);
    return shown;
  };
  return (more) => {
    if (over) return "";
    text += more;
    fresh += more.length;
    if (fresh < Math.max(LIVE_GATHER[0], Math.min(LIVE_GATHER[1], text.length >> 3))) return "";
    fresh = 0;
    let out = "";
    try {
      out = next();
    } catch {
      over = true;
    }
    if (over || text.length > LIVE_HELD_MAX) (over = true), (text = "");
    return out;
  };
}
