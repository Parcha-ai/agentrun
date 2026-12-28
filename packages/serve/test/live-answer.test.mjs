// An answer's text while the model writes it, as a terminal is sent it (runner/live-answer.ts): shown soon, in whole
// words, and never a character of a held value or of a key's shape, however its text is cut into pieces.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { LIVE_HELD_MAX, liveAnswer } from "../dist/runner/live-answer.js";
import { redactSecrets } from "../dist/redact/secrets.js";

/** Numbers in [0, 1) that are the same in every run. */
const dice = (seed) => {
  let at = 0;
  return () => createHash("sha256").update(`${seed} ${at++}`).digest().readUInt32BE(0) / 2 ** 32;
};
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const random = (roll, length, chars = ALNUM) => Array.from({ length }, () => chars[Math.floor(roll() * chars.length)]).join("");
const WORDS = "the run reads each file once and then writes what it found in a table with one row for every name it saw".split(" ");
const prose = (roll, words) => Array.from({ length: words }, (_, at) => WORDS[Math.floor(roll() * WORDS.length)] + (at % 11 === 10 ? ".\n" : " ")).join("");
const redactor = (values) => (text) => redactSecrets(text, values, 1 << 24);

/** What a client is shown of `text`, streamed in pieces of 1 to `most` characters. */
function streamed(text, values, roll, most = 24) {
  const next = liveAnswer(redactor(values), () => values);
  let shown = "";
  for (let at = 0; at < text.length; ) {
    const to = at + 1 + Math.floor(roll() * most);
    shown += next(text.slice(at, to));
    at = to;
  }
  return shown;
}

test("an answer is shown while it is written, up to about two lines from its end", () => {
  const roll = dice("plain");
  const text = prose(roll, 400);
  for (const values of [[], [random(roll, 40)], [random(roll, 900), "correct horse battery staple"]]) {
    const next = liveAnswer(redactor(values), () => values);
    let shown = "";
    let behind = 0;
    for (let at = 0; at < text.length; at += 7) {
      shown += next(text.slice(at, at + 7));
      behind = Math.max(behind, at + 7 - shown.length);
    }
    assert.ok(text.startsWith(shown), "what is shown is the answer's own text");
    assert.match(shown, /\s$/, "it ends at a blank");
    assert.ok(behind <= (values.length > 1 ? 260 : 180), `${behind} characters behind`);
  }
});

/** A value in each spelling the redactor finds. */
const SPELLINGS = {
  "as written": (value) => value,
  "as JSON writes it": (value) => JSON.stringify(value).slice(1, -1),
  "as JSON's code points": (value) => [...value].map((one) => `\\u${one.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""),
  "percent-encoded": (value) => [...Buffer.from(value)].map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`).join(""),
  base64: (value) => Buffer.from(value).toString("base64"),
  hex: (value) => Buffer.from(value).toString("hex").toUpperCase(),
  "split by a line break": (value) => `${value.slice(0, value.length >> 1)}\n${value.slice(value.length >> 1)}`,
  "split by blanks": (value) => value.match(/.{1,9}/gs).join(" "),
};
for (const [name, spell] of Object.entries(SPELLINGS)) {
  test(`a held value ${name} is never shown, nor its beginning`, () => {
    const roll = dice(name);
    for (let round = 0; round < 24; round++) {
      const value = round % 4 === 3 ? `${random(roll, 6)} ${random(roll, 12)} ${random(roll, 9)}` : random(roll, [12, 40, 300][round % 4]);
      const values = [random(roll, 30), value];
      const before = prose(roll, 5 + Math.floor(roll() * 60));
      const spelled = spell(value);
      const shown = streamed(`${before}${spelled} ${prose(roll, 60)}`, values, roll, round % 2 ? 24 : 3);
      const upTo = shown.slice(0, before.length);
      assert.ok(before.startsWith(upTo), "the words before it are the answer's");
      const rest = shown.slice(before.length);
      assert.ok(rest === "" || rest.startsWith("[redacted]"), `shown in its place: ${JSON.stringify(rest.slice(0, 40))}`);
      // Stopped anywhere inside the value, nothing of it was shown.
      const cut = streamed(before + spelled.slice(0, Math.floor(roll() * spelled.length)), values, roll, 5);
      assert.ok(before.startsWith(cut), `shown of a value cut short: ${JSON.stringify(cut.slice(-30))}`);
    }
  });
}

const b64url = (roll, length) => random(roll, length, `${ALNUM}-_`);
/** One of each kind of key's shape, made here in parts. */
const SHAPES = {
  "a provider's key": (roll) => ["sk", "ant", "api03", b64url(roll, 95)].join("-"),
  "a GitHub token": (roll) => `gh${"p"}_${random(roll, 36)}`,
  "a JWT with a long body": (roll) => ["ey" + "J" + b64url(roll, 40), "ey" + "J" + b64url(roll, 700), b64url(roll, 43)].join("."),
  // Its one digit, which makes it a token, comes last.
  "a bearer token": (roll) => `${"Bear"}er ${random(roll, 180, ALNUM.slice(0, 52))}7`,
  "an address with a password": (roll) => ["postgres:", "", `app:${random(roll, 160)}@db.example.com/main`].join("/"),
  "a signed address": (roll) => `https://example.com/a?${"tok"}en=${random(roll, 200)}`,
};
for (const [name, make] of Object.entries(SHAPES)) {
  test(`${name}, held by no one, is never shown, nor its beginning`, () => {
    const roll = dice(name);
    for (let round = 0; round < 12; round++) {
      const before = prose(roll, 5 + Math.floor(roll() * 60));
      const key = make(roll);
      const text = `${before}${key} ${prose(roll, 60)}`;
      const whole = redactSecrets(text, [], 1 << 24);
      assert.notEqual(whole, text, "the redactor cuts it");
      const shown = streamed(text, [], roll, round % 2 ? 24 : 4);
      assert.ok(whole.startsWith(shown) && shown.length > before.length, "what is shown is the redacted answer's beginning");
      const cut = streamed(before + key.slice(0, key.length - 25), [], roll, 5);
      assert.ok(before.startsWith(cut) || `${before}${"Bear"}er `.startsWith(cut), `shown of a key cut short: ${JSON.stringify(cut.slice(-30))}`);
    }
  });
}

test("a private key block is never shown in part, whatever stands before its lines", () => {
  const roll = dice("block");
  const line = (word) => `-----${word} RSA ${"PRIV"}ATE KEY-----`;
  for (const [mark, lines] of [["", 26], ["# ", 26], ["> ", 60], ["    ", 200]]) {
    const before = prose(roll, 40);
    const body = Array.from({ length: lines }, () => mark + random(roll, 64)).join("\n");
    const block = `${mark}${line("BEGIN")}\n${body}\n${mark}${line("END")}`;
    const text = `${before}\n${block}\n${prose(roll, 180)}`;
    const whole = redactSecrets(text, [], 1 << 24);
    const shown = streamed(text, [], roll);
    assert.ok(whole.startsWith(shown) && shown.includes("[redacted]"), "shown as the redacted answer, once its END line is there");
    // Cut anywhere, then in each place of its END line.
    for (let round = 0; round < 72; round++) {
      const cut = streamed(`${before}\n${block.slice(0, round < 12 ? Math.floor(roll() * block.length) : block.length - 1 - (round % 28))}`, [], roll);
      assert.ok(`${before}\n${mark}`.startsWith(cut), `shown of a block cut short: ${JSON.stringify(cut.slice(-60))}`);
    }
  }
  const certificate = `${line("BEGIN").replace(/RSA \w+ KEY/, "CERTIFICATE")}\n${prose(roll, 200)}`;
  assert.ok(streamed(certificate, [], roll).length > certificate.length - 260, "another block's BEGIN line holds nothing back");
});

test("an answer with no place to end a piece is not shown before it is whole, and holds back no more than its bound", () => {
  let read = 0;
  const next = liveAnswer((text) => ((read = Math.max(read, text.length)), text), () => []);
  let shown = "";
  for (let at = 0; at < 3 * LIVE_HELD_MAX; at += 512) shown += next("x".repeat(512));
  shown += next(` ${prose(dice("after"), 100)}`);
  assert.equal(shown, "");
  assert.ok(read <= LIVE_HELD_MAX + 1024, `${read} characters read at once`);
});

test("a redactor that fails ends what is shown", () => {
  let calls = 0;
  const next = liveAnswer((text) => { if (++calls > 6) throw new Error("no"); return text; }, () => []);
  const roll = dice("fails");
  let shown = "";
  for (let at = 0; at < 40; at++) shown += next(prose(roll, 12));
  assert.ok(calls === 7 && shown.length > 0, `${calls} calls`);
});
