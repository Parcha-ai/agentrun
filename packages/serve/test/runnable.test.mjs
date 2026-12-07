// A revision is checked for what keeps it from running here when it is saved, with the same checks a run makes before
// it starts. One that can never run here (a tool this host does not bind, a model pi-ai does not know, no instructions,
// a workflow that needs what this host does not give) is refused, 422 by field, and nothing is written. One a setting of
// this host could fix (a provider key, a default model) is saved with `warnings`, and its runs are refused (409) until
// the host has it.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { commitAgent, createAgent, getAgent, setCurrentRevision } from "../dist/agents-store.js";
import { checkDefinitionBody } from "../dist/validate.js";
import { agent, answerFlow, serve, withEnv } from "./support.mjs";
import { storeOn } from "./store-helpers.mjs";

/** No gateway, no default model, no OpenAI key: pi-ai's providers serve the models, and none has a key. */
const MODEL_VARS = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
async function keyless(t) {
  withEnv(t, {}, MODEL_VARS);
  return serve(t, { faux: undefined });
}
const fields = (answer) => answer.body.error.fields.map((f) => [f.field, f.reason]);
const nothingSaved = async (api, id) => assert.equal((await api("GET", `/agents/${id}`)).status, 404, `no agent ${id} was made`);

test("a tool this host does not bind refuses the save, 422 at each tools[i] that names one", async (t) => {
  const { api } = await serve(t);
  const refused = await api("POST", "/agents", agent("shell", { tools: ["read", "bash", "not_a_tool"] }));
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, "input_invalid");
  // bash with no place, where no box is set up, is refused at the place: name a box, or the runner (no-box-refuse.test.mjs).
  assert.deepEqual(fields(refused), [["definition.place", "missing"], ["definition.tools[2]", "not_an_option"]]);
  assert.match(refused.body.error.fields[0].message, /^name a box: /);
  await nothingSaved(api, "shell");
});

test("a name that is no tool here is refused in words that name it and say how a catalog tool is granted, never naming the package; monid's old tool gets the same words", async (t) => {
  const { api } = await serve(t);
  for (const tool of ["not_a_tool", "monid.run"]) {
    const refused = await api("POST", "/agents", agent("unknown", { tools: ["read", tool] }));
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    const [issue] = refused.body.error.fields;
    assert.equal(issue.field, "definition.tools[1]");
    assert.match(issue.message, new RegExp(`^${tool.replace(".", "\\.")} is not a tool here: grant one of read, .*, an MCP server's tool as mcp:<server>/<tool>, or a monid endpoint as monid:<provider>/<endpoint>\\.$`), issue.message);
    assert.doesNotMatch(issue.message, /agentrun-serve/, "the package is never named");
  }
  await nothingSaved(api, "unknown");
});

test("a model pi-ai does not know refuses the save, 422 at definition.model, saying why", async (t) => {
  const { api } = await keyless(t);
  const refused = await api("POST", "/agents", agent("nope", { model: "nope/nope" }));
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.deepEqual(fields(refused), [["definition.model", "not_an_option"]]);
  assert.match(refused.body.error.fields[0].message, /On pi, a model is <provider>\/<model id>, like .*: nope\/nope is not a model pi runs here/);
  await nothingSaved(api, "nope");
});

test("empty instructions refuse the save, 422 at definition.instructions", async (t) => {
  const { api } = await serve(t);
  const refused = await api("POST", "/agents", agent("blank", { instructions: "  \n " }));
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.deepEqual(fields(refused), [["definition.instructions", "too_short"]]);
  await nothingSaved(api, "blank");
});

test("a model whose provider has no key here, or no model on a host with no default, saves with a warning; its runs are refused until the host has one", async (t) => {
  const { api } = await keyless(t);
  const saved = await api("POST", "/agents", agent("keyless", { model: "openai/gpt-6.1-sol" }));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.warnings.map((w) => [w.field, w.reason]), [["definition.model", "not_set_up_here"]]);
  assert.match(saved.body.warnings[0].message, /No OpenAI key here for openai\/gpt-6\.1-sol: add one in Settings → Model keys, or set OPENAI_API_KEY where AgentRun starts\./);
  const plain = await api("POST", "/agents", agent("plain"));
  assert.equal(plain.status, 201);
  assert.deepEqual(plain.body.warnings.map((w) => [w.field, w.reason]), [["definition.model", "not_set_up_here"]]);
  assert.match(plain.body.warnings[0].message, /No model yet: start Ollama and pull a model with tools, or add a model key in Settings → Model keys, or set OPENROUTER_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY, PARTICLE_API_KEY, GEMINI_API_KEY, XAI_API_KEY, DEEPSEEK_API_KEY or TRUSTEDROUTER_API_KEY where AgentRun starts; or sign in with ChatGPT \(Settings → Model keys\) to run it on your ChatGPT plan\./);
  const run = await api("POST", "/agents/keyless/runs", { input: { content: "hi" } });
  assert.deepEqual([run.status, run.body.error.code], [409, "agent_not_runnable"]);
  assert.match(run.body.error.message, /No OpenAI key here for openai\/gpt-6\.1-sol: add one in Settings → Model keys, or set OPENAI_API_KEY where AgentRun starts\./);
});

test("a definition that runs here saves with no warnings", async (t) => {
  const { api } = await serve(t);
  const saved = await api("POST", "/agents", agent("fine", { tools: ["read", "ask_person"] }));
  assert.equal(saved.status, 201);
  assert.deepEqual(saved.body.warnings, []);
});

test("an edit is checked the same way: 422 by field leaves the current revision, a host-fixable one saves with a warning (200)", async (t) => {
  const { api } = await keyless(t);
  assert.equal((await api("POST", "/agents", agent("edited", { model: "openai/gpt-6.1-sol" }))).status, 201);
  const before = (await api("GET", "/agents/edited")).body;
  const refused = await api("PUT", "/agents/edited/definition", { definition: { instructions: "Answer.", tools: ["bash"], model: "nope/nope" } });
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.deepEqual(fields(refused), [["definition.place", "missing"], ["definition.model", "not_an_option"]]);
  assert.deepEqual((await api("GET", "/agents/edited")).body.home_etag, before.home_etag, "the current revision did not move");
  const edited = await api("PUT", "/agents/edited/definition", { definition: { instructions: "Answer briefly.", model: "openai/gpt-6.1-sol" } });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.deepEqual(edited.body.warnings.map((w) => [w.field, w.reason]), [["definition.model", "not_set_up_here"]]);
});

test("a workflow is checked by what its inspection gives: a node's tool this host does not give, or a tool call, refuses the save (422)", async (t) => {
  const { api } = await serve(t);
  const shell = answerFlow();
  shell.root.steps[0].tools = ["bash"];
  const refused = await api("POST", "/agents", { definition: { id: "node-bash", name: "node-bash", workflow: shell, tools: ["bash"] } });
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.deepEqual(fields(refused), [["definition.workflow", "not_an_option"]]);
  assert.match(refused.body.error.fields[0].message, /bash/);
  await nothingSaved(api, "node-bash");
  const call = answerFlow();
  call.schemas.Stock = { type: "object", required: ["tier"], properties: { tier: { type: "string" } } };
  call.root.steps.unshift({ node: "call", label: "stock", via: "tool", tool: "stock.check", args: { sku: "{question}" }, out: "Stock", as: "stock", deadline_s: 20 });
  const caller = await api("POST", "/agents", { definition: { id: "caller", name: "caller", workflow: call, tools: ["stock.check"] } });
  assert.equal(caller.status, 422, JSON.stringify(caller.body));
  assert.ok(caller.body.error.fields.every((f) => f.field === "definition.workflow"), JSON.stringify(caller.body.error.fields));
  assert.ok(caller.body.error.fields.some((f) => /call nodes run the tools web_fetch, web_search, pdf_pages, llm here; this workflow also calls stock\.check/.test(f.message)), JSON.stringify(caller.body.error.fields));
  await nothingSaved(api, "caller");
});

test("a workflow whose tier has no model on this host saves with a warning", async (t) => {
  const { api } = await keyless(t);
  const fast = answerFlow();
  fast.root.steps[0].tier = "fast";
  const saved = await api("POST", "/agents", { definition: { id: "fast", name: "fast", workflow: fast } });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.warnings.map((w) => [w.field, w.reason]), [["definition.workflow", "not_set_up_here"]]);
  assert.match(saved.body.warnings[0].message, /fast tier/);
});

test("a save whose checks run while another request changes the current revision is held to its If-Match: 412, never a stale 200", async (t) => {
  const { store } = await storeOn(t);
  const body = (extra) => checkDefinitionBody(agent("x", extra), { creating: false });
  const a = await createAgent(store, checkDefinitionBody(agent("x")));
  const b = await commitAgent(store, a, body({ instructions: "Answer briefly.", version: 2 }));
  const current = await setCurrentRevision(store, b, a.revision.id);
  /** A check that says when it starts, and ends when the test lets it. */
  const gate = () => {
    let started, release;
    const running = new Promise((resolve) => (started = resolve));
    const held = new Promise((resolve) => (release = resolve));
    return { running, release, check: () => (started(), held) };
  };
  // The same PUT of A again, with If-Match A; while its checks run, another request makes B current.
  const first = gate();
  const saving = commitAgent(store, current, body(), { ifCurrent: a.revision.id, check: first.check });
  await first.running;
  await setCurrentRevision(store, current, b.revision.id);
  first.release();
  await assert.rejects(saving, (error) => error.code === "precondition_failed");
  assert.equal((await getAgent(store, "x")).revision.id, b.revision.id, "B stays current");
  // A PUT of B with If-Match A, while another request makes B current: the edit is now no change, and still 412.
  const back = await setCurrentRevision(store, current, a.revision.id);
  const second = gate();
  const savingB = commitAgent(store, back, body({ instructions: "Answer briefly.", version: 2 }), { ifCurrent: a.revision.id, check: second.check });
  await second.running;
  await setCurrentRevision(store, back, b.revision.id);
  second.release();
  await assert.rejects(savingB, (error) => error.code === "precondition_failed");
  // With no If-Match, a save naming version 3 while another request saves version 3 first: this one would be 4, so 422.
  const two = await getAgent(store, "x");
  const third = gate();
  const savingC = commitAgent(store, two, body({ instructions: "Answer in a word.", version: 3 }), { check: third.check });
  await third.running;
  await commitAgent(store, two, body({ instructions: "Answer in a sentence.", version: 3 }));
  third.release();
  await assert.rejects(savingC, (error) => error.code === "input_invalid" && /^definition\.version is 4 /.test(error.message));
});

test("a shell tool on the runner is let by where the runner's shell is here (shellOf): bash on Archil's exec in Mode 2; none with no shell, none asked, or a computer that mounts the folder from a runner place", async () => {
  const { blockersOf } = await import("../dist/runnable.js");
  const revision = (computer) => ({ kind: "agentic", instructions: "Answer.", tools: ["read", "bash", "bash_background"], place: { mode: "runner" }, ...(computer ? { computer } : {}) });
  const asked = [];
  const at = (shell) => async (setting) => { asked.push(setting); return shell; };
  const shells = async (computer, shellOf) => (await blockersOf({}, revision(computer), {}, { offers: [{ id: "pi", available: true }], ...(shellOf ? { shellOf } : {}) })).filter((one) => one.field.startsWith("definition.tools")).map((one) => [one.field, one.tool]);
  // Mode 2, no computer: bash runs on Archil's serverless exec; the background tools still run in a box alone.
  assert.deepEqual(await shells({ kind: "none" }, at("local")), [["definition.tools[2]", "bash_background"]]);
  // A place alone is asked as no computer.
  assert.deepEqual(await shells(undefined, at("local")), [["definition.tools[2]", "bash_background"]]);
  assert.deepEqual(asked, [{ kind: "none" }, { kind: "none" }]);
  // A desktop whose provider mounts the folder: its place reads runner, so a shell there would share the folder with the
  // runner-only tools (browser's downloads): refused as before, not let by this check.
  assert.deepEqual(await shells({ kind: "desktop", provider: "docker" }, at("computer")), [["definition.tools[1]", "bash"], ["definition.tools[2]", "bash_background"]]);
  // Mode 1, no computer, and a check that asks nothing: no shell at all, in the words it always had.
  for (const shellOf of [at("none"), undefined]) {
    const refused = (await blockersOf({}, revision({ kind: "none" }), {}, { offers: [{ id: "pi", available: true }], ...(shellOf ? { shellOf } : {}) })).filter((one) => one.field.startsWith("definition.tools"));
    assert.deepEqual(refused.map((one) => one.tool), ["bash", "bash_background"]);
    assert.match(refused[0].message, /^bash runs only in a box, and this agent's place is the runner, which has no shell \(a shell needs a sandbox computer\), /);
  }
});

test("a web tool on a picked keyed provider with no key is a blocker that names the key it needs: Firecrawl's for firecrawl, Parallel's for parallel, so a client links its key row", async () => {
  const { blockersOf } = await import("../dist/runnable.js");
  const revision = { kind: "agentic", instructions: "Answer.", tools: ["web_search", "web_fetch"] };
  const missing = async (env, provider) => (await blockersOf(env, revision, { web_search: { provider }, web_fetch: { provider } }, { offers: [{ id: "pi", available: true }] })).filter((one) => one.field.startsWith("definition.tools")).map((one) => [one.missing?.tool, one.missing?.vars]);
  assert.deepEqual(await missing({}, "firecrawl"), [["web_search", ["FIRECRAWL_API_KEY"]], ["web_fetch", ["FIRECRAWL_API_KEY"]]]);
  assert.deepEqual(await missing({ PARALLEL_API_KEY: "not-a-secret" }, "firecrawl"), [["web_search", ["FIRECRAWL_API_KEY"]], ["web_fetch", ["FIRECRAWL_API_KEY"]]], "Parallel's key never stands in");
  assert.deepEqual(await missing({}, "parallel"), [["web_search", ["PARALLEL_API_KEY"]], ["web_fetch", ["PARALLEL_API_KEY"]]]);
  assert.deepEqual(await missing({ FIRECRAWL_API_KEY: "not-a-secret" }, "firecrawl"), [], "with its key, nothing blocks");
});
