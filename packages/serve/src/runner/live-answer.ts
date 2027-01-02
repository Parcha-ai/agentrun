// The text of an answer while the model still writes it, as a person's terminal is sent it (claude-run-screen.ts): in
// whole words, each once nothing it can be the beginning of is cut any more. The end of a text is held back: of a block with
// another after it until that one's text shows whether a held value runs over the two (liveBlocks), of the last one for
// good, as the whole answer follows, redacted whole, and takes the place of its pieces. An answer that is stopped or
// refused has no more of it sent.
import { widestForm } from "../held-form.js";
import { tailStart } from "../key-refusal.js";
import { privateKeyEnd } from "../redact/match.js";
import { beginningOf, beginsHeld, endsInScheme, foldsHeld, MIN_SECRET } from "../redact/secrets.js";
import { coveredEdges, headsOf } from "./redact.js";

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
  return liveText(redact, held).more;
}

/** liveAnswer (`more`), and what it holds back by now, as it came (`rest`): undefined once no more is sent. */
function liveText(redact: (text: string) => string, held: () => readonly string[]): { more(more: string): string; rest(): string | undefined } {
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
  const more = (more: string): string => {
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
  return { more, rest: () => (over ? undefined : text) };
}

/** The least of 1 to `most` that `is` holds for, every greater one too, or 0 where it holds for none. Read from the small
 *  end on, so a find near it costs little. */
function least(most: number, is: (n: number) => boolean): number {
  let low = 0;
  let high = Math.min(MIN_SECRET, most);
  while (!is(high)) {
    if (high === most) return 0;
    low = high;
    high = Math.min(high * 2, most);
  }
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (is(middle)) high = middle;
    else low = middle;
  }
  return high;
}

const LETTER = /^[a-z0-9]$/;
/** Where a value may have begun in `text` that the text stopped in, or -1: where its first MIN_SECRET characters stand, in
 *  any form the matcher finds (beginsHeld). One written as it is that goes on in another letter than the value's is passed
 *  over ("https://"): no form puts one letter for another. `alone`: the value as a set of its own. */
function begunIn(text: string, alone: readonly [string]): number {
  const [value] = alone;
  for (let at = 0; at < text.length; at++) {
    const rest = text.slice(at);
    const to = least(rest.length, (n) => beginsHeld(rest.slice(0, n), alone, MIN_SECRET));
    if (to === 0) return -1;
    at += to - least(to, (n) => beginsHeld(rest.slice(to - n, to), alone, MIN_SECRET));
    let same = 0;
    while (same < value.length && text[at + same] === value[same]) same++;
    const here = (text[at + same] ?? "").toLowerCase();
    const its = (value[same] ?? "").toLowerCase();
    if (same < MIN_SECRET || !LETTER.test(here) || !LETTER.test(its) || here === its) return at;
  }
  return -1;
}

/** The text of an answer that was stopped, `text` as the redactor left it (a private key block with no end is covered by
 *  then), as a person's terminal is sent it: to its end, or, where a value of `held` had begun there, to the last blank
 *  before that. Each is looked for in as many of the last characters as its widest spelling takes (tailStart), as what
 *  began before them is over. Fewer than MIN_SECRET characters of a value are not known for one. */
export function stoppedText(text: string, held: readonly string[]): string {
  if (!beginsHeld(text, held, MIN_SECRET)) return text;
  let end = text.length;
  for (const value of held) {
    if (value.length < MIN_SECRET) continue;
    const alone = [value] as const;
    const from = tailStart(text, widestForm(alone), foldsHeld(alone));
    const at = begunIn(text.slice(from), alone);
    if (at >= 0) end = Math.min(end, from + at);
  }
  if (end < text.length) while (end > 0 && !/\s/.test(text[end - 1]!)) end--;
  return text.slice(0, end);
}

/** Reads an answer's text over its blocks for a value of `values`, as written, that runs over an edge between two:
 *  `edge` says a block ends here, `reads` takes the text that follows, up to where none can any more. Each answers whether
 *  one still may: a value's beginning before the last edge, or before the end of one that runs over it, goes on. */
function edgeReader(values: readonly string[]): { edge(): boolean; reads(text: string): boolean } {
  const heads = values.map(headsOf);
  /** How much of each value's head the text read ends in. */
  const stands = new Int32Array(values.length);
  let read = 0;
  let until = 0;
  const open = (): boolean => {
    for (let n = 0; n < values.length; n++) if (stands[n]! > 0 && read - stands[n]! < until) return true;
    return false;
  };
  const take = (code: number): void => {
    read++;
    for (let n = 0; n < values.length; n++) {
      const value = values[n]!;
      let fits = stands[n]!;
      while (fits > 0 && code !== value.charCodeAt(fits)) fits = heads[n]![fits - 1]!;
      if (code === value.charCodeAt(fits)) fits++;
      if (fits === value.length) {
        if (read - fits < until) until = read;
        fits = heads[n]![fits - 1]!;
      }
      stands[n] = fits;
    }
  };
  return {
    edge: () => ((until = read), open()),
    reads: (text) => {
      let may = open();
      for (let at = 0; at < text.length && (may || until === 0); at++) take(text.charCodeAt(at)), (may = open());
      return may;
    },
  };
}

/** The blocks of text of one answer being written, by their place in it: takes a block's text as it comes, and gives what
 *  may be shown by now, of which block, in order. Each block is a text of its own (liveAnswer). Its end, held back there,
 *  waits for the next block's text, and that text for as long as it goes on as a held value begun before it does; then
 *  both go on, a value that runs over them covered in each as the whole answer's are (redact.ts coveredEdges). Text that
 *  comes for a block another has followed is not shown: the whole answer has it. `whole`: the blocks so far went out
 *  whole (Claude Code says each block in a message of its own), so no more is sent of them, and their text is only read
 *  for a value that goes on in the next. `before`: the end of what was said before this answer. */
export function liveBlocks(redact: (text: string) => string, held: () => readonly string[], before = ""): { more(at: number, more: string): { at: number; text: string }[]; whole(): void } {
  /** The blocks that ended and wait, each with its end; `quiet`: one no more is sent of. */
  let ended: { at: number; text: string; quiet: boolean }[] = [];
  /** The block being written: `raw`, its last LIVE_HELD_MAX characters at least; `waits`, its text while it waits. */
  let now: { at: number; live: ReturnType<typeof liveText>; raw: string; waits: string; whole: boolean } | undefined;
  let values: readonly string[] = [];
  let edges: ReturnType<typeof edgeReader> | undefined;
  let waiting = false;
  if (before) {
    ended.push({ at: -1, text: before, quiet: true });
    values = held().filter((value) => value.length >= MIN_SECRET);
    edges = edgeReader(values);
    edges.reads(before);
    waiting = edges.edge();
    if (!waiting) (ended = []), (edges = undefined);
  }
  /** The block being written ends: its end waits, read up to the edge after it. */
  const end = ({ at, live, raw, waits, whole }: NonNullable<typeof now>): void => {
    if (waiting) ended.push({ at, text: waits, quiet: whole });
    else {
      const rest = live.rest();
      ended.push({ at, text: rest ?? raw.slice(-LIVE_HELD_MAX), quiet: whole || rest === undefined });
      values = held().filter((value) => value.length >= MIN_SECRET);
      edges = edgeReader(values);
      edges.reads(ended[0]!.text);
    }
    edges!.edge();
    waiting = true;
  };
  const whole = (): void => {
    for (const one of ended) one.quiet = true;
    if (now) now.whole = true;
  };
  const more = (at: number, more: string): { at: number; text: string }[] => {
    if (!more || (now && (at < now.at || (at === now.at && now.whole)))) return [];
    if (now?.at !== at) {
      if (now) end(now);
      now = { at, live: liveText(redact, held), raw: "", waits: "", whole: false };
    }
    const block = now!;
    block.raw += more;
    if (block.raw.length > 2 * LIVE_HELD_MAX) block.raw = block.raw.slice(-LIVE_HELD_MAX);
    const out: { at: number; text: string }[] = [];
    let given = more;
    if (waiting) {
      block.waits += more;
      if (edges!.reads(more)) return [];
      const texts = [...ended.map((one) => one.text), block.waits];
      const covered = coveredEdges(texts, values) ?? texts;
      given = covered.at(-1)!;
      for (const [n, one] of ended.entries()) {
        if (one.quiet) continue;
        try {
          out.push({ at: one.at, text: redact(covered[n]!) });
        } catch {
          // Nothing more of that block is sent: the whole answer has it, or its shape.
        }
      }
      (ended = []), (edges = undefined), (waiting = false), (block.waits = "");
    }
    out.push({ at, text: block.live.more(given) });
    return out.filter((one) => one.text !== "");
  };
  return { more, whole };
}
