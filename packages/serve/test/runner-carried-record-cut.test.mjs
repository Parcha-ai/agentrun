// A run's native journals cut what the run carries before they name a record (redact.ts carriedRecordCut), and the
// runner cuts every commit of the run's journal again as it writes it (runner.ts carriedOut). The second cut must find
// nothing in text the first one cut, wherever the journal splits it into pieces: else the pieces no longer join to the
// name. A run's own process learns which of its keys the run carries by their names alone (carriedNamesOf, carryNamed).
// Keys are made at run time, never real.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

const { CARRIED_NAMES_ENV, carriedNamesOf, carriedRecordCut, carryNamed, cutDeep, heldRedactor, PERCENT_CAP, secretRedactor } = await import("../dist/runner/redact.js");

const madeKey = () => ["not-a-secret", "carried", randomBytes(6).toString("hex")].join("-");
const rows = (n) => JSON.stringify(Array.from({ length: n }, (_, i) => ({ id: i, url: `https://example.com/item/${i}`, title: `item-${i}` })));

test("the runner's cut of a run's journal finds nothing in a record its native journal already cut, at any piece boundary", () => {
  const key = madeKey();
  const redact = heldRedactor(secretRedactor([]));
  redact.carry("run-1", [key]);
  const first = carriedRecordCut(redact, "run-1");
  const runner = redact.carried("run-1");
  const records = {
    "compact JSON, no key": { type: "function_call_output", output: rows(600) },
    "a tool error echoing its URL with the key": { type: "function_call_output", output: `${rows(400)} GET https://api.example.com/search?q=x&key=${key} 403` },
    "the key as base64 and JSON-escaped": { output: JSON.stringify({ k: key, b: Buffer.from(key).toString("base64") }) + rows(300) },
    "the key as a JSON name": { [key]: rows(300) },
    "encrypted_content": { type: "reasoning", encrypted_content: randomBytes(30_000).toString("base64") },
    "past the read bound": { output: `${"%41".repeat(PERCENT_CAP + 1)}` },
  };
  for (const [what, data] of Object.entries(records)) {
    const text = JSON.stringify(first(data));
    assert.ok(!text.includes(key), `${what}: the first cut leaves no key`);
    for (const size of [997, 4096, 32_768, 2_000_000]) {
      const pieces = Array.from({ length: Math.ceil(text.length / size) }, (_, i) => ({ kind: "kernel.blob", data: { hash: "h", piece: i, text: text.slice(i * size, (i + 1) * size) } }));
      assert.deepEqual(cutDeep(pieces, runner, true), pieces, `${what}: pieces of ${size} characters stay as they are`);
    }
  }
});

test("a run that carries nothing has its records written as they come", () => {
  const redact = heldRedactor(secretRedactor([]));
  const data = { output: `${rows(600)} ghp_${"A1b2C3d4".repeat(5)}` };
  assert.equal(carriedRecordCut(redact, "run-1")(data), data);
});

test("a run's own process carries the values of the names its runner lists, and only those", () => {
  const key = madeKey();
  const other = madeKey();
  const redact = heldRedactor(secretRedactor([]));
  redact.carry("run-1", [key]);
  const handed = [["EXA_API_KEY", key], ["OPENAI_API_KEY", other]];
  const names = carriedNamesOf(redact, "run-1", handed);
  assert.deepEqual(names, ["EXA_API_KEY"]);
  assert.deepEqual(carriedNamesOf(redact, "run-2", handed), [], "another run carries none of them");

  const env = { EXA_API_KEY: key, OPENAI_API_KEY: other, [CARRIED_NAMES_ENV]: [...names, "NOT_HANDED"].join(",") };
  const child = heldRedactor(secretRedactor([key, other]));
  carryNamed(child, "run-1", env);
  assert.equal(env[CARRIED_NAMES_ENV], undefined, "the variable is taken off the environment");
  const cut = child.carried("run-1");
  assert.equal(cut(`q=${key}&other=${other}`), `q=[redacted]&other=${other}`, "only the carried value is cut from the run's journal");

  const none = heldRedactor(secretRedactor([]));
  carryNamed(none, "run-1", { EXA_API_KEY: key });
  assert.equal(none.carried("run-1"), undefined, "no names, nothing carried");
});
