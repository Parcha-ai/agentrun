// Finds http(s) URLs written in text. It imports nothing because the console compiles it from source, and every
// reading is linear in its text, since pages can be hostile.

/** What ends a URL written in text. */
const URL_ENDS = "\\s\"`<>\\\\";
/** A URL written in text, read as a link. It also ends at "|", so Slack's `<https://a/b|text>` is `https://a/b`. */
export const TEXT_URL = new RegExp(`https?://[^${URL_ENDS}|]+`, "gi");
/** A URL as the timeline scrubs it: unlike TEXT_URL it runs through "|", so `?ids=1|2` is elided whole. */
export const SCRUBBED_URL = new RegExp(`https?://[^${URL_ENDS}]+`, "gi");
/** Trailing characters that belong to the sentence, not the URL (see trimmed). */
export const TRAILING = ".,;:!?*)]}'";
const OPENER: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

/** @internal Characters visited by this module's readings, which a test bounds as linear in the text's length. */
export const scanned = { steps: 0 };

/** A found URL less its TRAILING tail. A closing bracket the URL opened stays (a wiki title's `Foo_(bar)`). Linear. */
export function trimmed(raw: string): string {
  const count: Record<string, number> = { "(": 0, ")": 0, "[": 0, "]": 0, "{": 0, "}": 0 };
  for (const char of raw) if (char in count) count[char]! += 1;
  let end = raw.length;
  for (; end > 0 && TRAILING.includes(raw[end - 1]!); end--) {
    const char = raw[end - 1]!;
    const opener = OPENER[char];
    if (opener && count[opener]! >= count[char]!) break;
    if (opener) count[char]! -= 1;
  }
  scanned.steps += raw.length + (raw.length - end);
  return raw.slice(0, end);
}

/** Where a markdown link target starting at `from` ends: its closing ")" (paired parentheses inside stay), else
 *  whitespace or `to`. */
export function targetEnd(text: string, from = 0, to = text.length): number {
  let end = from;
  for (let depth = 0; end < to && !/\s/.test(text[end]!); end++) {
    if (text[end] === "(") depth++;
    else if (text[end] === ")" && depth-- === 0) break;
  }
  scanned.steps += end - from;
  return end;
}

/** The index of the ">" closing an angle-bracket target, or -1 when there is none. */
function angledEnd(text: string, from: number, to: number): number {
  let end = from;
  for (; end < to && !/[\s<]/.test(text[end]!); end++) if (text[end] === ">") break;
  scanned.steps += end - from;
  return end < to && text[end] === ">" ? end : -1;
}

/** The string as one whole URL, or undefined. A JSON field holding a link means all of it: only surrounding whitespace
 *  is removed, and trailing punctuation stays part of the URL. */
export function wholeUrl(text: string): string | undefined {
  const whole = text.trim();
  return /^https?:\/\//i.test(whole) && !/\s/.test(whole) ? whole : undefined;
}

const LINK_AT = new RegExp(`\\]\\(|${TEXT_URL.source}`, "gi");

/** A link as written; `exact` when a closing ")" bounds it, so no TRAILING tail needs trimming. */
export type WrittenLink = { raw: string; exact: boolean };

/** Every link `text` holds, in order: markdown targets and URLs written out. Each search starts where the last link
 *  ended, so it stays linear however many unclosed "](" a hostile page holds. */
export function* linksWritten(text: string): Generator<WrittenLink> {
  const at = new RegExp(LINK_AT.source, "gi");
  const next = () => {
    const from = at.lastIndex;
    const found = at.exec(text);
    scanned.steps += (found ? at.lastIndex : text.length) - from;
    return found;
  };
  for (let found = next(); found; found = next()) {
    // A "](" alone is ["", ""]: one target, after it.
    const pieces = found[0].split("](");
    if (pieces[0]) yield { raw: pieces[0], exact: false };
    let from = found.index + pieces[0]!.length + 2;
    for (let i = 1; i < pieces.length; i++) {
      // Each target but the last ends by the next "](" in the URL; the last may run on past where TEXT_URL stopped.
      const to = i < pieces.length - 1 ? from + pieces[i]!.length : text.length;
      // A target in angle brackets (CommonMark's `](<https://a/b>)`) is what they hold, its ">" its end.
      const angled = text[from] === "<" ? angledEnd(text, from + 1, to) : -1;
      const end = angled >= 0 ? angled : targetEnd(text, from, to);
      yield angled >= 0 ? { raw: text.slice(from + 1, angled), exact: true } : { raw: text.slice(from, end), exact: text[end] === ")" };
      at.lastIndex = Math.max(at.lastIndex, end);
      from += pieces[i]!.length + 2;
    }
  }
}

/** Every link `text` holds, in order, with inexact ones trimmed. */
export function* hrefsIn(text: string): Generator<string> {
  for (const { raw, exact } of linksWritten(text)) yield exact ? raw : trimmed(raw);
}

const ENTITY = /&(?:(quot|amp|lt|gt|apos)|#(\d{1,7})|#x([0-9a-f]{1,6}));/gi;
const NAMED: Record<string, string> = { quot: '"', amp: "&", lt: "<", gt: ">", apos: "'" };
/** An XML attribute. A double-quoted value is matched whole, so an "='" in its query is never read as an attribute. */
const ATTRIBUTE = /(\s)([^\s=<>"'/]+)(\s*=\s*)(?:"[^"]*"|'([^'<]*)')/g;

/** @internal Every whole-text pattern here, which a test compiles on V8's linear engine to rule out backtracking. */
export const scanPatterns: readonly RegExp[] = [TEXT_URL, SCRUBBED_URL, LINK_AT, ENTITY, ATTRIBUTE];

/** Non-JSON `text` prepared for link reading: entities undone once, so an escaped Atom `&lt;a href=&quot;…&quot;&gt;`
 *  ends its URL at the quote. In XML, single-quoted attributes are requoted and `xmlns` names (identifiers, never
 *  links) dropped. */
function readable(text: string): string {
  scanned.steps += text.length;
  const xml = /^\s*<[?!A-Za-z]/.test(text)
    ? text.replace(ATTRIBUTE, (attribute, space: string, name: string, equals: string, single: string | undefined) => {
        if (/^xmlns(:|$)/i.test(name)) return space;
        return single === undefined ? attribute : `${space}${name}${equals}"${single}"`;
      })
    : text;
  scanned.steps += xml.length;
  return xml.replace(ENTITY, (entity, name: string | undefined, decimal: string | undefined, hex: string | undefined) => {
    if (name) return NAMED[name.toLowerCase()]!;
    const code = Number.parseInt(decimal ?? hex!, decimal ? 10 : 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

/** A JSON body's links, from the parsed body so an escape (`\/`) never hides one; undefined if not JSON. */
function jsonHrefs(text: string): Iterable<string> | undefined {
  if (!/^\s*[[{"]/.test(text)) return undefined;
  let body: unknown;
  scanned.steps += text.length;
  try {
    body = JSON.parse(text);
  } catch {
    return undefined;
  }
  return (function* () {
    // A stack, not recursion: a deeply nested body never overflows it.
    const stack = [body];
    while (stack.length) {
      const next = stack.pop();
      if (typeof next === "string") {
        const whole = wholeUrl(next);
        yield* whole === undefined ? hrefsIn(next) : [whole];
      } else if (typeof next === "object" && next !== null) {
        const values = Object.values(next);
        for (let i = values.length - 1; i >= 0; i--) stack.push(values[i]);
      }
    }
  })();
}

/** The absolute http(s) URLs a text holds, each once, without fragments, in order. Reads JSON, markdown, plain text
 *  and XML. */
export function* linksOf(text: string): Generator<string> {
  const seen = new Set<string>();
  for (const href of jsonHrefs(text) ?? hrefsIn(readable(text))) {
    scanned.steps += href.length;
    const link = /^https?:\/\//i.test(href) ? URL.parse(href) : null;
    if (!link) continue;
    link.hash = "";
    if (seen.has(link.href)) continue;
    seen.add(link.href);
    yield link.href;
  }
}
