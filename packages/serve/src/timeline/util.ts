import { SCRUBBED_URL, trimmed } from "@parcha/agentrun-web/text-urls";

export type Obj = Record<string, unknown>;

export const obj = (value: unknown): Obj | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Obj) : undefined;
export const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** `text` whole when it fits `max` characters, else its head and "...", `max` at most together: the head ends before a
 *  character written as a surrogate pair, never between its halves. */
export const cut = (text: string, max: number): string => {
  if (!(text.length > max)) return text; // Whole, too, where a caller sets no limit.
  const head = text.slice(0, max - 3);
  const split = (head.charCodeAt(head.length - 1) & 0xfc00) === 0xd800 && (text.charCodeAt(head.length) & 0xfc00) === 0xdc00;
  return `${split ? head.slice(0, -1) : head}...`;
};
export const firstLine = (text: string): string => text.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
/** The fenced code block `text` opens with: its info string (the language), the code inside up to its closing fence (all
 *  that follows where it has none), and what follows that fence (undefined where it has none). */
const openingFence = (text: string): { info: string; body: string; rest: string | undefined } | undefined => {
  // A fence's info string (its language) holds no backtick, so an inline ```code``` on one line is no fence.
  const open = /^\s*(`{3,}|~{3,})([^\n`]*)\n/.exec(text);
  if (!open) return undefined;
  const inside = text.slice(open[0].length);
  // Its closing fence (CommonMark): the same character, at least as many of it as the opening fence, alone on its line,
  // indented at most 3 spaces (4 or a tab is code inside the fence, not its close).
  const close = new RegExp(`^ {0,3}\\${open[1]![0]}{${open[1]!.length},}[ \\t]*$`, "m").exec(inside);
  const info = open[2]!.trim();
  return close ? { info, body: inside.slice(0, close.index), rest: inside.slice(close.index + close[0].length) } : { info, body: inside, rest: undefined };
};
/** The summary of the agent's words (an answer, a text block): their first line; words that open with a fenced code block
 *  (a JSON answer's ```json … ```) the code inside the fence, up to its closing fence, each whitespace run one space, so
 *  the row previews the code itself, never the fence's label. The row's text keeps the words whole. */
export const saidSummary = (text: string): string => {
  const block = openingFence(text);
  return (block && block.body.replace(/\s+/g, " ").trim()) || firstLine(text);
};
/** The `answer` of a sub-agent's reply: where the whole of it is one JSON object, bare or in one fenced block, its text
 *  `answer` if that is not blank; else undefined. Read from the whole reply: a cut one no longer parses. */
export const answerField = (text: string): string | undefined => {
  const block = openingFence(text);
  const whole = !block ? text : block.rest?.trim() === "" && /^(json)?$/i.test(block.info) ? block.body : undefined;
  const answer = whole === undefined ? undefined : str(json(whole.trim())?.answer);
  return answer?.trim() ? answer : undefined;
};
export const firstSentence = (text: string): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return /^.*?[.!?](?=\s|$)/.exec(flat)?.[0] ?? flat;
};

/** Node's native UTF-8 count, where there is one (serve); the console's browser has none. */
const nativeBytes = (globalThis as { Buffer?: { byteLength(text: string, encoding: "utf8"): number } }).Buffer;
/** `text`'s length in UTF-8 bytes, a lone surrogate 3 (the replacement character UTF-8 writes for it). A row's size is
 *  taken on every read of its run and a tool result can be megabytes, so it is counted natively where it can be, else
 *  by UTF-16 unit (utf8BytesByUnit), never by code point. */
export function utf8Bytes(text: string): number {
  return nativeBytes ? nativeBytes.byteLength(text, "utf8") : utf8BytesByUnit(text);
}
/** utf8Bytes counted by UTF-16 unit: 1 to 3 bytes a unit, 4 for a surrogate pair, 3 for a lone surrogate. */
export function utf8BytesByUnit(text: string): number {
  let bytes = text.length;
  for (let at = 0; at < text.length; at++) {
    const unit = text.charCodeAt(at);
    if (unit < 0x80) continue;
    if (unit < 0x800) {
      bytes += 1;
      continue;
    }
    const next = unit >= 0xd800 && unit < 0xdc00 ? text.charCodeAt(at + 1) : 0;
    if (next >= 0xdc00 && next < 0xe000) {
      bytes += 2;
      at++;
      continue;
    }
    bytes += 2;
  }
  return bytes;
}

export function json(text: string): Obj | undefined {
  // Only objects survive obj(). Avoid a parse exception for every plain-text tool result in a long run.
  if (!/^[ \t\r\n]*\{/.test(text)) return undefined;
  try {
    return obj(JSON.parse(text));
  } catch {
    return undefined;
  }
}

const URL_SHAPE = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?([^/?#]+)([^?#]*)/i;

/** `host/path` of a URL: no scheme, no credentials, no query, no fragment. */
export function where(url: string): string {
  const parts = URL_SHAPE.exec(url.trim());
  return cut(parts ? `${parts[1]}${parts[2] === "/" ? "" : parts[2]}` : (url.split(/[?#]/)[0] ?? ""), 80);
}

const ELIDED = "\u2026";
// An apostrophe is part of a URL (a path's O'Reilly, a query's quoted word): a URL that stopped at one would leave the query
// after it unscrubbed. One that closes a quote around the URL is in its tail, as a sentence's punctuation is (trimmed).
// Where a URL ends and what tail is not its own are text-urls.ts's, the link check's and a fetched page's links' too.
const SCHEME = /https?:\/\//gi;
const URL_PARTS = /^(https?:\/\/)(?:[^@/?#]*@)?([^/?#]*)([^?#]*)(?:\?([^#]*))?/i;
/** The userinfo of a URL run into another's host, path or query key. */
const INNER_USERINFO = /(https?:\/\/)[^@/?#\s]*@/gi;
const ALNUM = /[A-Za-z0-9]/;

/** @internal Characters of text the URL scrub has read (scrubUrls, scrubbedCut), which a test bounds by what a row
 *  shows, never by what a tool returned. */
export const scrubRead = { chars: 0 };

/**
 * Every http(s) URL in `text` keeps its origin, its path and its query keys. Query values, the fragment and the
 * userinfo are dropped, the rule pi-browser applies to the URLs a model sees.
 */
export function scrubUrls(text: string): string {
  scrubRead.chars += text.length;
  return text.replace(SCRUBBED_URL, scrubFound);
}

/** Where a URL SCRUBBED_URL finds can start: its scheme and one character it runs on with. */
const URL_START = new RegExp(SCRUBBED_URL.source.replace(/\+$/, ""), "i");
/** SCRUBBED_URL, read from one place alone (its lastIndex set there). */
const URL_AT = new RegExp(SCRUBBED_URL.source, "iy");

/**
 * `cut(scrubUrls(text), max)`, character for character, reading only as far into `text` as the cut shows: the head
 * scrubUrls would make, URL by URL, until it is longer than `max`. A row shows a tool's result cut (CAPS.preview), and a
 * result can be megabytes: scrubbing all of it to show the first few hundred characters held the event loop for seconds.
 * The scrub's output is its text between URLs as it came and each URL scrubbed alone (scrubFound), in order, so a head
 * of it longer than the cut decides the cut. Each URL is read whole, wherever it ends, as scrubUrls reads it.
 */
export function scrubbedCut(text: string, max: number): string {
  let out = "";
  let at = 0;
  while (at < text.length && out.length <= max) {
    // What still decides the cut: one character past `max`. A URL that starts inside that stretch is found whole: the
    // stretch's search runs 8 characters on, the longest scheme and the character after it.
    const need = max + 1 - out.length;
    const found = text.slice(at, at + need + 8).search(URL_START);
    if (found < 0 || found >= need) {
      out += text.slice(at, at + need);
      scrubRead.chars += Math.min(need + 8, text.length - at);
      at += need;
      break;
    }
    out += text.slice(at, at + found);
    URL_AT.lastIndex = at + found;
    const raw = URL_AT.exec(text)![0];
    out += scrubFound(raw);
    scrubRead.chars += found + raw.length;
    at += found + raw.length;
  }
  return cut(out, max);
}

/** One URL scrubUrls found (SCRUBBED_URL), as it shows it. */
function scrubFound(raw: string): string {
  // A URL that starts after nothing but punctuation holding an apostrophe is the next of a compact quoted list
  // (`'https://a','https://b'`): each is scrubbed alone. Never one past a "?" or "#" of the URL before it: that one is
  // in its query or fragment (`?next='https://b/...'`), a value dropped with it. Each look back stops at a letter or a
  // digit, and the scan for "?" and "#" goes once through `raw`, so this is linear.
  const starts = [0];
  let [scanned, valued] = [0, false];
  for (const found of raw.matchAll(SCHEME)) {
    if (found.index === 0) continue;
    for (; scanned < found.index; scanned++) valued ||= raw[scanned] === "?" || raw[scanned] === "#";
    if (valued) continue;
    let quoted = false;
    for (let i = found.index - 1; i > starts.at(-1)! && !ALNUM.test(raw[i]!); i--) quoted ||= raw[i] === "'";
    if (quoted) starts.push(found.index);
  }
  return starts.map((start, i) => scrubUrl(raw.slice(start, starts[i + 1] ?? raw.length))).join("");
}

/**
 * One http(s) URL, as scrubUrls shows each it finds: its origin, its path and its query keys alone. Trailing punctuation
 * (a closing quote's among it) is kept as it was, outside the URL.
 */
export function scrubUrl(raw: string): string {
  const end = trimmed(raw).length;
  const parts = URL_PARTS.exec(raw.slice(0, end));
  if (!parts) return raw;
  // Another URL run into this one, in its host, its path or a query key with no "=" (after a comma or a quote, say),
  // loses its userinfo; what follows a "=" or a "#" of either is dropped as this one's.
  const bare = (text: string) => text.replace(INNER_USERINFO, "$1");
  const keys = [...new Set((parts[4] ?? "").split("&").map((pair) => bare(pair.split("=")[0]!)).filter(Boolean))];
  return `${parts[1]}${bare(`${parts[2]}${parts[3]}`)}${keys.length ? `?${keys.map((key) => `${key}=${ELIDED}`).join("&")}` : ""}${raw.slice(end)}`;
}

/** `a, b, +2 more`. */
export const list = (items: readonly string[]): string =>
  items.length > 2 ? `${items.slice(0, 2).join(", ")}, +${items.length - 2} more` : items.join(", ");
