// A runner's held redactor (runner/redact.ts heldRedactor) cuts every text a run writes of the values it holds, and the
// needles it looks for (each value's path spellings, base64 at three alignments, percent forms, folded identifiers) are
// derived once per array of values (redact/secrets.ts derivedOf). Handed a new array per text, it derived them again for
// every text: a run's end, cutting each of its records, held a staging runner's loop for 1.5-3.3 s (runner_stall_profile
// top frames: derivedOf < foldsHeld < inPieces < redactedAnswer < cut). Its values are derived again only when one is added.
import assert from "node:assert/strict";
import { test } from "node:test";
import { derivations } from "../dist/redact/secrets.js";
import { bytesHold, heldRedactor, secretRedactor } from "../dist/runner/redact.js";

// Held values of 24 characters in no secret's shape, made at runtime.
const KEY = ["Zq8V", "bN3x", "LmT6", "pR2w", "Yk9H", "sD4f"].join("");
const OTHER = ["Hc4T", "wP9s", "Ve2J", "kN7q", "Rb5X", "mF3d"].join("");
const LATER = ["Wt5N", "hQ2c", "Jr8M", "vX3e", "Pd6K", "gB7s"].join("");
const TEXTS = 40;

test("a held redactor derives its values' needles once, not once per text it cuts", () => {
  const cut = heldRedactor(secretRedactor([]));
  cut.hold([KEY, OTHER]);
  const before = derivations.count;
  for (let i = 0; i < TEXTS; i++) {
    const out = cut(`row ${i}: the key is ${KEY} and the other ${OTHER}.`);
    assert.ok(!out.includes(KEY) && !out.includes(OTHER), `row ${i} still holds a held value: ${out}`);
  }
  assert.ok(derivations.count - before <= 1, `derived ${derivations.count - before} times for ${TEXTS} texts`);
});

test("holding a value it holds derives nothing again; a new one is derived once and cut from then on", () => {
  const cut = heldRedactor(secretRedactor([]));
  cut.hold([KEY]);
  cut("warm");
  cut(`first ${KEY}`);
  const held = derivations.count;
  cut.hold([KEY]);
  for (let i = 0; i < TEXTS; i++) cut(`again ${i} ${KEY}`);
  assert.ok(derivations.count - held <= 0, `re-holding a held value derived ${derivations.count - held} times`);
  cut.hold([LATER]);
  const added = derivations.count;
  for (let i = 0; i < TEXTS; i++) {
    const out = cut(`later ${i}: ${LATER} beside ${KEY}`);
    assert.ok(!out.includes(LATER) && !out.includes(KEY), `a value held later reads in row ${i}: ${out}`);
  }
  assert.ok(derivations.count - added <= 1, `derived ${derivations.count - added} times after one new value`);
});

test("bytes read in pieces derive the held values once, and a value held later is found in the next piece", () => {
  const cut = heldRedactor(secretRedactor([]));
  // Enough values that their forms are looked for together (match.ts maybeIn), the UTF-16 ones too.
  cut.hold([KEY, OTHER, ...Array.from({ length: 40 }, (_, at) => `${OTHER.slice(4)}${String(at).padStart(4, "0")}`)]);
  const holds = bytesHold(cut);
  // Bytes that are no text, and no run of a held value's.
  const noise = Buffer.from(Array.from({ length: 4_096 }, (_, at) => (at * 151 + (at >> 8)) & 255));
  const piece = (bytes) => Buffer.concat([noise, bytes, noise]).toString("latin1");
  assert.equal(holds(piece(Buffer.alloc(0))), false);
  const before = derivations.count;
  for (let i = 0; i < TEXTS; i++) assert.equal(holds(piece(Buffer.from([i]))), false);
  assert.equal(derivations.count - before, 0, `derived ${derivations.count - before} times for ${TEXTS} pieces`);
  const forms = (value) => ({
    "as written": Buffer.from(value),
    "UTF-16LE": Buffer.from(value, "utf16le"),
    "UTF-16BE": Buffer.from(value, "utf16le").swap16(),
    base64: Buffer.from(Buffer.from(value).toString("base64")),
    "base64 twice": Buffer.from(Buffer.from(Buffer.from(value).toString("base64")).toString("base64")),
    percent: Buffer.from([...value].map((char) => `%${char.charCodeAt(0).toString(16)}`).join("")),
  });
  for (const [form, bytes] of Object.entries(forms(KEY))) assert.equal(holds(piece(bytes)), true, form);
  for (const [form, bytes] of Object.entries(forms(LATER))) assert.equal(holds(piece(bytes)), false, `${form}, not held yet`);
  cut.hold([LATER]);
  for (const [form, bytes] of Object.entries(forms(LATER))) assert.equal(holds(piece(bytes)), true, `${form}, held since`);
});
