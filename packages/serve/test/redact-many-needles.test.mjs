// Many held values are looked for together, in one read of a text (match.ts maybeIn), and only those that may stand in it
// are then searched for one by one. One left out wrongly would be served, so every needle that stands in a text must be
// among them. Seeded random sets over small alphabets (so needles overlap, share their heads and nearly stand) are
// checked against a search for each alone. A failure names its seed: MANY_SEED=<seed> MANY_RUNS=1 reproduces it alone.
import assert from "node:assert/strict";
import { test } from "node:test";
import { redactSecrets } from "../dist/redact/secrets.js";
import { holds, maybeIn, scanned } from "../dist/redact/match.js";

const RUNS = Number(process.env.MANY_RUNS ?? 4_000);
const FIRST_SEED = Number(process.env.MANY_SEED ?? 0x3a57);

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
const ALPHABETS = ["ab", "abcd", "0123456789abcdef", "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/", "aé漢\u{1f600}￿"];
const wordOf = (rng, alphabet, length) => Array.from({ length }, () => alphabet[rng(alphabet.length)]).join("");

test("a few needles are read together: overlapping prefixes, failure jumps and each cut's coverage", () => {
  const needles = { forms: [], hexes: [], folds: [], plain: ["she", "he", "hers", "his", "other"] };
  for (const text of ["sheshe", "ushers", "hishers"]) assert.equal(holds(text, needles, { fold: false }), true, text);
  assert.equal(holds("usher", needles, { fold: false, cuts: [[0, 6]] }), false);
  assert.equal(holds("usher", needles, { fold: false, cuts: [[0, 3]] }), true);
  assert.equal(holds("sheshe", needles, { fold: false, cuts: [[0, 3]] }), true);
  assert.equal(holds("sheshe", needles, { fold: false, cuts: [[0, 6]] }), false);
  assert.equal(holds("nothing", needles, { fold: false }), false);
});

test("every needle that stands in a text is among those that may stand in it, in the set's order", () => {
  let stood = 0;
  let left = 0;
  for (let run = 0; run < RUNS; run++) {
    const seed = FIRST_SEED + run;
    const rng = rngOf(seed);
    const alphabet = ALPHABETS[rng(ALPHABETS.length)];
    const least = rng(6) === 0 ? 0 : 8 + rng(12);
    const needles = Array.from({ length: 1 + rng(120) }, () => wordOf(rng, alphabet, least + rng(24)));
    let text = "";
    for (let piece = rng(12); piece >= 0; piece--) {
      const needle = needles[rng(needles.length)];
      text += [needle, needle.slice(1), needle.slice(0, -1), wordOf(rng, alphabet, rng(60))][rng(4)];
    }
    const may = maybeIn(text, needles);
    const set = new Set(may);
    for (const needle of needles) {
      if (!text.includes(needle)) continue;
      stood++;
      assert.ok(set.has(needle), `seed ${seed}: ${JSON.stringify(needle)} stands in ${JSON.stringify(text)}`);
    }
    assert.deepEqual(may, needles.filter((needle) => set.has(needle)), `seed ${seed}: the set's order`);
    left += needles.length - may.length;
  }
  if (RUNS >= 1_000) assert.ok(stood > 1_000 && left > 1_000, `${stood} stood, ${left} left out`);
});

test("one of 300 held values is found at a text's start, middle and end, whole, split and encoded", () => {
  const rng = rngOf(7);
  const values = Array.from({ length: 300 }, (_, at) => wordOf(rng, ALPHABETS[at % 2 === 0 ? 2 : 3], 20 + (at % 30)));
  const filler = "the run reads its files and writes a report ".repeat(6);
  for (const at of [0, 1, 150, 299]) {
    const value = values[at];
    for (const text of [value, `${value} ${filler}`, `${filler}${value} ${filler}`, `${filler}${value}`])
      assert.equal(redactSecrets(text, values), text.replace(value, "[redacted]"));
    for (const hidden of [`${value.slice(0, 9)}\n${value.slice(9)}`, `["${value.slice(0, 9)}","${value.slice(9)}"]`, [...value].map((char) => `%${char.charCodeAt(0).toString(16)}`).join("")])
      assert.ok(!redactSecrets(`${filler}${hidden}`, values).includes(hidden.slice(-8)), JSON.stringify(hidden));
  }
  assert.equal(redactSecrets(filler, values), filler);
});

test("a text made of the needles' first characters costs at most about two reads before each is searched for alone", () => {
  const needles = Array.from({ length: 500 }, (_, at) => `${"a".repeat(40)}${at}`);
  for (const length of [1_000, 100_000]) {
    const before = scanned.chars;
    assert.equal(maybeIn("a".repeat(length), needles), needles);
    assert.ok(scanned.chars - before <= 2 * length + 50, `${scanned.chars - before} characters read of ${length}`);
  }
  // Each needle found once, then their shared first characters over and over: passing over those found counts too.
  const found = Array.from({ length: 24 }, (_, at) => `${"z".repeat(16)}${String(at).padStart(3, "0")}`);
  const text = `${found.join(" ")} ${"z".repeat(100_000)}`;
  const before = scanned.chars;
  assert.equal(maybeIn(text, found), found);
  assert.ok(scanned.chars - before <= 2 * text.length + 50, `${scanned.chars - before} characters read of ${text.length}`);
});

test("tens of thousands of long needles are looked for in a megabyte of bytes in one read, and one that stands there is found", () => {
  const rng = rngOf(11);
  const alphabet = ALPHABETS[3];
  // What a runner holding a thousand values looks for: their forms, some of them thousands of characters long.
  const needles = Array.from({ length: 40_000 }, (_, at) => wordOf(rng, alphabet, at % 20 === 0 ? 2_000 : 48));
  const bytes = Array.from({ length: 1_000_000 }, () => String.fromCharCode(rng(256))).join("");
  const before = scanned.chars;
  assert.deepEqual(maybeIn(bytes, needles), []);
  assert.ok(scanned.chars - before <= 2 * bytes.length, `${scanned.chars - before} characters read of ${bytes.length}`);
  for (const at of [0, 1, 20_000, 39_999]) assert.deepEqual(maybeIn(`${bytes.slice(0, 500_000)}${needles[at]}${bytes.slice(500_000)}`, needles), [needles[at]]);
});
