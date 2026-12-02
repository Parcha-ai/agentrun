// A JSON-schema `pattern` read before any string is tested against it. Schema validation runs each pattern in
// JavaScript's backtracking engine (typebox compiles it as `new RegExp(pattern, "u")`), where some shapes take time
// exponential in the string's length: `^(a+)+$` on thirty a's and a "!" holds the thread for half a minute, and every
// character more doubles it. No engine here runs in linear time, so the shapes that backtrack that way are refused before
// any string is tested:
//
// - a repeated part that repeats something inside it, or holds an optional part, when one pass of the outer repeat can
//   match a run of what the inner one matches (`(a+)+`, `(a?a?)+`, `(\w+\s?)*`, `(.*,){20}`): the run splits between
//   the passes in exponentially many ways. A repeat whose every pass must also match something the inner one can't
//   (`(-[a-z0-9]+)*`, `(?:[.-][a-z0-9]+)*`) is unambiguous and passes.
// - an alternation repeated without end (or more than 16 times) whose branches can start with the same character
//   (`(a|ab)*`, `(\w|\d)+`).
// - a backreference (`(a*)\1`): the engine has no bound for it at all.
//
// It reads the pattern's own syntax (the `u` flag's), so it never runs it. A pattern it can't read, or one past
// PATTERN_SCREEN_LIMITS, is refused too: a pattern is refused unless it is read and found safe. Polynomial shapes
// (`\s*\s*\s*$`) are not refused: their time grows with a power of the length, not exponentially.

/** The longest pattern read (characters), and the most quantifiers in one: a schema pattern is a few dozen of each. */
export const PATTERN_SCREEN_LIMITS = { chars: 4_096, quantifiers: 128 } as const;

type Ranges = readonly (readonly [number, number])[];
type Re =
  | { readonly k: "set"; readonly set: Ranges }
  | { readonly k: "seq"; readonly items: readonly Re[] }
  | { readonly k: "alt"; readonly alts: readonly Re[] }
  | { readonly k: "rep"; readonly body: Re; readonly min: number; readonly max: number; readonly text: string }
  /** An anchor or a lookaround: matches no character (a lookaround's body is screened as any other part). */
  | { readonly k: "zero"; readonly body?: Re }
  | { readonly k: "ref" };

const TOP = 0x10ffff;
function normal(ranges: (readonly [number, number])[]): Ranges {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [lo, hi] of sorted) {
    const last = out[out.length - 1];
    if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi);
    else out.push([lo, hi]);
  }
  return out;
}
const union = (...sets: Ranges[]): Ranges => normal(sets.flat());
function complement(set: Ranges): Ranges {
  const out: [number, number][] = [];
  let next = 0;
  for (const [lo, hi] of set) {
    if (lo > next) out.push([next, lo - 1]);
    next = hi + 1;
  }
  if (next <= TOP) out.push([next, TOP]);
  return out;
}
function meets(a: Ranges, b: Ranges): boolean {
  for (const [lo, hi] of a) for (const [blo, bhi] of b) if (lo <= bhi && blo <= hi) return true;
  return false;
}
const one = (code: number): Ranges => [[code, code]];
const DIGIT: Ranges = [[0x30, 0x39]];
const WORD: Ranges = normal([[0x30, 0x39], [0x41, 0x5a], [0x5f, 0x5f], [0x61, 0x7a]]);
const SPACE: Ranges = normal([[0x09, 0x0d], [0x20, 0x20], [0xa0, 0xa0], [0x1680, 0x1680], [0x2000, 0x200a], [0x2028, 0x2029], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000], [0xfeff, 0xfeff]]);
const ANY: Ranges = [[0, TOP]];
const DOT: Ranges = complement(normal([[0x0a, 0x0a], [0x0d, 0x0d], [0x2028, 0x2029]]));
const SINGLE: Record<string, number> = { t: 0x09, n: 0x0a, v: 0x0b, f: 0x0c, r: 0x0d };
const CLASS_ESCAPES: Record<string, Ranges> = { d: DIGIT, D: complement(DIGIT), w: WORD, W: complement(WORD), s: SPACE, S: complement(SPACE) };
/** The characters a `u`-flag pattern lets an escape stand for (and `-` in a class). */
const SYNTAX = new Set([..."^$\\.*+?()[]{}|/"]);

class Unreadable extends Error {}

/** A `u`-flag pattern's parse: alternatives, sequences, repeats, character sets, anchors, lookarounds, references. */
class Parser {
  i = 0;
  quantifiers = 0;
  readonly cps: number[];
  constructor(readonly source: string) {
    this.cps = [...source].map((c) => c.codePointAt(0)!);
  }
  get at(): string | undefined {
    return this.i < this.cps.length ? String.fromCodePoint(this.cps[this.i]) : undefined;
  }
  take(): string {
    const c = this.at;
    if (c === undefined) throw new Unreadable("the pattern ends early");
    this.i++;
    return c;
  }
  eat(text: string): boolean {
    const there = this.cps.slice(this.i, this.i + text.length).map((c) => String.fromCodePoint(c)).join("");
    if (there !== text) return false;
    this.i += text.length;
    return true;
  }
  whole(): Re {
    const re = this.alt();
    if (this.i < this.cps.length) throw new Unreadable(`unexpected "${this.at}"`);
    return re;
  }
  alt(): Re {
    const alts = [this.seq()];
    while (this.eat("|")) alts.push(this.seq());
    return alts.length === 1 ? alts[0] : { k: "alt", alts };
  }
  seq(): Re {
    const items: Re[] = [];
    while (this.at !== undefined && this.at !== "|" && this.at !== ")") {
      const start = this.i;
      items.push(this.quantified(this.atom(), start));
    }
    return items.length === 1 ? items[0] : { k: "seq", items };
  }
  quantified(atom: Re, start: number): Re {
    let min: number;
    let max: number;
    if (this.eat("*")) [min, max] = [0, Infinity];
    else if (this.eat("+")) [min, max] = [1, Infinity];
    else if (this.eat("?")) [min, max] = [0, 1];
    else if (this.at === "{") {
      const match = /^\{(\d+)(,(\d*))?\}/.exec(this.cps.slice(this.i).map((c) => String.fromCodePoint(c)).join(""));
      if (!match) throw new Unreadable("a { that is no quantifier");
      this.i += match[0].length;
      min = Number(match[1]);
      max = match[2] === undefined ? min : match[3] === "" ? Infinity : Number(match[3]);
    } else return atom;
    this.eat("?");
    if (++this.quantifiers > PATTERN_SCREEN_LIMITS.quantifiers) throw new Unreadable(`more than ${PATTERN_SCREEN_LIMITS.quantifiers} quantifiers`);
    const text = this.cps.slice(start, this.i).map((c) => String.fromCodePoint(c)).join("");
    return { k: "rep", body: atom, min, max, text };
  }
  group(): Re {
    const body = this.alt();
    if (!this.eat(")")) throw new Unreadable("a group that does not close");
    return body;
  }
  atom(): Re {
    const c = this.take();
    if (c === "(") {
      if (this.eat("?:")) return this.group();
      if (this.eat("?=") || this.eat("?!") || this.eat("?<=") || this.eat("?<!")) return { k: "zero", body: this.group() };
      if (this.eat("?<")) {
        while (this.at !== ">") this.take();
        this.take();
        return this.group();
      }
      if (this.at === "?") throw new Unreadable("an unknown group");
      return this.group();
    }
    if (c === "^" || c === "$") return { k: "zero" };
    if (c === ".") return { k: "set", set: DOT };
    if (c === "[") return { k: "set", set: this.cls() };
    if (c === "\\") return this.escape(false);
    if (c === ")" || c === "*" || c === "+" || c === "?" || c === "{" || c === "}" || c === "]") throw new Unreadable(`a stray "${c}"`);
    return { k: "set", set: one(c.codePointAt(0)!) };
  }
  hex(digits: number): number {
    let text = "";
    for (let n = 0; n < digits; n++) text += this.take();
    if (!/^[0-9a-fA-F]+$/.test(text)) throw new Unreadable("a bad hex escape");
    return parseInt(text, 16);
  }
  /** An escape after its backslash: a set (one character or a class), or outside a class an anchor or a reference. */
  escape(inClass: boolean): Re & ({ k: "set" } | { k: "zero" } | { k: "ref" }) {
    const c = this.take();
    if (CLASS_ESCAPES[c]) return { k: "set", set: CLASS_ESCAPES[c] };
    if (SINGLE[c] !== undefined) return { k: "set", set: one(SINGLE[c]) };
    if (c === "b") return inClass ? { k: "set", set: one(0x08) } : { k: "zero" };
    if (c === "B" && !inClass) return { k: "zero" };
    if (c === "p" || c === "P") {
      if (!this.eat("{")) throw new Unreadable("a property escape without {");
      while (this.at !== "}") this.take();
      this.take();
      return { k: "set", set: ANY };
    }
    if (c === "k" && !inClass) {
      if (!this.eat("<")) throw new Unreadable("a named reference without <");
      while (this.at !== ">") this.take();
      this.take();
      return { k: "ref" };
    }
    if (/[1-9]/.test(c)) {
      if (inClass) throw new Unreadable("a reference in a class");
      while (this.at !== undefined && /[0-9]/.test(this.at)) this.take();
      return { k: "ref" };
    }
    if (c === "0") {
      if (this.at !== undefined && /[0-9]/.test(this.at)) throw new Unreadable("an octal escape");
      return { k: "set", set: one(0) };
    }
    if (c === "x") return { k: "set", set: one(this.hex(2)) };
    if (c === "u") {
      if (this.eat("{")) {
        let text = "";
        while (this.at !== "}") text += this.take();
        this.take();
        if (!/^[0-9a-fA-F]{1,6}$/.test(text) || parseInt(text, 16) > TOP) throw new Unreadable("a bad code point escape");
        return { k: "set", set: one(parseInt(text, 16)) };
      }
      const unit = this.hex(4);
      // A surrogate pair written as two escapes is one character.
      if (unit >= 0xd800 && unit <= 0xdbff && this.eat("\\u")) {
        const low = this.hex(4);
        return { k: "set", set: one(0x10000 + ((unit - 0xd800) << 10) + (low - 0xdc00)) };
      }
      return { k: "set", set: one(unit) };
    }
    if (c === "c") {
      const letter = this.take();
      if (!/[A-Za-z]/.test(letter)) throw new Unreadable("a bad control escape");
      return { k: "set", set: one(letter.charCodeAt(0) % 32) };
    }
    if (SYNTAX.has(c) || (inClass && c === "-")) return { k: "set", set: one(c.codePointAt(0)!) };
    throw new Unreadable(`an unknown escape \\${c}`);
  }
  /** A class after its [: its characters, negated when it opens with ^. */
  cls(): Ranges {
    const negated = this.eat("^");
    const parts: Ranges[] = [];
    const member = (): Ranges => {
      const c = this.take();
      if (c === "\\") return (this.escape(true) as { set: Ranges }).set;
      return one(c.codePointAt(0)!);
    };
    while (!this.eat("]")) {
      const low = member();
      if (this.at === "-" && this.cps[this.i + 1] !== undefined && String.fromCodePoint(this.cps[this.i + 1]) !== "]") {
        this.take();
        const high = member();
        if (low.length !== 1 || high.length !== 1 || low[0][0] !== low[0][1] || high[0][0] !== high[0][1]) throw new Unreadable("a range of a class");
        if (low[0][0] > high[0][0]) throw new Unreadable("a range out of order");
        parts.push([[low[0][0], high[0][0]]]);
      } else parts.push(low);
    }
    const set = union(...parts);
    return negated ? complement(set) : set;
  }
}

/** Every character `re` may consume. */
function alphabet(re: Re): Ranges {
  switch (re.k) {
    case "set": return re.set;
    case "seq": return union(...re.items.map(alphabet));
    case "alt": return union(...re.alts.map(alphabet));
    case "rep": return re.max === 0 ? [] : alphabet(re.body);
    default: return [];
  }
}
function nullable(re: Re): boolean {
  switch (re.k) {
    case "set": return false;
    case "seq": return re.items.every(nullable);
    case "alt": return re.alts.some(nullable);
    case "rep": return re.min === 0 || nullable(re.body);
    default: return true;
  }
}
/** The characters a match of `re` may start with. */
function first(re: Re): Ranges {
  switch (re.k) {
    case "set": return re.set;
    case "seq": {
      const sets: Ranges[] = [];
      for (const item of re.items) {
        sets.push(first(item));
        if (!nullable(item)) break;
      }
      return union(...sets);
    }
    case "alt": return union(...re.alts.map(first));
    case "rep": return re.max === 0 ? [] : first(re.body);
    default: return [];
  }
}
/** Whether `re` can match a string of characters all in `chars`: not at all (0), only the empty string (1), or a
 *  non-empty one (2). */
function within(re: Re, chars: Ranges): 0 | 1 | 2 {
  switch (re.k) {
    case "set": return meets(re.set, chars) ? 2 : 0;
    case "seq": {
      let best: 0 | 1 | 2 = 1;
      for (const item of re.items) {
        const got = within(item, chars);
        if (got === 0) return 0;
        if (got === 2) best = 2;
      }
      return best;
    }
    case "alt": return Math.max(...re.alts.map((alt) => within(alt, chars))) as 0 | 1 | 2;
    case "rep": {
      if (re.max === 0) return 1;
      const got = within(re.body, chars);
      return got === 0 ? (re.min === 0 ? 1 : 0) : got;
    }
    case "ref": return 1;
    default: return 1;
  }
}
/** Every part of `re` below it (itself excluded), lookaround bodies included. */
function* parts(re: Re): Generator<Re> {
  const children = re.k === "seq" ? re.items : re.k === "alt" ? re.alts : re.k === "rep" ? [re.body] : re.k === "zero" && re.body ? [re.body] : [];
  for (const child of children) {
    yield child;
    yield* parts(child);
  }
}
/** The most passes of a repeat whose alternatives start alike that is let through: its branches' tries, multiplied
 *  across the passes, stay bounded. */
const ALTERNATION_PASSES = 16;
const repeats = (re: Re): re is Re & { k: "rep" } => re.k === "rep" && re.max >= 2;

/** Why `pattern` may backtrack exponentially (or could not be read), or undefined when it is safe to test strings
 *  against. */
export function patternRisk(pattern: string): string | undefined {
  // One the engine refuses never runs: the schema's compile says so.
  try {
    new RegExp(pattern, "u");
  } catch {
    return undefined;
  }
  if (pattern.length > PATTERN_SCREEN_LIMITS.chars) return `it is longer than the ${PATTERN_SCREEN_LIMITS.chars} characters a pattern may be`;
  let re: Re;
  try {
    re = new Parser(pattern).whole();
  } catch (error) {
    return `it could not be read (${error instanceof Unreadable ? error.message : "an unreadable pattern"})`;
  }
  for (const outer of [re, ...parts(re)]) {
    if (outer.k === "ref") return "it has a backreference, which can take exponential time";
    if (!repeats(outer)) continue;
    for (const inner of [outer.body, ...parts(outer.body)]) {
      // An inner repeat of a varying count (an optional part `a?` among them), a run of whose characters one pass of the
      // outer repeat can match: a run splits between the passes in exponentially many ways (`(a+)+`, `(a?a?)+`).
      if (inner.k === "rep" && inner.max > inner.min && within(outer.body, alphabet(inner.body)) === 2) {
        return `"${outer.text}" repeats "${inner.text}" inside a repeat that can match the same text more than one way, which can take exponential time`;
      }
      // Alternatives that can start alike, repeated without end (or many times): each pass may take either. A few passes
      // (`(25[0-5]|2[0-4][0-9]|[0-9]{1,2})\.){3}`, an IPv4 address) try a few branches each, a bounded number in all.
      if (inner.k === "alt" && outer.max > ALTERNATION_PASSES) {
        const starts = inner.alts.map(first);
        if (starts.some((start, a) => starts.slice(a + 1).some((other) => meets(start, other)))) {
          return `"${outer.text}" repeats alternatives that can start with the same character, which can take exponential time`;
        }
      }
    }
  }
  return undefined;
}

/** Keywords whose values are data, never a schema: a "pattern" key inside them is no pattern. */
const VALUE_KEYWORDS = new Set(["const", "enum", "default", "examples"]);
/** Keywords whose values map names (never keywords) to schemas. */
const NAME_MAPS = new Set(["properties", "patternProperties", "definitions", "$defs", "dependentSchemas"]);

/** Patterns already read, each with why it is refused ("" when it is not): a workflow is validated more than once. */
const verdicts = new Map<string, string>();
const VERDICTS = 1_000;

/** Each pattern `schema` would test strings with (a `pattern`, a `patternProperties` key) that may backtrack
 *  exponentially, with why. */
export function riskyPatterns(schema: unknown): { pattern: string; why: string }[] {
  const found: { pattern: string; why: string }[] = [];
  const seen = new Set<string>();
  const check = (pattern: string) => {
    if (seen.has(pattern)) return;
    seen.add(pattern);
    let why = verdicts.get(pattern);
    if (why === undefined) {
      why = patternRisk(pattern) ?? "";
      if (verdicts.size >= VERDICTS) verdicts.clear();
      verdicts.set(pattern, why);
    }
    if (why) found.push({ pattern, why });
  };
  // Every value reached, however deep (a document's own bounds limit its depth): a pattern the walk did not reach would
  // be tested unscreened. Each object once, so a value reached two ways (or a cycle a host built) is read once.
  const seenObjects = new Set<object>();
  const stack: unknown[] = [schema];
  while (stack.length) {
    const value = stack.pop();
    if (!value || typeof value !== "object" || seenObjects.has(value)) continue;
    seenObjects.add(value);
    if (Array.isArray(value)) { stack.push(...value); continue; }
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (VALUE_KEYWORDS.has(key)) continue;
      if (key === "pattern" && typeof child === "string") check(child);
      else if (NAME_MAPS.has(key) && child && typeof child === "object" && !Array.isArray(child)) {
        for (const [name, sub] of Object.entries(child as Record<string, unknown>)) {
          if (key === "patternProperties") check(name);
          stack.push(sub);
        }
      } else stack.push(child);
    }
  }
  return found;
}
