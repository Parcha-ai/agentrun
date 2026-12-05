// document-review-batch, a bundled decision-workflow package: a batch, each outcome chosen.
import assert from "node:assert/strict";
import { test } from "node:test";
import { scratch, serve, withEnv } from "./support.mjs";
import { fauxTable, runOf, standIn } from "./template-decision-support.mjs";

// document-review-batch's rule over a batch, each document's outcome chosen (fauxTable, keyed on its file name): clear
// checks are valid, a page that looks altered (0.9) invalid, an unsure issuer mark (0.5) accepted on a 0.9-confidence
// second look or held for review at 0.6, under the 0.75 gate; a file no PDF reader opens is listed unreadable and the
// batch goes on. The code-built report has a row for each.
test("document-review-batch: each document is valid, invalid, accepted on a second look or held for review, an unreadable one is listed, and the tally and report say so", { timeout: 240_000 }, async (t) => {
  const dir = await scratch(t);
  const clear = { doc_type: { choice: "certificate_of_incorporation", confidence: 0.95 }, looks_altered: 0.1, issuer_marks: 0.9, signed: 0.9, name_consistent: 0.9, date_not_future: 0.9 };
  const fauxJev = fauxTable(dir, {
    "batch-clean.pdf": clear,
    "batch-forged.pdf": { ...clear, looks_altered: 0.9 },
    "batch-cleared.pdf": { ...clear, issuer_marks: 0.5, branch: { choice: "valid", confidence: 0.9 } },
    "batch-held.pdf": { ...clear, issuer_marks: 0.5, branch: { choice: "valid", confidence: 0.6 } },
  });
  withEnv(t, { TYPESAFE_API_KEY: standIn(), AGENTRUN_FAUX_SYSTEM_ONE_DELAY_MS: "0" }, ["PARALLEL_API_KEY", "OPENROUTER_API_KEY"]);
  const server = await serve(t, { fauxJev });
  const applied = await server.api("POST", "/templates/document-review-batch/apply", { parameters: {} });
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
  const names = ["batch-clean.pdf", "batch-forged.pdf", "batch-cleared.pdf", "batch-held.pdf", "batch-broken.pdf"];
  const run = await runOf(server, applied.body.agent_id, { documents: names.map((name) => `inputs/${name}`), as_of: "2026-10-30" }, dir, "batch", { broken: ["batch-broken.pdf"] });
  assert.equal(run.status, "completed", JSON.stringify(run.error));
  const out = run.result.output;
  assert.deepEqual(out.tally, { total: 5, valid: 2, invalid: 1, review: 1, unreadable: 1 });
  assert.deepEqual(out.reviews.filter(Boolean).map((r) => [r.document, r.verdict, r.decided_by]), [
    ["inputs/batch-clean.pdf", "valid", "thresholds"],
    ["inputs/batch-forged.pdf", "invalid", "thresholds"],
    ["inputs/batch-cleared.pdf", "valid", "second_look"],
    ["inputs/batch-held.pdf", "review", "second_look"],
  ]);
  assert.deepEqual(out.reviews.find((r) => r?.verdict === "invalid").reasons, ["looks altered (looks_altered 0.90)"]);
  assert.deepEqual(out.unreadable.map((f) => f.item_index), [4]);
  assert.match(out.report_template, /\| - \| inputs\/batch-broken\.pdf \| - \| UNREADABLE \|/);
  assert.match(out.report_template, /Valid 2, invalid 1, sent to review 1, unreadable 1\./);
});
