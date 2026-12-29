// The harness a revision names: pi when it names none (and none stored, so older revisions read the same), one of
// pi, claude-agent and codex, or a 422. A harness this server does not run saves with a warning, and a run of it is
// refused 409 agent_not_runnable naming it, never run on pi instead. Capabilities lists each harness with whether it runs.
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { blockersOf } from "../dist/runnable.js";
import { agent, flowAgent, serve, withEnv } from "./support.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";

const storedBodies = (data) => {
  const db = new DatabaseSync(join(data, "store.sqlite"), { readOnly: true });
  try {
    return db.prepare("SELECT body FROM revisions").all().map((row) => JSON.parse(row.body));
  } finally {
    db.close();
  }
};

test("a definition that names no harness reads as pi, and naming pi stores nothing: the stored body is the same either way", async (t) => {
  const { api, data } = await serve(t);
  const plain = await api("POST", "/agents", agent("plain"));
  assert.equal(plain.status, 201, JSON.stringify(plain.body));
  assert.equal(plain.body.definition.harness, "pi");
  assert.deepEqual(plain.body.warnings, []);
  assert.equal((await api("POST", "/agents", agent("named", { harness: "pi" }))).body.definition.harness, "pi");
  assert.equal((await api("GET", "/agents/plain")).body.definition.harness, "pi");
  assert.equal((await api("GET", "/agents/plain/revisions")).body.revisions[0].definition.harness, "pi");
  assert.ok(storedBodies(data).every((body) => !("harness" in body)), "the default is never stored");
});

test("a harness the server does not know is a 422 on the field, and nothing is saved", async (t) => {
  const { api } = await serve(t);
  for (const harness of ["no-such-harness", "Pi", "", 3]) {
    const made = await api("POST", "/agents", agent(`bad-${String(harness).length}`, { harness }));
    assert.equal(made.status, 422, JSON.stringify(made.body));
    assert.ok(made.body.error.fields.some((i) => i.field === "definition.harness" && i.reason === "not_an_option"), JSON.stringify(made.body));
  }
  assert.equal((await api("GET", "/agents")).body.agents.length, 0);
});

test("a harness this server does not run saves with a warning on the field, and a run of it is a 409 agent_not_runnable naming it: nothing starts, nothing runs on pi", async (t) => {
  const { api, data } = await serve(t);
  for (const [id, body, harness] of [["claude", agent("claude", { harness: "claude-agent" }), "claude-agent"], ["flow", flowAgent("flow", undefined, { harness: "codex" }), "codex"]]) {
    const made = await api("POST", "/agents", body);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.definition.harness, harness);
    // A workflow on another harness also warns that its nodes run on pi only (runnable.ts).
    const warned = id === "flow" ? [["definition.harness", "not_set_up_here"], ["definition.workflow", "not_set_up_here"]] : [["definition.harness", "not_set_up_here"]];
    assert.deepEqual(made.body.warnings.map((w) => [w.field, w.reason]), warned);
    const run = await api("POST", `/agents/${id}/runs`, { input: id === "flow" ? { question: "q" } : { content: "hi" } });
    assert.equal(run.status, 409, JSON.stringify(run.body));
    assert.equal(run.body.error.code, "agent_not_runnable");
    assert.equal(run.body.error.details.harness, harness);
  }
  assert.deepEqual(storedBodies(data).map((body) => body.harness).sort(), ["claude-agent", "codex"]);
  assert.equal((await api("GET", "/runs")).body.runs.length, 0, "no run started");
});

test("capabilities lists each harness: pi runs here; claude-agent, codex and opencode say why not", async (t) => {
  const { api } = await serve(t);
  const { body } = await api("GET", "/capabilities");
  assert.deepEqual(body.harnesses.map((h) => [h.id, h.available, h.steer]), [["pi", true, true], ["claude-agent", false, true], ["codex", false, true], ["opencode", false, false]], "pi, claude-agent and codex take a message mid-turn");
  for (const h of body.harnesses.filter((h) => !h.available)) assert.match(h.reason, new RegExp(h.id));
});

test("an edit that names no harness keeps the agent's; one that names pi moves it to pi", async (t) => {
  const { api } = await serve(t);
  const made = await api("POST", "/agents", agent("kept", { harness: "claude-agent" }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const edit = (definition) => api("PUT", "/agents/kept/definition", { definition }, { "if-match": `"${current.revision}"` });
  let current = made.body;
  const kept = await edit({ instructions: "Answer briefly." });
  assert.equal(kept.status, 200, JSON.stringify(kept.body));
  assert.equal(kept.body.definition.harness, "claude-agent", "absent on an edit: unchanged");
  current = kept.body;
  const moved = await edit({ instructions: "Answer briefly.", harness: "pi" });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.definition.harness, "pi");
  current = moved.body;
  assert.equal((await edit({ instructions: "Answer at length." })).body.definition.harness, "pi", "and pi stays pi");
});

test("ask_person on a harness other than pi is bound there as on pi: no warning on the tool, and a run of it is refused only for its harness", async (t) => {
  const { api } = await serve(t);
  const made = await api("POST", "/agents", agent("asker", { harness: "codex", tools: ["read", "ask_person"] }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(made.body.warnings.map((w) => [w.field, w.reason]), [["definition.harness", "not_set_up_here"]], "only the harness, which this server does not run, is warned of");
  const run = await api("POST", "/agents/asker/runs", { input: { content: "hi" } });
  assert.deepEqual([run.status, run.body.error.code], [409, "agent_not_runnable"]);
  assert.deepEqual([run.body.error.details.unbound, run.body.error.details.harness], [[], "codex"], `refused for its harness, no tool unbound: ${JSON.stringify(run.body.error.details)}`);
  const onPi = await api("POST", "/agents", agent("pi-asker", { tools: ["ask_person"] }));
  assert.deepEqual(onPi.body.warnings, [], "on pi it is bound");
});

test("a workflow on a harness other than pi saves with a warning and its runs are refused naming the harness: it never runs on pi instead", async (t) => {
  const { api } = await serve(t, { harnessTable: fauxTable(new URL("./fixtures/faux-harness.mjs", import.meta.url).pathname) });
  const made = await api("POST", "/agents", flowAgent("flow-codex", undefined, { harness: "codex" }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(made.body.warnings.map((w) => [w.field, w.reason]), [["definition.workflow", "not_set_up_here"]]);
  const run = await api("POST", "/agents/flow-codex/runs", { input: { question: "q" } });
  assert.deepEqual([run.status, run.body.error?.code, run.body.error?.details?.harness], [409, "agent_not_runnable", "codex"], JSON.stringify(run.body));
  assert.equal((await api("GET", "/runs")).body.runs.length, 0);
});

test("a codex run refused for want of an OpenAI key says what codex needs, and never a key codex cannot run on", async (t) => {
  // A person's first codex agent on a server that holds an Anthropic key alone: codex's own words name its remedy; the
  // generic \"No model yet\" (ANTHROPIC_API_KEY, PARTICLE_API_KEY) would send them to set a key it never runs on.
  withEnv(t, { ANTHROPIC_API_KEY: "fake-test-key" }, ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "PARTICLE_API_KEY", "AGENTRUN_HARNESS_TABLE"]);
  const { api } = await serve(t, { faux: undefined });
  const made = await api("POST", "/agents", agent("coder", { harness: "codex" }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(made.body.warnings.map((w) => w.field), ["definition.harness"], "warned of its harness alone");
  const run = await api("POST", "/agents/coder/runs", { input: { content: "hi" } });
  assert.deepEqual([run.status, run.body.error?.code], [409, "agent_not_runnable"], JSON.stringify(run.body));
  assert.match(run.body.error.message, /codex needs OPENAI_API_KEY, OPENROUTER_API_KEY/);
  assert.doesNotMatch(run.body.error.message, /ANTHROPIC_API_KEY|PARTICLE_API_KEY|No model yet/, run.body.error.message);
});

test("a model its harness never runs is refused as that, never by asking for that model's key, which would not run it there", async (t) => {
  // codex with only an OpenAI key, on an Anthropic model: an Anthropic key would not make codex run it, so the words are
  // codex's own. The same for claude-agent on an OpenAI model with only an Anthropic key.
  withEnv(t, {}, ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "PARTICLE_API_KEY", "AGENTRUN_HARNESS_TABLE"]);
  const words = async (env, harness, model) => (await blockersOf({ ...process.env, ...env }, { kind: "agentic", instructions: "Answer.", harness, model })).map((b) => [b.field, b.message]);
  assert.deepEqual(await words({ OPENAI_API_KEY: "fake-test-key" }, "codex", "anthropic/claude-sonnet-5-5"), [["definition.model", "codex runs OpenAI models; the run's model is anthropic/claude-sonnet-5-5."]]);
  assert.deepEqual(await words({ ANTHROPIC_API_KEY: "fake-test-key" }, "claude-agent", "openai/gpt-6.1-sol"), [["definition.model", "claude-agent runs Anthropic models; the run's model is openai/gpt-6.1-sol."]]);
  // One it runs still says the key it lacks: OpenAI's model through OpenRouter, on codex with no OpenRouter key.
  const routed = await words({ OPENAI_API_KEY: "fake-test-key" }, "codex", "openrouter/openai/gpt-6.1-sol");
  assert.match(routed[0]?.[1] ?? "", /^No OpenRouter key here for openrouter\/openai\/gpt-6\.1-sol/, JSON.stringify(routed));
});

test("a harness is checked on the revision's own model, never refused for the server's default: claude-agent runs an Anthropic model on a server whose default is OpenAI", { timeout: 60_000 }, async (t) => {
  // Both providers configured (no real keys), the server's default model OpenAI's.
  withEnv(t, { AGENT_MODEL: "openai/gpt-6-luna", OPENAI_API_KEY: `not-a-secret-${"openai"}`, ANTHROPIC_API_KEY: `not-a-secret-${"anthropic"}` }, ["AGENT_MODEL_BASE_URL", "ANTHROPIC_BASE_URL", "AGENTRUN_HARNESS_TABLE"]);
  // A copy: serve checks a harness once per environment object, and process.env outlives this test.
  const env = { ...process.env };
  const revision = (model) => ({ kind: "agentic", instructions: "Answer.", harness: "claude-agent", ...(model ? { model } : {}) });
  assert.deepEqual(await blockersOf(env, revision("anthropic/claude-haiku-5-5")), [], "its own Anthropic model runs");
  const named = await blockersOf(env, revision("openai/gpt-6-luna"));
  assert.deepEqual(named.map((b) => [b.field, b.host]), [["definition.model", true]], "an OpenAI model it is given does not run");
  assert.match(named[0].message, /claude-agent runs Anthropic models; the run's model is openai\/gpt-6-luna/);
  assert.deepEqual(await blockersOf(env, revision(undefined)), [], "a model-less revision runs on the Anthropic model its key gives, never the server's OpenAI default");
});
