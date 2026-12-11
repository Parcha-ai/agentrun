#!/usr/bin/env node
// What one whole-text redaction pass costs: key-refusal.ts redactedOutputWhole on an input `{ content }`, as a run's
// view checks its input (the whole object's JSON read first, then each string), and redactedAnswer, as it serves an
// answer. On a long text of each shape: a document of mixed-language records with quoted stretches and escaped line
// breaks inside the text (`mixed`), the same with its non-ASCII letters made ASCII (`ascii`), the same with its quotes
// and braces made spaces (`unquoted`), and plain accented prose (`prose`). Four held values, none of them in the text,
// so every pass reads the whole text and cuts nothing. It prints each shape's p50 and fastest pass in ms and the
// SHA-256 of what every pass returned (`served`), so two builds can be shown to return the same bytes. On demand, never
// on a PR: nothing here fails on time. Run it from packages/serve after a build:
//   node scripts/redact-pass-bench.mjs [--chars 300000] [--passes 5] [--json]
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { redactedAnswer, redactedOutputWhole } from "../dist/key-refusal.js";

const { values: args } = parseArgs({ options: { chars: { type: "string", default: "300000" }, passes: { type: "string", default: "5" }, json: { type: "boolean", default: false } } });
const CHARS = Number(args.chars);
const PASSES = Number(args.passes);

// A seeded generator, so every build reads the same texts.
let seed = 7;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
const WORDS = "the of and to in is that for on with as by this from at are be it an or which report total review".split(" ");
const ACCENTED = "información compañía acción según últimos públicos económico jóvenes también después está más sólo él sí día año niño qué".split(" ");

/** About `n` characters of records: words, accented words (about 7% of the characters non-ASCII), numbers and ids, some
 *  words quoted, some escaped (a backslash-n or a backslash-quote written in the text, as a JSON document pasted into a
 *  string reads), an opening brace now and then, and 28 line breaks, so most lines run to tens of thousands of chars. */
function mixed(n) {
  const words = [];
  for (let len = 0; len < n; ) {
    const x = rnd();
    let w = x < 0.24 ? pick(ACCENTED) : x < 0.27 ? String(Math.floor(rnd() * 1e6)) : x < 0.28 ? `ref-${Math.floor(rnd() * 1e5)}` : pick(WORDS);
    const y = rnd();
    if (y < 0.0195) w += "\\n";
    else if (y < 0.021) w = `\\"${w}\\"`;
    else if (y < 0.026) w = `"${w}"`;
    else if (y < 0.0264) w = `{${w}`;
    words.push(w);
    len += w.length + 1;
  }
  const text = words.join(" ").slice(0, n).split("");
  for (let i = 0; i < 28; i++) {
    const at = Math.floor(rnd() ** 2 * n);
    if (text[at] === " ") text[at] = "\n";
  }
  return text.join("");
}
/** About `n` characters of accented prose: words and short lines, no quotes. */
function prose(n) {
  const out = [];
  for (let len = 0; len < n; ) {
    const w = rnd() < 0.1 ? pick(ACCENTED) : pick(WORDS);
    const sep = rnd() < 0.08 ? ".\n" : " ";
    out.push(w + sep);
    len += w.length + sep.length;
  }
  return out.join("").slice(0, n);
}

const base = mixed(CHARS);
const shapes = {
  mixed: base,
  ascii: base.replace(/[^\x00-\x7f]/g, "e"),
  unquoted: base.replace(/["{]/g, " "),
  prose: prose(CHARS),
};
// Held values none of the texts holds: a model key, a seal key, an App token and a password.
const values = ["sk-ant-api03-" + "Qw3rTy".repeat(8), "dGhpcyBpcyBhIHNlYWwga2V5IGZvciB0ZXN0aW5nIQ==", "ghs_" + "Ab9".repeat(12), "s3cr3t-Passw0rd-held-value"];

const results = {};
for (const [shape, text] of Object.entries(shapes)) {
  const served = createHash("sha256");
  const ms = { outputWhole: [], answer: [] };
  for (let i = 0; i < PASSES; i++) {
    let t0 = performance.now();
    served.update(JSON.stringify(redactedOutputWhole({ content: text }, values)));
    ms.outputWhole.push(performance.now() - t0);
    t0 = performance.now();
    served.update(redactedAnswer(text, values));
    ms.answer.push(performance.now() - t0);
  }
  const p50 = (xs) => [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)];
  results[shape] = {
    chars: text.length,
    outputWholeP50Ms: Math.round(p50(ms.outputWhole)),
    outputWholeMinMs: Math.round(Math.min(...ms.outputWhole)),
    answerP50Ms: Math.round(p50(ms.answer)),
    answerMinMs: Math.round(Math.min(...ms.answer)),
    served: served.digest("hex").slice(0, 16),
  };
}
if (args.json) console.log(JSON.stringify(results));
else for (const [shape, r] of Object.entries(results)) console.log(`${shape.padEnd(9)} ${r.chars} chars  outputWhole p50 ${r.outputWholeP50Ms} ms (min ${r.outputWholeMinMs})  answer p50 ${r.answerP50Ms} ms (min ${r.answerMinMs})  served ${r.served}`);
