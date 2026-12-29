// Saves, validation and capabilities agree with the tools the runner binds for a workflow model node.
import assert from "node:assert/strict";
import { test } from "node:test";
import { answerFlow, flowAgent, serve } from "./support.mjs";

const { nodeToolUnboundText } = await import("../dist/runner/workflow-spec.js");

/** The claim's reason for `tool`, as its refusal and a save's both say it. */
const reasonFor = (tool) => `A workflow's model node names ${tool}, which the runner does not bind for a model node yet (it needs the run's workspace or computer)`;
/** A save's refusal of a model node naming `tool`. */
const savedWords = (tool) => `${reasonFor(tool)}; a workflow's model nodes take read, web_fetch, web_search here.`;

/** answerFlow with its one step an agent node naming `tools`. */
const agentFlow = (tools) => {
  const flow = answerFlow();
  flow.root.steps[0] = { node: "agent", label: "answer", instructions: "Answer the question.", tools, out: "Answer", as: "answer" };
  return flow;
};

test("the claim's words are unchanged: its reason, then that the run cannot start", () => {
  assert.equal(nodeToolUnboundText("write"), `${reasonFor("write")}; this run cannot start here.`);
});

test("capabilities offer a workflow's model node read and the web tools but no file writes", async (t) => {
  const { api } = await serve(t);
  const caps = (await api("GET", "/capabilities")).body;
  assert.deepEqual(caps.workflows.node_tools, ["read", "web_fetch", "web_search"]);
  const files = caps.tools.filter((tool) => ["read", "write", "edit"].includes(tool.name));
  assert.deepEqual(files.map((tool) => [tool.name, tool.nodes]), [["read", true], ["write", false], ["edit", false]]);
  assert.deepEqual(caps.tools.filter((tool) => tool.nodes).map((tool) => tool.name), caps.workflows.node_tools, "the per-tool flag and the list are one set");
});

test("a workflow whose agent node names write or edit is refused at save in the claim's reason; validate says the same, and nothing is saved", async (t) => {
  const { api } = await serve(t);
  for (const tool of ["write", "edit"]) {
    const saved = await api("POST", "/agents", flowAgent(`flow-${tool}`, agentFlow([tool])));
    assert.equal(saved.status, 422, `${tool}: ${JSON.stringify(saved.body)}`);
    assert.deepEqual(saved.body.error.fields.map((f) => [f.field, f.reason, f.message]), [["definition.workflow", "not_an_option", savedWords(tool)]]);
    assert.equal((await api("GET", `/agents/flow-${tool}`)).status, 404, "nothing saved");
    const checked = await api("POST", "/workflows/validate", { workflow: agentFlow([tool]) });
    assert.deepEqual(checked.body, { ok: false, issues: [{ path: "", code: "NOT_RUNNABLE_HERE", message: savedWords(tool) }], warnings: checked.body.warnings }, JSON.stringify(checked.body));
  }
  // A name the catalog does not hold is no workspace tool: the generic words, naming the set.
  const typo = await api("POST", "/agents", flowAgent("flow-typo", agentFlow(["web_fecth"])));
  assert.equal(typo.status, 422, JSON.stringify(typo.body));
  assert.deepEqual(typo.body.error.fields.map((f) => f.message), ["A workflow's model nodes get the tools read, web_fetch, web_search here; this workflow also names web_fecth."]);
});

test("a workflow whose agent node names web_fetch still saves", async (t) => {
  const { api } = await serve(t);
  const saved = await api("POST", "/agents", flowAgent("fetching", agentFlow(["web_fetch"])));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const checked = await api("POST", "/workflows/validate", { workflow: agentFlow(["web_fetch", "web_search"]) });
  assert.deepEqual([checked.body.ok, checked.body.issues], [true, []], JSON.stringify(checked.body));
});

test("a stored revision naming write, saved before this check, is refused at its run's start in the same words, no run made", async (t) => {
  const server = await serve(t);
  await server.store.agents.create({ id: "stored", name: "stored" }, { id: "stored-rev", kind: "workflow", body: { workflow: agentFlow(["write"]) } });
  const started = await server.api("POST", "/agents/stored/runs", { input: { question: "What is six times seven?" } });
  assert.deepEqual([started.status, started.body.error?.code], [409, "agent_not_runnable"], JSON.stringify(started.body));
  assert.deepEqual(started.body.error.details.unbound, ["write"]);
  assert.ok(started.body.error.message.includes(savedWords("write")), started.body.error.message);
  assert.deepEqual((await server.api("GET", "/runs")).body.runs, []);
});
