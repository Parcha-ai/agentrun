// A run whose `wake` tool is denied, by its start (RunCreate `tool_settings`) or by its agent's own setting, isn't given the
// tool and has no wake: none of its own, and none of the server's where it keeps runs going (AGENTRUN_RUN_GOES_ON). A deny
// of any other tool is as it always was: the run has the tool, and each call is refused.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { runRevision } from "../dist/default-tools.js";
import { readLaunchBody } from "../dist/run-launch.js";
import { RUN_TOOL_DENIES_FLOOR } from "../dist/runner/presence.js";
import { goalRowId } from "../dist/store/goal-row.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { server } from "./goes-on-support.mjs";
import { chatgptServer } from "./host-login-support.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";
import { until } from "./trigger-support.mjs";

const DENY = { permission: "deny" };
const NAMES = ["AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENROUTER_API_KEY"];
/** The runner beside the server says a release that reads a run's own denies: this checkout's may be the last one's. */
const runnerKnows = (store) => until(async () => {
  const rows = await store.runners.live(60_000);
  for (const row of rows) await store.runners.put({ ...row, version: RUN_TOOL_DENIES_FLOOR });
  return rows.length > 0;
}, 30_000, "the runner is there");

test("the run's tools: without a denied wake, whoever denies it; every other denied tool stays named, and nothing else moves", () => {
  const row = (toolSettings) => ({ id: "rev-1", kind: "agentic", body: { tools: ["read", "wake", "web_fetch"], ...(toolSettings ? { toolSettings } : {}) } });
  const [plain, allowed, denied] = [row(), row({ wake: { permission: "allow" } }), row({ wake: DENY })];
  assert.equal(runRevision(plain, {}), plain, "no deny: the same revision");
  assert.equal(runRevision(allowed, undefined), allowed);
  for (const [revision, launch] of [[plain, { toolSettings: { wake: DENY } }], [allowed, { toolSettings: { wake: DENY } }], [denied, {}], [denied, undefined]]) {
    const once = runRevision(revision, launch);
    assert.deepEqual([once.body.tools, once.body.toolSettings], [["read", "web_fetch"], { wake: DENY }]);
    assert.deepEqual(runRevision(once, launch).body, once.body, "applied twice, the same");
  }
  assert.deepEqual(runRevision(denied, { defaultTools: ["browser"] }).body.tools, ["read", "web_fetch", "browser"]);
  assert.deepEqual(runRevision(plain, { toolSettings: { web_fetch: DENY } }).body.tools, ["read", "wake", "web_fetch"]);
  assert.deepEqual(denied.body.tools, ["read", "wake", "web_fetch"], "the stored revision is not changed");
});

for (const [who, definition, start, has] of [
  ["its start denies", {}, { tool_settings: { wake: DENY } }, false],
  ["its agent denies", { tool_settings: { wake: DENY } }, {}, false],
  ["nobody denies", {}, {}, true],
  ["has beside another denied tool", {}, { tool_settings: { web_fetch: DENY } }, true],
]) {
  test(`a wake tool ${who}: ${has ? "the model has it, its call sets a wake" : "the model never sees it, a call for it is refused, and an open goal's end sets no wake and says nothing of going on"}`, { timeout: 120_000 }, async (t) => {
    const seen = [];
    const gateway = await startFauxGateway({ text: "Turn over.", call: ({ body }) => {
      const tools = (body?.tools ?? []).map((tool) => tool.name ?? tool.function?.name);
      if (tools.includes("answer")) return { name: "answer", input: { reason: "x", nearer: false, answer: "not_yet" } };
      seen.push(tools);
      return seen.length === 1 ? { name: "wake", input: { action: "set", reason: "Look again.", in_s: 3600 } } : undefined;
    } });
    t.after(() => gateway.close());
    withEnv(t, { AGENT_MODEL_BASE_URL: gateway.url, AGENT_MODEL: "openai/gpt-6.3-astra", AGENT_MODEL_API_KEY: ["not-a-secret", "gateway"].join("-"), AGENT_MODEL_PRICE: "1,2", AGENTRUN_RUN_WAKES: "1", AGENTRUN_RUN_GOES_ON: "granted" }, NAMES);
    const { api, store } = await serve(t, { faux: undefined, childRuns: { log: () => {} } });
    await runnerKnows(store);
    const made = await api("POST", "/agents", agent("keeper", { tools: ["wake", "web_fetch"], ...definition }));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const began = await api("POST", "/agents/keeper/runs", { input: { content: "Keep the price list current." }, max_cost_usd: 1, ...start });
    assert.equal(began.status, 202, JSON.stringify(began.body));
    const run = began.body.run_id;
    await follow(api, run, ["completed"], { deadlineMs: 60_000 });
    assert.ok(seen.length >= 2 && seen.every((tools) => tools.includes("wake") === has), JSON.stringify(seen));
    const wakes = (await store.triggers.list("keeper")).filter(({ target }) => target.run_id === run && target.wake && !target.wake.goal);
    assert.equal(wakes.length, has ? 1 : 0);
    if (has) return;
    assert.equal((await api("GET", `/runs/${run}`)).body.goes_on, undefined);
    assert.equal(await store.triggers.get(goalRowId(run)), undefined);
  });
}

test("an outage opens no such run again", { timeout: 120_000 }, async (t) => {
  const { api, store, answers } = await server(t, { answer: "not_yet", reason: "x" }, { inProcess: true });
  await runnerKnows(store);
  assert.equal((await api("POST", "/agents", agent("keeper", { tools: ["wake"] }))).status, 201);
  const began = await api("POST", "/agents/keeper/runs", { input: { content: "Keep it current.\nFail with 503 the service is overloaded" }, max_cost_usd: 1, tool_settings: { wake: DENY } });
  assert.equal(began.status, 202, JSON.stringify(began.body));
  const run = began.body.run_id;
  await follow(api, run, ["failed"], { deadlineMs: 60_000 });
  assert.deepEqual([(await answers(run)).length, (await api("GET", `/runs/${run}`)).body.goes_on, await store.triggers.get(goalRowId(run))], [0, undefined, undefined]);
});

test("codex: on its host's model login with the deny, the model never sees the tool and an open goal's end sets no wake; the deny stays when the run moves to a key", { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const at = await chatgptServer(t, { gateway: true, env: { AGENTRUN_RUN_WAKES: "1", AGENTRUN_RUN_GOES_ON: "granted" }, definition: { tools: ["wake"] } });
  const seen = () => /"name":\s*"(?:mcp__\w+__)?wake"/.test(at.codexSaw());
  const state = async (run) => [seen(), (await at.api("GET", `/runs/${run}`)).body.goes_on, (await at.store.triggers.get(goalRowId(run)))?.enabled];
  const run = await at.start("conn-ok", { tool_settings: { wake: DENY } });
  const { view } = await at.end(run);
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.deepEqual(await state(run), [false, undefined, undefined]);
  await at.say(run, { content: "On a key now.", model_access: { kind: "model_key" }, model_key: ["not-a-secret", "own"].join("-") });
  const { body } = await at.store.runs.launch(run);
  assert.equal(body.model_access, undefined, "moved");
  assert.equal(runRevision({ kind: "agentic", body: { tools: ["wake"] } }, readLaunchBody(body)).body.tools.includes("wake"), false);
  assert.deepEqual(await state(run), [false, undefined, undefined]);
  // The same agent's run without the deny has the tool, and the server's wake.
  const other = await at.start("conn-ok");
  await at.end(other);
  assert.deepEqual(await state(other), [true, true, true]);
});
