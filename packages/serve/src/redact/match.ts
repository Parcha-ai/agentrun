// The one matcher served text is redacted with (redact/secrets.ts redactSecrets and redactLearned run on it): the secret
// and bank shapes as scanners, the held values' forms found as they stand, and the whole-text check over the views a
// value can hide in (whitespace gone, NFKC, percent-decoded, folded, a JSON text's strings joined). Shape scans start
// at known prefixes. A scan of an unbounded run advances past it. A format regex reads only a bounded run of that
// format's characters. The money regexes only start at their named words, each reading a bounded head and one run of
// digits. The work grows in proportion to the length of the text.
//
// The whole-text check reads the text as it came, never the text after its cut: a cut can hide part of a held value
// (a credential parameter's value cut in place, the rest of the held value past a line break), and the rest would then
// read as no value at all. A held value found in a view is cut only when every character the view read of it comes
// from text a cut covers; otherwise the text is withheld whole.

import { CREDENTIAL_FORMATS, literalPrefixes, type NamedFormat, type ShapeRow, SHAPE_ROWS } from "./shapes.js";

export type Span = [start: number, end: number];

/** The characters the redaction pipeline has visited in this process: the text each prefix search passes over, each
 *  run read, each guard read back (the shape scanners); each form, hex, folded and plain needle's search, and the text
 *  it passes over (find); each view built (its special characters found, its blanks, its decoders' reads, its non-ASCII
 *  stretches squeezed, each cut its cover passes), lowered and flattened; each covered stretch a find in a view is
 *  checked against (coveringFrom); the finds merged and the text cut; and
 *  key-refusal.ts's reads of a text in pieces. A test sets it to 0, redacts, and reads it: a stage that read again from
 *  the start at each find would count the text once per find. */
export const scanned = { chars: 0 };

// ---- Character classes, as the regexes they replace wrote them.

/** JavaScript's \s. */
function isSpace(code: number): boolean {
  if (code < 128) return code === 32 || (code >= 9 && code <= 13);
  return code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a) || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff;
}

type Class = (code: number) => boolean;

const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const DIGIT = "0123456789";
const ALNUM = UPPER + LOWER + DIGIT;

const tableOf = (chars: string): Uint8Array => {
  const table = new Uint8Array(128);
  for (const char of chars) table[char.charCodeAt(0)] = 1;
  return table;
};
/** The ASCII characters `chars`. */
const only = (chars: string): Class => {
  const table = tableOf(chars);
  return (code) => code < 128 && table[code] === 1;
};
/** Any character but whitespace and `chars`. */
const allBut = (chars: string): Class => {
  const table = tableOf(chars);
  return (code) => (code < 128 ? table[code] === 0 : true) && !isSpace(code);
};

const WORD = only(`${ALNUM}_`);
const ALNUM_CLASS = only(ALNUM);
const PART = only(`${ALNUM}_-`);
const isDigit = (code: number) => code >= 48 && code <= 57;

// ---- Reading.

/** A terminal's colour code (`ESC[1;32m`, and the `ESC[K` grep writes after its own) at a text's end, its ESC as it is or
 *  as JSON writes it. COLOUR_MAX: the longest read. */
const COLOUR_CODE = /(?:\u001b|\\u001[bB])\[[\d;]{0,40}[mK]$/;
const COLOUR_MAX = 48;

/** Whether a word can start at `at`: at the text's start, after a character not of `cls`, or after a JSON escape, which
 *  ends in a letter or digit that is not the text's (`\n`, `\t`, `\u001f`), or after a terminal's colour code, whose last
 *  letter is not either. An escaped character of `cls` (`\u0061`) is that character. Any number of backslashes counts:
 *  JSON inside a JSON string writes a line break with two of them. */
function wordStart(text: string, at: number, cls: Class): boolean {
  scanned.chars += 1;
  if (at === 0 || !cls(text.charCodeAt(at - 1))) return true;
  scanned.chars += 6;
  if (text[at - 2] === "\\") return "nrtbf".includes(text[at - 1]!);
  if (/[[;\d][mK]$/.test(text.slice(Math.max(0, at - 2), at))) {
    scanned.chars += COLOUR_MAX;
    if (COLOUR_CODE.test(text.slice(Math.max(0, at - COLOUR_MAX), at))) return true;
  }
  const escaped = /^\\u([0-9a-f]{4})$/i.exec(text.slice(Math.max(0, at - 6), at));
  return escaped !== null && !cls(Number.parseInt(escaped[1]!, 16));
}

/** Where the run of `cls` starting at `from` ends. */
function run(text: string, from: number, cls: Class): number {
  let at = from;
  while (at < text.length && cls(text.charCodeAt(at))) at++;
  scanned.chars += at - from + 1;
  return at;
}

/** Whether `count` characters of `cls` start at `from`. */
function fixed(text: string, from: number, count: number, cls: Class): boolean {
  let at = from;
  while (at < text.length && at - from < count && cls(text.charCodeAt(at))) at++;
  scanned.chars += at - from + 1;
  return at - from === count;
}

/** The next place `prefix` stands in `hay` at or after `from`. */
function seek(hay: string, prefix: string, from: number): number {
  const at = hay.indexOf(prefix, from);
  scanned.chars += (at < 0 ? hay.length : at + prefix.length) - from;
  return at < 0 ? Number.POSITIVE_INFINITY : at;
}

/** Where `needle` next stands in `hay` at or after `from`, or -1: a needle's search, counted as seek counts a prefix's. */
function find(hay: string, needle: string, from: number): number {
  const at = hay.indexOf(needle, from);
  scanned.chars += Math.max(0, (at < 0 ? hay.length : at + needle.length) - from);
  return at;
}

// ---- Many needles in one pass.

/** A set of needles as maybeIn looks for them together (Wu and Manber's search): a window of `size` characters, the most
 *  that each of them has (at most WINDOW_MOST), moves over the text. The BLOCK characters at its end say how far it can
 *  move (`shift`) with no needle's first `size` characters passed over; where that is nothing, the needles whose first
 *  `size` characters end in a block of that hash (`heads`, then `next`) are each compared in place. A needle shorter
 *  than WINDOW_LEAST is not among them: it is always one that may stand (`always`). */
type Together = { readonly size: number; readonly mask: number; readonly headMask: number; readonly shift: Uint8Array; readonly heads: Int32Array; readonly next: Int32Array; readonly always: Uint8Array };
const BLOCK = 4;
const WINDOW_LEAST = 8;
const WINDOW_MOST = 16;
/** The fewest needles looked for together: one pass costs about what this many searches for one needle each do. */
const TOGETHER_LEAST = 8;
/** The bits blockAt's hash keeps, so the most places a table of blocks has. */
const TABLE_BITS = 20;
const blockAt = (text: string, at: number, mask: number): number =>
  (Math.imul(text.charCodeAt(at) ^ (text.charCodeAt(at + 1) << 8) ^ (text.charCodeAt(at + 2) << 16) ^ (text.charCodeAt(at + 3) << 24), 0x9e3779b1) >>> (32 - TABLE_BITS)) & mask;

function togetherOf(needles: readonly string[]): Together {
  const always = Uint8Array.from(needles, (needle) => (needle.length < WINDOW_LEAST ? 1 : 0));
  const size = needles.reduce((least, needle) => (needle.length < WINDOW_LEAST ? least : Math.min(least, needle.length)), WINDOW_MOST);
  // Four to eight places for each block kept, so most of a text's blocks meet none of them (a byte each, 1 MiB at
  // most).
  const mask = 2 ** Math.min(TABLE_BITS, Math.ceil(Math.log2(needles.length * (size - BLOCK + 1))) + 2) - 1;
  const headMask = 2 ** Math.min(TABLE_BITS, Math.ceil(Math.log2(needles.length)) + 1) - 1;
  const shift = new Uint8Array(mask + 1).fill(size - BLOCK + 1);
  const heads = new Int32Array(headMask + 1).fill(-1);
  const next = new Int32Array(needles.length);
  for (const [index, needle] of needles.entries()) {
    if (always[index]) continue;
    for (let at = 0; at + BLOCK <= size; at++) {
      const block = blockAt(needle, at, mask);
      shift[block] = Math.min(shift[block]!, size - BLOCK - at);
    }
    const last = blockAt(needle, size - BLOCK, mask);
    next[index] = heads[last & headMask]!;
    heads[last & headMask] = index;
  }
  return { size, mask, headMask, shift, heads, next, always };
}

/** Each large set of needles made ready, by its array, which nothing changes once it is made (Needles). */
const TOGETHER = new WeakMap<readonly string[], Together>();

/** Those of `needles` that may stand in `hay`, in their order: every one that does, so a search for each of these finds
 *  all that a search for each of `needles` does. A few are all handed back unread; many are looked for together, in one
 *  read of the text. Where the needles compared in place come to more than the text itself (a text made of their first
 *  characters), all are handed back, so a text costs at most about two reads more than those searches. */
export function maybeIn(hay: string, needles: readonly string[]): readonly string[] {
  if (needles.length < TOGETHER_LEAST) return needles;
  let together = TOGETHER.get(needles);
  if (!together) {
    try {
      together = togetherOf(needles);
    } catch {
      // Not made ready (no memory left for its tables): each is searched for alone, none left out.
      return needles;
    }
    TOGETHER.set(needles, together);
  }
  const { size, mask, headMask, shift, heads, next, always } = together;
  const may = always.slice();
  // The text read once, then each needle compared.
  scanned.chars += hay.length;
  let left = hay.length;
  for (let end = size; end <= hay.length; ) {
    const block = blockAt(hay, end - BLOCK, mask);
    const move = shift[block]!;
    if (move > 0) {
      end += move;
      continue;
    }
    for (let index = heads[block & headMask]!; index >= 0; index = next[index]!) {
      // One found already is passed over, which counts too: a text can meet it again at every character. One compared
      // counts the characters read of it: most differ at their first, however long they are.
      const needle = needles[index]!;
      let same = 0;
      if (!may[index]) while (same < needle.length && needle.charCodeAt(same) === hay.charCodeAt(end - size + same)) same++;
      scanned.chars += same + 1;
      left -= same + 1;
      if (left < 0) return needles;
      if (same === needle.length) may[index] = 1;
    }
    end++;
  }
  return needles.filter((_, index) => may[index] === 1);
}

/** `text` with A-Z lowered and nothing else changed, so each offset is the same in both. */
export const asciiLower = (text: string): string => (NOT_ASCII.test(text) ? text.replace(/[A-Z]+/g, (upper) => upper.toLowerCase()) : text.toLowerCase());
/** A character past ASCII, which toLowerCase can change (the Kelvin sign to "k") or make longer. */
const NOT_ASCII = /[^\u0000-\u007f]/;

// ---- Shapes.

/** What a scan of one start found: the span it matched (start -1 for none), and where the search for the next prefix
 *  goes on. */
type Found = { start: number; end: number; next: number };
const none = (next: number): Found => ({ start: -1, end: -1, next });

/** A secret's shape as a scanner: its prefixes (found as written, or in the text lowered with `ci`), and what reads on
 *  from one. Each scan says where the next start is looked for: past the run it read, less the prefix's length but one,
 *  as a prefix can start in a run's last characters and end past it; a start inside the run is not read again, as it
 *  ends where the run does and is no longer than this one. Where a shape's run can hold its own prefix and start a
 *  different run (a Bearer scheme inside a token), its scan says so. */
export type Shape = {
  readonly kind: string;
  readonly prefixes: readonly string[];
  /** What else it starts with, found together in one pass over the text; the scan is given what was found. */
  readonly parts?: RegExp;
  readonly ci?: boolean;
  readonly credential?: string;
  readonly scan: (text: string, at: number, prefix: string) => Found;
};

/** A prefix, then a run of `cls` of at least `min` characters to the end of that run. */
const prefixRun = (kind: string, prefixes: readonly string[], cls: Class, min: number, guard?: (text: string, at: number) => boolean): Shape => ({
  kind,
  prefixes,
  scan(text, at, prefix) {
    if (guard && !guard(text, at)) return none(at + 1);
    const from = at + prefix.length;
    const end = run(text, from, cls);
    const next = end - (prefix.length - 1);
    return end - from >= min ? { start: at, end, next } : none(next);
  },
});

/** A prefix, then exactly `count` characters of `cls`. */
const prefixFixed = (kind: string, prefixes: readonly string[], cls: Class, count: number): Shape => ({
  kind,
  prefixes,
  scan: (text, at, prefix) => (fixed(text, at + prefix.length, count, cls) ? { start: at, end: at + prefix.length + count, next: at + 1 } : none(at + 1)),
});

const PRIVATE_KEY_TYPE = only(` ${UPPER}${DIGIT}`);
/** Where a private key block's armor line at `at` ends, past its closing "-----", or -1. Its opening ("-----BEGIN" or
 *  "-----END", `head` characters) is already read; then its key type (RSA, EC, OPENSSH, ENCRYPTED, an armored key's
 *  "PGP ... BLOCK"), at most 64 characters each side of "PRIVATE KEY", then "-----". It reads at most 140 characters,
 *  and 11 at each place "PRIVATE KEY" may stand. */
function armorEnd(text: string, at: number, head: number): number {
  const from = at + head;
  let end = from;
  while (end < text.length && end - from < 140 && PRIVATE_KEY_TYPE(text.charCodeAt(end))) end++;
  scanned.chars += end - from + 1;
  const length = end - from;
  if (length >= 140 || !text.startsWith("-----", end)) return -1;
  for (let i = Math.max(0, length - 75); i <= Math.min(64, length - 11); i++) {
    scanned.chars += 11;
    if (text.startsWith("PRIVATE KEY", from + i)) return end + 5;
  }
  return -1;
}

/** The most characters between a key's header and its END line, and the most base64 characters on a body line. */
const KEY_BODY_MAX = 16384;
/** The most lines of a key's body read when no END line is in reach. */
const KEY_LINES = 1024;
/** The most characters of a legacy PEM's or armored key's header line after its colon. */
const KEY_HEADER_MAX = 256;
const KEY_BASE64 = only(`${ALNUM}+=`);
/** A header line's text: any character but a line break, a backslash, a quote or a "<". */
const KEY_HEADER_TEXT: Class = (code) =>
  code !== 10 && code !== 13 && code !== 92 && code !== 34 && code !== 39 && code !== 60;
const KEY_HEADER_WORDS = ["Proc-Type:", "DEK-Info:", "Version:", "Comment:"];

/** How many backslashes stand at `at`, at most 9 read: an escape takes 1 to 8 (a string four deep); 9 is too many. */
function backslashes(text: string, at: number): number {
  let end = at;
  while (end < text.length && end - at < 9 && text.charCodeAt(end) === 92) end++;
  scanned.chars += end - at + 1;
  return end - at;
}

/** Where an escape at `at` of one of `chars`, after 1 to 8 backslashes, ends, or -1. */
function escapeEnd(text: string, at: number, chars: string): number {
  const count = backslashes(text, at);
  const ok = count >= 1 && count <= 8 && at + count < text.length && chars.includes(text[at + count]!);
  return ok ? at + count + 1 : -1;
}

/** Where each spelling of a line break at `at` ends, in the order the key's reading tries them: CRLF, then CR alone;
 *  LF; an escaped CR followed by an escaped LF, then the CR alone; an escaped LF. */
function keyBreaks(text: string, at: number): number[] {
  if (at >= text.length) return [];
  scanned.chars += 2;
  const code = text.charCodeAt(at);
  if (code === 13) return text.charCodeAt(at + 1) === 10 ? [at + 2, at + 1] : [at + 1];
  if (code === 10) return [at + 1];
  if (code !== 92) return [];
  const count = backslashes(text, at);
  if (count > 8) return [];
  const after = text[at + count];
  if (after === "n") return [at + count + 1];
  if (after !== "r") return [];
  const lf = escapeEnd(text, at + count + 1, "n");
  return lf >= 0 ? [lf, at + count + 1] : [at + count + 1];
}

/** Where the blanks at `at` end: spaces, tabs and escaped tabs. */
function keyBlanks(text: string, at: number): number {
  let end = at;
  for (;;) {
    const code = text.charCodeAt(end);
    scanned.chars += 1;
    if (code === 32 || code === 9) end++;
    else if (code !== 92) return end;
    else {
      const tab = escapeEnd(text, end, "t");
      if (tab < 0) return end;
      end = tab;
    }
  }
}

/** Where the base64 at `at` ends: at most KEY_BODY_MAX of its characters, each a letter, a digit, "+", "=" or a "/"
 *  (maybe escaped, "\/"). */
function keyBase64(text: string, at: number): number {
  let end = at;
  for (let count = 0; count < KEY_BODY_MAX; count++) {
    const code = text.charCodeAt(end);
    scanned.chars += 1;
    if (KEY_BASE64(code) || code === 47) end++;
    else if (code !== 92) return end;
    else {
      const slash = escapeEnd(text, end, "/");
      if (slash < 0) return end;
      end = slash;
    }
  }
  return end;
}

/** Where a legacy PEM's or armored key's header line at `at` ends ("Proc-Type:", "DEK-Info:", "Version:" or "Comment:",
 *  then at most KEY_HEADER_MAX characters of its text), or -1. */
function keyHeaderLine(text: string, at: number): number {
  for (const word of KEY_HEADER_WORDS) {
    scanned.chars += word.length;
    if (!text.startsWith(word, at)) continue;
    const from = at + word.length;
    let end = from;
    while (end < text.length && end - from < KEY_HEADER_MAX && KEY_HEADER_TEXT(text.charCodeAt(end))) end++;
    scanned.chars += end - from + 1;
    return end;
  }
  return -1;
}

/** Whether a body line may end at `at`: a line break or a closing quote (either maybe escaped), a tag's "<", the text's
 *  end. */
function keyLineEnds(text: string, at: number): boolean {
  if (at >= text.length) return true;
  scanned.chars += 1;
  const code = text.charCodeAt(at);
  if (code === 10 || code === 13 || code === 34 || code === 39 || code === 60) return true;
  return code === 92 && escapeEnd(text, at, `rn"'`) >= 0;
}

/** Where a body line at `at` ends, or -1: blanks, then base64, or a header line, or nothing, then blanks, at a place a
 *  line may end. Each is tried in that order and the first that ends at such a place is the line. */
function keyLine(text: string, at: number): number {
  const start = keyBlanks(text, at);
  const base64 = keyBase64(text, start);
  if (base64 > start) {
    const end = keyBlanks(text, base64);
    if (keyLineEnds(text, end)) return end;
  }
  const header = keyHeaderLine(text, start);
  if (header >= 0) {
    const end = keyBlanks(text, header);
    if (keyLineEnds(text, end)) return end;
  }
  return keyLineEnds(text, start) ? start : -1;
}

/** Where a line break at `at` and the body line after it end, the break's spellings tried in order, or -1. */
function keyNextLine(text: string, at: number): number {
  for (const start of keyBreaks(text, at)) {
    const end = keyLine(text, start);
    if (end >= 0) return end;
  }
  return -1;
}

/** Where the END line of a block whose header ends at `header` ends, or -1: the first "-----" after the header, at most
 *  KEY_BODY_MAX characters on, must start one. The search stops at that "-----", so a reading from one header never
 *  passes the next header's dashes. */
function keyEndLine(text: string, header: number): number {
  const dashes = find(text, "-----", header);
  if (dashes < 0 || dashes - header > KEY_BODY_MAX) return -1;
  scanned.chars += 3;
  return text.startsWith("-----END", dashes) ? armorEnd(text, dashes, 8) : -1;
}

/** Where the body lines after a header that ends at `header` end, or -1 when not even an empty line stands there: a
 *  first line (after a line break, or glued to the header), then at most KEY_LINES - 1 more, each after a line break,
 *  as long as one follows. */
function keyBodyLines(text: string, header: number): number {
  let end = keyNextLine(text, header);
  if (end < 0) end = keyLine(text, header);
  for (let lines = 1; end >= 0 && lines < KEY_LINES; lines++) {
    const next = keyNextLine(text, end);
    if (next < 0) break;
    end = next;
  }
  return end;
}

/** A private key block, whole: its BEGIN line through its body to its END line, the key itself, not its header alone (a
 *  cut read serves a run's whole file). Ported from #3617's rule, one regex there, read here by hand with every
 *  character counted.
 *  - With its END line within KEY_BODY_MAX characters, all between is cut, whatever wraps the body's lines (a code
 *    string literal on each, a "#" or ">" before each, an XML or HTML line break, an escape, an armored key's headers):
 *    the body is any character but a "-" that starts "-----", so the END line can only start at the first "-----"
 *    after the header, and the reading from one header stops there.
 *  - With no END line in reach (a key cut short, one past the bound, one the edge of a window key-refusal.ts reads
 *    crosses), it is cut through its body's lines: the first maybe glued to its header, at most KEY_LINES in all. A
 *    line break is LF, CRLF or CR, or one escaped in a quoted string ("\n", "\r\n", "\\n" in a string within a string:
 *    at most 8 backslashes, four strings deep). A line is blanks (a space, a tab, or an escaped tab), then base64 of at
 *    most KEY_BODY_MAX characters (its slashes maybe escaped, "\/"), or a legacy PEM's or armored key's header
 *    (Proc-Type, DEK-Info, Version, Comment) of at most KEY_HEADER_MAX after its colon, or nothing (a blank line), then
 *    blanks; it ends at a line break or a closing quote (either maybe escaped), an XML or HTML tag's "<", or the text's
 *    end. Text after the body that is no such line (prose, a field) stays.
 *  - A header with not even an empty line after it (prose on its line, another header glued to it) is cut alone, as
 *    the header shape before this one cut it.
 *  - Lines of a body with no BEGIN line before them are cut from the key's own first bytes (keyFromStart), or up from its
 *    END line, which stays (keyTail). Lines from a body's middle alone are any base64, and stay.
 *  A block read whole or through its lines reads on from its end: a "-----BEGIN" inside it can only stand in a header
 *  line's text, already cut. Each part is bounded, a line break's spellings try the line after it at most three times,
 *  and the search for the END line stops at the next "-----": the reading stays linear. */
const PRIVATE_KEY: Pick<Shape, "scan"> = {
  scan(text, at, prefix) {
    if (prefix === "-----END") {
      const lines = armorEnd(text, at, 8) < 0 ? undefined : keyTail(text, at);
      return lines ? { start: lines[0], end: lines[1], next: at + 1 } : none(at + 1);
    }
    if (prefix !== "-----BEGIN") {
      const part = keyFromStart(text, at, prefix);
      return part ? { start: part[0], end: part[1], next: part[1] } : none(at + 1);
    }
    const header = armorEnd(text, at, 10);
    if (header < 0) return none(at + 1);
    const whole = keyEndLine(text, header);
    if (whole >= 0) return { start: at, end: whole, next: whole };
    const lines = keyBodyLines(text, header);
    return lines >= 0 ? { start: at, end: lines, next: lines } : { start: at, end: header, next: at + 1 };
  },
};

/** The fewest base64 characters of a key's body cut with no BEGIN line before them, and the most characters before a body
 *  line's base64 on its line (a line's number, a path and a number, a diff's sign, a quote). */
const KEY_PART_MIN = 16;
const KEY_LEAD_MAX = 128;
/** A line's lead with its numbers and blanks alike, so two lines' leads compare equal ("     9→" and "    10→"). */
const leadOf = (lead: string): string => lead.replace(/\d+/g, "0").replace(/[ \t]+/g, " ").replace(/^ /, "").replace(/[:-]/g, ":");
/** What of a lead is inside its last quote: a quoted string's first line has the string's own beginning before that. */
const quotedLead = (lead: string): string => /["'`]([^"'`]*)$/.exec(lead)?.[1] ?? lead;
/** What a tool or a source file puts before a line, whatever stood before the one above it: a path and a number, a line's
 *  number, a diff's or a quote's sign, a quote. It ends before a digit or a "+", which may be the line's own first. */
const KEY_LEAD = /(?:[^\s:"'`\\]{1,100}[:-]\d{1,7}[:-])?(?:(?!-----)[ \t\d:>|→+"'`-]|\\{1,8}(?:["'t]|u2192)){0,24}(?<![\d+])/y;
/** Base64 this long is no word: such a run is a body line also where more text follows it on its line. */
const KEY_LINE_SURE = 40;

/** Where the line break that ends at `at` starts (LF, CRLF or CR, or one escaped in a quoted string), or `at` with none. */
function breakStart(text: string, at: number): number {
  scanned.chars += 2;
  const before = text[at - 1];
  if (before === "\n") return text[at - 2] === "\r" ? at - 2 : at - 1;
  if (before === "\r") return at - 1;
  if ((before !== "n" && before !== "r") || text[at - 2] !== "\\") return at;
  let start = at - 2;
  while (start > 0 && at - start < 9 && text[start - 1] === "\\") start--;
  scanned.chars += at - start;
  return before === "n" && text[start - 1] === "r" && text[start - 2] === "\\" ? breakStart(text, start) : start;
}

/** Where the line that holds `from` starts, or -1: more than KEY_LEAD_MAX characters before it, or past a "--", which no
 *  body line's lead holds. */
function keyLineStart(text: string, from: number): number {
  let at = from;
  while (at > 0 && breakStart(text, at) === at) {
    if (from - at >= KEY_LEAD_MAX || (text[at - 1] === "-" && text[at - 2] === "-")) return -1;
    at--;
  }
  return at;
}

/** The line that ends at `end` read from its end: where it starts (`at`, keyLineStart; -1 with no base64 at its end), its last run of base64 (`from` to `to`, `count` characters, a "/" maybe
 *  escaped) and what stands before that run (`lead`). What ends a string literal's line (`\n" +`) is passed over. */
function keyLineBack(text: string, end: number): { at: number; from: number; to: number; count: number; lead: string } {
  let to = end;
  while (to > 0 && end - to < 16 && " \t\"'`,+".includes(text[to - 1]!) && !(text[to - 1] === "+" && (text[to - 2] === "/" || KEY_BASE64(text.charCodeAt(to - 2))))) to--;
  if (to < end) to = breakStart(text, to);
  let from = to;
  let count = 0;
  for (; from > 0 && count < KEY_BODY_MAX; count++) {
    const code = text.charCodeAt(from - 1);
    if (KEY_BASE64(code) || code === 47) from--;
    else break;
    if (code === 47) while (from > 0 && text[from - 1] === "\\") from--;
  }
  scanned.chars += end - from + 2;
  if (count === 0) return { at: -1, from, to, count, lead: "" };
  // The letters of an escape before the run (`\nMIIE`, `\u2192MIIE`) are not the run's.
  if (text[from - 1] === "\\") {
    const letters = "nrt".includes(text[from]!) ? 1 : text.startsWith("u2192", from) ? 5 : 0;
    from += letters;
    count -= letters;
  }
  const at = keyLineStart(text, from);
  return { at, from, to, count, lead: text.slice(Math.max(at, from - KEY_LEAD_MAX), from) };
}

/** Where the body lines right before a private key's END line at `at` start and end, or undefined: a text whose beginning was cut (a
 *  command's last lines, a file read from its middle) holds a key's rest with no BEGIN line to read it from. Read a line
 *  at a time from the END line up, at most KEY_BODY_MAX characters and KEY_LINES lines. A key's lines are all as long as
 *  each other but its last, so what stands above them is not read as one; the uppermost may be cut short. Each has the
 *  END line's own lead, or one with no letter in it; the uppermost may be a quoted string's first. */
function keyTail(text: string, at: number): [number, number] | undefined {
  let line = keyLineStart(text, at);
  const own = leadOf(text.slice(Math.max(line, 0), at));
  let start = at;
  let stop = at;
  let total = 0;
  let width = 0;
  let last = 0;
  for (let lines = 0; line > 0 && lines < KEY_LINES && at - line <= KEY_BODY_MAX; lines++) {
    const edge = breakStart(text, line);
    if (edge === line) break;
    const { at: next, from, to, count, lead } = keyLineBack(text, edge);
    const quoted = quotedLead(lead);
    const first = from === 0 || (quoted !== lead && (quoted === "" || leadOf(quoted) === own));
    if (count === 0 || (width && count > width)) break;
    if (/[A-Za-z]/.test(lead) && leadOf(lead) !== own && !first) break;
    const full = width ? count === width : lines === 0 || count >= Math.max(last, KEY_PART_MIN);
    if (!full && !first && count < KEY_PART_MIN) break;
    start = from;
    if (lines === 0) stop = to;
    total += count;
    if (!full) break;
    if (lines > 0) width = count;
    last = count;
    line = next;
  }
  return total >= KEY_PART_MIN ? [start, stop] : undefined;
}

/** How a private key's own bytes start in base64, whatever its lines' length: an OpenSSH key's name; the version and the
 *  algorithm of a PKCS#8 key (RSA, EC, Ed25519, X25519), a PKCS#1 RSA key's version and modulus, a SEC1 EC key's version.
 *  `before`: the characters of it before the prefix, which hold its length. A public key's and a certificate's differ. */
const KEY_STARTS: Readonly<Record<string, number>> = {
  b3BlbnNzaC1rZXktdjE: 0,
  IBADANBgkqhkiG9w0BAQEFAASC: 6,
  IBAAKCAQEA: 6, IBAAKCAYEA: 6, IBAAKCAgEA: 6, IBAAKBgQ: 6,
  AgEAMBMGByqGSM49AgEG: 4, AgEAMBAGByqGSM49AgEG: 4,
  MC4CAQAwBQYDK2V: 0,
  MHcCAQEEI: 0, MIGkAgEBBD: 0, MIHcAgEBBE: 0,
};
const KEY_START = new RegExp(Object.keys(KEY_STARTS).join("|"), "g");
/** What a private key's lines are found by beside its BEGIN line. */
const KEY_PARTS = new RegExp(`-----END|${KEY_START.source}`, "g");
/** The end of a string literal's line, and its line break (`\n" +`). */
const LITERAL_BREAK = /(?:\\{1,8}n)?["'`][ \t]{0,8}[+,]?[ \t]{0,8}\r?\n/y;

/** Where a private key's body whose first bytes' base64 holds `prefix` (KEY_STARTS) at `at` starts and ends, with no
 *  BEGIN line before it (a key kept as one line, or read from its second line), or undefined: its run, then the lines
 *  after it that are as long, and a shorter last one, each after the first one's lead, none, or a tool's (KEY_LEAD). */
function keyFromStart(text: string, at: number, prefix: string): [number, number] | undefined {
  const start = at - KEY_STARTS[prefix]!;
  scanned.chars += 8;
  if (start < 0 || (start < at && !text.startsWith("MI", start))) return undefined;
  const runs = (from: number): [number, number] => {
    const to = keyBase64(text, from);
    return [to, text.slice(from, to).replaceAll("\\", "").length];
  };
  let [end, width] = runs(start);
  if (width < 2 * KEY_PART_MIN) return undefined;
  const line = keyLineStart(text, start);
  const lead = line < 0 ? "" : text.slice(line, start);
  const leads = [...new Set([lead, quotedLead(lead)])].filter(Boolean);
  for (let lines = 1; lines < KEY_LINES && end - start <= KEY_BODY_MAX; lines++) {
    let next: [number, number] | undefined;
    const edge = keyBlanks(text, end);
    LITERAL_BREAK.lastIndex = edge;
    const literal = LITERAL_BREAK.exec(text);
    for (const after of literal ? [LITERAL_BREAK.lastIndex] : keyBreaks(text, edge)) {
      // Where the line's base64 may start, and the fewest characters it has there.
      const starts = new Map([[after, 1]]);
      for (const own of leads) for (const size of [own.length, own.length + 1]) if (leadOf(text.slice(after, after + size)) === leadOf(own)) starts.set(after + size, 1);
      KEY_LEAD.lastIndex = after;
      KEY_LEAD.exec(text);
      if (!starts.has(KEY_LEAD.lastIndex)) starts.set(KEY_LEAD.lastIndex, KEY_PART_MIN);
      scanned.chars += KEY_LEAD.lastIndex - after;
      for (const [from, least] of starts) {
        const [to, count] = runs(from);
        if (count >= least && count <= width && (count >= KEY_LINE_SURE || keyLineEnds(text, keyBlanks(text, to)))) next ??= [to, count];
      }
    }
    if (!next || (next[1] < KEY_PART_MIN && next[1] % 4 !== 0)) break;
    end = next[0];
    if (next[1] < width) break;
  }
  return [start, end];
}

/** The part of a private key with no BEGIN line that crosses `at` (keyTail's, to its END line's end, or keyFromStart's),
 *  or undefined. key-refusal.ts reads it so that no piece of an answer ends inside one: an END line within KEY_BODY_MAX
 *  after `at`, and a key's start within `reach` before it. */
export function keyPartAcross(text: string, at: number, reach: number): readonly [number, number] | undefined {
  // `at` may stand inside the END line itself, after a blank in it.
  const base = Math.max(0, at - KEY_LEAD_MAX);
  const around = text.slice(base, at + KEY_BODY_MAX);
  for (let found = find(around, "-----END", 0); found >= 0; found = find(around, "-----END", found + 8)) {
    const dashes = base + found;
    const end = armorEnd(text, dashes, 8);
    if (end >= 0 && end <= at) continue;
    const lines = end < 0 ? undefined : keyTail(text, dashes);
    if (lines && lines[0] < at) return [lines[0], end];
    if (dashes >= at) break;
  }
  const from = Math.max(0, at - reach);
  const before = text.slice(from, at);
  scanned.chars += before.length;
  let read = 0;
  for (const found of before.matchAll(KEY_START)) {
    const part = found.index < read ? undefined : keyFromStart(text, from + found.index, found[0]);
    if (part && part[1] > at) return part;
    if (part) read = part[1] - from;
  }
  return undefined;
}

/** Where the private key block whose "-----BEGIN" stands at `at` ends, as PRIVATE_KEY cuts it: past its END line, or, with
 *  none in reach, past its body's lines, or its header alone; -1 with no key's header there. key-refusal.ts reads it so
 *  that no piece of an answer ends inside a block. Whether any "-----" stands within KEY_BODY_MAX of the header is read
 *  back from there first (the header's own closing dashes stop that read), so a header with none after it reads its
 *  body's lines alone. */
export function privateKeyEnd(text: string, at: number): number {
  if (!text.startsWith("-----BEGIN", at)) return -1;
  const header = armorEnd(text, at, 10);
  if (header < 0) return -1;
  const reach = Math.min(text.length, header + KEY_BODY_MAX);
  const last = text.lastIndexOf("-----", reach);
  scanned.chars += reach - Math.max(last, header - 5);
  const whole = last < header ? -1 : keyEndLine(text, header);
  return whole >= 0 ? whole : Math.max(header, keyBodyLines(text, header));
}

/** A JWT: three base64url parts, the first two JSON objects ("eyJ"), each 8 characters or more after it. It starts at
 *  the first "eyJ" of a run of a part's characters, wherever that run starts ("token-eyJ…", "x9eyJ…"): a later "eyJ" in
 *  the same run reaches the same "." with fewer characters. Whether an "eyJ" is the first is read back to the "eyJ"
 *  before it or the run's start, so the reads back add up to one pass. A scan that fails reads on past the part it
 *  failed in: a start in an earlier part reads the same parts and fails there too. One that matched reads on from its
 *  second part, as a match starting there can run past this one into a fourth. */
const JWT: Pick<Shape, "scan"> = {
  scan(text, at) {
    let back = at - 1;
    while (back >= 0 && PART(text.charCodeAt(back))) {
      if (back >= 2 && text.startsWith("eyJ", back - 2)) {
        scanned.chars += at - back;
        return none(at + 1);
      }
      back--;
    }
    scanned.chars += at - back;
    const first = run(text, at + 3, PART);
    if (first - (at + 3) < 8 || text[first] !== ".") return none(first - 2);
    if (!text.startsWith("eyJ", first + 1)) return none(first + 1);
    const second = run(text, first + 4, PART);
    if (second - (first + 4) < 8 || text[second] !== ".") return none(second - 2);
    const third = run(text, second + 1, PART);
    if (third - (second + 1) < 8) return none(third - 2);
    return { start: at, end: third, next: first + 1 };
  },
};

const WEBHOOK_BODY = only(`${ALNUM}+/`);
/** A Standard Webhooks signing secret: `whsec_` and base64, this server's or any other's. Its run's class has no "_",
 *  so the run can take the next secret's "whsec" and stop at its "_": that secret starts in this run's last characters. */
const WEBHOOK_SECRET: Pick<Shape, "scan"> = {
  scan(text, at) {
    const from = at + 6;
    const body = run(text, from, WEBHOOK_BODY);
    if (body - from < 24) return none(body - 5);
    let end = body;
    while (end < body + 2 && text[end] === "=") end++;
    return { start: at, end, next: body - 5 };
  },
};

const URL_USER = allBut("/?#@:");
const URL_PASS = allBut("/?#@");
const SED_HOST = only(`${ALNUM}._~-`);
const SED_TARGET = only(`${ALNUM}.-`);
const isBlank = (char: string | undefined) => char === " " || char === "\t";

/** Whether the URL password at `at` ("://"), ending at `end`, is the capture pattern of a complete single-quoted sed
 *  search expression: `sed -n 's|https://<host or [^:]*>:\([^@]*\)@<host>|\1|p'`, opened at the text's start, after
 *  whitespace, ";" or "(". The "@" inside "[^@]" is regex syntax, not a password's end. A bracketed password or a bare
 *  URL is never one. Read back from the "://" over the expression's head and forward over its tail, each once. */
function inSedCapture(text: string, at: number, end: number): boolean {
  let head = text.startsWith("https", at - 5) ? at - 5 : text.startsWith("http", at - 4) ? at - 4 : -1;
  if (head < 0 || !text.startsWith("'s|", head - 3)) return false;
  head -= 3;
  let blanks = head;
  while (blanks > 0 && isBlank(text[blanks - 1])) blanks--;
  if (blanks === head || !text.startsWith("-n", blanks - 2)) return false;
  const flag = blanks - 2;
  blanks = flag;
  while (blanks > 0 && isBlank(text[blanks - 1])) blanks--;
  scanned.chars += at - blanks;
  if (blanks === flag || !text.startsWith("sed", blanks - 3)) return false;
  const sed = blanks - 3;
  if (sed > 0 && !(isSpace(text.charCodeAt(sed - 1)) || text[sed - 1] === ";" || text[sed - 1] === "(")) return false;
  let tail = at + 3;
  if (text.startsWith("[^:]*", tail)) tail += 5;
  else {
    const host = run(text, tail, SED_HOST);
    if (host === tail) return false;
    tail = host;
  }
  if (!text.startsWith(":\\([^@]*\\)@", tail)) return false;
  const target = run(text, tail + 11, SED_TARGET);
  if (target === tail + 11 || !text.startsWith("|\\1|p'", target)) return false;
  return end <= target + 6;
}

/** A URL with a user and password: "://", a user, ":", a password, then "@". An authority that stops at a "/" may stop
 *  at the next URL's "://", so a failed scan reads on from two characters before where it stopped. */
const URL_PASSWORD: Pick<Shape, "scan"> = {
  scan(text, at) {
    const user = run(text, at + 3, URL_USER);
    if (user === at + 3 || text[user] !== ":") return none(user - 2);
    const password = run(text, user + 1, URL_PASS);
    if (text[password] !== "@") return none(password - 2);
    return inSedCapture(text, at, password + 1) ? none(password - 2) : { start: at, end: password + 1, next: password - 2 };
  },
};

const BEARER_TOKEN_CLASS = only(`${ALNUM}._~+/-`);
/** The token after a `Bearer` scheme (RFC 6750's characters), in any case: twenty characters or more with a digit among
 *  them, so a word after "bearer" ("bearer authentication/authorization"), a placeholder (`<token>`, `$TOKEN`,
 *  `YOUR_API_KEY`) and a challenge's parameter (`Bearer realm="x"`) are none. The token alone is the match: the scheme
 *  before it stays, so a reader still sees a header was there. The scheme is at most three blanks before the token. A
 *  token can hold the word "bearer" and then a blank and another token, so the next scheme is looked for from this
 *  token's start: each token is still read once. */
const BEARER_TOKEN: Pick<Shape, "scan"> = {
  scan(text, at) {
    if (!wordStart(text, at, WORD)) return none(at + 1);
    let token = at + 6;
    while (token < text.length && token - (at + 6) < 4 && isSpace(text.charCodeAt(token))) token++;
    scanned.chars += token - at - 5;
    const blanks = token - (at + 6);
    if (blanks < 1 || blanks > 3) return none(at + 1);
    let end = token;
    let digit = false;
    for (; end < text.length; end++) {
      const code = text.charCodeAt(end);
      if (!BEARER_TOKEN_CLASS(code)) break;
      digit ||= isDigit(code);
    }
    scanned.chars += end - token + 1;
    if (end - token < 20 || !digit) return none(token);
    const body = end;
    while (end < body + 2 && text[end] === "=") end++;
    return { start: token, end, next: token };
  },
};

/** Each name a credential parameter goes by, as written after "?" or "&" and lowered; and each key, lowered, of a held
 *  JSON value whose string is held as itself (redact/secrets.ts heldFields). */
export const CREDENTIAL_NAMES: ReadonlySet<string> = new Set([
  ...["api", "access", "auth", "id", "refresh", "client"].flatMap((head) => {
    const tail = head === "api" ? "key" : head === "client" ? "secret" : "token";
    return [`${head}${tail}`, `${head}_${tail}`, `${head}-${tail}`];
  }),
  "x-amz-signature", "x-amz-security-token", "x-goog-signature", "token", "secret", "password", "passwd", "signature", "sig",
]);
const NAME_CHAR = only(`${UPPER}${LOWER}_-`);
const URL_VALUE = allBut("&#\"'`<>\\[]");
/** The value of a URL parameter named like a credential, after `?` or `&`: sixteen characters or more, to the next
 *  separator. The name is the whole parameter's (`token`, never `page_token`), and the value alone is the match, so the
 *  name stays. A signed URL's signature is one: whoever holds the URL holds what it grants. No bracket is a value's
 *  character (a URL writes one percent-encoded), so a value already cut to "[redacted]" is never read as one. A value
 *  may hold "?" and "=", so a parameter of the same name inside it ends where it ends: the next start is looked for past
 *  it. */
const URL_CREDENTIAL: Pick<Shape, "scan"> = {
  scan(text, at) {
    let name = at + 1;
    while (name < text.length && name - at <= 21 && NAME_CHAR(text.charCodeAt(name))) name++;
    scanned.chars += name - at;
    if (text[name] !== "=" || !CREDENTIAL_NAMES.has(text.slice(at + 1, name).toLowerCase())) return none(at + 1);
    const end = run(text, name + 1, URL_VALUE);
    return end - (name + 1) >= 16 ? { start: name + 1, end, next: end } : none(end);
  },
};

const isUpper = (code: number) => code >= 65 && code <= 90;
/** An API key made in this server's console (api-keys.ts): `ar_key_` and its 32 random bytes in base64url, 43
 *  characters or more to the end of that run, so a key glued to more of its characters is cut whole. The server keeps
 *  no copy of such a key (only a keyed hash), so its shape is the one way it is found in a text, and it is found
 *  whatever stands before it: after a word's character too (the `n` of a line break as JSON text writes it, a name
 *  glued to it). What tells a key from a long name that only holds the prefix's letters (`similar_key_for_the_...`) is
 *  in the run itself: a capital or a digit, which 32 random bytes all but always hold and a snake_case name does not.
 *  A start inside a run already read ends where that run ends and holds no more of it, so it is not read again. */
const AGENTRUN_API_KEY: Pick<Shape, "scan"> = {
  scan(text, at, prefix) {
    const from = at + prefix.length;
    let end = from;
    let mixed = false;
    for (; end < text.length; end++) {
      const code = text.charCodeAt(end);
      if (!PART(code)) break;
      mixed ||= isDigit(code) || isUpper(code);
    }
    scanned.chars += end - from + 1;
    const next = end - (prefix.length - 1);
    return end - from >= 43 && mixed ? { start: at, end, next } : none(next);
  },
};

const NAMED_FORMATS = {
  "private-key-block": PRIVATE_KEY,
  "agentrun-api-key": AGENTRUN_API_KEY,
  jwt: JWT,
  "webhook-secret": WEBHOOK_SECRET,
  "url-password": URL_PASSWORD,
  "bearer-token": BEARER_TOKEN,
  "url-credential": URL_CREDENTIAL,
} satisfies Record<NamedFormat, Pick<Shape, "scan">>;

const FORMAT_CHARS = {
  "upper-digit": only(UPPER + DIGIT),
  alnum: ALNUM_CLASS,
  word: WORD,
  part: PART,
  "alnum-dash": only(`${ALNUM}-`),
};

type RuntimeFormat = Extract<ShapeRow, { scan: "fixed" | "run" | "named" }>;

function formatShape(row: RuntimeFormat): Shape {
  if (row.scan === "named") {
    const parts = row.id === "private-key-block" ? { parts: KEY_PARTS } : {};
    return { kind: row.name, prefixes: row.prefixes, ...parts, ...(row.ci ? { ci: true } : {}), scan: NAMED_FORMATS[row.id].scan };
  }
  const chars = FORMAT_CHARS[row.chars];
  if (row.scan === "fixed") return prefixFixed(row.name, row.prefixes, chars, row.count);
  const guard = row.nonAlnumStart ? (text: string, at: number) => wordStart(text, at, ALNUM_CLASS) : undefined;
  return prefixRun(row.name, row.prefixes, chars, row.min, guard);
}

export const FORMAT_SHAPES = SHAPE_ROWS
  .filter((row): row is RuntimeFormat => row.scan === "fixed" || row.scan === "run" || row.scan === "named")
  .map((row) => ({ id: row.id, cut: row.scan === "named" && row.cut === "label" ? "label" : "format", shape: formatShape(row) } as const));

const CREDENTIAL_BODY = {
  alnum: ALNUM_CLASS,
  base64: only(`${ALNUM}+/=`),
  dotted: only(`${ALNUM}_-.`),
  signed: only(`${ALNUM}_-+/=`),
};
const credentialShapes: readonly Shape[] = CREDENTIAL_FORMATS.map((row) => {
  const chars = row.body ? CREDENTIAL_BODY[row.body] : PART;
  return {
    kind: row.name,
    credential: row.id,
    prefixes: row.prefixes,
    scan(text, at, prefix) {
      if (!wordStart(text, at, ALNUM_CLASS)) return none(at + 1);
      const from = at + prefix.length;
      const limit = Math.min(text.length, from + row.look);
      let stop = from;
      while (stop < limit && chars(text.charCodeAt(stop))) stop++;
      const tail = text.slice(from, stop);
      scanned.chars += 2 * tail.length + 1;
      const match = row.tail.exec(tail);
      if (!match) return none(at + 1);
      const to = from + match[0].length;
      const end = row.extend ? run(text, to, PART) : to;
      return { start: at, end, next: row.extend ? end : at + 1 };
    },
  };
});

const credentialByPrefix = new Map(credentialShapes.flatMap((shape) => shape.prefixes.map((prefix) => [prefix, shape] as const)));
const credentialPrefixes = new RegExp(literalPrefixes([...credentialByPrefix.keys()].sort((a, b) => b.length - a.length)), "g");

/** Read the added literal prefixes together so adding a format does not add a full pass over ordinary text. */
export function credentialSpans(text: string): ReadonlyMap<string, Span[]> {
  const byId = new Map<string, Span[]>();
  const extendedTo = new Map<Shape, number>();
  let from = 0;
  for (const match of text.matchAll(credentialPrefixes)) {
    const prefix = match[0];
    const at = match.index;
    scanned.chars += at + prefix.length - from;
    from = at + prefix.length;
    const shape = credentialByPrefix.get(prefix)!;
    if (at < (extendedTo.get(shape) ?? 0)) continue;
    const found = shape.scan(text, at, prefix);
    if (found.start < 0) continue;
    const id = shape.credential!;
    if (found.next > at + prefix.length) extendedTo.set(shape, found.next);
    const spans = byId.get(id);
    if (spans) spans.push([found.start, found.end]);
    else byId.set(id, [[found.start, found.end]]);
  }
  scanned.chars += text.length - from;
  return byId;
}

/** Text shaped like a secret, by kind. The same shapes the Pi learning loop's guard refuses. */
export const SECRET_SHAPES: readonly Shape[] = [...FORMAT_SHAPES.map(({ shape }) => shape), ...credentialShapes];

/** A bank's number beside its word, tried as `pattern` at each of its words only. Each try reads its word's bounded
 *  head (`head` characters), and ACCOUNT_NUMBER's digits, single dashes or spaces between them, to their end: what the
 *  regex can read from that start. */
const besideWord = (kind: string, words: readonly string[], pattern: RegExp, head: number, digits = false): Shape => {
  const sticky = new RegExp(pattern.source, "iy");
  return {
    kind,
    prefixes: words,
    ci: true,
    scan(text, at) {
      let reach = Math.min(text.length, at + head);
      if (digits) while (reach < text.length && /[\d -]/.test(text[reach]!)) reach++;
      scanned.chars += reach - at + 1;
      sticky.lastIndex = at;
      const match = sticky.exec(text);
      return match ? { start: at, end: at + match[0].length, next: at + 1 } : none(at + 1);
    },
  };
};

/** A bank's numbers beside their words, which learning never keeps. Served text can still show a finance job's answer. */
export const MONEY_SHAPES: readonly Shape[] = SHAPE_ROWS
  .filter((row) => row.kind === "money")
  .map((row) => besideWord(row.name, row.prefixes, row.pattern, row.head, row.digits));

/** Every span `shape` matches in `text` (only the first with `first`). `lower`: the text lowered (asciiLower), for a
 *  shape found in any case. */
function spansOf(text: string, lower: () => string, shape: Shape, first = false): Span[] {
  const hay = shape.ci ? lower() : text;
  const { prefixes, parts } = shape;
  const next = prefixes.map(() => -1);
  let part = { at: parts ? -1 : Number.POSITIVE_INFINITY, prefix: "" };
  const out: Span[] = [];
  for (let from = 0; ; ) {
    let at = Number.POSITIVE_INFINITY;
    let prefix = "";
    for (let i = 0; i < prefixes.length; i++) {
      if (next[i]! < from) next[i] = seek(hay, prefixes[i]!, from);
      if (next[i]! < at) {
        at = next[i]!;
        prefix = prefixes[i]!;
      }
    }
    if (parts && part.at < from) {
      parts.lastIndex = from;
      const match = parts.exec(hay);
      scanned.chars += (match ? parts.lastIndex : hay.length) - from;
      part = { at: match?.index ?? Number.POSITIVE_INFINITY, prefix: match?.[0] ?? "" };
    }
    if (part.at < at) ({ at, prefix } = part);
    if (at === Number.POSITIVE_INFINITY) return out;
    const found = shape.scan(text, at, prefix);
    if (found.start >= 0) {
      out.push([found.start, found.end]);
      if (first) return out;
    }
    from = Math.max(at + 1, found.next);
  }
}

/** A text lowered once, on first use, counted as a read of the text. */
function lowered(text: string): () => string {
  let low: string | undefined;
  return () => {
    if (low === undefined) {
      scanned.chars += text.length;
      low = asciiLower(text);
    }
    return low;
  };
}

/** Every span `shape` matches in `text`, each on its own (not merged), in order: the scrubber's known-format rules
 *  (secret-rules.ts) read each match, a URL's password inside its `://user:password@`, a PEM header stretched to its
 *  block's end. */
export function shapeSpans(text: string, shape: Shape): Span[] {
  return spansOf(text, lowered(text), shape);
}

/** The kinds of `shapes` in `text`, each once, in their order. */
export function shapeKinds(text: string, shapes: readonly Shape[]): string[] {
  const lower = lowered(text);
  const kinds: string[] = [];
  let credentials: ReturnType<typeof credentialSpans> | undefined;
  for (const shape of shapes) {
    if (kinds.includes(shape.kind)) continue;
    const has = shape.credential ? (credentials ??= credentialSpans(text)).has(shape.credential) : spansOf(text, lower, shape, true).length > 0;
    if (has) kinds.push(shape.kind);
  }
  return kinds;
}

// ---- Held values.

/** What the matcher looks for of a set of held values (redact/secrets.ts derives it of each value and its spellings):
 *  - `forms`: found as they stand and cut in place (as written, as JSON writes it, squeezed, base64, percent);
 *  - `hexes`: a value's hex, lowered, found in any case and cut in place;
 *  - `folds`: a hex identifier's digits, found in any case with one separator ("-", "_", ":", ".") allowed between any
 *    two, and cut in place;
 *  - `plain`: what the whole-text check looks for in each squeezed view (with `hexes` in it lowered, `folds` in it
 *    folded);
 *  - `joined`: a held value that holds a "," or a ":", squeezed, with them gone: what the whole-text check also looks
 *    for in the join view alone, which drops JSON's punctuation between strings, so a value JSON split there
 *    ({"alice":"<rest>"}, two strings of an array) reads as itself. */
export type Needles = {
  readonly forms: readonly string[];
  readonly hexes: readonly string[];
  readonly folds: readonly string[];
  readonly plain: readonly string[];
  readonly joined?: readonly string[];
};

/** Adds each place `needle` stands in `hay` to `out`, overlapping places too. */
function places(hay: string, needle: string, out: Span[]): void {
  if (!needle) return;
  for (let at = find(hay, needle, 0); at >= 0; at = find(hay, needle, at + 1)) out.push([at, at + needle.length]);
}

const isSeparator = (code: number) => code === 45 || code === 95 || code === 58 || code === 46;
const SEPARATORS = /[-_:.]+/g;

/** Each place a folded needle stands in `text`: its digits in order, in any case, at most one separator between any
 *  two. Found in the text lowered with its separators gone, each character's offset in the text kept, and a place kept
 *  only where no two of its digits are more than one separator apart. */
function foldSpans(text: string, folds: readonly string[], out: Span[]): void {
  // The text lowered, then read once for its separators.
  scanned.chars += 2 * text.length;
  const flat = asciiLower(text).replace(SEPARATORS, "");
  // Most texts hold none of them: the offsets are kept only for one that does.
  const found = maybeIn(flat, folds).filter((needle) => needle && find(flat, needle, 0) >= 0);
  if (!found.length) return;
  scanned.chars += text.length;
  const at = new Int32Array(flat.length);
  let count = 0;
  for (let i = 0; i < text.length; i++) if (!isSeparator(text.charCodeAt(i))) at[count++] = i;
  // The start of the stretch each character is in: a stretch ends where two kept characters are more than one apart.
  const stretch = new Int32Array(count);
  for (let k = 1; k < count; k++) stretch[k] = at[k]! - at[k - 1]! > 2 ? k : stretch[k - 1]!;
  for (const needle of found) {
    for (let i = find(flat, needle, 0); i >= 0; i = find(flat, needle, i + 1)) {
      const last = i + needle.length - 1;
      if (stretch[last]! <= i) out.push([at[i]!, at[last]! + 1]);
    }
  }
}

/** `found` in order, each run of overlapping or touching spans as one. */
export function merged(found: readonly (readonly [number, number])[]): Span[] {
  // Each find read once: they come as one sorted run per form, hex, fold and shape, which the sort merges.
  scanned.chars += found.length;
  const out: Span[] = [];
  for (const [start, end] of [...found].sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else out.push([start, end]);
  }
  return out;
}

/** `text` with each of `spans` (merged, in order) replaced by "[redacted]". */
export function cutAt(text: string, spans: readonly Span[]): string {
  scanned.chars += text.length;
  let out = "";
  let from = 0;
  for (const [start, end] of spans) {
    out += `${text.slice(from, start)}[redacted]`;
    from = end;
  }
  return out + text.slice(from);
}

// ---- Views: the text as a value can hide in it, each character's source in the text kept as whether a cut covers it.

/** A view of a text, and the stretches of it (in its own offsets, in order, apart) whose every character comes from
 *  text a cut covers. */
/** `marked`, where a terminal control is in the text: its units (the characters viewOf's decoders and its copy handed
 *  on, in order) as they came. */
type View = { readonly text: string; readonly covered: readonly Span[]; readonly marked?: Uint16Array };
/** Which of a text's units a terminal shows (`shown`, 1 for each). `struckBefore`: screenOf. */
type Screen = { readonly shown: Uint8Array; readonly struckBefore: boolean };

const HEX = only("0123456789abcdefABCDEF");
const BLANKS = /[\t-\r ]+/y;
/** Whether a UTF-16 unit is a control character that is no whitespace: U+0000-0008, U+000E-001F, U+007F-009F (a NUL,
 *  an escape, a delete, a C1 control). It renders as nothing, so the views drop it as they drop whitespace. Tab, line
 *  feed, vertical tab, form feed and carriage return (U+0009-000D) are whitespace (isSpace) and read as such. */
const isControl = (code: number): boolean => code <= 0x08 || (code >= 0x0e && code <= 0x1f) || (code >= 0x7f && code <= 0x9f);
/** The control characters a terminal acts on as it renders: ESC, BEL, a backspace, and the 8-bit CSI, ST and OSC.
 *  viewOf drops each as any control and marks the view, and each marked view is read twice (readingsOf): with them
 *  dropped, and as a terminal shows it. */
const isTerminal = (code: number): boolean => code === 0x1b || code === 0x07 || code === 0x08 || code === 0x9b || code === 0x9c || code === 0x9d;
/** What ends each pass of a join (joinOf). Every view keeps it, and no needle holds it, so no held value reads across
 *  it. It cannot be a NUL, as the views drop control characters wherever they come from (the text, or an escape or an
 *  encoding that decodes to one), and a separator they dropped would join the passes. It is U+FFFF, a noncharacter:
 *  squeeze, which every plain and joined needle is made with, drops it, and a hex, folded or base64 needle is ASCII.
 *  Only the one joinOf puts there separates. One the text brought shows as a box at most, and a reader reads a held
 *  value through it, so the views drop it as they drop a control character, as it stands or as a decoder made it, and
 *  joinOf reads one in a part's text as a NUL (one character for one, so every offset stays, and dropped too). A
 *  caller that marks places in a text with its own (secret-cut.ts) asks holds for `separated`. */
export const SEPARATOR = "\uffff";
/** A character that renders as nothing (a zero-width space, a soft hyphen, a byte order mark, a variation selector, a
 *  control character that is no whitespace: isControl), and SEPARATOR; and one that renders as a box or a blank, which
 *  a reader reads a value through: U+FFFE, the interlinear annotation characters (U+FFF9-FFFB), the noncharacters
 *  U+FDD0-FDEF, a private use character (U+E000-F8FF), the braille blank (U+2800, no whitespace) and a lone surrogate
 *  (with the u flag a surrogate pair is one character, and stays). */
// Each in bounded steps: one match over millions of characters can run out of the engine's stack.
const IGNORABLE = /[\p{Default_Ignorable_Code_Point}\u0000-\u0008\u000e-\u001f\u007f-\u009f\u2800\ud800-\udfff\ue000-\uf8ff\ufdd0-\ufdef\ufff9-\ufffb\ufffe\uffff]{1,65536}/gu;
const GONE = /[\s\p{Default_Ignorable_Code_Point}]{1,65536}/gu;

/** Combining marks: an accent, a cedilla, an enclosing circle. */
const MARKS = /\p{M}{1,65536}/gu;

/** `text` as a view reads it, and as a held value's needles are read: decomposed (NFKD), its combining marks dropped,
 *  then NFKC, with its whitespace and its characters that render as nothing gone, before (so one between a letter and
 *  its accent hides neither) and after. A held value with a zero-width space or a soft hyphen between its characters
 *  reads as itself, and so does one with a control character between them (a NUL, an escape); so does one with a
 *  combining mark after a letter, which NFKC alone composes into another letter
 *  ("Z" and U+0301 into "Ź"), and one written with a precomposed letter in place of its own ("Ź" for "Z"). A held
 *  value's accents are dropped the same way, so it reads as itself with them or without: more cutting, never less.
 *  SEPARATOR goes too, so no needle holds it (a join's view keeps it, never squeezing it). */
export const squeeze = (text: string): string => text.replace(IGNORABLE, "").normalize("NFKD").replace(MARKS, "").normalize("NFKC").replace(GONE, "");

/** The longest stretch a view's build squeezes once and reuses (UTF-16 units), and how many it keeps. */
const SQUEEZE_KEPT_MAX = 16;
const SQUEEZE_KEPT_COUNT = 4096;

/** squeeze for one view's build: each short stretch squeezed once and its result reused. An ordinary long text with
 *  non-ASCII characters squeezes the same few stretches (an accented letter, a quote, an emoji) again and again, and
 *  squeeze normalizes twice per call. A text whose stretches never repeat would only fill the map, so it keeps the
 *  first SQUEEZE_KEPT_COUNT stretches and squeezes any other each time, as with no map. squeeze is a function of its
 *  text alone, so the view is the same. The map is the build's own and is gone with it: nothing read is kept past the
 *  call. */
function squeezeOnce(): (text: string) => string {
  const made = new Map<string, string>();
  return (text) => {
    if (text.length > SQUEEZE_KEPT_MAX) return squeeze(text);
    let out = made.get(text);
    if (out === undefined) {
      out = squeeze(text);
      if (made.size < SQUEEZE_KEPT_COUNT) made.set(text, out);
    }
    return out;
  };
}

/** What a view decodes where its trigger character stands: given the text and that place, the end of what it decoded,
 *  each character it decodes to handed to `unit` with the text it came from; or -1 where nothing there decodes. `name`
 *  says which. */
type Decoder = { readonly name: DecoderName; readonly trigger: string; readonly decode: (text: string, at: number, unit: Sink) => number };
/** Each decoder the views read through: percent-encoded UTF-8, "+" as a space, JSON's escapes twice (an escaped quote
 *  as nothing, or as a quote) or once, HTML's character references, and Python's escapes at one level or two. */
type DecoderName = "percent" | "plus" | "json" | "json-quoted" | "json-once" | "entity" | "python" | "python-twice";
/** `python`: the character is one of Python's own escapes (pythonEscape), decoded. */
type Sink = (char: string, from: number, to: number, python?: boolean) => void;

/** A run of percent-encoded bytes, decoded as UTF-8 (decoded). */
const PERCENT: Decoder = {
  name: "percent",
  trigger: "%",
  decode(text, at, unit) {
    let end = at;
    while (text[end] === "%" && HEX(text.charCodeAt(end + 1)) && HEX(text.charCodeAt(end + 2))) end += 3;
    // Each byte read, and the three characters past the run that end it.
    scanned.chars += end - at + 3;
    if (end === at) return -1;
    decoded(text, at, end, unit);
    return end;
  },
};
/** "+" as a space, as a form's encoding writes one. */
const PLUS: Decoder = { name: "plus", trigger: "+", decode: (_text, at, unit) => (scanned.chars++, unit(" ", at, at + 1), at + 1) };
/** What JSON's one-character escapes stand for. */
const ESCAPED: Readonly<Record<string, string>> = {
  n: "\n", r: "\r", t: "\t", '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f",
};
/** A character of `text` at `at` read through one level of JSON's escapes, and where it ends: a "\" and one of
 *  ESCAPED's keys, or "\u" and four hex digits (a UTF-16 unit), or else the character as it stands. */
type Char = { char: string; end: number };
function unescaped(text: string, at: number): Char | undefined {
  // Counted as the most it reads, six characters ("\u" and four hex digits), whatever it reads.
  if (at >= text.length) return undefined;
  scanned.chars += Math.min(6, text.length - at);
  if (text[at] !== "\\") return { char: text[at]!, end: at + 1 };
  const next = text[at + 1];
  if (next !== undefined && ESCAPED[next] !== undefined) return { char: ESCAPED[next]!, end: at + 2 };
  if (next !== "u") return undefined;
  for (let i = at + 2; i < at + 6; i++) if (!HEX(text.charCodeAt(i))) return undefined;
  return { char: String.fromCharCode(Number.parseInt(text.slice(at + 2, at + 6), 16)), end: at + 6 };
}
/** JSON's escapes, decoded twice: a held value a JSON writer wrote, every character or some ("\n", a "\u" and four hex
 *  digits), and one written again as a JSON string's text (JSON in JSON: "\\n", "\\u0041"). Where one level's "\"
 *  starts an escape of the next, each character that escape decodes to comes from all of the raw text the two levels
 *  read; a "\" that starts none is itself. A surrogate pair is two escapes, two units, NFKC'd together as any non-ASCII
 *  stretch is. Line breaks written "\r\n" decode to whitespace, gone from the view. An escaped quote, at either level
 *  (a backslash and a quote, or one more level of it, or the "\u" escape whose digits are 0022), decodes to nothing
 *  with `dropQuote`: it is where a string written in a string starts or ends, and a held value split across it reads
 *  whole, as one split across two strings does in the join view (joinOf). Without it, a quote, as the base's view of
 *  JSON's escapes alone read it (a held value with a quote of its own, written escaped). With `levels` 1, the first level
 *  alone: a "\\" is a backslash, read no further. */
const jsonEscape = (dropQuote: boolean, levels: 1 | 2 = 2): Decoder => ({
  name: levels === 1 ? "json-once" : dropQuote ? "json" : "json-quoted",
  trigger: "\\",
  decode(text, at, unit) {
    const put = (char: string, end: number) => {
      if (!dropQuote || char !== '"') unit(char, at, end);
      return end;
    };
    const first = unescaped(text, at);
    if (!first) return -1;
    if (levels === 1 || first.char !== "\\") return put(first.char, first.end);
    // The first level decoded a "\": what follows it, itself read through the first level, may be a second escape.
    const second = unescaped(text, first.end);
    if (second && ESCAPED[second.char] !== undefined) return put(ESCAPED[second.char]!, second.end);
    if (second?.char === "u") {
      let end = second.end;
      let digits = "";
      for (let i = 0; i < 4; i++) {
        const digit = unescaped(text, end);
        if (!digit || !HEX(digit.char.charCodeAt(0))) break;
        digits += digit.char;
        end = digit.end;
      }
      if (digits.length === 4) return put(String.fromCharCode(Number.parseInt(digits, 16)), end);
    }
    unit("\\", at, first.end);
    return first.end;
  },
});
const JSON_ESCAPE = jsonEscape(true);
/** JSON's escapes as the base's one-family view read them: an escaped quote is a quote. */
const JSON_ESCAPE_QUOTED = jsonEscape(false);
/** JSON's escapes, decoded once: a "\" that starts an escape and what follows it, as one character, an escaped quote a
 *  quote: a JSON string's text as JSON.parse reads it. A held value that holds a backslash before a character an escape
 *  starts with ("\n", "A" as written), written by a JSON writer ("\\n", "\u0041"), reads as itself here, where the
 *  two levels JSON_ESCAPE reads make the escaped backslash and what follows it one escape; so does one with a quote of
 *  its own, written once. */
const JSON_ESCAPE_ONCE = jsonEscape(false, 1);
/** One of Python's own escapes at `at`, as its repr writes a str: an escaped apostrophe ("\'", in a string that holds
 *  both quotes) is an apostrophe, "\x" and two hex digits the character they number; with `levels` 2, either written
 *  once more as a JSON string's text too ("\\'", "\\x41": a dict a model wrote in a call's arguments, read one level
 *  down). The character and where it ends; undefined where none starts. It reads at most five characters. */
function pythonEscapeAt(text: string, at: number, levels: 1 | 2 = 2): { char: string; end: number } | undefined {
  if (text[at] !== "\\") return undefined;
  scanned.chars += Math.min(5, text.length - at);
  const from = levels === 2 && text[at + 1] === "\\" ? at + 2 : at + 1;
  if (text[from] === "'") return { char: "'", end: from + 1 };
  if (text[from] !== "x" || !HEX(text.charCodeAt(from + 1)) || !HEX(text.charCodeAt(from + 2))) return undefined;
  return { char: String.fromCharCode(Number.parseInt(text.slice(from + 1, from + 3), 16)), end: from + 3 };
}
/** Python's escapes (pythonEscapeAt) at `levels`, and the rest as `json` reads them: a single-quoted dict's strings as
 *  its repr wrote them, with one level of JSON's escapes ("\\", "\n", "\u" and four hex digits); and, written in a
 *  JSON string, both levels of each ("\\'" and "\\x41", "\\\\" and "\\n"). */
const pythonEscape = (levels: 1 | 2, json: Decoder): Decoder => ({
  name: levels === 1 ? "python" : "python-twice",
  trigger: "\\",
  decode(text, at, unit) {
    const found = pythonEscapeAt(text, at, levels);
    if (!found) return json.decode(text, at, unit);
    unit(found.char, at, found.end, true);
    return found.end;
  },
});
const PYTHON_ESCAPE = pythonEscape(1, JSON_ESCAPE_ONCE);
const PYTHON_ESCAPE_TWICE = pythonEscape(2, JSON_ESCAPE_QUOTED);
const DECIMAL = only(DIGIT);
/** The named references a writer's HTML escape emits (and a no-break space), each with its ";". */
const NAMED: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", AMP: "&", LT: "<", GT: ">", QUOT: '"' };
/** The character an HTML character reference at `at` stands for, as a browser reads one in text, and where it ends:
 *  - a named one of NAMED, with its ";" ("&amp;" is "&"); it reads at most 6 characters;
 *  - a numeric one: "&#" and decimal digits, or "&#x" or "&#X" and hex digits, any zeros first (read as nothing:
 *    "&#00065;" is "A"), then at most 7 decimal or 6 hex digits, then ";" or not (a browser reads "&#65" before a letter
 *    as "A" too). It reads its zeros and one digit past the most, each once and counted: a run of zeros is read again
 *    only by the view that copies it where no reference stands.
 *  Undefined where none starts, or it stands for no character (zero, a surrogate, past U+10FFFF, or more digits than
 *  that). */
function entityAt(text: string, at: number): { char: string; end: number } | undefined {
  if (text[at] !== "&") {
    scanned.chars++;
    return undefined;
  }
  if (text[at + 1] !== "#") {
    scanned.chars += Math.min(6, text.length - at);
    for (let length = 2; length <= 4; length++) {
      const name = text.slice(at + 1, at + 1 + length);
      if (text[at + 1 + length] === ";" && Object.hasOwn(NAMED, name)) return { char: NAMED[name]!, end: at + 2 + length };
    }
    return undefined;
  }
  const hex = text[at + 2] === "x" || text[at + 2] === "X";
  const from = at + (hex ? 3 : 2);
  const digit = hex ? HEX : DECIMAL;
  const most = hex ? 6 : 7;
  let start = from;
  while (start < text.length && text.charCodeAt(start) === 48) start++;
  let end = start;
  while (end < text.length && end - start <= most && digit(text.charCodeAt(end))) end++;
  scanned.chars += end - at + 1;
  if (end === from || end - start > most) return undefined;
  const code = end === start ? 0 : Number.parseInt(text.slice(start, end), hex ? 16 : 10);
  if (code === 0 || (code >= 0xd800 && code <= 0xdfff) || code > 0x10ffff) return undefined;
  return { char: String.fromCodePoint(code), end: text[end] === ";" ? end + 1 : end };
}
/** An HTML character reference (entityAt), as the character it stands for (a character past U+FFFF as its two UTF-16
 *  units, each from the whole reference). */
const ENTITY: Decoder = {
  name: "entity",
  trigger: "&",
  decode(text, at, unit) {
    const found = entityAt(text, at);
    if (!found) return -1;
    for (let i = 0; i < found.char.length; i++) unit(found.char[i]!, at, found.end);
    return found.end;
  },
};

/** What a text holds that a view decodes or joins, each found by one read of the text (familiesOf): a percent-encoded
 *  byte, one of JSON's escapes, an escaped quote (at either level, or as its "\u" escape), an HTML character reference's
 *  start (a numeric one's "&#", or a named one of NAMED whole), a "+", a quote, an apostrophe, an escaped backslash (or
 *  its "\u" escape: where a second level of JSON's escapes can start), one of Python's own escapes ("\'" or "\x" and
 *  two hex digits); and whether a held value read holds a backslash in a form it is read as (`ownBackslash`: so it can
 *  hold an escape's text of its own; true where no held value is given). */
type Families = { percent: boolean; escape: boolean; quoteEscape: boolean; entity: boolean; plus: boolean; quote: boolean; apostrophe: boolean; deep: boolean; python: boolean; ownBackslash: boolean };
const PERCENT_BYTE = /%[0-9a-fA-F]{2}/;
const JSON_ESCAPED = /\\(?:u[0-9a-fA-F]{4}|["\\/bfnrt])/;
const QUOTE_ESCAPED = /\\"|\\u00[2]2/;
const BACKSLASH_ESCAPED = /\\\\|\\u005[cC]/;
const PYTHON_ESCAPED = /\\(?:'|x[0-9a-fA-F]{2})/;
const ENTITY_START = /&(?:#|(?:amp|lt|gt|quot|apos|nbsp|AMP|LT|GT|QUOT);)/;
function familiesOf(text: string, needles?: Needles): Families {
  // Nine reads of the text, each to its first find at most.
  scanned.chars += 9 * text.length;
  const ownBackslash = needles === undefined || [...needles.plain, ...(needles.joined ?? [])].some((needle) => needle.includes("\\"));
  return { percent: PERCENT_BYTE.test(text), escape: JSON_ESCAPED.test(text), quoteEscape: QUOTE_ESCAPED.test(text), entity: ENTITY_START.test(text), plus: text.includes("+"), quote: text.includes('"'), apostrophe: text.includes("'"), deep: BACKSLASH_ESCAPED.test(text), python: PYTHON_ESCAPED.test(text), ownBackslash };
}

/** Which join of a JSON text's strings a view reads (joinOf): `nested`, each string's contents, a value's read again for
 *  the strings written in it (JSON in a string); `strings`, each string's contents whole, as JSON.parse gives them;
 *  `quoted`, as `strings`, with a string opened by an apostrophe too and closed by the next one (a Python repr's
 *  {'alice': 'secretpw'}); `again`, the text of each value written in quotes that `quoted` reads, read as `quoted` one
 *  level down, and nothing else (a dict written in a JSON string: a call's arguments); `both`, the `quoted` join then the
 *  `again` join, each as holds builds it once, the first's closing SEPARATOR between them. */
type JoinKind = "nested" | "strings" | "quoted" | "again" | "both";
/** A view the whole-text check reads: the text decoded by `decoders`, then squeezed (viewOf), read only where `when`
 *  says the text holds what a decoder decodes (familiesOf). `special`: where viewOf stops to do more than copy.
 *  `decoderAt`: the decoder each ASCII character triggers, by its code (no two of a view share a trigger). `join`:
 *  the view reads that join of the text's JSON strings (joinOf) in place of the text. */
type ViewSpec = { readonly when: (has: Families) => boolean; readonly decoders: readonly Decoder[]; readonly special: RegExp; readonly decoderAt: readonly (Decoder | undefined)[]; readonly join?: JoinKind };
const viewSpec = (when: (has: Families) => boolean, decoders: readonly Decoder[], join?: JoinKind): ViewSpec => ({
  when,
  decoders,
  special: new RegExp(`[\\s${decoders.map((decoder) => `\\${decoder.trigger}`).join("")}\\u0000-\\u0008\\u000e-\\u001f\\u007f-\\uffff]`, "g"),
  decoderAt: Array.from({ length: 128 }, (_, code) => decoders.find((decoder) => decoder.trigger.charCodeAt(0) === code)),
  ...(join ? { join } : {}),
});
/** The views of a text read for each held value, in order:
 *  - squeezed;
 *  - the views of one family each, as they were before the stacked ones: percent-decoded; percent-decoded with "+" as a
 *    space; JSON's escapes decoded twice, an escaped quote a quote; the same with Python's escapes at both levels too,
 *    where the text holds one of them (a held value split by "\x1b[31m" in prose with no quote, or by "\\x1b[31m" in a
 *    JSON string, reads whole: the views below read Python's escapes only in a string an apostrophe opens); and JSON's
 *    escapes decoded once, where the text holds an escape that decodes to a backslash (elsewhere the two levels read as
 *    one does). Each reads a held value that holds another family's text of its own (a literal "\n", a literal "%41",
 *    "&#65;") as itself, which a stacked view decodes, so keeping them keeps every find they made. Where the text holds
 *    one of Python's escapes, the view of JSON's escapes alone reads otherwise than the one through Python's only at
 *    those escapes, read as themselves: it is read there only for a held value with a backslash of its own (a literal
 *    "\x41", read as itself where another of its characters is a "\u" escape), so a text dense in every family costs
 *    no read more for a held value with none;
 *  - stacked: its percent-encoded bytes, JSON's escapes (twice, an escaped quote as nothing) and HTML's character
 *    references (entityAt) each decoded where it stands, so a value split by an encoded space of one family and an escaped one of
 *    another, or written half in each, or split by an escaped quote, reads whole; and the same with "+" as a space. Each
 *    is read only where it can read otherwise than the one-family views: the text has a character reference, an escaped
 *    quote, or both percent-encoding and JSON's escapes (and, with "+", any of JSON's escapes);
 *  - for a text with a quote in it, its JSON strings joined (joinOf), each string's contents read again for the strings
 *    written in it, decoded as the stacked view; and the same with "+" as a space, where the text has a "+" (a "+" after
 *    a held value's head with a character reference in it, or in JSON written in a string);
 *  - for a text with a quote in it, its JSON strings joined whole, read as the base's check of a web call's strings read
 *    them (decoded as JSON.parse decodes them, then through the one-family views): one level of JSON's escapes, an
 *    escaped quote a quote, so a held value with a quote of its own reads whole across two strings; the same
 *    percent-decoded, and with "+" as a space (a "+" after a held value's head in one string and its rest in the next);
 *    and JSON's escapes decoded twice, an escaped quote a quote (only where the text has an escaped backslash: otherwise
 *    it reads as the first). Each is read only where the text holds what it decodes;
 *  - for a text with an apostrophe in it, its strings joined whole with an apostrophe opening one too (a Python repr's
 *    single-quoted dict), one level of JSON's escapes decoded, followed by the again join (the text of each value
 *    written in quotes, read as the quoted join one level down: a dict written in a JSON string, a call's arguments)
 *    read the same way (a backslash of the dict's own, written once). A view of its own, so the views before it read an
 *    apostrophe outside a "..." string as they did; and the quoted join alone decoded through Python's escapes, where
 *    the text holds one ("\'" in a string with both quotes, "\x41"), beside it, so a backslash read as itself there
 *    still is; and, where the text holds a quote too, the again join alone through both levels of Python's escapes and
 *    of JSON's ("\\'", "\\x41", "\\t", "\"", or none). Neither level's parts are read beside the other's, so no held
 *    value reads across the two. The quoted join is never read through two levels: in a dict escaped once with no JSON
 *    string around it, "\\t" is a backslash and a "t", and a tab there would be a second decode, not a find.
 *  The decoders of a view decode in one pass: each reads at its own trigger character, so a view costs one read of the
 *  text whatever it decodes. Each view is lowered for hexes and flattened for folded identifiers in holds. */
const VIEWS: readonly ViewSpec[] = [
  viewSpec(() => true, []),
  viewSpec((has) => has.percent, [PERCENT]),
  viewSpec((has) => has.plus, [PERCENT, PLUS]),
  viewSpec((has) => has.escape && (!has.python || has.ownBackslash), [JSON_ESCAPE_QUOTED]),
  viewSpec((has) => has.python, [PYTHON_ESCAPE_TWICE]),
  viewSpec((has) => has.deep, [JSON_ESCAPE_ONCE]),
  viewSpec((has) => has.entity || has.quoteEscape || (has.percent && has.escape), [PERCENT, JSON_ESCAPE, ENTITY]),
  viewSpec((has) => has.plus && (has.entity || has.escape), [PERCENT, PLUS, JSON_ESCAPE, ENTITY]),
  viewSpec((has) => has.quote, [PERCENT, JSON_ESCAPE, ENTITY], "nested"),
  viewSpec((has) => has.quote && has.plus, [PERCENT, PLUS, JSON_ESCAPE, ENTITY], "nested"),
  viewSpec((has) => has.quote, [JSON_ESCAPE_ONCE], "strings"),
  viewSpec((has) => has.quote && has.percent, [PERCENT, JSON_ESCAPE_ONCE], "strings"),
  viewSpec((has) => has.quote && has.plus, [PERCENT, PLUS, JSON_ESCAPE_ONCE], "strings"),
  viewSpec((has) => has.quote && has.deep, [JSON_ESCAPE_QUOTED], "strings"),
  viewSpec((has) => has.apostrophe, [JSON_ESCAPE_ONCE], "both"),
  viewSpec((has) => has.apostrophe && has.python, [PYTHON_ESCAPE], "quoted"),
  viewSpec((has) => has.apostrophe && has.quote, [PYTHON_ESCAPE_TWICE], "again"),
];
/** How many views the matcher reads a text through. key-refusal.ts's read past a call's stop reads every one of them
 *  (shownIn), which a test checks against this (shownIn's `walked`). */
export const VIEW_COUNT = VIEWS.length;

// ---- The join view: a JSON text's strings read joined, so a held value split across two of them reads whole.

/** A stretch of a text the join view reads: a string's contents (a property name's, `name`), or a run of characters
 *  outside any string (a number, a word, a line after the JSON). `joins`: a run that is an operator (OPERATORS) between
 *  two value strings with nothing but whitespace and such runs around it, joining them in code (`"ab" + "cd+ef"`). */
type Part = { from: number; to: number; name: boolean; joins?: boolean };

/** Hands an array's memory back now, not when it is next collected: for a large one of its own nothing reads again. Never
 *  one cut from a pool (Buffer.from's small ones). */
const giveBack = (array: Uint8Array | Uint16Array | Uint32Array): void => void (array.buffer as ArrayBuffer & { transfer(length: number): ArrayBuffer }).transfer(0);

/** Parts in the order they are read, eight bytes each: a long text has a part every few characters. A part is told by
 *  its place here. */
class Parts {
  private units = new Uint32Array(0);
  count = 0;

  /** Adds text [from, to), and returns its place. */
  add(from: number, to: number, name: boolean): number {
    const at = 2 * this.count;
    if (at === this.units.length) {
      const longer = (this.units.buffer as ArrayBuffer & { transfer(length: number): ArrayBuffer }).transfer(Math.max(256, 8 * Math.ceil(0.75 * at)));
      this.units = new Uint32Array(longer);
    }
    this.units[at] = from;
    this.units[at + 1] = to * 4 + (name ? 1 : 0);
    return this.count++;
  }

  /** The part is an operator that joins two strings (Part `joins`). */
  joinsTwo(place: number): void {
    this.units[2 * place + 1]! |= 2;
  }

  from(place: number): number {
    return this.units[2 * place]!;
  }

  to(place: number): number {
    return this.units[2 * place + 1]! >>> 2;
  }

  name(place: number): boolean {
    return (this.units[2 * place + 1]! & 1) !== 0;
  }

  joins(place: number): boolean {
    return (this.units[2 * place + 1]! & 2) !== 0;
  }

  list(): Part[] {
    return Array.from({ length: this.count }, (_, place) => ({ from: this.from(place), to: this.to(place), name: this.name(place), ...(this.joins(place) ? { joins: true } : {}) }));
  }

  done(): void {
    giveBack(this.units);
    this.units = new Uint32Array(0);
    this.count = 0;
  }
}

/** The runs that join two strings in code: "+", Python's line continuation "\" (before the "+" on the next line, or
 *  with none), and the two together as Python takes them, "+" then "\" before a line break ("\+" is no code). */
const OPERATORS: ReadonlySet<string> = new Set(["+", "\\", "+\\"]);

/** A letter or a digit, of any script: an apostrophe with one on each side ("Here's", "I've", "l'eau") is prose. */
const WORDY = /^[\p{L}\p{N}]$/u;

/** A character of a word: a letter or a digit, of any script, or "_". */
const WORD_CHAR = /^[\p{L}\p{N}_]$/u;
const ASCII_WORD = only("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_");

/** The prefixes code writes before a quote: a word that is exactly one before an apostrophe makes it open a string,
 *  whatever follows. Python's, in any case (r'...', Rb'...', Python 2's ur'...'), held lower case here; and in the case
 *  written, SQL's (N'...', E'...', X'...') and C's (L'x', u8'x'); SQL's B'...', C's u'x' and U'x' and Rust's b'x' are
 *  Python's b and u in another case. A Delphi control character, "#" and digits (#13'...'), is one too (partsOf). */
const STRING_PREFIXES: ReadonlySet<string> = new Set(["r", "u", "b", "f", "br", "rb", "fr", "rf", "ur"]);
const CASED_PREFIXES: ReadonlySet<string> = new Set(["N", "E", "X", "L", "u8"]);

/** JSON's punctuation between its values. */
const STRUCTURE = only("{}[],:");

/** Whether a run outside a string can end at `code` (partsOf): a quote, whitespace, JSON's punctuation, or at level 1 a
 *  "\", which unitAt reads as an escape. */
const endsRun = (code: number, level: 0 | 1): boolean => code === 0x22 || (level === 1 && code === 0x5c) || isSpace(code) || STRUCTURE(code);

/** Whether each character of `text` is Latin-1 (below U+0100). */
function latin1(text: string): boolean {
  for (let k = 0; k < text.length; k++) if (text.charCodeAt(k) > 0xff) return false;
  return true;
}

/** The character of a JSON text at `at` (before `to`) as `level` reads it, and where it ends: at level 0 each raw
 *  character is itself; at level 1, the text of a string, an escape is the character it stands for ("\" and one
 *  character, "\u" and four hex digits), so a string written in that string has its quotes as "\"". */
function unitAt(text: string, at: number, to: number, level: 0 | 1): { char: string; end: number } {
  if (level === 0 || text[at] !== "\\" || at + 1 >= to) {
    scanned.chars++;
    return { char: text[at]!, end: at + 1 };
  }
  const next = text[at + 1]!;
  if (next === "u" && at + 6 <= to) {
    scanned.chars += 6;
    let hex = true;
    for (let i = at + 2; i < at + 6; i++) hex &&= HEX(text.charCodeAt(i));
    if (hex) return { char: String.fromCharCode(Number.parseInt(text.slice(at + 2, at + 6), 16)), end: at + 6 };
  }
  scanned.chars += 2;
  return { char: ESCAPED[next] ?? next, end: at + 2 };
}

/** The parts of text[from, to) as JSON at `level`, in order, added to `out`: each string's contents, a property name's
 *  (a string the next character after whitespace of which is ":") whole; a value's, at level 0 with `nested`, read again
 *  at level 1 for the strings written in it (JSON in a string), each of its parts added in its place, and else whole; and
 *  each run of characters outside a string that are neither whitespace nor JSON's punctuation. A string with no closing
 *  quote runs to `to`. Any text is read so, JSON or not: a quote in prose opens a string as one in JSON does. With
 *  `quoted`, an apostrophe opens a string too, closed by the next apostrophe or a line break, as a single-quoted literal
 *  of Python or JavaScript is (a quote inside it is text, as an apostrophe inside a "..." string is), except one with a
 *  letter or a digit on each side, prose's ("Here's"), which opens none: so an odd number of them before code does not
 *  turn its literals the wrong way round. One after a word that is exactly a string prefix (STRING_PREFIXES: r'...', N'...',
 *  u8'x', #13'...') opens a string all the same. At level 0, with `written`, the span of each value written in quotes is added
 *  to it (the again join reads it one level down). With `main`, the text is read as main read it (at 712b392): every
 *  apostrophe opens a string, closed by the next one only, and no operator `joins`. Returns how main's reading reads it
 *  otherwise (OPERATES, PAIRS; 0 with `main`). Each character is read at most three times (at level 0, at level 1, and
 *  in the whitespace after a string looking for a ":"). */
function partsOf(text: string, from: number, to: number, level: 0 | 1, out: Parts, kind: JoinKind = "nested", written?: Parts, main = false): number {
  let bare = -1;
  // How main's reading would read this text otherwise (OPERATES, PAIRS).
  let differs = 0;
  // The run's characters while it could be an operator (OPERATORS; "" once it cannot), whether the last part added here
  // is a string or a name (or an operator after one), and the operators after it that a string will make `joins` (any other run,
  // or JSON's punctuation, ends them).
  let lone = "";
  let string = false;
  let operators: number[] = [];
  // The character before this one at this level (after a string, its quote); the word that ends there (its first three
  // characters; "" when no word ends there), whether it is all digits, and the character before it.
  let last = "";
  let word = "";
  let digits = false;
  let beforeWord = "";
  const endBare = (end: number) => {
    if (bare >= 0) {
      const part = out.add(bare, end, false);
      if (string && OPERATORS.has(lone)) operators.push(part);
      else [string, operators] = [false, []];
    }
    bare = -1;
  };
  for (let at = from; at < to; ) {
    const { char, end } = unitAt(text, at, to, level);
    const code = char.charCodeAt(0);
    let quote = char === '"';
    if (kind === "quoted" && char === "'" && main) quote = true;
    else if (kind === "quoted" && char === "'") {
      // The character after it as it stands (an escape there is no letter).
      if (end < to) scanned.chars++;
      const prefix = (word.length > 0 && word.length < 3 && (STRING_PREFIXES.has(word.toLowerCase()) || CASED_PREFIXES.has(word))) || (word.length > 0 && digits && beforeWord === "#");
      quote = prefix || !(WORDY.test(last) && end < to && WORDY.test(text[end]!));
      if (!quote) differs |= PAIRS;
    }
    // Only an apostrophe of the quoted join asks for the word before it.
    if (kind === "quoted" && !main) {
      if (code < 128 ? ASCII_WORD(code) : WORD_CHAR.test(char)) {
        if (word === "") [beforeWord, digits] = [last, true];
        if (word.length < 3) word += char;
        digits &&= char >= "0" && char <= "9";
      } else word = "";
      last = char;
    }
    if (!quote) {
      if (isSpace(code)) endBare(at);
      else if (STRUCTURE(code)) {
        endBare(at);
        [string, operators] = [false, []];
      } else if (bare < 0) [bare, lone] = [at, char];
      else lone = lone.length === 1 ? lone + char : "";
      at = end;
      // The rest of a run no longer an operator, to the next character that could end it, read as unitAt reads it:
      // each unit is itself, but an escape at level 1, and the quoted join's apostrophes and words are left to the loop.
      if (bare >= 0 && lone === "" && kind !== "quoted") {
        for (let code = text.charCodeAt(at); at < to && !endsRun(code, level); code = text.charCodeAt(++at)) scanned.chars++;
      } else if (bare >= 0 && lone === "") {
        // The quoted join's: to the next character that is not ASCII or could open a string or end the run, the word
        // that ends there read as the loop reads it.
        const start = at;
        let stop = start - 1;
        for (let code = text.charCodeAt(at); at < to && code < 128 && code !== 0x27 && !endsRun(code, level); code = text.charCodeAt(++at)) if (!ASCII_WORD(code)) stop = at;
        scanned.chars += at - start;
        if (!main && at > start) {
          if (stop >= start) [word, last] = ["", text[stop]!];
          if (stop + 1 < at) {
            if (word === "") [beforeWord, digits] = [last, true];
            word += text.slice(stop + 1, stop + 4 - word.length > at ? at : stop + 4 - word.length);
            for (let k = stop + 1; k < at && digits; k++) digits = isDigit(text.charCodeAt(k));
            last = text[at - 1]!;
          }
        }
      }
      continue;
    }
    endBare(at);
    const before = operators;
    [string, operators] = [true, []];
    // The string: to its closing quote, each escape (a "\" and the character after it) passed over whole.
    let close = end;
    // A string at level 0, where each unit is the character itself: read to its closing quote as the loop below does.
    if (level === 0 && char === '"') {
      while (close < to) {
        const unit = text.charCodeAt(close);
        scanned.chars++;
        if (unit === 0x22) break;
        if (unit === 0x5c && close + 1 < to) {
          scanned.chars++;
          close += 2;
        } else close++;
      }
    } else while (close < to) {
      const inner = unitAt(text, close, to, level);
      if (inner.char === char) break;
      if (char === "'" && !main && (inner.char === "\n" || inner.char === "\r")) {
        differs |= PAIRS;
        break;
      }
      close = inner.char === "\\" && inner.end < to ? unitAt(text, inner.end, to, level).end : inner.end;
    }
    const after = close < to ? unitAt(text, close, to, level).end : to;
    // A name, when the next character past whitespace is a ":".
    let ahead = after;
    let next = "";
    while (ahead < to) {
      const unit = unitAt(text, ahead, to, level);
      if (!isSpace(unit.char.charCodeAt(0))) {
        next = unit.char;
        break;
      }
      ahead = unit.end;
    }
    // The operators before it join two values; before a name, none.
    if (next !== ":" && !main && before.length > 0) {
      for (const operator of before) out.joinsTwo(operator);
      differs |= OPERATES;
    }
    if (next === ":") out.add(end, close, true);
    else if (level === 0 && kind === "nested") differs |= partsOf(text, end, close, 1, out, kind, undefined, main);
    else {
      out.add(end, close, false);
      if (level === 0 && char === '"') written?.add(end, close, false);
    }
    at = after;
  }
  endBare(to);
  return differs;
}

/** `text`'s join of `kind` (JoinKind): its parts (partsOf) read three times over, each time joined, each part followed by a space (gone
 *  from the view, and no escape reads past it): the values and the runs outside strings; the property names; then all
 *  of them. Each pass is closed by SEPARATOR, which a view of a join keeps and no needle holds, so no value reads across
 *  two passes (holds reads a U+FFFF the text brought as a NUL first, so it is the only one). A held value split across two values with a name between them ({"title":"see <H>","snippet":"<R> more"}),
 *  across two names, across a name and its value, across a quote of JSON written in a string, or across a string and
 *  the line after the JSON reads whole in one of them. A view decodes and squeezes the join as any text (viewOf), each
 *  part's characters keeping their source: with `cuts` (merged spans of `text`), the spans of each part a cut covers
 *  are moved to where the part stands in the join (`cuts` of the join), so a value the finds cut in place in each
 *  string is covered there too. The cuts' cursor only goes forward within a pass: each cut is passed once a pass. A
 *  join is the same for every view that reads it: holds builds each kind once per text. With `main`, its parts are read
 *  as main's reading reads them (partsOf); its `differs`, how main's reading reads the text otherwise. */
function joinOf(text: string, kind: Exclude<JoinKind, "both">, cuts?: readonly Span[], main = false, propertyNamesOnly = false): Join {
  const parts = new Parts();
  let differs: number;
  if (kind === "again") {
    // The quoted join's values written in quotes, each read one level down, in the text's order.
    const [outer, written] = [new Parts(), new Parts()];
    differs = partsOf(text, 0, text.length, 0, outer, "quoted", written, main);
    outer.done();
    for (let place = 0; place < written.count; place++) differs |= partsOf(text, written.from(place), written.to(place), 1, parts, "quoted", undefined, main);
    written.done();
  } else differs = partsOf(text, 0, text.length, 0, parts, kind, undefined, main);
  const moved: Span[] = [];
  let length = 0;
  // The values' pass leaves out the operators that join two strings (partsOf `joins`), so a held value split across
  // them reads whole; the pass over all of them reads them as they stand. Where it left one out and main's reading
  // pairs the quotes as this one does, a fourth pass reads the values as main's does, with the operators: all main's
  // reading reads, without a second join (holds).
  const names = (place: number) => parts.name(place);
  const passes = propertyNamesOnly ? [names] : [(place: number) => !parts.name(place) && !parts.joins(place), names, () => true];
  if (!propertyNamesOnly && differs === OPERATES) passes.push((place) => !parts.name(place));
  // Each pass's parts, a space after each, and its SEPARATOR, written as UTF-16 units.
  let most = passes.length;
  for (const pass of passes) for (let place = 0; place < parts.count; place++) if (pass(place)) most += parts.to(place) - parts.from(place) + 1;
  const written = new Uint16Array(most);
  const bytes = Buffer.from(written.buffer);
  for (const pass of passes) {
    let cut = 0;
    for (let place = 0; place < parts.count; place++) {
      if (!pass(place)) continue;
      const [start, end] = [parts.from(place), parts.to(place)];
      scanned.chars++;
      if (cuts) {
        while (cut < cuts.length && cuts[cut]![1] <= start) {
          cut++;
          scanned.chars++;
        }
        for (let k = cut; k < cuts.length && cuts[k]![0] < end; k++) {
          scanned.chars++;
          const [from, to] = [Math.max(start, cuts[k]![0]), Math.min(end, cuts[k]![1])];
          if (from < to) moved.push([length + from - start, length + to - start]);
        }
      }
      if (end - start >= COPY_LEAST) {
        bytes.write(text.slice(start, end), 2 * length, "utf16le");
        length += end - start;
      } else for (let at = start; at < end; at++) written[length++] = text.charCodeAt(at);
      written[length++] = 0x20;
    }
    written[length++] = 0xffff;
  }
  // The join written once.
  scanned.chars += length;
  parts.done();
  const join = bytes.toString("utf16le");
  giveBack(written);
  return { text: join, ...(cuts ? { cuts: moved } : {}), differs };
}

/** How main's reading of a text's quotes (as at 712b392: every apostrophe opens a string, closed by the next, and no
 *  operator is left out) differs from this one (partsOf): `OPERATES`, an operator joins two strings, which only the
 *  values' pass reads otherwise; `PAIRS`, an apostrophe opens no string here (prose's, before no string prefix), or its
 *  string ends at a line break, so the two pair the quotes otherwise from there. */
const OPERATES = 1;
const PAIRS = 2;

/** A join's text, its cuts (with `cuts`), and how main's reading reads the text otherwise (OPERATES, PAIRS). */
type Join = { text: string; cuts?: Span[]; differs: number };

/** Two joins one after the other (JoinKind `both`), the second's cuts moved past the first; written once. */
function bothOf(first: Join, second: Join): Join {
  const text = first.text + second.text;
  scanned.chars += text.length;
  const differs = first.differs | second.differs;
  if (!first.cuts || !second.cuts) return { text, differs };
  const at = first.text.length;
  return { text, cuts: [...first.cuts, ...second.cuts.map(([start, end]): Span => [at + start, at + end])], differs };
}

/** `text` as the whole-text check reads it: decoded by `spec`'s decoders, then squeezed (squeeze: NFKC, its whitespace
 *  and its characters that render as nothing gone), as a held value's needles are. The squeeze is applied to each
 *  stretch of non-ASCII characters with the ASCII character before it, which gives what it gives over the whole text (an
 *  ASCII character is a starter nothing composes onto), and each character it makes comes from that whole stretch. A
 *  control character (isControl) is dropped, as it stands or as a decoder made it, and so is SEPARATOR, unless
 *  `separates` and it stands in the text as it is (a join's own, or a caller's: holds), where it is copied, never
 *  squeezed. A terminal control (isTerminal) is dropped as any control is, and the view is then `marked` with the
 *  units it read, for readingsOf; with `screen`, each unit it does not show is dropped too. With `cuts` (merged spans of `text`), the view's
 *  covered stretches: where every character comes from inside one cut. With `ends`, the place in `text` after what each
 *  character of the view comes from, in order (shownEnds). */
function viewOf(text: string, spec: ViewSpec, cuts?: readonly Span[], separates = false, screen?: Screen, ends?: number[], limit = Number.POSITIVE_INFINITY): View {
  const squeezed = squeezeOnce();
  const out: string[] = [];
  const covered: Span[] = [];
  let length = 0;
  let cut = 0;
  let marked = false;
  // The characters the decoders and the copy hand on (units), counted and kept as they come (record), for readingsOf
  // where a terminal control is among them. With `screen`, a unit it does not show is skipped as a control is.
  let units = 0;
  const record: string[] = [];
  const hiddenBefore = screen && hiddenBeforeOf(screen);
  const cover = (from: number, to: number) => {
    const last = covered.at(-1);
    if (last && last[1] === from) last[1] = to;
    else covered.push([from, to]);
  };
  /** Text characters [from, to) as they are, all ASCII and none whitespace. */
  const emitSlice = (from: number, to: number) => {
    if (to <= from) return;
    out.push(text.slice(from, to));
    if (ends) for (let k = from + 1; k <= to; k++) ends.push(k);
    if (cuts) {
      // The cover's cursor only goes forward: each cut is passed once in the whole view.
      while (cut < cuts.length && cuts[cut]![1] <= from) {
        cut++;
        scanned.chars++;
      }
      for (let k = cut; k < cuts.length && cuts[k]![0] < to; k++) {
        scanned.chars++;
        const start = Math.max(from, cuts[k]![0]);
        const end = Math.min(to, cuts[k]![1]);
        if (start < end) cover(length + start - from, length + end - from);
      }
    }
    length += to - from;
  };
  /** View characters `chars`, each made of text [from, to). */
  const emit = (chars: string, from: number, to: number) => {
    if (!chars) return;
    out.push(chars);
    if (ends) for (let i = 0; i < chars.length; i++) ends.push(to);
    if (cuts) {
      while (cut < cuts.length && cuts[cut]![1] <= from) {
        cut++;
        scanned.chars++;
      }
      if (cut < cuts.length && cuts[cut]![0] <= from && to <= cuts[cut]![1]) cover(length, length + chars.length);
    }
    length += chars.length;
  };
  // The last ASCII character read, held back in case a non-ASCII one composes onto it; and the stretch being gathered
  // for NFKC.
  type Unit = { char: string; from: number; to: number };
  let held: Unit | undefined;
  let group: { chars: string; from: number; to: number; lead?: Unit } | undefined;
  const flushHeld = () => {
    if (held && !isSpace(held.char.charCodeAt(0))) emit(held.char, held.from, held.to);
    held = undefined;
  };
  const flushGroup = () => {
    if (!group) return;
    // The stretch squeezed twice: whole, and without its lead.
    scanned.chars += 2 * group.chars.length;
    const made = squeezed(group.chars);
    const { lead } = group;
    const rest = lead ? squeezed(group.chars.slice(lead.char.length)) : "";
    // Where nothing composed onto the ASCII character, it comes from itself alone: a value cut in place right before
    // a non-ASCII character is still covered to its last character. A stretch that squeezes to nothing (characters that
    // render as nothing) adds nothing to the view, as whitespace adds nothing.
    if (lead && made === squeezed(lead.char) + rest) {
      held = lead;
      flushHeld();
      emit(rest, lead.to, group.to);
    } else emit(made, group.from, group.to);
    group = undefined;
  };
  const unit = (char: string, from: number, to: number) => {
    const code = char.charCodeAt(0);
    const index = units++;
    if (screen) {
      if (!screen.shown[index]) return;
    } else {
      if (isTerminal(code)) marked = true;
      record.push(char);
    }
    // A control character, or SEPARATOR, as it stands or decoded, is nothing: dropped before anything is flushed, so
    // the characters either side of it compose as they would with it gone (as squeeze drops it before NFKD). A
    // terminal control is one too.
    if (isControl(code) || char === SEPARATOR) return;
    if (code >= 128) {
      if (group) {
        group.chars += char;
        group.to = to;
      } else {
        group = held ? { chars: held.char + char, from: held.from, to, lead: held } : { chars: char, from, to };
        held = undefined;
      }
      return;
    }
    flushGroup();
    flushHeld();
    held = { char, from, to };
  };
  const special = new RegExp(spec.special.source, "g");
  let at = 0;
  while (at < text.length && !(ends && ends.length >= limit)) {
    special.lastIndex = at;
    const hit = special.exec(text);
    const stop = hit ? hit.index : text.length;
    // The characters copied as they are, and the special one that stopped the search.
    scanned.chars += (hit ? stop + 1 : stop) - at;
    if (stop > at) {
      const index = units;
      units += stop - at;
      if (!screen) record.push(text.slice(at, stop));
      if (screen && hiddenBefore![units] !== hiddenBefore![index]) {
        // Some of the run a terminal does not show: each character of it read alone, the ones it hides skipped.
        scanned.chars += stop - at;
        for (let k = at; k < stop; k++) {
          if (!screen.shown[index + k - at]) continue;
          flushGroup();
          flushHeld();
          held = { char: text[k]!, from: k, to: k + 1 };
        }
      } else {
        flushGroup();
        flushHeld();
        emitSlice(at, stop - 1);
        held = { char: text[stop - 1]!, from: stop - 1, to: stop };
      }
    }
    if (!hit) break;
    const char = text[stop]!;
    let end = -1;
    for (const decoder of spec.decoders) if (decoder.trigger === char) end = decoder.decode(text, stop, unit);
    if (end >= 0) at = end;
    else if (char.charCodeAt(0) < 128 && isSpace(char.charCodeAt(0))) {
      // A run of ASCII whitespace is gone from the view: only its last character is held, as the one a non-ASCII
      // character after it could compose onto.
      // Each of its characters is a unit (a space takes a terminal cell a backspace can strike out); one the screen
      // hides whole is skipped as a control is.
      BLANKS.lastIndex = stop;
      BLANKS.test(text);
      const run = BLANKS.lastIndex - stop;
      scanned.chars += run;
      const index = units;
      units += run;
      if (!screen) record.push(text.slice(stop, BLANKS.lastIndex));
      if (!screen || hiddenBefore![units]! - hiddenBefore![index]! < run) {
        flushGroup();
        flushHeld();
        held = { char: text[BLANKS.lastIndex - 1]!, from: BLANKS.lastIndex - 1, to: BLANKS.lastIndex };
      }
      at = BLANKS.lastIndex;
    } else if (separates && char === SEPARATOR) {
      // A separator as it stands is copied, never squeezed, and nothing composes across it.
      flushGroup();
      flushHeld();
      emit(char, stop, stop + 1);
      at = stop + 1;
    } else {
      unit(char, stop, stop + 1);
      at = stop + 1;
    }
  }
  flushGroup();
  flushHeld();
  if (!marked) return { text: out.join(""), covered };
  const recorded = record.join("");
  scanned.chars += recorded.length;
  const units16 = new Uint16Array(recorded.length);
  for (let k = 0; k < recorded.length; k++) units16[k] = recorded.charCodeAt(k);
  return { text: out.join(""), covered, marked: units16 };
}

/** How many of a screen's units it hides before each unit, and in all (viewOf reads a run of units at once by it). */
function hiddenBeforeOf({ shown }: Screen): Int32Array {
  const before = new Int32Array(shown.length + 1);
  for (let k = 0; k < shown.length; k++) before[k + 1] = before[k]! + (shown[k] ? 0 : 1);
  scanned.chars += shown.length;
  return before;
}

const isHigh = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;
/** A character of zero width on a terminal: a default-ignorable one (a zero-width space or joiner, a word joiner, a
 *  byte order mark, a variation selector, a soft hyphen) or a combining mark; not a Hangul filler, which shows as a
 *  blank cell. */
const ZERO_WIDTH = /^(?![\u115f\u3164\uffa0])[\p{Default_Ignorable_Code_Point}\p{Mn}\p{Me}]$/u;
/** Whether a unit takes no cell on a terminal, so a backspace after it strikes out the character before it: a control
 *  character (C0, tab to carriage return, DEL, C1) or a character of zero width. "The views drop it" is not this: a
 *  space, a no-break space, the braille blank, a private use character and a noncharacter each take a cell (a blank,
 *  a box or a glyph), as does half of a surrogate pair. */
const placeless = (code: number): boolean =>
  (isControl(code) && !isTerminal(code)) || (code >= 0x09 && code <= 0x0d) || (code >= 0xa0 && !isHigh(code) && !isLow(code) && zeroWidth(code));
/** ZERO_WIDTH of each UTF-16 unit, tested once each: 0 where not yet, 1 where not, 2 where it is. */
const WIDTHS = new Uint8Array(0x10000);
const zeroWidth = (code: number): boolean => (WIDTHS[code] ||= ZERO_WIDTH.test(String.fromCharCode(code)) ? 2 : 1) === 2;
/** Whether a terminal passes over a unit inside a sequence without ending it: a NUL or a DEL (ignored), any other C0
 *  control but ESC, CAN and SUB (run: a backspace moves back), a BEL but where it ends an OSC, a C1 control but the
 *  8-bit CSI, ST and OSC, and a character of zero width (placeless). */
const passedIn = (code: number, osc: boolean): boolean =>
  code === 0x18 || code === 0x1a || code === 0x1b || code === 0x9b || code === 0x9c || code === 0x9d || code === 0x20 || (osc && code === 0x07)
    ? false
    : code < 0x20 || placeless(code);

/** Units a terminal sequence is read over, at places up to `end`: each unit's code, and the place after it
 *  (screenOf reads a view's units, one place each). */
type SequenceUnits = {
  readonly end: number;
  readonly code: (at: number) => number;
  readonly next: (at: number) => number;
};

/** The terminal sequence that `intro` (ESC, U+009B or U+009D) opens, read from place `from` on as a terminal reads it:
 *  where it ends (the place after its last unit) and the backspaces inside it; undefined where it opens none; "open"
 *  where the units end before it does (all of them it read could still be its own). A CSI (ESC "[" or U+009B):
 *  parameter bytes (0x30-0x3F), intermediate bytes (0x20-0x2F), then a final byte (0x40-0x7E); a printable character
 *  past ASCII inside it neither ends nor aborts it (a DEC parser reads a GR code as its GL one and goes to csi_ignore
 *  for a byte out of place), so the rest is read to the final byte. An OSC (ESC "]" or U+009D): to a BEL, a U+009C, or
 *  ESC and a backslash; an 8-bit CSI or OSC, or an ESC and anything else, first means none. Any other escape: ESC,
 *  intermediate bytes, a final byte (0x30-0x7E). Inside any of them CAN or SUB aborts the sequence (it ends there,
 *  shown as nothing), and the units a terminal passes over (passedIn) are passed over. Each unit is read once. */
function sequenceAt(units: SequenceUnits, intro: number, from: number): { end: number; backspaces: number } | "open" | undefined {
  let k = from;
  let backspaces = 0;
  let read = 0;
  let ranOut = false;
  const byte = (osc: boolean): number => {
    for (; k < units.end; k = units.next(k)) {
      read++;
      const code = units.code(k);
      if (!passedIn(code, osc)) return code;
      if (code === 0x08) backspaces++;
    }
    ranOut = true;
    return -1;
  };
  const step = () => {
    k = units.next(k);
  };
  const aborts = (code: number): boolean => code === 0x18 || code === 0x1a;
  const csi = (): boolean => {
    let code = byte(false);
    while (code >= 0x30 && code <= 0x3f) (step(), (code = byte(false)));
    while (code >= 0x20 && code <= 0x2f) (step(), (code = byte(false)));
    if (code >= 0xa0) while (code >= 0xa0 || (code >= 0x20 && code <= 0x3f)) (step(), (code = byte(false)));
    return (code >= 0x40 && code <= 0x7e) || aborts(code);
  };
  const osc = (): boolean => {
    for (let code = byte(true); code >= 0; code = byte(true)) {
      if (code === 0x07 || code === 0x9c || aborts(code)) return true;
      if (code === 0x9b || code === 0x9d) return false;
      step();
      if (code === 0x1b) return byte(true) === 0x5c;
    }
    return false;
  };
  let ended: boolean;
  if (intro === 0x9b) ended = csi();
  else if (intro === 0x9d) ended = osc();
  else {
    let code = byte(false);
    if (code === 0x5b) (step(), (ended = csi()));
    else if (code === 0x5d) (step(), (ended = osc()));
    else {
      while (code >= 0x20 && code <= 0x2f) (step(), (code = byte(false)));
      ended = (code >= 0x30 && code <= 0x7e) || aborts(code);
    }
  }
  scanned.chars += read + 1;
  return ended ? { end: units.next(k), backspaces } : ranOut ? "open" : undefined;
}

/** What a view's build writes as it reads: its text, and the same text in ASCII lowercase with its separators (SEPARATORS)
 *  left out, which every hex and folded needle in the text stands in (`flat`; NO_NEEDLE where it holds a character no
 *  such needle does). Each is written a character at a time into a buffer of its own; what the cuts cover of each is
 *  kept beside it. A caller's own over the views of one text, one after another (Seen), so the buffers are made once. */
class Writer {
  bytes: Buffer = NO_BYTES;
  flat: Buffer = NO_BYTES;
  count = 0;
  flatCount = 0;
  marked = false;
  // The last ASCII character read, whitespace too (-1 for none), which a stretch of non-ASCII ones takes as its lead,
  // and that stretch ("" for none).
  held = -1;
  group = "";
  // The cut each was read from (-1 for none): the last ASCII character, the stretch's lead (-2 where it has none), and
  // the first and the last of its other characters. `afterHeld`: the cut the text right after the last ASCII character
  // is in, which its caller says before a stretch takes it as its lead.
  heldCut = -1;
  afterHeld = -1;
  private leadCut = -2;
  private firstCut = -1;
  private lastCut = -1;
  // The lengths of the text and of `flat` before the buffers.
  private before = 0;
  private flatBefore = 0;
  private covered: Span[] | undefined;
  private flatCovered: Span[] | undefined;
  private sections: string[] = [];
  private pieces: string[] = [];
  private flats: string[] = [];
  private squeezed = squeezeOnce();

  /** Ready for a view of a text of `length` characters: what its buffers hold is never more, as each decoder makes at
   *  most one unit of each character it reads, and what squeezes to more is a piece of its own (write). */
  start(length: number, covers: boolean): void {
    if (this.bytes.length < length) {
      if (this.bytes.length > 0) for (const old of [this.bytes, this.flat]) giveBack(old);
      [this.bytes, this.flat] = [Buffer.allocUnsafeSlow(length), Buffer.allocUnsafeSlow(length)];
    }
    this.count = this.flatCount = this.before = this.flatBefore = 0;
    this.marked = false;
    this.held = this.heldCut = -1;
    this.group = "";
    [this.sections, this.pieces, this.flats] = [[], [], []];
    [this.covered, this.flatCovered] = covers ? [[], []] : [undefined, undefined];
    this.squeezed = squeezeOnce();
  }

  /** Covers what was written since the buffers held `count` and `flatCount` characters. */
  cover(count: number, flatCount: number): void {
    coverTo(this.covered!, this.before + count, this.before + this.count);
    coverTo(this.flatCovered!, this.flatBefore + flatCount, this.flatBefore + this.flatCount);
  }

  /** One unit of the view, from inside cut number `cut` (-1 for none): whitespace, a control character and a SEPARATOR
   *  that is not the join's are nothing, and each stretch of non-ASCII characters is squeezed with the ASCII character
   *  before it, whitespace too. */
  read(code: number, cut: number): void {
    if (code >= 128) {
      if (isControl(code) || code === 0xffff) {
        if (isTerminal(code)) this.marked = true;
        return;
      }
      if (this.group === "") {
        this.leadCut = -2;
        this.firstCut = cut;
        if (this.held >= 0) {
          // The lead is the last of the buffers, unless it is whitespace, which is never there.
          if (KEEPS[this.held]) {
            this.count--;
            this.flatCount -= FLAT_KEEPS[this.held]!;
            if (this.covered && this.heldCut >= 0) {
              uncover(this.covered, this.before + this.count);
              uncover(this.flatCovered!, this.flatBefore + this.flatCount);
            }
          }
          this.group = String.fromCharCode(this.held);
          this.leadCut = this.heldCut;
          this.firstCut = this.afterHeld;
        }
      }
      this.held = -1;
      this.group += String.fromCharCode(code);
      this.lastCut = cut;
      return;
    }
    if (isControl(code)) {
      if (isTerminal(code)) this.marked = true;
      return;
    }
    if (this.group !== "") this.flushGroup();
    this.held = code;
    this.heldCut = cut;
    if (!KEEPS[code]) return;
    this.bytes[this.count++] = code;
    this.flat[this.flatCount] = FLAT[code]!;
    this.flatCount += FLAT_KEEPS[code]!;
    if (cut >= 0) this.cover(this.count - 1, this.flatCount - FLAT_KEEPS[code]!);
  }

  /** The join's own SEPARATOR, from inside cut number `cut`. */
  separator(cut: number): void {
    if (this.group !== "") this.flushGroup();
    this.endSection();
    this.flat[this.flatCount++] = NO_NEEDLES;
    this.before++;
    if (cut >= 0) {
      coverTo(this.covered!, this.before - 1, this.before);
      coverTo(this.flatCovered!, this.flatBefore + this.flatCount - 1, this.flatBefore + this.flatCount);
    }
    this.held = -1;
  }

  /** The view's text, cut at each separator, and `flat`; and what the cuts cover of each. */
  end(): Reading {
    if (this.group !== "") this.flushGroup();
    this.endSection();
    this.flushFlat();
    const { sections, covered, flatCovered } = this;
    return { sections, flat: joined(this.flats), ...(covered && flatCovered ? { covered, flatCovered } : {}) };
  }

  private flushBytes(): void {
    if (this.count > 0) this.pieces.push(this.bytes.toString("latin1", 0, this.count));
    this.before += this.count;
    this.count = 0;
  }

  private flushFlat(): void {
    if (this.flatCount > 0) this.flats.push(this.flat.toString("latin1", 0, this.flatCount));
    this.flatBefore += this.flatCount;
    this.flatCount = 0;
  }

  private endSection(): void {
    this.flushBytes();
    this.sections.push(joined(this.pieces));
    this.pieces = [];
  }

  /** What a stretch of `most` characters squeezed to. One of no more Latin-1 characters than its own (an accented Latin
   *  letter squeezes to its ASCII letter) goes on in the buffers, which then never hold more than the characters read;
   *  any other is a piece of its own. */
  private write(out: string, most: number, covers: boolean): void {
    if (out.length <= most && latin1(out)) {
      const [count, flatCount] = [this.count, this.flatCount];
      for (let k = 0; k < out.length; k++) {
        const code = out.charCodeAt(k);
        this.bytes[this.count++] = code;
        this.flat[this.flatCount] = FLAT[code]!;
        this.flatCount += FLAT_KEEPS[code]!;
      }
      if (covers) this.cover(count, flatCount);
      return;
    }
    this.flushBytes();
    this.flushFlat();
    let flat = "";
    for (let k = 0; k < out.length; k++) {
      const code = out.charCodeAt(k);
      if (code > 0xff) flat += NO_NEEDLE;
      else if (FLAT_KEEPS[code]) flat += String.fromCharCode(FLAT[code]!);
    }
    this.pieces.push(out);
    this.flats.push(flat);
    this.before += out.length;
    this.flatBefore += flat.length;
    if (covers) this.cover(-out.length, -flat.length);
  }

  flushGroup(): void {
    const { group, leadCut, firstCut, lastCut, squeezed } = this;
    scanned.chars += group.length;
    const out = squeezed(group);
    this.group = "";
    if (this.covered && leadCut !== -2 && out !== "") {
      // Where nothing composed onto the lead, it comes from itself alone, as viewOf reads it.
      const lead = squeezed(group[0]!);
      const rest = squeezed(group.slice(1));
      scanned.chars += group.length;
      if (out === lead + rest) {
        if (lead !== "") this.write(lead, 1, leadCut >= 0);
        if (rest !== "") this.write(rest, group.length - 1, firstCut >= 0 && firstCut === lastCut);
        return;
      }
    }
    const from = leadCut === -2 ? firstCut : leadCut;
    this.write(out, group.length, this.covered !== undefined && from >= 0 && from === lastCut);
  }
}
/** `covered`, a view's covered stretches in order, with [from, to) after them. */
function coverTo(covered: Span[], from: number, to: number): void {
  if (from === to) return;
  const last = covered.at(-1);
  if (last && last[1] === from) last[1] = to;
  else covered.push([from, to]);
}
/** `covered` with nothing at or after `end`, one character before its last one's end or that end itself. */
function uncover(covered: Span[], end: number): void {
  const last = covered.at(-1);
  if (!last || last[1] <= end) return;
  last[1] = end;
  if (last[0] === end) covered.pop();
}
/** The characters the decoders are triggered by. */
const TRIGGERS = "%+\\&";
/** The shortest text made ready (Ready), and the shortest run of one copied whole. */
const READY_LEAST = 4096;
const COPY_LEAST = 64;
/** A long text made ready for its views: what every view reads the same is worked out once. `kept` and `flat`: what
 *  Writer's two buffers get of each ASCII character that is no control character, in order; how many of each come before
 *  a place is counted from `keeps` and `flats`, a bit a character, and the count before each 32 (`keptTo`, `flatTo`).
 *  `stops`: a bit for each character no view copies (a control character, one past ASCII), then for each of TRIGGERS. A
 *  view copies each run up to its next stop whole, and reads the stops itself. */
class Ready {
  private readonly kept: Buffer;
  private readonly flat: Buffer;
  private readonly keeps: Uint32Array;
  private readonly flats: Uint32Array;
  private readonly keptTo: Uint32Array;
  private readonly flatTo: Uint32Array;
  private readonly stops: readonly Uint32Array[];

  /** `last`: one no longer used, whose arrays this one takes where they are long enough. */
  constructor(readonly text: string, last?: Ready) {
    scanned.chars += text.length;
    const words = (text.length >>> 5) + 1;
    const spare = last && last.kept.length >= text.length ? last : undefined;
    if (last && !spare) for (const old of [last.kept, last.flat, last.keeps, last.flats, last.keptTo, last.flatTo, ...last.stops]) giveBack(old);
    const [kept, flat] = spare ? [spare.kept, spare.flat] : [Buffer.allocUnsafeSlow(text.length), Buffer.allocUnsafeSlow(text.length)];
    const [keeps, flats, keptTo, flatTo] = spare ? [spare.keeps, spare.flats, spare.keptTo, spare.flatTo] : [new Uint32Array(words), new Uint32Array(words), new Uint32Array(words), new Uint32Array(words)];
    const stops = spare?.stops ?? Array.from({ length: 1 + TRIGGERS.length }, () => new Uint32Array(words));
    for (let k = 1; k < stops.length; k++) stops[k]!.fill(0, 0, words);
    const hard = stops[0]!;
    let count = 0;
    let flatCount = 0;
    for (let word = 0, at = 0; word < words; word++) {
      keptTo[word] = count;
      flatTo[word] = flatCount;
      let keep = 0;
      let flatKeep = 0;
      let stop = 0;
      const end = Math.min(at + 32, text.length);
      for (let bit = 1; at < end; at++, bit <<= 1) {
        const code = text.charCodeAt(at);
        const kind = code < 128 ? KINDS[code]! : 0;
        if (kind === PLAIN_KIND) {
          kept[count++] = code;
          flat[flatCount++] = FLAT[code]!;
          keep |= bit;
          flatKeep |= bit;
        } else if (kind === 0) stop |= bit;
        else {
          if (kind & 1) {
            kept[count++] = code;
            keep |= bit;
          }
          if (kind & 2) {
            flat[flatCount++] = FLAT[code]!;
            flatKeep |= bit;
          }
          if (kind > 7) stops[kind >> 3]![word]! |= bit;
        }
      }
      keeps[word] = keep;
      flats[word] = flatKeep;
      hard[word] = stop;
    }
    [this.kept, this.flat, this.keeps, this.flats, this.keptTo, this.flatTo, this.stops] = [kept, flat, keeps, flats, keptTo, flatTo, stops];
  }

  /** The stops of a view that reads through `decoderAt`. */
  stopsOf(decoderAt: ViewSpec["decoderAt"]): readonly Uint32Array[] {
    return this.stops.filter((_, index) => index === 0 || decoderAt[TRIGGERS.charCodeAt(index - 1)] !== undefined);
  }

  /** The first place in [at, end) one of `stops` marks, or `end`. */
  next(stops: readonly Uint32Array[], at: number, end: number): number {
    let word = at >>> 5;
    let mask = -1 << (at & 31);
    for (; word * 32 < end; word++) {
      let bits = 0;
      for (let k = 0; k < stops.length; k++) bits |= stops[k]![word]!;
      bits &= mask;
      if (bits !== 0) return Math.min(end, word * 32 + 31 - Math.clz32(bits & -bits));
      mask = -1;
    }
    return end;
  }

  /** Text [from, to), a run with no stop in it, written to `out`'s buffers. */
  copy(out: Writer, from: number, to: number): void {
    const [start, end] = [countTo(this.keptTo, this.keeps, from), countTo(this.keptTo, this.keeps, to)];
    this.kept.copy(out.bytes, out.count, start, end);
    out.count += end - start;
    const [flatStart, flatEnd] = [countTo(this.flatTo, this.flats, from), countTo(this.flatTo, this.flats, to)];
    this.flat.copy(out.flat, out.flatCount, flatStart, flatEnd);
    out.flatCount += flatEnd - flatStart;
  }

}
/** How many bits of `bits` are set before place `at`, those before each 32 counted in `before`. */
function countTo(before: Uint32Array, bits: Uint32Array, at: number): number {
  const word = at >>> 5;
  let left = at & 31 ? bits[word]! & ((1 << (at & 31)) - 1) : 0;
  left -= (left >>> 1) & 0x55555555;
  left = (left & 0x33333333) + ((left >>> 2) & 0x33333333);
  return before[word]! + (Math.imul((left + (left >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24);
}
/** `text` made ready, where it is long enough to be worth it: the last one made is kept in `seen`. */
const readyOf = (seen: Seen, text: string): Ready | undefined =>
  text.length < READY_LEAST ? undefined : seen.ready?.text === text ? seen.ready : (seen.ready = new Ready(text, seen.ready));

const NO_BYTES = Buffer.alloc(0);
const joined = (pieces: readonly string[]): string => (pieces.length === 1 ? pieces[0]! : pieces.join(""));
/** A character no hex or folded needle holds (they are ASCII letters and digits). */
const NO_NEEDLES = 0xff;
const NO_NEEDLE = String.fromCharCode(NO_NEEDLES);
/** What each character is in `flat`, and how many characters it is there: none for a separator and for whitespace. */
const FLAT = Uint8Array.from({ length: 256 }, (_, code) => (code >= 0x41 && code <= 0x5a ? code + 0x20 : code));
const FLAT_KEEPS = Uint8Array.from({ length: 256 }, (_, code) => (isSeparator(code) || (code < 128 && isSpace(code)) ? 0 : 1));
/** How many characters of a view's text each ASCII character read as it stands is: none for whitespace. */
const KEEPS = Uint8Array.from({ length: 128 }, (_, code) => (isSpace(code) ? 0 : 1));
/** What Ready keeps of each ASCII character: 0 for a control character, else 4, with 1 where a view's text keeps it, 2
 *  where its `flat` does, and the number of its trigger (TRIGGERS, from 1) times 8. */
const KINDS = Uint8Array.from({ length: 128 }, (_, code) => (isControl(code) ? 0 : 4 | KEEPS[code]! | (FLAT_KEEPS[code]! << 1) | ((TRIGGERS.indexOf(String.fromCharCode(code)) + 1) << 3)));
/** KINDS of a character both keep, and no decoder's trigger. */
const PLAIN_KIND = 7;
/** The ASCII characters each set of decoders reads as they stand: all but control characters and their triggers. */
const standsOf = (decoderAt: ViewSpec["decoderAt"]): Uint8Array => Uint8Array.from({ length: 128 }, (_, code) => (isControl(code) || decoderAt[code] !== undefined ? 0 : 1));
/** The ASCII characters that are no control character. */
const PLAIN = standsOf([]);
const STANDS = new WeakMap<ViewSpec, Uint8Array>();

/** A caller's own over the views of one text: whether one of them held a terminal control, so the next is not read up
 *  to its first for nothing; and what each view's build writes to (`units`: textsOf). */
type Seen = { controls: boolean; readonly writer: Writer; readonly units: Units; ready?: Ready };
const seenNone = (): Seen => ({ controls: false, writer: new Writer(), units: { codes: new Uint16Array(0), count: 0, breaks: [], cuts: [], afters: [], runs: [] } });

/** One reading of a view (readingsOf): its text, cut at each of the join's own separators (`sections`), and Writer's
 *  `flat`; with cuts, what they cover of each. */
type Reading = { readonly sections: readonly string[]; readonly flat: string; readonly covered?: readonly Span[]; readonly flatCovered?: readonly Span[] };

/** A view's units as readInto kept them (`codes`, the first `count`); how many came before each of the join's own
 *  separators, which are none of them, and the cut each separator is from (`breaks`); and the runs of units from inside
 *  one cut: from and to which unit, and the cut (`cuts`); and, the same way, of those whose end in the text is in a cut
 *  (`afters`), a run of whitespace as it stands ending where its last character does. */
type Units = { codes: Uint16Array; count: number; breaks: [unit: number, cut: number][]; cuts: UnitCut[]; afters: UnitCut[]; runs: UnitRun[] };
/** A run of units copied whole, and where it starts in the text (Units `runs`, in order). */
type UnitRun = [from: number, to: number, at: number];
type UnitCut = [from: number, to: number, cut: number];

/** Reads `text` through `spec` into `out`, as viewOf reads it (viewOf's `separates` and `cuts`), a character code at a
 *  time: for a whole text, where viewOf's pieces cost many times as much. `units`: where its units are kept; without
 *  it, the reading ends at the first terminal control. `escapes`: where the Python escapes it decoded are kept (tailsHold). */
function readInto(out: Writer, text: string, spec: ViewSpec, separates: boolean, cuts: readonly Span[] | undefined, ready: Ready | undefined, units?: Units, escapes?: Span[]): void {
  if (escapes) escapes.length = 0;
  const stops = ready?.stopsOf(spec.decoderAt);
  // The text read once; what the decoders read and what is squeezed are counted as they are read.
  scanned.chars += text.length;
  const { decoderAt } = spec;
  let stands = STANDS.get(spec);
  if (!stands) STANDS.set(spec, (stands = standsOf(decoderAt)));
  out.start(text.length, cuts !== undefined);
  const { bytes, flat } = out;
  const codes = units?.codes;
  let unit = 0;
  // The cut a place in the text is in or comes before: the cursor only goes forward, so each cut is passed once.
  let cut = 0;
  const cutAfter = (at: number): Span | undefined => {
    while (cut < cuts!.length && cuts![cut]![1] <= at) {
      cut++;
      scanned.chars++;
    }
    return cuts![cut];
  };
  /** The cut text [from, to) is inside of, or -1. */
  const cutOf = (from: number, to: number): number => {
    const next = cuts && cutAfter(from);
    return next && next[0] <= from && to <= next[1] ? cut : -1;
  };
  /** The cut the text at `at` is in, at or after the cursor's, or -1. */
  const cutAt = (at: number): number => {
    let next = cut;
    while (next < cuts!.length && cuts![next]![1] <= at) next++;
    return next < cuts!.length && cuts![next]![0] <= at ? next : -1;
  };
  // Where the last ASCII character ends.
  let heldTo = 0;
  const read = (code: number, from: number, to: number) => {
    const of = cuts ? cutOf(from, to) : -1;
    if (codes) codes[unit] = code;
    unit++;
    if (cuts) {
      if (units) {
        keepCut(units.cuts, unit - 1, unit, of);
        keepCut(units.afters, unit - 1, unit, cutAt(to));
      }
      if (code < 128) {
        if (!isControl(code)) heldTo = to;
      } else if (out.group === "" && out.held >= 0) out.afterHeld = cutAt(heldTo);
    }
    out.read(code, of);
  };
  const sink: Sink = (char, from, to, python) => {
    if (python) escapes?.push([from, to]);
    read(char.charCodeAt(0), from, to);
  };
  for (let at = 0; at < text.length; ) {
    let code = text.charCodeAt(at);
    // A run of ASCII characters that stand for themselves, the common ones, is copied, up to where a cut starts or ends.
    if (code < 128 && stands[code]) {
      if (out.group !== "") out.flushGroup();
      const next = cuts && cutAfter(at);
      const inside = next !== undefined && next[0] <= at;
      const end = next ? Math.min(text.length, inside ? next[1] : next[0]) : text.length;
      const [countBefore, flatBefore, unitBefore] = [out.count, out.flatCount, unit];
      let count = countBefore;
      let flatCount = flatBefore;
      let held = code;
      const stop = ready && end - at >= COPY_LEAST ? ready.next(stops!, at, end) : at;
      if (stop - at >= COPY_LEAST) {
        ready!.copy(out, at, stop);
        [count, flatCount] = [out.count, out.flatCount];
        if (units) {
          Buffer.from(units.codes.buffer).write(text.slice(at, stop), 2 * unit, "utf16le");
          units.runs.push([unit, unit + stop - at, at]);
        }
        unit += stop - at;
        at = stop;
        held = text.charCodeAt(stop - 1);
      } else do {
        held = code;
        bytes[count] = code;
        count += KEEPS[code]!;
        flat[flatCount] = FLAT[code]!;
        flatCount += FLAT_KEEPS[code]!;
        if (codes) codes[unit] = code;
        unit++;
        if (++at >= end) break;
        code = text.charCodeAt(at);
      } while (code < 128 && stands[code]);
      out.count = count;
      out.flatCount = flatCount;
      out.held = held;
      out.heldCut = inside ? cut : -1;
      if (inside) out.cover(countBefore, flatBefore);
      if (cuts) {
        heldTo = at;
        if (units) {
          const of = inside ? cut : -1;
          keepCut(units.cuts, unitBefore, unit, of);
          // The units that end where a cut starts or ends: the last, and with it the whitespace before it.
          let [last, blanks] = [unit - 1, at];
          if (isSpace(held)) {
            while (last > unitBefore && isSpace(codes![last - 1]!)) last--;
            while (blanks < text.length && text.charCodeAt(blanks) < 128 && isSpace(text.charCodeAt(blanks))) blanks++;
          }
          keepCut(units.afters, unitBefore, last, of);
          keepCut(units.afters, last, unit, cutAt(blanks));
        }
      }
      continue;
    }
    const end = code < 128 ? (decoderAt[code]?.decode(text, at, sink) ?? -1) : -1;
    if (end >= 0) at = end;
    else {
      if (separates && code === 0xffff) {
        const of = cuts ? cutOf(at, at + 1) : -1;
        out.separator(of);
        units?.breaks.push([unit, of]);
      } else read(code, at, at + 1);
      at++;
    }
    if (!units && out.marked) return;
  }
  if (units) units.count = unit;
}

/** Units [from, to) kept in `runs` as cut number `cut`'s, after those there; none with -1. */
function keepCut(runs: UnitCut[], from: number, to: number, cut: number): void {
  if (cut < 0 || from === to) return;
  const last = runs.at(-1);
  if (last && last[2] === cut && last[1] === from) last[1] = to;
  else runs.push([from, to, cut]);
}

/** What a terminal shows (`shown`) of the units readInto kept, read into `out` as it read them all: the same text and
 *  cuts, not decoded again. */
function readShown(out: Writer, { codes, count: units, breaks, cuts, afters, runs }: Units, shown: Uint8Array, covers: boolean, ready: Ready | undefined): void {
  // The run of `runs` a unit is in or comes before, and the first unit hidden at or after it.
  let run = 0;
  let hidden = -1;
  const flags = Buffer.from(shown.buffer, shown.byteOffset, shown.length);
  scanned.chars += units;
  out.start(units + breaks.length, covers);
  const { bytes, flat } = out;
  let unit = 0;
  let cut = 0;
  // The last ASCII unit shown, and the run of `afters` it is in or comes before.
  let held = 0;
  let after = 0;
  for (let next = 0; next <= breaks.length; next++) {
    const last = next < breaks.length ? breaks[next]![0] : units;
    while (unit < last) {
      // The cut this unit is from, and how far the units from it, or from none, go on.
      while (cut < cuts.length && cuts[cut]![1] <= unit) cut++;
      const inside = cut < cuts.length && cuts[cut]![0] <= unit;
      const end = cut < cuts.length ? Math.min(last, cuts[cut]![inside ? 1 : 0]) : last;
      const of = inside ? cuts[cut]![2] : -1;
      while (unit < end) {
        let code = codes[unit]!;
        if (!shown[unit]) {
          unit++;
          continue;
        }
        if (code >= 128 || !PLAIN[code]) {
          if (covers && code >= 128 && out.group === "" && out.held >= 0) {
            while (after < afters.length && afters[after]![1] <= held) after++;
            out.afterHeld = after < afters.length && afters[after]![0] <= held ? afters[after]![2] : -1;
          }
          out.read(code, of);
          unit++;
          continue;
        }
        // A run of ASCII characters, copied as readInto copies one.
        if (out.group !== "") out.flushGroup();
        const [countBefore, flatBefore] = [out.count, out.flatCount];
        let count = countBefore;
        let flatCount = flatBefore;
        let last = code;
        while (run < runs.length && runs[run]![1] <= unit) run++;
        let stop = unit;
        // Read one by one up to the next run, or, in one too short by here, to its end.
        const to = run < runs.length ? Math.min(end, runs[run]![runs[run]![0] <= unit ? 1 : 0]) : end;
        if (run < runs.length && runs[run]![0] <= unit) {
          if (hidden < unit) hidden = flags.indexOf(0, unit);
          if (hidden < 0) hidden = units;
          stop = Math.min(end, runs[run]![1], hidden);
        }
        if (stop - unit >= COPY_LEAST) {
          const at = runs[run]![2] + unit - runs[run]![0];
          ready!.copy(out, at, at + stop - unit);
          [count, flatCount] = [out.count, out.flatCount];
          unit = stop;
          held = stop - 1;
          last = codes[held]!;
        } else do {
          last = code;
          held = unit;
          bytes[count] = code;
          count += KEEPS[code]!;
          flat[flatCount] = FLAT[code]!;
          flatCount += FLAT_KEEPS[code]!;
          if (++unit >= to) break;
          code = codes[unit]!;
        } while (code < 128 && PLAIN[code] && shown[unit]);
        out.count = count;
        out.flatCount = flatCount;
        out.held = last;
        out.heldCut = of;
        if (inside) out.cover(countBefore, flatBefore);
      }
    }
    if (next < breaks.length) out.separator(breaks[next]![1]);
  }
}

/** Each of readingsOf's readings, in its order. `escapes`: where the Python escapes decoded are kept (readInto). */
function* textsOf(text: string, spec: ViewSpec, separates: boolean, seen: Seen, cuts?: readonly Span[], escapes?: Span[]): Generator<Reading> {
  const { writer, units } = seen;
  const ready = readyOf(seen, text);
  if (!seen.controls) {
    readInto(writer, text, spec, separates, cuts, ready, undefined, escapes);
    if (!writer.marked) {
      yield writer.end();
      return;
    }
    seen.controls = true;
  }
  if (units.codes.length < text.length) {
    giveBack(units.codes);
    units.codes = new Uint16Array(text.length);
  }
  [units.breaks, units.cuts, units.afters, units.runs] = [[], [], [], []];
  readInto(writer, text, spec, separates, cuts, ready, units, escapes);
  const { marked } = writer;
  yield writer.end();
  if (!marked) return;
  readShown(writer, units, screenOf(units.codes.subarray(0, units.count), false, units.runs).shown, cuts !== undefined, ready);
  yield writer.end();
}

/** A reading as viewOf gives it. */
const viewOfReading = ({ sections, covered = [] }: Reading): View => ({ text: sections.join(SEPARATOR), covered });

/** Each view's readings of each of `texts`, as textsOf reads them one text after another (`fast`: with the text's `cuts`,
 *  and without) and as viewOf does (`views`), for the test that holds the two to one reading: the text, what the cuts
 *  cover of it, and both of its `flat`. */
export const viewTexts = (texts: readonly { text: string; cuts: readonly Span[] }[], separates: boolean): { fast: (View & { flat: View })[]; bare: string[][]; views: (View & { flat: View })[] }[][] => {
  const [seen, bare] = [seenNone(), seenNone()];
  return texts.map(({ text, cuts }) =>
    VIEWS.map((spec) => ({
      fast: [...textsOf(text, spec, separates, seen, cuts)].map((reading) => ({ ...viewOfReading(reading), flat: { text: reading.flat, covered: reading.flatCovered! } })),
      bare: [...textsOf(text, spec, separates, bare)].map((reading) => [viewOfReading(reading).text, reading.flat]),
      views: readingsOf(text, spec, cuts, separates).map(({ text: view, covered }) => {
        const flat = flatOf({ text: asciiLower(view), covered });
        return { text: view, covered, flat: { text: flat.text.replace(/[^\u0000-\u00ff]/g, NO_NEEDLE), covered: flat.covered } };
      }),
    })),
  );
};

/** The readings of a text through `spec`: its view, or, where a terminal control is in it (`marked`), that view (the
 *  terminal controls dropped, as any control is: an ESC and the letter after it read as text) and the view of the text
 *  as a terminal shows it: each CSI (ESC "[" or U+009B, its parameters, intermediates and final byte), each OSC (ESC
 *  "]" or U+009D to a BEL, ESC and a backslash, or U+009C) and each other escape (ESC, any intermediate bytes, and a
 *  final byte from 0x30 to 0x7E) gone whole; a backspace gone with the character before it (a whole character: both
 *  halves of one past U+FFFF; the next one takes its place on screen); and an ESC that opens none of them, a BEL and a
 *  U+009C gone alone. Inside a sequence a terminal ignores a NUL or a DEL and runs any other C0 control without ending
 *  it (a backspace there still strikes out the character before the sequence), and CAN or SUB aborts it (gone whole);
 *  each control or character the views drop is passed over there, and takes no place a backspace strikes out
 *  (placeless). That view is built again from the text with the units a terminal hides skipped, so the squeeze
 *  reads the characters either side of what it hides as one stretch, as a reader does. A held value either reading
 *  shows is held. Each read is linear: a sequence read (sequenceAt) stops at the first unit it cannot hold, and one not
 *  ended is read again once, from the unit after its opener. */
function readingsOf(text: string, spec: ViewSpec, cuts: readonly Span[] | undefined, separates: boolean): View[] {
  const view = viewOf(text, spec, cuts, separates);
  if (!view.marked) return [view];
  return [view, viewOf(text, spec, cuts, separates, screenOf(view.marked))];
}

/** Which of `recorded`'s units (a view's, as viewOf hands them on) a terminal shows, as readingsOf says. With `cut`,
 *  `recorded` is a stretch cut from a longer text (shownIn): a sequence that runs to its end hides every unit from its
 *  opener on, as it could be ended past the stretch, where a terminal would hide all of it. `struckBefore`: a backspace
 *  found nothing left to strike out, so it strikes out what stands before `recorded`. */
function screenOf(recorded: Uint16Array, cut = false, runs: readonly UnitRun[] = []): Screen {
  // The run of `runs` a unit is in or comes before: none of its units is a control character.
  let run = 0;
  const units = recorded.length;
  const shown = new Uint8Array(units);
  // The shown units before this one, as runs with nothing hidden inside them, each starting at one a backspace can
  // strike out: where each run starts and ends.
  const starts: number[] = [];
  const ends: number[] = [];
  let struckBefore = false;
  // A backspace strikes out a whole character: one past U+FFFF goes with both its halves. A unit that takes no place
  // is passed over for good: the next backspace goes on before it.
  const strike = () => {
    const run = ends.length - 1;
    if (run < 0) {
      struckBefore = true;
      return;
    }
    const start = starts[run]!;
    let last = ends[run]! - 1;
    while (last > start && placeless(recorded[last]!)) {
      scanned.chars++;
      last--;
    }
    shown[last] = 0;
    if (last > start && isLow(recorded[last]!) && isHigh(recorded[last - 1]!)) shown[--last] = 0;
    if (last > start) ends[run] = last;
    else {
      starts.pop();
      ends.pop();
    }
  };
  const read: SequenceUnits = { end: units, code: (at) => recorded[at]!, next: (at) => at + 1 };
  for (let i = 0; i < units; ) {
    const code = recorded[i]!;
    if (!isTerminal(code)) {
      while (run < runs.length && runs[run]![1] <= i) run++;
      if (run < runs.length && runs[run]![0] <= i && !placeless(code)) {
        // A run of units copied whole, from one that has a place: each is shown, as the ones after it are read below.
        const to = runs[run]![1];
        shown.fill(1, i, to);
        if (ends.length > 0 && ends[ends.length - 1] === i) ends[ends.length - 1] = to;
        else {
          starts.push(i);
          ends.push(to);
        }
        i = to;
        continue;
      }
      shown[i] = 1;
      // A run of printable ASCII characters, the common ones: each is shown, and has a place.
      if (code > 0x20 && code < 0x7f) {
        const from = i;
        while (++i < units && recorded[i]! >= 0x20 && recorded[i]! < 0x7f) shown[i] = 1;
        if (ends.length > 0 && ends[ends.length - 1] === from) ends[ends.length - 1] = i;
        else {
          starts.push(from);
          ends.push(i);
        }
        continue;
      }
      if (ends.length > 0 && ends[ends.length - 1] === i) ends[ends.length - 1] = i + 1;
      else if (!placeless(code)) {
        starts.push(i);
        ends.push(i + 1);
      }
      i++;
      continue;
    }
    if (code === 0x08) strike();
    else if (code === 0x1b || code === 0x9b || code === 0x9d) {
      const sequence = sequenceAt(read, code, i + 1);
      if (sequence === "open" && cut) break;
      if (sequence && sequence !== "open") {
        // A backspace inside the sequence still moves back: the character before the sequence is struck out.
        for (let n = 0; n < sequence.backspaces; n++) strike();
        i = sequence.end;
        continue;
      }
    }
    // A sequence not ended, a BEL or a U+009C: gone alone, and the reading goes on from the next unit.
    i++;
  }
  scanned.chars += units;
  return { shown, struckBefore };
}

// ---- What the views show of a stretch cut from a longer text: key-refusal.ts's read past a call's stop.

/** Where a join can stand where a stretch cut from a longer text starts, as text written before the stretch: outside
 *  any string (""), in a string (`"`; with `quoted`, `'` too), or in a string written in one (`"\"`; with `again`,
 *  `"'` too). The again join starts outside any string too: a stretch that starts there, on a string's opening quote
 *  or before it, pairs the quotes after it otherwise than one that starts in a string. */
const STARTS: Readonly<Record<Exclude<JoinKind, "both">, readonly string[]>> = {
  nested: ["", '"', '"\\"'],
  strings: ["", '"'],
  quoted: ["", '"', "'"],
  again: ["", '"', '"\\"', "\"'"],
};

/** `text`'s parts as the join of `kind` reads them (partsOf), read as main's reading reads them with `main`, and how
 *  main's reading reads them otherwise (partsOf's OPERATES, PAIRS). With `again`, each value written in quotes is read
 *  one level down, as joinOf's again join reads it, and each other part of the quoted join as it stands, where the
 *  again join reads none: a stretch that leaves a value written in quotes counts what follows as the quoted join does. */
function partsFor(text: string, kind: Exclude<JoinKind, "both">, main = false): { parts: Part[]; differs: number } {
  const read = new Parts();
  if (kind !== "again") {
    const differs = partsOf(text, 0, text.length, 0, read, kind, undefined, main);
    return { parts: read.list(), differs };
  }
  const written = new Parts();
  const parts: Part[] = [];
  let differs = partsOf(text, 0, text.length, 0, read, "quoted", written, main);
  let next = 0;
  for (const part of read.list()) {
    if (next < written.count && written.from(next) === part.from && written.to(next) === part.to) {
      const inner = new Parts();
      differs |= partsOf(text, part.from, part.to, 1, inner, "quoted", undefined, main);
      parts.push(...inner.list());
      next++;
    } else parts.push(part);
  }
  return { parts, differs };
}

/** One pass of the join of `parts` of `text`, written as joinOf writes each (each part followed by a space, SEPARATOR
 *  last): of each part `keep` keeps; and the place in `text` after what each of its characters comes from (a part's
 *  space: the part's end). */
function passOf(text: string, parts: readonly Part[], keep: (part: Part) => boolean): { text: string; ends: number[] } {
  const pieces: string[] = [];
  const ends: number[] = [];
  for (const part of parts) {
    if (!keep(part)) continue;
    pieces.push(text.slice(part.from, part.to), " ");
    for (let k = part.from + 1; k <= part.to; k++) ends.push(k);
    ends.push(part.to);
  }
  pieces.push(SEPARATOR);
  ends.push(ends.at(-1) ?? 0);
  // The pass written, and where each of its characters comes from.
  scanned.chars += 2 * ends.length;
  return { text: pieces.join(""), ends };
}

/** `decoders` as they read a text whose families are `has` (or fewer: a join of it), `quotes` where a quote or a "\u"
 *  stands in it: each that decodes nothing there left out, and each that decodes it as another does read as that one,
 *  so two views that read it alike are read once. Python's escapes, where it holds none, are JSON's they fall back to;
 *  JSON's two levels, where no escape decodes to a backslash, are one; JSON's escapes that drop a quote, with no quote
 *  and no "\u" in it, decode none to drop. A decoder kept that decodes nothing reads as if it were left out. */
function effective(decoders: readonly Decoder[], has: Families, quotes: boolean): Decoder[] {
  const out: Decoder[] = [];
  for (let decoder of decoders) {
    if (decoder === PYTHON_ESCAPE && !has.python) decoder = JSON_ESCAPE_ONCE;
    if (decoder === PYTHON_ESCAPE_TWICE && !has.python) decoder = JSON_ESCAPE_QUOTED;
    if (decoder === JSON_ESCAPE && !quotes) decoder = JSON_ESCAPE_QUOTED;
    if (decoder === JSON_ESCAPE_ONCE && !has.deep) decoder = JSON_ESCAPE_QUOTED;
    const none =
      decoder === JSON_ESCAPE || decoder === JSON_ESCAPE_QUOTED || decoder === JSON_ESCAPE_ONCE
        ? !has.escape
        : decoder === PERCENT
          ? !has.percent
          : decoder === PLUS
            ? !has.plus
            : decoder === ENTITY && !has.entity;
    if (!none && !out.includes(decoder)) out.push(decoder);
  }
  return out;
}

/** Terminal sequences a stretch cut from a longer text may start inside (shownIn's `open`), each as the opener that
 *  starts one: an OSC (ended by a BEL, a U+009C or ESC and a backslash), a CSI (ended by its final byte), or another
 *  escape with intermediate bytes (ended by its final byte). */
export const OPEN_OSC = 1;
export const OPEN_CSI = 2;
export const OPEN_ESCAPE = 4;
const OPENERS: readonly (readonly [number, string])[] = [
  [OPEN_OSC, "\u001b]"],
  [OPEN_CSI, "\u001b["],
  [OPEN_ESCAPE, "\u001b "],
];

/** Each reading the views of a longer text can make of `text`, a stretch cut from it, for key-refusal.ts's read past a
 *  call's stop: the place in `text` after what each character the reading keeps comes from, in order. A character kept
 *  is one a needle is read against: never a join's SEPARATOR, nor, with `fold`, a separator the fold view drops
 *  (flatOf). Every view of VIEWS is read, whether or not the text holds what its `when` asks for: a view the matcher
 *  would not read only adds a reading another view makes too. A join view reads the stretch's join (partsFor) from each
 *  place it can start at (STARTS), of all its parts, and, where the stretch holds a property name or an operator that
 *  joins two strings ("+"), of its values alone, those operators left out (joinOf's passes); and where main's reading
 *  pairs the stretch's quotes otherwise, main's join of it too (holds reads both); a `both` view reads its quoted join
 *  and then its again join, each built where its first reading is read. A reading with a terminal
 *  control in it is read as readingsOf reads it, twice, as a terminal shows it first, where a sequence the stretch ends
 *  inside hides all that follows (screenOf's `cut`): it could end past the stretch. Where the stretch may start inside
 *  a terminal sequence (`open`, OPEN_OSC and the rest), each view also reads it as a terminal shows it after that
 *  sequence's opener, so what the sequence would hide counts as nothing (the opener's own characters never count).
 *  Undefined in place of a reading in which a terminal's backspace strikes out what stands before the stretch
 *  (screenOf's `struckBefore`): what that reading shows is not the stretch's to count. Two readings that decode and
 *  join alike are read once. `walked` gets the index in VIEWS of each view whose readings were read (or, alike, for
 *  another view); `hidden`, from each reading of the text from its start (no join's start or opener written before
 *  it), the place after each character its terminal reading hides that its reading with controls dropped keeps. */
export function* shownIn(
  text: string,
  fold: boolean,
  walked?: Set<number>,
  enough = Number.POSITIVE_INFINITY,
  open = 0,
  hidden?: Set<number>,
): Generator<number[] | undefined> {
  const limit = fold ? Number.POSITIVE_INFINITY : enough;
  // `skip`: characters written before the stretch (a join's start, an opener), whose places come out as 0; `hide`:
  // where an opener is written there, those characters, which are never kept, and the input is read as a terminal
  // shows it only.
  type Input = { readonly id: number; readonly text: string; readonly ends?: readonly number[]; readonly skip: number; readonly hide: number };
  // Each text read, by its text: one written twice (two starts a join reads alike) is read once where its characters
  // come from the same places.
  const inputs = new Map<string, Input[]>();
  let ids = 0;
  const inputOf = (read: string, ends?: readonly number[], skip = 0, hide = 0): Input => {
    scanned.chars += read.length;
    const same = inputs.get(read) ?? [];
    for (const one of same) {
      scanned.chars += read.length;
      let alike = one.skip === skip && one.hide === hide;
      for (let k = 0; ends && one.ends && k < ends.length && alike; k++) alike = ends[k] === one.ends[k];
      if (alike) return one;
    }
    const one = { id: ids++, text: read, ...(ends ? { ends } : {}), skip, hide };
    inputs.set(read, [...same, one]);
    return one;
  };
  const openers = OPENERS.filter(([bit]) => (open & bit) !== 0).map(([, opener]) => opener);
  // What the stretch holds that a view decodes, read once: a join's text is parts of it.
  const has = familiesOf(text);
  const quotes = text.includes('"') || text.includes("\\u");
  scanned.chars += 2 * text.length;
  const plain = [inputOf(text), ...openers.map((opener) => inputOf(opener + text, undefined, opener.length, opener.length))];
  // What the joins read: a U+FFFF the stretch brought as a NUL, as holds reads it (SEPARATOR).
  const source = text.includes(SEPARATOR) ? text.replaceAll(SEPARATOR, "\u0000") : text;
  scanned.chars += text.length;
  const joins = new Map<Exclude<JoinKind, "both">, Input[]>();
  const joinsOf = (kind: Exclude<JoinKind, "both">): Input[] => {
    let found = joins.get(kind);
    if (!found) {
      found = [];
      for (const start of STARTS[kind]) {
        for (const opener of ["", ...openers]) {
          const written = start + opener + source;
          const ours = partsFor(written, kind);
          // Where main's reading pairs the stretch's quotes otherwise (PAIRS), its parts too, as holds reads that join.
          for (const { parts } of ours.differs & PAIRS ? [ours, partsFor(written, kind, true)] : [ours]) {
            // joinOf's passes of every part and of the values, the operators that join two strings left out. Its other
            // passes read a part of these, so they show no fewer characters: the read reaches as far for them.
            const passes: ((part: Part) => boolean)[] = [() => true];
            if (parts.some((part) => part.name || part.joins)) passes.push((part) => !part.name && !part.joins);
            for (const keep of passes) {
              const pass = passOf(written, parts, keep);
              found.push(inputOf(pass.text, pass.ends, start.length + opener.length, opener ? start.length + opener.length : 0));
            }
          }
        }
      }
      joins.set(kind, found);
    }
    return found;
  };
  // What a view reads: the stretch, or its join; a `both` view its quoted join, then its again join, each built where
  // its first reading is read, so no one reading builds both.
  function* inputsOf(join: JoinKind | undefined): Generator<Input> {
    if (join === undefined) yield* plain;
    else if (join === "both") for (const kind of ["quoted", "again"] as const) yield* joinsOf(kind);
    else yield* joinsOf(join);
  }
  const kept = (view: string, ends: readonly number[], input: Input): number[] => {
    const out: number[] = [];
    for (let i = 0; i < view.length; i++) {
      const code = view.charCodeAt(i);
      if (code === 0xffff || (fold && isSeparator(code))) continue;
      const end = input.ends ? input.ends[ends[i]! - 1]! : ends[i]!;
      if (end <= input.hide) continue;
      out.push(Math.max(0, end - input.skip));
    }
    scanned.chars += view.length;
    return out;
  };
  const read = new Set<string>();
  for (const [index, spec] of VIEWS.entries()) {
    for (const input of inputsOf(spec.join)) {
      const decoders = effective(spec.decoders, has, quotes);
      const key = `${input.id} ${decoders.map((decoder) => decoder.name).join(" ")}`;
      walked?.add(index);
      if (read.has(key)) continue;
      read.add(key);
      const view = viewSpec(() => true, decoders);
      const separates = spec.join !== undefined;
      let ends: number[] = [];
      let dropped = viewOf(input.text, view, undefined, separates, undefined, ends, limit);
      if (dropped.marked && ends.length >= limit) {
        ends = [];
        dropped = viewOf(input.text, view, undefined, separates, undefined, ends);
      }
      if (dropped.marked) {
        const shown: number[] = [];
        const terminal = screenOf(dropped.marked, true);
        const screen = viewOf(input.text, view, undefined, separates, terminal, shown, limit);
        const reading = kept(screen.text, shown, input);
        if (hidden && input.skip === 0) {
          const on = new Set(reading);
          for (const end of kept(dropped.text, ends, input)) if (!on.has(end)) hidden.add(end);
        }
        yield terminal.struckBefore ? undefined : reading;
      }
      // An opener's reading counts only as a terminal shows it: dropped, its controls are no sequence's.
      if (input.hide === 0) yield kept(dropped.text, ends, input);
    }
  }
}

/** A run of whitespace, written short as key-refusal.ts's reads write it: what every view reads of it alike, in a
 *  terminal sequence or out of one. Characters a terminal passes over inside a sequence and that take no cell (tab to
 *  carriage return, a byte order mark: placeless) are left out, unless the run is all of them (its first is written).
 *  Each of the rest takes a cell: a space (an intermediate byte in a CSI or an escape) or a space past U+00A0 (in a
 *  CSI, it reads the rest of the run as the CSI's own to the final byte; it ends an escape as none). Written: the
 *  first; after a first space, the first past U+00A0 there is; then spaces, as many cells as the run's, up to one more
 *  than `backspaces` (the most that can strike any of them out). */
export function shortRun(run: string, backspaces: number): string {
  scanned.chars += 2 * run.length;
  const cells = run.replace(PLACELESS_SPACES, "");
  if (cells.length === 0) return run[0]!;
  // Every cell is a space or one past U+00A0: after a first space, the first that is not one.
  const wide = cells[0] === " " ? (/[^ ]/.exec(cells)?.[0] ?? "") : "";
  const head = cells[0]! + wide;
  return head + " ".repeat(Math.max(0, Math.min(cells.length, backspaces + 1) - head.length));
}
/** The whitespace characters that take no cell (placeless): tab to carriage return, and a byte order mark. */
const PLACELESS_SPACES = /[\t-\r\ufeff]/g;

/** What key-refusal.ts's reads cut from `text` need to know of what stands outside them (marksOf). `openAt`: the
 *  terminal sequences (OPEN_OSC and the rest, shownIn's `open`) a read that starts at a place may start inside. A
 *  whitespace run at a place where none may be open reads alike in every view written as one character.
 *  `backspacesFrom`: how many backspaces, as any view decodes them, stand from a place on: at most that many
 *  characters before it can a terminal strike out. */
export type Marks = { readonly openAt: (at: number) => number; readonly backspacesFrom: (at: number) => number };

/** JSON's punctuation, whitespace and a line's ending backslash (OPERATORS): a join drops it between strings (and
 *  writes a space), so a sequence a join reads may run on over it, where one that reads the text as it stands ends
 *  there. The other operator, "+", is an intermediate byte: it ends no sequence, and after an ESC it opens the escape
 *  the join's space opens. */
const DROPPED = new Set(['"', "'", ",", ":", "{", "}", "[", "]", "\\"]);
const dropped = (unit: string): boolean => DROPPED.has(unit) || isSpace(unit.charCodeAt(0));
/** The decoders a view reads a character of a terminal sequence through, each read alone (marksOf). JSON_ESCAPE is
 *  JSON_ESCAPE_QUOTED with its escaped quotes gone, as a quote may be gone (DROPPED) in any; "+" decodes to a space,
 *  which ends no sequence a "+" does not. */
const STREAMS: readonly Decoder[] = [PERCENT, JSON_ESCAPE_QUOTED, JSON_ESCAPE_ONCE, PYTHON_ESCAPE, PYTHON_ESCAPE_TWICE, ENTITY];
/** As much as any decoder of a family could read at a character that starts one of its escapes: the backslash
 *  family's (any backslashes, then "u" and up to four hex digits, "x" and up to two, or any one character but one
 *  another family's escape, a terminal sequence or a backspace starts at, which no backslash decoder reads as another
 *  character, so each stream reads it on its own), a run of percent-encoded bytes, an HTML character reference. */
const FOREIGN: Readonly<Record<string, RegExp>> = {
  "\\": /\\+(?:u[0-9a-fA-F]{0,4}|x[0-9a-fA-F]{0,2}|[^%&\u001b\u009b\u009d\b])?/y,
  "%": /(?:%[0-9a-fA-F]{2})+/y,
  "&": /&(?:#[xX]?[0-9a-fA-F]{1,8};?|[A-Za-z]{2,4};)/y,
};
/** An escape of any family for a backslash, at the end of what FOREIGN read. */
const BACKSLASH_LAST = /(?:u005[cC]|x5[cC]|%5[cC]|&#0*92;?|&#[xX]0*5[cC];?)$/;
/** A character each stream reads on its own: a family's escape, a terminal sequence or a backspace starts at it. */
const OWN_UNIT = /[\\%&\u001b\u009b\u009d\b]/;
/** Where each stream can decode an ESC, a U+009B, a U+009D or a backspace: a stream with none of these to read is not
 *  read (a sequence it could read on in, another stream opens). */
const STREAM_NEEDS: Readonly<Record<string, RegExp>> = {
  percent: /%(?:1[bB]|08|[cC]2%9[bBdD])/,
  entity: /&#/,
  backslash: /\\[\\ubxU]/,
};
const RAW_TERMINAL = /[\u001b\u009b\u009d\b]/;
/** The characters a stream with nothing open reads (marksOf): each decoder's trigger (another family's escape is read
 *  whole too) and each terminal control a sequence or a backspace starts at. */
const MARKED = new Set(["\\", "%", "&", "\u001b", "\u009b", "\u009d", "\b"]);
/** The escapes after a backslash each backslash decoder reads as JSON's one-character escape, whatever follows. */
const SHORT_ESCAPES = 'nrtfb"/';

/** `text`'s Marks, read in one walk for all its streams where it holds anything they mark. The text is read as it
 *  stands, then through each decoder of STREAMS alone; in each, a terminal sequence is followed as sequenceAt reads
 *  one, but that a character another decoder could read otherwise (one of another family's escapes, read whole) or a
 *  join could drop (DROPPED) never ends one, and after an ESC it opens any of the three kinds. Each sequence counts
 *  from its opener's first character to the end of the character that ends it (or the text's end): a place inside
 *  that, past its first character, is one a read may start inside it at. So a sequence any view reads, through any
 *  mix of encodings, is counted, and maybe more. Backspaces: those as the text stands, and those each family decodes
 *  (the most of the backslash family's streams), added up. */
export function marksOf(text: string): Marks {
  const spans: [number, number, number][] = [];
  const raw: number[] = [];
  const decoded: Record<string, number[]> = { percent: [], entity: [] };
  const backslash = new Set<number>();
  const familyOf = (decoder: Decoder | undefined): string | undefined =>
    decoder === undefined ? undefined : decoder === PERCENT ? "percent" : decoder === ENTITY ? "entity" : "backslash";
  // One stream: the text as it stands (no decoder) or through one decoder, its state carried along the one walk below.
  const streamOf = (decoder: Decoder | undefined) => {
    const family = familyOf(decoder);
    const backspaces: number[] = [];
    let pending = -1;
    let open: { kind: number; start: number }[] = [];
    // Where a decoder of another family could read an escape of its own, the furthest it could read; -1 where none can.
    const foreignEnd = (at: number): number => {
      const char = text[at]!;
      if (decoder?.trigger === char) return -1;
      const found = FOREIGN[char]!;
      found.lastIndex = at;
      if (!found.test(text)) return -1;
      let end = found.lastIndex;
      // An escape that decodes to a backslash: a view that reads its text again reads it with the character after it.
      if (BACKSLASH_LAST.test(text.slice(Math.max(at, end - 8), end)) && end < text.length && !OWN_UNIT.test(text[end]!)) end++;
      scanned.chars += end - at;
      return end;
    };
    const ends = (kind: number, code: number, char: string): "after" | "at" | undefined => {
      if (passedIn(code, kind === OPEN_OSC)) return undefined;
      if (kind === OPEN_OSC) return code === 0x07 || code === 0x9c || code === 0x18 || code === 0x1a ? "after" : code === 0x1b || code === 0x9b || code === 0x9d ? "at" : undefined;
      if (kind === OPEN_CSI && (code <= 0x3f && code >= 0x20 || code >= 0xa0)) return undefined;
      if (kind === OPEN_ESCAPE && code >= 0x20 && code <= 0x2f) return undefined;
      return code >= (kind === OPEN_CSI ? 0x40 : 0x30) && code <= 0x7e ? "after" : code === 0x18 || code === 0x1a ? "after" : "at";
    };
    // `foreign`: a character another family's decoder could read as any other (an escape of its own, read whole);
    // `dropped`: one a join could drop and write a space for.
    const step = (code: number, char: string, from: number, to: number, foreign: boolean, dropped: boolean): void => {
      if (code === 0x08 && !foreign) (decoder === undefined ? raw : to - from > 1 ? backspaces : []).push(from);
      if (pending >= 0) {
        if (!foreign && passedIn(code, false)) return;
        const start = pending;
        // A character a join may drop: the ESC may be read before it (a space: an escape's intermediate byte), or
        // before what comes after it.
        if (!dropped) pending = -1;
        let kinds = foreign ? OPEN_OSC | OPEN_CSI | OPEN_ESCAPE : dropped ? OPEN_ESCAPE : 0;
        if (!foreign) kinds |= code === 0x5b ? OPEN_CSI : code === 0x5d ? OPEN_OSC : code >= 0x20 && code <= 0x2f ? OPEN_ESCAPE : 0;
        for (const kind of [OPEN_OSC, OPEN_CSI, OPEN_ESCAPE]) if (kinds & kind && !open.some((sequence) => sequence.kind === kind && sequence.start === start)) open.push({ kind, start });
        // An ESC and a final byte: an escape of two characters, which hides the final byte as one with intermediate
        // bytes hides it (OPEN_ESCAPE).
        if (!kinds && !foreign && code >= 0x30 && code <= 0x7e) spans.push([OPEN_ESCAPE, start, to]);
        if (kinds || foreign || (code >= 0x30 && code <= 0x7e) || code === 0x18 || code === 0x1a) return;
      }
      if (foreign || dropped) return;
      if (open.length > 0)
        open = open.filter((sequence) => {
          const end = ends(sequence.kind, code, char);
          if (end) spans.push([sequence.kind, sequence.start, end === "after" ? to : from]);
          return end === undefined;
        });
      if (code === 0x1b) pending = from;
      else if (code === 0x9b) open.push({ kind: OPEN_CSI, start: from });
      else if (code === 0x9d) open.push({ kind: OPEN_OSC, start: from });
    };
    // The unit at `at` (a short escape, what the decoder reads there, another family's escape whole, or a character):
    // where the stream reads on from.
    const read = (at: number): number => {
      const char = text[at]!;
      // A one-character escape every backslash decoder reads alike (and, one level down, an escaped backslash): read
      // here, as the decoder would.
      const short = family === "backslash" && char === "\\" ? text[at + 1] : undefined;
      if (short !== undefined && (SHORT_ESCAPES.includes(short) || (short === "\\" && (decoder === JSON_ESCAPE_ONCE || decoder === PYTHON_ESCAPE)))) {
        const unit = ESCAPED[short]!;
        scanned.chars += 2;
        step(unit.charCodeAt(0), unit, at, at + 2, false, dropped(unit));
        return at + 2;
      }
      if (decoder && char === decoder.trigger) {
        const units: [string, number, number][] = [];
        const end = decoder.decode(text, at, (unit, from, to) => units.push([unit, from, to]));
        if (end >= 0) {
          for (const [unit, from, to] of units) step(unit.charCodeAt(0), unit, from, to, false, dropped(unit));
          return end;
        }
        // A backslash that starts no escape of the decoder's: a join reads a string's backslash with what follows it,
        // so a view may read the two as anything.
        if (family === "backslash") {
          const end = at + 1 < text.length && !OWN_UNIT.test(text[at + 1]!) ? at + 2 : at + 1;
          step(0, "", at, end, true, false);
          return end;
        }
      }
      const other = char === "\\" || char === "%" || char === "&" ? foreignEnd(at) : -1;
      if (other > at) {
        step(0, "", at, other, true, false);
        return other;
      }
      step(char.charCodeAt(0), char, at, at + 1, false, dropped(char));
      return at + 1;
    };
    return {
      next: 0,
      // With no sequence open and no ESC pending, a character that is no escape's first and no terminal control does
      // nothing in the stream (step): it is passed without a read.
      idle: () => pending < 0 && open.length === 0,
      read,
      finish: (): void => {
        for (const sequence of open) spans.push([sequence.kind, sequence.start, Number.POSITIVE_INFINITY]);
        if (family === "backslash") for (const at of backspaces) backslash.add(at);
        else if (family) decoded[family] = backspaces;
      },
    };
  };
  scanned.chars += 4 * text.length;
  const streams = [
    ...(RAW_TERMINAL.test(text) ? [streamOf(undefined)] : []),
    ...STREAMS.filter((decoder) => STREAM_NEEDS[familyOf(decoder)!]!.test(text)).map(streamOf),
  ];
  // One walk for every stream: each reads a unit where the walk reaches the place it reads on from, and passes it where
  // it is idle and the character starts nothing it reads (MARKED).
  if (streams.length > 0)
    for (let at = 0; at < text.length; at++) {
      scanned.chars++;
      const marked = MARKED.has(text[at]!);
      for (const stream of streams) if (stream.next === at) stream.next = !marked && stream.idle() ? at + 1 : stream.read(at);
    }
  for (const stream of streams) stream.finish();
  // Each kind's spans, sorted by start, as [start, end] pairs merged where they overlap.
  const merged = [OPEN_OSC, OPEN_CSI, OPEN_ESCAPE].map((kind) => {
    const own = spans.filter((span) => span[0] === kind).sort((a, b) => a[1] - b[1]);
    const out: [number, number][] = [];
    for (const [, start, end] of own) {
      const last = out.at(-1);
      if (last && start <= last[1]) last[1] = Math.max(last[1], end);
      else out.push([start, end]);
    }
    return [kind, out] as const;
  });
  // How many of the sorted places `at` and after.
  const from = (places: readonly number[], at: number): number => {
    let [low, high] = [0, places.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (places[middle]! < at) low = middle + 1;
      else high = middle;
    }
    scanned.chars += 2 * Math.log2(places.length + 1);
    return places.length - low;
  };
  const backslashes = [...backslash].sort((a, b) => a - b);
  return {
    openAt(at) {
      let mask = 0;
      for (const [kind, out] of merged) {
        // The last span starting before `at`: `at` is inside it when it ends after `at`.
        let [low, high] = [0, out.length];
        while (low < high) {
          const middle = (low + high) >> 1;
          if (out[middle]![0] < at) low = middle + 1;
          else high = middle;
        }
        if (low > 0 && out[low - 1]![1] > at) mask |= kind;
        scanned.chars += 2 * Math.log2(out.length + 1);
      }
      return mask;
    },
    backspacesFrom: (at) => from(raw, at) + from(backslashes, at) + from(decoded.percent!, at) + from(decoded.entity!, at),
  };
}

/** The characters a run of percent-encoded bytes text[from, to) decodes to (as UTF-8, invalid bytes as U+FFFD, as
 *  Buffer decodes the run whole), each with the bytes it came from; a run whose bytes decode otherwise one sequence at
 *  a time has each character come from the whole run. */
function decoded(text: string, from: number, to: number, unit: Sink): void {
  // An ASCII byte is its own character: a run of them (the common "%20", "%2F%3D") is read without a buffer.
  let ascii = true;
  for (let at = from + 1; at < to && ascii; at += 3) ascii = text.charCodeAt(at) < 56;
  if (ascii) {
    for (let at = from; at < to; at += 3) unit(String.fromCharCode(Number.parseInt(text.slice(at + 1, at + 3), 16)), at, at + 3);
    return;
  }
  // The run read three times: its hex parsed, decoded whole, and decoded one sequence at a time.
  scanned.chars += 3 * (to - from);
  const bytes = Buffer.from(text.slice(from, to).replaceAll("%", ""), "hex");
  const whole = bytes.toString("utf8");
  const pieces: [string, number, number][] = [];
  for (let k = 0; k < bytes.length; ) {
    const lead = bytes[k]!;
    const size = Math.min(bytes.length - k, lead < 0x80 ? 1 : lead >> 5 === 6 ? 2 : lead >> 4 === 14 ? 3 : lead >> 3 === 30 ? 4 : 1);
    pieces.push([bytes.subarray(k, k + size).toString("utf8"), from + 3 * k, from + 3 * (k + size)]);
    k += size;
  }
  if (pieces.map(([chars]) => chars).join("") === whole) {
    for (const [chars, start, end] of pieces) for (const char of chars) for (let i = 0; i < char.length; i++) unit(char[i]!, start, end);
  } else for (let i = 0; i < whole.length; i++) unit(whole[i]!, from, to);
}

/** A view with its separators ("-", "_", ":", ".") gone, its covered stretches moved to match. */
function flatOf(view: View): View {
  scanned.chars += view.text.length + view.covered.length;
  if (!view.covered.length) return { text: view.text.replace(SEPARATORS, ""), covered: [] };
  const parts: string[] = [];
  const kept = new Int32Array(view.text.length + 1);
  let from = 0;
  let count = 0;
  for (let i = 0; i < view.text.length; i++) {
    kept[i] = count;
    if (isSeparator(view.text.charCodeAt(i))) {
      if (i > from) parts.push(view.text.slice(from, i));
      from = i + 1;
    } else count++;
  }
  kept[view.text.length] = count;
  if (view.text.length > from) parts.push(view.text.slice(from));
  const covered: Span[] = [];
  for (const [start, end] of view.covered) {
    const [a, b] = [kept[start]!, kept[end]!];
    if (a >= b) continue;
    const last = covered.at(-1);
    if (last && last[1] === a) last[1] = b;
    else covered.push([a, b]);
  }
  return { text: parts.join(""), covered };
}

/** The last of a view's covered stretches (in order, apart) that starts at or before `start`, or -1: searched forward
 *  from `from` (-1, or one that does) in steps that double, then halve, each stretch it visits counted. A needle's
 *  finds come in order, so each passes the stretches between it and the find before it once, in work linear in them,
 *  where a search from the first stretch at each find would read their count's logarithm again at every find. */
function coveringFrom(covered: readonly Span[], from: number, start: number): number {
  let last = from;
  let step = 1;
  let after = covered.length;
  for (let probe = from + 1; probe < covered.length; probe = last + step) {
    scanned.chars++;
    if (covered[probe]![0] > start) {
      after = probe;
      break;
    }
    last = probe;
    step *= 2;
  }
  let lo = last + 1;
  let hi = after - 1;
  while (lo <= hi) {
    scanned.chars++;
    const mid = (lo + hi) >> 1;
    if (covered[mid]![0] <= start) [last, lo] = [mid, mid + 1];
    else hi = mid - 1;
  }
  return last;
}

/** Whether `view` holds one of `needles` outside its covered stretches (with no `covered`, anywhere). */
function holdsIn(view: string, covered: readonly Span[] | undefined, needles: readonly string[], from = 0): boolean {
  for (const needle of maybeIn(view, needles)) {
    if (!needle) continue;
    if (!covered) {
      if (find(view, needle, 0) >= 0) return true;
      continue;
    }
    let stretch = -1;
    for (let at = find(view, needle, 0); at >= 0; at = find(view, needle, at + 1)) {
      stretch = coveringFrom(covered, stretch, from + at);
      if (stretch < 0 || covered[stretch]![1] < from + at + needle.length) return true;
    }
  }
  return false;
}

// ---- A held value that starts inside a Python escape.

/** Whether the tails of the Python escapes a view decoded are read too (tailsHold): where no other view reads the same
 *  text through JSON's escapes alone. One does for the text itself where a held value has a backslash of its own, for
 *  the `quoted` join always (`both`, once), and for each of them where the text holds none of JSON's escapes: what
 *  starts inside an escape there is found in that view. */
const readsTails = (spec: ViewSpec, has: Families): boolean =>
  spec.decoders.includes(PYTHON_ESCAPE_TWICE) && has.escape && (spec.join !== undefined || !has.ownBackslash);

/** Needles in order, so those that begin alike stand together; and how a view's text is read for them: as it is
 *  (`plain`), in lowercase (`hex`), or in lowercase with its separators gone (`fold`). */
type Sorted = { readonly as: "plain" | "hex" | "fold"; readonly needles: readonly string[] };
/** The needles with a backslash of their own as one tree, so those that begin alike are read for together. A place in it
 *  is the characters from the root (0) to it: `next` has the place one character on (stepOf), `back` the longest other
 *  place those characters end with, and `longest` the length of the longest needle they end with, or 0. */
type Backed = { readonly next: ReadonlyMap<number, number>; readonly back: readonly number[]; readonly longest: readonly number[] };
/** The needles tailsHold looks for, and by its code whether one of `lists` starts with an ASCII character. Those with a
 *  backslash of their own are apart (`backed`): only they can go on through the next escape. */
type TailNeedles = { readonly lists: readonly Sorted[]; readonly starts: Uint8Array; readonly backed: Backed | undefined };
const TAIL_NEEDLES = new WeakMap<Needles, Map<string, TailNeedles>>();
function tailNeedlesOf(needles: Needles, fold: boolean, join: boolean): TailNeedles {
  let made = TAIL_NEEDLES.get(needles);
  if (!made) TAIL_NEEDLES.set(needles, (made = new Map()));
  const key = `${fold} ${join}`;
  let out = made.get(key);
  if (!out) {
    const sorted = (as: Sorted["as"], list: readonly string[]): Sorted => ({ as, needles: list.filter((needle) => needle !== "").sort() });
    const plain = [...needles.plain, ...((join && needles.joined) || [])];
    const lists = [sorted("plain", plain.filter((needle) => !needle.includes("\\"))), sorted("hex", needles.hexes), sorted("fold", fold ? needles.folds : [])].filter((list) => list.needles.length > 0);
    const starts = new Uint8Array(128);
    for (const list of lists) {
      scanned.chars += list.needles.length;
      for (const needle of list.needles) {
        const code = needle.charCodeAt(0);
        if (code >= 128) continue;
        starts[code] = 1;
        if (list.as !== "plain") starts[needle[0]!.toUpperCase().charCodeAt(0)] = 1;
      }
    }
    made.set(key, (out = { lists, starts, backed: backedOf(plain.filter((needle) => needle.includes("\\"))) }));
  }
  return out;
}

const stepOf = (place: number, unit: number): number => place * 0x10000 + unit;

function backedOf(needles: readonly string[]): Backed | undefined {
  if (needles.length === 0) return undefined;
  const next = new Map<number, number>();
  const back = [0];
  const longest = [0];
  // Each place's own step and the place it is from, by its depth: a place's `back` is less deep than it is.
  const levels: { place: number; from: number; unit: number }[][] = [];
  for (const needle of needles) {
    scanned.chars += needle.length;
    let from = 0;
    for (let at = 0; at < needle.length; at++) {
      const unit = needle.charCodeAt(at);
      let place = next.get(stepOf(from, unit));
      if (place === undefined) {
        place = back.length;
        next.set(stepOf(from, unit), place);
        back.push(0);
        longest.push(0);
        (levels[at] ??= []).push({ place, from, unit });
      }
      from = place;
    }
    longest[from] = needle.length;
  }
  for (const level of levels.slice(1)) {
    for (const { place, from, unit } of level) {
      const to = stepBacked(next, back, back[from]!, unit);
      back[place] = to;
      longest[place] ||= longest[to]!;
    }
  }
  return { next, back, longest };
}

/** The place in a Backed tree after `place` and one more character. */
function stepBacked(next: Backed["next"], back: Backed["back"], place: number, unit: number): number {
  for (;;) {
    scanned.chars++;
    const to = next.get(stepOf(place, unit));
    if (to !== undefined) return to;
    if (place === 0) return 0;
    place = back[place]!;
  }
}

/** The needles of a Sorted list that begin with the characters read so far (`step`), from the first to before the last. */
class Narrowing {
  private from = 0;
  private to: number;
  private depth = 0;
  constructor(private readonly list: Sorted) {
    this.to = list.needles.length;
  }

  /** The next character of a view's text, a UTF-16 unit. False once no needle begins with those read. */
  step(unit: number): boolean {
    scanned.chars++;
    const { as, needles } = this.list;
    if (as === "fold" && isSeparator(unit)) return true;
    const code = as !== "plain" && unit >= 0x41 && unit <= 0x5a ? unit + 0x20 : unit;
    // Those that begin alike go on together: only where they part is each side of `code` searched for.
    if (needles[this.from]!.charCodeAt(this.depth) !== code) this.from = this.first(code);
    if (this.from < this.to && needles[this.to - 1]!.charCodeAt(this.depth) !== code) this.to = this.first(code + 1);
    this.depth++;
    return this.from < this.to;
  }

  /** Whether one of them has been read whole: the shortest comes first. */
  whole(): boolean {
    return this.list.needles[this.from]!.length === this.depth;
  }

  /** Leaves out those read whole. False once none is left. */
  pass(): boolean {
    while (this.from < this.to && this.whole()) this.from++;
    return this.from < this.to;
  }

  /** The first of them whose next character is `code` or after it. */
  private first(code: number): number {
    let [low, high] = [this.from, this.to];
    while (low < high) {
      scanned.chars++;
      const mid = (low + high) >> 1;
      if (this.list.needles[mid]!.charCodeAt(this.depth) < code) low = mid + 1;
      else high = mid;
    }
    return low;
  }
}

/** The text from a Python escape on as JSON's escapes alone read it (JSON_ESCAPE_QUOTED), squeezed as Writer squeezes a
 *  view, read only as far as it is asked for (`at`). With `screen`, a terminal's sequences are gone whole (sequenceAt). */
class TailText {
  /** Whether a terminal control was read. */
  marked = false;
  /** Of each place of the text up to the escape's end, how many characters come before the one read from there. */
  readonly places = new Map<number, number>();
  private readonly units: { code: number; from: number; to: number }[] = [];
  private readonly codes: number[] = [];
  private readonly covers: boolean[] = [];
  private readonly ends: number[] = [];
  private unit = 0;
  private asked = 0;
  private ended = false;
  // The last ASCII character and the non-ASCII ones after it, not yet squeezed (Writer), and the cut each is from.
  private held = -1;
  private heldCut = -1;
  private heldTo = 0;
  private group = "";
  private firstCut = -1;
  private lastCut = -1;
  private lastTo = 0;

  constructor(private readonly text: string, private next: number, private readonly end: number, private readonly separates: boolean, private readonly cuts: readonly Span[], private cut: number, private readonly screen: boolean, private readonly squeezed: (text: string) => string) {}

  /** The character at `index`, whether it comes from inside a cut, and where what it is read from ends; undefined past
   *  the last. */
  at(index: number): { code: number; covered: boolean; to: number } | undefined {
    while (this.codes.length <= index && !this.ended) this.read();
    return index < this.codes.length ? { code: this.codes[index]!, covered: this.covers[index]!, to: this.ends[index]! } : undefined;
  }

  /** Where the text is read up to. */
  get upTo(): number {
    return this.next;
  }

  /** Reads the units up to `count` of them, or to the end of the text or of the join's section. */
  private load(count: number): boolean {
    const { text, units } = this;
    while (units.length < count && this.next < text.length) {
      const at = this.next;
      const code = text.charCodeAt(at);
      scanned.chars++;
      if (this.separates && code === 0xffff) break;
      const end = code === 0x5c ? JSON_ESCAPE_QUOTED.decode(text, at, (char, from, to) => units.push({ code: char.charCodeAt(0), from, to })) : -1;
      if (end < 0) units.push({ code, from: at, to: at + 1 });
      this.next = end < 0 ? at + 1 : end;
    }
    return units.length >= count;
  }

  /** The cut text [from, to) is inside of, or -1. */
  private cutOf(from: number, to: number): number {
    const { cuts } = this;
    while (this.cut < cuts.length && cuts[this.cut]![1] <= from) {
      this.cut++;
      scanned.chars++;
    }
    return this.cut < cuts.length && cuts[this.cut]![0] <= from && to <= cuts[this.cut]![1] ? this.cut : -1;
  }

  private read(): void {
    if (!this.load(this.unit + 1)) {
      this.flush();
      this.ended = true;
      return;
    }
    const { code, from, to } = this.units[this.unit++]!;
    if (code === 0xffff || isControl(code)) {
      if (!isTerminal(code)) return;
      this.marked = true;
      if (!this.screen || (code !== 0x1b && code !== 0x9b && code !== 0x9d)) return;
      this.asked = this.unit;
      const { units } = this;
      const load = () => (this.load(this.asked + 1), units.length);
      const sequence = sequenceAt(
        {
          get end() {
            return load();
          },
          code: (at) => units[at]!.code,
          next: (at) => (this.asked = at + 1),
        },
        code,
        this.unit,
      );
      if (typeof sequence === "object") this.unit = sequence.end;
      return;
    }
    const cut = this.cutOf(from, to);
    if (code >= 128) {
      if (this.group === "") this.firstCut = cut;
      this.group += String.fromCharCode(code);
      this.lastCut = cut;
      this.lastTo = to;
      return;
    }
    this.flush();
    if (from < this.end) this.places.set(from, this.codes.length);
    this.held = code;
    this.heldCut = cut;
    this.heldTo = to;
  }

  /** Squeezes what waits for its next character, as Writer.flushGroup does. */
  private flush(): void {
    const { held, heldCut, heldTo, group, firstCut, lastCut, lastTo } = this;
    this.held = -1;
    this.group = "";
    const lead = held < 0 ? "" : String.fromCharCode(held);
    if (group === "") {
      if (held >= 0 && KEEPS[held]) this.put(lead, heldCut >= 0, heldTo);
      return;
    }
    scanned.chars += 2 * group.length + 1;
    const [whole, first, rest] = [this.squeezed(lead + group), this.squeezed(lead), this.squeezed(group)];
    const covered = firstCut >= 0 && firstCut === lastCut;
    if (whole === first + rest) {
      this.put(first, heldCut >= 0, heldTo);
      this.put(rest, covered, lastTo);
    } else this.put(whole, covered && (held < 0 || heldCut === firstCut), lastTo);
  }

  private put(out: string, covered: boolean, to: number): void {
    for (let k = 0; k < out.length; k++) {
      this.codes.push(out.charCodeAt(k));
      this.covers.push(covered);
      this.ends.push(to);
    }
  }
}

/** Whether a held value starts inside one of `escapes`, the Python escapes a view decoded in `text` (in order): the view
 *  reads an escape as one character, so a value whose first characters are the escape's own last ones is not in it. For
 *  each place in an escape only the needles that can start there are tried, against the escape as it stands and the text
 *  after it as JSON's escapes alone read them (TailText), up to the first character none of them goes on with. A value
 *  whose every character comes from inside `cuts` is not held, as in holds. */
function tailsHold(text: string, escapes: readonly Span[], { lists, starts, backed }: TailNeedles, separates: boolean, cuts: readonly Span[]): boolean {
  const squeezed = squeezeOnce();
  let cut = 0;
  for (const [at, end] of escapes) {
    let plain: TailText | undefined;
    let screen: TailText | undefined;
    for (let start = at; start < end; start++) {
      scanned.chars++;
      // Two backslashes are one character (JSON_ESCAPE_QUOTED), read from the first.
      const twice = text[at + 1] === "\\";
      if (!starts[text.charCodeAt(start)] || (twice && start === at + 1)) continue;
      for (const list of lists) {
        // Most go on no further than the escape: it is read as it stands before anything after it is.
        const tail = new Narrowing(list);
        let from = twice && start === at ? at + 1 : start;
        while (from < end && tail.step(text.charCodeAt(from)) && tail.pass()) from++;
        if (from < end) continue;
        while (cut < cuts.length && cuts[cut]![1] <= at) {
          cut++;
          scanned.chars++;
        }
        plain ??= new TailText(text, at, end, separates, cuts, cut, false, squeezed);
        if (startsAt(plain, start, list)) return true;
        // Where a terminal control is in what was read, it is read as a terminal shows it too (readingsOf).
        if (!plain.marked) continue;
        screen ??= new TailText(text, at, end, separates, cuts, cut, true, squeezed);
        if (startsAt(screen, start, list)) return true;
      }
    }
  }
  if (!backed) return false;
  const found = backedHolds(text, escapes, backed, separates, cuts, false, squeezed);
  return found === "marked" ? backedHolds(text, escapes, backed, separates, cuts, true, squeezed) === true : found;
}

/** tailsHold for the needles with a backslash of their own, which can go on through the escapes after the one they
 *  start in: they are read for together, from an escape on until none of their beginnings is left, then from the next
 *  escape past that, so no stretch is read twice however many escapes or needles there are. "marked" where none is
 *  found and a terminal control was read. */
function backedHolds(text: string, escapes: readonly Span[], { next: steps, back, longest }: Backed, separates: boolean, cuts: readonly Span[], screen: boolean, squeezed: (text: string) => string): boolean | "marked" {
  let marked = false;
  let cut = 0;
  for (let next = 0; next < escapes.length; ) {
    const [at, end] = escapes[next]!;
    scanned.chars++;
    while (cut < cuts.length && cuts[cut]![1] <= at) {
      cut++;
      scanned.chars++;
    }
    const read = new TailText(text, at, end, separates, cuts, cut, screen, squeezed);
    let place = 0;
    let open = -1;
    for (let index = 0; ; index++) {
      const unit = read.at(index);
      if (!unit) {
        while (next < escapes.length && escapes[next]![0] < read.upTo) next++;
        break;
      }
      place = stepBacked(steps, back, place, unit.code);
      if (!unit.covered) open = index;
      if (longest[place]! > 0 && open > index - longest[place]!) return true;
      if (place > 0) continue;
      // Inside an escape another beginning can still follow.
      while (next < escapes.length && escapes[next]![1] <= unit.to) next++;
      if (next === escapes.length || escapes[next]![0] >= unit.to) break;
    }
    marked ||= read.marked;
  }
  return marked && "marked";
}

/** Whether one of `list` stands in `read` from place `start` of its text on, not all of it from inside cuts. */
function startsAt(read: TailText, start: number, list: Sorted): boolean {
  // Read up to the character from `start`, which its place is known with.
  for (let index = 0; !read.places.has(start) && read.at(index); index++);
  let index = read.places.get(start);
  if (index === undefined) return false;
  const left = new Narrowing(list);
  let open = false;
  for (let unit = read.at(index); unit; unit = read.at(++index)) {
    if (!left.step(unit.code)) return false;
    if (list.as === "fold" && isSeparator(unit.code)) continue;
    open ||= !unit.covered;
    if (open && left.whole()) return true;
    if (!left.pass()) return false;
  }
  return false;
}

/** Whether `text` holds a held value in a form the cut does not find as it stands: split by whitespace, percent or
 *  form encoded, an NFKC variant, its hex in any case, a hex identifier folded (`fold`), split across two strings of a
 *  JSON text (joinOf; a "+" after its head or a quote of its own in it too), or split there at its own "," or ":"
 *  (`joined`). With `cuts`, a value whose every character the view read comes from inside the cuts is not held: it is
 *  cut in place. `propertyNamesOnly` reads the property-name pass of each join. A U+FFFF in `text` is nothing to the
 *  views (SEPARATOR); with `separated`, each one is the caller's
 *  mark and separates there in every view. `tailCuts`: the cuts the tails of Python's escapes are read with (tailsHold),
 *  where they are other than `cuts`; with `tails` false, no tail is read. */
export function holds(text: string, needles: Needles, reads: HoldsReads = {}): boolean {
  return heldBy(text, needles, reads) !== undefined;
}

type HoldsReads = { fold?: boolean; cuts?: readonly Span[]; tailCuts?: readonly Span[]; separated?: boolean; propertyNamesOnly?: boolean; tails?: boolean };
/** What finds a held value in `text`, as holds reads it: a view, or only the tail of a Python escape (tailsHold). With
 *  `apart`, a find in a tail doesn't end the read, so "tail" says that no view finds one. */
function heldBy(text: string, needles: Needles, { fold = true, cuts, tailCuts, separated = false, propertyNamesOnly = false, tails = true }: HoldsReads, apart = false): "view" | "tail" | undefined {
  const folds = fold ? needles.folds : [];
  if (!needles.plain.length && !needles.hexes.length && !folds.length) return undefined;
  const has = familiesOf(text, needles);
  // What the joins read: the text with each U+FFFF it brought read as a NUL (SEPARATOR), so the only one in a join is
  // the one joinOf puts after each pass; with `separated`, the text as it is. Read once, on the first join.
  let source: string | undefined;
  const joinText = (): string => {
    if (source === undefined) {
      scanned.chars += text.length;
      source = !separated && text.includes(SEPARATOR) ? text.replaceAll(SEPARATOR, "\u0000") : text;
    }
    return source;
  };
  const joins = new Map<string, Join>();
  const joinFor = (kind: JoinKind, main = false): Join => {
    const key = main ? `${kind} main` : kind;
    let join = joins.get(key);
    if (!join) joins.set(key, (join = kind === "both" ? bothOf(joinFor("quoted", main), joinFor("again", main)) : joinOf(joinText(), kind, cuts, main, propertyNamesOnly)));
    return join;
  };
  const tailCutsIn = (kind: Exclude<JoinKind, "both">, main: boolean): readonly Span[] | undefined => joinOf(joinText(), kind, tailCuts, main, propertyNamesOnly).cuts;
  // Whether a view's text held a terminal control: the views after it mostly do too (textsOf).
  const seen = seenNone();
  let inTail = false;
  for (const spec of VIEWS) {
    if ((propertyNamesOnly && !spec.join) || !spec.when(has)) continue;
    // A join is read as this reading reads it and, where main's reading pairs its quotes otherwise (PAIRS), as main's
    // reads it too, each of the two joins of `both` alone: what either reading finds is held. Where they differ only
    // in an operator, the join's fourth pass is main's (joinOf).
    const join = spec.join ? joinFor(spec.join) : undefined;
    const reads = !join ? [undefined] : [join, ...(spec.join === "both" ? (["quoted", "again"] as const) : [spec.join!]).filter((kind) => joinFor(kind).differs & PAIRS).map((kind) => joinFor(kind, true))];
    for (const read of reads) {
      const [from, spans, separates] = read ? [read.text, read.cuts, true] : [text, cuts, separated];
      // Most views hold nothing, or what a cut covers.
      const escapes: Span[] | undefined = tails && !inTail && readsTails(spec, has) ? [] : undefined;
      for (const reading of textsOf(from, spec, separates, seen, spans?.length ? spans : undefined, escapes)) if (mayHold(reading, spec) && holdsView(viewOfReading(reading), spec, reading.covered !== undefined)) return "view";
      if (!escapes?.length) continue;
      // The same join with the other cuts has the same text.
      const tailSpans = !tailCuts ? spans : !spec.join || spec.join === "both" ? tailCuts : tailCutsIn(spec.join, read !== join);
      if (!tailsHold(from, escapes, tailNeedlesOf(needles, fold, spec.join !== undefined), separates, tailSpans ?? [])) continue;
      if (!apart) return "tail";
      inTail = true;
    }
    // A join no later view reads is let go.
    const later = VIEWS.slice(VIEWS.indexOf(spec) + 1).filter((next) => next.join && next.when(has)).flatMap(({ join }) => (join === "both" ? ["both", "quoted", "again"] : [join!]));
    for (const key of joins.keys()) if (!later.includes(key.split(" ")[0]!)) joins.delete(key);
  }
  return inTail ? "tail" : undefined;
  /** False only where holdsView is: no needle holds a SEPARATOR, and each hex and folded one in a view's text, whose
   *  characters are ASCII letters and digits, stands in its `flat` too, covered there where it is in the text. */
  function mayHold({ sections, covered, flat, flatCovered }: Reading, spec: ViewSpec): boolean {
    let from = 0;
    for (const section of sections) {
      if (holdsIn(section, covered, needles.plain, from) || (spec.join && needles.joined?.length && holdsIn(section, covered, needles.joined, from))) return true;
      from += section.length + 1;
    }
    return holdsIn(flat, flatCovered, needles.hexes) || holdsIn(flat, flatCovered, folds);
  }
  function holdsView(view: View, spec: ViewSpec, covers: boolean): boolean {
    const covered = covers ? view.covered : undefined;
    if (holdsIn(view.text, covered, needles.plain)) return true;
    if (spec.join && needles.joined?.length && holdsIn(view.text, covered, needles.joined)) return true;
    if (!needles.hexes.length && !folds.length) return false;
    scanned.chars += view.text.length;
    const lower = { text: asciiLower(view.text), covered: view.covered };
    if (holdsIn(lower.text, covered, needles.hexes)) return true;
    if (!folds.length) return false;
    const flat = flatOf(lower);
    return holdsIn(flat.text, covers ? flat.covered : undefined, folds);
  }
}

/** The views holds reads a text through, of each of `texts`: for each view (VIEWS) holds would read of their text
 *  together (its `when`, of their families together), each text's readings in it (a join's, and main's reading of it
 *  where that pairs its quotes otherwise, as holds reads them; and as a terminal shows
 *  it where a terminal control is in it), each cut at each SEPARATOR: `fields[i]`, the pieces of `texts[i]`, any one of
 *  which may stand for it. `join`: the view reads a join, where the `joined` needles are read too. So a caller can read
 *  a held value whose pieces stand in several of the texts in each view holds reads one text in (mcp-wire.ts echoedIn). */
export function viewsOfTexts(texts: readonly string[], needles: Needles): { index: number; join: boolean; fields: string[][] }[] {
  if (!texts.length) return [];
  const sources = texts.map((text) => (text.includes(SEPARATOR) ? text.replaceAll(SEPARATOR, "\u0000") : text));
  const families = sources.map((text) => familiesOf(text, needles));
  const has = Object.fromEntries((Object.keys(families[0]!) as (keyof Families)[]).map((key) => [key, families.some((one) => one[key])])) as Families;
  // Each text's joins, built once whatever views read them, as holds builds them once per text.
  const joins = sources.map(() => new Map<string, Join>());
  const joinFor = (at: number, kind: JoinKind, main = false): Join => {
    const key = main ? `${kind} main` : kind;
    let join = joins[at]!.get(key);
    if (!join) joins[at]!.set(key, (join = kind === "both" ? bothOf(joinFor(at, "quoted", main), joinFor(at, "again", main)) : joinOf(sources[at]!, kind, undefined, main)));
    return join;
  };
  const out: { index: number; join: boolean; fields: string[][] }[] = [];
  const seen = seenNone();
  VIEWS.forEach((spec, index) => {
    if (!spec.when(has)) return;
    const fields = sources.map((text, at) => {
      const reads = !spec.join ? [text] : [joinFor(at, spec.join).text, ...(spec.join === "both" ? (["quoted", "again"] as const) : [spec.join]).filter((kind) => joinFor(at, kind).differs & PAIRS).map((kind) => joinFor(at, kind, true).text)];
      const pieces = new Set<string>();
      for (const read of reads) {
        for (const { sections } of textsOf(read, spec, spec.join !== undefined, seen)) for (const piece of sections) if (piece.length > 0) pieces.add(piece);
      }
      return [...pieces];
    });
    out.push({ index, join: spec.join !== undefined, fields });
  });
  return out;
}

/** planCut's first step: every form, hex, folded identifier and shape of `text` as it came, and `held`, merged. */
export function cutSpans(text: string, needles: Needles, shapes: readonly Shape[], held: readonly (readonly [number, number])[] = []): Span[] {
  const lower = lowered(text);
  const found: Span[] = held.map(([start, end]): Span => [start, end]);
  for (const form of maybeIn(text, needles.forms)) places(text, form, found);
  if (needles.hexes.length) for (const hex of maybeIn(lower(), needles.hexes)) places(lower(), hex, found);
  // One by one: a text of very many finds would overflow the stack as one call's arguments.
  let credentials: ReturnType<typeof credentialSpans> | undefined;
  for (const shape of shapes) {
    const spans = shape.credential ? (credentials ??= credentialSpans(text)).get(shape.credential) ?? [] : spansOf(text, lower, shape);
    for (const span of spans) found.push(span);
  }
  if (needles.folds.length) foldSpans(text, needles.folds, found);
  return merged(found);
}

/** Where `text` is cut of `needles` and of each of `shapes`, and the text so cut; or "whole" when it must be withheld
 *  whole. `held`: spans cut in place beside the finds. The order is fixed:
 *  1. every form, hex, folded identifier and shape is found in the text as it came, and the spans merged;
 *  2. the views of the text as it came are read for each held value: one any of whose characters comes from outside
 *     the spans withholds the text (a cut can hide part of a value, so the check never reads the cut text for it);
 *  3. the spans are cut;
 *  4. what is left is read again, for a value or a shape the cut made (a value whose rest the cut joined, a shape whose
 *     guard the cut removed), and withholds the text if it holds one. */
export function planCut(text: string, needles: Needles, shapes: readonly Shape[], held: readonly (readonly [number, number])[] = []): { spans: Span[]; out: string } | "whole" {
  const cut = planCutApart(text, needles, shapes, held, false);
  return cut === "whole" || cut.tail ? "whole" : { spans: cut.spans, out: cut.out };
}

/** planCut, and `tail` where the text must be withheld whole only for a value that starts in the tail of a Python escape
 *  (tailsHold): what the views alone cut it to is kept beside it, for a reader of a text in pieces, whose pass over all
 *  of them reads each piece with those cuts (key-refusal.ts). Without `apart`, no view is read after such a find, and
 *  the spans and the text beside it are not all the views cut. */
export function planCutApart(text: string, needles: Needles, shapes: readonly Shape[], held: readonly (readonly [number, number])[] = [], apart = true): { spans: Span[]; out: string; tail: boolean } | "whole" {
  const spans = cutSpans(text, needles, shapes, held);
  const first = heldBy(text, needles, { cuts: spans }, apart);
  if (first === "view") return "whole";
  if (first === "tail" && !apart) return { spans, out: "", tail: true };
  const out = spans.length ? cutAt(text, spans) : text;
  const second = spans.length ? heldBy(out, needles, {}, apart) : undefined;
  if (second === "view" || (spans.length && shapeKinds(out, shapes).length > 0)) return "whole";
  return { spans, out, tail: first === "tail" || second === "tail" };
}
