// An agent's default spend cap, through the API: a definition's max_cost_usd is kept with its revision and caps every run
// started without one of its own, a trigger's included, read when the firing starts; a run's own cap wins; leaving the
// field out of an edit never removes the cap, only 0 does; a workflow agent keeps one as an agentic agent does; and a
// trigger with no cap of its own needs the agent's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { agent, answerFlow, flowAgent, follow, serve, withEnv } from "./support.mjs";
import { fakeClock, firings, made, schedule } from "./trigger-support.mjs";

const { runRevision } = await import("../dist/default-tools.js");
const { readLaunchBody } = await import("../dist/run-launch.js");

const fields = (answer) => answer.body.error.fields.map((f) => [f.field, f.reason]);
// claude-agent and codex set up with dummy keys on a closed port, Codex's stand-in in place of its app server: a run
// starts and is cancelled; no request leaves the test.
const CODEX_STAND_IN = fileURLToPath(new URL("../../run-adapters-codex/test/fake-app-server.mjs", import.meta.url));
const HARNESSES = { ANTHROPIC_API_KEY: "not-a-secret", ANTHROPIC_BASE_URL: "http://127.0.0.1:9", OPENAI_API_KEY: "not-a-secret", OPENAI_BASE_URL: "http://127.0.0.1:9", AGENTRUN_CODEX_STANDIN: "1", AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [CODEX_STAND_IN] }) };
// Codex's own search runs on gpt-5.5 (not on a model its catalog runs in code mode: codex-search-models.test.mjs).
const onModel = (harness) => (harness === "codex" ? { model: "openai/gpt-5.5" } : {});
const HARNESS_NAMES = [...Object.keys(HARNESSES), "FIRECRAWL_API_KEY", "PARALLEL_API_KEY", "OPENROUTER_API_KEY"];

test("a definition's max_cost_usd is the agent's default cap: kept with its revision, read back, and used by a run started without one; a run's own wins", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t);
  const created = await api("POST", "/agents", agent("capped", { max_cost_usd: 0.5 }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal((await api("GET", "/agents/capped")).body.definition.max_cost_usd, 0.5, "read back");
  const byDefault = (await api("POST", "/agents/capped/runs", { input: { content: "Answer soon." } })).body;
  assert.equal(byDefault.cost.cap_usd, 0.5, "the agent's default");
  const own = (await api("POST", "/agents/capped/runs", { input: { content: "Answer soon." }, max_cost_usd: 2 })).body;
  assert.equal(own.cost.cap_usd, 2, "the run's own wins");
  await follow(api, byDefault.run_id, ["completed"]);
  await follow(api, own.run_id, ["completed"]);
  // An edit that leaves it out never removes a spend limit: the agent keeps its default, and the next run is capped by it.
  const edit = async (extra) => {
    const { max_cost_usd: _, version: __, ...definition } = (await api("GET", "/agents/capped")).body.definition;
    return api("PUT", "/agents/capped/definition", { definition: { ...definition, instructions: `Answer. ${Math.random()}`, ...extra } });
  };
  const kept = await edit({});
  assert.equal(kept.status, 200, JSON.stringify(kept.body));
  assert.equal((await api("GET", "/agents/capped")).body.definition.max_cost_usd, 0.5, "kept on an edit that leaves it out");
  const stillCapped = (await api("POST", "/agents/capped/runs", { input: { content: "Answer soon." } })).body;
  assert.equal(stillCapped.cost.cap_usd, 0.5);
  await follow(api, stillCapped.run_id, ["completed"]);
  // Only an explicit 0 clears it: no default, and the next run is uncapped.
  assert.equal((await edit({ max_cost_usd: 0 })).status, 200);
  assert.equal((await api("GET", "/agents/capped")).body.definition.max_cost_usd, undefined, "cleared by 0");
  const uncapped = (await api("POST", "/agents/capped/runs", { input: { content: "Answer soon." } })).body;
  assert.equal(uncapped.cost.cap_usd, null);
  await follow(api, uncapped.run_id, ["completed"]);
  // Refused: anything but a number of at least 0 (null included).
  for (const value of [-1, "1", null]) assert.deepEqual(fields(await api("POST", "/agents", agent(`bad-${String(value)}`, { max_cost_usd: value }))), [["definition.max_cost_usd", "wrong_type"]], String(value));
  // A workflow agent keeps a default cap as an agentic one does: each run started with none takes it.
  const flow = await api("POST", "/agents", flowAgent("flow", answerFlow(), { max_cost_usd: 1 }));
  assert.deepEqual(flow.body.error?.fields?.map((f) => [f.field, f.reason]) ?? [], []);
  assert.equal(flow.status, 201);
  assert.deepEqual([flow.body.definition.max_cost_usd, "cap_mode" in flow.body.definition], [1, false]);
  const flowRun = (await api("POST", "/agents/flow/runs", { input: { question: "What is six times seven?" } })).body;
  assert.deepEqual([flowRun.cost.cap_usd, "cap_mode" in flowRun, "overshoot_bound_usd" in flowRun.cost], [1, false, false], JSON.stringify(flowRun));
  // One cap mode, the worst case: cap_mode is no field, on a definition or a run start (422 not_allowed, nothing made).
  const moded = await api("POST", "/agents", flowAgent("flow-moded", answerFlow(), { max_cost_usd: 1, cap_mode: "strict" }));
  assert.deepEqual([moded.status, ...fields(moded)], [422, ["definition.cap_mode", "not_allowed"]], JSON.stringify(moded.body));
  const runModed = await api("POST", "/agents/flow/runs", { input: { question: "What is six times seven?" }, max_cost_usd: 1, cap_mode: "strict" });
  assert.deepEqual([runModed.status, ...fields(runModed)], [422, ["cap_mode", "not_allowed"]], JSON.stringify(runModed.body));
  assert.equal(runModed.body.error.fields[0].message, "The body keeps no field cap_mode.");
  await follow(api, flowRun.run_id, ["completed", "failed"]);
  const flowZero = await api("POST", "/agents", flowAgent("flow-zero", answerFlow(), { max_cost_usd: 0 }));
  assert.equal(flowZero.status, 201, JSON.stringify(flowZero.body));
  assert.equal(flowZero.body.definition.max_cost_usd, undefined);
});

// Its firings start runs: the store's firing row names each run, which the server's start inserts into the store (run_id's foreign
// key). Until then this case is todo, never skipped: it still runs.
test("a trigger with no max_cost_usd of its own caps each run with the agent's default as it stands when the firing starts; with neither it is taken, and its run starts with no cap, as a run started directly does", { timeout: 180_000 }, async (t) => {
  const clock = fakeClock("2026-06-01T00:00:00Z");
  const { api } = await serve(t, { triggerClock: clock });
  await made(api, "nightly", { max_cost_usd: 0.5 });
  await made(api, "bare");
  const { max_cost_usd: _, ...target } = schedule("nightly", { every_s: 600, start_at: "2026-06-01T00:10:00Z" }).target;
  const bare = await api("POST", "/triggers", { ...schedule("bare", { every_s: 600 }), target: { ...target, agent_id: "bare" } });
  assert.equal(bare.status, 201, JSON.stringify(bare.body));
  assert.equal(bare.body.target.max_cost_usd, undefined, "no cap of its own, none made up");
  const created = await api("POST", "/triggers", { ...schedule("nightly", { every_s: 600, start_at: "2026-06-01T00:10:00Z" }), target });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.id;
  clock.to("2026-06-01T00:10:00Z");
  const [first] = await firings(api, id, 1);
  assert.equal((await api("GET", `/runs/${first.run_id}`)).body.cost.cap_usd, 0.5, "the agent's default");
  await follow(api, first.run_id, ["completed"]);
  // The agent's default moves: the next firing reads it then.
  const edit = async (extra) => {
    const { max_cost_usd: __, version: ___, ...definition } = (await api("GET", "/agents/nightly")).body.definition;
    return api("PUT", "/agents/nightly/definition", { definition: { ...definition, ...extra } });
  };
  assert.equal((await edit({ max_cost_usd: 0.7 })).status, 200);
  clock.to("2026-06-01T00:20:00Z");
  const [second] = await firings(api, id, 2);
  assert.equal((await api("GET", `/runs/${second.run_id}`)).body.cost.cap_usd, 0.7, "the default as it stands");
  await follow(api, second.run_id, ["completed"]);
  // An edit that leaves it out keeps it; one that clears it (0) leaves the trigger with no cap: a new one with no cap of
  // its own is taken, and the next firing starts its run with no cap, as a run started directly with none does.
  const { max_cost_usd: ___, version: ____, ...plain } = (await api("GET", "/agents/nightly")).body.definition;
  assert.equal((await api("PUT", "/agents/nightly/definition", { definition: { ...plain, instructions: "Answer, kept." } })).status, 200);
  assert.equal((await api("GET", "/agents/nightly")).body.definition.max_cost_usd, 0.7, "kept");
  assert.equal((await edit({ max_cost_usd: 0 })).status, 200);
  const late = await api("POST", "/triggers", { ...schedule("nightly", { every_s: 600, start_at: "2026-06-01T01:00:00Z" }), name: "late", target });
  assert.equal(late.status, 201, JSON.stringify(late.body));
  clock.to("2026-06-01T00:30:00Z");
  const [third] = await firings(api, id, 3);
  assert.equal(third.status, "started", JSON.stringify(third));
  assert.equal((await api("GET", `/runs/${third.run_id}`)).body.cost.cap_usd, null, "no cap: none of its own, none on the agent");
  await follow(api, third.run_id, ["completed"]);
});

test("a named web_search that only a spend cap keeps out (claude-agent's or codex's own search, picked, or the server's native ceiling) saves, and each run under the cap starts without it, saying why in tools_left_out", { timeout: 120_000 }, async (t) => {
  withEnv(t, HARNESSES, HARNESS_NAMES);
  // No faux model: each run takes its harness's model, as a server with those keys does.
  const { api, store } = await serve(t, { faux: undefined });
  const leftOut = async (name, body = {}) => {
    const started = await api("POST", `/agents/${name}/runs`, { input: { content: "Answer soon." }, ...body });
    assert.equal(started.status, 202, `${name}: never refused for a tool only the cap keeps out: ${JSON.stringify(started.body)}`);
    const { body: launch } = await store.runs.launch(started.body.run_id);
    await api("POST", `/runs/${started.body.run_id}/cancel`, {});
    return launch;
  };
  const searchOut = (launch) => (launch.tools_left_out ?? []).find((one) => one.tool === "web_search")?.why;
  for (const harness of ["claude-agent", "codex"]) {
    const native = { harness, ...onModel(harness), tools: ["web_search"], tool_settings: { web_search: { provider: "native" } } };
    // The agent's own native pick under its default cap: saved, never a 422, its warning naming web_search and why.
    const capped = await api("POST", "/agents", agent(`capped-${harness}`, { ...native, max_cost_usd: 0.5 }));
    assert.equal(capped.status, 201, `${harness}: ${JSON.stringify(capped.body)}`);
    assert.deepEqual((capped.body.warnings ?? []).filter((w) => /web_search/.test(w.message ?? "")).map((w) => [w.field, /^The tool web_search does not run here on .*: no native search for .* under a spend cap.*A run starts without it\.$/.test(w.message)]), [["definition.tools[0]", true]], `${harness}: ${JSON.stringify(capped.body.warnings)}`);
    // Its run under that cap starts, without web_search, and the record says why: no priced search on this server.
    const under = await leftOut(`capped-${harness}`);
    assert.match(searchOut(under) ?? "", new RegExp(`^web_search is one of this agent's tools, and this run has none: no native search for ${harness} under a spend cap.*no priced search`), `${harness}: ${JSON.stringify(under.tools_left_out)}`);
    // The run's tools, as its spec reads them (runRevision over the stored launch), are its definition's less web_search,
    // with the default web_fetch beside them: the cap keeps out only the search it leaves unavailable, and admits each fetch.
    assert.deepEqual(runRevision({ body: { tools: ["web_search", "read"] } }, readLaunchBody(under)).body.tools, ["read", "web_fetch"], `${harness}: not in the run's tools`);
    // The same agent with no cap: its own search runs.
    const plain = await api("POST", "/agents", agent(`native-${harness}`, native));
    assert.equal(plain.status, 201, `${harness}: ${JSON.stringify(plain.body)}`);
    const uncapped = await leftOut(`native-${harness}`);
    assert.equal(searchOut(uncapped), undefined, `${harness}: uncapped, its own search runs`);
    // The edit that sets a cap saves too.
    const { version: _, ...definition } = (await api("GET", `/agents/native-${harness}`)).body.definition;
    assert.equal((await api("PUT", `/agents/native-${harness}/definition`, { definition: { ...definition, max_cost_usd: 0.5 } })).status, 200, `${harness}: setting a cap`);
    // A run's own cap leaves it out the same way.
    assert.match(searchOut(await leftOut(`capped-${harness}`, { max_cost_usd: 1 })) ?? "", /under a spend cap/, `${harness}: a run's own cap`);
  }
  // The server's native, a ceiling: a capped run naming web_search on auto starts without it, whatever keys the server
  // holds, and says the ceiling is why; uncapped, the native search runs.
  assert.equal((await api("PUT", "/settings/tools", { web_search: { provider: "native" } })).status, 200);
  for (const harness of ["claude-agent", "codex"]) {
    assert.equal((await api("POST", "/agents", agent(`named-${harness}`, { harness, ...onModel(harness), tools: ["web_search"] }))).status, 201);
    const ceiling = await leftOut(`named-${harness}`, { max_cost_usd: 0.5 });
    assert.match(searchOut(ceiling) ?? "", /^web_search is one of this agent's tools, and this run has none: no native search for .* under a spend cap.*, and the server's setting, native, is a ceiling: no other search is used in its place/, `${harness}: ${JSON.stringify(ceiling.tools_left_out)}`);
    assert.equal(searchOut(await leftOut(`named-${harness}`)), undefined, `${harness}: uncapped under the ceiling, the native search`);
  }
});

test("a cap that parses to Infinity (1e999) is no cap: refused on a run, a trigger's target and a definition, never taken as uncapped", { timeout: 120_000 }, async (t) => {
  const { api, baseUrl, token } = await serve(t);
  // JSON.stringify writes Infinity as null: the body goes as text, as a caller's would.
  const raw = async (method, path, text) => {
    const res = await fetch(`${baseUrl}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: text });
    return { status: res.status, body: await res.json() };
  };
  assert.equal((await api("POST", "/agents", agent("plain"))).status, 201);
  const run = await raw("POST", "/agents/plain/runs", '{"input":{"content":"Answer soon."},"max_cost_usd":1e999}');
  assert.deepEqual([run.status, ...fields(run)], [422, ["max_cost_usd", "wrong_type"]], JSON.stringify(run.body));
  assert.equal((await api("GET", "/agents/plain/runs")).body.runs.length, 0, "no run started");
  const target = '{"kind":"start_run","agent_id":"plain","input":{"content":"Answer soon."},"max_cost_usd":1e999}';
  const trigger = await raw("POST", "/triggers", `{"name":"inf","source":{"kind":"schedule","every_s":600},"target":${target}}`);
  assert.deepEqual([trigger.status, ...fields(trigger)], [422, ["target.max_cost_usd", "wrong_type"]], JSON.stringify(trigger.body));
  const made = await api("POST", "/triggers", { name: "fine", source: { kind: "schedule", every_s: 600 }, target: { kind: "start_run", agent_id: "plain", input: { content: "Answer soon." }, max_cost_usd: 0.5 } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const patched = await raw("PATCH", `/triggers/${made.body.id}`, `{"target":${target}}`);
  assert.deepEqual([patched.status, ...fields(patched)], [422, ["target.max_cost_usd", "wrong_type"]], JSON.stringify(patched.body));
  const definition = await raw("POST", "/agents", '{"definition":{"id":"inf","name":"inf","instructions":"Answer.","max_cost_usd":1e999}}');
  assert.deepEqual([definition.status, ...fields(definition)], [422, ["definition.max_cost_usd", "wrong_type"]], JSON.stringify(definition.body));
  const edit = await raw("PUT", "/agents/plain/definition", '{"definition":{"id":"plain","name":"plain","instructions":"Answer.","max_cost_usd":1e999}}');
  assert.deepEqual([edit.status, ...fields(edit)], [422, ["definition.max_cost_usd", "wrong_type"]], JSON.stringify(edit.body));
});
