// The agent body validator (store/agent-body.ts): everything the old validator
// accepted it accepts — harness, tool settings, place, content-addressed skills, a default cap, the learning switch.
// The agent-level argument pin is NOT handled here: agents-store.ts checks and keeps it through tool-plane's pinIssues +
// canonicalToolSettings (the one copy). Tested on bodyOf directly.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { AgentBodyInvalid, bodyOf, canonical, cliLearningOf } from "../dist/store/agent-body.js";

const refused = (pattern) => (error) => error instanceof AgentBodyInvalid && (!pattern || pattern.test(error.message));
const A = { kind: "agentic", instructions: "Research the company.", skills: { "read/SKILL.md": "Read the site." }, tools: ["read"] };
const WF = { kind: "workflow", workflow: { v: 1, name: "flow", steps: [] }, tools: ["read"] };
const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");

test("the skills are content-addressed in the body, their texts kept beside it; the input is checked before anything is returned", () => {
  const { body, skills } = bodyOf(A);
  assert.equal(body.skills["read/SKILL.md"], sha("Read the site."));
  assert.match(body.skills["read/SKILL.md"], /^[0-9a-f]{64}$/);
  assert.deepEqual(skills, { "read/SKILL.md": "Read the site." });
  assert.throws(() => bodyOf({ ...A, skills: { "../x": "no" } }), refused(/skill path/));
  assert.throws(() => bodyOf({ ...A, skills: { "read/SKILL.md": 3 } }), refused(/skill is not text/));
  assert.throws(() => bodyOf({ kind: "agentic", instructions: 3 }), refused(/instructions/));
  assert.throws(() => bodyOf({ kind: "other" }), refused());
  assert.throws(() => bodyOf({ ...A, tools: ["read", "read"] }), refused(/tools/));
});

test("a revision keeps the harness it names, in its body; a harness that is not an id is refused", () => {
  assert.equal("harness" in bodyOf(A).body, false, "no harness named, none kept");
  assert.equal(bodyOf({ ...A, harness: "claude-agent" }).body.harness, "claude-agent");
  assert.equal(bodyOf({ ...WF, harness: "codex" }).body.harness, "codex");
  for (const harness of ["", "Claude", "claude agent", 3]) assert.throws(() => bodyOf({ ...A, harness }), refused(/harness/), String(harness));
});

test("CLI enrollment bindings accept registered native runtime strings without coercing other values", () => {
  const binding = { connection_id: "connection-1", project: "/fixture/project" };
  for (const runtime of ["codex", "claude-code"]) {
    const cli_learning = { ...binding, runtime };
    assert.deepEqual(cliLearningOf({ cli_learning }), cli_learning);
    assert.deepEqual(bodyOf({ ...A, cli_learning }).body.cli_learning, cli_learning);
  }
  for (const runtime of [["codex"], { toString: () => "codex" }, "codex-cli", "claude-agent", "external", "toString", "__proto__", null]) {
    const cli_learning = { ...binding, runtime };
    assert.equal(cliLearningOf({ cli_learning }), undefined, "only a registered native runtime string forms a binding");
    assert.throws(() => bodyOf({ ...A, cli_learning }), refused(/cli_learning/));
  }
});

test("tool settings are kept as the caller made them canonical (bodyOf keeps them as given); an empty map keeps none; a non-object is refused", () => {
  // bodyOf keeps tool settings as given: the caller (agents-store.ts) has already checked and made them canonical through
  // tool-plane's one copy (settingsIssues + canonicalToolSettings), which the agents-store tests exercise.
  assert.equal("toolSettings" in bodyOf({ ...A, toolSettings: {} }).body, false, "an empty map is no setting");
  const given = { web_fetch: { provider: "parallel" }, web_search: { provider: "exa-keyless" } };
  assert.deepEqual(bodyOf({ ...A, toolSettings: given }).body.toolSettings, given, "kept as given");
  assert.deepEqual(bodyOf({ ...WF, toolSettings: { web_fetch: { provider: "parallel" } } }).body.toolSettings, { web_fetch: { provider: "parallel" } }, "a workflow revision has them too");
  for (const toolSettings of ["parallel", 7, []]) assert.throws(() => bodyOf({ ...A, toolSettings }), refused(/tool settings/), JSON.stringify(toolSettings));
});

test("a revision keeps the place it names, {mode, box?}; one that names none keeps none; a place that is not {mode, box?} of ids is refused", () => {
  assert.equal("place" in bodyOf(A).body, false, "no place named, none kept");
  assert.deepEqual(bodyOf({ ...A, place: { mode: "runner" } }).body.place, { mode: "runner" }, "a place with no box keeps none");
  assert.deepEqual(bodyOf({ ...A, place: { box: "docker", mode: "sandbox" } }).body.place, { mode: "sandbox", box: "docker" });
  for (const place of ["runner", null, {}, { mode: "Runner" }, { mode: "sandbox", box: "" }, { mode: "sandbox", box: 3 }, { mode: "runner", home: "x" }]) {
    assert.throws(() => bodyOf({ ...A, place }), refused(/place/), JSON.stringify(place));
  }
});

test("a revision keeps the computers it names, a list of {kind, provider?, image?, gpu?}; one with no image keeps none, so its body (and id) is as before", () => {
  assert.deepEqual(bodyOf({ ...A, computers: [{ kind: "desktop", provider: "orgo" }] }).body.computers, [{ kind: "desktop", provider: "orgo" }]);
  assert.deepEqual(bodyOf({ ...A, computers: [{ image: "windows", provider: "orgo", kind: "desktop" }] }).body.computers, [{ kind: "desktop", provider: "orgo", image: "windows" }]);
  for (const computer of [{ kind: "desktop", provider: "orgo", image: "" }, { kind: "desktop", provider: "orgo", image: " windows" }, { kind: "desktop", provider: "orgo", image: 3 }, { kind: "desktop", provider: "orgo", os: "windows" }]) {
    assert.throws(() => bodyOf({ ...A, computers: [computer] }), refused(/computer/), JSON.stringify(computer));
  }
});

test("a revision's computer keeps a sandbox's gpu, {type, count}: a GPU type name and a whole count from 1; anything else is refused", () => {
  assert.deepEqual(bodyOf({ ...A, computers: [{ kind: "sandbox", provider: "daytona", gpu: { count: 2, type: "H100" } }] }).body.computers, [{ kind: "sandbox", provider: "daytona", gpu: { type: "H100", count: 2 } }]);
  assert.deepEqual(bodyOf({ ...A, computers: [{ kind: "sandbox", provider: "daytona" }] }).body.computers, [{ kind: "sandbox", provider: "daytona" }], "no gpu named, none kept");
  for (const gpu of ["H100", null, { type: "H100" }, { type: "", count: 1 }, { type: "H 100", count: 1 }, { type: "H100", count: 0 }, { type: "H100", count: 1.5 }, { type: "H100", count: 1, region: "earth" }]) {
    assert.throws(() => bodyOf({ ...A, computers: [{ kind: "sandbox", provider: "daytona", gpu }] }), refused(/gpu is not \{type, count\}/), JSON.stringify(gpu));
  }
  assert.deepEqual(bodyOf({ ...A, computers: [{ gpu: { type: "H100", count: 1 }, image: "cuda", provider: "daytona", kind: "sandbox" }] }).body.computers, [{ kind: "sandbox", provider: "daytona", image: "cuda", gpu: { type: "H100", count: 1 } }], "an image and GPUs both kept, in the body's order");
  assert.throws(() => bodyOf({ ...A, computers: [{ kind: "sandbox", provider: "daytona", region: "earth" }] }), refused(/not \{kind, provider\?, image\?, gpu\?, persistent\?, surface\?, exec\?, record\?\}/));
});

test("a revision's computer keeps persistent, a boolean; anything else is refused, and none named keeps none", () => {
  assert.deepEqual(bodyOf({ ...A, computers: [{ kind: "desktop", provider: "orgo", persistent: true }] }).body.computers, [{ kind: "desktop", provider: "orgo", persistent: true }]);
  assert.deepEqual(bodyOf({ ...A, computers: [{ kind: "desktop", provider: "orgo" }] }).body.computers, [{ kind: "desktop", provider: "orgo" }]);
  for (const persistent of ["yes", 1, null]) {
    assert.throws(() => bodyOf({ ...A, computers: [{ kind: "desktop", provider: "orgo", persistent }] }), refused(/persistent a boolean/), JSON.stringify(persistent));
  }
});

test("a revision's computer keeps surface (code or tools) and exec (a boolean); anything else is refused, and none named keeps none", () => {
  assert.deepEqual(bodyOf({ ...A, computers: [{ kind: "phone", provider: "phone-harness", surface: "code", exec: false }] }).body.computers, [{ kind: "phone", provider: "phone-harness", surface: "code", exec: false }]);
  assert.deepEqual(bodyOf({ ...A, computers: [{ kind: "desktop", provider: "e2b", surface: "tools" }] }).body.computers, [{ kind: "desktop", provider: "e2b", surface: "tools" }]);
  for (const surface of ["both", "", 1, null]) {
    assert.throws(() => bodyOf({ ...A, computers: [{ kind: "desktop", provider: "e2b", surface }] }), refused(/surface code or tools/), JSON.stringify(surface));
  }
  for (const exec of ["no", 0, null]) {
    assert.throws(() => bodyOf({ ...A, computers: [{ kind: "desktop", provider: "e2b", exec }] }), refused(/exec a boolean/), JSON.stringify(exec));
  }
});

test("a revision's computer keeps record, a boolean; anything else is refused, and none named keeps none", () => {
  assert.deepEqual(bodyOf({ ...A, computers: [{ kind: "phone", provider: "phone-harness", record: true }] }).body.computers, [{ kind: "phone", provider: "phone-harness", record: true }]);
  assert.deepEqual(bodyOf({ ...A, computers: [{ kind: "desktop", provider: "e2b", record: false }] }).body.computers, [{ kind: "desktop", provider: "e2b", record: false }]);
  assert.equal("record" in bodyOf({ ...A, computers: [{ kind: "desktop", provider: "e2b" }] }).body.computers[0], false);
  for (const record of ["yes", 1, null]) {
    assert.throws(() => bodyOf({ ...A, computers: [{ kind: "desktop", provider: "e2b", record }] }), refused(/record a boolean/), JSON.stringify(record));
  }
});

test("a revision keeps a default spend cap, and the learning switch, when they are set; bad values are refused; a cap mode is not kept", () => {
  assert.equal(bodyOf({ ...A, maxCostUsd: 2.5 }).body.maxCostUsd, 2.5);
  // One cap mode, the worst case: a capMode handed in (an old caller's) is never kept in the body.
  assert.equal("capMode" in bodyOf({ ...A, maxCostUsd: 2.5, capMode: "strict" }).body, false);
  assert.equal(bodyOf({ ...A, learning: false }).body.learning, false);
  assert.equal("learning" in bodyOf(A).body, false);
  for (const maxCostUsd of [0, -1, "2", Number.NaN]) assert.throws(() => bodyOf({ ...A, maxCostUsd }), refused(/maxCostUsd/), String(maxCostUsd));
  assert.throws(() => bodyOf({ ...A, learning: "yes" }), refused(/learning/));
  // An object is on with the loop's numbers: kept in one order, a bad one refused.
  assert.deepEqual(Object.entries(bodyOf({ ...A, learning: { agree_min: 0.9, compile_after: 5 } }).body.learning), [["compile_after", 5], ["agree_min", 0.9]]);
  for (const learning of [{ compile_after: 0 }, { agree_min: 2 }, { alone_min: Number.NaN }, { other: 1 }]) assert.throws(() => bodyOf({ ...A, learning }), refused(/learning\./), JSON.stringify(learning));
});

test("bodyOf keeps a tool setting's pin as given (the caller made it canonical); it does not reimplement the pin check", () => {
  // The pin's own check and canonical form are tool-plane's (settingsIssues + canonicalToolSettings), called by
  // agents-store.ts; bodyOf keeps what it is handed. Its acceptance and "equal pins = one revision" are in agents-store.test.
  const given = { "mcp:github/pr_review": { pin: { body: "lgtm", event: "APPROVE" } } };
  assert.deepEqual(bodyOf({ ...A, toolSettings: given }).body.toolSettings, given, "the pin is kept as given");
  void canonical;
});
