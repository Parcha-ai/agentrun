// A step that reads a key no earlier step writes (an `as` renamed under it, say), checked with no run input: validate
// warns, naming the code and the node's JSON Pointer, from the keys the input schema declares; the save takes the
// workflow with the same warning, since an input schema that allows extra properties lets a real input carry the key; a run's start checks its
// real input and refuses one that does not carry it, as before.
import assert from "node:assert/strict";
import { test } from "node:test";
import { flowAgent, serve } from "./support.mjs";

const renamed = () => ({
  v: 2, name: "renamed",
  schemas: {
    In: { type: "object", required: ["question"], properties: { question: { type: "string" } } },
    Llm: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
  },
  input: { schemaId: "In" },
  output: { schemaId: "Llm", path: "reply" },
  root: { node: "chain", steps: [
    { node: "call", label: "ask", via: "tool", tool: "llm", args: { prompt: "{question}" }, out: "Llm", as: "answer2", deadline_s: 60 },
    { node: "call", label: "reply", via: "tool", tool: "llm", args: { prompt: "Rewrite: {answer.text}" }, out: "Llm", as: "reply", deadline_s: 60 },
  ] },
});
const WARNING = 'STATE_PATH_UNPRODUCED at /root/steps/1: root.steps[1] (reply): interpolates {answer.text} but no upstream node produces "answer"';

test("a stored file artifact with no producer names the missing file at launch", async () => {
  const { inputIssuesOf } = await import("../dist/routes/run-input.js");
  const workflow = renamed();
  workflow.root.steps = [{ node: "artifact", label: "invoice", type: "pdf", path: "out/invoice.pdf" }];
  workflow.output = { schemaId: "Llm", path: "artifact" };
  const [problem] = await inputIssuesOf({ kind: "workflow", body: { workflow } }, { question: "Do not echo this input." });
  assert.match(problem.message, /out\/invoice.pdf/);
  assert.doesNotMatch(problem.message, /Do not echo/);

  workflow.root.steps[0].requires = ["approval"];
  const issues = await inputIssuesOf({ kind: "workflow", body: { workflow } }, { question: "Ready?" });
  assert.equal(issues.filter(issue => issue.message.includes("out/invoice.pdf")).length, 1);
  assert.ok(issues.some(issue => issue.message.includes("STATE_PATH_UNPRODUCED")));
});

test("a stored file artifact whose path holds a placeholder names that path at launch", async () => {
  const { inputIssuesOf } = await import("../dist/routes/run-input.js");
  const workflow = renamed();
  workflow.root.steps = [
    { node: "call", label: "render", via: "shell", command: "render", as: "render", produces: ["out/{name}.pdf"], deadline_s: 5 },
    { node: "artifact", label: "invoice", type: "pdf", path: "out/{name}.pdf" },
  ];
  workflow.output = { schemaId: "Llm", path: "artifact" };
  const issues = await inputIssuesOf({ kind: "workflow", body: { workflow } }, { question: "Do not echo this input.", name: "acme" });
  assert.deepEqual(issues.map(issue => issue.message), ['The artifact\'s path "out/{name}.pdf" holds a placeholder, which is never filled in. Name the fixed file an earlier shell call produces.']);
});

test("validate warns on a read of a key no earlier step writes, the save takes the workflow, and the start with the real input refuses it", async (t) => {
  const { api } = await serve(t);
  const checked = await api("POST", "/workflows/validate", { workflow: renamed(), tools: ["llm"] });
  assert.equal(checked.status, 200, JSON.stringify(checked.body));
  assert.deepEqual([checked.body.ok, checked.body.issues, checked.body.warnings], [true, [], [WARNING]], JSON.stringify(checked.body));
  // Asked as a save asks (no tools), the same.
  assert.deepEqual((await api("POST", "/workflows/validate", { workflow: renamed() })).body.warnings, [WARNING]);
  const saved = await api("POST", "/agents", flowAgent("renamed", renamed(), { tools: ["llm"] }));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  // The save answers validate's warning too, at its node under definition.workflow.
  assert.deepEqual(saved.body.warnings.filter((w) => w.code), [{ field: "definition.workflow/root/steps/1", reason: "invalid", code: "STATE_PATH_UNPRODUCED", message: WARNING.slice(WARNING.indexOf(": ") + 2) }], JSON.stringify(saved.body.warnings));
  // The start checks the real input: one without `answer` is refused before anything runs, at the step that reads it.
  const refused = await api("POST", "/agents/renamed/runs", { input: { question: "What is it?" } });
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, "input_invalid");
  assert.equal(refused.body.error.message, "the workflow does not take this input: STATE_PATH_UNPRODUCED at /root/steps/1");
  assert.deepEqual(refused.body.error.fields.map((f) => f.field), ["input at /root/steps/1"]);
  assert.deepEqual((await api("GET", "/runs")).body.runs, [], "a refused start makes no run");
});

test("a workflow whose steps read only declared keys and earlier writes has no reference warning", async (t) => {
  const { api } = await serve(t);
  const fixed = renamed();
  fixed.root.steps[0].as = "answer";
  const checked = await api("POST", "/workflows/validate", { workflow: fixed, tools: ["llm"] });
  assert.deepEqual([checked.body.ok, checked.body.issues, checked.body.warnings ?? []], [true, [], []], JSON.stringify(checked.body));
});

test("a closed input makes a stale reference an error at check and save", async (t) => {
  const { api } = await serve(t);
  const workflow = renamed();
  workflow.schemas.In.additionalProperties = false;
  const checked = await api("POST", "/workflows/validate", { workflow, tools: ["llm"] });
  assert.equal(checked.body.ok, false);
  assert.equal(checked.body.issues[0].code, "STATE_PATH_UNPRODUCED");
  assert.equal(checked.body.issues[0].path, "/root/steps/1");
  const save = await api("POST", "/agents", flowAgent("stale", workflow, { tools: ["llm"] }));
  assert.equal(save.status, 422, JSON.stringify(save.body));
});

test("a missing output behind parallel code steps blocks saving until a patch supplies it", async (t) => {
  const { api } = await serve(t);
  const workflow = renamed();
  workflow.schemas.In.additionalProperties = false;
  const first = { node: "code", label: "first", code: "s => ({ copy: s.question })" };
  const last = { node: "code", label: "last", code: "s => ({ text: s.question })" };
  workflow.root.steps = [{ node: "parallel", label: "pair", branches: [first, last] }];
  const check = async () => (await api("POST", "/workflows/validate", { workflow })).body;
  const save = async () => api("POST", "/agents", flowAgent("pair", workflow));
  const broken = await check();
  assert.equal(broken.ok, false);
  assert.equal(broken.issues[0].code, "STATE_PATH_UNPRODUCED");
  assert.match(broken.issues[0].message, /reply/);
  assert.equal((await save()).status, 422);
  last.code = "s => ({ reply: { text: s.question } })";
  assert.equal((await check()).ok, true);
  const saved = await save();
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
});
