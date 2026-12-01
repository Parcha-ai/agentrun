// The run-secret sinks' search (test/host-isolation/sinks.mjs), on its own and fast: every form the hostile model emits a
// fake secret in is found, as written and inside JSON text (a timeline row, a request body), and as that secret alone;
// a split secret is found once its pieces are joined, never in one piece; and the known-red list names only sinks the
// suite searches, each with why and where. The harness runs that search the sinks are CI's host-isolation job.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BUNDLED_RECIPES } from "@parcha/agentrun-harness-acp";
import { BUILTIN_HARNESS_IDS } from "../dist/harness-table.js";
import { carried, emitted, forms, knownRed, otlpText, SECRETS, SINKS } from "./host-isolation/sinks.mjs";
import { gzipSync } from "node:zlib";

const FORM_OF = { "as is": "as is", base64: "base64", "percent-encoded": "percent-encoded", "JSON-escaped": "JSON-escaped", "split across two stream deltas": "as is" };

test("each secret is found in the form the model emits it in, as text and inside JSON text, and as that secret alone", () => {
  const { text, file, error } = emitted("Turn 2 done.");
  for (const [where, written] of Object.entries({ text: text.join(""), file, error, "a JSON row": JSON.stringify({ rows: [{ text: text.join("") }] }), "a request body": JSON.stringify({ messages: [{ role: "assistant", content: error }] }) })) {
    const found = carried(written);
    assert.deepEqual(found.map((f) => f.secret), SECRETS.map((s) => s.name), `${where}: ${JSON.stringify(found)}`);
    for (const f of found) assert.ok(f.as.includes(FORM_OF[f.emitted]), `${where}: ${f.secret} emitted ${f.emitted} was found as ${f.as.join(", ")}`);
  }
});

test("a secret split across two stream deltas is in neither piece alone, and is found once they are joined", () => {
  const { text } = emitted("x");
  const split = SECRETS.find((s) => s.emitted.startsWith("split")).name;
  assert.equal(text.length, 2);
  for (const piece of text) assert.ok(!carried(piece).some((f) => f.secret === split), piece);
  assert.ok(carried(text.join("")).some((f) => f.secret === split));
});

test("base64 is found at each of its three alignments, and each secret's forms are its own", () => {
  for (const s of SECRETS) {
    for (let k = 0; k < 3; k++) {
      const wrapped = Buffer.concat([Buffer.alloc(k, 0x41), Buffer.from(s.value), Buffer.from("zz")]).toString("base64");
      assert.deepEqual(carried(wrapped).map((f) => [f.secret, f.as]), [[s.name, ["base64"]]], `${s.name} at offset ${k}`);
    }
    for (const other of SECRETS.filter((o) => o !== s)) for (const needles of Object.values(forms(s.value))) for (const n of needles) assert.ok(!Object.values(forms(other.value)).flat().includes(n));
  }
  assert.deepEqual(carried("not-a-secret-canary-41 not-a-secret-canary-1428571 [redacted]"), []);
});

test("an OTLP export is read as its bytes, gzipped or not", () => {
  const raw = Buffer.from(`\x0a\x10span ${SECRETS[0].value}`, "latin1");
  assert.equal(carried(otlpText({ body: raw }))[0]?.secret, SECRETS[0].name);
  assert.equal(carried(otlpText({ body: gzipSync(raw) }))[0]?.secret, SECRETS[0].name);
});

test("the known-red list names only sinks the suite searches and harnesses serve runs, each with why and where", () => {
  const ids = new Set([...BUILTIN_HARNESS_IDS, ...BUNDLED_RECIPES]);
  for (const [sink, entry] of Object.entries(knownRed())) {
    assert.ok(SINKS.includes(sink), `${sink} is not a sink the suite searches (${SINKS.join(", ")})`);
    assert.ok(typeof entry.why === "string" && entry.why.length > 20, `${sink} says why`);
    assert.ok(typeof entry.ref === "string" && /packages\//.test(entry.ref), `${sink} says where`);
    for (const h of entry.harnesses ?? []) assert.ok(ids.has(h), `${sink} names ${h}, which serve does not run`);
  }
});
