// A save's warning on a fal tool held to its listed models (tool_settings.fal.only_listed) that lists none: the tool makes
// no job and the agent's package can't be exported. It is said wherever the revision grants fal as its run's tools
// resolve (tools.ts grantedTools: a workflow's tools with those its nodes name), and never where fal is not granted. A
// workflow node can't name fal today (its save is refused), so a workflow grants it through its tools alone.
import assert from "node:assert/strict";
import { test } from "node:test";
import { retried, serve } from "./support.mjs";

const FIELD = "definition.tool_settings.fal.only_listed";
const held = (body) => (body.warnings ?? []).filter((w) => w.field === FIELD);
// A workflow whose one model node names `tools`: its run binds them whether the definition's tools list them or not.
const flow = (tools) => ({
  v: 2, name: "make-one",
  schemas: {
    In: { type: "object", required: ["prompt"], properties: { prompt: { type: "string" } } },
    Out: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } },
  },
  input: { schemaId: "In" },
  output: { schemaId: "Out", path: "made" },
  root: { node: "chain", steps: [{ node: "agent", label: "make", instructions: "Make the picture the prompt asks for.", out: "Out", as: "made", tools }] },
});

test("a save warns of only_listed with no models where the revision grants fal, a workflow's included, and not where it doesn't", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t, { runner: false, env: { ...process.env, AGENT_MODEL_BASE_URL: "https://gw.example" } });
  const save = async (definition) => {
    const saved = await retried(api)("POST", "/agents", { definition });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    return saved.body;
  };
  const settings = { fal: { only_listed: true } };

  const agentic = await save({ id: "held-agentic", name: "held-agentic", instructions: "Make it.", tools: ["read", "fal"], tool_settings: settings });
  assert.equal(held(agentic).length, 1, JSON.stringify(agentic.warnings));

  const workflow = await save({ id: "held-flow", name: "held-flow", workflow: flow(["web_search"]), tools: ["fal"], tool_settings: settings });
  assert.equal(held(workflow).length, 1, `a workflow granting fal: ${JSON.stringify(workflow.warnings)}`);
  const plainFlow = await save({ id: "plain-flow", name: "plain-flow", workflow: flow(["web_search"]), tools: [], tool_settings: settings });
  assert.deepEqual(held(plainFlow), [], JSON.stringify(plainFlow.warnings));
  const named = await retried(api)("POST", "/agents", { definition: { id: "named-flow", name: "named-flow", workflow: flow(["fal"]), tools: [], tool_settings: settings } });
  assert.deepEqual([named.status, named.body.error?.fields?.[0]?.field], [422, "definition.workflow"], "a model node naming fal is refused, so no saved workflow grants fal through its nodes");

  const ungranted = await save({ id: "not-granted", name: "not-granted", instructions: "Read it.", tools: ["read"], tool_settings: settings });
  assert.deepEqual(held(ungranted), [], JSON.stringify(ungranted.warnings));
});
