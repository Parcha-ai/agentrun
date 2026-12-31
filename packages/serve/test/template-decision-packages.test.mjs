// The bundled decision-workflow packages: each is applied as an owner applies it, and its workflow's first example input
// runs to an end on the faux providers (Jev and Parallel answer through the dwf smoke's fake, OpenRouter's decision
// models through the engine's faux System One, web_fetch's kernel fetch through a fake network that knows no host, so a
// page an example names can't be read and its run says so). A document the example names as inputs/<file> is drawn with
// Ghostscript, uploaded and attached to the run, so it lands where the workflow reads it. No key, no network. Each
// package's own outcomes are tested in its own file, template-<name>.test.mjs (helpers: template-decision-support.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { pdfPrograms, popplerPrograms, skipIfMissing } from "../../../scripts/test-program.mjs";
import { readPackages, TEMPLATES_DIR } from "../dist/templates.js";
import { scratch, serve, withEnv } from "./support.mjs";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { attachedIn, FAUX_DECISIONS, FAUX_SYSTEM_ONE, fauxWeb, runOf, standIn, upload } from "./template-decision-support.mjs";

test("every bundled decision-workflow package applies with its defaults, and its first example runs to an end on the faux providers", { timeout: 300_000 }, async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  // The bundled workflow packages whose workflow carries example inputs: each is a decision workflow a person runs.
  const packages = readPackages(TEMPLATES_DIR).filter((p) => p.workflow && p.workflow.schemas?.[p.workflow.input?.schemaId]?.examples?.length);
  assert.ok(packages.some((p) => p.name === "certificate-check"), "the bundled decision packages are found");
  withEnv(t, { TYPESAFE_API_KEY: standIn(), PARALLEL_API_KEY: standIn(), OPENROUTER_API_KEY: standIn(), AGENTRUN_SMOKE_DECISION_MS: "50", AGENTRUN_FAUX_SYSTEM_ONE_DELAY_MS: "20" }, ["FIRECRAWL_API_KEY", "AGENT_MODEL_BASE_URL", "AGENT_MODEL_API_KEY"]);
  const docs = await scratch(t);
  const server = await serve(t, { fauxJev: FAUX_DECISIONS, fauxParallel: FAUX_DECISIONS, fauxOpenrouter: FAUX_SYSTEM_ONE, fauxWeb: fauxWeb(docs, {}) });
  const { api } = server;
  // web_fetch on this server's own fetch: under auto, the Parallel key held here would send a page's URL to Parallel.
  assert.equal((await api("PUT", "/settings/tools", { web_fetch: { provider: "kernel" } })).status, 200);
  for (const p of packages) {
    const applied = await api("POST", `/templates/${p.name}/apply`, { parameters: {} });
    assert.equal(applied.status, 201, `${p.name}: ${JSON.stringify(applied.body)}`);
    assert.deepEqual(applied.body.warnings ?? [], [], p.name);
    const input = p.workflow.schemas[p.workflow.input.schemaId].examples[0];
    const run = await runOf(server, applied.body.agent_id, input, docs, p.name);
    // An end the workflow chose: its typed answer, or an escalation to a person (which ends completed, with a review).
    assert.equal(run.status, "completed", `${p.name}: ${JSON.stringify(run.error)}`);
    assert.ok(run.result?.output != null || run.review != null, `${p.name} answered or escalated: ${JSON.stringify(run.result)}`);
    const listed = (await api("GET", `/runs/${run.run_id}/files`)).body.files.map((f) => f.path);
    for (const name of attachedIn(input)) assert.ok(listed.includes(`inputs/${name}`), `${p.name}: ${name} was attached`);
  }
});

test("every sample a bundled package ships runs to an end on the faux providers: its files uploaded and attached as an owner's are, its input as written", { timeout: 300_000 }, async (t) => {
  if (skipIfMissing(popplerPrograms, t)) return;
  const packages = readPackages(TEMPLATES_DIR).filter((p) => p.samples?.length);
  assert.ok(packages.length > 0, "the bundled samples are found");
  withEnv(t, { TYPESAFE_API_KEY: standIn(), PARALLEL_API_KEY: standIn(), OPENROUTER_API_KEY: standIn(), AGENTRUN_SMOKE_DECISION_MS: "50", AGENTRUN_FAUX_SYSTEM_ONE_DELAY_MS: "20" }, ["FIRECRAWL_API_KEY", "AGENT_MODEL_BASE_URL", "AGENT_MODEL_API_KEY"]);
  const docs = await scratch(t);
  const server = await serve(t, { fauxJev: FAUX_DECISIONS, fauxParallel: FAUX_DECISIONS, fauxOpenrouter: FAUX_SYSTEM_ONE, fauxWeb: fauxWeb(docs, {}) });
  assert.equal((await server.api("PUT", "/settings/tools", { web_fetch: { provider: "kernel" } })).status, 200);
  for (const p of packages) {
    const applied = await server.api("POST", `/templates/${p.name}/apply`, { parameters: {} });
    assert.equal(applied.status, 201, `${p.name}: ${JSON.stringify(applied.body)}`);
    for (const sample of p.samples) {
      const fileIds = [];
      for (const file of sample.files) fileIds.push(await upload(server, basename(file.path), readFileSync(join(TEMPLATES_DIR, p.name, file.path))));
      const started = await server.api("POST", `/agents/${applied.body.agent_id}/runs`, { input: sample.input, file_ids: fileIds });
      assert.equal(started.status, 202, `${p.name}/${sample.name}: ${JSON.stringify(started.body)}`);
      let run;
      for (const end = Date.now() + 120_000; !["completed", "failed", "stopped"].includes((run = (await server.api("GET", `/runs/${started.body.run_id}`)).body).status); await new Promise((resolve) => setTimeout(resolve, 200))) assert.ok(Date.now() < end, `${p.name}/${sample.name}: the run ends within two minutes`);
      assert.equal(run.status, "completed", `${p.name}/${sample.name}: ${JSON.stringify(run.error)}`);
      assert.ok(run.result?.output != null || run.review != null, `${p.name}/${sample.name} answered or escalated`);
      const listed = (await server.api("GET", `/runs/${run.run_id}/files`)).body.files.map((f) => f.path);
      for (const file of sample.files) assert.ok(listed.includes(`inputs/${basename(file.path)}`), `${p.name}/${sample.name}: ${file.path} landed at inputs/`);
    }
  }
});
