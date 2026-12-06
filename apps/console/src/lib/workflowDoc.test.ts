import { describe, expect, it } from "vitest";
import { kybWorkflow } from "@/demo/dwf/workflows";
import { DECISION_STARTER } from "./decisionStarter";
import { WORKFLOW_STARTER } from "./workflowStarter";
import { isDecisionWorkflow, lineCol, lintWorkflow, nodeAtOffset, nodeMeta, parseWithSpans, spanOf, workflowShape } from "@/workflow-ui/lib/workflowDoc";
import { workflowGraph } from "@dsl/graph";
import { drawnNodeCount, nodesWord } from "@/workflow-ui/lib/wfGraph";

describe("parseWithSpans", () => {
  it("parses as JSON.parse does, with each value's span by its pointer", () => {
    const text = JSON.stringify(kybWorkflow, null, 2);
    const r = parseWithSpans(text);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toEqual(JSON.parse(text));
    const s = r.spans.get("/root/steps/2/label")!;
    expect(text.slice(s.start, s.end)).toBe('"cross-check"');
    expect(r.spans.get("/root/steps/3/branches/approve/body")).toBeDefined();
  });
  it("names where the JSON breaks", () => {
    const text = '{\n  "v": 2,\n  "name": "x"\n  "root": {}\n}';
    const r = parseWithSpans(text);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(lineCol(text, r.error.offset)).toEqual({ line: 4, col: 3 });
    expect(r.error.message).toMatch(/expected , or }/);
  });
  it("refuses a trailing comma and a raw line break in a string", () => {
    expect(parseWithSpans('{"a": [1, 2,]}').ok).toBe(false);
    expect(parseWithSpans('{"a": "x\ny"}').ok).toBe(false);
  });
  it("finds the innermost node under an offset, and the nearest span of a pointer", () => {
    const text = JSON.stringify(kybWorkflow, null, 2);
    const r = parseWithSpans(text);
    if (!r.ok) throw new Error("no parse");
    const at = text.indexOf('"cross-check"');
    expect(nodeAtOffset(r.spans, ["/root", "/root/steps/2"], at)).toBe("/root/steps/2");
    expect(spanOf(r.spans, "/root/steps/2/not-there")).toEqual(r.spans.get("/root/steps/2"));
  });
});

describe("nodeMeta", () => {
  it("reads a decision node's provider, model, questions and images from the workflow", () => {
    const m = nodeMeta(kybWorkflow, "/root/steps/1/branches/0");
    expect(m).toMatchObject({ decision: true, provider: "parallel", model: "standard", web: true });
    expect(m.questions!.map((q) => q.id)).toEqual(["registered", "active", "name_matches"]);
    expect(nodeMeta(kybWorkflow, "/root/steps/1/branches/1").images).toEqual(["<cert>"]);
    expect(nodeMeta(kybWorkflow, "/root/steps/3")).toMatchObject({ decision: true, provider: "jev", unsure: { branch: "review", gte: 0.75 } });
    expect(nodeMeta(kybWorkflow, "/root/steps/0")).toEqual({ decision: false, tool: "pdf_pages" });
  });
  it("reads the engine's graph-node questions, and an ask predicate as a decision", () => {
    const m = nodeMeta({ root: { node: "escalate", label: "x", when: { predicate: "ask" } } }, "/root", { questions: [{ id: "holds", type: "noul", instructions: "Is it?" }] });
    expect(m).toMatchObject({ decision: true, provider: "jev", questions: [{ id: "holds", type: "noul", text: "Is it?" }] });
  });
  it("prefers what the graph node carries", () => {
    expect(nodeMeta(kybWorkflow, "/root/steps/2", { provider: "openrouter", model: "liquid/d1" })).toMatchObject({ provider: "openrouter", model: "liquid/d1" });
  });
});

describe("lintWorkflow", () => {
  it("finds nothing in a well-formed workflow", () => {
    expect(lintWorkflow(kybWorkflow)).toEqual([]);
  });
  it("names a missing output", () => {
    const { output: _o, ...w } = kybWorkflow;
    expect(lintWorkflow(w).map((i) => i.message)).toEqual([expect.stringMatching(/needs an output/)]);
  });
  it("names an unknown kind, a missing schema, an unseen image token, an OpenRouter node with no model", () => {
    const w = structuredClone(kybWorkflow) as unknown as { root: { steps: Record<string, unknown>[] } };
    w.root.steps[0] = { node: "fetch", label: "x" };
    w.root.steps[2] = { ...w.root.steps[2], out: "Nope", provider: "openrouter" };
    (w.root.steps[1] as { branches: Record<string, unknown>[] }).branches[1] = { node: "judge", label: "look", state: {}, images: { "<cert>": "{x}" }, out: "CertLook", as: "look" };
    const issues = lintWorkflow(w).map((i) => `${i.path}: ${i.message}`);
    expect(issues).toEqual(expect.arrayContaining([
      expect.stringMatching(/^\/root\/steps\/0\/node: "fetch" is not a node kind/),
      expect.stringMatching(/^\/root\/steps\/2\/out: no schema "Nope"/),
      expect.stringMatching(/^\/root\/steps\/2: an openrouter decision names its model/),
      expect.stringMatching(/^\/root\/steps\/1\/branches\/1\/images\/<cert>: the image token/),
    ]));
  });
  it("warns of a label two nodes of one workflow use, not of one two child workflows each use: a run names a child's steps <child>/<step>", () => {
    const child = (label: string, inner: string[]) => ({ node: "workflow", label, input: {}, out: "Any", as: `${label}_out`,
      workflow: { v: 2, name: label, root: { node: "chain", steps: inner.map((l) => ({ node: "code", label: l, code: "s => s" })) } } });
    const doc = (...steps: unknown[]) => ({ v: 2, name: "t", schemas: { Any: { type: "object" } }, output: { schemaId: "Any", path: "one_out" }, root: { node: "chain", steps } });
    const issues = (w: unknown) => lintWorkflow(w).map((i) => `${i.path}: ${i.message}`);
    expect(issues(doc(child("one", ["same"]), child("two", ["same"])))).toEqual([]);
    expect(issues(doc(child("one", ["same", "same"]), child("two", ["one"])))).toEqual([
      '/root/steps/0/workflow/root/steps/1/label: the label "same" is also used at /root/steps/0/workflow/root/steps/0; receipts name nodes by label',
    ]);
    expect(issues(doc(child("one", ["a"]), child("one", ["b"])))).toEqual([
      '/root/steps/1/label: the label "one" is also used at /root/steps/0; receipts name nodes by label',
    ]);
  });
});

describe("isDecisionWorkflow", () => {
  it("is a decision where the workflow decides and runs no agent or code: the starter decision, not the starter workflow", () => {
    expect(isDecisionWorkflow(DECISION_STARTER)).toBe(true);
    expect(isDecisionWorkflow(WORKFLOW_STARTER)).toBe(false);
  });
  it("is no decision once an agent or code node runs beside the question, or where nothing decides", () => {
    const withAgent = { ...DECISION_STARTER, root: { node: "chain", steps: [...DECISION_STARTER.root.steps, { node: "agent", label: "write", instructions: "Write it up." }] } };
    expect(isDecisionWorkflow(withAgent)).toBe(false);
    const withCode = { ...DECISION_STARTER, root: { node: "chain", steps: [...DECISION_STARTER.root.steps, { node: "code", label: "sum", source: "return 1" }] } };
    expect(isDecisionWorkflow(withCode)).toBe(false);
    expect(isDecisionWorkflow({ v: 2, name: "x", root: { node: "escalate", label: "stop", summary: "Stop." } })).toBe(false);
    expect(isDecisionWorkflow(undefined)).toBe(false);
  });
});

describe("workflowShape", () => {
  it("counts the nodes the editor counts: the drawn ones, never a chain that only holds steps", () => {
    // Blank: one agent step in a chain. The list said "2 nodes" where the editor said "1 node".
    expect(workflowShape(WORKFLOW_STARTER)).toMatch(/^1 node · /);
    for (const w of [WORKFLOW_STARTER, kybWorkflow]) expect(workflowShape(w).split(" · ")[0]).toBe(nodesWord(drawnNodeCount(workflowGraph(w))));
  });
});
