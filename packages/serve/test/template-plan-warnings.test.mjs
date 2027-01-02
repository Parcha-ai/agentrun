// A template apply's plan (POST /templates/{id}/apply {dry_run: true}) warns what the apply itself warns about the
// agent it would save: a package whose per-run cap the host cannot keep (its model has no price here) says so in the plan,
// in the apply's words, before anything is written, not only once the agent is made and a capped run is refused 409.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readPackages } from "../dist/templates.js";
import { grantedTools } from "../dist/tools.js";
import { workflowIssues } from "../dist/workflow-run.js";
import { standIn } from "./template-decision-support.mjs";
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

/** A workflow package `reader-flow` that names no tools, whose one call node fetches a page; `version`, its manifest's. */
function readerFlowTemplate(root, version = "0.1.0") {
  const dir = join(root, "templates", "reader-flow");
  mkdirSync(dir, { recursive: true });
  const flow = {
    v: 2, name: "read-site",
    schemas: {
      In: { type: "object", required: ["website"], properties: { website: { type: "string" } } },
      Page: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } },
    },
    input: { schemaId: "In" },
    output: { schemaId: "Page", path: "home" },
    root: { node: "chain", steps: [{ node: "call", label: "Read the home page", via: "${parameters.transport}", tool: "web_fetch", args: { url: "{website}" }, out: "Page", as: "home", deadline_s: 60 }] },
  };
  writeFileSync(join(dir, "reader-flow.workflow.json"), JSON.stringify(flow, null, 2));
  writeFileSync(join(dir, "agent.md"), ["---", "name: reader-flow", `version: ${version}`, "description: Reads a site's home page.", "workflow: reader-flow.workflow.json",
    "parameters:", "  transport: { type: string, required: false, default: tool, description: Call transport. }", "---", ""].join("\n"));
  return join(root, "templates");
}

async function checkListed(definition, name) {
  const { issues, warnings } = await workflowIssues(definition.workflow, definition.tools);
  assert.deepEqual(issues, [], name);
  assert.deepEqual(warnings.filter((warning) => warning.includes("TOOL_NOT_LISTED")), [], name);
}

test("a workflow template lists its call tool on create and update, and a repeat apply is unchanged", { timeout: 60_000 }, async (t) => {
  const dir = await scratch(t);
  const { api } = await serve(t, { templates: readerFlowTemplate(dir), runner: false });
  const planned = await api("POST", "/templates/reader-flow/apply", { dry_run: true });
  assert.equal(planned.status, 200, JSON.stringify(planned.body));
  const made = await api("POST", "/templates/reader-flow/apply", {});
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(planned.body.plan.warnings, made.body.warnings, "the create");
  const read = async () => (await api("GET", `/agents/${made.body.agent_id}`)).body.definition;
  const definition = await read();
  assert.deepEqual(definition.tools, ["web_fetch"]);
  await checkListed(definition, "reader-flow");
  const again = await api("POST", "/templates/reader-flow/apply", { agent_id: made.body.agent_id });
  assert.equal(again.body.agent_change, "unchanged", JSON.stringify(again.body));
  readerFlowTemplate(dir, "0.2.0");
  const update = await api("POST", "/templates/reader-flow/apply", { agent_id: made.body.agent_id, dry_run: true });
  assert.equal(update.status, 200, JSON.stringify(update.body));
  assert.equal(update.body.plan.action, "revise");
  const updated = await api("POST", "/templates/reader-flow/apply", { agent_id: made.body.agent_id });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.ok(!updated.body.warnings.some((one) => one.code === "TOOL_NOT_LISTED"), JSON.stringify(updated.body.warnings));
  assert.deepEqual((await read()).tools, ["web_fetch"]);
  assert.deepEqual(update.body.plan.warnings, updated.body.warnings, "the update");
});

test("each bundled workflow agent lists the tools its calls use", async (t) => {
  withEnv(t, { TYPESAFE_API_KEY: standIn(), OPENROUTER_API_KEY: standIn() });
  const { api } = await serve(t, { runner: false });
  const packages = readPackages().filter((pkg) => pkg.workflow);
  assert.ok(packages.length);
  for (const pkg of packages) {
    const made = await api("POST", `/templates/${pkg.id}/apply`, {});
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const { definition } = (await api("GET", `/agents/${made.body.agent_id}`)).body;
    await checkListed(definition, pkg.name);
  }
});

test("a workflow template grants its run exactly the tools its workflow grants", async (t) => {
  const { api } = await serve(t, { templates: readerFlowTemplate(await scratch(t)), runner: false });
  const made = await api("POST", "/templates/reader-flow/apply", {});
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const { workflow, tools } = (await api("GET", `/agents/${made.body.agent_id}`)).body.definition;
  const expected = await grantedTools({ kind: "workflow", workflow });
  assert.deepEqual(expected, ["web_fetch"]);
  assert.deepEqual(await grantedTools({ kind: "workflow", workflow, tools }), expected);
});

test("a workflow plan and apply report the call field for an invalid transport and save only a valid workflow", async (t) => {
  const { api } = await serve(t, { templates: readerFlowTemplate(await scratch(t)), runner: false });
  const apply = (transport, dry_run) => api("POST", "/templates/reader-flow/apply", { parameters: { transport }, dry_run });
  const plan = await apply("invalid", true);
  const refused = await apply("invalid", false);
  assert.deepEqual([plan.status, refused.status], [422, 422]);
  for (const { body } of [plan, refused]) {
    assert.ok(body.error.fields.some(({ field, code }) => field === "definition.workflow/root/steps/0" && code === "NODE_FIELD_INVALID"), JSON.stringify(body.error));
  }
  assert.deepEqual((await api("GET", "/agents")).body.agents, []);
  const made = await apply("tool", false);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual((await api("GET", `/agents/${made.body.agent_id}`)).body.definition.tools, ["web_fetch"]);
});
