// A held value the redactor finds in every spelling it knows (learn/secrets.ts redactSecrets: as written, JSON-escaped,
// base64, hex, percent-encoded) is found whole only when all of it is read. The readers that read a head of a long text
// (key-refusal.ts redacted, redactedLive) read room for the value's widest spelling past what they show. Percent-encoded,
// a character outside ASCII is three UTF-8 bytes, each written %XX: nine characters for one of the value's. A long held
// value in CJK script written that way ran past a room sized for six, so its start was shown.
import assert from "node:assert/strict";
import { test } from "node:test";
import { queue, stores } from "./runner-support.mjs";

const { redacted, redactedLive, redactedAnswer } = await import("../dist/key-refusal.js");

/** `n` CJK characters, each three UTF-8 bytes, so nine characters percent-encoded. */
const cjk = (n) => Array.from({ length: n }, (_, i) => String.fromCharCode(0x4e00 + ((i * 7919) % 20000))).join("");
const value = cjk(1000);
const encoded = encodeURIComponent(value);
/** Six of the value's characters as encoded: a run of them shown is a part of the value shown. */
const part = encoded.slice(0, 54);

test("a held value written percent-encoded, nine characters for each of its own, is found whole before a head of the text is shown", () => {
  assert.equal(encoded.length, 9 * value.length);
  assert.equal(redacted(`${encoded} and the rest`, [value]).includes(part), false, "redacted: no part of it");
  assert.equal(redactedLive(`${encoded}${" more".repeat(3000)}`, [value]).includes(part), false, "redactedLive: no part of it");
  assert.equal(redactedAnswer(`${encoded} and the rest`, [value]).includes(part), false, "redactedAnswer: no part of it");
});

test("a failed run's served error that quotes a held value percent-encoded shows no part of it", async () => {
  const { viewOverStore } = await import("../dist/store-view.js");
  const { server } = await stores({ runners: 0 });
  await queue(server, "run-encoded");
  const claim = await server.claim("run-encoded", "runner-a", { leaseMs: 60_000 });
  await server.runs.update(claim, { state: "failed", summary: `the request to ${encoded} failed` });
  const view = await viewOverStore(server, "run-encoded", { origin: "https://run.test", serverSecrets: () => [value] });
  assert.equal(view.error.code, "run_failed");
  assert.equal(JSON.stringify(view.error).includes(part), false, JSON.stringify(view.error).slice(0, 200));
});

test("the room read past a shown head is the widest any spelling the redactor finds takes of one character of a held value", async () => {
  const { WIDEST_FORM_PER_CHARACTER, widestForm } = await import("../dist/held-form.js");
  // Per UTF-16 code unit of the value: ASCII, two UTF-8 bytes, three (CJK), and a pair of surrogates (four bytes). JSON
  // writes each unit as \uXXXX at most.
  const spellings = {
    percent: (c) => encodeURIComponent(c).length,
    json: (c) => 6 * c.length,
    hex: (c) => 2 * Buffer.byteLength(c),
    base64: (c) => Math.ceil((4 * Buffer.byteLength(c)) / 3),
  };
  let widest = 0;
  for (const c of ["a", "é", "漢", "😀"]) for (const width of Object.values(spellings)) widest = Math.max(widest, width(c) / c.length);
  assert.equal(WIDEST_FORM_PER_CHARACTER, widest);
  assert.equal(widestForm(["ab", value]), WIDEST_FORM_PER_CHARACTER * value.length + 16);
  assert.equal(widestForm([]), 16);
});
