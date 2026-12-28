// A key's shape is read the same at the start of a line inside JSON as in plain text. JSON writes the line break as a
// backslash and a letter, so a key that has to start a word stands right after that letter: the letter is the escape's, not
// the text's. The same holds for every escape JSON knows, and for JSON kept inside a JSON string. A terminal's colour code
// ends in a letter that is not the text's either. A word that only holds a prefix's letters is left as written.
import assert from "node:assert/strict";
import { test } from "node:test";
import { credentialMatches } from "../../../scripts/credential-shapes.mjs";
import { redacted, redactedAnswer } from "../dist/key-refusal.js";
import { redactLearned, redactSecrets, secretShapes } from "../dist/redact/secrets.js";

// Made at run time from parts: no key-shaped literal for a scanner.
const KEY = ["sk", "Ab3dE6gH9k".repeat(4)].join("-");
const TOKEN = ["qa", "Opaque", "Token", "0000", "1111", "2222", "3333"].join("");
const SCHEME = ["Bea", "rer"].join("");
const HUB = ["hf", "Qm2Lp9Xk4RtZx7Wv".repeat(3).slice(0, 34)].join("_");
const cut = (text) => redactSecrets(text, []);
const BREAKS = { "a line break": "\n", "a tab": "\t", "a return and a line break": "\r\n", "a backspace": "\b", "a form feed": "\f", "a control character": "\u001f",
  "a colour code": "\u001b[32m", "a code that ends a colour": "\u001b[m", "a code of a colour by its parts": "\u001b[1;38;2;255;100;0;48;2;10;20;30m", "grep's own colour": "\u001b[01;31m\u001b[K" };

for (const [name, before] of Object.entries(BREAKS)) {
  test(`a key after ${name} is cut in JSON as in plain text`, () => {
    for (const [secret, kept] of [[KEY, ""], [HUB, ""], [`${SCHEME} ${TOKEN}`, `${SCHEME} `]]) {
      const text = `first${before}${secret}${before}last`;
      const want = `first${before}${kept}[redacted]${before}last`;
      assert.equal(cut(text), want, "plain text");
      let json = text;
      let wanted = want;
      for (const depth of ["JSON", "JSON inside a JSON string", "one deeper"]) {
        json = JSON.stringify(json);
        wanted = JSON.stringify(wanted);
        assert.equal(cut(json), wanted, depth);
        assert.equal(redactLearned(json, []), wanted, `a learned note, ${depth}`);
        assert.equal(redacted(json, ["a-value-the-server-holds"]), wanted, `a run's view, ${depth}`);
        assert.equal(redactedAnswer(json, ["a-value-the-server-holds"]), wanted, `a run's answer, ${depth}`);
        for (const gate of [undefined, "source", "archive", "console"]) {
          assert.equal(credentialMatches(json, undefined, gate).length, 1, `the ${gate ?? "scripts'"} check, ${depth}`);
        }
      }
    }
  });
}

test("a character written by its number is that character: a letter goes on with the word, any other ends it", () => {
  assert.equal(cut(`"\\u2028${KEY}"`), '"\\u2028[redacted]"');
  assert.equal(cut(`"\\ud83d\\ude00${KEY}"`), '"\\ud83d\\ude00[redacted]"');
  for (const letter of ["\\u0061", "\\u005A", "\\u0039"]) assert.equal(cut(`"${letter}${KEY}"`), `"${letter}${KEY}"`);
});

test("letters that only look like a colour code's end, with no ESC, are the word's", () => {
  for (const before of ["[32m", "5m", "1K", "x1b[32m", "u001b[32m"]) for (const text of [before + KEY, JSON.stringify(before + KEY)]) assert.equal(cut(text), text);
});

test("a key at the very start of a string is cut", () => {
  assert.equal(cut(KEY), "[redacted]");
  assert.equal(cut(JSON.stringify(KEY)), '"[redacted]"');
  assert.equal(cut(JSON.stringify({ key: KEY })), '{"key":"[redacted]"}');
});

test("a word that holds a prefix's letters is left as written, at the start of a line too", () => {
  for (const word of ["task-list-of-things-to-do-today", "risk-assessment-of-all-the-things", "desk-booking-for-the-whole-team", `x${KEY}`]) {
    for (const text of [word, `first\n${word}`, `C:\\${word}`]) {
      for (const written of [text, JSON.stringify(text), JSON.stringify(JSON.stringify(text))]) {
        assert.equal(cut(written), written);
        assert.deepEqual(secretShapes(written), [], written);
        assert.deepEqual(credentialMatches(written), [], written);
      }
    }
  }
});
