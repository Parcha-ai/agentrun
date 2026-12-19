// certificate-check, a bundled decision-workflow package: its outcomes, each chosen (template-decision-support.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { scratch, serve, withEnv } from "./support.mjs";
import { fauxTable, runOf, standIn } from "./template-decision-support.mjs";

// certificate-check's rules, each outcome chosen: Jev's answers come from a table keyed on the file name its state holds
// (fauxTable).
// Every check clear is valid by the thresholds; one clear failure is invalid with its reason; an unsure seal (0.5, between
// its fail line 0.25 and pass line 0.7) takes the second look, which accepts at 0.9 confidence and, at 0.6, under the 0.75
// gate, sends the page to a person.
test("certificate-check: clear pages pass or fail on the thresholds, and an unsure one is accepted on a confident second look or goes to a person", { timeout: 240_000 }, async (t) => {
  const dir = await scratch(t);
  const clear = { is_certificate: 0.95, looks_altered: 0.1, seal_present: 0.9, signature_present: 0.9, name_consistent: 0.9, date_not_future: 0.9 };
  const boundary = { ...clear, is_certificate: 0.6, name_consistent: 0.65 };
  const second = { choice: "valid", confidence: 0.9 };
  const fauxJev = fauxTable(dir, {
    "cert-pass.pdf": clear,
    "cert-boundary.pdf": { ...boundary, branch: second },
    "cert-type-unclear.pdf": { ...boundary, is_certificate: 0.59, branch: second },
    "cert-name-unclear.pdf": { ...boundary, name_consistent: 0.64, branch: second },
    "cert-fail.pdf": { ...boundary, signature_present: 0.1 },
    "cert-second-look.pdf": { ...clear, seal_present: 0.5, branch: second },
    "cert-review.pdf": { ...clear, seal_present: 0.5, branch: { choice: "valid", confidence: 0.6 } },
  });
  withEnv(t, { TYPESAFE_API_KEY: standIn(), AGENTRUN_FAUX_SYSTEM_ONE_DELAY_MS: "0" }, ["PARALLEL_API_KEY", "OPENROUTER_API_KEY"]);
  const server = await serve(t, { fauxJev });
  const applied = await server.api("POST", "/templates/certificate-check/apply", { parameters: {} });
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
  const decided = async (file) => {
    const run = await runOf(server, applied.body.agent_id, { documents: [`inputs/${file}`], as_of: "2026-10-30" }, dir, file);
    assert.equal(run.status, "completed", `${file}: ${JSON.stringify(run.error)}`);
    return run;
  };
  const verdict = ({ result }) => [result.output.verdict, result.output.decided_by, result.output.reasons];
  assert.deepEqual(verdict(await decided("cert-pass.pdf")), ["valid", "thresholds", []]);
  assert.deepEqual(verdict(await decided("cert-boundary.pdf")), ["valid", "thresholds", []]);
  assert.deepEqual(verdict(await decided("cert-type-unclear.pdf")), ["valid", "second_look", []]);
  assert.deepEqual(verdict(await decided("cert-name-unclear.pdf")), ["valid", "second_look", []]);
  assert.deepEqual(verdict(await decided("cert-fail.pdf")), ["invalid", "thresholds", ["a signature is missing (signature_present 0.10)"]]);
  assert.deepEqual(verdict(await decided("cert-second-look.pdf")), ["valid", "second_look", []]);
  const review = await decided("cert-review.pdf");
  assert.equal(review.result?.output ?? null, null, "a page sent to a person has no verdict");
  assert.deepEqual([review.review?.kind, review.review?.node], ["document_review", "send_to_review"]);
  assert.match(review.review.reason, /cert-review\.pdf: the first pass was unsure \(seal_present is unclear \(P\(yes\) 0\.50\)\)/);
});
