// An agent saved asking to learn (learning: true, or the loop's object) on a server whose learning switch is off
// (--learning off, AGENTRUN_SERVE_LEARNING=off): the save still answers 201 (200 for an edit) and keeps learning as the
// definition says, and its `warnings` say at `definition.learning` (reason not_allowed) that this server's runs learn
// nothing until the switch is on; every later read of the agent says the same in its `learning` block. No such warning
// with the switch on, nor for a definition that does not ask to learn.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agent, scratch, serve } from "./support.mjs";

const SYSTEM = new URL("./fixtures/faux-system.mjs", import.meta.url).pathname;
const { learningOffWords } = await import("../dist/refusal-words.js");
const learningWarnings = (body) => (body?.warnings ?? []).filter((w) => w.field === "definition.learning");
const WARNING = { field: "definition.learning", reason: "not_allowed", message: learningOffWords };

test("learning: true under the server's learning off is saved (201, reads back learning) with a warning at definition.learning that names the switch", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t, { faux: SYSTEM, learning: "off" });
  assert.equal((await api("GET", "/capabilities")).body.features.learning, "off");
  const made = await api("POST", "/agents", agent("muted", { learning: true, instructions: "Answer the question." }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.definition.learning, true, "reads back as learning");
  const read = (await api("GET", "/agents/muted")).body;
  assert.equal(read.definition.learning, true, "and so does a read");
  // Every later read says it isn't learning, in the warning's words.
  assert.deepEqual(read.learning, { on: false, reason: "learning_off", message: learningOffWords }, JSON.stringify(read.learning));
  assert.deepEqual(learningWarnings(made.body), [WARNING], JSON.stringify(made.body.warnings));
  assert.match(learningOffWords, /--learning/);
  assert.match(learningOffWords, /AGENTRUN_SERVE_LEARNING/);
  // The loop's object asks to learn too (learnsOf), and is warned the same.
  const loop = await api("POST", "/agents", agent("muted-loop", { learning: { compile_after: 5 }, instructions: "Answer the question." }));
  assert.equal(loop.status, 201, JSON.stringify(loop.body));
  assert.deepEqual(learningWarnings(loop.body), [WARNING], JSON.stringify(loop.body.warnings));
  assert.deepEqual((await api("GET", "/agents/muted-loop")).body.learning, { on: false, reason: "learning_off", message: learningOffWords });
  // An SDK agent's runs learn by the same rule (learningStartFor), so its save is warned too.
  const sdk = await api("POST", "/agents", { definition: { id: "muted-sdk", name: "muted-sdk", instructions: "Keep the policy.", sdk: { runtime: "claude-agent-sdk" }, learning: true, tools: [] } });
  assert.equal(sdk.status, 201, JSON.stringify(sdk.body));
  assert.deepEqual(learningWarnings(sdk.body), [WARNING], JSON.stringify(sdk.body.warnings));
});

test("the same save with the server's learning on is 201 and has no learning warning", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t, { faux: SYSTEM });
  assert.equal((await api("GET", "/capabilities")).body.features.learning, "on");
  const made = await api("POST", "/agents", agent("learns", { learning: true, instructions: "Answer the question." }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(made.body.warnings, [], JSON.stringify(made.body.warnings));
});

test("under the server's learning off, a definition that leaves learning out or says false has no learning warning", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t, { faux: SYSTEM, learning: "off" });
  for (const [id, extra] of [["unset", {}], ["never", { learning: false }]]) {
    const made = await api("POST", "/agents", agent(id, { instructions: "Answer the question.", ...extra }));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.deepEqual(made.body.warnings, [], `${id}: ${JSON.stringify(made.body.warnings)}`);
  }
});

test("under the server's learning off, an edit (a new revision) that turns learning on answers 200 with the warning; one that turns it off again has none", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t, { faux: SYSTEM, learning: "off" });
  const made = await api("POST", "/agents", agent("later", { instructions: "Answer the question." }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(learningWarnings(made.body), []);
  const { version: _, ...current } = (await api("GET", "/agents/later")).body.definition;
  const on = await api("PUT", "/agents/later/definition", { definition: { ...current, learning: true } });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.equal(on.body.definition.learning, true);
  assert.deepEqual(learningWarnings(on.body), [WARNING], JSON.stringify(on.body.warnings));
  // An edit that leaves learning out keeps the agent's (learning: true), so it is warned again.
  const { version: __, learning: ___, ...kept } = (await api("GET", "/agents/later")).body.definition;
  const again = await api("PUT", "/agents/later/definition", { definition: { ...kept, instructions: "Answer, edited." } });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.definition.learning, true);
  assert.deepEqual(learningWarnings(again.body), [WARNING], JSON.stringify(again.body.warnings));
  const off = await api("PUT", "/agents/later/definition", { definition: { ...kept, learning: false } });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.deepEqual(learningWarnings(off.body), [], JSON.stringify(off.body.warnings));
});

test("under the server's learning off, a template whose package says learning: true is applied (201, then 200 for an update in place) with the warning in the apply's warnings", { timeout: 120_000 }, async (t) => {
  const root = join(await scratch(t), "templates");
  mkdirSync(join(root, "learner"), { recursive: true });
  writeFileSync(join(root, "learner", "agent.md"), "---\nname: learner\nversion: 1.0.0\ndescription: Answers about a project.\ntools: []\nlearning: true\n---\nAnswer about the project.\n");
  const { api } = await serve(t, { faux: SYSTEM, learning: "off", templates: root, runner: false });
  const made = await api("POST", "/templates/learner/apply", { parameters: {} });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(learningWarnings(made.body), [WARNING], JSON.stringify(made.body.warnings));
  const update = await api("POST", "/templates/learner/apply", { parameters: {}, agent_id: made.body.agent_id });
  assert.equal(update.status, 200, JSON.stringify(update.body));
  assert.deepEqual(learningWarnings(update.body), [WARNING], JSON.stringify(update.body.warnings));
});
