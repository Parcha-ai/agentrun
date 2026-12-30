// `subagents: {enabled, max_depth, max_threads}` (subagents/1, subagents-setting.ts): read per field from the run's start,
// then the agent's revision, then the server's default (on, depth 1, 4 at once; AGENTRUN_SUBAGENTS_DEFAULT=off turns the
// default off). A definition and a run's start take it, refusing a bad value by field; the launch keeps it; capabilities
// say which pane CLIs honour it. No key, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agent, scratch, serve, whenFree, withEnv } from "./support.mjs";

const { claimSubagents, harnessSubagents, resolveSubagents, serverSubagents, subagentsCapability, subagentsIssues, SUBAGENTS_DEFAULT } = await import("../dist/subagents-setting.js");
const { factsOf, harnessIds } = await import("../dist/harness-table.js");
const { readLaunchBody, launchBody } = await import("../dist/run-launch.js");

const reasons = (issues) => issues.map((issue) => [issue.field, issue.reason]);

test("the default is on, depth 1, four at once; the operator's AGENTRUN_SUBAGENTS_DEFAULT=off turns only `enabled` off", () => {
  assert.deepEqual(SUBAGENTS_DEFAULT, { enabled: true, max_depth: 1, max_threads: 4 });
  assert.deepEqual(resolveSubagents(undefined, undefined, {}), { enabled: true, maxDepth: 1, maxThreads: 4 });
  for (const off of ["off", "OFF", "0", "false"]) assert.deepEqual(serverSubagents({ AGENTRUN_SUBAGENTS_DEFAULT: off }), { enabled: false, max_depth: 1, max_threads: 4 }, off);
  for (const on of ["on", "1", "", "anything"]) assert.equal(serverSubagents({ AGENTRUN_SUBAGENTS_DEFAULT: on }).enabled, true, on);
});

test("each field is the run's, else the revision's, else the server's", () => {
  const offEnv = { AGENTRUN_SUBAGENTS_DEFAULT: "off" };
  assert.deepEqual(resolveSubagents(undefined, { max_threads: 2 }, {}), { enabled: true, maxDepth: 1, maxThreads: 2 }, "the revision's thread cap, the server's switch");
  assert.deepEqual(resolveSubagents(undefined, { enabled: true }, serverSubagents(offEnv)), { enabled: true, maxDepth: 1, maxThreads: 4 }, "a revision turns on what the server's default leaves off");
  assert.deepEqual(resolveSubagents({ enabled: false }, { enabled: true, max_threads: 2 }, {}), { enabled: false, maxDepth: 1, maxThreads: 2 }, "the run turns off what its revision turns on, its other fields kept");
  assert.deepEqual(resolveSubagents({ max_threads: 8 }, { max_threads: 2 }, serverSubagents(offEnv)), { enabled: false, maxDepth: 1, maxThreads: 8 }, "the run's thread cap over its revision's");
  assert.deepEqual(resolveSubagents({}, {}, {}), { enabled: true, maxDepth: 1, maxThreads: 4 }, "an empty setting is the next place's");
  assert.deepEqual(resolveSubagents({ enabled: "no" }, { max_threads: 99 }, {}), { enabled: true, maxDepth: 1, maxThreads: 4 }, "a value that is not a checked setting counts as unset");
});

test("a bad setting is refused field by field: wrong_type, not_allowed, not_an_option", () => {
  assert.deepEqual(subagentsIssues({ enabled: true, max_depth: 1, max_threads: 16 }, "subagents"), []);
  assert.deepEqual(reasons(subagentsIssues(true, "subagents")), [["subagents", "wrong_type"]]);
  assert.deepEqual(reasons(subagentsIssues({ enabled: "yes", max_depth: 1.5, max_threads: "4" }, "subagents")), [["subagents.enabled", "wrong_type"], ["subagents.max_depth", "wrong_type"], ["subagents.max_threads", "wrong_type"]]);
  assert.deepEqual(reasons(subagentsIssues({ max_depth: 2, max_threads: 0 }, "subagents")), [["subagents.max_depth", "not_an_option"], ["subagents.max_threads", "not_an_option"]]);
  assert.deepEqual(reasons(subagentsIssues({ max_threads: 17 }, "subagents")), [["subagents.max_threads", "not_an_option"]]);
  assert.deepEqual(reasons(subagentsIssues({ depth: 1 }, "definition.subagents")), [["definition.subagents.depth", "not_allowed"]]);
  assert.deepEqual(subagentsCapability({}), { default: { enabled: true, max_depth: 1, max_threads: 4 }, max_depth: 1, max_threads: 16, panes: ["codex", "claude"], harnesses: [] });
});

test("a headless harness runs its own sub-agents only where the operator lists it and its adapter runs them", () => {
  const able = { subagents: { stopsOne: true, limits: { number: true, depth: false } } };
  const listed = { AGENTRUN_SUBAGENTS_HARNESSES: "made-up, other" };
  assert.equal(harnessSubagents(listed, "made-up", able), true);
  assert.equal(harnessSubagents(listed, "made-up", {}), false, "its adapter runs none");
  assert.equal(harnessSubagents(listed, "made", able), false);
  assert.equal(harnessSubagents({}, "made-up", able), false, "off until the operator lists it, whatever the default says");
  const ids = harnessIds({});
  assert.ok(ids.some((id) => factsOf({}, id)?.subagents), "a built-in harness could run its own");
  for (const env of [{}, { AGENTRUN_SUBAGENTS_HARNESSES: "" }, { AGENTRUN_SUBAGENTS_HARNESSES: " , " }, { AGENTRUN_SUBAGENTS_DEFAULT: "on" }])
    assert.deepEqual(ids.filter((id) => harnessSubagents(env, id, factsOf(env, id))), [], `none with ${JSON.stringify(env)}`);
});

test("the launch keeps the run's setting and reads it back; a hand-written bad one reads as none", () => {
  const base = { input: { content: "hi" }, title: "hi", place: { mode: "runner" } };
  assert.deepEqual(readLaunchBody(launchBody({ ...base, subagents: { enabled: false } })).subagents, { enabled: false });
  assert.equal(readLaunchBody(launchBody(base)).subagents, undefined);
  assert.equal(readLaunchBody({ ...launchBody(base), subagents: { max_threads: 0 } }).subagents, undefined);
  assert.deepEqual([launchBody({ ...base, subagentsOffered: true }), {}].map((body) => readLaunchBody({ ...launchBody(base), ...body }).subagentsOffered), [true, undefined]);
  assert.deepEqual(readLaunchBody(launchBody({ ...base, subagentsDefault: { enabled: false, max_depth: 1, max_threads: 4 } })).subagentsDefault, { enabled: false, max_depth: 1, max_threads: 4 });
});

test("a claim resolves over the server's default its launch carries, not its runner's environment: a runner configured apart follows the server", () => {
  const off = { AGENTRUN_SUBAGENTS_DEFAULT: "off" };
  assert.deepEqual(claimSubagents({ subagentsDefault: serverSubagents(off) }, undefined, {}), { enabled: false, maxDepth: 1, maxThreads: 4 }, "the server said off; the runner's environment says nothing");
  assert.deepEqual(claimSubagents({ subagentsDefault: serverSubagents({}) }, undefined, off), { enabled: true, maxDepth: 1, maxThreads: 4 }, "the server said on; the runner's off is not read");
  assert.deepEqual(claimSubagents({}, undefined, off), { enabled: false, maxDepth: 1, maxThreads: 4 }, "an older launch with none: the runner's environment, as before");
  assert.deepEqual(claimSubagents({ subagents: { enabled: true }, subagentsDefault: serverSubagents(off) }, { max_threads: 2 }, {}), { enabled: true, maxDepth: 1, maxThreads: 2 }, "the run's, then the revision's, over it");
  assert.deepEqual(resolveSubagents(undefined, undefined, { max_threads: 2 }), { enabled: true, maxDepth: 1, maxThreads: 2 }, "a partial default from another build: the rest is the built-in default's");
});

test("a definition and a run's start take subagents, refuse a bad one by field, and capabilities and the document say so", { timeout: 60_000 }, async (t) => {
  const { api, store } = await serve(t);
  const made = await whenFree(() => api("POST", "/agents", agent("helper", { subagents: { enabled: false, max_threads: 2 } })));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual((await api("GET", "/agents/helper")).body.definition.subagents, { enabled: false, max_threads: 2 });
  const edited = await api("PUT", "/agents/helper/definition", { definition: { name: "helper", instructions: "Again.", skills: [], tools: [] } }, { "if-match": made.headers.get("etag") });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.deepEqual((await api("GET", "/agents/helper")).body.definition.subagents, { enabled: false, max_threads: 2 }, "an edit that leaves it out keeps it");

  const refusedDefinition = await api("POST", "/agents", agent("bad-helper", { subagents: { max_depth: 3 } }));
  assert.equal(refusedDefinition.status, 422, JSON.stringify(refusedDefinition.body));
  assert.deepEqual(reasons(refusedDefinition.body.error.fields), [["definition.subagents.max_depth", "not_an_option"]]);

  for (const [subagents, field, reason] of [[{ max_threads: 0 }, "subagents.max_threads", "not_an_option"], [{ on: true }, "subagents.on", "not_allowed"], ["on", "subagents", "wrong_type"]]) {
    const sent = await api("POST", "/agents/helper/runs", { input: { content: "hi" }, subagents });
    assert.equal(sent.status, 422, JSON.stringify([subagents, sent.body]));
    assert.deepEqual(reasons(sent.body.error.fields), [[field, reason]]);
  }
  const started = await api("POST", "/agents/helper/runs", { input: { content: "hi" }, subagents: { enabled: true } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const launch = readLaunchBody((await store.runs.launch(started.body.run_id)).body);
  assert.deepEqual([launch.subagents, launch.subagentsDefault], [{ enabled: true }, { enabled: true, max_depth: 1, max_threads: 4 }], "the run's setting, and the server's default its claims resolve over");

  assert.deepEqual((await api("GET", "/capabilities")).body.features.subagents, { default: { enabled: true, max_depth: 1, max_threads: 4 }, max_depth: 1, max_threads: 16, panes: ["codex", "claude"], harnesses: [] });
  const doc = (await api("GET", "/openapi.json")).body;
  for (const schema of ["RunCreate", "RunCreateInline", "DefinitionInput"]) assert.equal(doc.components.schemas[schema].properties.subagents?.["x-agentrun-serve"], "subagents/1", schema);
  assert.equal(doc.components.schemas.Features.properties.subagents?.["x-agentrun-serve"], "subagents/1");
});

test("a run's launch says whether the server let its harness have sub-agents as it started", { timeout: 60_000 }, async (t) => {
  for (const [listed, harness, allowed] of [["codex", "codex", true], ["codex", undefined, undefined], ["", "codex", undefined]]) {
    withEnv(t, { AGENTRUN_SUBAGENTS_HARNESSES: listed, OPENAI_API_KEY: `not-a-secret-${"openai"}` });
    const { api, store } = await serve(t, { runner: false, ...(harness ? { faux: undefined } : {}) });
    const made = await whenFree(() => api("POST", "/agents", agent("helper", harness ? { harness, model: "openai/gpt-6.1-sol" } : {})));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const started = await api("POST", "/agents/helper/runs", { input: { content: "hi" } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    assert.equal(readLaunchBody((await store.runs.launch(started.body.run_id)).body).subagentsOffered, allowed, `${listed} ${harness}`);
  }
});

test("a template's update in place keeps the owner's sub-agents when its package leaves them out", { timeout: 60_000 }, async (t) => {
  const root = join(await scratch(t), "templates");
  mkdirSync(join(root, "helper"), { recursive: true });
  writeFileSync(join(root, "helper", "agent.md"), "---\nname: helper\nversion: 1.0.0\ndescription: Helps.\ntools: []\n---\nHelp.\n");
  const { api } = await serve(t, { templates: root, runner: false });
  const made = await whenFree(() => api("POST", "/templates/helper/apply", { parameters: {} }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const id = made.body.agent_id;
  const { version: _version, ...definition } = (await api("GET", `/agents/${id}`)).body.definition;
  const off = await api("PUT", `/agents/${id}/definition`, { definition: { ...definition, subagents: { enabled: false } } });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  const update = await api("POST", "/templates/helper/apply", { parameters: {}, agent_id: id });
  assert.equal(update.status, 200, JSON.stringify(update.body));
  assert.deepEqual((await api("GET", `/agents/${id}`)).body.definition.subagents, { enabled: false }, "the owner's off, not the server's default");
});
