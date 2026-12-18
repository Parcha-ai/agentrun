// A held value split by one run of blanks (a line wrapped, a space typed into it) is cut whole (secret-rules.ts
// blankSplitPlaces). Its forms are looked for together in the text with its blanks taken out (match.ts maybeIn), not one
// by one: a runner's held set only grows, and one search per form held its loop for tens of seconds over a run's texts.
// The search before that change is kept here as the reference, and every text below must give the same spans in the same
// order: a span left out is a secret served. A failure names its seed: HELD_SPLIT_SEED=<seed> HELD_SPLIT_RUNS=1
// reproduces it alone.
import assert from "node:assert/strict";
import { test } from "node:test";
import { heldSpans } from "../dist/secret-rules.js";
import { heldNeedles, MIN_SECRET } from "../dist/redact/secrets.js";
import { cutSpans } from "../dist/redact/match.js";

const RUNS = Number(process.env.HELD_SPLIT_RUNS ?? 4_000);
const FIRST_SEED = Number(process.env.HELD_SPLIT_SEED ?? 0x51e7);

// ---- The reference: blankSplitPlaces as it was, one search per form.

const isBlankCode = (code) =>
  code === 32 || (code >= 9 && code <= 13) || code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a) || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff;

function placesOf(text, form) {
  const out = [];
  if (!form) return out;
  for (let at = text.indexOf(form); at >= 0; at = text.indexOf(form, at + 1)) out.push({ start: at, end: at + form.length });
  return out;
}

function blankRuns(text, start, last) {
  let runs = 0;
  for (let at = start + 1; at <= last; at++) if (isBlankCode(text.charCodeAt(at)) && !isBlankCode(text.charCodeAt(at - 1))) runs++;
  return runs;
}

function referenceBlankSplitPlaces(text, forms) {
  const blanks = [];
  const kept = [];
  let from = 0;
  for (let at = 0; at < text.length; at++) {
    if (!isBlankCode(text.charCodeAt(at))) continue;
    if (at > from) kept.push(text.slice(from, at));
    blanks.push(at);
    from = at + 1;
  }
  if (!blanks.length) return [];
  kept.push(text.slice(from));
  const squeezed = kept.join("");
  const offsetOf = (k) => {
    let low = 0;
    let high = blanks.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (blanks[mid] - mid <= k) low = mid + 1;
      else high = mid;
    }
    return k + low;
  };
  const out = [];
  for (const form of forms) {
    if (form.length < MIN_SECRET || [...form].some((c) => isBlankCode(c.charCodeAt(0)))) continue;
    for (const { start: at, end } of placesOf(squeezed, form)) {
      const start = offsetOf(at);
      const last = offsetOf(end - 1);
      if (last - start + 1 > form.length && blankRuns(text, start, last) === 1) out.push([start, last + 1]);
    }
  }
  return out;
}

function referenceHeldSpans(text, values) {
  const needles = heldNeedles(values);
  return [...cutSpans(text, needles, []), ...referenceBlankSplitPlaces(text, needles.forms)];
}

// ---- Seeded texts.

/** mulberry32: the same seed, the same texts. */
function rngOf(seed) {
  let a = seed >>> 0;
  return (n) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}
const pick = (rng, list) => list[rng(list.length)];
const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const wordOf = (rng, alphabet, length) => Array.from({ length }, () => pick(rng, alphabet)).join("");
const bytesOf = (rng, length) => Buffer.from(Array.from({ length }, () => rng(256)));

/** Every blank kind, alone and in runs of mixed kinds. */
const BLANK_CODES = [9, 10, 11, 12, 13, 32, 0xa0, 0x1680, ...Array.from({ length: 11 }, (_, at) => 0x2000 + at), 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff];
const blankRun = (rng) => Array.from({ length: 1 + (rng(4) === 0 ? rng(3) : 0) }, () => String.fromCharCode(pick(rng, BLANK_CODES))).join("");

/** A PEM armor line, put together here so this file holds no key block as written. */
const armor = (kind) => `${"-".repeat(5)}${kind} ${["PRIVATE", "KEY"].join(" ")}${"-".repeat(5)}`;
/** A held value of each kind: the forms derived of it (as JSON writes it, its base64, its percent forms, its path
 *  spellings, its lines) are what the texts below hold split. */
const VALUE_KINDS = {
  key: (rng) => wordOf(rng, BASE64, 16 + rng(40)),
  json: (rng) => `${wordOf(rng, BASE64, 8 + rng(12))}"\\${wordOf(rng, BASE64, 8)}`,
  percent: (rng) => `${wordOf(rng, BASE64, 8)}?é&${wordOf(rng, BASE64, 8 + rng(8))}`,
  path: (rng) => `${pick(rng, ["./", "../", "notes/../", ""])}${wordOf(rng, BASE64, 10)}//${wordOf(rng, BASE64, 10)}/./${wordOf(rng, BASE64, 6)}/`,
  pem: (rng) => [armor("BEGIN"), ...Array.from({ length: 2 + rng(4) }, () => wordOf(rng, BASE64, 64)), wordOf(rng, BASE64, 8 + rng(30)), armor("END")].join("\n"),
};

/** How a text holds a value: as one of its kinds' encodings, each as a reader prints it. */
const tidied = (path) => {
  for (let before = ""; before !== path; ) {
    before = path;
    path = path.replace(/\/{2,}/g, "/").replace(/\/\.(?=\/|$)/g, "").replace(/^\.\//, "").replace(/^\//, "").replace(/\/$/, "");
  }
  return path;
};
const ENCODINGS = {
  "as written": (_rng, value) => value,
  json: (_rng, value) => JSON.stringify(value).slice(1, -1),
  // The value's bytes inside a longer blob, at each of base64's three alignments, in either alphabet.
  base64: (rng, value) => {
    const blob = Buffer.concat([bytesOf(rng, rng(3)), Buffer.from(value), bytesOf(rng, rng(3))]).toString("base64");
    return rng(2) ? blob : blob.replaceAll("+", "-").replaceAll("/", "_");
  },
  percent: (rng, value) => {
    const encoded = rng(3) === 0 ? encodeURI(value) : encodeURIComponent(value);
    return rng(2) ? encoded : encoded.replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase());
  },
  path: (_rng, value) => tidied(value),
  "a line": (rng, value) => {
    const lines = value.split("\n").filter((line) => !line.startsWith("-----"));
    return lines.length > 1 && rng(3) ? pick(rng, lines) : value;
  },
};

/** `piece` split by one run of blanks (or, now and then, by two: words, never cut), anywhere in it. */
function split(rng, piece) {
  if (piece.length < 2) return piece;
  const at = 1 + rng(piece.length - 1);
  if (rng(6) === 0 && at < piece.length - 1) {
    const second = at + 1 + rng(piece.length - at - 1);
    return `${piece.slice(0, at)}${blankRun(rng)}${piece.slice(at, second)}${blankRun(rng)}${piece.slice(second)}`;
  }
  return `${piece.slice(0, at)}${blankRun(rng)}${piece.slice(at)}`;
}

const FILLER = ["word", "the", "{", '"k":', "é", "\u{1f600}", "x=1", "ab", "\\n", ":"];

function caseOf(seed) {
  const rng = rngOf(seed);
  const kinds = Object.keys(VALUE_KINDS);
  // Few values (each form searched alone by maybeIn) and many (looked for together in one read).
  const count = rng(4) === 0 ? 1 + rng(4) : 6 + rng(rng(5) === 0 ? 200 : 30);
  const values = Array.from({ length: count }, () => VALUE_KINDS[pick(rng, kinds)](rng));
  const pieces = [];
  let text = "";
  for (let piece = 1 + rng(10); piece > 0; piece--) {
    const value = pick(rng, values);
    const encoding = pick(rng, Object.keys(ENCODINGS));
    const held = ENCODINGS[encoding](rng, value);
    const way = rng(10);
    // Most split once; some whole, some with a character dropped, some split next to a surrogate pair.
    const written = way < 6 ? split(rng, held) : way < 7 ? held : way < 8 ? split(rng, held.slice(1)) : `\u{1f600}${split(rng, held)}\u{1f600}`;
    pieces.push({ encoding, start: text.length, end: text.length + written.length });
    text += `${written}${pick(rng, [" ", "\n", "", blankRun(rng)])}${pick(rng, FILLER)}${blankRun(rng)}`;
  }
  return { values, text, pieces };
}

// ---- Tests.

test("held values split by blanks: the same spans, in the same order, as one search per form, over seeded texts of every held form", (t) => {
  const splitFound = Object.fromEntries(Object.keys(ENCODINGS).map((encoding) => [encoding, 0]));
  let together = 0;
  for (let run = 0; run < RUNS; run++) {
    const seed = FIRST_SEED + run;
    const { values, text, pieces } = caseOf(seed);
    const expected = referenceHeldSpans(text, values);
    assert.deepEqual(heldSpans(text, values), expected, `seed ${seed}: ${JSON.stringify(text)}`);
    const forms = heldNeedles(values).forms;
    if (forms.length >= 24) together++;
    // Each piece a split span falls in, by how the piece holds its value.
    const split = referenceBlankSplitPlaces(text, forms);
    for (const { encoding, start, end } of pieces) if (split.some(([from, to]) => from >= start && to <= end)) splitFound[encoding]++;
  }
  t.diagnostic(`${RUNS} texts; ${together} held 24 forms or more; pieces found split, by how they hold their value: ${JSON.stringify(splitFound)}`);
  if (RUNS >= 1_000) {
    // Each form a text holds split is among those this reads, and both maybeIn's paths are walked.
    for (const [encoding, found] of Object.entries(splitFound)) assert.ok(found > 100, `pieces found split holding their value ${encoding}: ${found}`);
    assert.ok(together > RUNS / 2 && together < RUNS, `${together} of ${RUNS} runs held 24 forms or more`);
  }
});

test("every UTF-16 unit standing between a held value's halves: split by a blank exactly when one search per form says so", () => {
  const value = "Zq7xKp2mWv9tLr4nBc8d";
  // Many values, so the forms are looked for together.
  const values = [value, ...Array.from({ length: 40 }, (_, at) => `other-held-value-${at}-abcdefgh`)];
  for (let code = 0; code < 0x10000; code++) {
    const text = `a ${value.slice(0, 9)}${String.fromCharCode(code)}${value.slice(9)} b`;
    const spans = heldSpans(text, values);
    assert.deepEqual(spans, referenceHeldSpans(text, values), `U+${code.toString(16).padStart(4, "0")}`);
    if (isBlankCode(code)) assert.ok(spans.some(([start, end]) => start === 2 && end === 3 + value.length), `U+${code.toString(16)} splits it`);
  }
});

test("one of 300 held values split by a blank is cut whole, though the text holds it whole nowhere", () => {
  const rng = rngOf(11);
  const values = Array.from({ length: 300 }, () => wordOf(rng, BASE64, 24 + rng(20)));
  const filler = "the run reads its files and writes a report ".repeat(40);
  for (const at of [0, 150, 299]) {
    const value = values[at];
    for (const cut of [1, 8, value.length - 1]) {
      const text = `${filler}${value.slice(0, cut)}\n  ${value.slice(cut)} ${filler}`;
      const start = filler.length;
      assert.ok(
        heldSpans(text, values).some(([from, to]) => from === start && to === start + value.length + 3),
        `value ${at} split after ${cut} characters`,
      );
    }
  }
});

test("a held form split by a blank is cut from MIN_SECRET characters on, never shorter: two short words are prose", () => {
  // Shorter than MIN_SECRET, a value's halves split by a blank are any two words; MIN_SECRET long, it is the value.
  const written = "Zq7xKp2mWv9tLr4nBc8d";
  for (const length of [MIN_SECRET - 1, MIN_SECRET, MIN_SECRET + 1]) {
    const value = written.slice(0, length);
    for (const at of [1, 3, length - 1]) {
      const text = `a ${value.slice(0, at)} ${value.slice(at)} b`;
      const spans = heldSpans(text, [value]);
      assert.deepEqual(spans, referenceHeldSpans(text, [value]), `${length} characters split after ${at}`);
      assert.deepEqual(spans, length < MIN_SECRET ? [] : [[2, 3 + length]], `${length} characters split after ${at}`);
    }
  }
});

test("a runner holding 3000 values cuts a MiB of text in a third of the time one search per form took, or less", (t) => {
  const rng = rngOf(29);
  const values = Array.from({ length: 3000 }, () => wordOf(rng, BASE64, 30 + rng(20)));
  const words = ["the", "runner", "reads", "a", "file", "with", "many", "lines", "of", "output", '{"id":', "42,"];
  const prose = Array.from({ length: (1 << 20) / 6 }, () => pick(rng, words)).join(" ");
  const planted = values[1234];
  const text = `${prose.slice(0, 1 << 19)}${planted.slice(0, 12)}\n${planted.slice(12)} ${prose.slice(1 << 19)}`;
  // Derived and made ready once, as a runner's held set is.
  heldSpans("warm", values);
  referenceHeldSpans("warm", values);
  const timed = (cut) => {
    const started = performance.now();
    const spans = cut(text, values);
    return { ms: performance.now() - started, spans };
  };
  // Each measured three times, in turns, and its fastest kept: what this machine's noise adds to one, it adds to both.
  const ms = { now: Infinity, before: Infinity };
  for (let round = 0; round < 3; round++) {
    const before = timed(referenceHeldSpans);
    const now = timed(heldSpans);
    assert.deepEqual(now.spans, before.spans);
    ms.before = Math.min(ms.before, before.ms);
    ms.now = Math.min(ms.now, now.ms);
  }
  t.diagnostic(`${Math.round(ms.now)} ms now, ${Math.round(ms.before)} ms with one search per form`);
  assert.ok(ms.now < ms.before / 3, `${Math.round(ms.now)} ms now, ${Math.round(ms.before)} ms with one search per form`);
});
