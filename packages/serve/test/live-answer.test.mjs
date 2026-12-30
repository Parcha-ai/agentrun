// An answer's text while the model writes it, as a terminal is sent it (runner/live-answer.ts): shown soon, in whole
// words, and never a character of a held value or of a key's shape, however its text is cut into pieces.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { LIVE_HELD_MAX, liveAnswer, liveBlocks } from "../dist/runner/live-answer.js";
import { coveredAcross } from "../dist/runner/redact.js";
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

/** What may stand between a value's characters that the redactor reads as nothing, with a blank a piece could end at. */
const GAPS = {
  "many blanks": () => " ".repeat(24),
  "a line break and an indent": () => `\n${" ".repeat(40)}`,
  "blanks written as an address does": () => `${"%20".repeat(6)} `,
  "marks that render as nothing": () => `${"\u200b".repeat(12)} `,
  "a terminal's colours": () => `${"\u001b[31m\u001b[0m".repeat(2)} `,
  "a terminal's title": () => "\u001b]0;a title of some length, in words\u0007 ",
};
for (const [name, gap] of Object.entries(GAPS)) {
  test(`a held value with ${name} between its characters is not shown, nor its beginning`, () => {
    const roll = dice(name);
    for (let round = 0; round < 6; round++) {
      const value = random(roll, round % 2 ? 90 : 33);
      const before = prose(roll, 40);
      const text = `${before}${[...value].join(gap())} ${prose(roll, 90)}`;
      assert.equal(redactor([value])(text), "[redacted]", "the whole answer is withheld");
      const shown = streamed(text, [value], roll);
      assert.ok(before.startsWith(shown), `shown of it: ${JSON.stringify(shown.slice(before.length, before.length + 60))}`);
    }
  });
}

test("a held value in parts, each under a long name of its own, is not shown", () => {
  const roll = dice("names");
  const value = random(roll, 36);
  const before = prose(roll, 40);
  const parts = value.match(/.{6}/g).map((part, at) => `"the_name_of_part_${at}_of_this_object_which_is_a_long_one_with_many_words_in_it": "${part}"`);
  const text = `${before}{${parts.join(", ")}} ${prose(roll, 90)}`;
  assert.equal(redactor([value])(text), "[redacted]", "the whole answer is withheld");
  const shown = streamed(text, [value], roll);
  assert.ok(text.startsWith(shown) && !shown.includes(value.slice(0, 6)), `shown of it: ${JSON.stringify(shown.slice(before.length))}`);
});

test("words a long held value begins with hold back a few lines, not the rest of the answer", () => {
  const roll = dice("begins alike");
  const value = `{"type":"service_account","id":"${random(roll, 2400)}"}`;
  const before = `${prose(roll, 30)}{"type": "object"} `;
  const text = before + prose(roll, 400);
  const shown = streamed(text, [value], roll);
  assert.ok(text.startsWith(shown) && text.length - shown.length < 260, `${text.length - shown.length} characters behind at the end`);
  // Its own first part stands there: nothing more is shown.
  const own = streamed(`${before}${value.slice(0, 300)} ${prose(roll, 400)}`, [value], roll);
  assert.ok(before.startsWith(own), `shown of it: ${JSON.stringify(own.slice(before.length, before.length + 60))}`);
});

test("a held value in the answer holds back a few lines, whatever longer one is held beside it", () => {
  const roll = dice("beside a longer one");
  const long = random(roll, 3000);
  for (const length of [12, 64, 90, 400]) {
    const value = random(roll, length);
    const before = prose(roll, 30);
    const text = `${before}${value} ${prose(roll, 1200)}`;
    const whole = redactor([value, long])(text);
    const shown = streamed(text, [value, long], roll);
    assert.ok(whole.startsWith(shown) && whole.length - shown.length < 260, `${length}: ${whole.length - shown.length} characters behind at the end`);
    // The longer one after it is still held back whole.
    const cut = streamed(`${text}${long.slice(0, 1500)} ${prose(roll, 90)}`, [value, long], roll);
    assert.ok(whole.startsWith(cut), `${length}: shown of the longer one: ${JSON.stringify(cut.slice(whole.length, whole.length + 40))}`);
  }
});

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

/** What a client is shown of an answer's `blocks` (their text by place), streamed in pieces of 1 to `most` characters. */
function streamedBlocks(blocks, values, roll, most = 24) {
  const { more } = liveBlocks(redactor(values), () => values);
  const shown = [];
  for (const [at, text] of blocks) {
    for (let from = 0; from < text.length; ) {
      const to = from + 1 + Math.floor(roll() * most);
      shown.push(...more(at, text.slice(from, to)));
      from = to;
    }
  }
  return shown;
}
/** The same blocks as the whole answer has them, by their place. */
const wholeBlocks = (blocks, values) => {
  const message = coveredAcross({ role: "assistant", content: blocks.map(([, text]) => ({ type: "text", text })) }, () => values);
  return new Map(blocks.map(([at], n) => [at, redactor(values)(message.content[n].text)]));
};

test("an answer's blocks, streamed, say what the whole answer says: a value over any of them is covered, and each block's end comes before the next block, whole", () => {
  const roll = dice("blocks");
  let over = 0;
  for (let round = 0; round < 1500; round++) {
    // Letters of few kinds, so values begin, overlap and fail everywhere; or a random one in prose.
    const plain = round % 3 === 0;
    const values = Array.from({ length: 1 + Math.floor(roll() * 2) }, () => (plain ? random(roll, 20 + Math.floor(roll() * 30)) : random(roll, 8 + Math.floor(roll() * 5), "ab")));
    const value = () => values[Math.floor(roll() * values.length)];
    let text = "";
    for (let part = 0; part < 5; part++) text += roll() < 0.5 ? value() : roll() < 0.5 ? value().slice(0, 1 + Math.floor(roll() * 12)) : prose(roll, 1 + Math.floor(roll() * 30));
    const cuts = Array.from({ length: 1 + Math.floor(roll() * 4) }, () => 1 + Math.floor(roll() * (text.length - 1))).sort((a, b) => a - b);
    const places = [0, ...cuts].map((from, n) => [n * 2, text.slice(from, cuts[n] ?? text.length)]).filter(([, part]) => part);
    const whole = wholeBlocks(places, values);
    const shown = streamedBlocks(places, values, roll);
    assert.deepEqual(shown.map(({ at }) => at), shown.map(({ at }) => at).sort((a, b) => a - b), "in order");
    const joined = (at) => shown.filter((one) => one.at === at).map((one) => one.text).join("");
    const last = shown.at(-1)?.at ?? -1;
    for (const [at] of places) {
      if (at < last) assert.equal(joined(at), whole.get(at), `round ${round}, block ${at}`);
      else assert.ok(whole.get(at).startsWith(joined(at)), `round ${round}, block ${at}, the last shown`);
    }
    if (places.some(([at, part]) => redactor(values)(part) !== whole.get(at))) over++;
  }
  assert.ok(over > 300, `${over} answers with a value over their blocks`);
});

test("blocks that went out whole have no more pieces, and what a value has in the next one is covered all the same", () => {
  const value = random(dice("whole"), 32);
  const { more, whole } = liveBlocks(redactor([value]), () => [value]);
  const words = "some words of an answer ".repeat(20);
  const first = more(0, `${words}${value.slice(0, 16)}`);
  assert.ok(first.length === 1 && words.startsWith(first[0].text));
  whole();
  assert.deepEqual(more(0, words), [], "a piece of a block that is whole");
  const next = more(2, `${value.slice(16)} ${words}`);
  assert.deepEqual(next.map(({ at }) => at), [2]);
  assert.ok(`[redacted] ${words}`.startsWith(next[0].text) && next[0].text.length > 20);
});

test("a long block of one letter before another, with values of that letter, is read once", () => {
  const values = ["a".repeat(64), "a".repeat(20_000), `${"a".repeat(9_000)}b${"a".repeat(8_999)}`];
  const { more } = liveBlocks((text) => text, () => values);
  const began = performance.now();
  for (let at = 0; at < 4; at++) for (let n = 0; n < 200; n++) more(at, "a".repeat(500));
  assert.ok(performance.now() - began < 4_000, `${Math.round(performance.now() - began)} ms`);
});
