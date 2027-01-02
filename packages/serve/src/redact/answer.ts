// A text cut of held values and secret shapes, read in pieces: what a person, a model or the run's folder is given of it.
// Apart from key-refusal.ts, which hands these on under their old names: the check of a big file loads this in a process
// of its own for each file (workspace/checks-apart.ts), so nothing here may load the models, the providers or the store.
import { widestForm } from "../held-form.js";
import { beginsHeld, endsInScheme, foldsHeld, heldNeedles, MIN_SECRET, redactSecrets, secretShapes } from "./secrets.js";
import { holds, keyPartAcross, type Marks, marksOf, planCutApart, privateKeyEnd, scanned, SECRET_SHAPES, shortRun, shownIn, type Span } from "./match.js";

/** How many texts redacted and withheldWhole have read in this process: a test reads it to see a read of a run's rows
 *  cut only the texts an earlier read had not (store-reads/journal.ts rowCutsOnce). */
export const cutPasses = { count: 0 };

/** The most of a run's error or a tool's output serve ever shows: a Timeline row's text, cut at 2000 characters
 *  (`CAPS.text` in timeline/; a summary and a tool result's preview at 500), which the error box reads too. */
const SHOWN = 2000;

/** How much of a row redacted reads, including a held value that crosses the end of the preview. */
export const redactionWindow = (secrets: readonly string[], shown = SHOWN): number => shown + widestForm(secrets);

/** `text`, a run's error as serve shows it, with no held secret in it: the one rule learning's checker uses
 *  (redact/secrets.ts redactSecrets: each value as written, JSON-escaped, base64 at each offset, hex and percent-encoded,
 *  and secret-shaped text), over `secrets`, the values the server holds and handed its run.
 *
 *  Only the head serve can show is read: SHOWN characters, plus room for the longest held value in its widest encoded
 *  form (held-form.ts widestForm: 9 times it, for a non-ASCII character percent-encoded; JSON's \uXXXX is 6) and 16 more. A key whose start the cut can show
 *  starts before SHOWN, so it ends inside that head and is found whole; one that starts later is never shown. So a long
 *  error costs no more to redact than a short one, whatever it holds. `shown`: a head of another length, for a reader
 *  that is shown more. */
export const redacted = (text: string, secrets: readonly string[], shown = SHOWN): string => redactedRead(text, secrets, shown).made;

/** What a cut made of a text, and whether it cut nothing at all of what it read (`whole`): no value and no shape found in
 *  any form, so what it made is the text's own. */
export type CutRead<T> = { readonly made: T; readonly whole: boolean };

/** Whether `out`, what redactSecrets made of `read`, is all of it: nothing cut in place, nothing withheld. A text that
 *  holds the mark itself says nothing either way, so it counts as cut. */
const uncut = (read: string, out: string): boolean => out === read && !read.includes("[redacted]");

/** redacted, and whether it cut nothing of the head it read, its end past what is shown included. */
export function redactedRead(text: string, secrets: readonly string[], shown = SHOWN): CutRead<string> {
  cutPasses.count++;
  const window = redactionWindow(secrets, shown);
  if (text.length <= window) {
    const out = redactSecrets(text, secrets, Buffer.byteLength(text));
    return { made: out, whole: uncut(text, out) };
  }
  const head = text.slice(0, window);
  const out = redactSecrets(head, secrets, window * 4);
  // A replacement moves what follows it left by at most S characters in all: the shortening, plus 2 for each "[redacted]"
  // (a value of 8 or 9 characters grows into it). So output[0, shown - S) comes from raw text before `shown`, where every
  // key that starts ends inside the window and was found whole; past that, a copy the window cut could come into view.
  const shift = window - out.length + 2 * out.split("[redacted]").length - 2;
  // The window's end is counted as the matcher reads it, whitespace as nothing (tailStart): a costly count, so it is made
  // only where the preview, already cut, still holds something to count for, and holds there only from that end on.
  const preview = out.slice(0, Math.max(0, shown - shift));
  const sure = beginsHeld(preview, secrets, MIN_SECRET) ? Math.min(shown, tailStart(head, window - shown, foldsHeld(secrets))) : shown;
  const begun = sure < shown && beginsHeld(preview.slice(Math.max(0, sure - shift)), secrets, MIN_SECRET);
  const keep = (begun ? sure : shown) - shift;
  return { made: keep <= 0 ? "[redacted]" : `${out.slice(0, keep)}...`, whole: !begun && uncut(head, out) };
}

/** The most of a run's answer one redaction pass reads: learning's redactSecrets restarts after each overlapping match,
 *  so its cost grows with the square of what it reads; pieces this size keep each pass small. */
const ANSWER_PIECE = 8192;

/** The most characters (as match.ts's `scanned` counts them) one read for the head or the tail of a run (peek, tailOf)
 *  visits before it stops and gives undefined, so the caller withholds the text. Each view reads such a read's stretch
 *  from every place its join can start, so padding every view reads apart and shows little of costs it hundreds of
 *  characters per character of the stretch. Checked after each reading (one view's, over one stretch of at most a
 *  piece), so a read visits at most this and one reading more: the costliest reading measured visits 174.8 characters
 *  per character of its stretch (READING in test/fixtures/key-refusal-work.mjs, 175, held by key-refusal.test.mjs). 356
 *  pieces is a ruled budget, not one derived from a measure. The worst cost measured, every view's readings of a stretch read with no sequence open, over the
 *  contract's adversarial texts and the padding the cost test reads, is 392.7 characters per character, on adversarial
 *  padding (every family the views decode, then zero-width spaces). A read that goes over the budget withholds the
 *  text, as it does within a piece of that padding. A run is read only where it is longer than a piece, at most twice
 *  (its head and its tail), so the reads cost at most 2 x (356 + 175) pieces over a piece and one character, about
 *  1,062 per character of the text. That is
 *  over the matcher's bound (WORK in test/fixtures/redact-work.mjs) by construction; measured, the reads and the
 *  matcher's own work together stay under it on the texts the reads cost most on (key-refusal-work-<k>.test.mjs). No
 *  read of the tests' prose, JSON and logs reaches it, nor of the padding corpora's texts the matcher shows. Spending
 *  it only ever withholds: a read that stops gives undefined, never a shorter stretch. */
const READ_BUDGET = 356 * ANSWER_PIECE;

/** The stretches a read for `count` characters tries, shortest first: 4 × `count` + 64 characters where that is
 *  shorter than a piece, then a piece; no stretch is longer than a piece. */
function widths(count: number): number[] {
  return 4 * count + 64 < ANSWER_PIECE ? [4 * count + 64, ANSWER_PIECE] : [ANSWER_PIECE];
}

/** What the reads for the head or the tail of a run and past a call's stop (peek, tailOf) have visited in this process,
 *  as match.ts's `scanned` counts it: in all, and the most one read visited. A test reads it to bound the reads' part
 *  of a text's cost. */
export const readCost = { chars: 0, most: 0 };

/** `read`'s result, what it visited counted in readCost. */
function counted<T>(read: () => T): T {
  const before = scanned.chars;
  const out = read();
  const visited = scanned.chars - before;
  readCost.chars += visited;
  readCost.most = Math.max(readCost.most, visited);
  return out;
}

/** How many texts redactedAnswer has read in this process: a test reads it to see a run's view served from what an
 *  earlier view redacted (runs.ts servedOnce). */
export const answerPasses = { count: 0 };

/** `text`, a run's answer as serve serves it (its final answer, or a string in its workflow output), with no held secret
 *  in it, and NEVER cut: an answer is shown whole. The same rule as redacted() (redactSecrets over `secrets`), over the
 *  whole text, read in pieces of about ANSWER_PIECE characters cut at whitespace. No form of a held value redactSecrets
 *  finds as it stands (as written, JSON-escaped, base64, hex) holds whitespace, so a cut there splits none; the one shape
 *  read across whitespace, a Bearer scheme and its token, is never cut between the two (endsInScheme); nor is a private
 *  key block, cut whole by its shape from its BEGIN line to its END line (keyWhole). A run with no
 *  whitespace past a piece is cut at the end of a JSON string in it (never in a URL's user and password), or, a run of
 *  a JSON array's numbers only, after a comma, or after a line break a JSON string writes "\n" (runCut), so compact JSON
 *  reads in pieces too. A run of more than ANSWER_PIECE characters with none of them is no
 *  person's text and is shown as "[redacted]", unread, from where its run starts. A value or a secret shape split across
 *  a cut, or a form only found across pieces, still shows to one pass over the joined pieces (heldIn: holds over
 *  them as they came, and secretShapes over them redacted; with the head of each run left unread, where the rest of a
 *  value split before it would be, and its tail, where the head of a value split after it would be), and then the whole
 *  answer is "[redacted]", as redactSecrets does with a text that still holds a value. So is an answer whose pieces,
 *  as shown, read as a held value together (heldIn reads the text it returns too). A value split inside one piece withholds only that piece, by the piece's own redaction. */
export function redactedAnswer(text: string, secrets: readonly string[]): string {
  if (!text) return text;
  answerPasses.count++;
  const { out, seen, views } = inPieces(text, secrets);
  return heldIn(seen, secrets, out, views, views?.out) ? "[redacted]" : out;
}

/** Whether redactedAnswer withholds a stretch of `text`: "[redacted]" stands for more than a value or a secret shape cut
 *  where it is, so the rest is not all of the text's own words. True of a run past a piece, of a piece no cut in place
 *  clears and of a text withheld whole. For a reader that takes a text whole or not at all (a workflow's step). */
export function withholdsPart(text: string, secrets: readonly string[]): boolean {
  if (!text) return false;
  const { out, seen, withheld } = inPieces(text, secrets);
  // A piece withheld only for a value in an escape's tail (`views`) is withheld too.
  return withheld || heldIn(seen, secrets, out);
}

/** `text`, a call's result as a grader's read shows it (timeline calls, tool_result_text), with no held secret in it:
 *  read in pieces as redactedAnswer reads an answer, each piece redacted, then shown as `show` makes it (the timeline's
 *  scrubUrls), then one pass over the pieces (heldIn). Every check reads the text as it came, redacted, and not only as
 *  shown: shown, a URL's query, fragment and userinfo are cut apart, and a held value in one no longer reads as itself;
 *  what it returns is read too, for a held value its pieces show only together. A piece
 *  never splits a URL (it is cut at whitespace, after a quote, or in a run of numbers), so a piece shows as the whole
 *  text would. Only the head the reader is shown is read: pieces stop once they show more than `shown` characters, and
 *  the pass also reads the text where they stopped (peek), so a value or a shape the stop split is seen whole. Every
 *  character returned was read; the caller cuts it to `shown`. For a bounded result the property-name check reads the
 *  whole text, with the cuts already made and the part after the display stop covered. */
export function redactedCall(text: string, secrets: readonly string[], shown: number, show: (piece: string) => string = (piece) => piece): string {
  if (!text) return text;
  const { out, seen, short, readTo, sourceCuts, sourceTailCuts, views } = inPieces(text, secrets, shown, show);
  // A read that stopped on what it read, before what it shows reached `shown`, ends as a cut does ("...", timeline/util.ts
  // cut), so a reader (the link check) knows it is not whole.
  const result = short ? `${out}...` : out;
  if (heldIn(seen, secrets, result, views, views && (views.short ? `${views.out}...` : views.out))) return "[redacted]";
  const rest: Span = [readTo, text.length];
  if (readTo < text.length && holds(text, heldNeedles(secrets), { cuts: [...sourceCuts, rest], ...(views ? { tailCuts: [...sourceTailCuts, rest] } : {}), propertyNamesOnly: true })) return "[redacted]";
  return result;
}

/** Whether redactSecrets withholds `text` whole: it holds a held value or a secret shape no cut in place takes (split by
 *  whitespace, encoded, written as JSON's \uXXXX escapes). Read whole, never in pieces: the caller bounds what it reads
 *  (a call's arguments or a web call's output: TimelineOptions.holds). `held`: spans of `text` cut in place beside its
 *  own finds, so a value read wholly inside one of them is taken there (sdk/runs.ts withheldParts: a part withheld by
 *  itself). */
export const withheldWhole = (text: string, secrets: readonly string[], held: readonly (readonly [number, number])[] = []): boolean => withheldRead(text, secrets, held).made;

/** withheldWhole, and whether nothing of the text is cut at all. */
export function withheldRead(text: string, secrets: readonly string[], held: readonly (readonly [number, number])[] = []): CutRead<boolean> {
  cutPasses.count++;
  const out = redactSecrets(text, secrets, Number.POSITIVE_INFINITY, held);
  return { made: out === "[redacted]", whole: uncut(text, out) };
}

/** Whether the text a reader is about to be shown (`shown`, what the caller returns) holds a held value, or the joined
 *  pieces still hold one or a secret shape: one a cut split. `shown` is read whole for a held value (holds, one
 *  linear pass): however the pieces were put together, as each was cut or shown, or an unread run's "[redacted]"
 *  between them, no text that reads as a held value is returned (a held value holding "[redacted]", its parts on either
 *  side of a cut in another piece). A value is also looked for in the pieces as they came, joined by line breaks, each
 *  piece's own cuts covering it (holds): a piece's cut can take part of a value split across pieces (a credential
 *  parameter's value cut in place at the end of a piece, the rest of the held value in the next), and the rest then no
 *  longer reads as the value. A piece withheld whole covers all of itself, so a value split inside one piece is that
 *  piece's own redaction's, and only a value no cut covers across pieces (or in the text read past where they stopped)
 *  withholds the text. Each unread run's head and tail are covered (it shows as "[redacted]") and read: its head for
 *  the rest of a value split before it, its tail for the head of a value whose rest comes after it. A shape is looked
 *  for in the pieces each redacted (a shape whole in one is no shape a cut split). A peek too long to read or too
 *  costly (`unread`) withholds the text too. A piece withheld only for a value in an escape's tail covers all of itself
 *  for the values in such tails alone (`tailCuts`): for every other value its own cuts cover it, and what the pieces
 *  would show without such finds (`views`, `viewsShow`) is read as well, so no text is shown for such a find that would
 *  be withheld without it. */
function heldIn(seen: Seen, secrets: readonly string[], shown: string, views?: Views, viewsShow = ""): boolean {
  const needles = heldNeedles(secrets);
  return (
    seen.unread ||
    holds(shown, needles) ||
    holds(seen.raw, needles, { cuts: seen.cuts, ...(views ? { tailCuts: seen.tailCuts } : {}) }) ||
    secretShapes(seen.shapes).length > 0 ||
    (views !== undefined && (holds(viewsShow, needles, { tails: false }) || secretShapes(views.shapes).length > 0))
  );
}

/** What the pieces show, joined, whether that ends short (redactedCall), and each redacted, for the shapes, where a
 *  piece withheld only for a value in an escape's tail (match.ts planCutApart) is cut as it is without that find. */
type Views = { out: string; short: boolean; shapes: string };

/** What the pass after the pieces reads: their text as it came, joined by line breaks (`raw`), with the spans of it the
 *  pieces cut (`cuts`; `tailCuts`, for a value in an escape's tail), and the pieces each redacted, for the shapes
 *  (`shapes`). */
type Seen = { raw: string; cuts: Span[]; tailCuts: Span[]; shapes: string; unread: boolean };
/** A stretch of the text as it came, as the pass reads it, and the spans of it its piece cut. `tail`: it is withheld
 *  only for a value in an escape's tail, and `cuts` are the others. */
type Read = { text: string; cuts: readonly Span[]; tail?: boolean; from?: number; hidden?: Span };

/** `text` read in pieces as redactedAnswer says (pieceEnd), each redacted by itself: what the pieces show, joined, and
 *  what the pass after them reads (heldIn): each piece as it came and the spans its redaction cut, and each piece
 *  redacted, with the head and the tail of each unread run put back (covered, as they came; the head redacted by itself
 *  before its "[redacted]" for the shapes). A run runCut cut that then goes on past a piece with
 *  no place to cut is unread from its start, the pieces of it already read taken back, so no piece shows the head of a
 *  value or a shape the cut split. With `enough`, no piece is read once the pieces show more than `enough` characters,
 *  and the text where they stopped, `hold` characters the matcher sees of it (peek), goes to the pass the same way.
 *  Each piece is redacted, then shown as `show` makes it: `out` is what the pieces show, the pass reads them unshown.
 *  `views`, where a piece is withheld only for a value in an escape's tail: what they show without that find. Where to
 *  stop is counted by that, so such a find never shows text from further on. */
function inPieces(text: string, secrets: readonly string[], enough = Number.POSITIVE_INFINITY, show: (piece: string) => string = (piece) => piece): { out: string; seen: Seen; short: boolean; readTo: number; sourceCuts: Span[]; sourceTailCuts: Span[]; withheld: boolean; views?: Views } {
  const hold = widestForm(secrets);
  const fold = foldsHeld(secrets);
  const out: string[] = [];
  const shapes: string[] = [];
  const reads: Read[] = [];
  // The pieces withheld only for a value in an escape's tail, by their index in `out`.
  const tails = new Set<number>();
  const needles = heldNeedles(secrets);
  let shown = 0;
  let unread = false;
  let withheld = false;
  // The run runCut is cutting: where it starts in `text`, and its first piece's index in `out`.
  let run: { from: number; at: number } | undefined;
  let from = 0;
  // What the reads past a stop and of a run's ends need to know of the text outside them, read once if any is made.
  let marked: Marks | undefined;
  const marks = (): Marks => (marked ??= marksOf(text));
  // Also stops past 4 × `enough` characters read: text that shows as almost nothing (URLs whose queries are elided) is
  // not read to its end. Where it stops, the peek reads on as at any stop.
  while (from < text.length && shown <= enough && from <= 4 * enough) {
    const to = pieceEnd(text, from);
    const raw = text.slice(from, to);
    if (raw.length > ANSWER_PIECE) {
      const start = run?.from ?? from;
      if (run) {
        for (const part of out.splice(run.at)) shown -= part.length;
        for (const at of tails) if (at >= run.at) tails.delete(at);
        shapes.splice(run.at);
        reads.splice(run.at);
      }
      // The run is shown as "[redacted]": its head is read, covered, for the rest of a value split before it, and its
      // tail (tailOf: `hold` characters the matcher sees, at most a piece), covered too, for the head of a value whose
      // rest comes after it. One read, the two joined by a line break, as each piece is one.
      const outside = marks();
      const head = counted(() => peek(text, start, hold, fold, outside));
      const tail = head === undefined ? undefined : counted(() => tailOf(text, start, to, hold, fold, outside));
      if (head === undefined || tail === undefined) unread = true;
      else {
        shapes.push(`${redactSecrets(head, secrets, Buffer.byteLength(head))}[redacted]`);
        const both = `${head}\n${tail}`;
        reads.push({ text: both, cuts: [[0, both.length]], hidden: [start, to] });
      }
      out.push("[redacted]");
      withheld = true;
      shown += "[redacted]".length;
      run = undefined;
    } else {
      const cut = planCutApart(raw, needles, SECRET_SHAPES);
      const part = cut === "whole" ? "[redacted]" : cut.out;
      const tail = cut !== "whole" && cut.tail;
      if (tail) tails.add(out.length);
      withheld ||= cut === "whole" || tail;
      reads.push({ text: raw, cuts: cut === "whole" ? [[0, raw.length]] : cut.spans, tail, from });
      // A piece that ends inside a run (runCut's): its run goes on in the next piece.
      if (to < text.length && /\S/.test(text[to - 1] ?? "") && /\S/.test(text[to] ?? "")) run ??= { from, at: out.length };
      else run = undefined;
      const showsAs = show(part);
      out.push(showsAs);
      shapes.push(part);
      shown += showsAs.length;
    }
    from = to;
  }
  if (from < text.length) {
    // Stopped inside a run runCut cut: the rest of it, to its next whitespace (at most a piece), goes to the pass too.
    const space = run ? text.slice(from, from + ANSWER_PIECE).search(/\s/) : 0;
    scanned.chars += space < 0 ? Math.min(ANSWER_PIECE, text.length - from) : space + 1;
    const runTo = from + (space < 0 ? ANSWER_PIECE : space);
    const outside = marks();
    const ahead = counted(() => peek(text, from, hold, fold, outside));
    if (ahead === undefined) unread = true;
    else {
      const rest = runTo > from + ahead.length ? text.slice(from, runTo) : ahead;
      shapes.push(redactSecrets(rest, secrets, Buffer.byteLength(rest)));
      reads.push({ text: rest, cuts: [] });
    }
  }
  // The reads joined by line breaks, each one's cuts moved to where it stands in the join. The matcher's views read a
  // line break as nothing, so a value whole across two pieces is no form found as it stands there, and is left.
  let raw = "";
  const cuts: Span[] = [];
  const tailCuts: Span[] = [];
  const sourceCuts: Span[] = [];
  const sourceTailCuts: Span[] = [];
  const bounded = from < text.length;
  reads.forEach((read, at) => {
    if (at > 0) raw += "\n";
    const each: [readonly Span[], Span[], Span[]][] = [[read.cuts, cuts, sourceCuts]];
    if (tails.size) each.push([read.tail ? [[0, read.text.length]] : read.cuts, tailCuts, sourceTailCuts]);
    for (const [spans, joined, source] of each) {
      if (bounded && read.hidden) source.push(read.hidden);
      for (const [start, end] of spans) {
        joined.push([raw.length + start, raw.length + end]);
        if (bounded && read.from !== undefined) source.push([read.from + start, read.from + end]);
      }
    }
    raw += read.text;
  });
  const joined = (): Views => {
    const [shows, cutShapes] = [out.join(""), shapes.join("")];
    scanned.chars += shows.length + cutShapes.length;
    return { out: shows, short: bounded && shown <= enough, shapes: cutShapes };
  };
  // Each join read once.
  scanned.chars += raw.length;
  const views = tails.size ? joined() : undefined;
  for (const at of tails) {
    const instead = show("[redacted]");
    shown += instead.length - out[at]!.length;
    out[at] = instead;
    shapes[at] = "[redacted]";
  }
  const { out: shows, short, shapes: cutShapes } = joined();
  return { out: shows, seen: { raw, cuts, tailCuts, shapes: cutShapes, unread }, short, readTo: from, sourceCuts, sourceTailCuts, withheld, ...(views ? { views } : {}) };
}

/** text from `from` on, each run of whitespace in it written short (collapsed), as far as `count` characters every view
 *  of the matcher shows of it (match.ts shownIn: each view's own decoding, join and terminal reading, from each place
 *  its join can start), or all of it where the rest of the text is shorter than the read. So padding any view reads as
 *  nothing (whitespace, a control character, a character that renders as nothing or as a box or a blank, a quote or
 *  JSON's punctuation a join drops, a separator the fold view drops with `fold`, a whole terminal sequence, each as it
 *  stands or encoded) never pushes the rest of a value split before it out of the read: it ends where the view that
 *  shows least has shown `count`, at the furthest of the places each view's `count`th character ends. What stands
 *  outside the read counts too (`marks`, match.ts marksOf): it reads one character more for each backspace after `from`
 *  (one after the read strikes out one inside it), and where `from` may be inside a terminal sequence, each view also
 *  reads the stretch as that sequence's own (shownIn's `open`). Read in each stretch of widths(`count`) in turn.
 *  Undefined, so the caller withholds the text, where a view shows fewer than `count` in a piece of text (a run of
 *  whitespace written short): no redaction pass reads more than a piece; where a backspace in it strikes out what
 *  stands before `from`; and where the read has visited more than READ_BUDGET characters. */
function peek(text: string, from: number, count: number, fold: boolean, marks: Marks): string | undefined {
  let spent = scanned.chars + READ_BUDGET;
  count += marks.backspacesFrom(from);
  const open = marks.openAt(from);
  for (const size of widths(count)) {
    const before = scanned.chars;
    const { stretch, whole } = collapsed(text, from, size, marks);
    // Writing the stretch reads the text once, however much whitespace it skips: that is not the views' to spend.
    spent += scanned.chars - before;
    if (whole) return stretch;
    let end = 0;
    for (const ends of shownIn(stretch, fold, undefined, count, open)) {
      if (scanned.chars > spent || ends === undefined) return undefined;
      if (ends.length < count) {
        end = -1;
        break;
      }
      end = Math.max(end, ends[count - 1]!);
    }
    if (end >= 0) return stretch.slice(0, end);
  }
  return undefined;
}

/** The end of the run text[start, to) the pass reads for the head of a value whose rest comes after the run: a stretch
 *  of its last characters in which every view of the matcher shows `count` characters (match.ts shownIn, with `fold` as
 *  peek's), so padding a view reads as nothing between that head and the run's end never pushes the head out of it. The
 *  run's last widths(`count`) characters in turn, each from the start of an HTML numeric reference it would cut
 *  (referenceStart); the whole run where that reaches its start. As peek's, it reads one character more for each
 *  backspace after `to`, and each view reads a stretch that may start inside a terminal sequence as that sequence's own
 *  too (`marks`). Undefined, so the caller withholds the text, where a view shows fewer than `count` in the run's last
 *  piece, where a backspace in the stretch strikes out what stands before it, or the read has visited more than
 *  READ_BUDGET characters. */
function tailOf(text: string, start: number, to: number, count: number, fold: boolean, marks: Marks): string | undefined {
  const want = Math.min(count, ANSWER_PIECE) + marks.backspacesFrom(to);
  const spent = scanned.chars + READ_BUDGET;
  for (const width of widths(want)) {
    const from = referenceStart(text, start, Math.max(start, to - width));
    if (to - from > ANSWER_PIECE) return undefined;
    if (from === start) return text.slice(start, to);
    const stretch = text.slice(from, to);
    let shows = true;
    for (const ends of shownIn(stretch, fold, undefined, want, marks.openAt(from))) {
      if (scanned.chars > spent || ends === undefined) return undefined;
      if (ends.length < want) {
        shows = false;
        break;
      }
    }
    if (shows) return stretch;
  }
  return undefined;
}

/** Where the last `count` characters of `text` begin, as the view of the matcher that shows least of its end counts them
 *  (match.ts shownIn, with `fold` as peek's, read as tailOf reads a run's end), so what a view reads as nothing between
 *  them moves the place back; 0 where a view shows fewer. For a text still being written (runner/live-answer.ts). */
export function tailStart(text: string, count: number, fold: boolean): number {
  if (text.length <= count) return 0;
  const marks = marksOf(text);
  for (let size = 2 * count; ; size *= 4) {
    const from = referenceStart(text, 0, Math.max(0, text.length - size));
    let start = text.length;
    for (const ends of shownIn(text.slice(from), fold, undefined, Number.POSITIVE_INFINITY, marks.openAt(from))) {
      const before = (ends?.length ?? 0) - count;
      start = before > 0 ? Math.min(start, from + ends![before - 1]!) : 0;
      if (start === 0) break;
    }
    if (start > 0 || from === 0) return start;
  }
}

/** text from `from` on, each run of whitespace written short as every view reads it alike (match.ts shortRun: one
 *  space where it stands outside any terminal sequence and no backspace after it can strike past it), as far as `size`
 *  characters so written (`whole` where that reaches the text's end), and, short of its end, never ending inside an
 *  HTML numeric reference (referenceCut). */
function collapsed(text: string, from: number, size: number, marks: Marks): { stretch: string; whole: boolean } {
  const word = new RegExp(`\\S{1,${size}}`, "y");
  const parts: string[] = [];
  let length = 0;
  let at = from;
  // A run written short that is longer than the room left (many backspaces after it) ends the stretch inside it.
  let cut = false;
  while (at < text.length && length < size) {
    let next = at;
    while ((SPACES.lastIndex = next, SPACES.test(text))) next = SPACES.lastIndex;
    if (next > at) {
      const run = shortRun(text.slice(at, next), marks.backspacesFrom(next));
      cut = run.length > size - length;
      const part = cut ? run.slice(0, size - length) : run;
      parts.push(part);
      length += part.length;
    } else {
      word.lastIndex = at;
      word.test(text);
      next = Math.min(word.lastIndex, at + size - length);
      parts.push(text.slice(at, next));
      length += next - at;
    }
    scanned.chars += next - at;
    at = next;
  }
  const stretch = parts.join("");
  return at >= text.length && !cut ? { stretch, whole: true } : { stretch: stretch.slice(0, referenceCut(stretch)), whole: false };
}

/** What may stand in an HTML numeric reference after its "&": "#", an "x", and digits. */
const IN_REFERENCE = /[#xX0-9A-Fa-f]/;
/** Where `stretch`, cut from a longer text at its end, ends with no numeric reference ("&#", any zeros and digits) cut
 *  at its end: before the "&" of one that runs to its end, else its end. A reference reads any number of zeros, so the
 *  rest of the text can make one character of the digits the stretch reads one by one. */
function referenceCut(stretch: string): number {
  let at = stretch.length;
  while (at > 0 && IN_REFERENCE.test(stretch[at - 1]!)) at--;
  scanned.chars += stretch.length - at + 1;
  return at > 0 && stretch[at - 1] === "&" && stretch[at] === "#" ? at - 1 : stretch.length;
}
/** `at`, or, where a numeric reference that starts in text[start, at) runs to `at`, where it starts (referenceCut). */
function referenceStart(text: string, start: number, at: number): number {
  let k = at;
  while (k > start && IN_REFERENCE.test(text[k - 1]!)) k--;
  scanned.chars += at - k + 1;
  return k > start && text[k - 1] === "&" && text[k] === "#" ? k - 1 : at;
}
/** Whitespace, a bounded step of a run at a time: one match over millions of characters can run out of the engine's stack. */
const SPACES = /\s{1,65536}/y;

/** Where the piece of `text` read from `from` ends: at its last whitespace before ANSWER_PIECE characters; with none, at
 *  runCut's place, else at the next whitespace (a run read as one, or unread past ANSWER_PIECE). Never inside a private
 *  key block (keyWhole). */
function pieceEnd(text: string, from: number): number {
  return keyWhole(text, from, spaceEnd(text, from));
}

/** `end`, the end of the piece read from `from`, or, where a private key block crosses it, where the piece ends instead,
 *  so the block is read whole in one piece and cut whole by its shape: a piece cut inside it would show the rest of its
 *  body in the next piece, where no shape starts. Only the last "-----BEGIN" in the piece (at most a piece back from
 *  `end`) can start a block that crosses it: an earlier one's reading stops at that one's dashes. The piece ends at the
 *  last whitespace before the block's BEGIN line, so the next piece starts with the block; or at the BEGIN line itself
 *  where that whitespace may be inside an earlier block's own BEGIN or END line ("-----" stands between: a JSON string's
 *  line breaks are no whitespace). With none in the piece (the block starts it, a run glued to it), it ends where the
 *  block does, so the block is one piece (or, longer than a piece, one run read as "[redacted]"). */
function keyWhole(text: string, from: number, end: number): number {
  if (end >= text.length) return end;
  const start = Math.max(from, end - ANSWER_PIECE);
  const window = text.slice(start, end);
  const begin = window.lastIndexOf("-----BEGIN");
  scanned.chars += window.length;
  const block = begin < 0 ? -1 : privateKeyEnd(text, start + begin);
  if (block <= end) {
    // A key's lines with no BEGIN line before them: the piece ends where they start, or, started by them, where they end.
    const part = keyPartAcross(text, end, end - start);
    return part ? (part[0] > from ? part[0] : part[1]) : end;
  }
  const before = window.slice(0, begin);
  const space = before.search(/\s\S*$/);
  if (before.includes("-----", space + 1)) return start + begin;
  return space >= 0 ? start + space + 1 : block;
}

/** pieceEnd's place, before keyWhole moves it. */
function spaceEnd(text: string, from: number): number {
  const to = Math.min(text.length, from + ANSWER_PIECE);
  if (to === text.length) return to;
  const head = text.slice(from, to);
  const space = head.search(/\s[^\s]*$/);
  // The search for the piece's last whitespace reads each run of the piece twice at most (to the run's end, then back);
  // the scheme's check after it, as much again.
  scanned.chars += 4 * head.length;
  if (space <= 0) {
    const cut = runCut(text, from, to);
    return cut > from ? cut : runEnd(text, to);
  }
  const end = from + space + 1;
  // A cut after a Bearer scheme would leave its token at the head of the next piece, where no shape reads it (the shape
  // is the scheme, then the token). The cut moves back to the whitespace before the scheme; with none in this piece, the
  // scheme and its token are read as one run, to the next whitespace, as a run with no whitespace is.
  if (!endsInScheme(text.slice(from, end))) return end;
  const before = text.slice(from, end).trimEnd().search(/\s[^\s]*$/);
  return before > 0 ? from + before + 1 : runEnd(text, end);
}

/** The next whitespace in `text` at or after `at`, or its end. */
function runEnd(text: string, at: number): number {
  const next = text.slice(at).search(/\s/);
  scanned.chars += next < 0 ? text.length - at : next + 1;
  return next < 0 ? text.length : at + next;
}

/** Where a run with no whitespace in text[from, to) may be cut, or -1: after the last quote in it that ends a JSON
 *  string (no backslash before it; a comma, colon or closing bracket after it) and is in no URL's authority
 *  (authorities); or, a run of a JSON array's numbers only, after its last comma; or lineCut's. The one secret shape
 *  that may hold a quote is a URL's user and password, so no cut splits a shape, whatever its length: a run with no other
 *  place to cut
 *  is read to its end, or unread from its start. A held value cut there still shows to the pass over the joined pieces
 *  (heldIn), and withholds the text whole. Each search keeps to text[from, to), but for where a URL's authority ends,
 *  which is read once per URL, to the end of its run at most. */
function runCut(text: string, from: number, to: number): number {
  const head = text.slice(from, to);
  // The head read three times: back from its end for each quote, and for a JSON array's numbers twice.
  scanned.chars += 3 * head.length;
  const urls = authorities(text, from, head);
  let url = urls.length - 1;
  for (let at = head.lastIndexOf('"'); at >= 0; at = at > 0 ? head.lastIndexOf('"', at - 1) : -1) {
    // The authority starting last before this quote, the one it could be in: they do not overlap.
    while (url >= 0 && urls[url]![0] >= at) url--;
    const inUrl = url >= 0 && at < urls[url]![1];
    if (!inUrl && (at > 0 ? head[at - 1] : text[from - 1]) !== "\\" && /[,:\]}]/.test(text[from + at + 1] ?? "")) return from + at + 1;
  }
  const comma = head.lastIndexOf(",");
  if (comma > 0 && /^\s?[-+.\deE,[\]{}:]+$/.test(head)) return from + comma + 1;
  return lineCut(text, from, head, urls);
}

/** runCut's place in a run with no quote to cut at: after the last line break in `head` (text from `from`) that a JSON
 *  string writes "\n" (an even number of backslashes before it, so it is no backslash and an "n"), or -1. It is
 *  whitespace in the text the string holds, where that text read by itself is cut: a list of paths, or prose in a script
 *  that writes no spaces. Never in a URL's authority, as a quote; and none where a private key's header stands in
 *  `head`, whose body reads on across such line breaks. */
function lineCut(text: string, from: number, head: string, urls: readonly [number, number][]): number {
  // Read twice: for the header, and back from its end for each line break and the backslashes before it.
  scanned.chars += 2 * head.length;
  if (head.includes("-----BEGIN")) return -1;
  let url = urls.length - 1;
  for (let at = head.lastIndexOf("\\n"); at >= 0; ) {
    let first = from + at;
    while (first > 0 && text[first - 1] === "\\") first--;
    while (url >= 0 && urls[url]![0] >= at) url--;
    if ((from + at - first) % 2 === 0 && !(url >= 0 && at < urls[url]![1])) return from + at + 2;
    const before = first - from - 1;
    at = before >= 0 ? head.lastIndexOf("\\n", before) : -1;
  }
  return -1;
}

/** Each URL authority in `head` (text from `from`) that holds a user and password, as [start, end) in `head`: from its
 *  "://" to the "@" that ends it, past the head's end if need be. One whose first whitespace, "/", "?" or "#" comes
 *  before any "@" (a URL with no password, then the rest of the JSON it is in) holds none, so none of it is kept whole. */
function authorities(text: string, from: number, head: string): [number, number][] {
  const found: [number, number][] = [];
  const stop = /[\s/?#@]/g;
  for (let at = head.indexOf("://"); at >= 0; at = head.indexOf("://", at)) {
    stop.lastIndex = from + at + 3;
    const hit = stop.exec(text);
    const end = (hit?.index ?? text.length) - from;
    // Its authority, from the "://" to the stop (the head's search for "://" counts with runCut's reads).
    scanned.chars += end - at;
    if (hit?.[0] === "@") found.push([at, end]);
    if (end >= head.length) break;
    // Past an "@", on; past any other stop, from the character before it: a "/" may be the first of the next "://".
    at = hit?.[0] === "@" ? end : end - 1;
  }
  return found;
}

/** Whether a number shows a held value. A held value can be all digits (a gateway's key), and a record or a call's
 *  arguments can quote it as a number: one whose digits hold a held value, by the same rule as a string's, is held. A
 *  number can also EQUAL a held value whose text differs from its own (a leading zero, 1e21, a long key read lossy). A
 *  boolean's text is shorter than any held value. */
export function heldNumber(value: number | bigint, secrets: readonly string[]): boolean {
  const text = String(value);
  return redactedAnswer(text, secrets) !== text || secrets.some((secret) => secret.trim() !== "" && Number(secret) === Number(value));
}

/** `value`, a run's workflow output, with redactedAnswer applied to each string and number in it, property NAMES
 *  included (a dictionary field can be keyed by anything a run wrote), its shape kept. Two names of one object that come
 *  out the same would merge one value over the other: that object is withheld whole, as "[redacted]". `cover` is how a
 *  string or a name is covered of `secrets`: a caller that keeps what it covered passes its own. */
export function redactedOutput(value: unknown, secrets: readonly string[], cover: (text: string) => string = (text) => redactedAnswer(text, secrets)): unknown {
  if (typeof value === "string") return cover(value);
  if (typeof value === "number" || typeof value === "bigint") return heldNumber(value, secrets) ? "[redacted]" : value;
  if (Array.isArray(value)) return value.map((item) => redactedOutput(item, secrets, cover));
  if (value && typeof value === "object") {
    const entries = Object.entries(value).map(([key, item]) => [cover(key), redactedOutput(item, secrets, cover)] as const);
    return new Set(entries.map(([key]) => key)).size === entries.length ? Object.fromEntries(entries) : "[redacted]";
  }
  return value;
}

/** `value` as redactedOutput cuts it, read whole first: an object or an array whose JSON holds a held value no cut in
 *  place takes (withheldWhole, whose join view reads its strings joined: one split across two of its fields, or across a
 *  property name and its value) is withheld whole, as "[redacted]", as a call's arguments are (timeline.ts argsOf). A
 *  bigint is read as its digits; a value JSON cannot write is withheld. */
export function redactedOutputWhole(value: unknown, secrets: readonly string[]): unknown {
  if (value !== null && typeof value === "object") {
    let json: string;
    try {
      json = JSON.stringify(value, (_key, item: unknown) => (typeof item === "bigint" ? item.toString() : item));
    } catch {
      return "[redacted]";
    }
    if (withheldWhole(json, secrets)) return "[redacted]";
  }
  return redactedOutput(value, secrets);
}

/** What a thinking or text block may show while it streams: what has streamed so far,
 *  redacted by the same rule as redacted(), less a fixed tail held back until the block ends, when its settled row
 *  replaces this one whole. A key whose head has streamed but not its tail cannot be found by any redactor, and a key
 *  ending inside the tail would show its head. So the tail is the most a held value takes in its widest form (widestForm: 9 times
 *  it, plus 16), and only output that comes from raw text before it is kept: as in redacted(), each replacement moves what
 *  follows it left by at most S characters in all, so output[0, visible - S) comes from raw text before `visible`, where
 *  every key that starts ends inside what was read and was found whole, a key split by a line break among them. At most
 *  SHOWN characters are read past the tail, so a long stream costs no more than a short one. */
export function redactedLive(text: string, secrets: readonly string[]): string {
  const hold = widestForm(secrets);
  const visible = Math.min(SHOWN, text.length - hold);
  if (visible <= 0) return "";
  const window = Math.min(text.length, visible + hold);
  const out = redactSecrets(text.slice(0, window), secrets, window * 4);
  const shift = window - out.length + 2 * (out.split("[redacted]").length - 1);
  const keep = visible - shift;
  return keep <= 0 ? "" : out.slice(0, keep);
}
