import { describe, expect, it } from "vitest";
import { FIELD_PLACEHOLDERS, freshName, insert, placeholderNode, requiredFields } from "@dsl/edit";
import { workflowGraph } from "@dsl/graph";
import { parsePointerWarning } from "@dsl/pointer-warning";
import { WORKFLOW_NODE_KINDS } from "@dsl/vocabulary";
import { insertPoints, issueMarks } from "@/workflow-ui/lib/canvas";
import { commit, observe, redo, startHistory, undo } from "@/workflow-ui/lib/history";
import { PALETTE } from "@/workflow-ui/lib/palette";
import { lineCol, parseWithSpans, spanOf } from "@/workflow-ui/lib/workflowDoc";

// The canvas's pure parts: the history of the document's text, the palette's kinds and the nodes it inserts, the insert
// points of a document, and the node each issue of the server's is drawn on.

describe("the canvas's history", () => {
  it("goes back and forth over the exact texts it was given", () => {
    let h = startHistory(`{"a": 1}`);
    h = commit(h, "{\n  \"a\": 2\n}");
    h = commit(h, "{\n  \"a\": 3\n}");
    h = undo(h);
    expect(h.present).toBe("{\n  \"a\": 2\n}");
    h = undo(h);
    expect(h.present).toBe(`{"a": 1}`);
    expect(undo(h)).toBe(h);
    h = redo(redo(h));
    expect(h.present).toBe("{\n  \"a\": 3\n}");
    expect(redo(h)).toBe(h);
  });
  it("takes a commit of the text it holds as no step, and drops what was undone when a new edit comes", () => {
    let h = startHistory("one");
    expect(commit(h, "one")).toBe(h);
    h = undo(commit(commit(h, "two"), "three"));
    h = commit(h, "four");
    expect(h.future).toEqual([]);
    expect(undo(h).present).toBe("two");
  });
  it("keeps a run of typing between two canvas edits as one step, so undo never loses what was typed", () => {
    let h = commit(startHistory("a"), "b");
    h = observe(h, "b1");
    h = observe(h, "b12");
    h = observe(h, "b123");
    h = commit(h, "c");
    expect(undo(h).present).toBe("b123");
    expect(undo(undo(h)).present).toBe("b");
    expect(undo(undo(undo(h))).present).toBe("a");
    expect(observe(h, "c")).toBe(h);
  });
  it("takes a change the host makes, not typed in the text, as a step of its own", () => {
    let h = commit(startHistory("a"), "b");
    h = observe(h, "c", false);
    h = observe(h, "d", false);
    expect(undo(h).present).toBe("c");
    expect(undo(undo(h)).present).toBe("b");
  });
  it("forgets the oldest steps past its limit", () => {
    let h = startHistory("0");
    for (let i = 1; i <= 5; i++) h = commit(h, String(i), 3);
    expect(h.past).toEqual(["2", "3", "4"]);
  });
});

const code = (label: string) => ({ node: "code", label, code: "(s) => s" });
const flow = (root: unknown) => ({ v: 2, name: "t", root });

describe("the palette", () => {
  // The palette inserts @dsl/edit's placeholderNode: these pin the names and fields the canvas gets from it.
  it("names a new node with no name a workflow already starts with, passes into a child, or ends on", () => {
    // The input's properties are the state the run starts with: an agent named after one would overwrite it.
    const withInput = { v: 2, name: "t", input: { schemaId: "In" }, schemas: { In: { type: "object", properties: { agent: { type: "string" } } } }, root: code("a") };
    expect(placeholderNode(withInput, "agent").label).toBe("agent_2");
    // A child workflow starts with the keys its parent passes in, and its own input's properties, whether or not it
    // holds a node yet.
    const child = (root?: unknown) => ({ v: 2, name: "t", root: { node: "workflow", label: "sub", input: { agent: "{a}" }, out: "o",
      workflow: { v: 2, name: "c", input: { schemaId: "CIn" }, schemas: { CIn: { type: "object", properties: { agent_2: {} } } }, ...(root ? { root } : {}) } } });
    expect(placeholderNode(child(code("b")), "agent").label).toBe("agent_3");
    expect(placeholderNode(child(), "agent").label).toBe("agent_3");
    // The output path's head is the key the workflow answers with.
    expect(placeholderNode({ v: 2, name: "t", output: { schemaId: "Out", path: "agent.text" }, root: code("a") }, "agent").label).toBe("agent_2");
  });
  it("offers the vocabulary's kinds but the containers, which wrapping makes", () => {
    const offered = PALETTE.flatMap((g) => g.kinds);
    expect(offered.length).toBeGreaterThan(0);
    for (const kind of offered) expect(WORKFLOW_NODE_KINDS as readonly string[]).toContain(kind);
    for (const container of ["chain", "map", "parallel", "loop", "route", "workflow"]) expect(offered).not.toContain(container);
    expect([...offered, "chain", "map", "parallel", "loop", "route", "workflow"].sort()).toEqual([...WORKFLOW_NODE_KINDS].sort());
  });
  it("makes each kind's node with its required fields only, a fresh name, each other field's placeholder, and room for the structure guard", () => {
    const doc = flow({ node: "chain", steps: [code("code"), code("start")] });
    const kinds = PALETTE.flatMap((g) => g.kinds);
    expect(kinds.length).toBeGreaterThan(0);
    for (const kind of kinds) {
      const node = placeholderNode(doc, kind);
      expect(Object.keys(node).sort(), kind).toEqual(requiredFields({ node: kind }).sort());
      expect(node.label, kind).toBe(freshName(doc, kind));
      if (kind === "code") expect(node.label).toBe("code_2");
      for (const [field, value] of Object.entries(node)) {
        if (field === "node" || field === "label" || field === "as") continue;
        expect(FIELD_PLACEHOLDERS[field], `${kind}.${field}`).toBeDefined();
        expect(value, `${kind}.${field}`).toEqual(FIELD_PLACEHOLDERS[field]);
      }
      // A report or an artifact is the root chain's last step; every other kind goes anywhere.
      expect(() => insert(doc, "/root", "steps", 2, node), kind).not.toThrow();
    }
  });
});

describe("the insert points", () => {
  it("are before each step, after a chain's last, around a node alone in its slot, and in an empty slot", () => {
    const doc = flow({ node: "chain", steps: [code("a"), { node: "map", label: "m", itemsPath: "items", as: "out", body: code("b") }, { node: "chain", steps: [] }] });
    const points = insertPoints(doc, workflowGraph(doc).nodes);
    const seen = points.map((p) => `${p.where} ${p.at} -> ${p.parentPath} ${p.slot} ${p.index}`);
    expect(seen).toEqual([
      "before /root/steps/0 -> /root steps 0",
      "before /root/steps/1 -> /root steps 1",
      "before /root/steps/1/body -> /root/steps/1 body 0",
      "after /root/steps/1/body -> /root/steps/1 body 1",
      "before /root/steps/2 -> /root steps 2",
      "in /root/steps/2 -> /root/steps/2 steps 0",
      "after /root/steps/2 -> /root steps 3",
    ]);
    expect(new Set(points.map((p) => p.key)).size).toBe(points.length);
  });
});

describe("the issues drawn on nodes", () => {
  it("go to the deepest node whose path holds the issue's, on a whole segment", () => {
    const paths = ["/root", ...Array.from({ length: 11 }, (_, i) => `/root/steps/${i}`)];
    const marks = issueMarks([
      { path: "/root/steps/10/code", message: "ten", severity: "error" },
      { path: "/root/steps/1", message: "one", severity: "warning" },
      { path: "/root/steps/1/as", message: "one again", severity: "error" },
      { path: "", message: "the document", severity: "error" },
    ], paths);
    expect(marks).toEqual({
      "/root/steps/10": { severity: "error", messages: ["ten"] },
      "/root/steps/1": { severity: "error", messages: ["one", "one again"] },
    });
  });
  it("take an issue in a schema to each node that asks or writes that schema, as the issue names the node", () => {
    const judge = { node: "judge", label: "judge", state: { x: "{a}" }, out: "Judge", as: "judge" };
    const verified = { node: "extract", label: "pull", instructions: "Pull it.", out: "Pulled", verify: { out: "Judge" } };
    const doc = { ...flow({ node: "chain", steps: [code("a"), judge, verified, code("b")] }), schemas: { Judge: { type: "object" }, Pulled: { type: "object" } } };
    const paths = workflowGraph(doc).nodes.map((n) => n.path);
    // As the DSL gives it: at the schema, the node in its words.
    const marks = issueMarks([
      { path: "/schemas/Judge", message: 'root.steps[1] (judge): schema "Judge": property "question": a question needs a description (its instructions)', severity: "error" },
      { path: "/root/steps/1", message: "interpolates {nosuch.thing}", severity: "warning" },
    ], paths, doc);
    expect(marks).toEqual({
      "/root/steps/1": { severity: "error", messages: ['root.steps[1] (judge): schema "Judge": property "question": a question needs a description (its instructions)', "interpolates {nosuch.thing}"] },
      "/root/steps/2": { severity: "error", messages: ['root.steps[1] (judge): schema "Judge": property "question": a question needs a description (its instructions)'] },
    });
    // A child workflow's own schema of the same name is another schema: the parent's issue is not on the child's judge,
    // and the child's issue (under its invocation's `workflow`) is on the child's judge alone.
    const child = { v: 2, name: "c", schemas: { Judge: { type: "object" } }, root: { node: "chain", steps: [judge] } };
    const nested = { ...doc, root: { node: "chain", steps: [code("a"), judge, { node: "workflow", label: "w", as: "w", out: "Pulled", input: {}, workflow: child }] } };
    const nestedPaths = workflowGraph(nested).nodes.map((n) => n.path);
    expect(Object.keys(issueMarks([{ path: "/schemas/Judge", message: "parent", severity: "error" }], nestedPaths, nested))).toEqual(["/root/steps/1"]);
    expect(Object.keys(issueMarks([{ path: "/root/steps/2/workflow/schemas/Judge", message: "child", severity: "error" }], nestedPaths, nested))).toEqual(["/root/steps/2/workflow/root/steps/0"]);
    // A schema no node names is on none; a schema's id is unescaped from its pointer.
    expect(issueMarks([{ path: "/schemas/Unused", message: "x", severity: "error" }], paths, doc)).toEqual({});
    const slashed = { ...doc, schemas: { "a/b": { type: "object" } }, root: { node: "chain", steps: [{ ...judge, out: "a/b" }] } };
    expect(Object.keys(issueMarks([{ path: "/schemas/a~1b/properties/q", message: "x", severity: "error" }], workflowGraph(slashed).nodes.map((n) => n.path), slashed))).toEqual(["/root/steps/0"]);
  });
  it("take the server's TOOL_NOT_LISTED warning to its call node, and its line to the node's `tool`", () => {
    const call = { node: "call", label: "summary", via: "tool", tool: "llm", args: { prompt: "hi" }, as: "summary", deadline_s: 60 };
    const doc = flow({ node: "chain", steps: [code("a"), call] });
    const text = JSON.stringify(doc, null, 2);
    // As POST /workflows/validate writes it for a call node whose tool the revision's tools leave out.
    const at = parsePointerWarning('TOOL_NOT_LISTED at /root/steps/1/tool: call node "summary" uses the tool llm, which the revision\'s tools do not list; its run binds it anyway');
    expect(at).toMatchObject({ code: "TOOL_NOT_LISTED", pointer: "/root/steps/1/tool" });
    const marks = issueMarks([{ path: at!.pointer, message: at!.message, severity: "warning" }], workflowGraph(doc).nodes.map((n) => n.path));
    expect(Object.keys(marks)).toEqual(["/root/steps/1"]);
    const parsed = parseWithSpans(text);
    if (!parsed.ok) throw new Error("no parse");
    const { line } = lineCol(text, spanOf(parsed.spans, at!.pointer)!.start);
    expect(text.split("\n")[line - 1].trim()).toBe('"tool": "llm",');
  });
});
