// A join of a text's strings (match.ts joinOf) reads the rest of a plain run in one go and copies a long part whole. The
// same code with both turned off reads and writes every character alone: the two must make the same join, with the same
// cuts, of every text, over seeded made-up ones dense in quotes, prefixes and operators. Faults put in the first show the
// comparison finds them. A failure names its seed: JOIN_TEXT_SEED=<seed> JOIN_TEXT_RUNS=1 reproduces it alone.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { changedMatch, cutsFrom, rngOf, textFrom } from "./fixtures/view-texts.mjs";

const RUNS = Number(process.env.JOIN_TEXT_RUNS ?? 1_500);
const FIRST_SEED = Number(process.env.JOIN_TEXT_SEED ?? 0x701e);
const dir = mkdtempSync(join(tmpdir(), "join-text-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const EXPORTED = ["export const viewTexts", "export { joinOf };\nexport const viewTexts"];
/** Every part copied whole, however short. */
const COPIED = ["if (end - start >= COPY_LEAST)", "if (end - start >= 2)"];
const ALONE = [
  ["if (end - start >= COPY_LEAST)", "if (false)"],
  ['if (bare >= 0 && lone === "" && kind !== "quoted")', "if (false)"],
  ['else if (bare >= 0 && lone === "")', "else if (false)"],
];
const CODE = [
  "call.r'ab'", "path_N'x y'", "abc#13'a'", "abc#9a'x'", "word 99'x'", "abc.u8'x'", "it's 5'9 ", "l'eau", "the end's", "f'{x}' ", "'a' + 'b'", "\"a\" + \"b\"", "\"a\" \\\n \"b\"", "\\'",
  "{\"k\": \"v\"}", "'k': 'v'", "\"it's\"", "'say \"so\"'", "\"\\\"in\\\"\"", "'\\'in\\''", "[\"one\", \"two\"]", "a long plain run of words with no quote in it, sixty-four and more",
];
const KINDS = ["nested", "strings", "quoted", "again"];

/** The first of `runs` seeds whose text `fast` joins otherwise than `alone`, or undefined. */
function firstDifference(fast, alone, first, runs) {
  for (let seed = first; seed < first + runs; seed++) {
    const rng = rngOf(seed);
    const text = Array.from({ length: 1 + rng(8) }, () => (rng(3) ? CODE[rng(CODE.length)] : textFrom(rng).slice(0, 300))).join(rng(2) ? "" : " ");
    const cuts = cutsFrom(rng, text);
    for (const kind of KINDS)
      for (const main of [false, true])
        for (const its of [undefined, cuts])
          if (!isDeepStrictEqual(fast(text, kind, its, main), alone(text, kind, its, main))) return `seed ${seed}, ${kind}${main ? " main" : ""}: ${JSON.stringify(text.slice(0, 400))}`;
  }
  return undefined;
}

test("a join read and written in runs is the join made a character at a time, with its cuts", async () => {
  const { joinOf: alone } = await changedMatch(dir, "alone", [EXPORTED, ...ALONE]);
  for (const [name, changes] of [["as-it-is", []], ["copied", [COPIED]]]) {
    const { joinOf } = await changedMatch(dir, name, [EXPORTED, ...changes]);
    assert.equal(firstDifference(joinOf, alone, FIRST_SEED, RUNS), undefined);
  }
});

/** Faults put in the runs, one at a time. */
const FAULTS = {
  "a word kept past its end": ['[word, last] = ["", text[stop]]', "last = text[stop]"],
  "the word before an apostrophe forgotten": ["word += text.slice(stop + 1, stop + 4 - word.length > at ? at : stop + 4 - word.length);", ""],
  "a word read as all digits": ["digits = isDigit(text.charCodeAt(k))", "digits = true"],
  "an operator not marked": ["this.units[2 * place + 1] |= 2;", ""],
  "a part copied from its second character": ["bytes.write(text.slice(start, end),", "bytes.write(text.slice(start + 1, end),"],
};

test("a fault put in the runs is found by the comparison, whichever it is", async () => {
  const { joinOf: alone } = await changedMatch(dir, "alone-again", [EXPORTED, ...ALONE]);
  const missed = [];
  for (const [name, change] of Object.entries(FAULTS)) {
    const { joinOf } = await changedMatch(dir, name.replaceAll(/[^a-z]+/g, "-"), [EXPORTED, COPIED, change]);
    if (firstDifference(joinOf, alone, FIRST_SEED, 4_000) === undefined) missed.push(name);
  }
  assert.deepEqual(missed, []);
});
