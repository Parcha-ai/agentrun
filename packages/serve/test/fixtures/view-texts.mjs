// Seeded made-up texts, dense in what the views decode, drop and squeeze, some with long plain runs, and the comparison
// redact-view-text.test.mjs makes of them: each view of a text read in one pass over buffers (match.ts textsOf), with
// cuts and without, against the same view read one character at a time (viewOf).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { SEPARATOR } from "../../dist/redact/match.js";

/** mulberry32: the same seed, the same text. */
export function rngOf(seed) {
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
/** What a terminal acts on: whole sequences, ones never ended, a backspace, an abort inside one. */
const TERMINAL = ["\u001b[31m", "\u001b[0;1m", "\u001b[", "\u001b]0;t\u0007", "\u001b]8;;x\u001b\\", "\u001b]open", "\u001b(B", "\u001b", "\u0007", "\b", "\b\b\b", "\u009b1K", "\u009d0;t\u009c", "\u009d", "\u009c", "\u001b[3\b1m", "\u001b[\u0018", "\u001b[31\u00e9m"];
const hex = (code, digits) => code.toString(16).padStart(digits, "0");
const each = (write) => (text) => [...text].map((char) => (char < " " || char > "~" ? write(char) : char)).join("");
/** Each as it stands, and as each decoder reads it. */
const WRITTEN = [
  (text) => text,
  each((char) => `\\u${hex(char.charCodeAt(0), 4)}`),
  each((char) => `\\\\u${hex(char.charCodeAt(0), 4)}`),
  each((char) => `\\x${hex(char.charCodeAt(0), 2)}`),
  each((char) => [...Buffer.from(char)].map((byte) => `%${hex(byte, 2)}`).join("")),
  each((char) => `&#${char.codePointAt(0)};`),
  (text) => text.replaceAll("\b", "\\b"),
];
const PLAIN = ["the quick-brown_fox 12:30.5 ", "aB9 \n\t", "a", "A-_:.z"];

export function textFrom(rng) {
  const pieces = Array.from({ length: 1 + rng(24) }, () => (rng(9) === 0 ? WRITTEN[rng(WRITTEN.length)](TERMINAL[rng(TERMINAL.length)]) : PIECES[rng(PIECES.length)]));
  // One in twelve is long enough to be made ready (READY_LEAST), its plain runs long enough to be copied whole.
  if (rng(12) === 0) for (let runs = 1 + rng(3); runs >= 0; runs--) pieces.splice(rng(pieces.length + 1), 0, PLAIN[rng(PLAIN.length)].repeat(20 + rng(200)), runs ? "" : "word ".repeat(900));
  return pieces.join("");
}

/** Cuts of `text`, in order and apart, some touching, most short. */
export function cutsFrom(rng, text) {
  const cuts = [];
  for (let at = rng(6); at < text.length && rng(8); at += rng(3) ? rng(12) : 0) {
    const end = Math.min(text.length, at + 1 + rng(rng(4) ? 20 : 400));
    cuts.push([at, end]);
    at = end;
  }
  return cuts;
}

/** The first of `runs` seeds from `first` with a text whose views `viewTexts` does not read alike both ways; else what the
 *  texts held of each kind. A seed is one text, or up to three read one after another. */
export function firstDifference(viewTexts, first, runs) {
  const met = { marked: 0, covered: 0, long: 0, "read after another": 0 };
  for (let seed = first; seed < first + runs; seed++) {
    const rng = rngOf(seed);
    const texts = Array.from({ length: rng(4) ? 1 : 2 + rng(2) }, () => {
      const text = textFrom(rng);
      return { text, cuts: cutsFrom(rng, text) };
    });
    met["read after another"] += texts.length - 1;
    for (const { text } of texts) if (text.length > 4096) met.long++;
    for (const separates of [false, true])
      for (const [at, readings] of viewTexts(texts, separates).entries())
        for (const [index, { fast, bare, views }] of readings.entries()) {
          if (views.length > 1) met.marked++;
          met.covered += views[0].covered.length;
          const plain = views.map((view) => [view.text, view.flat.text]);
          if (!isDeepStrictEqual(fast, views) || !isDeepStrictEqual(bare, plain)) return { different: `seed ${seed}, text ${at}, view ${index}, separates ${separates}: ${JSON.stringify(texts[at].text.slice(0, 400))}`, met };
        }
  }
  return { met };
}

/** dist/redact/match.js with each `[from, to]` of `changes` made in it, loaded from `dir` as a module of its own. A text
 *  that stands there no longer fails here, by name. */
export async function changedMatch(dir, name, changes) {
  const home = new URL("../../dist/redact/match.js", import.meta.url);
  let source = readFileSync(home, "utf8");
  for (const [from, to] of changes) {
    if (!source.includes(from)) throw new Error(`${name}: dist/redact/match.js no longer holds ${JSON.stringify(from)}`);
    source = source.replace(from, () => to);
  }
  source = source.replace(/(from\s+")(\.[^"]+)(")/g, (_, before, path, after) => before + new URL(path, home) + after);
  const file = join(dir, `${name}.mjs`);
  writeFileSync(file, source);
  return import(pathToFileURL(file));
}
