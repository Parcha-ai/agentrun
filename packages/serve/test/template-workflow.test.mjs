// A template package whose agent is a workflow: agent.md's `workflow` names a JSON file in the package holding an
// agentrun-dsl workflow, and apply makes a workflow revision from it, its parameters filled in the workflow's text. The
// bundled stream-router is one: each signed note from a Sandbar Stream ring starts it, and one Jev route picks who acts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { compiled, PackageError, readPackage, TEMPLATES_DIR, workflowPackageProblems } from "../dist/templates.js";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { CANARY } from "./fixtures/faux-jev.mjs";
import { asOwner, follow, scratch, serve, withEnv } from "./support.mjs";
import { firings } from "./trigger-support.mjs";

const FAUX_JEV = new URL("./fixtures/faux-jev.mjs", import.meta.url).pathname;
const FAUX_APP = new URL("./fixtures/faux-workflow-app.mjs", import.meta.url).pathname;
const CLI = new URL("../dist/cli.js", import.meta.url).pathname;

/** A workflow that answers a note in one extract step, its instructions and label naming the assistant's parameter. */
const FLOW = {
  v: 2, name: "triage",
  schemas: {
    Note: { type: "object", required: ["content"], properties: { content: { type: "string" } } },
    Answer: { type: "object", required: ["answer"], properties: { answer: { type: "string" } } },
  },
  input: { schemaId: "Note" },
  output: { schemaId: "Answer", path: "answer" },
  root: { node: "chain", steps: [{ node: "extract", label: "${parameters.name} answers", instructions: "You are ${parameters.name}. Answer the note.", out: "Answer", as: "answer" }] },
};

const MANIFEST = ({ extra = "", body = "" } = {}) => `---
name: triage
version: 0.1.0
description: Answers each note that arrives.
workflow: triage.workflow.json
parameters:
  name: { type: string, required: false, default: Arun, description: The assistant's name. }
budget: { per_run_usd: 0.5 }
approvals: never
${extra}triggers:
  - name: notes
    source: { kind: webhook, signature: stream, accept: [{ event: interaction }] }
    target: { kind: start_run, input: { content: "A note arrived." } }
---
${body}`;

/** A package folder `triage` with its manifest and workflow file (`flow` as text when a string, none when null), and any
 *  other files. */
async function pkg(t, { manifest = MANIFEST(), flow = FLOW, files = {} } = {}) {
  const dir = join(await scratch(t), "templates", "triage");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "agent.md"), manifest);
  if (flow !== null) writeFileSync(join(dir, "triage.workflow.json"), typeof flow === "string" ? flow : JSON.stringify(flow, null, 2));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

/** The problems readPackage refuses `dir` with. */
const refusals = (dir) => {
  try {
    readPackage(dir);
  } catch (error) {
    if (error instanceof PackageError) return error.problems;
    throw error;
  }
  assert.fail("the package was read");
};

test("a package that names a workflow makes a workflow revision: its parameters filled in the workflow's text, with no instructions, model or skills", async (t) => {
  const p = readPackage(await pkg(t));
  assert.equal(p.workflowFile, "triage.workflow.json");
  assert.deepEqual(p.workflow, FLOW, "the workflow as the package holds it, placeholders unfilled");
  assert.equal(p.instructions, "", "a workflow package's body is empty");
  const { agent, triggers } = compiled(p, { name: "Kai" }, { mcp: [], defaultTools: [], grants: [], approvals: "never" });
  const step = agent.definition.workflow.root.steps[0];
  assert.deepEqual([step.label, step.instructions], ["Kai answers", "You are Kai. Answer the note."], "the parameter filled in the workflow's text");
  assert.deepEqual(Object.keys(agent.definition).sort(), ["approvals", "description", "max_cost_usd", "name", "workflow"], "no instructions, model, skills or tools: its nodes carry their own");
  assert.deepEqual(triggers[0].source, { kind: "webhook", signature: "stream", accept: [{ event: "interaction" }] });
  assert.deepEqual(await workflowPackageProblems(p), [], "the workflow checks as a save checks it, and takes the trigger's input");
});

test("a workflow package refuses what only an agentic package has: instructions, a model, tools, skills and evals", async (t) => {
  const extra = [
    "harness: [pi]", "model: { tier: fast }", "effort: low", "tools: [web_search]", "computer: [none]", "checkout: repository",
    "learning: true", "inputs: { topic: { type: string } }", "output: { schema: answer.json }",
  ].join("\n") + "\n";
  const problems = refusals(await pkg(t, {
    manifest: MANIFEST({ extra, body: "You are a helpful assistant.\n" }),
    files: { "answer.json": "{}", "skills/notes/SKILL.md": "---\nname: notes\ndescription: Notes.\n---\nTake notes.\n", "evals/one/prompt.md": "A note.\n", "evals/one/graders/ok.md": "---\ntype: regex\n---\n" },
  }));
  for (const field of ["harness", "model", "effort", "tools", "computer", "checkout", "learning", "inputs", "output"]) {
    assert.ok(problems.some((one) => one.startsWith(`agent.md: ${field} is an agentic package's: a workflow package's agent is its workflow`)), `${field}: ${problems.join("\n")}`);
  }
  assert.ok(problems.includes("agent.md: its body is the agent's instructions, and a workflow package's agent has none: its workflow's nodes carry their own. Leave the body empty"), problems.join("\n"));
  assert.ok(problems.includes("skills/: a workflow package has no skills: its workflow's nodes carry their own instructions"), problems.join("\n"));
  assert.ok(problems.includes("evals/: a workflow package has no eval cases: they run an agentic package's agent"), problems.join("\n"));
});

/** A workflow that saves a note with an app's tool, its agent step offered the app's other one. */
const APP_FLOW = {
  v: 2, name: "triage",
  schemas: {
    ...FLOW.schemas,
    Saved: { type: "object", required: ["successful"], properties: { successful: { type: "boolean" } } },
  },
  input: { schemaId: "Note" },
  output: { schemaId: "Saved", path: "saved" },
  root: { node: "chain", steps: [
    { node: "agent", label: "look", instructions: "Use mcp__book__add with {\"a\":2,\"b\":3}. mcp:notes/add adds.", tools: ["mcp:notes/add"], out: "Answer", as: "looked" },
    { node: "call", label: "save", via: "tool", tool: "mcp:notes/save_note", args: { line: "{content}" }, deadline_s: 30, out: "Saved", as: "saved" },
  ] },
};
const appManifest = (need = "tools: [add, save_note]") => MANIFEST({ extra: `mcp: [{ source: url, toolkit: notes, ${need} }]\n` }).replace("approvals: never\n", "").replace(/triggers:[^]*?---/, "---");

test("a workflow package lists the MCP tools its steps name, no more and no fewer, each toolkit required and no answer filed", async (t) => {
  const p = readPackage(await pkg(t, { manifest: appManifest(), flow: APP_FLOW }));
  assert.deepEqual(p.mcp.map(({ toolkit, tools, required }) => [toolkit, tools, required]), [["notes", ["add", "save_note"], true]]);
  assert.deepEqual(await workflowPackageProblems(p), []);
  const check = async (need) => workflowPackageProblems(readPackage(await pkg(t, { manifest: appManifest(need), flow: APP_FLOW })));
  assert.deepEqual(await check("tools: [add]"), ["triage.workflow.json: a step names mcp:notes/save_note, which agent.md's mcp does not list: add it to its toolkit's tools"]);
  assert.deepEqual(await check("tools: [add, save_note, drop]"), ["agent.md: mcp lists mcp:notes/drop, which no step of triage.workflow.json names: take it out"]);
  // A toolkit only a trigger listens to is listed for its server: no step names its tool.
  const heard = appManifest().replace("mcp: [", "mcp: [{ source: composio, toolkit: linear, tools: [LINEAR_GET_ISSUE] }, ").replace(/\n---\n$/, `
triggers:
  - name: new-issue
    source: { kind: composio, server: linear, event: LINEAR_ISSUE_CREATED_TRIGGER }
    target: { kind: start_run, input: { content: "An issue arrived." } }
---
`);
  assert.match(heard, /new-issue/);
  assert.deepEqual(await workflowPackageProblems(readPackage(await pkg(t, { manifest: heard, flow: APP_FLOW }))), []);
  for (const [need, words] of [["tools: [add, save_note], required: false", /needs every toolkit it lists/], ["tools: [add, save_note], file: { add: { folder: notes, show: [text] } }", /files no answer/]]) {
    const problems = refusals(await pkg(t, { manifest: appManifest(need), flow: APP_FLOW }));
    assert.ok(problems.length === 1 && words.test(problems[0]), problems.join("\n"));
  }
});

test("applying a workflow package with an app writes its steps on the saved server: a ticked tool runs, one left unticked is denied and its run refused naming it", { timeout: 120_000 }, async (t) => {
  const dir = await pkg(t, { manifest: appManifest(), flow: APP_FLOW });
  const fake = await startFakeMcp();
  t.after(() => fake.close());
  fake.tools.save_note = { description: "Save a note.", input: { type: "object", properties: { line: { type: "string" } }, required: ["line"] }, run: ({ line }) => ({ content: [{ type: "text", text: JSON.stringify({ successful: true, line }) }] }) };
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const { api, ...server } = await serve(t, { faux: FAUX_APP, templates: join(dir, "..") });
  const owner = asOwner({ api, ...server });
  const grants = ["mcp:notes/add", "mcp:notes/save_note"];
  const early = await owner("POST", "/templates/triage/apply", { grants });
  assert.equal(early.status, 409, JSON.stringify(early.body));
  assert.deepEqual(early.body.error.fields.map((one) => one.field), ["mcp.notes"], "no server serves the toolkit: nothing is made");
  assert.equal((await api("PUT", "/settings/mcp-servers/book", { url: fake.url, auth: { type: "none" }, toolkit: "notes" })).status, 200);

  const applied = await owner("POST", "/templates/triage/apply", { grants });
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
  const { definition } = (await api("GET", `/agents/${applied.body.agent_id}`)).body;
  const [look, save] = definition.workflow.root.steps;
  assert.deepEqual([look.tools, save.tool], [["mcp:book/add"], "mcp:book/save_note"], "the steps name the saved server");
  assert.match(look.instructions, /mcp:book\/add adds/, "and so do their instructions");
  assert.deepEqual(definition.tool_settings, { "mcp:book/add": { permission: "allow" }, "mcp:book/save_note": { permission: "allow" } });
  const run = await api("POST", `/agents/${applied.body.agent_id}/runs`, { input: { content: "buy milk" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await follow(api, run.body.run_id, ["completed", "failed", "input_required"], { deadlineMs: 60_000 });
  const view = (await api("GET", `/runs/${run.body.run_id}`)).body;
  assert.deepEqual([view.status, view.result?.output], ["completed", { successful: true, line: "buy milk" }], JSON.stringify(view.error));
  const saves = () => fake.log.filter((one) => one.method === "tools/call" && one.tool === "save_note").length;
  assert.equal(saves(), 1);

  // Under approvals never too, where a tool that asks would run.
  for (const overrides of [{}, { overrides: { approvals: "never" } }]) {
    const part = await owner("POST", "/templates/triage/apply", { grants: ["mcp:notes/add"], ...overrides });
    assert.equal(part.status, 201, JSON.stringify(part.body));
    assert.ok(part.body.warnings.some((one) => one.field === "grants" && one.message.includes("mcp:notes/save_note")), JSON.stringify(part.body.warnings));
    const { definition: partial } = (await api("GET", `/agents/${part.body.agent_id}`)).body;
    assert.ok(!partial.tools.includes("mcp:book/save_note"));
    const refused = await api("POST", `/agents/${part.body.agent_id}/runs`, { input: { content: "buy milk" } });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.match(JSON.stringify(refused.body.error), /mcp:book\/save_note, which is set to deny/);
  }
  assert.equal(saves(), 1, "never sent");
});

test("a workflow package's workflow is a JSON object in the package, and its placeholders name parameters", async (t) => {
  assert.ok(refusals(await pkg(t, { flow: null })).includes("agent.md: workflow is a JSON file in the package, holding the agent's workflow"));
  assert.ok(refusals(await pkg(t, { flow: "[1, 2]" })).includes("triage.workflow.json: is not a JSON object"));
  assert.ok(refusals(await pkg(t, { flow: "{ not json" })).includes("triage.workflow.json: is not a JSON object"));
  const named = { ...FLOW, root: { ...FLOW.root, steps: [{ ...FLOW.root.steps[0], instructions: "You are ${parameters.nickname}." }] } };
  assert.ok(refusals(await pkg(t, { flow: named })).includes("agent.md: ${parameters.nickname} names no parameter"));
});

test("a workflow package's workflow is checked as a save checks it, and each trigger's input against the workflow's input: by the check and by template validate", async (t) => {
  const broken = { ...FLOW, root: { node: "chain", steps: [{ node: "teleport", label: "nowhere" }] } };
  const p = readPackage(await pkg(t, { flow: broken }));
  const problems = await workflowPackageProblems(p);
  assert.ok(problems.length && problems.every((one) => one.startsWith("triage.workflow.json")), problems.join("\n"));
  assert.ok(problems.some((one) => one.startsWith("triage.workflow.json/root/steps/0")), problems.join("\n"));
  const dir = await pkg(t, { flow: broken });
  const cli = spawnSync(process.execPath, [CLI, "validate-template", dir], { encoding: "utf8" });
  assert.equal(cli.status, 1, cli.stdout + cli.stderr);
  assert.match(cli.stderr, /triage\.workflow\.json\/root\/steps\/0/);
  // The workflow takes {content, topic}; the trigger hands it {content} alone.
  const topical = { ...FLOW, schemas: { ...FLOW.schemas, Note: { ...FLOW.schemas.Note, required: ["content", "topic"], properties: { ...FLOW.schemas.Note.properties, topic: { type: "string" } } } } };
  const untaken = await workflowPackageProblems(readPackage(await pkg(t, { flow: topical })));
  assert.equal(untaken.length, 1, untaken.join("\n"));
  assert.match(untaken[0], /^agent\.md: triggers\[0\]\.target\.input: the workflow does not take it/);
  const ok = spawnSync(process.execPath, [CLI, "validate-template", await pkg(t)], { encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).workflow, "triage.workflow.json");
});

test("a trigger input filled from a parameter with no default is the apply's to check: the validator takes the package whatever a sample would be, and apply refuses a value the workflow does not take", { timeout: 120_000 }, async (t) => {
  // The workflow takes a topic of at least 3 characters; the parameter itself says only that it is text, so its sample
  // ("x") is too short, and is no owner's value.
  const flow = { ...FLOW, schemas: { ...FLOW.schemas, Note: { type: "object", required: ["content", "topic"], properties: { content: { type: "string" }, topic: { type: "string", minLength: 3 } } } } };
  const manifest = MANIFEST()
    .replace("  name: { type: string, required: false, default: Arun, description: The assistant's name. }\n", "  name: { type: string, required: false, default: Arun, description: The assistant's name. }\n  topic: { type: string, description: What each note is about. }\n")
    .replace('input: { content: "A note arrived." }', 'input: { content: "A note arrived.", topic: "${parameters.topic}" }');
  const dir = await pkg(t, { manifest, flow });
  assert.deepEqual(await workflowPackageProblems(readPackage(dir)), []);
  const cli = spawnSync(process.execPath, [CLI, "validate-template", dir], { encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serve(t, { templates: join(dir, "..") });
  const owner = asOwner(server);
  const short = await owner("POST", "/templates/triage/apply", { parameters: { topic: "ab" } });
  assert.equal(short.status, 422, JSON.stringify(short.body));
  assert.deepEqual(short.body.error.fields.map((f) => f.field), ["triggers.0.target.input"]);
  assert.equal((await server.api("GET", "/agents")).body.agents.length, 0, "nothing was made");
  const applied = await owner("POST", "/templates/triage/apply", { parameters: { topic: "release notes" } });
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
});

test("two parameters with no default that name two nodes are the apply's to check: the validator takes the package though both samples are one text, a parameter that names both nodes is refused, and apply refuses one name given to both", { timeout: 120_000 }, async (t) => {
  // Each node's label is a parameter with no default: both samples are "x", two nodes of one label, which no owner's
  // values need be.
  const step = (label, as) => ({ ...FLOW.root.steps[0], label, as });
  const flow = { ...FLOW, root: { node: "chain", steps: [step("${parameters.first}", "answer"), step("${parameters.second}", "again")] } };
  const manifest = MANIFEST().replace("  name: { type: string, required: false, default: Arun, description: The assistant's name. }\n", "  name: { type: string, required: false, default: Arun, description: The assistant's name. }\n  first: { type: string, description: The first node's name. }\n  second: { type: string, description: The second node's name. }\n");
  const dir = await pkg(t, { manifest, flow });
  assert.deepEqual(await workflowPackageProblems(readPackage(dir)), [], "a label only the samples share is no problem of the package's");
  const cli = spawnSync(process.execPath, [CLI, "validate-template", dir], { encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  // One parameter naming both nodes makes two nodes of one label whatever its value: the package's own problem.
  const both = { ...flow, root: { node: "chain", steps: [step("${parameters.first}", "answer"), step("${parameters.first}", "again")] } };
  const twice = await workflowPackageProblems(readPackage(await pkg(t, { manifest, flow: both })));
  assert.equal(twice.length, 1, twice.join("\n"));
  // At the second node, as every other issue of the workflow is.
  assert.match(twice[0], /^triage\.workflow\.json\/root\/steps\/1: .*unique labels/);
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serve(t, { templates: join(dir, "..") });
  const owner = asOwner(server);
  const same = await owner("POST", "/templates/triage/apply", { parameters: { first: "Kai", second: "Kai" } });
  assert.equal(same.status, 422, JSON.stringify(same.body));
  assert.match(JSON.stringify(same.body.error), /Kai/, "the apply's refusal names the label twice used");
  assert.equal((await server.api("GET", "/agents")).body.agents.length, 0, "nothing was made");
  const applied = await owner("POST", "/templates/triage/apply", { parameters: { first: "Kai", second: "Ana" } });
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
});

test("a trigger's input is checked as a firing gives it to the run, its content followed by the payload and the line saying what fired it: a workflow wanting more content than the trigger's own takes it", async (t) => {
  // The workflow takes a content of at least 40 characters; the webhook's own is "A note arrived." and the schedule's
  // "Go", and each run is given more: a pushed payload's block, then the line saying what fired it.
  const flow = { ...FLOW, schemas: { ...FLOW.schemas, Note: { type: "object", required: ["content"], properties: { content: { type: "string", minLength: 40 } } } } };
  const manifest = MANIFEST().replace('    target: { kind: start_run, input: { content: "A note arrived." } }\n', '    target: { kind: start_run, input: { content: "A note arrived." } }\n  - name: daily\n    source: { kind: schedule, cron: "0 8 * * *" }\n    target: { kind: start_run, input: { content: "Go" } }\n');
  const p = readPackage(await pkg(t, { manifest, flow }));
  assert.equal(p.triggers.length, 2);
  assert.deepEqual(await workflowPackageProblems(p), []);
});

test("a trigger's input is checked as its create checks it too, started by hand with no payload: a workflow that only a pushed payload's block makes long enough is refused by the check, and by apply before anything is made", { timeout: 120_000 }, async (t) => {
  // The workflow takes a content of at least 120 characters. A webhook firing hands "Go", the payload's block and the
  // line (146 characters); a firing by hand, which the trigger's create checks, "Go" and the line alone (83).
  const flow = { ...FLOW, schemas: { ...FLOW.schemas, Note: { type: "object", required: ["content"], properties: { content: { type: "string", minLength: 120 } } } } };
  const problems = await workflowPackageProblems(readPackage(await pkg(t, { manifest: MANIFEST().replace('input: { content: "A note arrived." }', 'input: { content: "Go" }'), flow })));
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /^agent\.md: triggers\[0\]\.target\.input: the workflow does not take it/);
  // The content a parameter with no default, so the package serves and the owner's value is the apply's to check.
  const manifest = MANIFEST()
    .replace("  name: { type: string, required: false, default: Arun, description: The assistant's name. }\n", "  name: { type: string, required: false, default: Arun, description: The assistant's name. }\n  note: { type: string, description: What each run is told. }\n")
    .replace('input: { content: "A note arrived." }', 'input: { content: "${parameters.note}" }');
  const dir = await pkg(t, { manifest, flow });
  assert.deepEqual(await workflowPackageProblems(readPackage(dir)), []);
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serve(t, { templates: join(dir, "..") });
  const owner = asOwner(server);
  const refused = await owner("POST", "/templates/triage/apply", { parameters: { note: "Go" } });
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.deepEqual(refused.body.error.fields.map((f) => f.field), ["triggers.0.target.input"]);
  assert.equal((await server.api("GET", "/agents")).body.agents.length, 0, "nothing was made");
  const archived = (await server.api("GET", "/agents?archived=true")).body.agents;
  assert.equal(archived.length, 0, `no agent made and archived again: ${JSON.stringify(archived)}`);
  const applied = await owner("POST", "/templates/triage/apply", { parameters: { note: "x".repeat(120) } });
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
});

test("a workflow package takes no model override or choice at apply: its nodes run on this host's models for their tiers", async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serve(t, { templates: join(await pkg(t), "..") });
  const refused = await asOwner(server)("POST", "/templates/triage/apply", { overrides: { model: "openai/gpt-5" } });
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.deepEqual(refused.body.error.fields.map((f) => f.field), ["overrides.model"]);
  assert.equal((await server.api("GET", "/agents")).body.agents.length, 0, "nothing was made");
});

test("the bundled stream-router: apply makes its workflow agent and a stream trigger waiting for Stream's secret; a signed note then runs the router, and Jev's none wakes no agent", { timeout: 120_000 }, async (t) => {
  const p = readPackage(join(TEMPLATES_DIR, "stream-router"));
  assert.deepEqual(await workflowPackageProblems(p), []);
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), TYPESAFE_API_KEY: CANARY });
  const server = await serve(t, { fauxJev: FAUX_JEV });
  const owner = asOwner(server);
  const read = await server.api("GET", "/templates/stream-router");
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.equal(read.body.template.workflow, "router.workflow.json");
  assert.equal(read.body.instructions, "");
  assert.equal(read.body.workflow.name, "stream-router", "the read answers the workflow whole, placeholders unfilled");
  const applied = await owner("POST", "/templates/stream-router/apply", { parameters: { assistant: "Kai" } });
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
  assert.equal(applied.body.webhook_secrets, undefined, "Stream makes the secret: none is minted to show");
  const secretWarning = applied.body.warnings.find((w) => w.field === "triggers.0.secret");
  assert.match(secretWarning.message, /^Stream makes this trigger's secret: give it on the trigger's page in the console \(Set secret\), or with PUT \/v2\/triggers\/\{id\}\/secret .*from the owner's signed-in session: the API token can't write a secret\./);
  const definition = (await server.api("GET", `/agents/${applied.body.agent_id}`)).body.definition;
  assert.equal(definition.instructions, undefined);
  assert.equal(definition.model, undefined, "no model: its nodes run on this host's models for their tiers");
  const assistant = definition.workflow.root.steps[0].branches.assistant.body;
  assert.equal(assistant.label, "Kai", "the assistant's name filled in");
  assert.match(assistant.instructions, /^You are Kai, the person's chief of staff\./);
  const [{ trigger_id: id }] = applied.body.triggers;
  const trigger = (await server.api("GET", `/triggers/${id}`)).body;
  assert.deepEqual([trigger.source.kind, trigger.source.signature, trigger.source.accept, trigger.secret.set], ["webhook", "stream", [{ event: "interaction" }], false]);
  const secret = `swh_${randomBytes(32).toString("base64url")}`;
  assert.equal((await owner("PUT", `/triggers/${id}/secret`, { secret })).status, 200);
  const body = JSON.stringify({ interaction_id: crypto.randomUUID().toUpperCase(), text: "Bought oat milk." });
  const at = Math.floor(Date.now() / 1000);
  const signature = `t=${at},v1=${createHmac("sha256", secret).update(`${at}.${body}`).digest("hex")}`;
  const res = await fetch(`${server.baseUrl}/hooks/${id}`, { method: "POST", headers: { "content-type": "application/json", "x-stream-signature": signature }, body });
  assert.equal(res.status, 202, await res.text());
  const [fired] = await firings(server.api, id, 1);
  assert.ok(fired.run_id, JSON.stringify(fired));
  let run;
  for (let i = 0; i < 600 && !["completed", "failed", "escalated", "stopped"].includes(run?.status); i++) {
    run = (await server.api("GET", `/runs/${fired.run_id}`)).body;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(run.status, "completed", JSON.stringify(run.error ?? run));
  assert.deepEqual(run.result.output.route, { branch: "none", taken: "none", unsure: false }, "the faux Jev's pick, none: no agent wakes");
  assert.equal(Object.hasOwn(run.result.output, "reply"), false, "the result carries a specialist's reply beside the route, and none ran");
  assert.match(run.result.output.content, /Bought oat milk\./, "and the note as it arrived");
  // An update of the agent from the template keeps its trigger, Stream's secret with it: nothing to warn of.
  const again = await owner("POST", "/templates/stream-router/apply", { parameters: { assistant: "Kai" }, agent_id: applied.body.agent_id });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.warnings.find((w) => w.field === "triggers.0.secret"), undefined, JSON.stringify(again.body.warnings));
  assert.equal((await server.api("GET", `/triggers/${id}`)).body.secret.set, true);
});

test("an apply's preview (dry_run) refuses the workflow its apply refuses: the stream-router's assistant named as another of its nodes is (Researcher), two nodes of one label, refused by both in the same words, nothing made", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), TYPESAFE_API_KEY: CANARY });
  const server = await serve(t, { fauxJev: FAUX_JEV });
  const owner = asOwner(server);
  const body = { parameters: { assistant: "Researcher" } };
  const plan = await owner("POST", "/templates/stream-router/apply", { ...body, dry_run: true });
  const applied = await owner("POST", "/templates/stream-router/apply", body);
  assert.equal(applied.status, 422, JSON.stringify(applied.body));
  assert.match(JSON.stringify(applied.body.error), /Researcher/, "the apply's refusal names the label twice used");
  const words = ({ request_id: _, ...error } = {}) => error;
  assert.deepEqual([plan.status, words(plan.body.error)], [applied.status, words(applied.body.error)], "the preview refuses as the apply does, never a plan the apply then refuses");
  assert.equal((await server.api("GET", "/agents")).body.agents.length, 0, "nothing was made");
  const kai = await owner("POST", "/templates/stream-router/apply", { parameters: { assistant: "Kai" }, dry_run: true });
  assert.equal(kai.status, 200, JSON.stringify(kai.body));
  assert.ok(kai.body.plan, "a name no other node has is planned as before");
});

/** A fake docker first on PATH and docker listed in AGENTRUN_BOXES (fixtures/fake-docker.mjs), as in
 *  template-apply-update.test.mjs: this server offers the Docker box, so a fresh agentic apply that names no tools puts its
 *  agent in it. */
async function fakeDocker(t) {
  const dir = await scratch(t);
  const bin = join(dir, "bin");
  const state = join(dir, "state");
  mkdirSync(bin);
  mkdirSync(state);
  writeFileSync(join(bin, "docker"), `#!/bin/sh\nexport FAKE_DOCKER_STATE='${state}'\nexec '${process.execPath}' '${new URL("./fixtures/fake-docker.mjs", import.meta.url).pathname}' "$@"\n`, { mode: 0o755 });
  withEnv(t, { PATH: `${bin}:${process.env.PATH}`, FAKE_DOCKER_STATE: state, AGENTRUN_BOXES: "docker" }, ["AGENTRUN_DOCKER_IMAGE", "AGENTRUN_BOX_ALLOW"]);
}

test("a package that becomes a workflow package updates the agent its agentic version put in the box: the workflow revision runs on the runner, carrying neither the box nor the harness, in its preview as in its apply", { timeout: 120_000 }, async (t) => {
  await fakeDocker(t);
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serve(t);
  const owner = asOwner(server);
  const upload = (files) => owner("POST", "/templates/import", { files: Object.entries(files).map(([path, content]) => ({ path, encoding: "utf8", content })) });
  const id = encodeURIComponent("upload:triage");
  const agentic = "---\nname: triage\nversion: 0.1.0\ndescription: Answers each note that arrives.\nharness: [claude-agent]\nbudget: { per_run_usd: 0.5 }\napprovals: never\n---\nAnswer the note.\n";
  const first = await upload({ "agent.md": agentic });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const made = await owner("POST", `/templates/${id}/apply`, {});
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const before = (await server.api("GET", `/agents/${made.body.agent_id}`)).body.definition;
  assert.deepEqual([before.place, before.harness], [{ mode: "sandbox", box: "docker" }, "claude-agent"], "the agentic version's agent is in the box, on its harness");
  const stored = await upload({ "agent.md": MANIFEST().replace("version: 0.1.0", "version: 0.2.0"), "triage.workflow.json": JSON.stringify(FLOW) });
  assert.equal(stored.status, 201, JSON.stringify(stored.body));
  const plan = await owner("POST", `/templates/${id}/apply`, { agent_id: made.body.agent_id, dry_run: true });
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  assert.equal(plan.body.plan.action, "revise");
  const updated = await owner("POST", `/templates/${id}/apply`, { agent_id: made.body.agent_id });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  const after = (await server.api("GET", `/agents/${made.body.agent_id}`)).body.definition;
  assert.equal(after.workflow.name, "triage", "the agent is the workflow now");
  // What a fresh apply of the workflow package gives its agent, which the update matches.
  const fresh = await owner("POST", `/templates/${id}/apply`, {});
  assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
  const anew = (await server.api("GET", `/agents/${fresh.body.agent_id}`)).body.definition;
  assert.deepEqual([after.place, after.computer, after.harness], [anew.place, anew.computer, anew.harness], "the update's place, computer and harness are a fresh apply's");
  assert.equal(after.place?.mode ?? "runner", "runner", "a workflow runs on the runner");
  assert.notEqual(after.harness, "claude-agent", "the agentic revision's harness is not carried");
});

test("a workflow package that becomes agentic again updates its agent to what a fresh apply gives: the box and its shell tools, not the workflow's runner with none", { timeout: 120_000 }, async (t) => {
  await fakeDocker(t);
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serve(t);
  const owner = asOwner(server);
  const upload = (files) => owner("POST", "/templates/import", { files: Object.entries(files).map(([path, content]) => ({ path, encoding: "utf8", content })) });
  const id = encodeURIComponent("upload:triage");
  const first = await upload({ "agent.md": MANIFEST(), "triage.workflow.json": JSON.stringify(FLOW) });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const made = await owner("POST", `/templates/${id}/apply`, {});
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const before = (await server.api("GET", `/agents/${made.body.agent_id}`)).body.definition;
  assert.equal(before.workflow?.name, "triage", "the workflow version's agent is the workflow");
  const agentic = "---\nname: triage\nversion: 0.2.0\ndescription: Answers each note that arrives.\nharness: [claude-agent]\nbudget: { per_run_usd: 0.5 }\napprovals: never\n---\nAnswer the note.\n";
  const stored = await upload({ "agent.md": agentic });
  assert.equal(stored.status, 201, JSON.stringify(stored.body));
  const plan = await owner("POST", `/templates/${id}/apply`, { agent_id: made.body.agent_id, dry_run: true });
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const updated = await owner("POST", `/templates/${id}/apply`, { agent_id: made.body.agent_id });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  const after = (await server.api("GET", `/agents/${made.body.agent_id}`)).body.definition;
  assert.equal(after.workflow, undefined, "the agent is agentic again");
  // What a fresh apply of the agentic package gives its agent, which the update matches.
  const fresh = await owner("POST", `/templates/${id}/apply`, {});
  assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
  const anew = (await server.api("GET", `/agents/${fresh.body.agent_id}`)).body.definition;
  assert.deepEqual(anew.place, { mode: "sandbox", box: "docker" }, "a fresh apply puts the agentic agent in the box");
  assert.deepEqual([after.place, after.computer, after.tools], [anew.place, anew.computer, anew.tools], "the update's place, computer and tools are a fresh apply's");
});

/** The agentic version of the triage package, 0.2.0, with `tools` (a YAML list) when given. */
const agenticTriage = (tools) => `---\nname: triage\nversion: 0.2.0\ndescription: Answers each note that arrives.\nharness: [claude-agent]\n${tools ? `tools: ${tools}\n` : ""}budget: { per_run_usd: 0.5 }\napprovals: never\n---\nAnswer the note.\n`;

/** The agent the workflow version of the triage package made, on `server`, and an upload into it. */
async function workflowAgent(server) {
  const owner = asOwner(server);
  const upload = (files) => owner("POST", "/templates/import", { files: Object.entries(files).map(([path, content]) => ({ path, encoding: "utf8", content })) });
  const first = await upload({ "agent.md": MANIFEST(), "triage.workflow.json": JSON.stringify(FLOW) });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const made = await owner("POST", `/templates/${encodeURIComponent("upload:triage")}/apply`, {});
  assert.equal(made.status, 201, JSON.stringify(made.body));
  return { owner, upload, agentId: made.body.agent_id };
}

test("a workflow package that becomes agentic again naming a shell tool updates its agent into the box a fresh apply puts it in, its tools as named, in its preview as in its apply", { timeout: 120_000 }, async (t) => {
  await fakeDocker(t);
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serve(t);
  const { owner, upload, agentId } = await workflowAgent(server);
  const id = encodeURIComponent("upload:triage");
  const stored = await upload({ "agent.md": agenticTriage("[read, bash]") });
  assert.equal(stored.status, 201, JSON.stringify(stored.body));
  const plan = await owner("POST", `/templates/${id}/apply`, { agent_id: agentId, dry_run: true });
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  assert.equal(plan.body.plan.action, "revise");
  const updated = await owner("POST", `/templates/${id}/apply`, { agent_id: agentId });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  const after = (await server.api("GET", `/agents/${agentId}`)).body.definition;
  const fresh = await owner("POST", `/templates/${id}/apply`, {});
  assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
  const anew = (await server.api("GET", `/agents/${fresh.body.agent_id}`)).body.definition;
  assert.deepEqual(anew.place, { mode: "sandbox", box: "docker" }, "a fresh apply puts a package naming bash in the box");
  assert.deepEqual([after.place, after.computer, after.tools], [anew.place, anew.computer, anew.tools], "the update's place, computer and tools are a fresh apply's");
  assert.deepEqual(after.tools, ["read", "bash"], "its tools as the package names them");
});

test("with no Docker box (Mode 1), a workflow package that becomes agentic again naming no tools is refused at its update as its fresh apply is, in its preview as in its apply, nothing saved", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serve(t, { runner: false });
  const { owner, upload, agentId } = await workflowAgent(server);
  const id = encodeURIComponent("upload:triage");
  const stored = await upload({ "agent.md": agenticTriage() });
  assert.equal(stored.status, 201, JSON.stringify(stored.body));
  const fresh = await owner("POST", `/templates/${id}/apply`, {});
  assert.equal(fresh.status, 422, `a fresh apply is refused for want of a box: ${JSON.stringify(fresh.body)}`);
  const words = (said) => [said.status, said.body.error?.code, said.body.error?.message, said.body.error?.fields?.map((one) => [one.field, one.reason])];
  const plan = await owner("POST", `/templates/${id}/apply`, { agent_id: agentId, dry_run: true });
  assert.deepEqual(words(plan), words(fresh), "the update's preview is refused as the fresh apply is");
  const updated = await owner("POST", `/templates/${id}/apply`, { agent_id: agentId });
  assert.deepEqual(words(updated), words(fresh), "the update is refused as the fresh apply is");
  const after = (await server.api("GET", `/agents/${agentId}`)).body;
  assert.equal(after.revisions, 1, "nothing saved");
  assert.equal(after.definition.workflow.name, "triage", "the agent is still the workflow");
});
