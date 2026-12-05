// kyb-documents, a bundled decision-workflow package: its outcomes, each chosen (helpers: template-decision-support.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { scratch, serve, withEnv } from "./support.mjs";
import { FAUX_DECISIONS, fauxTable, runOf, standIn } from "./template-decision-support.mjs";

// kyb-documents' rule, each outcome chosen: Jev's answers come from a table keyed on the packet's file names (fauxTable);
// Parallel's registry answer is the dwf smoke fake's, active with an exact name (0.91). Clean documents that agree are
// approved; a certificate that looks altered (0.9, at its 0.8 fail line or past it) is rejected; documents that name
// different entities (0.3, under the 0.5 fail line) go to a person, since a mismatch is a question, not a forgery.
test("kyb-documents: a clean, consistent packet is approved, a forged-looking document rejected, and a mismatch between documents sent to a person", { timeout: 240_000 }, async (t) => {
  const dir = await scratch(t);
  const clear = { coi_altered: 0.1, ein_altered: 0.1, bank_altered: 0.1, coi_sealed: 0.9, coi_signed: 0.9, bank_signed: 0.9, same_entity: 0.95, same_state: 0.95, dates_consistent: 0.9 };
  const fauxJev = fauxTable(dir, { "approve-coi.pdf": clear, "reject-coi.pdf": { ...clear, coi_altered: 0.9 }, "review-coi.pdf": { ...clear, same_entity: 0.3 } });
  withEnv(t, { TYPESAFE_API_KEY: standIn(), PARALLEL_API_KEY: standIn(), AGENTRUN_SMOKE_DECISION_MS: "0", AGENTRUN_FAUX_SYSTEM_ONE_DELAY_MS: "0" }, ["OPENROUTER_API_KEY"]);
  const server = await serve(t, { fauxJev, fauxParallel: FAUX_DECISIONS });
  const applied = await server.api("POST", "/templates/kyb-documents/apply", { parameters: {} });
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
  const decided = async (name) => {
    const input = { company: "Example Coatings, Inc.", jurisdiction: "Delaware", documents: ["coi", "ein", "bank"].map((kind) => `inputs/${name}-${kind}.pdf`), as_of: "2026-10-30" };
    const run = await runOf(server, applied.body.agent_id, input, dir, name);
    assert.equal(run.status, "completed", `${name}: ${JSON.stringify(run.error)}`);
    return run;
  };
  const approve = await decided("approve");
  assert.deepEqual([approve.result.output.decision, approve.result.output.reasons], ["approve", []]);
  const reject = await decided("reject");
  assert.deepEqual([reject.result.output.decision, reject.result.output.reasons], ["reject", ["the certificate looks altered (P(yes) 0.90)"]]);
  const review = await decided("review");
  assert.equal(review.result?.output ?? null, null, "a packet sent to a person has no decision");
  assert.deepEqual([review.review?.kind, review.review?.node], ["kyb_review", "send_to_review"]);
  assert.match(review.review.reason, /the documents name different entities \(P\(yes\) 0\.30\)/);
});
