// workflowIssues and readWorkflowRun (workflow-run.ts): what a save of a workflow revision would refuse, each issue at its node's path, and
// the warning for a call node whose tool the revision's tools do not list, which its run binds anyway. The cases read the issues and
// warnings it answers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { parsePointerWarning } from "@parcha/agentrun-dsl";
import { readWorkflowRun, workflowIssues, WorkflowRunUnread } from "../dist/workflow-run.js";

const TOOLS = ["stock.check", "prices.quote", "prices.slow_quote"];
function workflowDoc() {
  const quote = (label, tool) => ({ node: "call", label, via: "tool", tool, args: { sku: "{sku}" }, out: "Quote", as: "quote", deadline_s: 20 });
  return {
    v: 2, name: "stock-and-quote",
    schemas: {
      In: { type: "object", additionalProperties: false, required: ["sku", "amount"], properties: { sku: { type: "string" }, amount: { type: "number", minimum: 0, maximum: 1000 } } },
      Stock: { type: "object", required: ["tier"], properties: { tier: { enum: ["fast", "slow"] } } },
      Quote: { type: "object", required: ["price"], properties: { price: { type: "number" } } },
    },
    input: { schemaId: "In" },
    output: { schemaId: "Quote", path: "quote" },
    root: {
      node: "chain",
      steps: [
        { node: "call", label: "stock", via: "tool", tool: "stock.check", args: { sku: "{sku}" }, out: "Stock", as: "stock", deadline_s: 20 },
        { node: "route", label: "by tier", valuePath: "stock.tier", branches: { fast: { body: quote("quote fast", "prices.quote") }, slow: { body: quote("quote slow", "prices.slow_quote") } } },
      ],
    },
  };
}
const codes = async (workflow, tools) => (await workflowIssues(workflow, tools)).issues.map(({ path, code }) => [path, code]);

test("a valid workflow whose tools list every call node's tool has no issue; undefined tools list every tool", async () => {
  assert.deepEqual(await codes(workflowDoc(), TOOLS), []);
  assert.deepEqual(await codes(workflowDoc(), [...TOOLS, "other.tool"]), []);
  assert.deepEqual(await codes(workflowDoc()), []);
});

test("a malformed workflow is an issue at the node's path, and its message quotes none of its values", async () => {
  const malformed = workflowDoc();
  malformed.root.steps[0] = { ...malformed.root.steps[0], label: "Private label", out: "PrivateSchema" };
  const { issues } = await workflowIssues(malformed, TOOLS);
  assert.deepEqual(issues.map(({ path, code }) => [path, code]), [["/root/steps/0", "SCHEMA_UNKNOWN"]]);
  assert.deepEqual(await codes("not a workflow", TOOLS), [["", "NODE_FIELD_INVALID"]]);
});

test("a call node whose tool the revision's tools do not list is a TOOL_NOT_LISTED warning at its tool's pointer, never an issue: its run binds it anyway", async () => {
  assert.deepEqual(await workflowIssues(workflowDoc(), ["stock.check", "prices.quote"]), {
    issues: [],
    warnings: ['TOOL_NOT_LISTED at /root/steps/1/branches/slow/body/tool: call node "quote slow" uses the tool prices.slow_quote, which the revision\'s tools do not list; its run binds it anyway'],
  });
  const none = await workflowIssues(workflowDoc(), []);
  assert.deepEqual(none.issues, []);
  assert.deepEqual(none.warnings.map((warning) => { const { code, pointer } = parsePointerWarning(warning) ?? {}; return [code, pointer]; }), [
    ["TOOL_NOT_LISTED", "/root/steps/0/tool"],
    ["TOOL_NOT_LISTED", "/root/steps/1/branches/fast/body/tool"],
    ["TOOL_NOT_LISTED", "/root/steps/1/branches/slow/body/tool"],
  ]);
  // An MCP tool is held to the agent's tool settings, which say on their own whether its step may call it.
  const app = workflowDoc();
  app.root.steps[0] = { ...app.root.steps[0], tool: "mcp:slack/SLACK_SEND_MESSAGE" };
  assert.deepEqual((await workflowIssues(app, ["prices.quote", "prices.slow_quote"])).warnings, []);
  // A branch's name may hold ": ": the pointer through it reads back whole.
  const colon = workflowDoc();
  colon.root.steps[1].branches = { fast: colon.root.steps[1].branches.fast, "tier: slow": colon.root.steps[1].branches.slow };
  const [warning] = (await workflowIssues(colon, ["stock.check", "prices.quote"])).warnings;
  assert.equal(parsePointerWarning(warning)?.pointer, "/root/steps/1/branches/tier: slow/body/tool", warning);
  // A workflow the DSL refuses answers its issues alone: no tool is checked against the list.
  const malformed = workflowDoc();
  malformed.root.steps[0].out = "PrivateSchema";
  const refused = await workflowIssues(malformed, []);
  assert.deepEqual([refused.issues.map(({ path, code }) => [path, code]), refused.warnings], [[["/root/steps/0", "SCHEMA_UNKNOWN"]], []]);
});

test("what the durable runner refuses before any step is an issue too: two nodes on one label", async () => {
  const twice = workflowDoc();
  twice.root.steps[1].label = "Private label";
  twice.root.steps[0].label = "Private label";
  const { issues } = await workflowIssues(twice, TOOLS);
  // At the second node's pointer, so an editor draws it on that node.
  assert.deepEqual(issues.map(({ path, code }) => [path, code]), [["/root/steps/1", "DUPLICATE_LABEL"]]);
  // A label repeated inside a route's branch is at that node's own pointer.
  const nested = workflowDoc();
  nested.root.steps[1].branches.slow.body.label = "stock";
  assert.deepEqual(await codes(nested, TOOLS), [["/root/steps/1/branches/slow/body", "DUPLICATE_LABEL"]]);
});

test("a run in the driver's keyed layout is not read here, and a read with no journal or context is refused in words", async () => {
  // A journal whose driver document is in the keyed layout, as a host that opts into layout v4 writes it.
  const storage = {
    findDocument: async (query) => ({ id: query.kind }),
    document: async (id) => ({ value: id === "agentrun.driver" ? { state: { schema: "agentrun.frozen_run.v4" } } : {} }),
    task: async () => undefined,
  };
  const revision = { id: "rev-1", kind: "workflow", body: { workflow: workflowDoc() } };
  await assert.rejects(readWorkflowRun({ runId: "run-1", storage, revision }, { context: BACKGROUND_CONTEXT }), (error) => error instanceof WorkflowRunUnread && /keyed layout/.test(error.message));
  await assert.rejects(readWorkflowRun({ runId: "run-1", revision }, { context: BACKGROUND_CONTEXT }), WorkflowRunUnread);
  await assert.rejects(readWorkflowRun({ runId: "run-1", storage, revision }), WorkflowRunUnread);
});
