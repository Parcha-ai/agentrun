// The held values' check against the check it replaced (fixtures/held-check-before.mjs, compiled from the code before its
// search was made faster): both must answer the same for the same values and text, whether they say yes or no (bytesHold),
// where a value stands (heldSpans, cutSecrets) or what the text is once cut (requestCut, redactSecrets, redactLearned).
// Each value is put in each form the matcher finds, in text, in bytes that are no text, whole and across two pieces of a
// stream, with 1, 1,300 and 5,000 values held, and in seeded random mixes. A failure names its seed: HELD_DIFF_SEED=<seed>
// HELD_DIFF_RUNS=1 reproduces it alone. The values are made up.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as before from "./fixtures/held-check-before.mjs";
import { maybeIn } from "../dist/redact/match.js";
import { cutSecrets, redactLearned, redactSecrets, valueLeft } from "../dist/redact/secrets.js";
import { bytesHold, heldRedactorOf, requestCut } from "../dist/runner/redact.js";
import { heldSpans } from "../dist/secret-rules.js";
import { heldFolderStore, HELD_INLINE_BYTES } from "../dist/workspace/held-files.js";

const RUNS = Number(process.env.HELD_DIFF_RUNS ?? 120);
const FIRST_SEED = Number(process.env.HELD_DIFF_SEED ?? 0x51f3);

/** mulberry32: the same seed, the same values and texts. */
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
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const word = (rng, length, alphabet = ALNUM) => Array.from({ length }, () => alphabet[rng(alphabet.length)]).join("");
const uuid = (rng) => [8, 4, 4, 4, 12].map((length) => word(rng, length, "0123456789abcdef")).join("-");

/** The kinds of value a runner is handed, each made of random characters. */
const KINDS = {
  key: (rng) => word(rng, 24 + rng(24)),
  short: (rng) => word(rng, 8 + rng(4)),
  token: (rng) => `${word(rng, 20)}.${word(rng, 120 + rng(200), `${ALNUM}-_`)}.${word(rng, 43, `${ALNUM}-_`)}`,
  pointer: (rng) => `ctx/${uuid(rng)}`,
  id: (rng) => word(rng, 32, "0123456789abcdef"),
  slashed: (rng) => `${word(rng, 8)}/${word(rng, 8)}+${word(rng, 9)}==`,
  odd: (rng) => `${word(rng, 5)}.*[\\$^${word(rng, 5)}(?|"'{}${word(rng, 5)}%${word(rng, 2)}`,
  emoji: (rng) => `${word(rng, 6)}\u{1f511}é${word(rng, 8)}漢`,
  lines: (rng) => ["-----BEGIN MADE UP-----", ...Array.from({ length: 4 }, () => word(rng, 64)), "-----END MADE UP-----"].join("\n"),
  json: (rng) => JSON.stringify({ type: "made_up", key_id: word(rng, 20), nested: { secret: `${word(rng, 12)}\n${word(rng, 24)}` } }),
  spaced: (rng) => `${word(rng, 9)} ${word(rng, 9)} ${word(rng, 9)}`,
};
const kinds = Object.values(KINDS);

/** `count` values: every kind in turn, then some that hold, start or overlap another. */
function valuesOf(rng, count) {
  const out = Array.from({ length: count }, (_, at) => kinds[at % kinds.length](rng));
  if (count >= 6) {
    const last = out.length - 1;
    out[last] = `${out[0]}${word(rng, 8)}`;
    out[last - 1] = out[0].slice(4);
    out[last - 2] = `${out[0].slice(-12)}${word(rng, 12)}`;
  }
  return out;
}

const percent = (value, upper = false) => [...Buffer.from(value)].map((byte) => `%${byte.toString(16).padStart(2, "0")}`).map((one) => (upper ? one.toUpperCase() : one)).join("");
const base64 = (value, kind, offset = 0) => Buffer.concat([Buffer.alloc(offset, 120), Buffer.from(value)]).toString(kind);
const pathOf = (value) => value.replace("/", "//./");
const middle = (value) => Math.floor(value.length / 2);

/** Each form a held value may stand in: as bytes. */
const FORMS = {
  "as written": (v) => v,
  "JSON-escaped": (v) => JSON.stringify(v),
  "JSON-escaped twice": (v) => JSON.stringify(JSON.stringify(v)),
  hex: (v) => Buffer.from(v).toString("hex"),
  "hex, upper case": (v) => Buffer.from(v).toString("hex").toUpperCase(),
  "hex, mixed case": (v) => [...Buffer.from(v).toString("hex")].map((c, at) => (at % 3 ? c : c.toUpperCase())).join(""),
  base64: (v) => base64(v, "base64"),
  "base64, one off": (v) => base64(v, "base64", 1),
  "base64, two off": (v) => base64(v, "base64", 2),
  base64url: (v) => base64(v, "base64url"),
  "base64url, one off": (v) => base64(v, "base64url", 1),
  "base64url, two off": (v) => base64(v, "base64url", 2),
  "base64 twice": (v) => base64(base64(v, "base64"), "base64"),
  "base64 on lines": (v) => base64(v, "base64").replace(/.{20}/g, "$&\n"),
  "percent, lower case": (v) => percent(v),
  "percent, upper case": (v) => percent(v, true),
  "percent, as a URL": (v) => encodeURIComponent(v),
  "percent twice": (v) => percent(percent(v)),
  "percent in part": (v) => `${percent(v.slice(0, 1))}${v.slice(1)}`,
  "separators dropped": (v) => v.replace(/[-_:.]/g, ""),
  "separators moved": (v) => v.replace(/[-_:.]/g, "").replace(/.{5}/g, "$&-"),
  "upper case": (v) => v.toUpperCase(),
  "a path, // and /./": pathOf,
  "a path, ..": (v) => v.replace("/", "/x/../"),
  "split by a space": (v) => `${v.slice(0, middle(v))} ${v.slice(middle(v))}`,
  "split by a line break": (v) => `${v.slice(0, middle(v))}\r\n   ${v.slice(middle(v))}`,
  "split twice": (v) => `${v.slice(0, 3)} ${v.slice(3, middle(v))}\n${v.slice(middle(v))}`,
  "full width": (v) => v.replace(/[!-~]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0)),
  "one line of it": (v) => v.split("\n")[1] ?? v.slice(1),
  "a string inside it": (v) => {
    try {
      return JSON.parse(v).nested.secret;
    } catch {
      return v.slice(0, -1);
    }
  },
  "UTF-16LE": (v) => Buffer.from(v, "utf16le"),
  "UTF-16BE": (v) => Buffer.from(v, "utf16le").swap16(),
  "its first half": (v) => v.slice(0, middle(v)),
};
const forms = Object.entries(FORMS);

const FILLER = "the run reads its files, 100% of them, and writes a report at /tmp/out.txt ";
/** Where a form is put: text, bytes that are no text, and bytes that are nearly UTF-8. */
const PLACES = {
  text: (rng, bytes) => Buffer.concat([Buffer.from(FILLER), bytes, Buffer.from(` ${FILLER}`)]),
  glued: (rng, bytes) => Buffer.concat([Buffer.from(word(rng, 7)), bytes, Buffer.from(word(rng, 7))]),
  binary: (rng, bytes) => Buffer.concat([noise(rng, 300), bytes, noise(rng, 300)]),
  "not UTF-8": (rng, bytes) => Buffer.concat([Buffer.from(FILLER), Buffer.from([0xc3, 0x28, 0xff]), bytes, Buffer.from([0xe2, 0x82]), Buffer.from(FILLER)]),
};
const places = Object.entries(PLACES);
const noise = (rng, length) => Buffer.from(Array.from({ length }, () => rng(256)));

/** What `cut` makes of `text`: the text, or that it was refused. */
const cutOr = (cut, text) => {
  try {
    return cut(text);
  } catch (error) {
    return `refused: ${error.name}`;
  }
};
/** Both checks over `values`, and an assertion that each answer of one is the other's. */
function pairOf(values) {
  const list = () => values;
  const redactor = Object.assign((text) => text, { heldValues: list });
  const now = { bytes: bytesHold(redactor), cut: requestCut(redactor, { keep: false, left: "throw" }) };
  const old = { bytes: before.bytesHold(redactor), cut: before.requestCut(redactor, { keep: false, left: "throw" }) };
  return (bytes, name, all = true) => {
    const latin1 = bytes.toString("latin1");
    const held = old.bytes(latin1);
    assert.equal(now.bytes(latin1), held, `${name}: bytesHold`);
    if (!all) return held;
    const text = bytes.toString("utf8");
    assert.deepEqual(heldSpans(text, values), before.heldSpans(text, values), `${name}: heldSpans`);
    assert.equal(cutOr(now.cut, text), cutOr(old.cut, text), `${name}: requestCut`);
    assert.deepEqual(cutSecrets(text, values), before.cutSecrets(text, values), `${name}: cutSecrets`);
    assert.equal(redactSecrets(text, values), before.redactSecrets(text, values), `${name}: redactSecrets`);
    assert.equal(redactLearned(text, values), before.redactLearned(text, values), `${name}: redactLearned`);
    assert.equal(valueLeft(text, values, []), before.valueLeft(text, values, []), `${name}: valueLeft`);
    return held;
  };
}

test("each kind of value alone, in each form, in text and in bytes, is answered as before", () => {
  const rng = rngOf(1);
  let held = 0;
  let not = 0;
  for (const [kind, make] of Object.entries(KINDS)) {
    const value = make(rng);
    const same = pairOf([value]);
    for (const [at, [form, of]] of forms.entries()) {
      // In text and in bytes each, glued and not in turn.
      for (const [place, put] of places.filter((_, place) => place % 2 === at % 2)) {
        if (same(put(rng, Buffer.from(of(value))), `${kind}, ${form}, ${place}`)) held++;
        else not++;
      }
    }
  }
  assert.ok(held > 250 && not > 50, `${held} held, ${not} not`);
});

for (const count of [1_300, 5_000]) {
  test(`each form among ${count} held values is answered as before`, () => {
    const rng = rngOf(count);
    const values = valuesOf(rng, count);
    const same = pairOf(values);
    let held = 0;
    for (const [at, [form, of]] of forms.entries()) {
      if (count === 5_000 && at % 3 !== 0) continue;
      // A value from anywhere in the list, of a kind that changes with the form.
      const value = values[(at * 397) % count];
      const [place, put] = places[at % places.length];
      if (same(put(rng, Buffer.from(of(value))), `${count} values, ${form}, ${place}`, count < 5_000)) held++;
    }
    assert.ok(held > 5, `${held} held`);
    assert.equal(same(Buffer.concat([Buffer.from(FILLER.repeat(20)), noise(rng, 2_000)]), `${count} values, none in it`), false);
  });
}

test("random values, some of them within or across others, in random mixes are answered as before", () => {
  let held = 0;
  for (let run = 0; run < RUNS; run++) {
    const seed = FIRST_SEED + run;
    const rng = rngOf(seed);
    const values = valuesOf(rng, 1 + rng(30));
    const parts = Array.from({ length: 1 + rng(5) }, () => {
      const [, of] = forms[rng(forms.length)];
      const [, put] = places[rng(places.length)];
      return put(rng, Buffer.from(of(values[rng(values.length)])));
    });
    if (pairOf(values)(Buffer.concat(parts), `seed ${seed}`)) held++;
  }
  if (RUNS >= 100) assert.ok(held > RUNS / 3, `${held} of ${RUNS} held one`);
});

test("a stream's file with a value across two pieces is refused as before, wherever the value is cut", async () => {
  const rng = rngOf(5);
  const values = valuesOf(rng, 60);
  const redact = heldRedactorOf(values, []);
  const old = before.bytesHold(redact);
  const landed = [];
  const store = heldFolderStore({ putStream: async (path, _size, chunks) => {
    for await (const _ of chunks);
    landed.push(path);
    return { ok: true, value: undefined };
  } }, redact);
  // One piece past the bytes checked in place and one under, so both ways are taken.
  const pieces = [noise(rng, HELD_INLINE_BYTES + 100), noise(rng, 900)];
  for (const [form, of] of [["as written", FORMS["as written"]], ["base64", FORMS.base64], ["UTF-16LE", FORMS["UTF-16LE"]], ["percent, upper case", FORMS["percent, upper case"]]]) {
    for (const value of [values[0], values[2], values[7]]) {
      const bytes = Buffer.from(of(value));
      for (const at of [1, middle(bytes), bytes.length - 1]) {
        const split = [Buffer.concat([pieces[0], bytes.subarray(0, at)]), Buffer.concat([bytes.subarray(at), pieces[1]])];
        const got = await store.putStream("out.bin", split[0].length + split[1].length, (async function* () { yield* split; })());
        assert.equal(got.ok, false, `${form}, cut at ${at}`);
        assert.equal(old(Buffer.concat(split).toString("latin1")), true, `${form}, cut at ${at}, before`);
      }
    }
  }
  assert.deepEqual(landed, []);
  assert.equal((await store.putStream("clean.bin", 1, (async function* () { yield* pieces; })())).ok, true);
  assert.deepEqual(landed, ["clean.bin"]);
});

test("a value added to the same list, or put in another's place, is found in the next bytes", () => {
  const rng = rngOf(6);
  const values = valuesOf(rng, 40);
  const holds = bytesHold(Object.assign((text) => text, { heldValues: () => values }));
  const [added, swapped] = [word(rng, 30), word(rng, 30)];
  const piece = (value) => Buffer.concat([noise(rng, 500), Buffer.from(value), noise(rng, 500)]).toString("latin1");
  const gone = values[11];
  assert.deepEqual([added, swapped, gone].map((value) => holds(piece(value))), [false, false, true]);
  values.push(added);
  assert.equal(holds(piece(added)), true);
  values[11] = swapped;
  assert.deepEqual([added, swapped, gone].map((value) => holds(piece(value))), [true, true, false]);
});

test("when the needles cannot be made ready to look for together, each is still looked for", () => {
  const rng = rngOf(8);
  const needles = Array.from({ length: 200 }, () => word(rng, 30));
  // Its tables read a set by its entries; one that cannot be read that way stands for tables no memory is left for.
  Object.defineProperty(needles, "entries", { value: () => { throw new RangeError("Array buffer allocation failed"); } });
  const text = `${FILLER}${needles[150]}${FILLER}`;
  for (let i = 0; i < 2; i++) assert.deepEqual(maybeIn(text, needles).filter((needle) => text.includes(needle)), [needles[150]]);
});

test("values that cannot be made ready fail each text's check, never pass the next one", () => {
  // Read, it throws: it stands for a list the runner has no memory left to prepare.
  const values = [word(rngOf(9), 30), { get length() { throw new RangeError("Array buffer allocation failed"); } }];
  const redactor = Object.assign((text) => text, { heldValues: () => values });
  const [holds, cut] = [bytesHold(redactor), requestCut(redactor, { left: "throw" })];
  for (let i = 0; i < 2; i++) {
    assert.throws(() => holds(`${FILLER}${values[0]}`));
    assert.throws(() => cut(`${FILLER}${values[0]}`));
  }
});
