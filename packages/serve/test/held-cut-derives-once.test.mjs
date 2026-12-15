// A runner's held redactor (runner/redact.ts heldRedactor) cuts every text a run writes of the values it holds, and the
// needles it looks for (each value's path spellings, base64 at three alignments, percent forms, folded identifiers) are
// derived once per array of values (redact/secrets.ts derivedOf). Handed a new array per text, it derived them again for
// every text: a run's end, cutting each of its records, held a staging runner's loop for 1.5-3.3 s (runner_stall_profile
// top frames: derivedOf < foldsHeld < inPieces < redactedAnswer < cut). Its values are derived again only when one is added.
import assert from "node:assert/strict";
import { test } from "node:test";
import { derivations } from "../dist/redact/secrets.js";
import { heldRedactor, secretRedactor } from "../dist/runner/redact.js";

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
