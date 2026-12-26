// The whole-text check reads each view of a text in one pass over buffers (match.ts textsOf), and copies the plain runs of
// a long one whole; viewOf builds the same view one character at a time, with its account of what a cut covers. The two
// must read every text alike, what a terminal shows of it included: a held value the first misses would be served. They
// are held to it over seeded made-up texts (fixtures/view-texts.mjs), and the comparison itself is held to finding
// faults put in the first. A failure names its seed: VIEW_TEXT_SEED=<seed> VIEW_TEXT_RUNS=1 reproduces it alone.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { redactSecrets } from "../dist/redact/secrets.js";
import { viewTexts } from "../dist/redact/match.js";
import { changedMatch, firstDifference } from "./fixtures/view-texts.mjs";

const RUNS = Number(process.env.VIEW_TEXT_RUNS ?? 1_500);
const FIRST_SEED = Number(process.env.VIEW_TEXT_SEED ?? 0x7e47);
const dir = mkdtempSync(join(tmpdir(), "view-text-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** Every text made ready and every plain run copied whole, however short: the paths a long text takes, on short ones. */
const COPIES = [["const READY_LEAST = 4096;", "const READY_LEAST = 1;"], ["const COPY_LEAST = 64;", "const COPY_LEAST = 2;"]];

test("every view of a text read in one pass is the view read a character at a time: its text, what a terminal shows, and what the cuts cover", () => {
  const { different, met } = firstDifference(viewTexts, FIRST_SEED, RUNS);
  assert.equal(different, undefined);
  if (RUNS >= 1_000) for (const [what, count] of Object.entries(met)) assert.ok(count > 0, `some texts are ${what}`);
});

test("so it is with every plain run copied whole, the short ones too", async () => {
  const { viewTexts: copied } = await changedMatch(dir, "copies", COPIES);
  assert.equal(firstDifference(copied, FIRST_SEED + RUNS, RUNS).different, undefined);
});

/** Faults put in the one pass, one at a time: what it reads, copies, counts, hides or covers is wrong for some texts. */
const FAULTS = {
  "a stretch read as holding no hard character": ["let stop = 0;", "let stop = 0; if (word === 1) continue;"],
  "a decoder's opener not stopped at": ["if (kind > 7)", "if (kind > 15)"],
  "a character counted that the squeeze drops": ["if (kind & 2) {", "if (kind & 1) {"],
  "a squeezed letter's case kept": ["flat[flatCount++] = FLAT[code];", "flat[flatCount++] = code;"],
  "an array taken again though too short": ["last.kept.length >= text.length", "last.kept.length > 0"],
  "a stop one place late": ["word * 32 + 31 - Math.clz32", "word * 32 + 32 - Math.clz32"],
  "a miscount of kept characters": ["& 0x0f0f0f0f", "& 0x07070707"],
  "a run copied past what a terminal hides": ["stop = Math.min(end, runs[run][1], hidden);", "stop = Math.min(end, runs[run][1]);"],
  "a hidden unit passed over": ["flags.indexOf(0, unit)", "flags.indexOf(0, unit + 2)"],
  "a run copied from its start": ["runs[run][2] + unit - runs[run][0]", "runs[run][2]"],
  "the character before a cut's end forgotten": ["last = codes[held];", ""],
  "the character before a mark forgotten": ["held = text.charCodeAt(stop - 1);", "held = 120;"],
  "a copied run left out of the cut": ["if (inside)\n                out.cover(countBefore, flatBefore);", "if (inside && count - countBefore < 40)\n                out.cover(countBefore, flatBefore);"],
};

test("a fault put in the one pass is found by the comparison, whichever it is", async () => {
  const missed = [];
  for (const [name, change] of Object.entries(FAULTS)) {
    const faulty = await changedMatch(dir, name.replaceAll(/[^a-z]+/g, "-"), [...COPIES, change]);
    let found;
    try {
      found = firstDifference(faulty.viewTexts, FIRST_SEED, 4_000).different;
    } catch (error) {
      found = error; // One that breaks the read is found too: a check that throws holds the file.
    }
    if (found === undefined) missed.push(name);
  }
  assert.deepEqual(missed, []);
});

test("a value split in a view after one a cut covers withholds the text", () => {
  const value = "K7YqPz3mWb9xTr5cVn2d";
  const beside = `${value} and more`;
  assert.equal(redactSecrets(beside, [value]), "[redacted] and more");
  // Cut in place, the first find settles no view's text: the views after it are still each read.
  for (const split of [`${value.slice(0, 9)}\n${value.slice(9)}`, `${value.slice(0, 9)}\\n${value.slice(9)}`, `${value.slice(0, 9)}%20${value.slice(9)}`, `["${value.slice(0, 9)}","${value.slice(9)}"]`, `${value.slice(0, 9)}\u001b[31m${value.slice(9)}`])
    assert.ok(!redactSecrets(`${beside} ${split}`, [value]).includes(value.slice(9)), JSON.stringify(split));
});
