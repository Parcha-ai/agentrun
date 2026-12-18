// The whole-text check reads each view's text alone first (match.ts textOf), and builds the view itself, with its account
// of what a cut covers, only where that text does not settle it. The two must read every text alike: a held value the
// text alone misses would be served. Seeded random texts, dense in what the views decode, drop and squeeze, are read
// both ways through every view. A failure names its seed: VIEW_TEXT_SEED=<seed> VIEW_TEXT_RUNS=1 reproduces it alone.
import assert from "node:assert/strict";
import { test } from "node:test";
import { redactSecrets } from "../dist/redact/secrets.js";
import { SEPARATOR, viewTexts } from "../dist/redact/match.js";

const RUNS = Number(process.env.VIEW_TEXT_RUNS ?? 20_000);
const FIRST_SEED = Number(process.env.VIEW_TEXT_SEED ?? 0x7e47);

/** mulberry32: the same seed, the same text. */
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

const PIECES = [
  ..."aZ09-_:.,+%&\\\"'#;{}[]/ \n\r\t\v\f", "word", "K7Yq", "\\n", "\\\\n", "\\\"", "\\\\\\\"", "\\\\", "\\/", "\\u0041", "\\\\u0041", "\\u0301", "\\u200b", "\\uffff", "\\u0000",
  "\\ud83d\\ude00", "\\ud83d", "\\'", "\\x41", "\\\\x41", "\\xe9", "\\u00", "%41", "%20", "%C3%A9", "%CC%81", "%E2%80%8B", "%ff", "%F0%9F%98%80", "%4", "%0A", "%00",
  "&amp;", "&quot;", "&#65;", "&#x41", "&#769;", "&#x1F600;", "&#8203;", "&nbsp;", "&#0;", "&lt", "é", "é", "́", "̧", "​", "­", " ", " ", "﻿",
  "Ａ", "ﬁ", "K", "İ", "ẛ̣", "가", "가", "ㅤ", "⠀", "", "￾", "\u{1f600}", "\ud83d", "\ude00", "\u0000", "\u0001", "\u001f", "\u007f", "\u0085",
  ";", "`", "´", "¨", "…", SEPARATOR,
];
/** The terminal controls, as they stand and decoded: each marks the view, so few texts hold one. */
const TERMINAL = ["\u001b[31m", "\u0007", "\b", "\u009b", "\\b", "\\u001b", "\\x1b", "%1b", "%C2%9B", "&#27;"];

function textFrom(rng) {
  let text = "";
  const pieces = 1 + rng(24);
  for (let i = 0; i < pieces; i++) text += PIECES[rng(PIECES.length)];
  return rng(8) === 0 ? text + TERMINAL[rng(TERMINAL.length)] + PIECES[rng(PIECES.length)] : text;
}

test("every view's text read alone is the view's own text, and is left to the view where a terminal control marks it", () => {
  let marked = 0;
  for (let run = 0; run < RUNS; run++) {
    const seed = FIRST_SEED + run;
    const text = textFrom(rngOf(seed));
    for (const separates of [false, true])
      for (const [index, { shown, view }] of viewTexts(text, separates).entries()) {
        if (view === undefined) marked++;
        assert.equal(shown, view, `seed ${seed}, view ${index}, separates ${separates}: ${JSON.stringify(text)}`);
      }
  }
  if (RUNS >= 1_000) assert.ok(marked > 0, "some texts hold a terminal control");
});

test("a value split in a view after one a cut covers withholds the text", () => {
  const value = "K7YqPz3mWb9xTr5cVn2d";
  const beside = `${value} and more`;
  assert.equal(redactSecrets(beside, [value]), "[redacted] and more");
  // Cut in place, the first find settles no view's text: the views after it are still each read.
  for (const split of [`${value.slice(0, 9)}\n${value.slice(9)}`, `${value.slice(0, 9)}\\n${value.slice(9)}`, `${value.slice(0, 9)}%20${value.slice(9)}`, `["${value.slice(0, 9)}","${value.slice(9)}"]`, `${value.slice(0, 9)}\u001b[31m${value.slice(9)}`])
    assert.ok(!redactSecrets(`${beside} ${split}`, [value]).includes(value.slice(9)), JSON.stringify(split));
});
