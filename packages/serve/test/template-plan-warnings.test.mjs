// A template apply's plan (POST /templates/{id}/apply {dry_run: true}) warns what the apply itself warns about the
// agent it would save: a package whose per-run cap the host cannot keep (its model has no price here) says so in the plan,
// in the apply's words, before anything is written, not only once the agent is made and a capped run is refused 409.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { scratch, serve, withEnv } from "./support.mjs";

/** A gateway host (nothing listens there: no run here reaches it) whose model the catalog does not list, so it has no
 *  price here, with the server's own key for it (else each run would need its own: run-model-key.ts). Real models: under
 *  --faux no model is ever unpriced. */
const GATEWAY = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9", AGENT_MODEL: "not-a-catalog-model", AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}` };
const CLEARED = ["AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];

/** A package `reader` that reads files on its strong model; `extra`, more lines of its manifest. */
function readerTemplate(root, extra = []) {
  const dir = join(root, "templates", "reader");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "agent.md"), ["---", "name: reader", "version: 1.0.0", "description: Reads what it is asked to.", "model: { tier: strong }", "tools: [read]", ...extra, "---", "Read what you are asked to, then answer.", ""].join("\n"));
  return join(root, "templates");
}

/** The warnings at definition.model: field, reason and words. */
const modelWarnings = (warnings) => warnings.filter((one) => one.field === "definition.model").map((one) => [one.field, one.reason, one.message]);

test("a capped package on a model with no price here: the plan warns at definition.model in the apply's words, and the apply, which still makes the agent, warns the same", { timeout: 60_000 }, async (t) => {
  const dir = await scratch(t);
  withEnv(t, GATEWAY, CLEARED);
  const { api } = await serve(t, { templates: readerTemplate(dir, ["budget: { per_run_usd: 0.5 }"]), runner: false, faux: undefined });
  const planned = await api("POST", "/templates/reader/apply", { dry_run: true });
  assert.equal(planned.status, 200, JSON.stringify(planned.body));
  const applied = await api("POST", "/templates/reader/apply", {});
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
  const said = modelWarnings(applied.body.warnings);
  assert.equal(said.length, 1, JSON.stringify(applied.body.warnings));
  assert.match(said[0][2], /not-a-catalog-model has no price here/);
  assert.deepEqual(modelWarnings(planned.body.plan.warnings), said, "the plan warns what the apply warns");
  assert.deepEqual(planned.body.plan.warnings, applied.body.warnings, "a package with no triggers and no GitHub tools: every warning of the apply's, in its order");
});

test("an uncapped package on the same model: neither the plan nor the apply warns at definition.model (a run with no cap runs on it)", { timeout: 60_000 }, async (t) => {
  const dir = await scratch(t);
  withEnv(t, GATEWAY, CLEARED);
  const { api } = await serve(t, { templates: readerTemplate(dir), runner: false, faux: undefined });
  const planned = await api("POST", "/templates/reader/apply", { dry_run: true });
  assert.equal(planned.status, 200, JSON.stringify(planned.body));
  assert.deepEqual(modelWarnings(planned.body.plan.warnings), []);
  const applied = await api("POST", "/templates/reader/apply", {});
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
  assert.deepEqual(modelWarnings(applied.body.warnings), []);
  assert.deepEqual(planned.body.plan.warnings, applied.body.warnings);
});
