// gambling-jury, a bundled decision-workflow package: its agreement band, each vote chosen.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readPackages, TEMPLATES_DIR } from "../dist/templates.js";
import { scratch, serve, withEnv } from "./support.mjs";
import { fauxTable, runOf, standIn } from "./template-decision-support.mjs";

// gambling-jury's agreement band, each juror's vote chosen (fauxTable, keyed on the card descriptor, one row per model):
// four low votes agree it is not gambling, four high ones that it is; votes 0.6 apart, past max_spread 0.35, go to a
// person. With the band widened at apply (max_spread 0.7, yes_at 0.5) the same split is decided gambling.
test("gambling-jury: jurors who agree decide alone, a split jury goes to a person, and the agreement band is the owner's", { timeout: 240_000 }, async (t) => {
  const dir = await scratch(t);
  const votes = (jev, pplx, liquid, clef) => ({ by_model: { jev: { is_gambling: jev }, pplx: { is_gambling: pplx }, liquid: { is_gambling: liquid }, clef: { is_gambling: clef } } });
  const fauxDecider = fauxTable(dir, { TILEWORKS: votes(0.05, 0.1, 0.08, 0.12), FORECASTLY: votes(0.85, 0.9, 0.8, 0.88), GOLDRUSH: votes(0.9, 0.3, 0.6, 0.5) });
  withEnv(t, { TYPESAFE_API_KEY: standIn(), OPENROUTER_API_KEY: standIn(), AGENTRUN_FAUX_SYSTEM_ONE_DELAY_MS: "0" }, ["PARALLEL_API_KEY"]);
  const server = await serve(t, { fauxJev: fauxDecider, fauxOpenrouter: fauxDecider });
  const examples = readPackages(TEMPLATES_DIR).find((p) => p.name === "gambling-jury").workflow.schemas.Input.examples;
  const caseOf = (id) => examples.find((e) => e.case_id === id);
  const applied = await server.api("POST", "/templates/gambling-jury/apply", { parameters: {} });
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
  const decided = async (agentId, id) => {
    const run = await runOf(server, agentId, caseOf(id), dir, id);
    assert.equal(run.status, "completed", `${id}: ${JSON.stringify(run.error)}`);
    return run;
  };
  const decision = ({ result }) => [result.output.decision, result.output.why, result.output.votes.map((v) => [v.juror, v.p])];
  assert.deepEqual(decision(await decided(applied.body.agent_id, "jury-clear")), ["not_gambling", "the jurors agree it is not gambling (mean 0.09)", [["jev", 0.05], ["pplx_decider", 0.1], ["liquid_d1", 0.08], ["cloudflare_clef", 0.12]]]);
  assert.deepEqual(decision(await decided(applied.body.agent_id, "jury-event-contract")).slice(0, 2), ["gambling", "the jurors agree it is gambling (mean 0.86)"]);
  const split = await decided(applied.body.agent_id, "jury-split");
  assert.equal(split.result?.output ?? null, null, "a case sent to a person has no decision");
  assert.deepEqual([split.review?.kind, split.review?.node], ["jury_review", "jury_split"]);
  // The person sees each juror's vote in the review itself, not only on the graph.
  assert.match(split.review.reason, /A person decides case jury-split: the jurors disagree \(spread 0\.60: jev 0\.90, pplx_decider 0\.30, liquid_d1 0\.60, cloudflare_clef 0\.50\)\./);
  const wide = await server.api("POST", "/templates/gambling-jury/apply", { parameters: { max_spread: 0.7, yes_at: 0.5 } });
  assert.equal(wide.status, 201, JSON.stringify(wide.body));
  assert.deepEqual(decision(await decided(wide.body.agent_id, "jury-split")).slice(0, 2), ["gambling", "the jurors agree it is gambling (mean 0.57)"]);
});

// The verdict code on its own, at the template's default band: a juror whose answer carries no probability (a refusal
// escalates at its own node before this; this is any other answer with no noul) sends the case to a person, the reason
// naming every juror's vote and the missing one as none.
test("gambling-jury's verdict: a juror with no probability goes to a person, the reason naming each vote", () => {
  const doc = JSON.parse(readFileSync(join(TEMPLATES_DIR, "gambling-jury", "jury.workflow.json"), "utf8"));
  const code = doc.root.steps[1].code.replace("${parameters.max_spread}", "0.35").replace("${parameters.yes_at}", "0.7").replace("${parameters.no_below}", "0.3");
  const verdict = new Function(`return (${code})`)();
  const noul = (p) => ({ answers: { is_gambling: { type: "noul", noul: p } } });
  const state = { vote_jev$answers: noul(0.2), vote_pplx$answers: noul(0.3), vote_liquid$answers: { answers: { is_gambling: { type: "refusal" } } }, vote_clef$answers: noul(0.25) };
  const out = verdict(state);
  assert.equal(out.action, "human_review");
  assert.equal(out.why, "1 juror(s) gave no probability (jev 0.20, pplx_decider 0.30, liquid_d1 none, cloudflare_clef 0.25)");
  assert.deepEqual(out.votes.map((v) => [v.juror, v.p]), [["jev", 0.2], ["pplx_decider", 0.3], ["liquid_d1", null], ["cloudflare_clef", 0.25]]);
});
